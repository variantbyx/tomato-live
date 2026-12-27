import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError, isPgError } from '../../lib/errors.js';
import { publishOrderEvent, redis, REDIS_KEYS } from '../../redis/client.js';
import { geoCellKey } from '../../lib/geo.js';
import {
  canRolePerformTransition,
  isLegalTransition,
  type OrderStatus,
} from './state-machine.js';

export interface OrderHooks {
  onOrderReady?: (orderId: string) => Promise<void>;
}

interface OrderItemInput {
  name?: string;
  qty?: number;
  quantity?: number;
  price?: number;
  unit_price?: number;
}

interface NormalizedOrderItem {
  name: string;
  qty: number;
  unit_price: number;
}

function normalizeItems(items?: OrderItemInput[]): NormalizedOrderItem[] {
  if (!items || items.length === 0) return [];
  return items.map((item, idx) => {
    const qty = Number(item.qty ?? item.quantity ?? 1);
    const unitPrice = Number(item.unit_price ?? item.price ?? 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new AppError(400, 'INVALID_ITEM', `Item at index ${idx} must have a positive qty`);
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new AppError(400, 'INVALID_ITEM', `Item at index ${idx} must have a non-negative price`);
    }
    return {
      name: item.name?.trim() || `Item ${idx + 1}`,
      qty,
      unit_price: Number(unitPrice.toFixed(2)),
    };
  });
}

function hashPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function recordSurgeDemand(lat: number, lng: number, orderId: string): Promise<void> {
  const cell = geoCellKey(lat, lng);
  const key = REDIS_KEYS.surgeDemand(cell);
  const nowMs = Date.now();
  const windowStartMs = nowMs - 120_000;
  try {
    const pipeline = redis.pipeline();
    pipeline.zadd(key, nowMs, orderId);
    pipeline.zremrangebyscore(key, '-inf', windowStartMs);
    pipeline.expire(key, 300);
    await pipeline.exec();
  } catch {
    // Surge telemetry should never fail order transitions
  }
}

