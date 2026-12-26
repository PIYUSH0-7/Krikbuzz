import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from './index.js';
import { resetMatchBallsForLoop } from './repositories.js';
import { resetChatRateLimit } from './chat.js';

describe('HTTP Contract Tests', () => {
  let server: http.Server;
  let baseUrl: string;
  let fanToken = '';
  let adminToken = '';

  before(async () => {
    resetMatchBallsForLoop('demo', 'IND', 'AUS');
    resetChatRateLimit();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const port = (server.address() as { port: number }).port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(() => {
    server.close();
  });

  it('GET /api/health returns { status: "ok" }', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: 'ok' });
  });

  it('POST /api/auth/signup creates a fan user and login works for fan & admin', async () => {
    const uniqueEmail = `contract-${Date.now()}@krikbuzz.live`;
    const signup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: uniqueEmail,
        password: 'Password123!',
        name: 'Contract Fan',
        role: 'admin', // server must ignore and force 'fan'
      }),
    });
    assert.equal(signup.status, 201);
    const sData = await signup.json();
    assert.ok(sData.token);
    assert.equal(sData.user.role, 'fan');
    fanToken = sData.token;

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: process.env.ADMIN_EMAIL ?? 'admin@krikbuzz.live',
        password: process.env.ADMIN_PASSWORD ?? 'AdminPass123!',
      }),
    });
    assert.equal(adminLogin.status, 200);
    const aData = await adminLogin.json();
    assert.equal(aData.user.role, 'admin');
    adminToken = aData.token;
  });

  it('POST /api/matches/:id/simulate enforces 401 unauth, 403 fan, 200 admin', async () => {
    const unauth = await fetch(`${baseUrl}/api/matches/demo/simulate`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(forbidden.status, 403);

    const allowed = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(allowed.status, 200);
    const data = await allowed.json();
    assert.ok(data.ball && typeof data.ball.seq === 'number');
  });

  it('GET /api/matches and GET /api/matches/:id/balls?since=<seq> work', async () => {
    const mRes = await fetch(`${baseUrl}/api/matches`);
    assert.equal(mRes.status, 200);
    const mData = await mRes.json();
    assert.ok(Array.isArray(mData.matches));

    const bRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=0`);
    assert.equal(bRes.status, 200);
    const bData = await bRes.json();
    assert.ok(Array.isArray(bData.balls));
    assert.ok(bData.balls.length >= 1);
  });

  it('POST /api/matches/:id/predictions enforces locking (409) and no duplicates (409)', async () => {
    // Over 0 already started (ball 1 simulated above) -> locked 409
    const locked = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    assert.equal(locked.status, 409);

    // Future over 2 -> 201
    const ok = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    assert.equal(ok.status, 201);

    // Duplicate prediction for same fan/over -> 409
    const dup = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '11+' }),
    });
    assert.equal(dup.status, 409);

    const lb = await fetch(`${baseUrl}/api/matches/demo/leaderboard`);
    assert.equal(lb.status, 200);
    const lbData = await lb.json();
    assert.ok(Array.isArray(lbData.leaderboard));
  });

  it('POST /api/matches/:id/chat enforces moderation (422) and rate limit (429)', async () => {
    const abusive = await fetch(`${baseUrl}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'you are an idiot' }),
    });
    assert.equal(abusive.status, 422);

    // Send 4 more valid messages (total 5 counted in window) -> then 6th must be 429
    for (let i = 0; i < 4; i++) {
      const ok = await fetch(`${baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ text: `Great shot #${i + 1}!` }),
      });
      assert.equal(ok.status, 201);
    }

    const limited = await fetch(`${baseUrl}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Message 6 too fast' }),
    });
    assert.equal(limited.status, 429);
  });

  it('POST /api/matches/:id/ask answers grounded questions and refuses unknown ones', async () => {
    const grounded = await fetch(`${baseUrl}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Who is the top scorer?' }),
    });
    assert.equal(grounded.status, 200);
    const gData = await grounded.json();
    assert.equal(gData.grounded, true);
    assert.ok(typeof gData.answer === 'string' && gData.answer.length > 0);

    const refused = await fetch(`${baseUrl}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What is the weather forecast tomorrow?' }),
    });
    assert.equal(refused.status, 200);
    const rData = await refused.json();
    assert.equal(rData.grounded, false);
    assert.match(rData.answer, /cannot answer/i);
  });
});
