import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import {
  classifyDelayReason,
  collectOrderFacts,
  toolGetDispatchInfo,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderEta,
  type DelayClassification,
  type OrderFacts,
} from './tools.js';

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_order_status',
        description: 'Fetch the exact current order status, payment status, rider assignment, and timestamps from PostgreSQL.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_order_timeline',
        description: 'Fetch the chronological audit log of status transitions for an order.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_dispatch_info',
        description: 'Fetch real dispatch offer counts including pending, expired, and rejected offers.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_rider_eta',
        description: 'Fetch the assigned rider online status, latest Redis GPS location, and computed ETA.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      },
    ],
  },
];

async function executeTool(name: string, orderId: string): Promise<unknown> {
  switch (name) {
    case 'get_order_status':
      return toolGetOrderStatus(orderId);
    case 'get_order_timeline':
      return toolGetOrderTimeline(orderId);
    case 'get_dispatch_info':
      return toolGetDispatchInfo(orderId);
    case 'get_rider_eta':
      return toolGetRiderEta(orderId);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: { result: unknown } };
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
}

async function askGeminiWithTools(params: {
  orderId: string;
  question: string;
  delay: DelayClassification;
}): Promise<{ answer: string; toolsCalled: string[] } | null> {
  if (!env.GEMINI_API_KEY) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
  const toolsCalled: string[] = [];

  const contents: Array<{ role: string; parts: GeminiPart[] }> = [
    {
      role: 'user',
      parts: [
        {
          text: `Order ID: ${params.orderId}\nCustomer question: ${params.question}\nPre-classified ops delay code: ${params.delay.code}\nUse the provided tools first to verify real order status, timeline, dispatch info, and ETA before answering.`,
        },
      ],
    },
  ];

  const systemInstruction = {
    parts: [
      {
        text:
          'You are Tomato Live support. ALWAYS call the provided read-only tools before stating any fact about an order. ' +
          'NEVER invent, guess, or assume an order status, ETA, rider status, or delay reason that was not returned by a tool. ' +
          'Keep your reply concise (2-4 sentences), include the exact status from tool data, and explain any delay strictly from tool evidence.',
      },
    ],
  };

  for (let round = 0; round < 4; round++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: systemInstruction,
          contents,
          tools: GEMINI_TOOLS,
          generationConfig: { temperature: 0.1, maxOutputTokens: 300 },
        }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        logger.warn({ status: resp.status }, 'Gemini API returned non-OK status; using grounded fallback');
        return null;
      }

      const data = (await resp.json()) as GeminiResponse;
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const fnCalls = parts.filter((p) => p.functionCall);

      if (fnCalls.length === 0) {
        const text = parts
          .map((p) => p.text ?? '')
          .join('')
          .trim();
        if (!text) return null;
        return { answer: text, toolsCalled };
      }

      contents.push({ role: 'model', parts });

      const responseParts: GeminiPart[] = [];
      for (const call of fnCalls) {
        const name = call.functionCall!.name;
        toolsCalled.push(name);
        // Always scope tool execution to the authorized orderId from the request
        const result = await executeTool(name, params.orderId);
        responseParts.push({
          functionResponse: {
            name,
            response: { result },
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    } catch (err) {
      logger.warn({ err }, 'Gemini support call failed; falling back to grounded template');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

export function buildGroundedFallbackAnswer(facts: OrderFacts, delay: DelayClassification): string {
  const parts: string[] = [`Your order is currently **${facts.status}** (payment: ${facts.payment_status}).`];

  if (facts.status === 'DELIVERED') {
    parts.push(`It was delivered${facts.delivered_at ? ` at ${facts.delivered_at}` : ''}.`);
  } else if (facts.status === 'CANCELLED') {
    parts.push(`It was cancelled${facts.cancelled_at ? ` at ${facts.cancelled_at}` : ''}.`);
  } else {
    if (facts.eta.eta_seconds > 0) {
      parts.push(
        `Estimated arrival: about ${facts.eta.eta_minutes} minute(s) (${facts.eta.distance_km} km, phase: ${facts.eta.phase}).`,
      );
    }
    if (facts.rider_id) {
      parts.push(
        `Assigned rider status: ${facts.rider_online ? 'online and sending live location updates' : 'currently offline (no ping in 60s)'}.`,
      );
    }
    parts.push(`Reason/update (${delay.code}): ${delay.summary}`);
  }

  return parts.join(' ');
}

export async function registerSupportRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/support/ask',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Support'],
        summary: 'Ask AI support about an order (strictly grounded via real tool calls)',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['order_id', 'question'],
          properties: {
            order_id: { type: 'string' },
            question: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const { order_id: orderId, question } = request.body as { order_id: string; question: string };
      const actor = request.user;

      const ownerRes = await pool.query<{ customer_id: string; owner_id: string }>(
        `SELECT o.customer_id, r.owner_id
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId],
      );
      const owner = ownerRes.rows[0];
      if (!owner) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      const authorized =
        actor.role === 'admin' ||
        (actor.role === 'customer' && owner.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && owner.owner_id === actor.sub);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to query support for this order');
      }

      const facts = await collectOrderFacts(orderId);
      if (!facts) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      const delay = classifyDelayReason(facts);

      const llmResult = await askGeminiWithTools({ orderId, question, delay });
      const usedFallback = llmResult === null || llmResult.toolsCalled.length === 0;

      const answer = usedFallback ? buildGroundedFallbackAnswer(facts, delay) : llmResult.answer;
      const toolsCalled = usedFallback
        ? ['get_order_status', 'get_order_timeline', 'get_dispatch_info', 'get_rider_eta']
        : llmResult.toolsCalled;

      return reply.send({
        order_id: orderId,
        answer,
        order_status: facts.status,
        payment_status: facts.payment_status,
        eta_seconds: facts.eta.eta_seconds,
        eta_minutes: facts.eta.eta_minutes,
        delay_reason: delay,
        tools_called: toolsCalled,
        grounded: true,
        model_mode: usedFallback ? 'deterministic_fallback' : 'llm_tool_call',
      });
    },
  );

  // Ops endpoint: classify delay reasons for active orders
  app.get(
    '/api/ops/delays',
    {
      preHandler: [app.requireRoles('admin')],
      schema: {
        tags: ['Support'],
        summary: 'Classify active order delays for operations teams (admin only)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const activeRes = await pool.query<{ id: string }>(
        `SELECT id FROM orders
         WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
         ORDER BY created_at ASC
         LIMIT 200`,
      );

      const grouped: Record<string, Array<{ order_id: string; status: string; summary: string; evidence: string[] }>> =
        {};

      for (const row of activeRes.rows) {
        const facts = await collectOrderFacts(row.id);
        if (!facts) continue;
        const delay = classifyDelayReason(facts);
        const list = grouped[delay.code] ?? [];
        list.push({
          order_id: facts.order_id,
          status: facts.status,
          summary: delay.summary,
          evidence: delay.evidence,
        });
        grouped[delay.code] = list;
      }

      return reply.send({
        total_active_orders: activeRes.rows.length,
        by_reason: grouped,
        generated_at: new Date().toISOString(),
      });
    },
  );
}
