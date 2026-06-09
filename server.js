import { Hocuspocus } from '@hocuspocus/server';
import jwt from 'jsonwebtoken';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';

/*
 * KazTrack real-time docs server.
 *
 * ONE deployment serves EVERY project/team in your KazTrack app — it routes by
 * document id and trusts a per-document JWT minted by Laravel, so there is
 * nothing project-specific to configure here. (To serve several *separate*
 * KazTrack backends from one host, run one instance per backend.)
 *
 * Flow:
 *   browser ──wss──> here ──(JWT verify)──> load/save doc state from Laravel
 *                                            /internal/docs/{id}/state  (webhook secret)
 */

// xCloud (and most Node hosts) inject PORT — honour it.
const PORT = Number(process.env.PORT || 1234);
const JWT_SECRET = process.env.JWT_SECRET;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const LARAVEL_INTERNAL_URL = (process.env.LARAVEL_INTERNAL_URL || '').replace(/\/+$/, '');
// How long edits settle before a save is written back to Laravel (ms).
const STORE_DEBOUNCE = Number(process.env.STORE_DEBOUNCE_MS || 2000);

// ----- fail fast on misconfiguration -----
const missing = [];
if (!JWT_SECRET) missing.push('JWT_SECRET');
if (!WEBHOOK_SECRET) missing.push('WEBHOOK_SECRET');
if (!LARAVEL_INTERNAL_URL) missing.push('LARAVEL_INTERNAL_URL');
if (missing.length) {
    console.error(`[hocuspocus] Missing required env: ${missing.join(', ')}`);
    process.exit(1);
}
if (Buffer.byteLength(JWT_SECRET, 'utf8') < 32) {
    console.error('[hocuspocus] JWT_SECRET must be at least 32 bytes (it must match KazTrack).');
    process.exit(1);
}

const serverEditor = ServerBlockNoteEditor.create();

// documentName is "doc:<id>"
function docId(name) {
    return name.split(':')[1];
}

const server = new Hocuspocus({
    port: PORT,
    debounce: STORE_DEBOUNCE,

    // Verify the Laravel-signed JWT and enforce view/edit at the protocol level.
    async onAuthenticate({ token, documentName, connection }) {
        let claims;
        try {
            claims = jwt.verify(token, JWT_SECRET);
        } catch {
            throw new Error('Invalid token');
        }
        if (`doc:${claims.doc}` !== documentName) {
            throw new Error('Token does not match document');
        }
        if (claims.perm === 'view') {
            connection.readOnly = true; // viewers can't write to the CRDT
        }
        return { userId: claims.sub, permission: claims.perm };
    },

    // Load the persisted Yjs state from KazTrack.
    async onLoadDocument({ documentName, document }) {
        const res = await fetch(`${LARAVEL_INTERNAL_URL}/internal/docs/${docId(documentName)}/state`, {
            headers: { Authorization: `Bearer ${WEBHOOK_SECRET}`, Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`Load failed: ${res.status}`);
        const { ydoc_blob } = await res.json();
        if (ydoc_blob) {
            Y.applyUpdate(document, new Uint8Array(Buffer.from(ydoc_blob, 'base64')));
        }
        return document;
    },

    // Persist the Yjs state (+ a block/text projection) back to KazTrack.
    async onStoreDocument({ documentName, document }) {
        const ydoc_blob = Buffer.from(Y.encodeStateAsUpdate(document)).toString('base64');

        let blocknote_json = null;
        let text_excerpt = null;
        try {
            // 'document-store' MUST match the fragment the KazTrack editor binds.
            const blocks = await serverEditor.yXmlFragmentToBlocks(
                document.getXmlFragment('document-store'),
            );
            blocknote_json = blocks;
            text_excerpt = (await serverEditor.blocksToMarkdownLossy(blocks)).slice(0, 5000);
        } catch {
            // Projection is best-effort; never block persistence of the blob.
        }

        const res = await fetch(`${LARAVEL_INTERNAL_URL}/internal/docs/${docId(documentName)}/state`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${WEBHOOK_SECRET}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify({ ydoc_blob, blocknote_json, text_excerpt }),
        });
        if (!res.ok) throw new Error(`Store failed: ${res.status}`);
    },
});

// Flush all open documents before exit so a deploy/restart can't drop edits.
let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[hocuspocus] ${signal} — flushing open documents…`);
    try {
        await server.destroy();
    } catch (e) {
        console.error('[hocuspocus] shutdown error', e);
    }
    process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen();
console.log(`[hocuspocus] listening on :${PORT} → ${LARAVEL_INTERNAL_URL}`);
