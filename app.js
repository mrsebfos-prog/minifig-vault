'use strict';

/* Minifig Vault — a static site that stores its data in its own GitHub repo.
 * Viewing works for anyone. Adding/editing needs a GitHub fine-grained token
 * (stored only in this browser's localStorage) with Contents read/write. */

const $ = (s) => document.querySelector(s);
const CFG_KEY = 'minifigVault.cfg';
const DATA_PATH = 'data/collection.json';

let data = { currency: 'GBP', figures: [] };
const previews = {}; // figure id -> data URL, for photos uploaded this session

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
  try { c = JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch { /* storage unavailable */ }
  const d = detectRepo();
  return { owner: c.owner || d.owner, repo: c.repo || d.repo, branch: c.branch || 'main', token: c.token || '' };
}
function saveCfg(c) {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch { /* ignore */ }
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
  const j = await gh(`contents/${DATA_PATH}?ref=${encodeURIComponent(cfg.branch)}`);
  return { data: JSON.parse(textFromB64(j.content)), sha: j.sha };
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
          content: b64FromText(JSON.stringify(remote.data, null, 2) + '\n'),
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
async function deletePhoto(path, message) {
  try {
    const f = await gh(`contents/${path}?ref=${encodeURIComponent(cfg.branch)}`);
    await gh(`contents/${path}`, { method: 'DELETE', body: JSON.stringify({ message, sha: f.sha, branch: cfg.branch }) });
  } catch (e) {
    if (e.status !== 404) throw e;
  }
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
  if (!res.ok) throw new Error(`Couldn't load ${DATA_PATH}`);
  data = await res.json();
}

/* ---------- Helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => new Intl.NumberFormat('en-GB', { style: 'currency', currency: data.currency || 'GBP' }).format(n || 0);
const qtyOf = (f) => Math.max(1, Number(f.quantity) || 1);
const unitValue = (f) => (f.value && typeof f.value.amount === 'number' ? f.value.amount : null);
const totalValue = (f) => (unitValue(f) ?? 0) * qtyOf(f);
const isValued = (f) => unitValue(f) !== null;
const displayName = (f) => f.name || 'Unidentified minifig';
const today = () => new Date().toISOString().slice(0, 10);
const newId = () => `fig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const COND = { 'used-complete': 'Used – complete', 'used-incomplete': 'Used – incomplete', new: 'New / sealed' };

function photoSrc(f) {
  return previews[f.id] || f.photo || '';
}
// If the site hasn't redeployed yet, fall back to the raw file on GitHub.
function attachPhotoFallback(img, f) {
  img.addEventListener('error', function onErr() {
    img.removeEventListener('error', onErr);
    if (f.photo && cfg.owner && cfg.repo) {
      img.src = `https://raw.githubusercontent.com/${cfg.owner}/${cfg.repo}/${cfg.branch}/${f.photo}`;
    }
  });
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
      <div class="sub">${lastValued ? `Prices checked up to ${esc(lastValued)}` : 'Not valued yet'}</div></div>
    <div class="stat"><div class="label">Minifigs</div><div class="num">${count}</div>
      <div class="sub">${figs.length} unique</div></div>
    <div class="stat"><div class="label">Awaiting valuation</div><div class="num">${pending}</div>
      <div class="sub">${pending ? 'Ask Claude to value these' : 'All valued'}</div></div>
    <div class="stat"><div class="label">Most valuable</div><div class="num">${top ? money(unitValue(top)) : '—'}</div>
      <div class="sub">${top ? esc(displayName(top)) : `Average ${money(avg)}`}</div></div>`;
}

function renderThemeFilter() {
  const sel = $('#themeFilter');
  const current = sel.value || 'all';
  const themes = [...new Set(data.figures.map((f) => f.theme).filter(Boolean))].sort();
  sel.innerHTML = `<option value="all">All themes</option>` + themes.map((t) => `<option>${esc(t)}</option>`).join('');
  sel.value = themes.includes(current) ? current : 'all';
}

function filteredFigures() {
  const q = $('#search').value.trim().toLowerCase();
  const theme = $('#themeFilter').value;
  const status = $('#statusFilter').value;
  const sort = $('#sort').value;
  const list = data.figures.filter((f) => {
    if (theme !== 'all' && f.theme !== theme) return false;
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

function renderGrid() {
  const grid = $('#grid');
  const list = filteredFigures();
  grid.innerHTML = '';
  $('#empty').hidden = data.figures.length > 0;
  for (const f of list) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card';
    const meta = [f.itemId, f.theme, f.year].filter(Boolean).map(esc).join(' · ');
    const val = isValued(f)
      ? `<span class="val">${money(totalValue(f))}</span>`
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
    attachPhotoFallback(img, f);
    img.src = photoSrc(f);
    card.addEventListener('click', () => openEdit(f.id));
    grid.appendChild(card);
  }
  if (data.figures.length && !list.length) {
    grid.innerHTML = `<p class="hint">No minifigs match your filters.</p>`;
  }
}

function render() {
  renderStats();
  renderThemeFilter();
  renderGrid();
}

/* ---------- Dialog plumbing ---------- */
document.querySelectorAll('dialog').forEach((d) => {
  d.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => d.close()));
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
});
function requireConnection() {
  if (connected()) return true;
  openSettings('To add or edit minifigs from this device, connect it to GitHub first.');
  return false;
}
function setBusy(btn, busy, label) {
  btn.disabled = busy;
  if (label) btn.textContent = label;
}

