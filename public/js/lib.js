// Small pure helpers shared across the app.

/** Colour names for labels and avatars. The matching CSS classes are `.c-<name>`. */
export const COLORS = {
  red: 'Rouge', orange: 'Orange', amber: 'Ambre', yellow: 'Jaune', lime: 'Citron', green: 'Vert',
  emerald: 'Émeraude', teal: 'Sarcelle', cyan: 'Cyan', sky: 'Ciel', blue: 'Bleu', indigo: 'Indigo',
  violet: 'Violet', pink: 'Rose', rose: 'Framboise', slate: 'Gris',
};
export const COLOR_KEYS = Object.keys(COLORS);

/** Hex colours offered for list accents and card covers, by colour name (see COLORS). */
const ACCENT_HEX = { red: '#ef4444', orange: '#f97316', yellow: '#eab308', green: '#22c55e', teal: '#14b8a6', blue: '#3b82f6', violet: '#8b5cf6', pink: '#ec4899', slate: '#64748b' };
export const ACCENTS = Object.values(ACCENT_HEX);
/** « Rouge » for '#ef4444': what a screen reader says for a swatch. */
export const accentLabel = (hex) => COLORS[Object.keys(ACCENT_HEX).find((name) => ACCENT_HEX[name] === hex)] || hex;
/** Board backgrounds by name: bundled photos are 'p:<file>' (public/wallpapers), the first is the default.
 * theme.js keeps its own copy of the default, as it runs before modules load. */
export const WALLPAPERS = {
  prisme: 'p:prisme',
  cimes: 'p:cimes',
  rivage: 'p:rivage',
  ecume: 'p:ecume',
  brume: 'p:brume',
  nuit: 'p:nuit',
};
/** Prisme came from Unsplash before it was bundled: boards that picked it then still store this address. */
const OLD_PRISME = 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=2400&q=75&auto=format&fit=crop';
/** A board's background as stored, read as it is meant today. */
export const wallpaperOf = (bg) => (bg === OLD_PRISME ? WALLPAPERS.prisme : bg);
export const isHex = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export const isHttpUrl = (value) => typeof value === 'string' && /^https?:\/\/\S+$/i.test(value);
/** For images: the Content-Security-Policy (public/_headers) only lets https ones load. */
export const isHttpsUrl = (value) => isHttpUrl(value) && /^https:/i.test(value);

const random = (alphabet, length) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => alphabet[byte % alphabet.length]).join('');

export const uid = () => random('abcdefghijklmnopqrstuvwxyz0123456789', 10);
/** An id that sorts by creation time (chat, activity, comments). */
export const tid = () => Date.now().toString(36).padStart(9, '0') + random('abcdefghijklmnopqrstuvwxyz0123456789', 4);
/** A board code: 6 characters people can read out loud. */
export const boardCode = () => random('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 6);
export const BOARD_CODE = /^[A-Z0-9]{6}$/;

/** Who wrote a chat message, comment or activity entry: « Marie », or « Claude (Marie) » for her assistant. */
export const authorName = (row, member) => (row.ai ? `${row.ai} (${member?.name || 'anonyme'})` : member?.name || 'Anonyme');

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = [...parts[0]][0];
  const last = parts.length > 1 ? [...parts[parts.length - 1]][0] : '';
  return (first + last).toUpperCase();
}

/** Position for an item placed between two neighbours; either side may be missing. */
export function between(prev, next) {
  if (prev == null && next == null) return 1000;
  if (prev == null) return next - 1000;
  if (next == null) return prev + 1000;
  return (prev + next) / 2;
}

export const byPos = (a, b) => (a.pos || 0) - (b.pos || 0) || (a.id < b.id ? -1 : 1);

/** True for list titles that mean "finished" (triggers confetti and calms overdue dates). */
export const isDoneTitle = (title) =>
  /(^|[^\p{L}])(fait|faits|done|termin[ée]e?s?|finie?s?|compl[ée]t[ée]e?s?|completed|finished|achev[ée]e?s?)(?![\p{L}])/iu.test(title || '');

const dayTime = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
const valid = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
export const fmtDateTime = (value) => (valid(value) ? dayTime.format(valid(value)) : '');
export const fmtDay = (value) => (valid(value) ? day.format(valid(value)) : '');

