import crypto from 'node:crypto';
import { getDb } from './db/index.js';
import type { LeaderboardEntry, Prediction, PredictionBucket } from './types.js';

const BUCKET_ORDER: PredictionBucket[] = ['0-5', '6-10', '11+'];

export function runsToBucket(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scoreBucket(predicted: PredictionBucket, actual: PredictionBucket): number {
  const diff = Math.abs(BUCKET_ORDER.indexOf(predicted) - BUCKET_ORDER.indexOf(actual));
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function hasOverStarted(matchId: string, innings: 1 | 2, over: number): boolean {
  const db = getDb();
  const row = db
    .prepare('SELECT 1 FROM balls WHERE match_id = ? AND innings = ? AND over = ? LIMIT 1')
    .get(matchId, innings, over);
  return Boolean(row);
}

export class PredictionError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function submitPrediction(input: {
  matchId: string;
  userId: string;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
}): Prediction {
  if (hasOverStarted(input.matchId, input.innings, input.over)) {
    throw new PredictionError('Over has already started; predictions are locked', 409);
  }

  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    db.prepare(`
      INSERT INTO predictions (id, match_id, user_id, innings, over, bucket, points_awarded, created_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(id, input.matchId, input.userId, input.innings, input.over, input.bucket, now);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNIQUE')) {
      throw new PredictionError('You already predicted this over', 409);
    }
    throw err;
  }

  return {
    id,
    matchId: input.matchId,
    userId: input.userId,
    innings: input.innings,
    over: input.over,
    bucket: input.bucket,
    pointsAwarded: null,
    createdAt: now,
  };
}

export function scoreCompletedOver(
  matchId: string,
  innings: 1 | 2,
  over: number
): { scoredCount: number; actualRuns: number; actualBucket: PredictionBucket; leaderboard: LeaderboardEntry[] } {
  const db = getDb();

  const sumRow = db
    .prepare(
      'SELECT COALESCE(SUM(runs_batter + extras), 0) AS total FROM balls WHERE match_id = ? AND innings = ? AND over = ?'
    )
    .get(matchId, innings, over) as { total: number };

  const actualRuns = Number(sumRow?.total ?? 0);
  const actualBucket = runsToBucket(actualRuns);

  const pending = db
    .prepare(
      'SELECT id, bucket FROM predictions WHERE match_id = ? AND innings = ? AND over = ? AND points_awarded IS NULL'
    )
    .all(matchId, innings, over) as unknown as Array<{ id: string; bucket: PredictionBucket }>;

  const updateStmt = db.prepare('UPDATE predictions SET points_awarded = ? WHERE id = ?');
  for (const pred of pending) {
    const points = scoreBucket(pred.bucket, actualBucket);
    updateStmt.run(points, pred.id);
  }

  return {
    scoredCount: pending.length,
    actualRuns,
    actualBucket,
    leaderboard: getLeaderboard(matchId),
  };
}

export function getLeaderboard(matchId: string): LeaderboardEntry[] {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT
        u.id AS user_id,
        u.name AS name,
        COALESCE(SUM(p.points_awarded), 0) AS points,
        COUNT(p.id) AS predictions_count,
        SUM(CASE WHEN p.points_awarded = 10 THEN 1 ELSE 0 END) AS exact_hits
      FROM predictions p
      INNER JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY u.id, u.name
      ORDER BY points DESC, exact_hits DESC, name ASC
    `)
    .all(matchId) as unknown as Array<{
    user_id: string;
    name: string;
    points: number;
    predictions_count: number;
    exact_hits: number;
  }>;

  return rows.map((r) => ({
    userId: r.user_id,
    name: r.name,
    points: Number(r.points ?? 0),
    predictionsCount: Number(r.predictions_count ?? 0),
    exactHits: Number(r.exact_hits ?? 0),
  }));
}
