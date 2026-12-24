import React, { useMemo, useState } from 'react';
import { Maximize2, Minimize2, RotateCcw } from 'lucide-react';

export default function CityRadarMap({
  center,
  restaurants = [],
  riders = [],
  orders = [],
  selectedOrderId,
  onSelectOrder,
}) {
  const [zoom, setZoom] = useState(1);
  const [hovered, setHovered] = useState(null);

  const project = useMemo(() => {
    const span = 0.042 / zoom;
    return (lat, lng) => {
      const x = 320 + ((lng - center.lng) / span) * 560;
      const y = 200 - ((lat - center.lat) / span) * 340;
      return {
        x: Math.max(18, Math.min(622, x)),
        y: Math.max(18, Math.min(382, y)),
      };
    };
  }, [center.lat, center.lng, zoom]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;

  return (
    <div className="card">
      <div className="card-head">
        <h2 className="card-title">Live City Dispatch Radar</h2>
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setZoom((z) => Math.min(2.4, Number((z + 0.3).toFixed(1))))}
            aria-label="Zoom in radar"
          >
            <Maximize2 size={14} /> Zoom In
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setZoom((z) => Math.max(0.7, Number((z - 0.3).toFixed(1))))}
            aria-label="Zoom out radar"
          >
            <Minimize2 size={14} /> Out
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setZoom(1)}
            aria-label="Reset radar zoom"
          >
            <RotateCcw size={14} /> Reset
          </button>
        </div>
      </div>

      <div className="radar-wrap">
        <svg
          className="radar-svg"
          viewBox="0 0 640 400"
          role="img"
          aria-label="Live Bengaluru dispatch radar showing restaurants, delivery dropoffs, routes, and moving riders"
        >
          {/* Subtle coordinate grid & range rings */}
          <g stroke="rgba(148,163,184,0.09)" strokeWidth="1" aria-hidden="true">
            {[80, 160, 240, 320, 400, 480, 560].map((x) => (
              <line key={`vx-${x}`} x1={x} y1="0" x2={x} y2="400" />
            ))}
            {[80, 160, 240, 320].map((y) => (
              <line key={`hy-${y}`} x1="0" y1={y} x2="640" y2={y} />
            ))}
            <circle cx="320" cy="200" r="70" fill="none" strokeDasharray="4 4" />
            <circle cx="320" cy="200" r="145" fill="none" strokeDasharray="4 4" />
            <circle cx="320" cy="200" r="220" fill="none" strokeDasharray="4 4" />
          </g>

          {/* Active delivery routes */}
          {orders
            .filter(
              (o) =>
                o.status !== 'DELIVERED' &&
                o.status !== 'CANCELLED' &&
                o.pickup_location &&
                o.dropoff_location
            )
            .map((order) => {
              const pickup = project(order.pickup_location.lat, order.pickup_location.lng);
              const drop = project(order.dropoff_location.lat, order.dropoff_location.lng);
              const isSel = order.id === selectedOrderId;
              const rider = riders.find((r) => r.id === order.assigned_rider_id);
              const riderPt = rider ? project(rider.lat, rider.lng) : null;

              return (
                <g key={`route-${order.id}`} onClick={() => onSelectOrder?.(order.id)} style={{ cursor: 'pointer' }}>
                  <line
                    x1={pickup.x}
                    y1={pickup.y}
                    x2={drop.x}
                    y2={drop.y}
                    stroke={isSel ? '#38bdf8' : 'rgba(56,189,248,0.3)'}
                    strokeWidth={isSel ? 2.5 : 1.2}
                    strokeDasharray="6 5"
                  />
                  {riderPt && (
                    <line
                      x1={riderPt.x}
                      y1={riderPt.y}
                      x2={order.status === 'PICKED_UP' ? drop.x : pickup.x}
                      y2={order.status === 'PICKED_UP' ? drop.y : pickup.y}
                      stroke="#10b981"
                      strokeWidth={isSel ? 2.4 : 1.4}
                    />
                  )}
                  <circle
                    cx={drop.x}
                    cy={drop.y}
                    r={isSel ? 7 : 5}
                    fill="#38bdf8"
                    stroke="#070b14"
                    strokeWidth="2"
                  />
                  {isSel && (
                    <text x={drop.x + 10} y={drop.y + 4} fill="#bae6fd" fontSize="11" fontWeight="600">
                      Dropoff ({order.id.slice(-5)})
                    </text>
                  )}
                </g>
              );
            })}

          {/* Restaurants */}
          {restaurants.map((rest, idx) => {
            const p = project(rest.lat, rest.lng);
            return (
              <g
                key={rest.id}
                onMouseEnter={() =>
                  setHovered({ title: `Restaurant #${idx + 1}`, sub: `${rest.id} (${rest.lat.toFixed(4)}, ${rest.lng.toFixed(4)})` })
                }
                onMouseLeave={() => setHovered(null)}
              >
                <rect
                  x={p.x - 6}
                  y={p.y - 6}
                  width="12"
                  height="12"
                  rx="3"
                  fill="#f59e0b"
                  stroke="#070b14"
                  strokeWidth="2"
                />
                <text x={p.x + 9} y={p.y + 4} fill="#fde68a" fontSize="10" fontWeight="600">
                  R{idx + 1}
                </text>
              </g>
            );
          })}

          {/* Moving Riders */}
          {riders.map((rider, idx) => {
            const p = project(rider.lat, rider.lng);
            const activeCount = orders.filter(
              (o) =>
                o.assigned_rider_id === rider.id &&
                o.status !== 'DELIVERED' &&
                o.status !== 'CANCELLED'
            ).length;
            const isSelectedRider = selectedOrder?.assigned_rider_id === rider.id;
            const color = isSelectedRider ? '#10b981' : activeCount > 0 ? '#a78bfa' : '#64748b';

            return (
              <g
                key={rider.id}
                onMouseEnter={() =>
                  setHovered({
                    title: `Rider #${idx + 1} (${rider.id})`,
                    sub: `Load: ${activeCount}/${rider.capacity} · GPS (${rider.lat.toFixed(4)}, ${rider.lng.toFixed(4)})`,
                  })
                }
                onMouseLeave={() => setHovered(null)}
              >
                {activeCount > 0 && (
                  <circle cx={p.x} cy={p.y} r="10" fill="none" stroke={color} strokeWidth="1.8" className="pulse-ring" />
                )}
                <circle cx={p.x} cy={p.y} r={isSelectedRider ? 7.5 : 5.5} fill={color} stroke="#070b14" strokeWidth="2" />
                <text x={p.x + 8} y={p.y + 4} fill="#e2e8f0" fontSize="10">
                  D{idx + 1}
                  {activeCount > 0 ? ` (${activeCount}/${rider.capacity})` : ''}
                </text>
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div className="radar-tooltip">
            <strong>{hovered.title}</strong>
            <div className="muted mono">{hovered.sub}</div>
          </div>
        )}
      </div>

      <div className="row-wrap muted" style={{ fontSize: '0.78rem' }}>
        <span className="badge badge-amber">■ Restaurant</span>
        <span className="badge badge-sky">● Customer Dropoff</span>
        <span className="badge badge-emerald">● Assigned Rider</span>
        <span className="badge badge-violet">● Busy / Batched Rider</span>
        <span className="badge">● Idle Rider</span>
      </div>
    </div>
  );
}
