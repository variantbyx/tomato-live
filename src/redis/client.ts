import { Redis } from 'ioredis';
import { EventEmitter } from 'node:events';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  lazyConnect: true,
});

// Separate connection dedicated to BullMQ (requires maxRetriesPerRequest: null)
export function createBullMqConnection(): Redis {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

// Single multiplexed subscriber connection so 1000 SSE clients share 1 Redis socket.
const subClient = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: true,
});

const channelEmitter = new EventEmitter();
channelEmitter.setMaxListeners(0);
const subscribedCounts = new Map<string, number>();

redis.on('error', (err) => logger.error({ err }, 'Redis command client error'));
subClient.on('error', (err) => logger.error({ err }, 'Redis subscriber client error'));

subClient.on('message', (channel, message) => {
  channelEmitter.emit(channel, message);
});

export function orderChannel(orderId: string): string {
  return `order:${orderId}:events`;
}

export async function connectRedis(): Promise<void> {
  if (redis.status === 'wait') {
    await redis.connect();
  }
  if (subClient.status === 'wait') {
    await subClient.connect();
  }
}

export async function publishOrderEvent(
  orderId: string,
  event: string,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const payload = JSON.stringify({ event, data, ts: new Date().toISOString() });
    await redis.publish(orderChannel(orderId), payload);
  } catch (err) {
    logger.warn({ err, orderId, event }, 'Failed to publish order event');
  }
}

export async function subscribeOrderEvents(
  orderId: string,
  handler: (rawJson: string) => void,
): Promise<() => Promise<void>> {
  const channel = orderChannel(orderId);
  const current = subscribedCounts.get(channel) ?? 0;
  if (current === 0) {
    await subClient.subscribe(channel);
  }
  subscribedCounts.set(channel, current + 1);
  channelEmitter.on(channel, handler);

  let unsubscribed = false;
  return async () => {
    if (unsubscribed) return;
    unsubscribed = true;
    channelEmitter.off(channel, handler);
    const next = (subscribedCounts.get(channel) ?? 1) - 1;
    if (next <= 0) {
      subscribedCounts.delete(channel);
      try {
        await subClient.unsubscribe(channel);
      } catch (err) {
        logger.debug({ err, channel }, 'Redis unsubscribe failed');
      }
    } else {
      subscribedCounts.set(channel, next);
    }
  };
}

export async function checkRedisHealth(): Promise<boolean> {
  const pong = await redis.ping();
  return pong === 'PONG';
}

export async function closeRedis(): Promise<void> {
  await Promise.allSettled([redis.quit(), subClient.quit()]);
}

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersSeen: 'riders:seen',
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  riderOrders: (riderId: string) => `rider:orders:${riderId}`,
  surgeDemand: (cell: string) => `surge:demand:${cell}`,
};
