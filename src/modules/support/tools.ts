import { pool } from '../../db/pool.js';
import { estimateOrderEta } from '../../lib/geo.js';
import { getRiderLocationSnapshot } from '../riders/service.js';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_NEARBY'
  | 'OFFER_TIMEOUTS'
  | 'RIDER_OFFLINE'
  | 'RIDER_EN_ROUTE_DELAY'
  | 'CANCELLED'
  | 'DELIVERED';

export interface DelayClassification {
  code: DelayReasonCode;
  summary: string;
  evidence: string[];
}

export interface OrderFacts {
  order_id: string;
  status: string;
  payment_status: string;
  total: number;
  rider_id: string | null;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  rest_lat: number;
  rest_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  rider_online: boolean | null;
  rider_location: { lat: number; lng: number; last_seen_at: string; online: boolean } | null;
  offer_stats: {
    total_offers: number;
    pending_offers: number;
    expired_offers: number;
    rejected_offers: number;
  };
  eta: ReturnType<typeof estimateOrderEta>;
  events: Array<{
    from_status: string | null;
    to_status: string;
    actor_role: string | null;
    reason: string | null;
    created_at: string;
  }>;
}

export async function toolGetOrderStatus(orderId: string) {
  const res = await pool.query<{
    id: string;
    status: string;
    payment_status: string;
    total: string;
    rider_id: string | null;
    created_at: Date;
    accepted_at: Date | null;
    ready_at: Date | null;
    assigned_at: Date | null;
    picked_up_at: Date | null;
    delivered_at: Date | null;
    cancelled_at: Date | null;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.payment_status, o.total, o.rider_id,
            o.created_at, o.accepted_at, o.ready_at, o.assigned_at,
            o.picked_up_at, o.delivered_at, o.cancelled_at,
            o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    order_id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    rider_id: row.rider_id,
    created_at: row.created_at.toISOString(),
    accepted_at: row.accepted_at?.toISOString() ?? null,
    ready_at: row.ready_at?.toISOString() ?? null,
    assigned_at: row.assigned_at?.toISOString() ?? null,
    picked_up_at: row.picked_up_at?.toISOString() ?? null,
    delivered_at: row.delivered_at?.toISOString() ?? null,
    cancelled_at: row.cancelled_at?.toISOString() ?? null,
    restaurant_location: { lat: row.rest_lat, lng: row.rest_lng },
    dropoff_location: { lat: row.dropoff_lat, lng: row.dropoff_lng },
  };
}

