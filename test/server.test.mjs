// End-to-end check of the Worker + Durable Object, run against a local instance.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unstable_startWorker } from 'wrangler';
import { MAX_HTML } from '../public/js/ops.js';

let worker, base;
before(async () => {
  worker = await unstable_startWorker({
    config: 'wrangler.jsonc',
    dev: { server: { port: 0 }, inspector: false, logLevel: 'error' },
  });
  await worker.ready;
  base = String(await worker.url);
});
after(() => worker?.dispose());

const api = (path, init) => fetch(new URL(`/api/boards/${path}`, base), init);
const create = (id, rows = { meta: { title: 'Test' } }) =>
  api(id, { method: 'PUT', body: JSON.stringify({ rows }) });

/** A WebSocket whose messages can be awaited one at a time. */
function connect(id) {
  const ws = new WebSocket(new URL(`/api/boards/${id}/ws`, base.replace('http', 'ws')));
  const inbox = [];
  const waiting = [];
  ws.onmessage = (e) => {
    const msg = e.data === 'pong' ? 'pong' : JSON.parse(e.data);
    waiting.length ? waiting.shift()(msg) : inbox.push(msg);
  };
  return {
    ws,
    next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiting.push(r))),
    send: (id, ops) => ws.send(JSON.stringify({ t: 'ops', id, ops })),
  };
}

test('board lifecycle: missing, create, duplicate, delete', async () => {
  assert.equal((await api('AAAAA1')).status, 404);
  assert.equal((await create('AAAAA1')).status, 201);
  assert.equal((await api('AAAAA1')).status, 200);
  assert.equal((await create('AAAAA1')).status, 409);
  assert.equal((await api('AAAAA1', { method: 'DELETE' })).status, 204);
  assert.equal((await api('AAAAA1')).status, 404);
});

test('create rejects bad input', async () => {
  assert.equal((await create('AAAAA2', { 'list:a': { title: 'x' } })).status, 400, 'meta is required');
  assert.equal((await create('AAAAA2', { meta: { title: 'x' }, 'evil key': {} })).status, 400);
  assert.equal((await api('AAAAA2', { method: 'PUT', body: 'not json' })).status, 400);
  assert.equal((await api('AAAAA2')).status, 404, 'nothing was stored');
  assert.equal((await api('lower1')).status, 404, 'ids are 6 uppercase alphanumerics');
});

test('ops are applied, broadcast to everyone, and persisted', async () => {
  await create('BBBBB1', { meta: { title: 'Sync' }, 'list:l1': { title: 'À faire', pos: 1000 } });
  const a = connect('BBBBB1');
  const b = connect('BBBBB1');
  const snap = await a.next();
  assert.equal(snap.t, 'snap');
  assert.deepEqual(snap.rows['list:l1'], { title: 'À faire', pos: 1000 });
  await b.next();

  a.send('op1', [{ k: 'card:c1', v: { list: 'l1', pos: 1000, title: 'Hello' } }]);
  const echo = await a.next();
  assert.equal(echo.id, 'op1', 'the sender gets its own batch back as the ack');
  assert.deepEqual(await b.next(), echo, 'the other client gets the same batch');

  // Merge-patch: nested maps merge, null removes.
  b.send('op2', [{ k: 'card:c1', p: { labels: { x: true }, title: 'Hi' } }]);
  await a.next();
  await b.next();
  a.send('op3', [{ k: 'card:c1', p: { labels: { y: true, x: null } } }]);
  await a.next();
  await b.next();

  // Patching a deleted row must not bring it back.
  a.send('op4', [{ k: 'card:c1', d: 1 }, { k: 'card:c2', v: { list: 'l1', pos: 2000, title: 'Two' } }]);
  await a.next();
  await b.next();
  b.send('op5', [{ k: 'card:c1', p: { title: 'zombie' } }, { k: 'card:c2', p: { labels: { y: true } } }]);
  await a.next();
  await b.next();

  // A batch re-sent after a reconnection changes nothing and is acknowledged again.
  a.send('op5', [{ k: 'card:c1', p: { title: 'zombie' } }, { k: 'card:c2', p: { labels: { y: true } } }]);
  assert.equal((await a.next()).id, 'op5');
  await b.next();

  const fresh = connect('BBBBB1');
  const rows = (await fresh.next()).rows;
  assert.equal(rows['card:c1'], undefined);
  assert.deepEqual(rows['card:c2'], { list: 'l1', pos: 2000, title: 'Two', labels: { y: true } });
  for (const c of [a, b, fresh]) c.ws.close();
});

test('invalid batches are refused without touching the board', async () => {
  await create('CCCCC1');
  const c = connect('CCCCC1');
  await c.next();
  const refused = async (id, ops) => {
    c.send(id, ops);
    const reply = await c.next();
    assert.equal(reply.t, 'err', JSON.stringify(ops));
    assert.equal(reply.id, id);
  };
  await refused('e1', [{ k: 'nope:1', v: {} }]);
  await refused('e2', [{ k: 'meta', d: 1 }]);
  await refused('e3', [{ k: 'card:1', v: {}, p: {} }]);
  await refused('e4', [{ k: 'card:1', v: 'string' }]);
  await refused('e5', []);
  // Atomic: the valid first op is rolled back when the second one is too large.
  await refused('e6', [
    { k: 'card:ok', v: { title: 'fine' } },
    { k: 'card:big', v: { title: 'x'.repeat(70_000) } },
  ]);
  c.ws.send('ping');
  assert.equal(await c.next(), 'pong');
  c.ws.close();

  const check = connect('CCCCC1');
  assert.deepEqual(Object.keys((await check.next()).rows), ['meta']);
  check.ws.close();
});

test('capped streams are trimmed to their newest entries', async () => {
  await api('DDDDD1', { method: 'DELETE' }); // local state persists between runs
  const rows = { meta: { title: 'Trim' } };
  for (let i = 0; i < 400; i++) rows[`act:${String(i).padStart(4, '0')}`] = { text: `a${i}`, ts: i };
  await create('DDDDD1', rows);
  const acts = async () => {
    const c = connect('DDDDD1');
    const keys = Object.keys((await c.next()).rows).filter((k) => k.startsWith('act:'));
    c.ws.close();
    return keys;
  };
  const first = await acts();
  assert.equal(first.length, 300);
  assert.equal(first[0], 'act:0100', 'the oldest 100 are gone');
  assert.deepEqual(await acts(), first, 'the same again while nothing changed');

  const c = connect('DDDDD1');
  await c.next();
  c.send('t1', [{ k: 'act:0400', v: { text: 'new', ts: 400 } }]);
  await c.next();
  c.ws.close();
  const after = await acts();
  assert.equal(after.length, 300);
  assert.deepEqual([after[0], after.at(-1)], ['act:0101', 'act:0400'], 'a new entry pushes out the oldest');
});

