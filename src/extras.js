import { redis, ApiError } from './db.js';

export function registerExtras(app) {
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));

  // limits per user (not per IP), generous enough for load simulators
  app.addHook('preHandler', async (req) => {
    const url = req.routeOptions.url;
    let key, max;
    if (url === '/api/auth/login') [key, max] = [`login:${req.body.email.toLowerCase()}`, 10];
    else if (req.user) [key, max] = url === '/api/support/ask'
      ? [`ask:${req.user.sub}`, 10] : [`api:${req.user.sub}`, 3000];
    else return;
    const name = `rate:${key}:${Math.floor(Date.now() / 60_000)}`;
    const [[, count]] = await redis.multi().incr(name).expire(name, 60).exec();
    if (count > max) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, retry in a minute');
  });
}