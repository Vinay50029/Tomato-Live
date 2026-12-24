import { AppError } from '../errors.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

const ALLOWED_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function validateOrderTransition({
  fromStatus,
  toStatus,
  paymentStatus,
  actorRole,
  actorId,
  customerId,
  restaurantId,
  assignedRiderId,
}) {
  if (!ORDER_STATUSES.includes(toStatus)) {
    throw new AppError(400, 'INVALID_STATUS', `Unknown order status: ${toStatus}`);
  }

  const allowedTargets = ALLOWED_TRANSITIONS[fromStatus];
  if (!allowedTargets.includes(toStatus)) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      `Cannot transition order from ${fromStatus} to ${toStatus}`,
      { from: fromStatus, to: toStatus, allowed: allowedTargets }
    );
  }

  if (toStatus === 'ACCEPTED' || toStatus === 'READY') {
    if (actorRole !== 'admin' && (actorRole !== 'restaurant' || actorId !== restaurantId)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the owning restaurant or admin can mark order ${toStatus}`
      );
    }
  }

  if (toStatus === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds',
      { payment_status: paymentStatus }
    );
  }

  if (toStatus === 'PICKED_UP' || toStatus === 'DELIVERED') {
    if (actorRole !== 'admin' && (actorRole !== 'rider' || actorId !== assignedRiderId)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider or admin can mark order ${toStatus}`
      );
    }
    if (!assignedRiderId) {
      throw new AppError(
        409,
        'NO_RIDER_ASSIGNED',
        `Cannot mark order ${toStatus} without an assigned rider`
      );
    }
  }

  if (toStatus === 'CANCELLED') {
    const isOwningCustomer = actorRole === 'customer' && actorId === customerId;
    const isOwningRestaurant = actorRole === 'restaurant' && actorId === restaurantId;
    if (actorRole !== 'admin' && !isOwningCustomer && !isOwningRestaurant) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the customer, owning restaurant, or admin can cancel this order'
      );
    }
  }
}
