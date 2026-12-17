// Application state and the live connection to the board.
// Everything the UI shows comes from `S`; anything that changes it ends in notify().
import { createReplica } from './replica.js';
import { toBatches } from './ops.js';
import { uid, byPos, wallpaperOf, incomingMessages, authorName } from './lib.js';

// ─── Per-device storage ──────────────────────────────────────────────────────

export const local = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem('tralalero:' + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('tralalero:' + key, JSON.stringify(value));
    } catch {}
  },
};

/** Identifies this browser, so anonymous people still recognise their own chat messages. */
export const clientId = local.get('client') || uid();
local.set('client', clientId);

// ─── State ───────────────────────────────────────────────────────────────────

const boardUi = () => ({
  query: '',
  fMembers: new Set(),
  fLabels: new Set(),
  selecting: false,
  selected: new Set(),
  composing: null, // id of the list whose "add a card" form is open
  dialogs: [], // stack of { name, key, ...props }; the last one is on top
  menu: null, // { anchor, render, align }
  panel: null, // 'chat' | 'activity'
  panelClosing: false,
  live: new Set(), // cards someone else just changed, highlighted for a moment
  presence: [], // [{ who, card }] for everyone connected, this browser included
  view: 'cards', // 'cards' | 'canvas' (the whiteboard)
});

export const S = {
  boardId: null, // the board's code, or in the client view its view token
  readOnly: false, // the client view (« Vue client »): a read-only link, see apiBase()
  status: 'idle', // idle · loading · retrying · online · offline
  board: null, // derived view of the rows, see derive()
  pending: 0, // batches not yet acknowledged by the server
  me: undefined, // undefined: never asked · null: anonymous · string: member id
  collapsed: new Set(),
  chatRead: '',
  toasts: [],
  notice: '', // message shown on the landing page (e.g. "board not found")
  theme: local.get('theme', 'auto'),
  wallpaper: local.get('wallpaper', 'none') === 'none' ? window.DEFAULT_WALLPAPER : local.get('wallpaper'),
  ...boardUi(),
};

const listeners = new Set();
let scheduled = false;
let paused = false;

export const subscribe = (fn) => listeners.add(fn);

export function notify() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    announce();
    if (paused) return;
    listeners.forEach((fn) => fn());
  });
}

export function set(patch) {
  Object.assign(S, patch);
  notify();
}

/** Holds rendering while something else owns the DOM (a drag in progress). */
export function pauseRender(value) {
  paused = value;
  if (!value) notify();
}

// ─── Toasts, dialogs, menus ──────────────────────────────────────────────────

/** How long things take to animate out before they are removed (matches app.css). */
const EXIT_MS = 170;

/** What the next paint should skip or add. Set by drag and drop, read by main.js. */
export const motion = { skip: false, glide: null };

export function toast(text, { kind = 'ok', action } = {}) {
  const item = { id: uid(), text, kind, action, at: Date.now() };
  set({ toasts: [...S.toasts.slice(-2), item] });
  setTimeout(() => dismissToast(item.id), action ? 7000 : 3500);
}

export function dismissToast(id) {
  if (!S.toasts.some((t) => t.id === id && !t.leaving)) return;
  set({ toasts: S.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) });
  setTimeout(() => set({ toasts: S.toasts.filter((t) => t.id !== id) }), EXIT_MS);
}

export const openDialog = (name, props = {}) =>
  set({ dialogs: [...S.dialogs, { name, key: uid(), ...props }], menu: null });

/** Closes the dialog with the given key, or the topmost one, once it has animated out. */
export function closeDialog(key) {
  const open = S.dialogs.filter((d) => !d.closing);
  const target = typeof key === 'string' ? open.find((d) => d.key === key) : open.at(-1);
  if (!target) return;
  set({ dialogs: S.dialogs.map((d) => (d === target ? { ...d, closing: true } : d)), menu: null });
  setTimeout(() => set({ dialogs: S.dialogs.filter((d) => d.key !== target.key) }), EXIT_MS);
}

export function closePanel() {
  if (!S.panel || S.panelClosing) return;
  set({ panelClosing: true });
  setTimeout(() => set({ panel: null, panelClosing: false }), EXIT_MS);
}

