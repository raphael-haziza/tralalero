// The « Bilan » dialog: where the project stands, drawn from the board and its activity log
// (the figures come from stats.js). It can be saved as a PNG for the team's repository or slides.
import { html, useMemo, useRef, useState } from '../vendor/ui.js';
import { S, openDialog, toast } from './store.js';
import { Icon, Avatar, Dialog, DialogHead, download } from './ui.js';
import { boardStats, fmtDuration } from './stats.js';
import { fmtDay, fileName, plural } from './lib.js';

// ─── Charts (inline SVG, coloured by app.css so they follow the theme) ───────

const W = 600;
const H = 170;
const PAD = { top: 12, right: 12, bottom: 24, left: 30 };
const PLOT_W = W - PAD.left - PAD.right;
const PLOT_H = H - PAD.top - PAD.bottom;

const dayLabel = (day) => fmtDay(day + 'T12:00');
/** Whole-number gridlines: 0, the middle and the top. */
const ticks = (max) => [...new Set([0, Math.round(max / 2), max])];

function Axes({ days, max, x }) {
  const y = (v) => PAD.top + PLOT_H * (1 - v / max);
  const labelled = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];
  return html`
    ${ticks(max).map(
      (v) => html`<g key=${'y' + v}>
        <line class="grid" x1=${PAD.left} x2=${W - PAD.right} y1=${y(v)} y2=${y(v)} />
        <text class="tick" x=${PAD.left - 8} y=${y(v) + 4} text-anchor="end">${v}</text>
      </g>`,
    )}
    ${labelled.map(
      (i) => html`<text key=${'x' + i} class="tick" x=${x(i)} y=${H - 6} text-anchor=${days.length === 1 ? 'middle' : i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'}>${dayLabel(days[i].day)}</text>`,
    )}
  `;
}

/** Cumulative finished cards against all cards, per day. */
function BurnUp({ days }) {
  const max = Math.max(1, ...days.map((d) => d.total));
  const step = days.length > 1 ? PLOT_W / (days.length - 1) : 0;
  const x = (i) => (days.length > 1 ? PAD.left + i * step : PAD.left + PLOT_W / 2);
  const y = (v) => PAD.top + PLOT_H * (1 - v / max);
  const line = (key) => days.map((d, i) => `${i ? 'L' : 'M'}${x(i)},${y(d[key])}`).join('');
  const area = `${line('done')}L${x(days.length - 1)},${y(0)}L${x(0)},${y(0)}Z`;
  return html`<svg class="chart" viewBox=${`0 0 ${W} ${H}`} role="img" aria-label="Cartes terminées et nombre total de cartes, jour par jour">
    <${Axes} days=${days} max=${max} x=${x} />
    <path class="area-done" d=${area} />
    <path class="line-total" d=${line('total')} />
    <path class="line-done" d=${line('done')} />
    ${days.length <= 31 && days.map((d, i) => html`<circle key=${d.day} class="dot-done" cx=${x(i)} cy=${y(d.done)} r="3.5" />`)}
    ${days.map(
      (d, i) => html`<rect key=${'hit' + d.day} class="hit" x=${x(i) - Math.max(step, 16) / 2} y=${PAD.top} width=${Math.max(step, 16)} height=${PLOT_H}>
        <title>${dayLabel(d.day)} : ${d.done} terminée${d.done > 1 ? 's' : ''} sur ${d.total}</title>
      </rect>`,
    )}
  </svg>`;
}

/** A bar whose top corners are rounded and whose foot sits square on the baseline. */
function barPath(x, y, w, base) {
  const r = Math.min(3, w / 2, base - y);
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
}

/** Cards finished each day. */
function PerDay({ days }) {
  const max = Math.max(1, ...days.map((d) => d.finished));
  const slot = PLOT_W / days.length;
  const w = Math.min(28, slot * 0.64);
  const x = (i) => PAD.left + slot * (i + 0.5);
  const y = (v) => PAD.top + PLOT_H * (1 - v / max);
  const base = y(0);
  return html`<svg class="chart" viewBox=${`0 0 ${W} ${H}`} role="img" aria-label="Cartes terminées chaque jour">
    <${Axes} days=${days} max=${max} x=${x} />
    ${days.map(
      (d, i) => html`<g key=${d.day}>
        ${d.finished > 0 && html`<path class="col" d=${barPath(x(i) - w / 2, y(d.finished), w, base)} />`}
        ${d.finished > 0 && days.length <= 14 && html`<text class="value" x=${x(i)} y=${y(d.finished) - 5} text-anchor="middle">${d.finished}</text>`}
        <rect class="hit" x=${x(i) - slot / 2} y=${PAD.top} width=${slot} height=${PLOT_H}><title>${dayLabel(d.day)} : ${plural(d.finished, 'carte terminée', 'cartes terminées')}</title></rect>
      </g>`,
    )}
  </svg>`;
}

// ─── PNG export ──────────────────────────────────────────────────────────────

/** A copy of `node` with every computed style written inline, so it renders the same outside the page. */
function inlined(node) {
  const copy = node.cloneNode(false);
  if (node.nodeType !== 1) return copy;
  const style = getComputedStyle(node);
  copy.setAttribute('style', Array.from(style, (name) => `${name}:${style.getPropertyValue(name)}`).join(';'));
  for (const child of node.childNodes) copy.appendChild(inlined(child));
  return copy;
}

let fontCss = null; // Inter, embedded: an image cannot load the page's fonts
const loadFont = () =>
  (fontCss ||= fetch('fonts/inter.woff2')
    .then((res) => res.blob())
    .then((blob) => new Promise((resolve) => Object.assign(new FileReader(), { onload: (e) => resolve(e.target.result) }).readAsDataURL(blob)))
    .then((url) => `@font-face{font-family:Inter;src:url(${url}) format('woff2');font-weight:100 900}`));

/** Renders `node` to a PNG at twice its size, on the theme's surface colour (never transparent). */
async function toPng(node) {
  const { offsetWidth: width, offsetHeight: height } = node;
  const markup = new XMLSerializer().serializeToString(inlined(node));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><style>${await loadFont()}</style><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`;
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await image.decode();
  const margin = 28; // breathing room around the content, like the dialog's own padding
  const canvas = Object.assign(document.createElement('canvas'), { width: (width + 2 * margin) * 2, height: (height + 2 * margin) * 2 });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--surface');
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, margin * 2, margin * 2, width * 2, height * 2);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