test('images: upload, serve, reject', async () => {
  await create('EEEEE1');
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (ch) => ch.charCodeAt(0));
  const up = await api('EEEEE1/img', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  assert.equal(up.status, 201);
  const { id } = await up.json();
  const got = await api(`EEEEE1/img/${id}`);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), png);

  const svg = await api('EEEEE1/img', { method: 'POST', headers: { 'Content-Type': 'image/svg+xml' }, body: '<svg/>' });
  assert.equal(svg.status, 400);
  assert.equal((await api('EEEEE1/img/nope')).status, 404);
  assert.equal((await api('ZZZZZ9/img', { method: 'POST', body: png })).status, 404, 'no board, no upload');
});

test('deleting a board tells connected clients', async () => {
  await create('FFFFF1');
  const c = connect('FFFFF1');
  await c.next();
  await api('FFFFF1', { method: 'DELETE' });
  assert.deepEqual(await c.next(), { t: 'deleted' });
});

test('MCP: an assistant reads and works the board, seen live by browsers', async () => {
  await api('MCPMC1', { method: 'DELETE' }); // local state persists between runs
  await create('MCPMC1', {
    meta: { title: 'SAE' },
    'list:todo': { title: 'À faire', pos: 1000 },
    'list:done': { title: 'Terminé', pos: 2000 },
    'label:dev': { name: 'Dev', color: 'blue', pos: 1000 },
    'member:marie': { name: 'Marie', initials: 'M', color: 'red', pos: 1000 },
  });
  let n = 0;
  const rpc = async (method, params, as = 'marie') => {
    const res = await api(`MCPMC1/mcp?as=${as}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal((await api('MCPMC1/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
  const names = (await rpc('tools/list')).tools.map((t) => t.name);
  assert.ok(names.includes('get_board'));
  assert.ok((await rpc('tools/list')).tools.find((t) => t.name === 'delete').annotations.destructiveHint, 'deleting is flagged so clients confirm');

  const browser = connect('MCPMC1');
  await browser.next(); // snapshot

  const created = await call('create_card', { list: 'à faire', title: 'Login page', labels: ['Dev'], members: ['Marie'], checklist: ['Form', 'Tests'] });
  assert.ok(!created.error, created.text);
  const id = created.text.match(/\[(\w+)\]/)[1];
  const live = await browser.next();
  assert.equal(live.t, 'ops');
  assert.equal(live.ops[0].v.title, 'Login page', 'the browser sees the new card at once');
  assert.equal(live.ops[1].v.by, 'marie', 'the activity is in Marie’s name');

  assert.match((await call('get_board')).text, /## À faire \[todo\][\s\S]*Login page · labels: Dev · members: Marie · checklist 0\/2/);
  assert.ok(!(await call('update_checklist', { card: id, complete: ['form'] })).error);
  assert.ok(!(await call('add_comment', { card: 'Login page', text: 'MR !12 ouverte' })).error);
  assert.ok(!(await call('move_card', { card: id, list: 'Terminé' })).error);
  const card = (await call('get_card', { card: id })).text;
  assert.match(card, /List: Terminé/);
  assert.match(card, /\[x\] Form/);
  assert.match(card, /IA \(Marie\), .*: MR !12 ouverte/);
  assert.match(card, /Recent activity:\n- IA \(Marie\) a créé la carte « Login page »\n[\s\S]*- IA \(Marie\) a déplacé « Login page » vers « Terminé »$/);

  const bad = await call('move_card', { card: id, list: 'Nope' });
  assert.ok(bad.error && /Existing: À faire \[todo\], Terminé \[done\]/.test(bad.text), 'errors name what exists');
  assert.ok((await call('update_card', { card: id, due: 'tomorrow' })).error);
  assert.equal((await api('MCPMC1/mcp')).status, 405);
  browser.ws.close();
});

test('MCP: everything a person can do in the app', async () => {
  await api('MCPMC2', { method: 'DELETE' });
  await create('MCPMC2', { meta: { title: 'Projet' }, 'list:a': { title: 'À faire', pos: 1000 }, 'list:b': { title: 'Terminé', pos: 2000 } });
  let n = 0;
  const call = async (name, args = {}) => {
    const res = await api('MCPMC2/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result;
    assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
    return r.content[0].text;
  };

  await call('update_board', { title: 'SAE 3.01', background: 'nuit' });
  await call('create_list', { title: 'En cours', color: 'blue', after: 'À faire' });
  await call('update_list', { list: 'Terminé', title: 'Fini', after: '' });
  await call('create_label', { name: 'Back', color: 'violet' });
  await call('update_label', { label: 'Back', name: 'Backend' });
  await call('create_member', { name: 'Inès Benali' });
  await call('update_member', { member: 'Inès Benali', color: 'teal' });
  const id = (await call('create_card', { list: 'En cours', title: 'API', labels: ['Backend'], cover: 'green', checklist: ['Routes', 'Tests'] })).match(/\[(\w+)\]/)[1];
  await call('create_card', { list: 'En cours', title: 'Front' });
  await call('move_card', { card: 'API', list: 'En cours', after: 'Front' });
  await call('update_card', { card: id, cover: '', add_members: ['Inès Benali'] });
  await call('update_checklist', { card: id, rename: [{ item: 'Routes', text: 'Routes REST' }], remove: ['Tests'] });
  await call('add_comment', { card: id, text: 'à supprimer' });
  const commentId = (await call('get_card', { card: id })).match(/Comments:\n- \[(\w+)\]/)[1];
  await call('delete', { what: 'comment', card: id, ref: commentId });
  await call('send_chat_message', { text: 'API en cours' });

  const board = await call('get_board');
  assert.match(board, /Board « SAE 3.01 » · background: nuit/);
  assert.match(board, /## Fini \[b\][\s\S]*## À faire \[a\][\s\S]*## En cours \[\w+\] \(2 cards, blue\)\n- \[\w+\] Front\n- \[\w+\] API · labels: Backend · members: Inès Benali · checklist 0\/1/);
  assert.match(board, /Labels: Backend \[\w+\] \(violet\)/);
  const card = await call('get_card', { card: id });
  assert.match(card, /\[ \] Routes REST/);
  assert.ok(!/cover:|Tests|Comments:/.test(card), card);
  assert.match(await call('get_chat'), /API en cours/);

  await call('delete', { what: 'list', ref: 'En cours' });
  await call('delete', { what: 'label', ref: 'Backend' });
  const after = await call('get_board');
  assert.ok(!/En cours|API|Backend/.test(after), after);
});

test('MCP: the whiteboard, drawn and connected in one call', async () => {
  await api('CANVA1', { method: 'DELETE' });
  await create('CANVA1', { meta: { title: 'C' } });
  let n = 0;
  const call = async (name, args = {}) => {
    const res = await api('CANVA1/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result;
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };
  assert.match((await call('get_canvas')).text, /empty/);
  const drawn = await call('draw', {
    add: [
      { ref: 'api', type: 'rect', text: 'API Laravel', color: 'blue' },
      { ref: 'db', type: 'ellipse', text: 'MySQL' },
      { type: 'arrow', from: 'api', to: 'db' },
      { type: 'note', text: 'À valider', x: 600, y: 40 },
    ],
  });
  assert.ok(!drawn.error, drawn.text);
  const api_ = drawn.text.match(/api=\[(\w+)\]/)[1];
  const db = drawn.text.match(/db=\[(\w+)\]/)[1];
  const canvas = (await call('get_canvas')).text;
  assert.match(canvas, new RegExp(`\\[${api_}\\] rect \\(0,0 160×100\\) blue: "API Laravel"`), 'boxes without x/y are laid out');
  assert.match(canvas, new RegExp(`\\[${db}\\] ellipse \\(220,0 160×100\\) ink: "MySQL"`));
  assert.match(canvas, new RegExp(`arrow \\[${api_}\\] → \\[${db}\\] ink`), 'the arrow connects the two shapes');
  assert.match(canvas, /note \(600,40 180×140\) yellow: "À valider"/);

  assert.ok(!(await call('draw', { update: [{ shape: db, text: 'PostgreSQL', x: 300 }], delete: [api_] })).error);
  const after = (await call('get_canvas')).text;
  assert.match(after, /ellipse \(300,0 160×100\) ink: "PostgreSQL"/);
  assert.ok(!after.includes('API Laravel'));
  assert.ok((await call('draw', { add: [{ type: 'arrow', from: 'nope' }] })).error, 'unknown refs are refused');
});

test('MCP: what an assistant writes says which assistant and whose it is', async () => {
  await api('AINAME', { method: 'DELETE' });
  await create('AINAME', { meta: { title: 'A' }, 'member:m1': { name: 'Marie', color: '#e11d48' }, 'list:l1': { title: 'À faire', pos: 1000 } });
  const rpc = (body, headers = {}) => api('AINAME/mcp?as=m1', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }) });
  const init = await rpc({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } } });
  const session = init.headers.get('Mcp-Session-Id');
  assert.equal(decodeURIComponent(session), 'Claude');
  const said = await (await rpc({ method: 'tools/call', params: { name: 'send_chat_message', arguments: { text: 'Bonjour' } } }, { 'Mcp-Session-Id': session })).json();
  assert.ok(!said.result.isError);
  const anon = await (await rpc({ method: 'tools/call', params: { name: 'create_card', arguments: { list: 'À faire', title: 'X' } } })).json();
  assert.ok(!anon.result.isError);
  const sock = connect('AINAME');
  const { rows } = await sock.next();
  sock.ws.close();
  const chat = Object.entries(rows).find(([k]) => k.startsWith('chat:'))[1];
  assert.deepEqual([chat.by, chat.ai], ['m1', 'Claude']);
  assert.ok(Object.entries(rows).some(([k, v]) => k.startsWith('act:') && v.ai === 'IA' && v.by === 'm1'), 'no session → « IA »');
});

test('presence: everyone sees who is here and which card they have open', async () => {
  await api('PRSNC1', { method: 'DELETE' });
  await create('PRSNC1', { meta: { title: 'P' }, 'member:ana': { name: 'Ana', pos: 1000 } });
  const a = connect('PRSNC1');
  const b = connect('PRSNC1');
  await a.next();
  await b.next(); // snapshots
  a.ws.send(JSON.stringify({ t: 'here', who: 'ana', card: 'c1' }));
  assert.deepEqual(await b.next(), { t: 'presence', people: [{ who: 'ana', card: 'c1' }] });
  assert.equal((await a.next()).t, 'presence');
  a.ws.close();
  assert.deepEqual(await b.next(), { t: 'presence', people: [] }, 'leaving is seen too');
  b.ws.close();
});

test('trash: deleted cards and lists can be restored, even if their list is gone', async () => {
  await api('TRASH1', { method: 'DELETE' });
  await create('TRASH1', {
    meta: { title: 'T' },
    'member:ana': { name: 'Ana', pos: 1000 },
    'list:a': { title: 'A', pos: 1000 },
    'list:b': { title: 'B', pos: 2000 },
    'card:1': { list: 'a', pos: 1000, title: 'Un' },
    'card:2': { list: 'b', pos: 1000, title: 'Deux' },
  });
  const c = connect('TRASH1');
  await c.next();
  const send = async (ops) => {
    c.ws.send(JSON.stringify({ t: 'ops', id: 'x' + Math.random(), ops }));
    await c.next();
  };
  await send([{ k: 'card:2', d: 1 }, { k: 'act:0000000001', v: { text: 'a supprimé', ts: 1, by: 'ana' } }]);
  await send([{ k: 'card:1', d: 1 }, { k: 'list:a', d: 1 }]);
  const trash = await (await api('TRASH1/trash')).json();
  assert.deepEqual(trash.map((t) => [t.list, t.cards]), [['A', ['Un']], [null, ['Deux']]], 'newest first, with titles');
  assert.equal(trash[1].by, 'ana');

  assert.equal((await api(`TRASH1/trash/${trash[0].id}`, { method: 'POST' })).status, 200);
  const back = await c.next();
  assert.deepEqual(back.ops.slice(0, 2).map((op) => op.k).sort(), ['card:1', 'list:a'], 'a list comes back with its cards');

  await send([{ k: 'list:b', d: 1 }]); // card Deux's list is now gone
  assert.equal((await api(`TRASH1/trash/${trash[1].id}?as=ana`, { method: 'POST' })).status, 200);
  const restored = await c.next();
  assert.equal(restored.ops[0].k, 'card:2');
  assert.equal(restored.ops[0].v.list, 'a', 'a card whose list is gone lands in the first list');
  assert.equal(restored.ops[1].v.by, 'ana', 'the restore is credited');
  const left = await (await api('TRASH1/trash')).json();
  assert.deepEqual(left.map((t) => t.list), ['B'], 'restored entries leave the trash');
  c.ws.close();
});

test('a socket to a missing board is told so and closed', async () => {
  const c = connect('NOPE00');
  assert.deepEqual(await c.next(), { t: 'missing' });
  await new Promise((resolve) => (c.ws.onclose = resolve));
});

test('MCP: merge request links on cards, and moves that name their list', async () => {
  await api('MRLNK1', { method: 'DELETE' });
  await create('MRLNK1', { meta: { title: 'M' }, 'list:todo': { title: 'À faire', pos: 1000 }, 'list:done': { title: 'Terminé', pos: 2000 } });
  let n = 0;
  const call = async (name, args = {}) => {
    const res = await api('MRLNK1/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result;
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };
  const mr = 'https://gitlab.com/iut/sae/-/merge_requests/12';
  const created = await call('create_card', { list: 'À faire', title: 'API', merge_request: mr });
  assert.ok(!created.error, created.text);
  const id = created.text.match(/\[(\w+)\]/)[1];
  assert.match((await call('get_board')).text, new RegExp(`API · merge request: ${mr}`));
  assert.match((await call('get_card', { card: id })).text, /merge request: https:\/\/gitlab\.com/);

  for (const bad of ['gitlab.com/x', 'javascript:alert(1)', 'ftp://x/y']) {
    assert.ok((await call('update_card', { card: id, merge_request: bad })).error, bad);
  }
  assert.ok(!(await call('update_card', { card: id, merge_request: 'http://git.local/mr/3' })).error);
  assert.match((await call('get_board')).text, /merge request: http:\/\/git\.local\/mr\/3/);
  assert.ok(!(await call('update_card', { card: id, merge_request: '' })).error);
  assert.ok(!/merge request/.test((await call('get_card', { card: id })).text), '"" clears it');

  assert.ok(!(await call('move_card', { card: id, list: 'Terminé' })).error);
  const sock = connect('MRLNK1');
  const { rows } = await sock.next();
  sock.ws.close();
  const move = Object.values(rows).find((v) => /a déplacé/.test(v.text || ''));
  assert.deepEqual([move.card, move.to], [id, 'done'], 'the move records its target list');
});

// ─── Backups ─────────────────────────────────────────────────────────────────

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (ch) => ch.charCodeAt(0));

/** A board with a bit of everything: lists, cards, a cover image, activity, chat and a trash entry. */
async function fullBoard(id) {
  await api(id, { method: 'DELETE' });
  await create(id, {
    meta: { title: 'Sauvegarde', bg: 'p:nuit' },
    'list:a': { title: 'À faire', pos: 1000, accent: '#22c55e' },
    'list:b': { title: 'Terminé', pos: 2000 },
    'label:x': { name: 'Dev', color: 'blue', pos: 1000 },
    'member:m': { name: 'Marie', initials: 'MA', color: 'red', pos: 1000 },
    'card:1': { list: 'a', pos: 1000, title: 'Un', mr: 'https://gitlab.com/x/-/merge_requests/1', comments: { c: { text: 'ok', ts: 1, by: 'm' } } },
    'card:2': { list: 'b', pos: 1000, title: 'Deux' },
    'act:000000001aaaa': { text: 'a déplacé « Deux » vers « Terminé »', ts: 5, by: 'm', card: '2', to: 'b' },
    'chat:000000001aaaa': { text: 'secret', ts: 6, by: 'm', client: 'z' },
    'shape:s': { type: 'note', x: 0, y: 0, w: 180, h: 140, color: 'yellow', pos: 1000, text: 'Idée' },
  });
  const { id: img } = await (await api(`${id}/img`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).json();
  const c = connect(id);
  await c.next();
  c.send('cover', [{ k: 'card:1', p: { cover: { img } } }]);
  await c.next();
  c.send('del', [{ k: 'card:2', d: 1 }, { k: 'act:000000002aaaa', v: { text: 'a supprimé la carte « Deux »', ts: 7, by: 'm' } }]);
  await c.next();
  return { c, img };
}

const snapshot = async (id) => {
  const c = connect(id);
  const { rows } = await c.next();
  c.ws.close();
  return rows;
};
const withoutChat = (rows) => Object.fromEntries(Object.entries(rows).filter(([k]) => !k.startsWith('chat:')));

test('backup: everything but the chat, restored as it was', async () => {
  const { c, img } = await fullBoard('BACKU1');
  const saved = await snapshot('BACKU1');
  const backup = await (await api('BACKU1/backup')).json();
  assert.deepEqual([backup.format, backup.version, backup.board], ['tralalero-backup', 1, 'BACKU1']);
  assert.deepEqual(backup.rows, withoutChat(saved), 'every row, chat excepted');
  assert.ok(!Object.keys(backup.rows).some((k) => k.startsWith('chat:')), 'the chat is private');
  assert.deepEqual(backup.img.map((x) => [x.id, x.type, x.data]), [[img, 'image/png', btoa(String.fromCharCode(...PNG))]]);
  assert.deepEqual(backup.trash.map((x) => Object.keys(x.rows)), [['card:2']]);

  const next = async () => {
    let msg;
    do msg = await c.next();
    while (msg.t === 'presence'); // the other sockets of this test coming and going
    return msg;
  };
  // Things go wrong: a card is renamed, a list deleted, a shape added, someone chats.
  c.send('oops', [{ k: 'card:1', p: { title: 'Cassé' } }, { k: 'list:b', d: 1 }, { k: 'shape:t', v: { type: 'rect', x: 1, y: 1, w: 1, h: 1, color: 'ink', pos: 2 } }]);
  assert.equal((await next()).id, 'oops');
  c.send('chat', [{ k: 'chat:000000003aaaa', v: { text: 'après', ts: 8, client: 'z' } }]);
  assert.equal((await next()).id, 'chat');

  const sneaky = { ...backup, rows: { ...backup.rows, 'chat:000000009zzzz': { text: 'injecté', ts: 9, client: 'z' } } };
  assert.equal((await api('BACKU1/backup', { method: 'PUT', body: JSON.stringify(sneaky) })).status, 200);
  const pushed = await next();
  assert.equal(pushed.t, 'snap', 'open tabs get the restored board at once');
  c.ws.close();

  const now = await snapshot('BACKU1');
  assert.deepEqual(withoutChat(now), backup.rows, 'rows are back exactly');
  assert.deepEqual(Object.keys(now).filter((k) => k.startsWith('chat:')), ['chat:000000001aaaa', 'chat:000000003aaaa'], 'the chat on the board is kept; the backup cannot bring any');
  assert.deepEqual(new Uint8Array(await (await api(`BACKU1/img/${img}`)).arrayBuffer()), PNG, 'images are back');
  assert.deepEqual((await (await api('BACKU1/trash')).json()).map((t) => t.cards), [['Deux']], 'the trash is back');
  assert.deepEqual(await (await api('BACKU1/backup')).json().then((b) => ({ ...b, ts: 0 })), { ...backup, ts: 0 }, 'a second backup is identical');
});

test('backup: refuses anything that is not a valid backup, and changes nothing', async () => {
  const { c } = await fullBoard('BACKU2');
  c.ws.close();
  const backup = await (await api('BACKU2/backup')).json();
  const before = await snapshot('BACKU2');
  const bad = [
    'pas du json',
    { title: 'Export JSON', columns: [] }, // the card export, not a backup
    { ...backup, format: 'autre' },
    { ...backup, version: 2 },
    { ...backup, rows: { ...backup.rows, meta: undefined } },
    { ...backup, rows: { ...backup.rows, 'evil:1': {} } },
    { ...backup, rows: { ...backup.rows, 'card:x': 'texte' } },
    { ...backup, rows: { ...backup.rows, 'card:big': { title: 'x'.repeat(70000) } } },
    { ...backup, img: [{ id: 'a', type: 'image/svg+xml', data: 'PHN2Zy8+', ts: 1 }] },
    { ...backup, img: [{ id: 'a', type: 'image/png', data: '%%%', ts: 1 }] },
    { ...backup, trash: [{ id: 't', ts: 1, by: null, rows: { 'meta': {} } }] },
  ];
  for (const body of bad) {
    const res = await api('BACKU2/backup', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual(await snapshot('BACKU2'), before);
});

test('backup: a deleted board comes back under the same code', async () => {
  const { c, img } = await fullBoard('BACKU3');
  c.ws.close();
  const backup = await (await api('BACKU3/backup')).json();
  assert.equal((await api('BACKU3', { method: 'DELETE' })).status, 204);
  assert.equal((await api('BACKU3')).status, 404);
  assert.equal((await api('BACKU3/backup')).status, 404, 'nothing to back up');

  assert.equal((await api('BACKU3/backup', { method: 'PUT', body: JSON.stringify(backup) })).status, 200);
  assert.equal((await api('BACKU3')).status, 200);
  assert.deepEqual(await snapshot('BACKU3'), backup.rows);
  assert.equal((await api(`BACKU3/img/${img}`)).status, 200);
});

test('images: unused ones are collected, but not the cover of a card in the trash', async () => {
  const data = btoa(String.fromCharCode(...PNG));
  const old = { type: 'image/png', data, ts: 1 }; // uploaded long ago
  const backup = {
    format: 'tralalero-backup',
    version: 1,
    rows: { meta: { title: 'Images' }, 'list:a': { title: 'A', pos: 1000 } },
    img: [{ id: 'trashed', ...old }, { id: 'orphan', ...old }],
    trash: [{ id: 't1', ts: Date.now(), by: null, rows: { 'card:c': { list: 'a', pos: 1000, title: 'Avec image', cover: { img: 'trashed' } } } }],
  };
  assert.equal((await api('IMAGE2/backup', { method: 'PUT', body: JSON.stringify(backup) })).status, 200);
  assert.equal((await api('IMAGE2/img', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).status, 201, 'an upload collects');
  assert.equal((await api('IMAGE2/img/orphan')).status, 404, 'nothing uses it');
  assert.equal((await api('IMAGE2/trash/t1', { method: 'POST' })).status, 200);
  assert.equal((await api('IMAGE2/img/trashed')).status, 200, 'the restored card still has its cover');
});

test('MCP: loose arguments are understood or refused, never a server error', async () => {
  await api('MCPLO1', { method: 'DELETE' }); // the local state outlives a run
  await create('MCPLO1', { meta: { title: 'Loose' }, 'list:a': { title: 'À faire', pos: 1000 }, 'card:c': { list: 'a', pos: 1000, title: 'Carte', checks: { k: { text: 'Lire', done: false, pos: 1000 } } } });
  let n = 0;
  const rpc = async (params) => {
    const res = await api('MCPLO1/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params }) });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };
  assert.ok((await rpc({ name: 'get_board', arguments: null })).content[0].text.includes('Carte'), 'null arguments are no arguments');
  assert.ok((await rpc({ name: 'update_checklist', arguments: { card: 'c', complete: 7 } })).isError, 'a bad value is a tool error');

  assert.ok(!(await rpc({ name: 'update_checklist', arguments: { card: 'c', add: 'Écrire', complete: 'Lire', rename: { item: 'Lire', text: 'Relire' } } })).isError);
  const checks = Object.values((await snapshot('MCPLO1'))['card:c'].checks).map((x) => [x.text, x.done]).sort();
  assert.deepEqual(checks, [['Relire', true], ['Écrire', false]], 'one item, not one per letter; ticked and renamed together');
});

test('oversized bodies are refused, streamed or not', async () => {
  // Streamed, so no Content-Length announces the size: the Worker must count by itself.
  const stream = (bytes) =>
    new ReadableStream({
      pull(c) {
        const n = Math.min(bytes, 1 << 20);
        if (!n) return c.close();
        bytes -= n;
        c.enqueue(new Uint8Array(n).fill(32));
      },
    });
  const put = (path, bytes) => api(path, { method: 'PUT', body: stream(bytes), duplex: 'half' });
  assert.equal((await put('HUGE01', 9 << 20)).status, 413, 'create: no board needed to send one');
  assert.equal((await put('HUGE01/backup', 33 << 20)).status, 413);
  assert.equal((await api('HUGE01')).status, 404, 'nothing was stored');

  await api('HUGE02', { method: 'DELETE' });
  await create('HUGE02');
  const mcp = await api('HUGE02/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(1 << 20) }) });
  assert.equal(mcp.status, 413);
  const img = await api('HUGE02/img', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: new Uint8Array((1 << 20) + 1) });
  assert.equal(img.status, 400);
  assert.equal((await api('HUGE02/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status, 200, 'a normal call still works');
});

test('rate limit: an address trying too many codes is refused for the minute', async () => {
  await api('RLIMIT', { method: 'DELETE' });
  await create('RLIMIT'); // from 127.0.0.1, a local run: never limited
  // The local limiter counts per clock minute: keep the whole test inside one.
  const seconds = new Date().getSeconds();
  if (seconds > 50) await new Promise((r) => setTimeout(r, (61 - seconds) * 1000));
  const from = (ip) => ({ headers: { 'CF-Connecting-IP': ip } });
  const ip = `2001:db8::${Date.now().toString(16)}`; // a new address on every run
  const codes = Array.from({ length: 120 }, (_, i) => `RL${String(i).padStart(4, '0')}`); // the limit in wrangler.jsonc
  const answers = await Promise.all(codes.map((code) => api(code, from(ip)).then((res) => res.status)));
  assert.ok(answers.every((status) => status === 404), 'up to the limit, every code is answered');

  const refused = await api('RLIMIT', from(ip));
  assert.equal(refused.status, 429, 'past it, even a board that exists is refused: the refusal tells nothing');
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.equal((await api('RLIMIT/img/nope', from(ip))).status, 404, 'image reads are not counted');
  assert.equal((await api('RLIMIT', from(`${ip}1`))).status, 200, 'other addresses are not affected');
});

// ─── Automatic copies (the Vault) ────────────────────────────────────────────

const HOUR = 3600e3;
/** Runs the hourly Cron Trigger as of `time` (ms), without waiting for the clock. */
const hourly = async (time) => {
  const res = await fetch(new URL(`/cdn-cgi/local/scheduled?time=${time}`, base));
  assert.equal(res.status, 200, await res.text());
};
/** Copies whatever earlier tests (and runs) left changed, so a test sees only its own boards. */
const flush = async () => {
  for (let i = 0; i < 3; i++) await hourly(1000); // one run copies up to 40 boards
};
const newCode = () => 'V' + crypto.randomUUID().replace(/\W/g, '').slice(0, 5).toUpperCase(); // copies outlive boards
const copies = async (id) => (await api(`${id}/copies`)).json();
const rename = async (id, title) => {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_board', arguments: { title } } };
  assert.equal((await api(`${id}/mcp`, { method: 'POST', body: JSON.stringify(body) })).status, 200);
};

test('vault: a board that changed is copied at the hourly run, one that did not is not', async () => {
  await flush();
  const [a, b] = [newCode(), newCode()];
  assert.deepEqual(await copies(a), { copies: [], images: 0 }, 'a board never seen has no copies');
  await create(a);
  await create(b);
  const t = Date.now() - 3 * HOUR;
  await hourly(t);
  assert.deepEqual((await copies(a)).copies, [t]);
  assert.deepEqual((await copies(b)).copies, [t]);

  await rename(a, 'Changé');
  const c = connect(b);
  await c.next();
  c.send('chat', [{ k: 'chat:000000001aaaa', v: { text: 'bonjour', ts: 1, client: 'z' } }]);
  await c.next();
  c.ws.close();
  await hourly(t + HOUR);
  assert.deepEqual((await copies(a)).copies, [t + HOUR, t]);
  assert.deepEqual((await copies(b)).copies, [t], 'the chat is not in copies, so chatting makes none');
  await hourly(t + 2 * HOUR);
  assert.deepEqual((await copies(a)).copies, [t + HOUR, t], 'nothing changed: no new copy');
  assert.equal((await api(`${b}/copies/${t}`, { method: 'POST' })).status, 200);
  assert.equal((await snapshot(b))['chat:000000001aaaa']?.text, 'bonjour', 'restoring a copy keeps the chat');
});

test('vault: every copy of the last 24 hours, then the last of each day for 7 days', async () => {
  await flush();
  const id = newCode();
  await create(id);
  // A change and a run every 6 hours for 10 days: 02:00, 08:00, 14:00, 20:00 UTC (03:00…21:00 in Paris).
  const start = Date.UTC(2030, 0, 1, 2);
  for (let i = 0; i <= 40; i++) {
    await rename(id, `Version ${i}`);
    await hourly(start + i * 6 * HOUR);
  }
  const at = (day, hour) => Date.UTC(2030, 0, day, hour);
  assert.deepEqual((await copies(id)).copies, [
    at(11, 2), at(10, 20), at(10, 14), at(10, 8), at(10, 2), // the last 24 hours, all of them
    at(9, 20), at(8, 20), at(7, 20), at(6, 20), at(5, 20), at(4, 20), at(3, 20), // then the day's last, 7 days
  ]);
});

test('vault: images are stored once per board, and a deleted board comes back from a copy', async () => {
  await flush();
  const id = newCode();
  const { c, img } = await fullBoard(id);
  c.ws.close();
  const backup = await (await api(`${id}/backup`)).json();
  const t = Date.now() - 2 * HOUR;
  await hourly(t);
  await rename(id, 'Renommé');
  await hourly(t + HOUR);
  assert.deepEqual(await copies(id), { copies: [t + HOUR, t], images: 1 }, 'two copies, one stored image');

  await rename(id, 'Juste avant');
  assert.equal((await api(id, { method: 'DELETE' })).status, 204);
  const kept = await copies(id);
  assert.equal(kept.copies.length, 3, 'deleting takes a last copy, and keeps the others');
  assert.ok(kept.copies[0] > t + HOUR);
  assert.equal(kept.images, 1);
  assert.equal((await api(id)).status, 404);

  assert.equal((await api(`${id}/copies/${t}`, { method: 'POST' })).status, 200);
  assert.deepEqual(await snapshot(id), withoutChat(backup.rows), 'the board is back as it was at that hour');
  assert.deepEqual(new Uint8Array(await (await api(`${id}/img/${img}`)).arrayBuffer()), PNG, 'with its image');
  assert.deepEqual((await (await api(`${id}/trash`)).json()).map((x) => x.cards), [['Deux']], 'and its trash');
  assert.equal((await api(`${id}/copies/123`, { method: 'POST' })).status, 404);
  assert.equal((await api(`${id}/copies`, { method: 'DELETE' })).status, 400);
});

test('MCP: list limits and blocked cards, flagged in get_board', async () => {
  await api('MCPWIP', { method: 'DELETE' });
  await create('MCPWIP', {
    meta: { title: 'WIP' },
    'list:rev': { title: 'Revue', pos: 1000 },
    'card:a': { list: 'rev', pos: 1000, title: 'Login' },
    'card:b': { list: 'rev', pos: 2000, title: 'Signup' },
    'member:marie': { name: 'Marie', initials: 'M', color: 'red', pos: 1000 },
  });
  let n = 0;
  const call = async (name, args = {}) => {
    const body = { jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } };
    const r = (await (await api('MCPWIP/mcp?as=marie', { method: 'POST', body: JSON.stringify(body) })).json()).result;
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };
  const acts = async () => Object.entries(await snapshot('MCPWIP')).filter(([k]) => k.startsWith('act:')).map(([, v]) => v.text);

  assert.equal((await call('update_list', { list: 'Revue', limit: 1 })).error, false);
  assert.equal((await snapshot('MCPWIP'))['list:rev'].limit, 1);
  let board = (await call('get_board')).text;
  assert.match(board, /## Revue \[rev\] \(2 cards, limit 1, OVER LIMIT\)/);
  assert.match(board, /Over their card limit: « Revue » \(2\/1\)\. Suggest reviewing/);
  assert.equal((await call('update_list', { list: 'Revue', limit: '2' })).error, false, 'a number as text is understood');
  assert.match((await call('get_board')).text, /\(2 cards, limit 2\)/);
  assert.equal((await call('update_list', { list: 'Revue', limit: -1 })).error, true);
  assert.equal((await call('update_list', { list: 'Revue', limit: 0 })).error, false);
  assert.equal((await snapshot('MCPWIP'))['list:rev'].limit, undefined, '0 removes it');

  assert.equal((await call('update_card', { card: 'Login', blocked: 'attend l’API' })).error, false);
  const { since } = (await snapshot('MCPWIP'))['card:a'].blocked;
  assert.ok(since > Date.now() - 60e3);
  board = (await call('get_board')).text;
  assert.match(board, /\[a\] Login · BLOCKED since \d{4}-\d\d-\d\d: attend l’API/);
  assert.match(board, /Blocked cards: « Login » \[a\] \(attend l’API\)\. Raise them/);
  assert.match((await call('get_card', { card: 'a' })).text, /BLOCKED since/);
  await call('update_card', { card: 'Login', blocked: 'autre raison' });
  assert.deepEqual((await snapshot('MCPWIP'))['card:a'].blocked, { reason: 'autre raison', since }, 'a new reason keeps the date');
  assert.equal((await call('update_card', { card: 'Login', blocked: false })).error, false);
  assert.equal((await snapshot('MCPWIP'))['card:a'].blocked, undefined);
  assert.equal((await call('update_card', { card: 'Login', blocked: 3 })).error, true);
  assert.doesNotMatch((await call('get_board')).text, /Blocked cards/);

  const log = await acts();
  for (const text of [
    'a limité la liste « Revue » à 1 carte',
    'a limité la liste « Revue » à 2 cartes',
    'a retiré la limite de la liste « Revue »',
    'a marqué « Login » comme bloquée',
    'a débloqué « Login »',
  ]) assert.ok(log.includes(text), text);
});

// ─── Client view (« Vue client ») ────────────────────────────────────────────

test('client view: read-only, never the code nor the chat, cut when turned off', async () => {
  const id = newCode();
  const { c, img } = await fullBoard(id);
  const link = (method) => api(`${id}/view`, { method }).then((res) => res.json());
  assert.deepEqual(await link('GET'), { token: null }, 'off by default');
  const { token } = await link('POST');
  assert.match(token, /^[\w-]{43}$/);
  assert.ok(!token.toUpperCase().includes(id), 'the token is not the code');
  assert.deepEqual(await link('GET'), { token });

  const viewApi = (path, init) => fetch(new URL(`/api/views/${token}/${path}`, base), init);
  const watcher = (t = token) => {
    const ws = new WebSocket(new URL(`/api/views/${t}/ws`, base.replace('http', 'ws')));
    const inbox = [];
    const waiting = [];
    ws.onmessage = (e) => (waiting.length ? waiting.shift()(JSON.parse(e.data)) : inbox.push(JSON.parse(e.data)));
    const closed = new Promise((r) => (ws.onclose = r));
    return { ws, closed, next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiting.push(r))) };
  };
  const v = watcher();
  const snap = await v.next();
  assert.equal(snap.t, 'snap');
  assert.ok(snap.rows['card:1'] && snap.rows.meta, 'the board is there');
  assert.ok(!Object.keys(snap.rows).some((k) => k.startsWith('chat:')), 'never the chat');
  assert.ok(!JSON.stringify(snap).includes(id), 'nor the code');

  // Whatever the view sends is ignored; the team's changes reach it live, without their chat.
  v.ws.send(JSON.stringify({ t: 'ops', id: 'hack', ops: [{ k: 'card:1', p: { title: 'Piraté' } }] }));
  v.ws.send(JSON.stringify({ t: 'here', who: 'm', card: null }));
  c.send('chat2', [{ k: 'chat:000000005aaaa', v: { text: 'entre nous', ts: 9, client: 'z' } }]);
  c.send('mix', [{ k: 'card:1', p: { title: 'Nouveau titre' } }, { k: 'chat:000000006aaaa', v: { text: 'secret aussi', ts: 10, client: 'z' } }]);
  const seen = await v.next();
  assert.deepEqual([seen.t, seen.id, seen.ops], ['ops', 'mix', [{ k: 'card:1', p: { title: 'Nouveau titre' } }]], 'chat-only batches are skipped, chat ops cut out');
  let msg;
  do msg = await c.next();
  while (msg.id !== 'mix');
  assert.equal((await snapshot(id))['card:1'].title, 'Nouveau titre', 'the view changed nothing');

  // Only its images are reachable with the token, and only to read.
  assert.deepEqual(new Uint8Array(await (await viewApi(`img/${img}`)).arrayBuffer()), PNG);
  assert.equal((await viewApi(`img/${img}`, { method: 'DELETE' })).status, 404);
  for (const path of ['backup', 'trash', 'mcp', 'img', 'view', 'copies', '']) assert.equal((await viewApi(path)).status, 404, path);
  assert.equal((await viewApi('mcp', { method: 'POST', body: '{}' })).status, 404);

  // Turned off: open views are cut, and the token opens nothing any more.
  assert.deepEqual(await link('DELETE'), { token: null });
  assert.equal((await v.next()).t, 'missing');
  await v.closed;
  assert.equal((await watcher().next()).t, 'missing');
  assert.equal((await viewApi(`img/${img}`)).status, 404);
  const again = await link('POST');
  assert.notEqual(again.token, token, 'turned on again: a new token');
  assert.equal((await watcher().next()).t, 'missing', 'the old one stays dead');
  const fresh = watcher(again.token);
  assert.equal((await fresh.next()).t, 'snap');
  fresh.ws.close();
  c.ws.close();

  assert.equal((await api(id, { method: 'DELETE' })).status, 204);
  assert.equal((await watcher(again.token).next()).t, 'missing', 'a deleted board takes its link with it');
});

test('the HTML-shape frame is isolated by its own CSP', async () => {
  const res = await fetch(new URL('/api/frame', base));
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'unsafe-inline';/, 'inline scripts only, none from the app');
  assert.doesNotMatch(csp, /connect-src|https?:/, 'no network');
});

test('MCP: a mockup screen and a live HTML page in one call, size-capped', async () => {
  const id = newCode();
  await create(id, { meta: { title: 'M' } });
  let n = 0;
  const call = async (name, args = {}) => {
    const res = await api(`${id}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result;
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };
  const page = '<style>b{color:red}</style><b id=t>0</b><script>t.textContent = 1 + 1</script>';
  const drawn = await call('draw', {
    add: [
      { type: 'wire', kind: 'phone', x: 0, y: 0 },
      { type: 'wire', kind: 'navbar', x: 12, y: 44, w: 276, text: 'Accueil' },
      { type: 'wire', kind: 'button', x: 80, y: 500, text: 'Valider' },
      { type: 'wire', kind: 'table', x: 12, y: 120, w: 276, text: 'Nom | Rôle\nMarie | Dev' },
      { ref: 'demo', type: 'html', x: 400, y: 0, html: page },
    ],
  });
  assert.ok(!drawn.error, drawn.text);
  const demo = drawn.text.match(/demo=\[(\w+)\]/)[1];
  const canvas = (await call('get_canvas')).text;
  assert.match(canvas, /wire phone \(0,0 300×600\)$/m, 'kinds get their default size');
  assert.match(canvas, /wire navbar \(12,44 276×56\): "Accueil"/);
  assert.match(canvas, /wire table \(12,120 276×150\): "Nom \| Rôle\\nMarie \| Dev"/);
  assert.match(canvas, new RegExp(`\\[${demo}\\] html \\(400,0 360×240\\) ${page.length} characters`));
  assert.equal((await call('get_canvas', { shape: demo })).text, page, 'one html shape reads in full');
  const rows = await snapshot(id);
  assert.deepEqual(Object.values(rows).filter((r) => r.type === 'wire').map((r) => r.kind).sort(), ['button', 'navbar', 'phone', 'table']);

  assert.ok(!(await call('draw', { update: [{ shape: demo, html: '<p>v2</p>' }] })).error);
  assert.equal((await snapshot(id))['shape:' + demo].html, '<p>v2</p>');

  // Refused: an unknown kind, a missing or oversized page, html on another shape.
  const big = 'x'.repeat(MAX_HTML + 1);
  assert.match((await call('draw', { add: [{ type: 'wire', kind: 'slider' }] })).text, /wire needs a kind/);
  assert.match((await call('draw', { add: [{ type: 'html' }] })).text, /html needs its page/);
  assert.match((await call('draw', { add: [{ type: 'html', html: big }] })).text, /at most 40000/);
  assert.match((await call('draw', { update: [{ shape: demo, html: big }] })).text, /at most 40000/);
  const box = (await call('draw', { add: [{ ref: 'r', type: 'rect' }] })).text.match(/r=\[(\w+)\]/)[1];
  assert.match((await call('draw', { update: [{ shape: box, html: '<p>' }] })).text, /not an html shape/);
  assert.ok((await call('draw', { add: [{ type: 'html', html: 'x'.repeat(MAX_HTML) }] })).error === false, 'the cap itself is accepted');

  // The new shapes are rows like any other: in the backup, and in the vault's copies.
  const backup = await (await api(`${id}/backup`)).json();
  assert.equal(backup.rows['shape:' + demo].html, '<p>v2</p>');
  await hourly(Date.UTC(2031, 0, 1, 10));
  assert.equal((await copies(id)).copies.length, 1);
});

test('MCP: mentions are made from @Name, and each AI gets the new messages for its member once', async () => {
  const id = newCode();
  await create(id, {
    meta: { title: 'Mentions' },
    'member:m1': { name: 'Inès', color: '#e11d48' },
    'member:m2': { name: 'Léo', color: '#2563eb' },
    'list:l1': { title: 'À faire', pos: 1000 },
    'card:c1': { list: 'l1', pos: 1000, title: 'Page contact', at: 1 },
    'chat:000000001aaaa': { text: 'vieux message sans mention', by: 'm2', client: 'z', ts: 1 },
  });
  let n = 0;
  const call = async (as, name, args = {}) => {
    const res = await api(`${id}/mcp?as=${as}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result;
    return { text: r.content[0].text, error: Boolean(r.isError) };
  };

  // Léo's AI writes to Inès in the chat and on the card: proper mentions.
  assert.match((await call('m2', 'send_chat_message', { text: '@Inès la page contact est prête à relire' })).text, /mentioning Inès/);
  assert.ok(!(await call('m2', 'add_comment', { card: 'Page contact', text: 'Relecture demandée à @inès' })).error);
  const rows = await snapshot(id);
  const chat = Object.entries(rows).filter(([k, v]) => k.startsWith('chat:') && v.mentions);
  assert.deepEqual(chat.map(([, v]) => v.mentions), [{ m1: true }]);
  assert.deepEqual(Object.values(rows['card:c1'].comments)[0].mentions, { m1: true });

  // Inès's AI sees both at the top of get_board, once.
  const first = (await call('m1', 'get_board')).text;
  assert.match(first, /^2 new messages for Inès since your last read:\n/);
  assert.match(first, /\(Léo\), [\d-T:]+, in the chat: @Inès la page contact est prête à relire/);
  assert.match(first, /on « Page contact » \[c1\]: Relecture demandée à @inès/);
  assert.doesNotMatch((await call('m1', 'get_board')).text, /new message/, 'read once, then marked read');
  assert.doesNotMatch((await call('m2', 'get_board')).text, /new message/, 'nothing for Léo');

  // The mark is per member and server-side: a new mention shows in get_chat, for any of Inès's AIs.
  await call('m2', 'add_comment', { card: 'c1', text: 'Et le formulaire, @Inès ?' });
  await call('m1', 'add_comment', { card: 'c1', text: 'Note pour moi @Inès' }); // her own AI: not news to it
  const chatView = (await call('m1', 'get_chat')).text;
  assert.match(chatView, /^1 new message for Inès since your last read:\n- .*Et le formulaire, @Inès \?/);
  assert.match(chatView, /vieux message sans mention/, 'then the chat as before');
  assert.doesNotMatch((await call('m1', 'get_chat')).text, /new message/);
  assert.doesNotMatch((await call('nobody', 'get_board')).text, /new message/, 'an anonymous AI has no inbox');
});
