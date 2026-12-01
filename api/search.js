const crypto = require("crypto");
const db = require("./db");
const { runAgent } = require("./agent");

const str = (v, max) =>
  String(v == null ? "" : v)
    .trim()
    .slice(0, max);

// gpt-4o-mini could extract keywords, but it cannot reliably reason that warm
// colouring rules out lilac. Reasoning is the entire product here, and at this
// volume the difference is cents a month.
const MODEL = process.env.OLIO_MODEL || "gpt-4o";

// The gap is often a reworded copy of a sentence already in the message, which
// shipped "the Sigma F10 and RMS brushes were not found, suggesting limited
// availability" immediately followed by the same sentence saying "indicating".
// Compared on content words so a synonym swap does not slip past.
const words = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3);
function joinOnce(message, gap) {
  if (!gap) return message;
  if (!message) return gap;
  const a = new Set(words(message));
  const b = words(gap);
  if (!b.length) return message;
  const shared = b.filter((w) => a.has(w)).length / b.length;
  return shared > 0.7 ? message : `${message} ${gap}`;
}

// A signup wall on a product whose whole pitch is "just describe what you
// want" meant nobody could see the thing work before being asked to register.
// These two numbers are the entire cost control: the first stops one person
// looping, the second stops a shared link emptying the SerpAPI quota and
// taking Olio down for people who do have accounts.
const num = (v, dflt) => {
  const parsed = Number(v);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : dflt;
};
// Read per call rather than at import, so the caps can be exercised without
// reloading the module.
function demoLimits() {
  return {
    perVisitor: num(process.env.OLIO_DEMO_PER_VISITOR, 3),
    // Deliberately low. One search here can fan out into several SerpAPI
    // calls, and the free SerpAPI tier is about 100 a month in total, so a
    // generous default would empty the month in an afternoon and take search
    // down for account holders. Raise it once the real per-search cost on the
    // current plan is known.
    dailyMax: num(process.env.OLIO_DEMO_DAILY_MAX, 25),
    salt: process.env.OLIO_DEMO_SALT || "olio-demo",
  };
}

const SIGN_IN = "Sign in to start shopping with Olio.";

