'use strict';

/* Minifig Vault — a static site that stores its data in its own GitHub repo.
 * Viewing works for anyone. Adding/editing needs a GitHub fine-grained token
 * (stored only in this browser's localStorage) with Contents read/write. */

const $ = (s) => document.querySelector(s);
const CFG_KEY = 'minifigVault.cfg';
// One page, two collections: collection.html = minifigs, collection.html?c=sets = LEGO sets.
const IS_SETS = new URLSearchParams(location.search).get('c') === 'sets';
const DATA_PATH = IS_SETS ? 'data/sets.json' : 'data/collection.json';
const W = IS_SETS
  ? { one: 'set', many: 'sets', One: 'Set', Many: 'Sets' }
  : { one: 'minifig', many: 'minifigs', One: 'Minifig', Many: 'Minifigs' };
const plural = (n) => `${n} ${n === 1 ? W.one : W.many}`;
// sets.json keeps its list under "sets"; inside the app both kinds use data.figures.
const fromFile = (d) => {
  if (!IS_SETS) return d;
  const { sets, ...rest } = d || {};
  return { currency: 'GBP', ...rest, figures: Array.isArray(sets) ? sets : [] };
};
const toFile = (d) => {
  if (!IS_SETS) return d;
  const { figures, ...rest } = d;
  return { ...rest, sets: figures };
};

let data = { currency: 'GBP', figures: [] };
const previews = {}; // photo path -> data URL, for photos uploaded this session

/* ---------- Config ---------- */
function detectRepo() {
  const h = location.hostname;
  if (h.endsWith('.github.io')) {
    const owner = h.split('.')[0];
    const seg = location.pathname.split('/').filter(Boolean)[0];
    return { owner, repo: seg || `${owner}.github.io` };
  }
  return { owner: '', repo: '' };
}
function loadCfg() {
  let c = {};
  let sessionToken = '';
  try { c = JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch { /* storage unavailable */ }
  try { sessionToken = sessionStorage.getItem(CFG_KEY + '.token') || ''; } catch { /* ignore */ }
  const d = detectRepo();
  return { owner: c.owner || d.owner, repo: c.repo || d.repo, branch: c.branch || 'main', token: c.token || sessionToken };
}
// remember=false keeps the token only until this browser tab is closed.
function saveCfg(c, remember = true) {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(remember ? c : { ...c, token: '' })); } catch { /* ignore */ }
  try {
    if (c.token) sessionStorage.setItem(CFG_KEY + '.token', c.token);
    else sessionStorage.removeItem(CFG_KEY + '.token');
  } catch { /* ignore */ }
}
let cfg = loadCfg();
const connected = () => Boolean(cfg.token && cfg.owner && cfg.repo);

/* ---------- GitHub API ---------- */
async function gh(path, opts = {}) {
  const headers = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`https://api.github.com/repos/${cfg.owner}/${cfg.repo}/${path}`, {
    ...opts, headers, cache: 'no-store',
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* not json */ }
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}
function b64FromText(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function textFromB64(b) {
  return new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
}
async function fetchRemoteData() {
  try {
    const j = await gh(`contents/${DATA_PATH}?ref=${encodeURIComponent(cfg.branch)}`);
    return { data: fromFile(JSON.parse(textFromB64(j.content))), sha: j.sha };
  } catch (e) {
    // No sets file yet: start empty; the first save creates it.
    if (IS_SETS && e.status === 404) return { data: fromFile({}), sha: undefined };
    throw e;
  }
}
/* Re-read the latest data from GitHub, apply the change, and commit it.
 * Retries if someone else (e.g. Claude) committed in between. */
async function commitData(mutate, message) {
  for (let attempt = 0; ; attempt++) {
    const remote = await fetchRemoteData();
    mutate(remote.data);
    try {
      await gh(`contents/${DATA_PATH}`, {
        method: 'PUT',
        body: JSON.stringify({
          message,
          content: b64FromText(JSON.stringify(toFile(remote.data), null, 2) + '\n'),
          sha: remote.sha,
          branch: cfg.branch,
        }),
      });
      data = remote.data;
      return;
    } catch (e) {
      if (!(e.status === 409 || e.status === 422) || attempt >= 2) throw e;
    }
  }
}
async function putPhoto(path, dataUrl, message) {
  const content = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return gh(`contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, content, branch: cfg.branch }) });
}
// Create or overwrite a file (looks up the existing version first).
async function putFileB64(path, content, message) {
  let sha;
  try { sha = (await gh(`contents/${path}?ref=${encodeURIComponent(cfg.branch)}`)).sha; } catch (e) { if (e.status !== 404) throw e; }
  return gh(`contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, content, sha, branch: cfg.branch }) });
}
const putTextFile = (path, text, message) => putFileB64(path, b64FromText(text), message);
async function deletePhoto(path, message) {
  try {
    const f = await gh(`contents/${path}?ref=${encodeURIComponent(cfg.branch)}`);
    await gh(`contents/${path}`, { method: 'DELETE', body: JSON.stringify({ message, sha: f.sha, branch: cfg.branch }) });
  } catch (e) {
    if (e.status !== 404) throw e;
  }
}

/* ---------- Password lock ----------
 * data/auth.json holds the GitHub token encrypted with the owner's password
 * (PBKDF2-SHA256 → AES-256-GCM). The password itself is never stored. */
const AUTH_PATH = 'data/auth.json';
const PBKDF2_ITER = 600000;
let authBlob = null;

const bytesToB64 = (u8) => btoa(String.fromCharCode(...u8));
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}
async function encryptToken(token, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITER);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)));
  return {
    v: 1, kdf: 'PBKDF2-SHA256', iter: PBKDF2_ITER, cipher: 'AES-256-GCM',
    owner: cfg.owner, repo: cfg.repo,
    salt: bytesToB64(salt), iv: bytesToB64(iv), ct: bytesToB64(ct),
  };
}
async function decryptToken(blob, password) {
  const key = await deriveKey(password, b64ToBytes(blob.salt), blob.iter);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(blob.iv) }, key, b64ToBytes(blob.ct));
  return new TextDecoder().decode(pt);
}
async function loadAuth() {
  try {
    const res = await fetch(`${AUTH_PATH}?t=${Date.now()}`, { cache: 'no-store' });
    authBlob = res.ok ? await res.json() : null;
  } catch { authBlob = null; }
}

function updateLockUI() {
  $('#btnAdd').hidden = !connected();
  $('#btnLock').textContent = connected() ? '🔓 Lock' : '🔒 Unlock';
  $('#btnLock').title = connected() ? 'Stop editing on this device' : 'Unlock editing';
}

/* ---------- Loading ---------- */
async function loadData() {
  if (connected()) {
    try {
      data = (await fetchRemoteData()).data;
      return;
    } catch (e) {
      showBanner(`Couldn't load from GitHub (${e.message}). Showing the published copy instead — check ⚙ Settings.`);
    }
  }
  const res = await fetch(`${DATA_PATH}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) {
    if (IS_SETS && res.status === 404) { data = fromFile({}); return; }
    throw new Error(`Couldn't load ${DATA_PATH}`);
  }
  data = fromFile(await res.json());
}

