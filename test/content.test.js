import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { applyContent, SectionNotFoundError } from '../src/content.js';

const editor = ServerBlockNoteEditor.create();

async function setup(markdown) {
    const fragment = new Y.Doc().getXmlFragment('document-store');
    editor.blocksToYXmlFragment(await editor.tryParseMarkdownToBlocks(markdown), fragment);
    return fragment;
}

async function apply(fragment, markdown, options) {
    await applyContent(fragment, await editor.tryParseMarkdownToBlocks(markdown), editor, options);
}

async function lines(fragment) {
    const md = await editor.blocksToMarkdownLossy(editor.yXmlFragmentToBlocks(fragment));
    return md.split('\n').map((l) => l.trim()).filter(Boolean);
}

const BASE = '# Plan\n\n## Alice\n\nalice goal\n\n## Bob\n\nbob goal\n';

test('replace without section rewrites the whole document', async () => {
    const f = await setup(BASE);
    await apply(f, 'fresh', { mode: 'replace' });
    assert.deepEqual(await lines(f), ['fresh']);
});

test('append adds to the end and keeps everything else', async () => {
    const f = await setup(BASE);
    await apply(f, '## Carol\n\ncarol goal', { mode: 'append' });
    assert.deepEqual(await lines(f), ['# Plan', '## Alice', 'alice goal', '## Bob', 'bob goal', '## Carol', 'carol goal']);
});

test('prepend adds to the top', async () => {
    const f = await setup(BASE);
    await apply(f, 'note', { mode: 'prepend' });
    assert.equal((await lines(f))[0], 'note');
});

test('append into a section lands before the next same-level heading', async () => {
    const f = await setup(BASE);
    await apply(f, 'alice update', { mode: 'append', section: 'alice' });
    assert.deepEqual(await lines(f), ['# Plan', '## Alice', 'alice goal', 'alice update', '## Bob', 'bob goal']);
});

test('replace within a section keeps the heading and other sections', async () => {
    const f = await setup(BASE);
    await apply(f, 'new alice', { mode: 'replace', section: 'Alice' });
    assert.deepEqual(await lines(f), ['# Plan', '## Alice', 'new alice', '## Bob', 'bob goal']);
});

test('unknown section throws and changes nothing', async () => {
    const f = await setup(BASE);
    await assert.rejects(apply(f, 'x', { mode: 'append', section: 'Nobody' }), SectionNotFoundError);
    assert.deepEqual(await lines(f), ['# Plan', '## Alice', 'alice goal', '## Bob', 'bob goal']);
});

// An open editor that sees the document between the delete and the insert
// writes its own empty root, which leaves two roots and blanks the page.
for (const options of [
    { mode: 'replace' },
    { mode: 'replace', section: 'Alice' },
    { mode: 'append', section: 'Alice' },
    { mode: 'prepend' },
]) {
    const name = `${options.mode}${options.section ? ' in a section' : ''}`;
    test(`${name} reaches open editors as one update`, async () => {
        const f = await setup(BASE);
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(f.doc));
        const rootsSeen = [];
        f.doc.on('update', (update) => {
            Y.applyUpdate(peer, update);
            rootsSeen.push(peer.getXmlFragment('document-store').length);
        });

        await apply(f, 'fresh', options);

        assert.deepEqual(rootsSeen, [1]);
    });
}

test('a section append keeps a concurrent edit made on another replica', async () => {
    const doc = new Y.Doc();
    const f = doc.getXmlFragment('document-store');
    editor.blocksToYXmlFragment(await editor.tryParseMarkdownToBlocks(BASE), f);

    // A peer (a browser editor) starts from the same state.
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));

    // The peer adds a line at the end of the page while the server appends
    // to Alice's section, before either sees the other's change.
    const scratch = new Y.Doc().getXmlFragment('s');
    editor.blocksToYXmlFragment(await editor.tryParseMarkdownToBlocks('bob extra'), scratch);
    const peerGroup = peer.getXmlFragment('document-store').get(0);
    peerGroup.insert(peerGroup.length, scratch.get(0).toArray().map((n) => n.clone()));

    await apply(f, 'alice update', { mode: 'append', section: 'Alice' });

    // Merge both ways: both replicas must converge on both edits.
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    for (const frag of [f, peer.getXmlFragment('document-store')]) {
        const out = await lines(frag);
        assert.ok(out.includes('alice update'), 'server append kept');
        assert.ok(out.includes('bob extra'), 'peer edit kept');
    }
});
