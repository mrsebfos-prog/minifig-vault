# Minifig Vault — notes for Claude

Static site (no build step) hosted on GitHub Pages from the `main` branch root.
The owner is new to coding: explain steps in plain English, and you have standing
authority to commit, push, merge and deploy this repo.

## Design rules (owner's requirements — apply everywhere)
- **Colours: ONLY** Red `#E3000B`/`#DA291C`, Yellow `#FFED00`/`#FFD100`, Black `#000000`, White `#FFFFFF`.
  Softer shades = transparent black/white (rgba). No other hues (no greys, greens, ambers…), including icons.
- Fonts: "Titan One" (brick-style display: headings, buttons, names, prices) + "Nunito" (body), via Google Fonts.
- LEGO-inspired look but **no LEGO trademarks/logos**; keep the trademark disclaimer on the front page.

## Files
- `index.html` — front page: title, site image in the centre, collection teaser, Enter → `collection.html`.
- `collection.html`, `styles.css`, `app.js` — the collection app.
- `data/site.json` — `{ image, updated, iconUpdated }`, set in ⚙ Settings. `image` = site image
  (`photos/site-image.jpg`), shown on the front page and as the top-left logo. Always merge into it
  (`saveSite`), never overwrite, so one setting doesn't wipe the other.
- `icon-180.png` — the app (home-screen/tab) icon, replaced from ⚙ Settings → App icon (PNG, 180×180);
  `icon-default.png` is the original for Reset. Both pages re-point their icon links to
  `icon-180.png?v=<iconUpdated>`. iPhone keeps an old home-screen icon until it's removed and re-added.
- `data/collection.json` — the collection (single source of truth).
- `photos/` — three JPEGs per minifig: `<id>-front.jpg`, `<id>-side.jpg`, `<id>-back.jpg`
  (`figure.photos.{front,side,back}`; `figure.photo` = front). Uploaded by the site via the GitHub API.
  Front photo is image-searched with Brickognize (`idSource: "Brickognize"`) — always verify those IDs when valuing.
- `data/auth.json` — the owner's fine-grained GitHub token encrypted with their site password
  (PBKDF2-SHA256 600k → AES-256-GCM), created from ⚙ Settings. Never edit or delete it by hand;
  without a password set, devices connect by pasting the token in ⚙ Settings.
- `.github/workflows/value-minifigs.yml` + `tools/value-bricklink.mjs` — the **£ button**. The site dispatches
  this workflow (`figure_ids` = ids or `pending`); it calls BrickLink's price guide API (OAuth 1.0a, sold last
  6 months, used/new per condition, GBP; median + 25–75% range; falls back to asking prices), writes `value`,
  `valuationAttemptAt` and any `valuationError`, commits, and requests a Pages build. The site polls for
  `valuationAttemptAt` to change. Without BrickLink secrets it sets `valuationRequested: true` instead
  (owner is buying an item to unlock a BrickLink seller account → API keys; as of 2026-12-01). Needs repo secrets `BL_CONSUMER_KEY`, `BL_CONSUMER_SECRET`, `BL_TOKEN`,
  `BL_TOKEN_SECRET`, and the owner's fine-grained token needs **Actions: Read and write** as well as Contents.
- Tests: `npm install` then `npm test` (price script unit tests + jsdom test of the whole site). Run before pushing.
- **Whenever `app.js` or `styles.css` change, bump the `?v=N` on both in `collection.html`.**
  GitHub Pages caches files for 10 min; without the bump, browsers run new HTML with old JS.
- Must work on iPhone Safari (iOS 15.4+): keep inputs ≥16px, no `display:none` file inputs, test at phone width.
- The repo must stay **public** (free GitHub Pages). If the site 404s, check visibility and Pages status first.

## Figure schema (`data/collection.json` → `figures[]`)
```json
{
  "id": "fig-xxxx", "photo": "photos/fig-xxxx.jpg",
  "name": "Luke Skywalker (Tatooine)", "itemId": "sw0778",
  "theme": "Star Wars", "year": 2017,
  "condition": "used-complete | used-incomplete | new",
  "quantity": 1,
  "status": "pending | valued",
  "idConfidence": "high | medium | low",
  "value": { "amount": 4.5, "low": 3.0, "high": 6.0,
             "source": "BrickLink 6-month sold avg (used, UK/EU)", "date": "YYYY-MM-DD" },
  "notes": "", "added": "YYYY-MM-DD"
}
```
`value.amount` is the value of ONE figure in GBP; the site multiplies by `quantity`.

## Valuing workflow ("value my new minifigs")
1. `git pull` first — the site commits uploads directly to GitHub.
2. For each figure with `status: "pending"`, and **every** figure with `valuationRequested: true` — queued by
   the £ button or by "↻ Revalue all" while BrickLink keys aren't set up; on an already-valued figure it means
   "refresh this price" — or, when asked, all figures for a refresh:
   - Read the photo and identify it. Use the owner's `name`/`notes` as hints.
     Fill `name`, `itemId` (BrickLink minifig ID), `theme`, `year`, `idConfidence`.
     The site groups the gallery by `theme`, so use consistent names: "Star Wars", "Marvel",
     "DC Super Heroes", "Harry Potter", "Ninjago", "City", "Collectible Minifigures", "Disney"… (not
     BrickLink's combined "Super Heroes"; split Marvel vs DC). Empty theme shows as "Unsorted".
     If unsure, give the best match with `idConfidence: "low"` and say so in `notes`.
   - Research current price, matching `condition` (used vs new). Prefer BrickLink
     price guide (last 6 months sold), cross-check BrickEconomy. Convert to GBP.
     Record `amount` (typical), `low`/`high`, `source`, `date` (today), set `status: "valued"`,
     and remove `valuationRequested` / `valuationError`.
   - Respect values marked `"source": "Set manually"` unless asked to override.
3. Validate JSON (`node -e "JSON.parse(require('fs').readFileSync('data/collection.json'))"`),
   commit with a clear message, push. Pages redeploys in ~1 minute.
4. Report a short table: figure, ID, value, confidence, plus new collection total.
