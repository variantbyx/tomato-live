import { angleDiffDegrees, bearingDegrees, geoCellKey, haversineDistanceKm, type LatLng } from '../../lib/geo.js';
import { redis, REDIS_KEYS } from '../../redis/client.js';
import { getNearbyOnlineRiders } from '../riders/service.js';

export interface SurgeInfo {
  cell: string;
  active_demand: number;
  available_riders: number;
  ratio: number;
  surge_multiplier: number;
}

/**
 * Computes a local surge multiplier in a ~2km geo cell from:
 * - active_demand: orders marked READY in the last 2 minutes in this cell
 * - available_riders: online riders currently within 3km
 */
export async function computeSurgeInfo(lat: number, lng: number): Promise<SurgeInfo> {
  const cell = geoCellKey(lat, lng);
  const demandKey = REDIS_KEYS.surgeDemand(cell);
  const windowStartMs = Date.now() - 120_000;

  let activeDemand = 0;
  try {
    await redis.zremrangebyscore(demandKey, '-inf', windowStartMs);
    activeDemand = await redis.zcard(demandKey);
  } catch {
    activeDemand = 0;
  }

  let availableRiders = 0;
  try {
    const nearby = await getNearbyOnlineRiders(lat, lng, 3, 100);
    availableRiders = nearby.length;
  } catch {
    availableRiders = 0;
  }

  const ratio = availableRiders === 0 ? (activeDemand > 0 ? 3 : 0) : activeDemand / availableRiders;

  let multiplier = 1.0;
  if (ratio >= 2.5) multiplier = 2.0;
  else if (ratio >= 1.8) multiplier = 1.6;
  else if (ratio >= 1.2) multiplier = 1.3;
  else if (ratio >= 0.8) multiplier = 1.15;

  return {
    cell,
    active_demand: activeDemand,
    available_riders: availableRiders,
    ratio: Number(ratio.toFixed(2)),
    surge_multiplier: multiplier,
  };
}

export interface BatchCheckInput {
  newRestaurant: LatLng;
  newDropoff: LatLng;
  existingOrders: Array<{
    orderId: string;
    restaurant: LatLng;
    dropoff: LatLng;
  }>;
}

export interface BatchMatch {
  batchOfOrderId: string;
  restDistanceKm: number;
  dropoffDistanceKm: number;
}

/**
 * Checks whether a new READY order can safely be batched onto a rider
 * who already carries 1 active order (capacity >= 2).
 */
export function findCompatibleBatchOrder(input: BatchCheckInput): BatchMatch | null {
  const newBearing = bearingDegrees(input.newRestaurant, input.newDropoff);

  for (const existing of input.existingOrders) {
    const restDist = haversineDistanceKm(existing.restaurant, input.newRestaurant);
    if (restDist > 1.5) continue;

    const dropoffDist = haversineDistanceKm(existing.dropoff, input.newDropoff);
    const existingBearing = bearingDegrees(existing.restaurant, existing.dropoff);
    const headingDiff = angleDiffDegrees(existingBearing, newBearing);

    if (dropoffDist <= 2.5 || headingDiff <= 45) {
      return {
        batchOfOrderId: existing.orderId,
        restDistanceKm: Number(restDist.toFixed(2)),
        dropoffDistanceKm: Number(dropoffDist.toFixed(2)),
      };
    }
  }
  return null;
}

/**
 * Lower score is better. Combines distance, current load fairness, batch bonus, and surge pressure.
 */
export function scoreCandidateRider(params: {
  distanceKm: number;
  activeOrders: number;
  capacity: number;
  isBatchCompatible: boolean;
  surgeMultiplier: number;
}): number {
  let score = params.distanceKm;

  if (params.isBatchCompatible) {
    // Reward route-compatible batching so one rider serves 2 nearby orders
    score -= 1.2;
  } else if (params.activeOrders > 0) {
    // Slight penalty for non-batched busy riders when surge is low
    score += params.surgeMultiplier > 1.3 ? 0.4 : 1.0;
  }

  // Spread load evenly when multiple idle riders are nearby
  score += (params.activeOrders / params.capacity) * 0.5;
  return score;
}
