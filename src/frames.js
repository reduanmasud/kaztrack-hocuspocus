import * as Y from 'yjs';

/**
 * Turn the ops from planWrite() into small synchronous steps. Each frame
 * changes the document and returns where the typing cursor now is, or null if
 * it should stay put.
 *
 * With the default (no word limit) every new block is inserted whole.
 *
 * A frame never leaves a blockGroup or blockContainer empty: an open editor
 * deletes elements its schema rejects.
 */
export function framesFor(ops, wordsPerFrame = Infinity) {
    // Scratch node -> the live element made from it, so a later splice can
    // be placed after a block that did not exist while planning.
    const inserted = new Map();

    return ops.flatMap((op) => {
        if (op.type === 'reset') return [() => reset(op)];
        if (op.type === 'edit') return editFrames(op, wordsPerFrame);
        return spliceFrames(op, wordsPerFrame, inserted);
    });
}

const alive = (type) => Boolean(type?._item) && !type._item.deleted;

function reset({ fragment, blocks, editor }) {
    fragment.delete(0, fragment.length);
    editor.blocksToYXmlFragment(blocks, fragment);
    return null;
}

/** Split delta runs on whitespace into batches of at most `size` words. */
function batches(runs, size) {
    const result = [];
    let batch = [];
    for (const { text, insert, attributes } of runs) {
        for (const word of insert.match(/\S+\s*|\s+/g) ?? []) {
            batch.push({ text, word, attributes });
            if (batch.length >= size) {
                result.push(batch);
                batch = [];
            }
        }
    }
    if (batch.length > 0) result.push(batch);
    return result;
}

/**
 * Insert one batch. Each word follows the previous one by relative position,
 * so a person typing in the same block does not get interleaved with it.
 */
function typeBatch(batch, positions) {
    let cursor = null;
    for (const { text, word, attributes } of batch) {
        if (!alive(text)) continue;
        const position = positions.get(text);
        const index = position ? Y.createAbsolutePositionFromRelativePosition(position, text.doc).index : 0;
        // Without an explicit {} the new text inherits the formatting before it.
        text.insert(index, word, attributes ?? {});
        positions.set(text, Y.createRelativePositionFromTypeIndex(text, index + word.length, -1));
        cursor = { type: text, index: index + word.length };
    }
    return cursor;
}

function editFrames({ text, start, end, delta }, wordsPerFrame) {
    const positions = new Map();
    const [first = [], ...rest] = batches(delta.map((run) => ({ ...run, text })), wordsPerFrame);

    const replace = () => {
        if (!alive(text)) return null;
        const from = Y.createAbsolutePositionFromRelativePosition(start, text.doc).index;
        const to = Y.createAbsolutePositionFromRelativePosition(end, text.doc).index;
        if (to > from) text.delete(from, to - from);
        positions.set(text, Y.createRelativePositionFromTypeIndex(text, from, -1));
        return typeBatch(first, positions) ?? { type: text, index: from };
    };

    return [replace, ...rest.map((batch) => () => typeBatch(batch, positions))];
}

const hasTable = (node) => node instanceof Y.XmlElement
    && (node.nodeName === 'table' || node.toArray().some(hasTable));

/** A copy of `node` with its texts emptied, and what to type into each. */
function skeleton(node, runs) {
    if (node instanceof Y.XmlText) {
        const text = new Y.XmlText();
        for (const { insert, attributes } of node.toDelta()) runs.push({ text, insert, attributes });
        return text;
    }
    const element = new Y.XmlElement(node.nodeName);
    for (const [name, value] of Object.entries(node.getAttributes())) element.setAttribute(name, value);
    element.insert(0, node.toArray().map((child) => skeleton(child, runs)));
    return element;
}

/** Where a splice goes now, given what people have done since planning. */
function insertionIndex(group, after, before) {
    const children = group.toArray();
    if (alive(after)) return children.indexOf(after) + 1;
    if (alive(before)) return children.indexOf(before);
    return children.length;
}

function removeElements(group, elements) {
    for (const element of elements) {
        // Never empty the group: open editors would delete it.
        if (alive(element) && group.length > 1) group.delete(group.toArray().indexOf(element), 1);
    }
}

function spliceFrames({ group, remove, insert, after, before }, wordsPerFrame, inserted) {
    if (insert.length === 0) {
        return [() => {
            if (alive(group)) removeElements(group, remove);
            return null;
        }];
    }

    return insert.flatMap((node, n) => {
        const runs = [];
        const whole = wordsPerFrame === Infinity || hasTable(node);
        let element = whole ? node.clone() : skeleton(node, runs);
        if (!whole && runs.length === 0) element = node.clone();

        const [first = [], ...rest] = batches(runs, wordsPerFrame);
        const positions = new Map();
        const previous = n === 0 ? after : insert[n - 1];

        const place = () => {
            if (!alive(group)) return null;
            group.insert(insertionIndex(group, inserted.get(previous) ?? previous, before), [element]);
            inserted.set(node, element);
            // Same step as the first new block, so the spot is never blank.
            if (n === 0) removeElements(group, remove);
            return typeBatch(first, positions);
        };

        return [place, ...rest.map((batch) => () => typeBatch(batch, positions))];
    });
}
