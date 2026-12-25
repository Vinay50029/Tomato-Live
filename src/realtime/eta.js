import { haversineKm } from '../location/store.js';

const DEFAULT_SPEED_KMH = 25;
const PREP_BUFFER_SECONDS = 480;
const HANDOFF_BUFFER_SECONDS = 120;

export function computeOrderEta(input) {
  const speed =
    input.riderSpeedKmh && input.riderSpeedKmh >= 8 && input.riderSpeedKmh <= 55
      ? input.riderSpeedKmh
      : DEFAULT_SPEED_KMH;

  if (input.orderStatus === 'DELIVERED' || input.orderStatus === 'CANCELLED') {
    return { etaSeconds: 0, etaMinutes: 0, distanceKm: 0 };
  }

  const legRestaurantToCustomerKm = haversineKm(
    input.pickupLat,
    input.pickupLng,
    input.dropoffLat,
    input.dropoffLng
  );
  const deliveryTravelSec = (legRestaurantToCustomerKm / speed) * 3600;

  if (input.orderStatus === 'PICKED_UP') {
    const remainingKm =
      input.riderLat != null && input.riderLng != null
        ? haversineKm(input.riderLat, input.riderLng, input.dropoffLat, input.dropoffLng)
        : legRestaurantToCustomerKm;
    if (remainingKm <= 0.05) {
      return { etaSeconds: 0, etaMinutes: 0, distanceKm: 0 };
    }
    const sec = Math.max(15, Math.round((remainingKm / speed) * 3600));
    return {
      etaSeconds: sec,
      etaMinutes: Math.max(1, Math.round(sec / 60)),
      distanceKm: Number(remainingKm.toFixed(2)),
    };
  }

  if (input.orderStatus === 'READY') {
    if (input.riderLat != null && input.riderLng != null) {
      const toPickupKm = haversineKm(
        input.riderLat,
        input.riderLng,
        input.pickupLat,
        input.pickupLng
      );
      const totalKm = toPickupKm + legRestaurantToCustomerKm;
      const handoff = toPickupKm <= 0.05 ? 30 : HANDOFF_BUFFER_SECONDS;
      const sec = Math.max(
        30,
        Math.round((toPickupKm / speed) * 3600 + handoff + deliveryTravelSec)
      );
      return {
        etaSeconds: sec,
        etaMinutes: Math.max(1, Math.round(sec / 60)),
        distanceKm: Number(totalKm.toFixed(2)),
      };
    }
    const sec = Math.round(HANDOFF_BUFFER_SECONDS + 180 + deliveryTravelSec);
    return {
      etaSeconds: sec,
      etaMinutes: Math.max(1, Math.round(sec / 60)),
      distanceKm: Number(legRestaurantToCustomerKm.toFixed(2)),
    };
  }

  // PLACED or ACCEPTED
  const sec = Math.round(PREP_BUFFER_SECONDS + HANDOFF_BUFFER_SECONDS + deliveryTravelSec);
  return {
    etaSeconds: sec,
    etaMinutes: Math.max(1, Math.round(sec / 60)),
    distanceKm: Number(legRestaurantToCustomerKm.toFixed(2)),
  };
}
