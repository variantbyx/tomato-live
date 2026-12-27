import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { closeDb } from './db/pool.js';
import { logger } from './lib/logger.js';
import { closeRedis, connectRedis } from './redis/client.js';
import { enqueueOrderDispatch, startDispatchWorker, stopDispatchWorker } from './modules/dispatch/engine.js';
import { startRiderBackgroundJobs } from './modules/riders/service.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  logger.info('Starting Tomato Live backend...');

  await runMigrations();
  await connectRedis();

  startDispatchWorker();
  const stopRiderJobs = startRiderBackgroundJobs(async (orderId) => {
    await enqueueOrderDispatch(orderId, 1, 3, 0);
  });

  const app = await buildApp();
  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info({ port: env.PORT, host: env.HOST, docs: '/docs' }, 'Tomato Live API listening');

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
  logger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
