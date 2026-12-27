# Krikbuzz Live

A real-time, mobile-first cricket match centre with WebSocket fan-out, reconnect replay, over predictions, moderated fan chat, non-blocking AI commentary, and grounded "Ask the match" Q&A.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Seed SQLite database (admin, demo fan, and "demo" match)
npm run seed

# 3. Start API + WebSocket Hub + live ball simulator (http://localhost:4000)
npm run dev:api

# 4. In another terminal, start the mobile-first web UI (http://localhost:5173)
npm --workspace apps/web run dev
```

### Seeded Accounts
- **Admin:** `admin@krikbuzz.live` / `AdminPass123!` (can call `POST /api/matches/:id/simulate`)
- **Fan:** `fan@krikbuzz.live` / `FanPass123!`

### Environment Variables
Copy `apps/api/.env.example` to `apps/api/.env`. `GEMINI_API_KEY` is optional — without it, Krikbuzz Live uses deterministic data-only commentary and grounded Q&A fallbacks so the app never hallucinates or crashes.

## API & WebSocket Contract

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/health` | Public | `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | Create fan account → `{ token, user }` |
| `POST /api/auth/login` | Public | Authenticate → `{ token, user }` |
| `GET /api/matches` | Public | Matches with live scorecards |
| `GET /api/matches/:id/balls?since=<seq>` | Public | All balls with `seq > since` |
| `WS /ws?matchId=<id>&since=<seq>` | Optional | Replay missed balls then stream live events |
| `POST /api/matches/:id/predictions` | Bearer | Predict over bucket (`0-5`, `6-10`, `11+`) |
| `GET /api/matches/:id/leaderboard` | Public | Live prediction standings |
| `GET /api/matches/:id/chat` | Public | Recent 50 chat messages |
| `POST /api/matches/:id/chat` | Bearer | Send message (`429` >5/10s, `422` abuse) |
| `POST /api/matches/:id/ask` | Public | Grounded Q&A strictly from stored match data |
| `POST /api/matches/:id/simulate` | Admin | Manually bowl next ball (`401`/`403` enforced) |

## Verification

```bash
npm run test:api     # Scorecard unit tests + replay + 50-client <1s WS fan-out test
npm run build:api    # TypeScript compilation check
npm --workspace apps/web run build
```

## Feature Status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth & roles | Done | JWT signup/login, `fan` & `admin` enforced server-side (`401`/`403`) |
| M2 Live feed & scorecard | Done | Sequenced deliveries, legal-ball overs, runs, wickets, run rate |
| M3 Realtime WS & replay | Done | `/ws?matchId=<id>&since=<seq>`, ordered replay, 50-client `<1s` test |
| M4 Predictions & leaderboard | Done | Lock on over start, unique per fan/over, 10/3 scoring |
| M5 Fan chat | Done | Realtime, 5 msgs / 10s rate limit (`429`), abuse moderation (`422`) |
| M6 AI commentary & Ask | Done | Async non-blocking commentary; grounded Q&A with deterministic fallback |
| M7 Product quality | Done | Mobile-first React UI, loading/empty/error states, ARIA basics |
| G1 Redis Pub/Sub scaling | Partial | Adapter implemented in `apps/api/src/pubsub.ts` (`docker-compose.yml` included) |
| G2 Innings summary | Done | 3 grounded highlights broadcast on innings end |
| Bonus: PWA / Push | Partial | Service worker & push subscribe endpoints implemented; `web-push` wicket sender pending |

## AI Usage Log

- Used AI coding assistance to scaffold the initial monorepo structure, TypeScript types, SQLite schema, Express/WebSocket contract tests, and documentation.
- All business logic, scorecard math, replay deduplication, rate limiting, and RBAC enforcement are verified via automated tests (`npm run test:api`).
- Gemini (`GEMINI_API_KEY`) is optional at runtime; deterministic data-only fallbacks are built into `apps/api/src/ai.ts`.

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, data model, replay flow, AI grounding strategy, and 100k-fan scaling trade-offs.

## Walkthrough Notes

1. **Reconnect replay:** Clients connect with `/ws?matchId=demo&since=<lastSeq>`. The server buffers live arrivals while querying SQLite for `seq > since`, replays missed balls in ascending order, drains the buffer deduplicated by `seq`, then switches to live fan-out.
2. **Preventing AI hallucinations:** Scorecards and player stats are computed deterministically from `balls`. "Ask the match" injects that exact JSON as the only allowed context and refuses questions outside it.
3. **What breaks first at 100,000 fans:** OS file descriptors (`ulimit -n`), per-socket RAM, redundant JSON serialization inside broadcast loops (mitigated by single pre-serialization + 1 MB `bufferedAmount` drop), reconnect thundering herds on the DB, and single-channel Redis Pub/Sub contention.
