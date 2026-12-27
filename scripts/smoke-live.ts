/**
 * Live end-to-end smoke test verifying every required contract endpoint and test hook.
 *
 * Usage:
 *   BASE_URL=https://your-app.railway.app PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run smoke
 */
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

function signWebhook(rawBody: string, ts = Math.floor(Date.now() / 1000)): string {
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : {}) as T };
}

async function main(): Promise<void> {
  console.log(`Smoke testing ${BASE_URL} ...`);

  // 1. Health + Docs
  const health = await req<{ status: string }>('/health');
  assert.equal(health.status, 200, 'GET /health should return 200');
  const docs = await fetch(`${BASE_URL}/docs`);
  assert.equal(docs.status, 200, 'GET /docs should return 200');
  console.log('✓ /health and /docs OK');

  // 2. Eval actors hook
  const actors = await req<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({ riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 }),
  });
  assert.equal(actors.status, 201);
  const rider = actors.data.riders[0]!;
  const rest = actors.data.restaurants[0]!;
  const cust = actors.data.customers[0]!;
  console.log('✓ POST /api/eval/actors OK');

  // 3. Idempotent order creation
  const idemKey = `smoke-${Date.now()}`;
  const orderBody = {
    restaurant_id: rest.id,
    items: [{ name: 'Masala Dosa', qty: 2, unit_price: 125 }],
    dropoff_lat: 12.9816,
    dropoff_lng: 77.6046,
  };
  const o1 = await req<{ id: string; status: string; total: number }>('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': idemKey },
    body: JSON.stringify(orderBody),
  });
  const o2 = await req<{ id: string; status: string; total: number }>('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': idemKey },
    body: JSON.stringify(orderBody),
  });
  assert.equal(o1.status, 201);
  assert.equal(o1.data.id, o2.data.id, 'Duplicate Idempotency-Key must return same order id');
  const orderId = o1.data.id;
  console.log('✓ POST /api/orders idempotency OK');

  // 4. Forged webhook rejected, valid webhook accepted, replay deduplicated
  const whRaw = JSON.stringify({
    id: `evt-smoke-${Date.now()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: o1.data.total },
  });
  const forged = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
    body: whRaw,
  });
  assert.equal(forged.status, 401, 'Forged webhook must return 401');

  const validSig = signWebhook(whRaw);
  const whOk = await req<{ status: string }>('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': validSig },
    body: whRaw,
  });
  assert.equal(whOk.status, 200);
  assert.equal(whOk.data.status, 'ACCEPTED');

  const whReplay = await req<{ duplicate: boolean }>('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': validSig },
    body: whRaw,
  });
  assert.equal(whReplay.status, 200);
  assert.equal(whReplay.data.duplicate, true);
  console.log('✓ POST /api/payments/webhook (forgery, valid, replay) OK');

  // 5. Location ping + mark READY + wait for dispatch offer
  const ping = await req(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ lat: 12.9718, lng: 77.5948, speed_kmh: 24 }),
  });
  assert.equal(ping.status, 200);

  const ready = await req(`/api/orders/${orderId}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rest.token}` },
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.equal(ready.status, 200);

  let foundOffer: { offer_id: string; order_id: string; rider: typeof rider } | null = null;
  for (let i = 0; i < 20; i++) {
    for (const r of actors.data.riders) {
      const offersRes = await req<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${r.id}/offers`,
        { headers: { Authorization: `Bearer ${r.token}` } },
      );
      const match = offersRes.data.offers?.find((o) => o.order_id === orderId);
      if (match) {
        foundOffer = { ...match, rider: r };
        break;
      }
    }
    if (foundOffer) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(foundOffer, 'Async dispatch worker should deliver an offer');
  console.log('✓ Async dispatch + GET /api/riders/:id/offers OK');

  // 6. Accept offer + verify SSE snapshot + AI support grounded response
  const accept = await req(`/api/riders/${foundOffer.rider.id}/offers/${foundOffer.offer_id}/accept`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${foundOffer.rider.token}` },
  });
  assert.equal(accept.status, 200);

  const sseRes = await fetch(`${BASE_URL}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${cust.token}` },
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body?.getReader();
  assert.ok(reader);
  const chunk = await reader.read();
  const sseText = new TextDecoder().decode(chunk.value);
  assert.ok(sseText.includes('event: snapshot'), 'SSE stream should emit snapshot event');
  await reader.cancel();
  console.log('✓ GET /api/orders/:id/track SSE snapshot OK');

  const support = await req<{ order_status: string; grounded: boolean; answer: string }>('/api/support/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cust.token}` },
    body: JSON.stringify({ order_id: orderId, question: 'Where is my order?' }),
  });
  assert.equal(support.status, 200);
  assert.equal(support.data.grounded, true);
  assert.equal(support.data.order_status, 'READY');
  console.log('✓ POST /api/support/ask grounded response OK');

  // 7. Complete order
  await req(`/api/orders/${orderId}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${foundOffer.rider.token}` },
    body: JSON.stringify({ status: 'PICKED_UP' }),
  });
  const del = await req<{ status: string }>(`/api/orders/${orderId}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${foundOffer.rider.token}` },
    body: JSON.stringify({ status: 'DELIVERED' }),
  });
  assert.equal(del.data.status, 'DELIVERED');
  console.log('✓ Full order lifecycle complete — ALL SMOKE CHECKS PASSED!');
}

main().catch((err) => {
  console.error('Smoke test FAILED:', err);
  process.exit(1);
});
