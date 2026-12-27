import { Queue, Worker, type Job } from 'bullmq';
import { env } from '../../config/env.js';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError, isPgError } from '../../lib/errors.js';
import { estimateOrderEta } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import { createBullMqConnection, publishOrderEvent, redis, REDIS_KEYS } from '../../redis/client.js';
import { getNearbyOnlineRiders, getRiderLocationSnapshot } from '../riders/service.js';
import { computeSurgeInfo, findCompatibleBatchOrder, scoreCandidateRider } from './scoring.js';

export type DispatchJobData =
  | { type: 'assign-order'; orderId: string; attempt: number; radiusKm: number }
  | { type: 'offer-timeout'; offerId: string; orderId: string; riderId: string };

const QUEUE_NAME = 'dispatch';
const INITIAL_RADIUS_KM = 3;

let dispatchQueue: Queue<DispatchJobData> | null = null;
let dispatchWorker: Worker<DispatchJobData> | null = null;
let queueConn: ReturnType<typeof createBullMqConnection> | null = null;
let workerConn: ReturnType<typeof createBullMqConnection> | null = null;
let recoveryTimer: NodeJS.Timeout | null = null;

function getQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    queueConn = createBullMqConnection();
    dispatchQueue = new Queue<DispatchJobData>(QUEUE_NAME, {
      connection: queueConn,
      defaultJobOptions: {
        removeOnComplete: { count: 2000 },
        removeOnFail: { count: 1000 },
      },
    });
  }
  return dispatchQueue;
}

export async function enqueueOrderDispatch(
  orderId: string,
  attempt = 1,
  radiusKm = INITIAL_RADIUS_KM,
  delayMs = 0,
): Promise<void> {
  const queue = getQueue();
  await queue.add(
    'assign-order',
    { type: 'assign-order', orderId, attempt, radiusKm },
    {
      delay: delayMs,
      jobId: `assign-${orderId}-a${attempt}-${Date.now()}`,
    },
  );
}

async function enqueueOfferTimeout(offerId: string, orderId: string, riderId: string): Promise<void> {
  const queue = getQueue();
  await queue.add(
    'offer-timeout',
    { type: 'offer-timeout', offerId, orderId, riderId },
    {
      delay: env.OFFER_TIMEOUT_SECONDS * 1000,
      jobId: `timeout-${offerId}`,
    },
  );
}

function nextRadius(current: number): number {
  return Math.min(env.DISPATCH_MAX_RADIUS_KM, current * 2);
}

