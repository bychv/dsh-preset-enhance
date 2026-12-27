import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reorderPromptOrder,
  movePromptOrderByDelta,
  attachPromptOrderDrag,
} from '../web/prompt-order-drag.js';

function makeDom() {
  const winListeners = new Map();
  const addWin = (type, fn, opts) => {
    const list = winListeners.get(type) ?? [];
    list.push({ fn, once: !!opts?.once });
    winListeners.set(type, list);
  };
  const removeWin = (type, fn) => {
    const list = winListeners.get(type);
    if (!list) return;
    winListeners.set(type, list.filter(entry => entry.fn !== fn));
  };
  const dispatchWin = (type, event = {}) => {
    const list = [...(winListeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.once) removeWin(type, entry.fn);
      entry.fn(event);
    }
  };

  function el(tag, className = '') {
    const listeners = new Map();
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    const node = {
      tagName: tag.toUpperCase(),
      className,
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      scrollTop: 0,
      scrollHeight: 200,
      clientHeight: 200,
      _rect: { top: 0, bottom: 40, left: 0, right: 200, width: 200, height: 40 },
      classList: {
        add(name) { classes.add(name); node.className = [...classes].join(' '); },
        remove(name) { classes.delete(name); node.className = [...classes].join(' '); },
        contains(name) { return classes.has(name); },
      },
      append(...kids) {
        for (const kid of kids) {
          if (kid.parentNode) kid.parentNode.children = kid.parentNode.children.filter(n => n !== kid);
          kid.parentNode = node;
          node.children.push(kid);
        }
      },
      insertBefore(kid, before) {
        if (kid.parentNode) kid.parentNode.children = kid.parentNode.children.filter(n => n !== kid);
        const index = before ? node.children.indexOf(before) : node.children.length;
        node.children.splice(index < 0 ? node.children.length : index, 0, kid);
        kid.parentNode = node;
      },
      replaceWith(kid) {
        const parent = node.parentNode;
        if (!parent) return;
        const index = parent.children.indexOf(node);
        if (kid.parentNode) kid.parentNode.children = kid.parentNode.children.filter(n => n !== kid);
        parent.children.splice(index, 1, kid);
        kid.parentNode = parent;
        node.parentNode = null;
      },
      removeAttribute(key) {
        if (key === 'style') node.style = {};
      },
      getBoundingClientRect() { return node._rect; },
      setPointerCapture() {},
      releasePointerCapture() {},
      animate() {},
      closest(selector) {
        const parts = selector.split(',').map(s => s.trim());
        let cur = node;
        while (cur) {
          for (const part of parts) {
            if (part === '[data-prompt-id]' && cur.dataset?.promptId) return cur;
            if (part.startsWith('.') && cur.classList?.contains(part.slice(1))) return cur;
            if (cur.tagName?.toLowerCase() === part) return cur;
          }
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter(f => f !== fn));
      },
      dispatch(type, event = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
      },
    };
    return node;
  }

  const body = el('body');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.document = { body, createElement: el };
  globalThis.window = {
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    addEventListener: addWin,
    removeEventListener: removeWin,
    scrollBy() {},
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const restore = () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  };
  return { el, body, dispatchWin, restore };
}

function buildList(dom, orderItems) {
  const list = dom.el('div', 'prompt-list');
  const fixedRow = dom.el('div', 'item');
  fixedRow.dataset.promptId = 'dsh-fixed';
  fixedRow.dataset.fixed = '1';
  fixedRow._rect = { top: 0, bottom: 40, left: 0, right: 200, width: 200, height: 40 };
  list.append(fixedRow);

  const rows = new Map();
  const handles = new Map();
  const entries = new Map();
  orderItems.forEach((item, idx) => {
    const row = dom.el('div', 'item');
    row.dataset.promptId = item.identifier;
    row.dataset.movable = '1';
    row._rect = { top: (idx + 1) * 40, bottom: (idx + 2) * 40, left: 0, right: 200, width: 200, height: 40 };
    const handle = dom.el('button', 'item-drag-handle');
    const entry = dom.el('button', 'entry');
    row.append(handle, entry);
    list.append(row);
    rows.set(item.identifier, row);
    handles.set(item.identifier, handle);
    entries.set(item.identifier, entry);
  });
  return { list, fixedRow, rows, handles, entries };
}

