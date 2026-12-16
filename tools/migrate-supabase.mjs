// One-off: copies the boards of the old Supabase version into the new backend.
//
//   node tools/migrate-supabase.mjs https://tralalero.<you>.workers.dev
//   node tools/migrate-supabase.mjs https://tralalero.<you>.workers.dev --file boards.json
//
// Without --file it reads the `boards` table of the old project, which must be
// running: restore it from the Supabase dashboard first if it was paused.
// With --file it reads a JSON array of rows ({ id, board_data, settings }), e.g.
// exported from the dashboard. Boards keep their 6-character code, so existing
// links keep working. Boards that already exist on the target are left untouched.
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { KEY_RE } from '../public/js/ops.js';
import { BOARD_CODE, COLOR_KEYS, initials, isHex, isHttpUrl, toLocalInput } from '../public/js/lib.js';

// The old project's address and public (anon) key, as in legacy/js: SUPABASE_URL=… SUPABASE_KEY=… node tools/migrate-supabase.mjs …
const { SUPABASE_URL, SUPABASE_KEY } = process.env;

/** Converts one old board (its `board_data` and `settings` columns) into rows for the new backend. */
export function convertBoard(boardData, settings) {
  const rows = { meta: { title: String(settings?.boardTitle || 'Sans titre') } };
  const taken = new Set();
  // Old ids are reused when they are valid keys, so re-running gives the same result.
  const key = (kind, id, index) => {
    let k = `${kind}:${id}`;
    if (!KEY_RE.test(k) || taken.has(k)) k = `${kind}:x${index}-${taken.size}`;
    taken.add(k);
    return k;
  };
  const stamp = (value, index) => {
    const ms = Date.parse(value) || index;
    return { ms, id: ms.toString(36).padStart(9, '0') + String(index).padStart(4, '0') };
  };
  const color = (name) => (COLOR_KEYS.includes(name) ? name : 'slate');

  const labelIds = new Map();
  const memberIds = new Map();
  (settings?.labels || []).forEach((label, i) => {
    const k = key('label', label.id, i);
    labelIds.set(label.id, k.slice(6));
    rows[k] = { name: String(label.name || 'Sans nom'), color: color(label.colorName), pos: (i + 1) * 1000 };
  });
  (settings?.members || []).forEach((member, i) => {
    const k = key('member', member.id, i);
    const name = String(member.name || 'Sans nom');
    memberIds.set(member.id, k.slice(7));
    rows[k] = { name, initials: String(member.initials || initials(name)).slice(0, 2), color: color(member.colorName), pos: (i + 1) * 1000 };
  });
  const author = (id) => (memberIds.has(id) ? { by: memberIds.get(id) } : {});
  const idSet = (ids, known) => {
    const kept = (ids || []).map((id) => known.get(id)).filter(Boolean);
    return kept.length ? Object.fromEntries(kept.map((id) => [id, true])) : null;
  };

  let entry = 0; // keeps chat and activity ids unique and ordered
  const act = (item, cardId) => {
    const { ms, id } = stamp(item.timestamp, entry++);
    rows[`act:${id}`] = { text: String(item.action || ''), ts: ms, ...author(item.authorId), ...(cardId && { card: cardId }) };
  };

  (boardData || []).forEach((list, listIndex) => {
    const listKey = key('list', list.id, listIndex);
    const listId = listKey.slice(5);
    rows[listKey] = { title: String(list.title || 'Sans titre'), pos: (listIndex + 1) * 1000, ...(isHex(list.accentColor) && { accent: list.accentColor }) };

    (list.cards || []).forEach((card, cardIndex) => {
      const cardKey = key('card', card.id, cardIndex);
      const cardId = cardKey.slice(5);
      const row = { list: listId, pos: (cardIndex + 1) * 1000, title: String(card.content || 'Sans titre') };
      if (card.description) row.desc = String(card.description);
      if (toLocalInput(card.dueDate)) row.due = toLocalInput(card.dueDate);
      if (isHttpUrl(card.coverImage)) row.cover = { url: card.coverImage };
      else if (isHex(card.coverColor)) row.cover = { color: card.coverColor };
      const labels = idSet(card.labels, labelIds);
      if (labels) row.labels = labels;
      const members = idSet(card.members, memberIds);
      if (members) row.members = members;

      const checks = {};
      (card.checklists || []).forEach((check, i) => {
        if (check?.text) checks[`k${i}`] = { text: String(check.text), done: Boolean(check.completed), pos: (i + 1) * 1000 };
      });
      if (Object.keys(checks).length) row.checks = checks;

      const comments = {};
      (card.comments || []).forEach((comment, i) => {
        if (comment?.text) comments[`c${i}`] = { text: String(comment.text), ts: Date.parse(comment.timestamp) || i, ...author(comment.authorId) };
      });
      if (Object.keys(comments).length) row.comments = comments;

      rows[cardKey] = row;
      (card.activity || []).forEach((item) => act(item, cardId));
    });
  });

  (settings?.activityLog || []).forEach((item) => act(item));
  (settings?.chat || []).forEach((message) => {
    if (!message?.text) return;
    const { ms, id } = stamp(message.timestamp, entry++);
    rows[`chat:${id}`] = { text: String(message.text), ts: ms, client: String(message.clientId || 'legacy'), ...author(message.authorId) };
  });
  return rows;
}

async function main() {
  const [target, flag, file] = process.argv.slice(2);
  if (!target?.startsWith('http')) {
    console.error('Usage: node tools/migrate-supabase.mjs <new site url> [--file rows.json]');
    process.exit(1);
  }

  let boards;
  if (flag === '--file') {
    boards = JSON.parse(readFileSync(file, 'utf8'));
  } else {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Set SUPABASE_URL and SUPABASE_KEY (the old project\'s anon key), or use --file.');
      process.exit(1);
    }
    const res = await fetch(`${SUPABASE_URL}/rest/v1/boards?select=id,board_data,settings`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    }).catch((error) => {
      console.error(`Cannot reach ${SUPABASE_URL} (${error.cause?.code || error.message}).`);
      console.error('The Supabase project is probably paused: restore it from the dashboard, or pass --file.');
      process.exit(1);
    });
    if (!res.ok) {
      console.error(`Supabase answered ${res.status}: ${await res.text()}`);
      process.exit(1);
    }
    boards = await res.json();
  }

  const count = { copied: 0, skipped: 0, failed: 0 };
  for (const board of boards) {
    const id = String(board.id || '').toUpperCase();
    if (!BOARD_CODE.test(id)) {
      console.log(`- ${board.id}: skipped, not a 6-character code`);
      count.skipped++;
      continue;
    }
    const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value); // CSV exports keep JSON as text
    const rows = convertBoard(parse(board.board_data), parse(board.settings));
    const res = await fetch(new URL(`/api/boards/${id}`, target), { method: 'PUT', body: JSON.stringify({ rows }) });
    if (res.status === 201) {
      console.log(`✓ ${id}: ${rows.meta.title} (${Object.keys(rows).filter((k) => k.startsWith('card:')).length} cards)`);
      count.copied++;
    } else if (res.status === 409) {
      console.log(`- ${id}: already there, left untouched`);
      count.skipped++;
    } else {
      console.log(`✗ ${id}: ${res.status} ${await res.text()}`);
      count.failed++;
    }
  }
  console.log(`\n${count.copied} copied, ${count.skipped} skipped, ${count.failed} failed.`);
  if (count.failed) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
