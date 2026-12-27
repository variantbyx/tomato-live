import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

const { Pool } = pg;

export interface ParsedPgPoolConfig {
  config: pg.PoolConfig;
  summary: {
    host: string;
    port: string;
    database: string;
    sslEnabled: boolean;
    channelBindingStripped: boolean;
  };
}

const MANAGED_SSL_HOST_PATTERNS = ['.neon.tech', '.supabase.co', '.render.com', '.railway.app', '.rlwy.net'];

/**
 * Normalizes DATABASE_URL for both local Postgres (non-TLS) and managed providers like Neon.
 * - Strips unsupported `channel_binding` query param so node-pg SCRAM auth does not fail.
 * - Strips `sslmode=require`/`prefer`/`no-verify` before passing explicit `ssl: { rejectUnauthorized: false }`
 *   so pg-connection-string does not override the SSL object and cause SELF_SIGNED_CERT errors.
 */
export function buildPgPoolConfig(rawUrl: string): ParsedPgPoolConfig {
  let connectionString = rawUrl;
  let ssl: pg.PoolConfig['ssl'] = undefined;
  let channelBindingStripped = false;
  let host = 'unknown';
  let port = '5432';
  let database = 'unknown';

  try {
    const url = new URL(rawUrl);
    host = url.hostname;
    port = url.port || '5432';
    database = url.pathname.replace(/^\//, '') || 'postgres';

    if (url.searchParams.has('channel_binding')) {
      url.searchParams.delete('channel_binding');
      channelBindingStripped = true;
    }

    const sslMode = url.searchParams.get('sslmode')?.toLowerCase();
    const isManagedSslHost = MANAGED_SSL_HOST_PATTERNS.some((suffix) => host.toLowerCase().endsWith(suffix));

    if (sslMode === 'verify-full' || sslMode === 'verify-ca') {
      url.searchParams.delete('sslmode');
      ssl = { rejectUnauthorized: true };
    } else if (sslMode === 'require' || sslMode === 'prefer' || sslMode === 'no-verify' || isManagedSslHost) {
      url.searchParams.delete('sslmode');
      ssl = { rejectUnauthorized: false };
    }

    connectionString = url.toString();
  } catch {
    // Fall back to raw connectionString if URL parsing fails; pool.connect will surface the exact error
  }

  return {
    config: {
      connectionString,
      ...(ssl !== undefined ? { ssl } : {}),
      max: 25,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    },
    summary: {
      host,
      port,
      database,
      sslEnabled: ssl !== undefined,
      channelBindingStripped,
    },
  };
}

const parsedPg = buildPgPoolConfig(env.DATABASE_URL);
if (parsedPg.summary.channelBindingStripped) {
  logger.warn(
    { host: parsedPg.summary.host },
    'Removed channel_binding query param from DATABASE_URL for node-pg compatibility',
  );
}

export const dbConfigSummary = parsedPg.summary;
export const pool = new Pool(parsedPg.config);

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected PostgreSQL idle client error');
});

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDbHealth(): Promise<boolean> {
  const res = await pool.query('SELECT 1 AS ok');
  return res.rowCount === 1;
}

export async function closeDb(): Promise<void> {
  await pool.end();
}
