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
//   GET    /api/boards/:id/copies     its automatic hourly copies: { copies: [ts, newest first], images }
//   POST   /api/boards/:id/copies/:ts replace the board with one of them, even a deleted one
//   GET    /api/boards/:id/view       its client-view token, or null; POST makes a new one, DELETE turns it off
//   GET    /api/views/:token/ws       the client view: live, read-only, chat left out (see watch())
//   GET    /api/views/:token/img/:img its images
//   GET    /api/frame                 the sandboxed page that shows a whiteboard HTML shape (see FRAME)
//
// Every hour a Cron Trigger has the Vault copy the boards that changed (see Vault at the end).
// Any of them but an image read answers 429 to an address sending too many in a minute.
//
// Presence: a browser sends {t:'here', who, card} (its member and the card it has open); the
// object keeps it on the socket and sends everyone {t:'presence', people:[{who, card}]}.
import { DurableObject } from 'cloudflare:workers';
import { applyOp, opsError, isPlain, MAX_ROW_CHARS, MAX_MESSAGE } from '../public/js/ops.js';
import { tid } from '../public/js/lib.js';
import { handleMcp } from './mcp.js';

const MAX_CREATE = 8 << 20; // a whole board created at once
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
    if (pathname === '/api/frame') return frame();
    const match = pathname.match(/^\/api\/boards\/([A-Z0-9]{6})(?:\/|$)/);
    const view = pathname.match(/^\/api\/views\/([\w-]{43})\/(ws|img\/[\w-]{1,40})$/);
    if (!match && !view) return json({ error: 'not found' }, 404);
    // Codes are the password, and every board route tells whether a code exists: an address that
    // tries too many is refused for the rest of the minute. Image reads are left out, as a board
    // shows many and an unknown board answers them like an unknown image. Cloudflare always sends
    // the visitor's address; 127.0.0.1 is a local run (npm run dev, the tests).
    const ip = request.headers.get('CF-Connecting-IP');
    // AI assistants make many small calls, and a classroom's AIs share one address: their endpoint has its own, higher limit.
    const image = request.method === 'GET' && /^\/api\/(boards|views)\/[\w-]+\/img\/[^/]+$/.test(pathname);
    const limiter = /\/mcp$/.test(pathname) ? env.LIMITER_MCP : env.LIMITER;
    if (ip && ip !== '127.0.0.1' && !image && !(await limiter.limit({ key: ip })).success) {
      return Response.json({ error: 'too many requests' }, { status: 429, headers: { 'Retry-After': '60' } });
    }
    if (view) return watch(request, env, view[1], view[2]);
    const copies = pathname.match(/^\/api\/boards\/\w+\/copies(?:\/(\d{1,15}))?$/);
    if (copies) {
      if (request.method === 'GET' && !copies[1]) return json(await vaultOf(env).list(match[1]));
      if (request.method !== 'POST' || !copies[1]) return json({ error: 'bad request' }, 400);
      const status = await vaultOf(env).restore(match[1], Number(copies[1]));
      return status === 200 ? json({ ok: true }) : json({ error: status === 404 ? 'not found' : 'restore failed' }, status);
    }
    return env.BOARD.get(env.BOARD.idFromName(match[1])).fetch(request);
  },

  // Hourly (see wrangler.jsonc). Locally, GET /cdn-cgi/local/scheduled?time=<ms> runs it as of that time.
  async scheduled(controller, env) {
    await vaultOf(env).run(controller.scheduledTime);
  },
};

const vaultOf = (env) => env.VAULT.get(env.VAULT.idFromName('vault'));

/**
 * The client view (« Vue client »): a read-only link made of its own random token, never the code.
 * The Vault maps the token to the board; only two read-only things are reachable through it:
 * the board's live view (a socket that can send nothing, chat left out) and its images.
 */
async function watch(request, env, token, what) {
  const code = request.method === 'GET' && (await vaultOf(env).viewCode(token));
  if (!code) {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'not found' }, 404);
    return missingSocket();
  }
  const board = env.BOARD.get(env.BOARD.idFromName(code));
  if (what === 'ws') return board.fetch(new Request(new URL(`/api/boards/${code}/watch`, request.url), { headers: request.headers }));
  return board.fetch(new URL(`/api/boards/${code}/${what}`, request.url));
}

