// The board screen: header, lists, cards, drag and drop, bulk bar, chat/activity panel.
import { html, useState, useEffect, useLayoutEffect, useRef } from '../vendor/ui.js';
import Sortable from '../vendor/sortable.js';
import {
  S, set, apiBase, notifyMode, setNotify, openDialog, openMenu, closeMenu, pauseRender, toggleCollapsed, cardMatches, filtering, markChatRead, clientId, closePanel, motion,
} from './store.js';
import * as act from './actions.js';
import { Icon, Avatar, Editable, MenuItem, autosize, useMentions, Rich } from './ui.js';
import { cls, ACCENTS, accentLabel, isHex, isHttpsUrl, isDoneTitle, fmtDateTime, byPos, plural, authorName, mrNumber, listLimit, blockedOf, unreadChat } from './lib.js';

// ─── Drag and drop ───────────────────────────────────────────────────────────

// A drag ends with a click on whatever is under the pointer; swallow that one click.
let lastDrop = 0;
addEventListener('click', (e) => Date.now() - lastDrop < 80 && (e.stopPropagation(), e.preventDefault()), true);

/**
 * Makes the children of `ref` sortable. SortableJS moves DOM nodes itself, so
 * rendering is paused during a drag; on drop the node is put back where Preact
 * rendered it and `onDrop(id, containerId, prevId, nextId)` updates the data instead.
 */
let released = null; // where the dragged clone was when the pointer let go
const noteRelease = () => (released ||= document.querySelector('.dragging')?.getBoundingClientRect() || null);

const still = matchMedia('(prefers-reduced-motion: reduce)');

