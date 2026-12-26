import 'dotenv/config';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getDb, closeDb } from './index.js';

export function seedDatabase(): void {
  const db = getDb();
  const now = new Date().toISOString();

  const adminEmail = (process.env.ADMIN_EMAIL ?? 'admin@krikbuzz.live').toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD ?? 'AdminPass123!';
  const fanEmail = (process.env.DEMO_FAN_EMAIL ?? 'fan@krikbuzz.live').toLowerCase();
  const fanPassword = process.env.DEMO_FAN_PASSWORD ?? 'FanPass123!';

  const upsertUser = db.prepare(`
    INSERT INTO users (id, email, password_hash, name, role, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(email) DO UPDATE SET
      role = excluded.role,
      name = excluded.name
  `);

  upsertUser.run(
    crypto.randomUUID(),
    adminEmail,
    bcrypt.hashSync(adminPassword, 10),
    'Match Admin',
    'admin',
    now
  );

  upsertUser.run(
    crypto.randomUUID(),
    fanEmail,
    bcrypt.hashSync(fanPassword, 10),
    'Demo Fan',
    'fan',
    now
  );

  const upsertMatch = db.prepare(`
    INSERT INTO matches (
      id, title, team_a, team_b, overs_limit, status,
      current_innings, current_seq, batting_team, bowling_team, target, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `);

  upsertMatch.run(
    'demo',
    'IND vs AUS — Live T5 Demo',
    'IND',
    'AUS',
    5,
    'live',
    1,
    0,
    'IND',
    'AUS',
    null,
    now
  );

  console.log('Seed complete: admin user, demo fan user, and match "demo" ready.');
}

// Allow running directly via `npm run seed`
const isDirectRun =
  process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/db/seed.ts');

if (isDirectRun) {
  seedDatabase();
  closeDb();
}
