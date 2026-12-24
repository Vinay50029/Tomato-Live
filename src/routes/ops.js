import express from 'express';
import { asyncHandler, makeAuthMiddleware, makeRoleMiddleware } from '../auth/middleware.js';

export function createOpsRouter({
  appDb,
  locationStore,
  dispatchQueue,
  dispatchWorker,
  realtimeHub,
  config,
}) {
  const router = express.Router();
  const requireAuth = makeAuthMiddleware(config.jwtSecret);
  const adminOnly = makeRoleMiddleware(['admin']);

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const onlineRiders = await locationStore.countOnlineRiders();
      res.json({
        status: 'ok',
        location_backend: locationStore.backendName,
        online_riders: onlineRiders,
        queue_pending: dispatchQueue.getPendingCount(),
        active_sse_streams: realtimeHub.getActiveStreamCount(),
        surge_multiplier: dispatchWorker.computeCurrentSurgeMultiplier(),
      });
    })
  );

  router.get(
    '/api/ops/metrics',
    requireAuth,
    adminOnly,
    asyncHandler(async (_req, res) => {
      const statusCounts = appDb.db
        .prepare(`SELECT status, COUNT(*) as cnt FROM orders GROUP BY status`)
        .all();

      const onlineRiders = await locationStore.countOnlineRiders();
      res.json({
        location_backend: locationStore.backendName,
        online_riders: onlineRiders,
        queue_pending: dispatchQueue.getPendingCount(),
        active_sse_streams: realtimeHub.getActiveStreamCount(),
        surge_multiplier: dispatchWorker.computeCurrentSurgeMultiplier(),
        dispatch: dispatchWorker.metrics,
        orders_by_status: Object.fromEntries(statusCounts.map((r) => [r.status, r.cnt])),
      });
    })
  );

  return router;
}
