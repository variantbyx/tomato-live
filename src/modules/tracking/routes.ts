import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { estimateOrderEta } from '../../lib/geo.js';
import { subscribeOrderEvents } from '../../redis/client.js';
import { getRiderLocationSnapshot } from '../riders/service.js';
import type { AuthTokenPayload } from '../../types/fastify.js';

function writeSseEvent(stream: NodeJS.WritableStream, event: string, data: unknown): void {
  stream.write(`event: ${event}\n`);
  stream.write(`data: ${JSON.stringify(data)}\n\n`);
}

export async function registerTrackingRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        description:
          'Streams snapshot, status_changed, rider_assigned, location_updated, eta_updated, offer_created, and offer_expired events. Accepts Bearer JWT header or ?token=<jwt> query param for browser EventSource compatibility.',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        querystring: {
          type: 'object',
          properties: {
            token: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { token?: string };

      // Support either Authorization: Bearer <jwt> or ?token=<jwt>
      let actor: AuthTokenPayload;
      try {
        if (request.headers.authorization) {
          actor = await request.jwtVerify<AuthTokenPayload>();
        } else if (query.token) {
          actor = app.jwt.verify<AuthTokenPayload>(query.token);
        } else {
          throw new Error('Missing token');
        }
      } catch {
        throw new AppError(401, 'UNAUTHORIZED', 'Valid JWT required via Authorization header or ?token= param');
      }

      const res = await pool.query<{
        id: string;
        customer_id: string;
        restaurant_owner_id: string;
        rider_id: string | null;
        status: string;
        payment_status: string;
        total: string;
        dropoff_lat: number;
        dropoff_lng: number;
        rest_lat: number;
        rest_lng: number;
        updated_at: Date;
      }>(
        `SELECT o.id, o.customer_id, o.rider_id, o.status, o.payment_status, o.total,
                o.dropoff_lat, o.dropoff_lng, o.updated_at,
                r.owner_id AS restaurant_owner_id, r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [id],
      );

      const order = res.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
      }

      const authorized =
        actor.role === 'admin' ||
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && order.restaurant_owner_id === actor.sub) ||
        (actor.role === 'rider' && order.rider_id === actor.rider_id);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to track this order');
      }

      const riderLocation = order.rider_id ? await getRiderLocationSnapshot(order.rider_id) : null;
      const eta = estimateOrderEta({
        status: order.status,
        restaurant: { lat: order.rest_lat, lng: order.rest_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
        riderSpeedKmh: riderLocation?.speed_kmh ?? null,
      });

      // Hijack reply to manage SSE lifecycle cleanly
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      raw.flushHeaders?.();

      writeSseEvent(raw, 'snapshot', {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: Number(order.total),
        rider_id: order.rider_id,
        rider_location: riderLocation,
        restaurant_location: { lat: order.rest_lat, lng: order.rest_lng },
        dropoff_location: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        eta,
        updated_at: order.updated_at.toISOString(),
      });

      const unsubscribe = await subscribeOrderEvents(order.id, (rawJson) => {
        if (raw.writableEnded || raw.destroyed) return;
        try {
          const parsed = JSON.parse(rawJson) as { event: string; data: unknown };
          writeSseEvent(raw, parsed.event, parsed.data);
        } catch {
          // Ignore malformed pubsub messages
        }
      });

      const keepAlive = setInterval(() => {
        if (raw.writableEnded || raw.destroyed) return;
        raw.write(': keepalive\n\n');
      }, 15_000);
      keepAlive.unref();

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(keepAlive);
        void unsubscribe();
      };

      request.raw.on('close', cleanup);
      request.raw.on('aborted', cleanup);
      raw.on('close', cleanup);
    },
  );
}
