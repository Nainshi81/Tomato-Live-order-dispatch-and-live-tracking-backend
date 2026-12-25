import { pool, ApiError } from './db.js';

const MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.1-flash-lite';
const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

// timestamps are filled by a trigger, so other code does not change
export const initSupport = () => pool.query(`
  ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS status_at timestamptz NOT NULL DEFAULT now();
  CREATE OR REPLACE FUNCTION touch_status() RETURNS trigger AS $$
  BEGIN
    IF NEW.status <> OLD.status THEN NEW.status_at = now(); END IF;
    RETURN NEW;
  END $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER orders_touch BEFORE UPDATE ON orders
    FOR EACH ROW EXECUTE FUNCTION touch_status();
`);

// rules decide the reason, never the LLM. [minutes allowed, reason]
function classify(o, minutes) {
  const rules = {
    PLACED: o.paid ? [3, 'RESTAURANT_NOT_ACCEPTED'] : [3, 'PAYMENT_PENDING'],
    ACCEPTED: [20, 'KITCHEN_SLOW'],
    READY: o.rider_id ? [15, 'PICKUP_DELAYED'] : [2, 'NO_RIDER_AVAILABLE'],
    PICKED_UP: [30, 'DELIVERY_SLOW'],
  };
  const rule = rules[o.status];
  return rule && minutes > rule[0] ? rule[1] : 'NO_DELAY_DETECTED';
}

const facts = (o) => {
  const minutes = Math.round((Date.now() - o.status_at.getTime()) / 60000);
  return { order_id: o.id, status: o.status, paid: o.paid, rider_assigned: !!o.rider_id,
    minutes_in_status: minutes, delay_reason: classify(o, minutes) };
};

async function findOrder(user, orderId) {
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE ($1::text IS NULL OR id=$1)
     AND ($2 = 'admin' OR customer_id=$3) ORDER BY created_at DESC LIMIT 1`,
    [orderId ?? null, user.role, user.sub]);
  if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  return facts(rows[0]);
}

const fallback = (f) => `Your order is ${f.status} (for ${f.minutes_in_status} min). ` +
  `Delay reason: ${f.delay_reason}.`;

async function gemini(contents, mode) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text:
          'You are food delivery support. Use only get_order data. Write the status code exactly ' +
          'as returned and mention no other status code. Never guess times, places or reasons. ' +
          'Answer in at most 2 sentences.' }] },
        contents,
        tools: [{ functionDeclarations: [{ name: 'get_order',
          description: "Get the real data of the customer's order" }] }],
        toolConfig: { functionCallingConfig: { mode } },
      }),
    });
  if (!res.ok) throw new Error(`Gemini ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()).candidates[0].content;
}

async function answer(question, f) {
  const contents = [{ role: 'user', parts: [{ text: question }] }];
  const first = await gemini(contents, 'ANY'); // force the tool call
  const call = first.parts.find((p) => p.functionCall)?.functionCall;
  if (!call) throw new Error('No tool call');
  contents.push(first, { role: 'user', parts: [{ functionResponse:
    { name: call.name, id: call.id, response: f } }] });
  const last = await gemini(contents, 'NONE');
  const text = last.parts.map((p) => p.text ?? '').join('').trim();
  const wrong = STATUSES.some((s) => s !== f.status && new RegExp(`\\b${s}\\b`).test(text));
  if (wrong || !text.includes(f.status)) throw new Error('Ungrounded answer');
  return text;
}

export function registerSupport(app, auth) {
  app.post('/api/support/ask', {
    preHandler: auth('customer', 'admin'),
    schema: { body: { type: 'object', required: ['question'], properties: {
      question: { type: 'string', minLength: 1, maxLength: 500 },
      order_id: { type: 'string' } } } },
  }, async (req) => {
    const f = await findOrder(req.user, req.body.order_id);
    try {
      return { answer: await answer(req.body.question, f), source: 'llm', ...f };
    } catch (e) {
      req.log.warn(e.message);
      return { answer: fallback(f), source: 'fallback', ...f };
    }
  });

  // delay reasons for ops: admin sees all, a restaurant sees its own
  app.get('/api/support/delays', { preHandler: auth('admin', 'restaurant') }, async (req) => {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')
       AND ($1 = 'admin' OR restaurant_id=$2)`, [req.user.role, req.user.sub]);
    return { orders: rows.map(facts).filter((f) => f.delay_reason !== 'NO_DELAY_DETECTED') };
  });
}
