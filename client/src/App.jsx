import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bike,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Flame,
  Layers,
  Navigation,
  Play,
  Plus,
  Radio,
  Square,
  UtensilsCrossed,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch, haversineKm, stepLinearKm } from './api.js';
import BurstLab from './components/BurstLab.jsx';
import CityRadarMap from './components/CityRadarMap.jsx';
import CustomerTracker from './components/CustomerTracker.jsx';
import RiderSimulator from './components/RiderSimulator.jsx';

const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

const TABS = [
  { id: 'live', label: 'Guided Live Demo', icon: Layers },
  { id: 'fleet', label: 'Fleet & Rider Console', icon: Bike },
  { id: 'burst', label: 'Concurrency Burst Lab', icon: Flame },
];

export default function App() {
  const [activeTab, setActiveTab] = useState('live');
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
  const [drivingOrderId, setDrivingOrderId] = useState(null);
  const [nowMs, setNowMs] = useState(Date.now());

  // Fixed user-plotted dropoff location (user can click map, use presets, or type lat/lng)
  const [pinnedDropoff, setPinnedDropoff] = useState({ lat: 12.9784, lng: 77.6085 });
  const [restId, setRestId] = useState('');
  const [itemName, setItemName] = useState('Truffle Margherita Pizza');
  const [itemPrice, setItemPrice] = useState(349);
  const [toasts, setToasts] = useState([]);

  const sseRef = useRef(null);
  const ordersRef = useRef(orders);
  const actorsRef = useRef(actors);
  const driveTimerRef = useRef(null);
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

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 200);
    return () => clearInterval(t);
  }, []);

  const hasActors = Boolean(actors);

  // Keep demo fleet riders online with background GPS heartbeats every 15s (keyed on hasActors so rider moves never reset the timer!)
  useEffect(() => {
    if (!hasActors) return;
    const sendHeartbeats = async () => {
      const currentActors = actorsRef.current;
      if (!currentActors) return;
      await Promise.all(
        currentActors.riders.map((r) =>
          apiFetch(`/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 28 }),
          }).catch(() => {})
        )
      );
    };
    const heartbeat = setInterval(sendHeartbeats, 15_000);
    return () => clearInterval(heartbeat);
  }, [hasActors]);

  const upsertOrder = useCallback((updated) => {
    setOrders((prev) => {
      const idx = prev.findIndex((o) => o.id === updated.id);
      if (idx === -1) return [updated, ...prev];
      const copy = [...prev];
      copy[idx] = updated;
      return copy;
    });
  }, []);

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

  const pollAllOffers = useCallback(async () => {
    if (!actorsRef.current) return;
    try {
      const snap = await apiFetch('/api/eval/shared-fleet/state');
      setActors((prev) => {
        if (!prev) return prev;
        const freshById = new Map((snap.riders || []).map((r) => [r.id, r]));
        return {
          ...prev,
          riders: prev.riders.map((oldR) => {
            const fresh = freshById.get(oldR.id);
            return fresh
              ? {
                  ...oldR,
                  lat: fresh.lat,
                  lng: fresh.lng,
                  active_orders_count: fresh.active_orders_count,
                  is_online: fresh.is_online,
                }
              : oldR;
          }),
        };
      });
      setOrders(snap.orders || []);
      setOffersByRider(snap.offers_by_rider || {});
    } catch {
      // ignore transient poll errors
    }
  }, []);

  useEffect(() => {
    if (!hasActors) return;
    const t = setInterval(pollAllOffers, 650);
    return () => clearInterval(t);
  }, [hasActors, pollAllOffers]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;
  const selectedOwnerToken =
    (
      actors?.customers?.find((c) => c.id === selectedOrder?.customer_id) ||
      actors?.customers?.[0]
    )?.token || '';

  // Subscribe to ONE stable SSE stream per selected order (never reconnects on 650ms polls)
  useEffect(() => {
    if (sseRef.current) {
      sseRef.current.close();
      sseRef.current = null;
    }
    if (!selectedOrderId || !selectedOwnerToken) return;

    const es = new EventSource(
      `/api/orders/${selectedOrderId}/track?token=${encodeURIComponent(selectedOwnerToken)}`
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
        updateRiderLocalCoords(
          evt.assigned_rider_id,
          evt.rider_location.lat,
          evt.rider_location.lng
        );
      }
    };
    sseRef.current = es;
    return () => {
      es.close();
      sseRef.current = null;
    };
  }, [selectedOrderId, selectedOwnerToken, updateRiderLocalCoords]);

  const stopManualDrive = useCallback(() => {
    if (driveTimerRef.current) {
      clearInterval(driveTimerRef.current);
      driveTimerRef.current = null;
    }
    setDrivingOrderId(null);
  }, []);

  useEffect(() => () => stopManualDrive(), [stopManualDrive]);

  const joinSharedFleet = useCallback(
    async (reset = false) => {
      stopManualDrive();
      setAutoPilot(false);
      try {
        const snap = await apiFetch('/api/eval/shared-fleet', {
          method: 'POST',
          body: JSON.stringify({ reset }),
        });
        setActors({
          riders: snap.riders,
          restaurants: snap.restaurants,
          customers: snap.customers,
        });
        setRestId((prev) => prev || snap.restaurants[0]?.id || '');
        setOrders(snap.orders || []);
        setOffersByRider(snap.offers_by_rider || {});
        if (reset) {
          setSelectedOrderId(null);
          setSseEventsByOrder({});
          pushToast('success', 'Shared live city fleet reset (8 riders, 3 restaurants)');
        } else if (snap.orders?.length > 0) {
          setSelectedOrderId((prev) => prev || snap.orders[0].id);
        }
        refreshHealth();
      } catch (err) {
        pushToast('error', err.message);
      }
    },
    [pushToast, refreshHealth, stopManualDrive]
  );

  // Auto-connect to the shared city fleet on load so every browser tab sees the same live city
  useEffect(() => {
    joinSharedFleet(false);
  }, [joinSharedFleet]);

  const initFleet = () => joinSharedFleet(true);

  const createOrder = async (e) => {
    e?.preventDefault();
    if (!actors) return;
    const cust = actors.customers[0];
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
            lat: Number(pinnedDropoff.lat),
            lng: Number(pinnedDropoff.lng),
          },
        }),
      });
      upsertOrder(ord);
      setSelectedOrderId(ord.id);
      pushToast('success', `Order ${ord.id} placed for pinned dropoff (${pinnedDropoff.lat.toFixed(4)}, ${pinnedDropoff.lng.toFixed(4)})`);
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
      pushToast('success', `Signed payment webhook verified for ${order.id}`);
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
      (status === 'CANCELLED'
        ? (currentActors.customers.find((c) => c.id === order.customer_id)?.token ||
            currentActors.customers[0]?.token)
        : status === 'ACCEPTED' || status === 'READY'
          ? currentActors.restaurants.find((r) => r.id === order.restaurant_id)?.token
          : currentActors.riders.find((r) => r.id === order.assigned_rider_id)?.token);
    try {
      const updated = await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status }),
      });
      if (status === 'CANCELLED') {
        stopManualDrive();
        pollAllOffers();
      }
      upsertOrder(updated);
      pushToast('info', `Order ${orderId.slice(-6)} → ${status}`);
      if (status === 'READY') {
        setTimeout(pollAllOffers, 60);
        setTimeout(pollAllOffers, 300);
        setTimeout(pollAllOffers, 700);
      }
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
      // Instant UI update without blocking on extra GET calls
      setOffersByRider((prev) => {
        const next = { ...prev };
        next[rider.id] = (next[rider.id] || []).filter((o) => o.offer_id !== offerId);
        if (next[rider.id].length === 0) delete next[rider.id];
        return next;
      });
      upsertOrder(res.order);
      pushToast('success', `Rider ${rider.id.slice(-4)} accepted offer for ${res.order_id.slice(-6)}`);
      void pollAllOffers();
    } catch (err) {
      void pollAllOffers();
      pushToast('error', err.message);
    }
  };

  // Smoothly drives assigned rider along the exact active leg (Leg 1: Rider -> Restaurant, Leg 2: Rider -> Customer)
  const startSmoothDriveLeg = (order) => {
    stopManualDrive();
    if (!order?.assigned_rider_id) return;
    setDrivingOrderId(order.id);

    driveTimerRef.current = setInterval(async () => {
      const latestOrder = ordersRef.current.find((o) => o.id === order.id);
      const latestRider = actorsRef.current?.riders.find(
        (r) => r.id === latestOrder?.assigned_rider_id
      );
      if (
        !latestOrder ||
        !latestRider ||
        latestOrder.status === 'DELIVERED' ||
        latestOrder.status === 'CANCELLED'
      ) {
        stopManualDrive();
        return;
      }

      const target =
        latestOrder.status === 'PICKED_UP'
          ? latestOrder.dropoff_location
          : latestOrder.pickup_location;
      const next = stepLinearKm(latestRider.lat, latestRider.lng, target.lat, target.lng, 0.2);

      await apiFetch(`/api/riders/${latestRider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${latestRider.token}` },
        body: JSON.stringify({ lat: next.lat, lng: next.lng, speed_kmh: 30 }),
      }).catch(() => {});
      updateRiderLocalCoords(latestRider.id, next.lat, next.lng);

      if (next.arrived) {
        stopManualDrive();
        if (latestOrder.status === 'READY') {
          pushToast('success', 'Rider arrived at restaurant! Click "Pick Up Food (PICKED_UP)".');
        } else if (latestOrder.status === 'PICKED_UP') {
          pushToast('success', 'Rider arrived at customer dropoff! Click "Complete Delivery".');
        }
      }
    }, 450);
  };

  // Auto-Pilot: executes every stage sequentially with realistic 2-leg rider movement
  useEffect(() => {
    if (!autoPilot || !hasActors) return;
    const timer = setInterval(async () => {
      const currentActors = actorsRef.current;
      const currentOrders = ordersRef.current;
      if (!currentActors) return;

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

      const snap = await apiFetch('/api/eval/shared-fleet/state').catch(() => null);
      if (snap?.offers_by_rider) {
        for (const [rid, offs] of Object.entries(snap.offers_by_rider)) {
          const rObj = currentActors.riders.find((r) => r.id === rid);
          if (!rObj) continue;
          for (const off of offs) {
            const res = await apiFetch(`/api/riders/${rid}/offers/${off.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rObj.token}` },
            }).catch(() => null);
            if (res?.order) upsertOrder(res.order);
          }
        }
      }

      for (const ord of ordersRef.current) {
        if (!ord.assigned_rider_id || ord.status === 'DELIVERED' || ord.status === 'CANCELLED') continue;
        const rider = currentActors.riders.find((r) => r.id === ord.assigned_rider_id);
        if (!rider) continue;
        const target = ord.status === 'PICKED_UP' ? ord.dropoff_location : ord.pickup_location;
        const next = stepLinearKm(rider.lat, rider.lng, target.lat, target.lng, 0.25);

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
    }, 650);
    return () => clearInterval(timer);
  }, [autoPilot, hasActors, upsertOrder, updateRiderLocalCoords]);

  // Collect inline offers for the selected order so user/interviewer never has to hunt tabs
  const selectedOrderOffers = [];
  if (selectedOrder && actors) {
    for (const rider of actors.riders) {
      for (const off of offersByRider[rider.id] || []) {
        if (off.order_id === selectedOrder.id) {
          selectedOrderOffers.push({ rider, off });
        }
      }
    }
  }

  const pinLocked = Boolean(
    selectedOrder &&
      selectedOrder.payment_status === 'SUCCEEDED' &&
      selectedOrder.status !== 'DELIVERED' &&
      selectedOrder.status !== 'CANCELLED'
  );

  // When a 30s offer expires in the UI, immediately re-poll so the next nearest rider's 30s timer appears cleanly
  const hasExpiredPendingOffer = selectedOrderOffers.some(({ off }) => off.expires_at <= nowMs);
  useEffect(() => {
    if (!hasExpiredPendingOffer) return;
    const t1 = setTimeout(pollAllOffers, 150);
    const t2 = setTimeout(pollAllOffers, 450);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [hasExpiredPendingOffer, pollAllOffers]);

  const assignedRiderObj =
    selectedOrder?.assigned_rider_id && actors
      ? actors.riders.find((r) => r.id === selectedOrder.assigned_rider_id)
      : null;

  const distToRestKm =
    assignedRiderObj && selectedOrder?.pickup_location
      ? haversineKm(
          assignedRiderObj.lat,
          assignedRiderObj.lng,
          selectedOrder.pickup_location.lat,
          selectedOrder.pickup_location.lng
        )
      : null;

  const distToCustomerKm =
    assignedRiderObj && selectedOrder?.dropoff_location
      ? haversineKm(
          assignedRiderObj.lat,
          assignedRiderObj.lng,
          selectedOrder.dropoff_location.lat,
          selectedOrder.dropoff_location.lng
        )
      : null;

  // Determine current walkthrough step (1..6)
  let currentStep = 1;
  if (actors) currentStep = 2;
  if (selectedOrder) {
    if (selectedOrder.status === 'PLACED' && selectedOrder.payment_status !== 'SUCCEEDED') currentStep = 3;
    else if (selectedOrder.status === 'PLACED' || selectedOrder.status === 'ACCEPTED') currentStep = 4;
    else if (selectedOrder.status === 'READY' && !selectedOrder.assigned_rider_id) currentStep = 5;
    else if (selectedOrder.status === 'READY' || selectedOrder.status === 'PICKED_UP') currentStep = 6;
    else if (selectedOrder.status === 'DELIVERED') currentStep = 7;
  }

  const guideSteps = [
    { num: 1, title: 'Initialize Fleet' },
    { num: 2, title: 'Pin Map & Place Order' },
    { num: 3, title: 'Pay (Signed Webhook)' },
    { num: 4, title: 'Restaurant Ready' },
    { num: 5, title: 'Rider Accepts (30s)' },
    { num: 6, title: '2-Leg Ride & Deliver' },
  ];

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
              Real-Time Dispatch, Two-Leg GPS Routing &amp; Grounded AI Support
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
        {/* Guided Evaluator Banner */}
        <section className="guide-bar" aria-label="Guided demo walkthrough">
          <div className="card-head">
            <strong style={{ fontSize: '0.86rem' }}>
              Interactive Walkthrough — Follow the highlighted step (or toggle Auto-Pilot):
            </strong>
            <div className="row-wrap">
              <button type="button" className="btn btn-primary btn-sm" onClick={initFleet}>
                <Zap size={14} /> Reset Shared City Fleet
              </button>
              <button
                type="button"
                className={`btn btn-sm ${autoPilot ? 'btn-emerald' : 'btn-ghost'}`}
                disabled={!actors}
                onClick={() => {
                  stopManualDrive();
                  setAutoPilot((v) => !v);
                }}
              >
                {autoPilot ? <><Square size={13} /> Stop Auto-Pilot</> : <><Play size={13} /> Auto-Pilot Demo</>}
              </button>
            </div>
          </div>
          <div className="guide-steps">
            {guideSteps.map((s) => {
              const cls = currentStep > s.num ? 'done' : currentStep === s.num ? 'active' : '';
              return (
                <div key={s.num} className={`guide-step ${cls}`}>
                  <span className="guide-num">{currentStep > s.num ? '✓' : s.num}</span>
                  <span>{s.title}</span>
                </div>
              );
            })}
          </div>
        </section>

        {/* KPI Strip */}
        <section className="kpi-grid" aria-label="Live metrics">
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
              <div className="kpi-label">Active SSE Streams</div>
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

        {/* Clean Tabs */}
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

        {/* Main All-In-One Guided View */}
        <div role="tabpanel" aria-labelledby="tab-live" hidden={activeTab !== 'live'}>
          <div className="stack-md">
            <div className="grid-main">
              {/* Left: Click-to-Pin Interactive Radar Map */}
              <CityRadarMap
                center={CITY_CENTER}
                restaurants={actors?.restaurants || []}
                riders={actors?.riders || []}
                orders={orders}
                selectedOrderId={selectedOrderId}
                pinnedDropoff={pinnedDropoff}
                pinLocked={pinLocked}
                onPinDropoff={(pt) => {
                  setPinnedDropoff(pt);
                  pushToast('info', `Delivery pin updated (${pt.lat.toFixed(4)}, ${pt.lng.toFixed(4)})`);
                }}
                onPinBlocked={() => {
                  pushToast('error', 'Delivery location is locked after payment');
                }}
                onSelectOrder={setSelectedOrderId}
              />

              {/* Right: Guided Order Creation + Single-Screen Dispatch & Ride Control */}
              <div className="stack-md">
                {/* Place Order Card */}
                <div className={`card ${currentStep === 2 ? 'card-highlight' : ''}`}>
                  <div className="card-head">
                    <h2 className="card-title">
                      <UtensilsCrossed size={16} color="#f59e0b" /> Place Order
                    </h2>
                    <span className="badge badge-sky">Step 2</span>
                  </div>
                  <form className="stack-sm" onSubmit={createOrder}>
                    <div className="field">
                      <label htmlFor="order-restaurant">Restaurant</label>
                      <select
                        id="order-restaurant"
                        className="select"
                        disabled={!actors}
                        value={restId}
                        onChange={(e) => setRestId(e.target.value)}
                      >
                        {!actors && <option>Click "Step 1: Initialize Live Fleet" above...</option>}
                        {actors?.restaurants.map((r, i) => (
                          <option key={r.id} value={r.id}>
                            Restaurant #{i + 1} ({r.lat.toFixed(4)}, {r.lng.toFixed(4)})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="row-wrap">
                      <div className="field" style={{ flex: '2 1 150px' }}>
                        <label htmlFor="order-item">Dish</label>
                        <input
                          id="order-item"
                          className="input"
                          value={itemName}
                          onChange={(e) => setItemName(e.target.value)}
                          required
                        />
                      </div>
                      <div className="field" style={{ flex: '1 1 85px' }}>
                        <label htmlFor="order-price">Total (₹)</label>
                        <input
                          id="order-price"
                          className="input tabular"
                          type="number"
                          min="1"
                          value={itemPrice}
                          onChange={(e) => setItemPrice(e.target.value)}
                          required
                        />
                      </div>
                    </div>

                    <button type="submit" className="btn btn-primary" disabled={!actors}>
                      <Plus size={15} /> Place Order
                    </button>
                  </form>
                </div>

                {/* Guided Active Order Workflow Card (Payment -> Ready -> Inline 30s Offer -> 2-Leg Drive) */}
                <div className={`card ${currentStep >= 3 && currentStep <= 6 ? 'card-highlight' : ''}`}>
                  <div className="card-head">
                    <h2 className="card-title">Active Order Control</h2>
                    {orders.length > 0 && (
                      <span className="badge badge-sky">{orders.length} order(s)</span>
                    )}
                  </div>

                  {orders.length > 1 && (
                    <div className="scroll-list" style={{ maxBlockSize: '120px' }}>
                      {orders.map((ord) => (
                        <button
                          key={ord.id}
                          type="button"
                          className={`order-row ${ord.id === selectedOrderId ? 'selected' : ''}`}
                          onClick={() => setSelectedOrderId(ord.id)}
                        >
                          <span className="mono" style={{ fontSize: '0.78rem' }}>{ord.id}</span>
                          <span className="badge badge-sky">{ord.status}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {!selectedOrder ? (
                    <p className="muted">Place an order above to step through Payment, Dispatch, and Live 2-Leg Delivery.</p>
                  ) : (
                    <div className="stack-sm">
                      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
                        <span className="mono" style={{ fontSize: '0.8rem' }}>{selectedOrder.id}</span>
                        <div className="row-wrap">
                          <span className="badge">{selectedOrder.status}</span>
                          <span className={`badge ${selectedOrder.payment_status === 'SUCCEEDED' ? 'badge-emerald' : 'badge-amber'}`}>
                            Pay: {selectedOrder.payment_status}
                          </span>
                        </div>
                      </div>

                      {/* Step 3: Payment */}
                      {selectedOrder.status === 'PLACED' && selectedOrder.payment_status !== 'SUCCEEDED' && (
                        <button
                          type="button"
                          className="btn btn-emerald"
                          onClick={() => simulatePayment(selectedOrder)}
                        >
                          <CreditCard size={15} /> Step 3: Pay Order (Signed Webhook)
                        </button>
                      )}

                      {/* Step 4a: Restaurant Accept */}
                      {selectedOrder.status === 'PLACED' && selectedOrder.payment_status === 'SUCCEEDED' && (
                        <button
                          type="button"
                          className="btn btn-sky"
                          onClick={() => transitionOrder(selectedOrder.id, 'ACCEPTED')}
                        >
                          Step 4a: Restaurant Accepts Order
                        </button>
                      )}

                      {/* Step 4b: Restaurant Ready -> Async Dispatch */}
                      {selectedOrder.status === 'ACCEPTED' && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => transitionOrder(selectedOrder.id, 'READY')}
                        >
                          Step 4b: Mark Food READY (Notify Nearest Rider)
                        </button>
                      )}

                      {/* Step 5: Inline 30s Rider Offers RIGHT HERE */}
                      {selectedOrder.status === 'READY' && !selectedOrder.assigned_rider_id && (
                        <div
                          className="stack-sm"
                          style={{
                            padding: '0.75rem',
                            borderRadius: '10px',
                            border: '1px solid rgba(245,158,11,0.5)',
                            background: 'rgba(245,158,11,0.08)',
                          }}
                        >
                          <strong style={{ fontSize: '0.85rem' }}>
                            Step 5: Nearest Rider Notified (30s Window)
                          </strong>
                          {selectedOrderOffers.length === 0 ? (
                            <span className="muted">Dispatch worker searching for nearest free rider...</span>
                          ) : (
                            selectedOrderOffers.map(({ rider, off }) => {
                              const riderNum = actors.riders.findIndex((r) => r.id === rider.id) + 1;
                              const remainingMs = Math.max(0, off.expires_at - nowMs);
                              const pct = Math.min(100, (remainingMs / 30_000) * 100);
                              return (
                                <div key={off.offer_id} className="stack-sm">
                                  <div className="card-head">
                                    <span style={{ fontSize: '0.82rem' }}>
                                      Attempt #{off.attempt_number || 1} · <strong>D{riderNum}</strong> ({rider.id.slice(-4)}, {off.distance_km ?? 0} km)
                                    </span>
                                    <span className="badge badge-amber tabular">
                                      {Math.ceil(remainingMs / 1000)}s left
                                    </span>
                                  </div>
                                  <div className="progress-track">
                                    <div className="progress-fill" style={{ width: `${pct}%` }} />
                                  </div>
                                  <button
                                    type="button"
                                    className="btn btn-emerald"
                                    onClick={() => acceptOffer(rider, off.offer_id)}
                                  >
                                    <CheckCircle2 size={15} /> Accept Offer as D{riderNum}
                                  </button>
                                </div>
                              );
                            })
                          )}
                          {Array.isArray(selectedOrder.dispatch_history) && selectedOrder.dispatch_history.length > 0 && (
                            <div className="row-wrap" style={{ fontSize: '0.73rem', marginBlockStart: '0.2rem' }}>
                              <span className="muted">Cascade:</span>
                              {selectedOrder.dispatch_history.map((h) => {
                                const rNum = actors.riders.findIndex((r) => r.id === h.rider_id) + 1;
                                return (
                                  <span
                                    key={h.offer_id}
                                    className={`badge ${h.status === 'PENDING' ? 'badge-amber' : 'badge-tomato'}`}
                                  >
                                    #{h.attempt_number} D{rNum > 0 ? rNum : h.rider_id.slice(-3)} ({h.distance_km}km): {h.status}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Step 6a: Leg 1 (Rider -> Restaurant) */}
                      {selectedOrder.status === 'READY' && selectedOrder.assigned_rider_id && (
                        <div
                          className="stack-sm"
                          style={{
                            padding: '0.75rem',
                            borderRadius: '10px',
                            border: '1px solid rgba(56,189,248,0.45)',
                            background: 'rgba(56,189,248,0.08)',
                          }}
                        >
                          <div className="card-head">
                            <strong style={{ fontSize: '0.85rem' }}>
                              Leg 1: Rider → Restaurant
                            </strong>
                            <span className="badge badge-amber tabular">
                              {distToRestKm !== null ? `${distToRestKm.toFixed(2)} km away` : ''}
                            </span>
                          </div>
                          <div className="row-wrap">
                            {distToRestKm !== null && distToRestKm > 0.08 ? (
                              <button
                                type="button"
                                className="btn btn-sky"
                                disabled={drivingOrderId === selectedOrder.id}
                                onClick={() => startSmoothDriveLeg(selectedOrder)}
                              >
                                <Navigation size={14} />{' '}
                                {drivingOrderId === selectedOrder.id
                                  ? 'Driving to Restaurant...'
                                  : 'Step 6a: Drive Rider to Restaurant'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-emerald"
                                onClick={() => transitionOrder(selectedOrder.id, 'PICKED_UP')}
                              >
                                <CheckCircle2 size={15} /> Arrived! Pick Up Food (PICKED_UP)
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Step 6b: Leg 2 (Restaurant / Rider -> Customer Dropoff) */}
                      {selectedOrder.status === 'PICKED_UP' && (
                        <div
                          className="stack-sm"
                          style={{
                            padding: '0.75rem',
                            borderRadius: '10px',
                            border: '1px solid rgba(16,185,129,0.5)',
                            background: 'rgba(16,185,129,0.09)',
                          }}
                        >
                          <div className="card-head">
                            <strong style={{ fontSize: '0.85rem' }}>
                              Leg 2: Rider → Customer Dropoff
                            </strong>
                            <span className="badge badge-emerald tabular">
                              {distToCustomerKm !== null ? `${distToCustomerKm.toFixed(2)} km away` : ''}
                            </span>
                          </div>
                          <div className="row-wrap">
                            {distToCustomerKm !== null && distToCustomerKm > 0.08 ? (
                              <button
                                type="button"
                                className="btn btn-sky"
                                disabled={drivingOrderId === selectedOrder.id}
                                onClick={() => startSmoothDriveLeg(selectedOrder)}
                              >
                                <Navigation size={14} />{' '}
                                {drivingOrderId === selectedOrder.id
                                  ? 'Delivering to Customer...'
                                  : 'Step 6b: Drive Rider to Customer Pin'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-emerald"
                                onClick={() => transitionOrder(selectedOrder.id, 'DELIVERED')}
                              >
                                <CheckCircle2 size={15} /> Arrived! Complete Delivery (DELIVERED)
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {selectedOrder.status === 'DELIVERED' && (
                        <div className="badge badge-emerald" style={{ justifySelf: 'start', padding: '0.45rem 0.8rem' }}>
                          ✓ Order Delivered to Pinned Location!
                        </div>
                      )}

                      {selectedOrder.status === 'CANCELLED' && (
                        <div className="badge badge-tomato" style={{ justifySelf: 'start', padding: '0.45rem 0.8rem' }}>
                          ✕ Order Cancelled (Before Pickup)
                        </div>
                      )}

                      {['PLACED', 'ACCEPTED', 'READY'].includes(selectedOrder.status) && (
                        <div className="row-wrap" style={{ justifyContent: 'space-between', paddingBlockStart: '0.25rem', borderBlockStart: '1px solid var(--border)' }}>
                          <span className="muted" style={{ fontSize: '0.75rem' }}>
                            Cancellation allowed before PICKED_UP
                          </span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ borderColor: 'rgba(255,77,79,0.5)', color: '#fca5a5' }}
                            onClick={() => transitionOrder(selectedOrder.id, 'CANCELLED')}
                          >
                            <X size={13} /> Cancel Order
                          </button>
                        </div>
                      )}

                      {selectedOrder.status === 'PICKED_UP' && (
                        <div className="muted" style={{ fontSize: '0.75rem' }}>
                          Cancellation disabled once order is PICKED_UP.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Live Customer Tracker, SSE Stream & Grounded AI Support right on the main page */}
            <CustomerTracker
              order={selectedOrder}
              customerToken={
                actors?.customers?.find((c) => c.id === selectedOrder?.customer_id)?.token ||
                actors?.customers?.[0]?.token
              }
              sseEvents={selectedOrderId ? sseEventsByOrder[selectedOrderId] || [] : []}
              onToast={pushToast}
            />
          </div>
        </div>

        {/* Tab 2: Fleet & Rider Console */}
        <div role="tabpanel" aria-labelledby="tab-fleet" hidden={activeTab !== 'fleet'}>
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

        {/* Tab 3: Concurrency Burst Lab */}
        <div role="tabpanel" aria-labelledby="tab-burst" hidden={activeTab !== 'burst'}>
          <BurstLab onToast={pushToast} />
        </div>
      </main>

      {/* Toast Notifications */}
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