export async function registerOrderRoutes(app: FastifyInstance, hooks: OrderHooks = {}): Promise<void> {
  app.post(
    '/api/orders',
    {
      preHandler: [app.requireRoles('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string' },
            customer_id: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  qty: { type: 'number' },
                  quantity: { type: 'number' },
                  price: { type: 'number' },
                  unit_price: { type: 'number' },
                },
              },
            },
            total: { type: 'number', minimum: 0 },
            dropoff_lat: { type: 'number', minimum: -90, maximum: 90 },
            dropoff_lng: { type: 'number', minimum: -180, maximum: 180 },
            dropoff: {
              type: 'object',
              properties: {
                lat: { type: 'number', minimum: -90, maximum: 90 },
                lng: { type: 'number', minimum: -180, maximum: 180 },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const rawKey = request.headers['idempotency-key'];
      const idempotencyKey = Array.isArray(rawKey) ? rawKey[0]?.trim() : rawKey?.trim();
      if (!idempotencyKey) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }

      const body = request.body as {
        restaurant_id: string;
        customer_id?: string;
        items?: OrderItemInput[];
        total?: number;
        dropoff_lat?: number;
        dropoff_lng?: number;
        dropoff?: { lat?: number; lng?: number };
      };

      const actor = request.user;
      const customerId = actor.role === 'admin' && body.customer_id ? body.customer_id : actor.sub;

      // Check existing idempotency key first (fast path)
      const requestHash = hashPayload({
        restaurant_id: body.restaurant_id,
        items: body.items ?? [],
        total: body.total ?? null,
        dropoff_lat: body.dropoff_lat ?? body.dropoff?.lat ?? null,
        dropoff_lng: body.dropoff_lng ?? body.dropoff?.lng ?? null,
      });

      const existing = await pool.query<{
        request_hash: string;
        status_code: number;
        response_body: Record<string, unknown>;
      }>(
        `SELECT request_hash, status_code, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND key = $2`,
        [actor.sub, idempotencyKey],
      );

      if (existing.rows[0]) {
        if (existing.rows[0].request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency-Key was already used with a different request payload',
          );
        }
        reply.header('X-Idempotent-Replay', 'true');
        return reply.status(existing.rows[0].status_code).send(existing.rows[0].response_body);
      }

      // Fetch restaurant to validate existence & fallback dropoff coords if omitted
      const restRes = await pool.query<{ id: string; lat: number; lng: number }>(
        `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
        [body.restaurant_id],
      );
      const restaurant = restRes.rows[0];
      if (!restaurant) {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${body.restaurant_id} not found`);
      }

      const items = normalizeItems(body.items);
      const computedTotal = items.reduce((sum, item) => sum + item.qty * item.unit_price, 0);
      const total = Number((body.total !== undefined ? body.total : computedTotal).toFixed(2));
      if (!Number.isFinite(total) || total < 0) {
        throw new AppError(400, 'INVALID_TOTAL', 'Order total must be a non-negative number');
      }

      const dropoffLat = body.dropoff_lat ?? body.dropoff?.lat ?? restaurant.lat + 0.01;
      const dropoffLng = body.dropoff_lng ?? body.dropoff?.lng ?? restaurant.lng + 0.01;

      try {
        const created = await withTransaction(async (client) => {
          const orderRes = await client.query<{
            id: string;
            customer_id: string;
            restaurant_id: string;
            rider_id: string | null;
            status: OrderStatus;
            payment_status: string;
            total: string;
            items: unknown;
            dropoff_lat: number;
            dropoff_lng: number;
            created_at: Date;
          }>(
            `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, dropoff_lat, dropoff_lng)
             VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6)
             RETURNING id, customer_id, restaurant_id, rider_id, status, payment_status, total, items, dropoff_lat, dropoff_lng, created_at`,
            [customerId, restaurant.id, total, JSON.stringify(items), dropoffLat, dropoffLng],
          );
          const order = orderRes.rows[0]!;

          await client.query(
            `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason)
             VALUES ($1, NULL, 'PLACED', $2, $3, 'Order placed')`,
            [order.id, actor.sub, actor.role],
          );

          const responseBody = {
            id: order.id,
            customer_id: order.customer_id,
            restaurant_id: order.restaurant_id,
            rider_id: order.rider_id,
            status: order.status,
            payment_status: order.payment_status,
            total: Number(order.total),
            items: order.items,
            dropoff_lat: order.dropoff_lat,
            dropoff_lng: order.dropoff_lng,
            created_at: order.created_at.toISOString(),
          };

          await client.query(
            `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, response_body, order_id)
             VALUES ($1, $2, $3, 201, $4::jsonb, $5)`,
            [actor.sub, idempotencyKey, requestHash, JSON.stringify(responseBody), order.id],
          );

          return responseBody;
        });

        await publishOrderEvent(created.id, 'status_changed', {
          order_id: created.id,
          from_status: null,
          status: created.status,
        });

        return reply.status(201).send(created);
      } catch (err) {
        // Concurrent duplicate Idempotency-Key race: return winning transaction's response
        if (isPgError(err) && err.code === '23505') {
          const winner = await pool.query<{
            request_hash: string;
            status_code: number;
            response_body: Record<string, unknown>;
          }>(
            `SELECT request_hash, status_code, response_body
             FROM idempotency_keys
             WHERE user_id = $1 AND key = $2`,
            [actor.sub, idempotencyKey],
          );
          if (winner.rows[0]) {
            if (winner.rows[0].request_hash !== requestHash) {
              throw new AppError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different request payload',
              );
            }
            reply.header('X-Idempotent-Replay', 'true');
            return reply.status(winner.rows[0].status_code).send(winner.rows[0].response_body);
          }
        }
        throw err;
      }
    },
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order details including status, total, locations, and event timeline',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = await pool.query<{
        id: string;
        customer_id: string;
        restaurant_id: string;
        restaurant_owner_id: string;
        restaurant_name: string;
        restaurant_lat: number;
        restaurant_lng: number;
        rider_id: string | null;
        status: OrderStatus;
        payment_status: string;
        total: string;
        items: unknown;
        dropoff_lat: number;
        dropoff_lng: number;
        surge_multiplier: string;
        accepted_at: Date | null;
        ready_at: Date | null;
        assigned_at: Date | null;
        picked_up_at: Date | null;
        delivered_at: Date | null;
        cancelled_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT o.*, r.owner_id AS restaurant_owner_id, r.name AS restaurant_name,
                r.lat AS restaurant_lat, r.lng AS restaurant_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [id],
      );

      const order = res.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
      }

      const actor = request.user;
      const authorized =
        actor.role === 'admin' ||
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && order.restaurant_owner_id === actor.sub) ||
        (actor.role === 'rider' && order.rider_id === actor.rider_id);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const eventsRes = await pool.query(
        `SELECT from_status, to_status, actor_role, reason, metadata, created_at
         FROM order_events
         WHERE order_id = $1
         ORDER BY created_at ASC, id ASC`,
        [id],
      );

      return reply.send({
        id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: Number(order.total),
        customer_id: order.customer_id,
        restaurant_id: order.restaurant_id,
        restaurant_name: order.restaurant_name,
        restaurant_location: { lat: order.restaurant_lat, lng: order.restaurant_lng },
        dropoff_lat: order.dropoff_lat,
        dropoff_lng: order.dropoff_lng,
        dropoff_location: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        rider_id: order.rider_id,
        surge_multiplier: Number(order.surge_multiplier),
        items: order.items,
        timestamps: {
          created_at: order.created_at.toISOString(),
          accepted_at: order.accepted_at?.toISOString() ?? null,
          ready_at: order.ready_at?.toISOString() ?? null,
          assigned_at: order.assigned_at?.toISOString() ?? null,
          picked_up_at: order.picked_up_at?.toISOString() ?? null,
          delivered_at: order.delivered_at?.toISOString() ?? null,
          cancelled_at: order.cancelled_at?.toISOString() ?? null,
          updated_at: order.updated_at.toISOString(),
        },
        events: eventsRes.rows,
      });
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order state through the legal state machine',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            reason: { type: 'string', maxLength: 300 },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { status: nextStatus, reason } = request.body as { status: OrderStatus; reason?: string };
      const actor = request.user;

      const txResult = await withTransaction(async (client) => {
        const orderRes = await client.query<{
          id: string;
          customer_id: string;
          restaurant_id: string;
          restaurant_owner_id: string;
          restaurant_lat: number;
          restaurant_lng: number;
          rider_id: string | null;
          status: OrderStatus;
          payment_status: string;
          total: string;
        }>(
          `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status, o.total,
                  r.owner_id AS restaurant_owner_id, r.lat AS restaurant_lat, r.lng AS restaurant_lng
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [id],
        );

        const order = orderRes.rows[0];
        if (!order) {
          throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
        }

        // Ownership checks
        if (actor.role === 'customer' && order.customer_id !== actor.sub) {
          throw new AppError(403, 'FORBIDDEN', 'Customer can only act on their own order');
        }
        if (actor.role === 'restaurant' && order.restaurant_owner_id !== actor.sub) {
          throw new AppError(403, 'FORBIDDEN', 'Restaurant can only update its own orders');
        }
        if (actor.role === 'rider' && order.rider_id !== actor.rider_id) {
          throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update delivery status');
        }

        if (!isLegalTransition(order.status, nextStatus)) {
          throw new AppError(
            409,
            'INVALID_STATE_TRANSITION',
            `Illegal transition from ${order.status} to ${nextStatus}`,
            { from: order.status, to: nextStatus },
          );
        }

        if (!canRolePerformTransition(actor.role, order.status, nextStatus)) {
          throw new AppError(
            403,
            'FORBIDDEN_TRANSITION',
            `Role '${actor.role}' cannot transition order from ${order.status} to ${nextStatus}`,
          );
        }

        if (nextStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
          throw new AppError(
            409,
            'PAYMENT_REQUIRED',
            'Order cannot be accepted until payment succeeds',
            { payment_status: order.payment_status },
          );
        }

        const timestampColMap: Partial<Record<OrderStatus, string>> = {
          ACCEPTED: 'accepted_at',
          READY: 'ready_at',
          PICKED_UP: 'picked_up_at',
          DELIVERED: 'delivered_at',
          CANCELLED: 'cancelled_at',
        };
        const tsCol = timestampColMap[nextStatus];
        const tsClause = tsCol ? `, ${tsCol} = NOW()` : '';

        await client.query(
          `UPDATE orders SET status = $1, updated_at = NOW() ${tsClause} WHERE id = $2`,
          [nextStatus, id],
        );

        let releaseRiderId: string | null = null;

        if (nextStatus === 'CANCELLED') {
          await client.query(
            `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW()
             WHERE order_id = $1 AND status = 'PENDING'`,
            [id],
          );
          if (order.rider_id) {
            releaseRiderId = order.rider_id;
            await client.query(
              `UPDATE riders SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1`,
              [order.rider_id],
            );
          }
        }

        if (nextStatus === 'DELIVERED' && order.rider_id) {
          releaseRiderId = order.rider_id;
          await client.query(
            `UPDATE riders SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1`,
            [order.rider_id],
          );
        }

        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, order.status, nextStatus, actor.sub, actor.role, reason ?? null],
        );

        return {
          id: order.id,
          fromStatus: order.status,
          status: nextStatus,
          total: Number(order.total),
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          restaurant_lat: order.restaurant_lat,
          restaurant_lng: order.restaurant_lng,
          releaseRiderId,
        };
      });

      // Side effects strictly AFTER transaction commit
      if (txResult.releaseRiderId) {
        await redis.srem(REDIS_KEYS.riderOrders(txResult.releaseRiderId), txResult.id);
      }

      await publishOrderEvent(txResult.id, 'status_changed', {
        order_id: txResult.id,
        from_status: txResult.fromStatus,
        status: txResult.status,
        rider_id: txResult.rider_id,
        reason: reason ?? null,
      });

      if (txResult.status === 'READY') {
        await recordSurgeDemand(txResult.restaurant_lat, txResult.restaurant_lng, txResult.id);
        if (hooks.onOrderReady) {
          await hooks.onOrderReady(txResult.id);
        }
      }

      return reply.send({
        id: txResult.id,
        status: txResult.status,
        previous_status: txResult.fromStatus,
        payment_status: txResult.payment_status,
        total: txResult.total,
        rider_id: txResult.rider_id,
      });
    },
  );
}
