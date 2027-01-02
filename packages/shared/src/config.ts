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
  PUBLIC_APP_URL: z.string().url().default('https://one.thecolloidal.com'),   // where people open the app (links sent to customers, e.g. UPI payment pages)
  JWT_SECRET: z.string().min(16),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./data/files'),
  // N13 One Admin: who may enter (comma-separated e-mails of One accounts; they still need their 2-step code), optional
  // IP allowlist (comma-separated exact addresses), and the folder the host shares with core (health, encrypted backups,
  // tester screenshots; default <STORAGE_LOCAL_PATH>/_platform). Unset admin list = no One Admin at all.
  PLATFORM_ADMIN_EMAILS: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  PLATFORM_ADMIN_IPS: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  PLATFORM_DIR: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  S3_ENDPOINT: z.string().optional(),
  S3_BUCKET: z.string().default('crm-files'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  WORKER_CONCURRENCY: z.coerce.number().default(2),
  // Platform email (verification codes, team invites): an SMTP account, e.g. Gmail (smtp.gmail.com:465 + an App Password).
  // Unset = emails are only written to the log (dev).
  SMTP_HOST: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  SMTP_PORT: z.coerce.number().default(465),
  SMTP_USER: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  SMTP_PASS: optionalSecret,
  MAIL_FROM: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),   // e.g. "One by The Colloidal <you@gmail.com>"; default: SMTP_USER
  META_APP_SECRET: optionalSecret,          // platform's Meta app secret (webhook signature). Unset = WhatsApp webhook disabled
  META_WEBHOOK_VERIFY_TOKEN: optionalSecret, // shared token for Meta's GET subscription handshake
  // Embedded Signup (P33): businesses connect their own WhatsApp number with Facebook's popup. All of META_APP_ID,
  // META_APP_SECRET and META_ES_CONFIG_ID set = the "Connect with Facebook" button is offered (the config id comes from
  // Facebook Login for Business -> Configurations, WhatsApp Embedded Signup template). Both ids are public values.
  META_APP_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{5,25}$/).optional()),
  META_ES_CONFIG_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{5,25}$/).optional()),
  // Sign in / sign up with Facebook: a Facebook Login for Business configuration (user access token; public_profile,
  // email). With META_APP_ID and META_APP_SECRET set = "Continue with Facebook" on the login page. Public value.
  // A separate Meta app only for "Continue with Facebook" (a Business-type WhatsApp app cannot add consumer Facebook Login).
  // When set, sign-in uses this app (classic Facebook Login with public_profile + email; no configuration id needed).
  META_LOGIN_APP_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{5,25}$/).optional()),
  META_LOGIN_APP_SECRET: optionalSecret,
  META_LOGIN_CONFIG_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{5,25}$/).optional()),
  // N4 Leads: Facebook / Instagram lead ads. A Facebook Login for Business configuration (on META_APP_ID) asking for
  // pages_show_list, pages_read_engagement, pages_manage_metadata, leads_retrieval, ads_management. Unset = the
  // "Connect with Facebook" button of Lead Sources says it is not available yet.
  META_LEADS_CONFIG_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{5,25}$/).optional()),
  META_GRAPH_VERSION: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^v\d+\.\d+$/).default('v21.0')), // check Meta's current supported version before launch
  // N2 step 2: where NEW workspaces keep products, price lists and prices: 'core' (the platform database, as before) or
  // 'app' (the Products app container, in the workspace's chosen store). Existing workspaces keep theirs until moved (step 4).
  PRODUCTS_IN_NEW: z.enum(['core', 'app']).default('core'),
  // N2 step 3 (owner 2026-12-15: products and customers move together): 'app' = NEW workspaces keep BOTH their products
  // (Products app) and their customers (Customers app) in their chosen store. Customers in the app always come with
  // products in the app (a customer's price list is a Products app list). Overrides PRODUCTS_IN_NEW when 'app'.
  MASTER_DATA_IN_NEW: z.enum(['core', 'app']).default('core'),
  DEFAULT_APPS: z.string().default(''), // apps NEW workspaces start with: '' (nothing, the product default), 'all', or a comma list; tests use 'all'
  // apps gateway (P5): core signs a short-lived token for every request it forwards to an app container
  CORE_SIGNING_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()), // Ed25519 private key, PEM or base64 of the PEM. Unset = gateway answers 503
  APP_ENDPOINTS: z.string().default(''),   // overrides, 'slug=http://host:port,...'; default for a container app is http://app-<slug>:8080
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  APP_PUBLIC_KEYS: z.string().default(''),  // app -> core calls: 'slug=<base64 of the app's Ed25519 public key PEM>,...'
  DEV_APPS: z.string().default(''),        // developer-only apps to offer, e.g. 'hello' (never in production)
  // SaaS billing (P6): the PLATFORM's own Razorpay account. All three set = billing on (paid apps need checkout); unset = apps are free (dev, tests)
  RAZORPAY_PLATFORM_KEY_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  RAZORPAY_PLATFORM_KEY_SECRET: optionalSecret,
  RAZORPAY_PLATFORM_WEBHOOK_SECRET: optionalSecret,
  PLATFORM_LEGAL_NAME: z.string().default('The Colloidal'),
  PLATFORM_GSTIN: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{2}[A-Z0-9]{13}$/).optional()),
  PLATFORM_STATE_CODE: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{2}$/).optional()), // defaults to the GSTIN's first two digits
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).default(7),
  BILLING_READ_ONLY_DAYS: z.coerce.number().int().min(1).default(30),
  // hosted (platform starter) stores (P31): a database per workspace on our Postgres, for container apps without a customer database
  HOSTED_DB_ENABLED: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).default(false),
  HOSTED_DB_HOST: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),   // how app containers reach our Postgres (compose: postgres); default: DATABASE_OWNER_URL's host
  HOSTED_DB_PORT: z.coerce.number().int().optional(),
  HOSTED_DB_LIMIT_MB: z.coerce.number().int().min(10).default(500),
  PUBLIC_EGRESS_IP: z.preprocess((v) => (v === '' ? undefined : v), z.string().ip().optional()), // not shown in the app (owner, 2026-12-09); given on request for a customer's database firewall
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10), // per IP per minute on signup/login/refresh (raise only in tests)
  // Google Sheets as an app's store (P22): the platform's Google OAuth client (scope drive.file). Unset = the option is hidden.
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  // where Google sends people back: <public app address>/api/v1/data-stores/google/callback
  GOOGLE_REDIRECT_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  // N12 One Team app: push through Firebase Cloud Messaging (HTTP v1). The Firebase service account's JSON key (or base64 of
  // it). Unset = no push, the bell only (nothing else changes).
  FCM_SERVICE_ACCOUNT_JSON: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  // N12: the latest signed APK (direct download, not from Play): version name, version code, https address, sha256 of the file.
  // Unset version code = the update check answers "no update information".
  MOBILE_APK_VERSION: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(40).optional()),
  MOBILE_APK_VERSION_CODE: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).optional()),
  MOBILE_APK_MIN_VERSION_CODE: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).optional()),   // older = must update
  MOBILE_APK_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().startsWith('https://').optional()),
  MOBILE_APK_SHA256: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^[0-9a-fA-F]{64}$/).optional()),
  MOBILE_APK_NOTES: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(500).optional()),
  // N12: SHA-256 fingerprint(s) of the APK signing certificate (AA:BB:…, comma-separated) for Android App Links
  // (/.well-known/assetlinks.json): links to this site open in the app. Unset = an empty list (links open in the browser).
  MOBILE_ANDROID_CERT_SHA256: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^([0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){31})(,\s*[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){31})*$/).optional())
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
