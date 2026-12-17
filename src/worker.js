// Tralalero backend: one Durable Object per board.
// The object stores the board's rows in its own SQLite database and relays every
// change to the browsers connected over WebSocket. Static files never reach this code.
//
//   GET    /api/boards/:id            does the board exist?
//   PUT    /api/boards/:id            create it from { rows }
//   DELETE /api/boards/:id            delete it for everyone
//   GET    /api/boards/:id/ws         live sync (see public/js/ops.js for the op format)
//   POST   /api/boards/:id/img        upload a cover image -> { id }
//   GET    /api/boards/:id/img/:img   serve it
//   POST   /api/boards/:id/mcp        MCP server for AI assistants (see src/mcp.js)
//   GET    /api/boards/:id/trash      deleted cards and lists of the last days
//   POST   /api/boards/:id/trash/:t   restore one of them (?as=<member id> for the activity log)
//   GET    /api/boards/:id/backup     everything but the chat: rows, images, trash (see backup())
//   PUT    /api/boards/:id/backup     replace the board with a backup, even a deleted one
//
// Any of them but an image read answers 429 to an address sending too many in a minute.
//
// Presence: a browser sends {t:'here', who, card} (its member and the card it has open); the
// object keeps it on the socket and sends everyone {t:'presence', people:[{who, card}]}.
import { DurableObject } from 'cloudflare:workers';
import { applyOp, opsError, isPlain, MAX_ROW_CHARS, MAX_MESSAGE } from '../public/js/ops.js';
import { tid } from '../public/js/lib.js';
import { handleMcp } from './mcp.js';

const MAX_CREATE = 8 << 20; // a whole board, e.g. when migrating an old one
const MAX_IMAGE = 1 << 20;
const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|avif)$/; // no SVG: it can carry scripts
const KEEP = { 'act:': 300, 'chat:': 500 }; // newest entries kept in each capped stream
// Older entries are deleted only once this many have piled up, so most connections write nothing
// (a write holds the snapshot back until it is stored). Clients never see more than KEEP.
const TRIM_SLACK = 50;
const TRASH_MS = 7 * 864e5; // deleted cards and lists can be restored for a week
const MAX_BACKUP = 32 << 20; // a whole board with its images, base64-encoded
// The team chat is private: backups end up in the team's git repository, so they never carry it.
const isChat = (k) => k.startsWith('chat:');
const ID = /^[\w-]{1,40}$/;

const toBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/** Checks a backup from an untrusted client. Returns the error, or the decoded parts to store. */
function readBackup(backup) {
  if (!isPlain(backup) || backup.format !== 'tralalero-backup' || backup.version !== 1) return { error: 'not a backup' };
  const { rows, img, trash } = backup;
  if (!isPlain(rows) || !isPlain(rows.meta) || !Array.isArray(img) || !Array.isArray(trash)) return { error: 'bad backup' };
  const ops = Object.entries(rows).filter(([k]) => !isChat(k)).map(([k, v]) => ({ k, v }));
  for (let i = 0; i < ops.length; i += 500) {
    if (opsError(ops.slice(i, i + 500))) return { error: 'bad rows' };
  }
  if (ops.some((op) => JSON.stringify(op.v).length > MAX_ROW_CHARS)) return { error: 'row too large' };
  const images = [];
  for (const x of img) {
    if (!isPlain(x) || !ID.test(x.id) || !IMAGE_TYPES.test(x.type) || typeof x.data !== 'string' || !Number.isFinite(x.ts)) return { error: 'bad image' };
    let data;
    try {
      data = Uint8Array.from(atob(x.data), (c) => c.charCodeAt(0));
    } catch {
      return { error: 'bad image' };
    }
    if (!data.length || data.length > MAX_IMAGE) return { error: 'bad image' };
    images.push([x.id, x.type, data.buffer, x.ts]);
  }
  const bin = [];
  for (const x of trash) {
    const ok = isPlain(x) && ID.test(x.id) && Number.isFinite(x.ts) && (x.by === null || ID.test(x.by)) && isPlain(x.rows) &&
      Object.entries(x.rows).every(([k, v]) => /^(card|list):[\w-]{1,40}$/.test(k) && isPlain(v));
    if (!ok) return { error: 'bad trash' };
    bin.push([x.id, x.ts, x.by, JSON.stringify(x.rows)]);
  }
  return { ops, images, bin };
}

