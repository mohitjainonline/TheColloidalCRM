import { z } from 'zod';

// docker-compose passes unset optional vars as empty strings: treat '' as "not configured"
const optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(8).optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),                 // crm_app  (RLS enforced) – tenant requests
  DATABASE_ADMIN_URL: z.string().optional(),       // crm_admin (BYPASSRLS)   – platform jobs only
  DATABASE_OWNER_URL: z.string().optional(),       // crm_owner               – migrations, pg-boss
  MASTER_KEY: z.string().min(1),                   // base64, 32 bytes
  JWT_SECRET: z.string().min(16),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./data/files'),
  S3_ENDPOINT: z.string().optional(),
  S3_BUCKET: z.string().default('crm-files'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  WORKER_CONCURRENCY: z.coerce.number().default(2),
  META_APP_SECRET: optionalSecret,          // platform's Meta app secret (webhook signature). Unset = WhatsApp webhook disabled
  META_WEBHOOK_VERIFY_TOKEN: optionalSecret, // shared token for Meta's GET subscription handshake
  META_GRAPH_VERSION: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^v\d+\.\d+$/).default('v21.0')), // check Meta's current supported version before launch
  DEFAULT_APPS: z.string().default(''), // apps NEW workspaces start with: '' (nothing, the product default), 'all', or a comma list; tests use 'all'
  // apps gateway (P5): core signs a short-lived token for every request it forwards to an app container
  CORE_SIGNING_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()), // Ed25519 private key, PEM or base64 of the PEM. Unset = gateway answers 503
  APP_ENDPOINTS: z.string().default(''),   // overrides, 'slug=http://host:port,...'; default for a container app is http://app-<slug>:8080
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  DEV_APPS: z.string().default(''),        // developer-only apps to offer, e.g. 'hello' (never in production)
  PUBLIC_EGRESS_IP: z.preprocess((v) => (v === '' ? undefined : v), z.string().ip().optional()), // shown to customers so they can allow-list us in their database firewall
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10) // per IP per minute on signup/login/refresh (raise only in tests)
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration, check: ${keys}`); // never print values
  }
  return parsed.data;
}
