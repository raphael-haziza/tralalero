// Checks for the Bilan figures, the Markdown export, merge-request links and « Bloqué » in JSON import/export, list limits, copy dates, mentions and unread counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOp, opsError } from '../public/js/ops.js';
import { byPos, fmtCopy, listLimit, limitActivity, blockActivity, findMentions, mentionParts, mentionQuery, unreadChat, incomingMessages } from '../public/js/lib.js';
import { planImport, exportBoard, exportMarkdown } from '../public/js/import.js';
import { listRoles, moves, boardStats, fmtDuration } from '../public/js/stats.js';

// The slice of store.derive() these features read: acts newest first, like the app.
function boardOf(rows) {
  const board = { title: rows.get('meta')?.title || '', lists: [], cards: new Map(), labels: [], members: [], chat: [], acts: [], labelById: new Map(), memberById: new Map() };
  const lists = new Map();
  for (const [key, row] of rows) {
    const [type, id] = key.split(':');
    if (type === 'list') lists.set(id, { id, ...row, cards: [] });
    else if (type === 'card') board.cards.set(id, { id, ...row });
    else if (type === 'label') board.labels.push({ id, ...row });
    else if (type === 'member') board.members.push({ id, ...row });
    else if (type === 'act') board.acts.push({ id, ...row });
    else if (type === 'chat') board.chat.push({ id, ...row });
  }
  for (const card of board.cards.values()) lists.get(card.list)?.cards.push(card);
  board.lists = [...lists.values()].sort(byPos);
  board.lists.forEach((list) => list.cards.sort(byPos));
  board.labels.sort(byPos).forEach((l) => board.labelById.set(l.id, l));
  board.members.sort(byPos).forEach((m) => board.memberById.set(m.id, m));
  board.acts.sort((a, b) => (a.id < b.id ? 1 : -1));
  return board;
}

const H = 36e5;
const DAY0 = Date.parse('2026-12-14T08:00:00Z'); // a Monday, 9:00 in Paris
const at = (hours) => DAY0 + hours * H;
let seq = 0;
const act = (hours, v) => [`act:${String(++seq).padStart(6, '0')}`, { ts: at(hours), ...v }];

/** A week-like board: four lists, three members, moves in both the old (text) and new (`to`) formats. */
function sample() {
  seq = 0;
  return new Map([
    ['meta', { title: 'SAE 3.01' }],
    ['list:todo', { title: 'À faire', pos: 1000 }],
    ['list:doing', { title: 'En cours', pos: 2000 }],
    ['list:rev', { title: 'Revue de code', pos: 3000 }],
    ['list:done', { title: 'Terminé', pos: 4000 }],
    ['label:dev', { name: 'Dev', color: 'blue', pos: 1000 }],
    ['member:marie', { name: 'Marie', initials: 'M', color: 'red', pos: 1000 }],
    ['member:paul', { name: 'Paul', initials: 'P', color: 'blue', pos: 2000 }],
    ['member:ines', { name: 'Inès', initials: 'I', color: 'teal', pos: 3000 }],
    ['card:a', { list: 'done', pos: 1000, title: 'API', at: at(0), members: { marie: true, paul: true }, labels: { dev: true }, mr: 'https://gitlab.com/iut/sae/-/merge_requests/12', checks: { k1: { text: 'Routes', done: true, pos: 1 }, k2: { text: 'Tests', done: false, pos: 2 } }, comments: { c1: { text: 'MR prête\nà relire', ts: at(20), by: 'marie', ai: 'Claude' } }, due: '2026-12-18T17:00' }],
    ['card:b', { list: 'done', pos: 2000, title: 'Login', at: at(0), members: { paul: true } }],
    ['card:c', { list: 'rev', pos: 1000, title: 'Charte', at: at(1), members: { ines: true } }],
    ['card:d', { list: 'doing', pos: 1000, title: 'BDD', at: at(26) }],
    ['card:e', { list: 'todo', pos: 1000, title: 'Docs', at: at(27) }],
    // a: old text-only rows (written before `to` existed); b: new rows, one of them a multi-card move.
    act(0, { text: 'a créé la carte « API »', by: 'marie', card: 'a' }),
    act(2, { text: 'a déplacé « API » vers « En cours »', by: 'marie', card: 'a' }),
    act(10, { text: 'a déplacé « API » vers « Revue de code »', by: 'marie', card: 'a' }),
    act(14, { text: 'a déplacé « API » vers « Terminé »', by: 'paul', card: 'a', ai: 'Claude' }),
    act(3, { text: 'a déplacé 2 cartes vers « En cours »', by: 'paul', to: 'doing', cards: ['b', 'c'] }),
    act(24, { text: 'a déplacé « Login » vers « Revue de code »', by: 'paul', card: 'b', to: 'rev' }),
    act(28, { text: 'a déplacé « Login » vers « Terminé »', by: 'paul', card: 'b', to: 'done' }),
    act(30, { text: 'a déplacé « Charte » vers « Revue de code »', by: 'ines', card: 'c', to: 'rev' }),
    act(31, { text: 'a déplacé « Fantôme » vers « Terminé »', card: 'gone' }), // a deleted card
    ['chat:x1', { text: 'Secret de l’équipe', ts: at(5), by: 'marie', client: 'z' }],
  ]);
}

