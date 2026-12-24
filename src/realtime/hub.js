/**
 * In-process Realtime SSE Gateway managing live order tracking streams.
 */
export class RealtimeHub {
  constructor() {
    this.channels = new Map();
    this.counter = 0;
  }

  subscribe(orderId, req, res, initialSnapshot) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const subId = `sub_${++this.counter}`;
    const heartbeatTimer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      }
    }, 15_000);
    heartbeatTimer.unref?.();

    const subscriber = { id: subId, res, heartbeatTimer };
    let set = this.channels.get(orderId);
    if (!set) {
      set = new Set();
      this.channels.set(orderId, set);
    }
    set.add(subscriber);

    this.writeEvent(subscriber, initialSnapshot);

    const cleanup = () => {
      clearInterval(subscriber.heartbeatTimer);
      const currentSet = this.channels.get(orderId);
      if (currentSet) {
        currentSet.delete(subscriber);
        if (currentSet.size === 0) {
          this.channels.delete(orderId);
        }
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return cleanup;
  }

  publish(orderId, payload) {
    const set = this.channels.get(orderId);
    if (!set || set.size === 0) return;

    for (const sub of set) {
      this.writeEvent(sub, payload);
    }
  }

  writeEvent(sub, payload) {
    const res = sub.res;
    if (res.destroyed || res.writableEnded) return;
    res.write(`id: ${payload.timestamp}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  getActiveStreamCount() {
    let total = 0;
    for (const set of this.channels.values()) {
      total += set.size;
    }
    return total;
  }

  closeAll() {
    for (const set of this.channels.values()) {
      for (const sub of set) {
        clearInterval(sub.heartbeatTimer);
        if (!sub.res.destroyed && !sub.res.writableEnded) {
          sub.res.end();
        }
      }
    }
    this.channels.clear();
  }
}
