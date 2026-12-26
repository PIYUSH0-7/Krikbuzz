# Krikbuzz Live — Architecture & Implementation Plan

> Real-time, mobile-first cricket match centre with AI commentary, grounded match Q&A, live predictions, moderated fan chat, and resilient WebSocket replay.

---

## 1. Research Synthesis & Key Architectural Decisions

Based on production real-time sports system patterns and LLM grounding research, four decisions anchor the entire architecture:

1. **Sequence-Numbered Event Log + Replay-Before-Live Handshake**
   - Redis Pub/Sub is fire-and-forget; mobile networks drop constantly. Every delivery (`ball`) is persisted in the database with a **strictly monotonic integer `seq`** per match (unique constraint `(match_id, seq)`).
   - On reconnect (`/ws?matchId=<id>&since=<seq>`), the server **replays every missed ball (`seq > since`) in ascending order**, buffers any live arrivals during replay, deduplicates by `seq`, and then seamlessly switches to live fan-out.
2. **Non-Blocking AI Pipeline (Never Block the Ball Feed)**
   - The ball simulator writes the ball, updates the scoreboard, broadcasts the `ball` WebSocket frame **immediately** (< 50 ms p95 target, well under the 1 s SLA), and triggers AI commentary generation **asynchronously**. When the LLM returns, a `commentary` patch frame (`{ type: "commentary", matchId, seq, text }`) is stored and broadcast.
3. **Deterministic Grounding & Zero-Hallucination Q&A**
   - LLMs never recall stats from weights or do arithmetic. For **Ask the match** (`POST /api/matches/:id/ask`), the backend **computes exact structured stats in code/SQL** (batting scorecard, bowling figures, partnerships, top scorer, extras, run rate, recent balls) and injects that JSON as the *only* allowed context.
   - A strict system prompt + **Answerability Gate** forces the model to refuse questions not answerable from the stored match data. Optional post-check verifies numbers appear in the source JSON; if the LLM key is missing or fails, a deterministic rule-based answerer handles common questions and cleanly refuses unknown ones.
4. **Horizontal Scale Ready (Redis Pub/Sub Hub)**
   - Stateless WebSocket gateway instances hold local `Map<matchId, Set<WebSocket>>` subscriptions. When Redis is configured (`REDIS_URL`), instances publish and subscribe to `match:<id>:events` for cross-instance fan-out (G1). Without Redis, an in-process EventEmitter runs the exact same interface so local dev and tests work zero-config.

---

## 2. Recommended Tech Stack

| Layer | Choice | Why |
|---|---|---|
| **Monorepo** | Single repo (`apps/web`, `apps/api`) or root `package.json` workspaces | Fast setup, shared TypeScript types & contract validation |
| **Backend API** | Node.js + Express + TypeScript | Matches required REST contract cleanly, huge ecosystem |
| **Realtime Hub** | `ws` (native WebSockets) mounted on same HTTP server | Lowest overhead, exact control over `/ws?matchId=<id>&since=<seq>`, `bufferedAmount` backpressure, ping/pong heartbeats |
| **Database** | PostgreSQL (via Prisma or `pg` + SQL migrations) — *with SQLite fallback option for zero-config local dev/tests* | ACID transactions for unique `(match_id, seq)` and `(match_id, user_id, innings, over)` prediction constraints |
| **Pub/Sub (G1)** | Redis (`ioredis` / `redis`) | Cross-instance WS fan-out + chat rate-limit sliding window |
| **AI Provider** | Gemini (`@google/genai`) with pluggable adapter (Groq / OpenRouter / deterministic fallback) | Fast low-latency models for commentary, moderation, and grounded Q&A |
| **Frontend** | Next.js (App Router, TypeScript) or React + Vite + Tailwind CSS | Mobile-first responsive UI, PWA manifest + Service Worker for offline scorecard |
| **Testing** | Vitest/Jest (unit + contract tests) + custom `ws` load script (50-client < 1 s test) | Proves every requirement in the Evaluation Checklist |

