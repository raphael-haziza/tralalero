// The card dialog. Every change is saved the moment it is made; there is no "save" step.
import { html, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from '../vendor/ui.js';
import { S, openDialog, closeDialog, openMenu, closeMenu, toast } from './store.js';
import * as act from './actions.js';
import { Icon, Avatar, Editable, Dialog, MenuItem, autosize, useMentions, Rich } from './ui.js';
import { Cover, coverUrl, Faces, othersHere } from './board.js';
import { cls, ACCENTS, accentLabel, isHttpUrl, isHttpsUrl, isDoneTitle, fmtDateTime, toLocalInput, byPos, authorName, mrNumber, blockedOf } from './lib.js';

// ─── Markdown ────────────────────────────────────────────────────────────────

let renderer; // loaded on first use: most visits never open a description
const loadRenderer = () =>
  (renderer ||= import('../vendor/markdown.js').then(({ marked, DOMPurify }) => {
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName !== 'A') return;
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    });
    return (text) =>
      DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), { FORBID_TAGS: ['style', 'form'], FORBID_ATTR: ['style'] });
  }));

function Markdown({ text, onClick }) {
  const [render, setRender] = useState(null);
  useEffect(() => {
    loadRenderer().then((fn) => setRender(() => fn));
  }, []);
  const rendered = useMemo(() => render && render(text), [render, text]);
  return rendered === null
    ? html`<div class="md plain" onClick=${onClick}>${text}</div>`
    : html`<div class="md" onClick=${onClick} dangerouslySetInnerHTML=${{ __html: rendered }} />`;
}

// ─── Sections ────────────────────────────────────────────────────────────────

function Description({ card }) {
  const [draft, setDraft] = useState(null);
  const field = useRef(null);
  const cancelled = useRef(false);
  const editing = draft !== null;

  useLayoutEffect(() => {
    if (!editing) return;
    autosize(field.current);
    field.current.focus();
  }, [editing]);

  if (S.readOnly) return card.desc ? html`<section class="field"><${Markdown} text=${card.desc} /></section>` : null;
  if (!editing) {
    const edit = () => setDraft(card.desc || '');
    // A click edits, unless it follows a link or ends a text selection. Keyboard users get a button.
    return html`<section class="field">
      ${card.desc
        ? html`<button type="button" class="ghost-link sr-only focusable" onClick=${edit}><${Icon} name="pencil-simple" />Modifier la description</button>
            <${Markdown} text=${card.desc} onClick=${(e) => !e.target.closest('a') && getSelection().isCollapsed && edit()} />`
        : html`<button type="button" class="ghost-link" onClick=${edit}><${Icon} name="text-align-left" />Ajouter une description</button>`}
    </section>`;
  }

  const save = () => {
    const text = draft.trim();
    setDraft(null);
    if (!cancelled.current && text !== (card.desc || '')) act.patchCard(card, { desc: text || null });
    cancelled.current = false;
  };
  return html`<section class="field">
    <textarea
      ref=${field}
      class="input"
      rows="4"
      maxlength="20000"
      aria-label="Description"
      value=${draft}
      onInput=${(e) => (setDraft(e.target.value), autosize(e.target))}
      onBlur=${(e) => {
        if (e.relatedTarget?.dataset.cancel) cancelled.current = true; // tabbed to « Annuler »
        save();
      }}
      onKeyDown=${(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelled.current = true;
          e.target.blur();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.target.blur();
        }
      }}
    />
    <div class="row">
      <button type="button" class="btn primary">Enregistrer</button>
      <button type="button" class="btn" data-cancel="1" onPointerDown=${() => (cancelled.current = true)}>Annuler</button>
      <span class="hint push">Markdown</span>
    </div>
  </section>`;
}

