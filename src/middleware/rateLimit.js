import crypto from 'node:crypto';
import { AppError } from '../errors.js';

export class RateLimiter {
  constructor({ enabled, windowMs, maxRequests, redis }) {
    this.enabled = enabled;
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.redis = redis;
    this.buckets = new Map();

    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, b] of this.buckets.entries()) {
        if (b.resetAt <= now) this.buckets.delete(key);
      }
    }, Math.max(10_000, this.windowMs));
    this.cleanupTimer.unref?.();
  }

  getLimitForPath(url) {
    if (
      (url.startsWith('/api/riders/') && url.endsWith('/location')) ||
      url === '/api/eval/shared-fleet/state' ||
      url === '/api/payments/webhook' ||
      url === '/api/eval/actors'
    ) {
      return this.maxRequests * 5;
    }
    if (url.startsWith('/api/support/')) {
      return Math.max(30, Math.floor(this.maxRequests / 4));
    }
    return this.maxRequests;
  }

  middleware() {
    return async (req, res, next) => {
      try {
        await this.check(req, res);
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  async check(req, res) {
    if (!this.enabled) return;
    const reqPath = (req.originalUrl || req.url).split('?')[0];
    if (
      reqPath === '/' ||
      reqPath === '/index.html' ||
      reqPath.startsWith('/assets/') ||
      reqPath === '/health' ||
      reqPath.startsWith('/docs')
    ) {
      return;
    }

    const limit = this.getLimitForPath(reqPath);
    const authHeader = req.headers.authorization;
    const actorKey =
      req.authUser?.sub ||
      (authHeader && authHeader.startsWith('Bearer ')
        ? `tok_${crypto.createHash('sha256').update(authHeader.slice(7)).digest('hex').slice(0, 16)}`
        : req.ip || 'anonymous');
    const routeBucket = reqPath.startsWith('/api/support/') ? 'support' : 'api';
    const key = `rl:${routeBucket}:${actorKey}`;
    const now = Date.now();

    let count;
    let resetAt;

    if (this.redis) {
      const windowSec = Math.max(1, Math.ceil(this.windowMs / 1000));
      const redisKey = `tomato:${key}`;
      count = await this.redis.incr(redisKey);
      if (count === 1) {
        await this.redis.expire(redisKey, windowSec);
      }
      const ttlSec = await this.redis.ttl(redisKey);
      resetAt = now + Math.max(1, ttlSec) * 1000;
    } else {
      let bucket = this.buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + this.windowMs };
        this.buckets.set(key, bucket);
      }
      bucket.count += 1;
      count = bucket.count;
      resetAt = bucket.resetAt;
    }

    const remaining = Math.max(0, limit - count);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));

    if (count > limit) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      throw new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests, please slow down', {
        limit,
        retry_after_seconds: retryAfterSec,
      });
    }
  }

  close() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.buckets.clear();
  }
}
