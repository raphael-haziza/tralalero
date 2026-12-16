// Checks for the pure logic: op semantics, the optimistic replica, ordering, import/export, migration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { applyOp, mergePatch, opsError, toBatches, MAX_MESSAGE } from '../public/js/ops.js';
import { createReplica } from '../public/js/replica.js';
import { between, byPos, initials, isDoneTitle, isHttpsUrl, toLocalInput, wallpaperOf, WALLPAPERS } from '../public/js/lib.js';
import { planImport, exportBoard, describePlan } from '../public/js/import.js';
import { convertBoard } from '../tools/migrate-supabase.mjs';

// The slice of store.derive() that import/export read.
function boardOf(rows) {
  const board = { title: rows.get('meta')?.title || '', lists: [], cards: new Map(), labels: [], members: [], labelById: new Map(), memberById: new Map() };
  const lists = new Map();
  for (const [key, row] of rows) {
    const [type, id] = key.split(':');
    if (type === 'list') lists.set(id, { id, ...row, cards: [] });
    else if (type === 'card') board.cards.set(id, { id, ...row });
    else if (type === 'label') board.labels.push({ id, ...row });
    else if (type === 'member') board.members.push({ id, ...row });
  }
  for (const card of board.cards.values()) lists.get(card.list)?.cards.push(card);
  board.lists = [...lists.values()].sort(byPos);
  board.lists.forEach((list) => list.cards.sort(byPos));
  board.labels.sort(byPos).forEach((l) => board.labelById.set(l.id, l));
  board.members.sort(byPos).forEach((m) => board.memberById.set(m.id, m));
  return board;
}
const apply = (rows, ops) => ops.forEach((op) => applyOp(rows, op));

