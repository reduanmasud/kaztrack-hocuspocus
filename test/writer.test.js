import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Hocuspocus } from '@hocuspocus/server';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { createWriter } from '../src/writer.js';
import { SectionNotFoundError } from '../src/content.js';

const editor = ServerBlockNoteEditor.create();

// Open documents hold timers that would keep the test process alive.
const opened = [];
after(() => opened.forEach((document) => document.destroy()));

async function harness(options = {}, { failStore = false } = {}) {
    const stored = [];
    const cursors = [];
    let sleeps = 0;
    let writer;
    const server = new Hocuspocus({
        quiet: true,
        async onLoadDocument({ document }) {
            editor.blocksToYXmlFragment(await editor.tryParseMarkdownToBlocks('## Alice\n\nstart\n'), document.getXmlFragment('document-store'));
        },
        async onStoreDocument({ documentName, document }) {
            if (writer.isTyping(documentName)) return;
            if (failStore) throw new Error('Store failed: 500');
            stored.push(await editor.blocksToMarkdownLossy(editor.yXmlFragmentToBlocks(document.getXmlFragment('document-store'))));
        },
    });
    writer = createWriter({
        server, editor, isWatched: () => true,
        sleep: async () => {
            sleeps++;
            const state = server.documents.get('doc:1')?.awareness.getLocalState();
            if (state) cursors.push(state);
        },
        ...options,
    });
    // Holds the document in memory so it can be inspected after a write.
    const held = await server.openDirectConnection('doc:1');
    opened.push(held.document);
    return { writer, server, stored, cursors, held, sleeps: () => sleeps };
}

const append = (writer, text, extra = {}) => writer.write('doc:1', text, { mode: 'append', author: 'Sam', ...extra });

test('a watched write shows a named cursor, then clears it and saves only the full text', async () => {
    const h = await harness();
    await append(h.writer, 'one two three four five six');
    assert.equal(h.cursors[0].user.name, 'Sam (AI)');
    assert.ok(new Set(h.cursors.map((c) => JSON.stringify(c.cursor))).size > 1, 'cursor moves');
    assert.equal(h.held.document.awareness.getLocalState(), null);
    assert.ok(h.stored.length > 0 && h.stored.every((md) => md.includes('five six')));
});

test('nobody watching: no pauses', async () => {
    const h = await harness({ isWatched: () => false });
    await append(h.writer, 'one two three four five six');
    assert.equal(h.sleeps(), 0);
});

test('a huge write respects the budget', async () => {
    const h = await harness({ budgetMs: 200, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), frameMs: 20 });
    const started = Date.now();
    await append(h.writer, Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n\n'));
    assert.ok(Date.now() - started < 3000);
    assert.match(h.stored.at(-1), /line 299/);
});

test('two writes to one document land in order', async () => {
    const h = await harness();
    await Promise.all([append(h.writer, 'FIRST write words'), append(h.writer, 'SECOND write words')]);
    assert.match(h.stored.at(-1), /FIRST write words[\s\S]*SECOND write words/);
});

test('a missing section is reported and does not block the next write', async () => {
    const h = await harness();
    await assert.rejects(append(h.writer, 'x', { section: 'Nobody' }), SectionNotFoundError);
    await append(h.writer, 'after');
    assert.match(h.stored.at(-1), /after/);
});

test('a failed save is reported and the cursor is cleared', async () => {
    const h = await harness({}, { failStore: true });
    await assert.rejects(append(h.writer, 'one two three'), /Store failed/);
    assert.equal(h.held.document.awareness.getLocalState(), null);
    assert.equal(h.writer.isTyping('doc:1'), false);
});

test('hurry() finishes a write that is being typed', async () => {
    let sleeps = 0;
    const h = await harness({ sleep: async () => { sleeps++; h.writer.hurry(); } });
    await append(h.writer, 'one two three four five six seven eight');
    assert.equal(sleeps, 1);
    assert.match(h.stored.at(-1), /seven eight/);
});

test('many short blocks are typed over the whole budget, not dumped at the end', async () => {
    const h = await harness({ budgetMs: 1000, frameMs: 100 });
    await append(h.writer, Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n\n'));
    assert.ok(h.sleeps() <= 10, `${h.sleeps()} steps`);
});
