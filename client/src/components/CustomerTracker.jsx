import React, { useCallback, useEffect, useState } from 'react';
import { Bot, Clock, Radio, Send, Sparkles, Terminal } from 'lucide-react';
import { apiFetch } from '../api.js';

const STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

export default function CustomerTracker({
  order,
  customerToken,
  sseEvents = [],
  onToast,
}) {
  const [question, setQuestion] = useState('Where is my order and why is it late?');
  const [loadingAi, setLoadingAi] = useState(false);
  const [supportResult, setSupportResult] = useState(null);
  const [showTools, setShowTools] = useState(true);

  const askSupport = useCallback(
    async (promptText) => {
      if (!order || !customerToken) return;
      const q = (promptText || question).trim() || 'Where is my order?';
      setLoadingAi(true);
      try {
        const data = await apiFetch('/api/support/ask', {
          method: 'POST',
          headers: { Authorization: `Bearer ${customerToken}` },
          body: JSON.stringify({ order_id: order.id, question: q }),
        });
        setSupportResult(data);
      } catch (err) {
        onToast('error', err.message);
      } finally {
        setLoadingAi(false);
      }
    },
    [order, customerToken, question, onToast]
  );

  // Clear stale AI response when switching orders; auto-refresh if order status changes while response is open
  useEffect(() => {
    setSupportResult(null);
  }, [order?.id]);

  useEffect(() => {
    if (
      !loadingAi &&
      order?.id &&
      supportResult &&
      supportResult.order_id === order.id &&
      supportResult.status !== order.status
    ) {
      void askSupport(question);
    }
  }, [loadingAi, order?.id, order?.status, supportResult, question, askSupport]);

  if (!order) {
    return (
      <div className="card">
        <h2 className="card-title">Customer Live Tracker</h2>
        <p className="muted">
          Create or select an order in the <strong>Ops Radar</strong> tab to inspect its live SSE stream, ETA countdown, and Grounded AI Support copilot.
        </p>
      </div>
    );
  }

  const currentIdx = STEPS.indexOf(order.status);

  return (
    <div className="grid-2">
      {/* Left: Live Delivery Tracker + SSE Inspector */}
      <div className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              <Radio size={17} color="#10b981" /> Live Order Tracker
            </h2>
            <div className="muted mono" style={{ fontSize: '0.78rem' }}>
              {order.id} · ₹{order.total} · Payment: {order.payment_status}
            </div>
          </div>
          <span className="badge badge-sky tabular">
            <Clock size={13} />{' '}
            {order.status === 'DELIVERED'
              ? 'Delivered (ETA: 0s)'
              : order.status === 'CANCELLED'
                ? 'Cancelled'
                : `ETA: ${order.eta_minutes ?? '--'} min (${order.eta_seconds ?? '--'}s)`}
          </span>
        </div>

        <div className="stepper" role="list" aria-label="Order progress">
          {STEPS.map((st, idx) => {
            const cls =
              order.status === 'CANCELLED'
                ? ''
                : idx < currentIdx || (order.status === 'DELIVERED' && idx === 4)
                  ? 'done'
                  : idx === currentIdx
                    ? 'current'
                    : '';
            return (
              <div key={st} role="listitem" className={`step-pill ${cls}`}>
                {st}
              </div>
            );
          })}
        </div>

        <div className="row-wrap">
          <span className={`badge ${order.status === 'CANCELLED' ? 'badge-tomato' : ''}`}>
            Status: {order.status}
          </span>
          <span className="badge">
            Rider: {order.assigned_rider_id || 'Awaiting Dispatch'}
          </span>
          {order.dispatch_strategy && (
            <span className={`badge ${order.dispatch_strategy === 'ROUTE_BATCH' ? 'badge-violet' : 'badge-emerald'}`}>
              {order.dispatch_strategy}
            </span>
          )}
          <span className="badge badge-amber">Surge: {order.surge_multiplier || 1}x</span>
        </div>

        <div className="stack-sm">
          <div className="card-head">
            <strong style={{ fontSize: '0.86rem' }}>Real-time SSE Stream (GET /api/orders/:id/track)</strong>
            <span className="badge badge-emerald">{sseEvents.length} events</span>
          </div>
          <div className="sse-feed mono" aria-live="polite">
            {sseEvents.length === 0 ? (
              <span className="muted">Subscribed — waiting for status or rider location pings...</span>
            ) : (
              sseEvents.map((ev, i) => (
                <div key={`${ev.timestamp}-${i}`} className="sse-line">
                  <strong>{ev.type}</strong> · {ev.status} · eta={ev.eta_minutes}m ({ev.eta_seconds}s)
                  {ev.distance_km ? ` · dist=${ev.distance_km}km` : ''}
                  {ev.rider_location ? ` · gps=(${ev.rider_location.lat.toFixed(4)}, ${ev.rider_location.lng.toFixed(4)})` : ''}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Right: Grounded AI Support Copilot */}
      <div className="card">
        <div className="card-head">
          <h2 className="card-title">
            <Bot size={18} color="#38bdf8" /> Grounded AI Support Copilot
          </h2>
          <span className="badge badge-sky">
            <Sparkles size={12} /> Tool-Calling Verified
          </span>
        </div>

        <p className="muted">
          Answers strictly from real order state, event timeline, rider GPS, and ops delay classification via backend tool calls.
        </p>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={loadingAi}
            onClick={() => {
              setQuestion('Where is my order?');
              askSupport('Where is my order?');
            }}
          >
            Where is my order?
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={loadingAi}
            onClick={() => {
              setQuestion('Why is it late?');
              askSupport('Why is it late?');
            }}
          >
            Why is it late?
          </button>
        </div>

        <form
          className="row-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            askSupport(question);
          }}
        >
          <input
            className="input"
            style={{ flex: '1 1 220px' }}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask AI support about this order..."
            aria-label="Ask AI support"
          />
          <button type="submit" className="btn btn-primary" disabled={loadingAi}>
            <Send size={14} /> {loadingAi ? 'Querying...' : 'Ask'}
          </button>
        </form>

        {supportResult && (
          <div className="stack-md" style={{ background: 'rgba(7,11,20,0.75)', padding: '0.9rem', borderRadius: '10px', border: '1px solid var(--border)' }}>
            <div className="card-head">
              <span
                className={`badge ${
                  supportResult.ai_provider === 'gemini-function-calling'
                    ? 'badge-violet'
                    : 'badge-sky'
                }`}
              >
                <Sparkles size={12} />{' '}
                {supportResult.ai_provider === 'gemini-function-calling'
                  ? 'Gemini AI + Tool Calls'
                  : 'Grounded Tool Engine'}
              </span>
              {supportResult.gemini_note && (
                <span className="muted" style={{ fontSize: '0.73rem' }}>
                  {supportResult.gemini_note}
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.92rem' }}>{supportResult.answer}</div>
            <div className="row-wrap">
              <span className="badge badge-emerald">Grounded Status: {supportResult.status}</span>
              <span className={`badge ${supportResult.delay_classification.is_delayed ? 'badge-amber' : 'badge-sky'}`}>
                Delay Reason: {supportResult.delay_classification.reason}
              </span>
              <span className="badge">Severity: {supportResult.delay_classification.ops_severity}</span>
            </div>

            <div className="stack-sm">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ justifySelf: 'start' }}
                onClick={() => setShowTools((s) => !s)}
              >
                <Terminal size={13} /> {showTools ? 'Hide' : 'Show'} Tool Calls ({supportResult.tool_calls.length})
              </button>
              {showTools && (
                <div className="sse-feed mono">
                  {supportResult.tool_calls.map((tc, i) => (
                    <div key={i} className="sse-line">
                      <strong>{tc.tool}</strong>({JSON.stringify(tc.arguments)}) →{' '}
                      {JSON.stringify(tc.result).slice(0, 180)}
                      {JSON.stringify(tc.result).length > 180 ? '…' : ''}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
