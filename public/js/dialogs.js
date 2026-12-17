// The landing page and the smaller dialogs: profile, share, labels & members, appearance, import/export, confirm.
import { html, useState, useMemo, useEffect } from '../vendor/ui.js';
import { S, set, openDialog, closeDialog, toast, setMe, setAppearance, recentBoards, forgetBoard } from './store.js';
import * as act from './actions.js';
import { planImport, describePlan, exportBoard, exportMarkdown, aiPrompt } from './import.js';
import { Icon, Avatar, Editable, Dialog, DialogHead, Swatches, Toasts, download } from './ui.js';
import { BilanDialog } from './bilan.js';
import { cls, isHttpsUrl, fmtDay, fmtDateTime, fmtCopy, fileName, BOARD_CODE } from './lib.js';

const copy = async (text, done) => {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('La copie a été bloquée par le navigateur.', { kind: 'error' });
  }
};

// ─── Landing ─────────────────────────────────────────────────────────────────

/** Reads a backup file chosen by the user; null (and a message) when it is not one. */
async function readBackupFile(file) {
  try {
    const backup = JSON.parse(await file.text());
    if (backup?.format === 'tralalero-backup' && backup.rows?.meta) return backup;
  } catch {}
  toast('Ce fichier n’est pas une sauvegarde Tralalero.', { kind: 'error' });
  return null;
}

/** Replaces board `id` with a backup (the chat stays). Resolves to true when it worked. */
async function putBackup(id, backup) {
  const res = await fetch(`/api/boards/${id}/backup`, { method: 'PUT', body: JSON.stringify(backup) }).catch(() => null);
  if (!res?.ok) toast(res?.status === 413 ? 'Cette sauvegarde est trop lourde.' : res?.status === 429 ? act.TOO_FAST : 'La restauration a échoué.', { kind: 'error' });
  return Boolean(res?.ok);
}

/** Replaces board `id` with its automatic copy taken at `ts` (the chat stays). Resolves to true when it worked. */
async function putCopy(id, ts) {
  const res = await fetch(`/api/boards/${id}/copies/${ts}`, { method: 'POST' }).catch(() => null);
  if (!res?.ok) toast(res?.status === 429 ? act.TOO_FAST : 'La restauration a échoué.', { kind: 'error' });
  return Boolean(res?.ok);
}

/** A board's automatic hourly copies, newest first, each with its « Restaurer » button. */
function Copies({ code, onPick }) {
  const [copies, setCopies] = useState(null);
  useEffect(() => {
    setCopies(null);
    fetch(`/api/boards/${code}/copies`)
      .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
      .then(
        (data) => setCopies(data.copies),
        (status) => {
          setCopies([]);
          toast(status === 429 ? act.TOO_FAST : 'Les copies automatiques n’ont pas pu être chargées.', { kind: 'error' });
        },
      );
  }, [code]);
  if (copies === null) return html`<p class="hint">Chargement…</p>`;
  if (!copies.length) return html`<p class="hint">Aucune copie automatique pour l’instant.</p>`;
  return html`<ul class="trash copies">
    ${copies.map(
      (ts) => html`<li key=${ts}>
        <span class="grow">${fmtCopy(ts)}</span>
        <button type="button" class="btn" onClick=${() => onPick(ts)}>Restaurer</button>
      </li>`,
    )}
  </ul>`;
}