const json = (data, status = 200) => Response.json(data, { status });

/**
 * The request body, or null when it is longer than `max` bytes. Nothing past the limit is kept, so
 * an oversized body (create and backup need no existing board) never fills the object's memory.
 * It is still read to the end: answering before the body is consumed drops the connection.
 */
async function readBody(request, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size <= max) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size > max ? null : new Blob(chunks);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const match = pathname.match(/^\/api\/boards\/([A-Z0-9]{6})(?:\/|$)/);
    if (!match) return json({ error: 'not found' }, 404);
    // Codes are the password, and every board route tells whether a code exists: an address that
    // tries too many is refused for the rest of the minute. Image reads are left out, as a board
    // shows many and an unknown board answers them like an unknown image. Cloudflare always sends
    // the visitor's address; 127.0.0.1 is a local run (npm run dev, the tests).
    const ip = request.headers.get('CF-Connecting-IP');
    // AI assistants make many small calls, and a classroom's AIs share one address: their endpoint has its own, higher limit.
    const image = request.method === 'GET' && /^\/api\/boards\/\w+\/img\/[^/]+$/.test(pathname);
    const limiter = /\/mcp$/.test(pathname) ? env.LIMITER_MCP : env.LIMITER;
    if (ip && ip !== '127.0.0.1' && !image && !(await limiter.limit({ key: ip })).success) {
      return Response.json({ error: 'too many requests' }, { status: 429, headers: { 'Retry-After': '60' } });
    }
    return env.BOARD.get(env.BOARD.idFromName(match[1])).fetch(request);
  },
};

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Answers the clients' heartbeat without waking (and billing) the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // The kv table behind Map's get/set/delete, so applyOp treats it like the client's Map.
  rows = {
    get: (k) => {
      const row = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
      return row && JSON.parse(row.v);
    },
    set: (k, value) => {
      const v = JSON.stringify(value);
      if (v.length > MAX_ROW_CHARS) throw new Error('row too large');
      // An unchanged row is not rewritten (a no-op edit, or a batch re-sent after a reconnection),
      // so it costs no billed row write.
      this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE v <> excluded.v', k, v);
    },
    delete: (k) => this.sql.exec('DELETE FROM kv WHERE k = ?', k),
  };

  exists() {
    try {
      return this.sql.exec("SELECT 1 FROM kv WHERE k = 'meta'").toArray().length > 0;
    } catch {
      return false; // no table yet: this board was never created
    }
  }

  /** Applies a batch atomically: a failing op rolls the whole batch back. */
  apply(ops) {
    this.snap = null;
    this.ctx.storage.transactionSync(() => {
      this.keepDeleted(ops);
      ops.forEach((op) => applyOp(this.rows, op));
    });
  }

  /** Puts the cards and lists a batch deletes in the trash, as one entry, before they go. */
  keepDeleted(ops) {
    const gone = {};
    for (const op of ops) {
      if (!op.d || !/^(card|list):/.test(op.k)) continue;
      const v = this.rows.get(op.k);
      if (v) gone[op.k] = v;
    }
    if (!Object.keys(gone).length) return;
    const by = ops.find((op) => op.k.startsWith('act:') && op.v?.by)?.v.by ?? null; // who, from the batch's activity entry
    this.createTables();
    this.sql.exec('DELETE FROM trash WHERE ts < ?', Date.now() - TRASH_MS);
    this.sql.exec('INSERT INTO trash VALUES (?, ?, ?, ?)', tid(), Date.now(), by, JSON.stringify(gone));
  }

  trashEntry(id) {
    try {
      const row = this.sql.exec('SELECT id, ts, by, rows FROM trash WHERE id = ? AND ts >= ?', id, Date.now() - TRASH_MS).toArray()[0];
      return row && { ...row, rows: JSON.parse(row.rows) };
    } catch {
      return null; // no trash table yet: nothing was ever deleted
    }
  }

  /** What can be restored, newest first. An entry whose rows all exist again (undone) is left out. */
  listTrash() {
    let entries = [];
    try {
      entries = this.sql.exec('SELECT id, ts, by, rows FROM trash WHERE ts >= ? ORDER BY ts DESC LIMIT 100', Date.now() - TRASH_MS).toArray();
    } catch {} // no trash table yet: nothing was ever deleted
    const out = [];
    for (const { id, ...e } of entries) {
      e.rows = JSON.parse(e.rows);
      const keys = Object.keys(e.rows).filter((k) => !this.rows.get(k));
      if (!keys.length) continue;
      const list = keys.find((k) => k.startsWith('list:'));
      out.push({ id, ts: e.ts, by: e.by, list: list ? e.rows[list].title : null, cards: keys.filter((k) => k.startsWith('card:')).map((k) => e.rows[k].title) });
    }
    return json(out);
  }

  /** Brings an entry back. A card whose list is gone (and not part of the entry) lands in the first list. */
  restore(id, by) {
    const e = this.trashEntry(id);
    if (!e) return json({ error: 'not found' }, 404);
    const ops = Object.entries(e.rows).filter(([k]) => !this.rows.get(k)).map(([k, v]) => ({ k, v: { ...v } }));
    const back = new Set(ops.filter((op) => op.k.startsWith('list:')).map((op) => op.k.slice(5)));
    const lists = this.sql
      .exec("SELECT k, v FROM kv WHERE k > 'list:' AND k < 'list;'")
      .toArray()
      .map(({ k, v }) => ({ id: k.slice(5), pos: JSON.parse(v).pos || 0 }))
      .sort((a, b) => a.pos - b.pos);
    for (const op of ops) {
      if (!op.k.startsWith('card:') || back.has(op.v.list) || lists.some((l) => l.id === op.v.list)) continue;
      if (!lists.length) return json({ error: 'no list to restore the card into' }, 409);
      op.v.list = lists[0].id;
    }
    if (ops.length) {
      const what = e.rows[Object.keys(e.rows).find((k) => k.startsWith('list:'))]?.title;
      const cards = ops.filter((op) => op.k.startsWith('card:'));
      const text = what ? `a restauré la liste « ${what} »` : cards.length === 1 ? `a restauré la carte « ${cards[0].v.title} »` : `a restauré ${cards.length} cartes`;
      ops.push({ k: 'act:' + tid(), v: { text, ts: Date.now(), ...(by && { by }), ...(cards.length === 1 && !what && { card: cards[0].k.slice(5) }) } });
      this.commit(ops);
    }
    this.sql.exec('DELETE FROM trash WHERE id = ?', id);
    return json({ ok: true });
  }

  /** Sends everyone who is on the board and which card they have open. */
  sendPresence(leaving) {
    const people = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== leaving)
      .map((ws) => ws.deserializeAttachment())
      .filter(Boolean);
    const out = JSON.stringify({ t: 'presence', people });
    for (const peer of this.ctx.getWebSockets()) {
      try {
        if (peer !== leaving) peer.send(out);
      } catch {}
    }
  }

  /** Applies a validated batch and sends it to every connected browser. */
  commit(ops, id = 'srv-' + crypto.randomUUID()) {
    this.apply(ops);
    // Everyone gets the batch, the sender included: its own echo is the acknowledgement.
    const out = JSON.stringify({ t: 'ops', id, ops });
    for (const peer of this.ctx.getWebSockets()) {
      try {
        peer.send(out);
      } catch {}
    }
  }

  async fetch(request) {
    const [, , , boardId, sub, arg] = new URL(request.url).pathname.split('/');
    const { method } = request;

    if (!sub) {
      if (method === 'GET') return this.exists() ? json({ ok: true }) : json({ error: 'not found' }, 404);
      if (method === 'PUT') return this.create(request);
      if (method === 'DELETE') return this.destroy();
    } else if (sub === 'backup' && method === 'PUT') {
      return this.restoreBackup(request);
    } else if (sub === 'ws' && request.headers.get('Upgrade') === 'websocket' && !this.exists()) {
      // Opening the socket directly saves the client a round trip; say "missing" and hang up.
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.send('{"t":"missing"}');
      server.close(4404, 'missing');
      return new Response(null, { status: 101, webSocket: client });
    } else if (!this.exists()) {
      return json({ error: 'not found' }, 404);
    } else if (sub === 'ws' && request.headers.get('Upgrade') === 'websocket') {
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      server.send(this.snapshot());
      return new Response(null, { status: 101, webSocket: client });
    } else if (sub === 'mcp') {
      // An assistant's call is no bigger than a browser's batch.
      const body = await readBody(request, MAX_MESSAGE);
      if (!body) return json({ error: 'too large' }, 413);
      return handleMcp(this, request, this.member(request), await body.text());
    } else if (sub === 'trash' && method === 'GET' && !arg) {
      return this.listTrash();
    } else if (sub === 'trash' && method === 'POST' && arg) {
      return this.restore(arg, this.member(request)?.id);
    } else if (sub === 'backup' && method === 'GET') {
      return this.backup(boardId);
    } else if (sub === 'img' && method === 'POST') {
      return this.putImage(request);
    } else if (sub === 'img' && method === 'GET' && arg) {
      return this.getImage(arg);
    }
    return json({ error: 'bad request' }, 400);
  }

  /** The member named by ?as=, if it exists. */
  member(request) {
    const as = new URL(request.url).searchParams.get('as');
    const member = as && /^[\w-]{1,40}$/.test(as) && this.rows.get('member:' + as);
    return member ? { id: as, name: member.name } : null;
  }

  async create(request) {
    if (this.exists()) return json({ error: 'exists' }, 409);
    const body = await readBody(request, MAX_CREATE);
    if (!body) return json({ error: 'too large' }, 413);
    let rows;
    try {
      rows = JSON.parse(await body.text()).rows;
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    const ops = isPlain(rows) && Object.entries(rows).map(([k, v]) => ({ k, v }));
    // A board can hold more rows than one live batch may carry, so validate in slices.
    for (let i = 0; ops && i < ops.length; i += 500) {
      if (opsError(ops.slice(i, i + 500))) return json({ error: 'bad rows' }, 400);
    }
    if (!ops || !isPlain(rows.meta)) return json({ error: 'bad rows' }, 400);

    this.createTables();
    try {
      this.apply(ops);
    } catch (error) {
      return json({ error: error.message }, 400);
    }
    return json({ ok: true }, 201);
  }

  /** Idempotent. Boards from before the trash existed get its table on their next delete or upload. */
  createTables() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID');
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS img (id TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, ts INTEGER NOT NULL)',
    );
    this.sql.exec('CREATE TABLE IF NOT EXISTS trash (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, by TEXT, rows TEXT NOT NULL)');
  }

  /** The whole board except its chat, lossless: every row, every stored image (base64) and the trash. */
  backup(board) {
    const rows = {};
    for (const [k, v] of this.sql.exec('SELECT k, v FROM kv ORDER BY k').raw()) if (!isChat(k)) rows[k] = JSON.parse(v);
    const img = this.sql.exec('SELECT id, type, data, ts FROM img ORDER BY id').toArray().map((x) => ({ ...x, data: toBase64(x.data) }));
    let trash = [];
    try {
      trash = this.sql.exec('SELECT id, ts, by, rows FROM trash ORDER BY id').toArray().map((x) => ({ ...x, rows: JSON.parse(x.rows) }));
    } catch {} // no trash table: nothing was ever deleted
    return json({ format: 'tralalero-backup', version: 1, board, ts: Date.now(), rows, img, trash });
  }

  /**
   * Replaces the board with a backup in one transaction: rows, images and trash. The chat is
   * the one thing kept (and the one thing a backup cannot bring). Works on a deleted board too,
   * which comes back under the same code. Connected browsers get the new snapshot at once.
   */
  async restoreBackup(request) {
    const body = await readBody(request, MAX_BACKUP);
    if (!body) return json({ error: 'too large' }, 413);
    let parts;
    try {
      parts = readBackup(JSON.parse(await body.text()));
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    if (parts.error) return json({ error: parts.error }, 400);

    this.createTables();
    this.snap = null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM kv WHERE k < 'chat:' OR k >= 'chat;'");
      this.sql.exec('DELETE FROM img');
      this.sql.exec('DELETE FROM trash');
      for (const op of parts.ops) this.rows.set(op.k, op.v);
      for (const x of parts.images) this.sql.exec('INSERT OR REPLACE INTO img (id, type, data, ts) VALUES (?, ?, ?, ?)', ...x);
      for (const x of parts.bin) this.sql.exec('INSERT OR REPLACE INTO trash VALUES (?, ?, ?, ?)', ...x);
    });
    const snap = this.snapshot();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(snap);
      } catch {}
    }
    return json({ ok: true });
  }

  async destroy() {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send('{"t":"deleted"}');
        ws.close(1000, 'deleted');
      } catch {}
    }
    await this.ctx.storage.deleteAll();
    return new Response(null, { status: 204 });
  }

  /**
   * The whole board as a ready-to-send message. It is kept in memory until the next write
   * (`apply` drops it), so people (re)connecting together cost one read of the table.
   * Building it also trims the capped streams, since every key is in hand here.
   */
  snapshot() {
    if (this.snap) return this.snap;
    let rows = [...this.sql.exec('SELECT k, v FROM kv ORDER BY k').raw()];
    for (const [prefix, keep] of Object.entries(KEEP)) {
      const stream = rows.filter(([k]) => k.startsWith(prefix));
      if (stream.length <= keep) continue;
      const oldest = stream[stream.length - keep][0]; // the oldest entry sent
      if (stream.length > keep + TRIM_SLACK) this.sql.exec('DELETE FROM kv WHERE k >= ? AND k < ?', prefix, oldest);
      rows = rows.filter(([k]) => k >= oldest || !k.startsWith(prefix));
    }
    this.snap = `{"t":"snap","rows":{${rows.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}}`;
    return this.snap;
  }

  webSocketMessage(ws, message) {
    let id;
    try {
      if (typeof message !== 'string' || message.length > MAX_MESSAGE) throw new Error('bad message');
      const msg = JSON.parse(message);
      if (msg.t === 'here') {
        const ref = (x) => (typeof x === 'string' && /^[\w-]{1,40}$/.test(x) ? x : null);
        ws.serializeAttachment({ who: ref(msg.who), card: ref(msg.card) }); // kept with the socket, even while the object sleeps
        return this.sendPresence();
      }
      if (typeof msg.id === 'string' && msg.id.length <= 40) id = msg.id;
      const error = msg.t !== 'ops' || !id ? 'bad message' : opsError(msg.ops);
      if (error) throw new Error(error);
      this.commit(msg.ops, id);
    } catch (error) {
      try {
        ws.send(JSON.stringify({ t: 'err', id, error: String(error.message) }));
      } catch {}
    }
  }

  webSocketClose(ws) {
    try {
      ws.close(1000);
    } catch {}
    this.sendPresence(ws);
  }

  webSocketError(ws) {
    this.sendPresence(ws);
  }

  async putImage(request) {
    const type = request.headers.get('Content-Type') || '';
    const data = await (await readBody(request, MAX_IMAGE))?.arrayBuffer();
    if (!IMAGE_TYPES.test(type) || !data?.byteLength) {
      return json({ error: 'bad image' }, 400);
    }
    // Forget images no card cover, no whiteboard image and no card in the trash uses any more.
    // Only ones older than an hour, so an upload whose row is still on its way is never collected.
    // SQLite only looks through the rows when an old image exists.
    this.createTables();
    this.sql.exec(
      `DELETE FROM img WHERE ts < ? AND id NOT IN (
         SELECT json_extract(v, '$.cover.img') FROM kv WHERE k >= 'card:' AND k < 'card;' AND json_extract(v, '$.cover.img') IS NOT NULL
         UNION SELECT json_extract(v, '$.img') FROM kv WHERE k >= 'shape:' AND k < 'shape;' AND json_extract(v, '$.img') IS NOT NULL
         UNION SELECT json_extract(e.value, '$.cover.img') FROM trash, json_each(trash.rows) AS e WHERE json_extract(e.value, '$.cover.img') IS NOT NULL)`,
      Date.now() - 3600e3,
    );

    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    this.sql.exec('INSERT INTO img (id, type, data, ts) VALUES (?, ?, ?, ?)', id, type, data, Date.now());
    return json({ id }, 201);
  }

  getImage(id) {
    const row = this.sql.exec('SELECT type, data FROM img WHERE id = ?', id).toArray()[0];
    if (!row) return json({ error: 'not found' }, 404);
    return new Response(row.data, {
      headers: {
        'Content-Type': row.type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      },
    });
  }
}
