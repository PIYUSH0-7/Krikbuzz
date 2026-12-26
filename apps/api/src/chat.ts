import crypto from 'node:crypto';
import { getDb } from './db/index.js';
import type { ChatMessage } from './types.js';

const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 10_000;

const userMessageTimestamps = new Map<string, number[]>();

export function checkChatRateLimit(userId: string, now = Date.now()): {
  allowed: boolean;
  retryAfterMs: number;
} {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (userMessageTimestamps.get(userId) ?? []).filter((t) => t > cutoff);

  if (timestamps.length >= RATE_LIMIT_MAX) {
    const oldest = timestamps[0];
    userMessageTimestamps.set(userId, timestamps);
    return { allowed: false, retryAfterMs: Math.max(0, oldest + RATE_LIMIT_WINDOW_MS - now) };
  }

  timestamps.push(now);
  userMessageTimestamps.set(userId, timestamps);
  return { allowed: true, retryAfterMs: 0 };
}

export function resetChatRateLimit(userId?: string): void {
  if (userId) userMessageTimestamps.delete(userId);
  else userMessageTimestamps.clear();
}

const ABUSIVE_PATTERNS: RegExp[] = [
  /\b(idiot|moron|stupid|bastard|asshole|bitch|fuck|fucking|shithead|loser|scumbag|trash)\b/i,
  /\b(kill\s+yourself|die\s+you|hate\s+you\s+all)\b/i,
  /\b(shut\s+up\s+(idiot|fool|loser))\b/i,
];

export function moderateChatMessage(text: string): { flagged: boolean; reason?: string } {
  const normalized = text.trim();
  if (!normalized) {
    return { flagged: true, reason: 'Message cannot be empty' };
  }
  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(normalized)) {
      return { flagged: true, reason: 'Message blocked by moderation policy' };
    }
  }
  return { flagged: false };
}

export function saveChatMessage(input: {
  matchId: string;
  userId: string;
  userName: string;
  text: string;
}): ChatMessage {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO chat_messages (id, match_id, user_id, user_name, text, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, input.matchId, input.userId, input.userName, input.text, now);

  return {
    id,
    matchId: input.matchId,
    userId: input.userId,
    userName: input.userName,
    text: input.text,
    createdAt: now,
  };
}

export function getRecentChatMessages(matchId: string, limit = 50): ChatMessage[] {
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT * FROM chat_messages WHERE match_id = ? ORDER BY created_at DESC LIMIT ?'
    )
    .all(matchId, limit) as unknown as Array<{
    id: string;
    match_id: string;
    user_id: string;
    user_name: string;
    text: string;
    created_at: string;
  }>;

  return rows.reverse().map((r) => ({
    id: r.id,
    matchId: r.match_id,
    userId: r.user_id,
    userName: r.user_name,
    text: r.text,
    createdAt: r.created_at,
  }));
}