/** Opens a floating menu under `anchor`; calling it again for the same anchor closes it. */
export const openMenu = (anchor, render, align = 'start') =>
  set({ menu: S.menu?.anchor === anchor ? null : { anchor, render, align } });

export const closeMenu = () => S.menu && set({ menu: null });

// ─── Per-device preferences ──────────────────────────────────────────────────

export function setAppearance(key, value) {
  local.set(key, value);
  set({ [key]: value });
  window.applyAppearance();
}

export function setMe(id) {
  local.set('me:' + S.boardId, id);
  set({ me: id });
}

export function toggleCollapsed(listId) {
  const collapsed = new Set(S.collapsed);
  if (!collapsed.delete(listId)) collapsed.add(listId);
  local.set('collapsed:' + S.boardId, [...collapsed]);
  set({ collapsed });
}

/** Marks the chat read on this device, but only while someone can see it. */
export function markChatRead() {
  if (document.hidden) return;
  const last = S.board?.chat.at(-1)?.id || '';
  if (last === S.chatRead) return;
  local.set('chatRead:' + S.boardId, last);
  set({ chatRead: last });
}

export const recentBoards = () => local.get('recent', []);
export const forgetBoard = (id) => local.set('recent', recentBoards().filter((r) => r.id !== id));

let remembered = '';
function rememberBoard() {
  if (S.readOnly) return; // the client view is no board of the viewer's
  const signature = `${S.boardId} ${S.board.title}`;
  if (signature === remembered) return;
  remembered = signature;
  const others = recentBoards().filter((r) => r.id !== S.boardId);
  local.set('recent', [{ id: S.boardId, title: S.board.title, at: Date.now() }, ...others].slice(0, 8));
}

// ─── Filters ─────────────────────────────────────────────────────────────────

const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export const filtering = () => Boolean(S.query.trim() || S.fMembers.size || S.fLabels.size);

const searchable = new WeakMap(); // card -> its folded text (a card object is replaced when edited)
let folded = ['', ''];

export function cardMatches(card) {
  if (folded[0] !== S.query) folded = [S.query, fold(S.query.trim())];
  if (folded[1]) {
    let text = searchable.get(card);
    if (text === undefined) searchable.set(card, (text = fold(`${card.title}\n${card.desc || ''}`)));
    if (!text.includes(folded[1])) return false;
  }
  if (S.fMembers.size && ![...S.fMembers].some((id) => card.members?.[id])) return false;
  if (S.fLabels.size && ![...S.fLabels].some((id) => card.labels?.[id])) return false;
  return true;
}

// ─── Derived board ───────────────────────────────────────────────────────────

const replica = createReplica();

// Rows are replaced, never mutated, so an item built from a row stays valid (and
// keeps its identity) for as long as that row object does.
const items = new WeakMap();
function item(id, row) {
  let value = items.get(row);
  if (!value) items.set(row, (value = { id, ...row }));
  return value;
}

const byId = (a, b) => (a.id < b.id ? -1 : 1);

function derive() {
  const board = {
    title: '',
    bg: null,
    lists: [],
    cards: new Map(),
    labels: [],
    members: [],
    chat: [], // oldest first
    acts: [], // newest first
    shapes: [], // the whiteboard, bottom to top
    shapeById: new Map(),
    labelById: new Map(),
    memberById: new Map(),
  };
  const lists = new Map();
  for (const [key, row] of replica.view) {
    const cut = key.indexOf(':');
    const type = cut < 0 ? key : key.slice(0, cut);
    const id = key.slice(cut + 1);
    if (type === 'meta') (board.title = String(row.title || '')), (board.bg = wallpaperOf(row.bg) || null);
    else if (type === 'list') lists.set(id, { id, ...row, cards: [] });
    else if (type === 'card') board.cards.set(id, item(id, row));
    else if (type === 'label') board.labels.push(item(id, row));
    else if (type === 'member') board.members.push(item(id, row));
    else if (type === 'chat') board.chat.push(item(id, row));
    else if (type === 'act') board.acts.push(item(id, row));
    else if (type === 'shape') board.shapes.push(item(id, row));
  }
  for (const card of board.cards.values()) lists.get(card.list)?.cards.push(card);
  board.lists = [...lists.values()].sort(byPos);
  board.lists.forEach((list) => list.cards.sort(byPos));
  board.labels.sort(byPos).forEach((label) => board.labelById.set(label.id, label));
  board.members.sort(byPos).forEach((member) => board.memberById.set(member.id, member));
  board.shapes.sort(byPos).forEach((shape) => board.shapeById.set(shape.id, shape));
  board.chat.sort(byId);
  board.acts.sort(byId).reverse();

  // Filters and selections must never point at something that no longer exists.
  for (const id of S.fLabels) if (!board.labelById.has(id)) S.fLabels.delete(id);
  for (const id of S.fMembers) if (!board.memberById.has(id)) S.fMembers.delete(id);
  for (const id of S.selected) if (!board.cards.has(id)) S.selected.delete(id);

  S.board = board;
  S.pending = replica.pending.length;
  // The background belongs to the board; the device keeps the last one so the next visit paints it at once.
  const bg = board.bg || window.DEFAULT_WALLPAPER;
  if (synced && bg !== S.wallpaper) {
    local.set('wallpaper', bg);
    S.wallpaper = bg;
    window.applyAppearance();
  }
  rememberBoard();
  notify();
}

