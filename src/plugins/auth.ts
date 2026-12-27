import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import type { UserRole } from '../types/fastify.js';

const authPluginFn: FastifyPluginAsync = async (app: FastifyInstance) => {
  await app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: '24h' },
  });

  app.decorate('authenticate', async (request: FastifyRequest, _reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or missing bearer token');
    }
  });

  app.decorate('requireRoles', (...roles: UserRole[]) => {
    return async (request: FastifyRequest, _reply: FastifyReply) => {
      try {
        await request.jwtVerify();
      } catch {
        throw new AppError(401, 'UNAUTHORIZED', 'Invalid or missing bearer token');
      }
      if (!roles.includes(request.user.role)) {
        throw new AppError(403, 'FORBIDDEN', `Role '${request.user.role}' is not authorized for this action`, {
          allowed_roles: roles,
        });
      }
    };
  });
};

// Encapsulation skip so authenticate/requireRoles/jwt decorators are available globally
export const authPlugin: FastifyPluginAsync = Object.assign(authPluginFn, {
  [Symbol.for('skip-override')]: true,
});
