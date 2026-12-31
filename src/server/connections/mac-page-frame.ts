import { html, raw } from 'hono/html';
import { isBuiltIn, type BuiltInId, type ProviderId } from '../../shared/types.js';
import { linkedLook } from '../../shared/wording.js';

/** A piece of the page. Every value in it was escaped when it was put in. */
export type Html = ReturnType<typeof html>;

/** The colours and shapes of the app, as in `src/web/styles/app.css`. `tests/mac-page-look.test.ts` compares them. */
export const TOKENS = `
  --bg-canvas: light-dark(#f6f7fb, #0b0d12);
  --bg-surface: light-dark(#ffffff, #121621);
  --bg-surface-2: light-dark(#eef1f8, #191f2e);
  --bg-surface-3: light-dark(#e4e8f4, #222a3d);
  --border-subtle: light-dark(#dde2ef, #232b3e);
  --border-strong: light-dark(#c5cee3, #33405c);
  --text-primary: light-dark(#0f172a, #eef2ff);
  --text-secondary: light-dark(#475569, #9aa6c2);
  --text-muted: light-dark(#586579, #8a96b2);
  --accent: light-dark(#4f46e5, #5f62ee);
  --accent-hover: light-dark(#4338ca, #5053e0);
  --accent-soft: light-dark(rgba(79, 70, 229, 0.11), rgba(99, 102, 241, 0.18));
  --accent-text: #ffffff;
  --accent-ink: light-dark(#4338ca, #a5b4fc);
  --agy-ink: light-dark(#0b6076, #22d3ee);
  --claude-ink: light-dark(#92400e, #fbbf24);
  --grok-ink: light-dark(#6d28d9, #a78bfa);
  --gpt-ink: light-dark(#a3154f, #f472b6);
  --own1-soft: light-dark(rgba(175, 60, 3, 0.12), rgba(177, 62, 6, 0.24));
  --own2-soft: light-dark(rgba(20, 119, 77, 0.12), rgba(12, 115, 68, 0.24));
  --own3-soft: light-dark(rgba(52, 76, 153, 0.12), rgba(5, 101, 202, 0.24));
  --own1-ink: light-dark(#8a2f02, #f5a37f);
  --own2-ink: light-dark(#0f5c3b, #63d6a0);
  --own3-ink: light-dark(#2c4185, #93b9ff);
  --success-soft: light-dark(rgba(5, 150, 105, 0.12), rgba(16, 185, 129, 0.16));
  --warning-soft: light-dark(rgba(217, 119, 6, 0.12), rgba(245, 158, 11, 0.17));
  --danger-soft: light-dark(rgba(220, 38, 38, 0.11), rgba(239, 68, 68, 0.17));
  --success-ink: light-dark(#046348, #34d399);
  --warning-ink: light-dark(#92400e, #fbbf24);
  --danger-ink: light-dark(#b91c1c, #fca5a5);
  --danger-fill: #dc2626;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --radius-pill: 999px;
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.08);
  --font-sans: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Segoe UI', Roboto,
    Helvetica, Arial, sans-serif;
  --font-mono: 'SF Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
`;

