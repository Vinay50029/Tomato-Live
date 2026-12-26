import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { signJwt } from '../auth/jwt.js';
import { asyncHandler } from '../auth/middleware.js';
import { AppError } from '../errors.js';
import { serializeOrderRow } from '../orders/service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

function jitterCoord(base, spreadDeg) {
  return Number((base + (Math.random() - 0.5) * spreadDeg).toFixed(6));
}

const DEMO_RESTAURANTS = [
  { id: 'demo_rest_1', name: 'Tomato Kitchen (MG Road)', lat: 12.9725, lng: 77.5965 },
  { id: 'demo_rest_2', name: 'Spice Garden (Indiranagar)', lat: 12.9772, lng: 77.6062 },
  { id: 'demo_rest_3', name: 'Biryani House (Koramangala)', lat: 12.9635, lng: 77.5995 },
];

const DEMO_RIDERS = [
  { id: 'demo_rid_1', name: 'Demo Rider D1', lat: 12.9742, lng: 77.5938 },
  { id: 'demo_rid_2', name: 'Demo Rider D2', lat: 12.9708, lng: 77.6004 },
  { id: 'demo_rid_3', name: 'Demo Rider D3', lat: 12.9788, lng: 77.6031 },
  { id: 'demo_rid_4', name: 'Demo Rider D4', lat: 12.9665, lng: 77.5924 },
  { id: 'demo_rid_5', name: 'Demo Rider D5', lat: 12.9612, lng: 77.6032 },
  { id: 'demo_rid_6', name: 'Demo Rider D6', lat: 12.9718, lng: 77.5975 },
  { id: 'demo_rid_7', name: 'Demo Rider D7', lat: 12.9815, lng: 77.5902 },
  { id: 'demo_rid_8', name: 'Demo Rider D8', lat: 12.9682, lng: 77.6078 },
];

const DEMO_CUSTOMERS = [
  { id: 'demo_cust_1', name: 'Demo Customer 1' },
  { id: 'demo_cust_2', name: 'Demo Customer 2' },
  { id: 'demo_cust_3', name: 'Demo Customer 3' },
];

