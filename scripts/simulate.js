import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildApp } from '../src/app.js';

function parseArg(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const ORDERS_COUNT = Number(parseArg('orders', '200'));
const RIDERS_COUNT = Number(parseArg('riders', '100'));
const RESTAURANTS_COUNT = Number(parseArg('restaurants', '15'));
const CUSTOMERS_COUNT = Number(parseArg('customers', '100'));
const TARGET_URL = parseArg('url', '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function signWebhook(body) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function main() {
  let ctx = null;
  let baseUrl = TARGET_URL;

  if (!baseUrl) {
    ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      paymentWebhookSecret: WEBHOOK_SECRET,
      enableEvalHooks: true,
      rateLimitEnabled: true,
      rateLimitMaxRequests: 2000,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  console.log(
    `[SIM] Starting Tomato Live simulation: ${ORDERS_COUNT} orders, ${RIDERS_COUNT} moving riders against ${baseUrl}`
  );
  const startTime = Date.now();

  try {
    const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: RIDERS_COUNT,
        restaurants: RESTAURANTS_COUNT,
        customers: CUSTOMERS_COUNT,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    assert.equal(evalRes.status, 201);
    const actors = await evalRes.json();

    const assignedOrdersByOrderId = new Map();
    const readyAtByOrderId = new Map();
    const assignLatenciesMs = [];
    let deliveredCount = 0;
    let doubleAssignments = 0;
    let capacityViolations = 0;
    let stopRiders = false;

    const riderLoops = actors.riders.map(async (rider) => {
      let lat = rider.lat;
      let lng = rider.lng;
      const activeOrders = new Set();
      const pickedUp = new Set();

      while (!stopRiders) {
        lat += (Math.random() - 0.5) * 0.0015;
        lng += (Math.random() - 0.5) * 0.0015;
        await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat, lng, speed_kmh: 24 + Math.random() * 10 }),
        }).catch(() => {});

        if (activeOrders.size < rider.capacity) {
          const offRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (offRes.ok) {
            const { offers } = await offRes.json();
            for (const off of offers) {
              const accRes = await fetch(
                `${baseUrl}/api/riders/${rider.id}/offers/${off.offer_id}/accept`,
                {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rider.token}` },
                }
              );
              if (accRes.ok) {
                const prevRider = assignedOrdersByOrderId.get(off.order_id);
                if (prevRider && prevRider !== rider.id) {
                  doubleAssignments++;
                }
                assignedOrdersByOrderId.set(off.order_id, rider.id);
                activeOrders.add(off.order_id);
                if (activeOrders.size > rider.capacity) {
                  capacityViolations++;
                }
                const rAt = readyAtByOrderId.get(off.order_id);
                if (rAt) assignLatenciesMs.push(Date.now() - rAt);
              }
            }
          }
        }

        for (const orderId of [...activeOrders]) {
          if (!pickedUp.has(orderId)) {
            const pRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            if (pRes.ok) pickedUp.add(orderId);
          } else {
            const dRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (dRes.ok) {
              activeOrders.delete(orderId);
              pickedUp.delete(orderId);
              deliveredCount++;
            }
          }
        }

        await sleep(80 + Math.random() * 80);
      }
    });

    const orderIds = [];
    const batchSize = 25;
    for (let i = 0; i < ORDERS_COUNT; i += batchSize) {
      const slice = Array.from({ length: Math.min(batchSize, ORDERS_COUNT - i) }, (_, k) => i + k);
      const batchIds = await Promise.all(
        slice.map(async (idx) => {
          const cust = actors.customers[idx % actors.customers.length];
          const rest = actors.restaurants[idx % actors.restaurants.length];
          const createRes = await fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${cust.token}`,
              'Idempotency-Key': `sim_order_${idx}_${startTime}`,
            },
            body: JSON.stringify({
              restaurant_id: rest.id,
              items: [{ name: 'Simulator Bowl', quantity: 1, price: 240 }],
              delivery_location: {
                lat: rest.lat + (Math.random() - 0.5) * 0.02,
                lng: rest.lng + (Math.random() - 0.5) * 0.02,
              },
            }),
          });
          assert.equal(createRes.status, 201);
          const order = await createRes.json();

          const whBody = JSON.stringify({
            id: `evt_sim_${idx}_${startTime}`,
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
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          assert.equal(accRes.status, 200);

          readyAtByOrderId.set(order.id, Date.now());
          const readyRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'READY' }),
          });
          assert.equal(readyRes.status, 200);

          return order.id;
        })
      );
      orderIds.push(...batchIds);
      await sleep(30);
    }

    const deadline = Date.now() + 45_000;
    while (deliveredCount < ORDERS_COUNT && Date.now() < deadline) {
      await sleep(200);
    }
    stopRiders = true;
    await Promise.all(riderLoops);

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
    assignLatenciesMs.sort((a, b) => a - b);
    const p50 = assignLatenciesMs[Math.floor(assignLatenciesMs.length * 0.5)] ?? 0;
    const p95 = assignLatenciesMs[Math.floor(assignLatenciesMs.length * 0.95)] ?? 0;

    console.log('[SIM] Simulation Summary:', {
      orders_created: orderIds.length,
      orders_assigned: assignedOrdersByOrderId.size,
      orders_delivered: deliveredCount,
      double_assignments: doubleAssignments,
      capacity_violations: capacityViolations,
      assignment_latency_p50_ms: p50,
      assignment_latency_p95_ms: p95,
      elapsed_seconds: elapsedSec,
    });

    assert.equal(doubleAssignments, 0, 'Detected double assignment!');
    assert.equal(capacityViolations, 0, 'Detected rider capacity violation!');
    assert.equal(deliveredCount, ORDERS_COUNT, `Expected all ${ORDERS_COUNT} orders delivered`);
  } finally {
    if (ctx) await ctx.close();
  }
}

main().catch((err) => {
  console.error('[SIM] Failed:', err);
  process.exit(1);
});