const STYLE = `
:root { color-scheme: light dark; ${TOKENS} }
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg-canvas); color: var(--text-primary);
  font: 0.9375rem/1.55 var(--font-sans); -webkit-font-smoothing: antialiased; overflow-wrap: anywhere;
}
h1, h2, h3, p, ul, ol, dl, dd, fieldset, legend, pre { margin: 0; padding: 0; }
h1 { font-size: 1.5rem; line-height: 1.25; letter-spacing: -0.01em; }
h2 { font-size: 1rem; line-height: 1.35; }
h3 { font-size: 0.9375rem; line-height: 1.4; }
a { color: var(--accent-ink); text-underline-offset: 3px; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
ul, ol { padding-left: 1.25rem; }
fieldset { border: 0; min-width: 0; }
fieldset.part > legend { padding-bottom: 0.625rem; font-weight: 600; }
code, pre { font-family: var(--font-mono); font-size: 0.8125rem; }

.bar { border-bottom: 1px solid var(--border-subtle); background: var(--bg-surface); }
.bar > div { max-width: 47.5rem; margin: 0 auto; padding: 0.625rem 1.25rem; display: flex; align-items: center; gap: 0.625rem; }
.bar strong { font-size: 0.9375rem; white-space: nowrap; }
.bar span { margin-left: auto; color: var(--text-muted); font-size: 0.8125rem; }
main { max-width: 47.5rem; margin: 0 auto; padding: 1.25rem 1.25rem 4rem; display: flex; flex-direction: column; gap: 1.25rem; }
.back { display: inline-flex; align-items: center; min-height: 44px; margin: -0.5rem 0 -0.75rem -0.375rem; padding: 0 0.375rem; color: var(--text-secondary); text-decoration: none; font-weight: 550; align-self: flex-start; }
.back:hover { color: var(--text-primary); }
.head { display: flex; flex-direction: column; gap: 0.375rem; }
.head p { color: var(--text-secondary); }
.step { color: var(--text-muted); font-size: 0.8125rem; font-weight: 600; }
.part { display: flex; flex-direction: column; gap: 0.625rem; }
.part > h2 { color: var(--text-secondary); font-size: 0.875rem; }
.quiet { color: var(--text-secondary); }
.unseen { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.small { color: var(--text-muted); font-size: 0.8125rem; }

.card { padding: 1rem; border: 1px solid var(--border-subtle); border-radius: var(--radius-lg); background: var(--bg-surface); display: flex; flex-direction: column; gap: 0.75rem; min-width: 0; }
.card.marked, .note.marked { padding-left: 2rem; }
.cards { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 0.625rem; }
.rows { list-style: none; padding: 0; border: 1px solid var(--border-subtle); border-radius: var(--radius-lg); background: var(--bg-surface); overflow: hidden; }
.rows > li + li { border-top: 1px solid var(--border-subtle); }
.row { display: flex; align-items: center; gap: 0.875rem; width: 100%; min-height: 60px; padding: 0.75rem 1rem; border: 0; background: none; color: inherit; font: inherit; text-align: left; text-decoration: none; }
a.row, button.row { cursor: pointer; }
a.row:hover, button.row:hover { background: var(--bg-surface-2); }
.rows :focus-visible { outline-offset: -3px; }
.row .text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 0.125rem; }
.row .name { font-weight: 600; }
.row .about { color: var(--text-secondary); font-size: 0.875rem; }
.row .go { flex: none; color: var(--text-muted); }
.row form { flex: none; }
.row:has(form) { flex-wrap: wrap; }
.row:has(form) .text { flex-basis: 10rem; }

.marks { list-style: none; display: flex; flex-direction: column; gap: 0.625rem; }
.marks > li { display: flex; align-items: flex-start; gap: 0.625rem; }
.marks .mark { flex: none; display: flex; align-items: center; justify-content: center; width: 1.25rem; height: 1.4rem; color: var(--text-muted); }
.marks .good .mark { color: var(--success-ink); }
.marks .bad .mark, .marks .bad strong { color: var(--danger-ink); }
.marks .look .mark { color: var(--warning-ink); }
.marks .next { color: var(--text-muted); }

.state { display: inline-flex; align-items: center; gap: 0.375rem; font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary); }
.state::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none; }
.state.good { color: var(--success-ink); }
.state.look { color: var(--warning-ink); }
.state.bad { color: var(--danger-ink); }
.tag { padding: 0.0625rem 0.5rem; border-radius: var(--radius-pill); background: var(--bg-surface-3); color: var(--text-secondary); font-size: 0.75rem; font-weight: 600; white-space: nowrap; }
.tag.new { background: var(--warning-soft); color: var(--warning-ink); }

.note { padding: 0.75rem 1rem; border-radius: var(--radius-md); background: var(--accent-soft); }
.note.good { background: var(--success-soft); color: var(--success-ink); }
.note.look { background: var(--warning-soft); color: var(--warning-ink); }
.note.bad { background: var(--danger-soft); color: var(--danger-ink); }
a.note { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; min-height: 52px; font-weight: 600; text-decoration: none; }

.btns { display: flex; flex-wrap: wrap; align-items: center; gap: 0.625rem; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem; min-height: 44px; padding: 0.375rem 1.125rem; border: 1px solid var(--border-subtle); border-radius: var(--radius-md); background: var(--bg-surface-2); color: var(--text-primary); font: 600 0.9375rem/1.3 var(--font-sans); text-align: center; text-decoration: none; cursor: pointer; }
.btn:hover { background: var(--bg-surface-3); border-color: var(--border-strong); }
.btn.main { background: var(--accent); border-color: transparent; color: var(--accent-text); }
.btn.main:hover { background: var(--accent-hover); }
.btn.ghost { background: none; border-color: transparent; color: var(--text-secondary); padding: 0.375rem 0.75rem; }
.btn.ghost:hover { background: var(--bg-surface-2); color: var(--text-primary); }
.btn.danger { background: var(--danger-fill); border-color: transparent; color: #ffffff; }
.btn.danger-ink { color: var(--danger-ink); }
.stick { position: sticky; bottom: 0; margin: 0 -1.25rem; padding: 0.75rem 1.25rem; border-top: 1px solid var(--border-subtle); background: var(--bg-canvas); }

/* What is reached with the Tab key does not end up below it, and it does not take the page where there is little height. */
:root:has(.stick) { scroll-padding-bottom: 6rem; }
@media (max-height: 34rem) { .stick { position: static; } :root:has(.stick) { scroll-padding-bottom: 0; } }

.form { display: flex; flex-direction: column; gap: 1.125rem; }
.field { display: flex; flex-direction: column; gap: 0.375rem; }
.field > label, .field > .label { font-weight: 600; font-size: 0.875rem; }
input[type='text'], input[type='password'], input[type='url'], select, textarea { width: 100%; min-height: 44px; padding: 0.5rem 0.75rem; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--bg-surface); color: var(--text-primary); font: 1rem/1.4 var(--font-sans); }
textarea { resize: vertical; }
/* Safari ignores the height of a list that keeps its own look, so its arrow is drawn here. */
select { max-width: 100%; padding-right: 2rem; text-overflow: ellipsis; cursor: pointer; appearance: none; background-image: linear-gradient(45deg, transparent 50%, var(--text-secondary) 50%), linear-gradient(135deg, var(--text-secondary) 50%, transparent 50%); background-position: right 1.0625rem center, right 0.75rem center; background-size: 0.3125rem 0.3125rem; background-repeat: no-repeat; }
@media (forced-colors: active) { select { appearance: auto; } }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 0.625rem; }
.tick { display: flex; align-items: flex-start; gap: 0.625rem; min-height: 44px; padding: 0.625rem 0; cursor: pointer; }
.tick input { flex: none; width: 1.25rem; height: 1.25rem; margin: 0.0625rem 0 0; accent-color: var(--accent); }
.tick span { min-width: 0; }
.tick.box { padding: 0.75rem 1rem; border: 1px solid var(--border-subtle); border-radius: var(--radius-md); background: var(--bg-surface); }
.tick.box:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); }

.choice { display: flex; flex-wrap: wrap; gap: 0.25rem; padding: 0.25rem; border-radius: var(--radius-md); background: var(--bg-surface-2); }
.choice label { position: relative; flex: 1 1 auto; display: flex; align-items: center; justify-content: center; min-height: 44px; padding: 0.25rem 0.75rem; border: 1px solid transparent; border-radius: 9px; color: var(--text-secondary); font-size: 0.875rem; font-weight: 600; text-align: center; cursor: pointer; }
.choice label:hover { color: var(--text-primary); }
.choice label:has(input:checked) { background: var(--bg-surface); border-color: var(--border-strong); color: var(--text-primary); box-shadow: var(--shadow-sm); }
.choice label:has(input[value='free']:checked) { color: var(--accent-ink); border-color: var(--accent); }
.choice label:has(input:focus-visible) { outline: 3px solid var(--accent); outline-offset: 2px; }
.choice input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
@media (forced-colors: active) { .choice label:has(input:checked) { outline: 2px solid Highlight; } }

.tool-more { display: flex; flex-wrap: wrap; column-gap: 1.5rem; align-items: center; margin: -0.25rem 0 -0.5rem; }
.tool-more details[open] { flex: 1 1 100%; padding-bottom: 0.5rem; }
details > summary { min-height: 44px; display: flex; align-items: center; gap: 0.5rem; color: var(--text-secondary); font-size: 0.875rem; font-weight: 550; cursor: pointer; list-style: none; }
details > summary::-webkit-details-marker { display: none; }
details > summary::before { content: ''; width: 0.4rem; height: 0.4rem; margin: 0 0.125rem; border: solid currentColor; border-width: 0 2px 2px 0; transform: rotate(-45deg); flex: none; }
details[open] > summary::before { transform: rotate(45deg); }
details > summary:hover { color: var(--text-primary); }
.words { padding: 0.75rem; border-radius: var(--radius-md); background: var(--bg-surface-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.words + .words { margin-top: 0.5rem; }
.words + h3 { margin-top: 0.75rem; }
del, ins { display: block; padding: 0 0.25rem; border-radius: 4px; text-decoration: none; }
del { background: var(--danger-soft); color: var(--danger-ink); }
ins { background: var(--success-soft); color: var(--success-ink); }
.short { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.beside { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
.beside > div { display: flex; flex-direction: column; gap: 0.375rem; min-width: 0; }
.values { display: flex; flex-direction: column; gap: 0.75rem; }
.values dt { color: var(--text-secondary); font-size: 0.8125rem; font-weight: 600; }
.code { font: 700 2.25rem/1.2 var(--font-mono); letter-spacing: 0.06em; }
.agent { display: inline-flex; flex: none; }
.agent.antigravity { color: var(--agy-ink); } .agent.claude { color: var(--claude-ink); }
.agent.grok { color: var(--grok-ink); } .agent.codex { color: var(--gpt-ink); }
.agent.own { justify-content: center; align-items: center; flex: none; width: 1.5rem; height: 1.5rem; border-radius: 7px; font-size: 0.75rem; font-weight: 700; line-height: 1; }
.agent.own-1 { background: var(--own1-soft); color: var(--own1-ink); }
.agent.own-2 { background: var(--own2-soft); color: var(--own2-ink); }
.agent.own-3 { background: var(--own3-soft); color: var(--own3-ink); }
.turning { width: 28px; height: 28px; border: 3px solid var(--border-strong); border-top-color: var(--accent); border-radius: 50%; animation: turn 0.9s linear infinite; }
.turning.little { width: 1.125rem; height: 1.125rem; border-width: 2px; }
@keyframes turn { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .turning { animation-duration: 4s; } }

@media (max-width: 34rem) {
  .pair, .beside { grid-template-columns: 1fr; }
  .bar > div, main { padding-left: 1rem; padding-right: 1rem; }
  .stick { margin: 0 -1rem; padding: 0.75rem 1rem; }
  .btns.wide .btn, .btns.wide form { flex: 1 1 100%; }
  .btns.wide form .btn { width: 100%; }
  .stick.btns.wide .btn { flex: 1 1 auto; }
  .row.many { flex-wrap: wrap; }
}
`;

