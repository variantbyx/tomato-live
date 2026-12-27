import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { computeWebhookSignature } from '../src/modules/payments/routes.js';

describe('App Bootstrap & OpenAPI Contract', () => {
  it('registers all required routes and exposes valid OpenAPI JSON', async () => {
    const app = await buildApp({ enableRateLimit: false });
    await app.ready();

    const specRes = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json() as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toMatch(/^3\./);

    const expectedPaths = [
      '/health',
      '/api/auth/register',
      '/api/auth/login',
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/riders/{id}/offers/{offerId}/reject',
      '/api/dispatch/surge',
      '/api/payments/webhook',
      '/api/support/ask',
      '/api/ops/delays',
    ];
    for (const p of expectedPaths) {
      expect(spec.paths[p], `Missing OpenAPI path: ${p}`).toBeDefined();
    }

    // Verify consistent error envelope on unauthenticated request
    const unauth = await app.inject({ method: 'GET', url: '/api/orders/00000000-0000-0000-0000-000000000000' });
    expect(unauth.statusCode).toBe(401);
    const errBody = unauth.json() as { error: { code: string; message: string; request_id: string } };
    expect(errBody.error.code).toBe('UNAUTHORIZED');
    expect(errBody.error.message).toBeTruthy();
    expect(errBody.error.request_id).toBeTruthy();

    // Verify forged webhook rejected before touching DB
    const badWh = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      payload: JSON.stringify({ id: 'evt_bad', type: 'payment.succeeded', data: { order_id: 'o1', amount: 100 } }),
    });
    expect(badWh.statusCode).toBe(401);
    expect((badWh.json() as { error: { code: string } }).error.code).toBe('INVALID_SIGNATURE');

    // Verify missing route uses unified error envelope
    const notFound = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(notFound.statusCode).toBe(404);
    expect((notFound.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    // Verify empty JSON body with Content-Type: application/json is accepted on action endpoints
    const emptyAccept = await app.inject({
      method: 'POST',
      url: '/api/riders/00000000-0000-0000-0000-000000000000/offers/00000000-0000-0000-0000-000000000000/accept',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(emptyAccept.statusCode).toBe(401);
    expect((emptyAccept.json() as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');

    // Verify webhook still reads exact raw bytes (whitespace would change signature if re-serialized)
    const ts = Math.floor(Date.now() / 1000);
    const spacedRawBody = '{  "id": "evt_spaced",  "type": "payment.succeeded",  "data": { "order_id": "bad-id", "amount": 100 }  }';
    const validSpacedSig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, spacedRawBody);
    const spacedWh = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${validSpacedSig}`,
      },
      payload: spacedRawBody,
    });
    // Should pass HMAC verification (NOT 401 INVALID_SIGNATURE)
    expect(spacedWh.statusCode).not.toBe(401);

    await app.close();
  });
});
