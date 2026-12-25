# Architecture

One deployable with separate modules.

    client -> Fastify API (server.js, auth.js, support.js) -> PostgreSQL
                  |                                             ^
                  v                                             |
               Redis (GEO, queue, pub/sub) -> BullMQ worker (dispatch.js)

## Dispatch
1. Marking an order READY adds a queue job. Dispatch never runs inside that request.
2. The worker locks the order row, then searches riders within 5 km, nearest first.
3. It skips offline riders and riders recently offered this order.
4. It reserves a slot and creates an offer valid for 30 seconds.
5. A job running every second expires old offers, frees slots and re-queues waiting orders.

## No double assignment
- `SELECT ... FOR UPDATE` on the order serialises dispatch, accept and cancel.
- A partial unique index allows one PENDING offer per order.
- `UPDATE ... WHERE load < capacity` reserves capacity atomically, with a CHECK constraint as backup.
- Accept succeeds only if the offer is PENDING and not past `expires_at`.

## Accept after timeout
The accept query checks the expiry time itself, so a late accept gets 409 even if
the cleanup job has not run yet.

## Location writes
A ping does `GEOADD` and `ZADD` (last seen) in Redis, with no database write.
Riders silent for 60 seconds are skipped and removed. To scale: run more API instances
and split the geo keys by city or zone.

## Payments
HMAC over `t.rawBody`, timing-safe comparison, 5 minute window. The event id is a
primary key, saved in the same transaction as the update, so replays do nothing.

## AI support
The model reads order data through a `get_order` tool, scoped to the customer.
Delay reasons come from fixed time rules. If the model fails or mentions a wrong
status, a plain answer built from the database is returned.

## Next
Race tests in CI, event-driven tracking, batching by route, rate limiting.