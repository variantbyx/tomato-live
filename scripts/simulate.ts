/**
 * Tomato Live Load Simulator (G2)
 * Spawns 100 moving riders and creates 200 orders against a running server.
 * Asserts ZERO double assignments and ZERO rider capacity violations.
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
 */
import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 200);
const CENTER = { lat: 12.9716, lng: 77.5946 };

interface ActorRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  active: number;
}

interface Actor {
  id: string;
  token: string;
}

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) break;
      await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
}

async function main(): Promise<void> {
  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(`Target: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders`);

  const startedAt = Date.now();
  const actorsRes = await api<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: 10,
      customers: 50,
      near: CENTER,
      rider_capacity: 2,
    }),
  });

  if (actorsRes.status !== 201 && actorsRes.status !== 200) {
    throw new Error(`eval/actors failed (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: ActorRider[] = actorsRes.data.riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
    active: 0,
  }));
  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;

  // Send initial rider locations in parallel
  await runPool(riders, 20, async (rider) => {
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: rider.lat, lng: rider.lng, speed_kmh: 24 }),
    });
  });

  // Periodically move riders every 5s while simulation runs
  let stopMoving = false;
  const moveLoop = (async () => {
    while (!stopMoving) {
      await sleep(5000);
      if (stopMoving) break;
      await runPool(riders, 25, async (rider) => {
        rider.lat += (Math.random() - 0.5) * 0.0015;
        rider.lng += (Math.random() - 0.5) * 0.0015;
        await api(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat: rider.lat, lng: rider.lng, speed_kmh: 22 + Math.random() * 8 }),
        });
      });
    }
  })();

  const createdOrderIds: string[] = [];
  const assignments = new Map<string, string>(); // order_id -> rider_id
  const riderLoad = new Map<string, number>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let paymentsProcessed = 0;
  let readyCount = 0;
  let deliveredCount = 0;

  // Create, pay, and mark READY all orders concurrently
  await runPool(Array.from({ length: ORDER_COUNT }, (_, i) => i), 20, async (i) => {
    const customer = customers[i % customers.length]!;
    const restaurant = restaurants[i % restaurants.length]!;
    const total = 150 + (i % 6) * 50;

    const orderRes = await api<{ id: string; total: number }>('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `sim-${startedAt}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: `Dish ${i}`, qty: 1, unit_price: total }],
        dropoff_lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
        dropoff_lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
      }),
    });
    if (orderRes.status !== 201 && orderRes.status !== 200) {
      throw new Error(`Order create failed: ${orderRes.status} ${JSON.stringify(orderRes.data)}`);
    }
    const orderId = orderRes.data.id;
    createdOrderIds.push(orderId);

    // Fire signed payment webhook
    const whPayload = JSON.stringify({
      id: `sim-evt-${startedAt}-${i}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.data.total },
    });
    const whRes = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(whPayload) },
      body: whPayload,
    });
    if (whRes.status === 200) paymentsProcessed++;

    // Mark READY to trigger async BullMQ dispatch
    const readyRes = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    if (readyRes.status === 200) readyCount++;
  });

  console.log(`Created=${createdOrderIds.length}, Paid=${paymentsProcessed}, Ready=${readyCount}`);
  console.log('Polling rider offers and accepting/delivering orders...');

  // Poll rider offers and drive accept -> picked_up -> delivered loop
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && deliveredCount < createdOrderIds.length) {
    await runPool(riders, 25, async (rider) => {
      const offerRes = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { headers: { Authorization: `Bearer ${rider.token}` } },
      );
      if (offerRes.status !== 200 || !offerRes.data.offers?.length) return;

      for (const offer of offerRes.data.offers) {
        const acceptRes = await api<{ order_id: string; rider_id: string }>(
          `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          { method: 'POST', headers: { Authorization: `Bearer ${rider.token}` } },
        );
        if (acceptRes.status !== 200) continue;

        const prevRider = assignments.get(offer.order_id);
        if (prevRider && prevRider !== rider.id) {
          doubleAssignments++;
          console.error(`DOUBLE ASSIGNMENT DETECTED for order ${offer.order_id}: ${prevRider} vs ${rider.id}`);
        }
        assignments.set(offer.order_id, rider.id);

        const nextLoad = (riderLoad.get(rider.id) ?? 0) + 1;
        riderLoad.set(rider.id, nextLoad);
        if (nextLoad > rider.capacity) {
          capacityViolations++;
          console.error(`CAPACITY VIOLATION for rider ${rider.id}: ${nextLoad} > ${rider.capacity}`);
        }

        // Complete pickup & delivery so riders free capacity for remaining orders
        await api(`/api/orders/${offer.order_id}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ status: 'PICKED_UP' }),
        });
        const delRes = await api(`/api/orders/${offer.order_id}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ status: 'DELIVERED' }),
        });
        if (delRes.status === 200) {
          deliveredCount++;
          riderLoad.set(rider.id, Math.max(0, (riderLoad.get(rider.id) ?? 1) - 1));
        }
      }
    });

    if (deliveredCount < createdOrderIds.length) {
      await sleep(500);
    }
  }

  stopMoving = true;
  await moveLoop;

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('\n=== SIMULATION SUMMARY ===');
  console.log(`Elapsed:             ${elapsedSec}s`);
  console.log(`Orders Created:      ${createdOrderIds.length}`);
  console.log(`Orders Paid:         ${paymentsProcessed}`);
  console.log(`Orders Ready:        ${readyCount}`);
  console.log(`Orders Assigned:     ${assignments.size}`);
  console.log(`Orders Delivered:    ${deliveredCount}`);
  console.log(`Double Assignments:  ${doubleAssignments}`);
  console.log(`Capacity Violations: ${capacityViolations}`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
