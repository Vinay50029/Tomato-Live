import crypto from 'node:crypto';
import { AppError } from '../errors.js';
import { haversineKm } from '../location/store.js';
import { serializeOrderRow } from '../orders/service.js';
import { computeOrderEta } from '../realtime/eta.js';

/**
 * Async Dispatch Worker:
 * 1. Consumes READY orders from DispatchQueue outside HTTP requests.
 * 2. Finds nearest online available riders (with surge-aware radius & route-batch scoring).
 * 3. Creates 30s time-bounded offers; sweeps expired offers and rotates to next nearest rider.
 * 4. Enforces atomic CAS accept so double assignment & capacity overflow are impossible.
 */
export class DispatchWorker {
  constructor(appDb, locationStore, queue, realtimeHub, config) {
    this.appDb = appDb;
    this.locationStore = locationStore;
    this.queue = queue;
    this.realtimeHub = realtimeHub;
    this.config = config;

    this.running = false;
    this.processing = false;
    this.pollTimer = null;
    this.expiryTimer = null;
    this.offlineTimer = null;

    this.metrics = {
      offers_created: 0,
      offers_accepted: 0,
      offers_expired: 0,
      batched_assignments: 0,
      surge_multiplier: 1.0,
    };

    this.onWakeup = () => {
      setImmediate(() => {
        void this.drainQueue();
      });
    };
  }

  start() {
    if (this.running) return;
    this.running = true;

    this.queue.on('wakeup', this.onWakeup);

    this.pollTimer = setInterval(() => {
      void this.drainQueue();
    }, this.config.dispatchPollIntervalMs);
    this.pollTimer.unref?.();

    const expiryIntervalMs = Math.min(
      250,
      Math.max(50, Math.floor(this.config.offerTimeoutMs / 4))
    );
    this.expiryTimer = setInterval(() => {
      this.sweepExpiredOffers();
    }, expiryIntervalMs);
    this.expiryTimer.unref?.();

    this.offlineTimer = setInterval(() => {
      void this.sweepOfflineRiders();
    }, 5000);
    this.offlineTimer.unref?.();

    void this.drainQueue();
  }

