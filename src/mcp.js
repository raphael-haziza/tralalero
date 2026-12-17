// MCP server for one board, so an AI assistant (Claude, ChatGPT, Antigravity, ...) can do on the
// board what a person can do in the app. Stateless Streamable HTTP: each POST carries one
// JSON-RPC message and gets a JSON answer; there is no server-to-client stream.
//
//   POST /api/boards/:id/mcp?as=<member id>
//
// The URL is the credential, like the board link itself: anyone with the code can already edit
// the board. `as` makes the assistant act under that member's name in the activity log.
// Deleting the whole board is left to people: it cannot be undone and takes everyone's work.
import { uid, tid, initials, isHttpUrl, isHttpsUrl, COLOR_KEYS, ACCENTS, WALLPAPERS, wallpaperOf, listLimit, limitActivity, blockedOf, blockActivity, findMentions } from '../public/js/lib.js';
import { opsError, isPlain, MAX_HTML, WIRE_KINDS } from '../public/js/ops.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LIMITS = { title: 200, desc: 20000, text: 5000, name: 60, url: 2000 };
// List and cover colours are hex values in the app; assistants name them.
const ACCENT_NAMES = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];

const INSTRUCTIONS = `This is a Tralalero kanban board shared by a small team; its interface and content are in French.
Call get_board first: it lists every list and card with their ids. Cards, lists, labels and members can be named by id or by their exact name.
Keep the board tidy for the humans who read it: short card titles, details in the description, a comment when you finish or hand over work.
Prefer moving a finished card to the done list over deleting it; delete only what the user asked you to delete.
A list can have a card limit (work in progress). When get_board says a list is over its limit, suggest finishing or reviewing its cards before starting new work. Raise blocked cards (get_board lists them) when the team plans or meets.
Messages for your user: when someone mentions your user (@Name) in the chat or in a card comment, it is for you too. get_board and get_chat start with the ones that are new since your last read: read them at the start of a task and act on them.
Write in the chat or on a card only when it is useful to a teammate (a handoff, a blocker, a review request), and prefer a comment on the related card to the chat. No chit-chat, no greetings, no summaries of what you are about to do. Mention someone with @ and their member name.
Never use em dashes or en dashes in anything you write on the board; use a colon, a comma, parentheses or a plain hyphen.
The board also has a shared whiteboard: read it with get_canvas, change it with draw (one call can add, connect, move and delete many shapes, wireframe mockups and live HTML pages included; leave x/y out and new shapes are laid out for you).`;

const str = (description) => ({ type: 'string', description });
const strs = (description) => ({ type: 'array', items: { type: 'string' }, description });
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length && { required }) });
const CARD = str('Card id (from get_board) or its exact title.');
const LIST = str('List id or exact title.');
const ACCENT = { type: 'string', enum: [...ACCENT_NAMES, ''], description: 'Colour, or "" for none.' };
const COLOR = { type: 'string', enum: COLOR_KEYS, description: 'Colour name.' };
const BACKGROUNDS = Object.keys(WALLPAPERS);
const write = { readOnlyHint: false, destructiveHint: false };
const SHAPE_TYPES = ['rect', 'ellipse', 'note', 'text', 'arrow', 'line', 'pen', 'image', 'wire', 'html'];
const SHAPE_COLORS = ['ink', ...ACCENT_NAMES];
const SHAPE_SIZE = { rect: [160, 100], ellipse: [160, 100], note: [180, 140], text: [240, 36], image: [320, 200], html: [360, 240] };