/* ---------- Helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => new Intl.NumberFormat('en-GB', { style: 'currency', currency: data.currency || 'GBP' }).format(n || 0);
const qtyOf = (f) => Math.max(1, Number(f.quantity) || 1);
const unitValue = (f) => (f.value && typeof f.value.amount === 'number' ? f.value.amount : null);
const totalValue = (f) => (unitValue(f) ?? 0) * qtyOf(f);
const isValued = (f) => unitValue(f) !== null;
const displayName = (f) => f.name || `Unidentified ${W.one}`;
const today = () => new Date().toISOString().slice(0, 10);
const newId = () => `${IS_SETS ? 'set' : 'fig'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const COND = { 'used-complete': 'Used – complete', 'used-incomplete': 'Used – incomplete', new: 'New / sealed' };

const photoPaths = (f) => (f.photos ? ['front', 'side', 'back'].map((s) => f.photos[s]).filter(Boolean) : [f.photo].filter(Boolean));
const rawUrl = (path) => (cfg.owner && cfg.repo ? `https://raw.githubusercontent.com/${cfg.owner}/${cfg.repo}/${cfg.branch}/${path}` : '');
// Show a photo; if the site hasn't redeployed yet, fall back to the raw file on GitHub.
function setPhoto(img, path) {
  img.onerror = () => {
    img.onerror = null;
    const raw = path && rawUrl(path);
    if (raw) img.src = raw;
  };
  img.src = previews[path] || path || '';
}
async function photoBlob(path) {
  if (previews[path]) return dataUrlToBlob(previews[path]);
  for (const url of [path, rawUrl(path)].filter(Boolean)) {
    try {
      const r = await fetch(`${url}?t=${Date.now()}`);
      if (r.ok) return await r.blob();
    } catch { /* try next */ }
  }
  throw new Error("Couldn't load the photo.");
}

/* ---------- Image search (Brickognize) ---------- */
const IDENT_URL = `https://api.brickognize.com/predict/${IS_SETS ? 'sets' : 'figs'}/`;
const dataUrlToBlob = (u) => fetch(u).then((r) => r.blob());
const confidenceOf = (s) => (s >= 0.8 ? 'high' : s >= 0.5 ? 'medium' : 'low');

// BrickLink lumps Marvel and DC together as "Super Heroes / <series>" — split them by series/name.
const DC_WORDS = /batman|superman|justice league|wonder woman|aquaman|green lantern|flash|shazam|suicide squad|harley|joker|teen titans|super friends|dc |dc$|^dc|robin|catwoman|cyborg|gotham|lex luthor|darkseid|supergirl/i;
const MARVEL_WORDS = /marvel|avengers|spider|iron man|captain america|hulk|thor|x-men|guardians|black panther|doctor strange|ant-man|eternals|shang-chi|wakanda|deadpool|venom|loki|wolverine|fantastic four|inhumans|what if/i;
function themeFromCategory(category, name = '') {
  const parts = String(category || '').split(' / ');
  const top = parts[0] || '';
  if (top !== 'Super Heroes') return top;
  const hint = `${parts.slice(1).join(' ')} ${name}`;
  if (DC_WORDS.test(hint)) return 'DC Super Heroes';
  if (MARVEL_WORDS.test(hint)) return 'Marvel';
  return 'Super Heroes';
}
const COMMON_THEMES = ['Star Wars', 'Marvel', 'DC Super Heroes', 'Harry Potter', 'Ninjago', 'City', 'Collectible Minifigures',
  'Disney', 'Jurassic World', 'The Lord of the Rings', 'Indiana Jones', 'Minecraft', 'Castle', 'Pirates', 'Space', 'Friends'];
const UNSORTED = 'Unsorted';
const themeOf = (f) => (f.theme && f.theme.trim()) || UNSORTED;

async function identify(blob) {
  const fd = new FormData();
  fd.append('query_image', blob, `${W.one}.jpg`);
  const res = await fetch(IDENT_URL, { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`Image search failed (${res.status})`);
  const j = await res.json();
  return (j.items || []).slice(0, 5).map((it) => ({
    id: it.id, name: it.name, img: it.img_url, score: it.score || 0,
    theme: themeFromCategory(it.category, it.name),
  }));
}
// state: { status: 'searching'|'done'|'error', matches: [], itemId }
function renderMatches(box, state, onPick) {
  box.innerHTML = '';
  if (!state || state.status === 'idle') return;
  if (state.status === 'searching') { box.innerHTML = '<p class="hint small">🔍 Searching for matches…</p>'; return; }
  if (state.status === 'error') { box.innerHTML = '<p class="hint small">Image search is unavailable right now. Type a name, or leave it for Claude.</p>'; return; }
  if (!state.matches.length) { box.innerHTML = '<p class="hint small">No matches found. Type a name, or leave it for Claude.</p>'; return; }
  for (const m of state.matches) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'match' + (state.itemId === m.id ? ' on' : '');
    b.innerHTML = '<img alt="" loading="lazy"><span class="m-name"></span><span class="m-meta"></span>';
    b.querySelector('img').src = m.img;
    b.querySelector('.m-name').textContent = m.name;
    b.querySelector('.m-meta').textContent = `${m.id} · ${Math.round(m.score * 100)}%`;
    b.addEventListener('click', () => onPick(state.itemId === m.id ? null : m));
    box.appendChild(b);
  }
}
function applyMatch(state, m) {
  if (m) Object.assign(state, { name: m.name, itemId: m.id, theme: m.theme, idConfidence: confidenceOf(m.score) });
  else Object.assign(state, { name: '', itemId: '', theme: '', idConfidence: null });
}

let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function showBanner(html) {
  const b = $('#banner');
  b.innerHTML = html;
  b.hidden = !html;
}

/* ---------- Rendering ---------- */
function renderStats() {
  const figs = data.figures;
  const count = figs.reduce((a, f) => a + qtyOf(f), 0);
  const valued = figs.filter(isValued);
  const pending = figs.length - valued.length;
  const total = figs.reduce((a, f) => a + totalValue(f), 0);
  const top = valued.slice().sort((a, b) => unitValue(b) - unitValue(a))[0];
  const avg = valued.length ? total / valued.reduce((a, f) => a + qtyOf(f), 0) : 0;
  const lastValued = valued.map((f) => f.value.date).filter(Boolean).sort().pop();

  $('#stats').innerHTML = `
    <div class="stat hero"><div class="label">Collection value</div><div class="num">${money(total)}</div>
      <div class="sub">${lastValued ? `Prices checked up to ${esc(lastValued)}` : 'Not valued yet'}</div>
      ${connected() && revaluable().length
        ? `<button type="button" class="btn small-btn revalue-btn" id="btnRevalueAll"${valuing.size ? ' disabled' : ''}>${valuing.size ? 'Valuing…' : '↻ Revalue all'}</button>`
        : ''}</div>
    <div class="stat"><div class="label">${W.Many}</div><div class="num">${count}</div>
      <div class="sub">${figs.length} unique</div></div>
    <div class="stat"><div class="label">Awaiting valuation</div><div class="num">${pending}</div>
      <div class="sub">${pending ? 'Tap £ to value these' : 'All valued'}</div></div>
    <div class="stat"><div class="label">Most valuable</div><div class="num">${top ? money(unitValue(top)) : '—'}</div>
      <div class="sub">${top ? esc(displayName(top)) : `Average ${money(avg)}`}</div></div>`;
}

