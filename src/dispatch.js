import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { pool, redis, queue, tx, lockOrder, release, publish, ApiError } from './db.js';

export const enqueue = (orderId, opts = {}) => queue.add('dispatch', { orderId }, { jobId: orderId, ...opts });

export async function saveLocation(riderId, lat, lng) {
  await redis.multi()
    .geoadd('riders', lng, lat, riderId)
    .zadd('seen', Date.now(), riderId)
    .exec();
}

async function dispatch(orderId) {
  await tx(async (c) => {
    const o = await lockOrder(c, orderId);
    if (o.status !== 'READY' || o.rider_id) return;
    const pending = await c.query(
      "SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
    if (pending.rowCount) return;
    const { rows: [r] } = await c.query('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id]);
    const near = await redis.geosearch('riders', 'FROMLONLAT', r.lng, r.lat,
      'BYRADIUS', 5, 'km', 'ASC');
    // skip riders who were offered this order in the last 2 minutes
    const tried = await c.query(
      "SELECT rider_id FROM offers WHERE order_id=$1 AND expires_at > now() - interval '90 seconds'",
      [orderId]);
    const skip = new Set(tried.rows.map((x) => x.rider_id));
    for (const riderId of near) {
      if (skip.has(riderId)) continue;
      const seen = await redis.zscore('seen', riderId);
      if (!seen || Date.now() - Number(seen) > 60_000) continue;
      // atomic capacity reservation
      const got = await c.query(
        'UPDATE users SET load = load + 1 WHERE id=$1 AND load < capacity', [riderId]);
      if (!got.rowCount) continue;
      await c.query(
        "INSERT INTO offers(id,order_id,rider_id,expires_at) VALUES($1,$2,$3,now() + interval '30 seconds')",
        [randomUUID(), orderId, riderId]);
      return;
    }
  });
}

export async function accept(offerId, riderId) {
  const { rows: [offer] } = await pool.query(
    'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
  if (!offer) throw new ApiError(404, 'NOT_FOUND', 'Offer not found');
  await tx(async (c) => {
    const o = await lockOrder(c, offer.order_id);
    const now = await c.query('SELECT status FROM offers WHERE id=$1', [offerId]);
    if (now.rows[0].status === 'ACCEPTED' && o.rider_id === riderId) return;
    const ok = await c.query(
      "UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND status='PENDING' AND expires_at > clock_timestamp()",
      [offerId]);
    if (!ok.rowCount) throw new ApiError(409, 'OFFER_EXPIRED', 'Offer is no longer available');
    await c.query('UPDATE orders SET rider_id=$1 WHERE id=$2', [riderId, o.id]);
  });
  await publish(offer.order_id);
  return { order_id: offer.order_id };
}

async function sweep() {
  const { rows } = await pool.query(
    "SELECT id, order_id FROM offers WHERE status='PENDING' AND expires_at <= now()");
  for (const offer of rows) {
    await tx(async (c) => {
      await lockOrder(c, offer.order_id);
      const x = await c.query(
        "UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' RETURNING rider_id",
        [offer.id]);
      if (x.rowCount) await release(c, x.rows[0].rider_id);
    });
  }
  const stale = await redis.zrangebyscore('seen', 0, Date.now() - 60_000);
 const waiting = await pool.query(
  `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')`);

  await Promise.all( waiting.rows.map((o) => enqueue(o.id, { priority: 10 })));
}

export async function startWorker() {
  await queue.upsertJobScheduler('sweep', { every: 1000 }, { name: 'sweep' });
  new Worker('dispatch', (job) => (job.name === 'sweep' ? sweep() : dispatch(job.data.orderId)),
    { connection: redis, concurrency: 5 })
    .on('failed', (_job, err) => console.error(err));
}
