import '@fastify/jwt';
import type { FastifyRequest, FastifyReply } from 'fastify';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
  rider_id?: string;
  restaurant_id?: string;
  email?: string;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthTokenPayload;
    user: AuthTokenPayload;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRoles: (...roles: UserRole[]) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}