// ─── Connection ──────────────────────────────────────────────────────────────

let socket = null;
let synced = false; // the snapshot has arrived on the current socket
let retries = 0;
let retryTimer = 0;
let lastSeen = 0;

/** Where this board's routes are: its code's, or in the client view its token's (which only reads). */
export const apiBase = () => (S.readOnly ? `/api/views/${S.boardId}` : `/api/boards/${S.boardId}`);

/** Applies a change locally right away and sends it; it is resent after a reconnection if needed. */
export function commit(ops) {
  if (!S.board || !ops.length || S.readOnly) return;
  for (const part of toBatches(ops)) {
    const batch = { t: 'ops', id: uid(), ops: part };
    replica.push(batch);
    if (synced && socket.readyState === 1) socket.send(JSON.stringify(batch));
  }
  derive();
}

/** Opens board `id` (a code), or with `readOnly` the client view of view token `id`. */
export function openBoard(id, readOnly = false) {
  closeBoard();
  set({
    boardId: id,
    readOnly,
    status: 'loading',
    notice: '',
    me: local.get('me:' + id),
    collapsed: new Set(local.get('collapsed:' + id, [])),
    chatRead: local.get('chatRead:' + id, ''),
  });
  connect();
}

export function closeBoard() {
  drop();
  clearTimeout(retryTimer);
  replica.clear();
  remembered = '';
  // An "Annuler" button would undo on whichever board is open by the time it is clicked.
  set({ boardId: null, readOnly: false, board: null, status: 'idle', pending: 0, toasts: S.toasts.filter((t) => !t.action), ...boardUi() });
}

/** Back to the landing page, e.g. when the board turns out not to exist. */
export function leaveBoard(notice = '') {
  closeBoard();
  set({ notice });
  history.replaceState(null, '', location.pathname + location.search);
}

function drop() {
  if (!socket) return;
  socket.onclose = socket.onmessage = null;
  try {
    socket.close();
  } catch {}
  socket = null;
  synced = false;
  sentHere = '';
}

function retryLater() {
  if (!S.boardId) return;
  set({ status: S.board ? 'offline' : 'retrying' });
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, Math.min(15000, 600 * 2 ** retries++) + Math.random() * 400);
}

