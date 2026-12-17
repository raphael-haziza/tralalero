// JSON import and export, and the Markdown export. Pure functions: they read a board and
// return data, so they run the same in the browser and in tests.
//
// Accepted input (all names are matched case-insensitively against the board):
//   [ card, ... ]                                   flat list, each card names its `list`
//   { columns: [{ title, accentColor, cards }] }    grouped by list
//   { remove: { cards, lists|columns, labels, members }, cards|columns }
//   { labels: [{ name, color }], members: [{ name, color, initials }], ... }   as written by exportBoard
//
// Card fields (with accepted aliases):
//   content|title|text · list|column|status · description|desc · dueDate|date|deadline
//   labels|tags · members|users · coverColor|color|cardColor · coverImage|image|thumbnail|imageUrl
//   listAccentColor|columnColor · checklists|checklist [{ text, done }] · comments [{ text, author, ts }]
//   mergeRequest|merge_request (an http(s) address) · blocked ({ reason, since }, or just the reason)
import { isPlain } from './ops.js';
import { uid, initials, isHex, isHttpUrl, isHttpsUrl, toLocalInput, byPos, plural, authorName, mrNumber, blockedOf, COLOR_KEYS } from './lib.js';
import { boardStats } from './stats.js';

const NAMED_COLORS = {
  red: '#ef4444', rouge: '#ef4444', orange: '#f97316', yellow: '#eab308', jaune: '#eab308',
  lime: '#84cc16', citron: '#84cc16', green: '#22c55e', vert: '#22c55e', emerald: '#10b981',
  emeraude: '#10b981', teal: '#14b8a6', sarcelle: '#14b8a6', cyan: '#06b6d4', blue: '#3b82f6',
  bleu: '#3b82f6', indigo: '#6366f1', purple: '#8b5cf6', violet: '#8b5cf6', pink: '#ec4899',
  rose: '#ec4899', gray: '#64748b', grey: '#64748b', gris: '#64748b', black: '#0f172a', noir: '#0f172a',
};

const many = (value) => (value == null ? [] : [].concat(value));
const lower = (value) => String(value).trim().toLowerCase();
/** First candidate that is a non-empty string or a number, as a trimmed string. */
const text = (...candidates) => {
  for (const c of candidates) {
    if ((typeof c === 'string' && c.trim()) || typeof c === 'number') return String(c).trim();
  }
  return '';
};
const toHex = (value) => {
  const name = lower(value ?? '');
  return NAMED_COLORS[name] || (isHex(name) ? name : null);
};
const lastPos = (items) => items.reduce((max, x) => Math.max(max, x.pos || 0), 0);

/**
 * Turns imported JSON into the ops that apply it to `board`, plus counts for the preview.
 * Changes nothing itself. Throws when the input is not one of the accepted shapes.
 */
