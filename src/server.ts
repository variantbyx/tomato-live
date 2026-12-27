import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { closeDb, dbConfigSummary } from './db/pool.js';
import { logger } from './lib/logger.js';
import { closeRedis, connectRedis, redisConfigSummary } from './redis/client.js';
import { enqueueOrderDispatch, startDispatchWorker, stopDispatchWorker } from './modules/dispatch/engine.js';
import { startRiderBackgroundJobs } from './modules/riders/service.js';
import { buildApp } from './app.js';

function logFatalStartupError(err: unknown): void {
  console.error('Fatal startup error:', err);
  if (err && typeof err === 'object') {
    const e = err as { name?: string; code?: string; message?: string; stack?: string; errors?: unknown[] };
    console.error('Fatal startup error details:', {
      name: e.name,
      code: e.code,
      message: e.message,
      ...(Array.isArray(e.errors) ? { nestedErrors: e.errors.map((nested) => String(nested)) } : {}),
    });
    if (e.stack) {
      console.error(e.stack);
    }
  }
  logger.fatal({ err }, 'Fatal startup error');
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT) || env.PORT || 3000;
  const host = '0.0.0.0';

  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      port,
      host,
      evalHooksEnabled: env.ENABLE_EVAL_HOOKS,
      databaseUrlProvided: Boolean(process.env.DATABASE_URL?.trim()),
      redisUrlProvided: Boolean(process.env.REDIS_URL?.trim()),
      db: dbConfigSummary,
      redis: redisConfigSummary,
    },
    'Starting Tomato Live backend...',
  );

  if (env.NODE_ENV === 'production' && !process.env.DATABASE_URL?.trim()) {
    console.warn('WARNING: DATABASE_URL is not set; defaulting to localhost which will fail in containers.');
  }
  if (env.NODE_ENV === 'production' && !process.env.REDIS_URL?.trim()) {
    console.warn('WARNING: REDIS_URL is not set; defaulting to localhost which will fail in containers.');
  }

  logger.info('Running database migrations...');
  await runMigrations();

  logger.info('Connecting to Redis...');
  await connectRedis();

  logger.info('Starting BullMQ dispatch worker...');
  startDispatchWorker();
  const stopRiderJobs = startRiderBackgroundJobs(async (orderId) => {
    await enqueueOrderDispatch(orderId, 1, 3, 0);
  });

  const app = await buildApp();
  await app.listen({ port, host });
  logger.info({ port, host, docs: '/docs' }, 'Tomato Live API listening');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');
    stopRiderJobs();
    await Promise.allSettled([app.close(), stopDispatchWorker()]);
    await Promise.allSettled([closeRedis(), closeDb()]);
    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logFatalStartupError(err);
  process.exit(1);
});
