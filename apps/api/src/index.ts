import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { getDb } from './db/index.js';
import { seedDatabase } from './db/seed.js';
import { computeScorecard } from './scorecard.js';
import {
  createUser,
  findUserByEmail,
  getAllMatchBalls,
  getBallsSince,
  getMatchById,
  listMatches,
  toPublicUser,
} from './repositories.js';
import { requireAuth, requireRole, signToken, type AuthenticatedRequest } from './auth.js';
import { simulateNextBall, startMatchSimulator, onBallSimulated } from './simulator.js';
import { attachWebSocketHub, broadcastToMatch } from './wsHub.js';
import { createRedisPubSub, setMatchPubSub } from './pubsub.js';
import {
  getLeaderboard,
  PredictionError,
  scoreCompletedOver,
  submitPrediction,
} from './predictions.js';
import {
  checkChatRateLimit,
  getRecentChatMessages,
  moderateChatMessage,
  saveChatMessage,
} from './chat.js';
import {
  answerMatchQuestion,
  generateBallCommentary,
  generateInningsHighlights,
} from './ai.js';
import { updateBallCommentary } from './repositories.js';

// Ensure DB schema + seed data exist before accepting traffic
seedDatabase();

const app = express();
app.use(cors());
app.use(express.json());

// --- Health ---
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// --- Auth ---
const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(80),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

app.post('/api/auth/signup', (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid signup payload', details: parsed.error.flatten() });
    return;
  }

  const existing = findUserByEmail(parsed.data.email);
  if (existing) {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }

  const passwordHash = bcrypt.hashSync(parsed.data.password, 10);
  const record = createUser({
    email: parsed.data.email,
    passwordHash,
    name: parsed.data.name,
    role: 'fan',
  });
  const user = toPublicUser(record);
  const token = signToken(user);

  res.status(201).json({ token, user });
});

app.post('/api/auth/login', (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid login payload' });
    return;
  }

  const record = findUserByEmail(parsed.data.email);
  if (!record || !bcrypt.compareSync(parsed.data.password, record.passwordHash)) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  const user = toPublicUser(record);
  const token = signToken(user);
  res.json({ token, user });
});

// --- Matches & Balls ---
app.get('/api/matches', (_req, res) => {
  const matches = listMatches().map((match) => {
    const balls = getAllMatchBalls(match.id);
    const scorecard = computeScorecard(balls, match.currentInnings);
    return { ...match, scorecard };
  });
  res.json({ matches });
});

app.get('/api/matches/:id/balls', (req, res) => {
  const match = getMatchById(req.params.id);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }

  const sinceRaw = req.query.since;
  const since = typeof sinceRaw === 'string' && !Number.isNaN(Number(sinceRaw))
    ? Math.max(0, Math.floor(Number(sinceRaw)))
    : 0;

  const balls = getBallsSince(match.id, since);
  res.json({ balls });
});

// --- Admin-only Simulate Endpoint ---
app.post(
  '/api/matches/:id/simulate',
  requireAuth,
  requireRole('admin'),
  (req: AuthenticatedRequest, res) => {
    const match = getMatchById(req.params.id as string);
    if (!match) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }

    const result = simulateNextBall(match.id);
    res.json({
      ball: result.ball,
      scorecard: result.scorecard,
      inningsEnded: result.inningsEnded,
      matchReset: result.matchReset,
    });
  }
);

// --- Predictions & Leaderboard ---
const predictionSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(0),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

app.post('/api/matches/:id/predictions', requireAuth, (req: AuthenticatedRequest, res) => {
  const match = getMatchById(req.params.id as string);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }

  const parsed = predictionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid prediction payload', details: parsed.error.flatten() });
    return;
  }

  try {
    const prediction = submitPrediction({
      matchId: match.id,
      userId: req.user!.id,
      innings: parsed.data.innings,
      over: parsed.data.over,
      bucket: parsed.data.bucket,
    });
    res.status(201).json({ prediction });
  } catch (err) {
    if (err instanceof PredictionError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    throw err;
  }
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  const match = getMatchById(req.params.id);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }
  const leaderboard = getLeaderboard(match.id);
  res.json({ leaderboard });
});

// --- Fan Chat (Rate Limit + Moderation) ---
const chatSchema = z.object({
  text: z.string().min(1).max(500),
});

app.get('/api/matches/:id/chat', (req, res) => {
  const match = getMatchById(req.params.id);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }
  const messages = getRecentChatMessages(match.id, 50);
  res.json({ messages });
});

