// Headless test of collection.html + app.js using jsdom, with stubbed GitHub,
// Brickognize, canvas and image decoding. Run: npm test   (after: npm install)
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');

const site = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(site, 'collection.html'), 'utf8').replace(/<script src="app\.js[^"]*"><\/script>/, '');
const appJs = fs.readFileSync(path.join(site, 'app.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

const EXISTING = {
  id: 'fig-old', photo: 'photos/fig-old-front.jpg',
  photos: { front: 'photos/fig-old-front.jpg', side: 'photos/fig-old-side.jpg', back: 'photos/fig-old-back.jpg' },
  name: '', itemId: '', theme: '', year: null, condition: 'used-complete', quantity: 1,
  status: 'pending', value: null, notes: '', added: '2026-12-01',
};
const BRICKOGNIZE = {
  items: [
    { id: 'sw0001a', name: 'Battle Droid - Tan', img_url: 'https://x/a.webp', category: 'Star Wars / Episode 1', score: 0.84 },
    { id: 'sw0001b', name: 'Battle Droid - Tan, Angled Arms', img_url: 'https://x/b.webp', category: 'Star Wars', score: 0.65 },
  ],
};

async function makeSite({ cfg, auth, dispatchStatus = 204, query = '' }) {
  const repoFiles = {
    'data/collection.json': { currency: 'GBP', figures: [JSON.parse(JSON.stringify(EXISTING))] },
    'data/sets.json': { currency: 'GBP', sets: [] },
  };
  const calls = [];
  const dom = new JSDOM(html, { url: `https://mrsebfos-prog.github.io/minifig-vault/collection.html${query}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  Object.defineProperty(w, 'crypto', { value: webcrypto });
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.confirm = () => true;
  w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,QUJD';
  w.URL.createObjectURL = () => 'blob:fake'; w.URL.revokeObjectURL = () => {};
  w.Image = class { set src(v) { this.naturalWidth = 3000; this.naturalHeight = 4000; setTimeout(() => this.onload && this.onload(), 1); } };
  if (cfg) w.localStorage.setItem('minifigVault.cfg', JSON.stringify(cfg));
  const json = (obj, status = 200) => ({ ok: status < 300, status, statusText: '', json: async () => obj, blob: async () => new w.Blob(['x']) });
  w.fetch = async (url, opts = {}) => {
    url = String(url); const method = opts.method || 'GET';
    calls.push({ url, method, body: opts.body });
    if (url.startsWith('data:')) return { ok: true, blob: async () => new w.Blob(['img'], { type: 'image/jpeg' }) };
    if (url.includes('api.brickognize.com')) return json(BRICKOGNIZE);
    if (url.startsWith('data/collection.json')) return json(repoFiles['data/collection.json']);
    if (url.startsWith('data/sets.json')) return json(repoFiles['data/sets.json']);
    if (url.startsWith('data/auth.json')) return auth ? json(auth) : json({}, 404);
    if (url.startsWith('data/site.json')) return json(repoFiles['data/site.json'] || { image: null, updated: null });
    if (url.startsWith('photos/') || url.startsWith('icon-')) return json({});
    if (url.includes('/actions/workflows/')) {
      return dispatchStatus === 204 ? { ok: true, status: 204, json: async () => null } : json({ message: 'Resource not accessible by personal access token' }, dispatchStatus);
    }
    const m = url.match(/api\.github\.com\/repos\/[^/]+\/[^/]+(?:\/contents\/([^?]+))?/);
    if (m) {
      if (!m[1]) return json({ permissions: { push: true } });
      const p = decodeURIComponent(m[1]);
      if (method === 'GET') {
        if (!repoFiles[p]) return json({ message: 'Not Found' }, 404);
        return json({ content: Buffer.from(JSON.stringify(repoFiles[p])).toString('base64'), sha: 'sha-' + p });
      }
      if (method === 'PUT') {
        const b = JSON.parse(opts.body);
        repoFiles[p] = p.endsWith('.json') ? JSON.parse(Buffer.from(b.content, 'base64').toString('utf8')) : '(binary)';
        return json({ content: { sha: 'new' } }, 201);
      }
      if (method === 'DELETE') { delete repoFiles[p]; return json({}); }
    }
    throw new Error('Unexpected fetch ' + method + ' ' + url);
  };
  w.eval(appJs + '\nwindow.__test = { encryptToken, themeFromCategory };');
  await sleep(50);
  return { w, doc: w.document, $: (s) => w.document.querySelector(s), calls, repoFiles };
}

async function pickFile(w, input) {
  const file = new w.File(['abc'], 'photo.jpg', { type: 'image/jpeg' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new w.Event('change'));
  await sleep(40);
}
const dispatches = (s) => s.calls.filter((c) => c.method === 'POST' && c.url.includes('/actions/workflows/value-minifigs.yml/dispatches'));

(async () => {
  const CFG = { owner: 'mrsebfos-prog', repo: 'minifig-vault', branch: 'main', token: 'github_pat_TEST' };

  console.log('--- Connected device: add a figure with 3 photos ---');
  const s = await makeSite({ cfg: CFG });
  check(!s.$('#btnAdd').hidden, 'Add button visible when unlocked');
  check(s.doc.querySelectorAll('.card').length === 1, 'Existing figure shown in grid');
  check(s.$('#btnValueAll').hidden, '"£ Value pending" hidden when nothing identified');
  s.$('#btnAdd').click();
  check(s.$('#dlgAdd').open && s.$('#btnAddSave').disabled, 'Add dialog opens with Save disabled');
  await pickFile(s.w, s.$('.slot[data-slot="front"] input'));
  check(s.calls.some((c) => c.url.includes('brickognize') && c.method === 'POST'), 'Front photo image-searched');
  check(s.doc.querySelectorAll('#addMatches .match').length === 2, 'Two matches rendered');
  check(s.$('#addName').value === 'Battle Droid - Tan', 'Top match auto-filled the name');
  check(/side, back/.test(s.$('#addNeed').textContent) && s.$('#btnAddSave').disabled, 'Needs side + back before saving');
  s.doc.querySelectorAll('#addMatches .match')[1].click();
  check(s.$('#addName').value === 'Battle Droid - Tan, Angled Arms', 'Tapping 2nd match switches name');
  await pickFile(s.w, s.$('.slot[data-slot="side"] input'));
  await pickFile(s.w, s.$('.slot[data-slot="back"] input'));
  check(!s.$('#btnAddSave').disabled, 'Save enabled with all 3 photos');
  check(s.$('#addAutoValue').checked, '"Value after saving" ticked by default');
  s.$('#btnAddNext').click();
  await sleep(120);
  check(s.calls.filter((c) => c.method === 'PUT' && c.url.includes('/contents/photos/')).length === 3, '3 photos uploaded');
  const figs = s.repoFiles['data/collection.json'].figures;
  const added = figs[figs.length - 1];
  check(added.itemId === 'sw0001b' && added.theme === 'Star Wars' && added.idConfidence === 'medium', 'Saved chosen match details');
  check(added.photos && added.photo === added.photos.front, 'front/side/back paths saved');
  const d1 = dispatches(s);
  check(d1.length === 1 && JSON.parse(d1[0].body).inputs.figure_ids === added.id, '£ valuation started automatically for the new figure');
  check([...s.doc.querySelectorAll('.badge.valuing')].length === 1, 'Card shows "Valuing…"');
  check(s.$('#dlgAdd').open && s.$('#addName').value === '', '"Save & next" resets for the next figure');

  console.log('--- Light / dark mode ---');
  const html = s.doc.documentElement;
  const startDark = html.dataset.theme === 'dark';
  s.$('#btnTheme').click();
  check(html.dataset.theme === (startDark ? 'light' : 'dark') && s.w.localStorage.getItem('minifigVault.theme') === html.dataset.theme, 'Theme button switches mode and remembers it');
  s.$('#btnTheme').click();
  check(html.dataset.theme === (startDark ? 'dark' : 'light') && s.$('#btnTheme').textContent.startsWith(html.dataset.theme === 'dark' ? '☀' : '☾'), 'Second tap switches back; icon shows the other mode');

  console.log('--- Grouped by theme ---');
  const heads = () => [...s.doc.querySelectorAll('.group-name')].map((h) => h.textContent);
  check(JSON.stringify(heads()) === JSON.stringify(['Star Wars', 'Unsorted']), 'Groups: Star Wars, then Unsorted last');
  const chips = () => [...s.doc.querySelectorAll('#themeChips .chip')].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
  check(JSON.stringify(chips()) === JSON.stringify(['All 2', 'Star Wars 1', 'Unsorted 1']), 'Theme chips with counts');
  [...s.doc.querySelectorAll('#themeChips .chip')][1].click();
  check(s.doc.querySelectorAll('.card').length === 1 && JSON.stringify(heads()) === '["Star Wars"]', 'Tapping a theme chip shows only that theme');
  [...s.doc.querySelectorAll('#themeChips .chip')][0].click();
  s.$('#groupBy').value = 'none';
  s.$('#groupBy').dispatchEvent(new s.w.Event('input'));
  check(heads().length === 0 && s.doc.querySelectorAll('.card').length === 2, '"No grouping" shows one plain grid');
  s.$('#groupBy').value = 'theme';
  s.$('#groupBy').dispatchEvent(new s.w.Event('input'));
  const tfc = s.w.__test.themeFromCategory;
  check(tfc('Super Heroes / The Avengers', 'Chitauri General') === 'Marvel', 'Avengers → Marvel');
  check(tfc('Super Heroes / Spider-Man', 'Dr. Octopus') === 'Marvel', 'Spider-Man → Marvel');
  check(tfc('Super Heroes / Super Heroes Other', 'Green Lantern (Comic-Con)') === 'DC Super Heroes', 'Green Lantern → DC');
  check(tfc('Super Heroes / The LEGO Batman Movie', 'Robin') === 'DC Super Heroes', 'Batman Movie → DC');
  check(tfc('Star Wars / Star Wars Episode 4/5/6', 'Darth Vader') === 'Star Wars', 'Star Wars unchanged');
  check(s.doc.querySelectorAll('#themeList option').length >= 16, 'Theme suggestions offered when editing');

  console.log('--- £ result arrives (simulating the GitHub Action) ---');
  const remote = s.repoFiles['data/collection.json'].figures.find((f) => f.id === added.id);
  Object.assign(remote, {
    status: 'valued', valuationAttemptAt: new Date().toISOString(),
    value: { amount: 3.25, low: 2.5, high: 4, source: 'BrickLink sold, last 6 months (used, 12 sales)', date: '2026-12-01' },
  });
  await sleep(8600);
  check(!s.doc.querySelector('.badge.valuing'), '"Valuing…" cleared when result arrives');
  check(s.$('#stats').textContent.includes('£3.25'), 'Collection total updated to £3.25');

  console.log('--- Detail view: Find matches, then £ ---');
  s.$('#dlgAdd').close();
  [...s.doc.querySelectorAll('.card')].find((c) => c.textContent.includes('Unidentified')).click();
  check(s.doc.querySelectorAll('#editThumbs button').length === 3, 'Shows 3 photo thumbnails');
  check(!s.$('#btnValue').hidden && s.$('#btnValue').textContent === '£ Value', '£ Value button shown');
  s.$('#btnFindMatches').click();
  await sleep(60);
  s.doc.querySelectorAll('#editMatches .match')[0].click();
  check(s.$('#editItemId').value === 'sw0001a', 'Picking a match fills the BrickLink ID');
  s.$('#btnValue').click();
  await sleep(150);
  const old = s.repoFiles['data/collection.json'].figures.find((f) => f.id === 'fig-old');
  check(old.itemId === 'sw0001a' && old.idSource === 'Brickognize', '£ saved the picked match first');
  const d2 = dispatches(s);
  check(d2.length === 2 && JSON.parse(d2[1].body).inputs.figure_ids === 'fig-old', '£ started valuation for that figure');
  check(s.$('#btnValue').disabled && s.$('#btnValue').textContent === 'Valuing…', '£ button shows Valuing…');
  // No BrickLink keys yet: the Action queues it for Claude instead.
  Object.assign(s.repoFiles['data/collection.json'].figures.find((f) => f.id === 'fig-old'),
    { valuationRequested: true, valuationAttemptAt: new Date().toISOString() });
  await sleep(8600);
  check(/queued for Claude/i.test(s.$('#toast').textContent), 'Explains it was queued for Claude (no BrickLink keys)');
  check([...s.doc.querySelectorAll('.badge.valuing')].some((b) => b.textContent === 'Queued for Claude'), 'Card shows "Queued for Claude"');
  check(/Queued for Claude to value/.test(s.$('#editValueMeta').textContent) && !s.$('#btnValue').disabled, 'Details show queued; £ usable again');
  s.$('#dlgEdit').close();

  console.log('--- Revalue all ---');
  const revBtn = () => s.$('#btnRevalueAll');
  check(revBtn() && !revBtn().disabled && revBtn().textContent.includes('Revalue all'), '"Revalue all" button in the value box');
  // Wait for the earlier valuation poll to finish so nothing is mid-valuation.
  for (let i = 0; i < 12 && revBtn().disabled; i++) await sleep(1000);
  const beforeRev = dispatches(s).length;
  revBtn().click();
  await sleep(120);
  const d3 = dispatches(s);
  check(d3.length === beforeRev + 1 && JSON.parse(d3[d3.length - 1].body).inputs.figure_ids === 'all', 'Starts one revaluation for "all"');
  check(s.doc.querySelectorAll('.badge.valuing').length === 2 && revBtn().disabled, 'Every identified card shows Valuing…');

  console.log('--- £ with a token lacking Actions permission ---');
  const n = await makeSite({ cfg: CFG, dispatchStatus: 403 });
  n.doc.querySelector('.card').click();
  n.$('#editItemId').value = 'sw0001a';
  n.$('#btnValue').click();
  await sleep(120);
  check(/Actions: Read and write/.test(n.$('#toast').textContent), 'Explains the missing token permission');

  console.log('--- Site image ---');
  check(!s.$('#logoFallback').hidden, 'Default logo before an image is set');
  s.$('#btnSettings').click();
  await pickFile(s.w, s.$('#logoFile'));
  await sleep(80);
  check(s.repoFiles['photos/site-image.jpg'] === '(binary)' && s.repoFiles['data/site.json'].image === 'photos/site-image.jpg', 'Site image + site.json saved');
  check(!s.$('#siteLogo').hidden && s.$('#logoFallback').hidden, 'Top-left logo shows the image');

  console.log('--- App icon ---');
  check(!s.$('#btnIconFromSite').hidden, '"Use site image" offered once a site image exists');
  await pickFile(s.w, s.$('#iconFile'));
  await sleep(80);
  const siteJson = () => s.repoFiles['data/site.json'];
  check(s.repoFiles['icon-180.png'] === '(binary)', 'Uploaded icon saved as icon-180.png');
  check(siteJson().iconUpdated && siteJson().image === 'photos/site-image.jpg', 'site.json records the icon and keeps the site image');
  check(s.doc.querySelector('link[rel="apple-touch-icon"]').href.startsWith('data:image'), 'Home-screen icon link points at the new icon');
  const firstIconAt = siteJson().iconUpdated;
  await sleep(5);
  s.$('#btnIconFromSite').click();
  await sleep(80);
  check(siteJson().iconUpdated !== firstIconAt, '"Use site image" replaces the icon');
  const puts = () => s.calls.filter((c) => c.method === 'PUT' && c.url.includes('/contents/icon-180.png')).length;
  const before = puts();
  s.$('#btnIconReset').click();
  await sleep(80);
  check(puts() === before + 1 && s.calls.some((c) => c.url.startsWith('icon-default.png')), 'Reset restores the default icon');
  // Changing the site image later must not wipe the icon setting.
  await pickFile(s.w, s.$('#logoFile'));
  await sleep(80);
  check(Boolean(siteJson().iconUpdated), 'Changing the site image keeps the icon setting');

  console.log('--- Set collection (collection.html?c=sets) ---');
  const st = await makeSite({ cfg: CFG, query: '?c=sets' });
  check(st.$('.brand h1').textContent === 'My Set Collection' && st.doc.title === 'My Set Collection', 'Sets page titled "My Set Collection"');
  check(st.$('#btnAdd').textContent === '+ Add sets' && st.doc.querySelectorAll('.card').length === 0, 'Sets page has its own (empty) list');
  check(st.$('#stats').textContent.includes('Sets'), 'Stats say "Sets"');
  st.$('#btnAdd').click();
  await pickFile(st.w, st.$('.slot[data-slot="front"] input'));
  check(st.calls.some((c) => c.url.includes('api.brickognize.com/predict/sets/')), 'Set photo searched with the sets recogniser');
  check(!st.$('#btnAddSave').disabled, 'One photo is enough to save a set');
  st.$('#formAdd').dispatchEvent(new st.w.Event('submit', { cancelable: true }));
  await sleep(120);
  const sets = st.repoFiles['data/sets.json'].sets;
  check(Array.isArray(sets) && sets.length === 1 && sets[0].id.startsWith('set-'), 'Saved into data/sets.json under "sets"');
  check(!st.repoFiles['data/sets.json'].figures, 'sets.json has no "figures" key');
  check(st.repoFiles['data/collection.json'].figures.length === 1, 'Minifig collection untouched');
  check(sets[0].valuationRequested === true && dispatches(st).length === 0, 'New set queued for Claude (no BrickLink workflow)');
  check(Object.keys(sets[0].photos).length === 1, 'Only the photo taken is stored');
  st.doc.querySelector('.card').click();
  check(st.$('#editItemId').parentElement.textContent.includes('Set number'), 'Details ask for a set number');

  console.log('--- Front page: Minifigs | Sets switch ---');
  const indexHtml = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
  const home = new JSDOM(indexHtml, {
    url: 'https://mrsebfos-prog.github.io/minifig-vault/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(win) {
      const files = {
        'data/collection.json': { currency: 'GBP', figures: [{ quantity: 2, value: { amount: 3 } }] },
        'data/sets.json': { currency: 'GBP', sets: [{ quantity: 1, value: { amount: 40 } }] },
        'data/site.json': { image: null },
      };
      win.fetch = async (u) => { const f = files[String(u).split('?')[0]]; return { ok: Boolean(f), status: f ? 200 : 404, json: async () => f }; };
    },
  });
  await sleep(60);
  const hq = (sel) => home.window.document.querySelector(sel);
  check(!hq('#grandTotal').hidden && hq('#grandAmount').textContent === '£46.00', 'Grand total (minifigs + sets) shown above the picture');
  check(hq('#teaser').textContent === '2 minifigs · £6.00' && hq('#enterBtn').getAttribute('href') === 'collection.html', 'Front page starts on Minifigs');
  hq('.kind-switch [data-kind="sets"]').click();
  check(hq('#kindWord').textContent === 'Set' && hq('#teaser').textContent === '1 set · £40.00', 'Switching to Sets changes the title and totals');
  check(hq('#enterBtn').getAttribute('href') === 'collection.html?c=sets' && home.window.localStorage.getItem('minifigVault.kind') === 'sets', 'Enter goes to the sets page; choice remembered');
  hq('.kind-switch [data-kind="figs"]').click();
  check(hq('#kindWord').textContent === 'Minifigure' && hq('.kind-switch [data-kind="figs"]').getAttribute('aria-pressed') === 'true', 'Switching back to Minifigs');

  console.log('--- Visitor (locked) + password unlock ---');
  const blob = await s.w.__test.encryptToken('github_pat_TEST', 'brick-castle-1987');
  const v = await makeSite({ cfg: null, auth: blob });
  check(v.$('#btnAdd').hidden && v.$('#btnValueAll').hidden, 'Visitor: no Add or £ buttons');
  v.doc.querySelector('.card').click();
  check(v.$('#editFields').disabled && v.$('#btnValue').hidden && v.$('#btnEditSave').hidden, 'Visitor: details read-only, no £');
  v.$('#dlgEdit').close();
  v.$('#btnLock').click();
  v.$('#unlockPw').value = 'wrong-password';
  v.$('#formUnlock').dispatchEvent(new v.w.Event('submit', { cancelable: true }));
  await sleep(1500);
  check(/Wrong password/.test(v.$('#unlockStatus').textContent), 'Wrong password rejected');
  v.$('#unlockPw').value = 'brick-castle-1987';
  v.$('#formUnlock').dispatchEvent(new v.w.Event('submit', { cancelable: true }));
  await sleep(1500);
  check(!v.$('#dlgUnlock').open && !v.$('#btnAdd').hidden, 'Correct password unlocks editing');

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