---

## 3. Data Model

### Tables / Entities

1. **`users`**
   - `id` (UUID, PK), `email` (unique), `password_hash` (bcrypt/scrypt), `name`, `role` (`'fan' | 'admin'`, default `'fan'`), `created_at`
2. **`matches`**
   - `id` (string PK, e.g. `'demo'`), `title`, `team_a`, `team_b`, `overs_limit` (e.g. 20 or 5 for fast looping demo), `status` (`'live' | 'innings_break' | 'completed'`), `current_innings` (1 or 2), `current_seq` (int, default 0), `batting_team`, `bowling_team`, `target` (nullable int), `updated_at`
3. **`balls`** *(append-only event log)*
   - `id` (bigserial PK), `match_id` (FK -> matches), `seq` (int, **UNIQUE `(match_id, seq)`**), `innings` (1|2), `over` (int, 0-indexed), `ball_in_over` (int, legal ball count 1..6), `is_legal` (boolean), `batter`, `bowler`, `runs_batter` (int), `extras` (int), `extra_type` (`null | 'wide' | 'no_ball' | 'bye' | 'leg_bye'`), `is_wicket` (boolean), `wicket_type` (nullable), `dismissed_batter` (nullable), `commentary` (nullable text), `created_at`
4. **`predictions`**
   - `id` (UUID PK), `match_id`, `user_id`, `innings` (1|2), `over` (int), `bucket` (`'0-5' | '6-10' | '11+'`), `points_awarded` (nullable int: 10, 3, or 0), `created_at`
   - **UNIQUE `(match_id, user_id, innings, over)`** — guarantees no double predictions at DB level
5. **`chat_messages`**
   - `id` (UUID PK), `match_id`, `user_id`, `user_name`, `text`, `created_at`
6. **`push_subscriptions`** *(Bonus)*
   - `id` (UUID PK), `user_id`, `endpoint` (unique), `p256dh`, `auth`, `created_at`

### Derived Scorecard Calculation (Source of Truth)
Always computed deterministically from `balls` for a given `innings` (and cached per `seq` for speed):
- **Runs** = `sum(runs_batter + extras)`
- **Wickets** = `count(is_wicket = true)`
- **Legal balls** = `count(is_legal = true)` (wides and no-balls do **not** increment legal balls)
- **Overs notation** = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}` (e.g., 14 legal balls → `2.2`)
- **Run rate** = `legalBalls > 0 ? (runs / (legalBalls / 6)).toFixed(2) : "0.00"`
- **Per-batter & per-bowler tables** derived directly from `balls` so AI Q&A and UI always match 100%.

---

## 4. Required API & WebSocket Contract

| Method & Path | Auth | Request / Query | Response |
|---|---|---|---|
| `GET /api/health` | Public | — | `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` | `201 { token, user: { id, email, name, role } }` |
| `POST /api/auth/login` | Public | `{ email, password }` | `200 { token, user: { id, email, name, role } }` |
| `GET /api/matches` | Public | — | `{ matches: [...] }` (includes live scorecard summary) |
| `GET /api/matches/:id/balls?since=<seq>` | Public | `since` (default `0`) | `{ balls: [...] }` ordered by `seq ASC`, where `seq > since` |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` | `201` prediction (409 if duplicate or over already started) |
| `GET /api/matches/:id/leaderboard` | Public | — | `{ leaderboard: [{ userId, name, points, correct }] }` |
| `POST /api/matches/:id/chat` | Bearer | `{ text }` | `201` msg (`429` if > 5 msgs/10s, `422` if abusive) |
| `POST /api/matches/:id/ask` | Public/Bearer | `{ question }` | `{ answer, grounded, sources }` |
| `POST /api/matches/:id/simulate` | **Admin only** | optional `{ count, delayMs }` | `200` (401 unauth, 403 non-admin) |
| `WS /ws?matchId=<id>&since=<seq>` | Optional token | — | JSON frames with `{ type: "ball", seq, ... }` |

