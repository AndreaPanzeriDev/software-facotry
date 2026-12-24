export const QUESTIONS_WIDGET_ROUTE = "/ui/core/questions.js";
export const QUESTIONS_WIDGET_TAG = "factory-questions-panel";

/**
 * Core-owned Web Component for human clarification questions. Served by the Core
 * itself so a themed dashboard can never lose or break the answer channel.
 */
export const QUESTIONS_WIDGET_JS = `
class FactoryQuestionsPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.batches = [];
    this.canAnswer = true;
    this.drafts = {};
    this.errors = {};
    this.busy = {};
    this.signature = '';
    this.timer = null;
    this.onClick = this.handleClick.bind(this);
  }

  connectedCallback() {
    this.shadowRoot.addEventListener('click', this.onClick);
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 5000);
  }

  disconnectedCallback() {
    if (this.timer) clearInterval(this.timer);
    this.shadowRoot.removeEventListener('click', this.onClick);
  }

  esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async refresh() {
    try {
      const response = await fetch('/api/questions', { cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json();
      this.canAnswer = data.canAnswer !== false;
      this.batches = Array.isArray(data.questions) ? data.questions : [];
      const signature = this.canAnswer + '|' + this.batches.map(b => b.id + ':' + b.round).join(',');
      if (signature !== this.signature) {
        this.signature = signature;
        this.render();
      }
    } catch {
      // Transient local API errors are retried on the next poll; keep current inputs.
    }
  }

  render() {
    const root = this.shadowRoot;
    const active = root.activeElement;
    const focusKey = active && active.getAttribute ? active.getAttribute('data-key') : null;
    const selection = active && active.selectionStart !== undefined
      ? [active.selectionStart, active.selectionEnd]
      : null;

    const cards = this.batches.map(b => {
      const items = b.questions.map(q => {
        const key = b.id + ':' + q.id;
        const value = this.drafts[key] !== undefined ? this.drafts[key] : '';
        const options = Array.isArray(q.options) ? q.options.map(opt =>
          '<button type="button" class="opt" data-batch="' + this.esc(b.id) + '" data-key="' + this.esc(key) + '" data-value="' + this.esc(opt) + '"' + (this.canAnswer ? '' : ' disabled') + '>' + this.esc(opt) + '</button>'
        ).join('') : '';
        return '<div class="q">' +
          '<label for="' + this.esc(key) + '">' + this.esc(q.id) + ' — ' + this.esc(q.question) + '</label>' +
          (q.context ? '<p class="ctx">' + this.esc(q.context) + '</p>' : '') +
          (q.recommendedAnswer ? '<p class="rec">Recommended: ' + this.esc(q.recommendedAnswer) + '</p>' : '') +
          (options ? '<div class="opts">' + options + '</div>' : '') +
          '<textarea id="' + this.esc(key) + '" rows="3" data-key="' + this.esc(key) + '" data-input="' + this.esc(b.id) + '" placeholder="Write your answer..."' + (this.canAnswer ? '' : ' readonly') + '>' + this.esc(value) + '</textarea>' +
          '</div>';
      }).join('');
      return '<article class="card">' +
        '<div class="meta">Run <code>' + this.esc(b.runId || '') + '</code> · ' + this.esc(b.role) + ' · round ' + this.esc(b.round) + (b.issueNumber ? ' · issue #' + this.esc(b.issueNumber) : '') + '</div>' +
        (b.workItemTitle ? '<h4>' + this.esc(b.workItemTitle) + '</h4>' : '') +
        (b.context ? '<p class="ctx">' + this.esc(b.context) + '</p>' : '') +
        items +
        (this.errors[b.id] ? '<p class="err">' + this.esc(this.errors[b.id]) + '</p>' : '') +
        (this.canAnswer
          ? '<button type="button" class="send" data-submit="' + this.esc(b.id) + '"' + (this.busy[b.id] ? ' disabled' : '') + '>' + (this.busy[b.id] ? 'Sending...' : 'Send answers') + '</button>'
          : '<p class="ctx">Read-only mode: answer from the CLI.</p>') +
        '</article>';
    }).join('');

    root.innerHTML =
      '<style>' +
      ':host { display: block; margin: 1rem 0; color: inherit; font: inherit; }' +
      '.panel { border: 1px solid rgba(127,127,127,0.45); border-radius: 10px; padding: 1rem; background: rgba(127,127,127,0.08); }' +
      'h3 { margin: 0 0 0.5rem 0; display: flex; align-items: center; gap: 0.6rem; }' +
      '.badge { font-size: 0.8rem; padding: 0.1rem 0.5rem; border-radius: 999px; background: rgba(240,180,40,0.25); }' +
      '.empty { margin: 0.25rem 0 0; opacity: 0.75; font-size: 0.9rem; }' +
      '.card { margin-top: 0.85rem; padding: 0.85rem; border: 1px solid rgba(127,127,127,0.35); border-radius: 8px; background: rgba(127,127,127,0.06); }' +
      '.meta { font-size: 0.8rem; opacity: 0.75; } h4 { margin: 0.3rem 0 0.5rem; }' +
      '.q { margin: 0.75rem 0; } label { display: block; font-weight: 600; margin-bottom: 0.25rem; }' +
      '.ctx, .rec { font-size: 0.88rem; margin: 0.2rem 0; opacity: 0.9; }' +
      '.opts { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0.35rem 0; }' +
      'button { cursor: pointer; font: inherit; border-radius: 6px; border: 1px solid rgba(127,127,127,0.5); background: rgba(127,127,127,0.15); color: inherit; padding: 0.35rem 0.7rem; }' +
      'button:disabled { opacity: 0.6; cursor: wait; }' +
      '.send { background: rgba(80,160,255,0.25); font-weight: 600; margin-top: 0.35rem; }' +
      'textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 0.5rem; border-radius: 6px; border: 1px solid rgba(127,127,127,0.45); background: rgba(0,0,0,0.14); color: inherit; }' +
      '.err { color: #ff8b8b; font-size: 0.88rem; }' +
      '</style>' +
      '<section class="panel" aria-label="Questions for the user">' +
      '<h3>Questions for you <span class="badge">' + this.batches.length + '</span></h3>' +
      (this.batches.length === 0
        ? '<p class="empty">No agent is waiting for an answer right now.</p>'
        : cards) +
      '</section>';

    if (focusKey) {
      const target = root.querySelector('[data-key="' + focusKey.replace(/"/g, '') + '"]');
      if (target) {
        target.focus();
        if (selection && target.setSelectionRange) {
          try { target.setSelectionRange(selection[0], selection[1]); } catch {}
        }
      }
    }
  }

  handleClick(event) {
    const target = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!target) return;
    const optionKey = target.getAttribute('data-key');
    if (optionKey && target.hasAttribute('data-value')) {
      this.drafts[optionKey] = target.getAttribute('data-value');
      const area = this.shadowRoot.querySelector('textarea[data-key="' + optionKey.replace(/"/g, '') + '"]');
      if (area) area.value = this.drafts[optionKey];
      return;
    }
    const batchId = target.getAttribute('data-submit');
    if (batchId) this.submit(batchId);
  }

  async submit(batchId) {
    const batch = this.batches.find(b => b.id === batchId);
    if (!batch || this.busy[batchId] || !this.canAnswer) return;
    const answers = batch.questions.map(q => ({
      questionId: q.id,
      answer: String(this.drafts[batch.id + ':' + q.id] || '').trim(),
    }));
    if (answers.some(a => !a.answer)) {
      this.errors[batchId] = 'Please answer every question before sending.';
      this.render();
      return;
    }
    this.busy[batchId] = true;
    this.errors[batchId] = '';
    this.render();
    try {
      const response = await fetch('/api/runs/' + encodeURIComponent(batch.runId) + '/actions/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: batch.id, answers, actorId: 'ui-user' }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.message || payload.error || ('HTTP ' + response.status));
      this.batches = this.batches.filter(b => b.id !== batchId);
      for (const a of answers) delete this.drafts[batch.id + ':' + a.questionId];
      this.signature = this.canAnswer + '|' + this.batches.map(b => b.id + ':' + b.round).join(',');
      this.busy[batchId] = false;
      this.render();
      setTimeout(() => this.refresh(), 1000);
    } catch (error) {
      this.busy[batchId] = false;
      this.errors[batchId] = error && error.message ? error.message : String(error);
      this.render();
    }
  }
}

if (!customElements.get('factory-questions-panel')) {
  customElements.define('factory-questions-panel', FactoryQuestionsPanel);
}
`;

export const DEFAULT_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Software Factory</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 920px; padding: 0 1rem; color: #20242a; }
      h1 { margin-bottom: 0.25rem; } p { color: #555; }
    </style>
  </head>
  <body>
    <h1>Software Factory</h1>
    <p>Local questions inbox. Answer here; the local worker resumes the agent.</p>
    <factory-questions-panel></factory-questions-panel>
  </body>
</html>
`;

export function injectQuestionsWidget(html: string): string {
  const hasTag = html.includes("<factory-questions-panel");
  const hasScript = html.includes(QUESTIONS_WIDGET_ROUTE);
  const additions = [
    ...(hasTag ? [] : ["<factory-questions-panel></factory-questions-panel>"]),
    ...(hasScript ? [] : [`<script type="module" src="${QUESTIONS_WIDGET_ROUTE}"></script>`]),
  ].join("");
  if (!additions) return html;
  return html.includes("</body>") ? html.replace("</body>", `${additions}</body>`) : `${html}${additions}`;
}
