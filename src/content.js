import * as Y from 'yjs';
import { framesFor } from './frames.js';

export const MODES = ['replace', 'append', 'prepend'];

export class SectionNotFoundError extends Error {}

/** Plain text of a BlockNote block's inline content. */
function blockText(block) {
    const content = Array.isArray(block?.content) ? block.content : [];
    return content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim()
        .toLowerCase();
}

/**
 * Locate a heading's section among the fragment's top-level blocks.
 * Returns [start, end): `start` is the heading's index, `end` the index of the
 * next heading of the same or higher rank (or the block count).
 */
export function findSection(blocks, heading) {
    const wanted = String(heading).trim().toLowerCase();
    const start = blocks.findIndex((b) => b.type === 'heading' && blockText(b) === wanted);
    if (start === -1) {
        throw new SectionNotFoundError(`Section "${heading}" not found.`);
    }
    const level = blocks[start].props?.level ?? 1;
    let end = blocks.length;
    for (let i = start + 1; i < blocks.length; i++) {
        if (blocks[i].type === 'heading' && (blocks[i].props?.level ?? 1) <= level) {
            end = i;
            break;
        }
    }
    return [start, end];
}

/** Block types whose text can be rewritten in place. */
const EDITABLE = ['paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'quote', 'codeBlock'];

/**
 * Apply Markdown-derived blocks to a live fragment in place, instantly.
 *
 * The whole change is one Yjs transaction, so open editors receive it as one
 * update. Sent separately, an editor sees the document between the delete and
 * the insert, writes its own empty root there, and the page goes blank.
 */
export async function applyContent(fragment, blocks, editor, options = {}) {
    const frames = framesFor(await planWrite(fragment, blocks, editor, options));
    fragment.doc.transact(() => frames.forEach((frame) => frame()));
}

/**
 * Work out the smallest set of changes that applies `blocks` to the fragment.
 * Nothing is changed here; framesFor() turns the result into writes.
 *
 * Only the targeted range is touched, so concurrent edits elsewhere in the
 * document survive. Without `section` the whole document is the target.
 * With `section` (a heading's text) the target is the content under that
 * heading (the heading itself is always kept). `replace` leaves blocks that
 * already read the same alone, so their ids and comments stay.
 *
 * People can edit while the write runs, so ops hold node references and
 * relative positions, never indexes.
 */
export async function planWrite(fragment, blocks, editor, { mode = 'replace', section = null } = {}) {
    if (!MODES.includes(mode)) {
        throw new Error(`Unknown mode "${mode}".`);
    }

    const safeBlocks = blocks.length > 0 ? blocks : [{ type: 'paragraph' }];

    // BlockNote keeps every top-level block inside a single `blockGroup`
    // element. An empty document has none yet, and a replace of the whole body
    // also clears a stray second root: both need a full write.
    const group = fragment.length > 0 ? fragment.get(0) : null;
    const strayRoots = mode === 'replace' && !section && fragment.length > 1;
    if (!group || group.nodeName !== 'blockGroup' || strayRoots) {
        if (section) {
            throw new SectionNotFoundError(`Section "${section}" not found.`);
        }
        return [{ type: 'reset', fragment, blocks: safeBlocks, editor }];
    }

    // New nodes are built in a scratch doc and cloned into the live group
    // later (integrated nodes cannot be moved).
    const scratch = new Y.Doc().getXmlFragment('scratch');
    editor.blocksToYXmlFragment(safeBlocks, scratch);
    const nodes = scratch.get(0).toArray();

    // Read the blocks and their elements together, before any await.
    const current = editor.yXmlFragmentToBlocks(fragment);
    const elements = group.toArray();

    let from = 0;
    let to = elements.length;
    if (section) {
        const [start, end] = findSection(current, section);
        from = start + 1;
        to = end;
    }

    if (mode !== 'replace') {
        const at = mode === 'append' ? to : from;
        return [splice(group, [], nodes, elements[at - 1] ?? null, elements[at] ?? null)];
    }

    const key = async (block) => (await editor.blocksToMarkdownLossy([block])).trim();
    const oldKeys = await Promise.all(current.slice(from, to).map(key));
    const newKeys = await Promise.all(editor.yXmlFragmentToBlocks(scratch).map(key));

    return replaceOps(group, elements, from, to, nodes, matchBlocks(oldKeys, newKeys));
}

function splice(group, remove, insert, after, before) {
    return { type: 'splice', group, remove, insert, after, before };
}

/** Longest common subsequence of two key lists, as [oldIndex, newIndex] pairs. */
function matchBlocks(a, b) {
    const length = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            length[i][j] = a[i] === b[j] ? length[i + 1][j + 1] + 1 : Math.max(length[i + 1][j], length[i][j + 1]);
        }
    }

    const pairs = [];
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
        if (a[i] === b[j]) pairs.push([i++, j++]);
        else if (length[i + 1][j] >= length[i][j + 1]) i++;
        else j++;
    }
    return pairs;
}