test('reorderPromptOrder moves items forward, backward, to end, and ignores no-ops', () => {
  const items = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }, { identifier: 'd' }];
  assert.equal(reorderPromptOrder(items, 'a', 'a'), false);
  assert.equal(reorderPromptOrder(items, 'a', 'b'), false);
  assert.equal(reorderPromptOrder(items, 'missing', 'b'), false);
  assert.equal(reorderPromptOrder(items, 'a', 'missing'), false);

  assert.equal(reorderPromptOrder(items, 'a', 'd'), true);
  assert.deepEqual(items.map(i => i.identifier), ['b', 'c', 'a', 'd']);

  assert.equal(reorderPromptOrder(items, 'd', 'b'), true);
  assert.deepEqual(items.map(i => i.identifier), ['d', 'b', 'c', 'a']);

  assert.equal(reorderPromptOrder(items, 'b', null), true);
  assert.deepEqual(items.map(i => i.identifier), ['d', 'c', 'a', 'b']);

  assert.equal(reorderPromptOrder(items, 'b', null), false);
});

test('movePromptOrderByDelta handles relative steps, bounds, start and end', () => {
  const items = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }];
  assert.equal(movePromptOrderByDelta(items, 'a', -1), false);
  assert.equal(movePromptOrderByDelta(items, 'c', 1), false);
  assert.equal(movePromptOrderByDelta(items, 'a', 'end'), true);
  assert.deepEqual(items.map(i => i.identifier), ['b', 'c', 'a']);
  assert.equal(movePromptOrderByDelta(items, 'a', 'start'), true);
  assert.deepEqual(items.map(i => i.identifier), ['a', 'b', 'c']);
  assert.equal(movePromptOrderByDelta(items, 'b', 1), true);
  assert.deepEqual(items.map(i => i.identifier), ['a', 'c', 'b']);
});

test('mouse drag from entry body reorders items without crossing pinned DSH row', async () => {
  const dom = makeDom();
  try {
    const order = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }];
    const { list, fixedRow, rows, entries } = buildList(dom, order);
    const commits = [];
    const dispose = attachPromptOrderDrag({
      list,
      getOrder: () => order,
      onCommit: id => commits.push(id),
    });

    // Attempting to drag fixed row does nothing.
    list.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 50, clientY: 20, target: fixedRow });
    dom.dispatchWin('pointermove', { pointerId: 1, clientX: 50, clientY: 140, preventDefault() {} });
    dom.dispatchWin('pointerup', { pointerId: 1 });
    assert.deepEqual(order.map(i => i.identifier), ['a', 'b', 'c']);
    assert.equal(commits.length, 0);

    // Drag 'c' above 'a' (even pointerY above fixed row cannot place before fixed row).
    list.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 2, clientX: 50, clientY: 140, target: entries.get('c') });
    dom.dispatchWin('pointermove', { pointerId: 2, clientX: 50, clientY: 5, preventDefault() {} });
    assert.equal(rows.get('c').classList.contains('is-dragging'), true);
    dom.dispatchWin('pointerup', { pointerId: 2 });

    assert.equal(rows.get('c').classList.contains('is-dragging'), false);
    assert.deepEqual(order.map(i => i.identifier), ['c', 'a', 'b']);
    assert.deepEqual(commits, ['c']);
    assert.equal(list.children[0], fixedRow, 'fixed DSH row remains pinned at index 0');
    dispose();
  } finally {
    await new Promise(resolve => setTimeout(resolve, 5));
    dom.restore();
  }
});

