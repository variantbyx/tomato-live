import type { FastifyInstance } from 'fastify';
import { AppError } from '../../lib/errors.js';
import { acceptOffer, rejectOffer } from './engine.js';
import { computeSurgeInfo } from './scoring.js';

export async function registerDispatchRoutes(app: FastifyInstance): Promise<void> {
  // Exact contract: POST /api/riders/:id/offers/:offerId/accept
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [app.requireRoles('rider', 'admin')],
      config: {
        rateLimit: {
          max: 600,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['Dispatch'],
        summary: 'Accept a dispatch offer atomically (race-safe, enforces 30s timeout & capacity)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      const actor = request.user;
      if (actor.role === 'rider' && actor.rider_id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }

      const accepted = await acceptOffer({
        riderId: id,
        offerId,
        actorUserId: actor.sub,
      });

      return reply.send(accepted);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: [app.requireRoles('rider', 'admin')],
      config: {
        rateLimit: {
          max: 600,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['Dispatch'],
        summary: 'Reject a pending dispatch offer and immediately re-dispatch to next rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      const actor = request.user;
      if (actor.role === 'rider' && actor.rider_id !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only reject their own offers');
      }

      const rejected = await rejectOffer({ riderId: id, offerId });
      return reply.send(rejected);
    },
  );

  // Bonus: Surge awareness endpoint
  app.get(
    '/api/dispatch/surge',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'Get current local demand/supply surge multiplier near a coordinate (bonus)',
        querystring: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
      },
    },
    async (request, reply) => {
      const { lat, lng } = request.query as { lat: number; lng: number };
      const surge = await computeSurgeInfo(lat, lng);
      return reply.send(surge);
    },
  );
}
