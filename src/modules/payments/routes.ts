import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { AppError, isPgError } from '../../lib/errors.js';
import { publishOrderEvent } from '../../redis/client.js';

export interface ParsedSignature {
  timestamp: number;
  signatureHex: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignature | null {
  if (!headerValue) return null;
  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') tStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    return null;
  }

  return { timestamp: Number(tStr), signatureHex: v1.toLowerCase() };
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const payload = `${timestamp}.${rawBody.toString('utf8')}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyWebhookSignature(params: {
  secret: string;
  headerValue: string | undefined;
  rawBody: Buffer;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): { ok: true; timestamp: number } | { ok: false; code: 'INVALID_SIGNATURE' | 'SIGNATURE_EXPIRED'; message: string } {
  const parsed = parseSignatureHeader(params.headerValue);
  if (!parsed) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Missing or malformed X-Signature header' };
  }

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? env.WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(nowSec - parsed.timestamp) > tolerance) {
    return {
      ok: false,
      code: 'SIGNATURE_EXPIRED',
      message: `Webhook timestamp outside ±${tolerance}s tolerance window`,
    };
  }

  const expectedHex = computeWebhookSignature(params.secret, parsed.timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Webhook HMAC signature verification failed' };
  }

  return { ok: true, timestamp: parsed.timestamp };
}

interface PaymentWebhookBody {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

/**
 * Encapsulated Fastify plugin so the raw Buffer content-type parser
 * applies strictly to POST /api/payments/webhook without affecting other JSON routes.
 */
export const paymentWebhookPlugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (raw-body HMAC-SHA256 + idempotent replay guard)',
        headers: {
          type: 'object',
          properties: {
            'x-signature': {
              type: 'string',
              description: 't=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>',
            },
          },
        },
        body: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                order_id: { type: 'string' },
                amount: { type: 'number' },
              },
            },
          },
        },
      },
      // Skip Fastify schema body validation before raw buffer HMAC check
      attachValidation: true,
    },
    async (request, reply) => {
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));

      const rawHeader = request.headers['x-signature'];
      const sigHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

      const check = verifyWebhookSignature({
        secret: env.PAYMENT_WEBHOOK_SECRET,
        headerValue: sigHeader,
        rawBody,
      });

      if (!check.ok) {
        throw new AppError(401, check.code, check.message);
      }

      let payload: PaymentWebhookBody;
      try {
        payload = JSON.parse(rawBody.toString('utf8')) as PaymentWebhookBody;
      } catch {
        throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
      }

      if (
        !payload ||
        typeof payload.id !== 'string' ||
        !payload.id.trim() ||
        typeof payload.type !== 'string' ||
        !payload.data ||
        typeof payload.data.order_id !== 'string' ||
        typeof payload.data.amount !== 'number' ||
        !Number.isFinite(payload.data.amount)
      ) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid payment webhook event schema');
      }

      try {
        const outcome = await withTransaction(async (client) => {
          // Record event id first inside transaction for atomic idempotency/replay guard
          await client.query(
            `INSERT INTO payment_events (event_id, order_id, event_type, amount, payload)
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [payload.id, payload.data.order_id, payload.type, payload.data.amount, JSON.stringify(payload)],
          );

          const orderRes = await client.query<{
            id: string;
            status: string;
            payment_status: string;
            total: string;
          }>(`SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE`, [
            payload.data.order_id,
          ]);

          const order = orderRes.rows[0];
          if (!order) {
            throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${payload.data.order_id} not found`);
          }

          const orderTotal = Number(order.total);
          if (Math.abs(orderTotal - payload.data.amount) > 0.01) {
            throw new AppError(
              400,
              'AMOUNT_MISMATCH',
              `Payment amount ${payload.data.amount} does not match order total ${orderTotal}`,
              { expected: orderTotal, received: payload.data.amount },
            );
          }

          if (payload.type === 'payment.succeeded') {
            let nextStatus = order.status;
            const autoAccept = order.status === 'PLACED';
            if (autoAccept) {
              nextStatus = 'ACCEPTED';
              await client.query(
                `UPDATE orders
                 SET payment_status = 'PAID', status = 'ACCEPTED', accepted_at = NOW(), updated_at = NOW()
                 WHERE id = $1`,
                [order.id],
              );
              await client.query(
                `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason, metadata)
                 VALUES ($1, 'PLACED', 'ACCEPTED', 'payment_webhook', 'admin', 'Payment succeeded', $2::jsonb)`,
                [order.id, JSON.stringify({ event_id: payload.id, amount: payload.data.amount })],
              );
            } else {
              await client.query(
                `UPDATE orders SET payment_status = 'PAID', updated_at = NOW() WHERE id = $1`,
                [order.id],
              );
            }
            return {
              orderId: order.id,
              previousStatus: order.status,
              status: nextStatus,
              paymentStatus: 'PAID',
              autoAccepted: autoAccept,
            };
          }

          if (payload.type === 'payment.failed') {
            if (order.payment_status !== 'PAID') {
              await client.query(
                `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW() WHERE id = $1`,
                [order.id],
              );
            }
            return {
              orderId: order.id,
              previousStatus: order.status,
              status: order.status,
              paymentStatus: order.payment_status === 'PAID' ? 'PAID' : 'FAILED',
              autoAccepted: false,
            };
          }

          return {
            orderId: order.id,
            previousStatus: order.status,
            status: order.status,
            paymentStatus: order.payment_status,
            autoAccepted: false,
          };
        });

        if (outcome.autoAccepted) {
          await publishOrderEvent(outcome.orderId, 'status_changed', {
            order_id: outcome.orderId,
            from_status: outcome.previousStatus,
            status: outcome.status,
            payment_status: outcome.paymentStatus,
          });
        }

        return reply.status(200).send({
          received: true,
          duplicate: false,
          event_id: payload.id,
          order_id: outcome.orderId,
          status: outcome.status,
          payment_status: outcome.paymentStatus,
        });
      } catch (err) {
        if (isPgError(err) && err.code === '23505') {
          reply.header('X-Idempotent-Replay', 'true');
          return reply.status(200).send({
            received: true,
            duplicate: true,
            event_id: payload.id,
            order_id: payload.data.order_id,
          });
        }
        throw err;
      }
    },
  );
};