const line = (width: string, shape: string): Html =>
  html`<svg width="${width}" height="${width}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${raw(shape)}</svg>`;

/** In front of a line in a list. `none`: nothing can be said about it. */
export type Mark = 'good' | 'bad' | 'look' | 'none';
const MARKS: Record<Mark, string> = {
  good: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  bad: '<path d="M7 7l10 10M17 7L7 17"/>',
  look: '<path d="M12 5v9M12 18.5v.01"/>',
  none: '<path d="M7 12h10"/>',
};
export const markOf = (mark: Mark): Html => line('20', MARKS[mark]);

export const chevron = (): Html => line('18', '<path d="M9 6l6 6-6 6"/>');

/** The same marks as in the app, so that agents can be told apart without relying on colour. */
const AGENT_SHAPES: Record<BuiltInId, string> = {
  antigravity: '<path d="M6 13l6-6 6 6M6 19l6-6 6 6"/>',
  claude: '<path d="M12 4v16M4 12h16M6.3 6.3l11.4 11.4M17.7 6.3L6.3 17.7"/>',
  grok: '<path d="M19 5L5 19M8 5H5v3M16 19h3v-3"/>',
  codex: '<path d="M12 4l7 4v8l-7 4-7-4V8z"/>',
};
export function agentMark(agent: ProviderId): Html {
  if (isBuiltIn(agent)) return html`<span class="agent ${agent}">${line('22', AGENT_SHAPES[agent])}</span>`;
  const { letters, colour } = linkedLook(agent);
  return html`<span class="agent own own-${colour}" aria-hidden="true">${letters}</span>`;
}