export async function toolGetOrderTimeline(orderId: string) {
  const res = await pool.query<{
    from_status: string | null;
    to_status: string;
    actor_role: string | null;
    reason: string | null;
    created_at: Date;
  }>(
    `SELECT from_status, to_status, actor_role, reason, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId],
  );
  return {
    order_id: orderId,
    events: res.rows.map((e) => ({
      from_status: e.from_status,
      to_status: e.to_status,
      actor_role: e.actor_role,
      reason: e.reason,
      created_at: e.created_at.toISOString(),
    })),
  };
}

export async function toolGetDispatchInfo(orderId: string) {
  const res = await pool.query<{
    total_offers: string;
    pending_offers: string;
    expired_offers: string;
    rejected_offers: string;
  }>(
    `SELECT
       COUNT(*) AS total_offers,
       COUNT(*) FILTER (WHERE status = 'PENDING' AND expires_at > NOW()) AS pending_offers,
       COUNT(*) FILTER (WHERE status = 'EXPIRED') AS expired_offers,
       COUNT(*) FILTER (WHERE status = 'REJECTED') AS rejected_offers
     FROM dispatch_offers
     WHERE order_id = $1`,
    [orderId],
  );
  const stats = res.rows[0]!;
  return {
    order_id: orderId,
    total_offers: Number(stats.total_offers),
    pending_offers: Number(stats.pending_offers),
    expired_offers: Number(stats.expired_offers),
    rejected_offers: Number(stats.rejected_offers),
  };
}

export async function toolGetRiderEta(orderId: string) {
  const statusData = await toolGetOrderStatus(orderId);
  if (!statusData) return null;

  const riderLocation = statusData.rider_id ? await getRiderLocationSnapshot(statusData.rider_id) : null;
  const eta = estimateOrderEta({
    status: statusData.status,
    restaurant: statusData.restaurant_location,
    dropoff: statusData.dropoff_location,
    riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
    riderSpeedKmh: riderLocation?.speed_kmh ?? null,
  });

  return {
    order_id: orderId,
    rider_id: statusData.rider_id,
    rider_online: riderLocation?.online ?? null,
    rider_location: riderLocation
      ? { lat: riderLocation.lat, lng: riderLocation.lng, last_seen_at: riderLocation.last_seen_at }
      : null,
    eta,
  };
}

export async function collectOrderFacts(orderId: string): Promise<OrderFacts | null> {
  const [statusData, timelineData, dispatchData, etaData] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetOrderTimeline(orderId),
    toolGetDispatchInfo(orderId),
    toolGetRiderEta(orderId),
  ]);

  if (!statusData || !etaData) return null;

  return {
    order_id: statusData.order_id,
    status: statusData.status,
    payment_status: statusData.payment_status,
    total: statusData.total,
    rider_id: statusData.rider_id,
    created_at: statusData.created_at,
    accepted_at: statusData.accepted_at,
    ready_at: statusData.ready_at,
    assigned_at: statusData.assigned_at,
    picked_up_at: statusData.picked_up_at,
    delivered_at: statusData.delivered_at,
    cancelled_at: statusData.cancelled_at,
    rest_lat: statusData.restaurant_location.lat,
    rest_lng: statusData.restaurant_location.lng,
    dropoff_lat: statusData.dropoff_location.lat,
    dropoff_lng: statusData.dropoff_location.lng,
    rider_online: etaData.rider_online,
    rider_location: etaData.rider_location
      ? { ...etaData.rider_location, online: Boolean(etaData.rider_online) }
      : null,
    offer_stats: {
      total_offers: dispatchData.total_offers,
      pending_offers: dispatchData.pending_offers,
      expired_offers: dispatchData.expired_offers,
      rejected_offers: dispatchData.rejected_offers,
    },
    eta: etaData.eta,
    events: timelineData.events,
  };
}

function minutesSince(iso: string | null, nowMs: number): number {
  if (!iso) return 0;
  return (nowMs - new Date(iso).getTime()) / 60_000;
}

export function classifyDelayReason(facts: OrderFacts, nowMs = Date.now()): DelayClassification {
  const evidence: string[] = [];

  if (facts.status === 'DELIVERED') {
    return { code: 'DELIVERED', summary: 'Order has already been delivered.', evidence: [`status=DELIVERED`] };
  }
  if (facts.status === 'CANCELLED') {
    return { code: 'CANCELLED', summary: 'Order was cancelled.', evidence: [`status=CANCELLED`] };
  }

  if (facts.status === 'PLACED' && facts.payment_status !== 'PAID') {
    const mins = minutesSince(facts.created_at, nowMs);
    evidence.push(`payment_status=${facts.payment_status}`, `waiting_minutes=${mins.toFixed(1)}`);
    return {
      code: 'PAYMENT_PENDING',
      summary: `Order is waiting for payment confirmation (${facts.payment_status}).`,
      evidence,
    };
  }

  if (facts.status === 'ACCEPTED') {
    const prepMins = minutesSince(facts.accepted_at ?? facts.created_at, nowMs);
    evidence.push(`status=ACCEPTED`, `prep_minutes=${prepMins.toFixed(1)}`);
    if (prepMins > 15) {
      return {
        code: 'RESTAURANT_PREP_DELAY',
        summary: `Restaurant preparation has exceeded ${Math.round(prepMins)} minutes.`,
        evidence,
      };
    }
    return {
      code: 'ON_TIME',
      summary: `Restaurant is preparing the order (${Math.round(prepMins)} min elapsed).`,
      evidence,
    };
  }

  if (facts.status === 'READY' && !facts.rider_id) {
    const readyMins = minutesSince(facts.ready_at ?? facts.created_at, nowMs);
    evidence.push(
      `ready_wait_minutes=${readyMins.toFixed(1)}`,
      `total_offers=${facts.offer_stats.total_offers}`,
      `expired_offers=${facts.offer_stats.expired_offers}`,
      `rejected_offers=${facts.offer_stats.rejected_offers}`,
    );

    if (facts.offer_stats.expired_offers > 0 || facts.offer_stats.rejected_offers > 0) {
      return {
        code: 'OFFER_TIMEOUTS',
        summary: `${facts.offer_stats.expired_offers} offer(s) timed out and ${facts.offer_stats.rejected_offers} were rejected; searching for the next rider.`,
        evidence,
      };
    }
    if (facts.offer_stats.total_offers === 0) {
      return {
        code: 'NO_RIDER_NEARBY',
        summary: 'No available rider was found nearby yet; dispatch is retrying with a wider radius.',
        evidence,
      };
    }
    return {
      code: 'ON_TIME',
      summary: `Order is ready and awaiting acceptance from an offered rider (${facts.offer_stats.pending_offers} pending offer).`,
      evidence,
    };
  }

  if (facts.rider_id && facts.rider_online === false) {
    evidence.push(`rider_id=${facts.rider_id}`, `rider_online=false`);
    return {
      code: 'RIDER_OFFLINE',
      summary: 'The assigned rider has gone offline (no location ping in the last 60 seconds).',
      evidence,
    };
  }

  if (facts.status === 'READY' && facts.rider_id) {
    const sinceAssign = minutesSince(facts.assigned_at, nowMs);
    evidence.push(`assigned_minutes=${sinceAssign.toFixed(1)}`, `eta_minutes=${facts.eta.eta_minutes}`);
    if (sinceAssign > 12) {
      return {
        code: 'RIDER_EN_ROUTE_DELAY',
        summary: `Assigned rider has taken ${Math.round(sinceAssign)} minutes to pick up the order.`,
        evidence,
      };
    }
    return {
      code: 'ON_TIME',
      summary: `Rider is heading to the restaurant for pickup (ETA ~${facts.eta.eta_minutes} min).`,
      evidence,
    };
  }

  if (facts.status === 'PICKED_UP') {
    const transitMins = minutesSince(facts.picked_up_at, nowMs);
    evidence.push(`transit_minutes=${transitMins.toFixed(1)}`, `eta_minutes=${facts.eta.eta_minutes}`);
    if (transitMins > 25) {
      return {
        code: 'RIDER_EN_ROUTE_DELAY',
        summary: `Order has been in transit for ${Math.round(transitMins)} minutes (ETA ~${facts.eta.eta_minutes} min).`,
        evidence,
      };
    }
    return {
      code: 'ON_TIME',
      summary: `Rider is on the way to you (ETA ~${facts.eta.eta_minutes} min, ${facts.eta.distance_km} km away).`,
      evidence,
    };
  }

  return { code: 'ON_TIME', summary: `Order is currently ${facts.status}.`, evidence };
}