// ─── Dialog ──────────────────────────────────────────────────────────────────

const Figure = ({ label, value, hint, children }) => html`<div class="kpi">
  <span class="kpi-label">${label}</span>
  <b class="kpi-value">${value}</b>
  ${children}
  ${hint && html`<span class="hint">${hint}</span>`}
</div>`;

const Legend = () => html`<span class="legend">
  <span><i class="key done" />Terminées</span>
  <span><i class="key total" />Total</span>
</span>`;

export function BilanDialog({ top, closing }) {
  const { board } = S;
  const stats = useMemo(() => boardStats(board), [board]);
  const sheet = useRef(null);
  const [busy, setBusy] = useState(false);
  const today = fmtDay(Date.now());
  const best = Math.max(1, ...stats.byMember.map((m) => m.done));
  const share = stats.total ? stats.done / stats.total : 0;

  const save = async () => {
    setBusy(true);
    try {
      download(await toPng(sheet.current), fileName('bilan', board.title, 'png'));
    } catch {
      toast('L’image n’a pas pu être créée.', { kind: 'error' });
    }
    setBusy(false);
  };

  return html`<${Dialog} class="wide" label="Bilan du projet" top=${top} closing=${closing}>
    <${DialogHead} title="Bilan" icon="chart-line-up" />
    <div class="dlg-body">
      ${!stats.total
        ? html`<p class="empty bilan-empty">
            <${Icon} name="chart-line-up" />
            <b>Pas encore de données</b>
            Ajoutez des cartes et faites-les avancer de liste en liste : le bilan se remplit tout seul.
          </p>`
        : html`<div class="bilan" ref=${sheet}>
              <header class="bilan-head">
                <h3>${board.title || 'Sans titre'}</h3>
                <span class="hint">Bilan au ${today}</span>
              </header>

              <div class="kpis">
                <${Figure} label="Terminées" value=${html`${stats.done}<small> / ${stats.total}</small>`}>
                  <div class="meter" role="progressbar" aria-valuemin="0" aria-valuenow=${stats.done} aria-valuemax=${stats.total}>
                    <i class=${share === 1 ? 'full' : ''} style=${`width:${share * 100}%`} />
                  </div>
                <//>
                <${Figure} label="En cours" value=${stats.doing} />
                <${Figure} label="En revue" value=${stats.review} />
                <${Figure} label="Durée moyenne" value=${fmtDuration(stats.cycle)} hint="d’En cours à Terminé" />
                <${Figure} label="Temps en revue" value=${fmtDuration(stats.inReview)} hint="par carte, en moyenne" />
                <${Figure} label="Bloquées" value=${stats.blocked.length} />
              </div>

              <section class="field">
                <h3>Avancement <${Legend} /></h3>
                <${BurnUp} days=${stats.days} />
              </section>

              <section class="field">
                <h3>Cartes terminées par jour</h3>
                <${PerDay} days=${stats.days} />
              </section>

              <div class="bilan-cols">
                <section class="field">
                  <h3>Terminées par membre</h3>
                  ${stats.byMember.length
                    ? html`<ul class="per-member">
                        ${stats.byMember.map(
                          ({ member, done }) => html`<li key=${member.id}>
                            <${Avatar} member=${member} />
                            <span class="bar-name">${member.name}</span>
                            <span class="bar-track"><i style=${`width:${(done / best) * 100}%`} /></span>
                            <b class="bar-count">${done}</b>
                          </li>`,
                        )}
                      </ul>`
                    : html`<p class="hint">Aucun membre sur ce tableau.</p>`}
                </section>

                <section class="field">
                  <h3>En revue depuis plus de 24 h</h3>
                  ${stats.stuck.length
                    ? html`<ul class="stuck">
                        ${stats.stuck.map(
                          ({ card, since }) => html`<li key=${card.id}>
                            <button type="button" class="stuck-title" onClick=${() => openDialog('card', { id: card.id })}>${card.title}</button>
                            <span class="hint">${fmtDuration(Date.now() - since)}</span>
                          </li>`,
                        )}
                      </ul>`
                    : html`<p class="all-clear"><${Icon} name="check" />Aucune carte en attente.</p>`}
                </section>
              </div>

              ${stats.blocked.length > 0 &&
              html`<section class="field">
                <h3>Bloquées</h3>
                <ul class="stuck">
                  ${stats.blocked.map(
                    ({ card, since, reason }) => html`<li key=${card.id}>
                      <button type="button" class="stuck-title" onClick=${() => openDialog('card', { id: card.id })}>${card.title}</button>
                      <span class="hint">${reason ? `${reason} · ` : ''}depuis ${fmtDuration(Date.now() - since)}</span>
                    </li>`,
                  )}
                </ul>
              </section>`}
            </div>
            <div class="row end bilan-foot">
              <button type="button" class="btn" disabled=${busy} onClick=${save}><${Icon} name="image" />${busy ? 'Création…' : 'Télécharger en image'}</button>
            </div>`}
    </div>
  <//>`;
}
