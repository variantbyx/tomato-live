import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { estimateOrderEta, type LatLng } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import { publishOrderEvent, redis, REDIS_KEYS } from '../../redis/client.js';

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
  speedKmh: number | null;
  lastSeenMs: number;
}

export interface RiderLocationSnapshot {
  lat: number;
  lng: number;
  speed_kmh: number | null;
  heading: number | null;
  last_seen_at: string;
  online: boolean;
}

// Track riders with dirty coordinates for batched periodic flush to Postgres
// (keeps 5s location pings off Postgres completely!)
const dirtyRiders = new Map<
  string,
  { lat: number; lng: number; speedKmh: number | null; heading: number | null; lastSeenMs: number }
>();

/**
 * Hot-path location update:
 * Single pipelined Redis round-trip (GEOADD + ZADD + HSET).
 * Zero synchronous PostgreSQL write per 5-second ping!
 */
export async function recordRiderLocation(params: {
  riderId: string;
  lat: number;
  lng: number;
  speedKmh?: number | null;
  heading?: number | null;
  timestampMs?: number;
}): Promise<{ activeOrderIds: string[]; lastSeenIso: string }> {
  const nowMs = params.timestampMs ?? Date.now();
  const lastSeenIso = new Date(nowMs).toISOString();
  const speed = typeof params.speedKmh === 'number' && Number.isFinite(params.speedKmh) ? params.speedKmh : null;
  const heading = typeof params.heading === 'number' && Number.isFinite(params.heading) ? params.heading : null;

  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, params.lng, params.lat, params.riderId);
  pipeline.zadd(REDIS_KEYS.ridersSeen, nowMs, params.riderId);
  pipeline.hset(REDIS_KEYS.riderMeta(params.riderId), {
    lat: String(params.lat),
    lng: String(params.lng),
    speed_kmh: speed !== null ? String(speed) : '',
    heading: heading !== null ? String(heading) : '',
    last_seen_ms: String(nowMs),
    online: '1',
  });
  pipeline.smembers(REDIS_KEYS.riderOrders(params.riderId));
  const results = await pipeline.exec();

  dirtyRiders.set(params.riderId, {
    lat: params.lat,
    lng: params.lng,
    speedKmh: speed,
    heading,
    lastSeenMs: nowMs,
  });

  const activeOrderIds = (results?.[3]?.[1] as string[] | undefined) ?? [];

  // Fan out live location + updated ETA ONLY to orders actively assigned to this rider (O(1) lookup)
  if (activeOrderIds.length > 0) {
    const orderRows = await pool.query<{
      id: string;
      status: string;
      dropoff_lat: number;
      dropoff_lng: number;
      rest_lat: number;
      rest_lng: number;
    }>(
      `SELECT o.id, o.status, o.dropoff_lat, o.dropoff_lng,
              r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')`,
      [activeOrderIds],
    );

    const riderLoc: LatLng = { lat: params.lat, lng: params.lng };
    await Promise.all(
      orderRows.rows.map(async (order) => {
        const eta = estimateOrderEta({
          status: order.status,
          restaurant: { lat: order.rest_lat, lng: order.rest_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          riderLocation: riderLoc,
          riderSpeedKmh: speed,
        });

        await publishOrderEvent(order.id, 'location_updated', {
          order_id: order.id,
          rider_id: params.riderId,
          lat: params.lat,
          lng: params.lng,
          heading,
          speed_kmh: speed,
          recorded_at: lastSeenIso,
        });
        await publishOrderEvent(order.id, 'eta_updated', {
          order_id: order.id,
          rider_id: params.riderId,
          ...eta,
        });
      }),
    );
  }

  return { activeOrderIds, lastSeenIso };
}

export async function getRiderLocationSnapshot(riderId: string): Promise<RiderLocationSnapshot | null> {
  const meta = await redis.hgetall(REDIS_KEYS.riderMeta(riderId));
  if (meta && meta.lat && meta.lng && meta.last_seen_ms) {
    const lastSeenMs = Number(meta.last_seen_ms);
    const offlineThresholdMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
    return {
      lat: Number(meta.lat),
      lng: Number(meta.lng),
      speed_kmh: meta.speed_kmh ? Number(meta.speed_kmh) : null,
      heading: meta.heading ? Number(meta.heading) : null,
      last_seen_at: new Date(lastSeenMs).toISOString(),
      online: meta.online === '1' && lastSeenMs >= offlineThresholdMs,
    };
  }

  const res = await pool.query<{
    last_lat: number | null;
    last_lng: number | null;
    speed_kmh: number | null;
    heading: number | null;
    last_seen_at: Date | null;
    is_online: boolean;
  }>(
    `SELECT last_lat, last_lng, speed_kmh, heading, last_seen_at, is_online
     FROM riders WHERE id = $1`,
    [riderId],
  );
  const row = res.rows[0];
  if (!row || row.last_lat === null || row.last_lng === null || !row.last_seen_at) {
    return null;
  }
  return {
    lat: row.last_lat,
    lng: row.last_lng,
    speed_kmh: row.speed_kmh,
    heading: row.heading,
    last_seen_at: row.last_seen_at.toISOString(),
    online: row.is_online && row.last_seen_at.getTime() >= Date.now() - env.RIDER_OFFLINE_SECONDS * 1000,
  };
}

