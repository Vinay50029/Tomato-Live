import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Loads a local .env file if present without overriding environment variables
 * already provided by the shell, Docker, or hosting platforms like Render.
 * @param {string} [customPath]
 */
export function loadLocalEnvFile(customPath) {
  if (typeof process.loadEnvFile !== 'function') return false;
  const candidates = customPath
    ? [customPath]
    : [
        path.resolve(process.cwd(), '.env'),
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'),
      ];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (fs.existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return true;
    }
  }
  return false;
}

/**
 * Loads application configuration from environment variables with optional overrides.
 * @param {Partial<ReturnType<typeof loadConfig>>} overrides
 */
export function loadConfig(overrides = {}) {
  const radiiRaw = process.env.DISPATCH_SEARCH_RADII_KM || '3,6,12,25';
  const dispatchSearchRadiiKm = radiiRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

  return {
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    dbPath: process.env.DB_PATH || './data/tomato_live.db',
    redisUrl: process.env.REDIS_URL || '',
    jwtSecret: process.env.JWT_SECRET || 'tomato_live_dev_jwt_secret_change_in_prod',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: Number(process.env.WEBHOOK_TOLERANCE_SECONDS || 300),
    enableEvalHooks: process.env.ENABLE_EVAL_HOOKS !== 'false',
    offerTimeoutMs: Number(process.env.OFFER_TIMEOUT_MS || 30000),
    riderOfflineTtlMs: Number(process.env.RIDER_OFFLINE_TTL_MS || 60000),
    dispatchSearchRadiiKm: dispatchSearchRadiiKm.length > 0 ? dispatchSearchRadiiKm : [3, 6, 12, 25],
    dispatchPollIntervalMs: Number(process.env.DISPATCH_POLL_INTERVAL_MS || 500),
    rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
    rateLimitMaxRequests: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 600),
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    ...overrides,
  };
}
