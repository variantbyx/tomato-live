import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { withTransaction, pool } from '../../db/pool.js';
import { AppError, isPgError } from '../../lib/errors.js';
import type { UserRole } from '../../types/fastify.js';

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user account',
        body: {
          type: 'object',
          required: ['name', 'email', 'password', 'role'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 6, maxLength: 128 },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            capacity: { type: 'integer', minimum: 1, maximum: 10 },
            restaurant_name: { type: 'string', minLength: 1, maxLength: 120 },
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        name: string;
        email: string;
        password: string;
        role: UserRole;
        capacity?: number;
        restaurant_name?: string;
        lat?: number;
        lng?: number;
      };

      const passwordHash = await bcrypt.hash(body.password, 10);

      try {
        const result = await withTransaction(async (client) => {
          const userRes = await client.query<{ id: string; role: UserRole; name: string; email: string }>(
            `INSERT INTO users (role, name, email, password_hash)
             VALUES ($1, $2, $3, $4)
             RETURNING id, role, name, email`,
            [body.role, body.name, body.email.toLowerCase(), passwordHash],
          );
          const user = userRes.rows[0]!;

          let riderId: string | undefined;
          let restaurantId: string | undefined;

          if (body.role === 'rider') {
            const riderRes = await client.query<{ id: string }>(
              `INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id`,
              [user.id, body.capacity ?? 2],
            );
            riderId = riderRes.rows[0]!.id;
          } else if (body.role === 'restaurant') {
            const restRes = await client.query<{ id: string }>(
              `INSERT INTO restaurants (owner_id, name, lat, lng)
               VALUES ($1, $2, $3, $4)
               RETURNING id`,
              [user.id, body.restaurant_name ?? body.name, body.lat ?? 12.9716, body.lng ?? 77.5946],
            );
            restaurantId = restRes.rows[0]!.id;
          }

          return { user, riderId, restaurantId };
        });

        const token = app.jwt.sign({
          sub: result.user.id,
          role: result.user.role,
          email: result.user.email,
          ...(result.riderId ? { rider_id: result.riderId } : {}),
          ...(result.restaurantId ? { restaurant_id: result.restaurantId } : {}),
        });

        return reply.status(201).send({
          user: {
            id: result.user.id,
            name: result.user.name,
            email: result.user.email,
            role: result.user.role,
            ...(result.riderId ? { rider_id: result.riderId } : {}),
            ...(result.restaurantId ? { restaurant_id: result.restaurantId } : {}),
          },
          token,
        });
      } catch (err) {
        if (isPgError(err) && err.code === '23505') {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as { email: string; password: string };

      const userRes = await pool.query<{
        id: string;
        role: UserRole;
        name: string;
        email: string;
        password_hash: string;
      }>(`SELECT id, role, name, email, password_hash FROM users WHERE email = $1`, [body.email.toLowerCase()]);

      const user = userRes.rows[0];
      if (!user) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const valid = await bcrypt.compare(body.password, user.password_hash);
      if (!valid) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      let riderId: string | undefined;
      let restaurantId: string | undefined;

      if (user.role === 'rider') {
        const res = await pool.query<{ id: string }>(`SELECT id FROM riders WHERE user_id = $1`, [user.id]);
        riderId = res.rows[0]?.id;
      } else if (user.role === 'restaurant') {
        const res = await pool.query<{ id: string }>(`SELECT id FROM restaurants WHERE owner_id = $1 LIMIT 1`, [
          user.id,
        ]);
        restaurantId = res.rows[0]?.id;
      }

      const token = app.jwt.sign({
        sub: user.id,
        role: user.role,
        email: user.email,
        ...(riderId ? { rider_id: riderId } : {}),
        ...(restaurantId ? { restaurant_id: restaurantId } : {}),
      });

      return reply.send({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          ...(riderId ? { rider_id: riderId } : {}),
          ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        },
        token,
      });
    },
  );
}
