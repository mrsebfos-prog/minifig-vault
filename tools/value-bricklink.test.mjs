// Tests for value-bricklink.mjs. Run: node tools/value-bricklink.test.mjs
import assert from 'node:assert/strict';
import { oauthHeader, summarise, valueFigure } from './value-bricklink.mjs';

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`PASS  ${name}`); };

// Published OAuth 1.0a HMAC-SHA1 worked example (known-good signature "hCtSmYh+iHYCEqBWrE7C7hYmtUk=").
await test('OAuth signature matches the published reference example', () => {
  const header = oauthHeader(
    'POST', 'https://api.twitter.com/1.1/statuses/update.json',
    { include_entities: 'true', status: 'Hello Ladies + Gentlemen, a signed OAuth request!' },
    {
      consumerKey: 'xvz1evFS4wEEPTGEFPHBog', consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
      token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb', tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    },
    'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg', '1318622958',
  );
  assert.match(header, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

await test('Median and 25–75% range from sold prices, weighted by quantity', () => {
  const s = summarise({ price_detail: [
    { quantity: 1, unit_price: '2.00' }, { quantity: 2, unit_price: '4.00' },
    { quantity: 1, unit_price: '6.00' }, { quantity: 1, unit_price: '100.00' },
  ] });
  assert.deepEqual(s, { amount: 4, low: 4, high: 6, n: 5 });
});

await test('Falls back to averages when there is no detail', () => {
  assert.deepEqual(summarise({ price_detail: [], qty_avg_price: '3.456', min_price: '1', max_price: '9', total_quantity: 7 }),
    { amount: 3.46, low: 1, high: 9, n: 7 });
  assert.equal(summarise({ price_detail: [], avg_price: '0.0000' }), null);
});

const creds = { consumerKey: 'k', consumerSecret: 's', token: 't', tokenSecret: 'ts' };
const fakeBrickLink = (responses, calls) => async (url, opts) => {
  calls.push({ url, auth: opts.headers.Authorization });
  const type = new URL(url).searchParams.get('guide_type');
  return { status: 200, json: async () => responses[type] };
};

await test('Values a used figure from sold data, in GBP, signed request', async () => {
  const calls = [];
  const r = await valueFigure({ itemId: 'sw0001a', condition: 'used-complete' }, creds, fakeBrickLink({
    sold: { meta: { code: 200 }, data: { price_detail: [{ quantity: 3, unit_price: '5.50' }] } },
  }, calls));
  assert.equal(r.value.amount, 5.5);
  assert.match(r.value.source, /sold.*used.*3 sales/);
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, '/api/store/v1/items/MINIFIG/sw0001a/price');
  assert.equal(u.searchParams.get('new_or_used'), 'U');
  assert.equal(u.searchParams.get('currency_code'), 'GBP');
  assert.match(calls[0].auth, /^OAuth .*oauth_signature="/);
});

await test('New figures ask for new prices; no sales → uses asking prices', async () => {
  const calls = [];
  const r = await valueFigure({ itemId: 'col123', condition: 'new' }, creds, fakeBrickLink({
    sold: { meta: { code: 200 }, data: { price_detail: [], avg_price: '0' } },
    stock: { meta: { code: 200 }, data: { price_detail: [{ quantity: 1, unit_price: '12.00' }] } },
  }, calls));
  assert.equal(new URL(calls[0].url).searchParams.get('new_or_used'), 'N');
  assert.equal(r.value.amount, 12);
  assert.match(r.value.source, /asking prices/);
});

await test('BrickLink errors are reported clearly', async () => {
  await assert.rejects(
    valueFigure({ itemId: 'zz999', condition: 'used-complete' }, creds, fakeBrickLink({
      sold: { meta: { code: 401, description: 'Invalid token' } },
    }, [])),
    /BrickLink: Invalid token/,
  );
  const r = await valueFigure({ itemId: '' }, creds);
  assert.match(r.error, /No BrickLink ID/);
});

console.log(`\nALL ${passed} PASSED`);