/** The landing page's « Restaurer un tableau supprimé… »: its code, then one of its copies, or a backup file. */
function LostBoard({ onFile }) {
  const [code, setCode] = useState('');
  const [status, setStatus] = useState(0); // of GET /api/boards/:code; -1 while asking
  useEffect(() => {
    if (!BOARD_CODE.test(code)) return setStatus(0);
    setStatus(-1);
    fetch(`/api/boards/${code}`).then((res) => res.status, () => 503).then(setStatus);
  }, [code]);
  const pick = async (ts) => {
    if (await putCopy(code, ts)) location.hash = code;
  };
  return html`<section class="lost">
    <label class="field-label" for="lost-code">Code du tableau supprimé</label>
    <input
      id="lost-code"
      class="code-input"
      placeholder="Code du tableau"
      maxlength="6"
      autocomplete="off"
      autocapitalize="characters"
      spellcheck=${false}
      onInput=${(e) => setCode((e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')))}
    />
    ${status === 404 && html`<${Copies} code=${code} onPick=${pick} />`}
    ${status === 200 && html`<p class="hint">Ce tableau existe toujours : ouvrez-le, puis Importer / Exporter.</p>`}
    ${status === 429 && html`<p class="hint">${act.TOO_FAST}</p>`}
    ${status > 0 && ![200, 404, 429].includes(status) && html`<p class="hint">Impossible de joindre le serveur.</p>`}
    <label class="link center">
      Depuis un fichier de sauvegarde…
      <input type="file" accept=".json,application/json" class="sr-only" onChange=${onFile} />
    </label>
  </section>`;
}

export function Landing() {
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState(recentBoards);
  const [lost, setLost] = useState(false);

  // Accepts a bare code or a whole invitation link.
  const join = (raw) => {
    const code = (raw.match(/([A-Za-z0-9]{6})\s*$/)?.[1] || '').toUpperCase();
    if (BOARD_CODE.test(code)) location.hash = code;
  };
  const create = async () => {
    setBusy(true);
    try {
      location.hash = await act.createBoard();
    } catch (error) {
      toast(error.status === 429 ? act.TOO_FAST : 'Impossible de créer le tableau. Vérifiez votre connexion.', { kind: 'error' });
      setBusy(false);
    }
  };

  // A deleted board comes back under its own code. One that still exists is restored from inside it.
  const restore = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    const backup = file && (await readBackupFile(file));
    if (!backup) return;
    const id = String(backup.board || '');
    if (!BOARD_CODE.test(id)) return toast('Ce fichier n’est pas une sauvegarde Tralalero.', { kind: 'error' });
    // Only a clear "not found" lets the backup in: any other answer could be hiding a live board.
    const status = await fetch(`/api/boards/${id}`).then((res) => res.status, () => 0);
    if (status === 200) return set({ notice: `Le tableau ${id} existe toujours : ouvrez-le, puis Importer / Exporter pour le restaurer.` });
    if (status !== 404) return toast(status === 429 ? act.TOO_FAST : 'Impossible de joindre le serveur.', { kind: 'error' });
    if (await putBackup(id, backup)) location.hash = id;
  };

  return html`<main class="landing">
    <div class="landing-card">
      <img class="landing-logo" src="logo.webp" alt="" width="104" height="104" />
      <h1>Tralalero</h1>
      <p class="tagline">Le kanban d’équipe, en direct.</p>

      <form
        onSubmit=${(e) => {
          e.preventDefault();
          join(e.target.elements.code.value);
        }}
      >
        <label class="field-label" for="code">Rejoindre un tableau</label>
        <input
          id="code"
          name="code"
          class="code-input"
          placeholder="Code du tableau"
          maxlength="6"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck=${false}
          aria-describedby="notice"
          onPaste=${(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData('text').trim();
            e.target.value = (text.match(/([A-Za-z0-9]{6})\s*$/)?.[1] || '').toUpperCase();
            join(text);
          }}
          onInput=${(e) => {
            e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (S.notice) set({ notice: '' });
            if (e.target.value.length === 6) join(e.target.value);
          }}
        />
        <p id="notice" class="notice" role="alert">${S.notice}</p>
      </form>

      ${recent.length > 0 &&
      html`<section class="recent">
        <h2 class="field-label">Tableaux récents</h2>
        <ul>
          ${recent.map(
            (board) => html`<li key=${board.id}>
              <a href=${'#' + board.id}>
                <span class="recent-title">${board.title || 'Sans titre'}</span>
                <span class="recent-meta">${board.id} · ${fmtDay(board.at)}</span>
              </a>
              <button
                type="button"
                class="icon-btn subtle"
                aria-label=${`Retirer ${board.title} de la liste`}
                onClick=${() => {
                  forgetBoard(board.id);
                  setRecent(recentBoards());
                }}
              >
                <${Icon} name="x" />
              </button>
            </li>`,
          )}
        </ul>
      </section>`}

      <div class="or"><span>ou</span></div>
      <button type="button" class="btn primary big wide" disabled=${busy} onClick=${create}>
        <${Icon} name="plus" />${busy ? 'Création…' : 'Créer un nouveau tableau'}
      </button>
      ${lost
        ? html`<${LostBoard} onFile=${restore} />`
        : html`<button type="button" class="link center" onClick=${() => setLost(true)}>Restaurer un tableau supprimé…</button>`}
    </div>
  </main>`;
}

