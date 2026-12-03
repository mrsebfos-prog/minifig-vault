// Values minifigs using BrickLink's official price guide API.
// Run by the "Value minifigs" GitHub Action when the £ button is pressed on the site.
//
// Env:
//   BL_CONSUMER_KEY, BL_CONSUMER_SECRET, BL_TOKEN, BL_TOKEN_SECRET  — BrickLink API credentials (GitHub secrets)
//   FIGURE_IDS  — comma-separated figure ids, "pending" for every identified, not-yet-valued figure,
//                 or "all" to revalue every identified figure (skips prices the owner set manually)
//   NO_GIT=1    — write data/collection.json only (for local testing); default commits and pushes
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const API = 'https://api.bricklink.com/api/store/v1';
const DATA = 'data/collection.json';

/* ---------- OAuth 1.0a (HMAC-SHA1), as BrickLink requires ---------- */
export const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function oauthHeader(method, url, params, creds,
  nonce = crypto.randomBytes(16).toString('hex'),
  timestamp = Math.floor(Date.now() / 1000).toString()) {
  const oauth = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp,
    oauth_token: creds.token,
    oauth_version: '1.0',
  };
  const pairs = Object.entries({ ...params, ...oauth }).map(([k, v]) => [pct(k), pct(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const paramStr = pairs.map(([k, v]) => `${k}=${v}`).join('&');
  const base = [method.toUpperCase(), pct(url), pct(paramStr)].join('&');
  const key = `${pct(creds.consumerSecret)}&${pct(creds.tokenSecret)}`;
  oauth.oauth_signature = crypto.createHmac('sha1', key).update(base).digest('base64');
  return 'OAuth ' + Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(', ');
}

/* ---------- Price guide ---------- */
export async function priceGuide(itemNo, newOrUsed, guideType, creds, fetchImpl = fetch) {
  const url = `${API}/items/MINIFIG/${pct(itemNo)}/price`;
  const query = { guide_type: guideType, new_or_used: newOrUsed, currency_code: 'GBP' };
  const qs = Object.entries(query).map(([k, v]) => `${pct(k)}=${pct(v)}`).join('&');
  const res = await fetchImpl(`${url}?${qs}`, { headers: { Authorization: oauthHeader('GET', url, query, creds) } });
  let j;
  try { j = await res.json(); } catch { throw new Error(`BrickLink returned HTTP ${res.status}`); }
  const code = j && j.meta && j.meta.code;
  if (code !== 200) {
    const why = (j && j.meta && (j.meta.description || j.meta.message)) || `HTTP ${res.status}`;
    throw new Error(`BrickLink: ${why}`);
  }
  return j.data;
}

const round2 = (n) => Math.round(n * 100) / 100;

// Typical value = median unit price; range = 25th–75th percentile (ignores freak outliers).
export function summarise(d) {
  const units = [];
  for (const p of (d && d.price_detail) || []) {
    const u = parseFloat(p.unit_price);
    const q = Math.min(Math.max(1, Number(p.quantity) || 1), 50);
    if (Number.isFinite(u) && u > 0) for (let i = 0; i < q; i++) units.push(u);
  }
  units.sort((a, b) => a - b);
  if (units.length) {
    const at = (f) => units[Math.round(f * (units.length - 1))];
    return { amount: round2(at(0.5)), low: round2(at(0.25)), high: round2(at(0.75)), n: units.length };
  }
  const avg = parseFloat(d && (d.qty_avg_price || d.avg_price));
  if (avg > 0) {
    return { amount: round2(avg), low: round2(parseFloat(d.min_price) || avg), high: round2(parseFloat(d.max_price) || avg), n: Number(d.total_quantity) || 0 };
  }
  return null;
}

export async function valueFigure(f, creds, fetchImpl = fetch) {
  if (!f.itemId) return { error: 'No BrickLink ID yet. Identify the figure first.' };
  const nu = f.condition === 'new' ? 'N' : 'U';
  const label = nu === 'N' ? 'new' : 'used';
  const today = new Date().toISOString().slice(0, 10);
  const sold = summarise(await priceGuide(f.itemId, nu, 'sold', creds, fetchImpl));
  if (sold && sold.n > 0) {
    return { value: { amount: sold.amount, low: sold.low, high: sold.high, source: `BrickLink sold, last 6 months (${label}, ${sold.n} sales)`, date: today } };
  }
  const stock = summarise(await priceGuide(f.itemId, nu, 'stock', creds, fetchImpl));
  if (stock) {
    return { value: { amount: stock.amount, low: stock.low, high: stock.high, source: `BrickLink asking prices (${label}, ${stock.n} for sale; no recent sales)`, date: today } };
  }
  return { error: `BrickLink has no ${label} sales or listings for ${f.itemId}.` };
}

/* ---------- Apply results and commit ---------- */
function applyResults(results) {
  const col = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const now = new Date().toISOString();
  for (const [id, r] of Object.entries(results)) {
    const f = col.figures.find((x) => x.id === id);
    if (!f) continue;
    f.valuationAttemptAt = now;
    if (r.value) {
      f.value = r.value;
      f.status = 'valued';
      delete f.valuationError;
      delete f.valuationRequested;
    } else if (r.queued) {
      // No BrickLink keys yet: leave it for Claude to value ("value my new minifigs").
      f.valuationRequested = true;
      delete f.valuationError;
    } else {
      f.valuationError = r.error;
    }
  }
  fs.writeFileSync(DATA, JSON.stringify(col, null, 2) + '\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd) => execSync(cmd, { stdio: 'inherit' });

async function main() {
  const creds = {
    consumerKey: process.env.BL_CONSUMER_KEY, consumerSecret: process.env.BL_CONSUMER_SECRET,
    token: process.env.BL_TOKEN, tokenSecret: process.env.BL_TOKEN_SECRET,
  };
  const haveCreds = Object.values(creds).every(Boolean);
  const request = String(process.env.FIGURE_IDS || 'pending').trim();
  const col = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const isManual = (f) => f.value && f.value.source === 'Set manually';
  const ids = request === 'pending'
    ? col.figures.filter((f) => f.status !== 'valued' && f.itemId).map((f) => f.id)
    : request === 'all' // "Revalue all": every identified figure except owner-set prices
      ? col.figures.filter((f) => f.itemId && !isManual(f)).map((f) => f.id)
      : request.split(',').map((s) => s.trim()).filter((s) => /^[\w-]{1,64}$/.test(s));
  console.log(`Valuing ${ids.length} figure(s): ${ids.join(', ') || '(none)'}`);
  if (!ids.length) return;

  const results = {};
  for (const id of ids) {
    const f = col.figures.find((x) => x.id === id);
    if (!f) { console.log(`- ${id}: not found, skipped`); continue; }
    if (!haveCreds) {
      results[id] = { queued: true };
    } else {
      try {
        results[id] = await valueFigure(f, creds);
      } catch (e) {
        results[id] = { error: e.message };
      }
      await sleep(300); // be gentle with the API
    }
    const r = results[id];
    console.log(`- ${id} (${f.itemId || 'no ID'}): ${r.value ? `£${r.value.amount} [${r.value.source}]` : r.queued ? 'queued for Claude (no BrickLink keys yet)' : `ERROR ${r.error}`}`);
  }

  if (process.env.NO_GIT) { applyResults(results); return; }
  // Re-apply onto the latest commit each attempt, so uploads made meanwhile are never lost.
  for (let attempt = 1; attempt <= 4; attempt++) {
    sh('git fetch -q origin main');
    sh('git reset -q --hard origin/main');
    applyResults(results);
    sh(`git add ${DATA}`);
    try { execSync('git diff --cached --quiet'); console.log('No changes to commit.'); return; } catch { /* has changes */ }
    const valued = Object.values(results).filter((r) => r.value).length;
    const msg = haveCreds
      ? `Value ${valued} of ${Object.keys(results).length} minifig(s) via BrickLink`
      : `Queue ${Object.keys(results).length} minifig(s) for Claude to value`;
    sh(`git commit -q -m "${msg}"`);
    try { sh('git push -q origin HEAD:main'); return; } catch (e) {
      if (attempt === 4) throw e;
      await sleep(3000 * attempt);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