### WebSocket Message Types
- `{ type: "ball", seq: number, matchId: string, ball: {...}, scorecard: {...} }`
- `{ type: "commentary", seq: number, matchId: string, text: string }`
- `{ type: "chat", matchId: string, message: {...} }`
- `{ type: "leaderboard", matchId: string, leaderboard: [...] }`
- `{ type: "innings_summary", matchId: string, innings: number, highlights: string[] }` *(G2)*

---

## 5. Deep-Dive Mechanics (Walkthrough Ready)

### A. Reconnect Replay (How a fan never misses a ball)
1. Client connects to `/ws?matchId=demo&since=12`.
2. Server registers the socket in a `replaying` buffer set **before** querying the DB.
3. Server fetches all balls where `match_id = 'demo' AND seq > 12 ORDER BY seq ASC`.
4. Server sends each missed ball (`13, 14, 15...`) in order, tracking `lastSentSeq`.
5. Server flushes any buffered live events with `seq > lastSentSeq` in order, then moves the socket to the active live set.
6. Client also tracks `lastSeq` in memory + `localStorage` and deduplicates incoming `seq <= lastSeq` on the UI side.
7. Heartbeat `ping/pong` every 30 s clears dead mobile sockets; client reconnects with exponential backoff + jitter.

### B. Prediction Locking & Scoring (M4)
- **Bucket values:** `0-5`, `6-10`, `11+` (adjacent map: `0-5 <-> 6-10 <-> 11+`).
- **Locking rule:** Before the first ball of `(innings, over)` is recorded, predictions are open. The instant a ball with that `(innings, over)` exists in `balls`, new submissions return `409 Conflict` (`"Over already started"`).
- **No duplicates:** Enforced by DB unique constraint `(match_id, user_id, innings, over)`.
- **Scoring rule:** When an over completes (6 legal balls or innings ends), sum `runs_batter + extras` for that over, map to the actual bucket, and award:
  - **10 pts** for exact bucket match
  - **3 pts** for adjacent bucket match (`0-5` vs `6-10`, or `6-10` vs `11+`)
  - **0 pts** otherwise
- Broadcast updated `leaderboard` event over WebSocket.

### C. Fan Chat Rate Limit & AI Moderation (M5)
- **Rate limit:** Sliding window of **5 messages per 10 seconds** per `user_id` (in-memory Map or Redis sorted set for multi-instance). Exceeding returns `429 Too Many Requests`.
- **AI Moderation:** Check message text via fast keyword/regex pre-filter (zero-latency block for obvious slurs/abuse) + LLM safety classifier. If flagged abusive, return **`422 Unprocessable Entity`** with `{ error: "Message blocked by moderation" }` and do **not** persist or broadcast.

### D. AI Commentary & Grounded "Ask the Match" (M6)
- **Commentary (async, non-blocking):** Prompt receives *only* the single ball JSON (`batter`, `bowler`, `runs`, `extras`, `isWicket`, `score`, `overs`). Strict 1-sentence limit. Stored on `balls.commentary` and pushed via WS `{ type: "commentary", seq, text }`.
- **Ask the Match:**
  1. Compute structured `matchContext` JSON from stored `balls` (scorecard, batting table, bowling table, partnerships, last 12 balls, fall of wickets).
  2. Call LLM with system prompt: *"Answer ONLY using MATCH_DATA JSON. Do not invent numbers, players, or historical facts. If the answer is not in MATCH_DATA, say you cannot answer from the current match data."*
  3. Return `{ answer: "..." }` cleanly. Never throw 500 if the LLM times out—fall back to deterministic stat lookup or polite refusal.

