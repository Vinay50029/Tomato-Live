import crypto from 'node:crypto';
import { AppError } from '../errors.js';

function parseSignatureHeader(header) {
  const parts = header.split(',').map((p) => p.trim());
  let tStr;
  let v1;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't') tStr = v;
    if (k === 'v1') v1 = v.toLowerCase();
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-f]+$/.test(v1)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  return { t: Number(tStr), v1 };
}

export class PaymentService {
  constructor(appDb, config) {
    this.appDb = appDb;
    this.config = config;
  }

  processWebhook(rawBody, signatureHeader) {
    if (!signatureHeader) {
      throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
    }

    const { t, v1 } = parseSignatureHeader(signatureHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - t) > this.config.webhookToleranceSeconds) {
      throw new AppError(
        401,
        'WEBHOOK_TIMESTAMP_EXPIRED',
        'Webhook signature timestamp is outside the allowed tolerance window'
      );
    }

    const signedPayload = `${t}.${rawBody}`;
    const expectedHex = crypto
      .createHmac('sha256', this.config.paymentWebhookSecret)
      .update(signedPayload)
      .digest('hex');

    const providedBuf = Buffer.from(v1, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Invalid webhook JSON payload');
    }

    if (!payload?.id || !payload?.type || !payload?.data?.order_id) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Webhook payload requires id, type, and data.order_id'
      );
    }

    const now = Date.now();

    return this.appDb.transaction((tx) => {
      const existingEvent = tx
        .prepare(`SELECT id, event_type, order_id, processed_at FROM webhook_events WHERE id = ?`)
        .get(payload.id);

      if (existingEvent) {
        return {
          received: true,
          idempotent: true,
          event_id: existingEvent.id,
          order_id: existingEvent.order_id,
          message: 'Webhook event already processed',
        };
      }

      const order = tx
        .prepare(`SELECT id, total, status, payment_status FROM orders WHERE id = ?`)
        .get(payload.data.order_id);

      if (!order) {
        throw new AppError(
          404,
          'ORDER_NOT_FOUND',
          `Order ${payload.data.order_id} not found`
        );
      }

      let nextPaymentStatus = order.payment_status;

      if (payload.type === 'payment.succeeded') {
        if (
          payload.data.amount !== undefined &&
          Math.abs(Number(payload.data.amount) - Number(order.total)) > 0.01
        ) {
          throw new AppError(
            400,
            'AMOUNT_MISMATCH',
            'Webhook payment amount does not match order total',
            { expected_total: order.total, received_amount: payload.data.amount }
          );
        }
        nextPaymentStatus = 'SUCCEEDED';
        tx.prepare(`UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = ? WHERE id = ?`).run(
          now,
          order.id
        );
        tx.prepare(
          `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'payment.succeeded', 'payment_provider', 'system', ?, ?)`
        ).run(
          order.id,
          JSON.stringify({ webhook_id: payload.id, amount: payload.data.amount ?? order.total }),
          now
        );
      } else if (payload.type === 'payment.failed') {
        if (order.payment_status !== 'SUCCEEDED') {
          nextPaymentStatus = 'FAILED';
          tx.prepare(`UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?`).run(
            now,
            order.id
          );
        }
        tx.prepare(
          `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'payment.failed', 'payment_provider', 'system', ?, ?)`
        ).run(order.id, JSON.stringify({ webhook_id: payload.id }), now);
      }

      tx.prepare(
        `INSERT INTO webhook_events (id, event_type, order_id, payload_json, processed_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(payload.id, payload.type, order.id, rawBody, now);

      return {
        received: true,
        idempotent: false,
        event_id: payload.id,
        order_id: order.id,
        payment_status: nextPaymentStatus,
      };
    });
  }
}
