/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const swift = readFileSync(new URL('../../../Sources/MirlumiKit/PageCheck/PageCheck.swift', import.meta.url), 'utf8');
const script = swift.split('private static let script = """')[1].split('"""')[0]
  .replace('\\(handlerName)', 'mirlumiPageCheck').replace('\\(Int(timeout * 1000))', '3000');

function fixture(loading = false) {
  let observer;
  const observers = [];
  let page = { body: 'safe', title: '' };
  let style;
  const timers = new Map();
  const events = {};
  const requests = [];
  const hiddenMessages = [];
  const starts = [];
  const frames = new Map();
  let nextFrame = 0;
  let nextTimer = 0;
  let reads = 0;
  const inline = new Map();
  const root = {
    appendChild(node) { node.parentNode = this; },
    style: {
      getPropertyValue(name) { return inline.get(name) || ''; },
      removeProperty(name) { inline.delete(name); },
      setProperty(name, value) { inline.set(name, value); }
    }
  };
  const document = {
    documentElement: root, readyState: loading ? 'loading' : 'complete',
    createElement() {
      // The sheet exists while the element is in the document, as in a browser.
      const sheet = {
        disabled: false,
        cssRules: [],
        deleteRule(index) { this.cssRules.splice(index, 1); },
        insertRule(rule, index) { this.cssRules.splice(index, 0, { cssText: rule }); return index; }
      };
      style = {
        parentNode: null, disabled: false, _text: '',
        get textContent() { return this._text; },
        set textContent(value) { this._text = value; sheet.cssRules = value ? [{ cssText: value }] : []; },
        get sheet() { return this.parentNode ? sheet : null; },
        remove() { this.parentNode = null; }
      };
      return style;
    },
    addEventListener(name, callback) { events[name] = callback; }
  };
  const location = { href: 'https://example.com/' };
  const listeners = {};
  const context = {
    document, location,
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame(id) { frames.delete(id); },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.targets = []; observer = this; observers.push(this); }
      observe(target, options) { this.targets.push(target); this.options = options; }
      disconnect() { this.disconnected = true; }
    },
    MirlumiPageText: {
      readPage() { reads += 1; return { ...page }; },
      pageState(address, value) { return { address, ...value }; },
      changedEnough(a, b) { return JSON.stringify(a) !== JSON.stringify(b); },
      // A body starting "small:" stands for a smaller change of text, checked in view; other new text replaces the page.
      changeKind(a, b) {
        if (!a) return 'hide';
        if (a.body !== b.body || a.title !== b.title) return b.body.startsWith('small:') ? 'check' : 'hide';
        return a.address !== b.address ? 'check' : 'none';
      },
      TYPING_MS: 1000,
      textAdded() { return 0; },
      attributeText(records) {
        return [...new Set(records.map(r => r.target))].reduce((n, t) => n + (t.textContent || '').length, 0);
      }
    },
    window: { webkit: { messageHandlers: { mirlumiPageCheck: {
      postMessage(message) {
        if (message.type === 'start') { starts.push(message); return Promise.resolve({ check: true, document: 1 }); }
        if (message.type === 'hidden') { hiddenMessages.push(message); return Promise.resolve(); }
        return new Promise(resolve => requests.push({ message, resolve }));
      }
    } } } }
  };
  vm.runInNewContext(script, context);
  return {
    requests, events, timers, hiddenMessages, frames, starts,
    sheet: () => style.sheet,
    // Runs the frame callbacks due, as the browser does before painting.
    frame() {
      const due = [...frames.values()];
      frames.clear();
      due.forEach((callback) => callback());
    },
    reads: () => reads,
    hidden: () => !!style.parentNode,
    observer: () => observer,
    guard: () => observers[0],
    style: () => style,
    root,
    inline,
    setPage(value) { page = { ...page, body: value }; },
    setAddress(value) { location.href = value; },
    type() { listeners.keydown.forEach((listener) => listener({ isTrusted: true })); },
    fail(index) {
      const request = requests[index];
      request.resolve({ verdict: 'failed', revision: request.message.revision });
    },
    mutate(target = root, type = 'attributes') {
      observer.callback([{ type, target, addedNodes: [], removedNodes: [] }]);
    },
    // The page touches the gate; WebKit then tells the guard.
    tamper(change) {
      change(style, root);
      observers[0].callback([{ type: 'childList', target: root, addedNodes: [], removedNodes: [style] }]);
    },
    ownMutation() { this.mutate(style); },
    fire(delay) {
      for (const [id, timer] of timers) {
        if (timer.delay === delay) { timers.delete(id); timer.callback(); return; }
      }
      assert.fail(`missing timer ${delay}`);
    }
  };
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const clear = async (f, index) => {
  const request = f.requests[index];
  request.resolve({ verdict: 'clear', revision: request.message.revision });
  await flush();
};