export const Loading = () => html`
  <main class="loading" role="status">
    <img src="logo.webp" alt="" width="88" height="88" />
    <p>${S.status === 'retrying' ? 'Le serveur ne répond pas. Nouvelle tentative…' : 'Ouverture du tableau…'}</p>
    ${S.status === 'retrying' && html`<a class="btn" href="#">Retour à l’accueil</a>`}
  </main>
  <${Toasts} />
`;

// ─── Profile ─────────────────────────────────────────────────────────────────

function IdentityDialog({ top, closing }) {
  const { members } = S.board;
  const [color, setColor] = useState(null);
  const choose = (id) => {
    setMe(id);
    closeDialog();
  };
  // Dismissing the first-visit question counts as "anonymous", so it is not asked again.
  const dismiss = () => choose(S.me === undefined ? null : S.me);
  const create = (e) => {
    e.preventDefault();
    const name = e.target.elements.name.value.trim();
    if (name) choose(act.addMember(name, color));
  };

  return html`<${Dialog} class="narrow" label="Mon profil" top=${top} closing=${closing} onClose=${dismiss}>
    <${DialogHead} title="Qui êtes-vous ?" icon="user-circle" onClose=${dismiss} />
    <div class="dlg-body">
      <p class="lead">Votre nom sur vos cartes, commentaires et messages.</p>
      ${members.length > 0 &&
      html`<div class="people grid">
        ${members.map(
          (member) => html`<button type="button" key=${member.id} class=${cls('person', S.me === member.id && 'on')} onClick=${() => choose(member.id)}>
            <${Avatar} member=${member} /><span>${member.name}</span>${S.me === member.id && html`<${Icon} name="check" class="tick" />`}
          </button>`,
        )}
      </div>`}
      <form class="inset" onSubmit=${create}>
        <label class="field-label" for="profile-name">Nouveau profil</label>
        <div class="row">
          <input id="profile-name" name="name" class="input" maxlength="40" placeholder="Votre prénom" autocomplete="given-name" />
          <button type="submit" class="btn primary">Créer</button>
        </div>
        <${Swatches} value=${color} onPick=${setColor} />
      </form>
      <button type="button" class="link center" onClick=${() => choose(null)}>Continuer sans profil</button>
    </div>
  <//>`;
}

// ─── Share ───────────────────────────────────────────────────────────────────

/**
 * The « Vue client » link: read-only, made of its own random token (never the code). Turning it
 * off, or making a new one, cuts everyone watching through the old one.
 */