test('touch drag ignores entry body swipe so scrolling works, and allows dragging from handle', async () => {
  const dom = makeDom();
  try {
    const order = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }];
    const { list, handles, entries } = buildList(dom, order);
    const commits = [];
    const dispose = attachPromptOrderDrag({
      list,
      getOrder: () => order,
      onCommit: id => commits.push(id),
    });

    // Touch on entry body does NOT start sorting.
    list.dispatch('pointerdown', { button: 0, pointerType: 'touch', pointerId: 3, clientX: 60, clientY: 60, target: entries.get('a') });
    dom.dispatchWin('pointermove', { pointerId: 3, clientX: 60, clientY: 150, preventDefault() {} });
    dom.dispatchWin('pointerup', { pointerId: 3 });
    assert.deepEqual(order.map(i => i.identifier), ['a', 'b', 'c']);
    assert.equal(commits.length, 0);

    // Touch on handle starts sorting after small threshold.
    list.dispatch('pointerdown', { button: 0, pointerType: 'touch', pointerId: 4, clientX: 12, clientY: 60, target: handles.get('a') });
    dom.dispatchWin('pointermove', { pointerId: 4, clientX: 12, clientY: 150, preventDefault() {} });
    dom.dispatchWin('pointerup', { pointerId: 4 });
    assert.deepEqual(order.map(i => i.identifier), ['b', 'c', 'a']);
    assert.deepEqual(commits, ['a']);
    dispose();
  } finally {
    await new Promise(resolve => setTimeout(resolve, 5));
    dom.restore();
  }
});

test('Escape cancels an in-progress drag and restores original order without committing', async () => {
  const dom = makeDom();
  try {
    const order = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }];
    const { list, handles } = buildList(dom, order);
    const commits = [];
    const dispose = attachPromptOrderDrag({
      list,
      getOrder: () => order,
      onCommit: id => commits.push(id),
    });

    list.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 5, clientX: 10, clientY: 60, target: handles.get('a') });
    dom.dispatchWin('pointermove', { pointerId: 5, clientX: 10, clientY: 150, preventDefault() {} });
    assert.deepEqual(order.map(i => i.identifier), ['b', 'c', 'a']);
    dom.dispatchWin('keydown', { key: 'Escape', preventDefault() {} });
    assert.deepEqual(order.map(i => i.identifier), ['a', 'b', 'c']);
    assert.equal(commits.length, 0);
    assert.equal(dom.body.classList.contains('is-prompt-dragging'), false);
    dispose();
  } finally {
    await new Promise(resolve => setTimeout(resolve, 5));
    dom.restore();
  }
});

test('keyboard ArrowUp/ArrowDown/Home/End on drag handle reorders and restores focus', () => {
  const dom = makeDom();
  try {
    const order = [{ identifier: 'a' }, { identifier: 'b' }, { identifier: 'c' }];
    const { list, handles } = buildList(dom, order);
    const commits = [];
    const focused = [];
    const dispose = attachPromptOrderDrag({
      list,
      getOrder: () => order,
      onCommit: id => commits.push(id),
      onFocusHandle: id => focused.push(id),
    });

    list.dispatch('keydown', { key: 'ArrowUp', target: handles.get('c'), preventDefault() {} });
    assert.deepEqual(order.map(i => i.identifier), ['a', 'c', 'b']);
    list.dispatch('keydown', { key: 'Home', target: handles.get('b'), preventDefault() {} });
    assert.deepEqual(order.map(i => i.identifier), ['b', 'a', 'c']);
    list.dispatch('keydown', { key: 'End', target: handles.get('b'), preventDefault() {} });
    assert.deepEqual(order.map(i => i.identifier), ['a', 'c', 'b']);
    assert.deepEqual(commits, ['c', 'b', 'b']);
    assert.deepEqual(focused, ['c', 'b', 'b']);
    dispose();
  } finally {
    dom.restore();
  }
});
