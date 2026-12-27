import { describe, expect, it } from 'vitest';
import { canRolePerformTransition, isLegalTransition } from '../src/modules/orders/state-machine.js';
import { computeWebhookSignature, parseSignatureHeader, verifyWebhookSignature } from '../src/modules/payments/routes.js';
import { estimateOrderEta, haversineDistanceKm } from '../src/lib/geo.js';
import { findCompatibleBatchOrder, scoreCandidateRider } from '../src/modules/dispatch/scoring.js';
import { classifyDelayReason, type OrderFacts } from '../src/modules/support/tools.js';
import { buildGroundedFallbackAnswer } from '../src/modules/support/routes.js';
import { buildPgPoolConfig } from '../src/db/pool.js';
import { buildRedisOptions } from '../src/redis/client.js';

describe('Order State Machine', () => {
  it('allows legal lifecycle transitions', () => {
    expect(isLegalTransition('PLACED', 'ACCEPTED')).toBe(true);
    expect(isLegalTransition('ACCEPTED', 'READY')).toBe(true);
    expect(isLegalTransition('READY', 'PICKED_UP')).toBe(true);
    expect(isLegalTransition('PICKED_UP', 'DELIVERED')).toBe(true);
    expect(isLegalTransition('PLACED', 'CANCELLED')).toBe(true);
    expect(isLegalTransition('READY', 'CANCELLED')).toBe(true);
  });

  it('rejects illegal transitions and terminal exits', () => {
    expect(isLegalTransition('PLACED', 'READY')).toBe(false);
    expect(isLegalTransition('PLACED', 'DELIVERED')).toBe(false);
    expect(isLegalTransition('ACCEPTED', 'DELIVERED')).toBe(false);
    expect(isLegalTransition('DELIVERED', 'CANCELLED')).toBe(false);
    expect(isLegalTransition('CANCELLED', 'ACCEPTED')).toBe(false);
    expect(isLegalTransition('PICKED_UP', 'CANCELLED')).toBe(false);
  });

  it('enforces role permissions per transition', () => {
    expect(canRolePerformTransition('customer', 'PLACED', 'CANCELLED')).toBe(true);
    expect(canRolePerformTransition('customer', 'PLACED', 'ACCEPTED')).toBe(false);
    expect(canRolePerformTransition('restaurant', 'ACCEPTED', 'READY')).toBe(true);
    expect(canRolePerformTransition('restaurant', 'READY', 'PICKED_UP')).toBe(false);
    expect(canRolePerformTransition('rider', 'READY', 'PICKED_UP')).toBe(true);
    expect(canRolePerformTransition('rider', 'PICKED_UP', 'DELIVERED')).toBe(true);
    expect(canRolePerformTransition('rider', 'ACCEPTED', 'READY')).toBe(false);
    expect(canRolePerformTransition('admin', 'READY', 'CANCELLED')).toBe(true);
  });
});