test('an attribute change that reveals text hides at once and is checked; own style is ignored', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  assert.equal(f.hidden(), false);
  assert.equal(f.observer().options.attributes, true);
  f.ownMutation();
  assert.equal(f.hidden(), false);
  assert.equal(f.timers.size, 0);
  f.setPage('risky '.repeat(200));
  f.mutate();
  assert.equal(f.hidden(), true);
  f.fire(300);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].message.page.body, /risky/);
  await clear(f, 1);
  assert.equal(f.hidden(), false);
});

test('pending clear validates DOM even before observer delivery', async () => {
  const f = fixture();
  await flush();
  f.setPage('new risky content');
  await clear(f, 0);
  assert.equal(f.hidden(), true);
  assert.equal(f.requests.length, 2);
  await clear(f, 1);
  assert.equal(f.hidden(), false);
});

for (const deadlineFirst of [true, false]) {
  test(`parsing startup races safely: deadline first = ${deadlineFirst}`, async () => {
    const f = fixture(true);
    await flush();
    assert.equal(f.requests.length, 0);
    if (deadlineFirst) f.fire(3000);
    f.events.DOMContentLoaded();
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0);
    f.events.DOMContentLoaded();
    assert.equal(f.requests.length, 1);
  });
}

test('an animation that only changes attributes keeps the page shown and reads it at most every 100 ms', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  const before = f.reads();
  f.mutate();
  assert.equal(f.hidden(), false);
  assert.equal(f.reads(), before + 1);
  f.mutate();
  f.mutate();
  assert.equal(f.hidden(), false);
  assert.equal(f.reads(), before + 1);
  assert.equal(f.requests.length, 1);
});

const GATE = ':root:root:root:root{opacity:0 !important;pointer-events:none !important}';

test('the gate is guarded from document start: removed, edited, disabled or overridden inline, it comes back', async () => {
  const f = fixture(true);
  await flush();
  // Still parsing: the page check hasn't started watching, but the guard has.
  assert.deepEqual(f.guard().targets, [f.root, f.style()]);
  assert.equal(f.style().textContent, GATE);
  f.tamper((style) => style.remove());
  assert.equal(f.hidden(), true);
  f.tamper((style) => { style.textContent = 'html{}'; });
  assert.equal(f.style().textContent, GATE);
  f.tamper((style) => { style.disabled = true; });
  assert.equal(f.style().disabled, false);
  f.tamper((style, root) => {
    root.style.setProperty('opacity', '1');
    root.style.setProperty('visibility', 'visible');
    root.style.setProperty('display', 'block');
    root.style.setProperty('color', 'red');
  });
  assert.deepEqual([...f.inline.keys()], ['color']);
});

test('once the page is cleared, the guard leaves it alone', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  assert.equal(f.hidden(), false);
  f.tamper((style, root) => root.style.setProperty('opacity', '0.5'));
  assert.equal(f.hidden(), false);
  assert.equal(f.inline.get('opacity'), '0.5');
});