/** A socket that says the board is missing and hangs up (opening it directly saves the client a round trip). */
function missingSocket() {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.send('{"t":"missing"}');
  server.close(4404, 'missing');
  return new Response(null, { status: 101, webSocket: client });
}

// The page inside every HTML shape on the whiteboard. The app loads it in an iframe sandboxed with
// allow-scripts only (an opaque origin: no cookies, storage or access to the app) and posts it the
// shape's HTML once, which it writes in place of itself. Its own CSP lets that HTML's inline
// scripts and styles run while forbidding every network request. It is a separate document
// because a srcdoc frame would inherit the app's CSP, which rightly allows no inline script.
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const FRAME = `<!doctype html><meta charset="utf-8"><script>
addEventListener('message', function once(e) {
  if (e.source !== parent || typeof e.data !== 'string') return;
  removeEventListener('message', once);
  document.open();
  document.write(e.data);
  document.close();
});
</script>`;
const frame = () =>
  new Response(FRAME, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': FRAME_CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600' },
  });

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
    this.changed();
  }

  /**
   * Tells the vault this board has changes to copy at the next hourly run. Once per wake-up: the
   * flag lives in memory, and the vault clears it when it takes the copy (vaultCopy), so a busy
   * board costs the vault a call now and then rather than one per edit.
   */
  changed() {
    if (this.told) return;
    this.told = true;
    this.telling = vaultOf(this.env)
      .mark(this.ctx.id.name)
      .catch((error) => {
        this.told = false; // try again on the next change
        console.error('vault mark failed', error);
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

  /**
   * The team's sockets, or with `view` the client view's (tagged 'view' when accepted). The client
   * view only ever receives: never the chat, never who is here, and nothing it sends is read.
   */
  sockets(view = false) {
    const viewers = this.ctx.getWebSockets('view');
    return view ? viewers : this.ctx.getWebSockets().filter((ws) => !viewers.includes(ws));
  }

  /** Sends `team` to the team's sockets and `viewers` (when given) to the client view's. */
  send(team, viewers) {
    for (const [peers, out] of [[this.sockets(), team], [viewers ? this.sockets(true) : [], viewers]]) {
      for (const peer of peers) {
        try {
          peer.send(out);
        } catch {}
      }
    }
  }

  /** Sends the team who is on the board and which card they have open. */
  sendPresence(leaving) {
    const team = this.sockets().filter((ws) => ws !== leaving);
    const out = JSON.stringify({ t: 'presence', people: team.map((ws) => ws.deserializeAttachment()).filter(Boolean) });
    for (const peer of team) {
      try {
        peer.send(out);
      } catch {}
    }
  }

  /** Applies a validated batch and sends it to every connected browser. */
  commit(ops, id = 'srv-' + crypto.randomUUID()) {
    this.apply(ops);
    // Everyone gets the batch, the sender included: its own echo is the acknowledgement.
    const seen = ops.filter((op) => !isChat(op.k));
    this.send(JSON.stringify({ t: 'ops', id, ops }), seen.length ? JSON.stringify({ t: 'ops', id, ops: seen }) : null);
  }

  /** Cuts every client-view socket: its link was turned off, renewed or its board deleted. */
  closeViewers() {
    for (const ws of this.sockets(true)) {
      try {
        ws.send('{"t":"missing"}');
        ws.close(4404, 'view closed');
      } catch {}
    }
  }

  /** The client-view link (GET: the current token or null, POST: a new one, DELETE: none). */
  async viewLink(method) {
    const vault = vaultOf(this.env);
    if (method === 'GET') return json({ token: await vault.viewToken(this.ctx.id.name) });
    if (method !== 'POST' && method !== 'DELETE') return json({ error: 'bad request' }, 400);
    this.closeViewers();
    if (method === 'DELETE') return (await vault.dropView(this.ctx.id.name), json({ token: null }));
    return json({ token: await vault.newView(this.ctx.id.name) });
  }

  async fetch(request) {
    const response = await this.route(request);
    await this.telling; // an answered change is known to the vault (and to the tests that check it)
    return response;
  }

  async route(request) {
    const [, , , boardId, sub, arg] = new URL(request.url).pathname.split('/');
    const { method } = request;

    if (!sub) {
      if (method === 'GET') return this.exists() ? json({ ok: true }) : json({ error: 'not found' }, 404);
      if (method === 'PUT') return this.create(request);
      if (method === 'DELETE') return this.destroy();
    } else if (sub === 'backup' && method === 'PUT') {
      return this.restoreBackup(request);
    } else if ((sub === 'ws' || sub === 'watch') && request.headers.get('Upgrade') === 'websocket' && !this.exists()) {
      return missingSocket();
    } else if (!this.exists()) {
      return json({ error: 'not found' }, 404);
    } else if ((sub === 'ws' || sub === 'watch') && request.headers.get('Upgrade') === 'websocket') {
      // watch: the client view, reached through its token (see watch()), or by someone who has the code anyway.
      const view = sub === 'watch';
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, view ? ['view'] : []);
      server.send(this.snapshot(view));
      return new Response(null, { status: 101, webSocket: client });
    } else if (sub === 'view') {
      return this.viewLink(method);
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

  /**
   * Where member `id`'s AI stopped reading the messages that mention it (ms; see inbox() in mcp.js),
   * or with `ts` moves that mark forward. Not a board row: never synced, never in backups.
   */
  aiRead(id, ts) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS ai_read (member TEXT PRIMARY KEY, ts INTEGER NOT NULL) WITHOUT ROWID');
    if (ts === undefined) return this.sql.exec('SELECT ts FROM ai_read WHERE member = ?', id).toArray()[0]?.ts ?? 0;
    this.sql.exec('INSERT INTO ai_read VALUES (?, ?) ON CONFLICT (member) DO UPDATE SET ts = max(ts, excluded.ts)', id, ts);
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
    const { rows, img, trash } = this.backupParts();
    return json({ format: 'tralalero-backup', version: 1, board, ts: Date.now(), rows, img: img.map((x) => ({ ...x, data: toBase64(x.data) })), trash });
  }

  /**
   * What a backup holds, images as bytes. Images whose id is in `skip` come without their data
   * (data: null), and so do the ones past `budget` bytes, in which case `more` is true.
   */
  backupParts(skip = new Set(), budget = Infinity) {
    const rows = {};
    for (const [k, v] of this.sql.exec('SELECT k, v FROM kv ORDER BY k').raw()) if (!isChat(k)) rows[k] = JSON.parse(v);
    let more = false;
    const img = this.sql.exec('SELECT id, type, data, ts FROM img ORDER BY id').toArray().map((x) => {
      if (skip.has(x.id)) return { ...x, data: null };
      if ((budget -= x.data.byteLength) >= 0) return x;
      more = true;
      return { ...x, data: null };
    });
    let trash = [];
    try {
      trash = this.sql.exec('SELECT id, ts, by, rows FROM trash ORDER BY id').toArray().map((x) => ({ ...x, rows: JSON.parse(x.rows) }));
    } catch {} // no trash table: nothing was ever deleted
    return { rows, img, trash, more };
  }

  /**
   * For the vault's copy (RPC): the backup parts, without the images it already has (`known`), or
   * null for a board that does not exist. Changes from now on are told to the vault again.
   */
  vaultCopy(known) {
    this.told = false;
    return this.exists() ? this.backupParts(new Set(known), VAULT_BATCH) : null;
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
    this.changed();
    this.send(this.snapshot(), this.snapshot(true));
    return json({ ok: true });
  }

  async destroy() {
    // A last copy first, so the board can come back as it was at the moment it was deleted.
    await vaultOf(this.env)
      .save(this.ctx.id.name, Date.now())
      .catch((error) => console.error('vault copy before delete failed', error));
    await vaultOf(this.env).dropView(this.ctx.id.name); // a board restored later gets no old link back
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
  snapshot(view = false) {
    if (this.snap) return view ? this.viewSnap : this.snap;
    let rows = [...this.sql.exec('SELECT k, v FROM kv ORDER BY k').raw()];
    for (const [prefix, keep] of Object.entries(KEEP)) {
      const stream = rows.filter(([k]) => k.startsWith(prefix));
      if (stream.length <= keep) continue;
      const oldest = stream[stream.length - keep][0]; // the oldest entry sent
      if (stream.length > keep + TRIM_SLACK) this.sql.exec('DELETE FROM kv WHERE k >= ? AND k < ?', prefix, oldest);
      rows = rows.filter(([k]) => k >= oldest || !k.startsWith(prefix));
    }
    const message = (rows) => `{"t":"snap","rows":{${rows.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}}`;
    this.snap = message(rows);
    this.viewSnap = message(rows.filter(([k]) => !isChat(k))); // the client view never sees the chat
    return view ? this.viewSnap : this.snap;
  }

  webSocketMessage(ws, message) {
    if (this.ctx.getTags(ws).includes('view')) return; // read-only: nothing a viewer sends is used (ping is answered without waking)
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

// ─── Vault ───────────────────────────────────────────────────────────────────
// One Durable Object ("vault") that keeps automatic copies of every board, apart from the boards
// themselves: deleting or wiping a board never touches them. A board tells the vault when it
// changes (Board.changed); every hour the Cron Trigger calls run(), which copies each board marked
// since the last run. A copy is the board's backup (chat excluded), gzipped; its images are stored
// once per board and shared by every copy that has them. Kept: every copy of the last 24 hours,
// then the last of each day (Paris time) for 7 more days. Pruning happens when a new copy is
// taken, so a board that stops changing, or is deleted, keeps its last copies.

const DAY = 864e5;
const VAULT_BATCH = 16 << 20; // image bytes per copy call; the rest come with the next run
const VAULT_RUN = 40; // boards per hourly run, the rest wait an hour (5-10 are expected)
const parisDay = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }); // 2027-01-04

/** Of copy times, newest first, the ones retention drops as of `now`. */
function expiredCopies(times, now) {
  const days = new Set();
  return times.filter((ts) => {
    if (ts < now - 8 * DAY) return true;
    const day = parisDay.format(ts);
    const dropped = ts < now - DAY && days.has(day); // a newer copy of the same day is kept
    days.add(day);
    return dropped;
  });
}

const gzip = (text) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
const gunzip = (data) => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
const sha256 = async (text) => toBase64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const CODE = /^[A-Z0-9]{6}$/;

export class Vault extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS boards (code TEXT PRIMARY KEY, dirty INTEGER NOT NULL) WITHOUT ROWID');
    // img: the image ids the copy uses, as a JSON array; data: gzipped JSON { rows, trash }.
    this.sql.exec('CREATE TABLE IF NOT EXISTS copies (code TEXT NOT NULL, ts INTEGER NOT NULL, hash TEXT NOT NULL, img TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (code, ts))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS img (code TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, ts INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (code, id))');
    // The client-view links: a random token per board that has one (see watch()).
    this.sql.exec('CREATE TABLE IF NOT EXISTS views (token TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE) WITHOUT ROWID');
  }

  /** The board a client-view token opens, or null. */
  viewCode(token) {
    return this.sql.exec('SELECT code FROM views WHERE token = ?', token).toArray()[0]?.code ?? null;
  }

  viewToken(code) {
    return this.sql.exec('SELECT token FROM views WHERE code = ?', code).toArray()[0]?.token ?? null;
  }

  /** A new client-view link for the board, replacing its old one. 256 random bits, unrelated to the code. */
  newView(code) {
    if (!CODE.test(code)) throw new Error('bad code');
    const token = toBase64(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM views WHERE code = ?', code);
      this.sql.exec('INSERT INTO views VALUES (?, ?)', token, code);
    });
    return token;
  }

  dropView(code) {
    this.sql.exec('DELETE FROM views WHERE code = ?', code);
  }

  /** A board changed (RPC from Board.changed). Rewrites nothing when it is already marked. */
  mark(code) {
    if (!CODE.test(code)) throw new Error('bad code');
    this.sql.exec('INSERT INTO boards VALUES (?, 1) ON CONFLICT (code) DO UPDATE SET dirty = 1 WHERE dirty = 0', code);
  }

  /** The hourly job: copies every board marked since the last run, as of `now`. */
  async run(now) {
    const codes = this.sql.exec('SELECT code FROM boards WHERE dirty = 1 LIMIT ?', VAULT_RUN).toArray();
    for (const { code } of codes) {
      try {
        await this.save(code, now);
      } catch (error) {
        console.error('vault copy failed', code, error); // the board stays unmarked until it changes again
      }
    }
  }

  /** Copies one board now. Copies run one at a time, so two never prune each other's images. */
  save(code, now) {
    if (!CODE.test(code)) throw new Error('bad code');
    this.queue = Promise.resolve(this.queue)
      .catch(() => {})
      .then(() => this.copy(code, now));
    return this.queue;
  }

  async copy(code, now) {
    this.sql.exec('UPDATE boards SET dirty = 0 WHERE code = ?', code); // a change from here on marks it again
    const known = this.sql.exec('SELECT id FROM img WHERE code = ?', code).toArray().map((x) => x.id);
    const parts = await this.env.BOARD.get(this.env.BOARD.idFromName(code)).vaultCopy(known);
    if (!parts) return; // deleted: its copies stay as they are
    if (parts.more) this.mark(code); // images left for the next run
    const have = new Set(known);
    const img = parts.img.filter((x) => x.data || have.has(x.id));
    const body = JSON.stringify({ rows: parts.rows, trash: parts.trash });
    const ids = JSON.stringify(img.map((x) => x.id));
    const hash = await sha256(body + ids);
    const last = this.sql.exec('SELECT hash FROM copies WHERE code = ? ORDER BY ts DESC LIMIT 1', code).toArray()[0];
    if (last?.hash === hash) return; // nothing changed but the chat, or a change undone
    const data = await gzip(body);
    this.ctx.storage.transactionSync(() => {
      for (const x of img) if (x.data) this.sql.exec('INSERT OR IGNORE INTO img VALUES (?, ?, ?, ?, ?)', code, x.id, x.type, x.ts, x.data);
      this.sql.exec('INSERT OR REPLACE INTO copies VALUES (?, ?, ?, ?, ?)', code, now, hash, ids, data);
      const times = this.sql.exec('SELECT ts FROM copies WHERE code = ? ORDER BY ts DESC', code).toArray().map((x) => x.ts);
      for (const ts of expiredCopies(times, now)) this.sql.exec('DELETE FROM copies WHERE code = ? AND ts = ?', code, ts);
      this.sql.exec('DELETE FROM img WHERE code = ? AND id NOT IN (SELECT j.value FROM copies, json_each(copies.img) AS j WHERE copies.code = ?)', code, code);
    });
  }

  /** A board's copies, newest first, and how many images they share. */
  list(code) {
    return {
      copies: this.sql.exec('SELECT ts FROM copies WHERE code = ? ORDER BY ts DESC', code).toArray().map((x) => x.ts),
      images: this.sql.exec('SELECT count(*) AS n FROM img WHERE code = ?', code).one().n,
    };
  }

  /**
   * Puts a copy back through the board's own backup route (PUT /backup), so it is checked and
   * restored exactly like a backup file: the chat stays. Returns the HTTP status.
   */
  async restore(code, ts) {
    const copy = this.sql.exec('SELECT img, data FROM copies WHERE code = ? AND ts = ?', code, ts).toArray()[0];
    if (!copy) return 404;
    const { rows, trash } = JSON.parse(await gunzip(copy.data));
    const img = this.sql
      .exec('SELECT id, type, data, ts FROM img WHERE code = ? AND id IN (SELECT value FROM json_each(?))', code, copy.img)
      .toArray()
      .map((x) => ({ ...x, data: toBase64(x.data) }));
    const body = JSON.stringify({ format: 'tralalero-backup', version: 1, board: code, ts, rows, img, trash });
    const res = await this.env.BOARD.get(this.env.BOARD.idFromName(code)).fetch(`https://vault/api/boards/${code}/backup`, { method: 'PUT', body });
    return res.status;
  }
}
