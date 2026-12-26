export function buildOpenApiSpec({ enableEvalHooks = true } = {}) {
  const errRef = (description) => ({
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
  });
  const rateLimit429 = {
    429: errRef('Rate limit exceeded (`RATE_LIMIT_EXCEEDED`; includes `Retry-After` header)'),
  };

  const evalPaths = enableEvalHooks
    ? {
        '/api/eval/actors': {
          post: {
            tags: ['Eval'],
            summary: 'Test hook: bulk create riders, restaurants, and customers near coordinates',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['near'],
                    properties: {
                      riders: { type: 'integer', example: 2 },
                      restaurants: { type: 'integer', example: 1 },
                      customers: { type: 'integer', example: 1 },
                      near: {
                        type: 'object',
                        required: ['lat', 'lng'],
                        properties: {
                          lat: { type: 'number', example: 12.9716 },
                          lng: { type: 'number', example: 77.5946 },
                        },
                      },
                      rider_capacity: { type: 'integer', default: 2, example: 2 },
                    },
                  },
                },
              },
            },
            responses: {
              201: { description: 'Actors created (`riders`, `restaurants`, `customers` with JWT tokens)' },
              400: errRef('Invalid eval actors payload (`VALIDATION_ERROR`)'),
              404: errRef('Eval hooks are disabled (`NOT_FOUND`)'),
              ...rateLimit429,
            },
          },
        },
        '/api/eval/simulate-payment': {
          post: {
            tags: ['Eval'],
            summary: 'Test hook: sign and dispatch a payment.succeeded webhook server-side for an order',
            description:
              'Creates a fresh `evt_demo_...` event ID, signs it server-side, and runs the payment webhook handler (`idempotent: false` for the generated new event, `idempotent: true` if an event ID was already processed).',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['order_id'],
                    properties: {
                      order_id: {
                        type: 'string',
                        description: 'Order ID to mark paid (`ord_...` returned by `POST /api/orders`)',
                        example: 'ord_123456',
                      },
                      amount: { type: 'number', example: 300 },
                    },
                  },
                },
              },
            },
            responses: {
              200: {
                description:
                  'Simulated payment webhook processed (`idempotent: false` = newly processed, `idempotent: true` = already processed earlier)',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentWebhookResponse' } } },
              },
              400: errRef('Missing `order_id` (`VALIDATION_ERROR`) or `AMOUNT_MISMATCH`'),
              404: errRef('Order not found (`ORDER_NOT_FOUND`) or eval hooks disabled (`NOT_FOUND`)'),
              ...rateLimit429,
            },
          },
        },
        '/api/eval/sign-webhook': {
          post: {
            tags: ['Eval'],
            summary: 'Test hook: compute a valid X-Signature HMAC-SHA256 header for a webhook payload',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    description:
                      'Provide `raw_body` string (with unique event `id` like `evt_...` and target `order_id` like `ord_...`) or a webhook JSON object to sign',
                    properties: {
                      raw_body: {
                        type: 'string',
                        example: '{"id":"evt_swagger_1","type":"payment.succeeded","data":{"order_id":"ord_123","amount":300}}',
                      },
                    },
                  },
                },
              },
            },
            responses: {
              200: { description: 'Signed header returned (`signature`, `timestamp`, `raw_body`)' },
              400: errRef('Missing or empty payload (`VALIDATION_ERROR`)'),
              404: errRef('Eval hooks disabled (`NOT_FOUND`)'),
              ...rateLimit429,
            },
          },
        },
      }
    : {};

  const tags = [
    { name: 'Ops', description: 'Service health check' },
    { name: 'Auth', description: 'M1 — JWT authentication, roles, and registration' },
    { name: 'Orders', description: 'M2 — Order creation, idempotency, and state transitions' },
    { name: 'Riders', description: 'M3 — Rider 5s GPS ingestion and online/offline status' },
    { name: 'Dispatch', description: 'M4 — Async rider dispatch offers and atomic offer acceptance' },
    { name: 'Tracking', description: 'M5 — Realtime SSE tracking and dynamic ETA' },
    { name: 'Payments', description: 'M6 — Signed and idempotent payment webhooks' },
    { name: 'AI Support', description: 'M7 — Grounded tool-calling support and delay classification' },
    ...(enableEvalHooks
      ? [{ name: 'Eval', description: 'Evaluation and Swagger testing hooks (ENABLE_EVAL_HOOKS=true)' }]
      : []),
  ];

  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live Dispatch & Tracking API',
      version: '1.0.0',
      description:
        'Real-time food delivery order state machine, async rider dispatch, 5s location ingestion, SSE live tracking, signed payment webhooks, and grounded AI support.',
    },
    tags,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', example: 'VALIDATION_ERROR' },
                message: { type: 'string', example: 'Invalid request payload' },
                details: {},
              },
            },
          },
        },
        Coordinates: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
            lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
          },
        },
        RiderLocation: {
          type: 'object',
          required: ['lat', 'lng', 'updated_at'],
          properties: {
            lat: { type: 'number', example: 12.9718 },
            lng: { type: 'number', example: 77.595 },
            speed_kmh: { type: 'number', nullable: true, example: 25 },
            updated_at: { type: 'integer', example: 1798293203764 },
          },
        },
        OrderItem: {
          type: 'object',
          required: ['name', 'quantity', 'price'],
          properties: {
            name: { type: 'string', example: 'Margherita Pizza' },
            quantity: { type: 'integer', minimum: 1, example: 1 },
            price: { type: 'number', minimum: 0, example: 300 },
          },
        },
        DispatchOffer: {
          type: 'object',
          required: ['offer_id', 'order_id', 'attempt_number', 'distance_km', 'strategy', 'expires_at', 'created_at'],
          properties: {
            offer_id: { type: 'string', example: 'off_1393bd156efc45a4' },
            order_id: { type: 'string', example: 'ord_491cdfcd1964411e' },
            rider_id: { type: 'string', example: 'rid_4e9dc759_1' },
            status: { type: 'string', enum: ['PENDING', 'ACCEPTED', 'EXPIRED', 'SUPERSEDED', 'CANCELLED', 'REJECTED'] },
            attempt_number: { type: 'integer', example: 1 },
            distance_km: { type: 'number', example: 0.78 },
            strategy: { type: 'string', example: 'NEAREST' },
            expires_at: { type: 'integer' },
            created_at: { type: 'integer' },
          },
        },
        Order: {
          type: 'object',
          required: [
            'id',
            'customer_id',
            'restaurant_id',
            'status',
            'payment_status',
            'total',
            'items',
            'pickup_location',
            'dropoff_location',
            'eta_seconds',
            'eta_minutes',
            'distance_km',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', example: 'ord_491cdfcd1964411e' },
            customer_id: { type: 'string', example: 'cust_4e9dc759_1' },
            restaurant_id: { type: 'string', example: 'rest_4e9dc759_1' },
            assigned_rider_id: { type: 'string', nullable: true, example: 'rid_4e9dc759_1' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
            total: { type: 'number', example: 300 },
            items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
            pickup_location: { $ref: '#/components/schemas/Coordinates' },
            dropoff_location: { $ref: '#/components/schemas/Coordinates' },
            rider_location: { nullable: true, allOf: [{ $ref: '#/components/schemas/RiderLocation' }] },
            eta_seconds: { type: 'integer', example: 700 },
            eta_minutes: { type: 'integer', example: 12 },
            distance_km: { type: 'number', example: 0.69 },
            surge_multiplier: { type: 'number', example: 1 },
            batch_group_id: { type: 'string', nullable: true },
            dispatch_strategy: { type: 'string', nullable: true, example: 'NEAREST' },
            created_at: { type: 'integer' },
            updated_at: { type: 'integer' },
            accepted_at: { type: 'integer', nullable: true },
            ready_at: { type: 'integer', nullable: true },
            assigned_at: { type: 'integer', nullable: true },
            picked_up_at: { type: 'integer', nullable: true },
            delivered_at: { type: 'integer', nullable: true },
            cancelled_at: { type: 'integer', nullable: true },
            dispatch_history: { type: 'array', items: { $ref: '#/components/schemas/DispatchOffer' } },
          },
        },
        User: {
          type: 'object',
          required: ['id', 'email', 'role', 'name'],
          properties: {
            id: { type: 'string', example: 'cust_9ccd177a0b87' },
            email: { type: 'string', format: 'email', example: 'user@example.com' },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            name: { type: 'string', example: 'Alice' },
          },
        },
        AuthResponse: {
          type: 'object',
          required: ['user', 'token'],
          properties: {
            user: { $ref: '#/components/schemas/User' },
            token: { type: 'string', description: 'HS256 Bearer JWT token' },
          },
        },
        CreateOrderRequest: {
          type: 'object',
          required: ['restaurant_id'],
          description: 'Requires `restaurant_id` plus either non-empty `items` or a positive `total`.',
          properties: {
            restaurant_id: {
              type: 'string',
              description: 'Restaurant ID (`rest_...` returned by `POST /api/auth/register` or `POST /api/eval/actors`)',
            },
            items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
            total: { type: 'number', exclusiveMinimum: 0, example: 300 },
            delivery_location: {
              description: 'Optional dropoff coordinates (defaults to restaurant + 0.012 deg if omitted)',
              allOf: [{ $ref: '#/components/schemas/Coordinates' }],
            },
          },
        },
        PaymentWebhookRequest: {
          type: 'object',
          required: ['id', 'type', 'data'],
          properties: {
            id: {
              type: 'string',
              description: 'Unique webhook event ID (e.g. `evt_swagger_1`). Re-sending the same ID returns `idempotent: true`.',
              example: 'evt_swagger_1',
            },
            type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'], example: 'payment.succeeded' },
            data: {
              type: 'object',
              required: ['order_id'],
              properties: {
                order_id: {
                  type: 'string',
                  description: 'Order ID (`ord_...` returned by `POST /api/orders`)',
                },
                amount: { type: 'number', example: 300 },
              },
            },
          },
        },
        PaymentWebhookResponse: {
          type: 'object',
          required: ['received', 'idempotent', 'event_id', 'order_id'],
          properties: {
            received: { type: 'boolean', example: true },
            idempotent: {
              type: 'boolean',
              description: '`false` when processed for the first time; `true` when the same event `id` was already processed earlier',
              example: false,
            },
            event_id: { type: 'string', example: 'evt_swagger_1' },
            order_id: { type: 'string', example: 'ord_491cdfcd1964411e' },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'], example: 'SUCCEEDED' },
            message: { type: 'string', description: 'Included when `idempotent: true`' },
          },
        },
        SupportAskRequest: {
          type: 'object',
          required: ['order_id', 'question'],
          description: 'Requires `order_id` and at least one of `question`, `message`, or `query`.',
          properties: {
            order_id: {
              type: 'string',
              description: 'Order ID (`ord_...` returned by `POST /api/orders`)',
            },
            question: { type: 'string', example: 'Where is my order right now and what is my ETA?' },
          },
        },
        SupportResponse: {
          type: 'object',
          required: [
            'order_id',
            'status',
            'payment_status',
            'answer',
            'ai_provider',
            'eta_seconds',
            'eta_minutes',
            'delay_classification',
            'tool_calls',
            'grounded',
          ],
          properties: {
            order_id: { type: 'string' },
            status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
            answer: { type: 'string' },
            ai_provider: { type: 'string', example: 'grounded-tool-engine' },
            eta_seconds: { type: 'integer' },
            eta_minutes: { type: 'integer' },
            delay_classification: { type: 'object' },
            tool_calls: { type: 'array', items: { type: 'object' } },
            grounded: { type: 'boolean', example: true },
          },
        },
        HealthResponse: {
          type: 'object',
          required: ['status', 'location_backend', 'online_riders', 'queue_pending', 'active_sse_streams', 'surge_multiplier'],
          properties: {
            status: { type: 'string', example: 'ok' },
            location_backend: { type: 'string', example: 'redis-geo' },
            online_riders: { type: 'integer', example: 2 },
            queue_pending: { type: 'integer', example: 0 },
            active_sse_streams: { type: 'integer', example: 0 },
            surge_multiplier: { type: 'number', example: 1 },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Ops'],
          summary: 'Service health check',
          responses: {
            200: {
              description: 'Service healthy',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
            ...rateLimit429,
          },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a customer, restaurant, rider, or admin user',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'role', 'name'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 6 },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    name: { type: 'string' },
                    lat: { type: 'number', description: 'Restaurant latitude (defaults to 12.9716 if omitted)' },
                    lng: { type: 'number', description: 'Restaurant longitude (defaults to 77.5946 if omitted)' },
                    capacity: { type: 'integer', default: 2, description: 'Rider max concurrent orders (1-10)' },
                  },
                },
              },
            },
          },
          responses: {
            201: {
              description: 'Registered and JWT issued',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
            },
            400: errRef('Invalid registration payload (`VALIDATION_ERROR` or `INVALID_JSON`)'),
            409: errRef('An account with this email already exists (`EMAIL_EXISTS`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Authenticate and obtain a JWT token',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'JWT issued',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
            },
            400: errRef('Invalid login payload (`VALIDATION_ERROR`)'),
            401: errRef('Invalid email or password (`INVALID_CREDENTIALS`)'),
            ...rateLimit429,
          },
        },
      },
      ...evalPaths,
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Create a new order (supports Idempotency-Key header)',
          description:
            'Creates an order for the authenticated customer (or target `customer_id` if `admin`).\n\n' +
            '**`Idempotency-Key` behavior:**\n' +
            '- **First request** (or no `Idempotency-Key`): Creates a new order and returns `201`.\n' +
            '- **Replayed request** (same `Idempotency-Key` + identical body): Returns the original order (`201`) with response header `Idempotent-Replayed: true` and does not create a duplicate.\n' +
            '- **Conflicting reuse** (same `Idempotency-Key` + different body): Returns `409 IDEMPOTENCY_CONFLICT`.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'header',
              name: 'Idempotency-Key',
              schema: { type: 'string' },
              required: false,
              description: 'Optional unique key per order attempt to safely retry without creating duplicates',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateOrderRequest' },
              },
            },
          },
          responses: {
            201: {
              description:
                'Order created (or original order returned with `Idempotent-Replayed: true` header when replayed with the same `Idempotency-Key`)',
              headers: {
                'Idempotent-Replayed': {
                  schema: { type: 'string', example: 'true' },
                  description: 'Present and set to `true` when returning a previously created order for a repeated `Idempotency-Key`',
                },
              },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            400: errRef('Invalid order payload, coordinates, or non-positive total (`VALIDATION_ERROR`)'),
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Only `customer` or `admin` roles can place orders (`FORBIDDEN`)'),
            404: errRef('Restaurant or customer record not found (`RESTAURANT_NOT_FOUND` / `CUSTOMER_NOT_FOUND`)'),
            409: errRef('Same `Idempotency-Key` reused with a different request payload (`IDEMPOTENCY_CONFLICT`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Fetch order details, status, rider location, and ETA',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Order ID (`ord_...` returned by `POST /api/orders`)',
            },
          ],
          responses: {
            200: {
              description: 'Order details',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Caller does not own or have access to this order (`FORBIDDEN`)'),
            404: errRef('Order not found (`ORDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order state (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED / CANCELLED)',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Order ID (`ord_...` returned by `POST /api/orders`)',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'Order status updated',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            400: errRef('Invalid or unknown status value (`VALIDATION_ERROR` / `INVALID_STATUS`)'),
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Actor role/ID is not permitted to perform this status transition (`FORBIDDEN`)'),
            404: errRef('Order not found (`ORDER_NOT_FOUND`)'),
            409: errRef('Illegal state transition, payment not succeeded before `ACCEPTED`, or no rider assigned (`INVALID_TRANSITION` / `PAYMENT_REQUIRED` / `NO_RIDER_ASSIGNED`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Tracking'],
          summary: 'Subscribe to live SSE stream of order status, rider location, and ETA',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Order ID (`ord_...` returned by `POST /api/orders`)',
            },
            {
              in: 'query',
              name: 'token',
              required: false,
              schema: { type: 'string' },
              description: 'Optional JWT alternative to the `Authorization: Bearer` header for browser EventSource clients',
            },
          ],
          responses: {
            200: { description: 'text/event-stream SSE stream (`order.snapshot`, `order.status`, `rider.assigned`, `rider.location`)' },
            401: errRef('Missing or invalid JWT token (`UNAUTHORIZED`)'),
            403: errRef('Caller does not have access to track this order (`FORBIDDEN`)'),
            404: errRef('Order not found (`ORDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest rider GPS ping (5s cadence); marks rider online and pushes live tracking ETA',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Rider ID (`rid_...` returned by `POST /api/auth/register` or `POST /api/eval/actors`; must match your Rider JWT unless admin)',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number', example: 12.9718 },
                    lng: { type: 'number', example: 77.595 },
                    speed_kmh: { type: 'number', example: 25 },
                    heading: { type: 'number', minimum: 0, maximum: 360 },
                    accuracy_m: { type: 'number', minimum: 0 },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Location ingested (`ok`, `rider_id`, `is_online`, `lat`, `lng`, `updated_at`, `active_orders_updated`)' },
            400: errRef('Invalid coordinates, heading, speed, or accuracy (`VALIDATION_ERROR`)'),
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Only the matching rider or `admin` can update this rider location (`FORBIDDEN`)'),
            404: errRef('Rider not found (`RIDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Dispatch'],
          summary: 'List active pending dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Rider ID (`rid_...` returned by `POST /api/auth/register` or `POST /api/eval/actors`; must match your Rider JWT unless admin)',
            },
          ],
          responses: {
            200: {
              description: 'Active pending dispatch offers list',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['offers'],
                    properties: {
                      offers: { type: 'array', items: { $ref: '#/components/schemas/DispatchOffer' } },
                    },
                  },
                },
              },
            },
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Only the matching rider or `admin` can view these offers (`FORBIDDEN`)'),
            404: errRef('Rider not found (`RIDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Dispatch'],
          summary: 'Atomically accept a pending dispatch offer within its 30s window',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { type: 'string' },
              description: 'Rider ID (`rid_...` of the rider accepting the offer)',
            },
            {
              in: 'path',
              name: 'offerId',
              required: true,
              schema: { type: 'string' },
              description: 'Dispatch Offer ID (`off_...` returned as `offers[].offer_id` from `GET /api/riders/{id}/offers`)',
            },
          ],
          responses: {
            200: { description: 'Offer accepted (`offer_id`, `order_id`, `rider_id`, `status`, `order`, `rider_active_orders`, `rider_capacity`)' },
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Not a rider/admin or offer belongs to a different rider (`FORBIDDEN`)'),
            404: errRef('Dispatch offer, order, or rider not found (`OFFER_NOT_FOUND` / `ORDER_NOT_FOUND` / `RIDER_NOT_FOUND`)'),
            409: errRef('Offer expired, already handled, order not `READY`/already assigned, or rider at max capacity (`OFFER_EXPIRED` / `OFFER_NOT_ACTIVE` / `ORDER_NOT_READY` / `ORDER_ALREADY_ASSIGNED` / `RIDER_CAPACITY_EXCEEDED`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Receive signed payment provider webhook (HMAC-SHA256 verified & idempotent)',
          description:
            'Verifies the raw-body HMAC-SHA256 `X-Signature` header and processes payment events idempotently.\n\n' +
            '**Response `idempotent` field:**\n' +
            '- `idempotent: false` — First time this webhook event `id` (`evt_...`) was received; order `payment_status` was updated and recorded.\n' +
            '- `idempotent: true` — Duplicate/replayed webhook event `id`; already processed earlier, so no duplicate update was applied.',
          parameters: [
            {
              in: 'header',
              name: 'X-Signature',
              required: true,
              description: enableEvalHooks
                ? "HMAC-SHA256 header (`t=<unix_sec>,v1=<hex>`). In Swagger UI, keep `auto` to sign the request body server-side via `/api/eval/sign-webhook`, or enter any invalid value to test 401 rejection."
                : 'HMAC-SHA256 header (`t=<unix_sec>,v1=<hex>`) signed over `<t>.<raw_body>`.',
              schema: {
                type: 'string',
                ...(enableEvalHooks ? { default: 'auto' } : {}),
              },
              ...(enableEvalHooks ? { example: 'auto' } : {}),
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PaymentWebhookRequest' },
              },
            },
          },
          responses: {
            200: {
              description:
                'Webhook processed (`idempotent: false` = newly applied, `idempotent: true` = duplicate event already processed)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PaymentWebhookResponse' },
                },
              },
            },
            400: errRef('Malformed JSON, missing fields, or amount mismatch (`INVALID_JSON` / `VALIDATION_ERROR` / `AMOUNT_MISMATCH`)'),
            401: errRef('Missing, expired, or invalid HMAC signature (`MISSING_SIGNATURE` / `WEBHOOK_TIMESTAMP_EXPIRED` / `INVALID_SIGNATURE`)'),
            404: errRef('Target order not found (`ORDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['AI Support'],
          summary: 'Ask grounded AI support about order location, ETA, and delay reasons via tool calls',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SupportAskRequest' },
              },
            },
          },
          responses: {
            200: {
              description: 'Grounded support response',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/SupportResponse' } } },
            },
            400: errRef('Missing `order_id` or missing `question`/`message`/`query` (`VALIDATION_ERROR`)'),
            401: errRef('Missing or invalid Bearer JWT (`UNAUTHORIZED`)'),
            403: errRef('Caller is not authorized to query support for this order (`FORBIDDEN`)'),
            404: errRef('Order not found (`ORDER_NOT_FOUND`)'),
            ...rateLimit429,
          },
        },
      },
    },
  };
}

export const openApiSpec = buildOpenApiSpec();
