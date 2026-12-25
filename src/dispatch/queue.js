import { EventEmitter } from 'node:events';

/**
 * Durable SQLite-backed dispatch queue with immediate in-process event wakeup.
 * Ensures dispatch never runs inside the HTTP request handler and survives process restarts.
 */
export class DispatchQueue extends EventEmitter {
  constructor(db) {
    super();
    this.db = db;
    this.db
      .prepare(`UPDATE dispatch_queue SET status = 'PENDING' WHERE status = 'PROCESSING'`)
      .run();
  }

  enqueue(orderId, opts = {}) {
    const now = Date.now();
    const delayMs = opts.delayMs ?? 0;
    const availableAt = now + delayMs;
    const priority = opts.priority ?? 0;

    const existing = this.db
      .prepare(
        `SELECT id FROM dispatch_queue WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING') LIMIT 1`
      )
      .get(orderId);

    if (existing) {
      if (delayMs === 0) {
        this.db
          .prepare(
            `UPDATE dispatch_queue SET available_at = MIN(available_at, ?), priority = MAX(priority, ?), updated_at = ? WHERE id = ?`
          )
          .run(availableAt, priority, now, existing.id);
      }
      this.emit('wakeup');
      return;
    }

    this.db
      .prepare(
        `INSERT INTO dispatch_queue (order_id, status, priority, attempts, available_at, created_at, updated_at)
         VALUES (?, 'PENDING', ?, 0, ?, ?, ?)`
      )
      .run(orderId, priority, availableAt, now, now);

    this.emit('wakeup');
  }

  claimNextBatch(limit = 20) {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const jobs = this.db
        .prepare(
          `SELECT id, order_id, priority, attempts
           FROM dispatch_queue
           WHERE status = 'PENDING' AND available_at <= ?
           ORDER BY priority DESC, available_at ASC, id ASC
           LIMIT ?`
        )
        .all(now, limit);

      if (jobs.length > 0) {
        const updateStmt = this.db.prepare(
          `UPDATE dispatch_queue SET status = 'PROCESSING', attempts = attempts + 1, updated_at = ? WHERE id = ?`
        );
        for (const job of jobs) {
          updateStmt.run(now, job.id);
        }
      }
      this.db.exec('COMMIT');
      return jobs;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  markDone(jobId) {
    this.db
      .prepare(`UPDATE dispatch_queue SET status = 'DONE', updated_at = ? WHERE id = ?`)
      .run(Date.now(), jobId);
  }

  requeue(jobId, delayMs, error) {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE dispatch_queue
         SET status = 'PENDING', available_at = ?, updated_at = ?, last_error = ?
         WHERE id = ?`
      )
      .run(now + delayMs, now, error ?? null, jobId);
  }

  getPendingCount() {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM dispatch_queue WHERE status IN ('PENDING', 'PROCESSING')`)
      .get();
    return row.cnt;
  }
}
