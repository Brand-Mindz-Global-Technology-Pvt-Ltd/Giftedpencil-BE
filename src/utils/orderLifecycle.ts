export const ORDER_STATUSES = ['Pending', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const;
export type OrderStatus = typeof ORDER_STATUSES[number];

const TRANSITIONS: Record<string, string[]> = {
  Pending: ['Confirmed', 'Cancelled'],
  Confirmed: ['Processing'],
  Processing: ['Shipped'],
  Shipped: ['Delivered'],
  Delivered: [],
  Cancelled: []
};

export function normalizeOrderStatus(value: unknown): OrderStatus | null {
  const found = ORDER_STATUSES.find((status) => status.toLowerCase() === String(value || '').trim().toLowerCase());
  return found || null;
}

export function canTransition(from: unknown, to: unknown): boolean {
  const current = normalizeOrderStatus(from);
  const next = normalizeOrderStatus(to);
  return Boolean(current && next && TRANSITIONS[current]?.includes(next));
}

export function canCancel(status: unknown): boolean {
  return normalizeOrderStatus(status) === 'Pending';
}

export function isShippingEligible(status: unknown): boolean {
  const normalized = normalizeOrderStatus(status);
  return normalized === 'Confirmed' || normalized === 'Processing';
}
