import type { UserRole } from '../../types/fastify.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function canRolePerformTransition(role: UserRole, from: OrderStatus, to: OrderStatus): boolean {
  if (role === 'admin') return true;

  if (to === 'ACCEPTED') {
    return role === 'restaurant' && from === 'PLACED';
  }
  if (to === 'READY') {
    return role === 'restaurant' && from === 'ACCEPTED';
  }
  if (to === 'PICKED_UP') {
    return role === 'rider' && from === 'READY';
  }
  if (to === 'DELIVERED') {
    return role === 'rider' && from === 'PICKED_UP';
  }
  if (to === 'CANCELLED') {
    if (from === 'PLACED') return role === 'customer' || role === 'restaurant';
    if (from === 'ACCEPTED' || from === 'READY') return role === 'restaurant';
    return false;
  }
  return false;
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}
