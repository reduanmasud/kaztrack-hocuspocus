import { issueSession, verifySession } from './session.js';
import { constantTimeEqual } from './crypto.js';
import { loginPage, dashboardPage, adminDisabledPage } from './views.js';
import { parseCookies, readBody, parseForm, sendHtml, sendJson, redirect } from './http-util.js';

const COOKIE = 'hp_session';
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 8; // up to 8 POST /login attempts per IP per window before blocking

export function createAdminRouter({ store, config }) {
  const attempts = new Map(); // ip -> { count, resetAt }

  function rateLimited(ip, now = Date.now()) {
    // Opportunistically evict expired entries to keep the map bounded.
    if (attempts.size > 1000) {
      for (const [k, v] of attempts) if (now > v.resetAt) attempts.delete(k);
    }
    const e = attempts.get(ip);
    if (!e || now > e.resetAt) { attempts.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS }); return false; }
    // Fix 4: immutable update — replace entry rather than mutate in place.
    const newCount = e.count + 1;
    attempts.set(ip, { ...e, count: newCount });
    return newCount > RATE_MAX;
  }

  // Fix 2: trust X-Forwarded-For only when the connection comes from loopback
  // (i.e. the xCloud TLS proxy), otherwise use the socket address directly.
  function clientIp(req) {
    const sock = req.socket.remoteAddress || 'unknown';
    if (sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1') {
      const fwd = req.headers['x-forwarded-for'];
      if (fwd) return String(fwd).split(',')[0].trim();
    }
    return sock;
  }

  function isAuthed(req) {
    if (!config.adminEnabled) return false;
    const token = parseCookies(req)[COOKIE];
    return verifySession(token, config.adminSecret);
  }

  function renderDashboard(res, status, justCreated) {
    sendHtml(res, status, dashboardPage({ backends: store.list(), legacy: config.legacy, justCreated }));
  }

  // Fix 1: inner route function contains the real logic; handle() wraps it so
  // any unhandled rejection (e.g. readBody abort) becomes a clean 400 instead
  // of crashing the process.
  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const ip = clientIp(req);

    if (p === '/health' || p === '/healthz') { sendJson(res, 200, { status: 'ok' }); return true; }

    if (!config.adminEnabled) {
      if (p === '/' ) { sendHtml(res, 200, adminDisabledPage()); return true; }
      return false;
    }

    if (p === '/' && req.method === 'GET') {
      if (isAuthed(req)) renderDashboard(res, 200);
      else sendHtml(res, 200, loginPage());
      return true;
    }

    if (p === '/login' && req.method === 'POST') {
      if (rateLimited(ip)) { sendHtml(res, 429, loginPage({ error: 'Too many attempts. Wait a minute.' })); return true; }
      const { secret } = parseForm(await readBody(req));
      if (secret && constantTimeEqual(secret, config.adminSecret)) {
        const cookie = `${COOKIE}=${issueSession(config.adminSecret)}; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=43200`;
        redirect(res, '/', cookie);
      } else {
        sendHtml(res, 401, loginPage({ error: 'Wrong secret.' }));
      }
      return true;
    }

    if (p === '/logout' && req.method === 'POST') {
      redirect(res, '/', `${COOKIE}=; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=0`);
      return true;
    }

    // Everything below requires auth.
    if (p.startsWith('/api/')) {
      if (!isAuthed(req)) { sendHtml(res, 401, loginPage({ error: 'Please sign in.' })); return true; }

      if (p === '/api/backends' && req.method === 'POST') {
        const { name, url: backendUrl } = parseForm(await readBody(req));
        try {
          const created = store.create({ name, url: backendUrl });
          renderDashboard(res, 200, created);
        } catch (e) {
          sendHtml(res, 400, dashboardPage({ backends: store.list(), legacy: config.legacy, error: e.message }));
        }
        return true;
      }

      const regen = p.match(/^\/api\/backends\/([^/]+)\/regenerate$/);
      if (regen && req.method === 'POST') {
        try { renderDashboard(res, 200, store.regenerate(regen[1])); }
        catch { redirect(res, '/'); }
        return true;
      }

      const del = p.match(/^\/api\/backends\/([^/]+)\/delete$/);
      if (del && req.method === 'POST') {
        try { store.remove(del[1]); } catch { /* already gone */ }
        redirect(res, '/');
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    }

    return false; // not an admin route → let Hocuspocus handle it
  }

  async function handle(req, res) {
    try {
      return await route(req, res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 400, { error: 'Bad request' });
      return true;
    }
  }

  return { handle };
}
