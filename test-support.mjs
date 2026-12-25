const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const post = async (path, body, headers = {}) => {
  const res = await fetch(BASE + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return res.json();
};
const a = await post('/api/eval/actors',
  { restaurants: 1, customers: 1, near: { lat: 28.55, lng: 77.55 } });
const auth = { authorization: `Bearer ${a.customers[0].token}` };
await post('/api/orders', { restaurant_id: a.restaurants[0].id,
  items: [{ name: 'Thali', qty: 1, price: 150 }] }, { ...auth, 'idempotency-key': crypto.randomUUID() });
console.log(await post('/api/support/ask', { question: 'Where is my order?' }, auth));
