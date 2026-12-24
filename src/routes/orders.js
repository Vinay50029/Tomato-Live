import express from 'express';
import { z } from 'zod';
import { asyncHandler, makeAuthMiddleware, makeRoleMiddleware } from '../auth/middleware.js';
import { AppError } from '../errors.js';
import { ORDER_STATUSES } from '../orders/stateMachine.js';

const coordSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z
  .object({
    customer_id: z.string().min(1).optional(),
    restaurant_id: z.string().min(1),
    items: z
      .array(
        z.object({
          name: z.string().min(1).optional(),
          item_id: z.string().min(1).optional(),
          quantity: z.number().int().min(1).optional(),
          qty: z.number().int().min(1).optional(),
          price: z.number().min(0).optional(),
        })
      )
      .min(1)
      .optional(),
    total: z.number().positive().optional(),
    delivery_location: coordSchema.optional(),
    dropoff_location: coordSchema.optional(),
    dropoff: coordSchema.optional(),
  })
  .refine((data) => (data.items && data.items.length > 0) || data.total !== undefined, {
    message: 'Either non-empty items or positive total is required',
  });

const updateStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

export function createOrderRouter({ orderService, realtimeHub, config }) {
  const router = express.Router();
  const requireAuth = makeAuthMiddleware(config.jwtSecret);
  const requireSseAuth = makeAuthMiddleware(config.jwtSecret, { allowQueryToken: true });
  const customerOrAdmin = makeRoleMiddleware(['customer', 'admin']);

  router.post(
    '/api/orders',
    requireAuth,
    customerOrAdmin,
    asyncHandler(async (req, res) => {
      const parsed = createOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order creation payload', parsed.error.flatten());
      }
      const rawKey = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : undefined;

      const result = orderService.createOrder(parsed.data, req.authUser, idempotencyKey);
      if (result.replayed) {
        res.setHeader('Idempotent-Replayed', 'true');
      }
      res.status(result.statusCode).json(result.order);
    })
  );

  router.get(
    '/api/orders/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const order = await orderService.getOrder(req.params.id, req.authUser);
      res.json(order);
    })
  );

  router.post(
    '/api/orders/:id/status',
    requireAuth,
    asyncHandler(async (req, res) => {
      const parsed = updateStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order status payload', parsed.error.flatten());
      }
      const updated = await orderService.transitionStatus(
        req.params.id,
        parsed.data.status,
        req.authUser
      );
      res.json(updated);
    })
  );

  router.get(
    '/api/orders/:id/track',
    requireSseAuth,
    asyncHandler(async (req, res) => {
      const order = await orderService.getOrder(req.params.id, req.authUser);
      realtimeHub.subscribe(order.id, req, res, {
        type: 'order.snapshot',
        order_id: order.id,
        status: order.status,
        assigned_rider_id: order.assigned_rider_id,
        rider_location: order.rider_location,
        eta_seconds: order.eta_seconds,
        eta_minutes: order.eta_minutes,
        distance_km: order.distance_km,
        timestamp: Date.now(),
      });
    })
  );

  return router;
}
