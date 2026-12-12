# Website (www.thecolloidal.com): content and SEO

The public site is `apps/site` (Next.js, exported as static files, served by Caddy in `crm-site`). P41, 2026-12-12.

## What is on the site

| Page | Made from |
|---|---|
| `/` home: why One, apps with prices, where data is kept, 3 steps, coming soon, FAQ | `app/page.tsx` + `app/site.ts` |
| `/apps` apps and pricing, coming soon, billing FAQ | `app/apps/page.tsx` + `site.ts` |
| `/apps/<slug>`: one page per app (what you get today, rolling out, price, needs, guide link) | `app/apps/[slug]/page.tsx` + `APPS` in `site.ts` |
| `/guides`, `/guides/<slug>` | `docs/guides/*.md` (P32; `<!-- team -->` parts never published) |
| `/contact`, `/privacy`, `/terms`, `/refunds` | their own pages |
| `/sitemap.xml`, `/robots.txt` | `app/sitemap.ts`, `app/robots.ts` (built from the same lists) |
| `/og.png` (link preview image, 1200×630) | `public/og.png` |

**Rule: only the truth.** `site.ts` describes only what is live on one.thecolloidal.com. Built-but-not-live work goes in `COMING_SOON`; live features that still wait for someone else (e.g. Meta's App Review) go in an app's `rollingOut`. No testimonials, customer counts, ratings or logos unless they are real and the owner gives them.

## SEO done

- Every page: its own title (≤ ~65 characters) and description (≤ ~170), canonical address on `https://www.thecolloidal.com`, Open Graph + Twitter card with `og.png`, `lang="en-IN"`, exactly one `<h1>`.
- Structured data (schema.org JSON-LD): `Organization` (address, phone, email), `SoftwareApplication` for One (free workspace + each app's monthly price in INR, GST extra) and for each app page, `FAQPage` on the home and pricing pages, `BreadcrumbList` on app and guide pages.
- `sitemap.xml` with every page (new apps and guides appear by themselves); `robots.txt` allows everything and points to the sitemap.
- Internal links: home → app pages → guides → app pages; footer links to every app.
- Search words used naturally: CRM for distributors and wholesalers, billing and inventory software with GST invoices, UPI payment collection, WhatsApp order management; one Hinglish FAQ ("Kya ye Hindi / Hinglish samajhta hai?").
- Fast: static HTML, no external fonts or scripts, ~96 kB shared JS (Next.js runtime).

Checked: `next build` (25 pages), a script over `out/` (one title, description length, canonical, one h1, JSON-LD parses, no team text on every page), screenshots desktop + phone.

## What the owner should do (once)

1. **Google Search Console** (domain `thecolloidal.com` is already verified there): Sitemaps → add `https://www.thecolloidal.com/sitemap.xml`. Then URL inspection → "Request indexing" for `/`, `/apps` and the app pages.
2. **Bing Webmaster Tools**: sign in, "Import from Google Search Console" (one click), sitemap comes along.
3. **Google Business Profile** for The Colloidal (New Delhi address; category "Software company"); add the website link. Optional but helps local searches.
4. Check the link preview once after deploy: paste the site link in WhatsApp; it should show the `og.png` card.
5. **Prices:** the site shows the App Store prices (₹199 to ₹499 + GST, 14-day trial) from `registry.ts`. They are marked placeholders there; when the owner fixes final prices, change `registry.ts` and `APPS` in `site.ts` together.
6. Real proof (later, only if true): a customer quote with permission, screenshots of the real app, a short demo video. These help more than any keyword.

## On every new feature (how to keep the site current)

1. Feature goes **live** → in `apps/site/app/site.ts`: add it to the app's `features` (or move it out of `rollingOut` / `COMING_SOON`). A new app → a new entry in `APPS` (slug, price and trial copied from `registry.ts`, `seoTitle`, `seoDescription`, `guide`). Its page, the sitemap, the footer and JSON-LD follow by themselves.
2. Feature **built but not live** → `COMING_SOON` only.
3. A new guide → `docs/guides/<slug>.md` + an entry in `GUIDES` in `app/guides/guides.ts` (and `guide: '<slug>'` on the app).
4. Build and check: `cd apps/site && npx next build`; then deploy `crm-site` (owner's "deploy karo").

Next for SEO when there is time: Hindi landing page (`/hi`), comparison pages written honestly (e.g. "WhatsApp ordering vs taking orders by phone"), real screenshots on app pages.
