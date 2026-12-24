import { Redis } from 'ioredis';
import { haversineKm } from './store.js';

const GEO_KEY = 'tomato:riders:geo';
const LAST_SEEN_KEY = 'tomato:riders:last_seen';
const LOC_PREFIX = 'tomato:rider:loc:';

/**
 * Redis GEO + 60s TTL location store for distributed horizontal scaling.
 */
export class RedisLocationStore {
  constructor(redisUrl, ttlMs = 60_000) {
    this.backendName = 'redis-geo';
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
    this.ttlMs = ttlMs;
    this.ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
  }

  async updateLocation(loc) {
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(GEO_KEY, loc.lng, loc.lat, loc.riderId);
    pipeline.set(`${LOC_PREFIX}${loc.riderId}`, JSON.stringify(loc), 'EX', this.ttlSec);
    pipeline.zadd(LAST_SEEN_KEY, loc.updatedAt, loc.riderId);
    await pipeline.exec();
  }

  async getLocation(riderId) {
    const raw = await this.redis.get(`${LOC_PREFIX}${riderId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (Date.now() - parsed.updatedAt > this.ttlMs) {
        await this.removeRider(riderId);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async removeRider(riderId) {
    const pipeline = this.redis.pipeline();
    pipeline.zrem(GEO_KEY, riderId);
    pipeline.zrem(LAST_SEEN_KEY, riderId);
    pipeline.del(`${LOC_PREFIX}${riderId}`);
    await pipeline.exec();
  }

  async findNearestRiders(lat, lng, radiusKm, limit = 25) {
    const raw = await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit * 2),
      'WITHDIST',
      'WITHCOORD'
    );

    if (!Array.isArray(raw) || raw.length === 0) return [];

    const pipeline = this.redis.pipeline();
    for (const entry of raw) {
      pipeline.get(`${LOC_PREFIX}${entry[0]}`);
    }
    const locResults = await pipeline.exec();
    const now = Date.now();
    const results = [];
    const expired = [];

    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr, coords] = raw[i];
      const payload = locResults?.[i]?.[1];
      if (!payload) {
        expired.push(riderId);
        continue;
      }
      try {
        const parsed = JSON.parse(payload);
        if (now - parsed.updatedAt > this.ttlMs) {
          expired.push(riderId);
          continue;
        }
        const rLng = Number(coords[0]);
        const rLat = Number(coords[1]);
        const dist = Number(distStr);
        results.push({
          riderId,
          lat: rLat,
          lng: rLng,
          distanceKm: Number.isFinite(dist) ? dist : haversineKm(lat, lng, rLat, rLng),
          speedKmh: parsed.speedKmh,
          updatedAt: parsed.updatedAt,
        });
      } catch {
        expired.push(riderId);
      }
    }

    if (expired.length > 0) {
      const cleanup = this.redis.pipeline();
      for (const id of expired) {
        cleanup.zrem(GEO_KEY, id);
        cleanup.zrem(LAST_SEEN_KEY, id);
      }
      await cleanup.exec();
    }

    return results.slice(0, limit);
  }

  async sweepExpiredRiders() {
    const cutoff = Date.now() - this.ttlMs;
    const expired = await this.redis.zrangebyscore(LAST_SEEN_KEY, '-inf', cutoff);
    if (expired.length === 0) return [];

    const pipeline = this.redis.pipeline();
    for (const id of expired) {
      pipeline.zrem(GEO_KEY, id);
      pipeline.zrem(LAST_SEEN_KEY, id);
      pipeline.del(`${LOC_PREFIX}${id}`);
    }
    await pipeline.exec();
    return expired;
  }

  async countOnlineRiders() {
    const cutoff = Date.now() - this.ttlMs;
    return this.redis.zcount(LAST_SEEN_KEY, cutoff, '+inf');
  }

  async close() {
    await this.redis.quit();
  }
}
