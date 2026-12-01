# Minifig Vault — notes for Claude

Static site (no build step) hosted on GitHub Pages from the `main` branch root.
The owner is new to coding: explain steps in plain English, and you have standing
authority to commit, push, merge and deploy this repo.

## Files
- `index.html`, `styles.css`, `app.js` — the whole site.
- `data/collection.json` — the collection (single source of truth).
- `photos/` — one JPEG per minifig, named `<figure id>.jpg`. Uploaded by the site via the GitHub API.
- `data/auth.json` — the owner's fine-grained GitHub token encrypted with their site password
  (PBKDF2-SHA256 600k → AES-256-GCM), created from ⚙ Settings. Never edit or delete it by hand;
  without a password set, devices connect by pasting the token in ⚙ Settings.
- **Whenever `app.js` or `styles.css` change, bump the `?v=N` on both in `index.html`.**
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
2. For each figure with `status: "pending"` (or when asked, all figures for a refresh):
   - Read the photo and identify it. Use the owner's `name`/`notes` as hints.
     Fill `name`, `itemId` (BrickLink minifig ID), `theme`, `year`, `idConfidence`.
     If unsure, give the best match with `idConfidence: "low"` and say so in `notes`.
   - Research current price, matching `condition` (used vs new). Prefer BrickLink
     price guide (last 6 months sold), cross-check BrickEconomy. Convert to GBP.
     Record `amount` (typical), `low`/`high`, `source`, `date` (today), set `status: "valued"`.
   - Respect values marked `"source": "Set manually"` unless asked to override.
3. Validate JSON (`node -e "JSON.parse(require('fs').readFileSync('data/collection.json'))"`),
   commit with a clear message, push. Pages redeploys in ~1 minute.
4. Report a short table: figure, ID, value, confidence, plus new collection total.
