import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { Redis } from 'ioredis';
import swaggerUi from 'swagger-ui-express';
import { loadConfig } from './config.js';
import { AppDatabase } from './db/database.js';
import { DispatchQueue } from './dispatch/queue.js';
import { DispatchWorker } from './dispatch/worker.js';
import { AppError, formatError } from './errors.js';
import { MemoryLocationStore } from './location/memoryStore.js';
import { RedisLocationStore } from './location/redisStore.js';
import { RateLimiter } from './middleware/rateLimit.js';
import { buildOpenApiSpec } from './openapi.js';
import { OrderService } from './orders/service.js';
import { PaymentService } from './payments/service.js';
import { RealtimeHub } from './realtime/hub.js';
import { createAuthRouter } from './routes/auth.js';
import { createEvalRouter } from './routes/eval.js';
import { createOpsRouter } from './routes/ops.js';
import { createOrderRouter } from './routes/orders.js';
import { createPaymentRouter } from './routes/payments.js';
import { createRiderRouter } from './routes/riders.js';
import { createSupportRouter } from './routes/support.js';
import { SupportAgent } from './support/agent.js';

export async function buildApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const app = express();
  app.set('etag', false);
  app.set('trust proxy', 1);

  app.use(cors());

  const appDb = new AppDatabase(config.dbPath);

  let rateLimitRedis;
  let locationStore;
  if (config.redisUrl) {
    locationStore = new RedisLocationStore(config.redisUrl, config.riderOfflineTtlMs);
    rateLimitRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  } else {
    locationStore = new MemoryLocationStore(config.riderOfflineTtlMs);
  }

  const realtimeHub = new RealtimeHub();
  const dispatchQueue = new DispatchQueue(appDb.db);
  const dispatchWorker = new DispatchWorker(
    appDb,
    locationStore,
    dispatchQueue,
    realtimeHub,
    config
  );
  const orderService = new OrderService(appDb, locationStore, dispatchQueue, realtimeHub);
  const paymentService = new PaymentService(appDb, config);
  const supportAgent = new SupportAgent(appDb, locationStore, config);
  const rateLimiter = new RateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
    redis: rateLimitRedis,
  });

  app.use(rateLimiter.middleware());

  // Serve Live UI static assets at /
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // OpenAPI JSON spec & Swagger UI at /docs
  const docSpec = buildOpenApiSpec({ enableEvalHooks: config.enableEvalHooks });
  const swaggerCustomCss = `
    .swagger-ui table.responses-table:not(.live-responses-table) tr.response.error-response-hidden {
      display: none;
    }
    .swagger-ui tr.error-responses-toggle-row td {
      padding: 8px 0 4px 0 !important;
      border-bottom: none !important;
    }
    .swagger-ui button.error-responses-toggle-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 12px;
      border-radius: 4px;
      border: 1px solid rgba(128, 128, 128, 0.35);
      background: rgba(128, 128, 128, 0.08);
      color: inherit;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-align: left;
    }
    .swagger-ui button.error-responses-toggle-btn:hover {
      background: rgba(128, 128, 128, 0.16);
    }
    .swagger-ui button.error-responses-toggle-btn .toggle-hint {
      font-weight: 400;
      opacity: 0.75;
    }
  `;

  const swaggerCustomJs = `
    (function () {
      const openTables = new Map();
      let scheduled = false;

      function getTableKey(table, index) {
        if (table.id) return table.id;
        const op = table.closest('.opblock');
        return (op && op.id) || ('responses-table-' + index);
      }

      function syncResponseDropdowns() {
        scheduled = false;
        const tables = document.querySelectorAll('table.responses-table:not(.live-responses-table)');
        tables.forEach((table, idx) => {
          const tbody = table.tBodies && table.tBodies[0];
          if (!tbody) return;
          const allRows = Array.from(tbody.children).filter((el) => el.tagName === 'TR');
          const responseRows = allRows.filter((tr) => tr.classList.contains('response') && tr.dataset.code);
          const errorRows = responseRows.filter((tr) => {
            const code = Number(tr.dataset.code);
            return Number.isFinite(code) && code >= 400;
          });
          if (errorRows.length === 0) return;

          const key = getTableKey(table, idx);
          const isOpen = openTables.get(key) === true;
          const codesLabel = errorRows.map((tr) => tr.dataset.code).join(', ');
          const colCount = (table.tHead && table.tHead.rows[0] ? table.tHead.rows[0].cells.length : 3) || 3;

          let toggleRow = tbody.querySelector(':scope > tr.error-responses-toggle-row');
          if (!toggleRow) {
            toggleRow = document.createElement('tr');
            toggleRow.className = 'error-responses-toggle-row';
            const td = document.createElement('td');
            td.colSpan = colCount;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'error-responses-toggle-btn';
            const labelSpan = document.createElement('span');
            labelSpan.className = 'toggle-label';
            const hintSpan = document.createElement('span');
            hintSpan.className = 'toggle-hint';
            btn.appendChild(labelSpan);
            btn.appendChild(hintSpan);
            btn.addEventListener('click', () => {
              const next = !(openTables.get(key) === true);
              openTables.set(key, next);
              scheduleSync();
            });
            td.appendChild(btn);
            toggleRow.appendChild(td);
            tbody.insertBefore(toggleRow, errorRows[0]);
          } else if (toggleRow.nextElementSibling !== errorRows[0]) {
            tbody.insertBefore(toggleRow, errorRows[0]);
          }

          const btn = toggleRow.querySelector('button.error-responses-toggle-btn');
          if (btn) {
            btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
            const arrow = isOpen ? '▾' : '▸';
            const expectedLabel = arrow + ' Error Responses (' + codesLabel + ')';
            const expectedHint = isOpen ? 'Hide error codes' : 'Show error codes';
            const labelSpan = btn.querySelector('.toggle-label');
            const hintSpan = btn.querySelector('.toggle-hint');
            if (labelSpan && labelSpan.textContent !== expectedLabel) {
              labelSpan.textContent = expectedLabel;
            }
            if (hintSpan && hintSpan.textContent !== expectedHint) {
              hintSpan.textContent = expectedHint;
            }
          }

          errorRows.forEach((tr) => {
            if (isOpen) {
              tr.classList.remove('error-response-hidden');
            } else {
              tr.classList.add('error-response-hidden');
            }
          });
        });
      }

      function scheduleSync() {
        if (scheduled) return;
        scheduled = true;
        window.requestAnimationFrame(syncResponseDropdowns);
      }

      function initObserver() {
        const root = document.getElementById('swagger-ui') || document.body;
        if (!root) return;
        const observer = new MutationObserver(scheduleSync);
        observer.observe(root, { childList: true, subtree: true });
        scheduleSync();
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initObserver);
      } else {
        initObserver();
      }
    })();
  `;

  const swaggerSetupOptions = {
    swaggerUrl: '/docs/json',
    customCss: swaggerCustomCss,
    customJsStr: swaggerCustomJs,
    swaggerOptions: {
      persistAuthorization: true,
      ...(config.enableEvalHooks
        ? {
            requestInterceptor: async (req) => {
              try {
                const pathname = new URL(req.url, window.location.origin).pathname;
                if (
                  pathname === '/api/payments/webhook' &&
                  String(req.method || '').toUpperCase() === 'POST' &&
                  req.headers
                ) {
                  const sigKey = Object.keys(req.headers).find(
                    (k) => k.toLowerCase() === 'x-signature'
                  );
                  const sigVal = sigKey ? String(req.headers[sigKey] || '').trim() : '';
                  if (sigVal.toLowerCase() === 'auto') {
                    const rawBody =
                      typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
                    req.body = rawBody;
                    const signRes = await window.fetch('/api/eval/sign-webhook', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ raw_body: rawBody }),
                    });
                    if (signRes.ok) {
                      const signed = await signRes.json();
                      req.headers[sigKey] = signed.signature;
                    }
                  }
                }
              } catch (_err) {
                // Fall through and let server verify X-Signature normally
              }
              return req;
            },
          }
        : {}),
    },
  };

  app.get('/docs/json', (_req, res) => {
    res.json(docSpec);
  });
  app.use(
    '/docs',
    swaggerUi.serveFiles(docSpec, swaggerSetupOptions),
    swaggerUi.setup(docSpec, swaggerSetupOptions)
  );

  // Mount payment webhook BEFORE express.json() so HMAC verification always receives exact raw body bytes
  app.use(createPaymentRouter({ paymentService }));

  app.use(express.json({ limit: '1mb' }));

  app.use(createAuthRouter({ appDb, config }));
  app.use(createEvalRouter({ appDb, locationStore, paymentService, config }));
  app.use(createOrderRouter({ orderService, realtimeHub, config }));
  app.use(createRiderRouter({ appDb, locationStore, dispatchWorker, realtimeHub, config }));
  app.use(createSupportRouter({ supportAgent, config }));
  app.use(
    createOpsRouter({
      appDb,
      locationStore,
      dispatchQueue,
      dispatchWorker,
      realtimeHub,
      config,
    })
  );

  // 404 handler
  app.use((req, res) => {
    res.status(404).json(formatError('NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
  });

  // Consistent error handler
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json(err.toJSON());
    }
    if (err instanceof SyntaxError && err.status === 400) {
      return res.status(400).json(formatError('INVALID_JSON', 'Malformed JSON request body'));
    }
    const status = err.statusCode || err.status || 500;
    const code =
      status === 400
        ? 'BAD_REQUEST'
        : status === 401
          ? 'UNAUTHORIZED'
          : status === 403
            ? 'FORBIDDEN'
            : status === 404
              ? 'NOT_FOUND'
              : status === 429
                ? 'RATE_LIMIT_EXCEEDED'
                : 'INTERNAL_ERROR';
    return res.status(status).json(formatError(code, err.message || 'Internal server error'));
  });

  dispatchWorker.start();

  let httpServer = null;
  const listen = (port = config.port, host = config.host) =>
    new Promise((resolve, reject) => {
      httpServer = http.createServer(app);
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        httpServer.off('error', reject);
        resolve(httpServer);
      });
    });

  const close = async () => {
    dispatchWorker.stop();
    realtimeHub.closeAll();
    rateLimiter.close();
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await locationStore.close();
    if (rateLimitRedis) {
      await rateLimitRedis.quit();
    }
    appDb.close();
  };

  return {
    app,
    config,
    appDb,
    locationStore,
    dispatchQueue,
    dispatchWorker,
    realtimeHub,
    rateLimiter,
    listen,
    close,
  };
}
