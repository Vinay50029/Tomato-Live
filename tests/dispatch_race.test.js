import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhook(body) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function createPaidReadyOrder(
  baseUrl,
  customerToken,
  restaurantId,
  restaurantToken,
  dropoff,
  key
) {
  const createRes = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${customerToken}`,
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      restaurant_id: restaurantId,
      items: [{ name: 'Combo Meal', quantity: 1, price: 250 }],
      delivery_location: dropoff,
    }),
  });
  assert.equal(createRes.status, 201);
  const order = await createRes.json();

  const whBody = JSON.stringify({
    id: `evt_${key}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  const whRes = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whBody) },
    body: whBody,
  });
  assert.equal(whRes.status, 200);

  const accRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
    body: JSON.stringify({ status: 'ACCEPTED' }),
  });
  assert.equal(accRes.status, 200);

  const readyRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.equal(readyRes.status, 200);

  return order.id;
}

describe('G1 Dispatch Race, Timeout Rollover, Offline Detection & Live SSE Tracking', () => {
  it('prevents double assignment and respects rider capacity under parallel dispatch races', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      offerTimeoutMs: 5000,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 5,
          restaurants: 2,
          customers: 4,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      assert.equal(evalRes.status, 201);
      const actors = await evalRes.json();
      assert.equal(actors.riders.length, 5);
      assert.equal(actors.riders[0].capacity, 2);

      const orderIds = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          createPaidReadyOrder(
            baseUrl,
            actors.customers[idx % actors.customers.length].token,
            actors.restaurants[idx % actors.restaurants.length].id,
            actors.restaurants[idx % actors.restaurants.length].token,
            { lat: 12.98 + idx * 0.001, lng: 77.6 + idx * 0.001 },
            `race_ord_${idx}`
          )
        )
      );

      await sleep(250);

      const riderAssignedMap = new Map();
      const orderAssignedRider = new Map();

      for (const rider of actors.riders) {
        const offRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        assert.equal(offRes.status, 200);
        const { offers } = await offRes.json();

        for (const off of offers) {
          const [a1, a2] = await Promise.all([
            fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
            }),
            fetch(`${baseUrl}/api/riders/${rider.id}/offers/${off.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
            }),
          ]);
          const statuses = [a1.status, a2.status].sort();
          assert.deepEqual(statuses, [200, 409]);

          const set = riderAssignedMap.get(rider.id) ?? new Set();
          set.add(off.order_id);
          riderAssignedMap.set(rider.id, set);

          assert.equal(orderAssignedRider.has(off.order_id), false, 'Order assigned twice!');
          orderAssignedRider.set(off.order_id, rider.id);
        }
      }

      for (const [rid, ordersSet] of riderAssignedMap.entries()) {
        assert.ok(ordersSet.size <= 2, `Rider ${rid} exceeded capacity 2`);
      }
      assert.ok(orderAssignedRider.size >= 5, 'Expected parallel dispatch to assign orders');
      for (const oid of orderIds) {
        const row = ctx.appDb.db
          .prepare(`SELECT assigned_rider_id FROM orders WHERE id = ?`)
          .get(oid);
        if (row.assigned_rider_id) {
          assert.equal(orderAssignedRider.get(oid), row.assigned_rider_id);
        }
      }
    } finally {
      await ctx.close();
    }
  });

  it('rejects late accept after offer timeout and rolls over to next nearest rider', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      offerTimeoutMs: 600,
      dispatchPollIntervalMs: 100,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      const actors = await evalRes.json();

      const rest = actors.restaurants[0];
      const [r1, r2] = actors.riders;

      await fetch(`${baseUrl}/api/riders/${r1.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r1.token}` },
        body: JSON.stringify({ lat: rest.lat, lng: rest.lng }),
      });
      await fetch(`${baseUrl}/api/riders/${r2.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r2.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.01, lng: rest.lng + 0.01 }),
      });

      const orderId = await createPaidReadyOrder(
        baseUrl,
        actors.customers[0].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.02, lng: rest.lng + 0.02 },
        'timeout_rollover_1'
      );

      await sleep(150);

      const r1OffersRes = await fetch(`${baseUrl}/api/riders/${r1.id}/offers`, {
        headers: { Authorization: `Bearer ${r1.token}` },
      });
      const r1Offers = (await r1OffersRes.json()).offers;
      assert.equal(r1Offers.length, 1);
      assert.equal(r1Offers[0].order_id, orderId);

      await sleep(550);

      const lateAccept = await fetch(
        `${baseUrl}/api/riders/${r1.id}/offers/${r1Offers[0].offer_id}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${r1.token}` },
        }
      );
      assert.equal(lateAccept.status, 409);
      const lateErr = await lateAccept.json();
      assert.equal(lateErr.error.code, 'OFFER_EXPIRED');

      await sleep(100);

      const r2OffersRes = await fetch(`${baseUrl}/api/riders/${r2.id}/offers`, {
        headers: { Authorization: `Bearer ${r2.token}` },
      });
      const r2Offers = (await r2OffersRes.json()).offers;
      assert.equal(r2Offers.length, 1);
      assert.equal(r2Offers[0].order_id, orderId);

      const r2Accept = await fetch(
        `${baseUrl}/api/riders/${r2.id}/offers/${r2Offers[0].offer_id}/accept`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${r2.token}` },
        }
      );
      assert.equal(r2Accept.status, 200);
    } finally {
      await ctx.close();
    }
  });

  it('detects offline silent riders (M3) and streams SSE tracking & ETA (M5)', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      riderOfflineTtlMs: 350,
      offerTimeoutMs: 5000,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      const actors = await evalRes.json();

      const rest = actors.restaurants[0];
      const cust = actors.customers[0];
      const [silentRider, activeRider] = actors.riders;

      await sleep(450);
      await ctx.dispatchWorker.sweepOfflineRiders();

      await fetch(`${baseUrl}/api/riders/${activeRider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeRider.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.02, lng: rest.lng + 0.02, speed_kmh: 30 }),
      });

      assert.equal(await ctx.locationStore.countOnlineRiders(), 1);

      const order1Id = await createPaidReadyOrder(
        baseUrl,
        cust.token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.03, lng: rest.lng + 0.03 },
        'sse_batch_1'
      );

      const abortCtrl = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/orders/${order1Id}/track`, {
        headers: { Authorization: `Bearer ${cust.token}` },
        signal: abortCtrl.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      const events = [];

      const readPromise = (async () => {
        let buf = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              events.push(JSON.parse(dataLine.slice(6)));
            }
          }
        }
      })().catch(() => {});

      await sleep(150);

      const silentOffers = await (
        await fetch(`${baseUrl}/api/riders/${silentRider.id}/offers`, {
          headers: { Authorization: `Bearer ${silentRider.token}` },
        })
      ).json();
      assert.equal(silentOffers.offers.length, 0);

      const activeOffers = await (
        await fetch(`${baseUrl}/api/riders/${activeRider.id}/offers`, {
          headers: { Authorization: `Bearer ${activeRider.token}` },
        })
      ).json();
      assert.equal(activeOffers.offers.length, 1);

      await fetch(
        `${baseUrl}/api/riders/${activeRider.id}/offers/${activeOffers.offers[0].offer_id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${activeRider.token}` } }
      );

      await fetch(`${baseUrl}/api/orders/${order1Id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeRider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });

      await fetch(`${baseUrl}/api/riders/${activeRider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeRider.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.015, lng: rest.lng + 0.015, speed_kmh: 30 }),
      });
      await fetch(`${baseUrl}/api/riders/${activeRider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeRider.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.028, lng: rest.lng + 0.028, speed_kmh: 30 }),
      });

      await sleep(150);
      abortCtrl.abort();
      await readPromise;

      assert.ok(events.some((e) => e.type === 'order.snapshot'));
      assert.ok(events.some((e) => e.type === 'rider.assigned'));
      const locEvents = events.filter((e) => e.type === 'rider.location');
      assert.ok(locEvents.length >= 2);
      assert.ok(locEvents[locEvents.length - 1].eta_seconds < locEvents[0].eta_seconds);
    } finally {
      await ctx.close();
    }
  });

  it('batches 2 compatible orders onto 1 rider (capacity=2) and blocks 3rd order overflow', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      offerTimeoutMs: 5000,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 1,
          restaurants: 1,
          customers: 2,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      const actors = await evalRes.json();
      const rest = actors.restaurants[0];
      const rider = actors.riders[0];

      await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: rest.lat, lng: rest.lng }),
      });

      const o1 = await createPaidReadyOrder(
        baseUrl,
        actors.customers[0].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.01, lng: rest.lng + 0.01 },
        'batch_1'
      );
      await sleep(100);
      const offers1 = (
        await (
          await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          })
        ).json()
      ).offers;
      assert.equal(offers1.length, 1);

      const acc1 = await fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${offers1[0].offer_id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${rider.token}` } }
      );
      assert.equal(acc1.status, 200);

      const o2 = await createPaidReadyOrder(
        baseUrl,
        actors.customers[1].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.012, lng: rest.lng + 0.012 },
        'batch_2'
      );
      await sleep(100);
      const offers2 = (
        await (
          await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          })
        ).json()
      ).offers;
      assert.equal(offers2.length, 1);
      assert.equal(offers2[0].order_id, o2);
      assert.equal(offers2[0].strategy, 'ROUTE_BATCH');

      const acc2 = await fetch(
        `${baseUrl}/api/riders/${rider.id}/offers/${offers2[0].offer_id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${rider.token}` } }
      );
      assert.equal(acc2.status, 200);
      const acc2Body = await acc2.json();
      assert.equal(acc2Body.rider_active_orders, 2);
      assert.equal(acc2Body.rider_capacity, 2);

      const o3 = await createPaidReadyOrder(
        baseUrl,
        actors.customers[0].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.013, lng: rest.lng + 0.013 },
        'batch_3'
      );
      await sleep(150);
      const offers3 = (
        await (
          await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          })
        ).json()
      ).offers;
      assert.equal(offers3.length, 0);

      await fetch(`${baseUrl}/api/orders/${o1}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      await fetch(`${baseUrl}/api/orders/${o1}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      await sleep(1200);
      const offers3After = (
        await (
          await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          })
        ).json()
      ).offers;
      assert.equal(offers3After.length, 1);
      assert.equal(offers3After[0].order_id, o3);
    } finally {
      await ctx.close();
    }
  });

  it('cascades offer timeouts across all riders (multi-radius) and starts fresh offer on next order after delivery', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      offerTimeoutMs: 350,
      dispatchPollIntervalMs: 80,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 3,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      const actors = await evalRes.json();
      const rest = actors.restaurants[0];
      const [r1, r2, r3] = actors.riders;

      // r1 at 0 km, r2 at ~1.1 km, r3 at ~4.4 km (outside initial 3 km radius!)
      await fetch(`${baseUrl}/api/riders/${r1.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r1.token}` },
        body: JSON.stringify({ lat: rest.lat, lng: rest.lng }),
      });
      await fetch(`${baseUrl}/api/riders/${r2.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r2.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.01, lng: rest.lng }),
      });
      await fetch(`${baseUrl}/api/riders/${r3.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r3.token}` },
        body: JSON.stringify({ lat: rest.lat + 0.04, lng: rest.lng }),
      });

      const order1 = await createPaidReadyOrder(
        baseUrl,
        actors.customers[0].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.02, lng: rest.lng + 0.02 },
        'cascade_1'
      );

      // Round 1: r1 receives offer (attempt 1)
      await sleep(120);
      const o1r1 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r1.id}/offers`, {
            headers: { Authorization: `Bearer ${r1.token}` },
          })
        ).json()
      ).offers;
      assert.equal(o1r1.length, 1);
      assert.equal(o1r1[0].attempt_number, 1);

      // Wait for r1 timeout -> Round 2: r2 receives offer (attempt 2)
      await sleep(420);
      const o1r2 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r2.id}/offers`, {
            headers: { Authorization: `Bearer ${r2.token}` },
          })
        ).json()
      ).offers;
      assert.equal(o1r2.length, 1);
      assert.equal(o1r2[0].attempt_number, 2);

      // Wait for r2 timeout -> Round 3: r3 (beyond 3km radius) receives offer (attempt 3)
      await sleep(420);
      const o1r3 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r3.id}/offers`, {
            headers: { Authorization: `Bearer ${r3.token}` },
          })
        ).json()
      ).offers;
      assert.equal(o1r3.length, 1);
      assert.equal(o1r3[0].attempt_number, 3);

      // Wait for r3 timeout -> Round 2 restarts at nearest rider r1 (attempt 4), then moves to r2 (attempt 5) instead of looping on r1!
      await sleep(420);
      const round2r1 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r1.id}/offers`, {
            headers: { Authorization: `Bearer ${r1.token}` },
          })
        ).json()
      ).offers;
      assert.equal(round2r1.length, 1);
      assert.equal(round2r1[0].attempt_number, 4);

      await sleep(420);
      const round2r2 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r2.id}/offers`, {
            headers: { Authorization: `Bearer ${r2.token}` },
          })
        ).json()
      ).offers;
      assert.equal(round2r2.length, 1);
      assert.equal(round2r2[0].attempt_number, 5);

      // r2 accepts, picks up, and delivers order 1
      const accRes = await fetch(
        `${baseUrl}/api/riders/${r2.id}/offers/${round2r2[0].offer_id}/accept`,
        { method: 'POST', headers: { Authorization: `Bearer ${r2.token}` } }
      );
      assert.equal(accRes.status, 200);
      await fetch(`${baseUrl}/api/orders/${order1}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r2.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      await fetch(`${baseUrl}/api/orders/${order1}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r2.token}` },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });

      // Now place Order 2 -> fresh offer with attempt 1 must start immediately for nearest rider (r1)!
      const order2 = await createPaidReadyOrder(
        baseUrl,
        actors.customers[0].token,
        rest.id,
        rest.token,
        { lat: rest.lat + 0.02, lng: rest.lng + 0.02 },
        'cascade_2'
      );
      await sleep(120);
      const o2r1 = (
        await (
          await fetch(`${baseUrl}/api/riders/${r1.id}/offers`, {
            headers: { Authorization: `Bearer ${r1.token}` },
          })
        ).json()
      ).offers;
      assert.equal(o2r1.length, 1);
      assert.equal(o2r1[0].order_id, order2);
      assert.equal(o2r1[0].attempt_number, 1);
      assert.ok(o2r1[0].expires_at > Date.now());
    } finally {
      await ctx.close();
    }
  });

  it('isolates shared demo fleet from eval/actors test pool and syncs multi-tab shared state', async () => {
    const ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
      offerTimeoutMs: 5000,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Tab 1 & Tab 2 join shared city fleet -> get exact same riders & restaurants
      const t1 = await (await fetch(`${baseUrl}/api/eval/shared-fleet`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      const t2 = await (await fetch(`${baseUrl}/api/eval/shared-fleet`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      assert.deepEqual(
        t1.riders.map((r) => r.id),
        t2.riders.map((r) => r.id)
      );

      // Automated test calls /api/eval/actors at the exact same location
      const evalRes = await (
        await fetch(`${baseUrl}/api/eval/actors`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            riders: 1,
            restaurants: 1,
            customers: 1,
            near: { lat: 12.9725, lng: 77.5965 },
            rider_capacity: 2,
          }),
        })
      ).json();

      // Eval order MUST go ONLY to eval rider, never stolen by demo_rid_*
      const evalOrderId = await createPaidReadyOrder(
        baseUrl,
        evalRes.customers[0].token,
        evalRes.restaurants[0].id,
        evalRes.restaurants[0].token,
        { lat: 12.98, lng: 77.6 },
        'pool_iso_1'
      );
      await sleep(120);

      const evalOffers = (
        await (
          await fetch(`${baseUrl}/api/riders/${evalRes.riders[0].id}/offers`, {
            headers: { Authorization: `Bearer ${evalRes.riders[0].token}` },
          })
        ).json()
      ).offers;
      assert.equal(evalOffers.length, 1);
      assert.equal(evalOffers[0].order_id, evalOrderId);

      // Shared demo order goes ONLY to demo_rid_*, visible in /api/eval/shared-fleet/state across all tabs
      const demoOrderId = await createPaidReadyOrder(
        baseUrl,
        t1.customers[0].token,
        t1.restaurants[0].id,
        t1.restaurants[0].token,
        { lat: 12.978, lng: 77.605 },
        'pool_demo_1'
      );
      await sleep(120);

      const sharedState = await (await fetch(`${baseUrl}/api/eval/shared-fleet/state`)).json();
      const allDemoOffers = Object.values(sharedState.offers_by_rider).flat();
      assert.equal(allDemoOffers.length, 1);
      assert.equal(allDemoOffers[0].order_id, demoOrderId);
    } finally {
      await ctx.close();
    }
  });
});
