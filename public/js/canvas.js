// The whiteboard: shapes, sticky notes, text, arrows, freehand and images on an endless canvas,
// shared live like the cards. Each shape is one `shape:` row (format in ops.js), so sync, the
// AI tools and offline edits work the same way as everywhere else.
import { html, useState, useRef, useEffect, useLayoutEffect } from '../vendor/ui.js';
import { S, commit, toast, apiBase, openMenu } from './store.js';
import * as act from './actions.js';
import { Icon, MenuItem } from './ui.js';
import { uid, cls, ACCENTS } from './lib.js';
import { MAX_HTML, WIRE_KINDS } from './ops.js';

export const COLORS = ['ink', ...ACCENTS]; // 'ink' follows the theme: dark on light, light on dark
const BOX = new Set(['rect', 'ellipse', 'note', 'text', 'image', 'wire', 'html']);
const WORDS = new Set(['rect', 'ellipse', 'note', 'text']);

// The « Maquette » kit: wireframe pieces for quick screens, one `wire` shape each (its `kind`).
// [label, default text]; pieces without text have none to edit. Sizes: WIRE_KINDS. Frames go under everything.
const WIRES = {
  button: ['Bouton', 'Valider'],
  input: ['Champ de texte', 'Votre e-mail'],
  navbar: ['Barre de navigation', 'Mon site'],
  card: ['Carte', 'Titre\nUn court texte.'],
  table: ['Tableau', 'Nom | Date | Statut\n— | — | —\n— | — | —'],
  image: ['Image', null],
  phone: ['Téléphone', null],
  desktop: ['Écran d’ordinateur', null],
};
const FRAMES = new Set(['phone', 'desktop']);
const SAMPLE_HTML = `<style>body{font:15px system-ui;margin:16px}button{font:inherit;padding:6px 14px}</style>
<h3>Ma page</h3>
<button onclick="this.textContent = 'Cliqué !'">Cliquez-moi</button>`;
/** Whether a shape has text to show and edit. */
const hasWords = (s) => WORDS.has(s?.type) || (s?.type === 'wire' && WIRES[s.kind]?.[1] != null);
const SIZE = { rect: [160, 100], ellipse: [160, 100], note: [180, 140], text: [240, 36] };
const TOOLS = [
  ['select', 'cursor', 'Sélection', 'V'],
  ['pen', 'pencil-simple', 'Crayon', 'P'],
  ['rect', 'square', 'Rectangle', 'R'],
  ['ellipse', 'circle', 'Ellipse', 'O'],
  ['arrow', 'arrow-up-right', 'Flèche', 'A'],
  ['line', 'line-segment', 'Trait', 'L'],
  ['text', 'text-t', 'Texte', 'T'],
  ['note', 'note-blank', 'Note', 'N'],
];
const KEYS = Object.fromEntries(TOOLS.map(([tool, , , key]) => [key.toLowerCase(), tool]));

const stroke = (c) => (c === 'ink' || !c ? 'var(--ink)' : c);
const round = (n) => Math.round(n * 10) / 10;

/** A sticky note's paper: its colour washed towards white. */
function paper(c) {
  if (c === 'ink' || !c) return '#eef0f3';
  const n = parseInt(c.slice(1), 16);
  const mix = (v) => Math.round(v + (255 - v) * 0.72);
  return `rgb(${mix(n >> 16)} ${mix((n >> 8) & 255)} ${mix(n & 255)})`;
}

// ─── Geometry ────────────────────────────────────────────────────────────────

const center = (s) => [s.x + s.w / 2, s.y + s.h / 2];

/** Where the segment from a shape's centre towards `toward` leaves its outline, plus a small gap. */
function edge(s, toward) {
  const [cx, cy] = center(s);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (!dx && !dy) return [cx, cy];
  const hw = s.w / 2 + 6;
  const hh = s.h / 2 + 6;
  const t = s.type === 'ellipse' ? 1 / Math.hypot(dx / hw, dy / hh) : Math.min(hw / Math.abs(dx || 1e-9), hh / Math.abs(dy || 1e-9));
  return [cx + dx * Math.min(t, 1), cy + dy * Math.min(t, 1)];
}

/** A line or arrow's two ends: its own, or on the outline of the shapes it connects. */
export function ends(s, byId) {
  const A = s.from && byId.get(s.from);
  const B = s.to && byId.get(s.to);
  let a = A ? center(A) : [s.x, s.y];
  let b = B ? center(B) : [s.x + s.w, s.y + s.h];
  if (A) a = edge(A, b);
  if (B) b = edge(B, a);
  return [a, b];
}

