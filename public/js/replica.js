// The local copy of a board: what the server has confirmed, plus this device's
// changes that are still on their way. The UI always renders `view`.
//
// The server applies batches in the order it receives them and echoes each one to
// every client, the sender included. Replaying those echoes in order on top of
// the last snapshot therefore reproduces the server's state exactly; our pending
// batches are then layered on top so our own edits never flicker.
import { applyOp } from './ops.js';

export function createReplica() {
  let confirmed = new Map();
  let view = new Map();
  let queue = [];

  return {
    get view() {
      return view;
    },
    get pending() {
      return queue;
    },

    /** A local change: visible immediately, queued until the server echoes it. */
    push(batch) {
      queue.push(batch);
      batch.ops.forEach((op) => applyOp(view, op));
    },

    /** A full snapshot, sent on every (re)connection. Returns the batches to send again. */
    reset(rows) {
      confirmed = new Map(Object.entries(rows));
      view = new Map(confirmed);
      for (const batch of queue) batch.ops.forEach((op) => applyOp(view, op));
      return queue;
    },

    /** A batch the server applied ('ops') or refused ('err'). Returns true if it was one of ours. */
    receive({ t, id, ops }) {
      const mine = queue.find((batch) => batch.id === id);
      if (mine) queue = queue.filter((batch) => batch !== mine);
      const touched = new Set((t === 'ops' ? ops : mine?.ops ?? []).map((op) => op.k));
      if (t === 'ops') ops.forEach((op) => applyOp(confirmed, op));
      // Rebuild just the touched rows: server truth first, then what we still have pending.
      for (const k of touched) {
        if (confirmed.has(k)) view.set(k, confirmed.get(k));
        else view.delete(k);
      }
      for (const batch of queue) {
        for (const op of batch.ops) if (touched.has(op.k)) applyOp(view, op);
      }
      return Boolean(mine);
    },

    clear() {
      confirmed = new Map();
      view = new Map();
      queue = [];
    },
  };
}
