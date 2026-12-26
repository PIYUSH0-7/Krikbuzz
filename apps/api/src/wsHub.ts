import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { getBallsSince } from './repositories.js';
import type { BallEvent, Scorecard } from './types.js';

export interface WsBallMessage {
  type: 'ball';
  seq: number;
  matchId: string;
  ball: BallEvent;
  scorecard?: Scorecard;
}

export interface WsGenericMessage {
  type: string;
  matchId: string;
  seq?: number;
  [key: string]: unknown;
}

export type WsOutboundMessage = WsBallMessage | WsGenericMessage;

interface TrackedSocket {
  ws: WebSocket;
  matchId: string;
  isAlive: boolean;
  replaying: boolean;
  lastSentSeq: number;
  pendingBuffer: WsOutboundMessage[];
}

const MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MB backpressure guard
const HEARTBEAT_INTERVAL_MS = 30_000;

const matchSubscriptions = new Map<string, Set<TrackedSocket>>();
let wssInstance: WebSocketServer | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;

function getOrCreateRoom(matchId: string): Set<TrackedSocket> {
  let room = matchSubscriptions.get(matchId);
  if (!room) {
    room = new Set();
    matchSubscriptions.set(matchId, room);
  }
  return room;
}

function sendFrame(client: TrackedSocket, payload: string): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (client.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
    client.ws.terminate();
    return;
  }
  client.ws.send(payload);
}

/**
 * Broadcasts an event to every client subscribed to `matchId`.
 * Serializes JSON once per event for high fan-out efficiency.
 */
export function broadcastToMatch(matchId: string, message: WsOutboundMessage): void {
  const room = matchSubscriptions.get(matchId);
  if (!room || room.size === 0) return;

  const payload = JSON.stringify(message);

  for (const client of room) {
    if (client.replaying) {
      client.pendingBuffer.push(message);
      continue;
    }

    if (message.type === 'ball' && typeof message.seq === 'number') {
      if (message.seq <= client.lastSentSeq) continue;
      client.lastSentSeq = message.seq;
    }

    sendFrame(client, payload);
  }
}

export function getConnectedCount(matchId?: string): number {
  if (matchId) return matchSubscriptions.get(matchId)?.size ?? 0;
  let total = 0;
  for (const room of matchSubscriptions.values()) {
    total += room.size;
  }
  return total;
}

function handleUpgradeConnection(ws: WebSocket, req: IncomingMessage): void {
  const url = new URL(req.url ?? '/ws', `http://${req.headers.host ?? 'localhost'}`);
  const matchId = url.searchParams.get('matchId') ?? 'demo';
  const sinceParam = url.searchParams.get('since');
  const sinceSeq =
    sinceParam !== null && !Number.isNaN(Number(sinceParam))
      ? Math.max(0, Math.floor(Number(sinceParam)))
      : 0;

  const client: TrackedSocket = {
    ws,
    matchId,
    isAlive: true,
    replaying: true,
    lastSentSeq: sinceSeq,
    pendingBuffer: [],
  };

  const room = getOrCreateRoom(matchId);
  room.add(client);

  ws.on('pong', () => {
    client.isAlive = true;
  });

  ws.on('close', () => {
    room.delete(client);
    if (room.size === 0) {
      matchSubscriptions.delete(matchId);
    }
  });

  ws.on('error', () => {
    room.delete(client);
    ws.terminate();
  });

  // Replay-before-live: fetch missed balls strictly after `sinceSeq` in ascending order
  try {
    const missedBalls = getBallsSince(matchId, sinceSeq);
    for (const ball of missedBalls) {
      const replayMsg: WsBallMessage = {
        type: 'ball',
        seq: ball.seq,
        matchId,
        ball,
      };
      client.lastSentSeq = ball.seq;
      sendFrame(client, JSON.stringify(replayMsg));
    }

    // Drain any live events buffered during replay, deduplicating by seq
    const buffered = client.pendingBuffer;
    client.pendingBuffer = [];
    for (const msg of buffered) {
      if (msg.type === 'ball' && typeof msg.seq === 'number') {
        if (msg.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = msg.seq;
      }
      sendFrame(client, JSON.stringify(msg));
    }
  } catch (err) {
    console.error(`WebSocket replay error for match "${matchId}":`, err);
  } finally {
    client.replaying = false;
  }
}

export function attachWebSocketHub(server: HttpServer): WebSocketServer {
  if (wssInstance) return wssInstance;

  const wss = new WebSocketServer({ noServer: true });
  wssInstance = wss;

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', handleUpgradeConnection);

  heartbeatTimer = setInterval(() => {
    for (const room of matchSubscriptions.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          room.delete(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  return wss;
}

export function closeWebSocketHub(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  matchSubscriptions.clear();
  if (wssInstance) {
    wssInstance.close();
    wssInstance = null;
  }
}