// Themes in display order: alphabetical, with "Unsorted" last.
function themeNames(figs) {
  return [...new Set(figs.map(themeOf))].sort((a, b) =>
    (a === UNSORTED) - (b === UNSORTED) || a.localeCompare(b));
}

let currentTheme = 'all';
function renderThemeFilter() {
  const themes = themeNames(data.figures);
  if (currentTheme !== 'all' && !themes.includes(currentTheme)) currentTheme = 'all';
  const box = $('#themeChips');
  box.innerHTML = '';
  box.hidden = themes.length < 2 && currentTheme === 'all';
  const count = (t) => data.figures.filter((f) => t === 'all' || themeOf(f) === t).reduce((a, f) => a + qtyOf(f), 0);
  for (const t of ['all', ...themes]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (t === currentTheme ? ' on' : '');
    b.setAttribute('aria-pressed', String(t === currentTheme));
    b.innerHTML = `${esc(t === 'all' ? 'All' : t)} <span class="chip-n">${count(t)}</span>`;
    b.addEventListener('click', () => { currentTheme = t; renderThemeFilter(); renderGrid(); });
    box.appendChild(b);
  }
  // Suggestions for the Theme box when editing a figure.
  $('#themeList').innerHTML = [...new Set([...themes.filter((t) => t !== UNSORTED), ...COMMON_THEMES])]
    .map((t) => `<option value="${esc(t)}">`).join('');
}

function filteredFigures() {
  const q = $('#search').value.trim().toLowerCase();
  const theme = currentTheme;
  const status = $('#statusFilter').value;
  const sort = $('#sort').value;
  const list = data.figures.filter((f) => {
    if (theme !== 'all' && themeOf(f) !== theme) return false;
    if (status === 'valued' && !isValued(f)) return false;
    if (status === 'pending' && isValued(f)) return false;
    if (!q) return true;
    return [f.name, f.itemId, f.theme, f.notes, f.year].some((v) => String(v ?? '').toLowerCase().includes(q));
  });
  const cmp = {
    'value-desc': (a, b) => (unitValue(b) ?? -1) - (unitValue(a) ?? -1),
    'value-asc': (a, b) => (unitValue(a) ?? Infinity) - (unitValue(b) ?? Infinity),
    name: (a, b) => displayName(a).localeCompare(displayName(b)),
    newest: (a, b) => String(b.added).localeCompare(String(a.added)),
    oldest: (a, b) => String(a.added).localeCompare(String(b.added)),
  }[sort];
  return list.sort(cmp);
}

const GROUP_KEY = 'minifigVault.groupBy';
try { const g = localStorage.getItem(GROUP_KEY); if (g) $('#groupBy').value = g; } catch { /* ignore */ }
$('#groupBy').addEventListener('change', (e) => {
  try { localStorage.setItem(GROUP_KEY, e.target.value); } catch { /* ignore */ }
});

function renderGrid() {
  const root = $('#grid');
  const list = filteredFigures();
  root.innerHTML = '';
  $('#empty').hidden = data.figures.length > 0;
  if (data.figures.length && !list.length) {
    root.innerHTML = `<p class="hint">No ${W.many} match your filters.</p>`;
    return;
  }
  const grouped = $('#groupBy').value === 'theme';
  const groups = grouped
    ? themeNames(list).map((t) => [t, list.filter((f) => themeOf(f) === t)])
    : [[null, list]];
  for (const [theme, figs] of groups) {
    const section = document.createElement('section');
    section.className = 'group';
    if (theme) {
      const n = figs.reduce((a, f) => a + qtyOf(f), 0);
      const total = figs.reduce((a, f) => a + totalValue(f), 0);
      section.innerHTML = `<h2 class="group-h"><span class="group-name">${esc(theme)}</span>`
        + `<span class="group-meta">${plural(n)} · ${money(total)}</span></h2>`;
    }
    const grid = document.createElement('div');
    grid.className = 'grid';
    for (const f of figs) grid.appendChild(makeCard(f));
    section.appendChild(grid);
    root.appendChild(section);
  }
}

function makeCard(f) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card';
    const meta = [f.itemId, f.theme, f.year].filter(Boolean).map(esc).join(' · ');
    const val = valuing.has(f.id)
      ? `<span class="badge valuing">Valuing…</span>`
      : isValued(f)
        ? `<span class="val">${money(totalValue(f))}</span>`
        : f.valuationRequested
          ? `<span class="badge valuing">Queued for Claude</span>`
          : `<span class="badge pending">Awaiting valuation</span>`;
    card.innerHTML = `
      <div class="ph"><img loading="lazy" alt=""></div>
      <div class="body">
        <div class="name">${esc(displayName(f))}</div>
        <div class="meta">${meta || esc(COND[f.condition] || '')}</div>
        <div class="foot">${val}${qtyOf(f) > 1 ? `<span class="badge qty">×${qtyOf(f)}</span>` : ''}</div>
      </div>`;
    const img = card.querySelector('img');
    img.alt = displayName(f);
    setPhoto(img, f.photo);
    card.addEventListener('click', () => openEdit(f.id));
    return card;
}

function render() {
  updateLockUI();
  renderStats();
  renderThemeFilter();
  renderGrid();
  const valuable = pendingToValue().length;
  const allBtn = $('#btnValueAll');
  allBtn.hidden = !connected() || !valuable;
  if (!allBtn.disabled) allBtn.textContent = `£ Value ${valuable} pending`;
  const open = $('#dlgEdit').open && data.figures.find((x) => x.id === editingId);
  if (open) renderEditValue(open);
}

/* ---------- Dialog plumbing ---------- */
document.querySelectorAll('dialog').forEach((d) => {
  d.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => d.close()));
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
});
function requireConnection() {
  if (connected()) return true;
  if (authBlob) openUnlock();
  else openSettings(`To add or edit ${W.many} from this device, connect it to GitHub first.`);
  return false;
}

