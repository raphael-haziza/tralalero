// Everything a person can do to a board. Each action turns into a batch of ops
// (see ops.js) that is applied locally at once and synced by the store.
import { S, commit, toast, setMe, clientId, closeDialog } from './store.js';
import { uid, tid, initials, between, isDoneTitle, boardCode, limitActivity, blockedOf, blockActivity, findMentions, COLOR_KEYS } from './lib.js';
import { describePlan } from './import.js';

/** The current person's member id, or null when anonymous (or when their profile was deleted). */
export const myId = () => (S.me && S.board?.memberById.has(S.me) ? S.me : null);

/** An activity-log entry to append to a batch. `extra` adds fields, e.g. `to` on moves (read by stats.js). */
function log(text, cardId, extra) {
  const by = myId();
  return { k: 'act:' + tid(), v: { text, ts: Date.now(), ...(by && { by }), ...(cardId && { card: cardId }), ...extra } };
}

const lastPos = (items) => items.reduce((max, x) => Math.max(max, x.pos || 0), 0);
const rowOf = ({ id, ...row }) => row;
const quote = (text) => `« ${text} »`;

/**
 * Where `id` lands when dropped after `prevId` / before `nextId` among `siblings`.
 * Returns its new position and, when the neighbours have no room left between
 * them, the ops that respace the whole sequence.
 */
export function placement(kind, siblings, id, prevId, nextId) {
  const rest = siblings.filter((x) => x.id !== id);
  const prevIndex = rest.findIndex((x) => x.id === prevId);
  const nextIndex = rest.findIndex((x) => x.id === nextId);
  const at = prevIndex >= 0 ? prevIndex + 1 : nextIndex >= 0 ? nextIndex : rest.length;
  const prev = rest[at - 1];
  const next = rest[at];
  const pos = between(prev?.pos, next?.pos);
  if (!prev || !next || (pos > prev.pos && pos < next.pos)) return { pos, ops: [] };
  const ops = rest.map((x, i) => ({ k: `${kind}:${x.id}`, p: { pos: (i < at ? i + 1 : i + 2) * 1000 } }));
  return { pos: (at + 1) * 1000, ops };
}

// ─── Board ───────────────────────────────────────────────────────────────────

const welcomeRows = () => {
  const [todo, doing, done, urgent, card] = [uid(), uid(), uid(), uid(), uid()];
  return {
    meta: { title: 'Mon nouveau Tralalero' },
    [`list:${todo}`]: { title: 'À faire', pos: 1000 },
    [`list:${doing}`]: { title: 'En cours', pos: 2000 },
    [`list:${done}`]: { title: 'Terminé', pos: 3000 },
    [`label:${urgent}`]: { name: 'Urgent', color: 'red', pos: 1000 },
    [`label:${uid()}`]: { name: 'Dev', color: 'blue', pos: 2000 },
    [`label:${uid()}`]: { name: 'Design', color: 'emerald', pos: 3000 },
    [`card:${card}`]: {
      list: todo,
      pos: 1000,
      title: 'Salut ! 👋',
      desc: 'Clique sur **Partager** pour inviter ton équipe : tout le monde voit les changements en direct.\n\nGlisse cette carte vers **Terminé** quand tu as fait le tour.',
      labels: { [urgent]: true },
      at: Date.now(),
    },
  };
};

/** What the server's 429 means: this address sent too many requests this minute (src/worker.js). */
export const TOO_FAST = 'Trop de requêtes d’un coup. Réessayez dans une minute.';

/** Creates a board on the server and returns its code. Throws an error with the server's `status` (0: offline). */
export async function createBoard() {
  let status = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = boardCode();
    const res = await fetch(`/api/boards/${id}`, { method: 'PUT', body: JSON.stringify({ rows: welcomeRows() }) }).catch(() => null);
    status = res?.status ?? 0;
    if (status === 201) return id;
    if (status !== 409) break; // 409: code already taken, try another
  }
  throw Object.assign(new Error('create failed'), { status });
}

/** Everyone, this browser included, leaves when the server says the board is gone; here only a failure shows. */
export async function deleteBoard() {
  const res = await fetch(`/api/boards/${S.boardId}`, { method: 'DELETE' }).catch(() => null);
  if (!res?.ok) toast(res?.status === 429 ? TOO_FAST : 'Le tableau n’a pas pu être supprimé.', { kind: 'error' });
}

export const setTitle = (title) => commit([{ k: 'meta', p: { title } }]);

export const setBackground = (bg) => commit([{ k: 'meta', p: { bg } }, log('a changé le fond du tableau')]);

// ─── Lists ───────────────────────────────────────────────────────────────────

