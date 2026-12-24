export async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Request failed (${res.status})`;
    const code = data?.error?.code || 'HTTP_ERROR';
    const err = new Error(msg);
    err.code = code;
    err.status = res.status;
    throw err;
  }
  return data;
}

const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Constant-speed linear step along the path from (fromLat, fromLng) toward (toLat, toLng).
 * Arrives cleanly at the exact target coordinate once within stepKm.
 */
export function stepLinearKm(fromLat, fromLng, toLat, toLng, stepKm = 0.22) {
  const distKm = haversineKm(fromLat, fromLng, toLat, toLng);
  if (distKm <= stepKm || distKm < 0.02) {
    return { lat: Number(toLat.toFixed(6)), lng: Number(toLng.toFixed(6)), arrived: true, remainingKm: 0 };
  }
  const ratio = stepKm / distKm;
  const nextLat = fromLat + (toLat - fromLat) * ratio;
  const nextLng = fromLng + (toLng - fromLng) * ratio;
  return {
    lat: Number(nextLat.toFixed(6)),
    lng: Number(nextLng.toFixed(6)),
    arrived: false,
    remainingKm: Number((distKm - stepKm).toFixed(2)),
  };
}