function ClientView() {
  const [token, setToken] = useState(undefined); // undefined while loading, null when off
  const call = (method) =>
    fetch(`/api/boards/${S.boardId}/view`, { method })
      .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
      .then((data) => (setToken(data.token), data.token))
      .catch((status) => toast(status === 429 ? act.TOO_FAST : 'Le lien de vue client n’a pas pu être changé.', { kind: 'error' }));
  useEffect(() => void call('GET'), []);
  const url = token && `${location.origin}${location.pathname}#v/${token}`;
  if (token === undefined) return html`<p class="lead">Chargement…</p>`;
  if (!token) {
    return html`<p class="lead">Un lien pour montrer le tableau à un client ou à un enseignant : il voit les cartes, le Bilan et le dessin en direct, sans pouvoir rien modifier. Ni le code, ni la discussion.</p>
      <div class="row end"><button type="button" class="btn primary" onClick=${() => call('POST')}><${Icon} name="eye" />Activer le lien</button></div>`;
  }
  return html`<p class="lead">Lecture seule, en direct, sans la discussion ni le code. Le désactiver coupe l’accès à tous ceux qui l’ont.</p>
    <input class="input" readonly value=${url} aria-label="Lien de vue client" onFocus=${(e) => e.target.select()} />
    <div class="row end">
      <button type="button" class="btn" onClick=${() => call('DELETE').then((t) => t === null && toast('Lien désactivé.'))}>Désactiver</button>
      <button type="button" class="btn" title="L’ancien lien cesse de marcher" onClick=${() => call('POST').then((t) => t && toast('Nouveau lien créé. L’ancien ne marche plus.'))}>Nouveau lien</button>
      <button type="button" class="btn primary" onClick=${() => copy(url, 'Lien de vue client copié.')}><${Icon} name="copy" />Copier le lien</button>
    </div>`;
}

function ShareDialog({ top, closing }) {
  const url = `${location.origin}${location.pathname}#${S.boardId}`;
  const [open, setOpen] = useState('team'); // one section open at a time
  const me = act.myId();
  const mcp = `${location.origin}/api/boards/${S.boardId}/mcp${me ? `?as=${me}` : ''}`;
  // Pasted to the assistant: enough for it to install the server, or to use it right away.
  const forAI = `Ajoute ce serveur MCP (HTTP) à ta config sous le nom « tralalero » : ${mcp}
Si tu ne peux pas, utilise-le directement en JSON-RPC (POST sur cette adresse). Commence par get_board.`;
  const section = (id, icon, title, hint, body) => html`<section class=${'fold' + (open === id ? ' open' : '')}>
    <button type="button" class="fold-head" aria-expanded=${open === id} onClick=${() => setOpen(open === id ? null : id)}>
      <${Icon} name=${icon} /><span class="fold-title">${title}</span><span class="hint">${hint}</span><${Icon} name="caret-down" />
    </button>
    <div class="fold-body" inert=${open !== id}><div>${body}</div></div>
  </section>`;
  return html`<${Dialog} class="narrow" label="Partager le tableau" top=${top} closing=${closing}>
    <${DialogHead} title="Partager le tableau" icon="share-network" />
    <div class="dlg-body folds">
      ${section('team', 'users', 'Inviter l’équipe', 'Lien ou code', html`
        <p class="lead">Avec ce lien ou ce code, on peut voir et modifier le tableau.</p>
        <div class="code" aria-label=${`Code du tableau : ${S.boardId}`}>${[...S.boardId].map((ch) => html`<span>${ch}</span>`)}</div>
        <input class="input" readonly value=${url} aria-label="Lien d’invitation" onFocus=${(e) => e.target.select()} />
        <div class="row end">
          ${navigator.share &&
          html`<button type="button" class="btn" onClick=${() => navigator.share({ title: S.board.title, url }).catch(() => {})}>
            <${Icon} name="share-network" />Envoyer…
          </button>`}
          <button type="button" class="btn primary" onClick=${() => copy(url, 'Lien copié. Envoyez-le à votre équipe !')}><${Icon} name="copy" />Copier le lien</button>
        </div>`)}
      ${section('view', 'eye', 'Vue client', 'Lecture seule', html`<${ClientView} />`)}
      ${section('ai', 'sparkle', 'Connecter une IA', 'Claude, ChatGPT, Antigravity', html`
        <p class="lead">${me ? 'Elle agit à votre nom' : 'Choisissez un profil pour qu’elle agisse à votre nom'} : cartes, listes, discussion, tableau blanc. Elle demande avant de supprimer.</p>
        <input class="input mono" readonly value=${mcp} aria-label="Adresse MCP" onFocus=${(e) => e.target.select()} />
        <div class="row end">
          <button type="button" class="btn primary" onClick=${() => copy(forAI, 'Copié. Collez-le dans la conversation avec votre IA.')}><${Icon} name="copy" />Copier pour l’IA</button>
        </div>`)}
    </div>
  <//>`;
}