/* ---------- Lock / unlock ---------- */
function openUnlock() {
  $('#formUnlock').reset();
  $('#unlockStatus').textContent = '';
  $('#dlgUnlock').showModal();
  $('#unlockPw').focus();
}
$('#btnLock').addEventListener('click', () => {
  if (connected()) {
    cfg = { ...cfg, token: '' };
    saveCfg(cfg);
    render();
    toast('Locked — this device is now view-only.');
  } else if (authBlob) {
    openUnlock();
  } else {
    openSettings('No site password has been set yet. Connect with your GitHub token, and set a password below.');
  }
});
$('#formUnlock').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#btnUnlockGo');
  setBusy(btn, true, 'Unlocking…');
  $('#unlockStatus').textContent = '';
  try {
    let token;
    try {
      token = await decryptToken(authBlob, $('#unlockPw').value);
    } catch {
      throw new Error('Wrong password.');
    }
    cfg = { ...cfg, owner: cfg.owner || authBlob.owner, repo: cfg.repo || authBlob.repo, token };
    saveCfg(cfg, $('#unlockRemember').checked);
    $('#dlgUnlock').close();
    await loadData();
    render();
    toast(`Unlocked — you can now add and edit ${W.many}.`);
  } catch (err) {
    $('#unlockStatus').textContent = err.message;
  } finally {
    setBusy(btn, false, 'Unlock');
  }
});
function setBusy(btn, busy, label) {
  btn.disabled = busy;
  if (label) btn.textContent = label;
}

/* ---------- Add ---------- */
const SLOTS = ['front', 'side', 'back'];
// Minifigs need front, side and back; a set needs one photo (box or built), the other two are optional.
const REQUIRED = IS_SETS ? ['front'] : SLOTS;
let addState = null;

function resizeImage(file, max = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * s);
      c.height = Math.round(img.naturalHeight * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Couldn't read ${file.name} — try a JPG or PNG.`)); };
    img.src = url;
  });
}

function resetAdd() {
  addState = { photos: {}, name: '', itemId: '', theme: '', idConfidence: null, matches: [], status: 'idle', gen: 0 };
  document.querySelectorAll('.slot').forEach((el) => {
    el.classList.remove('filled');
    const img = el.querySelector('img');
    img.hidden = true;
    img.removeAttribute('src');
    el.querySelector('input').value = '';
  });
  $('#addName').value = '';
  $('#addNotes').value = '';
  $('#addQty').value = 1;
  drawAddMatches();
  updateAddButtons();
}
function updateAddButtons() {
  const missing = REQUIRED.filter((s) => !addState.photos[s]);
  $('#btnAddSave').disabled = missing.length > 0;
  $('#btnAddNext').disabled = missing.length > 0;
  $('#addNeed').textContent = IS_SETS
    ? (missing.length ? 'Still needed: a photo of the set (box or built model).' : '✓ Photo ready. Extra photos are optional.')
    : (missing.length ? `Still needed: ${missing.join(', ')} photo${missing.length > 1 ? 's' : ''}.` : '✓ All three photos ready.');
}
function drawAddMatches() {
  renderMatches($('#addMatches'), addState, (m) => {
    applyMatch(addState, m);
    $('#addName').value = addState.name;
    drawAddMatches();
  });
}
async function runAddSearch(dataUrl) {
  const st = addState;
  const gen = ++st.gen;
  st.status = 'searching';
  drawAddMatches();
  try {
    const matches = await identify(await dataUrlToBlob(dataUrl));
    if (st !== addState || gen !== st.gen) return; // a newer photo or figure replaced this one
    st.matches = matches;
    st.status = 'done';
    const top = matches[0];
    if (top && top.score >= 0.6 && !$('#addName').value.trim()) {
      applyMatch(st, top);
      $('#addName').value = st.name;
    }
  } catch (e) {
    if (st !== addState || gen !== st.gen) return;
    console.error(e);
    st.status = 'error';
  }
  drawAddMatches();
}
async function setSlot(slot, file) {
  if (!file) return;
  try {
    const dataUrl = await resizeImage(file);
    addState.photos[slot] = dataUrl;
    const el = document.querySelector(`.slot[data-slot="${slot}"]`);
    const img = el.querySelector('img');
    img.src = dataUrl;
    img.hidden = false;
    el.classList.add('filled');
    updateAddButtons();
    if (slot === 'front') runAddSearch(dataUrl);
  } catch (e) {
    toast(e.message);
  }
}

document.querySelectorAll('.slot').forEach((el) => {
  const slot = el.dataset.slot;
  el.querySelector('input').addEventListener('change', (e) => setSlot(slot, e.target.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.remove('over'); }));
  el.addEventListener('drop', (e) => setSlot(slot, e.dataTransfer.files[0]));
});
$('#addName').addEventListener('input', (e) => {
  addState.name = e.target.value;
  if (!e.target.value.trim()) { applyMatch(addState, null); drawAddMatches(); }
});
$('#btnAdd').addEventListener('click', () => {
  if (!requireConnection()) return;
  resetAdd();
  $('#dlgAdd').showModal();
});

async function saveNewFigure(keepOpen) {
  const st = addState;
  if (REQUIRED.some((s) => !st.photos[s])) { toast(IS_SETS ? 'Please add a photo of the set.' : 'Please add front, side and back photos.'); return; }
  const label = keepOpen ? $('#btnAddNext') : $('#btnAddSave');
  const original = label.textContent;
  $('#btnAddSave').disabled = true;
  $('#btnAddNext').disabled = true;
  try {
    const id = newId();
    const photos = {};
    const used = SLOTS.filter((s) => st.photos[s]);
    for (const [i, s] of used.entries()) {
      label.textContent = `Uploading ${i + 1}/${used.length}…`;
      photos[s] = `photos/${id}-${s}.jpg`;
      await putPhoto(photos[s], st.photos[s], `Add ${s} photo for ${id}`);
      previews[photos[s]] = st.photos[s];
    }
    label.textContent = 'Saving…';
    const fig = {
      id, photo: photos.front, photos,
      name: $('#addName').value.trim(), itemId: st.itemId, theme: st.theme, year: null,
      condition: $('#addCond').value,
      quantity: Math.max(1, parseInt($('#addQty').value, 10) || 1),
      status: 'pending', value: null, notes: $('#addNotes').value.trim(), added: today(),
    };
    if (st.itemId) { fig.idConfidence = st.idConfidence; fig.idSource = 'Brickognize'; }
    // Sets are valued by Claude (no automatic price lookup), so just queue them in the same save.
    const queueSet = IS_SETS && $('#addAutoValue').checked;
    if (queueSet) fig.valuationRequested = true;
    await commitData((d) => { d.figures.push(fig); }, `Add ${fig.name || W.one}`);
    render();
    let valueNote = '';
    if (IS_SETS) {
      valueNote = queueSet ? ' Queued for Claude — ask Claude to "value my new sets".' : '';
    } else if (fig.itemId && $('#addAutoValue').checked) {
      try {
        await requestValuation([fig.id]);
        valueNote = ' Getting its BrickLink price…';
      } catch (e) {
        valueNote = ` (Couldn't start valuation: ${e.message}.)`;
      }
    } else if (!fig.itemId) {
      valueNote = ' Pick a match in its details, then tap £ to value it.';
    }
    if (keepOpen) {
      resetAdd();
      toast(`Saved ${fig.name || W.one}.${valueNote}`, 5000);
    } else {
      $('#dlgAdd').close();
      toast(`Saved.${valueNote}`, 6000);
    }
  } catch (err) {
    console.error(err);
    toast(`Upload failed: ${err.message}`, 6000);
  } finally {
    label.textContent = original;
    if (addState) updateAddButtons();
  }
}
$('#formAdd').addEventListener('submit', (e) => { e.preventDefault(); saveNewFigure(false); });
$('#btnAddNext').addEventListener('click', () => saveNewFigure(true));

