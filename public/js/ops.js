// Board data model and operation semantics. Imported by both the browser and the
// Worker, so the two sides can never disagree on what an operation does.
//
// A board is a flat map of rows (key -> plain object):
//   meta        { title, bg? }         bg: the board background, see WALLPAPERS in lib.js
//   list:ID     { title, pos, accent?, limit? }   limit: the most cards it should hold (a positive integer), shown, never enforced
//   card:ID     { list, pos, title, desc?, due?, cover?, labels?, members?, checks?, comments?, mr?, moves?, blocked?, at }
//                 moves:    { [id]: { to, ts } }   every list change, kept on the card (the Bilan reads it)
//                 labels/members: { [id]: true }
//                 checks:   { [id]: { text, done, pos } }
//                 comments: { [id]: { text, by, ai?, mentions?, ts } }   ai: the assistant that wrote it (« Claude »)
//                           mentions: { [memberId]: true }, the members named « @Prénom » in text (and so their AIs)
//                 cover:    { color } | { img } | { url }
//                 mr:       the http(s) address of its merge request
//                 blocked:  { reason, since }   « Bloqué »: why (may be "") and since when (ms); absent = not blocked
//   label:ID    { name, color, pos }
//   member:ID   { name, initials, color, pos }
//   chat:ID     { text, by, ai?, client, ts, mentions? }  ID sorts by creation time; mentions as on comments
//   act:ID      { text, by, ai?, ts, card?, to?, cards? }  ID sorts by creation time
//                 moves: to = the target list id; cards = the ids when several cards moved at once.
//                 Older moves have neither (see stats.js)
//   shape:ID    { type, x, y, w, h, color, pos, text?, from?, to?, pts?, img?, url?, kind?, html? }   the whiteboard
//                 type: rect · ellipse · note · text · line · arrow · pen · image · wire · html
//                 wire: a « Maquette » wireframe piece, kind = button · input · navbar · card · table · image · phone · desktop
//                       (table text: one row per line, cells split by |)
//                 html: a small page (html, at most MAX_HTML characters) run in an isolated frame, see canvas.js
//                 line/arrow: from (x, y) to (x + w, y + h), or between shapes `from` and `to`
//                 pen: pts = [x0, y0, x1, y1, …] relative to (x, y)
//
// An op changes exactly one row:
//   { k, v }     create or replace the row
//   { k, p }     merge-patch the row (RFC 7396: objects merge, null removes a field).
//                Ignored when the row no longer exists, so a late edit cannot
//                resurrect something another person just deleted.
//   { k, d: 1 }  delete the row

export const KEY_RE = /^(meta|(list|card|label|member|chat|act|shape):[\w-]{1,40})$/;
export const MAX_ROW_CHARS = 64 * 1024;
export const MAX_HTML = 40000; // characters of an html shape's page, well inside a row once JSON-escaped
/** The « Maquette » wireframe kinds and their default size [w, h]. */
export const WIRE_KINDS = { button: [140, 44], input: [260, 44], navbar: [640, 56], card: [240, 160], table: [380, 150], image: [240, 160], phone: [300, 600], desktop: [960, 600] };
export const MAX_OPS = 1000;
export const MAX_MESSAGE = 1 << 20; // characters in one WebSocket message

/**
 * Splits a change into batches the server accepts: at most 400 ops and half of MAX_MESSAGE each.
 * A batch the server refuses as too long comes back without its id, so it would never leave the queue.
 */
export function toBatches(ops) {
  const batches = [];
  let batch = [];
  let size = 0;
  for (const op of ops) {
    const length = JSON.stringify(op).length;
    if (batch.length === 400 || (batch.length && size + length > MAX_MESSAGE / 2)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(op);
    size += length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export const isPlain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

export function mergePatch(target, patch) {
  if (!isPlain(patch)) return patch;
  const out = isPlain(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__') continue;
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

/** Applies one op to anything with Map's get/set/delete (a Map, or the Worker's SQL table). */
export function applyOp(rows, op) {
  if (op.d) rows.delete(op.k);
  else if (op.v) rows.set(op.k, op.v);
  else {
    const current = rows.get(op.k);
    if (current) rows.set(op.k, mergePatch(current, op.p));
  }
}

/** Returns why a batch from an untrusted client is malformed, or null when it is fine. */
export function opsError(ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS) return 'bad batch';
  for (const op of ops) {
    if (!isPlain(op) || typeof op.k !== 'string' || !KEY_RE.test(op.k)) return 'bad key';
    if (('v' in op) + ('p' in op) + ('d' in op) !== 1) return 'bad op';
    if ('d' in op ? op.d !== 1 || op.k === 'meta' : !isPlain(op.v ?? op.p)) return 'bad op';
  }
  return null;
}
