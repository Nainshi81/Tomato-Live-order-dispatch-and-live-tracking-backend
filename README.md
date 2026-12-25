# Tomato Live: order dispatch and live tracking backend

Live API docs: https://tomato-live-6buo.onrender.com/docs
(Free hosting: the first request after idle time can take about a minute.)

Stack: Node.js, Fastify, PostgreSQL, Redis, BullMQ, Gemini.

## Run locally
    docker compose up -d
    npm install
    # set the env variables below, then
    npm start

| Variable | Purpose |
|---|---|
| DATABASE_URL, REDIS_URL | Default to the local docker-compose services |
| JWT_SECRET | Required |
| WEBHOOK_SECRET | Payment signature secret |
| ENABLE_EVAL | `true` enables `/api/eval/actors` |
| GEMINI_API_KEY, GEMINI_MODEL | AI support (model is optional) |
| ADMIN_EMAIL, ADMIN_PASSWORD | Creates the admin at startup |

## API
Send `Authorization: Bearer <token>`. Errors look like `{"error":{"code","message"}}`.

| Endpoint | Notes |
|---|---|
| POST /api/auth/register | `{email, password, role, lat, lng}` |
| POST /api/auth/login | `{email, password}` |
| POST /api/orders | Header `Idempotency-Key`; `{restaurant_id, items:[{name, qty, price}]}` |
| POST /api/orders/:id/status | `{status}` |
| GET /api/orders/:id | Order with id, status, total |
| GET /api/orders/:id/track | SSE: status, rider position, eta_seconds |
| POST /api/riders/:id/location | `{lat, lng}`, every 5 seconds |
| GET /api/riders/:id/offers | Pending offers |
| POST /api/riders/:id/offers/:offerId/accept | 409 `OFFER_EXPIRED` if late |
| POST /api/payments/webhook | `X-Signature: t=..,v1=..` |
| POST /api/support/ask | `{question, order_id?}` |
| GET /api/support/delays | Delay reasons (admin, restaurant) |

## Order states
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. A restaurant can accept only a paid order.
Customers can cancel while PLACED or ACCEPTED, restaurants also while READY.

## Tests
    node test-flow.mjs      # full order flow
    node test-support.mjs   # AI support
    node simulate.mjs       # 100 riders, 300 orders, checks double assignment and capacity

    node --test test-rules.mjs  # webhook, state, race, timeout, offline, tracking

Rate limits per user per minute: 3000 API calls, 10 AI questions, 10 logins per email.

Set `BASE_URL` to test a deployment. Local simulator run: 300/300 delivered,
0 double assignments, 0 over capacity, 0 errors, 70 seconds.

## Limitations
- No refunds, surge pricing or route-aware batching.
- ETA uses straight-line distance at 18 km/h.
- The tracking stream refreshes by reading the database every 3 seconds per client.
- The AI answer check covers status codes only, not every possible false statement.