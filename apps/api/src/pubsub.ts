import { createClient } from 'redis';
import type { WsOutboundMessage } from './wsHub.js';

export type PubSubHandler = (matchId: string, message: WsOutboundMessage) => void;

export interface MatchPubSub {
  publish(matchId: string, message: WsOutboundMessage): Promise<void> | void;
  subscribe(handler: PubSubHandler): void;
  mode: 'in-memory' | 'redis';
}

const CHANNEL_PREFIX = 'krikbuzz:match:';

/**
 * In-process default pub/sub adapter for single-instance local dev and tests.
 */
class InMemoryPubSub implements MatchPubSub {
  public readonly mode = 'in-memory' as const;
  private handlers = new Set<PubSubHandler>();

  publish(matchId: string, message: WsOutboundMessage): void {
    for (const handler of this.handlers) {
      handler(matchId, message);
    }
  }

  subscribe(handler: PubSubHandler): void {
    this.handlers.add(handler);
  }
}

/**
 * Distributed Redis Pub/Sub adapter for scaling the WebSocket hub across multiple instances.
 */
export async function createRedisPubSub(redisUrl: string): Promise<MatchPubSub> {
  const pubClient = createClient({ url: redisUrl });
  const subClient = pubClient.duplicate();
  const handlers = new Set<PubSubHandler>();

  pubClient.on('error', (err) => console.error('Redis pub error:', err));
  subClient.on('error', (err) => console.error('Redis sub error:', err));

  await Promise.all([pubClient.connect(), subClient.connect()]);

  await subClient.pSubscribe(`${CHANNEL_PREFIX}*`, (raw, channel) => {
    const matchId = channel.slice(CHANNEL_PREFIX.length);
    try {
      const message = JSON.parse(raw) as WsOutboundMessage;
      for (const handler of handlers) {
        handler(matchId, message);
      }
    } catch (err) {
      console.error('Redis message parse error:', err);
    }
  });

  return {
    mode: 'redis',
    async publish(matchId: string, message: WsOutboundMessage): Promise<void> {
      await pubClient.publish(`${CHANNEL_PREFIX}${matchId}`, JSON.stringify(message));
    },
    subscribe(handler: PubSubHandler): void {
      handlers.add(handler);
    },
  };
}

let activePubSub: MatchPubSub = new InMemoryPubSub();

export function setMatchPubSub(adapter: MatchPubSub): void {
  activePubSub = adapter;
}

export function getMatchPubSub(): MatchPubSub {
  return activePubSub;
}
