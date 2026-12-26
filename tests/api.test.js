import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { loadLocalEnvFile } from '../src/config.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhook(body, timestampSec = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestampSec}.${body}`)
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

describe('Tomato Live Express API (M1, M2, M6, M7, Docs, Rate Limit)', () => {
  let ctx;
  let baseUrl;

  let customerToken;
  let customer2Token;
  let restaurantToken;
  let restaurantId;
  let riderToken;
  let riderId;
  let adminToken;

  before(async () => {
    ctx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      redisUrl: '',
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      enableEvalHooks: true,
    });
    const server = await ctx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const reg = async (payload) => {
      const r = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 201);
      return r.json();
    };

    const c1 = await reg({
      email: 'c1@test.com',
      password: 'secret123',
      role: 'customer',
      name: 'Cust 1',
    });
    customerToken = c1.token;
    const c2 = await reg({
      email: 'c2@test.com',
      password: 'secret123',
      role: 'customer',
      name: 'Cust 2',
    });
    customer2Token = c2.token;

    const rest = await reg({
      email: 'rest@test.com',
      password: 'secret123',
      role: 'restaurant',
      name: 'Pizza Place',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = rest.token;
    restaurantId = rest.user.id;

    const rid = await reg({
      email: 'rider@test.com',
      password: 'secret123',
      role: 'rider',
      name: 'Rider 1',
      capacity: 2,
    });
    riderToken = rid.token;
    riderId = rid.user.id;

    const adm = await reg({
      email: 'admin@test.com',
      password: 'secret123',
      role: 'admin',
      name: 'Admin',
    });
    adminToken = adm.token;
  });

  after(async () => {
    await ctx.close();
  });

  it('serves Live UI at /, OpenAPI spec at /docs/json, and Swagger UI at /docs', async () => {
    const uiHome = await fetch(`${baseUrl}/`);
    assert.equal(uiHome.status, 200);
    const html = await uiHome.text();
    assert.ok(html.includes('Tomato Live'));

    const specRes = await fetch(`${baseUrl}/docs/json`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.ok(spec.openapi.startsWith('3.'));
    assert.ok(spec.paths['/api/orders']);
    assert.ok(spec.paths['/api/riders/{id}/location']);

    const uiRes = await fetch(`${baseUrl}/docs/`);
    assert.equal(uiRes.status, 200);
    const docsHtml = await uiRes.text();
    assert.ok(docsHtml.includes('error-responses-toggle-btn'));
  });

  it('enforces M1 JWT auth, role checks, validation, and consistent error format', async () => {
    const unauth = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restaurant_id: restaurantId, total: 100 }),
    });
    assert.equal(unauth.status, 401);
    const unauthBody = await unauth.json();
    assert.equal(unauthBody.error.code, 'UNAUTHORIZED');

    const forbidden = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ restaurant_id: restaurantId, total: 100 }),
    });
    assert.equal(forbidden.status, 403);
    const forbBody = await forbidden.json();
    assert.equal(forbBody.error.code, 'FORBIDDEN');

    const invalidLoc = await fetch(`${baseUrl}/api/riders/${riderId}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ lat: 999, lng: 77.5 }),
    });
    assert.equal(invalidLoc.status, 400);
    const errBody = await invalidLoc.json();
    assert.equal(errBody.error.code, 'VALIDATION_ERROR');
  });

  it('enforces M2 idempotent order creation and rejects conflicting key reuse', async () => {
    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Margherita', quantity: 2, price: 250 }],
      delivery_location: { lat: 12.98, lng: 77.6 },
    };

    const r1 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(r1.status, 201);
    const o1 = await r1.json();
    assert.equal(o1.status, 'PLACED');
    assert.equal(o1.total, 500);

    const r2 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    const o2 = await r2.json();
    assert.equal(o2.id, o1.id);

    const r3 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify({ ...payload, total: 999 }),
    });
    assert.equal(r3.status, 409);

    const forbiddenRead = await fetch(`${baseUrl}/api/orders/${o1.id}`, {
      headers: { Authorization: `Bearer ${customer2Token}` },
    });
    assert.equal(forbiddenRead.status, 403);
  });

  it('enforces M6 webhook signature verification, replay protection, and payment-before-accept gate', async () => {
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': 'idem-pay-test',
      },
      body: JSON.stringify({
        restaurant_id: restaurantId,
        items: [{ name: 'Biryani', quantity: 1, price: 320 }],
      }),
    });
    const order = await createRes.json();

    const prematureAccept = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(prematureAccept.status, 409);
    const premErr = await prematureAccept.json();
    assert.equal(premErr.error.code, 'PAYMENT_REQUIRED');

    const whBody = JSON.stringify({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const forgedRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      body: whBody,
    });
    assert.equal(forgedRes.status, 401);

    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const staleRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody, oldTs),
      },
      body: whBody,
    });
    assert.equal(staleRes.status, 401);

    const validRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody),
      },
      body: whBody,
    });
    assert.equal(validRes.status, 200);
    const whOut1 = await validRes.json();
    assert.equal(whOut1.idempotent, false);
    assert.equal(whOut1.payment_status, 'SUCCEEDED');

    const replayRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody),
      },
      body: whBody,
    });
    assert.equal(replayRes.status, 200);
    const whOut2 = await replayRes.json();
    assert.equal(whOut2.idempotent, true);

    const illegalJump = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(illegalJump.status, 409);

    const acceptRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(acceptRes.status, 200);
    const acceptedOrder = await acceptRes.json();
    assert.equal(acceptedOrder.status, 'ACCEPTED');

    const supportRes = await fetch(`${baseUrl}/api/support/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({ order_id: order.id, question: 'Where is my order and why is it late?' }),
    });
    assert.equal(supportRes.status, 200);
    const sup = await supportRes.json();
    assert.equal(sup.status, 'ACCEPTED');
    assert.equal(sup.grounded, true);
    assert.ok(sup.answer.includes('ACCEPTED'));
    assert.ok(sup.tool_calls.some((t) => t.tool === 'get_order'));
    assert.ok(sup.tool_calls.some((t) => t.tool === 'classify_delay'));
    assert.ok(sup.delay_classification.reason);

    const cancelRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    assert.equal(cancelRes.status, 200);

    const afterCancel = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(afterCancel.status, 409);
  });

  it('enforces M2 cancellation rules across states and roles (allowed before PICKED_UP, blocked after)', async () => {
    const o1 = await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify({ restaurant_id: restaurantId, items: [{ name: 'Wrap', quantity: 1, price: 150 }] }),
      })
    ).json();

    const riderCancel = await fetch(`${baseUrl}/api/orders/${o1.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    assert.equal(riderCancel.status, 403);

    const custCancel = await fetch(`${baseUrl}/api/orders/${o1.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    assert.equal(custCancel.status, 200);
    assert.equal((await custCancel.json()).status, 'CANCELLED');

    const o2 = await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify({ restaurant_id: restaurantId, items: [{ name: 'Bowl', quantity: 1, price: 220 }] }),
      })
    ).json();

    const whBody = JSON.stringify({
      id: 'evt_cancel_rule_2',
      type: 'payment.succeeded',
      data: { order_id: o2.id, amount: o2.total },
    });
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whBody) },
      body: whBody,
    });
    await fetch(`${baseUrl}/api/orders/${o2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await fetch(`${baseUrl}/api/riders/${riderId}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ lat: 12.9716, lng: 77.5946 }),
    });

    await fetch(`${baseUrl}/api/orders/${o2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurantToken}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    await new Promise((r) => setTimeout(r, 120));
    const offers = (
      await (
        await fetch(`${baseUrl}/api/riders/${riderId}/offers`, {
          headers: { Authorization: `Bearer ${riderToken}` },
        })
      ).json()
    ).offers;
    const match = offers.find((of) => of.order_id === o2.id);
    assert.ok(match);
    await fetch(`${baseUrl}/api/riders/${riderId}/offers/${match.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${riderToken}` },
    });
    await fetch(`${baseUrl}/api/orders/${o2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });

    const lateCancel = await fetch(`${baseUrl}/api/orders/${o2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    assert.equal(lateCancel.status, 409);
    assert.equal((await lateCancel.json()).error.code, 'INVALID_TRANSITION');

    await fetch(`${baseUrl}/api/orders/${o2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });

    // After delivery, ETA must be 0 and AI support must never claim remaining ETA of 1 minute
    const deliveredSup = await (
      await fetch(`${baseUrl}/api/support/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify({ order_id: o2.id, question: 'Why is it late?' }),
      })
    ).json();
    assert.equal(deliveredSup.status, 'DELIVERED');
    assert.equal(deliveredSup.eta_seconds, 0);
    assert.equal(deliveredSup.eta_minutes, 0);
    assert.ok(!deliveredSup.answer.includes('Estimated arrival'));
  });

  it('enforces Bonus rate limiting with 429 and Retry-After', async () => {
    const rlCtx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      rateLimitEnabled: true,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 3,
    });
    const server = await rlCtx.listen(0, '127.0.0.1');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/api/auth/me`;

    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(url);
        assert.equal(res.status, 401);
      }
      const limited = await fetch(url);
      assert.equal(limited.status, 429);
      const body = await limited.json();
      assert.equal(body.error.code, 'RATE_LIMIT_EXCEEDED');
      assert.ok(limited.headers.get('retry-after'));
    } finally {
      await rlCtx.close();
    }
  });

  it('supports Swagger webhook signing helper while preserving strict M6 webhook verification', async () => {
    const spec = await (await fetch(`${baseUrl}/docs/json`)).json();
    assert.ok(spec.paths['/api/eval/simulate-payment']);
    assert.ok(spec.paths['/api/eval/sign-webhook']);
    const sigParam = spec.paths['/api/payments/webhook'].post.parameters.find(
      (p) => p.name === 'X-Signature'
    );
    assert.equal(sigParam.example, 'auto');
    assert.ok(spec.paths['/api/payments/webhook'].post.description.includes('idempotent: false'));
    assert.ok(spec.paths['/api/payments/webhook'].post.description.includes('idempotent: true'));
    assert.ok(spec.paths['/api/orders'].post.description.includes('Idempotent-Replayed: true'));
    assert.ok(spec.paths['/api/orders/{id}'].get.parameters[0].description.includes('ord_'));
    assert.ok(spec.paths['/api/riders/{id}/offers/{offerId}/accept'].post.parameters[1].description.includes('off_'));
    assert.ok(spec.components.schemas.Order.required.includes('payment_status'));
    assert.ok(spec.components.schemas.ErrorResponse.required.includes('error'));
    assert.ok(spec.components.schemas.PaymentWebhookResponse.required.includes('idempotent'));
    assert.ok(spec.components.schemas.AuthResponse.required.includes('token'));
    assert.ok(spec.components.schemas.SupportResponse.required.includes('grounded'));
    assert.ok(spec.paths['/api/orders/{id}/status'].post.responses[403]);
    assert.ok(spec.paths['/api/orders/{id}/status'].post.responses[404]);
    assert.ok(spec.paths['/api/orders/{id}/status'].post.responses[409]);
    assert.ok(spec.paths['/api/riders/{id}/offers/{offerId}/accept'].post.responses[403]);
    assert.ok(spec.paths['/api/riders/{id}/offers/{offerId}/accept'].post.responses[404]);
    assert.ok(spec.paths['/api/orders'].post.responses[429]);
    assert.deepEqual(
      spec.tags.map((t) => t.name),
      ['Ops', 'Auth', 'Orders', 'Riders', 'Dispatch', 'Tracking', 'Payments', 'AI Support', 'Eval']
    );

    const initJs = await (await fetch(`${baseUrl}/docs/swagger-ui-init.js`)).text();
    assert.ok(initJs.includes('/api/eval/sign-webhook'));

    const order = await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customerToken}` },
        body: JSON.stringify({
          restaurant_id: restaurantId,
          items: [{ name: 'Dosa', quantity: 1, price: 180 }],
        }),
      })
    ).json();

    const rawWebhookBody = JSON.stringify(
      {
        id: 'evt_swagger_sign_test',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      },
      null,
      2
    );

    // Direct API calls with literal X-Signature: auto must still fail strict M6 verification
    const directAutoFail = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': 'auto' },
      body: rawWebhookBody,
    });
    assert.equal(directAutoFail.status, 401);

    // Signing via eval helper produces a genuine HMAC signature accepted by /api/payments/webhook
    const signRes = await fetch(`${baseUrl}/api/eval/sign-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw_body: rawWebhookBody }),
    });
    assert.equal(signRes.status, 200);
    const signed = await signRes.json();
    assert.match(signed.signature, /^t=\d+,v1=[0-9a-f]{64}$/);

    const whRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signed.signature },
      body: rawWebhookBody,
    });
    assert.equal(whRes.status, 200);
    const whOut = await whRes.json();
    assert.equal(whOut.payment_status, 'SUCCEEDED');

    // When eval hooks are disabled, eval routes return 404 and Swagger hides eval signing
    const noEvalCtx = await buildApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      enableEvalHooks: false,
      rateLimitEnabled: false,
    });
    const noEvalSrv = await noEvalCtx.listen(0, '127.0.0.1');
    const noEvalAddr = noEvalSrv.address();
    assert(noEvalAddr && typeof noEvalAddr === 'object');
    const noEvalUrl = `http://127.0.0.1:${noEvalAddr.port}`;
    try {
      const hiddenSign = await fetch(`${noEvalUrl}/api/eval/sign-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw_body: rawWebhookBody }),
      });
      assert.equal(hiddenSign.status, 404);

      const prodSpec = await (await fetch(`${noEvalUrl}/docs/json`)).json();
      assert.equal(prodSpec.paths['/api/eval/sign-webhook'], undefined);
      assert.equal(prodSpec.paths['/api/eval/simulate-payment'], undefined);

      const prodInitJs = await (await fetch(`${noEvalUrl}/docs/swagger-ui-init.js`)).text();
      assert.ok(!prodInitJs.includes('/api/eval/sign-webhook'));
    } finally {
      await noEvalCtx.close();
    }
  });

  it('loads local .env when present without overriding existing host env vars', () => {
    const tmpEnv = path.join(os.tmpdir(), `tomato_live_env_test_${process.pid}.env`);
    const prevHostKey = process.env.TOMATO_TEST_HOST_VAR;
    const prevFileKey = process.env.TOMATO_TEST_FILE_VAR;

    try {
      process.env.TOMATO_TEST_HOST_VAR = 'render_secret_value';
      delete process.env.TOMATO_TEST_FILE_VAR;

      assert.equal(loadLocalEnvFile(`${tmpEnv}.missing`), false);

      fs.writeFileSync(
        tmpEnv,
        'TOMATO_TEST_HOST_VAR=local_value\nTOMATO_TEST_FILE_VAR=local_gemini_key\n'
      );
      assert.equal(loadLocalEnvFile(tmpEnv), true);
      assert.equal(process.env.TOMATO_TEST_HOST_VAR, 'render_secret_value');
      assert.equal(process.env.TOMATO_TEST_FILE_VAR, 'local_gemini_key');
    } finally {
      if (fs.existsSync(tmpEnv)) fs.unlinkSync(tmpEnv);
      if (prevHostKey === undefined) delete process.env.TOMATO_TEST_HOST_VAR;
      else process.env.TOMATO_TEST_HOST_VAR = prevHostKey;
      if (prevFileKey === undefined) delete process.env.TOMATO_TEST_FILE_VAR;
      else process.env.TOMATO_TEST_FILE_VAR = prevFileKey;
    }
  });
});
