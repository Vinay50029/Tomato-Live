import crypto from 'node:crypto';
import { AppError } from '../errors.js';
import { computeOrderEta } from '../realtime/eta.js';
import { validateOrderTransition } from './stateMachine.js';

export function serializeOrderRow(row, riderLocation = null) {
  const eta = computeOrderEta({
    orderStatus: row.status,
    pickupLat: row.pickup_lat,
    pickupLng: row.pickup_lng,
    dropoffLat: row.dropoff_lat,
    dropoffLng: row.dropoff_lng,
    riderLat: riderLocation?.lat ?? null,
    riderLng: riderLocation?.lng ?? null,
    riderSpeedKmh: riderLocation?.speed_kmh ?? null,
  });

  let items = [];
  try {
    items = JSON.parse(row.items_json);
  } catch {
    items = [];
  }

  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: row.total,
    items,
    pickup_location: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff_location: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    rider_location: riderLocation,
    eta_seconds: eta.etaSeconds,
    eta_minutes: eta.etaMinutes,
    distance_km: eta.distanceKm,
    surge_multiplier: row.surge_multiplier,
    batch_group_id: row.batch_group_id,
    dispatch_strategy: row.dispatch_strategy,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
  };
}

export class OrderService {
  constructor(appDb, locationStore, dispatchQueue, realtimeHub) {
    this.appDb = appDb;
    this.locationStore = locationStore;
    this.dispatchQueue = dispatchQueue;
    this.realtimeHub = realtimeHub;
  }

  createOrder(input, authUser, idempotencyKey) {
    const customerId =
      authUser.role === 'admin' && input.customer_id ? input.customer_id : authUser.sub;

    const normalizedItems = (input.items ?? []).map((item) => ({
      name: item.name ?? item.item_id ?? 'Item',
      quantity: item.quantity ?? item.qty ?? 1,
      price: item.price ?? 0,
    }));

    const computedSum = normalizedItems.reduce((sum, it) => sum + it.price * it.quantity, 0);
    const total =
      input.total !== undefined ? Number(input.total) : Number(computedSum.toFixed(2));

    if (!Number.isFinite(total) || total <= 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Order total must be a positive number (provide positive item prices or total)'
      );
    }

