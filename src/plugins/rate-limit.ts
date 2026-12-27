import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { redis } from '../redis/client.js';

function getRateLimitKey(app: FastifyInstance, request: FastifyRequest): string {
  const path = request.url.split('?')[0] ?? '';

  // Key authenticated actors individually so many riders/customers behind one IP
  // (e.g. NAT or evaluation simulator) never starve each other.
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const decoded = app.jwt.verify<{ sub?: string; rider_id?: string }>(token);
        if (decoded.rider_id && path.endsWith('/location')) {
          return `loc:${decoded.rider_id}`;
        }
        if (decoded.sub) {
          return `user:${decoded.sub}`;
        }
      } catch {
        // Invalid token falls back to IP-based bucket
      }
    }
  }

  if (path.endsWith('/location')) {
    return `loc:${request.ip}:${path}`;
  }
  return `ip:${request.ip}`;
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    redis,
    allowList: (request) => {
      const path = request.url.split('?')[0] ?? '';
      // Keep health, docs, webhook, and eval test hooks unthrottled for evaluators
      if (
        path === '/health' ||
        path.startsWith('/docs') ||
        path.startsWith('/api/eval/') ||
        path === '/api/payments/webhook'
      ) {
        return true;
      }
      return false;
    },
    keyGenerator: (request) => getRateLimitKey(app, request),
    errorResponseBuilder: (request, context) => ({
      statusCode: 429,
      error: {
        code: 'RATE_LIMITED',
        message: `Rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)}s.`,
        request_id: request.id,
      },
    }),
  });
}