// Salted, so the table holds nothing that can be walked back to an address.
// The user agent joins the IP because one office behind one NAT would
// otherwise share a single allowance.
function visitorKey(req, day, salt) {
  const forwarded = String(req.headers?.["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  const ip = forwarded || req.socket?.remoteAddress || "unknown";
  const agent = String(req.headers?.["user-agent"] || "");
  const digest = crypto
    .createHash("sha256")
    .update(`${ip}|${agent}|${salt}`)
    .digest("hex");
  return `v:${digest.slice(0, 32)}:${day}`;
}

async function demoGate(req) {
  const { perVisitor, dailyMax, salt } = demoLimits();
  if (!perVisitor || !dailyMax) {
    return { ok: false, status: 401, body: { error: SIGN_IN } };
  }
  const day = new Date().toISOString().slice(0, 10);

  // Counted before the agent runs rather than after it succeeds. A failed run
  // has already spent the credit and the tokens, so refunding it would hand
  // anyone an uncapped loop by way of requests that fail.
  let mine;
  try {
    mine = await db.bumpDemoUsage(visitorKey(req, day, salt));
  } catch (error) {
    // Without a durable counter there is no way to stop a shared link from
    // draining the quota, so the demo closes rather than running uncapped.
    console.error("Demo counter unavailable, demo closed:", error.message);
    return {
      ok: false,
      status: 503,
      body: { error: SIGN_IN, demo: true, demoClosed: true },
    };
  }
  if (mine > perVisitor) {
    return {
      ok: false,
      status: 429,
      body: {
        error: `That is the ${perVisitor} searches Olio gives without an account. Create one to keep going.`,
        demo: true,
        demoRemaining: 0,
      },
    };
  }

  // Only reached by a visitor still inside their own allowance, so one person
  // cannot drain the day by retrying after being cut off.
  let today;
  try {
    today = await db.bumpDemoUsage(`global:${day}`);
  } catch (error) {
    console.error("Demo counter unavailable, demo closed:", error.message);
    return {
      ok: false,
      status: 503,
      body: { error: SIGN_IN, demo: true, demoClosed: true },
    };
  }
  if (today > dailyMax) {
    return {
      ok: false,
      status: 429,
      body: {
        error:
          "Olio has used up today's free searches. Create an account to keep going, or come back tomorrow.",
        demo: true,
        demoRemaining: 0,
        demoClosed: true,
      },
    };
  }
  return { ok: true, remaining: Math.max(0, perVisitor - mine) };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const authorization = req.headers?.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let user = null;
  try {
    user = token ? (await db.getUserByToken(token)).user : null;
  } catch {
    return res
      .status(503)
      .json({ error: "We could not verify your account. Please try again." });
  }

  let demo = null;
  if (!user) {
    const gate = await demoGate(req);
    if (!gate.ok) return res.status(gate.status).json(gate.body);
    demo = gate;
  }

  const body = req.body || {};
  const query = str(body.query, 500);
  if (!query) return res.status(400).json({ error: "Query is required" });

  const SERP_KEY = process.env.SERP_API_KEY;
  const OPENAI_KEY = process.env.OPENAI_API_KEY;
  // Optional. Without it the agent keeps working off the product index alone,
  // which is worse but not broken, so this one degrades rather than failing.
  const TAVILY_KEY = process.env.TAVILY_API_KEY || "";
  if (!SERP_KEY) {
    return res
      .status(500)
      .json({ error: "SERP_API_KEY not configured in Vercel environment variables" });
  }
  if (!OPENAI_KEY) {
    return res.status(500).json({
      error: "OPENAI_API_KEY not configured. Olio cannot reason without it.",
    });
  }

  // The full exchange, so the agent can resolve "the blue one" and remember
  // what it has already been told. Roles are preserved; the old code sent only
  // the user's lines joined with semicolons.
  const history = Array.isArray(body.history)
    ? body.history
        .filter((m) => m && typeof m.text === "string")
        .slice(demo ? -6 : -12)
        .map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: str(m.text, 1200),
        }))
    : [];

  // Standing preferences and switched-on filters arrive as context rather than
  // as string surgery on the query.
  const pinned = Array.isArray(body.refinements)
    ? body.refinements.filter((r) => typeof r === "string").map((r) => str(r, 28)).slice(0, 6)
    : [];
  // The running brief of hard requirements and soft preferences, round
  // tripped through the client so a follow-up about style cannot quietly
  // drop "fits a 14 inch laptop".
  const brief = Array.isArray(body.brief)
    ? body.brief
        .filter((r) => r && typeof r.text === "string")
        .map((r) => ({ text: str(r.text, 32), hard: Boolean(r.hard) }))
        .filter((r) => r.text)
        .slice(0, 8)
    : [];

  const notes = [];
  // Clicking a refinement used to arrive as a passing note, so four clicks in
  // a row produced four near-identical answers about the same BÉIS tote. A
  // chip is a deliberate choice, so it binds: it must change the searches and
  // it must show up in the reasons.
  if (pinned.length)
    notes.push(
      `They clicked these filters, so they are binding: ${pinned.join(", ")}. ` +
        "Run different searches because of them and say in each why how it meets them. " +
        "If you cannot honour one, say so rather than returning the same shortlist again.",
    );
  if (str(body.category, 40)) notes.push(`Browsing category: ${str(body.category, 40)}.`);
  if (Number(body.priceMax) > 0) notes.push(`Budget ceiling: $${Number(body.priceMax)}.`);
  if (Number(body.priceMin) > 0) notes.push(`Minimum price: $${Number(body.priceMin)}.`);

  const message = notes.length ? `${query}\n\n[${notes.join(" ")}]` : query;

  try {
    const out = await runAgent({
      openaiKey: OPENAI_KEY,
      serpKey: SERP_KEY,
      tavilyKey: TAVILY_KEY,
      model: MODEL,
      history,
      message,
      memory: user && Array.isArray(user.memory) ? user.memory : [],
      saved: user && Array.isArray(user.savedItems) ? user.savedItems : [],
      brief,
    });

    // Persist only when the agent actually added something. Capped so a long
    // relationship cannot turn the column into a transcript.
    const before = user && Array.isArray(user.memory) ? user.memory : [];
    if (user && out.memory && out.memory.length > before.length) {
      try {
        await db.updateUser(user.id, { memory: out.memory.slice(-40) });
      } catch (err) {
        // Memory is a nicety. A failure here must not cost them the search.
        console.error("Could not save memory:", err.message);
      }
    }

    return res.status(200).json({
      ...(demo ? { demo: true, demoRemaining: demo.remaining } : null),
      mode: out.mode,
      // The UI shows this as the assistant's turn.
      summary: joinOnce(out.message, out.gap),
      // null means "this was conversation, keep whatever is on screen".
      products: out.products,
      reading: out.reading || null,
      searches: out.searches,
      // What it read, so a recommendation with a reason behind it can show
      // where the reason came from.
      sources: out.sources || [],
    });
  } catch (error) {
    console.error("Search error:", error);
    const aborted = error.name === "AbortError";
    return res.status(aborted ? 504 : 500).json({
      error: aborted
        ? "That took too long. Try it again."
        : "We could not search right now. Please try again.",
    });
  }
};