// ─── Labels and members ──────────────────────────────────────────────────────

function SettingsDialog({ top, closing }) {
  const { labels, members, cards } = S.board;
  const [open, setOpen] = useState(null); // id of the row whose colour panel is open
  const uses = (field, id) => [...cards.values()].filter((card) => card[field]?.[id]).length;
  const toggle = (id) => setOpen(open === id ? null : id);

  const remove = (kind, entity, count) => {
    if (!count) return act.deleteEntity(kind, entity);
    const plural = count > 1 ? 's' : '';
    openDialog('confirm', {
      title: `Supprimer « ${entity.name} » ?`,
      text: kind === 'label' ? `Cette étiquette sera retirée de ${count} carte${plural}.` : `Ce membre sera retiré de ${count} carte${plural}.`,
      action: 'Supprimer',
      run: () => act.deleteEntity(kind, entity),
    });
  };
  const addForm = (placeholder, add) => html`<form
    class="row"
    onSubmit=${(e) => {
      e.preventDefault();
      const field = e.target.elements.name;
      if (field.value.trim()) add(field.value.trim());
      field.value = '';
    }}
  >
    <input name="name" class="input" maxlength="40" placeholder=${placeholder} aria-label=${placeholder} />
    <button type="submit" class="btn"><${Icon} name="plus" />Ajouter</button>
  </form>`;
  const tail = (kind, entity, count) => html`
    <span class="count" title="Cartes concernées">${count}</span>
    <button type="button" class="icon-btn subtle" aria-label=${`Supprimer ${entity.name}`} onClick=${() => remove(kind, entity, count)}><${Icon} name="trash" /></button>
  `;

  return html`<${Dialog} label="Étiquettes et membres" top=${top} closing=${closing}>
    <${DialogHead} title="Étiquettes et membres" icon="tag" />
    <div class="dlg-body">
      <section class="field">
        <h3>Étiquettes</h3>
        <ul class="rows">
          ${labels.map(
            (label) => html`<li key=${label.id}>
              <div class="row">
                <button type="button" class=${'dot big c-' + label.color} aria-label="Changer la couleur" aria-expanded=${open === label.id} onClick=${() => toggle(label.id)} />
                <${Editable} class="row-name" value=${label.name} label="Nom de l’étiquette" maxLength=${40} onSave=${(name) => act.patchEntity('label', label.id, { name })} />
                ${tail('label', label, uses('labels', label.id))}
              </div>
              ${open === label.id && html`<${Swatches} value=${label.color} onPick=${(color) => (act.patchEntity('label', label.id, { color }), setOpen(null))} />`}
            </li>`,
          )}
        </ul>
        ${addForm('Nouvelle étiquette…', act.addLabel)}
      </section>

      <section class="field">
        <h3>Membres</h3>
        <ul class="rows">
          ${members.map(
            (member) => html`<li key=${member.id}>
              <div class="row">
                <button type="button" class="avatar-btn" aria-label="Changer la couleur et les initiales" aria-expanded=${open === member.id} onClick=${() => toggle(member.id)}>
                  <${Avatar} member=${member} />
                </button>
                <${Editable} class="row-name" value=${member.name} label="Nom du membre" maxLength=${40} onSave=${(name) => act.renameMember(member, name)} />
                ${S.me === member.id && html`<span class="you">vous</span>`}
                ${tail('member', member, uses('members', member.id))}
              </div>
              ${open === member.id &&
              html`<div class="row-panel">
                <label>
                  Initiales
                  <input
                    class="input"
                    maxlength="2"
                    value=${member.initials}
                    onChange=${(e) => e.target.value.trim() && act.patchEntity('member', member.id, { initials: e.target.value.trim().toUpperCase() })}
                  />
                </label>
                <${Swatches} value=${member.color} onPick=${(color) => act.patchEntity('member', member.id, { color })} />
              </div>`}
            </li>`,
          )}
        </ul>
        ${addForm('Nouveau membre…', (name) => act.addMember(name))}
      </section>
    </div>
  <//>`;
}

