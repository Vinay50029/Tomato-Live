import { haversineKm } from './store.js';

/**
 * High-throughput in-memory Spatial Grid + TTL index.
 * Cell size ~0.01 deg (~1.11 km lat), giving O(1) location writes and fast radius scans
 * with zero SQL write-lock contention for 5-second rider pings.
 */
export class MemoryLocationStore {
  constructor(ttlMs = 60_000) {
    this.backendName = 'memory-grid';
    this.ttlMs = ttlMs;
    this.cellSizeDeg = 0.01;
    this.riders = new Map();
    this.riderCell = new Map();
    this.grid = new Map();
  }

  getCellCoords(lat, lng) {
    return [Math.floor(lat / this.cellSizeDeg), Math.floor(lng / this.cellSizeDeg)];
  }

  cellKey(cx, cy) {
    return `${cx}:${cy}`;
  }

  async updateLocation(loc) {
    const pool = loc.riderId.startsWith('demo_rid_') ? 'demo' : 'default';
    const [cx, cy] = this.getCellCoords(loc.lat, loc.lng);
    const newKey = `${pool}:${this.cellKey(cx, cy)}`;
    const prevKey = this.riderCell.get(loc.riderId);

    if (prevKey && prevKey !== newKey) {
      const prevSet = this.grid.get(prevKey);
      if (prevSet) {
        prevSet.delete(loc.riderId);
        if (prevSet.size === 0) this.grid.delete(prevKey);
      }
    }

    let cellSet = this.grid.get(newKey);
    if (!cellSet) {
      cellSet = new Set();
      this.grid.set(newKey, cellSet);
    }
    cellSet.add(loc.riderId);

    this.riderCell.set(loc.riderId, newKey);
    this.riders.set(loc.riderId, { ...loc });
  }

  async getLocation(riderId) {
    const loc = this.riders.get(riderId);
    if (!loc) return null;
    if (Date.now() - loc.updatedAt > this.ttlMs) {
      await this.removeRider(riderId);
      return null;
    }
    return loc;
  }

  async removeRider(riderId) {
    const key = this.riderCell.get(riderId);
    if (key) {
      const set = this.grid.get(key);
      if (set) {
        set.delete(riderId);
        if (set.size === 0) this.grid.delete(key);
      }
      this.riderCell.delete(riderId);
    }
    this.riders.delete(riderId);
  }

  async findNearestRiders(lat, lng, radiusKm, limit = 25, pool = 'default') {
    const now = Date.now();
    const [centerX, centerY] = this.getCellCoords(lat, lng);
    const degPerKmLat = 1 / 111;
    const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    const degPerKmLng = 1 / (111 * cosLat);

    const deltaX = Math.ceil((radiusKm * degPerKmLat) / this.cellSizeDeg) + 1;
    const deltaY = Math.ceil((radiusKm * degPerKmLng) / this.cellSizeDeg) + 1;

    const results = [];
    const expired = [];

    for (let cx = centerX - deltaX; cx <= centerX + deltaX; cx++) {
      for (let cy = centerY - deltaY; cy <= centerY + deltaY; cy++) {
        const set = this.grid.get(`${pool}:${this.cellKey(cx, cy)}`);
        if (!set) continue;
        for (const riderId of set) {
          const loc = this.riders.get(riderId);
          if (!loc) continue;
          if (now - loc.updatedAt > this.ttlMs) {
            expired.push(riderId);
            continue;
          }
          const dist = haversineKm(lat, lng, loc.lat, loc.lng);
          if (dist <= radiusKm) {
            results.push({
              riderId,
              lat: loc.lat,
              lng: loc.lng,
              distanceKm: dist,
              speedKmh: loc.speedKmh,
              updatedAt: loc.updatedAt,
            });
          }
        }
      }
    }

    for (const id of expired) {
      await this.removeRider(id);
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results.slice(0, limit);
  }

  async sweepExpiredRiders() {
    const now = Date.now();
    const expired = [];
    for (const [riderId, loc] of this.riders.entries()) {
      if (now - loc.updatedAt > this.ttlMs) {
        expired.push(riderId);
      }
    }
    for (const riderId of expired) {
      await this.removeRider(riderId);
    }
    return expired;
  }

  async countOnlineRiders() {
    const now = Date.now();
    let count = 0;
    for (const loc of this.riders.values()) {
      if (now - loc.updatedAt <= this.ttlMs) count++;
    }
    return count;
  }

  async close() {
    this.riders.clear();
    this.riderCell.clear();
    this.grid.clear();
  }
}