export function createEvalRouter({ appDb, locationStore, paymentService, config }) {
  const router = express.Router();

  router.post(
    '/api/eval/actors',
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }

      const parsed = evalActorsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid eval actors payload', parsed.error.flatten());
      }

      const { riders: nRiders, restaurants: nRestaurants, customers: nCustomers, near, rider_capacity } =
        parsed.data;
      const now = Date.now();
      const batchTag = crypto.randomUUID().replace(/-/g, '').slice(0, 8);

      const createdRiders = [];
      const createdRestaurants = [];
      const createdCustomers = [];

      appDb.transaction((tx) => {
        const insertUser = tx.prepare(
          `INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, NULL, NULL, ?, ?, ?)`
        );
        const insertRider = tx.prepare(
          `INSERT INTO riders (id, name, capacity, active_orders_count, is_online, last_seen_at, lat, lng, created_at)
           VALUES (?, ?, ?, 0, 1, ?, ?, ?, ?)`
        );
        const insertRest = tx.prepare(
          `INSERT INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)`
        );

        for (let i = 0; i < nRiders; i++) {
          const id = `rid_${batchTag}_${i + 1}`;
          const lat = jitterCoord(near.lat, 0.02);
          const lng = jitterCoord(near.lng, 0.02);
          insertUser.run(id, 'rider', `Eval Rider ${i + 1}`, now);
          insertRider.run(id, `Eval Rider ${i + 1}`, rider_capacity, now, lat, lng, now);
          createdRiders.push({
            id,
            token: signJwt({ sub: id, role: 'rider' }, config.jwtSecret),
            capacity: rider_capacity,
            lat,
            lng,
          });
        }

        for (let i = 0; i < nRestaurants; i++) {
          const id = `rest_${batchTag}_${i + 1}`;
          const lat = jitterCoord(near.lat, 0.015);
          const lng = jitterCoord(near.lng, 0.015);
          insertUser.run(id, 'restaurant', `Eval Restaurant ${i + 1}`, now);
          insertRest.run(id, `Eval Restaurant ${i + 1}`, lat, lng, now);
          createdRestaurants.push({
            id,
            token: signJwt({ sub: id, role: 'restaurant' }, config.jwtSecret),
            lat,
            lng,
          });
        }

        for (let i = 0; i < nCustomers; i++) {
          const id = `cust_${batchTag}_${i + 1}`;
          insertUser.run(id, 'customer', `Eval Customer ${i + 1}`, now);
          createdCustomers.push({
            id,
            token: signJwt({ sub: id, role: 'customer' }, config.jwtSecret),
          });
        }
      });

      await Promise.all(
        createdRiders.map((r) =>
          locationStore.updateLocation({
            riderId: r.id,
            lat: r.lat,
            lng: r.lng,
            updatedAt: now,
          })
        )
      );

      res.status(201).json({
        riders: createdRiders,
        restaurants: createdRestaurants,
        customers: createdCustomers,
      });
    })
  );

  function buildSharedSnapshot() {
    const now = Date.now();
    const ridersRows = appDb.db
      .prepare(
        `SELECT id, name, capacity, active_orders_count, is_online, last_seen_at, lat, lng
         FROM riders WHERE id LIKE 'demo_rid_%' ORDER BY id ASC`
      )
      .all();

    const restRows = appDb.db
      .prepare(`SELECT id, name, lat, lng FROM restaurants WHERE id LIKE 'demo_rest_%' ORDER BY id ASC`)
      .all();

    const custRows = appDb.db
      .prepare(`SELECT id, name FROM users WHERE id LIKE 'demo_cust_%' ORDER BY id ASC`)
      .all();

    const orderRows = appDb.db
      .prepare(`SELECT * FROM orders WHERE customer_id LIKE 'demo_cust_%' ORDER BY created_at DESC LIMIT 30`)
      .all();

    const offerRows = appDb.db
      .prepare(
        `SELECT id, order_id, rider_id, status, attempt_number, distance_km, strategy, expires_at, created_at
         FROM dispatch_offers
         WHERE rider_id LIKE 'demo_rid_%' AND status = 'PENDING' AND expires_at >= ?
         ORDER BY created_at ASC`
      )
      .all(now);

    const historyStmt = appDb.db.prepare(
      `SELECT id as offer_id, rider_id, status, attempt_number, distance_km, strategy, created_at, expires_at
       FROM dispatch_offers WHERE order_id = ? ORDER BY attempt_number ASC`
    );

    const riderById = new Map(ridersRows.map((r) => [r.id, r]));
    const orders = orderRows.map((row) => {
      const r = row.assigned_rider_id ? riderById.get(row.assigned_rider_id) : null;
      const riderLoc =
        r && r.lat != null && r.lng != null
          ? { lat: r.lat, lng: r.lng, updated_at: r.last_seen_at ?? now }
          : null;
      return {
        ...serializeOrderRow(row, riderLoc),
        dispatch_history: historyStmt.all(row.id),
      };
    });

    const offersByRider = {};
    for (const off of offerRows) {
      if (!offersByRider[off.rider_id]) offersByRider[off.rider_id] = [];
      offersByRider[off.rider_id].push({
        offer_id: off.id,
        order_id: off.order_id,
        attempt_number: off.attempt_number,
        distance_km: off.distance_km,
        strategy: off.strategy,
        expires_at: off.expires_at,
        created_at: off.created_at,
      });
    }

    return {
      riders: ridersRows.map((r) => ({
        id: r.id,
        name: r.name,
        capacity: r.capacity,
        active_orders_count: r.active_orders_count,
        is_online: r.is_online === 1,
        lat: r.lat,
        lng: r.lng,
        token: signJwt({ sub: r.id, role: 'rider' }, config.jwtSecret),
      })),
      restaurants: restRows.map((r) => ({
        id: r.id,
        name: r.name,
        lat: r.lat,
        lng: r.lng,
        token: signJwt({ sub: r.id, role: 'restaurant' }, config.jwtSecret),
      })),
      customers: custRows.map((c) => ({
        id: c.id,
        name: c.name,
        token: signJwt({ sub: c.id, role: 'customer' }, config.jwtSecret),
      })),
      orders,
      offers_by_rider: offersByRider,
    };
  }

  // Shared live city fleet used by the interactive UI so all browser tabs share the exact same riders, orders & capacity
  router.post(
    '/api/eval/shared-fleet',
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }

      const reset = Boolean(req.body?.reset);
      const now = Date.now();
      const ridersToSync = [];

      appDb.transaction((tx) => {
        if (reset) {
          tx.prepare(`DELETE FROM orders WHERE customer_id LIKE 'demo_cust_%'`).run();
        }

        const upsertUser = tx.prepare(
          `INSERT OR IGNORE INTO users (id, email, password_hash, role, name, created_at) VALUES (?, NULL, NULL, ?, ?, ?)`
        );
        const upsertRest = tx.prepare(
          `INSERT OR IGNORE INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)`
        );

        for (const rest of DEMO_RESTAURANTS) {
          upsertUser.run(rest.id, 'restaurant', rest.name, now);
          upsertRest.run(rest.id, rest.name, rest.lat, rest.lng, now);
        }

        for (const cust of DEMO_CUSTOMERS) {
          upsertUser.run(cust.id, 'customer', cust.name, now);
        }

        for (const r of DEMO_RIDERS) {
          upsertUser.run(r.id, 'rider', r.name, now);
          const existing = tx.prepare(`SELECT id, lat, lng FROM riders WHERE id = ?`).get(r.id);
          if (!existing) {
            tx.prepare(
              `INSERT INTO riders (id, name, capacity, active_orders_count, is_online, last_seen_at, lat, lng, created_at)
               VALUES (?, ?, 2, 0, 1, ?, ?, ?, ?)`
            ).run(r.id, r.name, now, r.lat, r.lng, now);
            ridersToSync.push({ id: r.id, lat: r.lat, lng: r.lng });
          } else if (reset) {
            tx.prepare(
              `UPDATE riders SET capacity = 2, active_orders_count = 0, is_online = 1, last_seen_at = ?, lat = ?, lng = ? WHERE id = ?`
            ).run(now, r.lat, r.lng, r.id);
            ridersToSync.push({ id: r.id, lat: r.lat, lng: r.lng });
          } else {
            // Keep rider online when a tab joins without clobbering active position/load
            tx.prepare(`UPDATE riders SET is_online = 1, last_seen_at = ? WHERE id = ?`).run(now, r.id);
            ridersToSync.push({
              id: r.id,
              lat: existing.lat ?? r.lat,
              lng: existing.lng ?? r.lng,
            });
          }
        }
      });

      await Promise.all(
        ridersToSync.map((r) =>
          locationStore.updateLocation({
            riderId: r.id,
            lat: r.lat,
            lng: r.lng,
            updatedAt: now,
          })
        )
      );

      res.json(buildSharedSnapshot());
    })
  );

  router.get(
    '/api/eval/shared-fleet/state',
    asyncHandler(async (_req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }
      res.json(buildSharedSnapshot());
    })
  );

  // Demo helper for the Live UI (signs webhook server-side so no secret is placed in frontend JS)
  router.post(
    '/api/eval/simulate-payment',
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }
      const orderId = req.body?.order_id;
      const amount = req.body?.amount;
      if (!orderId || typeof orderId !== 'string') {
        throw new AppError(400, 'VALIDATION_ERROR', 'order_id is required');
      }
      const payload = JSON.stringify({
        id: `evt_demo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, ...(amount !== undefined ? { amount: Number(amount) } : {}) },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac('sha256', config.paymentWebhookSecret)
        .update(`${ts}.${payload}`)
        .digest('hex');
      const result = paymentService.processWebhook(payload, `t=${ts},v1=${sig}`);
      res.json(result);
    })
  );

  // Server-side HMAC signing helper for Swagger UI testing (keeps webhook secret off the client)
  router.post(
    '/api/eval/sign-webhook',
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }

      let rawBody;
      if (typeof req.body?.raw_body === 'string') {
        rawBody = req.body.raw_body;
      } else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        rawBody = JSON.stringify(req.body);
      } else {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Provide either { raw_body: string } or a non-empty webhook JSON payload'
        );
      }

      const timestamp = Math.floor(Date.now() / 1000);
      const digest = crypto
        .createHmac('sha256', config.paymentWebhookSecret)
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');

      res.json({
        signature: `t=${timestamp},v1=${digest}`,
        timestamp,
        raw_body: rawBody,
      });
    })
  );

  return router;
}