function bounds(s, byId) {
  if (s.type !== 'line' && s.type !== 'arrow') return { x: s.x, y: s.y, w: s.w, h: s.h };
  const [a, b] = ends(s, byId);
  return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) };
}

function penPath(s) {
  const p = s.pts || [];
  const at = (i) => `${round(s.x + p[i])} ${round(s.y + p[i + 1])}`;
  if (p.length < 4) return `M${at(0)}h0.1`;
  let d = `M${at(0)}`;
  for (let i = 2; i < p.length - 2; i += 2) {
    const mx = s.x + (p[i] + p[i + 2]) / 2;
    const my = s.y + (p[i + 1] + p[i + 3]) / 2;
    d += `Q${at(i)} ${round(mx)} ${round(my)}`;
  }
  return d + `L${at(p.length - 2)}`;
}

// ─── Edits, with undo ────────────────────────────────────────────────────────

const undos = [];

/** Commits shape ops and remembers how to take them back (Ctrl+Z). */
function change(ops) {
  if (!ops.length) return;
  const back = ops.map((op) => {
    const now = S.board.shapeById.get(op.k.slice(6));
    if (!now) return { k: op.k, d: 1 };
    const { id, ...row } = now;
    return { k: op.k, v: row };
  });
  undos.push(back.reverse());
  if (undos.length > 100) undos.shift();
  commit(ops);
}

function undo() {
  const ops = undos.pop();
  if (ops) commit(ops);
}

const topPos = () => (S.board.shapes.at(-1)?.pos || 0) + 1000;

/** Adds a shape on top, or with `under` beneath everything (a phone or desktop frame). */
function add(shape, under = false) {
  const id = uid();
  change([{ k: 'shape:' + id, v: { ...shape, pos: under ? (S.board.shapes[0]?.pos || 0) - 1000 : topPos() } }]);
  return id;
}

// ─── The canvas ──────────────────────────────────────────────────────────────

const cams = new Map(); // per board, so switching views keeps your place

