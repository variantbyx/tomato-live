import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';

export async function registerSwagger(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description:
          'Order dispatch, rider location ingestion, live SSE tracking, HMAC payment webhooks, and grounded AI support backend.',
        version: '1.0.0',
      },
      tags: [
        { name: 'Health', description: 'Service liveness & readiness' },
        { name: 'Auth', description: 'JWT registration & login' },
        { name: 'Orders', description: 'Idempotent order creation & state machine' },
        { name: 'Payments', description: 'HMAC-SHA256 signed payment webhooks' },
        { name: 'Riders', description: 'High-frequency location pings & offers' },
        { name: 'Dispatch', description: 'Surge awareness & dispatch diagnostics' },
        { name: 'Tracking', description: 'Realtime SSE tracking & ETA' },
        { name: 'Support', description: 'Grounded AI support & ops delay classifier' },
        { name: 'Eval', description: 'Automated evaluation test hooks (env-flagged)' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });
}