/**
 * Spatial query via Redis GEOSEARCH with read-time freshness filtering so
 * silent riders are never dispatched even between offline sweeper ticks.
 */
export async function getNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  count = 50,
): Promise<NearbyRider[]> {
  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    count,
    'WITHDIST',
    'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) return [];

  const metaPipeline = redis.pipeline();
  for (const [riderId] of raw) {
    metaPipeline.hgetall(REDIS_KEYS.riderMeta(riderId));
  }
  const metaResults = await metaPipeline.exec();
  const minSeenMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;

  const riders: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const riderId = entry[0];
    const distKm = Number(entry[1]);
    const coord = entry[2];
    const meta = (metaResults?.[i]?.[1] as Record<string, string> | undefined) ?? {};
    const lastSeenMs = Number(meta.last_seen_ms ?? 0);

    // Read-time offline guard
    if (meta.online !== '1' || lastSeenMs < minSeenMs) {
      continue;
    }

    riders.push({
      riderId,
      distanceKm: distKm,
      lng: Number(coord[0]),
      lat: Number(coord[1]),
      speedKmh: meta.speed_kmh ? Number(meta.speed_kmh) : null,
      lastSeenMs,
    });
  }

  return riders;
}

export async function flushDirtyRiderLocations(): Promise<void> {
  if (dirtyRiders.size === 0) return;
  const batch = Array.from(dirtyRiders.entries());
  dirtyRiders.clear();

  try {
    const values: unknown[] = [];
    const placeholders: string[] = [];
    batch.forEach(([riderId, data], idx) => {
      const base = idx * 6;
      placeholders.push(
        `($${base + 1}::uuid, $${base + 2}::double precision, $${base + 3}::double precision, $${base + 4}::double precision, $${base + 5}::double precision, to_timestamp($${base + 6} / 1000.0))`,
      );
      values.push(riderId, data.lat, data.lng, data.speedKmh, data.heading, data.lastSeenMs);
    });

    await pool.query(
      `UPDATE riders AS r
       SET last_lat = v.lat,
           last_lng = v.lng,
           speed_kmh = v.speed_kmh,
           heading = v.heading,
           last_seen_at = v.last_seen_at,
           is_online = TRUE
       FROM (VALUES ${placeholders.join(', ')}) AS v(id, lat, lng, speed_kmh, heading, last_seen_at)
       WHERE r.id = v.id`,
      values,
    );
  } catch (err) {
    logger.warn({ err, count: batch.length }, 'Failed to flush batched rider locations to Postgres');
  }
}

export async function sweepOfflineRiders(
  onOfferExpired?: (orderId: string) => Promise<void>,
): Promise<string[]> {
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
  const staleRiderIds = await redis.zrangebyscore(REDIS_KEYS.ridersSeen, '-inf', cutoffMs);
  if (staleRiderIds.length === 0) return [];

  const pipeline = redis.pipeline();
  for (const riderId of staleRiderIds) {
    pipeline.zrem(REDIS_KEYS.ridersGeo, riderId);
    pipeline.zrem(REDIS_KEYS.ridersSeen, riderId);
    pipeline.hset(REDIS_KEYS.riderMeta(riderId), 'online', '0');
  }
  await pipeline.exec();

  await pool.query(`UPDATE riders SET is_online = FALSE WHERE id = ANY($1::uuid[])`, [staleRiderIds]);

  // Expire any pending offers belonging to riders that just went offline and re-dispatch
  const expiredRes = await pool.query<{ order_id: string }>(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING'
     RETURNING order_id`,
    [staleRiderIds],
  );

  if (onOfferExpired) {
    for (const row of expiredRes.rows) {
      await onOfferExpired(row.order_id);
    }
  }

  logger.info(
    { offlineCount: staleRiderIds.length, expiredOffers: expiredRes.rows.length },
    'Swept offline riders',
  );
  return staleRiderIds;
}

export function startRiderBackgroundJobs(onOfferExpired?: (orderId: string) => Promise<void>): () => void {
  const offlineTimer = setInterval(() => {
    sweepOfflineRiders(onOfferExpired).catch((err) =>
      logger.error({ err }, 'Offline rider sweeper failed'),
    );
  }, 10_000);
  offlineTimer.unref();

  const flushTimer = setInterval(() => {
    flushDirtyRiderLocations().catch((err) =>
      logger.error({ err }, 'Rider location DB flush failed'),
    );
  }, 15_000);
  flushTimer.unref();

  return () => {
    clearInterval(offlineTimer);
    clearInterval(flushTimer);
  };
}