test('stats: list roles by title, with the last list as done when none says so', () => {
  const roles = listRoles(boardOf(sample()).lists);
  assert.deepEqual([[...roles.doing], [...roles.review], [...roles.done]], [['doing'], ['rev'], ['done']]);
  const plain = listRoles([{ id: 'x', title: 'Idées' }, { id: 'y', title: 'Parcours' }, { id: 'z', title: 'Archive' }]);
  assert.deepEqual([[...plain.doing], [...plain.done]], [[], ['z']], '« Parcours » is not « cours »; the last list is done');
  assert.deepEqual([...listRoles([{ id: 'l', title: 'In progress' }, { id: 'v', title: 'Livré' }]).done], ['v']);
});

test('stats: moves read both the old text format and the new `to` field', () => {
  const board = boardOf(sample());
  const all = moves(board.acts, board.lists);
  assert.deepEqual(all.filter((m) => m.card === 'a').map((m) => m.to), ['doing', 'rev', 'done'], 'old rows matched by list title');
  assert.deepEqual(all.filter((m) => m.ts === at(3)).map((m) => m.card), ['b', 'c'], 'a multi-card move counts for each card');
  assert.ok(!all.some((m) => m.ts === at(0)), 'card creation is not a move');
});

test('stats: figures, burn-up, per member and cards stuck in review', () => {
  const now = at(60); // Wednesday 21:00 in Paris
  const s = boardStats(boardOf(sample()), now);
  assert.deepEqual([s.total, s.done, s.doing, s.review], [5, 2, 1, 1]);
  // API: En cours at 2 h, done at 14 h → 12 h. Login: En cours at 3 h, done at 28 h → 25 h.
  assert.equal(s.cycle, 18.5 * H);
  // API: 4 h in review; Login: 4 h. Charte is still there, so it is not averaged in.
  assert.equal(s.inReview, 4 * H);
  assert.deepEqual(s.days.map((d) => [d.day, d.finished, d.done, d.total]), [
    ['2026-12-14', 1, 1, 3],
    ['2026-12-15', 1, 2, 5],
    ['2026-12-16', 0, 2, 5],
  ]);
  assert.deepEqual(s.byMember.map((m) => [m.member.name, m.done]), [['Paul', 2], ['Marie', 1], ['Inès', 0]], 'a shared card counts for each member');
  assert.deepEqual(s.stuck.map((x) => [x.card.title, x.since]), [['Charte', at(30)]]);
  assert.equal(boardStats(boardOf(sample()), at(40)).stuck.length, 0, 'under 24 h in review is fine');
  assert.equal(s.finishedAt.get('a'), at(14));
});

