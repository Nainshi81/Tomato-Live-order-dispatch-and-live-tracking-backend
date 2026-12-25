import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let errors = 0;

async function call(path, token, body, headers = {}, raw) {
  const data = raw ?? (body && JSON.stringify(body));
  try {
    const res = await fetch(BASE + path, { method: data ? 'POST' : 'GET', body: data,
      headers: { ...(data && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }), ...headers } });
    if (res.status >= 500) errors++;
    return res.ok ? await res.json() : null;
  } catch { errors++; return null; }
}

const near = { lat: 10 + Math.random() * 15, lng: 77.55 };
const a = await call('/api/eval/actors', null,
  { riders: RIDERS, restaurants: 10, customers: 20, near, rider_capacity: 2 });
if (!a) throw new Error('Could not create actors');

const assigned = new Map(); // order -> rider
const held = new Map();     // rider -> accepted, not yet delivered
let delivered = 0, doubles = 0, overCapacity = 0, created = 0, running = true;
const status = (id, s, token) => call(`/api/orders/${id}/status`, token, { status: s });

async function finish(orderId, r) {
  await sleep(3000);
  await status(orderId, 'PICKED_UP', r.token);
  await sleep(3000);
  held.set(r.id, held.get(r.id) - 1);
  if (await status(orderId, 'DELIVERED', r.token)) delivered++;
}

async function riderLoop(r) {
  let lastPing = 0;
  const pos = { ...near };
  while (running) {
    if (Date.now() - lastPing > 5000) {
      lastPing = Date.now();
      pos.lat += (Math.random() - 0.5) * 0.001; // about 50 m
      pos.lng += (Math.random() - 0.5) * 0.001;
      await call(`/api/riders/${r.id}/location`, r.token, pos);
    }
    const res = await call(`/api/riders/${r.id}/offers`, r.token);
    for (const o of res?.offers ?? []) {
      const ok = await call(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
      if (!ok) continue;
      if (assigned.has(o.order_id)) { if (assigned.get(o.order_id) !== r.id) doubles++; continue; }
      assigned.set(o.order_id, r.id);
      held.set(r.id, (held.get(r.id) ?? 0) + 1);
      if (held.get(r.id) > 2) overCapacity++;
      finish(o.order_id, r);
    }
    await sleep(2000);
  }
}

async function placeOrder(i) {
  await sleep((i / ORDERS) * 60_000); // spread over 1 minute
  const shop = a.restaurants[i % 10], cust = a.customers[i % 20];
  const o = await call('/api/orders', cust.token,
    { restaurant_id: shop.id, items: [{ name: 'Thali', qty: 1, price: 150 }] },
    { 'idempotency-key': randomUUID() });
  if (!o) return;
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded',
    data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  await call('/api/payments/webhook', null, undefined, { 'x-signature': `t=${t},v1=${v1}` }, raw);
  await status(o.id, 'ACCEPTED', shop.token);
  if (await status(o.id, 'READY', shop.token)) created++;
}

const start = Date.now();
a.riders.forEach(riderLoop);
const placing = Promise.all(Array.from({ length: ORDERS }, (_, i) => placeOrder(i)));
while (delivered < ORDERS && Date.now() - start < 240_000) {
  await sleep(5000);
  console.log(`ready ${created} | assigned ${assigned.size} | delivered ${delivered} | 5xx/network ${errors}`);
}
running = false;
await placing;
console.log({ orders: ORDERS, created, assigned: assigned.size, delivered,
  doubles, overCapacity, errors, seconds: Math.round((Date.now() - start) / 1000) });
process.exit(doubles || overCapacity ? 1 : 0);