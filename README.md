# Olio

A conversational shopping app. Describe a product, refine your request, explore live listings, and save your finds.

## Experience

- Chat and shortlist stay side by side on desktop and stack on mobile.
- Lora serif gives Olio's headings and replies their voice. DM Sans keeps controls and product details readable.
- Discover uses original generated editorial imagery to start real searches. Inspiration images are not purchasable product listings.
- Saved supports browser-local collections and a side-by-side comparison of selected products. Signed-in saved products retain the existing server synchronization.
- Account includes profile, appearance, preferences, history, feedback controls, privacy/data export, password changes, and help.
- Appearance includes wine, forest, midnight, and clay accents, light/dark/system modes, larger text, and reduced motion.
- Clicked history and explicitly marked purchases are separate. Opening a retailer does not create a purchase record. The legacy cart remains reachable from Account.

## Storage

| Data | Storage |
|---|---|
| Account name, email, password hash, signed-in saved products, legacy cart/orders | Existing Supabase user record |
| Guest saved products | This browser |
| Appearance, preferences, collections, clicked/bought history, conversation history | This browser, separated by signed-in email or guest |

No database migration is required. Existing legacy order records are retained and included in the account data export, but are not represented as verified purchases. Email changes, account deletion, price alerts, and cross-device history sync are not implemented. The interface does not advertise these capabilities.

History is capped at 200 products and 30 conversations. Clearing browser data does not delete your account or server-saved products. Signing out returns to the separate guest profile. Storage can be cleared by browser settings.

## Search

`api/search.js` interprets the latest request in the context of up to eight earlier user requests. The model extracts search terms and constraints, SerpAPI supplies product listings, and an optional model pass ranks the results. Model failures fall back independently. Explicit numeric budgets are never silently discarded to fill a grid. Products with unknown prices still require verification at the retailer.

The frontend sends follow-up context and retains the visible conversation. This is a shopping search conversation, not a general-purpose chatbot. Each message starts a search; the app does not fabricate clarifying model replies before a search.

## Development

```sh
npm ci
npm run dev -- --host 127.0.0.1
npm run build
npm test
```

Vite alone serves the frontend. Use `vercel dev` for frontend and serverless endpoints together. Configure these in `.env.local` or Vercel, never in browser code:

- `SERP_API_KEY`: required for product search
- `OPENAI_API_KEY`: optional for interpretation and ranking
- `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`: persistent account storage
- `OLIO_DEMO_PER_VISITOR`: free searches one visitor gets per day before an account is asked for. Default 3.
- `OLIO_DEMO_DAILY_MAX`: free searches the whole site gives per day. Default 25. Either of these set to 0 switches the demo off and restores the previous behaviour, where every search required a session.
- `OLIO_DEMO_SALT`: salt for the visitor hash. The default works; setting it means the stored hashes cannot be reproduced by anyone who reads this file.

## Searching without an account

A signup wall in front of a product whose premise is "describe what you want
in your own words" meant nobody could watch it work before being asked to
register. Visitors now get a few searches first.

Each free search spends a SerpAPI credit and real tokens, so there are two
caps: one per visitor, which stops a single person looping, and one for the
whole day, which stops a shared link emptying the quota and taking Olio down
for people who do have accounts. The counters live in `demo_usage` and are
incremented by `bump_demo_usage`, which does the arithmetic inside Postgres so
two function instances in the same second cannot both read 9 and both write 10.
They are counted before the agent runs, not after it succeeds, because a failed
run has already spent the credit.

If the counter cannot be reached, the demo closes rather than running uncapped.
Apply `docs/supabase.sql` before deploying this, or anonymous search will
return 503 and signed-in search will carry on unaffected.

Set `OLIO_DEMO_DAILY_MAX` against the SerpAPI plan rather than against what
feels generous. One search can fan out into several SerpAPI calls, and the free
tier is roughly 100 calls a month in total, so a daily cap in the hundreds would
empty the month in an afternoon and leave account holders unable to search
either. The default of 25 a day is still above a free tier; lower it, or move to
a paid plan, before sharing the link widely.

Demo turns carry a shorter history, run against no stored memory or saved
items, and persist nothing.

Without Supabase, `api/db.js` uses local JSON for development. Its production `/tmp` fallback is ephemeral and is not durable account storage. Existing authentication uses a single bearer token per user without expiry. This redesign does not replace it with a managed authentication service.

## Verification

```sh
npm test
npx playwright install firefox
# In another terminal, run the frontend on port 5173 first.
npm run test:browser
```

API tests stub upstream services and cover contextual follow-ups, stable product IDs, budget filtering, model fallbacks, safe upstream errors, and authenticated profile/password changes. Browser tests stub search results and cover saved products, collections, comparison, history, appearance persistence, and responsive routes. Real provider credentials are needed to verify live search and Supabase on a deployment.

## Design assets

`public/images/discover-editorial.webp` is original generated editorial artwork, not a retailer product image. Result photography comes from actual search results. `public/favicon.svg` is the wine-and-ivory Olio lettermark.
