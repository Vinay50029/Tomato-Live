import React, { useMemo, useRef, useState } from 'react';
import { Crosshair, Maximize2, Minimize2, RotateCcw } from 'lucide-react';
import { haversineKm } from '../api.js';

const VIEW_W = 640;
const VIEW_H = 400;

export default function CityRadarMap({
  center,
  restaurants = [],
  riders = [],
  orders = [],
  selectedOrderId,
  pinnedDropoff,
  pinLocked = false,
  onPinDropoff,
  onPinBlocked,
  onSelectOrder,
}) {
  const [zoom, setZoom] = useState(1);
  const [hovered, setHovered] = useState(null);
  const [cursorCoords, setCursorCoords] = useState(null);
  const svgRef = useRef(null);

  const cosLat = Math.cos((center.lat * Math.PI) / 180);

  // Uniform 1:1 km projection around center
  const { project, unproject } = useMemo(() => {
    const pxPerDegLat = (VIEW_H / 0.044) * zoom;
    const pxPerDegLng = pxPerDegLat * cosLat;

    return {
      project: (lat, lng) => ({
        x: VIEW_W / 2 + (lng - center.lng) * pxPerDegLng,
        y: VIEW_H / 2 - (lat - center.lat) * pxPerDegLat,
      }),
      unproject: (svgX, svgY) => ({
        lat: Number((center.lat - (svgY - VIEW_H / 2) / pxPerDegLat).toFixed(6)),
        lng: Number((center.lng + (svgX - VIEW_W / 2) / pxPerDegLng).toFixed(6)),
      }),
    };
  }, [center.lat, center.lng, cosLat, zoom]);

  const getSvgPoint = (clientX, clientY) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    const svgX = ((clientX - rect.left) / rect.width) * VIEW_W;
    const svgY = ((clientY - rect.top) / rect.height) * VIEW_H;
    return unproject(svgX, svgY);
  };

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;
  const assignedRider = selectedOrder?.assigned_rider_id
    ? riders.find((r) => r.id === selectedOrder.assigned_rider_id)
    : null;

  const leg1Km =
    selectedOrder && assignedRider && selectedOrder.pickup_location
      ? haversineKm(
          assignedRider.lat,
          assignedRider.lng,
          selectedOrder.pickup_location.lat,
          selectedOrder.pickup_location.lng
        ).toFixed(2)
      : null;

  const leg2Km =
    selectedOrder && selectedOrder.pickup_location && selectedOrder.dropoff_location
      ? (
          selectedOrder.status === 'PICKED_UP' && assignedRider
            ? haversineKm(
                assignedRider.lat,
                assignedRider.lng,
                selectedOrder.dropoff_location.lat,
                selectedOrder.dropoff_location.lng
              )
            : haversineKm(
                selectedOrder.pickup_location.lat,
                selectedOrder.pickup_location.lng,
                selectedOrder.dropoff_location.lat,
                selectedOrder.dropoff_location.lng
              )
        ).toFixed(2)
      : null;

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            <Crosshair size={17} color="#38bdf8" /> Interactive City Radar
          </h2>
          <div className="muted" style={{ fontSize: '0.78rem' }}>
            {pinLocked
              ? 'Delivery location is locked after payment until order completion.'
              : 'Click anywhere on the map to plot your delivery location before payment.'}
          </div>
        </div>
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.3).toFixed(1))))}
          >
            <Maximize2 size={13} /> Zoom
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.3).toFixed(1))))}
          >
            <Minimize2 size={13} /> Out
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setZoom(1)}>
            <RotateCcw size={13} /> Reset
          </button>
        </div>
      </div>

      <div className="radar-wrap">
        <svg
          ref={svgRef}
          className="radar-svg"
          style={{ cursor: pinLocked ? 'not-allowed' : 'crosshair' }}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label="Interactive Bengaluru map. Click to set customer dropoff pin."
          onMouseMove={(e) => setCursorCoords(pinLocked ? null : getSvgPoint(e.clientX, e.clientY))}
          onMouseLeave={() => setCursorCoords(null)}
          onClick={(e) => {
            if (pinLocked) {
              onPinBlocked?.();
              return;
            }
            const pt = getSvgPoint(e.clientX, e.clientY);
            if (pt && onPinDropoff) onPinDropoff(pt);
          }}
        >
          <defs>
            <marker id="arrow-leg1" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
              <polygon points="0 0, 7 3.5, 0 7" fill="#f59e0b" />
            </marker>
            <marker id="arrow-leg2" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
              <polygon points="0 0, 7 3.5, 0 7" fill="#10b981" />
            </marker>
          </defs>

          {/* Grid & range rings */}
          <g stroke="rgba(148,163,184,0.09)" strokeWidth="1" aria-hidden="true">
            {[80, 160, 240, 320, 400, 480, 560].map((x) => (
              <line key={`vx-${x}`} x1={x} y1="0" x2={x} y2={VIEW_H} />
            ))}
            {[80, 160, 240, 320].map((y) => (
              <line key={`hy-${y}`} x1="0" y1={y} x2={VIEW_W} y2={y} />
            ))}
            <circle cx={VIEW_W / 2} cy={VIEW_H / 2} r="75" fill="none" strokeDasharray="4 4" />
            <circle cx={VIEW_W / 2} cy={VIEW_H / 2} r="150" fill="none" strokeDasharray="4 4" />
            <circle cx={VIEW_W / 2} cy={VIEW_H / 2} r="225" fill="none" strokeDasharray="4 4" />
          </g>

          {/* Active Order Two-Leg Routes */}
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
                <g
                  key={`route-${order.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectOrder?.(order.id);
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  {/* Leg 2: Restaurant -> Customer Dropoff */}
                  <line
                    x1={pickup.x}
                    y1={pickup.y}
                    x2={drop.x}
                    y2={drop.y}
                    stroke={order.status === 'PICKED_UP' ? 'rgba(16,185,129,0.35)' : isSel ? '#38bdf8' : 'rgba(56,189,248,0.28)'}
                    strokeWidth={isSel ? 2.2 : 1.2}
                    strokeDasharray="6 5"
                  />

                  {/* Active Rider Leg */}
                  {riderPt && order.status === 'READY' && (
                    <line
                      x1={riderPt.x}
                      y1={riderPt.y}
                      x2={pickup.x}
                      y2={pickup.y}
                      stroke="#f59e0b"
                      strokeWidth={isSel ? 2.8 : 1.6}
                      markerEnd="url(#arrow-leg1)"
                    />
                  )}
                  {riderPt && order.status === 'PICKED_UP' && (
                    <line
                      x1={riderPt.x}
                      y1={riderPt.y}
                      x2={drop.x}
                      y2={drop.y}
                      stroke="#10b981"
                      strokeWidth={isSel ? 3 : 1.8}
                      markerEnd="url(#arrow-leg2)"
                    />
                  )}

                  {/* Order Dropoff Marker */}
                  <circle
                    cx={drop.x}
                    cy={drop.y}
                    r={isSel ? 7.5 : 5}
                    fill="#38bdf8"
                    stroke="#070b14"
                    strokeWidth="2"
                  />
                  {isSel && (
                    <text x={drop.x + 10} y={drop.y + 4} fill="#bae6fd" fontSize="11" fontWeight="700">
                      Order Dropoff
                    </text>
                  )}
                </g>
              );
            })}

          {/* User's Pinned Target Dropoff (before / between orders) */}
          {pinnedDropoff && (() => {
            const pin = project(pinnedDropoff.lat, pinnedDropoff.lng);
            return (
              <g pointerEvents="none">
                <circle cx={pin.x} cy={pin.y} r="13" fill="none" stroke="#38bdf8" strokeWidth="1.5" strokeDasharray="3 3" />
                <circle cx={pin.x} cy={pin.y} r="6" fill="#38bdf8" stroke="#fff" strokeWidth="1.5" />
                <text x={pin.x + 11} y={pin.y - 7} fill="#7dd3fc" fontSize="11" fontWeight="700">
                  Your Dropoff Pin
                </text>
              </g>
            );
          })()}

          {/* Restaurants */}
          {restaurants.map((rest, idx) => {
            const p = project(rest.lat, rest.lng);
            return (
              <g
                key={rest.id}
                onMouseEnter={() =>
                  setHovered({
                    title: `Restaurant #${idx + 1}`,
                    sub: `${rest.id} · (${rest.lat.toFixed(4)}, ${rest.lng.toFixed(4)})`,
                  })
                }
                onMouseLeave={() => setHovered(null)}
              >
                <rect
                  x={p.x - 6.5}
                  y={p.y - 6.5}
                  width="13"
                  height="13"
                  rx="3"
                  fill="#f59e0b"
                  stroke="#070b14"
                  strokeWidth="2"
                />
                <text x={p.x + 10} y={p.y + 4} fill="#fde68a" fontSize="10.5" fontWeight="700">
                  Rest #{idx + 1}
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
                    sub: `Capacity: ${activeCount}/${rider.capacity} · GPS (${rider.lat.toFixed(4)}, ${rider.lng.toFixed(4)})`,
                  })
                }
                onMouseLeave={() => setHovered(null)}
              >
                {activeCount > 0 && (
                  <circle cx={p.x} cy={p.y} r="10" fill="none" stroke={color} strokeWidth="1.8" className="pulse-ring" />
                )}
                <circle cx={p.x} cy={p.y} r={isSelectedRider ? 7.5 : 5.5} fill={color} stroke="#070b14" strokeWidth="2" />
                <text x={p.x + 8} y={p.y + 4} fill="#e2e8f0" fontSize="10" fontWeight="600">
                  D{idx + 1}
                  {activeCount > 0 ? ` (${activeCount}/${rider.capacity})` : ''}
                </text>
              </g>
            );
          })}
        </svg>

        <div className="radar-overlay-top mono tabular">
          {pinLocked
            ? `🔒 Location locked after payment (${pinnedDropoff?.lat.toFixed(4)}, ${pinnedDropoff?.lng.toFixed(4)})`
            : cursorCoords
              ? `Cursor: ${cursorCoords.lat.toFixed(4)}, ${cursorCoords.lng.toFixed(4)} (click to pin)`
              : pinnedDropoff
                ? `Pinned Dropoff: ${pinnedDropoff.lat.toFixed(4)}, ${pinnedDropoff.lng.toFixed(4)}`
                : 'Click map to pin customer location'}
        </div>

        {hovered && (
          <div className="radar-tooltip">
            <strong>{hovered.title}</strong>
            <div className="muted mono">{hovered.sub}</div>
          </div>
        )}
      </div>

      {/* Accurate Two-Leg Distance Readout */}
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <div className="row-wrap" style={{ fontSize: '0.76rem' }}>
          <span className="badge badge-amber">■ Restaurant</span>
          <span className="badge badge-sky">● Customer Dropoff</span>
          <span className="badge badge-emerald">● Assigned Rider</span>
          <span className="badge">● Idle Rider</span>
        </div>
        {selectedOrder && (
          <div className="row-wrap tabular" style={{ fontSize: '0.76rem' }}>
            {leg1Km !== null && selectedOrder.status === 'READY' && (
              <span className="badge badge-amber">Leg 1 (Rider → Rest): {leg1Km} km</span>
            )}
            {leg2Km !== null && (
              <span className="badge badge-emerald">
                {selectedOrder.status === 'PICKED_UP'
                  ? `Leg 2 (Rider → Customer): ${leg2Km} km`
                  : `Leg 2 (Rest → Customer): ${leg2Km} km`}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
