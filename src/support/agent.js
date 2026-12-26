import { AppError } from '../errors.js';
import { haversineKm } from '../location/store.js';
import { computeOrderEta } from '../realtime/eta.js';

/**
 * Grounded AI Support Agent (M7):
 * Executes real tool calls against DB + LocationStore to inspect order state,
 * timeline events, dispatch offers, live rider location/ETA, and ops delay classification.
 */
export class SupportAgent {
  constructor(appDb, locationStore, config) {
    this.appDb = appDb;
    this.locationStore = locationStore;
    this.config = config;
  }

  toolGetOrder(orderId) {
    const row = this.appDb.db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      assigned_rider_id: row.assigned_rider_id,
      total: row.total,
      surge_multiplier: row.surge_multiplier,
      dispatch_strategy: row.dispatch_strategy,
      created_at: row.created_at,
      accepted_at: row.accepted_at,
      ready_at: row.ready_at,
      assigned_at: row.assigned_at,
      picked_up_at: row.picked_up_at,
      delivered_at: row.delivered_at,
      cancelled_at: row.cancelled_at,
      pickup_location: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff_location: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    };
  }

  toolGetOrderEvents(orderId) {
    const rows = this.appDb.db
      .prepare(
        `SELECT event_type, from_status, to_status, actor_role, metadata_json, created_at
         FROM order_events WHERE order_id = ? ORDER BY id ASC`
      )
      .all(orderId);

    return rows.map((r) => ({
      event_type: r.event_type,
      from_status: r.from_status,
      to_status: r.to_status,
      actor_role: r.actor_role,
      metadata: r.metadata_json ? JSON.parse(r.metadata_json) : null,
      created_at: r.created_at,
    }));
  }

  toolGetDispatchOffers(orderId) {
    const stats = this.appDb.db
      .prepare(
        `SELECT
           COUNT(*) as total_offers,
           SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) as expired_offers,
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_offers,
           SUM(CASE WHEN status = 'ACCEPTED' THEN 1 ELSE 0 END) as accepted_offers
         FROM dispatch_offers WHERE order_id = ?`
      )
      .get(orderId);

    const latestOffer = this.appDb.db
      .prepare(
        `SELECT id, rider_id, status, distance_km, strategy, created_at, expires_at
         FROM dispatch_offers WHERE order_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(orderId);

    return {
      total_offers: stats.total_offers ?? 0,
      expired_offers: stats.expired_offers ?? 0,
      pending_offers: stats.pending_offers ?? 0,
      accepted_offers: stats.accepted_offers ?? 0,
      latest_offer: latestOffer ?? null,
    };
  }

  async toolGetRiderLocationAndEta(order) {
    let riderLat = null;
    let riderLng = null;
    let riderSpeedKmh = null;
    let riderOnline = false;
    let lastSeenAt = null;
    let distanceToPickupKm = null;
    let distanceToDropoffKm = null;

    if (order.assigned_rider_id) {
      const liveLoc = await this.locationStore.getLocation(order.assigned_rider_id);
      const riderDb = this.appDb.db
        .prepare(`SELECT is_online, last_seen_at, lat, lng FROM riders WHERE id = ?`)
        .get(order.assigned_rider_id);

      if (liveLoc) {
        riderLat = liveLoc.lat;
        riderLng = liveLoc.lng;
        riderSpeedKmh = liveLoc.speedKmh ?? null;
        riderOnline = true;
        lastSeenAt = liveLoc.updatedAt;
      } else if (riderDb) {
        riderLat = riderDb.lat;
        riderLng = riderDb.lng;
        riderOnline = riderDb.is_online === 1;
        lastSeenAt = riderDb.last_seen_at;
      }

      if (riderLat != null && riderLng != null) {
        distanceToPickupKm = Number(
          haversineKm(riderLat, riderLng, order.pickup_location.lat, order.pickup_location.lng).toFixed(2)
        );
        distanceToDropoffKm = Number(
          haversineKm(riderLat, riderLng, order.dropoff_location.lat, order.dropoff_location.lng).toFixed(2)
        );
      }
    }

    const eta = computeOrderEta({
      orderStatus: order.status,
      pickupLat: order.pickup_location.lat,
      pickupLng: order.pickup_location.lng,
      dropoffLat: order.dropoff_location.lat,
      dropoffLng: order.dropoff_location.lng,
      riderLat,
      riderLng,
      riderSpeedKmh,
    });

    return {
      assigned_rider_id: order.assigned_rider_id,
      rider_online: riderOnline,
      last_seen_at: lastSeenAt,
      rider_location: riderLat != null && riderLng != null ? { lat: riderLat, lng: riderLng } : null,
      distance_to_pickup_km: distanceToPickupKm,
      distance_to_dropoff_km: distanceToDropoffKm,
      eta_seconds: eta.etaSeconds,
      eta_minutes: eta.etaMinutes,
    };
  }

  toolClassifyDelay(order, offers, riderInfo) {
    const now = Date.now();
    const minSince = (ts) => (ts ? Number(((now - ts) / 60_000).toFixed(1)) : 0);

    if (order.status === 'CANCELLED') {
      return {
        is_delayed: false,
        reason: 'ORDER_CANCELLED',
        delay_minutes: 0,
        ops_severity: 'low',
        summary: 'Order was cancelled and is no longer active.',
      };
    }

    if (order.status === 'DELIVERED') {
      const totalSec = order.delivered_at
        ? Math.max(0, Math.round((order.delivered_at - order.created_at) / 1000))
        : 0;
      const totalMins = Number((totalSec / 60).toFixed(1));
      return {
        is_delayed: totalMins > 45,
        reason: totalMins > 45 ? 'TRANSIT_DELAY' : 'NONE_ON_TRACK',
        delay_minutes: totalMins > 45 ? Number((totalMins - 45).toFixed(1)) : 0,
        ops_severity: totalMins > 45 ? 'medium' : 'low',
        summary: `Completed: total fulfillment time was ${totalMins} min (${totalSec}s). Remaining ETA: 0s.`,
      };
    }

    if (order.status === 'PLACED') {
      const mins = minSince(order.created_at);
      if (order.payment_status !== 'SUCCEEDED') {
        return {
          is_delayed: mins > 2,
          reason: 'PAYMENT_PENDING',
          delay_minutes: mins,
          ops_severity: mins > 5 ? 'high' : 'low',
          summary: `Order is in PLACED status awaiting payment confirmation (payment_status=${order.payment_status}).`,
        };
      }
      return {
        is_delayed: mins > 3,
        reason: mins > 3 ? 'RESTAURANT_CONFIRMATION_DELAY' : 'NONE_ON_TRACK',
        delay_minutes: mins > 3 ? Number((mins - 3).toFixed(1)) : 0,
        ops_severity: mins > 5 ? 'high' : 'low',
        summary: `Payment succeeded; waiting for restaurant confirmation (${mins} min elapsed).`,
      };
    }

    if (order.status === 'ACCEPTED') {
      const prepMins = minSince(order.accepted_at ?? order.created_at);
      const isDelayed = prepMins > 12;
      return {
        is_delayed: isDelayed,
        reason: isDelayed ? 'RESTAURANT_PREP_DELAY' : 'NONE_ON_TRACK',
        delay_minutes: isDelayed ? Number((prepMins - 12).toFixed(1)) : 0,
        ops_severity: prepMins > 20 ? 'high' : isDelayed ? 'medium' : 'low',
        summary: isDelayed
          ? `Restaurant has been preparing this order for ${prepMins} minutes.`
          : `Restaurant accepted the order and is preparing it (${prepMins} min elapsed).`,
      };
    }

    if (order.status === 'READY') {
      const waitMins = minSince(order.ready_at ?? order.created_at);
      if (!order.assigned_rider_id) {
        if (offers.expired_offers > 0) {
          return {
            is_delayed: true,
            reason: 'DISPATCH_OFFER_TIMEOUT',
            delay_minutes: waitMins,
            ops_severity: offers.expired_offers >= 3 ? 'high' : 'medium',
            summary: `Food is READY; ${offers.expired_offers} rider offer(s) timed out and dispatch is offering to the next nearest rider.`,
          };
        }
        return {
          is_delayed: waitMins > 1,
          reason: offers.total_offers === 0 ? 'NO_RIDER_AVAILABLE' : 'NONE_ON_TRACK',
          delay_minutes: waitMins,
          ops_severity: waitMins > 3 ? 'high' : 'medium',
          summary:
            offers.total_offers === 0
              ? `Food is READY; dispatch queue is searching for an available rider in radius (${waitMins} min waiting).`
              : `Food is READY; awaiting rider response on active offer.`,
        };
      }

      if (!riderInfo.rider_online) {
        return {
          is_delayed: true,
          reason: 'RIDER_OFFLINE',
          delay_minutes: waitMins,
          ops_severity: 'high',
          summary: `Assigned rider ${order.assigned_rider_id} has gone silent (>60s without location ping).`,
        };
      }

      const sinceAssignedMins = minSince(order.assigned_at);
      if (sinceAssignedMins > 8) {
        return {
          is_delayed: true,
          reason: 'RIDER_PICKUP_DELAY',
          delay_minutes: Number((sinceAssignedMins - 8).toFixed(1)),
          ops_severity: 'medium',
          summary: `Assigned rider ${order.assigned_rider_id} is ${riderInfo.distance_to_pickup_km ?? 'unknown'} km from restaurant (${sinceAssignedMins} min since assignment).`,
        };
      }

      return {
        is_delayed: offers.expired_offers > 0,
        reason: offers.expired_offers > 0 ? 'DISPATCH_OFFER_TIMEOUT' : 'NONE_ON_TRACK',
        delay_minutes: offers.expired_offers > 0 ? waitMins : 0,
        ops_severity: 'low',
        summary: `Rider ${order.assigned_rider_id} is heading to the restaurant for pickup.`,
      };
    }

    // PICKED_UP
    const transitMins = minSince(order.picked_up_at);
    if (!riderInfo.rider_online) {
      return {
        is_delayed: true,
        reason: 'RIDER_OFFLINE',
        delay_minutes: transitMins,
        ops_severity: 'high',
        summary: `Order is PICKED_UP, but assigned rider ${order.assigned_rider_id} stopped sending location pings (>60s offline).`,
      };
    }
    const isTransitSlow = transitMins > 20;
    return {
      is_delayed: isTransitSlow,
      reason: isTransitSlow ? 'TRANSIT_DELAY' : 'NONE_ON_TRACK',
      delay_minutes: isTransitSlow ? Number((transitMins - 20).toFixed(1)) : 0,
      ops_severity: transitMins > 30 ? 'high' : isTransitSlow ? 'medium' : 'low',
      summary: `Rider ${order.assigned_rider_id} picked up the order and is ${riderInfo.distance_to_dropoff_km ?? 'unknown'} km away (ETA ~${riderInfo.eta_minutes} min).`,
    };
  }

  buildGroundedAnswer(question, order, riderInfo, delay, offers) {
    const q = question.toLowerCase();
    const parts = [`Order ${order.id} is currently ${order.status}.`];

    if (order.status === 'PLACED') {
      parts.push(
        order.payment_status === 'SUCCEEDED'
          ? 'Payment has succeeded and we are waiting for the restaurant to accept your order.'
          : `Payment status is ${order.payment_status}; the restaurant can accept once payment succeeds.`
      );
    } else if (order.status === 'ACCEPTED') {
      parts.push(
        `The restaurant is preparing your food. Estimated delivery ETA is ${riderInfo.eta_minutes} minutes.`
      );
    } else if (order.status === 'READY') {
      if (order.assigned_rider_id) {
        const distPart =
          riderInfo.distance_to_pickup_km != null
            ? ` (${riderInfo.distance_to_pickup_km} km from the restaurant)`
            : '';
        parts.push(
          `Food is ready and rider ${order.assigned_rider_id} is assigned${distPart}. Estimated ETA is ${riderInfo.eta_minutes} minutes.`
        );
      } else {
        parts.push(
          `Food is ready at the restaurant and dispatch is assigning a rider (${offers.pending_offers} pending offer(s), ${offers.expired_offers} expired offer(s)). Estimated ETA is ${riderInfo.eta_minutes} minutes.`
        );
      }
    } else if (order.status === 'PICKED_UP') {
      const distPart =
        riderInfo.distance_to_dropoff_km != null
          ? ` and is ${riderInfo.distance_to_dropoff_km} km away`
          : '';
      parts.push(
        `Rider ${order.assigned_rider_id} has picked up your order${distPart}. Estimated arrival in ${riderInfo.eta_minutes} minutes.`
      );
    } else if (order.status === 'DELIVERED') {
      parts.push('Your order has been delivered.');
    } else if (order.status === 'CANCELLED') {
      parts.push('This order was cancelled.');
    }

    if (q.includes('late') || q.includes('delay') || q.includes('why') || delay.is_delayed) {
      parts.push(`Delay assessment (${delay.reason}): ${delay.summary}`);
    }

    return parts.join(' ');
  }

  getToolDeclarations() {
    return [
      {
        name: 'get_order',
        description: 'Fetch current status, payment_status, timestamps, and rider assignment for an order.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_order_events',
        description: 'Fetch chronological audit events for an order.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_dispatch_offers',
        description: 'Fetch dispatch offer counts (expired, pending, accepted) and latest offer.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_rider_location_and_eta',
        description: 'Fetch assigned rider live GPS location, online status, distance, and ETA.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'classify_delay',
        description: 'Classify operational delay reason and severity from order state, offers, and rider telemetry.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
    ];
  }

  async runGeminiToolLoop(orderId, question) {
    const key = this.config.geminiApiKey;
    if (!key) return null;

    const endpoints = key.startsWith('AQ.')
      ? [
          `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`,
        ]
      : [
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`,
        ];

    const callEndpoint = async (body) => {
      let lastErr = 'Gemini API unavailable';
      for (const url of endpoints) {
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(6000),
          });
          if (resp.ok) return { ok: true, data: await resp.json() };
          lastErr = `HTTP ${resp.status}`;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      return { ok: false, error: lastErr };
    };

    const contents = [
      {
        role: 'user',
        parts: [
          {
            text:
              `You are Tomato Live support assistant. Always inspect the live order data via tool calls before answering. ` +
              `Never invent an order status, ETA, or rider ID. Keep your answer concise (2-3 sentences) and cite exact verified facts.\n\n` +
              `Order ID: ${orderId}\nCustomer Question: ${question}`,
          },
        ],
      },
    ];

    const executedCalls = [];
    const order = this.toolGetOrder(orderId);
    if (!order) return null;

    const executeTool = async (name) => {
      if (name === 'get_order') return this.toolGetOrder(orderId);
      if (name === 'get_order_events') return this.toolGetOrderEvents(orderId);
      if (name === 'get_dispatch_offers') return this.toolGetDispatchOffers(orderId);
      if (name === 'get_rider_location_and_eta') return this.toolGetRiderLocationAndEta(order);
      if (name === 'classify_delay') {
        const offers = this.toolGetDispatchOffers(orderId);
        const riderInfo = await this.toolGetRiderLocationAndEta(order);
        return this.toolClassifyDelay(order, offers, riderInfo);
      }
      return { error: `Unknown tool: ${name}` };
    };

    for (let turn = 0; turn < 3; turn++) {
      const res = await callEndpoint({
        contents,
        tools: [{ functionDeclarations: this.getToolDeclarations() }],
      });
      if (!res.ok) {
        return { ok: false, error: res.error };
      }

      const candidateContent = res.data?.candidates?.[0]?.content;
      const parts = candidateContent?.parts || [];
      const fnCalls = parts.filter((p) => p.functionCall);

      if (fnCalls.length > 0) {
        contents.push({ role: 'model', parts });
        const responseParts = [];
        for (const p of fnCalls) {
          const toolName = p.functionCall.name;
          const result = await executeTool(toolName);
          executedCalls.push({
            tool: toolName,
            arguments: { order_id: orderId },
            result,
          });
          responseParts.push({
            functionResponse: {
              name: toolName,
              response: { result },
            },
          });
        }
        contents.push({ role: 'user', parts: responseParts });
        continue;
      }

      const text = parts
        .map((p) => p.text || '')
        .join('')
        .trim();
      if (text) {
        const verifiedText = text.toUpperCase().includes(order.status)
          ? text
          : `${text} (Verified status: ${order.status})`;
        return { ok: true, answer: verifiedText, executedCalls };
      }
      break;
    }

    return { ok: false, error: 'Gemini did not return a text response' };
  }

  async ask({ orderId, question, authUser }) {
    const order = this.toolGetOrder(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    if (authUser.role !== 'admin') {
      const allowed =
        (authUser.role === 'customer' && order.customer_id === authUser.sub) ||
        (authUser.role === 'restaurant' && order.restaurant_id === authUser.sub) ||
        (authUser.role === 'rider' && order.assigned_rider_id === authUser.sub);
      if (!allowed) {
        throw new AppError(403, 'FORBIDDEN', 'You are not authorized to query support for this order');
      }
    }

    const events = this.toolGetOrderEvents(orderId);
    const offers = this.toolGetDispatchOffers(orderId);
    const riderInfo = await this.toolGetRiderLocationAndEta(order);
    const delayClassification = this.toolClassifyDelay(order, offers, riderInfo);

    const baseToolCalls = [
      { tool: 'get_order', arguments: { order_id: orderId }, result: order },
      { tool: 'get_order_events', arguments: { order_id: orderId }, result: events },
      { tool: 'get_dispatch_offers', arguments: { order_id: orderId }, result: offers },
      { tool: 'get_rider_location_and_eta', arguments: { order_id: orderId }, result: riderInfo },
      { tool: 'classify_delay', arguments: { order_id: orderId }, result: delayClassification },
    ];

    const fallbackAnswer = this.buildGroundedAnswer(
      question,
      order,
      riderInfo,
      delayClassification,
      offers
    );

    let answer = fallbackAnswer;
    let aiProvider = 'grounded-tool-engine';
    let geminiNote = null;
    let toolCalls = baseToolCalls;

    if (this.config.geminiApiKey) {
      const geminiRes = await this.runGeminiToolLoop(orderId, question);
      if (geminiRes?.ok) {
        answer = geminiRes.answer;
        aiProvider = 'gemini-function-calling';
        if (geminiRes.executedCalls.length > 0) {
          toolCalls = geminiRes.executedCalls;
        }
      } else if (geminiRes?.error) {
        geminiNote = `Gemini fallback (${geminiRes.error})`;
      }
    }

    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      answer,
      ai_provider: aiProvider,
      ...(geminiNote ? { gemini_note: geminiNote } : {}),
      eta_seconds: riderInfo.eta_seconds,
      eta_minutes: riderInfo.eta_minutes,
      delay_classification: delayClassification,
      tool_calls: toolCalls,
      grounded: true,
    };
  }
}
