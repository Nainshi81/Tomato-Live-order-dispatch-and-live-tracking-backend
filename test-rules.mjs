import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, token, body, headers = {}, raw) {
  const data = raw ?? (body && JSON.stringify(body));
  const res = await fetch(BASE + path, { method: data ? 'POST' : 'GET', body: data,
    headers: { ...(data && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json() };
}
// each test uses its own area so riders do not mix
async function world(riders) {
  const near = { lat: -60 + Math.random() * 120, lng: -170 + Math.random() * 340 };
  const { body } = await call('/api/eval/actors', null,
    { riders, restaurants: 1, customers: 1, near });
  return { ...body, shop: body.restaurants[0], cust: body.customers[0] };
}
const newOrder = (w, key = randomUUID()) => call('/api/orders', w.cust.token,
  { restaurant_id: w.shop.id, items: [{ name: 'Thali', qty: 1, price: 150 }] },
  { 'idempotency-key': key });
function pay(order, { secret = 'whsec_aiopen_r2_test', age = 0, id = randomUUID() } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000) - age;
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('/api/payments/webhook', null, undefined, { 'x-signature': `t=${t},v1=${v1}` }, raw);
}
const setStatus = (w, o, status, who = w.shop) =>
  call(`/api/orders/${o.id}/status`, who.token, { status });
async function readyOrder(w) {
  const o = (await newOrder(w)).body;
  await pay(o);
  await setStatus(w, o, 'ACCEPTED');
  await setStatus(w, o, 'READY');
  return o;
}
const offers = async (r) => (await call(`/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r, offer) =>
  call(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token, {});

test('idempotency, webhook security, state machine, errors', async () => {
  const w = await world(0);
  const key = randomUUID();
  const [a, b] = await Promise.all([newOrder(w, key), newOrder(w, key)]);
  assert.equal(a.body.id, b.body.id);
  const o = a.body;
  assert.equal((await pay(o, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(o, { age: 3600 })).status, 401);
  assert.equal((await setStatus(w, o, 'ACCEPTED')).status, 409); // unpaid
  const id = randomUUID();
  assert.equal((await pay(o, { id })).status, 200);
  assert.equal((await pay(o, { id })).status, 200); // replay has no effect
  assert.equal((await setStatus(w, o, 'READY')).status, 409);
  assert.equal((await setStatus(w, o, 'DELIVERED', w.cust)).status, 403);
  const missing = await call('/nope');
  assert.equal(missing.body.error.code, 'NOT_FOUND');
});

test('race: 8 ready orders, 1 rider with capacity 2', async () => {
  const w = await world(1);
  await Promise.all(Array.from({ length: 8 }, () => readyOrder(w)));
  await sleep(3000);
  const list = await offers(w.riders[0]);
  assert.equal(list.length, 2);
  const results = await Promise.all([...list, ...list].map((o) => accept(w.riders[0], o)));
  assert.ok(results.every((r) => r.status === 200));
  await sleep(2000);
  assert.equal((await offers(w.riders[0])).length, 0);
});

test('tracking stream sends status and ETA', async () => {
  const w = await world(1);
  const o = await readyOrder(w);
  await sleep(2000);
  const [offer] = await offers(w.riders[0]);
  await accept(w.riders[0], offer);
  const res = await fetch(`${BASE}/api/orders/${o.id}/track`,
    { headers: { authorization: `Bearer ${w.cust.token}` } });
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const event = JSON.parse(new TextDecoder().decode(value).split('\n')[0].slice(6));
  assert.equal(event.status, 'READY');
  assert.equal(typeof event.eta_seconds, 'number');
  await reader.cancel();
});

test('offer times out, moves on, late accept is rejected', { timeout: 60_000 }, async () => {
  const w = await world(2);
  await readyOrder(w);
  await sleep(2000);
  let first, second, offer;
  for (const r of w.riders) {
    const [x] = await offers(r);
    if (x) [first, offer] = [r, x]; else second = r;
  }
  await sleep(32_000);
  assert.equal((await accept(first, offer)).status, 409);
  assert.equal((await offers(second)).length, 1);
});

test('rider silent for 60s gets no offer', { timeout: 90_000 }, async () => {
  const w = await world(1);
  await sleep(63_000);
  await readyOrder(w);
  await sleep(3000);
  assert.equal((await offers(w.riders[0])).length, 0);
});