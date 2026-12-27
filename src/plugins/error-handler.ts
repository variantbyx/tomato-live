import type { FastifyInstance, FastifyError } from 'fastify';
import { AppError, isPgError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        request_id: request.id,
      },
    });
  });

  app.setErrorHandler((error: FastifyError | AppError | Error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
          request_id: request.id,
        },
      });
    }

    const fastifyErr = error as FastifyError;

    if (fastifyErr.validation) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: fastifyErr.message || 'Request validation failed',
          details: fastifyErr.validation,
          request_id: request.id,
        },
      });
    }

    if (
      fastifyErr.statusCode === 429 ||
      (typeof error === 'object' &&
        error !== null &&
        'error' in error &&
        (error as { error?: { code?: string } }).error?.code === 'RATE_LIMITED')
    ) {
      const existingMsg =
        typeof error === 'object' &&
        error !== null &&
        'error' in error &&
        typeof (error as { error?: { message?: unknown } }).error?.message === 'string'
          ? (error as { error: { message: string } }).error.message
          : 'Too many requests, please retry shortly';
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: existingMsg,
          request_id: request.id,
        },
      });
    }

    if (fastifyErr.code?.startsWith('FST_JWT_')) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or missing authentication token',
          request_id: request.id,
        },
      });
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code || 'BAD_REQUEST',
          message: fastifyErr.message,
          request_id: request.id,
        },
      });
    }

    if (isPgError(error) && error.code === '22P02') {
      return reply.status(400).send({
        error: {
          code: 'INVALID_IDENTIFIER',
          message: 'Malformed identifier format (expected UUID)',
          request_id: request.id,
        },
      });
    }

    logger.error({ err: error, request_id: request.id, url: request.url }, 'Unhandled server error');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        request_id: request.id,
      },
    });
  });
}
