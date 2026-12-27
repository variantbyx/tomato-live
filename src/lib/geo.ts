export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
const ROAD_DISTANCE_FACTOR = 1.3;
const DEFAULT_SPEED_KMH = 22;
const MIN_SPEED_KMH = 12;
const MAX_SPEED_KMH = 40;
const PICKUP_BUFFER_SECONDS = 120;
const PREP_BUFFER_SECONDS = 480;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDegrees(rad: number): number {
  return (rad * 180) / Math.PI;
}

export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDegrees(from: LatLng, to: LatLng): number {
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);
  const dLng = toRadians(to.lng - from.lng);

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

export function angleDiffDegrees(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Coarse ~2km grid cell identifier used for surge demand/supply tracking.
 */
export function geoCellKey(lat: number, lng: number, gridSizeDeg = 0.02): string {
  const row = Math.floor(lat / gridSizeDeg);
  const col = Math.floor(lng / gridSizeDeg);
  return `${row}:${col}`;
}

export type EtaPhase = 'PREPARING' | 'TO_RESTAURANT' | 'TO_CUSTOMER' | 'DELIVERED' | 'CANCELLED';

export interface EtaResult {
  eta_seconds: number;
  eta_minutes: number;
  distance_km: number;
  phase: EtaPhase;
  speed_kmh: number;
  updated_at: string;
}

export function clampSpeedKmh(speedKmh?: number | null): number {
  if (typeof speedKmh !== 'number' || !Number.isFinite(speedKmh) || speedKmh <= 0) {
    return DEFAULT_SPEED_KMH;
  }
  return Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, speedKmh));
}

export function estimateOrderEta(params: {
  status: string;
  restaurant: LatLng;
  dropoff: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedKmh?: number | null;
}): EtaResult {
  const nowIso = new Date().toISOString();
  const speed = clampSpeedKmh(params.riderSpeedKmh);

  if (params.status === 'DELIVERED') {
    return { eta_seconds: 0, eta_minutes: 0, distance_km: 0, phase: 'DELIVERED', speed_kmh: speed, updated_at: nowIso };
  }

  if (params.status === 'CANCELLED') {
    return { eta_seconds: 0, eta_minutes: 0, distance_km: 0, phase: 'CANCELLED', speed_kmh: speed, updated_at: nowIso };
  }

  const restToDropKm = haversineDistanceKm(params.restaurant, params.dropoff) * ROAD_DISTANCE_FACTOR;

  if (params.status === 'PICKED_UP') {
    const start = params.riderLocation ?? params.restaurant;
    const distanceKm = haversineDistanceKm(start, params.dropoff) * ROAD_DISTANCE_FACTOR;
    const etaSec = Math.max(30, Math.round((distanceKm / speed) * 3600));
    return {
      eta_seconds: etaSec,
      eta_minutes: Math.max(1, Math.round(etaSec / 60)),
      distance_km: Number(distanceKm.toFixed(2)),
      phase: 'TO_CUSTOMER',
      speed_kmh: Number(speed.toFixed(1)),
      updated_at: nowIso,
    };
  }

  if (params.status === 'READY' && params.riderLocation) {
    const toRestKm = haversineDistanceKm(params.riderLocation, params.restaurant) * ROAD_DISTANCE_FACTOR;
    const totalKm = toRestKm + restToDropKm;
    const etaSec = Math.max(60, Math.round((totalKm / speed) * 3600) + PICKUP_BUFFER_SECONDS);
    return {
      eta_seconds: etaSec,
      eta_minutes: Math.max(1, Math.round(etaSec / 60)),
      distance_km: Number(totalKm.toFixed(2)),
      phase: 'TO_RESTAURANT',
      speed_kmh: Number(speed.toFixed(1)),
      updated_at: nowIso,
    };
  }

  const buffer = params.status === 'READY' ? PICKUP_BUFFER_SECONDS : PREP_BUFFER_SECONDS;
  const etaSec = Math.max(120, Math.round((restToDropKm / speed) * 3600) + buffer);
  return {
    eta_seconds: etaSec,
    eta_minutes: Math.max(1, Math.round(etaSec / 60)),
    distance_km: Number(restToDropKm.toFixed(2)),
    phase: 'PREPARING',
    speed_kmh: Number(speed.toFixed(1)),
    updated_at: nowIso,
  };
}