### E. What Breaks First at 100,000 Concurrent Fans?
1. **OS File Descriptors & Memory per Socket:** Default `ulimit -n` (1024) fails immediately; raise to 250k+ and plan ~2–5 GB RAM per 100k sockets across multiple gateway nodes.
2. **Single-Process Node Event Loop / JSON Serialization:** Calling `JSON.stringify` inside the per-client loop kills CPU. **Fix:** Serialize each ball frame **once**, then send the pre-encoded string/buffer to every client; add `ws.bufferedAmount > 1MB` drop for slow mobile clients.
3. **Reconnect Thundering Herd:** If a gateway restarts, 50k clients reconnect at once and hammer the DB with `balls?since=...`. **Fix:** Jittered exponential backoff + in-memory/Redis ring buffer (or Redis Streams `XREAD`) for recent balls instead of hitting Postgres on every reconnect.
4. **DB Write & Read Hotspots:** Scoreboard aggregations on every request saturate Postgres. **Fix:** Incremental in-memory match state + Redis cache; read replicas for historical `balls`.
5. **Single Redis Pub/Sub Channel:** One busy channel fans out to all nodes. **Fix:** Shard channels by `matchId` (`match:<id>:events`) so nodes only receive traffic for matches their connected clients are watching.

---

## 6. Phased Implementation Plan

1. **Phase 1 — Foundation & Data Layer**
   - Scaffold workspace (`apps/api`, `apps/web`), TypeScript configs, `.env.example`.
   - Implement DB schema, migrations, seed script (admin + demo fan + `demo` match).
   - Build pure `scorecard.ts` calculation module + unit tests (wides, no-balls, wickets, overs `X.Y`, run rate).
2. **Phase 2 — Auth, REST API & Simulator**
   - `GET /api/health`, `POST /api/auth/signup`, `POST /api/auth/login`, JWT middleware, role guard (`fan` vs `admin`).
   - `GET /api/matches`, `GET /api/matches/:id/balls?since=<seq>`, `POST /api/matches/:id/simulate` (admin only).
   - Always-live background ball simulator for `matchId: "demo"` emitting at least 1 ball every 3 seconds, looping cleanly forever.
3. **Phase 3 — WebSocket Hub & Reconnect Replay**
   - Mount `ws` at `/ws?matchId=<id>&since=<seq>`.
   - Implement replay-before-live buffer, pre-serialized broadcast, `bufferedAmount` backpressure, 30 s ping/pong heartbeat.
   - Add optional Redis Pub/Sub adapter (G1) with `REDIS_URL` env flag.
4. **Phase 4 — Predictions, Leaderboard & Fan Chat**
   - `POST /api/matches/:id/predictions` with lock check & unique constraint.
   - Over-completion scoring engine (10 / 3 / 0 pts) + `GET /api/matches/:id/leaderboard`.
   - `POST /api/matches/:id/chat` with 5/10s rate limiter (`429`) and moderation filter + LLM check (`422`).
5. **Phase 5 — AI Commentary, Grounded Q&A & Innings Summary**
   - Async non-blocking ball commentary generator (Gemini + fallback).
   - `POST /api/matches/:id/ask` with deterministic match context JSON & refusal guardrails.
   - Innings summary with 3 highlights on innings end (G2).
6. **Phase 6 — Mobile-First Frontend UI & Bonus**
   - Responsive dashboard: live scoreboard, connection status & auto-reconnect (`lastSeq`), ball-by-ball feed with commentary, predictions panel, leaderboard, moderated fan chat, "Ask the match" drawer.
   - Loading, empty, and error states; ARIA live regions for screen readers and full keyboard navigation.
   - Bonus: PWA manifest + Service Worker offline scorecard cache; Web Push VAPID wicket alerts; Web Speech API voice input for "Ask the match".
7. **Phase 7 — Verification & Documentation**
   - Contract tests covering every required endpoint and status code (200, 201, 401, 403, 409, 422, 429).
   - 50-client WebSocket fan-out load test verifying **< 1 s** delivery and reconnect replay ordering.
   - Clean `README.md` with setup, env vars, architecture diagram, and walkthrough notes.
