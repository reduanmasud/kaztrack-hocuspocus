import * as Y from 'yjs';
import { planWrite } from './content.js';
import { framesFor } from './frames.js';

const CURSOR_COLOR = '#7c3aed';

/**
 * Apply Markdown to a live document. When people have it open, they see a
 * named cursor typing the change; otherwise it is applied at once. Either way
 * write() resolves only after the content is complete and stored.
 *
 * Writes to one document run one after another. While typing, isTyping() lets
 * the server skip saves, so a half-typed document is never persisted.
 */
export function createWriter({
    server,
    editor,
    budgetMs = 8000,
    frameMs = 100,
    isWatched = (document) => document.connections.size > 0,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
    const typing = new Set();
    const queues = new Map();
    const waiting = new Map();
    const steps = Math.max(1, Math.floor(budgetMs / frameMs));
    let hurrying = false;

    function write(name, markdown, options) {
        waiting.set(name, (waiting.get(name) ?? 0) + 1);
        const run = (queues.get(name) ?? Promise.resolve()).then(() => {
            waiting.set(name, waiting.get(name) - 1);
            return perform(name, markdown, options);
        });
        // The caller gets the failure; the queue carries on.
        const tail = run.catch(() => {}).then(() => {
            if (queues.get(name) !== tail) return;
            queues.delete(name);
            waiting.delete(name);
        });
        queues.set(name, tail);
        return run;
    }

    const mustFinish = (name, document) => hurrying || waiting.get(name) > 0 || !isWatched(document);

    async function perform(name, markdown, { mode, section = null, author = null, claim = () => {} }) {
        const blocks = await editor.tryParseMarkdownToBlocks(markdown || '');
        // Runs right before opening, after any queued writes: it may refuse.
        claim();
        const connection = await server.openDirectConnection(name);
        const { document } = connection;
        typing.add(name);
        try {
            // 'document-store' is the live fragment the editor binds to.
            const ops = await planWrite(document.getXmlFragment('document-store'), blocks, editor, { mode, section });
            const words = (markdown || '').split(/\s+/).filter(Boolean).length;
            const wordsPerFrame = mustFinish(name, document) ? Infinity : Math.max(2, Math.ceil(words / steps));
            await play(name, document, framesFor(ops, wordsPerFrame), author ? `${author} (AI)` : 'AI');
        } finally {
            document.awareness.setLocalState(null);
            typing.delete(name);
            // Disconnecting is what saves.
            await connection.disconnect();
        }
    }

    async function play(name, document, frames, label) {
        // Many small blocks make many frames: run several per step to fit.
        const perStep = Math.max(1, Math.ceil(frames.length / steps));
        const deadline = Date.now() + budgetMs;

        for (let next = 0; next < frames.length; ) {
            const rush = mustFinish(name, document) || Date.now() >= deadline;
            const batch = frames.slice(next, rush ? frames.length : next + perStep);
            next += batch.length;

            let cursor = null;
            // One transaction per step, so open editors get it as one update.
            document.transact(() => {
                for (const frame of batch) cursor = frame() ?? cursor;
            });

            if (rush) return;
            if (cursor) showCursor(document, label, cursor);
            await sleep(frameMs);
        }
    }

    function showCursor(document, label, { type, index }) {
        // assoc -1: without it every end-of-text position encodes the same and
        // editors never redraw the cursor's name.
        const position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(type, index, -1));
        document.awareness.setLocalState({
            user: { name: label, color: CURSOR_COLOR },
            cursor: { anchor: position, head: position },
        });
    }

    return {
        write,
        isTyping: (name) => typing.has(name),
        /** Finish current and later writes at once (shutdown). */
        hurry: () => { hurrying = true; },
    };
}