// Columns change height when a card leaves or enters them. Note their heights just before
// the library moves the slot, then glide each one from the old height to the new.
let heights = null;
const noteHeights = () => (heights = new Map([...document.querySelectorAll('.list')].map((list) => [list, list.offsetHeight])));
function glideHeights() {
  if (!heights || still.matches) return;
  for (const [list, from] of heights) {
    const to = list.offsetHeight;
    if (Math.abs(to - from) > 1) {
      list.animate([{ height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' }], { duration: 240, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
    }
  }
  heights = null;
}

// The dragged card leans a little with the pointer's sideways speed and eases back upright
// when the pointer stops: a damped follow, never a bounce.
function startTilt() {
  if (still.matches) return () => {};
  let lastX = null, lastT = 0, speed = 0, angle = 0, prev = performance.now(), frame = 0;
  const track = (e) => {
    const now = performance.now();
    if (lastX !== null && now > lastT) speed += (((e.clientX - lastX) / (now - lastT)) - speed) * 0.25; // px per ms, smoothed
    lastX = e.clientX;
    lastT = now;
  };
  const tick = (now) => {
    const dt = Math.min(now - prev, 50);
    prev = now;
    if (now - lastT > 60) speed *= Math.exp(-dt / 90); // the pointer has stopped
    const target = Math.max(-4, Math.min(4, speed * 2.5));
    angle += (target - angle) * (1 - Math.exp(-dt / 110));
    const card = document.querySelector('.dragging');
    if (card) card.style.rotate = `${angle.toFixed(2)}deg`;
    frame = requestAnimationFrame(tick);
  };
  addEventListener('pointermove', track, { passive: true });
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    removeEventListener('pointermove', track);
  };
}
let stopTilt = () => {};

// The column a dragged card would land in gets a highlight.
let target = null;
function markTarget(el) {
  const list = el?.closest('.list') || null;
  if (list === target) return;
  target?.classList.remove('drop-target');
  (target = list)?.classList.add('drop-target');
}

function useSortable(ref, options, onDrop) {
  const instance = useRef(null);
  const drop = useRef(onDrop);
  drop.current = onDrop;

  useEffect(() => {
    let origin = null;
    instance.current = Sortable.create(ref.current, {
      animation: 220,
      easing: 'cubic-bezier(0.2, 0, 0, 1)',
      forceFallback: true, // same look and behaviour in every browser, touch included
      fallbackOnBody: true,
      fallbackTolerance: 5, // below this a press is a click, not a drag
      delay: 180, // long-press to drag on touch screens, so swiping still scrolls
      delayOnTouchOnly: true,
      touchStartThreshold: 5,
      ghostClass: 'drop-slot',
      dragClass: 'dragging',
      scrollSensitivity: 100,
      scrollSpeed: 10,
      disabled: S.readOnly, // the client view: nothing moves
      ...options,
      onMove(e) {
        markTarget(e.to);
        noteHeights();
      },
      onChange: glideHeights,
      onStart(e) {
        origin = e.item.nextElementSibling;
        released = null;
        pauseRender(true);
        document.documentElement.classList.add('drag-active');
        stopTilt = startTilt();
        // Note where the clone is at the moment of release, before the library removes it.
        for (const type of ['pointerup', 'mouseup', 'touchend']) addEventListener(type, noteRelease, { capture: true, once: true });
      },
      onEnd({ item, from, to }) {
        const prev = item.previousElementSibling?.dataset.id;
        const next = item.nextElementSibling?.dataset.id;
        const moved = to !== from || item.nextElementSibling !== origin;
        // Stop the library's own sibling animations, then put the DOM back as Preact rendered it.
        for (const el of new Set([...from.children, ...to.children])) el.style.transform = el.style.transition = '';
        from.insertBefore(item, origin);
        document.documentElement.classList.remove('drag-active');
        markTarget(null);
        stopTilt();
        lastDrop = Date.now();
        // The next paint must not slide the neighbours (they are already in place), only land this item.
        const kind = item.classList.contains('list') ? 'list' : 'card';
        motion.skip = true;
        motion.glide = released && { selector: `.${kind}[data-id="${item.dataset.id}"]`, from: released };
        if (moved) drop.current(item.dataset.id, to.dataset.id, prev, next);
        pauseRender(false);
      },
    });
    return () => instance.current.destroy();
  }, []);

  return instance;
}

// ─── Header ──────────────────────────────────────────────────────────────────

const toggleIn = (key, id) => {
  const next = new Set(S[key]);
  if (!next.delete(id)) next.add(id);
  set({ [key]: next });
};

const clearFilters = () => set({ query: '', fMembers: new Set(), fLabels: new Set() });

const togglePanel = (name) => (S.panel === name && !S.panelClosing ? closePanel() : set({ panel: name, panelClosing: false }));

/** Cartes and Dessin are two scenes side by side; ← / → or the header button move between them. */
export const goTo = (view) => view !== S.view && set({ view, selecting: false, selected: new Set() });

/** The client view's header: the title, a clear « read-only » mark, search, Dessin and Bilan. Nothing that edits. */
function ViewHeader() {
  return html`<header class="bar">
    <a class="brand" href="#" title="Tralalero" aria-label="Accueil"><img src="logo.webp" alt="" width="36" height="36" /></a>
    <div class="editable static board-title">${S.board.title || 'Sans titre'}</div>
    <span class="view-mark"><${Icon} name="eye" />Vue client · lecture seule</span>
    ${S.status === 'offline' && html`<span class="sync"><${Icon} name="cloud-slash" /><span>Hors ligne</span></span>`}
    <span class="grow" />
    ${S.view === 'cards' &&
    html`<label class=${cls('search', S.query && 'has-query')}>
      <${Icon} name="magnifying-glass" />
      <input id="search" type="search" placeholder="Rechercher…" aria-label="Rechercher une carte" value=${S.query} onInput=${(e) => set({ query: e.target.value })} />
    </label>`}
    <button type="button" class="bar-btn view-toggle" title=${S.view === 'canvas' ? 'Cartes (←)' : 'Dessin (→)'} onClick=${() => goTo(S.view === 'canvas' ? 'cards' : 'canvas')}>
      <${Icon} name=${S.view === 'canvas' ? 'kanban' : 'pencil-simple'} key=${S.view} /><span>${S.view === 'canvas' ? 'Cartes' : 'Dessin'}</span>
    </button>
    <button type="button" class="bar-btn" onClick=${() => openDialog('bilan')}><${Icon} name="chart-line-up" /><span>Bilan</span></button>
  </header>`;
}

export function Header() {
  if (S.readOnly) return html`<${ViewHeader} />`;
  const { board } = S;
  const me = board.memberById.get(S.me);
  const filters = S.fMembers.size + S.fLabels.size;
  const { count: unread, mentions } = S.panel === 'chat' ? { count: 0, mentions: 0 } : unreadChat(board.chat, S.chatRead, S.me, clientId);

  return html`<header class="bar">
    <a class="brand" href="#" title="Mes tableaux" aria-label="Retour à mes tableaux"><img src="logo.webp" alt="" width="36" height="36" /></a>
    <${Editable} class="board-title" value=${board.title || 'Sans titre'} label="Nom du tableau" maxLength=${80} onSave=${act.setTitle} />
    ${S.status === 'offline' &&
    html`<span class="sync" title="Vos modifications seront envoyées dès le retour de la connexion">
      <${Icon} name="cloud-slash" /><span>Hors ligne${S.pending > 0 ? ` · ${S.pending} en attente` : ''}</span>
    </span>`}
    <span class="grow" />
    ${S.view === 'cards' &&
    html`    <label class=${cls('search', S.query && 'has-query')}>
      <${Icon} name="magnifying-glass" />
      <input
        id="search"
        type="search"
        placeholder="Rechercher…"
        aria-label="Rechercher une carte"
        value=${S.query}
        onInput=${(e) => set({ query: e.target.value })}
        onKeyDown=${(e) => e.key === 'Escape' && (set({ query: '' }), e.target.blur())}
      />
    </label>
    <button type="button" class=${cls('bar-btn wide-only', filters > 0 && 'on')} aria-label="Filtrer" onClick=${(e) => openMenu(e.currentTarget, () => html`<${FilterMenu} />`, 'end')}>
      <${Icon} name="funnel" /><span>Filtrer</span>${filters > 0 && html`<b class="pip">${filters}</b>`}
    </button>`}
    <button type="button" class="bar-btn view-toggle" title=${S.view === 'canvas' ? 'Cartes (←)' : 'Dessin (→)'} onClick=${() => goTo(S.view === 'canvas' ? 'cards' : 'canvas')}>
      <${Icon} name=${S.view === 'canvas' ? 'kanban' : 'pencil-simple'} key=${S.view} /><span>${S.view === 'canvas' ? 'Cartes' : 'Dessin'}</span>
    </button>
    <button type="button" class=${cls('bar-btn', S.panel === 'chat' && !S.panelClosing && 'on')} aria-label=${unread > 0 ? `Discussion, ${unread} non lus${mentions ? `, ${mentions} vous mentionnent` : ''}` : 'Discussion'} onClick=${() => togglePanel('chat')}>
      <${Icon} name="chat-circle-dots" /><span>Discussion</span>${unread > 0 && html`<b class=${cls('pip alert', mentions && 'mention')}>${mentions ? '@' : ''}${unread > 9 ? '9+' : unread}</b>`}
    </button>
    <button type="button" class="bar-btn wide-only" aria-label="Partager" onClick=${() => openDialog('share')}>
      <${Icon} name="share-network" /><span>Partager</span>
    </button>
    <${Faces} members=${othersHere()} label="Sur le tableau :" />
    <button type="button" class="me wide-only" title=${me ? `Connecté en tant que ${me.name}` : 'Choisir mon profil'} aria-label="Mon profil" onClick=${() => openDialog('identity')}>
      <${Avatar} member=${me} />
    </button>
    <button type="button" class="bar-btn square" aria-label="Menu du tableau" onClick=${(e) => openMenu(e.currentTarget, () => html`<${MainMenu} />`, 'end')}>
      <${Icon} name="dots-three" />
    </button>
  </header>`;
}

function MainMenu() {
  const narrow = matchMedia('(max-width: 760px)').matches; // these two leave the header on a phone
  const filters = S.fMembers.size + S.fLabels.size;
  return html`
    ${narrow &&
    html`<${MenuItem} icon="user-circle" onClick=${() => openDialog('identity')}>Mon profil<//>
      <${MenuItem} icon="funnel" checked=${filters > 0} onClick=${() => openMenu(S.menu?.anchor || document.querySelector('.bar-btn.square'), () => html`<${FilterMenu} />`, 'end')}>Filtrer<//>
      <hr />`}
    <${MenuItem} icon="cursor-click" checked=${S.selecting} onClick=${() => set({ selecting: !S.selecting, selected: new Set(), composing: null })}>Sélectionner des cartes<//>
    <${MenuItem} icon="share-network" onClick=${() => openDialog('share')}>Partager<//>
    <${MenuItem} icon="tag" onClick=${() => openDialog('settings')}>Étiquettes et membres<//>
    <${MenuItem} icon="file-arrow-up" onClick=${() => openDialog('import')}>Importer / Exporter<//>
    <${MenuItem} icon="clock-counter-clockwise" onClick=${() => togglePanel('activity')}>Activité<//>
    <${MenuItem} icon="chart-line-up" onClick=${() => openDialog('bilan')}>Bilan<//>
    <${MenuItem} icon="trash" onClick=${() => openDialog('trash')}>Corbeille<//>
    <${MenuItem} icon="image" onClick=${() => openDialog('appearance')}>Apparence<//>
    <${NotifyItems} />
    <hr />
    <${MenuItem} icon="sign-out" onClick=${() => (location.hash = '')}>Quitter le tableau<//>
    <${MenuItem}
      icon="trash"
      danger
      onClick=${() =>
        openDialog('confirm', {
          title: 'Supprimer ce tableau ?',
          text: 'Effacé pour tout le monde, cartes comprises. Irréversible.',
          action: 'Supprimer le tableau',
          run: act.deleteBoard,
        })}
    >Supprimer le tableau<//>
  `;
}

/** System notifications for this device: off by default, then mentions of me, optionally every chat message. */
function NotifyItems() {
  if (typeof Notification === 'undefined') return null; // e.g. Safari on an iPhone, outside the home screen app
  const mode = notifyMode();
  return html`<${MenuItem} icon="bell" keepOpen checked=${Boolean(mode)} onClick=${() => setNotify(mode ? '' : 'mentions')}>${mode ? 'Notifications activées' : 'Activer les notifications'}<//>
    ${mode && html`<${MenuItem} icon="chat-circle-dots" keepOpen checked=${mode === 'all'} onClick=${() => setNotify(mode === 'all' ? 'mentions' : 'all')}>Tous les messages<//>`}`;
}

function FilterMenu() {
  const { members, labels } = S.board;
  return html`
    <div class="menu-label">Membres</div>
    ${members.length === 0 && html`<div class="menu-empty">Aucun membre</div>`}
    ${members.map(
      (m) => html`<${MenuItem} key=${m.id} keepOpen icon=${html`<${Avatar} member=${m} />`} checked=${S.fMembers.has(m.id)} onClick=${() => toggleIn('fMembers', m.id)}>${m.name}<//>`,
    )}
    <div class="menu-label">Étiquettes</div>
    ${labels.length === 0 && html`<div class="menu-empty">Aucune étiquette</div>`}
    ${labels.map(
      (l) => html`<${MenuItem} key=${l.id} keepOpen icon=${html`<span class=${'dot c-' + l.color} />`} checked=${S.fLabels.has(l.id)} onClick=${() => toggleIn('fLabels', l.id)}>${l.name}<//>`,
    )}
    ${filtering() && html`<hr /><${MenuItem} icon="x" onClick=${clearFilters}>Effacer les filtres<//>`}
  `;
}

/** Says what is being filtered and how much is hidden, so missing cards are never a mystery. */
export function FilterBar() {
  if (!filtering()) return null;
  const { board } = S;
  const all = board.lists.flatMap((list) => list.cards);
  const shown = all.filter(cardMatches).length;
  const chip = (key, text, remove, lead) => html`<span key=${key} class="chip">
    ${lead}<span>${text}</span>
    <button type="button" aria-label=${`Retirer le filtre ${text}`} onClick=${remove}><${Icon} name="x" /></button>
  </span>`;

  return html`<div class="filter-bar">
    <span class="filter-count">${shown} sur ${all.length} carte${all.length > 1 ? 's' : ''}</span>
    ${S.query.trim() && chip('q', `« ${S.query.trim()} »`, () => set({ query: '' }), html`<${Icon} name="magnifying-glass" />`)}
    ${[...S.fMembers].map((id) => {
      const m = board.memberById.get(id);
      return chip(id, m.name, () => toggleIn('fMembers', id), html`<${Avatar} member=${m} />`);
    })}
    ${[...S.fLabels].map((id) => {
      const l = board.labelById.get(id);
      return chip(id, l.name, () => toggleIn('fLabels', id), html`<span class=${'dot c-' + l.color} />`);
    })}
    <button type="button" class="link" onClick=${clearFilters}>Tout effacer</button>
  </div>`;
}

// ─── Board, lists, cards ─────────────────────────────────────────────────────

export function Board() {
  const lists = useRef(null);
  useSortable(
    lists,
    { draggable: '.list', handle: '.list-head', filter: 'button, input, textarea', preventOnFilter: false },
    (id, _container, prev, next) => act.moveList(id, prev, next),
  );

  return html`<main class="board">
    <div class="lists" ref=${lists}>${S.board.lists.map((list) => html`<${List} key=${list.id} list=${list} />`)}</div>
    ${!S.readOnly && html`<${AddList} />`}
  </main>`;
}

function List({ list }) {
  const cards = filtering() ? list.cards.filter(cardMatches) : list.cards;
  const style = isHex(list.accent) ? `--tag:${list.accent}` : '';

  if (S.collapsed.has(list.id)) {
    return html`<section
      class="list collapsed list-head"
      data-id=${list.id}
      style=${style}
      role="button"
      tabindex="0"
      title="Déplier la liste"
      onClick=${() => toggleCollapsed(list.id)}
      onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleCollapsed(list.id))}
    >
      <${Icon} name="caret-right" />
      <${Count} list=${list} />
      <span class="collapsed-title">${list.title}</span>
    </section>`;
  }

  return html`<section class="list" data-id=${list.id} style=${style}>
    <header class="list-head">
      <${Editable} class="list-title" value=${list.title} label="Nom de la liste" maxLength=${80} onSave=${(title) => act.renameList(list, title)} />
      <${Count} list=${list} shown=${filtering() ? cards.length : null} />
      ${!S.readOnly &&
      html`<button type="button" class="icon-btn" aria-label="Actions de la liste" onClick=${(e) => openMenu(e.currentTarget, () => html`<${ListMenu} id=${list.id} />`, 'end')}>
        <${Icon} name="dots-three" />
      </button>`}
    </header>
    <${Cards} list=${list} cards=${cards} />
    ${!S.selecting && !S.readOnly && html`<${Composer} list=${list} />`}
  </section>`;
}

/**
 * The card counter: « 5 », « 2/5 » while filtering, « 3 / 3 » against the list's limit. A list over
 * its limit gets the warning colour; nothing is ever blocked.
 */
function Count({ list, shown = null }) {
  const n = list.cards.length;
  const limit = listLimit(list);
  const over = limit !== null && n > limit;
  const tip = limit === null ? undefined : over ? `${plural(n, 'carte', 'cartes')} pour une limite de ${limit}` : `Limite : ${plural(limit, 'carte', 'cartes')}`;
  return html`<span class=${cls('count', over && 'over')} title=${tip}>${shown !== null ? `${shown}/${n}` : limit !== null ? `${n} / ${limit}` : n}</span>`;
}

/** The list menu's « Limite de cartes… » field. Enter or OK saves; empty or 0 removes the limit. */
function LimitField({ list }) {
  const field = useRef(null);
  useEffect(() => void requestAnimationFrame(() => field.current?.focus()), []); // after the menu takes focus
  const limit = listLimit(list);
  const save = (e) => {
    e.preventDefault();
    const value = Math.floor(Number(e.target.elements.limit.value)) || null;
    closeMenu();
    if (value !== limit) act.setListLimit(list, value > 0 ? value : null);
  };
  return html`
    <div class="menu-label">Limite de cartes</div>
    <form class="menu-field row" onSubmit=${save}>
      <input name="limit" type="number" inputmode="numeric" min="0" max="999" step="1" class="input" value=${limit ?? ''} placeholder="Aucune" aria-label="Nombre maximum de cartes" ref=${field} />
      <button type="submit" class="btn">OK</button>
    </form>
    ${limit !== null && html`<${MenuItem} icon="x" onClick=${() => act.setListLimit(list, null)}>Retirer la limite<//>`}
  `;
}

function ListMenu({ id }) {
  const list = S.board.lists.find((l) => l.id === id);
  const [limiting, setLimiting] = useState(false);
  if (!list) return null;
  if (limiting) return html`<${LimitField} list=${list} />`;
  const remove = () =>
    list.cards.length === 0
      ? act.deleteList(list)
      : openDialog('confirm', {
          title: `Supprimer « ${list.title} » ?`,
          text: `Cette liste et ses ${plural(list.cards.length, 'carte', 'cartes')} seront supprimées pour tout le monde.`,
          action: 'Supprimer la liste',
          run: () => act.deleteList(list),
        });

  return html`
    <${MenuItem} icon="plus" onClick=${() => set({ composing: id })}>Ajouter une carte<//>
    <${MenuItem} icon="arrows-in-line-horizontal" onClick=${() => toggleCollapsed(id)}>Replier la liste<//>
    <${MenuItem} icon="gauge" keepOpen onClick=${() => setLimiting(true)}>Limite de cartes…${listLimit(list) ? ` (${listLimit(list)})` : ''}<//>
    <div class="menu-label">Couleur de la liste</div>
    <div class="menu-swatches">
      ${ACCENTS.map(
        (color) => html`<button type="button" key=${color} class=${cls('swatch', list.accent === color && 'on')} style=${`--c:${color}`} aria-label=${`Couleur ${accentLabel(color)}`} onClick=${() => act.setListAccent(list, color)} />`,
      )}
      <button type="button" class=${cls('swatch none', !list.accent && 'on')} aria-label="Aucune couleur" onClick=${() => act.setListAccent(list, null)}><${Icon} name="x" /></button>
    </div>
    <hr />
    <${MenuItem} icon="trash" danger onClick=${remove}>Supprimer la liste<//>
  `;
}

function Cards({ list, cards }) {
  const ref = useRef(null);
  const sortable = useSortable(ref, { group: 'cards', draggable: '.card', emptyInsertThreshold: 6 }, act.moveCard);
  useEffect(() => sortable.current.option('disabled', S.selecting || S.readOnly));
  const done = isDoneTitle(list.title);

  return html`<div
    class="cards"
    ref=${ref}
    data-id=${list.id}
    data-empty=${filtering() ? 'Aucun résultat' : 'Aucune carte pour l’instant'}
    onClick=${(e) => e.target === e.currentTarget && !list.cards.length && !S.selecting && !S.readOnly && set({ composing: list.id })}
  >
    ${cards.map((card) => html`<${Card} key=${card.id} card=${card} done=${done} />`)}
  </div>`;
}

export const coverUrl = (cover) =>
  typeof cover?.img === 'string' && /^[a-z0-9]{1,32}$/.test(cover.img)
    ? `${apiBase()}/img/${cover.img}`
    : isHttpsUrl(cover?.url)
      ? cover.url
      : null;

export function Cover({ cover }) {
  const url = coverUrl(cover);
  if (url) return html`<img class="cover" src=${url} alt="" loading="lazy" draggable=${false} onError=${(e) => (e.target.style.display = 'none')} />`;
  return isHex(cover?.color) ? html`<div class="cover color" style=${`background:${cover.color}`} />` : null;
}

function dueBadge(due, done) {
  const left = new Date(due).getTime() - Date.now();
  if (Number.isNaN(left)) return null;
  const tone = done ? 'ok' : left < 0 ? 'late' : left < 864e5 ? 'soon' : '';
  const hint = done ? 'Terminée' : left < 0 ? 'En retard' : 'Échéance';
  return html`<span class=${cls('badge', tone)} title=${hint}><${Icon} name="calendar-blank" />${fmtDateTime(due)}</span>`;
}

/** The other people (by member) on this board, or with this card open. */
export const othersHere = (cardId) =>
  [...new Set(S.presence.filter((p) => p.who && p.who !== S.me && (cardId === undefined || p.card === cardId)).map((p) => p.who))]
    .map((id) => S.board.memberById.get(id))
    .filter(Boolean);

const Faces = ({ members, label }) =>
  members.length > 0 &&
  html`<span class="faces" title=${`${label} ${members.map((m) => m.name).join(', ')}`}>
    ${members.slice(0, 4).map((m) => html`<${Avatar} key=${m.id} member=${m} />`)}${members.length > 4 && html`<span class="more">+${members.length - 4}</span>`}
  </span>`;
export { Faces };

function Card({ card, done }) {
  const { board } = S;
  const pick = (ids, byId) => Object.keys(ids || {}).map((id) => byId.get(id)).filter(Boolean).sort(byPos);
  const labels = pick(card.labels, board.labelById);
  const members = pick(card.members, board.memberById);
  const checks = Object.values(card.checks || {});
  const checked = checks.filter((c) => c.done).length;
  const comments = Object.keys(card.comments || {}).length;
  const selected = S.selected.has(card.id);
  const blocked = blockedOf(card);
  const hasMeta = Boolean(blocked || card.due || card.desc || comments || checks.length || members.length || card.mr);
  const open = () => (S.selecting ? toggleIn('selected', card.id) : openDialog('card', { id: card.id }));

  return html`<article
    class=${cls('card', selected && 'selected', S.live.has(card.id) && 'live')}
    data-id=${card.id}
    role="button"
    tabindex="0"
    aria-pressed=${S.selecting ? selected : undefined}
    onClick=${open}
    onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && (e.preventDefault(), open())}
  >
    <${Cover} cover=${card.cover} />
    ${S.selecting ? html`<span class="tickbox"><${Icon} name="check" /></span>` : html`<${Faces} members=${othersHere(card.id)} label="Ouverte par" />`}
    ${labels.length > 0 && html`<div class="labels">${labels.map((l) => html`<span key=${l.id} class=${'label c-' + l.color}>${l.name}</span>`)}</div>`}
    <div class="card-title">${card.title}</div>
    ${hasMeta &&
    html`<div class="card-meta">
      ${blocked && html`<span class="badge blocked" title=${blocked.reason ? `Bloquée : ${blocked.reason}` : 'Bloquée'}>Bloqué</span>`}
      ${card.due && dueBadge(card.due, done)}
      ${card.desc && html`<span class="badge" title="Cette carte a une description"><${Icon} name="text-align-left" /></span>`}
      ${comments > 0 && html`<span class="badge" title="Commentaires"><${Icon} name="chat-circle" />${comments}</span>`}
      ${checks.length > 0 &&
      html`<span class=${cls('badge', checked === checks.length && 'ok')} title="Sous-tâches"><${Icon} name="check-square" />${checked}/${checks.length}</span>`}
      ${card.mr && html`<span class="badge" title="Merge request"><${Icon} name="git-merge" />${mrNumber(card.mr) && '!' + mrNumber(card.mr)}</span>`}
      ${members.length > 0 && html`<span class="avatars">${members.map((m) => html`<${Avatar} key=${m.id} member=${m} />`)}</span>`}
    </div>`}
  </article>`;
}

/** The "add a card" form at the bottom of a list. Stays open so several cards can be typed in a row. */
function Composer({ list }) {
  const field = useRef(null);
  const open = S.composing === list.id;
  useLayoutEffect(() => {
    if (open) field.current.focus(); // before the next keystroke can arrive
  }, [open]);

  if (!open) {
    return html`<button type="button" class="add-card" aria-label="Ajouter une carte" onClick=${() => set({ composing: list.id })}><${Icon} name="plus" />Carte</button>`;
  }
  const close = () => set({ composing: null });
  const add = () => {
    const title = field.current.value.trim();
    if (!title) return;
    act.addCard(list, title);
    field.current.value = '';
    field.current.focus();
    const cards = field.current.closest('.list').querySelector('.cards');
    requestAnimationFrame(() => (cards.scrollTop = cards.scrollHeight));
  };

  return html`<form class="composer" onSubmit=${(e) => (e.preventDefault(), add())}>
    <textarea
      ref=${field}
      rows="2"
      maxlength="500"
      placeholder="Titre de la carte…"
      aria-label="Titre de la nouvelle carte"
      onKeyDown=${(e) => {
        if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), add());
        else if (e.key === 'Escape') close();
      }}
      onBlur=${(e) => !e.target.value.trim() && !e.relatedTarget?.closest('.composer') && close()}
    />
    <div class="row">
      <button type="submit" class="btn primary">Ajouter</button>
      <button type="button" class="icon-btn" aria-label="Annuler" onClick=${close}><${Icon} name="x" /></button>
    </div>
  </form>`;
}

function AddList() {
  const field = useRef(null);
  const open = S.composing === '+list';
  useLayoutEffect(() => {
    if (open) field.current.focus(); // before the next keystroke can arrive
  }, [open]);

  if (!open) {
    return html`<button type="button" class="add-list" aria-label="Ajouter une liste" onClick=${() => set({ composing: '+list' })}><${Icon} name="plus" />Liste</button>`;
  }
  const close = () => set({ composing: null });
  const add = () => {
    const title = field.current.value.trim();
    if (!title) return;
    act.addList(title);
    field.current.value = '';
    field.current.focus();
    const board = field.current.closest('.board');
    requestAnimationFrame(() => board.scrollTo({ left: board.scrollWidth, behavior: 'smooth' }));
  };

  return html`<form class="add-list-form" onSubmit=${(e) => (e.preventDefault(), add())}>
    <input
      ref=${field}
      class="input"
      maxlength="80"
      placeholder="Nom de la liste…"
      aria-label="Nom de la nouvelle liste"
      onKeyDown=${(e) => e.key === 'Escape' && close()}
      onBlur=${(e) => !e.target.value.trim() && !e.relatedTarget?.closest('.add-list-form') && close()}
    />
    <div class="row">
      <button type="submit" class="btn primary">Ajouter</button>
      <button type="button" class="icon-btn" aria-label="Annuler" onClick=${close}><${Icon} name="x" /></button>
    </div>
  </form>`;
}

// ─── Bulk selection ──────────────────────────────────────────────────────────

const selectedCards = () => [...S.selected].map((id) => S.board.cards.get(id)).filter(Boolean);

export function BulkBar() {
  if (!S.selecting) return null;
  const count = selectedCards().length;
  const menu = (render) => (e) => openMenu(e.currentTarget, render);

  return html`<div class="bulk" role="toolbar" aria-label="Actions sur la sélection">
    <span class="bulk-count"><b>${count}</b> ${count > 1 ? 'cartes' : 'carte'}</span>
    <button type="button" class="btn" aria-label="Membres" disabled=${!count} onClick=${menu(() => html`<${AssignMenu} field="members" />`)}><${Icon} name="users" /><span>Membres</span></button>
    <button type="button" class="btn" aria-label="Étiquettes" disabled=${!count} onClick=${menu(() => html`<${AssignMenu} field="labels" />`)}><${Icon} name="tag" /><span>Étiquettes</span></button>
    <button type="button" class="btn" aria-label="Déplacer" disabled=${!count} onClick=${menu(() => html`<${MoveMenu} />`)}><${Icon} name="arrow-right" /><span>Déplacer</span></button>
    <button
      type="button"
      class="btn danger"
      aria-label="Supprimer"
      disabled=${!count}
      onClick=${() => {
        act.deleteCards(selectedCards());
        set({ selected: new Set() });
      }}
    >
      <${Icon} name="trash" /><span>Supprimer</span>
    </button>
    <button type="button" class="btn primary" onClick=${() => set({ selecting: false, selected: new Set() })}>Terminer</button>
  </div>`;
}

function AssignMenu({ field }) {
  const cards = selectedCards();
  const items = S.board[field];
  if (!items.length) return html`<div class="menu-empty">${field === 'labels' ? 'Aucune étiquette' : 'Aucun membre'} pour l’instant</div>`;
  return items.map((item) => {
    const count = cards.filter((card) => card[field]?.[item.id]).length;
    const icon = field === 'members' ? html`<${Avatar} member=${item} />` : html`<span class=${'dot c-' + item.color} />`;
    return html`<${MenuItem} key=${item.id} keepOpen icon=${icon} checked=${count > 0 && count === cards.length} onClick=${() => act.toggleOnCards(cards, field, item)}>
      ${item.name}${count > 0 && count < cards.length ? ` (${count}/${cards.length})` : ''}
    <//>`;
  });
}

