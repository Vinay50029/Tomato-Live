import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { signJwt } from '../auth/jwt.js';
import { asyncHandler, makeAuthMiddleware } from '../auth/middleware.js';
import { AppError } from '../errors.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  name: z.string().min(1).max(120),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const hashBuf = Buffer.from(hash, 'hex');
  if (derived.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(derived, hashBuf);
}

export function createAuthRouter({ appDb, config }) {
  const router = express.Router();
  const requireAuth = makeAuthMiddleware(config.jwtSecret);

  router.post(
    '/api/auth/register',
    asyncHandler(async (req, res) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid registration payload', parsed.error.flatten());
      }
      const data = parsed.data;
      const now = Date.now();
      const idPrefix =
        data.role === 'restaurant'
          ? 'rest'
          : data.role === 'rider'
            ? 'rid'
            : data.role === 'admin'
              ? 'adm'
              : 'cust';
      const userId = `${idPrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const pwHash = hashPassword(data.password);

      appDb.transaction((tx) => {
        const existing = tx.prepare(`SELECT id FROM users WHERE email = ?`).get(data.email);
        if (existing) {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
        }
        tx.prepare(
          `INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(userId, data.email, pwHash, data.role, data.name, now);

        if (data.role === 'restaurant') {
          tx.prepare(
            `INSERT INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)`
          ).run(userId, data.name, data.lat ?? 12.9716, data.lng ?? 77.5946, now);
        } else if (data.role === 'rider') {
          tx.prepare(
            `INSERT INTO riders (id, name, capacity, active_orders_count, is_online, created_at)
             VALUES (?, ?, ?, 0, 0, ?)`
          ).run(userId, data.name, data.capacity ?? 2, now);
        }
      });

      const token = signJwt({ sub: userId, role: data.role }, config.jwtSecret);
      res.status(201).json({
        user: { id: userId, email: data.email, role: data.role, name: data.name },
        token,
      });
    })
  );

  router.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid login payload', parsed.error.flatten());
      }
      const row = appDb.db
        .prepare(`SELECT id, email, password_hash, role, name FROM users WHERE email = ?`)
        .get(parsed.data.email);

      if (!row || !row.password_hash || !verifyPassword(parsed.data.password, row.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const token = signJwt({ sub: row.id, role: row.role }, config.jwtSecret);
      res.json({
        user: { id: row.id, email: row.email, role: row.role, name: row.name },
        token,
      });
    })
  );

  router.get(
    '/api/auth/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = appDb.db
        .prepare(`SELECT id, email, role, name, created_at FROM users WHERE id = ?`)
        .get(req.authUser.sub);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'Authenticated user record not found');
      }
      res.json({ user });
    })
  );

  return router;
}
