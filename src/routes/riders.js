import express from 'express';
import { z } from 'zod';
import { asyncHandler, makeAuthMiddleware, makeRoleMiddleware } from '../auth/middleware.js';
import { AppError } from '../errors.js';
import { computeOrderEta } from '../realtime/eta.js';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(150).optional(),
  accuracy_m: z.number().min(0).optional(),
});

function assertRiderAccess(riderId, actorRole, actorId) {
  if (actorRole !== 'admin' && actorId !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Riders can only access their own resources');
  }
}

export function createRiderRouter({
  appDb,
  locationStore,
  dispatchWorker,
  realtimeHub,
  config,
}) {
  const router = express.Router();
  const requireAuth = makeAuthMiddleware(config.jwtSecret);
  const riderOrAdmin = makeRoleMiddleware(['rider', 'admin']);

  router.post(
    '/api/riders/:id/location',
    requireAuth,
    riderOrAdmin,
    asyncHandler(async (req, res) => {
      const riderId = req.params.id;
      assertRiderAccess(riderId, req.authUser.role, req.authUser.sub);

      const parsed = locationPingSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid location ping payload', parsed.error.flatten());
      }

      const riderExists = appDb.db.prepare(`SELECT id FROM riders WHERE id = ?`).get(riderId);
      if (!riderExists) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }

      const now = Date.now();
      const { lat, lng, heading, speed_kmh, accuracy_m } = parsed.data;

      await locationStore.updateLocation({
        riderId,
        lat,
        lng,
        heading,
        speedKmh: speed_kmh,
        accuracyM: accuracy_m,
        updatedAt: now,
      });

      appDb.db
        .prepare(`UPDATE riders SET is_online = 1, last_seen_at = ?, lat = ?, lng = ? WHERE id = ?`)
        .run(now, lat, lng, riderId);

      const activeOrders = appDb.db
        .prepare(
          `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`
        )
        .all(riderId);

      for (const order of activeOrders) {
        const eta = computeOrderEta({
          orderStatus: order.status,
          pickupLat: order.pickup_lat,
          pickupLng: order.pickup_lng,
          dropoffLat: order.dropoff_lat,
          dropoffLng: order.dropoff_lng,
          riderLat: lat,
          riderLng: lng,
          riderSpeedKmh: speed_kmh ?? null,
        });

        realtimeHub.publish(order.id, {
          type: 'rider.location',
          order_id: order.id,
          status: order.status,
          assigned_rider_id: riderId,
          rider_location: { lat, lng, updated_at: now },
          eta_seconds: eta.etaSeconds,
          eta_minutes: eta.etaMinutes,
          distance_km: eta.distanceKm,
          timestamp: now,
        });
      }

      res.json({
        ok: true,
        rider_id: riderId,
        is_online: true,
        lat,
        lng,
        updated_at: now,
        active_orders_updated: activeOrders.length,
      });
    })
  );

  router.get(
    '/api/riders/:id/offers',
    requireAuth,
    riderOrAdmin,
    asyncHandler(async (req, res) => {
      const riderId = req.params.id;
      assertRiderAccess(riderId, req.authUser.role, req.authUser.sub);

      const riderExists = appDb.db.prepare(`SELECT id FROM riders WHERE id = ?`).get(riderId);
      if (!riderExists) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }

      const now = Date.now();
      const rows = appDb.db
        .prepare(
          `SELECT id, order_id, attempt_number, distance_km, strategy, expires_at, created_at
           FROM dispatch_offers
           WHERE rider_id = ? AND status = 'PENDING' AND expires_at >= ?
           ORDER BY created_at ASC`
        )
        .all(riderId, now);

      res.json({
        offers: rows.map((r) => ({
          offer_id: r.id,
          order_id: r.order_id,
          attempt_number: r.attempt_number,
          distance_km: r.distance_km,
          strategy: r.strategy,
          expires_at: r.expires_at,
          created_at: r.created_at,
        })),
      });
    })
  );

  router.post(
    '/api/riders/:id/offers/:offerId/accept',
    requireAuth,
    riderOrAdmin,
    asyncHandler(async (req, res) => {
      const { id, offerId } = req.params;
      assertRiderAccess(id, req.authUser.role, req.authUser.sub);
      const result = dispatchWorker.acceptOffer(id, offerId);
      res.json(result);
    })
  );

  return router;
}