const MoveMenu = () =>
  S.board.lists.map(
    (list) => html`<${MenuItem} key=${list.id} icon="arrow-bend-down-right" onClick=${() => (act.sendCardsTo(selectedCards(), list), set({ selected: new Set() }))}>${list.title}<//>`,
  );

// ─── Side panel: chat and activity ───────────────────────────────────────────

export function SidePanel() {
  if (!S.panel) return null;
  const tab = (name, text) => html`<button type="button" role="tab" aria-selected=${S.panel === name} onClick=${() => set({ panel: name })}>${text}</button>`;

  return html`<aside class=${cls('panel', S.panelClosing && 'closing')}>
    <header class="panel-head">
      <div class="tabs" role="tablist">${tab('chat', 'Discussion')}${tab('activity', 'Activité')}</div>
      <button type="button" class="icon-btn" aria-label="Fermer le panneau" onClick=${closePanel}><${Icon} name="x" /></button>
    </header>
    ${S.panel === 'chat' ? html`<${Chat} />` : html`<${Activity} />`}
  </aside>`;
}

function Chat() {
  const { chat, memberById } = S.board;
  const log = useRef(null);
  const pinned = useRef(true); // stay at the bottom unless the reader scrolled up
  const last = chat.at(-1);

  useEffect(() => {
    if (pinned.current || last?.client === clientId) log.current.scrollTop = log.current.scrollHeight;
    markChatRead();
  }, [last?.id]);

  const mention = useMentions(true);
  const send = (e) => {
    e.preventDefault();
    const field = e.target.elements.text;
    const text = field.value.trim();
    if (!text) return;
    act.sendChat(text);
    field.value = '';
    autosize(field);
  };

  return html`
    <div class="chat-log" ref=${log} onScroll=${(e) => (pinned.current = e.target.scrollHeight - e.target.scrollTop - e.target.clientHeight < 40)}>
      ${chat.length === 0 && html`<p class="empty"><${Icon} name="chat-circle-dots" />Aucun message. Lancez la discussion !</p>`}
      ${chat.map((msg, i) => {
        const before = chat[i - 1];
        const author = memberById.get(msg.by);
        const mine = msg.client === clientId;
        const lead = !before || before.client !== msg.client || before.by !== msg.by || before.ai !== msg.ai || msg.ts - before.ts > 5 * 60e3;
        return html`<div key=${msg.id} class=${cls('msg', mine && 'mine', lead && 'lead', !mine && msg.mentions?.[S.me] && 'for-me')}>
          ${lead &&
          html`<div class="msg-head">
            ${!mine && html`<${Avatar} member=${author} />`}<b>${mine ? 'Vous' : authorName(msg, author)}</b><time>${fmtDateTime(msg.ts)}</time>
          </div>`}
          <div class="bubble"><${Rich} text=${msg.text} mentions=${msg.mentions} /></div>
        </div>`;
      })}
    </div>
    <form class="chat-form" onSubmit=${send}>
      ${mention.list}
      <textarea
        ...${mention.field}
        name="text"
        rows="1"
        maxlength="2000"
        placeholder="Écrire… @ pour mentionner"
        aria-label="Message"
        onInput=${(e) => autosize(e.target)}
        onKeyDown=${(e) => !mention.keyDown(e) && e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), e.target.form.requestSubmit())}
      />
      <button type="submit" class="btn primary square" aria-label="Envoyer"><${Icon} name="paper-plane-right" /></button>
    </form>
  `;
}

function Activity() {
  const { acts, memberById, cards } = S.board;
  if (!acts.length) return html`<p class="empty"><${Icon} name="clock-counter-clockwise" />Rien à signaler pour l’instant.</p>`;
  return html`<ol class="act-log">
    ${acts.map((entry) => {
      const who = memberById.get(entry.by);
      return html`<li key=${entry.id}>
        <${Avatar} member=${who} />
        <div>
          <p><b>${authorName(entry, who)}</b> ${entry.text}</p>
          <time>${fmtDateTime(entry.ts)}</time>
          ${cards.has(entry.card) && html`<button type="button" class="link" onClick=${() => openDialog('card', { id: entry.card })}>Ouvrir la carte</button>`}
        </div>
      </li>`;
    })}
  </ol>`;
}