/* ---------- Detail / edit ---------- */
let editingId = null;
let editSearch = null; // image-search state for the open figure
let editPick = null;   // match the owner tapped, if any

function openEdit(id) {
  const f = data.figures.find((x) => x.id === id);
  if (!f) return;
  editingId = id;
  editSearch = null;
  editPick = null;
  $('#editMatches').hidden = true;
  $('#editMatches').innerHTML = '';
  const img = $('#editImg');
  img.alt = displayName(f);
  setPhoto(img, f.photo);

  // Front / side / back thumbnails — tap to view.
  const thumbs = $('#editThumbs');
  thumbs.innerHTML = '';
  const paths = photoPaths(f);
  if (paths.length > 1) {
    paths.forEach((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = i === 0 ? 'on' : '';
      b.setAttribute('aria-label', ['Front', 'Side', 'Back'][i] || 'Photo');
      const t = document.createElement('img');
      t.alt = '';
      setPhoto(t, p);
      b.appendChild(t);
      b.addEventListener('click', () => {
        thumbs.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        setPhoto(img, p);
      });
      thumbs.appendChild(b);
    });
  }
  $('#editTitle').textContent = displayName(f);
  const v = f.value;
  renderEditValue(f);
  const idq = encodeURIComponent(f.itemId || '');
  $('#editLinks').innerHTML = !f.itemId ? ''
    : IS_SETS
      ? `<a href="https://www.bricklink.com/v2/catalog/catalogitem.page?S=${idq}#T=P" target="_blank" rel="noopener">BrickLink ↗</a>`
        + `<a href="https://brickset.com/sets/${idq}" target="_blank" rel="noopener">Brickset ↗</a>`
      : `<a href="https://www.bricklink.com/v2/catalog/catalogitem.page?M=${idq}#T=P" target="_blank" rel="noopener">BrickLink ↗</a>`
        + `<a href="https://www.brickeconomy.com/search?query=${idq}" target="_blank" rel="noopener">BrickEconomy ↗</a>`;

  $('#editName').value = f.name || '';
  $('#editItemId').value = f.itemId || '';
  $('#editTheme').value = f.theme || '';
  $('#editYear').value = f.year || '';
  $('#editQty').value = qtyOf(f);
  $('#editCond').value = f.condition || 'used-complete';
  $('#editValue').value = isValued(f) ? v.amount : '';
  $('#editNotes').value = f.notes || '';

  const canEdit = connected();
  $('#editFields').disabled = !canEdit;
  $('#btnEditSave').hidden = !canEdit;
  $('#btnDelete').hidden = !canEdit;
  $('#btnFindMatches').hidden = !canEdit || !f.photo;
  $('#dlgEdit').showModal();
}

// Value line, source, errors and the £ button (refreshed live while valuing).
function renderEditValue(f) {
  const v = f.value;
  $('#editValueBig').textContent = isValued(f)
    ? `${money(v.amount)}${qtyOf(f) > 1 ? ` each · ${money(totalValue(f))} total` : ''}`
    : (valuing.has(f.id) ? 'Valuing…' : 'Awaiting valuation');
  const metaBits = [];
  if (v && v.low != null && v.high != null) metaBits.push(`Range ${money(v.low)}–${money(v.high)}`);
  if (v && v.source) metaBits.push(esc(v.source));
  if (v && v.date) metaBits.push(`checked ${esc(v.date)}`);
  if (f.idConfidence && f.idConfidence !== 'high') metaBits.push(`ID confidence: ${esc(f.idConfidence)}`);
  if (f.valuationError) metaBits.push(`<span class="value-error">⚠ ${esc(f.valuationError)}</span>`);
  if (f.valuationRequested && (!isValued(f) || IS_SETS)) metaBits.push('Queued for Claude to value');
  $('#editValueMeta').innerHTML = metaBits.join(' · ');
  const btn = $('#btnValue');
  btn.hidden = !connected();
  btn.disabled = valuing.has(f.id);
  btn.textContent = valuing.has(f.id) ? 'Valuing…' : (isValued(f) ? '£ Re-value' : '£ Value');
}

/* ---------- £ valuation: GitHub Action fetches BrickLink's price guide ---------- */
const VALUE_WORKFLOW = 'value-minifigs.yml';
const valuing = new Map(); // figure id -> its valuationAttemptAt before we asked
let valuePoll = null;

// request: what the workflow is told — the ids, or a keyword like "all" (keeps the input short).
async function requestValuation(ids, request = ids.join(',')) {
  if (IS_SETS) {
    // No automatic price lookup for sets: flag them for Claude ("value my new sets").
    await commitData((d) => {
      for (const f of d.figures) if (ids.includes(f.id)) f.valuationRequested = true;
    }, `Queue ${plural(ids.length)} for Claude to value`);
    render();
    return;
  }
  try {
    await gh(`actions/workflows/${VALUE_WORKFLOW}/dispatches`, {
      method: 'POST',
      body: JSON.stringify({ ref: cfg.branch, inputs: { figure_ids: request } }),
    });
  } catch (e) {
    if (e.status === 403 || e.status === 404) {
      throw new Error("your GitHub token needs the 'Actions: Read and write' permission");
    }
    throw e;
  }
  for (const id of ids) {
    const f = data.figures.find((x) => x.id === id);
    valuing.set(id, (f && f.valuationAttemptAt) || '');
  }
  render();
  startValuePoll();
}