  stop() {
    this.running = false;
    this.queue.off('wakeup', this.onWakeup);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.expiryTimer) clearInterval(this.expiryTimer);
    if (this.offlineTimer) clearInterval(this.offlineTimer);
  }

  computeCurrentSurgeMultiplier() {
    const db = this.appDb.db;
    const readyUnassigned = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL`
      )
      .get().cnt;
    const freeCapRow = db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, capacity - active_orders_count)), 0) as free_cap
         FROM riders WHERE is_online = 1`
      )
      .get();
    const supply = Math.max(1, freeCapRow.free_cap);
    const ratio = readyUnassigned / supply;
    let surge = 1.0;
    if (ratio > 1.0) {
      surge = Math.min(2.0, Number((1.0 + (ratio - 1.0) * 0.5).toFixed(2)));
    }
    this.metrics.surge_multiplier = surge;
    return surge;
  }

  async drainQueue() {
    if (!this.running || this.processing) return;
    this.processing = true;
    try {
      while (this.running) {
        const jobs = this.queue.claimNextBatch(25);
        if (jobs.length === 0) break;

        for (const job of jobs) {
          try {
            const outcome = await this.dispatchOrder(job.order_id);
            if (outcome === 'OFFERED' || outcome === 'SKIPPED') {
              this.queue.markDone(job.id);
            } else {
              const delay = Math.min(5000, 1000 + job.attempts * 500);
              this.queue.requeue(job.id, delay, 'No available rider in radius');
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.queue.requeue(job.id, 2000, msg);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }

  async dispatchOrder(orderId) {
    const db = this.appDb.db;
    const now = Date.now();

    const order = db
      .prepare(
        `SELECT id, customer_id, restaurant_id, assigned_rider_id, status,
                pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at, surge_multiplier
         FROM orders WHERE id = ?`
      )
      .get(orderId);

    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return 'SKIPPED';
    }

    const activeOffer = db
      .prepare(
        `SELECT id FROM dispatch_offers
         WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?
         LIMIT 1`
      )
      .get(orderId, now);

    if (activeOffer) {
      return 'SKIPPED';
    }

    const triedRows = db
      .prepare(
        `SELECT rider_id, COUNT(*) as cnt FROM dispatch_offers
         WHERE order_id = ? AND status IN ('EXPIRED', 'REJECTED')
         GROUP BY rider_id`
      )
      .all(orderId);
    const triedCounts = new Map(triedRows.map((r) => [r.rider_id, Number(r.cnt)]));

    const surge = this.computeCurrentSurgeMultiplier();
    const uniqueRadii = [...new Set([...this.config.dispatchSearchRadiiKm, 50])];

    for (const radiusKm of uniqueRadii) {
      const candidates = await this.locationStore.findNearestRiders(
        order.pickup_lat,
        order.pickup_lng,
        radiusKm,
        60
      );
      if (candidates.length === 0) continue;

      const selected = this.appDb.transaction((tx) => {
        const freshOrder = tx
          .prepare(`SELECT status, assigned_rider_id FROM orders WHERE id = ?`)
          .get(orderId);
        if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.assigned_rider_id !== null) {
          return { skip: true };
        }

        const existingPending = tx
          .prepare(
            `SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1`
          )
          .get(orderId, now);
        if (existingPending) {
          return { skip: true };
        }

        const riderStmt = tx.prepare(
          `SELECT id, capacity, active_orders_count, is_online, last_seen_at FROM riders WHERE id = ?`
        );
        const pendingCountStmt = tx.prepare(
          `SELECT COUNT(*) as cnt FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`
        );
        const activeOrdersStmt = tx.prepare(
          `SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`
        );

        const scored = [];
        const isWidestRadius = radiusKm === uniqueRadii[uniqueRadii.length - 1];

        for (const c of candidates) {
          const priorAttempts = triedCounts.get(c.riderId) ?? 0;
          // At narrower radii, only consider untried riders (attempts === 0) so we inspect wider radii before repeating riders
          if (!isWidestRadius && priorAttempts > 0) continue;

          const rider = riderStmt.get(c.riderId);
          if (!rider) continue;
          if (rider.is_online !== 1) continue;
          if (!rider.last_seen_at || now - rider.last_seen_at > this.config.riderOfflineTtlMs) {
            continue;
          }
          if (rider.active_orders_count >= rider.capacity) continue;

          const pendingOffers = pendingCountStmt.get(c.riderId, now).cnt;
          if (rider.active_orders_count + pendingOffers >= rider.capacity) continue;

          let score = c.distanceKm;
          let strategy = surge > 1.0 ? 'SURGE_NEAREST' : 'NEAREST';
          let batchGroupId = null;

          // Bonus: Route batching when rider has capacity >= 2 and 1 compatible active order
          if (rider.active_orders_count === 1 && rider.capacity >= 2) {
            const activeLegs = activeOrdersStmt.all(c.riderId);
            if (activeLegs.length === 1) {
              const leg = activeLegs[0];
              const pickupSeparationKm = haversineKm(
                leg.pickup_lat,
                leg.pickup_lng,
                order.pickup_lat,
                order.pickup_lng
              );
              const dropoffDetourKm = haversineKm(
                leg.dropoff_lat,
                leg.dropoff_lng,
                order.dropoff_lat,
                order.dropoff_lng
              );
              if (pickupSeparationKm <= 1.2 && dropoffDetourKm <= 2.5) {
                score = Math.max(0, score - 0.8);
                strategy = 'ROUTE_BATCH';
                batchGroupId = `batch_${leg.id.slice(0, 8)}`;
              } else {
                score += 1.5;
              }
            }
          }

          scored.push({
            riderId: c.riderId,
            distanceKm: c.distanceKm,
            priorAttempts,
            score,
            strategy,
            batchGroupId,
          });
        }

        if (scored.length === 0) {
          return { skip: false, candidate: null };
        }

        // Fair round-robin by prior attempt count first, then nearest distance/score!
        // Ensures Round 1 visits all riders nearest->farthest, then Round 2 visits all riders nearest->farthest without looping on one rider.
        scored.sort((a, b) => a.priorAttempts - b.priorAttempts || a.score - b.score);
        const best = scored[0];

        const attemptNum =
          tx.prepare(`SELECT COUNT(*) as cnt FROM dispatch_offers WHERE order_id = ?`).get(orderId)
            .cnt + 1;

        const offerId = `off_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const expiresAt = now + this.config.offerTimeoutMs;

        tx.prepare(
          `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt_number, distance_km, strategy, created_at, expires_at)
           VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
        ).run(
          offerId,
          orderId,
          best.riderId,
          attemptNum,
          Number(best.distanceKm.toFixed(3)),
          best.strategy,
          now,
          expiresAt
        );

        tx.prepare(
          `UPDATE orders SET surge_multiplier = ?, dispatch_strategy = ?, batch_group_id = COALESCE(batch_group_id, ?), updated_at = ? WHERE id = ?`
        ).run(surge, best.strategy, best.batchGroupId, now, orderId);

        tx.prepare(
          `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'dispatch.offer_created', ?, 'rider', ?, ?)`
        ).run(
          orderId,
          best.riderId,
          JSON.stringify({
            offer_id: offerId,
            attempt: attemptNum,
            distance_km: Number(best.distanceKm.toFixed(3)),
            strategy: best.strategy,
            expires_at: expiresAt,
          }),
          now
        );

        return { skip: false, candidate: best, offerId };
      });

      if (selected.skip) return 'SKIPPED';
      if (selected.candidate) {
        this.metrics.offers_created += 1;
        return 'OFFERED';
      }
    }

    return 'RETRY';
  }

  /**
   * Atomically accepts a dispatch offer for a rider inside a serialized BEGIN IMMEDIATE transaction.
   * Rejects expired offers even if the background sweeper hasn't run yet.
   */
  acceptOffer(riderId, offerId) {
    const now = Date.now();
    let expiredNeedRedispachOrderId = null;
    let capacityNeedRedispatchOrderId = null;

    const result = this.appDb.transaction((tx) => {
      const offer = tx
        .prepare(
          `SELECT id, order_id, rider_id, status, expires_at, strategy
           FROM dispatch_offers WHERE id = ?`
        )
        .get(offerId);

      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Dispatch offer ${offerId} not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer belongs to a different rider');
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expires_at < now)) {
        if (offer.status === 'PENDING') {
          tx.prepare(
            `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
          ).run(now, offerId);
          tx.prepare(
            `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
             VALUES (?, 'dispatch.offer_expired', ?, 'rider', ?, ?)`
          ).run(
            offer.order_id,
            riderId,
            JSON.stringify({ offer_id: offerId, late_accept: true }),
            now
          );
          expiredNeedRedispachOrderId = offer.order_id;
        }
        throw new AppError(
          409,
          'OFFER_EXPIRED',
          'Dispatch offer has expired after the acceptance window'
        );
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_ACTIVE', `Dispatch offer is already ${offer.status}`);
      }

      const order = tx
        .prepare(
          `SELECT id, customer_id, restaurant_id, assigned_rider_id, status,
                  pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, total
           FROM orders WHERE id = ?`
        )
        .get(offer.order_id);

      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order associated with offer not found');
      }
      if (order.status !== 'READY') {
        tx.prepare(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?`
        ).run(now, offerId);
        throw new AppError(
          409,
          'ORDER_NOT_READY',
          `Order is in status ${order.status}, cannot accept dispatch offer`
        );
      }
      if (order.assigned_rider_id !== null) {
        tx.prepare(
          `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE id = ?`
        ).run(now, offerId);
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider'
        );
      }

      const rider = tx
        .prepare(`SELECT id, capacity, active_orders_count FROM riders WHERE id = ?`)
        .get(riderId);

      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }
      if (rider.active_orders_count >= rider.capacity) {
        tx.prepare(
          `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?`
        ).run(now, offerId);
        capacityNeedRedispatchOrderId = order.id;
        throw new AppError(
          409,
          'RIDER_CAPACITY_EXCEEDED',
          `Rider ${riderId} is already at maximum capacity (${rider.capacity})`
        );
      }

      const orderUpdate = tx
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?, assigned_at = ?, updated_at = ?
           WHERE id = ? AND assigned_rider_id IS NULL AND status = 'READY'`
        )
        .run(riderId, now, now, order.id);

      if (orderUpdate.changes !== 1) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order assignment conflict');
      }

      const riderUpdate = tx
        .prepare(
          `UPDATE riders
           SET active_orders_count = active_orders_count + 1
           WHERE id = ? AND active_orders_count < capacity`
        )
        .run(riderId);

      if (riderUpdate.changes !== 1) {
        throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider capacity conflict');
      }

      tx.prepare(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?`
      ).run(now, offerId);

      tx.prepare(
        `UPDATE dispatch_offers
         SET status = 'SUPERSEDED', responded_at = ?
         WHERE order_id = ? AND id != ? AND status = 'PENDING'`
      ).run(now, order.id, offerId);

      tx.prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, 'rider.assigned', ?, 'rider', ?, ?)`
      ).run(
        order.id,
        riderId,
        JSON.stringify({ offer_id: offerId, strategy: offer.strategy }),
        now
      );

      const updatedOrder = tx.prepare(`SELECT * FROM orders WHERE id = ?`).get(order.id);
      const updatedRider = tx
        .prepare(
          `SELECT id, capacity, active_orders_count, lat, lng, last_seen_at FROM riders WHERE id = ?`
        )
        .get(riderId);

      return { updatedOrder, updatedRider, strategy: offer.strategy };
    });

    if (expiredNeedRedispachOrderId) {
      this.queue.enqueue(expiredNeedRedispachOrderId, { priority: 10 });
    }
    if (capacityNeedRedispatchOrderId) {
      this.queue.enqueue(capacityNeedRedispatchOrderId, { priority: 10 });
    }

    this.metrics.offers_accepted += 1;
    if (result.strategy === 'ROUTE_BATCH') {
      this.metrics.batched_assignments += 1;
    }

    const eta = computeOrderEta({
      orderStatus: String(result.updatedOrder.status),
      pickupLat: Number(result.updatedOrder.pickup_lat),
      pickupLng: Number(result.updatedOrder.pickup_lng),
      dropoffLat: Number(result.updatedOrder.dropoff_lat),
      dropoffLng: Number(result.updatedOrder.dropoff_lng),
      riderLat: result.updatedRider.lat,
      riderLng: result.updatedRider.lng,
    });

    const riderLocation =
      result.updatedRider.lat != null && result.updatedRider.lng != null
        ? {
            lat: result.updatedRider.lat,
            lng: result.updatedRider.lng,
            updated_at: result.updatedRider.last_seen_at ?? now,
          }
        : null;

    this.realtimeHub.publish(String(result.updatedOrder.id), {
      type: 'rider.assigned',
      order_id: String(result.updatedOrder.id),
      status: String(result.updatedOrder.status),
      assigned_rider_id: riderId,
      rider_location: riderLocation,
      eta_seconds: eta.etaSeconds,
      eta_minutes: eta.etaMinutes,
      distance_km: eta.distanceKm,
      timestamp: now,
      details: { offer_id: offerId, strategy: result.strategy },
    });

    return {
      offer_id: offerId,
      order_id: String(result.updatedOrder.id),
      rider_id: riderId,
      status: 'ACCEPTED',
      order: serializeOrderRow(result.updatedOrder, riderLocation),
      rider_active_orders: result.updatedRider.active_orders_count,
      rider_capacity: result.updatedRider.capacity,
    };
  }

  sweepExpiredOffers() {
    const now = Date.now();
    const expiredOrders = [];

    this.appDb.transaction((tx) => {
      const expired = tx
        .prepare(
          `SELECT id, order_id, rider_id FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at <= ?`
        )
        .all(now);

      if (expired.length === 0) return;

      const expireStmt = tx.prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
      );
      const eventStmt = tx.prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, 'dispatch.offer_expired', ?, 'rider', ?, ?)`
      );
      const orderCheckStmt = tx.prepare(
        `SELECT status, assigned_rider_id FROM orders WHERE id = ?`
      );

      for (const off of expired) {
        const res = expireStmt.run(now, off.id);
        if (res.changes === 1) {
          this.metrics.offers_expired += 1;
          eventStmt.run(off.order_id, off.rider_id, JSON.stringify({ offer_id: off.id }), now);
          const ord = orderCheckStmt.get(off.order_id);
          if (ord && ord.status === 'READY' && ord.assigned_rider_id === null) {
            expiredOrders.push(off.order_id);
          }
        }
      }
    });

    for (const orderId of expiredOrders) {
      this.queue.enqueue(orderId, { priority: 5 });
    }
    return expiredOrders.length;
  }

  async sweepOfflineRiders() {
    const now = Date.now();
    const expiredIds = await this.locationStore.sweepExpiredRiders();
    const cutoff = now - this.config.riderOfflineTtlMs;

    const dbRes = this.appDb.db
      .prepare(
        `UPDATE riders SET is_online = 0
         WHERE is_online = 1 AND (last_seen_at IS NULL OR last_seen_at < ?)`
      )
      .run(cutoff);

    if (expiredIds.length > 0) {
      const stmt = this.appDb.db.prepare(`UPDATE riders SET is_online = 0 WHERE id = ?`);
      for (const id of expiredIds) {
        stmt.run(id);
      }
    }
    return Math.max(expiredIds.length, Number(dbRes.changes));
  }
}