/* ---------- Add ---------- */
let pendingFiles = [];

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

async function setPendingFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
  pendingFiles = [];
  const box = $('#addPreviews');
  box.innerHTML = '';
  for (const file of list) {
    try {
      const dataUrl = await resizeImage(file);
      pendingFiles.push(dataUrl);
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = '';
      box.appendChild(img);
    } catch (e) {
      toast(e.message);
    }
  }
  $('#dropText').textContent = pendingFiles.length
    ? `${pendingFiles.length} photo${pendingFiles.length > 1 ? 's' : ''} ready — tap to change`
    : 'Choose photos or drop them here';
  $('#btnAddSave').textContent = pendingFiles.length > 1 ? `Upload ${pendingFiles.length}` : 'Upload';
}

$('#btnAdd').addEventListener('click', () => {
  if (!requireConnection()) return;
  $('#formAdd').reset();
  setPendingFiles([]);
  $('#dlgAdd').showModal();
});
$('#addFiles').addEventListener('change', (e) => setPendingFiles(e.target.files));
const drop = $('#drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => setPendingFiles(e.dataTransfer.files));

$('#formAdd').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingFiles.length) { toast('Choose at least one photo.'); return; }
  const btn = $('#btnAddSave');
  const shared = {
    name: $('#addName').value.trim(),
    quantity: Math.max(1, parseInt($('#addQty').value, 10) || 1),
    condition: $('#addCond').value,
    theme: $('#addTheme').value.trim(),
    notes: $('#addNotes').value.trim(),
  };
  const newFigs = [];
  try {
    for (let i = 0; i < pendingFiles.length; i++) {
      setBusy(btn, true, `Uploading ${i + 1}/${pendingFiles.length}…`);
      const id = newId();
      const photo = `photos/${id}.jpg`;
      await putPhoto(photo, pendingFiles[i], `Add photo ${id}`);
      previews[id] = pendingFiles[i];
      newFigs.push({
        id, photo,
        name: shared.name, itemId: '', theme: shared.theme, year: null,
        condition: shared.condition, quantity: shared.quantity,
        status: 'pending', value: null, notes: shared.notes, added: today(),
      });
    }
    setBusy(btn, true, 'Saving…');
    await commitData((d) => { d.figures.push(...newFigs); }, `Add ${newFigs.length} minifig${newFigs.length > 1 ? 's' : ''}`);
    $('#dlgAdd').close();
    render();
    toast(`Added ${newFigs.length}. Ask Claude to "value my new minifigs" when you're ready.`, 5000);
  } catch (err) {
    console.error(err);
    toast(`Upload failed: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, 'Upload');
  }
});

/* ---------- Detail / edit ---------- */
let editingId = null;

function openEdit(id) {
  const f = data.figures.find((x) => x.id === id);
  if (!f) return;
  editingId = id;
  const img = $('#editImg');
  img.alt = displayName(f);
  attachPhotoFallback(img, f);
  img.src = photoSrc(f);
  $('#editTitle').textContent = displayName(f);
  const v = f.value;
  $('#editValueBig').textContent = isValued(f)
    ? `${money(v.amount)}${qtyOf(f) > 1 ? ` each · ${money(totalValue(f))} total` : ''}`
    : 'Awaiting valuation';
  const metaBits = [];
  if (v && (v.low != null || v.high != null)) metaBits.push(`Range ${money(v.low)}–${money(v.high)}`);
  if (v && v.source) metaBits.push(esc(v.source));
  if (v && v.date) metaBits.push(`checked ${esc(v.date)}`);
  if (f.idConfidence && f.idConfidence !== 'high') metaBits.push(`ID confidence: ${esc(f.idConfidence)}`);
  $('#editValueMeta').innerHTML = metaBits.join(' · ');
  $('#editLinks').innerHTML = f.itemId
    ? `<a href="https://www.bricklink.com/v2/catalog/catalogitem.page?M=${encodeURIComponent(f.itemId)}#T=P" target="_blank" rel="noopener">BrickLink ↗</a>`
    + `<a href="https://www.brickeconomy.com/search?query=${encodeURIComponent(f.itemId)}" target="_blank" rel="noopener">BrickEconomy ↗</a>`
    : '';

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
  $('#dlgEdit').showModal();
}

$('#formEdit').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!requireConnection()) return;
  const btn = $('#btnEditSave');
  const id = editingId;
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
      if (!f) throw new Error('This minifig no longer exists.');
      Object.assign(f, fields);
      if (valRaw === '') {
        if (f.value) { f.value = null; f.status = 'pending'; }
      } else {
        const amt = Math.round(parseFloat(valRaw) * 100) / 100;
        if (!f.value || f.value.amount !== amt) {
          f.value = { amount: amt, low: null, high: null, source: 'Set manually', date: today() };
          f.status = 'valued';
        }
      }
    }, `Update ${fields.name || id}`);
    $('#dlgEdit').close();
    render();
    toast('Saved.');
  } catch (err) {
    console.error(err);
    toast(`Save failed: ${err.message}`, 6000);
  } finally {
    setBusy(btn, false, 'Save');
  }
});

$('#btnDelete').addEventListener('click', async () => {
  const f = data.figures.find((x) => x.id === editingId);
  if (!f || !requireConnection()) return;
  if (!confirm(`Delete "${displayName(f)}" and its photo? This can't be undone from the site.`)) return;
  const btn = $('#btnDelete');
  setBusy(btn, true, 'Deleting…');
  try {
    await commitData((d) => { d.figures = d.figures.filter((x) => x.id !== f.id); }, `Delete ${displayName(f)}`);
    if (f.photo) await deletePhoto(f.photo, `Delete photo ${f.id}`);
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
    await loadData();
    render();
    showBanner('');
    $('#dlgSettings').close();
    toast('Connected — you can now add and edit minifigs on this device.', 4500);
  } catch (err) {
    cfg = prev;
    $('#setStatus').textContent = `Couldn't connect: ${err.message}. Check the username, repository and token permissions.`;
  } finally {
    setBusy(btn, false, 'Save & test');
  }
});

/* ---------- Toolbar ---------- */
['#search', '#themeFilter', '#statusFilter', '#sort'].forEach((s) => $(s).addEventListener('input', renderGrid));

/* ---------- Start ---------- */
(async function init() {
  try {
    await loadData();
  } catch (e) {
    showBanner(`Couldn't load the collection: ${esc(e.message)}`);
  }
  render();
})();
