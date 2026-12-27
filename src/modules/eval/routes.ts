import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { redis, REDIS_KEYS } from '../../redis/client.js';

function jitter(base: number, delta = 0.004): number {
  return Number((base + (Math.random() - 0.5) * 2 * delta).toFixed(6));
}

export async function registerEvalRoutes(app: FastifyInstance): Promise<void> {
  if (!env.ENABLE_EVAL_HOOKS) {
    return;
  }

  // Exact test hook contract required by automated evaluator
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Provision test riders, restaurants, and customers near a coordinate (env-flagged)',
        body: {
          type: 'object',
          required: ['riders', 'restaurants', 'customers', 'near'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500 },
            restaurants: { type: 'integer', minimum: 0, maximum: 100 },
            customers: { type: 'integer', minimum: 0, maximum: 500 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number', minimum: -90, maximum: 90 },
                lng: { type: 'number', minimum: -180, maximum: 180 },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        riders: number;
        restaurants: number;
        customers: number;
        near: { lat: number; lng: number };
        rider_capacity?: number;
      };

      const riderCapacity = body.rider_capacity ?? 2;
      const batchTag = crypto.randomBytes(6).toString('hex');
      const passwordHash = await bcrypt.hash(`eval-${batchTag}`, 4);
      const nowMs = Date.now();

      const created = await withTransaction(async (client) => {
        const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
        const restaurants: Array<{ id: string; token: string }> = [];
        const customers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < body.riders; i++) {
          const email = `eval-rider-${batchTag}-${i}@tomato.local`;
          const lat = jitter(body.near.lat);
          const lng = jitter(body.near.lng);
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, email, password_hash)
             VALUES ('rider', $1, $2, $3)
             RETURNING id`,
            [`Eval Rider ${i + 1}`, email, passwordHash],
          );
          const userId = userRes.rows[0]!.id;
          const riderRes = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO riders (user_id, capacity, is_online, last_lat, last_lng, last_seen_at)
             VALUES ($1, $2, TRUE, $3, $4, NOW())
             RETURNING id, capacity`,
            [userId, riderCapacity, lat, lng],
          );
          const rider = riderRes.rows[0]!;
          const token = app.jwt.sign({
            sub: userId,
            role: 'rider',
            rider_id: rider.id,
            email,
          });
          riders.push({ id: rider.id, token, capacity: rider.capacity, lat, lng });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const email = `eval-rest-${batchTag}-${i}@tomato.local`;
          const lat = jitter(body.near.lat, 0.003);
          const lng = jitter(body.near.lng, 0.003);
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, email, password_hash)
             VALUES ('restaurant', $1, $2, $3)
             RETURNING id`,
            [`Eval Restaurant ${i + 1}`, email, passwordHash],
          );
          const userId = userRes.rows[0]!.id;
          const restRes = await client.query<{ id: string }>(
            `INSERT INTO restaurants (owner_id, name, lat, lng)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [userId, `Eval Kitchen ${i + 1}`, lat, lng],
          );
          const restId = restRes.rows[0]!.id;
          const token = app.jwt.sign({
            sub: userId,
            role: 'restaurant',
            restaurant_id: restId,
            email,
          });
          restaurants.push({ id: restId, token });
        }

        for (let i = 0; i < body.customers; i++) {
          const email = `eval-cust-${batchTag}-${i}@tomato.local`;
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (role, name, email, password_hash)
             VALUES ('customer', $1, $2, $3)
             RETURNING id`,
            [`Eval Customer ${i + 1}`, email, passwordHash],
          );
          const userId = userRes.rows[0]!.id;
          const token = app.jwt.sign({
            sub: userId,
            role: 'customer',
            email,
          });
          customers.push({ id: userId, token });
        }

        return { riders, restaurants, customers };
      });

      // Seed riders in Redis GEO immediately so dispatch works even before first ping
      if (created.riders.length > 0) {
        const pipeline = redis.pipeline();
        for (const r of created.riders) {
          pipeline.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
          pipeline.zadd(REDIS_KEYS.ridersSeen, nowMs, r.id);
          pipeline.hset(REDIS_KEYS.riderMeta(r.id), {
            lat: String(r.lat),
            lng: String(r.lng),
            speed_kmh: '22',
            heading: '0',
            last_seen_ms: String(nowMs),
            online: '1',
          });
        }
        await pipeline.exec();
      }

      return reply.status(201).send({
        riders: created.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
        restaurants: created.restaurants,
        customers: created.customers,
      });
    },
  );
}