test('stats: a board with no history, and one whose done cards lost their moves', () => {
  const empty = boardStats(boardOf(new Map([['meta', { title: 'Vide' }], ['list:l', { title: 'À faire', pos: 1 }]])), at(0));
  assert.deepEqual([empty.total, empty.days.length, empty.cycle, empty.inReview], [0, 0, null, null]);
  // The server keeps the newest 300 activity rows: a finished card may have no recorded arrival.
  const rows = new Map([['meta', {}], ['list:t', { title: 'Terminé', pos: 1 }], ['card:x', { list: 't', pos: 1, title: 'X', at: at(0) }]]);
  const s = boardStats(boardOf(rows), at(30));
  assert.deepEqual([s.done, s.days[0].finished, s.finishedAt.size], [1, 1, 0], 'counted as done when created, with no « Terminé le »');
});

test('fmtDuration', () => {
  assert.equal(fmtDuration(null), '-');
  assert.equal(fmtDuration(20 * 6e4), '20 min');
  assert.equal(fmtDuration(5 * H), '5 h');
  assert.equal(fmtDuration(52 * H), '2 j 4 h');
  assert.equal(fmtDuration(47.8 * H), '2 j');
});

test('Markdown export: lists, cards, comments and history, never the chat', () => {
  const md = exportMarkdown(boardOf(sample()), Date.parse('2027-01-05T13:30:00Z'));
  assert.match(md, /^# SAE 3\.01\n\nExporté de Tralalero le 5 janv\. 2027, 14 h 30\.\n/);
  assert.match(md, /\n## À faire \(1\)\n\n### Docs\n/);
  assert.ok(md.includes(`### API

- Étiquettes : Dev
- Responsables : Marie, Paul
- Échéance : 18 déc. 2026, 17 h 00
- Sous-tâches : 1/2
- Merge request : [!12](https://gitlab.com/iut/sae/-/merge_requests/12)
- Terminé le 14 déc. 2026, 23 h 00

**Commentaires**

- **Claude (Marie)**, 15 déc. 2026, 5 h 00 : MR prête
  à relire
`), md);
  const history = md.slice(md.indexOf('## Historique'));
  assert.match(history, /^## Historique\n\n- 14 déc\. 2026, 9 h 00 · Marie a créé la carte « API »\n- 14 déc\. 2026, 11 h 00 · Marie a déplacé « API » vers « En cours »\n/, 'oldest first, Paris time');
  assert.match(history, /· Claude \(Paul\) a déplacé « API » vers « Terminé »/);
  assert.match(history, /· Anonyme a déplacé « Fantôme »/);
  assert.ok(!md.includes('Secret'), 'the team chat stays private');
});

test('merge requests: exported as mergeRequest and imported back', () => {
  const rows = sample();
  const exported = exportBoard(boardOf(rows));
  const api = exported.columns.find((c) => c.title === 'Terminé').cards.find((c) => c.content === 'API');
  assert.equal(api.mergeRequest, 'https://gitlab.com/iut/sae/-/merge_requests/12');
  assert.ok(!('mergeRequest' in exported.columns[0].cards[0]), 'cards without one export no field');

  const fresh = new Map([['meta', { title: 'Copie' }]]);
  const plan = planImport(
    [...exported.columns.flatMap((c) => c.cards.map((card) => ({ ...card, list: c.title }))), { content: 'Mauvais lien', merge_request: 'javascript:alert(1)' }, { content: 'Alias', merge_request: 'http://git.local/mr/3' }],
    boardOf(fresh),
  );
  assert.equal(opsError(plan.ops), null);
  plan.ops.forEach((op) => applyOp(fresh, op));
  const cards = [...boardOf(fresh).cards.values()];
  assert.equal(cards.find((c) => c.title === 'API').mr, 'https://gitlab.com/iut/sae/-/merge_requests/12');
  assert.equal(cards.find((c) => c.title === 'Mauvais lien').mr, undefined, 'only http(s) links are kept');
  assert.equal(cards.find((c) => c.title === 'Alias').mr, 'http://git.local/mr/3');
});

test('stats: moves kept on the card survive the activity cap, without double counting', () => {
  const rows = new Map([
    ['meta', {}],
    ['list:d', { title: 'En cours', pos: 1 }],
    ['list:t', { title: 'Terminé', pos: 2 }],
    // No activity rows at all: only the card's own history.
    ['card:x', { list: 't', pos: 1, title: 'X', at: at(0), moves: { a: { to: 'd', ts: at(2) }, b: { to: 't', ts: at(5) } } }],
    // The same move both on the card and in the log, stamped a few ms apart.
    ['card:y', { list: 't', pos: 2, title: 'Y', at: at(0), moves: { c: { to: 't', ts: at(6) + 3 } } }],
    act(6, { text: 'a déplacé « Y » vers « Terminé »', card: 'y', to: 't' }),
  ]);
  const board = boardOf(rows);
  const s = boardStats(board, at(30));
  assert.equal(s.finishedAt.get('x'), at(5));
  assert.equal(s.cycle, 3 * H);
  assert.equal(moves(board.acts, board.lists, [...board.cards.values()]).filter((m) => m.card === 'y').length, 1);
});

/** A board with two blocked cards (one without a reason) and one that is not. */
function blockedSample() {
  return new Map([
    ['meta', { title: 'Bloquées' }],
    ['list:a', { title: 'En cours', pos: 1 }],
    ['card:x', { list: 'a', pos: 1, title: 'API', at: at(0), blocked: { reason: 'attend le serveur', since: at(30) } }],
    ['card:y', { list: 'a', pos: 2, title: 'Maquette', at: at(0), blocked: { reason: '', since: at(5) } }],
    ['card:z', { list: 'a', pos: 3, title: 'Libre', at: at(0) }],
  ]);
}

test('stats: blocked cards, longest blocked first', () => {
  const s = boardStats(boardOf(blockedSample()), at(48));
  assert.deepEqual(s.blocked.map(({ card, since, reason }) => [card.id, since, reason]), [['y', at(5), ''], ['x', at(30), 'attend le serveur']]);
  assert.deepEqual(boardStats(boardOf(sample()), at(48)).blocked, [], 'none on a board that never used it');
});

test('blocked: in the Markdown export, and round-tripped by the JSON export', () => {
  const rows = blockedSample();
  const md = exportMarkdown(boardOf(rows), at(48));
  assert.match(md, /### API\n\n- Bloquée depuis 15 déc\. 2026, 15 h 00 : attend le serveur\n/);
  assert.match(md, /### Maquette\n\n- Bloquée depuis 14 déc\. 2026, 14 h 00\n/);
  assert.doesNotMatch(md, /### Libre\n\n- Bloquée/);

  const exported = exportBoard(boardOf(rows));
  const [api, maquette, libre] = exported.columns[0].cards;
  assert.deepEqual(api.blocked, { reason: 'attend le serveur', since: at(30) });
  assert.ok(!('blocked' in libre), 'cards that are not blocked export no field');

  const fresh = new Map([['meta', { title: 'Copie' }]]);
  const plan = planImport([...exported.columns[0].cards.map((card) => ({ ...card, list: 'En cours' })), { content: 'Raison seule', blocked: 'pas de clé' }, { content: 'Non', blocked: false }], boardOf(fresh));
  assert.equal(opsError(plan.ops), null);
  plan.ops.forEach((op) => applyOp(fresh, op));
  const cards = new Map([...boardOf(fresh).cards.values()].map((c) => [c.title, c]));
  assert.deepEqual(cards.get('API').blocked, api.blocked);
  assert.deepEqual(cards.get('Maquette').blocked, maquette.blocked);
  assert.equal(cards.get('Raison seule').blocked.reason, 'pas de clé');
  assert.equal(cards.get('Libre').blocked, undefined);
  assert.equal(cards.get('Non').blocked, undefined);
  assert.equal(blockActivity('API', true), 'a marqué « API » comme bloquée');
  assert.equal(blockActivity('API', false), 'a débloqué « API »');
});

test('list limits: only positive whole numbers count', () => {
  assert.equal(listLimit({ limit: 3 }), 3);
  for (const limit of [undefined, null, 0, -2, 2.5, '3']) assert.equal(listLimit({ limit }), null, String(limit));
  assert.equal(limitActivity('Revue', 1), 'a limité la liste « Revue » à 1 carte');
  assert.equal(limitActivity('Revue', 3), 'a limité la liste « Revue » à 3 cartes');
  assert.equal(limitActivity('Revue', null), 'a retiré la limite de la liste « Revue »');
});

test('automatic copies are named by when they were taken', () => {
  const now = new Date(2027, 0, 6, 15, 20).getTime(); // a Wednesday afternoon, local time
  assert.equal(fmtCopy(new Date(2027, 0, 6, 14).getTime(), now), 'aujourd’hui 14 h');
  assert.equal(fmtCopy(new Date(2027, 0, 5, 18, 5).getTime(), now), 'hier 18 h 05');
  assert.equal(fmtCopy(new Date(2027, 0, 4, 23).getTime(), now), 'lun. 4 janv.');
});

const people = [
  { id: 'a', name: 'Marie' },
  { id: 'b', name: 'Marie Curie' },
  { id: 'c', name: 'Inès' },
];

test('mentions: names after @, longest first, not inside addresses', () => {
  assert.deepEqual(findMentions('Salut @inès et @Marie Curie, voir mail@Inès.fr', people), { c: true, b: true });
  assert.deepEqual(findMentions('@Marie: tu relis ?', people), { a: true });
  assert.equal(findMentions('personne ici, @Bob', people), undefined);
  assert.deepEqual(mentionParts('Merci @Inès !', { c: true }, people), ['Merci ', { member: people[2], text: '@Inès' }, ' !']);
  assert.deepEqual(mentionParts('Merci @Inès !', undefined, people), ['Merci @Inès !'], 'only the members the row mentions become chips');
});

test('mentions: the @ suggestions follow what is typed before the caret', () => {
  assert.deepEqual(mentionQuery('ok @', people).members.map((m) => m.id), ['a', 'b', 'c']);
  assert.deepEqual(mentionQuery('ok @mar', people), { at: 3, members: [people[0], people[1]] });
  assert.deepEqual(mentionQuery('ok @cur', people).members, [people[1]], 'any word of the name');
  assert.equal(mentionQuery('mail@m', people), null);
  assert.equal(mentionQuery('ok @zz', people), null);
});

test('unread: messages after the read mark from other devices, mentions of me apart', () => {
  const chat = [
    { id: '1', client: 'x', text: 'vieux' },
    { id: '2', client: 'me', text: 'le mien' },
    { id: '3', client: 'x', text: '@Inès', mentions: { c: true } },
    { id: '4', client: 'y', text: 'salut' },
  ];
  assert.deepEqual(unreadChat(chat, '1', 'c', 'me'), { count: 2, mentions: 1 });
  assert.deepEqual(unreadChat(chat, '4', 'c', 'me'), { count: 0, mentions: 0 });
  assert.deepEqual(unreadChat(chat, '', undefined, 'me'), { count: 3, mentions: 0 });
});

test('incoming messages: new chat rows and comments from others, for notifications', () => {
  const ops = [
    { k: 'chat:1', v: { text: 'hello', client: 'x', mentions: { c: true } } },
    { k: 'chat:2', v: { text: 'mine', client: 'me' } },
    { k: 'card:k', p: { comments: { q: { text: 'à relire @Inès', by: 'a', mentions: { c: true } }, r: null } } },
    { k: 'card:k', p: { comments: { s: { text: 'my own', by: 'c' } } } },
    { k: 'card:k', p: { comments: { t: { text: 'my AI', by: 'c', ai: 'Claude' } } } },
    { k: 'card:k', p: { title: 'x' } },
    { k: 'chat:3', d: 1 },
  ];
  assert.deepEqual(
    incomingMessages(ops, 'c', 'me').map((x) => [x.row.text, x.card]),
    [['hello', undefined], ['à relire @Inès', 'k'], ['my AI', 'k']],
  );
});
