import React, { useEffect, useState } from 'react';
import { Bike, CheckCircle2, MapPin, Navigation, PackageCheck } from 'lucide-react';
import { apiFetch, haversineKm, stepLinearKm } from '../api.js';

export default function RiderSimulator({
  riders = [],
  orders = [],
  offersByRider = {},
  onAcceptOffer,
  onOrderTransition,
  onRiderMoved,
  onToast,
}) {
  const [selectedRiderId, setSelectedRiderId] = useState(riders[0]?.id || '');
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    if (!selectedRiderId && riders.length > 0) {
      setSelectedRiderId(riders[0].id);
    }
  }, [riders, selectedRiderId]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  if (riders.length === 0) {
    return (
      <div className="card">
        <h2 className="card-title">Fleet &amp; Rider Inspector</h2>
        <p className="muted">Initialize the live fleet first to inspect all riders, capacity slots, 30s offer countdowns, and batching.</p>
      </div>
    );
  }

  const rider = riders.find((r) => r.id === selectedRiderId) || riders[0];
  const offers = offersByRider[rider.id] || [];
  const activeOrders = orders.filter(
    (o) => o.assigned_rider_id === rider.id && o.status !== 'DELIVERED' && o.status !== 'CANCELLED'
  );

  const moveTowardOrder = async (order) => {
    const target = order.status === 'PICKED_UP' ? order.dropoff_location : order.pickup_location;
    if (!target) {
      onToast('error', 'Order coordinates missing');
      return;
    }
    const next = stepLinearKm(rider.lat, rider.lng, target.lat, target.lng, 0.25);
    try {
      await apiFetch(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: next.lat, lng: next.lng, speed_kmh: 30 }),
      });
      onRiderMoved(rider.id, next.lat, next.lng);
      onToast('info', next.arrived ? 'Rider arrived at target!' : `GPS ping sent (${next.remainingKm} km left)`);
    } catch (err) {
      onToast('error', err.message);
    }
  };

  return (
    <div className="grid-2">
      <div className="card">
        <div className="card-head">
          <h2 className="card-title">
            <Bike size={18} color="#10b981" /> Rider Console
          </h2>
          <span className="badge badge-emerald tabular">
            Capacity: {activeOrders.length} / {rider.capacity}
          </span>
        </div>

        <div className="field">
          <label htmlFor="rider-select">Select Rider</label>
          <select
            id="rider-select"
            className="select"
            value={rider.id}
            onChange={(e) => setSelectedRiderId(e.target.value)}
          >
            {riders.map((r, i) => {
              const cnt = orders.filter(
                (o) => o.assigned_rider_id === r.id && o.status !== 'DELIVERED' && o.status !== 'CANCELLED'
              ).length;
              const offCnt = (offersByRider[r.id] || []).length;
              return (
                <option key={r.id} value={r.id}>
                  Rider #{i + 1} ({r.id}) — {cnt}/{r.capacity} active · {offCnt} offers
                </option>
              );
            })}
          </select>
        </div>

        <div className="row-wrap muted mono" style={{ fontSize: '0.8rem' }}>
          <MapPin size={14} /> ({rider.lat.toFixed(5)}, {rider.lng.toFixed(5)})
        </div>

        <h3 style={{ margin: 0, fontSize: '0.9rem' }}>Incoming Offers (30s Window)</h3>
        <div className="scroll-list">
          {offers.length === 0 ? (
            <p className="muted">No pending offers for this rider right now.</p>
          ) : (
            offers.map((off) => {
              const remainingMs = Math.max(0, off.expires_at - nowMs);
              const pct = Math.min(100, (remainingMs / 30_000) * 100);
              return (
                <div
                  key={off.offer_id}
                  className="stack-sm"
                  style={{
                    padding: '0.75rem',
                    borderRadius: '10px',
                    border: '1px solid var(--border)',
                    background: 'var(--surface-elevated)',
                  }}
                >
                  <div className="card-head">
                    <strong className="mono" style={{ fontSize: '0.82rem' }}>{off.order_id}</strong>
                    <span className={`badge ${off.strategy === 'ROUTE_BATCH' ? 'badge-violet' : 'badge-amber'} tabular`}>
                      {off.strategy} · {Math.ceil(remainingMs / 1000)}s left
                    </span>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="card-head">
                    <span className="muted">{off.distance_km ?? 0} km from restaurant</span>
                    <button
                      type="button"
                      className="btn btn-emerald btn-sm"
                      onClick={() => onAcceptOffer(rider, off.offer_id)}
                    >
                      <CheckCircle2 size={14} /> Accept Offer
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="card">
        <h2 className="card-title">
          <PackageCheck size={18} color="#38bdf8" /> Assigned Deliveries ({activeOrders.length})
        </h2>
        <div className="scroll-list">
          {activeOrders.length === 0 ? (
            <p className="muted">Accept an offer to control pickup and delivery legs.</p>
          ) : (
            activeOrders.map((ord) => {
              const distToRest = ord.pickup_location
                ? haversineKm(rider.lat, rider.lng, ord.pickup_location.lat, ord.pickup_location.lng)
                : 0;
              const distToDrop = ord.dropoff_location
                ? haversineKm(rider.lat, rider.lng, ord.dropoff_location.lat, ord.dropoff_location.lng)
                : 0;
              const atRest = distToRest <= 0.08;
              const atDrop = distToDrop <= 0.08;

              return (
                <div
                  key={ord.id}
                  className="stack-sm"
                  style={{
                    padding: '0.8rem',
                    borderRadius: '10px',
                    border: '1px solid var(--border)',
                    background: 'var(--surface-elevated)',
                  }}
                >
                  <div className="card-head">
                    <strong className="mono">{ord.id}</strong>
                    <span className="badge badge-sky">{ord.status}</span>
                  </div>
                  <div className="muted tabular" style={{ fontSize: '0.78rem' }}>
                    {ord.status === 'READY'
                      ? `Leg 1: ${distToRest.toFixed(2)} km to Restaurant`
                      : `Leg 2: ${distToDrop.toFixed(2)} km to Customer`}
                  </div>
                  <div className="row-wrap">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => moveTowardOrder(ord)}
                    >
                      <Navigation size={13} /> Move Step (250m)
                    </button>
                    {ord.status === 'READY' && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!atRest}
                        title={atRest ? 'Pick up order' : 'Move rider to restaurant first'}
                        onClick={() => onOrderTransition(ord.id, 'PICKED_UP', rider.token)}
                      >
                        Mark PICKED_UP
                      </button>
                    )}
                    {ord.status === 'PICKED_UP' && (
                      <button
                        type="button"
                        className="btn btn-emerald btn-sm"
                        disabled={!atDrop}
                        title={atDrop ? 'Deliver order' : 'Move rider to customer dropoff first'}
                        onClick={() => onOrderTransition(ord.id, 'DELIVERED', rider.token)}
                      >
                        Mark DELIVERED
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