test('the gate stays while a change is being checked', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.setPage('risky '.repeat(200));
  f.mutate();
  assert.equal(f.hidden(), true);
  f.tamper((style) => style.remove());
  assert.equal(f.hidden(), true);
});

test('an attribute change on an element with a large passage hides at once, even inside the throttle', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  const small = { textContent: '12:00' };
  f.mutate(small);
  assert.equal(f.hidden(), false);
  const reads = f.reads();
  // Within the throttle window: a small element is only read later, and stays shown.
  f.mutate(small);
  assert.equal(f.hidden(), false);
  assert.equal(f.reads(), reads);
  // A large passage revealed in the same window is hidden before it can be painted, and checked.
  f.setPage('risky '.repeat(200));
  f.mutate({ textContent: 'x'.repeat(250) });
  assert.equal(f.hidden(), true);
  f.fire(300);
  assert.equal(f.requests.length, 2);
  await clear(f, 1);
  assert.equal(f.hidden(), false);
});

test('a class change on the body with unchanged text keeps the page shown', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.mutate({ textContent: 'safe '.repeat(100) });
  assert.equal(f.hidden(), false);
  assert.equal(f.requests.length, 1);
});

test('a pending settle timer does not delay a large revealed passage', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  // A small text change: the page stays shown and a settle check is scheduled.
  f.mutate({ textContent: 'x' }, 'characterData');
  assert.equal(f.hidden(), false);
  assert.equal([...f.timers.values()].some((timer) => timer.delay === 300), true);
  // An attribute change revealing a large passage is read and hidden at once, not after the settle timer.
  const reads = f.reads();
  f.setPage('risky '.repeat(200));
  f.mutate({ textContent: 'x'.repeat(250) });
  assert.equal(f.reads(), reads + 1);
  assert.equal(f.hidden(), true);
  f.fire(300);
  assert.equal(f.requests.length, 2);
});

test('a gate rule deleted, edited or disabled through the CSSOM is repaired before the next frame', async () => {
  const f = fixture();
  await flush();
  assert.equal(f.hidden(), true);
  assert.deepEqual(f.sheet().cssRules.map((rule) => rule.cssText), [GATE]);
  // No DOM mutation reports these; the frame check finds them.
  f.sheet().deleteRule(0);
  f.frame();
  assert.deepEqual(f.sheet().cssRules.map((rule) => rule.cssText), [GATE]);
  f.sheet().disabled = true;
  f.frame();
  assert.equal(f.sheet().disabled, false);
  f.sheet().cssRules[0] = { cssText: ':root:root:root:root { opacity: 1 }' };
  f.sheet().insertRule('html { opacity: 1 !important }', 1);
  f.frame();
  assert.deepEqual(f.sheet().cssRules.map((rule) => rule.cssText), [GATE]);
});

test('the gate is also repaired on any mutation, and the frame check stops once the page is cleared', async () => {
  const f = fixture();
  await flush();
  f.sheet().deleteRule(0);
  f.observer().callback([{ type: 'childList', target: f.root, addedNodes: [], removedNodes: [] }]);
  assert.deepEqual(f.sheet().cssRules.map((rule) => rule.cssText), [GATE]);
  await clear(f, 0);
  assert.equal(f.hidden(), false);
  assert.equal(f.frames.size, 0);
});

test('hiding for a change tells native at once, and only a new check shows the page again', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  assert.equal(f.hiddenMessages.length, 0);
  f.setPage('risky '.repeat(200));
  f.mutate();
  assert.equal(f.hidden(), true);
  const [hiddenMessage] = JSON.parse(JSON.stringify(f.hiddenMessages));
  assert.equal(f.hiddenMessages.length, 1);
  assert.match(hiddenMessage.frame, /^[0-9a-f]+$/);
  assert.deepEqual({ ...hiddenMessage, frame: undefined }, { type: 'hidden', frame: undefined, document: 1, revision: 1 });
  assert.equal(f.frames.size, 1);
  // The page deletes the gate rule, then puts its old text back before the settle check reads it.
  f.sheet().deleteRule(0);
  f.setPage('safe');
  f.fire(300);
  assert.deepEqual(f.sheet().cssRules.map((rule) => rule.cssText), [GATE]);
  assert.equal(f.hidden(), true);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].message.revision, 2);
  assert.equal(f.hiddenMessages.length, 1);
  await clear(f, 1);
  assert.equal(f.hidden(), false);
});