export function planImport(data, board) {
  const root = Array.isArray(data) ? { cards: data } : data;
  if (!isPlain(root)) throw new Error('unsupported shape');
  const ops = [];
  const summary = { cards: 0, lists: 0, labels: 0, members: 0, removed: 0 };

  // Removals first, so a name can be removed and re-created in the same import.
  const remove = isPlain(root.remove) ? root.remove : {};
  const doomed = (names) => new Set(many(names).map(lower));
  const goneLists = doomed(remove.columns ?? remove.lists);
  const goneCards = doomed(remove.cards);
  const goneLabels = doomed(remove.labels);
  const goneMembers = doomed(remove.members);
  const drop = (key) => {
    ops.push({ k: key, d: 1 });
    summary.removed++;
  };

  const lists = [];
  for (const list of board.lists) {
    const whole = goneLists.has(lower(list.title));
    for (const card of list.cards) {
      if (whole || goneCards.has(lower(card.title))) drop('card:' + card.id);
    }
    if (whole) drop('list:' + list.id);
    else lists.push({ ...list, cards: list.cards.filter((card) => !goneCards.has(lower(card.title))) });
  }

  // Labels and members are found by name, and created the first time a new name shows up.
  const registry = (kind, existing, gone, make) => {
    const ids = new Map();
    for (const entry of existing) {
      if (gone.has(lower(entry.name))) drop(`${kind}:${entry.id}`);
      else ids.set(lower(entry.name), entry.id);
    }
    let pos = lastPos(existing);
    return (raw) => {
      const name = text(raw?.name, raw);
      if (!name) return null;
      if (!ids.has(lower(name))) {
        const id = uid();
        const color = COLOR_KEYS.includes(raw?.color) ? raw.color : COLOR_KEYS[(ids.size * 5 + 10) % COLOR_KEYS.length];
        ids.set(lower(name), id);
        ops.push({ k: `${kind}:${id}`, v: { name, color, pos: (pos += 1000), ...make(name, raw) } });
        summary[kind + 's']++;
      }
      return ids.get(lower(name));
    };
  };
  const label = registry('label', board.labels, goneLabels, () => ({}));
  const member = registry('member', board.members, goneMembers, (name, raw) => ({
    initials: text(raw?.initials).slice(0, 2).toUpperCase() || initials(name),
  }));
  many(root.labels).forEach((entry) => isPlain(entry) && label(entry));
  many(root.members).forEach((entry) => isPlain(entry) && member(entry));
  const idSet = (values, resolve) => {
    const ids = many(values).map(resolve).filter(Boolean);
    return ids.length ? Object.fromEntries(ids.map((id) => [id, true])) : null;
  };

  // Group the incoming cards by target list, keeping the order they came in.
  const groups = new Map();
  const group = (title, accent) => {
    const key = lower(title);
    if (!groups.has(key)) groups.set(key, { title, cards: [] });
    if (toHex(accent)) groups.get(key).accent = toHex(accent);
    return groups.get(key);
  };
  for (const column of many(root.columns)) {
    if (!isPlain(column)) continue;
    const target = group(text(column.title, column.name) || 'Importations', column.accentColor ?? column.color ?? column.accent);
    target.cards.push(...many(column.cards));
  }
  const fallback = lists[0]?.title || 'Importations';
  for (const card of many(root.cards)) {
    if (!isPlain(card)) continue;
    group(text(card.list, card.column, card.status) || fallback, card.listAccentColor ?? card.columnColor).cards.push(card);
  }

  let listPos = lastPos(lists);
  for (const { title, accent, cards } of groups.values()) {
    const existing = lists.find((list) => lower(list.title) === lower(title));
    const listId = existing?.id ?? uid();
    if (!existing) {
      ops.push({ k: 'list:' + listId, v: { title, pos: (listPos += 1000), ...(accent && { accent }) } });
      summary.lists++;
    } else if (accent) {
      ops.push({ k: 'list:' + listId, p: { accent } });
    }

    let pos = lastPos(existing?.cards ?? []);
    for (const raw of cards) {
      const cardTitle = isPlain(raw) && text(raw.content, raw.title, raw.text);
      if (!cardTitle) continue;
      const row = { list: listId, pos: (pos += 1000), title: cardTitle, at: Date.now() };

      const desc = text(raw.description, raw.desc);
      if (desc) row.desc = desc;
      const due = toLocalInput(text(raw.dueDate, raw.date, raw.deadline));
      if (due) row.due = due;

      const image = text(raw.coverImage, raw.image, raw.thumbnail, raw.imageUrl);
      const color = toHex(raw.coverColor ?? raw.color ?? raw.cardColor);
      if (isHttpsUrl(image)) row.cover = { url: image };
      else if (color) row.cover = { color };

      const mr = text(raw.mergeRequest, raw.merge_request);
      if (isHttpUrl(mr)) row.mr = mr;

      if (raw.blocked != null && raw.blocked !== false) {
        const reason = isPlain(raw.blocked) ? raw.blocked.reason : raw.blocked;
        row.blocked = { reason: typeof reason === 'string' ? reason.trim().slice(0, 200) : '', since: Number(raw.blocked.since) || Date.now() };
      }

      const labels = idSet(raw.labels ?? raw.tags, label);
      if (labels) row.labels = labels;
      const members = idSet(raw.members ?? raw.users, member);
      if (members) row.members = members;

      const checks = {};
      many(raw.checklists ?? raw.checklist).forEach((entry, index) => {
        const caption = text(entry?.text, entry?.name, entry?.title, entry);
        if (caption) checks[uid()] = { text: caption, done: Boolean(entry?.done || entry?.completed || entry?.checked), pos: (index + 1) * 1000 };
      });
      if (Object.keys(checks).length) row.checks = checks;

      const comments = {};
      many(raw.comments).forEach((entry, index) => {
        const body = text(entry?.text, entry);
        if (!body) return;
        const by = member(entry?.author);
        comments[uid()] = { text: body, ts: Number(entry?.ts) || Date.now() + index, ...(by && { by }) };
      });
      if (Object.keys(comments).length) row.comments = comments;

      ops.push({ k: 'card:' + uid(), v: row });
      summary.cards++;
    }
  }

  return { ops, summary };
}

