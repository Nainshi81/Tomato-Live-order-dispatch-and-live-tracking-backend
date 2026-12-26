import pg from 'pg';
import Redis from 'ioredis';
import { Queue } from 'bullmq';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:dev@localhost:5432/tomato',
});
const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const redis = new Redis(url, { maxRetriesPerRequest: null });
export const queue = new Queue('dispatch', {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

export class ApiError extends Error {
  constructor(statusCode, code, message = code) {
    super(message);
    Object.assign(this, { statusCode, code });
  }
}

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export const lockOrder = async (c, id) => {
  const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
  if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  return rows[0];
};

export const release = (c, riderId) =>
  c.query('UPDATE users SET load = load - 1 WHERE id=$1 AND load > 0', [riderId]);

export const publish = (orderId) => redis.publish(`order:${orderId}`, 'changed');

export const migrate = () => pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY, role text NOT NULL, lat float8, lng float8,
    capacity int NOT NULL DEFAULT 0, load int NOT NULL DEFAULT 0,
    CHECK (load >= 0 AND load <= capacity));
  CREATE TABLE IF NOT EXISTS orders (
    id text PRIMARY KEY, customer_id text NOT NULL, restaurant_id text NOT NULL,
    rider_id text, status text NOT NULL DEFAULT 'PLACED', total numeric NOT NULL,
    items jsonb NOT NULL, paid boolean NOT NULL DEFAULT false,
    idem_key text NOT NULL, body_hash text NOT NULL,
    UNIQUE (customer_id, idem_key));
  CREATE TABLE IF NOT EXISTS offers (
    id text PRIMARY KEY, order_id text NOT NULL, rider_id text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING', expires_at timestamptz NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON offers(order_id) WHERE status='PENDING';
  CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id);
  CREATE TABLE IF NOT EXISTS payment_events (id text PRIMARY KEY);
`);