// Entry point: routing (#CODE in the address is the board, #v/<token> its client view), the app shell, motion, global shortcuts.
import { html, render } from '../vendor/ui.js';
import { S, subscribe, set, openBoard, closeBoard, closePanel, filtering, motion, clientId } from './store.js';
import { BOARD_CODE, unreadChat } from './lib.js';
import { Header, FilterBar, Board, BulkBar, SidePanel, goTo } from './board.js';
import { Canvas } from './canvas.js';
import { CardDialog } from './card.js';
import { Landing, Loading, DIALOGS } from './dialogs.js';
import { MenuLayer, Toasts } from './ui.js';

const dialogs = { card: CardDialog, ...DIALOGS };


function App() {
  if (!S.boardId) return html`<${Landing} /><${Toasts} />`;
  if (!S.board) return html`<${Loading} />`;
  const top = S.dialogs.length - 1;
  return html`
    <${Header} />
    ${S.view === 'cards' && html`<${FilterBar} />`}
    <div class="stage">
      <div class="scenes" style=${`--i:${S.view === 'canvas' ? 1 : 0}`}>
        <section class="scene" inert=${S.view !== 'cards'}><${Board} /></section>
        <section class="scene" inert=${S.view !== 'canvas'}><${Canvas} /></section>
      </div>
      <${SidePanel} />
    </div>
    ${S.view === 'cards' && html`<${BulkBar} />`}
    ${S.dialogs.map(({ name, key, ...props }, i) => html`<${dialogs[name]} key=${key} dkey=${key} top=${i === top} ...${props} />`)}
    ${top < 0 && html`<${MenuLayer} /><${Toasts} />`}
  `;
}

// ─── Motion ──────────────────────────────────────────────────────────────────
// When the board changes (someone moves, adds or deletes a card or a list), the things
// that changed place slide there instead of jumping. Only those are measured.

const MOVE = { duration: 280, easing: 'cubic-bezier(0.22, 0.8, 0.24, 1)' };
const still = matchMedia('(prefers-reduced-motion: reduce)');
let placed = new Map(); // what was last painted: selector -> where it sits

function placement() {
  const map = new Map();
  S.board?.lists.forEach((list, i) => {
    map.set(`.list[data-id="${list.id}"]`, `${i}`);
    list.cards.forEach((card, j) => map.set(`.card[data-id="${card.id}"]`, `${list.id}/${j}`));
  });
  return map;
}

function paint() {
  const unread = S.board && !S.readOnly ? unreadChat(S.board.chat, S.chatRead, S.me, clientId).count : 0;
  document.title = S.board ? `${unread ? `(${unread}) ` : ''}${S.board.title || 'Sans titre'} · Tralalero` : 'Tralalero';
  const root = document.getElementById('app');
  const next = placement();
  const { skip, glide } = motion;
  motion.skip = false;
  motion.glide = null;

  // First paint of a board: its columns and cards cascade in. A filtered view or a drop
  // the user just made: nothing to slide.
  const opening = !still.matches && placed.size === 0 && next.size > 0;
  const animate = !still.matches && !skip && placed.size > 0 && !filtering();
  const moved = [];
  const added = [];
  if (animate) {
    for (const [selector, where] of next) {
      if (!placed.has(selector)) added.push(selector);
      else if (placed.get(selector) !== where) moved.push(selector);
    }
  }
  const before = moved.length <= 60 ? moved.map((selector) => [selector, root.querySelector(selector)?.getBoundingClientRect()]) : [];

  render(html`<${App} />`, root);
  placed = next;

  for (const [selector, from] of before) {
    const el = from && root.querySelector(selector);
    if (!el) continue;
    const to = el.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], MOVE);
  }
  if (added.length <= 12) {
    for (const selector of added) {
      root.querySelector(selector)?.animate([{ opacity: 0, transform: 'translateY(8px) scale(0.97)' }, { opacity: 1, transform: 'none' }], MOVE);
    }
  }
  if (opening) {
    S.board.lists.forEach((list, i) => {
      const at = i * 45;
      root.querySelector(`.list[data-id="${list.id}"]`)?.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { ...MOVE, delay: at, fill: 'backwards' });
      list.cards.slice(0, 12).forEach((card, j) => {
        root.querySelector(`.card[data-id="${card.id}"]`)?.animate([{ opacity: 0, transform: 'translateY(8px) scale(0.98)' }, { opacity: 1, transform: 'none' }], { ...MOVE, delay: at + 60 + j * 28, fill: 'backwards' });
      });
    });
    root.querySelector('.add-list')?.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { ...MOVE, delay: S.board.lists.length * 45, fill: 'backwards' });
  }
  // A dropped card or list travels from where it was released into its slot.
  const landed = glide && !still.matches && root.querySelector(glide.selector);
  if (landed) {
    const to = landed.getBoundingClientRect();
    const dx = glide.from.left + glide.from.width / 2 - (to.left + to.width / 2);
    const dy = glide.from.top + glide.from.height / 2 - (to.top + to.height / 2);
    landed.style.zIndex = 3;
    landed.animate([{ transform: `translate(${dx}px, ${dy}px) scale(1.02)` }, { transform: 'none' }], MOVE).onfinish = () => (landed.style.zIndex = '');
  }
}
subscribe(paint);

// ─── Routing ─────────────────────────────────────────────────────────────────

function route() {
  const view = /^#v\/([\w-]{43})$/.exec(location.hash)?.[1]; // the client view: #v/<token>
  const code = decodeURIComponent(location.hash.slice(1)).trim().toUpperCase();
  if (view) {
    if (view !== S.boardId) openBoard(view, true);
  } else if (BOARD_CODE.test(code)) {
    if (code !== S.boardId || S.readOnly) openBoard(code);
  } else {
    closeBoard();
  }
}
addEventListener('hashchange', route);
route();

// ─── Shortcuts ───────────────────────────────────────────────────────────────

addEventListener('keydown', (e) => {
  if (!S.board || S.dialogs.length || S.menu || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const typing = e.target.matches?.('input, textarea, select');
  if (e.key === 'Escape' && !typing) {
    if (S.selecting) set({ selecting: false, selected: new Set() });
    else closePanel();
  } else if (!typing && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.target.closest?.('[role=tablist]')) {
    // The board and the whiteboard sit side by side: ← cards, → drawing.
    goTo(e.key === 'ArrowLeft' ? 'cards' : 'canvas');
  } else if (typing || S.view === 'canvas') {
    return; // the whiteboard has its own keys
  } else if (e.key === '/') {
    e.preventDefault();
    document.getElementById('search').focus();
  } else if (e.key.toLowerCase() === 'n' && !S.readOnly) {
    e.preventDefault();
    set({ composing: '+list' });
  }
});