/** What a plan will do, in words: ["2 cartes", "1 nouvelle liste"]. Empty when it does nothing. */
export const describePlan = ({ cards, lists, labels, members, removed }) =>
  [
    cards && plural(cards, 'carte', 'cartes'),
    lists && plural(lists, 'nouvelle liste', 'nouvelles listes'),
    labels && plural(labels, 'nouvelle étiquette', 'nouvelles étiquettes'),
    members && plural(members, 'nouveau membre', 'nouveaux membres'),
    removed && plural(removed, 'suppression', 'suppressions'),
  ].filter(Boolean);

/** The whole board in the format planImport reads back, for backups and copies. */
export function exportBoard(board, imageBase = '') {
  const names = (ids, byId) => Object.keys(ids || {}).map((id) => byId.get(id)?.name).filter(Boolean);
  const present = (object) =>
    Object.fromEntries(Object.entries(object).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length)));

  return {
    title: board.title,
    labels: board.labels.map(({ name, color }) => ({ name, color })),
    members: board.members.map(({ name, color, initials }) => ({ name, color, initials })),
    columns: board.lists.map((list) =>
      present({
        title: list.title,
        accentColor: list.accent,
        cards: list.cards.map((card) =>
          present({
            content: card.title,
            description: card.desc,
            dueDate: card.due,
            labels: names(card.labels, board.labelById),
            members: names(card.members, board.memberById),
            coverColor: card.cover?.color,
            coverImage: card.cover?.url ?? (card.cover?.img && imageBase + card.cover.img),
            mergeRequest: card.mr,
            blocked: blockedOf(card) && { reason: blockedOf(card).reason || '', since: blockedOf(card).since },
            checklists: Object.entries(card.checks || {})
              .map(([id, check]) => ({ id, ...check }))
              .sort(byPos)
              .map(({ text, done }) => ({ text, done: Boolean(done) })),
            comments: Object.values(card.comments || {})
              .sort((a, b) => a.ts - b.ts)
              .map(({ text, ts, by }) => present({ text, ts, author: board.memberById.get(by)?.name })),
          }),
        ),
      }),
    ),
  };
}

// ─── Markdown ────────────────────────────────────────────────────────────────

const parisParts = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const localParts = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
/** « 5 janv. 2027, 14 h 30 ». Times are shown in Europe/Paris; due dates are already local wall-clock times. */
function fmtLong(value, fmt = parisParts) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const part = Object.fromEntries(fmt.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${part.day} ${part.month} ${part.year}, ${Number(part.hour)} h ${part.minute}`;
}
const fmtLocal = (value) => fmtLong(value, localParts);
const oneLine = (value) => String(value).replace(/\s*\n\s*/g, ' ').trim();

/**
 * The board as a Markdown document, to read on GitLab or keep in a repository: every list with
 * its cards, then the activity history, oldest first. The team chat is private and left out.
 */
export function exportMarkdown(board, now = Date.now()) {
  const { finishedAt } = boardStats(board, now);
  const names = (ids, byId) => Object.keys(ids || {}).map((id) => byId.get(id)?.name).filter(Boolean);
  const out = [`# ${oneLine(board.title || 'Tableau sans titre')}`, '', `Exporté de Tralalero le ${fmtLong(now)}.`];

  for (const list of board.lists) {
    out.push('', `## ${oneLine(list.title)} (${list.cards.length})`);
    if (!list.cards.length) out.push('', '_Aucune carte._');
    for (const card of list.cards) {
      const labels = names(card.labels, board.labelById);
      const members = names(card.members, board.memberById);
      const checks = Object.values(card.checks || {});
      const facts = [
        labels.length && `Étiquettes : ${labels.join(', ')}`,
        members.length && `Responsables : ${members.join(', ')}`,
        card.due && `Échéance : ${fmtLocal(card.due)}`,
        checks.length && `Sous-tâches : ${checks.filter((c) => c.done).length}/${checks.length}`,
        card.mr && `Merge request : [${mrNumber(card.mr) ? '!' + mrNumber(card.mr) : card.mr}](${card.mr})`,
        blockedOf(card) && `Bloquée depuis ${fmtLong(blockedOf(card).since)}${blockedOf(card).reason ? ` : ${oneLine(blockedOf(card).reason)}` : ''}`,
        finishedAt.has(card.id) && `Terminé le ${fmtLong(finishedAt.get(card.id))}`,
      ].filter(Boolean);
      out.push('', `### ${oneLine(card.title)}`);
      if (facts.length) out.push('', ...facts.map((fact) => `- ${fact}`));
      if (card.desc) out.push('', ...card.desc.trim().split('\n').map((line) => `> ${line}`.trimEnd()));
      const comments = Object.values(card.comments || {}).sort((a, b) => a.ts - b.ts);
      if (comments.length) {
        out.push('', '**Commentaires**', '');
        for (const comment of comments) {
          const [first, ...rest] = comment.text.trim().split('\n');
          out.push(`- **${authorName(comment, board.memberById.get(comment.by))}**, ${fmtLong(comment.ts)} : ${first}`, ...rest.map((line) => `  ${line}`.trimEnd()));
        }
      }
    }
  }

  const history = [...board.acts].sort((a, b) => a.ts - b.ts);
  out.push('', '## Historique', '');
  if (!history.length) out.push('_Aucune activité._');
  for (const act of history) out.push(`- ${fmtLong(act.ts)} · ${authorName(act, board.memberById.get(act.by))} ${oneLine(act.text)}`);
  return out.join('\n') + '\n';
}