/** Normalises any parseable date to the `YYYY-MM-DDTHH:MM` local form used by datetime-local inputs. */
export function toLocalInput(value) {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T09:00`;
  const date = valid(value);
  if (!date) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const cls = (...names) => names.filter(Boolean).join(' ');

/** "1 carte", "3 cartes". */
export const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

/** The number of a GitLab merge request from its address (`…/merge_requests/12` → '12'), or ''. */
export const mrNumber = (url) => /\/merge_requests\/(\d+)/.exec(url || '')?.[1] || '';

/** A file name for a download: `bilan-Projet-2026-12-16.png`. The date is the Paris calendar day. */
export function fileName(prefix, title, ext, now = Date.now()) {
  const stem = String(title || 'tralalero').replace(/[\\/:*?"<>|\s]+/g, ' ').trim() || 'tralalero';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(now);
  return `${prefix ? prefix + '-' : ''}${stem}-${date}.${ext}`;
}

const copyDay = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const dayStart = (value) => new Date(value).setHours(0, 0, 0, 0);
/** When an automatic copy was taken: « aujourd’hui 14 h », « hier 18 h 30 », then « lun. 4 janv. » (one a day). */
export function fmtCopy(ts, now = Date.now()) {
  const date = new Date(ts);
  const time = `${date.getHours()} h${date.getMinutes() ? ' ' + String(date.getMinutes()).padStart(2, '0') : ''}`;
  const daysAgo = Math.round((dayStart(now) - dayStart(ts)) / 864e5); // rounded: a DST day is 23 or 25 hours
  return daysAgo === 0 ? `aujourd’hui ${time}` : daysAgo === 1 ? `hier ${time}` : copyDay.format(date);
}

/** A list's work-in-progress limit (the most cards it should hold), or null when it has none. */
export const listLimit = (list) => (Number.isInteger(list?.limit) && list.limit > 0 ? list.limit : null);

/** The activity entry for setting or removing a list's limit, the same from the app and from assistants. */
export const limitActivity = (title, limit) =>
  limit ? `a limité la liste « ${title} » à ${plural(limit, 'carte', 'cartes')}` : `a retiré la limite de la liste « ${title} »`;

/** A card's « Bloqué » status ({ reason, since }), or null when it is not blocked. */
export const blockedOf = (card) => (card?.blocked && typeof card.blocked === 'object' ? card.blocked : null);

/** The activity entry for blocking or unblocking a card, the same from the app and from assistants. */
export const blockActivity = (title, blocked) => (blocked ? `a marqué « ${title} » comme bloquée` : `a débloqué « ${title} »`);

// ─── Mentions ────────────────────────────────────────────────────────────────
// « @Inès » in a chat message or a comment. The text keeps the name as typed; the row also gets
// mentions: { [memberId]: true }, which is what counts (a member's mention is also for their AI).

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where members are mentioned in `text`: [{ start, end, member }], in order. Longer names win ("@Marie Curie" over "@Marie"). */
export function mentionSpans(text, members) {
  const spans = [];
  const taken = (i, j) => spans.some((s) => i < s.end && j > s.start);
  for (const member of [...members].filter((m) => m?.name).sort((a, b) => b.name.length - a.name.length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])@${escapeRe(member.name)}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const m of String(text).matchAll(re)) {
      if (!taken(m.index, m.index + m[0].length)) spans.push({ start: m.index, end: m.index + m[0].length, member });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** The `mentions` field for a new message or comment, or undefined when it names nobody. */
export function findMentions(text, members) {
  const ids = Object.fromEntries(mentionSpans(text, members).map((s) => [s.member.id, true]));
  return Object.keys(ids).length ? ids : undefined;
}

/** `text` cut into strings and { member } parts, for the members the row really mentions. */
export function mentionParts(text, mentions, members) {
  const spans = mentionSpans(text, members.filter((m) => mentions?.[m.id]));
  const parts = [];
  let at = 0;
  for (const s of spans) {
    if (s.start > at) parts.push(text.slice(at, s.start));
    parts.push({ member: s.member, text: text.slice(s.start, s.end) });
    at = s.end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Unread chat for this device: messages after `readId` not sent from here, and how many of them mention `me`. */
export function unreadChat(chat, readId, me, client) {
  const fresh = chat.filter((m) => m.id > readId && m.client !== client);
  return { count: fresh.length, mentions: me ? fresh.filter((m) => m.mentions?.[me]).length : 0 };
}

/** The members whose names start with what follows the « @ » just before the caret, or null when no « @ » is being typed. */
export function mentionQuery(before, members) {
  const m = /(?:^|[\s(])@([^\s@][^@\n]{0,30})?$/u.exec(before);
  if (!m) return null;
  const query = (m[1] || '').toLocaleLowerCase('fr');
  const found = members.filter((member) => member.name.toLocaleLowerCase('fr').startsWith(query) || member.name.toLocaleLowerCase('fr').split(/\s+/).some((w) => w.startsWith(query)));
  return found.length ? { at: before.length - query.length - 1, members: found.slice(0, 6) } : null;
}

/**
 * The messages a batch from someone else brings: new chat rows (not from this device) and new
 * comments (not mine), as [{ row, card? }]: `card` is the card id of a comment.
 */
export function incomingMessages(ops, me, client) {
  const out = [];
  for (const op of ops) {
    if (op.d) continue;
    if (op.k.startsWith('chat:') && op.v && op.v.client !== client) out.push({ row: op.v });
    const comments = op.k.startsWith('card:') && (op.v || op.p)?.comments;
    if (!isPlainObject(comments)) continue;
    for (const comment of Object.values(comments)) {
      if (isPlainObject(comment) && typeof comment.text === 'string' && (!me || comment.by !== me || comment.ai)) out.push({ row: comment, card: op.k.slice(5) });
    }
  }
  return out;
}
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
