import { describe, it, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { seedDatabase } from './db/seed.js';
import { attachWebSocketHub, broadcastToMatch, closeWebSocketHub } from './wsHub.js';
import { insertBallWithNextSeq, resetMatchBallsForLoop } from './repositories.js';

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

describe('WebSocket Hub & Reconnect Replay', () => {
  let server: http.Server;
  let port: number;

  before(async () => {
    seedDatabase();
    resetMatchBallsForLoop('demo', 'IND', 'AUS');
    server = http.createServer();
    attachWebSocketHub(server);
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  after(() => {
    closeWebSocketHub();
    server.close();
  });

  it('replays missed balls in order before live balls', async () => {
    // Persist 4 balls (seq 1..4)
    for (let i = 0; i < 4; i++) {
      insertBallWithNextSeq({
        matchId: 'demo',
        innings: 1,
        over: 0,
        ballInOver: i + 1,
        isLegal: true,
        batter: 'V. Kohli',
        bowler: 'M. Starc',
        runsBatter: 1,
        extras: 0,
        extraType: null,
        isWicket: false,
        wicketType: null,
        dismissedBatter: null,
        commentary: null,
      });
    }

    const received: number[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=2`);
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'ball') {
        received.push(msg.seq);
      }
    });

    await waitForOpen(ws);
    await new Promise((r) => setTimeout(r, 80));

    // Should have replayed seq 3 and 4
    assert.deepEqual(received, [3, 4]);

    // Now emit live ball 5
    const ball5 = insertBallWithNextSeq({
      matchId: 'demo',
      innings: 1,
      over: 0,
      ballInOver: 5,
      isLegal: true,
      batter: 'V. Kohli',
      bowler: 'M. Starc',
      runsBatter: 4,
      extras: 0,
      extraType: null,
      isWicket: false,
      wicketType: null,
      dismissedBatter: null,
      commentary: null,
    });
    broadcastToMatch('demo', { type: 'ball', seq: ball5.seq, matchId: 'demo', ball: ball5 });

    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(received, [3, 4, 5]);
    ws.close();
  });

  it('fans out a ball to 50 connected clients in under 1 second', async () => {
    const clientCount = 50;
    const sockets: WebSocket[] = [];
    const receivedSeqs = new Array<number>(clientCount).fill(0);

    for (let i = 0; i < clientCount; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=5`);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'ball') {
          receivedSeqs[i] = msg.seq;
        }
      });
      sockets.push(ws);
    }

    await Promise.all(sockets.map(waitForOpen));

    const start = Date.now();
    const liveBall = insertBallWithNextSeq({
      matchId: 'demo',
      innings: 1,
      over: 0,
      ballInOver: 6,
      isLegal: true,
      batter: 'R. Sharma',
      bowler: 'M. Starc',
      runsBatter: 6,
      extras: 0,
      extraType: null,
      isWicket: false,
      wicketType: null,
      dismissedBatter: null,
      commentary: null,
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for 50 clients')), 1000);
      const check = setInterval(() => {
        if (receivedSeqs.every((s) => s === liveBall.seq)) {
          clearInterval(check);
          clearTimeout(timeout);
          resolve();
        }
      }, 10);

      broadcastToMatch('demo', { type: 'ball', seq: liveBall.seq, matchId: 'demo', ball: liveBall });
    });

    const elapsedMs = Date.now() - start;
    assert.ok(elapsedMs < 1000, `Fan-out took ${elapsedMs}ms (>= 1000ms)`);

    for (const ws of sockets) ws.close();
  });
});
