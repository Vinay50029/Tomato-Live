export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live Dispatch & Tracking API',
    version: '1.0.0',
    description:
      'Real-time food delivery order state machine, async rider dispatch, 5s location ingestion, SSE live tracking, signed payment webhooks, and grounded AI support.',
  },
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
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          assigned_rider_id: { type: 'string', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
          total: { type: 'number' },
          eta_seconds: { type: 'integer' },
          eta_minutes: { type: 'integer' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Ops'],
        summary: 'Service health check',
        responses: { 200: { description: 'Service healthy' } },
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
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Registered' }, 409: { description: 'Email exists' } },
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
        responses: { 200: { description: 'JWT issued' }, 401: { description: 'Invalid credentials' } },
      },
    },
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
                  riders: { type: 'integer' },
                  restaurants: { type: 'integer' },
                  customers: { type: 'integer' },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Actors created' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create a new order (supports Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'header', name: 'Idempotency-Key', schema: { type: 'string' }, required: false },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: { type: 'array', items: { type: 'object' } },
                  total: { type: 'number' },
                  delivery_location: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created' },
          409: { description: 'Idempotency conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Fetch order details, status, rider location, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Order details' }, 404: { description: 'Not found' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order state (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED / CANCELLED)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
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
        responses: { 200: { description: 'Status updated' }, 409: { description: 'Illegal transition' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Subscribe to live SSE stream of order status, rider location, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'text/event-stream SSE stream' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (5s cadence); marks rider online and pushes live tracking ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  speed_kmh: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Active offers list' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a pending dispatch offer within its 30s window',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Offer accepted' }, 409: { description: 'Expired or conflict' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive signed payment provider webhook (HMAC-SHA256 verified & idempotent)',
        parameters: [
          { in: 'header', name: 'X-Signature', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_swagger_1' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'], example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number', example: 300 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Webhook processed' }, 401: { description: 'Invalid signature' } },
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
              schema: {
                type: 'object',
                required: ['order_id'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Grounded support response' } },
      },
    },
  },
};