// ─── Appearance ──────────────────────────────────────────────────────────────

const PHOTOS = { prisme: 'Prisme', cimes: 'Cimes', rivage: 'Rivage', ecume: 'Écume', brume: 'Brume', nuit: 'Nuit' };
const THEMES = [['auto', 'Automatique', 'monitor'], ['light', 'Clair', 'sun'], ['dark', 'Sombre', 'moon']];

function AppearanceDialog({ top, closing }) {
  const pick = (value) => value !== S.wallpaper && act.setBackground(value);
  const tile = (value, name, style) => html`<button
    type="button"
    key=${value}
    class=${cls('tile', S.wallpaper === value && 'on')}
    style=${style}
    aria-pressed=${S.wallpaper === value}
    onClick=${() => pick(value)}
  >
    <span>${name}</span>
  </button>`;
  const custom = (e) => {
    e.preventDefault();
    const url = e.target.elements.url.value.trim();
    if (!isHttpsUrl(url)) return toast('L’adresse doit commencer par https://', { kind: 'error' });
    pick(url);
    e.target.reset();
  };

  return html`<${Dialog} label="Apparence" top=${top} closing=${closing}>
    <${DialogHead} title="Apparence" icon="image" />
    <div class="dlg-body">
      <section class="field">
        <h3>Thème <span class="hint">cet appareil</span></h3>
        <div class="segmented" role="radiogroup" aria-label="Thème">
          ${THEMES.map(
            ([value, name, icon]) => html`<button type="button" key=${value} role="radio" aria-checked=${S.theme === value} onClick=${() => setAppearance('theme', value)}>
              <${Icon} name=${icon} />${name}
            </button>`,
          )}
        </div>
      </section>
      <section class="field">
        <h3>Fond <span class="hint">pour tout le tableau</span></h3>
        <div class="tiles">
          ${Object.entries(PHOTOS).map(([id, name]) => tile('p:' + id, name, `background-image:url(wallpapers/${id}-thumb.webp)`))}
        </div>
        <form class="row" onSubmit=${custom}>
          <input name="url" type="url" class="input" placeholder="Lien d’une image" aria-label="Lien d’une image de fond" />
          <button type="submit" class="btn">Appliquer</button>
        </form>
      </section>
    </div>
  <//>`;
}

// ─── Import / export ─────────────────────────────────────────────────────────