export function addList(title) {
  commit([{ k: 'list:' + uid(), v: { title, pos: lastPos(S.board.lists) + 1000 } }, log(`a ajouté la liste ${quote(title)}`)]);
}

export function renameList(list, title) {
  commit([{ k: 'list:' + list.id, p: { title } }, log(`a renommé la liste ${quote(list.title)} en ${quote(title)}`)]);
}

export const setListAccent = (list, accent) => commit([{ k: 'list:' + list.id, p: { accent: accent || null } }]);

/** Sets the list's card limit, or removes it with null. */
export const setListLimit = (list, limit) => commit([{ k: 'list:' + list.id, p: { limit: limit || null } }, log(limitActivity(list.title, limit))]);

export function deleteList(list) {
  commit([
    ...list.cards.map((card) => ({ k: 'card:' + card.id, d: 1 })),
    { k: 'list:' + list.id, d: 1 },
    log(`a supprimé la liste ${quote(list.title)}`),
  ]);
}

export function moveList(id, prevId, nextId) {
  const { pos, ops } = placement('list', S.board.lists, id, prevId, nextId);
  commit([...ops, { k: 'list:' + id, p: { pos } }]);
}

// ─── Cards ───────────────────────────────────────────────────────────────────

export function addCard(list, title) {
  const id = uid();
  commit([
    { k: 'card:' + id, v: { list: list.id, pos: lastPos(list.cards) + 1000, title, at: Date.now() } },
    log(`a créé la carte ${quote(title)}`, id),
  ]);
  return id;
}

/** Patches a card (merge-patch: null removes a field), with an optional activity entry. */
export function patchCard(card, patch, activity) {
  commit([{ k: 'card:' + card.id, p: patch }, ...(activity ? [log(activity, card.id)] : [])]);
}

/** Marks a card « Bloqué » with a reason (may be ''), or unblocks it with null. Changing the reason keeps the date. */
export function setBlocked(card, reason) {
  const was = blockedOf(card);
  if (reason === null) return was && patchCard(card, { blocked: null }, blockActivity(card.title, false));
  patchCard(card, { blocked: { reason, since: was?.since ?? Date.now() } }, was ? null : blockActivity(card.title, true));
}

/** The card-patch part of a move: its own history, which the Bilan reads (the activity log is capped). */
const movedTo = (to) => ({ moves: { [tid()]: { to, ts: Date.now() } } });

export function moveCard(id, listId, prevId, nextId) {
  const card = S.board.cards.get(id);
  const list = S.board.lists.find((l) => l.id === listId);
  if (!card || !list) return;
  const { pos, ops } = placement('card', list.cards, id, prevId, nextId);
  ops.push({ k: 'card:' + id, p: { list: listId, pos, ...(card.list !== listId && movedTo(listId)) } });
  if (card.list !== listId) {
    ops.push(log(`a déplacé ${quote(card.title)} vers ${quote(list.title)}`, id, { to: listId }));
    if (isDoneTitle(list.title)) celebrate();
  }
  commit(ops);
}

/** Moves cards to the end of a list (card dialog and bulk bar). */
export function sendCardsTo(cards, list) {
  const moving = cards.filter((card) => card.list !== list.id);
  if (!moving.length) return;
  let pos = lastPos(list.cards);
  commit([
    ...moving.map((card) => ({ k: 'card:' + card.id, p: { list: list.id, pos: (pos += 1000), ...movedTo(list.id) } })),
    moving.length === 1
      ? log(`a déplacé ${quote(moving[0].title)} vers ${quote(list.title)}`, moving[0].id, { to: list.id })
      : log(`a déplacé ${moving.length} cartes vers ${quote(list.title)}`, null, { to: list.id, cards: moving.map((card) => card.id) }),
  ]);
  if (isDoneTitle(list.title)) celebrate();
}

export function deleteCards(cards) {
  if (!cards.length) return;
  const one = cards.length === 1;
  commit([
    ...cards.map((card) => ({ k: 'card:' + card.id, d: 1 })),
    log(one ? `a supprimé la carte ${quote(cards[0].title)}` : `a supprimé ${cards.length} cartes`),
  ]);
  // A card whose list was deleted meanwhile comes back in the first list, as from the trash.
  const home = (card) => (S.board.lists.some((l) => l.id === card.list) ? card.list : S.board.lists[0]?.id);
  toast(one ? 'Carte supprimée' : `${cards.length} cartes supprimées`, {
    action: { label: 'Annuler', run: () => commit(cards.filter(home).map((card) => ({ k: 'card:' + card.id, v: { ...rowOf(card), list: home(card) } }))) },
  });
}