async function handleAssignOrder(data: { orderId: string; attempt: number; radiusKm: number }): Promise<void> {
  const { orderId, attempt, radiusKm } = data;

  // Quick pre-check before touching Redis GEO
  const orderRes = await pool.query<{
    id: string;
    status: string;
    rider_id: string | null;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.rider_id, o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  const order = orderRes.rows[0];
  if (!order || order.status !== 'READY' || order.rider_id !== null) {
    return;
  }

  // Skip if an unexpired pending offer already exists
  const pendingRes = await pool.query(
    `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
    [orderId],
  );
  if (pendingRes.rowCount && pendingRes.rowCount > 0) {
    return;
  }

  // Riders who already rejected/expired on this order
  const excludedRes = await pool.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM dispatch_offers
     WHERE order_id = $1 AND status IN ('REJECTED', 'EXPIRED')`,
    [orderId],
  );
  const excludedSet = new Set(excludedRes.rows.map((r) => r.rider_id));

  const surge = await computeSurgeInfo(order.rest_lat, order.rest_lng);
  const nearby = await getNearbyOnlineRiders(order.rest_lat, order.rest_lng, radiusKm, 60);

  const candidateIds = nearby.map((n) => n.riderId).filter((id) => !excludedSet.has(id));

  if (candidateIds.length === 0) {
    const retryDelay = Math.min(10_000, 1500 * Math.min(attempt, 6));
    const expanded = nextRadius(radiusKm);
    // Allow retries cycling after reset if all nearby riders previously timed out
    if (attempt >= 8 && excludedSet.size > 0) {
      await enqueueOrderDispatch(orderId, attempt + 1, expanded, retryDelay);
      return;
    }
    await enqueueOrderDispatch(orderId, attempt + 1, expanded, retryDelay);
    logger.debug({ orderId, attempt, radiusKm, retryDelay }, 'No available riders found; re-enqueued dispatch');
    return;
  }

  // Fetch capacity, active_orders, and pending offer counts from Postgres
  const riderStateRes = await pool.query<{
    id: string;
    capacity: number;
    active_orders: number;
    pending_offers: string;
  }>(
    `SELECT r.id, r.capacity, r.active_orders,
            COUNT(o.id) FILTER (WHERE o.status = 'PENDING' AND o.expires_at > NOW()) AS pending_offers
     FROM riders r
     LEFT JOIN dispatch_offers o ON o.rider_id = r.id
     WHERE r.id = ANY($1::uuid[])
     GROUP BY r.id`,
    [candidateIds],
  );

  const stateMap = new Map(
    riderStateRes.rows.map((r) => [
      r.id,
      {
        capacity: r.capacity,
        activeOrders: r.active_orders,
        pendingOffers: Number(r.pending_offers),
      },
    ]),
  );

  // Fetch active orders for potential batching (riders with capacity >= 2 and active_orders === 1)
  const batchEligibleIds = riderStateRes.rows
    .filter((r) => r.capacity >= 2 && r.active_orders === 1 && r.active_orders + Number(r.pending_offers) < r.capacity)
    .map((r) => r.id);

  const activeByRider = new Map<
    string,
    Array<{ orderId: string; restaurant: { lat: number; lng: number }; dropoff: { lat: number; lng: number } }>
  >();

  if (batchEligibleIds.length > 0) {
    const activeOrdersRes = await pool.query<{
      id: string;
      rider_id: string;
      dropoff_lat: number;
      dropoff_lng: number;
      rest_lat: number;
      rest_lng: number;
    }>(
      `SELECT o.id, o.rider_id, o.dropoff_lat, o.dropoff_lng, r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.rider_id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')`,
      [batchEligibleIds],
    );
    for (const row of activeOrdersRes.rows) {
      const list = activeByRider.get(row.rider_id) ?? [];
      list.push({
        orderId: row.id,
        restaurant: { lat: row.rest_lat, lng: row.rest_lng },
        dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
      });
      activeByRider.set(row.rider_id, list);
    }
  }

  // Score & rank eligible candidates
  const ranked = nearby
    .filter((n) => !excludedSet.has(n.riderId))
    .map((n) => {
      const st = stateMap.get(n.riderId);
      if (!st) return null;
      if (st.activeOrders + st.pendingOffers >= st.capacity) return null;

      const batchMatch =
        st.activeOrders === 1 && st.capacity >= 2
          ? findCompatibleBatchOrder({
              newRestaurant: { lat: order.rest_lat, lng: order.rest_lng },
              newDropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
              existingOrders: activeByRider.get(n.riderId) ?? [],
            })
          : null;

      const score = scoreCandidateRider({
        distanceKm: n.distanceKm,
        activeOrders: st.activeOrders,
        capacity: st.capacity,
        isBatchCompatible: batchMatch !== null,
        surgeMultiplier: surge.surge_multiplier,
      });

      return {
        riderId: n.riderId,
        distanceKm: n.distanceKm,
        score,
        batchOfOrderId: batchMatch?.batchOfOrderId ?? null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.score - b.score);

  const chosen = ranked[0];
  if (!chosen) {
    const retryDelay = Math.min(8000, 1500 * Math.min(attempt, 5));
    await enqueueOrderDispatch(orderId, attempt + 1, nextRadius(radiusKm), retryDelay);
    return;
  }

  // Atomically create the offer inside a locked transaction
  try {
    const createdOffer = await withTransaction(async (client) => {
      const lockedOrder = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const lo = lockedOrder.rows[0];
      if (!lo || lo.status !== 'READY' || lo.rider_id !== null) {
        return null;
      }

      // Expire any stale pending offer before creating the next one
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
        [orderId],
      );

      const offerRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt, expires_at, distance_km, surge_multiplier, batch_of_order_id)
         VALUES ($1, $2, 'PENDING', $3, NOW() + make_interval(secs => $4), $5, $6, $7)
         RETURNING id, expires_at`,
        [
          orderId,
          chosen.riderId,
          attempt,
          env.OFFER_TIMEOUT_SECONDS,
          Number(chosen.distanceKm.toFixed(3)),
          surge.surge_multiplier,
          chosen.batchOfOrderId,
        ],
      );

      await client.query(
        `UPDATE orders SET surge_multiplier = $1, updated_at = NOW() WHERE id = $2`,
        [surge.surge_multiplier, orderId],
      );

      return {
        offerId: offerRes.rows[0]!.id,
        expiresAt: offerRes.rows[0]!.expires_at.toISOString(),
      };
    });

    if (!createdOffer) return;

    await enqueueOfferTimeout(createdOffer.offerId, orderId, chosen.riderId);

    await publishOrderEvent(orderId, 'offer_created', {
      order_id: orderId,
      offer_id: createdOffer.offerId,
      rider_id: chosen.riderId,
      attempt,
      distance_km: Number(chosen.distanceKm.toFixed(2)),
      surge_multiplier: surge.surge_multiplier,
      batch_of_order_id: chosen.batchOfOrderId,
      expires_at: createdOffer.expiresAt,
    });

    logger.info(
      {
        orderId,
        offerId: createdOffer.offerId,
        riderId: chosen.riderId,
        attempt,
        distanceKm: chosen.distanceKm.toFixed(2),
        surge: surge.surge_multiplier,
        batched: chosen.batchOfOrderId !== null,
      },
      'Created dispatch offer',
    );
  } catch (err) {
    // Partial unique index uq_dispatch_offers_pending_order blocked duplicate concurrent offer -> harmless!
    if (isPgError(err) && err.code === '23505') {
      logger.debug({ orderId }, 'Concurrent dispatch worker already created a pending offer');
      return;
    }
    throw err;
  }
}

async function handleOfferTimeout(data: { offerId: string; orderId: string; riderId: string }): Promise<void> {
  const expired = await withTransaction(async (client) => {
    const res = await client.query<{ status: string; expires_at: Date; attempt: number }>(
      `SELECT status, expires_at, attempt FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
      [data.offerId],
    );
    const offer = res.rows[0];
    if (!offer || offer.status !== 'PENDING') {
      return null;
    }

    // DB clock verification
    const timeRes = await client.query<{ is_expired: boolean }>(
      `SELECT ($1::timestamptz <= NOW()) AS is_expired`,
      [offer.expires_at],
    );
    if (!timeRes.rows[0]?.is_expired) {
      return null;
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
      [data.offerId],
    );

    return { nextAttempt: offer.attempt + 1 };
  });

  if (expired) {
    logger.info({ offerId: data.offerId, orderId: data.orderId, riderId: data.riderId }, 'Offer timed out; re-dispatching');
    await publishOrderEvent(data.orderId, 'offer_expired', {
      order_id: data.orderId,
      offer_id: data.offerId,
      rider_id: data.riderId,
    });
    await enqueueOrderDispatch(data.orderId, expired.nextAttempt, INITIAL_RADIUS_KM, 0);
  }
}

/**
 * Race-safe offer acceptance using 3 independent layers of defense:
 * 1. Deterministic pessimistic row locks (orders -> riders -> dispatch_offers FOR UPDATE)
 * 2. In-lock validation using PostgreSQL DB clock (expires_at > NOW()) & active_orders < capacity
 * 3. DB-level partial unique indexes (one ACCEPTED per order) + CHECK (active_orders <= capacity)
 */
export async function acceptOffer(params: {
  riderId: string;
  offerId: string;
  actorUserId: string;
}): Promise<{
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  assigned_at: string;
}> {
  // Lookup order_id first so we lock tables in consistent global order: orders -> riders -> dispatch_offers
  const lookup = await pool.query<{ order_id: string; rider_id: string }>(
    `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
    [params.offerId],
  );
  const meta = lookup.rows[0];
  if (!meta) {
    throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${params.offerId} not found`);
  }
  if (meta.rider_id !== params.riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
  }

  let result: {
    offer_id: string;
    order_id: string;
    rider_id: string;
    status: string;
    assigned_at: string;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  };

  try {
    result = await withTransaction(async (client) => {
      // Lock 1: Order row
      const orderRes = await client.query<{
        id: string;
        status: string;
        rider_id: string | null;
        dropoff_lat: number;
        dropoff_lng: number;
        rest_lat: number;
        rest_lng: number;
      }>(
        `SELECT o.id, o.status, o.rider_id, o.dropoff_lat, o.dropoff_lng,
                r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [meta.order_id],
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${meta.order_id} not found`);
      }

      // Lock 2: Rider row
      const riderRes = await client.query<{
        id: string;
        capacity: number;
        active_orders: number;
      }>(
        `SELECT id, capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE`,
        [params.riderId],
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${params.riderId} not found`);
      }

      // Lock 3: Offer row + DB clock expiry check
      const offerRes = await client.query<{
        id: string;
        status: string;
        rider_id: string;
        is_expired: boolean;
      }>(
        `SELECT id, status, rider_id, (expires_at <= NOW()) AS is_expired
         FROM dispatch_offers
         WHERE id = $1
         FOR UPDATE`,
        [params.offerId],
      );
      const offer = offerRes.rows[0];
      if (!offer || offer.rider_id !== params.riderId) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${params.offerId} not found`);
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.is_expired)) {
        if (offer.status === 'PENDING') {
          await client.query(
            `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
            [params.offerId],
          );
        }
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired past the 30-second acceptance window');
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already in state '${offer.status}'`);
      }

      if (order.status !== 'READY') {
        throw new AppError(409, 'ORDER_NOT_READY', `Order is in state '${order.status}', cannot assign`);
      }

      if (order.rider_id !== null) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
      }

      if (rider.active_orders >= rider.capacity) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum order capacity', {
          active_orders: rider.active_orders,
          capacity: rider.capacity,
        });
      }

      const acceptOfferRes = await client.query<{ responded_at: Date }>(
        `UPDATE dispatch_offers
         SET status = 'ACCEPTED', responded_at = NOW()
         WHERE id = $1
         RETURNING responded_at`,
        [params.offerId],
      );

      // Defense in depth: cancel any other pending offers on this order
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
        [order.id, params.offerId],
      );

      const assignOrderRes = await client.query<{ assigned_at: Date }>(
        `UPDATE orders
         SET rider_id = $1, assigned_at = NOW(), updated_at = NOW()
         WHERE id = $2
         RETURNING assigned_at`,
        [params.riderId, order.id],
      );

      await client.query(
        `UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1`,
        [params.riderId],
      );

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason, metadata)
         VALUES ($1, 'READY', 'READY', $2, 'rider', 'Rider accepted dispatch offer', $3::jsonb)`,
        [order.id, params.actorUserId, JSON.stringify({ rider_id: params.riderId, offer_id: params.offerId })],
      );

      return {
        offer_id: params.offerId,
        order_id: order.id,
        rider_id: params.riderId,
        status: 'ACCEPTED',
        assigned_at: (assignOrderRes.rows[0]?.assigned_at ?? acceptOfferRes.rows[0]!.responded_at).toISOString(),
        dropoff_lat: order.dropoff_lat,
        dropoff_lng: order.dropoff_lng,
        rest_lat: order.rest_lat,
        rest_lng: order.rest_lng,
      };
    });
  } catch (err) {
    if (isPgError(err) && err.code === '23505') {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }
    if (isPgError(err) && err.code === '23514') {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum order capacity');
    }
    throw err;
  }

  // Post-commit Redis updates & live SSE notifications
  await redis.sadd(REDIS_KEYS.riderOrders(result.rider_id), result.order_id);

  const riderLoc = await getRiderLocationSnapshot(result.rider_id);
  const eta = estimateOrderEta({
    status: 'READY',
    restaurant: { lat: result.rest_lat, lng: result.rest_lng },
    dropoff: { lat: result.dropoff_lat, lng: result.dropoff_lng },
    riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    riderSpeedKmh: riderLoc?.speed_kmh ?? null,
  });

  await publishOrderEvent(result.order_id, 'rider_assigned', {
    order_id: result.order_id,
    rider_id: result.rider_id,
    offer_id: result.offer_id,
    assigned_at: result.assigned_at,
    rider_location: riderLoc,
    eta,
  });
  await publishOrderEvent(result.order_id, 'eta_updated', {
    order_id: result.order_id,
    rider_id: result.rider_id,
    ...eta,
  });

  return {
    offer_id: result.offer_id,
    order_id: result.order_id,
    rider_id: result.rider_id,
    status: result.status,
    assigned_at: result.assigned_at,
  };
}

export async function rejectOffer(params: {
  riderId: string;
  offerId: string;
}): Promise<{ offer_id: string; order_id: string; status: string }> {
  const rejected = await withTransaction(async (client) => {
    const res = await client.query<{ order_id: string; rider_id: string; status: string; attempt: number }>(
      `SELECT order_id, rider_id, status, attempt FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
      [params.offerId],
    );
    const offer = res.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${params.offerId} not found`);
    }
    if (offer.rider_id !== params.riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already '${offer.status}'`);
    }
    await client.query(
      `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
      [params.offerId],
    );
    return { orderId: offer.order_id, nextAttempt: offer.attempt + 1 };
  });

  await enqueueOrderDispatch(rejected.orderId, rejected.nextAttempt, INITIAL_RADIUS_KM, 0);
  return { offer_id: params.offerId, order_id: rejected.orderId, status: 'REJECTED' };
}

/**
 * Recovery sweeper: catches any READY unassigned order that has no active pending offer
 * (crash/restart resilience + retries after all riders were busy).
 */
async function recoverStuckReadyOrders(): Promise<void> {
  // First expire any overdue pending offers whose delayed job might have missed
  const overdueRes = await pool.query<{ order_id: string }>(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE status = 'PENDING' AND expires_at <= NOW()
     RETURNING order_id`,
  );
  for (const row of overdueRes.rows) {
    await enqueueOrderDispatch(row.order_id, 1, INITIAL_RADIUS_KM, 0);
  }

  const stuckRes = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers d
         WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > NOW()
       )
     LIMIT 100`,
  );

  for (const row of stuckRes.rows) {
    await enqueueOrderDispatch(row.id, 1, INITIAL_RADIUS_KM, 0);
  }
}

export function startDispatchWorker(): void {
  if (dispatchWorker) return;

  getQueue(); // Ensure queue is initialized
  workerConn = createBullMqConnection();

  dispatchWorker = new Worker<DispatchJobData>(
    QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      if (job.data.type === 'assign-order') {
        await handleAssignOrder(job.data);
      } else if (job.data.type === 'offer-timeout') {
        await handleOfferTimeout(job.data);
      }
    },
    {
      connection: workerConn,
      concurrency: 15,
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, data: job?.data, err }, 'Dispatch worker job failed');
  });

  recoveryTimer = setInterval(() => {
    recoverStuckReadyOrders().catch((err) => logger.error({ err }, 'Dispatch recovery sweep failed'));
  }, 15_000);
  recoveryTimer.unref();

  logger.info('BullMQ dispatch worker started');
}

export async function stopDispatchWorker(): Promise<void> {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
  await Promise.allSettled([
    dispatchWorker?.close(),
    dispatchQueue?.close(),
    workerConn?.quit(),
    queueConn?.quit(),
  ]);
  dispatchWorker = null;
  dispatchQueue = null;
  workerConn = null;
  queueConn = null;
}