function Checklist({ card }) {
  const [adding, setAdding] = useState(false);
  const checks = Object.entries(card.checks || {})
    .map(([id, check]) => ({ id, ...check }))
    .sort(byPos);
  const done = checks.filter((c) => c.done).length;
  const add = (e) => {
    e.preventDefault();
    const field = e.target.elements.text;
    const text = field.value.trim();
    if (!text) return;
    act.addCheck(card, text);
    field.value = '';
  };

  if (!checks.length && (!adding || S.readOnly)) {
    if (S.readOnly) return null;
    return html`<section class="field">
      <button type="button" class="ghost-link" onClick=${() => setAdding(true)}><${Icon} name="check-square" />Ajouter une sous-tâche</button>
    </section>`;
  }

  return html`<section class="field">
    <h3><${Icon} name="check-square" />Sous-tâches ${checks.length > 0 && html`<span class="hint">${done}/${checks.length}</span>`}</h3>
    ${checks.length > 0 &&
    html`<div class="meter" role="progressbar" aria-valuemin="0" aria-valuenow=${done} aria-valuemax=${checks.length}>
      <i class=${done === checks.length ? 'full' : ''} style=${`width:${(done / checks.length) * 100}%`} />
    </div>`}
    <ul class="checks">
      ${checks.map(
        (check) => html`<li key=${check.id} class=${check.done ? 'done' : ''}>
          <input
            type="checkbox"
            checked=${Boolean(check.done)}
            aria-label=${check.text}
            disabled=${S.readOnly}
            onChange=${() => act.setCheck(card, check.id, { done: !check.done }, check.done ? 'a décoché une sous-tâche' : 'a coché une sous-tâche')}
          />
          <${Editable} class="check-text" value=${check.text} label="Sous-tâche" maxLength=${300} onSave=${(text) => act.setCheck(card, check.id, { text })} />
          ${!S.readOnly &&
          html`<button type="button" class="icon-btn subtle" aria-label="Supprimer la sous-tâche" onClick=${() => act.setCheck(card, check.id, null)}>
            <${Icon} name="trash" />
          </button>`}
        </li>`,
      )}
    </ul>
    ${!S.readOnly &&
    html`<form onSubmit=${add}>
      <input
        name="text"
        class="input quiet"
        maxlength="300"
        placeholder="Nouvelle sous-tâche"
        aria-label="Nouvelle sous-tâche"
        autofocus=${adding && !checks.length}
        onBlur=${(e) => !e.target.value.trim() && !checks.length && setAdding(false)}
      />
    </form>`}
  </section>`;
}

function Comments({ card }) {
  const { memberById } = S.board;
  const mention = useMentions();
  const comments = Object.entries(card.comments || {})
    .map(([id, comment]) => ({ id, ...comment }))
    .sort((a, b) => b.ts - a.ts);
  const send = (e) => {
    e.preventDefault();
    const field = e.target.elements.text;
    const text = field.value.trim();
    if (!text) return;
    act.addComment(card, text);
    field.value = '';
    autosize(field);
  };

  if (S.readOnly && !comments.length) return null;
  return html`<section class="field">
    ${!S.readOnly &&
    html`<form class="row top mentionable" onSubmit=${send}>
      <${Avatar} member=${memberById.get(S.me)} />
      ${mention.list}
      <textarea
        ...${mention.field}
        name="text"
        class="input"
        rows="1"
        maxlength="4000"
        placeholder="Commenter… (@ pour mentionner)"
        aria-label="Nouveau commentaire"
        onInput=${(e) => autosize(e.target)}
        onKeyDown=${(e) => !mention.keyDown(e) && e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), e.target.form.requestSubmit())}
      />
      <button type="submit" class="btn primary square" aria-label="Envoyer le commentaire"><${Icon} name="paper-plane-right" /></button>
    </form>`}
    <ul class="comments">
      ${comments.map((comment) => {
        const who = memberById.get(comment.by);
        return html`<li key=${comment.id}>
          <${Avatar} member=${who} />
          <div class="comment">
            <div class="comment-head">
              <b>${authorName(comment, who)}</b><time>${fmtDateTime(comment.ts)}</time>
              ${!S.readOnly &&
              html`<button type="button" class="icon-btn subtle" aria-label="Supprimer le commentaire" onClick=${() => act.removeComment(card, comment.id)}>
                <${Icon} name="trash" />
              </button>`}
            </div>
            <p><${Rich} text=${comment.text} mentions=${comment.mentions} /></p>
          </div>
        </li>`;
      })}
    </ul>
  </section>`;
}

// ─── Menus opened from the card window (they float, so the window never moves) ─

const cardOf = (id) => S.board.cards.get(id);

function ListMenu({ id }) {
  const card = cardOf(id);
  return card && S.board.lists.map(
    (list) => html`<${MenuItem} key=${list.id} checked=${list.id === card.list} onClick=${() => list.id !== card.list && act.sendCardsTo([card], list)}>${list.title}<//>`,
  );
}