/**
 * Walk the gaps between matched blocks. Old and new blocks in a gap are paired
 * in order: a pair is edited in place when possible, anything else is spliced.
 * Pairs come before leftovers, so a section is never emptied before it is
 * refilled.
 */
function replaceOps(group, elements, from, to, nodes, matches) {
    const ops = [];
    let previous = elements[from - 1] ?? null;
    let i = from;
    let j = 0;

    for (const [matchedOld, matchedNew] of [...matches, [to - from, nodes.length]]) {
        const oldEnd = from + matchedOld;
        const gapEnd = elements[oldEnd] ?? null;

        while (i < oldEnd || j < matchedNew) {
            const element = i < oldEnd ? elements[i++] : null;
            const node = j < matchedNew ? nodes[j++] : null;

            if (element && node && canEdit(element, node)) {
                ops.push(editOp(element.get(0).get(0), node.get(0).get(0)));
                previous = element;
                continue;
            }

            // Paired olds after this one in the gap may survive as edits.
            ops.push(splice(group, element ? [element] : [], node ? [node] : [], previous, i < oldEnd ? elements[i] : gapEnd));
            previous = node ?? previous;
        }

        if (gapEnd && oldEnd < to) {
            previous = gapEnd;
            i = oldEnd + 1;
            j = matchedNew + 1;
        }
    }
    return ops;
}

/** Same kind of block, holding one run of text and no nested blocks. */
function canEdit(element, node) {
    const [a, b] = [element, node].map((n) => (n.length === 1 ? n.get(0) : null));
    return Boolean(
        a && b
        && a.nodeName === b.nodeName
        && EDITABLE.includes(a.nodeName)
        && JSON.stringify(sorted(a.getAttributes())) === JSON.stringify(sorted(b.getAttributes()))
        && [a, b].every((n) => n.length === 1 && n.get(0) instanceof Y.XmlText),
    );
}

const sorted = (object) => Object.entries(object ?? {}).sort(([a], [b]) => a.localeCompare(b));

/** One entry per code point, so an emoji is never cut in half. */
function characters(text) {
    return text.toDelta().flatMap(({ insert, attributes }) => {
        const format = JSON.stringify(sorted(attributes));
        return Array.from(insert, (char) => ({ char, format, attributes }));
    });
}

const same = (a, b) => a.char === b.char && a.format === b.format;
const width = (chars) => chars.reduce((sum, c) => sum + c.char.length, 0);

/** Rewrite only what differs between the two texts. */
function editOp(text, replacement) {
    const a = characters(text);
    const b = characters(replacement);
    const limit = Math.min(a.length, b.length);

    let prefix = 0;
    while (prefix < limit && same(a[prefix], b[prefix])) prefix++;
    let suffix = 0;
    while (suffix < limit - prefix && same(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;

    const delta = [];
    for (const { char, format, attributes } of b.slice(prefix, b.length - suffix)) {
        const last = delta.at(-1);
        if (last?.format === format) last.insert += char;
        else delta.push({ insert: char, format, attributes });
    }

    return {
        type: 'edit',
        text,
        start: Y.createRelativePositionFromTypeIndex(text, width(a.slice(0, prefix))),
        end: Y.createRelativePositionFromTypeIndex(text, width(a.slice(0, a.length - suffix)), -1),
        delta,
    };
}