const TOOLS = [
  {
    name: 'get_board',
    description: 'The whole board: title, background, lists in order with their cards (id, labels, members, due date, checklist progress), plus the labels and members that exist. Call this first.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_card',
    description: "One card in full: description, cover, checklist items and comments with their ids, and the card's recent activity.",
    inputSchema: obj({ card: CARD }, ['card']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_chat',
    description: "The board's team chat (the Discussion panel), newest last, after any new messages for your user (mentions in the chat or on cards).",
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many messages (default 30).' } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'update_board',
    description: `Renames the board or changes its background, for everyone. Backgrounds: ${BACKGROUNDS.join(', ')}, or an https:// image address.`,
    inputSchema: obj({ title: str('New board title.'), background: str('Background name or https:// image address.') }),
    annotations: write,
  },
  {
    name: 'create_list',
    description: 'Adds a list (column). By default at the end.',
    inputSchema: obj({ title: str('List title.'), color: ACCENT, after: str('Place it right after this list (id or title); "" for first.') }, ['title']),
    annotations: write,
  },
  {
    name: 'update_list',
    description: 'Renames, recolours or moves a list, or sets its card limit. Only the fields given change.',
    inputSchema: obj({ list: LIST, title: str('New title.'), color: ACCENT, after: str('Move it right after this list (id or title); "" for first.'), limit: { type: 'integer', minimum: 0, description: 'Work-in-progress limit: the most cards the list should hold (shown to the team, never enforced); 0 removes it.' } }, ['list']),
    annotations: write,
  },
  {
    name: 'create_card',
    description: 'Creates a card at the bottom of a list. Returns its id.',
    inputSchema: obj(
      {
        list: LIST,
        title: str('Short card title.'),
        description: str('Markdown description (optional).'),
        due: str('Due date, YYYY-MM-DD or YYYY-MM-DDTHH:MM (optional).'),
        labels: strs('Label names or ids (optional; must already exist, see create_label).'),
        members: strs('Member names or ids to assign (optional).'),
        checklist: strs('Checklist items to add (optional).'),
        cover: str(`Cover: a colour (${ACCENT_NAMES.join(', ')}) or an https:// image address (optional).`),
        merge_request: str('Link to the merge request (GitLab) or pull request for this card, http(s) (optional).'),
      },
      ['list', 'title'],
    ),
    annotations: write,
  },
  {
    name: 'update_card',
    description: 'Changes fields of a card. Only the fields given change; "" clears the due date, description, cover or merge request.',
    inputSchema: obj(
      {
        card: CARD,
        title: str('New title.'),
        description: str('New Markdown description (replaces the old one).'),
        due: str('Due date (YYYY-MM-DD or YYYY-MM-DDTHH:MM), or "" to clear it.'),
        cover: str(`A colour (${ACCENT_NAMES.join(', ')}), an https:// image address, or "" to remove the cover.`),
        merge_request: str('Link to the merge request for this card (http or https), or "" to remove it.'),
        blocked: str('Marks the card « Bloqué » with this reason ("" for none); false or null unblocks it.'),
        add_labels: strs('Label names or ids to add.'),
        remove_labels: strs('Label names or ids to remove.'),
        add_members: strs('Member names or ids to assign.'),
        remove_members: strs('Member names or ids to unassign.'),
      },
      ['card'],
    ),
    annotations: write,
  },
  {
    name: 'move_card',
    description: 'Moves a card to a list (for example "En cours" when starting, "Terminé" when done), or reorders it within its list.',
    inputSchema: obj(
      {
        card: CARD,
        list: LIST,
        position: { type: 'string', enum: ['top', 'bottom'], description: 'Where in the list (default bottom).' },
        after: str('Instead of position: put it right after this card of the target list.'),
      },
      ['card', 'list'],
    ),
    annotations: write,
  },
  {
    name: 'add_comment',
    description: 'Adds a comment to a card: a handoff, a blocker, a review request, a merge request link. The best place for anything about one card. @Name mentions a member (they are notified).',
    inputSchema: obj({ card: CARD, text: str('Comment text (Markdown). No em or en dashes.') }, ['card', 'text']),
    annotations: write,
  },
  {
    name: 'update_checklist',
    description: "Edits a card's checklist: add items, tick or untick, rename, remove. Items are named by id (from get_card) or exact text.",
    inputSchema: obj(
      {
        card: CARD,
        add: strs('New items.'),
        complete: strs('Items to tick.'),
        reopen: strs('Items to untick.'),
        rename: { type: 'array', items: obj({ item: str('Item id or text.'), text: str('New text.') }, ['item', 'text']), description: 'Items to rename.' },
        remove: strs('Items to remove.'),
      },
      ['card'],
    ),
    annotations: write,
  },
  {
    name: 'create_label',
    description: 'Creates a label that cards can then carry.',
    inputSchema: obj({ name: str('Label name.'), color: COLOR }, ['name']),
    annotations: write,
  },
  {
    name: 'update_label',
    description: 'Renames or recolours a label.',
    inputSchema: obj({ label: str('Label id or name.'), name: str('New name.'), color: COLOR }, ['label']),
    annotations: write,
  },
  {
    name: 'create_member',
    description: 'Adds a member to the board, so cards can be assigned to them.',
    inputSchema: obj({ name: str('Name.'), initials: str('Up to 3 letters (default: from the name).'), color: COLOR }, ['name']),
    annotations: write,
  },
  {
    name: 'update_member',
    description: "Changes a member's name, initials or colour.",
    inputSchema: obj({ member: str('Member id or name.'), name: str('New name.'), initials: str('Up to 3 letters.'), color: COLOR }, ['member']),
    annotations: write,
  },
  {
    name: 'send_chat_message',
    description: "Posts a message in the board's team chat (the Discussion panel). Only for something a teammate needs and that is about no single card (otherwise use add_comment); never chit-chat. @Name mentions a member (they are notified).",
    inputSchema: obj({ text: str('Message. No em or en dashes.') }, ['text']),
    annotations: write,
  },
  {
    name: 'get_canvas',
    description: 'The whiteboard as text: one line per shape with id, type, position, size, colour and text; arrows and lines show which shapes they connect. html shapes show the start of their code: pass shape to read one in full.',
    inputSchema: obj({ shape: str('An html shape id: returns its whole code.') }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'draw',
    description: `Changes the whiteboard in one call. Coordinates are pixels at 100% zoom, y grows downwards. Types: ${SHAPE_TYPES.join(', ')}. Colours: ${SHAPE_COLORS.join(', ')}.
- add: new shapes, stacked in the order given (later ones on top). Give a "ref" to connect them with arrows in the same call (from/to take a ref or an existing shape id). Boxes without x/y are placed in a row under what is already there; sizes default sensibly. Lines/arrows: from/to shapes, or x,y to x2,y2. pen: points [[x,y], ...]. image: an https url.
- wire: a wireframe piece for mockups, kind: ${Object.keys(WIRE_KINDS).join(', ')} (default sizes ${Object.entries(WIRE_KINDS).map(([k, [w, h]]) => `${k} ${w}×${h}`).join(', ')}). text is its label (button, input placeholder, navbar title, card: first line the title, table rows one per line with cells split by |); image, phone and desktop have none. To draw a screen in one call: a phone or desktop frame first, then the pieces inside it with x/y.
- html: a live mini page (html: full HTML with inline <style> and <script>, at most ${MAX_HTML} characters). It runs isolated in the browser: no network, no external files (inline everything, images as data: URLs), no access to the board. People double-click it to use it.
- update: { shape, ...fields to change }.
- delete: shape ids.`,
    inputSchema: obj({
      add: {
        type: 'array',
        items: obj(
          {
            ref: str('Your name for this shape, used by from/to in this call.'),
            type: { type: 'string', enum: SHAPE_TYPES },
            text: str('Text inside (rect, ellipse, note, text).'),
            x: { type: 'number' },
            y: { type: 'number' },
            w: { type: 'number' },
            h: { type: 'number' },
            color: { type: 'string', enum: SHAPE_COLORS },
            from: str('Line/arrow start: a ref or shape id.'),
            to: str('Line/arrow end: a ref or shape id.'),
            x2: { type: 'number' },
            y2: { type: 'number' },
            points: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'pen: [[x,y], ...]' },
            url: str('image: https address.'),
            kind: { type: 'string', enum: Object.keys(WIRE_KINDS), description: 'wire: which piece.' },
            html: str('html: the page, inline CSS and JS.'),
          },
          ['type'],
        ),
      },
      update: {
        type: 'array',
        items: obj(
          { shape: str('Shape id.'), text: str(''), html: str('html shapes: the whole new page.'), x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' }, color: { type: 'string', enum: SHAPE_COLORS }, from: str('Ref or id, "" to detach.'), to: str('Ref or id, "" to detach.') },
          ['shape'],
        ),
      },
      delete: strs('Shape ids to remove.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'delete',
    description: 'Deletes a card, a list (with all its cards), a label, a member, a comment or a checklist item. Cannot be undone.',
    inputSchema: obj(
      {
        what: { type: 'string', enum: ['card', 'list', 'label', 'member', 'comment', 'checklist_item'] },
        ref: str('Id or exact name/title/text of the thing to delete (comments: id from get_card).'),
        card: str('For a comment or checklist item: its card (id or title).'),
      },
      ['what', 'ref'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

class ToolError extends Error {}

const quote = (text) => `« ${text} »`;
const norm = (s) => String(s ?? '').trim().toLowerCase();
const byPos = (a, b) => (a.pos || 0) - (b.pos || 0) || (a.id < b.id ? -1 : 1);

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`${field} must be a non-empty string`);
  if (value.length > max) throw new ToolError(`${field} is longer than ${max} characters`);
  return value.trim();
}

/** The « Bloqué » patch: a reason (string, or true for none) blocks, false or null unblocks. A blocked card keeps its date. */
function blocked(value, current) {
  if (value === false || value === null || value === 'false') return null;
  if (value !== true && typeof value !== 'string') throw new ToolError('blocked must be a reason string, or false to unblock');
  const reason = value === true ? '' : value.trim();
  if (reason.length > LIMITS.title) throw new ToolError(`blocked is longer than ${LIMITS.title} characters`);
  return { reason, since: current?.since ?? Date.now() };
}

function dueDate(value) {
  if (value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(value) || Number.isNaN(new Date(value).getTime())) {
    throw new ToolError('due must be YYYY-MM-DD or YYYY-MM-DDTHH:MM');
  }
  return value.length === 10 ? `${value}T09:00` : value; // the app's date inputs use local date-times
}

function accent(value) {
  if (value === '') return null;
  const i = ACCENT_NAMES.indexOf(norm(value));
  if (i < 0) throw new ToolError(`color must be one of ${ACCENT_NAMES.join(', ')}, or ""`);
  return ACCENTS[i];
}

function mergeRequest(value) {
  if (value === '') return null;
  if (!isHttpUrl(value) || value.length > LIMITS.url) throw new ToolError('merge_request must be an http(s) address, or ""');
  return value;
}

function cover(value) {
  if (value === '') return null;
  if (isHttpsUrl(value)) return { url: value, img: null, color: null };
  return { color: accent(value), img: null, url: null };
}

function color(value) {
  if (!COLOR_KEYS.includes(value)) throw new ToolError(`color must be one of ${COLOR_KEYS.join(', ')}`);
  return value;
}

/** A position between `after` (or the start, when null) and the next item. */
function posAfter(items, after) {
  const sorted = [...items].sort(byPos);
  const i = after ? sorted.indexOf(after) : -1;
  const prev = i >= 0 ? sorted[i].pos || 0 : null;
  const next = sorted[i + 1]?.pos;
  if (prev === null) return next === undefined ? 1000 : next - 1000;
  return next === undefined ? prev + 1000 : (prev + next) / 2;
}

const lastPos = (items) => Math.max(0, ...items.map((x) => x.pos || 0)) + 1000;

/** The board as plain objects. Each kind of row is read on first use, so a call never reads the chat or activity it does not need. */
function load(board) {
  const kinds = {};
  const of = (kind) =>
    (kinds[kind] ??= board.sql
      .exec('SELECT k, v FROM kv WHERE k > ? AND k < ?', kind + ':', kind + ';') // keys are `kind:id`
      .toArray()
      .map(({ k, v }) => ({ id: k.slice(kind.length + 1), ...JSON.parse(v) }))
      .sort(byPos));
  return {
    get meta() {
      return board.rows.get('meta') || {};
    },
    get lists() {
      return of('list');
    },
    get cards() {
      return of('card');
    },
    get labels() {
      return of('label');
    },
    get members() {
      return of('member');
    },
    get chat() {
      return of('chat'); // ids sort by creation time
    },
    get shapes() {
      return of('shape'); // bottom to top
    },
    /** The card's newest activity entries, oldest first. Activity ids sort by creation time. */
    acts: (cardId, limit) =>
      board.sql
        .exec("SELECT v FROM kv WHERE k > 'act:' AND k < 'act;' AND json_extract(v, '$.card') = ? ORDER BY k DESC LIMIT ?", cardId, limit)
        .toArray()
        .map(({ v }) => JSON.parse(v))
        .reverse(),
  };
}

/** Finds one item by id or exact (case-insensitive) name; errors list what exists. */
function find(items, ref, kind, nameOf = (x) => x.name) {
  const r = norm(ref).replace(/^\w+:/, '');
  const hit = items.filter((x) => norm(x.id) === r || norm(nameOf(x)) === r);
  if (hit.length === 1) return hit[0];
  if (hit.length > 1) throw new ToolError(`several ${kind}s are named "${ref}"; use the id`);
  const known = items.slice(0, 40).map((x) => `${nameOf(x)} [${x.id}]`).join(', ');
  throw new ToolError(`no ${kind} "${ref}". Existing: ${known || 'none'}`);
}

/** A list argument. A lone value (brackets forgotten) is a list of one, never a string split into letters. */
const many = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const findMany = (items, refs, kind, nameOf) => many(refs).map((ref) => find(items, ref, kind, nameOf));
const listTitle = (l) => l.title;
const cardTitle = (c) => c.title;
const itemText = (x) => x.text;

function backgroundName(bg) {
  const name = Object.keys(WALLPAPERS).find((k) => WALLPAPERS[k] === wallpaperOf(bg));
  return name || (bg ? bg : `${Object.keys(WALLPAPERS)[0]} (default)`);
}

function cardLine(card, b) {
  const names = (field, items) => Object.keys(card[field] || {}).map((id) => items.find((x) => x.id === id)?.name).filter(Boolean);
  const checks = Object.values(card.checks || {});
  const bits = [
    names('labels', b.labels).length && `labels: ${names('labels', b.labels).join(', ')}`,
    names('members', b.members).length && `members: ${names('members', b.members).join(', ')}`,
    card.due && `due ${card.due}`,
    checks.length && `checklist ${checks.filter((c) => c.done).length}/${checks.length}`,
    Object.keys(card.comments || {}).length && `${Object.keys(card.comments).length} comments`,
    card.mr && `merge request: ${card.mr}`,
    blockedOf(card) && `BLOCKED since ${new Date(blockedOf(card).since).toISOString().slice(0, 10)}${blockedOf(card).reason ? `: ${blockedOf(card).reason}` : ''}`,
  ].filter(Boolean);
  return `- [${card.id}] ${card.title}${bits.length ? ' · ' + bits.join(' · ') : ''}`;
}

const accentName = (hex) => ACCENT_NAMES[ACCENTS.indexOf(hex)] || hex;

/**
 * Which assistant is calling, from the name its app gives when it connects (MCP `initialize`):
 * shown as « Claude (Marie) » next to everything it writes.
 */
export function aiName(client = '') {
  const known = [[/codex/i, 'Codex'], [/claude|anthropic/i, 'Claude'], [/openai|chatgpt/i, 'ChatGPT'], [/gemini|antigravity|google/i, 'Gemini'], [/cursor/i, 'Cursor'], [/copilot|vscode|visual studio/i, 'Copilot'], [/mistral|le ?chat/i, 'Le Chat']];
  const hit = known.find(([re]) => re.test(client));
  if (hit) return hit[1];
  const clean = String(client).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 24);
  return clean ? clean[0].toUpperCase() + clean.slice(1) : 'IA';
}

/** Runs one tool. Returns the text for the assistant; writes go through `commit`. */
function run(board, name, args, me, ai) {
  const b = load(board);
  const ops = [];
  const by = { ...(me && { by: me.id }), ai }; // every row the assistant writes says who sent it
  const log = (what, cardId, extra) => ops.push({ k: 'act:' + tid(), v: { text: what, ts: Date.now(), ...by, ...(cardId && { card: cardId }), ...extra } });
  const card = (ref = args.card) => find(b.cards, ref, 'card', cardTitle);
  const memberName = (id) => b.members.find((m) => m.id === id)?.name || 'quelqu’un';
  const author = (row) => (row.ai ? `${row.ai} (${b.members.find((m) => m.id === row.by)?.name || 'anonyme'})` : memberName(row.by));
  const done = (reply) => ({ ops, reply });
  // The chat messages and card comments that mention the caller's member, new since its AI last read them; reading marks them read.
  const inbox = () => {
    if (!me) return [];
    const since = board.aiRead(me.id);
    const items = [...b.chat.map((row) => ({ row })), ...b.cards.flatMap((c) => Object.values(c.comments || {}).map((row) => ({ row, card: c })))]
      .filter(({ row }) => row.mentions?.[me.id] && row.ts > since && !(row.by === me.id && row.ai))
      .sort((x, y) => x.row.ts - y.row.ts);
    if (!items.length) return [];
    board.aiRead(me.id, items.at(-1).row.ts);
    const shown = items.slice(-20);
    return [
      `${items.length} new message${items.length > 1 ? 's' : ''} for ${me.name} since your last read${shown.length < items.length ? ` (the last ${shown.length})` : ''}:`,
      ...shown.map(({ row, card }) => `- ${author(row)}, ${new Date(row.ts).toISOString().slice(0, 16)}, ${card ? `on ${quote(card.title)} [${card.id}]` : 'in the chat'}: ${row.text}`),
      '',
    ];
  };
  const changes = (p, what) => {
    if (!Object.keys(p).length) throw new ToolError(`nothing to change on the ${what}`);
    return p;
  };

  switch (name) {
    case 'get_board': {
      const lines = [...inbox(), `Board ${quote(b.meta.title || '')} · background: ${backgroundName(b.meta.bg)}. You act as ${ai} (${me ? me.name : 'anonymous'}).`, ''];
      for (const list of b.lists) {
        const cards = b.cards.filter((c) => c.list === list.id);
        const limit = listLimit(list);
        const over = limit !== null && cards.length > limit;
        lines.push(`## ${list.title} [${list.id}] (${cards.length} cards${limit !== null ? `, limit ${limit}${over ? ', OVER LIMIT' : ''}` : ''}${list.accent ? `, ${accentName(list.accent)}` : ''})`, ...cards.map((c) => cardLine(c, b)), '');
      }
      const overs = b.lists.filter((l) => listLimit(l) !== null && b.cards.filter((c) => c.list === l.id).length > listLimit(l));
      if (overs.length) lines.push(`Over their card limit: ${overs.map((l) => `${quote(l.title)} (${b.cards.filter((c) => c.list === l.id).length}/${listLimit(l)})`).join(', ')}. Suggest reviewing or finishing these cards before starting new work.`);
      const blocked = b.cards.filter((c) => blockedOf(c));
      if (blocked.length) lines.push(`Blocked cards: ${blocked.map((c) => `${quote(c.title)} [${c.id}]${blockedOf(c).reason ? ` (${blockedOf(c).reason})` : ''}`).join(', ')}. Raise them with the team.`);
      if (overs.length || blocked.length) lines.push('');
      lines.push(`Labels: ${b.labels.map((l) => `${l.name} [${l.id}] (${l.color})`).join(', ') || 'none'}`);
      lines.push(`Members: ${b.members.map((m) => `${m.name} [${m.id}]`).join(', ') || 'none'}`);
      lines.push(`Whiteboard: ${b.shapes.length} shapes (get_canvas to read, draw to change).`);
      return lines.join('\n');
    }
    case 'get_card': {
      const c = card();
      const list = b.lists.find((l) => l.id === c.list);
      const checks = Object.entries(c.checks || {}).map(([id, x]) => ({ id, ...x })).sort(byPos);
      const comments = Object.entries(c.comments || {}).map(([id, x]) => ({ id, ...x })).sort((x, y) => x.ts - y.ts);
      const acts = b.acts(c.id, 10);
      const cov = c.cover && (c.cover.url || (c.cover.color && accentName(c.cover.color)) || (c.cover.img && 'uploaded image'));
      return [
        cardLine(c, b).slice(2),
        `List: ${list?.title ?? '?'} [${c.list}]${cov ? ` · cover: ${cov}` : ''}`,
        '',
        c.desc ? `Description:\n${c.desc}` : 'No description.',
        '',
        checks.length ? `Checklist:\n${checks.map((x) => `- [${x.done ? 'x' : ' '}] ${x.text} [${x.id}]`).join('\n')}` : 'No checklist.',
        '',
        comments.length ? `Comments:\n${comments.map((x) => `- [${x.id}] ${author(x)}, ${new Date(x.ts).toISOString().slice(0, 16)}: ${x.text}`).join('\n')}` : 'No comments.',
        '',
        acts.length ? `Recent activity:\n${acts.map((a) => `- ${author(a)} ${a.text}`).join('\n')}` : '',
      ].join('\n').trim();
    }
    case 'get_chat': {
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 30));
      const chat = b.chat.slice(-limit);
      return [...inbox(), ...(chat.length ? chat.map((m) => `- ${author(m)}, ${new Date(m.ts).toISOString().slice(0, 16)}: ${m.text}`) : ['The chat is empty.'])].join('\n');
    }
    case 'update_board': {
      const p = {};
      if (args.title !== undefined) p.title = text(args.title, 'title', LIMITS.title);
      if (args.background !== undefined) {
        const bg = WALLPAPERS[norm(args.background)] ?? (isHttpsUrl(args.background) ? args.background : null);
        if (!bg) throw new ToolError(`background must be one of ${BACKGROUNDS.join(', ')}, or an https:// image address`);
        p.bg = bg;
      }
      ops.push({ k: 'meta', ...(board.rows.get('meta') ? { p: changes(p, 'board') } : { v: changes(p, 'board') }) });
      if (p.title) log(`a renommé le tableau en ${quote(p.title)}`);
      if (p.bg) log('a changé le fond du tableau');
      return done('Board updated.');
    }
    case 'create_list':
    case 'update_list': {
      const list = name === 'update_list' ? find(b.lists, args.list, 'list', listTitle) : null;
      const p = {};
      if (args.title !== undefined) p.title = text(args.title, 'title', LIMITS.title);
      if (args.color !== undefined) p.accent = accent(args.color);
      if (args.limit !== undefined && args.limit !== null) {
        const limit = Number(args.limit);
        if (!Number.isInteger(limit) || limit < 0 || limit > 999) throw new ToolError('limit must be a whole number from 0 (no limit) to 999');
        p.limit = limit || null;
      }
      if (args.after !== undefined) {
        const others = b.lists.filter((l) => l !== list);
        p.pos = posAfter(others, args.after === '' ? null : find(others, args.after, 'list', listTitle));
      }
      if (!list) {
        const v = { title: p.title, pos: p.pos ?? lastPos(b.lists), ...(p.accent && { accent: p.accent }), ...(p.limit && { limit: p.limit }) };
        if (!v.title) throw new ToolError('title must be a non-empty string');
        ops.push({ k: 'list:' + uid(), v });
        log(`a ajouté la liste ${quote(v.title)}`);
        return done(`Created list ${quote(v.title)}.`);
      }
      ops.push({ k: 'list:' + list.id, p: changes(p, 'list') });
      if (p.title) log(`a renommé la liste ${quote(list.title)} en ${quote(p.title)}`);
      if ('limit' in p && p.limit !== listLimit(list)) log(limitActivity(p.title || list.title, p.limit));
      return done(`Updated list ${quote(p.title || list.title)}.`);
    }
    case 'create_card': {
      const list = find(b.lists, args.list, 'list', listTitle);
      const title = text(args.title, 'title', LIMITS.title);
      const id = uid();
      const flags = (items) => Object.fromEntries(items.map((x) => [x.id, true]));
      const checks = many(args.checklist).map((t, i) => [uid(), { text: text(t, 'checklist item', LIMITS.title), done: false, pos: (i + 1) * 1000 }]);
      const v = {
        list: list.id,
        pos: lastPos(b.cards.filter((c) => c.list === list.id)),
        title,
        at: Date.now(),
        ...(args.description && { desc: text(args.description, 'description', LIMITS.desc) }),
        ...(args.due && { due: dueDate(args.due) }),
        ...(args.cover && { cover: cover(args.cover) }),
        ...(args.merge_request && { mr: mergeRequest(args.merge_request) }),
        ...(args.labels?.length && { labels: flags(findMany(b.labels, args.labels, 'label')) }),
        ...(args.members?.length && { members: flags(findMany(b.members, args.members, 'member')) }),
        ...(checks.length && { checks: Object.fromEntries(checks) }),
      };
      ops.push({ k: 'card:' + id, v });
      log(`a créé la carte ${quote(title)}`, id);
      return done(`Created card [${id}] ${quote(title)} in ${quote(list.title)}.`);
    }
    case 'update_card': {
      const c = card();
      const p = {};
      if (args.title !== undefined) p.title = text(args.title, 'title', LIMITS.title);
      if (args.description !== undefined) p.desc = args.description === '' ? null : text(args.description, 'description', LIMITS.desc);
      if (args.due !== undefined) p.due = dueDate(args.due);
      if (args.cover !== undefined) p.cover = cover(args.cover);
      if (args.merge_request !== undefined) p.mr = mergeRequest(args.merge_request);
      if (args.blocked !== undefined) p.blocked = blocked(args.blocked, blockedOf(c));
      const toggles = (field, add, remove, items, kind) => {
        const patch = {};
        for (const x of findMany(items, add, kind)) patch[x.id] = true;
        for (const x of findMany(items, remove, kind)) patch[x.id] = null;
        if (Object.keys(patch).length) p[field] = patch;
      };
      toggles('labels', args.add_labels, args.remove_labels, b.labels, 'label');
      toggles('members', args.add_members, args.remove_members, b.members, 'member');
      ops.push({ k: 'card:' + c.id, p: changes(p, 'card') });
      const toggled = 'blocked' in p && !p.blocked !== !blockedOf(c);
      if (!toggled || Object.keys(p).length > 1) log(`a modifié la carte ${quote(c.title)}`, c.id);
      if (toggled) log(blockActivity(c.title, p.blocked), c.id);
      return done(`Updated ${quote(p.title || c.title)}.`);
    }
    case 'move_card': {
      const c = card();
      const list = find(b.lists, args.list, 'list', listTitle);
      const others = b.cards.filter((x) => x.list === list.id && x.id !== c.id);
      const pos = args.after
        ? posAfter(others, find(others, args.after, 'card', cardTitle))
        : args.position === 'top'
          ? posAfter(others, null)
          : lastPos(others);
      ops.push({ k: 'card:' + c.id, p: { list: list.id, pos, ...(c.list !== list.id && { moves: { [tid()]: { to: list.id, ts: Date.now() } } }) } });
      if (c.list !== list.id) log(`a déplacé ${quote(c.title)} vers ${quote(list.title)}`, c.id, { to: list.id });
      return done(`Moved ${quote(c.title)} to ${quote(list.title)}.`);
    }
    case 'add_comment': {
      const c = card();
      const said = text(args.text, 'text', LIMITS.text);
      const mentions = findMentions(said, b.members);
      const comment = { text: said, ts: Date.now(), ...by, ...(mentions && { mentions }) };
      ops.push({ k: 'card:' + c.id, p: { comments: { [uid()]: comment } } });
      log('a ajouté un commentaire', c.id);
      return done(`Commented on ${quote(c.title)}.`);
    }
    case 'update_checklist': {
      const c = card();
      const items = Object.entries(c.checks || {}).map(([id, x]) => ({ id, ...x }));
      const checks = {};
      let pos = Math.max(0, ...items.map((x) => x.pos || 0));
      for (const t of many(args.add)) checks[uid()] = { text: text(t, 'checklist item', LIMITS.title), done: false, pos: (pos += 1000) };
      // One item can be ticked and renamed in the same call: patches to it add up.
      const patch = (id, change) => (checks[id] = { ...checks[id], ...change });
      for (const x of findMany(items, args.complete, 'checklist item', itemText)) patch(x.id, { done: true });
      for (const x of findMany(items, args.reopen, 'checklist item', itemText)) patch(x.id, { done: false });
      for (const r of many(args.rename)) patch(find(items, r?.item, 'checklist item', itemText).id, { text: text(r?.text, 'text', LIMITS.title) });
      for (const x of findMany(items, args.remove, 'checklist item', itemText)) checks[x.id] = null;
      ops.push({ k: 'card:' + c.id, p: { checks: changes(checks, 'checklist') } });
      log('a mis à jour la checklist', c.id);
      return done(`Checklist of ${quote(c.title)} updated.`);
    }
    case 'create_label':
    case 'create_member': {
      const member = name === 'create_member';
      const items = member ? b.members : b.labels;
      const n = text(args.name, 'name', LIMITS.name);
      const used = new Set(items.map((x) => x.color));
      const v = {
        name: n,
        color: args.color ? color(args.color) : COLOR_KEYS.find((k) => !used.has(k)) || COLOR_KEYS[items.length % COLOR_KEYS.length],
        pos: lastPos(items),
        ...(member && { initials: args.initials ? text(args.initials, 'initials', 3).toUpperCase() : initials(n) }),
      };
      const id = uid();
      ops.push({ k: `${member ? 'member' : 'label'}:${id}`, v });
      return done(`Created ${member ? 'member' : 'label'} [${id}] ${quote(n)}.`);
    }
    case 'update_label':
    case 'update_member': {
      const member = name === 'update_member';
      const x = member ? find(b.members, args.member, 'member') : find(b.labels, args.label, 'label');
      const p = {};
      if (args.name !== undefined) p.name = text(args.name, 'name', LIMITS.name);
      if (args.color !== undefined) p.color = color(args.color);
      if (member && args.initials !== undefined) p.initials = text(args.initials, 'initials', 3).toUpperCase();
      else if (member && p.name && x.initials === initials(x.name)) p.initials = initials(p.name); // keep custom initials
      ops.push({ k: `${member ? 'member' : 'label'}:${x.id}`, p: changes(p, member ? 'member' : 'label') });
      return done(`Updated ${quote(p.name || x.name)}.`);
    }
    case 'send_chat_message': {
      const said = text(args.text, 'text', LIMITS.text);
      const mentions = findMentions(said, b.members);
      ops.push({ k: 'chat:' + tid(), v: { text: said, ts: Date.now(), ...by, ...(mentions && { mentions }) } });
      return done(`Message sent${mentions ? `, mentioning ${b.members.filter((m) => mentions[m.id]).map((m) => m.name).join(', ')}` : ''}.`);
    }
    case 'get_canvas': {
      const shapes = b.shapes;
      if (args.shape !== undefined) {
        const s = shapes.find((x) => x.id === String(args.shape));
        if (!s) throw new ToolError(`no shape "${args.shape}"`);
        return s.type === 'html' ? s.html || '' : JSON.stringify(s);
      }
      if (!shapes.length) return 'The whiteboard is empty. Coordinates are pixels at 100% zoom; y grows downwards.';
      const color = (c) => (c === 'ink' || !c ? 'ink' : accentName(c));
      const xs = shapes.flatMap((s) => [s.x, s.x + (s.w || 0)]);
      const ys = shapes.flatMap((s) => [s.y, s.y + (s.h || 0)]);
      const n = (v) => Math.round(v);
      const lines = [`Whiteboard: ${shapes.length} shapes within (${n(Math.min(...xs))},${n(Math.min(...ys))}) to (${n(Math.max(...xs))},${n(Math.max(...ys))}), bottom to top. y grows downwards.`];
      for (const s of shapes) {
        const box = `(${n(s.x)},${n(s.y)} ${n(s.w)}×${n(s.h)})`;
        const said = s.text ? `: ${JSON.stringify(s.text)}` : '';
        if (s.type === 'line' || s.type === 'arrow') {
          const end = (id, x, y) => (id ? `[${id}]` : `(${n(x)},${n(y)})`);
          lines.push(`[${s.id}] ${s.type} ${end(s.from, s.x, s.y)} → ${end(s.to, s.x + s.w, s.y + s.h)} ${color(s.color)}`);
        } else if (s.type === 'pen') lines.push(`[${s.id}] drawing ${box} ${color(s.color)}`);
        else if (s.type === 'image') lines.push(`[${s.id}] image ${box}${s.url ? ' ' + s.url : ''}`);
        else if (s.type === 'wire') lines.push(`[${s.id}] wire ${s.kind} ${box}${said}`);
        else if (s.type === 'html') {
          const code = s.html || '';
          lines.push(`[${s.id}] html ${box} ${code.length} characters: ${JSON.stringify(code.length > 160 ? code.slice(0, 160) + '…' : code)}`);
        }
        else lines.push(`[${s.id}] ${s.type} ${box} ${color(s.color)}${said}`);
      }
      return lines.join('\n');
    }
    case 'draw': {
      const adds = many(args.add);
      if (adds.length + many(args.update).length + many(args.delete).length > 300) throw new ToolError('at most 300 changes per call');
      const refs = new Map(adds.filter((a) => a.ref).map((a) => [String(a.ref), uid()]));
      const ids = new Set(b.shapes.map((s) => s.id));
      const shape = (ref) => {
        if (refs.has(String(ref))) return refs.get(String(ref));
        if (ids.has(String(ref))) return String(ref);
        throw new ToolError(`no shape or ref "${ref}"`);
      };
      const color = (c, fallback = 'ink') => {
        if (c === undefined) return fallback;
        if (c === 'ink') return 'ink';
        return accent(c) || 'ink';
      };
      const page = (code) => {
        if (typeof code !== 'string' || !code.trim()) throw new ToolError('html needs its page in "html"');
        if (code.length > MAX_HTML) throw new ToolError(`html is ${code.length} characters, at most ${MAX_HTML}: shorten it`);
        return code;
      };
      const num = (v, field) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e6) throw new ToolError(`${field} must be a number`);
        return Math.round(v * 10) / 10;
      };
      // Where boxes without coordinates go: a row under the existing drawing, five per row.
      const bottom = b.shapes.length ? Math.max(...b.shapes.map((s) => s.y + (s.h > 0 ? s.h : 0))) + 60 : 0;
      const left = b.shapes.length ? Math.min(...b.shapes.map((s) => s.x)) : 0;
      let slot = 0;
      let pos = Math.max(0, ...b.shapes.map((s) => s.pos || 0));
      const added = [];
      for (const a of adds) {
        if (!SHAPE_TYPES.includes(a.type)) throw new ToolError(`type must be one of ${SHAPE_TYPES.join(', ')}`);
        const id = a.ref ? refs.get(String(a.ref)) : uid();
        const v = { type: a.type, color: color(a.color, a.type === 'note' ? ACCENTS[2] : 'ink'), pos: (pos += 1000) };
        if (a.text !== undefined) v.text = text(a.text, 'text', 2000);
        if (a.type === 'line' || a.type === 'arrow') {
          if (a.from) v.from = shape(a.from);
          if (a.to) v.to = shape(a.to);
          if (!(v.from && v.to) && [a.x, a.y, a.x2, a.y2].some((c) => c === undefined) && !(v.from || v.to)) throw new ToolError(`${a.type} needs from/to or x, y, x2, y2`);
          v.x = num(a.x ?? 0, 'x');
          v.y = num(a.y ?? 0, 'y');
          v.w = num((a.x2 ?? a.x ?? 0) - (a.x ?? 0), 'x2');
          v.h = num((a.y2 ?? a.y ?? 0) - (a.y ?? 0), 'y2');
        } else if (a.type === 'pen') {
          const pts = Array.isArray(a.points) ? a.points : [];
          if (pts.length < 2 || pts.length > 2000) throw new ToolError('pen needs 2 to 2000 points');
          const flat = pts.map((p, i) => [num(p?.[0], `points[${i}]`), num(p?.[1], `points[${i}]`)]);
          const mx = Math.min(...flat.map((p) => p[0]));
          const my = Math.min(...flat.map((p) => p[1]));
          Object.assign(v, { x: mx, y: my, w: Math.max(...flat.map((p) => p[0])) - mx, h: Math.max(...flat.map((p) => p[1])) - my, pts: flat.flatMap((p) => [p[0] - mx, p[1] - my]) });
        } else {
          if (a.type === 'image') {
            if (!isHttpsUrl(a.url)) throw new ToolError('image needs an https url');
            v.url = a.url;
          }
          if (a.type === 'wire') {
            if (!Object.hasOwn(WIRE_KINDS, a.kind)) throw new ToolError(`wire needs a kind: ${Object.keys(WIRE_KINDS).join(', ')}`);
            v.kind = a.kind;
          }
          if (a.type === 'html') v.html = page(a.html);
          const [dw, dh] = a.type === 'wire' ? WIRE_KINDS[a.kind] : SHAPE_SIZE[a.type];
          v.w = a.w === undefined ? dw : Math.max(10, num(a.w, 'w'));
          v.h = a.h === undefined ? dh : Math.max(10, num(a.h, 'h'));
          if (a.x === undefined || a.y === undefined) {
            v.x = left + (slot % 5) * 220;
            v.y = bottom + Math.floor(slot / 5) * 180;
            slot++;
          } else {
            v.x = num(a.x, 'x');
            v.y = num(a.y, 'y');
          }
        }
        ops.push({ k: 'shape:' + id, v });
        added.push(a.ref ? `${a.ref}=[${id}]` : `[${id}]`);
      }
      for (const u of many(args.update)) {
        const id = shape(u.shape);
        const p = {};
        for (const f of ['x', 'y', 'w', 'h']) if (u[f] !== undefined) p[f] = num(u[f], f);
        if (u.text !== undefined) p.text = u.text === '' ? null : text(u.text, 'text', 2000);
        if (u.html !== undefined) {
          if (b.shapes.find((s) => s.id === id)?.type !== 'html') throw new ToolError(`[${id}] is not an html shape`);
          p.html = page(u.html);
        }
        if (u.color !== undefined) p.color = color(u.color);
        if (u.from !== undefined) p.from = u.from === '' ? null : shape(u.from);
        if (u.to !== undefined) p.to = u.to === '' ? null : shape(u.to);
        ops.push({ k: 'shape:' + id, p: changes(p, 'shape') });
      }
      for (const ref of many(args.delete)) ops.push({ k: 'shape:' + shape(ref), d: 1 });
      if (!ops.length) throw new ToolError('nothing to draw');
      const parts = [added.length && `added ${added.join(', ')}`, many(args.update).length && `updated ${many(args.update).length}`, many(args.delete).length && `deleted ${many(args.delete).length}`];
      return done(`Whiteboard: ${parts.filter(Boolean).join('; ')}.`);
    }
    case 'delete': {
      switch (args.what) {
        case 'card': {
          const c = card(args.ref);
          ops.push({ k: 'card:' + c.id, d: 1 });
          log(`a supprimé la carte ${quote(c.title)}`);
          return done(`Deleted card ${quote(c.title)}.`);
        }
        case 'list': {
          const list = find(b.lists, args.ref, 'list', listTitle);
          const cards = b.cards.filter((c) => c.list === list.id);
          ops.push(...cards.map((c) => ({ k: 'card:' + c.id, d: 1 })), { k: 'list:' + list.id, d: 1 });
          log(`a supprimé la liste ${quote(list.title)}`);
          return done(`Deleted list ${quote(list.title)} and its ${cards.length} cards.`);
        }
        case 'label':
        case 'member': {
          const x = find(args.what === 'label' ? b.labels : b.members, args.ref, args.what);
          ops.push({ k: `${args.what}:${x.id}`, d: 1 });
          return done(`Deleted ${args.what} ${quote(x.name)}.`);
        }
        case 'comment':
        case 'checklist_item': {
          const c = card();
          const field = args.what === 'comment' ? 'comments' : 'checks';
          const items = Object.entries(c[field] || {}).map(([id, x]) => ({ id, ...x }));
          const x = find(items, args.ref, args.what.replace('_', ' '), itemText);
          ops.push({ k: 'card:' + c.id, p: { [field]: { [x.id]: null } } });
          return done(`Deleted the ${args.what.replace('_', ' ')} from ${quote(c.title)}.`);
        }
        default:
          throw new ToolError('what must be card, list, label, member, comment or checklist_item');
      }
    }
    default:
      throw new ToolError(`unknown tool ${name}`);
  }
}

/** Answers one HTTP request to /mcp. `board` is the Durable Object, `me` the member or null, `body` the request body read by the Worker (size-capped). */
export async function handleMcp(board, request, me, body) {
  // Stateless: the session id handed out at `initialize` is just the assistant's name, so every
  // later request says who is calling. Plain JSON-RPC without a session counts as « IA ».
  let ai = 'IA';
  try {
    ai = aiName(decodeURIComponent(request.headers.get('Mcp-Session-Id') || '')) || 'IA';
  } catch {}
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let msg;
  try {
    msg = JSON.parse(body);
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, { status: 400 });
  }
  const init = [msg].flat().find((m) => m?.method === 'initialize');
  const headers = init ? { 'Mcp-Session-Id': encodeURIComponent(aiName(init.params?.clientInfo?.name)) } : {};
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => answer(board, m, me, ai)))).filter(Boolean);
    return out.length ? Response.json(out, { headers }) : new Response(null, { status: 202, headers });
  }
  const out = await answer(board, msg, me, ai);
  return out ? Response.json(out, { headers }) : new Response(null, { status: 202, headers });
}

async function answer(board, msg, me, ai) {
  if (msg?.id === undefined) return null; // a notification: nothing to say back
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'tralalero', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      const args = isPlain(msg.params?.arguments) ? msg.params.arguments : {};
      try {
        const out = run(board, name, args, me, ai);
        if (typeof out === 'string') return ok({ content: [{ type: 'text', text: out }] });
        const error = opsError(out.ops);
        if (error) throw new ToolError(error);
        board.commit(out.ops);
        return ok({ content: [{ type: 'text', text: out.reply }] });
      } catch (error) {
        // Reported to the assistant, so it can correct its call, rather than failing the request.
        if (!(error instanceof ToolError) && !/row too large/.test(error.message)) console.error('mcp', name, error);
        return ok({ content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true });
      }
    }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
  }
}
