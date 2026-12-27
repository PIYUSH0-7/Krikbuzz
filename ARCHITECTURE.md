# Krikbuzz Live — Architecture

## System Overview

```mermaid
flowchart LR
  subgraph Client["Web Client (React + Vite PWA)"]
    UI["Mobile-First Match Centre"]
    WSClient["WebSocket Client (seq tracking)"]
    SW["Service Worker (offline scorecard)"]
  end

  subgraph API["API & Realtime Server (Node + Express + ws)"]
    HTTP["REST API (/api/*)"]
    WSHub["WebSocket Hub (/ws)"]
    Sim["Ball Simulator (demo match)"]
    AI["AI Module (Gemini + grounded fallback)"]
    PubSub["Pub/Sub Adapter (in-memory / Redis)"]
  end

  subgraph Data["Persistence & Scaling"]
    SQLite["SQLite (WAL mode)"]
    Redis["Redis Pub/Sub (optional multi-instance)"]
  end

  UI -->|REST + Bearer JWT| HTTP
  WSClient <-->|WS replay + live fan-out| WSHub
  HTTP --> SQLite
  Sim --> SQLite
  Sim --> WSHub
  Sim -->|async non-blocking| AI
  AI --> SQLite
  AI --> WSHub
  WSHub <--> PubSub
  PubSub -.-> Redis
  HTTP --> AI
  SW -.-> UI
```

## Data Model

Defined in [schema.sql](apps/api/src/db/schema.sql):

- **`users`**: `id`, `email` (unique), `password_hash` (bcrypt), `name`, `role` (`fan` | `admin`), `created_at`.
- **`matches`**: `id`, `title`, `team_a`, `team_b`, `overs_limit`, `status` (`live` | `innings_break` | `completed`), `current_innings`, `current_seq`, `batting_team`, `bowling_team`, `target`, `updated_at`.
- **`balls`**: `id`, `match_id`, `seq` (unique per match), `innings`, `over`, `ball_in_over`, `is_legal`, `batter`, `bowler`, `runs_batter`, `extras`, `extra_type` (`wide` | `no_ball` | `bye` | `leg_bye`), `is_wicket`, `wicket_type`, `dismissed_batter`, `commentary`, `created_at`. Indexed on `(match_id, seq)`.
- **`predictions`**: `id`, `match_id`, `user_id`, `innings`, `over`, `bucket` (`0-5` | `6-10` | `11+`), `points_awarded`, `created_at`. Unique constraint `(match_id, user_id, innings, over)` prevents double predictions.
- **`chat_messages`**: `id`, `match_id`, `user_id`, `user_name`, `text`, `created_at`. Indexed on `(match_id, created_at)`.
- **`push_subscriptions`**: `id`, `user_id`, `endpoint` (unique), `p256dh`, `auth`, `created_at`.

## Key Flows & Design Decisions

### 1. Reconnect Replay Without Missed Balls
- Clients connect to `/ws?matchId=<id>&since=<lastSeq>`.
- While querying SQLite for `balls` where `seq > since`, the server buffers any concurrent live events for that socket.
- Missed balls are replayed in ascending `seq` order, then the buffer is drained with `seq` deduplication before switching to live fan-out.

### 2. Grounded AI (Preventing Hallucinations)
- Scorecards, overs (legal balls only), run rate, and player stats are computed deterministically from persisted `balls` in [scorecard.ts](apps/api/src/scorecard.ts).
- Ball commentary runs asynchronously *after* the ball is broadcast so an LLM outage or latency never blocks the live feed.
- `POST /api/matches/:id/ask` passes only the computed scorecard and stored balls as context and refuses out-of-scope questions. Without `GEMINI_API_KEY`, deterministic data-only fallbacks are used.

### 3. Predictions, Chat & Role Enforcement
- Roles (`fan`, `admin`) are enforced server-side via JWT Bearer middleware (`POST /api/matches/:id/simulate` returns `401` unauthenticated, `403` for `fan`, `200` for `admin`).
- Predictions lock once an over starts and are scored automatically when an over or innings ends (10 points exact bucket, 3 points adjacent bucket).
- Fan chat enforces a sliding-window rate limit (`429`, 5 messages per 10s) and abuse moderation (`422`).

### 4. Trade-offs & What Breaks First at 100,000 Fans
- **SQLite single-writer** is ideal for fast local dev and a single container, but at high write concurrency it should be replaced with PostgreSQL.
- **OS file descriptors & per-socket memory** become the first bottleneck for 100k concurrent WebSockets, requiring horizontal fan-out behind a load balancer.
- **Broadcast serialization & slow clients** are mitigated by pre-serializing outbound JSON once and dropping slow sockets when `bufferedAmount` exceeds 1 MB.
- **Reconnect thundering herd** after a brief outage should be mitigated with jittered backoff and caching recent ball ranges in Redis rather than hitting the primary DB per socket.
- **Redis Pub/Sub (`pubsub.ts`)** enables multi-instance WebSocket scaling, but a single Redis node/channel eventually saturates and would need sharded channels or a dedicated pub/sub tier.