function startValuePoll() {
  if (valuePoll) return;
  const started = Date.now();
  valuePoll = setInterval(async () => {
    try {
      data = (await fetchRemoteData()).data;
      const done = [];
      for (const [id, before] of valuing) {
        const f = data.figures.find((x) => x.id === id);
        if (!f || (f.valuationAttemptAt || '') !== before) {
          valuing.delete(id);
          if (f) done.push(f);
        }
      }
      if (done.length) {
        render();
        const queued = done.filter((f) => f.valuationRequested);
        const bad = done.filter((f) => f.valuationError);
        const ok = done.filter((f) => !f.valuationError && !f.valuationRequested);
        if (queued.length && !ok.length && !bad.length) {
          toast(`BrickLink isn't connected yet, so ${queued.length > 1 ? `these ${queued.length} are` : 'this is'} queued for Claude. Ask Claude to "value my new minifigs".`, 8000);
        } else if (!ok.length) toast(`Couldn't value: ${(bad[0] || {}).valuationError || 'unknown error'}`, 8000);
        else if (ok.length === 1 && !bad.length) toast(`${displayName(ok[0])}: ${money(unitValue(ok[0]))}`, 6000);
        else toast(`Valued ${ok.length}${bad.length ? ` · ${bad.length} couldn't be valued` : ''}.`, 6000);
      }
    } catch (e) {
      console.error(e);
    }
    if (!valuing.size || Date.now() - started > 5 * 60 * 1000) {
      clearInterval(valuePoll);
      valuePoll = null;
      if (valuing.size) {
        valuing.clear();
        render();
        toast('Valuation is taking longer than usual. Check back in a few minutes.', 7000);
      }
    }
  }, 8000);
}

$('#btnValue').addEventListener('click', async () => {
  const f = data.figures.find((x) => x.id === editingId);
  if (!f || !requireConnection()) return;
  const btn = $('#btnValue');
  try {
    // Save any unsaved edits (e.g. a match just picked) so the right BrickLink ID is valued.
    if (($('#editItemId').value.trim() !== (f.itemId || '')) || $('#editCond').value !== (f.condition || 'used-complete')) {
      if (!(await saveEdit(false))) return;
    }
    const fresh = data.figures.find((x) => x.id === editingId);
    if (!fresh.itemId && !IS_SETS) {
      toast('Add the BrickLink ID first. Tap 🔍 Find matches, pick the right figure, then £.', 6000);
      return;
    }
    setBusy(btn, true, 'Starting…');
    await requestValuation([fresh.id]);
    toast(IS_SETS ? 'Queued for Claude. Ask Claude to "value my new sets".' : 'Getting BrickLink prices. This usually takes 1–2 minutes.', 6000);
  } catch (err) {
    toast(`Couldn't start valuation: ${err.message}`, 8000);
  } finally {
    const cur = data.figures.find((x) => x.id === editingId);
    if (cur) renderEditValue(cur);
  }
});

// Figures "Revalue all" covers: identified, and not priced by hand (same rule as the workflow).
// (Sets don't need an ID: Claude identifies them from the photo.)
const revaluable = () => data.figures.filter((f) => (f.itemId || IS_SETS) && !(f.value && f.value.source === 'Set manually'));
// Not yet valued and ready for the "£ Value N pending" button.
const pendingToValue = () => data.figures.filter((f) => !isValued(f) && !valuing.has(f.id)
  && (IS_SETS ? !f.valuationRequested : Boolean(f.itemId)));

// The button is redrawn with the stats, so listen on the stats box.
$('#stats').addEventListener('click', async (e) => {
  const btn = e.target.closest('#btnRevalueAll');
  if (!btn || !requireConnection()) return;
  const figs = revaluable().filter((f) => !valuing.has(f.id));
  if (!figs.length) return;
  const manual = data.figures.filter((f) => f.value && f.value.source === 'Set manually').length;
  const msg = `Revalue all ${plural(figs.length)} with the latest prices?`
    + (manual ? `\n\n${manual} with a price you set yourself will be left as they are.` : '')
    + (IS_SETS ? '\n\nThey will be queued for Claude.' : '\n\nThis can take a few minutes.');
  if (!confirm(msg)) return;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    await requestValuation(figs.map((f) => f.id), 'all');
    toast(IS_SETS
      ? `Queued ${plural(figs.length)} for Claude. Ask Claude to "revalue my sets".`
      : `Revaluing ${plural(figs.length)}… prices update here as they come in.`, 6000);
  } catch (err) {
    toast(`Couldn't start revaluation: ${err.message}`, 8000);
    render();
  }
});

$('#btnValueAll').addEventListener('click', async () => {
  const ids = pendingToValue().map((f) => f.id);
  if (!ids.length || !requireConnection()) return;
  const btn = $('#btnValueAll');
  setBusy(btn, true, 'Starting…');
  try {
    await requestValuation(ids);
    toast(IS_SETS
      ? `Queued ${plural(ids.length)} for Claude. Ask Claude to "value my new sets".`
      : `Getting BrickLink prices for ${plural(ids.length)}…`, 6000);
  } catch (err) {
    toast(`Couldn't start valuation: ${err.message}`, 8000);
  } finally {
    btn.disabled = false;
    render();
  }
});

$('#btnFindMatches').addEventListener('click', async () => {
  const f = data.figures.find((x) => x.id === editingId);
  if (!f) return;
  const box = $('#editMatches');
  box.hidden = false;
  const st = { status: 'searching', matches: [], itemId: $('#editItemId').value.trim() };
  editSearch = st;
  const draw = () => renderMatches(box, st, (m) => {
    applyMatch(st, m);
    editPick = m ? { itemId: st.itemId, idConfidence: st.idConfidence } : null;
    if (m) {
      $('#editName').value = st.name;
      $('#editItemId').value = st.itemId;
      if (st.theme) $('#editTheme').value = st.theme;
    }
    draw();
  });
  draw();
  try {
    st.matches = await identify(await photoBlob(f.photo));
    st.status = 'done';
  } catch (e) {
    console.error(e);
    st.status = 'error';
  }
  if (st === editSearch) draw();
});

async function saveEdit(closeAfter = true) {
  if (!requireConnection()) return false;
  const btn = $('#btnEditSave');
  const id = editingId;
  const pick = editPick;
  const valRaw = $('#editValue').value.trim();
  const fields = {
    name: $('#editName').value.trim(),
    itemId: $('#editItemId').value.trim(),
    theme: $('#editTheme').value.trim(),
    year: parseInt($('#editYear').value, 10) || null,
    quantity: Math.max(1, parseInt($('#editQty').value, 10) || 1),
    condition: $('#editCond').value,
    notes: $('#editNotes').value.trim(),
  };
  setBusy(btn, true, 'Saving…');
  try {
    await commitData((d) => {
      const f = d.figures.find((x) => x.id === id);
      if (!f) throw new Error(`This ${W.one} no longer exists.`);
      const idChanged = fields.itemId !== (f.itemId || '');
      // A different figure ID makes an automatic price meaningless — clear it (manual prices stay).
      if (idChanged && f.value && f.value.source !== 'Set manually' && valRaw === String(f.value.amount)) {
        f.value = null;
        f.status = 'pending';
        delete f.valuationError;
        Object.assign(f, fields);
        f.idConfidence = pick && pick.itemId === fields.itemId ? pick.idConfidence : (fields.itemId ? 'high' : null);
        f.idSource = pick && pick.itemId === fields.itemId ? 'Brickognize' : (fields.itemId ? 'Owner' : null);
        return;
      }
      if (idChanged) {
        if (pick && pick.itemId === fields.itemId) {
          f.idConfidence = pick.idConfidence;
          f.idSource = 'Brickognize';
        } else {
          f.idConfidence = fields.itemId ? 'high' : null; // typed by the owner
          f.idSource = fields.itemId ? 'Owner' : null;
        }
      }
      Object.assign(f, fields);
      if (valRaw === '') {
        if (f.value) { f.value = null; f.status = 'pending'; }
      } else {
        const amt = Math.round(parseFloat(valRaw) * 100) / 100;
        if (!f.value || f.value.amount !== amt) {
          f.value = { amount: amt, low: null, high: null, source: 'Set manually', date: today() };
          f.status = 'valued';
          delete f.valuationRequested;
          delete f.valuationError;
        }
      }
    }, `Update ${fields.name || id}`);
    if (closeAfter) {
      $('#dlgEdit').close();
      toast('Saved.');
    }
    render();
    return true;
  } catch (err) {
    console.error(err);
    toast(`Save failed: ${err.message}`, 6000);
    return false;
  } finally {
    setBusy(btn, false, 'Save');
  }
}
$('#formEdit').addEventListener('submit', (e) => { e.preventDefault(); saveEdit(true); });