function ImportDialog({ top, closing }) {
  const [text, setText] = useState('');
  const { board } = S;

  const plan = useMemo(() => {
    // Assistants like to wrap their JSON in a code fence; accept it anyway.
    const json = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    if (!json) return null;
    try {
      return planImport(JSON.parse(json), board);
    } catch (error) {
      return { error: error instanceof SyntaxError ? 'Ce JSON est invalide : vérifiez les virgules et les guillemets.' : 'Ce format n’est pas reconnu.' };
    }
  }, [text, board]);

  const parts = plan?.summary && describePlan(plan.summary);
  const ready = Boolean(parts?.length);
  const message = !plan ? 'Collez du JSON pour voir ce qui sera importé.' : plan.error || (ready ? `Prêt à importer : ${parts.join(', ')}.` : 'Rien à importer dans ce JSON.');

  const saveJson = () => {
    const data = exportBoard(board, `${location.origin}/api/boards/${S.boardId}/img/`);
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `${(board.title || 'tralalero').replace(/[\\/:*?"<>|]+/g, ' ')}.json`);
  };
  const saveMarkdown = () => download(new Blob([exportMarkdown(board)], { type: 'text/markdown' }), fileName('', board.title, 'md'));
  const [saving, setSaving] = useState(false);
  const saveBackup = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/boards/${S.boardId}/backup`);
      if (!res.ok) throw new Error();
      download(await res.blob(), fileName('sauvegarde', board.title, 'json'));
    } catch {
      toast('La sauvegarde n’a pas pu être téléchargée.', { kind: 'error' });
    }
    setSaving(false);
  };
  const restoreCopy = (ts) =>
    openDialog('confirm', {
      title: 'Restaurer cette copie ?',
      text: `Tout le tableau sera remplacé, pour tout le monde, par la copie automatique « ${fmtCopy(ts)} ». La discussion ne change pas.`,
      action: 'Restaurer',
      run: async () => {
        if (!(await putCopy(S.boardId, ts))) return;
        closeDialog();
        toast('Copie restaurée.');
      },
    });
  const restore = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    const backup = file && (await readBackupFile(file));
    if (!backup) return;
    openDialog('confirm', {
      title: 'Restaurer cette sauvegarde ?',
      text: `Tout le tableau sera remplacé, pour tout le monde, par la sauvegarde du ${fmtDateTime(backup.ts) || 'fichier'}. La discussion ne change pas.`,
      action: 'Restaurer',
      run: async () => {
        if (!(await putBackup(S.boardId, backup))) return;
        closeDialog();
        toast('Sauvegarde restaurée.');
      },
    });
  };

  return html`<${Dialog} label="Importer et exporter" top=${top} closing=${closing}>
    <${DialogHead} title="Importer / Exporter" icon="file-arrow-up" />
    <div class="dlg-body">
      <section class="callout">
        <${Icon} name="sparkle" />
        <div>
          <b>Remplir le tableau avec une IA</b>
          <p>Donnez ce prompt à une IA avec vos tâches, puis collez le JSON obtenu.</p>
        </div>
        <button type="button" class="btn" onClick=${() => copy(aiPrompt(board), 'Prompt copié. Collez-le dans votre assistant.')}><${Icon} name="copy" />Copier le prompt</button>
      </section>

      <section class="field">
        <h3>
          Importer
          <label class="link">
            Choisir un fichier…
            <input
              type="file"
              accept=".json,application/json"
              class="sr-only"
              onChange=${async (e) => {
                const file = e.target.files[0];
                e.target.value = '';
                if (file) setText(await file.text());
              }}
            />
          </label>
        </h3>
        <textarea
          class="input mono"
          rows="7"
          spellcheck=${false}
          aria-label="JSON à importer"
          placeholder='[{ "content": "Ma carte", "list": "À faire", "labels": ["Urgent"] }]'
          value=${text}
          onInput=${(e) => setText(e.target.value)}
        />
        <p class=${cls('preview', plan?.error && 'error', ready && 'ready')} role="status">${message}</p>
        <div class="row end">
          <button type="button" class="btn primary" disabled=${!ready} onClick=${() => act.applyImport(plan)}>Importer</button>
        </div>
      </section>

      <section class="field">
        <h3>Exporter</h3>
        <p class="hint">Les cartes en JSON, à réimporter ici ou ailleurs, ou en Markdown, à lire sur GitLab.</p>
        <div class="row wrap">
          <button type="button" class="btn" onClick=${saveJson}><${Icon} name="download-simple" />Télécharger en JSON</button>
          <button type="button" class="btn" onClick=${saveMarkdown}><${Icon} name="download-simple" />Télécharger en Markdown</button>
        </div>
      </section>

      <section class="field">
        <h3>Sauvegarde</h3>
        <p class="hint">Tout le tableau, avec les images, l’historique et la corbeille, pour le retrouver tel quel. La discussion n’est pas incluse.</p>
        <div class="row wrap">
          <button type="button" class="btn" disabled=${saving} onClick=${saveBackup}><${Icon} name="download-simple" />${saving ? 'Préparation…' : 'Télécharger une sauvegarde complète'}</button>
          <label class="btn">
            <${Icon} name="upload-simple" />Restaurer une sauvegarde
            <input type="file" accept=".json,application/json" class="sr-only" onChange=${restore} />
          </label>
        </div>
        <h4 class="field-label sub">Copies automatiques</h4>
        <${Copies} code=${S.boardId} onPick=${restoreCopy} />
      </section>
    </div>
  <//>`;
}

