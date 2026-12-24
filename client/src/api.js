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

export function stepToward(fromLat, fromLng, toLat, toLng, fraction = 0.28) {
  const dLat = toLat - fromLat;
  const dLng = toLng - fromLng;
  if (Math.hypot(dLat, dLng) < 0.0003) {
    return { lat: toLat, lng: toLng, arrived: true };
  }
  return {
    lat: Number((fromLat + dLat * fraction).toFixed(6)),
    lng: Number((fromLng + dLng * fraction).toFixed(6)),
    arrived: false,
  };
}

export function formatTimeAgo(ts) {
  if (!ts) return 'never';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}