$('#btnDelete').addEventListener('click', async () => {
  const f = data.figures.find((x) => x.id === editingId);
  if (!f || !requireConnection()) return;
  if (!confirm(`Delete "${displayName(f)}" and its photos? This can't be undone from the site.`)) return;
  const btn = $('#btnDelete');
  setBusy(btn, true, 'Deleting…');
  try {
    await commitData((d) => { d.figures = d.figures.filter((x) => x.id !== f.id); }, `Delete ${displayName(f)}`);
    for (const p of photoPaths(f)) await deletePhoto(p, `Delete photo ${p}`);
    $('#dlgEdit').close();
    render();
    toast('Deleted.');
  } catch (err) {
    console.error(err);
    toast(`Delete failed: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, 'Delete');
  }
});

/* ---------- Settings ---------- */
function openSettings(message) {
  $('#setOwner').value = cfg.owner;
  $('#setRepo').value = cfg.repo;
  $('#setToken').value = cfg.token;
  $('#setPw').value = '';
  $('#setPw2').value = '';
  $('#setStatus').textContent = message || (connected() ? 'Connected on this device.' : 'Not connected — viewing only.');
  $('#dlgSettings').showModal();
}
$('#btnSettings').addEventListener('click', () => openSettings());
$('#btnDisconnect').addEventListener('click', () => {
  cfg = { ...cfg, token: '' };
  saveCfg(cfg);
  $('#setToken').value = '';
  $('#setStatus').textContent = 'Token removed from this device.';
});
$('#formSettings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const next = {
    owner: $('#setOwner').value.trim(),
    repo: $('#setRepo').value.trim(),
    branch: cfg.branch || 'main',
    token: $('#setToken').value.trim(),
  };
  const pw = $('#setPw').value;
  if (pw || $('#setPw2').value) {
    if (pw.length < 10) { $('#setStatus').textContent = 'Please use a password of at least 10 characters.'; return; }
    if (pw !== $('#setPw2').value) { $('#setStatus').textContent = "The two passwords don't match."; return; }
  }
  const prev = cfg;
  cfg = next;
  const btn = $('#btnSettingsSave');
  setBusy(btn, true, 'Testing…');
  try {
    const repoInfo = await fetch(`https://api.github.com/repos/${next.owner}/${next.repo}`, {
      headers: { Authorization: `Bearer ${next.token}`, Accept: 'application/vnd.github+json' }, cache: 'no-store',
    }).then((r) => r.json());
    if (!repoInfo.permissions || !repoInfo.permissions.push) {
      throw new Error(repoInfo.message || "this token can't write to that repository");
    }
    saveCfg(next);
    if (pw) {
      setBusy(btn, true, 'Setting password…');
      const blob = await encryptToken(next.token, pw);
      await putTextFile(AUTH_PATH, JSON.stringify(blob, null, 2) + '\n', 'Set site password');
      authBlob = blob;
    }
    await loadData();
    render();
    showBanner('');
    $('#dlgSettings').close();
    toast(pw
      ? 'Connected and password set. On other devices, just tap 🔒 Unlock (live in about a minute).'
      : `Connected — you can now add and edit ${W.many} on this device.`, 5000);
  } catch (err) {
    cfg = prev;
    $('#setStatus').textContent = `Couldn't connect: ${err.message}. Check the username, repository and token permissions.`;
  } finally {
    setBusy(btn, false, 'Save & test');
  }
});

/* ---------- Site image (front page centre + top-left logo) ---------- */
const SITE_PATH = 'data/site.json';
const SITE_IMAGE_PATH = 'photos/site-image.jpg';
const APP_ICON_PATH = 'icon-180.png';        // served at a fixed path so iPhone always finds it
const APP_ICON_DEFAULT = 'icon-default.png'; // the original minifig face, for Reset
let site = { image: null, updated: null };

async function loadSite() {
  try {
    const r = await fetch(`${SITE_PATH}?t=${Date.now()}`, { cache: 'no-store' });
    if (r.ok) site = await r.json();
  } catch { /* keep default */ }
}
function applySiteImage() {
  const logo = $('#siteLogo');
  const preview = $('#logoPreview');
  if (site.image) {
    const src = previews[site.image] || `${site.image}?v=${encodeURIComponent(site.updated || '')}`;
    for (const el of [logo, preview]) {
      el.onerror = () => { el.onerror = null; const raw = rawUrl(site.image); if (raw) el.src = raw; };
      el.src = src;
      el.hidden = false;
    }
    $('#logoFallback').hidden = true;
  } else {
    logo.hidden = true;
    preview.hidden = true;
    logo.removeAttribute('src');
    $('#logoFallback').hidden = false;
  }
  $('#btnLogoRemove').hidden = !site.image;
  $('#btnIconFromSite').hidden = !site.image;
  applyAppIcon();
}
// Point the home-screen/tab icon links (and the Settings preview) at the current icon.
function applyAppIcon() {
  const src = previews[APP_ICON_PATH] || `${APP_ICON_PATH}?v=${encodeURIComponent(site.iconUpdated || '')}`;
  document.querySelectorAll('link[rel="apple-touch-icon"], link[rel="icon"]').forEach((l) => { l.href = src; });
  const pv = $('#iconPreview');
  pv.onerror = () => { pv.onerror = null; const raw = rawUrl(APP_ICON_PATH); if (raw) pv.src = raw; };
  pv.src = src;
}
// Save site.json, keeping fields set elsewhere (site image + app icon share it).
async function saveSite(changes, message) {
  const next = { ...site, ...changes };
  await putTextFile(SITE_PATH, JSON.stringify(next, null, 2) + '\n', message);
  site = next;
}
// Centre-crop any image to a square JPEG (or PNG for the app icon).
function cropSquare(file, size = 600, type = 'image/jpeg') {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth, h = img.naturalHeight, s = Math.min(w, h), out = Math.min(size, s);
      const c = document.createElement('canvas');
      c.width = out; c.height = out;
      c.getContext('2d').drawImage(img, (w - s) / 2, (h - s) / 2, s, s, 0, 0, out, out);
      URL.revokeObjectURL(url);
      resolve(type === 'image/png' ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Couldn't read ${file.name || 'that image'} — try a JPG or PNG.`)); };
    img.src = url;
  });
}
$('#btnLogoChoose').addEventListener('click', () => {
  if (!connected()) {
    $('#setStatus').textContent = 'Connect first (enter your token and tap Save & test, or use 🔒 Unlock), then upload the image.';
    return;
  }
  $('#logoFile').click();
});
$('#logoFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const btn = $('#btnLogoChoose');
  setBusy(btn, true, 'Uploading…');
  try {
    const dataUrl = await cropSquare(file);
    await putFileB64(SITE_IMAGE_PATH, dataUrl.slice(dataUrl.indexOf(',') + 1), 'Update site image');
    previews[SITE_IMAGE_PATH] = dataUrl;
    await saveSite({ image: SITE_IMAGE_PATH, updated: new Date().toISOString() }, 'Update site image settings');
    applySiteImage();
    toast('Site image updated. The front page will show it within about a minute.', 5000);
  } catch (err) {
    console.error(err);
    toast(`Upload failed: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, 'Upload image');
  }
});
$('#btnLogoRemove').addEventListener('click', async () => {
  if (!connected()) return;
  const btn = $('#btnLogoRemove');
  setBusy(btn, true, 'Removing…');
  try {
    await saveSite({ image: null, updated: new Date().toISOString() }, 'Remove site image');
    await deletePhoto(SITE_IMAGE_PATH, 'Remove site image');
    applySiteImage();
    toast('Site image removed.');
  } catch (err) {
    toast(`Couldn't remove: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, 'Remove');
  }
});

