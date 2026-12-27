import crypto from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { checkDbHealth, closeDb, pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrate.js';
import { checkRedisHealth, closeRedis, connectRedis, redis, REDIS_KEYS } from '../src/redis/client.js';
import { buildApp } from '../src/app.js';
import { acceptOffer, stopDispatchWorker } from '../src/modules/dispatch/engine.js';
import { computeWebhookSignature } from '../src/modules/payments/routes.js';
import { sweepOfflineRiders } from '../src/modules/riders/service.js';
import { env } from '../src/config/env.js';

let infraAvailable = false;

beforeAll(async () => {
  env.ENABLE_EVAL_HOOKS = true;
  try {
    await connectRedis();
    infraAvailable = (await checkDbHealth()) && (await checkRedisHealth());
    if (infraAvailable) {
      await runMigrations();
    }
  } catch {
    infraAvailable = false;
  }
});

afterAll(async () => {
  await stopDispatchWorker();
  await Promise.allSettled([closeRedis(), closeDb()]);
});

describe('Integration: Dispatch Races, Timeout, Offline Sweep, Webhook & Idempotency', () => {
  it('verifies idempotency key deduplication under concurrent POST /api/orders', async (ctx) => {
    if (!infraAvailable) return ctx.skip();

    const app = await buildApp({ enableRateLimit: false });
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    expect(actorsRes.statusCode).toBe(201);
    const actors = actorsRes.json() as {
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const key = `idem-${crypto.randomUUID()}`;
    const payload = {
      restaurant_id: actors.restaurants[0]!.id,
      items: [{ name: 'Biryani', qty: 1, unit_price: 250 }],
      dropoff_lat: 12.98,
      dropoff_lng: 77.6,
    };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: { authorization: `Bearer ${actors.customers[0]!.token}`, 'idempotency-key': key },
          payload,
        }),
      ),
    );

    const ids = new Set(responses.map((r) => (r.json() as { id: string }).id));
    expect(responses.every((r) => r.statusCode === 201)).toBe(true);
    expect(ids.size).toBe(1);
    await app.close();
  });

  it('prevents double assignment under 20 concurrent accepts and enforces timeout', async (ctx) => {
    if (!infraAvailable) return ctx.skip();

    const app = await buildApp({ enableRateLimit: false });
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 3, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const actors = actorsRes.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const orderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        'idempotency-key': `race-${crypto.randomUUID()}`,
      },
      payload: {
        restaurant_id: actors.restaurants[0]!.id,
        items: [{ name: 'Pizza', qty: 1, unit_price: 400 }],
      },
    });
    const order = orderRes.json() as { id: string; total: number };

    // Manual ACCEPTED before payment must fail
    const prematureAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0]!.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prematureAccept.statusCode).toBe(409);

    // Sign valid payment webhook
    const eventBody = JSON.stringify({
      id: `evt-${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, eventBody);

    const wh1 = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sig}` },
      payload: eventBody,
    });
    expect(wh1.statusCode).toBe(200);
    expect((wh1.json() as { status: string }).status).toBe('ACCEPTED');

    // Replay same webhook event id -> idempotent no-op
    const whReplay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sig}` },
      payload: eventBody,
    });
    expect(whReplay.statusCode).toBe(200);
    expect((whReplay.json() as { duplicate: boolean }).duplicate).toBe(true);

    // Move order to READY
    await pool.query(`UPDATE orders SET status = 'READY', ready_at = NOW() WHERE id = $1`, [order.id]);

    // Insert a pending offer directly for rider 0
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, 'PENDING', 1, NOW() + interval '30 seconds')
       RETURNING id`,
      [order.id, actors.riders[0]!.id],
    );
    const offerId = offerInsert.rows[0]!.id;

    // Fire 20 parallel accepts on the same offer
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        acceptOffer({
          riderId: actors.riders[0]!.id,
          offerId,
          actorUserId: actors.riders[0]!.id,
        }),
      ),
    );
    const succeeded = results.filter((r) => r.status === 'fulfilled');
    expect(succeeded.length).toBe(1);

    // Verify rider active_orders === 1 and order assigned once
    const checkOrder = await pool.query<{ rider_id: string }>(`SELECT rider_id FROM orders WHERE id = $1`, [order.id]);
    expect(checkOrder.rows[0]?.rider_id).toBe(actors.riders[0]!.id);
    const checkRider = await pool.query<{ active_orders: number }>(`SELECT active_orders FROM riders WHERE id = $1`, [
      actors.riders[0]!.id,
    ]);
    expect(checkRider.rows[0]?.active_orders).toBe(1);

    // Late accept past expires_at must be rejected even if status is still PENDING
    const order2Res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        'idempotency-key': `exp-${crypto.randomUUID()}`,
      },
      payload: { restaurant_id: actors.restaurants[0]!.id, items: [{ name: 'Dosa', qty: 1, unit_price: 120 }] },
    });
    const order2 = order2Res.json() as { id: string };
    await pool.query(`UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1`, [order2.id]);
    const expiredOffer = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, 'PENDING', 1, NOW() - interval '2 seconds')
       RETURNING id`,
      [order2.id, actors.riders[1]!.id],
    );
    await expect(
      acceptOffer({
        riderId: actors.riders[1]!.id,
        offerId: expiredOffer.rows[0]!.id,
        actorUserId: actors.riders[1]!.id,
      }),
    ).rejects.toThrow(/expired/i);

    await app.close();
  });

  it('enforces rider capacity under concurrent multi-order accepts', async (ctx) => {
    if (!infraAvailable) return ctx.skip();

    const app = await buildApp({ enableRateLimit: false });
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const actors = actorsRes.json() as {
      riders: Array<{ id: string }>;
      restaurants: Array<{ id: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const riderId = actors.riders[0]!.id;

    const offerIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const oRes = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0]!.token}`,
          'idempotency-key': `cap-${i}-${crypto.randomUUID()}`,
        },
        payload: { restaurant_id: actors.restaurants[0]!.id, items: [{ name: 'Item', qty: 1, unit_price: 100 }] },
      });
      const o = oRes.json() as { id: string };
      await pool.query(`UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1`, [o.id]);
      const off = await pool.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt, expires_at)
         VALUES ($1, $2, 'PENDING', 1, NOW() + interval '30 seconds')
         RETURNING id`,
        [o.id, riderId],
      );
      offerIds.push(off.rows[0]!.id);
    }

    const settled = await Promise.allSettled(
      offerIds.map((offerId) => acceptOffer({ riderId, offerId, actorUserId: riderId })),
    );
    expect(settled.filter((s) => s.status === 'fulfilled').length).toBe(2);

    const riderCheck = await pool.query<{ active_orders: number; capacity: number }>(
      `SELECT active_orders, capacity FROM riders WHERE id = $1`,
      [riderId],
    );
    expect(riderCheck.rows[0]?.active_orders).toBe(2);

    // Offline sweep test: backdate rider seen time > 60s
    await redis.zadd(REDIS_KEYS.ridersSeen, Date.now() - 120_000, riderId);
    const swept = await sweepOfflineRiders();
    expect(swept).toContain(riderId);

    await app.close();
  });
});
