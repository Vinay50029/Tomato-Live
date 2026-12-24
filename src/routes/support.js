import express from 'express';
import { z } from 'zod';
import { asyncHandler, makeAuthMiddleware } from '../auth/middleware.js';
import { AppError } from '../errors.js';

const supportAskSchema = z
  .object({
    order_id: z.string().min(1),
    question: z.string().min(1).optional(),
    message: z.string().min(1).optional(),
    query: z.string().min(1).optional(),
  })
  .refine((d) => Boolean(d.question || d.message || d.query), {
    message: 'Provide question, message, or query',
  });

export function createSupportRouter({ supportAgent, config }) {
  const router = express.Router();
  const requireAuth = makeAuthMiddleware(config.jwtSecret);

  router.post(
    '/api/support/ask',
    requireAuth,
    asyncHandler(async (req, res) => {
      const parsed = supportAskSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid support ask payload', parsed.error.flatten());
      }
      const question =
        parsed.data.question ?? parsed.data.message ?? parsed.data.query ?? 'Where is my order?';
      const result = await supportAgent.ask({
        orderId: parsed.data.order_id,
        question,
        authUser: req.authUser,
      });
      res.json(result);
    })
  );

  return router;
}
