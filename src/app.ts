import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { env } from './config/env.js';
import { checkDbHealth } from './db/pool.js';
import { checkRedisHealth } from './redis/client.js';
import { authPlugin } from './plugins/auth.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { registerRateLimit } from './plugins/rate-limit.js';
import { registerSwagger } from './plugins/swagger.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { registerDispatchRoutes } from './modules/dispatch/routes.js';
import { enqueueOrderDispatch } from './modules/dispatch/engine.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { paymentWebhookPlugin } from './modules/payments/routes.js';
import { registerSupportRoutes } from './modules/support/routes.js';

export interface BuildAppOptions {
  enableRateLimit?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: env.NODE_ENV === 'test' ? false : { level: env.LOG_LEVEL },
    trustProxy: true,
    bodyLimit: 1_048_576,
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // Allow empty JSON bodies on action endpoints (e.g. POST .../accept, .../reject)
  // while leaving paymentWebhookPlugin's encapsulated raw-Buffer parser untouched.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const str = typeof body === 'string' ? body : body.toString('utf8');
    if (str.trim().length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      const parseErr = err as Error & { statusCode?: number; code?: string };
      parseErr.statusCode = 400;
      parseErr.code = 'INVALID_JSON';
      done(parseErr, undefined);
    }
  });

  registerErrorHandler(app);
  await registerSwagger(app);
  await app.register(authPlugin);

  if (options.enableRateLimit !== false && env.NODE_ENV !== 'test') {
    await registerRateLimit(app);
  }

  app.get(
    '/health',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness and readiness check (PostgreSQL + Redis)',
      },
    },
    async (_request, reply) => {
      const [dbOk, redisOk] = await Promise.all([
        checkDbHealth().catch(() => false),
        checkRedisHealth().catch(() => false),
      ]);
      const healthy = dbOk && redisOk;
      return reply.status(healthy ? 200 : 503).send({
        status: healthy ? 'ok' : 'degraded',
        postgres: dbOk ? 'up' : 'down',
        redis: redisOk ? 'up' : 'down',
        eval_hooks_enabled: env.ENABLE_EVAL_HOOKS,
        timestamp: new Date().toISOString(),
      });
    },
  );

  // Encapsulated raw-body webhook plugin
  await app.register(paymentWebhookPlugin);

  // Domain route modules
  await registerAuthRoutes(app);
  await registerEvalRoutes(app);
  await registerOrderRoutes(app, {
    onOrderReady: async (orderId) => {
      await enqueueOrderDispatch(orderId, 1, 3, 0);
    },
  });
  await registerRiderRoutes(app);
  await registerDispatchRoutes(app);
  await registerTrackingRoutes(app);
  await registerSupportRoutes(app);

  return app;
}
