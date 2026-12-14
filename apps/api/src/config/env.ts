import { z } from 'zod';
import { parseFeeDefaults, type FeeDefaults } from '../ledger/fees.js';

/**
 * Process configuration, validated once at startup. Fails fast with a readable message instead
 * of letting `undefined` leak into the app.
 */
const boolish = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  // Optional owner connection used ONLY to apply migrations at startup, so the app itself can
  // run as a least-privilege role (docs/sql/app-role.sql, ADR-020).
  MIGRATION_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Stripe TEST MODE only. The signing secret printed by `stripe listen` or the dashboard.
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(/^whsec_\S+$/, 'must be a Stripe webhook signing secret (whsec_...)'),
  // Not used by the API itself; checked only so a live key can never be configured by mistake.
  STRIPE_API_KEY: z.string().optional(),
  // Per-currency fee defaults in minor units, used when the payload has no fee (ADR-002).
  DISPUTE_FEE_DEFAULTS: z.string().default('{}'),
  WORKER_ENABLED: boolish.default(true),
  WORKER_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  RUN_MIGRATIONS: boolish.default(false),
  SWEEPER_ENABLED: boolish.default(true),
  SWEEPER_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  // Session cookie. Secure defaults to true in production. SameSite=None (only needed if the web
  // app is served from another site without a proxy) requires Secure.
  COOKIE_SECURE: boolish.optional(),
  COOKIE_SAMESITE: z.enum(['Lax', 'Strict', 'None']).default('Lax'),
  // Reverse-proxy hops in front of the app (Render: 1). 0 = use the socket address.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // On SIGTERM, keep serving (with /readyz = 503) this long so a load balancer stops routing
  // new requests here before the listener closes.
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(20_000).default(0),
});

export type Env = Omit<z.infer<typeof EnvSchema>, 'DISPUTE_FEE_DEFAULTS' | 'COOKIE_SECURE'> & {
  DISPUTE_FEE_DEFAULTS: FeeDefaults;
  COOKIE_SECURE: boolean;
};

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  if (env.STRIPE_API_KEY && !/^(sk|rk)_test_/.test(env.STRIPE_API_KEY)) {
    throw new Error(
      'Invalid environment configuration:\n  - STRIPE_API_KEY: only Stripe TEST keys (sk_test_/rk_test_) are allowed',
    );
  }
  let fees: FeeDefaults;
  try {
    fees = parseFeeDefaults(env.DISPUTE_FEE_DEFAULTS);
  } catch (err) {
    throw new Error(`Invalid environment configuration:\n  - ${(err as Error).message}`, {
      cause: err,
    });
  }
  const cookieSecure = env.COOKIE_SECURE ?? env.NODE_ENV === 'production';
  if (env.COOKIE_SAMESITE === 'None' && !cookieSecure) {
    throw new Error(
      'Invalid environment configuration:\n  - COOKIE_SAMESITE=None requires COOKIE_SECURE=true',
    );
  }
  return { ...env, DISPUTE_FEE_DEFAULTS: fees, COOKIE_SECURE: cookieSecure };
}
