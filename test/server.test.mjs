// End-to-end check of the Worker + Durable Object, run against a local instance.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unstable_startWorker } from 'wrangler';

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