describe('Payment Webhook HMAC Verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = Buffer.from(
    JSON.stringify({ id: 'evt_123', type: 'payment.succeeded', data: { order_id: 'ord_1', amount: 250 } }),
  );
  const nowSec = 1766830000;

  it('accepts valid HMAC-SHA256 signature within timestamp tolerance', () => {
    const sig = computeWebhookSignature(secret, nowSec, rawBody);
    const header = `t=${nowSec},v1=${sig}`;
    expect(parseSignatureHeader(header)).toEqual({ timestamp: nowSec, signatureHex: sig });
    expect(verifyWebhookSignature({ secret, headerValue: header, rawBody, nowSeconds: nowSec + 10 })).toEqual({
      ok: true,
      timestamp: nowSec,
    });
  });

  it('rejects forged signature', () => {
    const badSig = 'a'.repeat(64);
    const res = verifyWebhookSignature({ secret, headerValue: `t=${nowSec},v1=${badSig}`, rawBody, nowSeconds: nowSec });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects tampered body', () => {
    const sig = computeWebhookSignature(secret, nowSec, rawBody);
    const tampered = Buffer.from(
      JSON.stringify({ id: 'evt_123', type: 'payment.succeeded', data: { order_id: 'ord_1', amount: 1 } }),
    );
    const res = verifyWebhookSignature({
      secret,
      headerValue: `t=${nowSec},v1=${sig}`,
      rawBody: tampered,
      nowSeconds: nowSec,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects expired timestamp (replay protection)', () => {
    const oldTs = nowSec - 600;
    const sig = computeWebhookSignature(secret, oldTs, rawBody);
    const res = verifyWebhookSignature({
      secret,
      headerValue: `t=${oldTs},v1=${sig}`,
      rawBody,
      nowSeconds: nowSec,
      toleranceSeconds: 300,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('SIGNATURE_EXPIRED');
  });
});

describe('Geo & ETA Helpers', () => {
  const rest = { lat: 12.9716, lng: 77.5946 };
  const dropoff = { lat: 12.9916, lng: 77.6146 };

  it('computes sensible distance and ETA across phases', () => {
    const dist = haversineDistanceKm(rest, dropoff);
    expect(dist).toBeGreaterThan(2.5);
    expect(dist).toBeLessThan(3.8);

    const prepEta = estimateOrderEta({ status: 'ACCEPTED', restaurant: rest, dropoff });
    const pickupEta = estimateOrderEta({
      status: 'READY',
      restaurant: rest,
      dropoff,
      riderLocation: { lat: 12.965, lng: 77.59 },
    });
    const deliveredEta = estimateOrderEta({ status: 'DELIVERED', restaurant: rest, dropoff });

    expect(prepEta.phase).toBe('PREPARING');
    expect(prepEta.eta_seconds).toBeGreaterThan(480);
    expect(pickupEta.phase).toBe('TO_RESTAURANT');
    expect(pickupEta.eta_seconds).toBeGreaterThan(120);
    expect(deliveredEta.eta_seconds).toBe(0);
    expect(deliveredEta.phase).toBe('DELIVERED');
  });
});

describe('Batching & Surge Scoring (Bonus)', () => {
  it('matches compatible orders along same route for batching', () => {
    const match = findCompatibleBatchOrder({
      newRestaurant: { lat: 12.972, lng: 77.595 },
      newDropoff: { lat: 12.992, lng: 77.615 },
      existingOrders: [
        {
          orderId: 'ord-existing',
          restaurant: { lat: 12.9716, lng: 77.5946 },
          dropoff: { lat: 12.991, lng: 77.614 },
        },
      ],
    });
    expect(match).not.toBeNull();
    expect(match?.batchOfOrderId).toBe('ord-existing');

    const batchScore = scoreCandidateRider({
      distanceKm: 1.5,
      activeOrders: 1,
      capacity: 2,
      isBatchCompatible: true,
      surgeMultiplier: 1.4,
    });
    const nonBatchScore = scoreCandidateRider({
      distanceKm: 1.5,
      activeOrders: 1,
      capacity: 2,
      isBatchCompatible: false,
      surgeMultiplier: 1.4,
    });
    expect(batchScore).toBeLessThan(nonBatchScore);
  });

  it('rejects incompatible restaurants far apart', () => {
    const match = findCompatibleBatchOrder({
      newRestaurant: { lat: 13.05, lng: 77.7 },
      newDropoff: { lat: 13.08, lng: 77.72 },
      existingOrders: [
        {
          orderId: 'ord-far',
          restaurant: { lat: 12.9716, lng: 77.5946 },
          dropoff: { lat: 12.991, lng: 77.614 },
        },
      ],
    });
    expect(match).toBeNull();
  });
});

describe('Grounded AI Support Delay Classifier', () => {
  function baseFacts(overrides: Partial<OrderFacts> = {}): OrderFacts {
    const nowIso = new Date().toISOString();
    return {
      order_id: 'ord-test',
      status: 'READY',
      payment_status: 'PAID',
      total: 350,
      rider_id: null,
      created_at: nowIso,
      accepted_at: nowIso,
      ready_at: nowIso,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      rest_lat: 12.9716,
      rest_lng: 77.5946,
      dropoff_lat: 12.9816,
      dropoff_lng: 77.6046,
      rider_online: null,
      rider_location: null,
      offer_stats: { total_offers: 0, pending_offers: 0, expired_offers: 0, rejected_offers: 0 },
      eta: {
        eta_seconds: 600,
        eta_minutes: 10,
        distance_km: 2.1,
        phase: 'PREPARING',
        speed_kmh: 22,
        updated_at: nowIso,
      },
      events: [],
      ...overrides,
    };
  }

  it('classifies NO_RIDER_NEARBY and OFFER_TIMEOUTS accurately', () => {
    const noRider = classifyDelayReason(baseFacts());
    expect(noRider.code).toBe('NO_RIDER_NEARBY');

    const timeouts = classifyDelayReason(
      baseFacts({ offer_stats: { total_offers: 3, pending_offers: 1, expired_offers: 2, rejected_offers: 0 } }),
    );
    expect(timeouts.code).toBe('OFFER_TIMEOUTS');

    const fallback = buildGroundedFallbackAnswer(baseFacts(), noRider);
    expect(fallback).toContain('READY');
    expect(fallback).toContain('NO_RIDER_NEARBY');
  });

  it('classifies PAYMENT_PENDING and RIDER_OFFLINE', () => {
    const pendingPay = classifyDelayReason(baseFacts({ status: 'PLACED', payment_status: 'PENDING' }));
    expect(pendingPay.code).toBe('PAYMENT_PENDING');

    const offlineRider = classifyDelayReason(baseFacts({ rider_id: 'r1', rider_online: false }));
    expect(offlineRider.code).toBe('RIDER_OFFLINE');
  });
});

describe('Managed Cloud DB/Redis Config Helpers', () => {
  it('keeps local Postgres URL non-TLS', () => {
    const parsed = buildPgPoolConfig('postgres://tomato:tomato@localhost:5432/tomato_live');
    expect(parsed.config.ssl).toBeUndefined();
    expect(parsed.summary.sslEnabled).toBe(false);
    expect(parsed.summary.channelBindingStripped).toBe(false);
  });

  it('enables safe SSL and strips channel_binding for Neon Postgres URLs', () => {
    const parsed = buildPgPoolConfig(
      'postgresql://user:pass@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
    );
    expect(parsed.config.ssl).toEqual({ rejectUnauthorized: false });
    expect(parsed.summary.sslEnabled).toBe(true);
    expect(parsed.summary.channelBindingStripped).toBe(true);
    expect(parsed.config.connectionString).not.toContain('channel_binding');
    expect(parsed.config.connectionString).not.toContain('sslmode');
  });

  it('preserves strict CA verification for sslmode=verify-full', () => {
    const parsed = buildPgPoolConfig('postgresql://user:pass@db.example.com/app?sslmode=verify-full');
    expect(parsed.config.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('enables TLS with SNI only for rediss:// URLs', () => {
    const local = buildRedisOptions('redis://localhost:6379', { maxRetriesPerRequest: null });
    expect(local.tls).toBeUndefined();
    expect(local.maxRetriesPerRequest).toBeNull();

    const upstash = buildRedisOptions('rediss://default:token@ample-cat-12345.upstash.io:6379', {
      maxRetriesPerRequest: null,
    });
    expect(upstash.tls).toEqual({ servername: 'ample-cat-12345.upstash.io' });
    expect(upstash.maxRetriesPerRequest).toBeNull();
  });
});
