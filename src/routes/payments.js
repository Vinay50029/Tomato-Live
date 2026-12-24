import express from 'express';
import { asyncHandler } from '../auth/middleware.js';

export function createPaymentRouter({ paymentService }) {
  const router = express.Router();

  router.post(
    '/api/payments/webhook',
    express.raw({ type: '*/*' }),
    asyncHandler(async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? {});
      const sigHeader = req.headers['x-signature'];
      const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
      const result = paymentService.processWebhook(rawBody, sig);
      res.json(result);
    })
  );

  return router;
}
