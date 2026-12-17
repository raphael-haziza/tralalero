// Shared UI building blocks.
import { html, useState, useEffect, useLayoutEffect, useRef } from '../vendor/ui.js';
import { S, closeDialog, closeMenu, dismissToast } from './store.js';
import { cls, COLORS, COLOR_KEYS, mentionQuery, mentionParts } from './lib.js';
import icons from './icons.js';

export const Icon = ({ name, class: extra }) =>
  html`<svg class=${cls('i', extra)} viewBox="0 0 256 256" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: icons[name] }} />`;

/** A member's round avatar. Without a member it shows the anonymous silhouette. */
export const Avatar = ({ member, class: extra }) =>
  member
    ? html`<span class=${cls('avatar', 'c-' + member.color, extra)} title=${member.name}>${member.initials || '?'}</span>`
    : html`<span class=${cls('avatar anon', extra)} title="Anonyme"><${Icon} name="user" /></span>`;

export const Swatches = ({ value, onPick }) => html`
  <div class="swatches" role="listbox" aria-label="Couleur">
    ${COLOR_KEYS.map(
      (color) => html`<button
        type="button"
        role="option"
        aria-selected=${value === color}
        class=${cls('swatch', 'c-' + color, value === color && 'on')}
        title=${COLORS[color]}
        onClick=${() => onPick(color)}
      />`,
    )}
  </div>
`;

/** Saves a blob as a file through the browser's download. */
export function download(blob, name) {
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** Grows a textarea to fit its content. */
export function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 2 + 'px';
}

/**
 * « @ » suggestions for a textarea: the board's members whose name starts with what follows the « @ ».
 * Spread `field` on the textarea and put `list` next to it, in a positioned parent (`up`: shown above it).
 * The textarea's own onKeyDown runs only when `keyDown(e)` returns false.
 */
