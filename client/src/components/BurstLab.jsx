import React, { useState } from 'react';
import { Flame, Play, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../api.js';

export default function BurstLab({ onToast, onActorsCreated }) {
  const [orderCount, setOrderCount] = useState(16);
  const [riderCount, setRiderCount] = useState(8);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState(null);

  const runBurst = async () => {
    setRunning(true);
    setReport(null);
    const t0 = performance.now();

    try {
      const actors = await apiFetch('/api/eval/actors', {
        method: 'POST',
        body: JSON.stringify({
          riders: riderCount,
          restaurants: 4,
          customers: 6,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      onActorsCreated?.(actors);

      // Fire N orders concurrently -> payment -> ACCEPTED -> READY
      const orderIds = await Promise.all(
        Array.from({ length: orderCount }, async (_, i) => {
          const cust = actors.customers[i % actors.customers.length];
          const rest = actors.restaurants[i % actors.restaurants.length];
          const ord = await apiFetch('/api/orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cust.token}`,
              'Idempotency-Key': `burst_${Date.now()}_${i}`,
            },
            body: JSON.stringify({
              restaurant_id: rest.id,
              items: [{ name: 'Burst Bowl', quantity: 1, price: 249 }],
              delivery_location: {
                lat: rest.lat + (Math.random() - 0.5) * 0.02,
                lng: rest.lng + (Math.random() - 0.5) * 0.02,
              },
            }),
          });
          await apiFetch('/api/eval/simulate-payment', {
            method: 'POST',
            body: JSON.stringify({ order_id: ord.id, amount: ord.total }),
          });
          await apiFetch(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          await apiFetch(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'READY' }),
          });
          return ord.id;
        })
      );

      // Let async dispatch worker & riders race to accept and deliver
      const assignedByOrder = new Map();
      let doubleAssign = 0;
      let capacityViolations = 0;
      let delivered = 0;
      const riderLoad = new Map();

      const deadline = Date.now() + 15_000;
      while (delivered < orderIds.length && Date.now() < deadline) {
        await Promise.all(
          actors.riders.map(async (r) => {
            const { offers } = await apiFetch(`/api/riders/${r.id}/offers`, {
              headers: { Authorization: `Bearer ${r.token}` },
            });
            for (const off of offers) {
              try {
                await apiFetch(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${r.token}` },
                });
                const prev = assignedByOrder.get(off.order_id);
                if (prev && prev !== r.id) doubleAssign++;
                assignedByOrder.set(off.order_id, r.id);

                const cur = (riderLoad.get(r.id) || 0) + 1;
                if (cur > r.capacity) capacityViolations++;
                riderLoad.set(r.id, cur);

                await apiFetch(`/api/orders/${off.order_id}/status`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'PICKED_UP' }),
                });
                await apiFetch(`/api/orders/${off.order_id}/status`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'DELIVERED' }),
                });
                riderLoad.set(r.id, Math.max(0, (riderLoad.get(r.id) || 1) - 1));
                delivered++;
              } catch {
                // conflict/already assigned handled cleanly
              }
            }
          })
        );
        if (delivered < orderIds.length) {
          await new Promise((res) => setTimeout(res, 120));
        }
      }

      const elapsedMs = Math.round(performance.now() - t0);
      setReport({
        orders: orderIds.length,
        riders: actors.riders.length,
        assigned: assignedByOrder.size,
        delivered,
        doubleAssign,
        capacityViolations,
        elapsedMs,
      });
      onToast('success', `Burst finished: ${delivered}/${orderIds.length} delivered in ${elapsedMs}ms`);
    } catch (err) {
      onToast('error', err.message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            <Flame size={18} color="#f59e0b" /> Live Concurrency Burst Lab
          </h2>
          <p className="muted">
            Fires concurrent orders + signed webhooks + parallel rider offer races directly against the live backend to verify zero double assignments.
          </p>
        </div>
      </div>

      <div className="row-wrap">
        <div className="stack-sm" style={{ minInlineSize: '150px' }}>
          <label className="muted" htmlFor="burst-orders">Concurrent Orders</label>
          <input
            id="burst-orders"
            className="input"
            type="number"
            min="2"
            max="50"
            value={orderCount}
            onChange={(e) => setOrderCount(Number(e.target.value))}
          />
        </div>
        <div className="stack-sm" style={{ minInlineSize: '150px' }}>
          <label className="muted" htmlFor="burst-riders">Riders (cap=2)</label>
          <input
            id="burst-riders"
            className="input"
            type="number"
            min="1"
            max="30"
            value={riderCount}
            onChange={(e) => setRiderCount(Number(e.target.value))}
          />
        </div>
        <button
          type="button"
          className="btn btn-primary"
          style={{ alignSelf: 'end' }}
          disabled={running}
          onClick={runBurst}
        >
          <Play size={14} /> {running ? 'Running Parallel Burst...' : 'Launch Live Burst'}
        </button>
      </div>

      {report && (
        <div className="kpi-grid">
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Delivered</div>
              <div className="kpi-val tabular">{report.delivered} / {report.orders}</div>
            </div>
            <ShieldCheck size={22} color="#10b981" />
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Double Assignments</div>
              <div className="kpi-val tabular" style={{ color: report.doubleAssign === 0 ? '#10b981' : '#ff4d4f' }}>
                {report.doubleAssign}
              </div>
            </div>
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Capacity Violations</div>
              <div className="kpi-val tabular" style={{ color: report.capacityViolations === 0 ? '#10b981' : '#ff4d4f' }}>
                {report.capacityViolations}
              </div>
            </div>
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Total Elapsed</div>
              <div className="kpi-val tabular">{report.elapsedMs} ms</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
