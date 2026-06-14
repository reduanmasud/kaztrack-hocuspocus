import { Hocuspocus } from '@hocuspocus/server';
import jwt from 'jsonwebtoken';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';

const serverEditor = ServerBlockNoteEditor.create();
const log = (...a) => console.log(`[hocuspocus ${new Date().toISOString()}]`, ...a);

function docId(name) {
  return name.split(':')[1];
}

// Try each backend's secret; the one that verifies AND matches the doc wins.
export function resolveBackend({ token, documentName, backends }) {
  for (const backend of backends) {
    try {
      const claims = jwt.verify(token, backend.jwtSecret);
      if (claims.doc == null) continue; // token must name a specific doc
      if (`doc:${claims.doc}` === documentName) {
        return { backend, claims };
      }
    } catch {
      // wrong secret for this backend — keep trying
    }
  }
  return null;
}

async function fetchWithRetry(url, options, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastError = e;
    }
    if (attempt < tries) await new Promise((r) => setTimeout(r, 250 * attempt));
  }
  throw lastError;
}

export function buildServer({ store, config, adminRouter }) {
  // Resolve the live backend set: dynamic (from store) + optional legacy.
  function backends() {
    const dynamic = config.adminEnabled ? store.all() : [];
    return config.legacy ? [...dynamic, config.legacy] : dynamic;
  }

  const docBackend = new Map(); // documentName -> backend (for stores)

  const server = new Hocuspocus({
    port: config.port,
    debounce: config.storeDebounce,
    // We install our own SIGTERM/SIGINT handlers (server.js) that flush before
    // exit; disable Hocuspocus's built-in ones so they don't race/pre-empt us.
    stopOnSignals: false,

    // Route plain-HTTP requests to the admin router; let WS upgrades fall through.
    // Throw a falsy value in all cases to prevent Hocuspocus from appending its
    // own default "200 OK" response after our hook runs (see Hocuspocus
    // requestHandler: `catch(error) { if (error) throw error; }` — falsy is swallowed).
    async onRequest({ request, response }) {
      const handled = await adminRouter.handle(request, response);
      if (!handled && !response.headersSent) {
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('Not found');
      }
      // Throw a falsy value to prevent Hocuspocus from appending its own
      // default "200 OK" response after our hook runs.
      // Hocuspocus requestHandler: `catch(error) { if (error) throw error; }`
      // — falsy errors are swallowed, truthy ones crash the process.
      // eslint-disable-next-line no-throw-literal
      throw null;
    },

    async onAuthenticate({ token, documentName, connection }) {
      const resolved = resolveBackend({ token, documentName, backends: backends() });
      if (!resolved) throw new Error('Invalid token');
      if (resolved.claims.perm === 'view') connection.readOnly = true;
      const existing = docBackend.get(documentName);
      if (existing && existing.id !== resolved.backend.id) {
        log(`WARN: ${documentName} already mapped to backend ${existing.id}; now resolving to ${resolved.backend.id}`);
      }
      docBackend.set(documentName, resolved.backend);
      return { userId: resolved.claims.sub, permission: resolved.claims.perm, backendId: resolved.backend.id };
    },

    async onLoadDocument({ documentName, document }) {
      const backend = docBackend.get(documentName);
      if (!backend) throw new Error('No backend for document');
      const res = await fetchWithRetry(
        `${backend.url}/internal/docs/${docId(documentName)}/state`,
        { headers: { Authorization: `Bearer ${backend.webhookSecret}`, Accept: 'application/json' } },
      );
      const { ydoc_blob } = await res.json();
      if (ydoc_blob) Y.applyUpdate(document, new Uint8Array(Buffer.from(ydoc_blob, 'base64')));
      return document;
    },

    async onStoreDocument({ documentName, document }) {
      const backend = docBackend.get(documentName);
      if (!backend) throw new Error('No backend for document');

      const ydoc_blob = Buffer.from(Y.encodeStateAsUpdate(document)).toString('base64');
      let blocknote_json = null;
      let text_excerpt = null;
      try {
        const blocks = await serverEditor.yXmlFragmentToBlocks(document.getXmlFragment('document-store'));
        blocknote_json = blocks;
        text_excerpt = (await serverEditor.blocksToMarkdownLossy(blocks)).slice(0, 5000);
      } catch {
        // projection is best-effort
      }

      await fetchWithRetry(`${backend.url}/internal/docs/${docId(documentName)}/state`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${backend.webhookSecret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ydoc_blob, blocknote_json, text_excerpt }),
      });
    },

    async onDisconnect({ documentName, clientsCount }) {
      if (clientsCount === 0) docBackend.delete(documentName);
    },
  });

  return { server, log };
}