export function useMentions(up = false) {
  const [hint, setHint] = useState(null); // { at, members, i, el }
  const update = (el) => {
    const found = !S.readOnly && mentionQuery(el.value.slice(0, el.selectionStart), S.board?.members || []);
    setHint(found ? { ...found, i: 0, el } : null);
  };
  const pick = (member) => {
    const { el, at } = hint;
    const end = el.selectionStart;
    el.value = `${el.value.slice(0, at)}@${member.name} ${el.value.slice(end)}`;
    const caret = at + member.name.length + 2;
    el.setSelectionRange(caret, caret);
    el.focus();
    autosize(el);
    setHint(null);
  };
  const keyDown = (e) => {
    if (!hint) return false;
    const n = hint.members.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setHint({ ...hint, i: (hint.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n });
    else if (e.key === 'Enter' || e.key === 'Tab') pick(hint.members[hint.i]);
    else if (e.key === 'Escape') setHint(null);
    else return false;
    e.preventDefault();
    e.stopPropagation(); // Échap closes the list, not the dialog around it
    return true;
  };
  const list =
    hint &&
    html`<div class=${cls('menu mention-menu', up && 'up')} role="listbox" aria-label="Mentionner">
      ${hint.members.map(
        (m, i) => html`<button type="button" key=${m.id} role="option" tabindex="-1" aria-selected=${i === hint.i} class=${cls('menu-item', i === hint.i && 'active')} onPointerDown=${(e) => (e.preventDefault(), pick(m))}>
          <${Avatar} member=${m} /><span class="grow">${m.name}</span>
        </button>`,
      )}
    </div>`;
  return { list, keyDown, field: { onKeyUp: (e) => !['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key) && update(e.target), onClick: (e) => update(e.target), onBlur: () => setHint(null) } };
}

/** A message or comment's text, mentions shown as name chips (mine stand out). */
export function Rich({ text, mentions }) {
  if (!mentions) return text;
  return mentionParts(text, mentions, S.board?.members || []).map((part) =>
    typeof part === 'string' ? part : html`<span class=${cls('mention', part.member.id === S.me && 'me')}>${part.text}</span>`,
  );
}

/**
 * Text that turns into a field when clicked. Saves on Enter or when focus leaves,
 * cancels on Escape. Empty or unchanged text is never saved.
 */
export function Editable({ value, onSave, class: extra, multiline, label, maxLength = 200 }) {
  const [draft, setDraft] = useState(null);
  const field = useRef(null);
  const cancelled = useRef(false);
  const editing = draft !== null;

  useLayoutEffect(() => {
    if (!editing) return;
    field.current.focus();
    field.current.select();
    if (multiline) autosize(field.current);
  }, [editing]);

  if (S.readOnly) return html`<div class=${cls('editable', 'static', extra)}>${value}</div>`; // the client view
  if (!editing) {
    const start = () => setDraft(value);
    return html`<div
      class=${cls('editable', extra)}
      role="button"
      tabindex="0"
      aria-label=${`${label} : ${value}. Modifier`}
      onClick=${start}
      onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), start())}
    >
      ${value}
    </div>`;
  }

  const finish = () => {
    const text = draft.trim();
    setDraft(null);
    if (!cancelled.current && text && text !== value) onSave(text);
    cancelled.current = false;
  };
  return html`<${multiline ? 'textarea' : 'input'}
    ref=${field}
    class=${cls('editable editing', extra)}
    rows="1"
    value=${draft}
    maxlength=${maxLength}
    aria-label=${label}
    onInput=${(e) => {
      setDraft(e.target.value);
      if (multiline) autosize(e.target);
    }}
    onBlur=${finish}
    onKeyDown=${(e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.target.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault(); // also keeps an enclosing dialog open
        cancelled.current = true;
        e.target.blur();
      }
    }}
  />`;
}

/**
 * A modal dialog. The topmost one also hosts the menu and toast layers, because
 * only content inside a modal dialog can appear above it.
 */
export function Dialog({ class: extra, label, onClose = closeDialog, top, closing, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const opener = document.activeElement;
    if (!ref.current.open) ref.current.showModal();
    // The element is removed rather than close()d, so hand focus back ourselves.
    return () => opener?.isConnected && opener.focus({ preventScroll: true });
  }, []);

  return html`<dialog
    ref=${ref}
    class=${cls('dlg', closing && 'closing')}
    aria-label=${label}
    onCancel=${(e) => (e.preventDefault(), onClose())}
    onClose=${onClose}
    onPointerDown=${(e) => e.target === ref.current && onClose()}
    onKeyDown=${(e) => {
      // Escape closes the dialog, unless it would throw away text being typed:
      // then the first press only leaves the field and the next one closes.
      const drafting = e.target.matches('textarea, input[type=text], input:not([type])') && !e.target.readOnly && e.target.value.trim();
      if (e.key === 'Escape' && !e.defaultPrevented && drafting) {
        e.preventDefault();
        e.target.blur();
      }
    }}
  >
    <div class=${cls('dlg-box', extra)} tabindex="-1" autofocus>${children}</div>
    ${top && html`<${MenuLayer} /><${Toasts} />`}
  </dialog>`;
}

export const DialogHead = ({ title, icon, onClose = closeDialog }) => html`
  <header class="dlg-head">
    ${icon && html`<span class="dlg-icon"><${Icon} name=${icon} /></span>`}
    <h2>${title}</h2>
    <button type="button" class="icon-btn" aria-label="Fermer" onClick=${onClose}><${Icon} name="x" /></button>
  </header>
`;

/** The floating menu opened with openMenu(). Stays inside the viewport and closes on outside click or Escape. */
export function MenuLayer() {
  const menu = S.menu;
  const ref = useRef(null);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const el = ref.current;
    const anchor = menu.anchor.getBoundingClientRect();
    const margin = 8;
    let left = menu.align === 'end' ? anchor.right - el.offsetWidth : anchor.left;
    let top = anchor.bottom + 6;
    if (top + el.offsetHeight > innerHeight - margin) top = Math.max(margin, anchor.top - 6 - el.offsetHeight);
    left = Math.max(margin, Math.min(left, innerWidth - el.offsetWidth - margin));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const outside = (e) => !ref.current?.contains(e.target) && !menu.anchor.contains(e.target) && closeMenu();
    // Keyboard: Escape closes and returns to the button; the arrows walk through the items.
    const keys = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
        menu.anchor.focus?.();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...ref.current.querySelectorAll('button')];
        const current = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown' ? current + 1 : Math.max(current, 0) - 1;
        items.at(next % items.length)?.focus();
      }
    };
    ref.current.focus({ preventScroll: true });
    addEventListener('pointerdown', outside, true);
    addEventListener('keydown', keys, true);
    const scrolled = (e) => ref.current?.contains(e.target) || closeMenu(); // the anchor moved away
    addEventListener('resize', closeMenu);
    addEventListener('scroll', scrolled, true);
    return () => {
      removeEventListener('scroll', scrolled, true);
      removeEventListener('pointerdown', outside, true);
      removeEventListener('keydown', keys, true);
      removeEventListener('resize', closeMenu);
    };
  }, [menu?.anchor]);

  return menu && html`<div class="menu" ref=${ref} role="menu" tabindex="-1">${menu.render()}</div>`;
}

export const MenuItem = ({ icon, children, onClick, danger, checked, keepOpen }) => html`
  <button
    type="button"
    role=${checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
    aria-checked=${checked === undefined ? undefined : Boolean(checked)}
    class=${cls('menu-item', danger && 'danger')}
    onClick=${() => {
      if (!keepOpen) closeMenu();
      onClick();
    }}
  >
    ${typeof icon === 'string' ? html`<${Icon} name=${icon} />` : icon}
    <span class="grow">${children}</span>
    ${checked && html`<${Icon} name="check" class="tick" />`}
  </button>
`;

const TOAST_ICON = { ok: 'check-circle-fill', error: 'warning-circle-fill', info: 'info-fill' };

export const Toasts = () => html`
  <div class="toasts" role="status" aria-live="polite">
    ${S.toasts.map(
      (toast) => html`<div key=${toast.id} class=${cls('toast', toast.kind, toast.leaving ? 'leaving' : Date.now() - toast.at < 400 && 'new')}>
        <${Icon} name=${TOAST_ICON[toast.kind]} />
        <span>${toast.text}</span>
        ${toast.action &&
        html`<button
          type="button"
          onClick=${() => {
            dismissToast(toast.id);
            toast.action.run();
          }}
        >
          ${toast.action.label}
        </button>`}
      </div>`,
    )}
  </div>
`;