function LabelsMenu({ id }) {
  const card = cardOf(id);
  if (!card) return null;
  return html`
    ${S.board.labels.length === 0 && html`<div class="menu-empty">Aucune étiquette</div>`}
    ${S.board.labels.map(
      (label) => html`<${MenuItem} key=${label.id} keepOpen icon=${html`<span class=${'dot c-' + label.color} />`} checked=${Boolean(card.labels?.[label.id])} onClick=${() => act.toggleOnCards([card], 'labels', label)}>${label.name}<//>`,
    )}
    <hr /><${MenuItem} icon="tag" onClick=${() => openDialog('settings')}>Gérer les étiquettes<//>
  `;
}

function MembersMenu({ id }) {
  const card = cardOf(id);
  if (!card) return null;
  return html`
    ${S.board.members.map(
      (member) => html`<${MenuItem} key=${member.id} keepOpen icon=${html`<${Avatar} member=${member} />`} checked=${Boolean(card.members?.[member.id])} onClick=${() => act.toggleOnCards([card], 'members', member)}>${member.name}<//>`,
    )}
    <hr /><${MenuItem} icon="users" onClick=${() => openDialog('settings')}>Gérer les membres<//>
  `;
}

/** The « Bloqué » pill's field: an optional reason; Enter blocks the card (or saves the new reason). */
function BlockedMenu({ id }) {
  const card = cardOf(id);
  const field = useRef(null);
  useEffect(() => void requestAnimationFrame(() => field.current?.focus()), []); // after the menu takes focus
  if (!card) return null;
  const save = (e) => {
    e.preventDefault();
    closeMenu();
    act.setBlocked(card, e.target.elements.reason.value.trim());
  };
  return html`
    <div class="menu-label">Bloquée</div>
    <form class="menu-field" onSubmit=${save}>
      <input name="reason" class="input" maxlength="200" placeholder="Raison, facultative" aria-label="Raison du blocage" value=${blockedOf(card)?.reason || ''} ref=${field} />
    </form>
  `;
}

function MergeRequestMenu({ id }) {
  const card = cardOf(id);
  const field = useRef(null);
  useEffect(() => void requestAnimationFrame(() => field.current?.focus()), []); // after the menu takes focus
  if (!card) return null;
  const save = (e) => {
    e.preventDefault();
    const url = e.target.elements.url.value.trim();
    if (!isHttpUrl(url)) return toast('Le lien doit commencer par https://', { kind: 'error' });
    closeMenu();
    act.patchCard(card, { mr: url }, mrNumber(url) ? `a lié la merge request !${mrNumber(url)}` : 'a lié une merge request');
  };
  return html`
    <div class="menu-label">Lien de la merge request</div>
    <form class="menu-field" onSubmit=${save}>
      <input name="url" type="url" class="input" placeholder="https://gitlab.com/…/merge_requests/12" aria-label="Lien de la merge request" ref=${field} />
    </form>
  `;
}

function MoreMenu({ id, onDelete }) {
  const card = cardOf(id);
  const [busy, setBusy] = useState(false);
  if (!card) return null;
  const setCover = (cover) => act.patchCard(card, { cover });
  const upload = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      await act.uploadCover(card, file);
    } catch {
      toast('Cette image n’a pas pu être envoyée.', { kind: 'error' });
    }
    setBusy(false);
  };
  const fromUrl = (e) => {
    e.preventDefault();
    const field = e.target.elements.url;
    const url = field.value.trim();
    if (!isHttpsUrl(url)) return toast('L’adresse doit commencer par https://', { kind: 'error' });
    setCover({ url, img: null, color: null });
    field.value = '';
  };
  return html`
    <div class="menu-label">Couverture</div>
    <div class="menu-swatches">
      ${ACCENTS.map(
        (color) => html`<button type="button" key=${color} class=${cls('swatch', card.cover?.color === color && 'on')} style=${`--c:${color}`} aria-label=${`Couverture ${accentLabel(color)}`} onClick=${() => setCover({ color, img: null, url: null })} />`,
      )}
      <button type="button" class=${cls('swatch none', !card.cover && 'on')} aria-label="Retirer la couverture" onClick=${() => setCover(null)}><${Icon} name="x" /></button>
    </div>
    <label class=${cls('menu-item', busy && 'busy')}>
      <${Icon} name="upload-simple" /><span class="grow">${busy ? 'Envoi…' : 'Importer une image'}</span>
      <input type="file" accept="image/*" class="sr-only" disabled=${busy} onChange=${upload} />
    </label>
    <form class="menu-field" onSubmit=${fromUrl}>
      <input name="url" type="url" class="input" placeholder="ou coller un lien d’image" aria-label="Lien d’une image" />
    </form>
    <hr />
    <${MenuItem} icon="trash" danger onClick=${onDelete}>Supprimer la carte<//>
    ${card.at && html`<div class="menu-empty">Créée le ${fmtDateTime(card.at)}</div>`}
  `;
}

// ─── Dialog ──────────────────────────────────────────────────────────────────

/** One compact row of properties; each pill opens a floating menu. */
/** The client view's properties: the same facts, nothing to click. */
function ViewProps({ card }) {
  const { board } = S;
  const list = board.lists.find((l) => l.id === card.list);
  const labels = board.labels.filter((label) => card.labels?.[label.id]);
  const members = board.members.filter((member) => card.members?.[member.id]);
  const blocked = blockedOf(card);
  return html`<div class="props static">
    <span class="prop">${list?.title}</span>
    ${labels.map((label) => html`<span key=${label.id} class=${'label c-' + label.color}>${label.name}</span>`)}
    ${members.length > 0 && html`<span class="prop"><span class="avatars">${members.map((m) => html`<${Avatar} key=${m.id} member=${m} />`)}</span></span>`}
    ${card.due && html`<span class="prop"><${Icon} name="calendar-blank" />${fmtDateTime(card.due)}</span>`}
    ${isHttpUrl(card.mr) && html`<a class="prop" href=${card.mr} target="_blank" rel="noopener noreferrer" title=${card.mr}><${Icon} name="git-merge" />${mrNumber(card.mr) ? `MR !${mrNumber(card.mr)}` : 'MR'}</a>`}
    ${blocked && html`<span class="prop late" title=${blocked.reason || undefined}><${Icon} name="prohibit" />Bloqué${blocked.reason ? ` : ${blocked.reason}` : ''}</span>`}
  </div>`;
}

function Props({ card }) {
  if (S.readOnly) return html`<${ViewProps} card=${card} />`;
  const { board } = S;
  const list = board.lists.find((l) => l.id === card.list);
  const labels = board.labels.filter((label) => card.labels?.[label.id]);
  const members = board.members.filter((member) => card.members?.[member.id]);
  const dueField = useRef(null);
  const left = card.due ? new Date(card.due).getTime() - Date.now() : NaN;
  const tone = Number.isNaN(left) ? '' : isDoneTitle(list?.title) ? 'ok' : left < 0 ? 'late' : left < 864e5 ? 'soon' : '';
  const menu = (Menu) => (e) => openMenu(e.currentTarget, () => html`<${Menu} id=${card.id} />`);
  const blocked = blockedOf(card);

  return html`<div class="props">
    <button type="button" class="prop" aria-label="Liste" onClick=${menu(ListMenu)}>${list?.title}<${Icon} name="caret-down" class="caret" /></button>
    <button type="button" class=${cls('prop', !labels.length && 'muted')} aria-label="Étiquettes" onClick=${menu(LabelsMenu)}>
      ${labels.length
        ? labels.map((label) => html`<span key=${label.id} class=${'label c-' + label.color}>${label.name}</span>`)
        : html`<${Icon} name="tag" />Étiquette`}
    </button>
    ${board.members.length > 0 &&
    html`<button type="button" class=${cls('prop', !members.length && 'muted')} aria-label="Membres" onClick=${menu(MembersMenu)}>
      ${members.length ? html`<span class="avatars">${members.map((m) => html`<${Avatar} key=${m.id} member=${m} />`)}</span>` : html`<${Icon} name="user" />Membre`}
    </button>`}
    <span class=${cls('prop-wrap', card.due && 'set')}>
      <button type="button" class=${cls('prop', tone, !card.due && 'muted')} onClick=${() => dueField.current?.showPicker?.()}>
        <${Icon} name="calendar-blank" />${card.due ? fmtDateTime(card.due) : 'Échéance'}
      </button>
      <input ref=${dueField} type="datetime-local" tabindex="-1" aria-hidden="true" value=${toLocalInput(card.due)} onChange=${(e) => act.patchCard(card, { due: e.target.value || null })} />
      ${card.due &&
      html`<button type="button" class="prop-x" aria-label="Retirer l’échéance" onClick=${() => act.patchCard(card, { due: null })}><${Icon} name="x" /></button>`}
    </span>
    ${isHttpUrl(card.mr)
      ? html`<span class="prop-wrap set">
          <a class="prop" href=${card.mr} target="_blank" rel="noopener noreferrer" title=${card.mr}><${Icon} name="git-merge" />${mrNumber(card.mr) ? `MR !${mrNumber(card.mr)}` : 'MR'}</a>
          <button type="button" class="prop-x" aria-label="Retirer la merge request" onClick=${() => act.patchCard(card, { mr: null })}><${Icon} name="x" /></button>
        </span>`
      : html`<button type="button" class="prop muted" onClick=${menu(MergeRequestMenu)}><${Icon} name="git-merge" />Merge request</button>`}
    ${blocked
      ? html`<span class="prop-wrap set">
          <button type="button" class="prop late" title=${blocked.reason || undefined} onClick=${menu(BlockedMenu)}><${Icon} name="prohibit" />Bloqué</button>
          <button type="button" class="prop-x" aria-label="Débloquer" onClick=${() => act.setBlocked(card, null)}><${Icon} name="x" /></button>
        </span>`
      : html`<button type="button" class="prop muted" onClick=${menu(BlockedMenu)}><${Icon} name="prohibit" />Bloqué</button>`}
  </div>`;
}

const still = matchMedia('(prefers-reduced-motion: reduce)');

/** When the content inside `ref` changes height, its dialog box glides to the new size (and,
 * being centred, to its new place) instead of jumping. */
function useGlide() {
  // A callback ref: it starts following the content the moment the element exists, and keeps one
  // observer for the element's whole life (re-creating it would forget the last height).
  const stop = useRef(null);
  return useCallback((el) => {
    stop.current?.();
    stop.current = null;
    if (!el) return;
    const box = el.parentElement;
    // Heights are read when the content changes, never ahead of time: the dialog may not be shown yet,
    // and a size measured then (0) would make the next change grow from nothing.
    let lastBox = 0; // the box height at the previous change; 0 until the dialog has been seen
    let extra = 0; // what the box adds around the content (borders, cover)
    let run = null;
    const observer = new ResizeObserver(() => {
      const running = run?.playState === 'running';
      const now = el.offsetHeight;
      if (!running) extra = box.offsetHeight - now;
      const to = now + extra;
      const from = running ? parseFloat(getComputedStyle(box).height) : lastBox;
      lastBox = now ? to : 0;
      if (!now || !from || from === to) return; // hidden, first sight, or no change
      run?.cancel();
      if (still.matches) return;
      run = box.animate([{ height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' }], {
        duration: 240,
        easing: 'cubic-bezier(0.2, 0, 0, 1)',
      });
    });
    observer.observe(el);
    stop.current = () => observer.disconnect();
  }, []);
}

export function CardDialog({ id, dkey, top, closing }) {
  const { board } = S;
  const card = board.cards.get(id);
  const glide = useGlide();

  // Someone else deleted the card while it was open here.
  useEffect(() => {
    if (card || closing) return; // closing: deleted from this very window
    closeDialog(dkey);
    toast('Cette carte vient d’être supprimée.', { kind: 'info' });
  }, [!card]);
  if (!card) return null;

  const acts = board.acts.filter((entry) => entry.card === id);
  const remove = () => {
    closeMenu();
    closeDialog(dkey);
    act.deleteCards([card]);
  };

  return html`<${Dialog} class="card-dlg" label=${`Carte : ${card.title}`} top=${top} closing=${closing}>
    <div ref=${glide}>
    ${coverUrl(card.cover) && html`<${Cover} cover=${card.cover} />`}
    <header class="card-head">
      <${Editable} multiline class="card-name" value=${card.title} label="Titre de la carte" maxLength=${500} onSave=${(title) => act.patchCard(card, { title })} />
      <${Faces} members=${othersHere(card.id)} label="Aussi ouverte par" />
      ${!S.readOnly && html`<button type="button" class="icon-btn" aria-label="Plus d’options" onClick=${(e) => openMenu(e.currentTarget, () => html`<${MoreMenu} id=${id} onDelete=${remove} />`, 'end')}><${Icon} name="dots-three" /></button>`}
      <button type="button" class="icon-btn" aria-label="Fermer" onClick=${() => closeDialog(dkey)}><${Icon} name="x" /></button>
    </header>

    <div class="card-body">
      <${Props} card=${card} />

      <${Description} card=${card} />
      <${Checklist} card=${card} />
      <${Comments} card=${card} />
      ${acts.length > 0 &&
      html`<details class="field">
        <summary><${Icon} name="caret-right" />Activité <span class="hint">${acts.length}</span></summary>
        <ol class="act-log small">
          ${acts.map(
            (entry) => html`<li key=${entry.id}>
              <div>
                <p><b>${authorName(entry, board.memberById.get(entry.by))}</b> ${entry.text}</p>
                <time>${fmtDateTime(entry.ts)}</time>
              </div>
            </li>`,
          )}
        </ol>
      </details>`}
    </div>
    </div>
  <//>`;
}