/** Adds a label or member to every given card, or removes it when they all have it already. */
export function toggleOnCards(cards, field, item) {
  const remove = cards.every((card) => card[field]?.[item.id]);
  const ops = cards.map((card) => ({ k: 'card:' + card.id, p: { [field]: { [item.id]: remove ? null : true } } }));
  if (cards.length === 1) {
    const what = field === 'labels' ? `l'étiquette ${quote(item.name)}` : item.name;
    const verb = field === 'labels' ? (remove ? 'a retiré' : 'a ajouté') : remove ? 'a désassigné' : 'a assigné';
    ops.push(log(`${verb} ${what}`, cards[0].id));
  }
  commit(ops);
}

export function addCheck(card, text) {
  const pos = lastPos(Object.values(card.checks || {})) + 1000;
  patchCard(card, { checks: { [uid()]: { text, done: false, pos } } }, 'a ajouté une sous-tâche');
}

export const setCheck = (card, id, patch, activity) => patchCard(card, { checks: { [id]: patch } }, activity);

export function addComment(card, text) {
  const by = myId();
  const mentions = findMentions(text, S.board.members);
  patchCard(card, { comments: { [uid()]: { text, ts: Date.now(), ...(by && { by }), ...(mentions && { mentions }) } } }, 'a ajouté un commentaire');
}

export function removeComment(card, id) {
  const comment = card.comments[id];
  patchCard(card, { comments: { [id]: null } });
  toast('Commentaire supprimé', {
    action: { label: 'Annuler', run: () => patchCard(card, { comments: { [id]: comment } }) },
  });
}

/** Shrinks an image in the browser, uploads it, and sets it as the card's cover. */
export async function uploadCover(card, file) {
  const { id } = await uploadImage(file);
  patchCard(card, { cover: { img: id, url: null, color: null } }, 'a changé la couverture');
}

/** Shrinks an image in the browser and uploads it to the board. Returns its id and size. */
export async function uploadImage(file) {
  const bitmap = await createImageBitmap(file);
  // The longest side, not just the width: a long screenshot would otherwise stay over the 1 MB limit.
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = Object.assign(document.createElement('canvas'), {
    width: Math.round(bitmap.width * scale),
    height: Math.round(bitmap.height * scale),
  });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.84));
  const res = await fetch(`/api/boards/${S.boardId}/img`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  if (!res.ok) throw new Error('upload failed');
  return { id: (await res.json()).id, w: canvas.width, h: canvas.height };
}

// ─── Labels and members ──────────────────────────────────────────────────────

/** A colour not used yet if there is one, so new labels and members stand apart. */
const nextColor = (items) => COLOR_KEYS.find((c) => !items.some((x) => x.color === c)) || COLOR_KEYS[items.length % COLOR_KEYS.length];

export function addLabel(name) {
  const { labels } = S.board;
  commit([{ k: 'label:' + uid(), v: { name, color: nextColor(labels), pos: lastPos(labels) + 1000 } }]);
}

export function addMember(name, color) {
  const { members } = S.board;
  const id = uid();
  commit([{ k: 'member:' + id, v: { name, initials: initials(name), color: color || nextColor(members), pos: lastPos(members) + 1000 } }]);
  return id;
}

export function renameMember(member, name) {
  // Keep custom initials; refresh them only if they were the automatic ones.
  const auto = member.initials === initials(member.name);
  commit([{ k: 'member:' + member.id, p: { name, ...(auto && { initials: initials(name) }) } }]);
}

export const patchEntity = (kind, id, patch) => commit([{ k: `${kind}:${id}`, p: patch }]);

/** Deletes a label or member. Cards keep the dangling id; it is simply not shown. */
export function deleteEntity(kind, entity) {
  commit([{ k: `${kind}:${entity.id}`, d: 1 }]);
  if (kind === 'member' && S.me === entity.id) setMe(null);
}

// ─── Chat ────────────────────────────────────────────────────────────────────

export function sendChat(text) {
  const by = myId();
  const mentions = findMentions(text, S.board.members);
  commit([{ k: 'chat:' + tid(), v: { text, ts: Date.now(), client: clientId, ...(by && { by }), ...(mentions && { mentions }) } }]);
}

// ─── Import ──────────────────────────────────────────────────────────────────

export function applyImport({ ops, summary }) {
  const what = describePlan(summary).join(', ');
  commit([...ops, log(`a importé : ${what}`)]);
  closeDialog();
  toast(`Import terminé : ${what}.`);
}

// ─── Delight ─────────────────────────────────────────────────────────────────

async function celebrate() {
  const { default: confetti } = await import('../vendor/confetti.js');
  confetti({
    particleCount: 120,
    spread: 70,
    origin: { y: 0.6 },
    colors: ['#4361ee', '#8b5cf6', '#22c55e', '#f97316', '#ec4899'],
    disableForReducedMotion: true,
  });
}