const APP_MARK = `<svg width="26" height="26" viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#11162a"/>
<g stroke-width="16" stroke-linecap="round" fill="none"><path d="M256 112L128 348" stroke="#7fa88b"/><path d="M256 112L384 348" stroke="#4c8ae6"/><path d="M128 348H384" stroke="#c07d80"/><path d="M256 112V268M128 348l128-80 128 80" stroke="#6366f1" stroke-opacity=".65" stroke-width="10"/></g>
<circle cx="256" cy="112" r="38" fill="#06b6d4"/><circle cx="128" cy="348" r="38" fill="#f59e0b"/><circle cx="384" cy="348" r="38" fill="#8b5cf6"/><circle cx="256" cy="268" r="25" fill="#6366f1"/></svg>`;

export interface Sheet {
  title: string;
  body: Html;
  /** Asks for the page again after so many seconds. `at`: under this address, and not under the one it has now. */
  again?: { seconds: number; at?: string };
}

/** In the address of a page that asks for itself: nobody did anything, so it does not keep the page open. */
export const AGAIN = 'again';

/** The whole document. There is no script in it, and its rules allow none. */
export function sheet({ title, body, again }: Sheet): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
${again ? html`<meta http-equiv="refresh" content="${again.seconds}${again.at ? `; url=${again.at}` : ''}">` : ''}
<title>${title} · AI-Collab</title>
<style>${raw(STYLE)}</style>
</head>
<body>
<header class="bar"><div>${raw(APP_MARK)}<strong>AI-Collab</strong><span>Only on this Mac</span></div></header>
<main>${body}</main>
</body>
</html>`;
}