test('mergePatch follows RFC 7396', () => {
  assert.deepEqual(mergePatch({ a: 1, b: { c: 2, d: 3 } }, { b: { c: null, e: 4 }, f: 5 }), { a: 1, b: { d: 3, e: 4 }, f: 5 });
  assert.deepEqual(mergePatch({ a: [1, 2] }, { a: [3] }), { a: [3] }, 'arrays are replaced, not merged');
  assert.deepEqual(mergePatch(undefined, { a: { b: null, c: 1 } }), { a: { c: 1 } });
  const target = { a: { b: 1 } };
  mergePatch(target, { a: { b: 2 } });
  assert.equal(target.a.b, 1, 'the target is not mutated');
  assert.equal({}.polluted, undefined);
  mergePatch({}, JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.equal({}.polluted, undefined, '__proto__ is ignored');
});

test('ops: set, patch, delete, and no resurrection by patch', () => {
  const rows = new Map();
  apply(rows, [{ k: 'card:a', v: { title: 'A' } }, { k: 'card:a', p: { labels: { x: true } } }]);
  assert.deepEqual(rows.get('card:a'), { title: 'A', labels: { x: true } });
  apply(rows, [{ k: 'card:a', d: 1 }, { k: 'card:a', p: { title: 'ghost' } }]);
  assert.equal(rows.has('card:a'), false);
});

test('opsError accepts well-formed batches only', () => {
  assert.equal(opsError([{ k: 'meta', p: { title: 'x' } }, { k: 'card:a-B_1', v: {} }, { k: 'list:a', d: 1 }]), null);
  for (const bad of [null, [], [{ k: 'meta', d: 1 }], [{ k: 'card:', v: {} }], [{ k: 'x:1', v: {} }], [{ k: 'card:a' }], [{ k: 'card:a', v: [] }], [{ k: 'card:a', v: {}, d: 1 }], [{ k: 'card:a b', v: {} }]]) {
    assert.notEqual(opsError(bad), null, JSON.stringify(bad));
  }
});

test('replica: pending edits stay on top of what the server sends', () => {
  const r = createReplica();
  r.reset({ 'card:a': { title: 'A', list: 'l1' } });
  r.push({ id: 'mine', ops: [{ k: 'card:a', p: { title: 'Mine' } }] });
  assert.equal(r.view.get('card:a').title, 'Mine');

  // Someone else's edit, sequenced by the server before ours.
  r.receive({ t: 'ops', id: 'theirs', ops: [{ k: 'card:a', p: { title: 'Theirs', list: 'l2' } }] });
  assert.deepEqual(r.view.get('card:a'), { title: 'Mine', list: 'l2' }, 'their field lands, ours still wins where we edited');

  // Our echo: now confirmed, nothing pending.
  assert.equal(r.receive({ t: 'ops', id: 'mine', ops: [{ k: 'card:a', p: { title: 'Mine' } }] }), true);
  assert.equal(r.pending.length, 0);
  assert.deepEqual(r.view.get('card:a'), { title: 'Mine', list: 'l2' });
});

test('replica: a refused batch is rolled back; a snapshot replays what is still pending', () => {
  const r = createReplica();
  r.reset({ 'card:a': { title: 'A' } });
  r.push({ id: 'bad', ops: [{ k: 'card:a', p: { title: 'X' } }, { k: 'card:b', v: { title: 'B' } }] });
  r.receive({ t: 'err', id: 'bad' });
  assert.deepEqual(Object.fromEntries(r.view), { 'card:a': { title: 'A' } });

  r.push({ id: 'offline', ops: [{ k: 'card:c', v: { title: 'C' } }] });
  const resend = r.reset({ 'card:a': { title: 'A2' } }); // reconnection
  assert.deepEqual(resend.map((b) => b.id), ['offline']);
  assert.deepEqual(Object.fromEntries(r.view), { 'card:a': { title: 'A2' }, 'card:c': { title: 'C' } });

  // Deleted remotely while we still have an edit pending on it: the delete wins.
  r.push({ id: 'late', ops: [{ k: 'card:a', p: { title: 'late edit' } }] });
  r.receive({ t: 'ops', id: 'other', ops: [{ k: 'card:a', d: 1 }] });
  assert.equal(r.view.has('card:a'), false);
});

test('helpers', () => {
  assert.deepEqual(['https://a.b/c.png', 'http://a.b/c.png', 'javascript:x', 'https:// a'].map(isHttpsUrl), [true, false, false, false], 'images: https only');
  assert.deepEqual([WALLPAPERS.prisme, 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=2400&q=75&auto=format&fit=crop', 'p:nuit', undefined].map(wallpaperOf), ['p:prisme', 'p:prisme', 'p:nuit', undefined], 'Prisme by its old address is the bundled one');
  assert.equal(between(undefined, undefined), 1000);
  assert.equal(between(1000, undefined), 2000);
  assert.equal(between(undefined, 1000), 0);
  assert.equal(between(1000, 2000), 1500);
  assert.equal(initials('alice martin'), 'AM');
  assert.equal(initials('Zoé'), 'Z');
  assert.equal(initials(''), '?');
  for (const title of ['Fait !', 'Terminé', 'DONE', 'Tâches terminées', 'C\'est fini']) assert.ok(isDoneTitle(title), title);
  for (const title of ['À faire', 'En cours', 'Faites-le', 'Abandonné']) assert.ok(!isDoneTitle(title), title);
  assert.equal(toLocalInput('2031-05-01'), '2031-05-01T09:00');
  assert.equal(toLocalInput('2031-05-01T14:30:00'), '2031-05-01T14:30');
  assert.equal(toLocalInput('pas une date'), '');
});

test('import: creates lists, labels, members and cards; removes by name', () => {
  const rows = new Map(Object.entries({
    meta: { title: 'T' },
    'list:l1': { title: 'À faire', pos: 1000 },
    'label:u': { name: 'Urgent', color: 'red', pos: 1000 },
    'card:c1': { list: 'l1', pos: 1000, title: 'Salut ! 👋' },
  }));
  const plan = planImport(
    {
      remove: { cards: ['salut ! 👋'] },
      cards: [
        { content: 'Une', labels: ['URGENT', 'Nouveau'], members: ['Zoé'], dueDate: '2031-01-02', checklists: [{ text: 'x', done: true }, 'y'], color: 'bleu' },
        { title: 'Deux', list: 'Plus tard', listAccentColor: '#ff0000', image: 'https://example.com/a.png' },
        { nothing: true },
      ],
    },
    boardOf(rows),
  );
  assert.deepEqual(plan.summary, { cards: 2, lists: 1, labels: 1, members: 1, removed: 1 });
  assert.equal(describePlan(plan.summary).join(', '), '2 cartes, 1 nouvelle liste, 1 nouvelle étiquette, 1 nouveau membre, 1 suppression');
  assert.equal(opsError(plan.ops), null, 'the plan is a batch the server accepts');

  apply(rows, plan.ops);
  const board = boardOf(rows);
  assert.deepEqual(board.lists.map((l) => [l.title, l.cards.map((c) => c.title)]), [['À faire', ['Une']], ['Plus tard', ['Deux']]]);
  const [une] = board.lists[0].cards;
  assert.deepEqual(Object.keys(une.labels).map((id) => board.labelById.get(id).name).sort(), ['Nouveau', 'Urgent'], 'existing label reused, case-insensitively');
  assert.equal(une.due, '2031-01-02T09:00');
  assert.deepEqual(une.cover, { color: '#3b82f6' });
  assert.deepEqual(Object.values(une.checks).sort(byPos).map((c) => [c.text, c.done]), [['x', true], ['y', false]]);
  assert.equal(board.lists[1].accent, '#ff0000');
  assert.deepEqual(board.lists[1].cards[0].cover, { url: 'https://example.com/a.png' });
  assert.equal(board.members[0].initials, 'Z');

  assert.throws(() => planImport('nope', board));
  assert.deepEqual(describePlan(planImport([], board).summary), []);
});

test('export then import reproduces the board', () => {
  const rows = new Map(Object.entries({
    meta: { title: 'Projet' },
    'list:a': { title: 'À faire', pos: 1000, accent: '#22c55e' },
    'list:b': { title: 'Vide', pos: 2000 },
    'label:x': { name: 'Urgent', color: 'red', pos: 1000 },
    'member:m': { name: 'Alice Martin', initials: 'AL', color: 'pink', pos: 1000 },
    'card:1': {
      list: 'a', pos: 1000, title: 'Première', desc: '**md**', due: '2031-03-04T10:00', labels: { x: true }, members: { m: true },
      cover: { color: '#3b82f6' }, checks: { k1: { text: 'un', done: true, pos: 1000 }, k2: { text: 'deux', done: false, pos: 2000 } },
      comments: { c1: { text: 'ok', ts: 5, by: 'm' } },
    },
    'card:2': { list: 'a', pos: 2000, title: 'Seconde', cover: { img: 'abc123' } },
  }));
  const exported = exportBoard(boardOf(rows), 'https://site/api/boards/ABC123/img/');

  const fresh = new Map([['meta', { title: 'Copie' }]]);
  apply(fresh, planImport(JSON.parse(JSON.stringify(exported)), boardOf(fresh)).ops);
  const copy = exportBoard(boardOf(fresh));
  assert.deepEqual({ ...copy, title: 'Projet' }, exported, 'a second export is identical');
  assert.equal(exported.columns[0].cards[1].coverImage, 'https://site/api/boards/ABC123/img/abc123');
  assert.equal(copy.members[0].initials, 'AL', 'custom initials survive');
});

test('migration: an old Supabase board converts to rows the server accepts', () => {
  const boardData = [
    { id: 'col-1', title: 'À faire !', accentColor: '#ef4444', cards: [
      { id: 'card-1', content: 'Salut ! 👋', description: 'desc', labels: ['l1', 'gone'], members: ['m1'], dueDate: '2026-01-05T10:00',
        coverColor: '#3b82f6', checklists: [{ id: 'chk-1', text: 'un', completed: true }], comments: [{ id: 'cmt-1', text: 'yo', authorId: 'anonymous', timestamp: '2026-01-01T10:00:00.000Z' }],
        activity: [{ id: 'act-1', action: 'a créé la carte', authorId: 'm1', timestamp: '2026-01-01T09:00:00.000Z' }] },
      { id: 'card-1', content: 'Doublon d\'id' },
    ] },
    { id: 'col-2', title: 'Fait !', cards: [] },
  ];
  const settings = {
    boardTitle: 'Ancien', lastMutationId: 'X',
    labels: [{ id: 'l1', colorName: 'red', name: 'Urgent' }, { id: 'l2', colorName: 'gray', name: 'Bizarre' }],
    members: [{ id: 'm1', name: 'Par Défaut', initials: 'D', colorName: 'blue' }],
    chat: [{ id: 'A1', text: 'coucou', authorId: 'm1', clientId: 'client-x', timestamp: '2026-01-02T10:00:00.000Z' }],
    activityLog: [{ id: 'act-9', action: 'a ajouté la liste "Fait !"', authorId: 'anonymous', timestamp: '2026-01-03T10:00:00.000Z' }],
  };
  const rows = convertBoard(boardData, settings);
  assert.equal(opsError(Object.entries(rows).map(([k, v]) => ({ k, v }))), null);
  assert.deepEqual(rows.meta, { title: 'Ancien' });
  assert.deepEqual(rows['list:col-1'], { title: 'À faire !', pos: 1000, accent: '#ef4444' });
  assert.deepEqual(rows['card:card-1'], {
    list: 'col-1', pos: 1000, title: 'Salut ! 👋', desc: 'desc', due: '2026-01-05T10:00', cover: { color: '#3b82f6' },
    labels: { l1: true }, members: { m1: true },
    checks: { k0: { text: 'un', done: true, pos: 1000 } },
    comments: { c0: { text: 'yo', ts: Date.parse('2026-01-01T10:00:00.000Z') } },
  });
  assert.equal(rows['label:l2'].color, 'slate', 'unknown colours fall back');
  const keys = Object.keys(rows);
  assert.equal(keys.filter((k) => k.startsWith('card:')).length, 2, 'a duplicated id does not overwrite a card');
  assert.equal(keys.filter((k) => k.startsWith('act:')).length, 2);
  const chat = rows[keys.find((k) => k.startsWith('chat:'))];
  assert.deepEqual(chat, { text: 'coucou', ts: Date.parse('2026-01-02T10:00:00.000Z'), client: 'client-x', by: 'm1' });
});

test('a big change is split into batches the server accepts', () => {
  const card = (i, desc) => ({ k: `card:c${i}`, v: { list: 'l', pos: i, title: `Carte ${i}`, desc } });
  // 300 cards with long descriptions: few enough ops for one batch, far too long for one message.
  const ops = Array.from({ length: 300 }, (_, i) => card(i, 'x'.repeat(10000)));
  const batches = toBatches(ops);
  assert.ok(batches.length > 1);
  for (const batch of batches) assert.ok(JSON.stringify({ t: 'ops', id: 'abcdefghij', ops: batch }).length < MAX_MESSAGE);
  assert.deepEqual(batches.flat(), ops, 'every op, in order');

  const small = Array.from({ length: 1000 }, (_, i) => card(i));
  assert.deepEqual(toBatches(small).map((b) => b.length), [400, 400, 200], 'at most 400 ops each');
  assert.deepEqual(toBatches([]), []);
});

test('index.html preloads every module the app imports at start', () => {
  const read = (file) => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
  const needed = new Set();
  const walk = (file) => {
    for (const [, spec] of read(file).matchAll(/^\s*(?:import|export)\s[^;]*?from\s+'([^']+)'/gm)) {
      const next = posix.join(posix.dirname(file), spec);
      if (!needed.has(next)) needed.add(next), walk(next);
    }
  };
  walk('js/main.js');
  const preloaded = new Set([...read('index.html').matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...needed].filter((f) => !preloaded.has(f)), [], 'missing from index.html');
  assert.deepEqual([...preloaded].filter((f) => !needed.has(f)), [], 'no longer imported');
});