test('a small change that does not hide sends no hidden message and keeps the page shown', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.mutate({ textContent: 'x' }, 'characterData');
  f.fire(300);
  assert.equal(f.hiddenMessages.length, 0);
  assert.equal(f.hidden(), false);
  assert.equal(f.requests.length, 1);
});

test('every message names its frame by a token the frame picked, different in each frame', async () => {
  const first = fixture();
  const second = fixture();
  await flush();
  const token = first.starts[0].frame;
  assert.match(token, /^[0-9a-f]{8,}$/);
  assert.notEqual(second.starts[0].frame, token);
  assert.equal(first.requests[0].message.frame, token);
  await clear(first, 0);
  first.setPage('risky '.repeat(200));
  first.mutate();
  assert.equal(first.hiddenMessages[0].frame, token);
});

test('a new address alone keeps the page in view, and is checked there once the changes pause', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.setAddress('https://example.com/?search=jap');
  f.mutate({ textContent: 'x' }, 'characterData');
  assert.equal(f.hidden(), false);
  assert.equal(f.hiddenMessages.length, 0);
  f.fire(400);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].message.inView, true);
  assert.equal(f.requests[1].message.mayFail, true);
  assert.equal(f.requests[1].message.address, 'https://example.com/?search=jap');
  assert.equal(f.hidden(), false);
  await clear(f, 1);
  assert.equal(f.hidden(), false);
  f.mutate({ textContent: 'x' }, 'characterData');
  f.fire(300);
  assert.equal(f.requests.length, 2);
});

test('a smaller change of text is checked in view', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.setPage('small: casino');
  f.mutate({ textContent: 'casino '.repeat(40) });
  assert.equal(f.hidden(), false);
  f.fire(400);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].message.inView, true);
  assert.equal(f.hidden(), false);
});

test('a change that would hide the page is checked in view while the reader types', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.type();
  f.setPage('suggestions for what was typed');
  f.mutate({ textContent: 'suggestion '.repeat(40) });
  assert.equal(f.hidden(), false);
  assert.equal(f.hiddenMessages.length, 0);
  f.fire(400);
  assert.equal(f.requests[1].message.inView, true);
});

test('a failed check in view is tried twice more, then the page stays in view', async () => {
  const f = fixture();
  await flush();
  await clear(f, 0);
  f.setAddress('https://example.com/?search=a');
  f.mutate({ textContent: 'x' }, 'characterData');
  f.fire(400);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal(f.requests.length, 1 + attempt);
    assert.equal(f.requests[attempt].message.mayFail, true);
    f.fail(attempt);
    await flush();
    assert.equal(f.hidden(), false);
    if (attempt < 3) f.fire(500);
  }
  assert.equal(f.timers.size, 0);
  assert.equal(f.requests.length, 4);
});

test('a hidden recheck may fail twice, and its last try may not', async () => {
  const f = fixture();
  await flush();
  assert.equal(f.requests[0].message.mayFail, false);
  await clear(f, 0);
  f.setPage('another page '.repeat(50));
  f.mutate({ textContent: 'x'.repeat(250) });
  assert.equal(f.hidden(), true);
  f.fire(300);
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(f.requests[attempt].message.inView, false);
    assert.equal(f.requests[attempt].message.mayFail, true);
    f.fail(attempt);
    await flush();
    assert.equal(f.hidden(), true);
    f.fire(500);
  }
  assert.equal(f.requests[3].message.mayFail, false);
});
