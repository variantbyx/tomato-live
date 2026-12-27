import 'dotenv/config';
import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
};

const lowerString = (value: unknown): unknown => {
  const normalized = emptyToUndefined(value);
  return typeof normalized === 'string' ? normalized.trim().toLowerCase() : normalized;
};

const envSchema = z.object({
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(3000)),
  HOST: z.preprocess(emptyToUndefined, z.string().default('0.0.0.0')),
  NODE_ENV: z.preprocess(lowerString, z.enum(['development', 'test', 'production']).default('development')),
  LOG_LEVEL: z.preprocess(
    lowerString,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ),

  DATABASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default('postgres://tomato:tomato@localhost:5432/tomato_live'),
  ),
  REDIS_URL: z.preprocess(emptyToUndefined, z.string().min(1).default('redis://localhost:6379')),

  JWT_SECRET: z.preprocess(
    emptyToUndefined,
    z.string().min(8).default('dev_super_secret_change_me_in_production_min_32_chars'),
  ),
  PAYMENT_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).default('whsec_aiopen_r2_test')),
  ENABLE_EVAL_HOOKS: z.preprocess(
    lowerString,
    z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
  ),

  OFFER_TIMEOUT_SECONDS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(300).default(30)),
  RIDER_OFFLINE_SECONDS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(5).max(600).default(60)),
  DISPATCH_MAX_RADIUS_KM: z.preprocess(emptyToUndefined, z.coerce.number().min(1).max(100).default(25)),
  WEBHOOK_TOLERANCE_SECONDS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(10).max(3600).default(300)),
  RATE_LIMIT_MAX: z.preprocess(emptyToUndefined, z.coerce.number().int().min(10).default(120)),
  RATE_LIMIT_WINDOW: z.preprocess(emptyToUndefined, z.string().default('1 minute')),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.preprocess(emptyToUndefined, z.string().default('gemini-2.5-flash')),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', JSON.stringify(parsed.error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;

export function describeSafeUrl(rawUrl: string): {
  protocol: string;
  host: string;
  port: string;
  path: string;
  tls: boolean;
} {
  try {
    const u = new URL(rawUrl);
    return {
      protocol: u.protocol.replace(/:$/, ''),
      host: u.hostname,
      port: u.port || 'default',
      path: u.pathname || '/',
      tls: u.protocol === 'rediss:' || u.searchParams.has('sslmode'),
    };
  } catch {
    return { protocol: 'invalid', host: 'invalid', port: 'invalid', path: '/', tls: false };
  }
}