/** A prompt that makes an AI assistant produce importable JSON for this board. */
export function aiPrompt(board) {
  const lines = [];
  const hasCards = board.cards.size > 0;
  if (hasCards || board.labels.length || board.members.length) {
    lines.push(
      '---',
      '',
      '**Current board state** — use these exact names when assigning lists, labels, and members so existing ones are reused instead of duplicated.',
      '',
      'Lists (with existing cards):',
    );
    for (const list of board.lists) {
      const preview = list.cards.slice(0, 5).map((card) => `"${card.title}"`).join(', ');
      const more = list.cards.length > 5 ? ` (+${list.cards.length - 5} more)` : '';
      lines.push(`- "${list.title}"` + (list.cards.length ? ` — ${list.cards.length} card(s): ${preview}${more}` : ' (empty)'));
    }
    if (board.labels.length) lines.push('', `Existing labels: ${board.labels.map((l) => `"${l.name}"`).join(', ')}`);
    if (board.members.length) lines.push(`Existing members: ${board.members.map((m) => `"${m.name}"`).join(', ')}`);
    lines.push('');
  }

  return `You are a Kanban board assistant. Your task is to convert a work distribution or task list into a JSON format ready to import into a Kanban board.

Work in two phases — do NOT skip Phase 1. Respond in the same language as the user's input.

---

## Phase 1 · Interview

Before writing any JSON, read what the user gives you and identify everything that is missing or ambiguous. Ask ALL your questions in a SINGLE message. Do not generate JSON until you have complete answers.

Always check for:
- Member names: if people are referred to by role ("the dev"), nickname, or initials only, ask for their full name as it should appear on the board.
- List assignment: if it is unclear which list (e.g. "To Do", "In Progress", "Done") a task belongs to, ask.
- Due dates: if a deadline is vague ("next week", "ASAP", "by Friday"), ask for the exact date in YYYY-MM-DD format.
- Task granularity: if a task is broad, ask whether it should be one card with a checklist of subtasks, or multiple separate cards.
- Labels / categories: if tasks have implicit categories (bug, feature, design, urgent…), ask what label names to use.
- Colors: if priority levels or task types should be color-coded, ask which color maps to which category. Available colors: red, orange, yellow, green, teal, blue, purple, pink, gray (or any #rrggbb hex code).

Only ask about what is genuinely missing or ambiguous. Do not ask unnecessary questions about things you can reasonably infer. If the input is fully unambiguous and complete, skip Phase 1 and go directly to Phase 2.

---

## Phase 2 · Generate JSON

Once you have all answers, output ONLY the raw JSON — no explanation, no markdown code fences, no surrounding text whatsoever. The user will paste it directly into an import field.

Supported fields per card:
- content          → card title (required)
- list             → target list name (string)
- description      → body text (markdown supported)
- dueDate          → "YYYY-MM-DDTHH:MM"
- labels           → ["Label name", ...]
- members          → ["Full Name", ...]
- coverColor       → color name ("red", "blue", "green", "purple"...) or hex ("#8b5cf6")
- coverImage       → image URL (must start with http)
- listAccentColor  → accent color for the list
- checklists       → [{ "text": "Subtask", "done": false }, ...]
- blocked          → "Reason" when the task is blocked (optional)

To remove existing items, add a "remove" key at the root level. This can be combined with additions:
{
  "remove": {
    "cards":   ["Exact card title", ...],
    "members": ["Member name", ...],
    "labels":  ["Label name", ...],
    "lists":   ["List title", ...]
  },
  "cards": [...]
}
Matching is case-insensitive. Removing a list also removes all its cards. Use this to clean up defaults (e.g. the welcome card) before adding real content.

Format selection rule: use the grouped format when lists need distinct accent colors or when the input is naturally organized by list. Use the flat card array otherwise.

Flat array format: [{ "content": "Card title", "list": "List name", ... }, ...]
Grouped format: { "columns": [{ "title": "List name", "accentColor": "blue", "cards": [...] }] }
${lines.join('\n')}
---

Now ask the user to share their work distribution or task list.`;
}