export function Canvas() {
  const { board } = S;
  const [cam, setCam] = useState(() => cams.get(S.boardId) || { x: 80, y: 60, z: 1 });
  const [tool, setTool] = useState('select');
  const [color, setColor] = useState('ink');
  const [selected, setSelected] = useState(() => new Set());
  const [editing, setEditing] = useState(null);
  const [coding, setCoding] = useState(null); // the html shape whose code is being edited
  const [gesture, setGesture] = useState(null);
  const root = useRef(null);
  const g = useRef(null); // the live gesture, read by pointer handlers between renders
  g.current = gesture;
  cams.set(S.boardId, cam);

  const toWorld = (e) => {
    const r = root.current.getBoundingClientRect();
    return [(e.clientX - r.left - cam.x) / cam.z, (e.clientY - r.top - cam.y) / cam.z];
  };

  // What is drawn: the board's shapes, with the gesture in progress applied.
  let shapes = board.shapes.filter((s) => s.type);
  if (gesture?.kind === 'move') {
    shapes = shapes.map((s) => (selected.has(s.id) && !(s.from || s.to) ? { ...s, x: s.x + gesture.dx, y: s.y + gesture.dy } : s));
  } else if (gesture?.kind === 'resize') {
    shapes = shapes.map((s) => (s.id === gesture.id ? { ...s, w: gesture.w, h: gesture.h } : s));
  }
  const byId = new Map(shapes.map((s) => [s.id, s]));
  const draft = gesture?.kind === 'create' || gesture?.kind === 'pen' ? gesture.shape : null;

  // ── Zoom and pan ──
  const zoomAt = (sx, sy, z) => {
    z = Math.min(4, Math.max(0.1, z));
    setCam((c) => ({ x: sx - ((sx - c.x) / c.z) * z, y: sy - ((sy - c.y) / c.z) * z, z }));
  };
  useEffect(() => {
    const el = root.current;
    const wheel = (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        zoomAt(e.clientX - r.left, e.clientY - r.top, cam.z * Math.exp(-e.deltaY * 0.01));
      } else setCam((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [cam.z]);

  const fit = () => {
    if (!shapes.length) return setCam({ x: 80, y: 60, z: 1 });
    const all = shapes.map((s) => bounds(s, byId));
    const x0 = Math.min(...all.map((b) => b.x));
    const y0 = Math.min(...all.map((b) => b.y));
    const x1 = Math.max(...all.map((b) => b.x + b.w));
    const y1 = Math.max(...all.map((b) => b.y + b.h));
    const r = root.current.getBoundingClientRect();
    const z = Math.min(2, Math.max(0.1, Math.min((r.width - 160) / (x1 - x0 || 1), (r.height - 200) / (y1 - y0 || 1))));
    setCam({ x: r.width / 2 - ((x0 + x1) / 2) * z, y: (r.height - 60) / 2 - ((y0 + y1) / 2) * z, z });
  };
  useEffect(() => void (!cams.has(S.boardId + ':seen') && (cams.set(S.boardId + ':seen', true), fit())), []);

  // ── Pointer ──
  const down = (e) => {
    if (editing && byId.get(editing)?.type === 'html') setEditing(null); // a click outside the page in use
    else if (editing) return;
    try {
      root.current.setPointerCapture(e.pointerId);
    } catch {} // e.g. a pointer that is already gone
    const p = toWorld(e);
    const hit = e.target.closest?.('[data-id]')?.dataset.id;
    const start = { sx: e.clientX, sy: e.clientY, p };
    // Right or middle button: move the view, whatever the tool and whatever is under the pointer.
    if (S.readOnly || e.button === 1 || e.button === 2) return setGesture({ kind: 'pan', cam0: cam, ...start });
    if (e.target.closest?.('[data-handle]')) {
      const s = byId.get([...selected][0]);
      return setGesture({ kind: 'resize', id: s.id, w: s.w, h: s.h, w0: s.w, h0: s.h, ratio: s.type === 'image' ? s.w / s.h : 0, ...start });
    }
    if (tool === 'select' && !hit) {
      // A finger on empty space moves the view (phones have no right button); the mouse draws a selection box.
      if (e.pointerType === 'touch') return setGesture({ kind: 'pan', cam0: cam, ...start });
      return setGesture({ kind: 'box', p2: p, add: e.shiftKey ? selected : new Set(), ...start });
    }
    if (tool === 'select') {
      const next = new Set(e.shiftKey || selected.has(hit) ? selected : []);
      if (e.shiftKey && selected.has(hit)) next.delete(hit);
      else next.add(hit);
      setSelected(next);
      return setGesture({ kind: 'move', dx: 0, dy: 0, ...start });
    }
    const base = { type: tool, x: p[0], y: p[1], w: 0, h: 0, color: tool === 'note' && color === 'ink' ? ACCENTS[2] : color };
    if (tool === 'pen') return setGesture({ kind: 'pen', shape: { ...base, pts: [0, 0] }, ...start });
    const from = (tool === 'arrow' || tool === 'line') && hit && BOX.has(byId.get(hit)?.type) ? hit : undefined;
    setGesture({ kind: 'create', shape: { ...base, ...(from && { from }) }, ...start });
  };

  const move = (e) => {
    const gs = g.current;
    if (!gs) return;
    const p = toWorld(e);
    if (gs.kind === 'pan') setCam({ ...gs.cam0, x: gs.cam0.x + e.clientX - gs.sx, y: gs.cam0.y + e.clientY - gs.sy });
    else if (gs.kind === 'move') setGesture({ ...gs, dx: p[0] - gs.p[0], dy: p[1] - gs.p[1] });
    else if (gs.kind === 'box') setGesture({ ...gs, p2: p });
    else if (gs.kind === 'resize') {
      const w = Math.max(20, gs.w0 + p[0] - gs.p[0]);
      setGesture({ ...gs, w, h: gs.ratio ? w / gs.ratio : Math.max(20, gs.h0 + p[1] - gs.p[1]) });
    } else if (gs.kind === 'create') setGesture({ ...gs, shape: { ...gs.shape, w: p[0] - gs.p[0], h: p[1] - gs.p[1] } });
    else if (gs.kind === 'pen') {
      const pts = gs.shape.pts;
      const x = p[0] - gs.shape.x;
      const y = p[1] - gs.shape.y;
      if (Math.hypot(x - pts.at(-2), y - pts.at(-1)) * cam.z < 2 || pts.length > 4000) return;
      setGesture({ ...gs, shape: { ...gs.shape, pts: [...pts, round(x), round(y)] } });
    }
  };

  const up = (e) => {
    const gs = g.current;
    setGesture(null);
    if (!gs) return;
    if (gs.kind === 'box') {
      // Everything the box touches; a plain click (no box) just clears the selection.
      const [x0, x1] = [Math.min(gs.p[0], gs.p2[0]), Math.max(gs.p[0], gs.p2[0])];
      const [y0, y1] = [Math.min(gs.p[1], gs.p2[1]), Math.max(gs.p[1], gs.p2[1])];
      const inside = S.board.shapes.filter((s) => {
        const b = bounds(s, byId);
        return b.x <= x1 && b.x + b.w >= x0 && b.y <= y1 && b.y + b.h >= y0;
      });
      return setSelected(new Set([...gs.add, ...(x1 - x0 > 0 || y1 - y0 > 0 ? inside.map((s) => s.id) : [])]));
    }
    if (gs.kind === 'move' && (gs.dx || gs.dy)) {
      change(
        [...selected]
          .map((id) => byId.get(id))
          .filter((s) => s && !(s.from || s.to))
          .map((s) => ({ k: 'shape:' + s.id, p: { x: round(s.x), y: round(s.y) } })),
      );
    } else if (gs.kind === 'resize') {
      change([{ k: 'shape:' + gs.id, p: { w: round(gs.w), h: round(gs.h) } }]);
    } else if (gs.kind === 'pen' && gs.shape.pts.length >= 4) {
      const { pts } = gs.shape;
      const xs = pts.filter((_, i) => i % 2 === 0);
      const ys = pts.filter((_, i) => i % 2 === 1);
      const [mx, my] = [Math.min(...xs), Math.min(...ys)];
      add({
        ...gs.shape,
        x: round(gs.shape.x + mx),
        y: round(gs.shape.y + my),
        w: round(Math.max(...xs) - mx),
        h: round(Math.max(...ys) - my),
        pts: pts.map((v, i) => round(v - (i % 2 ? my : mx))),
      });
    } else if (gs.kind === 'create') {
      const s = gs.shape;
      if (s.type === 'line' || s.type === 'arrow') {
        // The pointer is captured, so e.target is the canvas: look up what is under it instead.
        const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]')?.dataset.id;
        const to = hit && hit !== s.from && BOX.has(byId.get(hit)?.type) ? hit : undefined;
        if (Math.hypot(s.w, s.h) < 6 && !to) return;
        const id = add({ ...s, x: round(s.x), y: round(s.y), w: round(s.w), h: round(s.h), ...(to && { to }) });
        setSelected(new Set([id]));
      } else {
        const small = Math.abs(s.w) < 8 && Math.abs(s.h) < 8;
        const [w, h] = small ? SIZE[s.type] : [Math.abs(s.w), Math.abs(s.h)];
        const id = add({ ...s, x: round(small ? s.x : Math.min(s.x, s.x + s.w)), y: round(small ? s.y : Math.min(s.y, s.y + s.h)), w: round(w), h: round(h) });
        setSelected(new Set([id]));
        if (s.type === 'text' || s.type === 'note') setEditing(id);
      }
      setTool('select');
    }
  };

  // ── Keyboard, paste and drop ──
  const remove = (ids) => change([...ids].filter((id) => S.board.shapeById.has(id)).map((id) => ({ k: 'shape:' + id, d: 1 })));
  useEffect(() => {
    const key = (e) => {
      if (e.key === 'Escape' && editing && byId.get(editing)?.type === 'html') return setEditing(null);
      if (S.readOnly) return;
      if (S.view !== 'canvas' || S.dialogs.length || S.menu || editing || e.target.matches?.('input, textarea, select, [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') return e.preventDefault(), undo();
      if ((e.ctrlKey || e.metaKey) && k === 'a') return e.preventDefault(), setSelected(new Set(S.board.shapes.map((s) => s.id)));
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) return e.preventDefault(), remove(selected), setSelected(new Set());
      if (e.key === 'Escape') return setSelected(new Set()), setTool('select');
      if (e.key === 'Enter' && selected.size === 1 && byId.get([...selected][0])?.type === 'html') return e.preventDefault(), setCoding([...selected][0]);
      if (e.key === 'Enter' && selected.size === 1 && hasWords(byId.get([...selected][0]))) return e.preventDefault(), setEditing([...selected][0]);
      if (KEYS[k]) setTool(KEYS[k]);
    };
    const paste = (e) => {
      if (S.readOnly || S.view !== 'canvas' || editing || e.target.matches?.('input, textarea')) return;
      const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
      if (file) e.preventDefault(), placeImage(file);
    };
    addEventListener('keydown', key);
    addEventListener('paste', paste);
    return () => (removeEventListener('keydown', key), removeEventListener('paste', paste));
  });

  const placeImage = async (file, at) => {
    const r = root.current.getBoundingClientRect();
    const [x, y] = at || [(r.width / 2 - cam.x) / cam.z, (r.height / 2 - cam.y) / cam.z];
    try {
      const img = await act.uploadImage(file);
      const scale = Math.min(1, 480 / img.w);
      const id = add({ type: 'image', img: img.id, x: round(x - (img.w * scale) / 2), y: round(y - (img.h * scale) / 2), w: round(img.w * scale), h: round(img.h * scale), color: 'ink' });
      setSelected(new Set([id]));
    } catch {
      toast('Cette image n’a pas pu être envoyée.', { kind: 'error' });
    }
  };

  /** A « Maquette » piece (or with kind 'html', a page) in the middle of the view, selected. */
  const placeWire = (kind) => {
    const r = root.current.getBoundingClientRect();
    const [w, h] = kind === 'html' ? [360, 240] : WIRE_KINDS[kind];
    const text = WIRES[kind]?.[1];
    const x = round((r.width / 2 - cam.x) / cam.z - w / 2);
    const y = round((r.height / 2 - cam.y) / cam.z - h / 2);
    const id =
      kind === 'html'
        ? add({ type: 'html', x, y, w, h, color: 'ink', html: SAMPLE_HTML })
        : add({ type: 'wire', kind, x, y, w, h, color: 'ink', ...(text != null && { text }) }, FRAMES.has(kind));
    setSelected(new Set([id]));
    setTool('select');
  };

  const recolor = (c) => {
    setColor(c);
    if (selected.size) change([...selected].filter((id) => byId.has(id)).map((id) => ({ k: 'shape:' + id, p: { color: c } })));
  };

  const one = selected.size === 1 ? byId.get([...selected][0]) : null;
  return html`<div
    class=${cls('canvas', `tool-${tool}`, gesture?.kind === 'pan' && 'panning')}
    ref=${root}
    style=${`--gx:${cam.x}px;--gy:${cam.y}px;--gs:${24 * cam.z}px`}
    onPointerDown=${down}
    onPointerMove=${move}
    onPointerUp=${up}
    onPointerCancel=${() => setGesture(null)}
    onContextMenu=${(e) => e.preventDefault()}
    onDblClick=${(e) => {
      // What is under the pointer: the event itself goes to the root, which captured the pointer on press.
      const id = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]')?.dataset.id;
      if (byId.get(id)?.type === 'html') setEditing(id); // use the page inside, until Escape or a click outside
      else if (S.readOnly) return;
      else if (id && hasWords(byId.get(id))) setEditing(id);
      else if (!id && tool === 'select') {
        const [x, y] = toWorld(e);
        const nid = add({ type: 'text', x: round(x), y: round(y - 18), w: 240, h: 36, color });
        setSelected(new Set([nid]));
        setEditing(nid);
      }
    }}
    onDragOver=${(e) => e.preventDefault()}
    onDrop=${(e) => {
      e.preventDefault();
      if (S.readOnly) return;
      const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
      if (file) placeImage(file, toWorld(e));
    }}
  >
    <svg class="canvas-svg">
      <g transform=${`translate(${cam.x} ${cam.y}) scale(${cam.z})`}>
        ${shapes.map((s) => html`<${Shape} key=${s.id} s=${s} byId=${byId} editing=${editing === s.id} onDone=${() => setEditing(null)} />`)}
        ${coding && byId.has(coding) && html`<${CodeEditor} s=${byId.get(coding)} onDone=${() => setCoding(null)} />`}
        ${draft && html`<g class="draft"><${Shape} s=${draftShape(draft)} byId=${byId} /></g>`}
        ${[...selected].map((id) => byId.get(id)).filter(Boolean).map((s) => {
          const b = bounds(s, byId);
          const pad = 6 / cam.z;
          return html`<rect key=${'sel' + s.id} class="sel" x=${b.x - pad} y=${b.y - pad} width=${b.w + 2 * pad} height=${b.h + 2 * pad} rx=${4 / cam.z} style=${`stroke-width:${1.5 / cam.z}`} />`;
        })}
        ${gesture?.kind === 'box' &&
        html`<rect class="sel-box" x=${Math.min(gesture.p[0], gesture.p2[0])} y=${Math.min(gesture.p[1], gesture.p2[1])} width=${Math.abs(gesture.p2[0] - gesture.p[0])} height=${Math.abs(gesture.p2[1] - gesture.p[1])} style=${`stroke-width:${1 / cam.z}`} />`}
        ${one && BOX.has(one.type) && !editing &&
        html`<rect data-handle class="handle" x=${one.x + one.w + 6 / cam.z - 5 / cam.z} y=${one.y + one.h + 6 / cam.z - 5 / cam.z} width=${10 / cam.z} height=${10 / cam.z} rx=${2 / cam.z} style=${`stroke-width:${1.5 / cam.z}`} />`}
      </g>
    </svg>
    ${!shapes.length && !draft && html`<p class="canvas-empty">Tableau blanc vide</p>`}

    ${!S.readOnly &&
    html`<div class="canvas-tools" onPointerDown=${(e) => e.stopPropagation()} onDblClick=${(e) => e.stopPropagation()}>
      ${TOOLS.map(
        ([id, icon, name, key]) => html`<button type="button" key=${id} class=${cls('tool', tool === id && 'on')} title=${`${name} (${key})`} aria-label=${name} aria-pressed=${tool === id} onClick=${() => setTool(id)}>
          <${Icon} name=${icon} />
        </button>`,
      )}
      <label class="tool" title="Image (ou coller, ou glisser un fichier)" aria-label="Image">
        <${Icon} name="image" />
        <input type="file" accept="image/*" class="sr-only" onChange=${(e) => (e.target.files[0] && placeImage(e.target.files[0]), (e.target.value = ''))} />
      </label>
      <button type="button" class="tool" title="Maquette" aria-label="Maquette" onClick=${(e) => openMenu(e.currentTarget, () => html`<${MockupMenu} onPick=${placeWire} />`)}>
        <${Icon} name="layout" />
      </button>
      ${one?.type === 'html' &&
      html`<button type="button" class=${cls('tool', coding && 'on')} title="Modifier le HTML (Entrée)" aria-label="Modifier le HTML" onClick=${() => setCoding(one.id)}><${Icon} name="code" /></button>`}
      <span class="tools-sep" />
      ${COLORS.map(
        (c) => html`<button type="button" key=${c} class=${cls('dot-pick', color === c && 'on')} style=${`--c:${stroke(c)}`} aria-label=${c === 'ink' ? 'Encre' : c} onClick=${() => recolor(c)} />`,
      )}
      <span class="tools-sep" />
      <button type="button" class="tool" title="Annuler (Ctrl+Z)" aria-label="Annuler" onClick=${undo}><${Icon} name="arrow-counter-clockwise" /></button>
    </div>`}

    <div class="canvas-zoom" onPointerDown=${(e) => e.stopPropagation()}>
      <button type="button" class="tool" aria-label="Dézoomer" onClick=${() => zoomAt(root.current.clientWidth / 2, root.current.clientHeight / 2, cam.z / 1.25)}><${Icon} name="minus" /></button>
      <button type="button" class="zoom-n" title="Taille réelle" onClick=${() => zoomAt(root.current.clientWidth / 2, root.current.clientHeight / 2, 1)}>${Math.round(cam.z * 100)} %</button>
      <button type="button" class="tool" aria-label="Zoomer" onClick=${() => zoomAt(root.current.clientWidth / 2, root.current.clientHeight / 2, cam.z * 1.25)}><${Icon} name="plus" /></button>
      <button type="button" class="tool" title="Recentrer" aria-label="Recentrer" onClick=${fit}><${Icon} name="crosshair-simple" /></button>
    </div>
  </div>`;
}

/** A shape being drawn: boxes are drawn from any corner. */
function draftShape(s) {
  if (s.type === 'pen' || s.type === 'line' || s.type === 'arrow') return { ...s, id: 'draft' };
  return { ...s, id: 'draft', x: Math.min(s.x, s.x + s.w), y: Math.min(s.y, s.y + s.h), w: Math.abs(s.w), h: Math.abs(s.h) };
}

// ─── One shape ───────────────────────────────────────────────────────────────

function Shape({ s, byId, editing, onDone }) {
  const c = stroke(s.color);
  const words = hasWords(s) && html`<${Words} s=${s} editing=${editing} onDone=${onDone} />`;
  const fill = `fill:color-mix(in srgb, ${c} 12%, transparent);stroke:${c}`;
  switch (s.type) {
    case 'rect':
      return html`<g data-id=${s.id}><rect x=${s.x} y=${s.y} width=${s.w} height=${s.h} rx="10" class="sh" style=${fill} />${words}</g>`;
    case 'ellipse':
      return html`<g data-id=${s.id}><ellipse cx=${s.x + s.w / 2} cy=${s.y + s.h / 2} rx=${s.w / 2} ry=${s.h / 2} class="sh" style=${fill} />${words}</g>`;
    case 'note':
      return html`<g data-id=${s.id} class="note"><rect x=${s.x} y=${s.y} width=${s.w} height=${s.h} rx="4" style=${`fill:${paper(s.color)}`} />${words}</g>`;
    case 'text':
      return html`<g data-id=${s.id}><rect x=${s.x} y=${s.y} width=${s.w} height=${s.h} class="hit" />${words}</g>`;
    case 'image': {
      const href = s.img ? `${apiBase()}/img/${s.img}` : s.url;
      return html`<g data-id=${s.id}><image href=${href} x=${s.x} y=${s.y} width=${s.w} height=${s.h} preserveAspectRatio="xMidYMid slice" /></g>`;
    }
    case 'wire':
      return html`<g data-id=${s.id} class="wire"><${Wire} s=${s} />${words}</g>`;
    case 'html':
      // Double-click to use the page inside (`editing`); otherwise clicks select and move the shape.
      return html`<g data-id=${s.id} class=${cls('html-shape', editing && 'live')}>
        <rect x=${s.x} y=${s.y} width=${s.w} height=${s.h} rx="6" class="html-bg" />
        <foreignObject x=${s.x} y=${s.y} width=${s.w} height=${s.h}><${HtmlFrame} key=${s.html} code=${s.html} live=${editing} /></foreignObject>
      </g>`;
    case 'pen': {
      const d = penPath(s);
      return html`<g data-id=${s.id}><path d=${d} class="hit-line" /><path d=${d} class="ink" style=${`stroke:${c}`} /></g>`;
    }
    case 'line':
    case 'arrow': {
      const [a, b] = ends(s, byId);
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const [ux, uy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
      const head = s.type === 'arrow' && `${b[0]},${b[1]} ${b[0] - ux * 14 - uy * 7},${b[1] - uy * 14 + ux * 7} ${b[0] - ux * 14 + uy * 7},${b[1] - uy * 14 - ux * 7}`;
      const d = `M${a[0]} ${a[1]}L${b[0] - (head ? ux * 10 : 0)} ${b[1] - (head ? uy * 10 : 0)}`;
      return html`<g data-id=${s.id}>
        <path d=${`M${a[0]} ${a[1]}L${b[0]} ${b[1]}`} class="hit-line" />
        <path d=${d} class="ink" style=${`stroke:${c}`} />
        ${head && html`<polygon points=${head} style=${`fill:${c}`} />`}
      </g>`;
    }
    default:
      return null;
  }
}

/** The text of a shape, and its editor (Ctrl+Enter or a click outside saves, Escape cancels). */
function Words({ s, editing, onDone }) {
  const field = useRef(null);
  const cancelled = useRef(false);
  useLayoutEffect(() => {
    if (!editing) return;
    cancelled.current = false;
    field.current.focus();
    field.current.select();
  }, [editing]);
  const cls_ = `words w-${s.type}${s.type === 'wire' ? ' wk-' + s.kind : ''}`;
  if (!editing && s.type === 'wire' && s.kind === 'table') {
    const rows = (s.text || '').split('\n').filter((line) => line.trim()).map((line) => line.split('|').map((cell) => cell.trim()));
    return html`<foreignObject x=${s.x} y=${s.y} width=${s.w} height=${s.h} style="pointer-events:none"><table class="wire-table">${rows.map((row, i) => html`<tr key=${i}>${row.map((cell, j) => (i ? html`<td key=${j}>${cell}</td>` : html`<th key=${j}>${cell}</th>`))}</tr>`)}</table></foreignObject>`;
  }
  if (!editing) {
    return html`<foreignObject x=${s.x} y=${s.y} width=${s.w} height=${s.h} style="pointer-events:none"><div class=${cls_} style=${`--c:${stroke(s.color)}`}>${s.text || ''}</div></foreignObject>`;
  }
  const save = () => {
    const text = field.current.value.trim();
    onDone();
    if (cancelled.current) return;
    if (s.type === 'text' && !text) return change([{ k: 'shape:' + s.id, d: 1 }]);
    const p = {};
    if (text !== (s.text || '')) p.text = text || null;
    if (s.type === 'text') p.h = Math.max(36, field.current.scrollHeight);
    change([{ k: 'shape:' + s.id, p }]);
  };
  return html`<foreignObject x=${s.x} y=${s.y} width=${s.w} height=${Math.max(s.h, 36)}>
    <textarea
      ref=${field}
      class=${cls_ + ' editing'}
      style=${`--c:${stroke(s.color)}`}
      maxlength="2000"
      defaultValue=${s.text || ''}
      onPointerDown=${(e) => e.stopPropagation()}
      onBlur=${save}
      onKeyDown=${(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') e.preventDefault(), (cancelled.current = true), e.target.blur();
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.target.blur();
      }}
    />
  </foreignObject>`;
}

/** Edits an html shape's code in place; Ctrl+Entrée or a click outside saves, Échap cancels. */
function CodeEditor({ s, onDone }) {
  const field = useRef(null);
  const cancelled = useRef(false);
  useLayoutEffect(() => field.current.focus(), []);
  const save = () => {
    onDone();
    const code = field.current.value;
    if (!cancelled.current && code !== (s.html || '')) change([{ k: 'shape:' + s.id, p: { html: code } }]);
  };
  return html`<foreignObject x=${s.x} y=${s.y} width=${Math.max(s.w, 320)} height=${Math.max(s.h, 200)}>
    <textarea
      ref=${field}
      class="code-edit"
      spellcheck="false"
      aria-label="Code HTML"
      maxlength=${MAX_HTML}
      defaultValue=${s.html || ''}
      onPointerDown=${(e) => e.stopPropagation()}
      onBlur=${save}
      onKeyDown=${(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') e.preventDefault(), (cancelled.current = true), e.target.blur();
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.target.blur();
      }}
    />
  </foreignObject>`;
}

/** A wireframe piece's drawing (its text, if any, is drawn by Words on top). Sober on purpose. */
function Wire({ s }) {
  const { x, y, w, h } = s;
  switch (s.kind) {
    case 'button':
      return html`<rect x=${x} y=${y} width=${w} height=${h} rx="8" class="wire-solid" />`;
    case 'navbar':
      return html`<rect x=${x} y=${y} width=${w} height=${h} class="wire-solid" />
        <circle cx=${x + 24} cy=${y + h / 2} r=${Math.min(10, h / 4)} class="wire-mute" />
        ${w >= 480 // links on a wide bar, a menu button on a narrow (phone) one
          ? [0, 1, 2].map((i) => html`<rect key=${i} x=${x + w - 64 - i * 64} y=${y + h / 2 - 4} width="44" height="8" rx="4" class="wire-mute" />`)
          : [-6, 0, 6].map((d) => html`<rect key=${d} x=${x + w - 36} y=${y + h / 2 + d - 1.5} width="20" height="3" rx="1.5" class="wire-mute" />`)}`;
    case 'image':
      return html`<rect x=${x} y=${y} width=${w} height=${h} rx="4" class="wire-box" />
        <path d=${`M${x} ${y}L${x + w} ${y + h}M${x + w} ${y}L${x} ${y + h}`} class="wire-x" />`;
    case 'phone': {
      const r = Math.min(40, w / 7);
      return html`<rect x=${x} y=${y} width=${w} height=${h} rx=${r} class="wire-solid" />
        <rect x=${x + 12} y=${y + 44} width=${Math.max(0, w - 24)} height=${Math.max(0, h - 80)} rx="6" class="wire-box" />
        <rect x=${x + w / 2 - 30} y=${y + 18} width="60" height="10" rx="5" class="wire-mute" />
        <rect x=${x + w / 2 - 40} y=${y + h - 22} width="80" height="6" rx="3" class="wire-mute" />`;
    }
    case 'desktop':
      return html`<rect x=${x} y=${y} width=${w} height=${h} rx="10" class="wire-box" />
        <path d=${`M${x} ${y + 36}H${x + w}`} class="wire-x" />
        ${[0, 1, 2].map((i) => html`<circle key=${i} cx=${x + 18 + i * 16} cy=${y + 18} r="4.5" class="wire-mute" />`)}
        <rect x=${x + 80} y=${y + 9} width=${Math.max(0, w - 100)} height="18" rx="9" class="wire-solid" />`;
    default: // input, card, table
      return html`<rect x=${x} y=${y} width=${w} height=${h} rx=${s.kind === 'card' ? 10 : 6} class="wire-box" />`;
  }
}

/**
 * An HTML shape's page, in a frame that cannot reach anything: sandboxed with scripts only (an
 * opaque origin: no cookies, storage, or access to this page) and served by /api/frame with a
 * CSP that blocks every request. The frame gets the HTML once by message; new HTML, new frame.
 */
function HtmlFrame({ code, live }) {
  return html`<iframe
    class=${cls('html-frame', live && 'live')}
    src="/api/frame"
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
    title="Page HTML"
    tabindex=${live ? 0 : -1}
    onLoad=${(e) => e.currentTarget.contentWindow?.postMessage(String(code || ''), '*')}
  />`;
}

/** The « Maquette » picker: a wireframe piece in the middle of the view, selected. */
function MockupMenu({ onPick }) {
  return html`
    <div class="menu-label">Maquette</div>
    ${Object.entries(WIRES).map(([kind, [label]]) => html`<${MenuItem} key=${kind} onClick=${() => onPick(kind)}>${label}<//>`)}
    <${MenuItem} onClick=${() => onPick('html')}>Page HTML (HTML, CSS, JS)<//>
  `;
}