app.post('/api/matches/:id/chat', requireAuth, (req: AuthenticatedRequest, res) => {
  const match = getMatchById(req.params.id as string);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid chat message' });
    return;
  }

  const rate = checkChatRateLimit(req.user!.id);
  if (!rate.allowed) {
    res.status(429).json({
      error: 'Rate limit exceeded: max 5 messages per 10 seconds',
      retryAfterMs: rate.retryAfterMs,
    });
    return;
  }

  const mod = moderateChatMessage(parsed.data.text);
  if (mod.flagged) {
    res.status(422).json({ error: mod.reason ?? 'Message blocked by moderation' });
    return;
  }

  const message = saveChatMessage({
    matchId: match.id,
    userId: req.user!.id,
    userName: req.user!.name,
    text: parsed.data.text.trim(),
  });

  broadcastToMatch(match.id, {
    type: 'chat',
    matchId: match.id,
    message,
  });

  res.status(201).json({ message });
});

// --- Web Push Subscriptions (Bonus) ---
const pushSubSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

app.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY ?? null });
});

app.post('/api/push/subscribe', (req, res) => {
  const parsed = pushSubSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid push subscription payload' });
    return;
  }

  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
    VALUES (?, NULL, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      p256dh = excluded.p256dh,
      auth = excluded.auth
  `).run(id, parsed.data.endpoint, parsed.data.keys.p256dh, parsed.data.keys.auth, now);

  res.status(201).json({ subscribed: true });
});

// --- AI: Ask the Match (Grounded Q&A) ---
const askSchema = z.object({
  question: z.string().min(2).max(300),
});

app.post('/api/matches/:id/ask', async (req, res) => {
  const match = getMatchById(req.params.id);
  if (!match) {
    res.status(404).json({ error: 'Match not found' });
    return;
  }

  const parsed = askSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid question payload' });
    return;
  }

  const balls = getAllMatchBalls(match.id);
  const result = await answerMatchQuestion(match, balls, parsed.data.question);
  res.json(result);
});

const PORT = Number(process.env.PORT ?? 4000);
const server = http.createServer(app);
attachWebSocketHub(server);

onBallSimulated((result) => {
  // 1. Broadcast ball immediately (never wait for AI commentary)
  broadcastToMatch(result.ball.matchId, {
    type: 'ball',
    seq: result.ball.seq,
    matchId: result.ball.matchId,
    ball: result.ball,
    scorecard: result.scorecard,
  });

  // 2. Async non-blocking AI commentary generation
  generateBallCommentary(result.ball, result.scorecard)
    .then((text) => {
      updateBallCommentary(result.ball.matchId, result.ball.seq, text);
      broadcastToMatch(result.ball.matchId, {
        type: 'commentary',
        matchId: result.ball.matchId,
        seq: result.ball.seq,
        text,
      });
    })
    .catch((err) => {
      console.error('Commentary generation error:', err);
    });

  // 3. Score predictions automatically when an over finishes (6th legal ball) or innings ends
  const overCompleted = result.ball.isLegal && result.ball.ballInOver === 6;
  if (overCompleted || result.inningsEnded) {
    const scored = scoreCompletedOver(
      result.ball.matchId,
      result.ball.innings,
      result.ball.over
    );
    if (scored.scoredCount > 0) {
      broadcastToMatch(result.ball.matchId, {
        type: 'leaderboard',
        matchId: result.ball.matchId,
        leaderboard: scored.leaderboard,
      });
    }
  }

  // 4. Broadcast 3 grounded highlights when an innings ends (G2)
  if (result.inningsEnded) {
    const match = getMatchById(result.ball.matchId);
    const battingTeam =
      result.ball.innings === 1 ? (match?.teamA ?? 'Team A') : (match?.teamB ?? 'Team B');
    const highlights = generateInningsHighlights(battingTeam, result.scorecard);
    broadcastToMatch(result.ball.matchId, {
      type: 'innings_summary',
      matchId: result.ball.matchId,
      innings: result.ball.innings,
      highlights,
    });
  }
});

// Export server/app for testing and extensions
export { app, server };

const isDirectRun =
  process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/src/index.ts');

if (isDirectRun || process.env.START_SERVER === 'true') {
  const intervalMs = Number(process.env.SIMULATOR_INTERVAL_MS ?? 2500);
  const redisUrl = process.env.REDIS_URL;

  const boot = async () => {
    if (redisUrl) {
      try {
        const redisAdapter = await createRedisPubSub(redisUrl);
        redisAdapter.subscribe((matchId, msg) => broadcastToMatch(matchId, msg));
        setMatchPubSub(redisAdapter);
        console.log(`Redis Pub/Sub connected (${redisUrl}) — multi-instance WS scaling active.`);
      } catch (err) {
        console.warn('Redis unavailable, falling back to in-memory pub/sub:', err);
      }
    }

    server.listen(PORT, () => {
      console.log(`Krikbuzz Live API listening on http://localhost:${PORT}`);
      if (intervalMs > 0) {
        startMatchSimulator('demo', intervalMs);
      }
    });
  };

  void boot();
}
