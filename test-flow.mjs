import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';

async function call(path, { token, body, headers = {}, raw } = {}) {
  const data = raw ?? (body && JSON.stringify(body));
  const res = await fetch(BASE + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      ...(data && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: data,
  });
  const json = await res.json();
  console.log(res.status, path, JSON.stringify(json).slice(0, 120));
  if (!res.ok) throw new Error(`Failed at ${path}`);
  return json;
}

// random area, so riders from earlier runs are not picked
const near = { lat: 10 + Math.random() * 15, lng: 77.55 };
const a = await call('/api/eval/actors', { body: { riders: 2, restaurants: 1, customers: 1, near } });
const [shop] = a.restaurants, [cust] = a.customers;

const order = await call('/api/orders', {
  token: cust.token,
  headers: { 'idempotency-key': randomUUID() },
  body: { restaurant_id: shop.id, items: [{ name: 'Thali', qty: 2, price: 150 }] },
});

const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded',
  data: { order_id: order.id, amount: order.total } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
await call('/api/payments/webhook', { raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });

const status = (s, token) => call(`/api/orders/${order.id}/status`, { token, body: { status: s } });
await status('ACCEPTED', shop.token);
await status('READY', shop.token);
await new Promise((r) => setTimeout(r, 2000));

let rider, offer;
for (const r of a.riders) {
  const { offers } = await call(`/api/riders/${r.id}/offers`, { token: r.token });
  offer = offers.find((o) => o.order_id === order.id);
  if (offer) { rider = r; break; }
}
if (!offer) throw new Error('No offer created: check the server logs');

await call(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token, body: {} });
await status('PICKED_UP', rider.token);
await status('DELIVERED', rider.token);
console.log('\nPASS: full order flow works');
