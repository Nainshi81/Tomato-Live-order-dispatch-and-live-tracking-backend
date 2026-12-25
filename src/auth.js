import { randomUUID, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool, ApiError } from './db.js';

const derive = promisify(scrypt);
const hashPassword = async (password) => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(password, salt, 32)).toString('hex')}`;
};
const matches = async (password, stored) => {
  const [salt, hex] = stored.split(':');
  return timingSafeEqual(await derive(password, salt, 32), Buffer.from(hex, 'hex'));
};

export async function initAuth() {
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email text,
      ADD COLUMN IF NOT EXISTS password_hash text;
    CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email);
  `);
  // the admin comes only from env variables, nobody can register as admin
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    await pool.query(
      `INSERT INTO users(id,role,email,password_hash) VALUES($1,'admin',$2,$3)
       ON CONFLICT (email) DO NOTHING`,
      [randomUUID(), ADMIN_EMAIL.toLowerCase(), await hashPassword(ADMIN_PASSWORD)]);
  }
}

export function registerAuth(app) {
  const email = { type: 'string', maxLength: 200, pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' };
  const password = { type: 'string', minLength: 8, maxLength: 100 };
  const token = (u) => ({ id: u.id, role: u.role,
    token: app.jwt.sign({ sub: u.id, role: u.role }, { expiresIn: '1d' }) });

  app.post('/api/auth/register', { schema: { body: {
    type: 'object', required: ['email', 'password', 'role', 'lat', 'lng'], properties: {
      email, password,
      role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
      lat: { type: 'number', minimum: -85, maximum: 85 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
    } } } }, async (req, reply) => {
    const b = req.body;
    const { rows: [u] } = await pool.query(
      `INSERT INTO users(id,role,lat,lng,capacity,email,password_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING RETURNING id, role`,
      [randomUUID(), b.role, b.lat, b.lng, b.role === 'rider' ? 2 : 0,
        b.email.toLowerCase(), await hashPassword(b.password)]);
    if (!u) throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered');
    return reply.code(201).send(token(u));
  });

  app.post('/api/auth/login', { schema: { body: {
    type: 'object', required: ['email', 'password'], properties: { email, password } } } },
  async (req) => {
    const { rows: [u] } = await pool.query(
      'SELECT id, role, password_hash FROM users WHERE email=$1', [req.body.email.toLowerCase()]);
    if (!u || !(await matches(req.body.password, u.password_hash)))
      throw new ApiError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
    return token(u);
  });
}
