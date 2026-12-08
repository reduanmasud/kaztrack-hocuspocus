import { Hocuspocus } from '@hocuspocus/server';
import jwt from 'jsonwebtoken';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { constantTimeEqual } from './crypto.js';
import { readBody } from './http-util.js';
import { MODES, SectionNotFoundError } from './content.js';
import { createWriter } from './writer.js';

const serverEditor = ServerBlockNoteEditor.create();
const log = (...a) => console.log(`[hocuspocus ${new Date().toISOString()}]`, ...a);

class DocumentInUseError extends Error {}
class SaveFailedError extends Error {}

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

// Resolve the backend a content-injection request belongs to by matching its
// bearer secret against each backend's webhookSecret (constant-time). An
// empty/absent secret never matches — constantTimeEqual('', '') is true, but a
// caller with no secret must not authenticate against any backend.
export function resolveBackendByWebhookSecret(secret, backends) {
  if (!secret) return null;
  for (const backend of backends) {
    if (constantTimeEqual(secret, backend.webhookSecret)) return backend;
  }
  return null;
}

async function fetchWithRetry(url, options, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      lastError = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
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

  // documentName -> the backend whose document is in memory (or loading) under
  // that name. Names are only `doc:{id}`, so two backends can share one: the
  // first holds it until the document leaves memory.
  const docBackend = new Map();

  function claim(documentName, backend) {
    const owner = docBackend.get(documentName);
    if (owner && owner.url !== backend.url) {
      throw new DocumentInUseError('A document with this id is open for another backend. Try again later.');
    }
    docBackend.set(documentName, backend);
  }

  // Documents whose last save failed. Each is kept in memory, by counting it as
  // connected, and saved again until the app takes it.
  const unsaved = new Map(); // document -> { payload, timer }

  function holdUnsaved(payload) {
    const { document } = payload;
    if (!unsaved.has(document)) document.addDirectConnection();
    clearTimeout(unsaved.get(document)?.timer);
    const timer = setTimeout(() => saveNow(payload), config.saveRetryMs ?? 5000);
    unsaved.set(document, { payload, timer });
  }

  function release(document) {
    if (!unsaved.has(document)) return;
    clearTimeout(unsaved.get(document).timer);
    unsaved.delete(document);
    document.removeDirectConnection();
  }

  // Failures are logged by Hocuspocus and scheduled again by onStoreDocument.
  function saveNow(payload) {
    return Promise.resolve(server.storeDocumentHooks(payload.document, payload, true)).catch(() => {});
  }

  const server = new Hocuspocus({
    port: config.port,
    // 0 would save inline, where a failure has nobody to catch it (see below).
    debounce: Math.max(1, config.storeDebounce),
    // We install our own SIGTERM/SIGINT handlers (server.js) that flush before
    // exit; disable Hocuspocus's built-in ones so they don't race/pre-empt us.
    stopOnSignals: false,

    // Route plain-HTTP requests to the admin router; let WS upgrades fall through.
    // Throw a falsy value in all cases to prevent Hocuspocus from appending its
    // own default "200 OK" response after our hook runs (see Hocuspocus
    // requestHandler: `catch(error) { if (error) throw error; }` — falsy is swallowed).
    async onRequest({ request, response }) {
      // Content injection (Laravel -> sidecar): POST /documents/{id}/content.
      // Handled here, before the admin router, because it needs the live
      // Hocuspocus instance (openDirectConnection) and the backend set.
      const contentMatch = (request.url || '').match(/^\/documents\/(\d+)\/content$/);
      if (request.method === 'POST' && contentMatch) {
        await handleContentInjection(request, response, contentMatch[1]);
        // eslint-disable-next-line no-throw-literal
        throw null;
      }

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
      try {
        claim(documentName, resolved.backend);
      } catch (e) {
        log(`WARN: refused ${documentName} for backend ${resolved.backend.id}: another backend has it open`);
        throw e;
      }
      return { userId: resolved.claims.sub, permission: resolved.claims.perm, backendId: resolved.backend.id };
    },

    async onLoadDocument({ documentName, document }) {
      const backend = docBackend.get(documentName);
      if (!backend) throw new Error('No backend for document');
      try {
        const res = await fetchWithRetry(
          `${backend.url}/internal/docs/${docId(documentName)}/state`,
          { headers: { Authorization: `Bearer ${backend.webhookSecret}`, Accept: 'application/json' } },
        );
        const { ydoc_blob } = await res.json();
        if (ydoc_blob) Y.applyUpdate(document, new Uint8Array(Buffer.from(ydoc_blob, 'base64')));
      } catch (e) {
        docBackend.delete(documentName);
        throw e;
      }
      // Yjs emits this at the moment the document leaves memory. The last save
      // runs before that, after the last person has disconnected.
      document.once('destroy', () => docBackend.delete(documentName));
      return document;
    },

    async onStoreDocument(payload) {
      const { documentName, document } = payload;
      // A person's edit during an AI write would save a half-typed document.
      // The writer saves the finished one when it disconnects.
      if (writer.isTyping(documentName)) return;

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

      try {
        await fetchWithRetry(`${backend.url}/internal/docs/${docId(documentName)}/state`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${backend.webhookSecret}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ ydoc_blob, blocknote_json, text_excerpt }),
        });
      } catch (e) {
        // A refusal (the document is gone, say) will not change by retrying.
        if (e.status >= 400 && e.status < 500 && e.status !== 429) {
          release(document);
          throw e;
        }
        holdUnsaved(payload);
        throw new SaveFailedError(`Save failed: ${e.message}`);
      }
      release(document);
    },

  });

  // Nothing awaits a save run by Hocuspocus's timer, so one failed save would
  // crash the process and every unsaved document with it. Hocuspocus has already
  // logged the error by then. Immediate saves (wait 0) still report to callers.
  const { debounce } = server.debouncer;
  server.debouncer.debounce = (id, save, wait, maxWait) => (
    debounce(id, wait === 0 ? save : () => save().catch(() => {}), wait, maxWait)
  );

  const writer = createWriter({ server, editor: serverEditor });

  async function handleContentInjection(request, response, documentId) {
    const send = (status, payload) => {
      if (!response.headersSent) {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(payload));
      }
    };
    try {
      const auth = request.headers.authorization || '';
      const secret = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const backend = resolveBackendByWebhookSecret(secret, backends());
      if (!backend) {
        send(401, { ok: false, error: 'Unauthorized' });
        return;
      }

      const { markdown, mode = 'replace', section = null, author = null } = JSON.parse(
        (await readBody(request, 2_000_000)) || '{}',
      );
      if (!MODES.includes(mode)) {
        send(422, { ok: false, error: `Unknown mode "${mode}".` });
        return;
      }
      const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null);
      const documentName = `doc:${documentId}`;
      await writer.write(documentName, typeof markdown === 'string' ? markdown : '', {
        mode,
        section: text(section),
        // Shown to everyone watching, so keep it short.
        author: text(author) && Array.from(author.trim()).slice(0, 80).join(''),
        // A direct connection skips onAuthenticate, so claim the name here.
        claim: () => claim(documentName, backend),
      });
      send(200, { ok: true });
    } catch (e) {
      if (e && e.message === 'Body too large') {
        send(400, { ok: false, error: 'Payload too large' });
        return;
      }
      // 422 is the status whose message KazTrack passes on to the caller.
      if (e instanceof SectionNotFoundError || e instanceof DocumentInUseError) {
        send(422, { ok: false, error: e.message });
        return;
      }
      if (e instanceof SaveFailedError) {
        send(422, {
          ok: false,
          error: 'The change was made but is not saved yet; saving is being retried. Do not send it again.',
        });
        return;
      }
      send(500, { ok: false, error: String(e?.message || e) });
    }
  }

  // Finish writes in progress, save what is held, and give up after timeoutMs:
  // a document the app will not take must not stop the process from exiting.
  async function close(timeoutMs = 4000) {
    writer.hurry();
    for (const { payload } of unsaved.values()) saveNow(payload);
    let timer;
    const gaveUp = new Promise((resolve) => {
      timer = setTimeout(() => {
        log(`WARN: exiting with ${server.documents.size} document(s) not saved`);
        resolve();
      }, timeoutMs);
    });
    await Promise.race([server.destroy(), gaveUp]);
    clearTimeout(timer);
    for (const { timer: retry } of unsaved.values()) clearTimeout(retry);
  }

  return { server, log, writer, close };
}
