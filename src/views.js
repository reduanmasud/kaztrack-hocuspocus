const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 820px; margin: 6vh auto; padding: 0 20px; }
  h1 { font-size: 22px; } h2 { font-size: 17px; }
  .card { border: 1px solid #8884; border-radius: 12px; padding: 20px; margin: 16px 0; }
  input, button { font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid #8886; }
  button { cursor: pointer; background: #2563eb; color: #fff; border: none; }
  button.danger { background: #dc2626; } button.ghost { background: #8883; color: inherit; }
  label { display: block; margin: 10px 0 4px; font-weight: 600; }
  input[type=text], input[type=url], input[type=password] { width: 100%; }
  table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: 8px; border-bottom: 1px solid #8883; }
  code { background: #8882; padding: 2px 6px; border-radius: 6px; word-break: break-all; }
  .secret { background: #f59e0b22; border: 1px solid #f59e0b88; padding: 14px; border-radius: 10px; margin: 12px 0; }
  .muted { opacity: .7; font-size: 13px; }
`;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export function loginPage({ error } = {}) {
  return page('Sign in · Hocuspocus', `
    <h1>Hocuspocus admin</h1>
    <p class="muted">Real-time collaboration server. Sign in to manage backends.</p>
    <div class="card">
      ${error ? `<p style="color:#dc2626">${escapeHtml(error)}</p>` : ''}
      <form method="post" action="/login">
        <label for="secret">Admin secret</label>
        <input id="secret" name="secret" type="password" autofocus required>
        <p><button type="submit">Sign in</button></p>
      </form>
    </div>`);
}

export function adminDisabledPage() {
  return page('Admin disabled · Hocuspocus', `
    <h1>Admin disabled</h1>
    <div class="card"><p>Set <code>ADMIN_SECRET</code> in the environment to enable
    the admin UI. The server is still serving real-time documents.</p></div>`);
}

export function dashboardPage({ backends, legacy, justCreated } = {}) {
  const rows = backends.map((b) => `
    <tr>
      <td>${escapeHtml(b.name)}<br><span class="muted">${escapeHtml(b.url)}</span></td>
      <td style="white-space:nowrap">
        <form method="post" action="/api/backends/${b.id}/regenerate" style="display:inline">
          <button class="ghost" type="submit">Regenerate secrets</button></form>
        <form method="post" action="/api/backends/${b.id}/delete" style="display:inline"
              data-name="${escapeHtml(b.name)}"
              onsubmit="return confirm('Delete ' + this.dataset.name + '?')">
          <button class="danger" type="submit">Delete</button></form>
      </td>
    </tr>`).join('');

  const legacyRow = legacy
    ? `<tr><td>${escapeHtml(legacy.name)}<br><span class="muted">${escapeHtml(legacy.url)}</span></td>
         <td class="muted">from .env · read-only</td></tr>`
    : '';

  const createdBlock = justCreated
    ? `<div class="secret">
         <strong>Copy these now — shown only once.</strong>
         <p>Backend: <code>${escapeHtml(justCreated.name)}</code> → <code>${escapeHtml(justCreated.url)}</code></p>
         <p>JWT_SECRET<br><code>${justCreated.jwtSecret}</code></p>
         <p>WEBHOOK_SECRET<br><code>${justCreated.webhookSecret}</code></p>
         <p class="muted">Paste these into that app's config.</p>
       </div>`
    : '';

  return page('Backends · Hocuspocus', `
    <h1>Backends</h1>
    <form method="post" action="/logout" style="float:right"><button class="ghost">Sign out</button></form>
    ${createdBlock}
    <div class="card">
      <h2>Registered backends</h2>
      <table><tbody>${legacyRow}${rows || (legacyRow ? '' : '<tr><td class="muted">None yet.</td><td></td></tr>')}</tbody></table>
    </div>
    <div class="card">
      <h2>Add a backend</h2>
      <form method="post" action="/api/backends">
        <label for="name">Name</label>
        <input id="name" name="name" type="text" placeholder="My app" required>
        <label for="url">Internal URL</label>
        <input id="url" name="url" type="url" placeholder="https://app.example.com" required>
        <p><button type="submit">Create &amp; generate secrets</button></p>
      </form>
    </div>`);
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
