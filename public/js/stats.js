// The figures behind the « Bilan » dialog. Pure functions over the board that store.derive()
// builds (lists with their cards, members, acts newest first), so they run the same in tests.
//
// Card history comes from the activity log. Moves carry `to` (the list id) since the Bilan
// exists; older entries only have their text, « a déplacé « X » vers « Y » », and are matched
// against the current list titles. Cards also keep their own moves (`card.moves`), so the server's
// cap on the activity log (newest 300) loses nothing for cards moved since then.

import { blockedOf } from './lib.js';

const HOUR = 36e5;
const DAY = 24 * HOUR;

/** Words that give a list its role, matched at the start of a word, case-insensitively. */
const ROLES = [
  ['review', /(^|[^\p{L}])(revue|review)/iu],
  ['done', /(^|[^\p{L}])(termin|fini|done|livr)/iu],
  ['doing', /(^|[^\p{L}])(cours|doing|progress)/iu],
];

/** Which lists mean "in progress", "in review" and "done". With no done-like title, the last list is done. */
export function listRoles(lists) {
  const roles = { doing: new Set(), review: new Set(), done: new Set() };
  for (const list of lists) {
    const role = ROLES.find(([, re]) => re.test(list.title || ''))?.[0];
    if (role) roles[role].add(list.id);
  }
  if (!roles.done.size && lists.length) roles.done.add(lists.at(-1).id);
  return roles;
}

const MOVED = /^a déplacé « (.*) » vers « (.*) »$/;

/**
 * Every recorded move, oldest first: { card, to, ts }. Cards keep their own moves (`card.moves`), which
 * the activity cap never drops; the activity log fills in moves made before cards had them.
 */
export function moves(acts, lists, boardCards = []) {
  const byTitle = new Map(lists.map((list) => [list.title.trim().toLowerCase(), list.id]));
  const out = [];
  for (const act of acts) {
    const to = act.to ?? (act.card && byTitle.get(MOVED.exec(act.text || '')?.[2]?.trim().toLowerCase()));
    if (!to) continue;
    const cards = act.cards ?? (act.card ? [act.card] : []);
    for (const card of cards) out.push({ card, to, ts: act.ts });
  }
  const fromLog = out.length;
  for (const card of boardCards) {
    for (const { to, ts } of Object.values(card.moves || {})) {
      // The same move is usually in both, a few milliseconds apart (card patch and log entry are stamped separately).
      const logged = out.slice(0, fromLog).some((m) => m.card === card.id && m.to === to && Math.abs(m.ts - ts) < 5000);
      if (!logged) out.push({ card: card.id, to, ts });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** The Europe/Paris calendar day of a time, as YYYY-MM-DD. */
const dayKey = (() => {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ts) => fmt.format(ts);
})();
const nextDay = (key) => new Date(Date.parse(key + 'T12:00:00Z') + DAY).toISOString().slice(0, 10);

const average = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/**
 * Everything the Bilan shows. Times are milliseconds; days are Europe/Paris dates.
 *   total, done, doing, review   card counts now
 *   cycle                        average time from first entering « En cours » to finishing (null: none yet)
 *   inReview                     average time a card spent in « Revue » before leaving it (null: none yet)
 *   days: [{ day, done, total, finished }]   cumulative done and total at the end of each day, and cards finished that day
 *   byMember: [{ member, done }]             finished cards per member, most first (a shared card counts for each)
 *   stuck: [{ card, since }]                 cards in « Revue » for more than 24 hours, longest first
 *   blocked: [{ card, since, reason }]       cards marked « Bloqué », longest first
 *   finishedAt: Map(card id → time)           when each finished card arrived in its done list, when recorded
 */
export function boardStats(board, now = Date.now()) {
  const roles = listRoles(board.lists);
  const cards = [...board.cards.values()];
  const history = new Map(cards.map((card) => [card.id, []]));
  for (const move of moves(board.acts, board.lists, cards)) history.get(move.card)?.push(move);

  const doneAt = new Map();
  const finishedAt = new Map();
  const cycles = [];
  const reviews = [];
  const stuck = [];
  for (const card of cards) {
    const steps = history.get(card.id);
    const created = card.at ?? steps[0]?.ts ?? now;
    if (roles.done.has(card.list)) {
      const arrived = steps.findLast((s) => roles.done.has(s.to));
      const finished = arrived?.ts ?? created;
      doneAt.set(card.id, finished);
      if (arrived) finishedAt.set(card.id, arrived.ts);
      const started = steps.find((s) => roles.doing.has(s.to) && s.ts <= finished);
      if (started) cycles.push(finished - started.ts);
    }
    // Time in review: each stay ends at the card's next move. A stay still going is in `stuck`.
    const stays = steps.flatMap((step, i) => (roles.review.has(step.to) && steps[i + 1] ? [steps[i + 1].ts - step.ts] : []));
    if (stays.length) reviews.push(stays.reduce((a, b) => a + b, 0));
    if (roles.review.has(card.list)) {
      const since = steps.at(-1)?.to === card.list ? steps.at(-1).ts : created;
      if (now - since > DAY) stuck.push({ card, since });
    }
  }

  const days = [];
  if (cards.length) {
    const created = cards.map((card) => card.at ?? now);
    const first = dayKey(Math.min(...created, ...doneAt.values()));
    const finishedOn = new Map();
    for (const ts of doneAt.values()) finishedOn.set(dayKey(ts), (finishedOn.get(dayKey(ts)) || 0) + 1);
    const createdOn = new Map();
    for (const ts of created) createdOn.set(dayKey(ts), (createdOn.get(dayKey(ts)) || 0) + 1);
    let done = 0;
    let total = 0;
    for (let day = first, last = dayKey(now); day <= last; day = nextDay(day)) {
      const finished = finishedOn.get(day) || 0;
      done += finished;
      total += createdOn.get(day) || 0;
      days.push({ day, done, total, finished });
    }
  }

  const byMember = board.members
    .map((member) => ({ member, done: cards.filter((card) => doneAt.has(card.id) && card.members?.[member.id]).length }))
    .sort((a, b) => b.done - a.done);

  const count = (role) => cards.filter((card) => roles[role].has(card.list)).length;
  return {
    total: cards.length,
    done: count('done'),
    doing: count('doing'),
    review: count('review'),
    cycle: average(cycles),
    inReview: average(reviews),
    days,
    byMember,
    stuck: stuck.sort((a, b) => a.since - b.since),
    blocked: cards
      .filter(blockedOf)
      .map((card) => ({ card, since: blockedOf(card).since ?? now, reason: blockedOf(card).reason || '' }))
      .sort((a, b) => a.since - b.since),
    finishedAt,
  };
}

/** A duration in words: « 45 min », « 5 h », « 2 j 4 h ». */
export function fmtDuration(ms) {
  if (ms == null) return '-';
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / 6e4))} min`;
  if (ms < DAY) return `${Math.round(ms / HOUR)} h`;
  const hours = Math.round(ms / HOUR);
  return hours % 24 ? `${Math.floor(hours / 24)} j ${hours % 24} h` : `${hours / 24} j`;
}
