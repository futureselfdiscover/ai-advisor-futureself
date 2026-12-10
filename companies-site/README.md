# FutureSelf company pages

A directory of employers and one page per company, generated from data. No page is built by hand.

- `/` searchable directory (field, company type, state)
- `/companies/<slug>` one company's page
- `/index.json` the list the directory searches
- `/sitemap.xml` every page, for search engines

## Data
By default the site reads Izza's employer list, `backend/data/companies.json`, straight
from GitHub (refreshed every 10 minutes). `lib/transform.js` keeps companies with a checked
careers link, drops duplicates and gives each one a URL slug. A company added to that file
gets a page automatically, with no deploy.

To read from Supabase instead, set `COMPANY_SOURCE=supabase`, `SUPABASE_URL` and
`SUPABASE_ANON_KEY` in the Vercel project, with a public-read `companies` table using the
same columns as `lib/transform.js` produces.

## Hosting
Vercel project `futureself-company-pages` (separate from the Compass proxy).
Live: https://futureself-company-pages.vercel.app

## Local preview
`node scripts/dev-server.js`, then open http://localhost:3000
