import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bike,
  Bot,
  CreditCard,
  ExternalLink,
  Flame,
  Layers,
  MapPin,
  Play,
  Plus,
  Radio,
  Square,
  UtensilsCrossed,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch, stepToward } from './api.js';
import BurstLab from './components/BurstLab.jsx';
import CityRadarMap from './components/CityRadarMap.jsx';
import CustomerTracker from './components/CustomerTracker.jsx';
import RiderSimulator from './components/RiderSimulator.jsx';

const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

const TABS = [
  { id: 'ops', label: 'Ops Radar & Dispatch', icon: Layers },
  { id: 'tracker', label: 'Customer Tracker & AI', icon: Bot },
  { id: 'rider', label: 'Rider App Simulator', icon: Bike },
  { id: 'burst', label: 'Concurrency Burst Lab', icon: Flame },
];

export default function App() {
  const [activeTab, setActiveTab] = useState('ops');
  const [health, setHealth] = useState({
    status: 'connecting',
    location_backend: '...',
    online_riders: 0,
    queue_pending: 0,
    active_sse_streams: 0,
    surge_multiplier: 1.0,
  });

  const [actors, setActors] = useState(null);
  const [orders, setOrders] = useState([]);
  const [selectedOrderId, setSelectedOrderId] = useState(null);
  const [offersByRider, setOffersByRider] = useState({});
  const [sseEventsByOrder, setSseEventsByOrder] = useState({});
  const [autoPilot, setAutoPilot] = useState(false);

  const [restId, setRestId] = useState('');
  const [itemName, setItemName] = useState('Truffle Margherita Pizza');
  const [itemPrice, setItemPrice] = useState(349);
  const [toasts, setToasts] = useState([]);

  const sseRef = useRef(null);
  const ordersRef = useRef(orders);
  const actorsRef = useRef(actors);
  ordersRef.current = orders;
  actorsRef.current = actors;

  const pushToast = useCallback((type, message) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const h = await apiFetch('/health');
      setHealth(h);
    } catch {
      setHealth((prev) => ({ ...prev, status: 'offline' }));
    }
  }, []);

  useEffect(() => {
    refreshHealth();
    const t = setInterval(refreshHealth, 2000);
    return () => clearInterval(t);
  }, [refreshHealth]);

  const upsertOrder = useCallback((updated) => {
    setOrders((prev) => {
      const idx = prev.findIndex((o) => o.id === updated.id);
      if (idx === -1) return [updated, ...prev];
      const copy = [...prev];
      copy[idx] = updated;
      return copy;
    });
  }, []);

  const pollAllOffers = useCallback(async () => {
    const currentActors = actorsRef.current;
    if (!currentActors) return;
    const next = {};
    await Promise.all(
      currentActors.riders.map(async (r) => {
        try {
          const data = await apiFetch(`/api/riders/${r.id}/offers`, {
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (data.offers?.length) next[r.id] = data.offers;
        } catch {
          // ignore
        }
      })
    );
    setOffersByRider(next);
  }, []);

  useEffect(() => {
    if (!actors) return;
    pollAllOffers();
    const t = setInterval(pollAllOffers, 1000);
    return () => clearInterval(t);
  }, [actors, pollAllOffers]);

  // Subscribe to SSE for currently selected order
  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;

  useEffect(() => {
    if (sseRef.current) {
      sseRef.current.close();
      sseRef.current = null;
    }
    if (!selectedOrderId || !actors?.customers?.[0]) return;

    const custToken = actors.customers[0].token;
    const es = new EventSource(
      `/api/orders/${selectedOrderId}/track?token=${encodeURIComponent(custToken)}`
    );
    es.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      setSseEventsByOrder((prev) => ({
        ...prev,
        [selectedOrderId]: [evt, ...(prev[selectedOrderId] || [])].slice(0, 40),
      }));
      setOrders((prev) =>
        prev.map((o) =>
          o.id === evt.order_id
            ? {
                ...o,
                status: evt.status,
                assigned_rider_id: evt.assigned_rider_id,
                eta_seconds: evt.eta_seconds,
                eta_minutes: evt.eta_minutes,
                distance_km: evt.distance_km,
                rider_location: evt.rider_location,
              }
            : o
        )
      );
      if (evt.rider_location && evt.assigned_rider_id) {
        setActors((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            riders: prev.riders.map((r) =>
              r.id === evt.assigned_rider_id
                ? { ...r, lat: evt.rider_location.lat, lng: evt.rider_location.lng }
                : r
            ),
          };
        });
      }
    };
    sseRef.current = es;
    return () => {
      es.close();
      sseRef.current = null;
    };
  }, [selectedOrderId, actors?.customers]);

  const initFleet = async () => {
    try {
      const created = await apiFetch('/api/eval/actors', {
        method: 'POST',
        body: JSON.stringify({
          riders: 8,
          restaurants: 3,
          customers: 3,
          near: CITY_CENTER,
          rider_capacity: 2,
        }),
      });
      setActors(created);
      setRestId(created.restaurants[0]?.id || '');
      setOrders([]);
      setSelectedOrderId(null);
      setSseEventsByOrder({});
      pushToast('success', 'Spawned 8 riders (cap=2), 3 restaurants, and 3 customers');
      refreshHealth();
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const createOrder = async (e) => {
    e?.preventDefault();
    if (!actors) return;
    const cust = actors.customers[orders.length % actors.customers.length];
    const rest = actors.restaurants.find((r) => r.id === restId) || actors.restaurants[0];
    try {
      const ord = await apiFetch('/api/orders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': `ui_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: itemName || 'Chef Special', quantity: 1, price: Number(itemPrice || 250) }],
          delivery_location: {
            lat: Number((rest.lat + (Math.random() - 0.5) * 0.022).toFixed(6)),
            lng: Number((rest.lng + (Math.random() - 0.5) * 0.022).toFixed(6)),
          },
        }),
      });
      upsertOrder(ord);
      setSelectedOrderId(ord.id);
      pushToast('success', `Order ${ord.id} placed (₹${ord.total})`);
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const simulatePayment = async (order) => {
    try {
      await apiFetch('/api/eval/simulate-payment', {
        method: 'POST',
        body: JSON.stringify({ order_id: order.id, amount: order.total }),
      });
      upsertOrder({ ...order, payment_status: 'SUCCEEDED' });
      pushToast('success', `Payment webhook verified for ${order.id}`);
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const transitionOrder = async (orderId, status, tokenOverride) => {
    const order = ordersRef.current.find((o) => o.id === orderId);
    const currentActors = actorsRef.current;
    if (!order || !currentActors) return;
    const token =
      tokenOverride ||
      (status === 'ACCEPTED' || status === 'READY'
        ? currentActors.restaurants.find((r) => r.id === order.restaurant_id)?.token
        : currentActors.riders.find((r) => r.id === order.assigned_rider_id)?.token);
    try {
      const updated = await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status }),
      });
      upsertOrder(updated);
      pushToast('info', `Order ${orderId.slice(-6)} → ${status}`);
      if (status === 'READY') setTimeout(pollAllOffers, 150);
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const acceptOffer = async (rider, offerId) => {
    try {
      const res = await apiFetch(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      upsertOrder(res.order);
      pushToast('success', `Rider ${rider.id.slice(-4)} accepted ${res.order_id.slice(-6)}`);
      await pollAllOffers();
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const updateRiderLocalCoords = useCallback((riderId, lat, lng) => {
    setActors((prev) =>
      prev
        ? {
            ...prev,
            riders: prev.riders.map((r) => (r.id === riderId ? { ...r, lat, lng } : r)),
          }
        : prev
    );
  }, []);

  // Auto-Pilot: automatically advances pending orders, accepts offers, moves riders along routes, and delivers!
  useEffect(() => {
    if (!autoPilot || !actors) return;
    const timer = setInterval(async () => {
      const currentActors = actorsRef.current;
      const currentOrders = ordersRef.current;
      if (!currentActors) return;

      // 1. Auto-pay, accept, and mark READY
      for (const ord of currentOrders) {
        if (ord.status === 'PLACED' && ord.payment_status !== 'SUCCEEDED') {
          await apiFetch('/api/eval/simulate-payment', {
            method: 'POST',
            body: JSON.stringify({ order_id: ord.id, amount: ord.total }),
          }).catch(() => {});
          upsertOrder({ ...ord, payment_status: 'SUCCEEDED' });
        } else if (ord.status === 'PLACED' && ord.payment_status === 'SUCCEEDED') {
          const rest = currentActors.restaurants.find((r) => r.id === ord.restaurant_id);
          if (rest) {
            const up = await apiFetch(`/api/orders/${ord.id}/status`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rest.token}` },
              body: JSON.stringify({ status: 'ACCEPTED' }),
            }).catch(() => null);
            if (up) upsertOrder(up);
          }
        } else if (ord.status === 'ACCEPTED') {
          const rest = currentActors.restaurants.find((r) => r.id === ord.restaurant_id);
          if (rest) {
            const up = await apiFetch(`/api/orders/${ord.id}/status`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rest.token}` },
              body: JSON.stringify({ status: 'READY' }),
            }).catch(() => null);
            if (up) upsertOrder(up);
          }
        }
      }

      // 2. Auto-accept rider offers
      for (const r of currentActors.riders) {
        const { offers } = await apiFetch(`/api/riders/${r.id}/offers`, {
          headers: { Authorization: `Bearer ${r.token}` },
        }).catch(() => ({ offers: [] }));
        for (const off of offers) {
          const res = await apiFetch(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          }).catch(() => null);
          if (res?.order) upsertOrder(res.order);
        }
      }

      // 3. Move assigned riders toward pickup or dropoff & complete milestones
      for (const ord of ordersRef.current) {
        if (!ord.assigned_rider_id || ord.status === 'DELIVERED' || ord.status === 'CANCELLED') continue;
        const rider = currentActors.riders.find((r) => r.id === ord.assigned_rider_id);
        if (!rider) continue;
        const target = ord.status === 'PICKED_UP' ? ord.dropoff_location : ord.pickup_location;
        const next = stepToward(rider.lat, rider.lng, target.lat, target.lng, 0.35);

        await apiFetch(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat: next.lat, lng: next.lng, speed_kmh: 32 }),
        }).catch(() => {});
        updateRiderLocalCoords(rider.id, next.lat, next.lng);

        if (next.arrived && ord.status === 'READY') {
          const up = await apiFetch(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          }).catch(() => null);
          if (up) upsertOrder(up);
        } else if (next.arrived && ord.status === 'PICKED_UP') {
          const up = await apiFetch(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ status: 'DELIVERED' }),
          }).catch(() => null);
          if (up) upsertOrder(up);
        }
      }
    }, 900);
    return () => clearInterval(timer);
  }, [autoPilot, actors, upsertOrder, updateRiderLocalCoords]);

  const totalPendingOffers = Object.values(offersByRider).reduce((sum, list) => sum + list.length, 0);

  return (
    <>
      <header className="topbar">
        <div className="brand-group">
          <div className="logo-mark" aria-hidden="true">
            <Zap size={18} />
          </div>
          <div>
            <h1 className="brand-title">Tomato Live</h1>
            <div className="brand-sub">
              Real-Time Dispatch, GPS Telemetry &amp; Grounded AI Support
            </div>
          </div>
        </div>

        <nav className="top-actions" aria-label="System links">
          <span className={`badge ${health.status === 'ok' ? 'badge-emerald' : 'badge-tomato'}`}>
            ● {health.status === 'ok' ? `LIVE · ${health.location_backend}` : health.status}
          </span>
          <a href="/docs" target="_blank" rel="noopener noreferrer" className="nav-pill">
            OpenAPI /docs <ExternalLink size={13} />
          </a>
          <a href="/health" target="_blank" rel="noopener noreferrer" className="nav-pill">
            /health <ExternalLink size={13} />
          </a>
        </nav>
      </header>

      <main className="shell">
        {/* KPI Telemetry Strip */}
        <section className="kpi-grid" aria-label="Operational telemetry">
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Online Riders</div>
              <div className="kpi-val tabular">{health.online_riders}</div>
            </div>
            <div className="kpi-icon"><Bike size={18} color="#10b981" /></div>
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Dispatch Queue</div>
              <div className="kpi-val tabular">{health.queue_pending}</div>
            </div>
            <div className="kpi-icon"><Activity size={18} color="#38bdf8" /></div>
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Live SSE Streams</div>
              <div className="kpi-val tabular">{health.active_sse_streams}</div>
            </div>
            <div className="kpi-icon"><Radio size={18} color="#a78bfa" /></div>
          </div>
          <div className="kpi-card">
            <div>
              <div className="kpi-label">Surge Multiplier</div>
              <div className="kpi-val tabular">{health.surge_multiplier}x</div>
            </div>
            <div className="kpi-icon"><Flame size={18} color="#f59e0b" /></div>
          </div>
        </section>

        {/* Fleet Initialization & Auto-Pilot Bar */}
        <section className="card" aria-label="Demo controls">
          <div className="card-head">
            <div className="row-wrap">
              <button type="button" className="btn btn-primary" onClick={initFleet}>
                <Zap size={15} /> {actors ? 'Reset Demo Fleet' : 'Initialize Live Fleet (8 Riders, 3 Restaurants)'}
              </button>
              <button
                type="button"
                className={`btn ${autoPilot ? 'btn-emerald' : 'btn-ghost'}`}
                disabled={!actors}
                onClick={() => setAutoPilot((v) => !v)}
              >
                {autoPilot ? <><Square size={14} /> Stop Auto-Pilot</> : <><Play size={14} /> Enable Auto-Pilot</>}
              </button>
            </div>
            <div className="row-wrap">
              {actors ? (
                <span className="badge badge-emerald">
                  Fleet Active: {actors.riders.length} riders · {orders.length} orders · {totalPendingOffers} pending offers
                </span>
              ) : (
                <span className="muted">Works immediately in incognito — no login required.</span>
              )}
            </div>
          </div>
        </section>

        {/* Accessible Tabs */}
        <div className="tabs-bar">
          <div role="tablist" aria-label="Workspace views" className="tablist">
            {TABS.map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  id={`tab-${t.id}`}
                  aria-selected={activeTab === t.id}
                  className="tab-btn"
                  onClick={() => setActiveTab(t.id)}
                >
                  <Icon size={15} /> {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Tab 1: Ops Radar & Order Dispatch */}
        <div role="tabpanel" aria-labelledby="tab-ops" hidden={activeTab !== 'ops'}>
          <div className="grid-ops">
            <CityRadarMap
              center={CITY_CENTER}
              restaurants={actors?.restaurants || []}
              riders={actors?.riders || []}
              orders={orders}
              selectedOrderId={selectedOrderId}
              onSelectOrder={setSelectedOrderId}
            />

            <div className="stack-md">
              {/* Place Order Card */}
              <div className="card">
                <div className="card-head">
                  <h2 className="card-title"><UtensilsCrossed size={16} color="#f59e0b" /> Create Order</h2>
                </div>
                <form className="stack-sm" onSubmit={createOrder}>
                  <select
                    className="select"
                    disabled={!actors}
                    value={restId}
                    onChange={(e) => setRestId(e.target.value)}
                    aria-label="Select restaurant"
                  >
                    {!actors && <option>Initialize fleet first...</option>}
                    {actors?.restaurants.map((r, i) => (
                      <option key={r.id} value={r.id}>
                        Restaurant #{i + 1} ({r.id})
                      </option>
                    ))}
                  </select>
                  <div className="row-wrap">
                    <input
                      className="input"
                      style={{ flex: '2 1 160px' }}
                      value={itemName}
                      onChange={(e) => setItemName(e.target.value)}
                      placeholder="Dish name"
                      aria-label="Dish name"
                    />
                    <input
                      className="input tabular"
                      style={{ flex: '1 1 80px' }}
                      type="number"
                      min="1"
                      value={itemPrice}
                      onChange={(e) => setItemPrice(e.target.value)}
                      aria-label="Price"
                    />
                  </div>
                  <button type="submit" className="btn btn-primary" disabled={!actors}>
                    <Plus size={15} /> Place Order (Idempotent)
                  </button>
                </form>
              </div>

              {/* Active Orders & Selected Controls */}
              <div className="card">
                <div className="card-head">
                  <h2 className="card-title">Orders ({orders.length})</h2>
                  {selectedOrder && (
                    <span className="badge badge-sky tabular">
                      ETA: {selectedOrder.eta_minutes}m
                    </span>
                  )}
                </div>

                <div className="scroll-list">
                  {orders.length === 0 ? (
                    <p className="muted">No orders placed yet. Create an order above to watch live dispatch.</p>
                  ) : (
                    orders.map((ord) => (
                      <button
                        key={ord.id}
                        type="button"
                        className={`order-row ${ord.id === selectedOrderId ? 'selected' : ''}`}
                        onClick={() => setSelectedOrderId(ord.id)}
                      >
                        <div>
                          <div className="mono" style={{ fontSize: '0.82rem', fontWeight: 700 }}>{ord.id}</div>
                          <div className="muted" style={{ fontSize: '0.75rem' }}>
                            ₹{ord.total} · Pay: {ord.payment_status} · Rider: {ord.assigned_rider_id ? ord.assigned_rider_id.slice(-4) : '—'}
                          </div>
                        </div>
                        <div className="row-wrap">
                          {ord.dispatch_strategy === 'ROUTE_BATCH' && (
                            <span className="badge badge-violet">BATCH</span>
                          )}
                          <span
                            className={`badge ${
                              ord.status === 'DELIVERED'
                                ? 'badge-emerald'
                                : ord.status === 'READY' || ord.status === 'PICKED_UP'
                                  ? 'badge-sky'
                                  : 'badge-amber'
                            }`}
                          >
                            {ord.status}
                          </span>
                        </div>
                      </button>
                    ))
                  )}
                </div>

                {selectedOrder && (
                  <div className="row-wrap" style={{ paddingBlockStart: '0.35rem', borderBlockStart: '1px solid var(--border)' }}>
                    <button
                      type="button"
                      className="btn btn-emerald btn-sm"
                      disabled={selectedOrder.payment_status === 'SUCCEEDED'}
                      onClick={() => simulatePayment(selectedOrder)}
                    >
                      <CreditCard size={13} /> Pay Webhook
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={selectedOrder.status !== 'PLACED' || selectedOrder.payment_status !== 'SUCCEEDED'}
                      onClick={() => transitionOrder(selectedOrder.id, 'ACCEPTED')}
                    >
                      ACCEPTED
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={selectedOrder.status !== 'ACCEPTED'}
                      onClick={() => transitionOrder(selectedOrder.id, 'READY')}
                    >
                      READY (Dispatch)
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={selectedOrder.status !== 'READY' || !selectedOrder.assigned_rider_id}
                      onClick={() => transitionOrder(selectedOrder.id, 'PICKED_UP')}
                    >
                      PICKED_UP
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={selectedOrder.status !== 'PICKED_UP'}
                      onClick={() => transitionOrder(selectedOrder.id, 'DELIVERED')}
                    >
                      DELIVERED
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Tab 2: Customer Tracker & Grounded AI Copilot */}
        <div role="tabpanel" aria-labelledby="tab-tracker" hidden={activeTab !== 'tracker'}>
          <CustomerTracker
            order={selectedOrder}
            customerToken={actors?.customers?.[0]?.token}
            sseEvents={selectedOrderId ? sseEventsByOrder[selectedOrderId] || [] : []}
            onToast={pushToast}
          />
        </div>

        {/* Tab 3: Rider App Simulator */}
        <div role="tabpanel" aria-labelledby="tab-rider" hidden={activeTab !== 'rider'}>
          <RiderSimulator
            riders={actors?.riders || []}
            orders={orders}
            offersByRider={offersByRider}
            onAcceptOffer={acceptOffer}
            onOrderTransition={transitionOrder}
            onRiderMoved={updateRiderLocalCoords}
            onToast={pushToast}
          />
        </div>

        {/* Tab 4: Live Concurrency Burst Lab */}
        <div role="tabpanel" aria-labelledby="tab-burst" hidden={activeTab !== 'burst'}>
          <BurstLab
            onToast={pushToast}
            onActorsCreated={(newActors) => {
              setActors(newActors);
              setRestId(newActors.restaurants[0]?.id || '');
            }}
          />
        </div>
      </main>

      {/* Accessible Toast Stack */}
      <div className="toast-viewport" aria-live="polite" aria-atomic="true">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.type}`}>
            <span>{t.message}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '0.15rem 0.35rem' }}
              aria-label="Dismiss notification"
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </>
  );
}
