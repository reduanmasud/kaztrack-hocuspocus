import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { planWrite, applyContent } from '../src/content.js';
import { framesFor } from '../src/frames.js';

const editor = ServerBlockNoteEditor.create();
const parse = (md) => editor.tryParseMarkdownToBlocks(md);
const BASE = '## Alice\n\nkeep me\n\nFinish the login tests today\n\n## Bob\n\nbob goal\n';

async function setup(md = BASE) {
    const f = new Y.Doc().getXmlFragment('document-store');
    editor.blocksToYXmlFragment(await parse(md), f);
    return f;
}
const markdown = (f) => editor.blocksToMarkdownLossy(editor.yXmlFragmentToBlocks(f));
const ids = (f) => editor.yXmlFragmentToBlocks(f).map((b) => b.id);

async function type(f, md, options, afterFrame = () => {}) {
    const frames = framesFor(await planWrite(f, await parse(md), editor, options), 1);
    for (const [i, frame] of frames.entries()) {
        f.doc.transact(() => frame());
        afterFrame(i);
    }
}

function assertNoEmptyElements(node) {
    if (!(node instanceof Y.XmlElement)) return;
    if (['blockGroup', 'blockContainer'].includes(node.nodeName)) assert.ok(node.length > 0, `empty ${node.nodeName}`);
    node.toArray().forEach(assertNoEmptyElements);
}

test('replacing a section keeps the ids of unchanged and edited blocks', async () => {
    const f = await setup();
    const before = ids(f);
    await type(f, 'keep me\n\nFinish the signup tests today', { mode: 'replace', section: 'Alice' });
    assert.deepEqual(ids(f), before);
    assert.match(await markdown(f), /Finish the signup tests today/);
});

test('no frame leaves the section blank or the document invalid', async () => {
    const f = await setup();
    await type(f, '- one new thing\n    - nested\n\nsecond new thing', { mode: 'replace', section: 'Alice' }, () => {
        assertNoEmptyElements(f.get(0));
        const blocks = editor.yXmlFragmentToBlocks(f);
        const bob = blocks.findIndex((b) => b.content?.[0]?.text === 'Bob');
        assert.ok(bob > 1, 'something sits between Alice and Bob');
    });
});

for (const md of ['a **bold** 😀 [link](https://x.test) and `code` end', 'আজকের **কাজ** শেষ হয়েছে', '| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1\n```']) {
    test(`typed result equals the instant result: ${md.slice(0, 20)}`, async () => {
        const [typed, instant] = [await setup(), await setup()];
        await type(typed, md, { mode: 'append', section: 'Alice' });
        await applyContent(instant, await parse(md), editor, { mode: 'append', section: 'Alice' });
        assert.equal(await markdown(typed), await markdown(instant));
        assert.doesNotMatch(await markdown(typed), /�/);
    });
}

test('a person typing elsewhere in the same paragraph is kept', async () => {
    const f = await setup();
    const paragraph = f.get(0).get(2).get(0).get(0);
    await type(f, 'keep me\n\nFinish the signup and checkout tests today', { mode: 'replace', section: 'Alice' }, (i) => {
        if (i === 0) paragraph.insert(paragraph.length, ' HUMAN', {});
    });
    assert.match(await markdown(f), /Finish the signup and checkout tests today HUMAN/);
});

test('deleting the block being typed skips it and carries on', async () => {
    const f = await setup();
    await type(f, 'doomed words here\n\nsurvivor', { mode: 'append', section: 'Bob' }, (i) => {
        if (i === 1) f.get(0).delete(f.get(0).length - 1, 1);
    });
    assert.match(await markdown(f), /survivor/);
    assert.doesNotMatch(await markdown(f), /doomed/);
});

test('an empty section and an empty document can both be written', async () => {
    const section = await setup('## Alice\n\n## Bob\n');
    await type(section, 'first line', { mode: 'replace', section: 'Alice' });
    assert.match(await markdown(section), /Alice[\s\S]*first line[\s\S]*Bob/);

    const blank = new Y.Doc().getXmlFragment('document-store');
    await type(blank, 'hello', { mode: 'append' });
    assert.match(await markdown(blank), /hello/);
});

for (const [from, to] of [
    ['a\n\nb\n\nc\n\nd\n\ne', 'x\n\nb\n\ny\n\nz\n\ne'],
    ['a\n\nb\n\nc', '### new head\n\n- new item\n\na\n\n1. last'],
    ['a\n\nb\n\nc\n\nd', 'd\n\na'],
    ['- a\n\n### b\n\nc', '### c2\n\n- a2\n\n1. n1\n\n2. n2'],
]) {
    test(`replace keeps block order: ${JSON.stringify(from)} -> ${JSON.stringify(to)}`, async () => {
        const doc = `## S\n\n${from}\n\n## T\n\ntail\n`;
        const expected = await markdown(await setup(`## S\n\n${to}\n\n## T\n\ntail\n`));
        const [typed, instant] = [await setup(doc), await setup(doc)];
        await type(typed, to, { mode: 'replace', section: 'S' }, () => assertNoEmptyElements(typed.get(0)));
        await applyContent(instant, await parse(to), editor, { mode: 'replace', section: 'S' });
        assert.equal(await markdown(typed), expected);
        assert.equal(await markdown(instant), expected);
    });
}