// ─── Confirm ─────────────────────────────────────────────────────────────────

function ConfirmDialog({ title, text, action, run, top, closing }) {
  return html`<${Dialog} class="narrow" label=${title} top=${top} closing=${closing}>
    <div class="dlg-body confirm">
      <span class="dlg-icon danger"><${Icon} name="warning" /></span>
      <h2>${title}</h2>
      <p>${text}</p>
      <div class="row end">
        <button type="button" class="btn" onClick=${() => closeDialog()}>Annuler</button>
        <button type="button" class="btn danger solid" onClick=${() => (closeDialog(), run())}>${action}</button>
      </div>
    </div>
  <//>`;
}

// ─── Trash ───────────────────────────────────────────────────────────────────

const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

function TrashDialog({ top, closing }) {
  const [items, setItems] = useState(null);
  const base = `/api/boards/${S.boardId}/trash`;
  const load = () =>
    fetch(base)
      .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
      .then(setItems, (status) => {
        setItems([]);
        toast(status === 429 ? act.TOO_FAST : 'La corbeille n’a pas pu être chargée.', { kind: 'error' });
      });
  useEffect(() => void load(), []);
  const restore = async (item) => {
    const res = await fetch(`${base}/${item.id}${S.me ? `?as=${S.me}` : ''}`, { method: 'POST' }).catch(() => null);
    if (res?.ok) toast(item.list ? `Liste « ${item.list} » restaurée` : item.cards.length > 1 ? `${item.cards.length} cartes restaurées` : 'Carte restaurée');
    else toast(res?.status === 429 ? act.TOO_FAST : 'Impossible de restaurer.', { kind: 'error' });
    load();
  };

  return html`<${Dialog} label="Corbeille" top=${top} closing=${closing}>
    <${DialogHead} title="Corbeille" icon="trash" />
    <div class="dlg-body">
      ${items === null
        ? html`<p class="hint">Chargement…</p>`
        : !items.length
          ? html`<p class="hint">Rien de supprimé ces 7 derniers jours.</p>`
          : html`<ul class="trash">
              ${items.map(
                (item) => html`<li key=${item.id}>
                  <div class="grow">
                    <b>${item.list ? `Liste « ${item.list} »` : item.cards[0]}</b>
                    <span class="hint">
                      ${item.list ? `${plural(item.cards.length, 'carte')} · ` : item.cards.length > 1 ? `+ ${plural(item.cards.length - 1, 'autre carte')} · ` : ''}${S.board.memberById.get(item.by)?.name || 'Quelqu’un'}, ${fmtDateTime(item.ts)}
                    </span>
                  </div>
                  <button type="button" class="btn" onClick=${() => restore(item)}>Restaurer</button>
                </li>`,
              )}
            </ul>`}
    </div>
  <//>`;
}

export const DIALOGS = {
  trash: TrashDialog,
  identity: IdentityDialog,
  share: ShareDialog,
  settings: SettingsDialog,
  appearance: AppearanceDialog,
  import: ImportDialog,
  confirm: ConfirmDialog,
  bilan: BilanDialog,
};
