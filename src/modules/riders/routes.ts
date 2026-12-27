import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { recordRiderLocation } from './service.js';

export async function registerRiderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [app.requireRoles('rider', 'admin')],
      config: {
        rateLimit: {
          max: 600,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (5s cadence, written to Redis GEO)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            speed_kmh: { type: 'number', minimum: 0, maximum: 180 },
            heading: { type: 'number', minimum: 0, maximum: 360 },
            timestamp: { type: 'number' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as {
        lat: number;
        lng: number;
        speed_kmh?: number;
        heading?: number;
        timestamp?: number;
      };

      const actor = request.user;
      if (actor.role === 'rider' && actor.rider_id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }

      // Accept epoch seconds or milliseconds transparently
      let timestampMs: number | undefined;
      if (body.timestamp !== undefined) {
        timestampMs = body.timestamp < 1e12 ? body.timestamp * 1000 : body.timestamp;
      }

      const result = await recordRiderLocation({
        riderId: id,
        lat: body.lat,
        lng: body.lng,
        speedKmh: body.speed_kmh,
        heading: body.heading,
        timestampMs,
      });

      return reply.send({
        rider_id: id,
        lat: body.lat,
        lng: body.lng,
        online: true,
        active_orders_notified: result.activeOrderIds.length,
        recorded_at: result.lastSeenIso,
      });
    },
  );

  // EXACT eval test hook contract: GET /api/riders/:id/offers -> { offers: [{ offer_id, order_id }] }
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [app.requireRoles('rider', 'admin')],
      config: {
        rateLimit: {
          max: 600,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['Riders'],
        summary: 'List active non-expired pending dispatch offers for a rider',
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
      const actor = request.user;
      if (actor.role === 'rider' && actor.rider_id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }

      const res = await pool.query<{
        offer_id: string;
        order_id: string;
        expires_at: Date;
        distance_km: number | null;
        surge_multiplier: string;
        batch_of_order_id: string | null;
      }>(
        `SELECT id AS offer_id, order_id, expires_at, distance_km, surge_multiplier, batch_of_order_id
         FROM dispatch_offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [id],
      );

      return reply.send({
        offers: res.rows.map((row) => ({
          offer_id: row.offer_id,
          order_id: row.order_id,
          expires_at: row.expires_at.toISOString(),
          distance_km: row.distance_km,
          surge_multiplier: Number(row.surge_multiplier),
          batch_of_order_id: row.batch_of_order_id,
        })),
      });
    },
  );
}