function connect() {
  const id = S.boardId;
  if (!id || socket) return;
  // Straight to the socket: for a board that does not exist the server answers 'missing'.
  const ws = (socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}${apiBase()}/ws`));
  lastSeen = Date.now();
  ws.onmessage = (event) => {
    lastSeen = Date.now();
    if (event.data !== 'pong') receive(JSON.parse(event.data));
  };
  ws.onclose = () => {
    socket = null;
    synced = false;
    sentHere = '';
    retryLater();
  };
}

/** Tells the server who this browser is and which card it has open, whenever that changes. */
let sentHere = '';
function announce() {
  if (!socket || !synced || S.readOnly) return;
  const card = S.dialogs.findLast((d) => d.name === 'card' && !d.closing)?.id ?? null;
  const here = JSON.stringify({ t: 'here', who: S.me ?? null, card });
  if (here === sentHere) return;
  sentHere = here;
  socket.send(here);
}

function receive(msg) {
  if (msg.t === 'presence') return set({ presence: msg.people });
  if (msg.t === 'snap') {
    for (const batch of replica.reset(msg.rows)) socket.send(JSON.stringify(batch));
    synced = true;
    retries = 0;
    S.status = 'online';
    if (S.me === undefined && !S.dialogs.length && !S.readOnly) openDialog('identity'); // first visit to this board
    sentHere = '';
    notify(); // announces this browser
  } else if (msg.t === 'ops' || msg.t === 'err') {
    const mine = replica.receive(msg);
    if (msg.t === 'err' && mine) toast("Une modification n'a pas pu être enregistrée.", { kind: 'error' });
    if (msg.t === 'ops' && !mine) markLive(msg.ops), setTimeout(() => alertFor(msg.ops)); // once derive() has run
  } else if (msg.t === 'missing' && S.readOnly) {
    return leaveBoard('Ce lien de vue client n’est plus actif.');
  } else if (msg.t === 'missing') {
    forgetBoard(S.boardId);
    return leaveBoard("Ce tableau n'existe pas ou a été supprimé.");
  } else if (msg.t === 'deleted') {
    forgetBoard(S.boardId);
    return leaveBoard('Ce tableau a été supprimé.');
  }
  derive();
}

// ─── Notifications ───────────────────────────────────────────────────────────
// Per device: off by default, '' | 'mentions' | 'all'. System notifications only while the tab is
// hidden; they are made by this browser from what it already received, so nothing leaves it.

export const notifyMode = () => (typeof Notification !== 'undefined' && Notification.permission === 'granted' ? local.get('notify', '') : '');

/** Turns notifications on (asking the browser, so only from a click) or off. */
export async function setNotify(mode) {
  if (mode && Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') {
    return toast('Notifications refusées par le navigateur.', { kind: 'error' });
  }
  local.set('notify', mode);
  notify();
}

/** Opens what a message is about: the chat, or the card it was written on. */
const openMessage = (card) => (card ? S.board?.cards.has(card) && openDialog('card', { id: card }) : set({ panel: 'chat', panelClosing: false }));

function alertFor(ops) {
  if (!S.board || S.readOnly) return;
  const mode = notifyMode();
  for (const { row, card } of incomingMessages(ops, S.me, clientId)) {
    const forMe = Boolean(S.me && row.mentions?.[S.me]);
    const who = authorName(row, S.board.memberById.get(row.by));
    const where = card && S.board.cards.get(card)?.title;
    if (!document.hidden) {
      // The chat badge already shows the rest; a mention on a card would go unseen.
      if (forMe && card) toast(`${who} vous a mentionné sur « ${where} »`, { action: { label: 'Ouvrir', run: () => openMessage(card) } });
      continue;
    }
    if (!(forMe || (mode === 'all' && !card)) || !mode) continue;
    const note = new Notification(card ? `${who} sur « ${where} »` : `${who} · ${S.board.title || 'Tralalero'}`, {
      body: row.text.slice(0, 200),
      tag: 'tralalero:' + S.boardId + (card ? ':' + card : ':chat'),
      icon: '/icon-192.png',
    });
    note.onclick = () => (focus(), note.close(), openMessage(card));
  }
}

/** Highlights the cards in someone else's batch until the CSS animation has played out. */
function markLive(ops) {
  const ids = ops.filter((op) => op.k.startsWith('card:') && !op.d).map((op) => op.k.slice(5));
  if (!ids.length) return;
  const live = S.live;
  ids.forEach((id) => live.add(id));
  setTimeout(() => {
    ids.forEach((id) => live.delete(id));
    notify();
  }, 4000);
}

// Browsers do not report a silently dead connection (sleep, network switch), so check for one.
function probe() {
  if (!socket) return;
  if (socket.readyState === 1) {
    const seen = lastSeen;
    socket.send('ping');
    setTimeout(() => socket && lastSeen === seen && (drop(), retryLater()), 6000);
  } else if (Date.now() - lastSeen > 10000) {
    drop();
    retryLater();
  }
}

function wake() {
  if (!S.boardId) return;
  retries = 0;
  if (socket) probe();
  else connect();
}

setInterval(probe, 25000);
addEventListener('online', wake);
document.addEventListener('visibilitychange', () => document.hidden || (wake(), S.panel === 'chat' && markChatRead()));
addEventListener('beforeunload', (event) => {
  if (S.pending) event.preventDefault(); // unsent changes would be lost
});
