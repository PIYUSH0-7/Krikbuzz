import crypto from 'node:crypto';
import { getDb } from './db/index.js';
import type {
  BallEvent,
  ExtraType,
  Match,
  MatchStatus,
  User,
  UserRecord,
  UserRole,
} from './types.js';

interface DbUserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: string;
  created_at: string;
}

interface DbMatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  overs_limit: number;
  status: string;
  current_innings: number;
  current_seq: number;
  batting_team: string;
  bowling_team: string;
  target: number | null;
  updated_at: string;
}

interface DbBallRow {
  id: number;
  match_id: string;
  seq: number;
  innings: number;
  over: number;
  ball_in_over: number;
  is_legal: number;
  batter: string;
  bowler: string;
  runs_batter: number;
  extras: number;
  extra_type: string | null;
  is_wicket: number;
  wicket_type: string | null;
  dismissed_batter: string | null;
  commentary: string | null;
  created_at: string;
}

function mapUser(row: DbUserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    name: row.name,
    role: row.role as UserRole,
    createdAt: row.created_at,
  };
}

export function toPublicUser(user: UserRecord): User {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt,
  };
}

function mapMatch(row: DbMatchRow): Match {
  return {
    id: row.id,
    title: row.title,
    teamA: row.team_a,
    teamB: row.team_b,
    oversLimit: row.overs_limit,
    status: row.status as MatchStatus,
    currentInnings: row.current_innings as 1 | 2,
    currentSeq: row.current_seq,
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    target: row.target,
    updatedAt: row.updated_at,
  };
}

function mapBall(row: DbBallRow): BallEvent {
  return {
    id: row.id,
    matchId: row.match_id,
    seq: row.seq,
    innings: row.innings as 1 | 2,
    over: row.over,
    ballInOver: row.ball_in_over,
    isLegal: row.is_legal === 1,
    batter: row.batter,
    bowler: row.bowler,
    runsBatter: row.runs_batter,
    extras: row.extras,
    extraType: (row.extra_type as ExtraType | null) ?? null,
    isWicket: row.is_wicket === 1,
    wicketType: row.wicket_type,
    dismissedBatter: row.dismissed_batter,
    commentary: row.commentary,
    createdAt: row.created_at,
  };
}

// --- Users ---

export function findUserByEmail(email: string): UserRecord | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email.toLowerCase()) as DbUserRow | undefined;
  return row ? mapUser(row) : null;
}

export function findUserById(id: string): UserRecord | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as DbUserRow | undefined;
  return row ? mapUser(row) : null;
}

export function createUser(input: {
  email: string;
  passwordHash: string;
  name: string;
  role?: UserRole;
}): UserRecord {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const email = input.email.toLowerCase();
  const role: UserRole = input.role ?? 'fan';

  db.prepare(`
    INSERT INTO users (id, email, password_hash, name, role, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, email, input.passwordHash, input.name, role, now);

  return { id, email, passwordHash: input.passwordHash, name: input.name, role, createdAt: now };
}

// --- Matches ---

export function listMatches(): Match[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM matches ORDER BY id ASC').all() as unknown as DbMatchRow[];
  return rows.map(mapMatch);
}

export function getMatchById(matchId: string): Match | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM matches WHERE id = ?')
    .get(matchId) as DbMatchRow | undefined;
  return row ? mapMatch(row) : null;
}

export function updateMatchState(
  matchId: string,
  patch: Partial<{
    status: MatchStatus;
    currentInnings: 1 | 2;
    currentSeq: number;
    battingTeam: string;
    bowlingTeam: string;
    target: number | null;
  }>
): void {
  const db = getDb();
  const now = new Date().toISOString();
  const fields: string[] = ['updated_at = ?'];
  const values: Array<string | number | null> = [now];

  if (patch.status !== undefined) {
    fields.push('status = ?');
    values.push(patch.status);
  }
  if (patch.currentInnings !== undefined) {
    fields.push('current_innings = ?');
    values.push(patch.currentInnings);
  }
  if (patch.currentSeq !== undefined) {
    fields.push('current_seq = ?');
    values.push(patch.currentSeq);
  }
  if (patch.battingTeam !== undefined) {
    fields.push('batting_team = ?');
    values.push(patch.battingTeam);
  }
  if (patch.bowlingTeam !== undefined) {
    fields.push('bowling_team = ?');
    values.push(patch.bowlingTeam);
  }
  if (patch.target !== undefined) {
    fields.push('target = ?');
    values.push(patch.target);
  }

  values.push(matchId);
  db.prepare(`UPDATE matches SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

// --- Balls ---

export function getBallsSince(matchId: string, sinceSeq = 0): BallEvent[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
    .all(matchId, sinceSeq) as unknown as DbBallRow[];
  return rows.map(mapBall);
}

export function getAllMatchBalls(matchId: string): BallEvent[] {
  return getBallsSince(matchId, 0);
}

export function insertBallWithNextSeq(
  ball: Omit<BallEvent, 'id' | 'seq' | 'createdAt'>
): BallEvent {
  const db = getDb();
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db
      .prepare('SELECT current_seq FROM matches WHERE id = ?')
      .get(ball.matchId) as { current_seq: number } | undefined;

    if (!row) {
      throw new Error(`Match "${ball.matchId}" not found`);
    }

    const nextSeq = row.current_seq + 1;

    const result = db
      .prepare(`
        INSERT INTO balls (
          match_id, seq, innings, over, ball_in_over, is_legal,
          batter, bowler, runs_batter, extras, extra_type,
          is_wicket, wicket_type, dismissed_batter, commentary, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        ball.matchId,
        nextSeq,
        ball.innings,
        ball.over,
        ball.ballInOver,
        ball.isLegal ? 1 : 0,
        ball.batter,
        ball.bowler,
        ball.runsBatter,
        ball.extras,
        ball.extraType,
        ball.isWicket ? 1 : 0,
        ball.wicketType,
        ball.dismissedBatter,
        ball.commentary,
        now
      );

    db.prepare('UPDATE matches SET current_seq = ?, updated_at = ? WHERE id = ?').run(
      nextSeq,
      now,
      ball.matchId
    );

    db.exec('COMMIT;');

    return {
      ...ball,
      id: Number(result.lastInsertRowid),
      seq: nextSeq,
      createdAt: now,
    };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function updateBallCommentary(matchId: string, seq: number, commentary: string): void {
  const db = getDb();
  db.prepare('UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?').run(
    commentary,
    matchId,
    seq
  );
}

export function resetMatchBallsForLoop(matchId: string, teamA: string, teamB: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare('DELETE FROM balls WHERE match_id = ?').run(matchId);
    db.prepare('DELETE FROM predictions WHERE match_id = ?').run(matchId);
    db.prepare(`
      UPDATE matches
      SET status = 'live',
          current_innings = 1,
          current_seq = 0,
          batting_team = ?,
          bowling_team = ?,
          target = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(teamA, teamB, now, matchId);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}
