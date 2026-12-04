---
name: value-minifigs
description: Identify and value minifigs in data/collection.json — use when asked to "value my new minifigs", revalue/refresh prices, identify a figure, or handle figures with valuationRequested. Includes the figure schema.
---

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
