'use strict';
/**
 * RecipientQueue - the single recipient list shared by every Chrome window.
 *
 *   reserve(accountId)        first round only: gives each window its own next recipient in
 *                             account order, so recipient 1 -> Chrome 1, 2 -> Chrome 2, 3 -> Chrome 3
 *   claim(accountId)          the next unprocessed recipient for a window that is free right now
 *   finish(r, ok, error)      saves the result straight away
 *   releaseFor(accountId)     gives back a reservation the window never used (stop, not logged in...)
 *
 * Why this cannot hand one recipient to two windows:
 * every Chrome window is driven from the same Node.js event loop, and claim() is fully
 * synchronous - it finds the recipient, marks it 'working' and saves it without a single
 * `await` in between. No other window can run in the middle of a claim, so two windows can
 * never take the same recipient, and a recipient is never skipped because the search always
 * starts from the top of the list.
 *
 * After the first round there is no fixed order: whichever window finishes first takes the
 * next recipient, so a slow window never holds the others back.
 */
class RecipientQueue {
  constructor(store, { onChange = () => {} } = {}) {
    this.store = store;
    this.onChange = onChange;
    this.reserved = new Map(); // recipient id -> account id (memory only: a reservation is never saved)
  }

  get list() { return this.store.data.recipients; }

  _isFree(r) { return r.status === 'pending' && !this.reserved.has(r.id); }

  _next() {
    for (const r of this.list) if (this._isFree(r)) return r;
    return null;
  }

  /** Reserves the next free recipient for this account (does not start it). */
  reserve(accountId) {
    if ([...this.reserved.values()].includes(accountId)) return null; // one reservation per window
    const r = this._next();
    if (r) this.reserved.set(r.id, accountId);
    return r;
  }

  /** Atomically takes the next recipient for this account: its reservation first, then the next free one. */
  claim(accountId) {
    let r = null;
    for (const [rid, aid] of this.reserved) {
      if (aid !== accountId) continue;
      this.reserved.delete(rid);
      const mine = this.list.find((x) => x.id === rid);
      if (mine && mine.status === 'pending') r = mine;
      break;
    }
    if (!r) r = this._next();
    if (!r) return null;
    r.status = 'working';
    r.by = accountId;
    r.error = '';
    this.store.save(); // saved before the order starts: a crash can never lead to a second order
    this.onChange();
    return r;
  }

  finish(r, ok, error = '') {
    r.status = ok ? 'created' : 'failed';
    r.error = ok ? '' : String(error || 'Failed');
    if (ok) {
      // History survives "Remove from Created": the earlier Wix orders are never forgotten.
      r.orders = (r.orders || 0) + 1;
      r.lastOrderAt = Date.now();
      r.lastOrderBy = r.by;
    }
    this.store.save();
    this.onChange();
  }

  /** Puts a claimed recipient back untouched (only used when its order never started). */
  unclaim(r) {
    if (r.status !== 'working') return;
    r.status = 'pending';
    r.by = null;
    this.store.save();
    this.onChange();
  }

  releaseFor(accountId) {
    for (const [rid, aid] of this.reserved) if (aid === accountId) this.reserved.delete(rid);
  }

  releaseAll() { this.reserved.clear(); }

  hasPending() { return this.list.some((r) => r.status === 'pending'); }

  counts() {
    const c = { total: this.list.length, pending: 0, working: 0, created: 0, failed: 0 };
    for (const r of this.list) c[r.status] = (c[r.status] || 0) + 1;
    return c;
  }
}

module.exports = { RecipientQueue };