    const dropoffInput = input.delivery_location ?? input.dropoff_location ?? input.dropoff;
    if (dropoffInput) {
      if (
        !Number.isFinite(dropoffInput.lat) ||
        !Number.isFinite(dropoffInput.lng) ||
        dropoffInput.lat < -90 ||
        dropoffInput.lat > 90 ||
        dropoffInput.lng < -180 ||
        dropoffInput.lng > 180
      ) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid delivery coordinates');
      }
    }

    const canonicalRequest = JSON.stringify({
      customer_id: customerId,
      restaurant_id: input.restaurant_id,
      items: normalizedItems,
      total,
      dropoff: dropoffInput ?? null,
    });
    const requestHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');

    return this.appDb.transaction((tx) => {
      if (idempotencyKey) {
        const scope = `create_order:${customerId}`;
        const existing = tx
          .prepare(
            `SELECT request_hash, response_status, response_body
             FROM idempotency_keys WHERE scope = ? AND key = ?`
          )
          .get(scope, idempotencyKey);

        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key was already used with a different request payload'
            );
          }
          return {
            order: JSON.parse(existing.response_body),
            replayed: true,
            statusCode: existing.response_status,
          };
        }
      }

      const restaurant = tx
        .prepare(`SELECT id, lat, lng FROM restaurants WHERE id = ?`)
        .get(input.restaurant_id);

      if (!restaurant) {
        throw new AppError(
          404,
          'RESTAURANT_NOT_FOUND',
          `Restaurant ${input.restaurant_id} not found`
        );
      }

      const customer = tx.prepare(`SELECT id FROM users WHERE id = ?`).get(customerId);
      if (!customer) {
        throw new AppError(404, 'CUSTOMER_NOT_FOUND', `Customer ${customerId} not found`);
      }

      const dropoffLat = dropoffInput
        ? dropoffInput.lat
        : Number((restaurant.lat + 0.012).toFixed(6));
      const dropoffLng = dropoffInput
        ? dropoffInput.lng
        : Number((restaurant.lng + 0.012).toFixed(6));

      const now = Date.now();
      const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

      tx.prepare(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, assigned_rider_id, status, payment_status,
          total, items_json, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
          surge_multiplier, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, 1.0, ?, ?)`
      ).run(
        orderId,
        customerId,
        restaurant.id,
        total,
        JSON.stringify(normalizedItems),
        restaurant.lat,
        restaurant.lng,
        dropoffLat,
        dropoffLng,
        now,
        now
      );

      tx.prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, metadata_json, created_at)
         VALUES (?, 'order.placed', ?, ?, NULL, 'PLACED', ?, ?)`
      ).run(orderId, customerId, authUser.role, JSON.stringify({ total }), now);

      const createdRow = tx.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
      const serialized = serializeOrderRow(createdRow, null);

      if (idempotencyKey) {
        tx.prepare(
          `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
           VALUES (?, ?, ?, 201, ?, ?)`
        ).run(
          `create_order:${customerId}`,
          idempotencyKey,
          requestHash,
          JSON.stringify(serialized),
          now
        );
      }

      return { order: serialized, replayed: false, statusCode: 201 };
    });
  }

  async getOrder(orderId, authUser) {
    const row = this.appDb.db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!row) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    this.assertCanViewOrder(row, authUser);

    const riderLoc = await this.getAssignedRiderLocation(row.assigned_rider_id);
    const offerHistory = this.appDb.db
      .prepare(
        `SELECT id as offer_id, rider_id, status, attempt_number, distance_km, strategy, created_at, expires_at
         FROM dispatch_offers WHERE order_id = ? ORDER BY attempt_number ASC`
      )
      .all(orderId);
    return {
      ...serializeOrderRow(row, riderLoc),
      dispatch_history: offerHistory,
    };
  }

  assertCanViewOrder(row, authUser) {
    if (authUser.role === 'admin') return;
    if (authUser.role === 'customer' && row.customer_id === authUser.sub) return;
    if (authUser.role === 'restaurant' && row.restaurant_id === authUser.sub) return;
    if (authUser.role === 'rider') {
      if (row.assigned_rider_id === authUser.sub) return;
      const offer = this.appDb.db
        .prepare(`SELECT id FROM dispatch_offers WHERE order_id = ? AND rider_id = ? LIMIT 1`)
        .get(row.id, authUser.sub);
      if (offer) return;
    }
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  async getAssignedRiderLocation(riderId) {
    if (!riderId) return null;
    const live = await this.locationStore.getLocation(riderId);
    if (live) {
      return {
        lat: live.lat,
        lng: live.lng,
        speed_kmh: live.speedKmh ?? null,
        updated_at: live.updatedAt,
      };
    }
    const row = this.appDb.db
      .prepare(`SELECT lat, lng, last_seen_at FROM riders WHERE id = ?`)
      .get(riderId);
    if (row && row.lat != null && row.lng != null) {
      return { lat: row.lat, lng: row.lng, updated_at: row.last_seen_at ?? Date.now() };
    }
    return null;
  }

  async transitionStatus(orderId, toStatus, authUser) {
    const now = Date.now();

    const updatedRow = this.appDb.transaction((tx) => {
      const row = tx.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
      if (!row) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      validateOrderTransition({
        fromStatus: row.status,
        toStatus,
        paymentStatus: row.payment_status,
        actorRole: authUser.role,
        actorId: authUser.sub,
        customerId: row.customer_id,
        restaurantId: row.restaurant_id,
        assignedRiderId: row.assigned_rider_id,
      });

      const tsColumn = {
        PLACED: null,
        ACCEPTED: 'accepted_at',
        READY: 'ready_at',
        PICKED_UP: 'picked_up_at',
        DELIVERED: 'delivered_at',
        CANCELLED: 'cancelled_at',
      }[toStatus];

      if (tsColumn) {
        tx.prepare(`UPDATE orders SET status = ?, ${tsColumn} = ?, updated_at = ? WHERE id = ?`).run(
          toStatus,
          now,
          now,
          orderId
        );
      } else {
        tx.prepare(`UPDATE orders SET status = ?, updated_at = ? WHERE id = ?`).run(
          toStatus,
          now,
          orderId
        );
      }

      if (toStatus === 'DELIVERED' && row.assigned_rider_id) {
        tx.prepare(
          `UPDATE riders SET active_orders_count = MAX(0, active_orders_count - 1) WHERE id = ?`
        ).run(row.assigned_rider_id);
      }

      if (toStatus === 'CANCELLED') {
        tx.prepare(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'`
        ).run(now, orderId);
        tx.prepare(
          `UPDATE dispatch_queue SET status = 'DONE', updated_at = ? WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING')`
        ).run(now, orderId);
        if (row.assigned_rider_id) {
          tx.prepare(
            `UPDATE riders SET active_orders_count = MAX(0, active_orders_count - 1) WHERE id = ?`
          ).run(row.assigned_rider_id);
        }
      }

      tx.prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, created_at)
         VALUES (?, 'order.status_changed', ?, ?, ?, ?, ?)`
      ).run(orderId, authUser.sub, authUser.role, row.status, toStatus, now);

      return tx.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    });

    // Enqueue async dispatch outside HTTP transaction when food is READY
    if (toStatus === 'READY') {
      this.dispatchQueue.enqueue(orderId, { priority: 1 });
    }

    const riderLoc = await this.getAssignedRiderLocation(updatedRow.assigned_rider_id);
    const serialized = serializeOrderRow(updatedRow, riderLoc);

    this.realtimeHub.publish(orderId, {
      type: toStatus === 'CANCELLED' ? 'order.cancelled' : 'order.status',
      order_id: orderId,
      status: updatedRow.status,
      assigned_rider_id: updatedRow.assigned_rider_id,
      rider_location: riderLoc,
      eta_seconds: serialized.eta_seconds,
      eta_minutes: serialized.eta_minutes,
      distance_km: serialized.distance_km,
      timestamp: now,
    });

    return serialized;
  }
}