/* ---------- App icon (home screen + browser tab) ---------- */
async function setAppIcon(blob, message) {
  const dataUrl = await cropSquare(blob, 180, 'image/png');
  await putFileB64(APP_ICON_PATH, dataUrl.slice(dataUrl.indexOf(',') + 1), message);
  previews[APP_ICON_PATH] = dataUrl;
  await saveSite({ iconUpdated: new Date().toISOString() }, 'Update app icon settings');
  applyAppIcon();
}
async function runIconAction(btn, busyLabel, action, done) {
  if (!connected()) {
    $('#setStatus').textContent = 'Connect first (enter your token and tap Save & test, or use 🔒 Unlock), then change the icon.';
    return;
  }
  const label = btn.textContent;
  setBusy(btn, true, busyLabel);
  try {
    await action();
    toast(done, 6000);
  } catch (err) {
    console.error(err);
    toast(`Couldn't change the icon: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, label);
  }
}
const ICON_DONE = 'App icon updated. On iPhone, remove the old home-screen icon and add the site again to see it.';
$('#btnIconChoose').addEventListener('click', () => {
  if (!connected()) {
    $('#setStatus').textContent = 'Connect first (enter your token and tap Save & test, or use 🔒 Unlock), then change the icon.';
    return;
  }
  $('#iconFile').click();
});
$('#iconFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) runIconAction($('#btnIconChoose'), 'Uploading…', () => setAppIcon(file, 'Update app icon'), ICON_DONE);
});
$('#btnIconFromSite').addEventListener('click', () => {
  runIconAction($('#btnIconFromSite'), 'Copying…',
    async () => setAppIcon(await photoBlob(site.image), 'Use site image as app icon'), ICON_DONE);
});
$('#btnIconReset').addEventListener('click', () => {
  runIconAction($('#btnIconReset'), 'Resetting…', async () => {
    const r = await fetch(`${APP_ICON_DEFAULT}?t=${Date.now()}`);
    if (!r.ok) throw new Error("couldn't load the default icon");
    await setAppIcon(await r.blob(), 'Reset app icon to default');
  }, 'App icon reset to the default minifig face.');
});

/* ---------- Light / dark mode ---------- */
const THEME_KEY = 'minifigVault.theme';
const systemDark = () => Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
const isDark = () => (document.documentElement.dataset.theme || (systemDark() ? 'dark' : 'light')) === 'dark';
function updateThemeButton() {
  const b = $('#btnTheme');
  // Shows what you'll switch TO. ︎ keeps the symbol plain (no coloured emoji).
  b.textContent = isDark() ? '☀︎' : '☾︎';
  b.setAttribute('aria-label', isDark() ? 'Switch to light mode' : 'Switch to dark mode');
}
$('#btnTheme').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ }
  updateThemeButton();
});
updateThemeButton();

/* ---------- Sets wording (the HTML is written for minifigs) ---------- */
function applyKindText() {
  if (!IS_SETS) return;
  const setText = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
  // Change a <label>'s own text, keeping the input inside it.
  const labelText = (inputSel, text, atEnd = false) => {
    const lab = $(inputSel) && $(inputSel).parentElement;
    const node = lab && [...lab.childNodes][atEnd ? 'reverse' : 'slice']().find((n) => n.nodeType === 3 && n.textContent.trim());
    if (node) node.textContent = atEnd ? ` ${text}` : text;
  };
  document.title = 'My Set Collection';
  document.querySelector('meta[name="description"]').setAttribute('content', 'My LEGO set collection, identified and valued.');
  setText('.brand h1', 'My Set Collection');
  setText('#btnAdd', '+ Add sets');
  setText('#empty .empty-title', 'No sets yet');
  $('#empty p:last-child').innerHTML = 'Tap <strong>+ Add sets</strong> to upload your first photos.';
  setText('#dlgAdd h2', 'Add sets');
  setText('#dlgAdd .sheet > p.hint', 'Take a photo of the set — the box or the built model — on a plain background in good light. It is image-searched automatically. Two more photos are optional.');
  [['front', 'Main photo'], ['side', 'Extra photo'], ['back', 'Extra photo']].forEach(([s, t]) => {
    $(`.slot[data-slot="${s}"] span`).innerHTML = `📷<br>${t}`;
    $(`.slot[data-slot="${s}"] img`).alt = t;
  });
  $('#addNotes').placeholder = "e.g. 'built, no box', 'missing instructions'";
  labelText('#addAutoValue', 'Ask Claude to value it after saving', true);
  labelText('#editItemId', 'Set number');
  $('#editItemId').placeholder = 'e.g. 75192-1';
  $('#search').placeholder = 'Search name, set number, theme…';
}
applyKindText();

/* ---------- Toolbar ---------- */
['#search', '#groupBy', '#statusFilter', '#sort'].forEach((s) => $(s).addEventListener('input', renderGrid));

/* ---------- Start ---------- */
(async function init() {
  updateLockUI();
  if (typeof HTMLDialogElement === 'undefined' || !window.crypto || !crypto.subtle) {
    showBanner('This browser is too old to edit the collection (on iPhone, update to iOS 15.4 or later). Viewing still works.');
  }
  try {
    await Promise.all([loadData(), loadAuth().catch(() => {}), loadSite().then(applySiteImage)]);
  } catch (e) {
    showBanner(`Couldn't load the collection: ${esc(e.message)}`);
  }
  render();
})();
