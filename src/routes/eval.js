import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { signJwt } from '../auth/jwt.js';
import { asyncHandler } from '../auth/middleware.js';
import { AppError } from '../errors.js';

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

  return router;
}
