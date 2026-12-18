import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createMacroContext, renderMacros } from '../lib/macros.mjs';
import { validateHistoryPatches } from '../lib/history-patches.mjs';
import { compilePreset, dshSystemPromptEnabled, DYNAMIC_PREFILL_ID, lastContentRole, validatePreset } from '../lib/preset.mjs';
import { ADMIT_IMAGE_BATCH, MAX_PRESET_CONTEXT_BYTES, PRESET_CONTEXT_BLOCK, contextFileHash, presetContextEncodedBytes } from '../lib/context-files.mjs';
import { materializePresetContext } from '../lib/preset-context.mjs';
import { PresetStore } from '../lib/store.mjs';
import { installDeepSeekBetaBridge, rewriteDeepSeekPrefixFetch } from '../lib/deepseek-beta.mjs';
import { AGENT_PRESET_ID, apply, buildPresetModeComposition, discoverModeToolCatalogs, ensurePresetAgentMode } from '../index.mjs';

const FETCH_BRIDGE = Symbol.for('dsh-preset-enhance.deepseek-beta-fetch-bridge');
/** Earlier tests may leave the shared fetch wrapper installed; restore the real fetch. */
function resetFetchBridge() {
  const host = globalThis[FETCH_BRIDGE];
  if (!host) return;
  globalThis.fetch = host.original;
  delete globalThis[FETCH_BRIDGE];
}

test('variables resolve in textual order, nested values preserve delimiters, comments are inert', () => {
  const ctx = createMacroContext({ values: { user: 'A::B' } });
  assert.equal(renderMacros('{{setvar::x::{{user}}}}{{getvar::x}}/{{setvar::y:value}}{{getvar::y}}', ctx), 'A::B/value');
  assert.equal(renderMacros('{{// {{setvar::x::wrong}} }}{{getvar::x}}\n{{trim}}\nend', ctx), 'A::Bend');
  assert.equal(renderMacros('{{setvar::n::2}}{{incvar::n}}{{addvar::n::3}}{{getvar::n}}{{decvar::n}}', ctx), '365');
  assert.equal(renderMacros('{{setglobalvar::a::global}}{{getglobalvar::a}}', ctx), 'global');
});
test('unknown and escaped macros never execute hidden nested side effects', () => {
  const ctx = createMacroContext();
  assert.equal(renderMacros('\\{\\{getvar::x\\}\\}', ctx), '{{getvar::x}}');
  assert.equal(renderMacros('{{unsupported::{{setvar::x::bad}}}}{{getvar::x}}', ctx), '{{unsupported::{{setvar::x::bad}}}}');
  assert.equal(ctx.local.x, undefined); assert.ok(ctx.warnings.length);
  renderMacros('{{setvar::__proto__::safe}}', ctx); assert.equal(ctx.local.__proto__, 'safe');
  assert.equal({}.safe, undefined);
});
const msg = (id, role, text) => ({ id, role, content: [{ type: 'text', text }], source: { kind: 'user' } });
test('selected order controls activation and places assistant after original history', () => {
  const history = [msg('u', 'user', '{{setvar::unsafe::no}}')];
  const preset = { prompts: [
    { identifier: 'a', role: 'system', content: '{{setvar::x::value}}system', enabled: false },
    { identifier: 'chatHistory', marker: true },
    { identifier: 'b', role: 'assistant', content: '{{getvar::x}}' },
    { identifier: 'c', content: 'disabled' },
  ], prompt_order: [{ character_id: 100001, order: [
    { identifier: 'a', enabled: true }, { identifier: 'chatHistory', enabled: true },
    { identifier: 'b', enabled: true }, { identifier: 'c', enabled: false },
  ] }] };
  const result = compilePreset(preset, history);
  assert.deepEqual(result.messages.map(x => x.role), ['system', 'user', 'assistant']);
  assert.equal(result.messages[1], history[0]); assert.equal(result.local.unsafe, undefined);
  assert.equal(result.messages[2].content[0].text, 'value');
});
test('DSH system prompt switch defaults on and accepts only a boolean override', () => {
  assert.equal(dshSystemPromptEnabled({ prompts: [] }), true);
  assert.equal(dshSystemPromptEnabled({ prompts: [], dsh_system_prompt_enabled: true }), true);
  assert.equal(dshSystemPromptEnabled({ prompts: [], dsh_system_prompt_enabled: false }), false);
  assert.throws(() => validatePreset({ prompts: [], dsh_system_prompt_enabled: 'false' }),
    /dsh_system_prompt_enabled 必须是布尔值/);
});
test('depth insertion respects original positions and tool-call/result boundaries', () => {
  const history = [msg('u', 'user', 'hi'), { id: 'a', role: 'assistant', content: [{ type: 'tool-call', id: 't', name: 'test', arguments: '{}' }] },
    { id: 't', role: 'user', source: { kind: 'tool', callId: 't' }, content: [{ type: 'tool-result', callId: 't', content: [] }] }];
  const result = compilePreset({ prompts: [{ identifier: 'd', role: 'system', injection_position: 1, injection_depth: 1, content: 'depth' }] }, history);
  assert.deepEqual(result.messages.map(x => x.id), ['u', 'preset:preview:d', 'a', 't']);
  assert.ok(result.warnings[0].includes('配对'));
});
test('multiple order groups compile deterministically without changing extension data', () => {
  const preset = {
    prompts: [
      { identifier: 'chatHistory', marker: true, role: 'user' },
      { identifier: 'set', role: 'system', content: '{{setvar::tone::calm}}' },
      { identifier: 'use', role: 'system', content: '{{getvar::tone}}' },
    ],
    prompt_order: [
      { character_id: 100000, order: [{ identifier: 'chatHistory', enabled: true }, { identifier: 'use', enabled: true }] },
      { character_id: 100001, order: [{ identifier: 'set', enabled: true }, { identifier: 'chatHistory', enabled: true }, { identifier: 'use', enabled: true }] },
    ],
    extensions: { untouched: { enabled: true } },
  };
  const original = JSON.stringify(preset);
  for (const characterId of [100000, 100001]) {
    const result = compilePreset(preset, [msg('u', 'user', '测试消息')], { characterId });
    assert.equal(result.messages.some(message => /\{\{/.test(message.content[0]?.text)), false);
    assert.deepEqual(result, compilePreset(preset, [msg('u', 'user', '测试消息')], { characterId }));
  }
  assert.equal(JSON.stringify(preset), original);
});
test('store serializes competing writes and survives reopening', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-test-'));
  try {
    const store = new PresetStore(join(dir, 'state.json'));
    await Promise.all(Array.from({ length: 10 }, () => store.transaction(s => { s.revision++; })));
    assert.equal((await new PresetStore(store.file).read()).revision, 10);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('agent preset mode refreshes managed files while keeping unrelated files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-mode-'));
  try {
    const destination = await ensurePresetAgentMode(dir);
    assert.match(await readFile(join(destination, 'preset.yml'), 'utf8'), /name: 预设模式/);
    await import('node:fs/promises').then(async fs => {
      await fs.writeFile(join(destination, 'custom.txt'), 'keep');
      await fs.writeFile(join(destination, 'agent.cordis.yml'), 'stale');
    });
    assert.equal(await ensurePresetAgentMode(dir), destination);
    assert.equal(await readFile(join(destination, 'custom.txt'), 'utf8'), 'keep');
    assert.match(await readFile(join(destination, 'agent.cordis.yml'), 'utf8'), /includeRuntimeContext: false/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('store snapshots invalidate on replacement and deletion, mutable consumers stay isolated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preset-cache-'));
  const file = join(dir, 'state.json');
  const store = new PresetStore(file), other = new PresetStore(file), third = new PresetStore(file);
  const observed = [];
  const unsubscribeSub = store.subscribe(state => { state.global.name = 'subscriber'; });
  const unsubscribeObs = store.observe(state => { observed.push(state.global.name); });
  try {
    const missingSnap = await store.snapshot();
    assert.throws(() => { missingSnap.global.name = 'mutated'; }, TypeError);
    (await store.read()).global.name = 'draft';
    assert.equal((await store.snapshot()).global.name, undefined);

    const draft = { name: 'first' };
    const txResult = await store.transaction(state => { state.global = draft; return state.global.name; });
    assert.equal(txResult, 'first');
    assert.equal(observed.at(-1), 'first');
    draft.name = 'caller-still-mutable';

    const [coldA, coldB] = await Promise.all([third.snapshot(), third.snapshot()]);
    assert.equal(coldA, coldB);
    assert.equal(coldA.global.name, 'first');

    const cached = await store.snapshot();
    assert.equal(cached.global.name, 'first');
    assert.throws(() => { cached.global.name = 'mutated'; }, TypeError);
    (await store.read()).global.name = 'draft';
    assert.equal((await store.snapshot()).global.name, 'first');
    await other.transaction(state => { state.global.name = 'other'; });
    assert.equal((await store.snapshot()).global.name, 'other');
    await store.transaction(state => { state.global.name += '!'; });
    assert.equal((await other.snapshot()).global.name, 'other!');
    await rm(file);
    const deletedSnap = await store.snapshot();
    assert.deepEqual(deletedSnap.global, {});
    assert.throws(() => { deletedSnap.global.name = 'mutated'; }, TypeError);
  } finally {
    unsubscribeSub();
    unsubscribeObs();
    await Promise.all([store.close(), other.close(), third.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('routing: no-op cache hits, frozen input and durable macro replay after reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-route-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [], disposers = [];
    await store.transaction(s => {
      s.presets.push({ id: 'p', preset: { prompts: [{ identifier: 'a', role: 'assistant', content: '{{incvar::count}}/{{roll 1d999999}}' }] } });
      s.bindings.s = { enabled: true, presetId: 'p' };
    });
    const ctx = { sessions: { get: id => id === 's' ? {} : undefined }, on: (name, fn) => listeners[name] = fn,
      effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; }, webServer: { register: () => () => {} },
      llm: { stream: options => listeners['llm/stream'](options, async function* () { calls.push(options); yield { type: 'finish', reason: { kind: 'completed' } }; }) } };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const request = Object.freeze({ sessionId: 's', provider: 'mock', model: 'mock', messages: Object.freeze([Object.freeze(msg('u', 'user', 'hello'))]) });
    let commits = 0;
    const unsubscribe = store.subscribe(() => { commits++; });
    for await (const _ of ctx.llm.stream(request)) {}
    const firstWrite = await readFile(file, 'utf8');
    assert.equal(JSON.parse(firstWrite).sessions.s.result.messages, undefined);
    assert.equal(commits, 1);
    for await (const _ of ctx.llm.stream(request)) {}
    assert.equal(commits, 1);
    assert.equal(await readFile(file, 'utf8'), firstWrite);
    assert.equal(calls.length, 2); assert.equal(calls[0].messages.length, 2); assert.equal(request.messages.length, 1);
    assert.deepEqual(calls[0].messages, calls[1].messages);
    assert.equal((await store.read()).sessions.s.result.local.count, '1');
    await Promise.all(disposers.splice(0).reverse().map(dispose => dispose()));
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    for await (const _ of ctx.llm.stream(request)) {}
    assert.deepEqual(calls[0].messages, calls[2].messages);
    assert.equal((await store.read()).sessions.s.result.local.count, '1');
    assert.equal(commits, 1, 'macro replay after reload must not write again');
    unsubscribe();
    for await (const _ of ctx.llm.stream({ ...request, sessionId: 'other' })) {}
    assert.equal(calls.at(-1).messages, request.messages);
    await Promise.all(disposers.reverse().map(dispose => dispose()));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('new conversations inject and pin the globally selected preset after reopening the store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-auto-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    await store.transaction(s => {
      s.presets.push(
        { id: 'default', name: 'Old default', preset: { prompts: [{ identifier: 'a', role: 'system', content: 'OLD' }] } },
        { id: 'selected', name: 'Last selected', preset: { prompts: [{ identifier: 'b', role: 'system', content: 'SELECTED' }] } },
      );
      s.defaultPresetId = 'default';
      s.selectedPresetId = 'selected';
    });
    const modeSession = { header: { agentPreset: AGENT_PRESET_ID }, snapshotEvents: () => [] };
    const normalSession = { header: { agentPreset: 'standard' }, snapshotEvents: () => [] };
    const ctx = { sessions: { get: id => id === 'auto' ? modeSession : id === 'normal' ? normalSession : undefined },
      on: (name, fn) => listeners[name] = fn, effect: fn => fn(), webServer: { register: () => () => {} },
      llm: { stream: options => listeners['llm/stream'](options, async function* () { calls.push(options); yield { type: 'finish', reason: { kind: 'completed' } }; }) } };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const dshSystem = { id: 'dsh-system', role: 'system', content: [{ type: 'text', text: 'You are DSH' }],
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' } };
    const dshRuntime = { id: 'dsh-runtime', role: 'user', content: [{ type: 'text', text: 'Current runtime context' }],
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt', form: 'snapshot' } };
    const request = id => ({ sessionId: id, provider: 'mock', model: 'mock', tools: [{ name: 'shell' }],
      messages: [dshSystem, msg('u', 'user', 'hello'), dshRuntime] });
    for await (const _ of ctx.llm.stream(request('auto'))) {}
    for await (const _ of ctx.llm.stream(request('normal'))) {}
    assert.equal(calls[0].messages[0].content[0].text, 'SELECTED');
    assert.deepEqual(calls[0].messages.map(x => x.content[0].text), ['SELECTED', 'hello']);
    assert.deepEqual(calls[0].tools.map(tool => tool.name), ['shell']);
    assert.equal(calls[1].messages.length, 3); assert.equal(calls[1].tools[0].name, 'shell');
    assert.deepEqual((await new PresetStore(file).read()).bindings.auto, { enabled: true, presetId: 'selected', characterId: null, values: {}, markers: {} });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('client hides conversation width handles locally while keeping sidebar resizing available', async () => {
  let definition;
  const cleanups = [];
  const rootAttributes = new Set();
  const styles = [];
  const pickerStyle = { remove() {} };
  globalThis.window = { __ModuleLoader__: { load(value) { definition = value; } } };
  globalThis.document = {
    documentElement: {
      setAttribute(name) { rootAttributes.add(name); },
      removeAttribute(name) { rootAttributes.delete(name); },
    },
    head: { appendChild(style) { if (style !== pickerStyle) styles.push(style); } },
    querySelector(selector) {
      return selector === 'style[data-preset-enhance-resize-lock]' ? styles[0] ?? null : null;
    },
    createElement(tag) {
      if (tag === 'link') return pickerStyle;
      assert.equal(tag, 'style');
      const attributes = new Set();
      return {
        textContent: '',
        setAttribute(name) { attributes.add(name); },
        remove() {
          const index = styles.indexOf(this);
          if (index >= 0) styles.splice(index, 1);
        },
      };
    },
  };
  try {
    await import('../client.js?test=' + Date.now());
    const Button = Symbol('native Button');
    const SettingsForm = Symbol('native SettingsForm');
    const SettingsValueField = Symbol('native SettingsValueField');
    const Switch = Symbol('native Switch');
    const requestConfigForm = {};
    const edits = [];
    const resets = [];
    let overridden = false;
    class SettingsFormModel {
      constructor(form, fields) {
        assert.equal(form, requestConfigForm);
        assert.equal(fields[0].field, 'requestUserAgent');
        assert.deepEqual(fields[0].parse(''), { kind: 'set', value: '' });
        assert.equal(fields[0].parse('无效'), undefined);
        assert.equal(fields[1].field, 'chatFillMissingReasoning');
        assert.equal(fields[1].format(undefined), 'true');
        assert.equal(fields[1].format(false), 'false');
        assert.deepEqual(fields[1].parse('false'), { kind: 'set', value: false });
        assert.deepEqual(fields[1].parse('true'), { kind: 'set', value: true });
        assert.equal(fields[1].parse('invalid'), undefined);
      }
      shell() { return { available: true, writable: true, saving: false }; }
      field(name) { return { text: name === 'chatFillMissingReasoning' ? 'true' : '', invalid: false, overridden: name === 'chatFillMissingReasoning' ? overridden : false }; }
      bind(read) { return { getSnapshot: read }; }
      actions() { return { edit: (...args) => edits.push(args), resetField: (...args) => resets.push(args) }; }
    }
    const plugin = definition.factory(name => {
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Button, Switch, SettingsForm, SettingsValueField, SettingsFormModel };
      assert.equal(name, 'react');
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useEffect(effect) { const dispose = effect(); if (typeof dispose === 'function') cleanups.push(dispose); },
        useRef(value) { return { current: value }; },
        useSyncExternalStore(_subscribe, read) { return read(); },
      };
    });
    const injected = [], registered = [];
    const slots = {
      inject(name, fn) { injected.push(name); return fn(); },
      register(options, component) { registered.push({ options, component }); return () => {}; },
    };
    let mountedSession = 'conversation-session';
    const opened = [];
    const panels = [];
    const tabs = [];
    plugin.apply({
      slots,
      inject(names, callback) {
        if (names.includes('configForms')) {
          callback({ slots, configForms: { get(id) {
            assert.equal(id, 'preset-enhance');
            return requestConfigForm;
          } } });
          return;
        }
        assert.deepEqual(names, ['slots', 'sidebarRightTabs', 'sidebarRight', 'layout']);
        callback({
          slots,
          layout: { selectPanel(id) { panels.push(id); } },
          sidebarRightTabs: { register(tab) { tabs.push(tab); } },
          sidebarRight: {
            mounted: { getSnapshot: () => mountedSession },
            openTab(kind, options) { opened.push({ kind, options }); },
          },
          effect(callback) { callback(); },
        });
      },
    });
    assert.deepEqual(injected, ['plugins.bundle.config', 'sidebar.right.pane.tab', 'conversation.input.right', 'conversation.view', 'main', 'sidebar.panellist']);
    assert.deepEqual(registered.map(x => [x.options.name, x.options.id ?? x.options.key]), [
      ['plugins.bundle.config', 'dsh-preset-enhance'],
      ['sidebar.right.pane.tab', 'preset-enhance-picker'],
      ['conversation.input.right', 'preset-enhance-picker'],
      ['conversation.view', 'preset-enhance-editor'], ['main', 'preset-enhance-editor'], ['sidebar.panellist', 'preset-enhance-editor'],
    ]);
    const requestSettings = registered[0].component();
    const requestForm = requestSettings.type(requestSettings.props);
    assert.equal(requestForm.type, SettingsForm);
    assert.equal(requestForm.children[0].type, SettingsValueField);
    assert.equal(requestForm.children[1].children[0].children[1], null);
    const reasoningSwitch = requestForm.children[1].children[1];
    assert.equal(reasoningSwitch.type, Switch);
    assert.equal(reasoningSwitch.props.checked, true);
    reasoningSwitch.props.onChange(false);
    assert.deepEqual(edits, [['chatFillMissingReasoning', 'false']]);
    overridden = true;
    const overriddenForm = requestSettings.type(requestSettings.props);
    const resetButton = overriddenForm.children[1].children[0].children[1];
    assert.equal(resetButton.type, Button);
    assert.equal(resetButton.children[0], '恢复继承值');
    resetButton.props.onClick();
    assert.deepEqual(resets, [['chatFillMissingReasoning']]);
    const rightEntry = registered.find(entry => entry.options.name === 'sidebar.right.pane.tab');
    const picker = rightEntry.component({ sessionId: 'conversation-session' });
    picker.props.openWorkbench();
    assert.deepEqual(panels, [registered.find(entry => entry.options.name === 'main').options.key]);
    const inputEntry = registered.find(entry => entry.options.name === 'conversation.input.right');
    const composer = inputEntry.component({ sessionId: 'conversation-session' });
    const button = composer.type(composer.props);
    assert.equal(button.type, Button);
    assert.equal(button.props.disabled, false);
    button.props.onClick();
    mountedSession = 'another-session';
    assert.equal(composer.type(composer.props).props.disabled, true);
    button.props.onClick();
    assert.deepEqual(opened, [{ kind: tabs[0].kind, options: { destination: 'sidebar' } }]);
    assert.equal(pickerStyle.href, '/preset-enhance/preset-picker.css');

    const conversationEntry = registered.find(entry => entry.options.name === 'conversation.view');
    assert.equal(conversationEntry.options.inject, undefined);
    const conversationFrame = conversationEntry.component({
      sessionId: 'conversation-session',
      useSessions(selector) { return selector({ current: 'other-session' }); },
    });
    assert.equal(conversationFrame.type, 'div');
    assert.equal(conversationFrame.props['data-preset-enhance-frame-host'], '');
    const frame = registered.find(entry => entry.options.name === 'main').component({
      useSessions(selector) { return selector({ current: 'current-session' }); },
    });
    assert.equal(frame.type, 'div');
    assert.equal(frame.props['data-preset-enhance-frame-host'], '');
    assert.equal(rootAttributes.has('data-preset-enhance-workbench'), false);
    assert.equal(styles.length, 1);
    assert.match(styles[0].textContent, /data-width-handle/);
    assert.match(styles[0].textContent, /data-conversation-content/);
    assert.doesNotMatch(styles[0].textContent, /data-side|html\[/);
    assert.equal(conversationFrame.props['data-preset-enhance-frame-host'], '');
    assert.match(styles[0].textContent, /display:none!important/);

    cleanups.shift()();
    assert.equal(rootAttributes.has('data-preset-enhance-workbench'), false);
    cleanups.shift()();
    assert.equal(rootAttributes.has('data-preset-enhance-workbench'), false);
    assert.equal(styles.length, 0);
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});

test('preset mode composition inherits standard tools while replacing its persona', () => {
  const standard = [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    '    prefix: coding',
    '    includeRuntimeContext: true',
    '- id: filesystem',
    "  name: '@deepseek-ai/dsh-tool-fs'",
    '  config:',
    '    root: .',
    '',
  ].join('\n');
  const generated = buildPresetModeComposition(standard);
  assert.match(generated, /prefix: ''/);
  assert.match(generated, /complete: true/);
  assert.match(generated, /includeRuntimeContext: false/);
  assert.match(generated, /name: '@deepseek-ai\/dsh-tool-fs'/);
  assert.doesNotMatch(generated, /prefix: coding/);
  assert.match(generated, /name: dsh-preset-enhance\/mode/);
});

test('tool policies apply to every mode and session overrides take effect on the next request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-tools-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    let guard;
    const session = { id: 's', header: { agentPreset: 'standard' }, snapshotEvents: () => [] };
    await store.transaction(state => {
      state.modeToolPolicies.standard = { shell: false, read: true };
    });
    const ctx = {
      sessions: { get: id => id === 's' ? session : undefined },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: () => () => {} },
      tools: { guard: fn => { guard = fn; return () => {}; } },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        calls.push(options);
        yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const request = () => ({ sessionId: 's', provider: 'mock', model: 'mock',
      messages: [msg('u', 'user', 'hello')],
      tools: [{ name: 'shell', description: 'shell' }, { name: 'read', description: 'read' }] });
    for await (const _ of ctx.llm.stream(request())) {}
    assert.deepEqual(calls[0].tools.map(tool => tool.name), ['read']);
    assert.match(guard({ name: 'shell', agent: { session } }), /已在预设工作台中关闭/);
    assert.equal(guard({ name: 'read', agent: { session } }), undefined);

    await store.transaction(state => {
      state.sessionToolPolicies.s = { shell: true, read: false };
      state.revision++;
    });
    for await (const _ of ctx.llm.stream(request())) {}
    assert.deepEqual(calls[1].tools.map(tool => tool.name), ['shell']);
    assert.equal(guard({ name: 'shell', agent: { session } }), undefined);
    assert.match(guard({ name: 'read', agent: { session } }), /已在预设工作台中关闭/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('/preset toggles injection for the current session without sending a model message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-command-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {};
    let command;
    const session = { id: 's', header: { agentPreset: 'standard' }, snapshotEvents: () => [] };
    await store.transaction(state => {
      state.presets.push({ id: 'p', name: 'Command preset', preset: { prompts: [] } });
      state.defaultPresetId = 'p';
    });
    const ctx = {
      sessions: { get: id => id === 's' ? session : undefined },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: () => () => {} },
      commands: { register: definition => { command = definition; return () => {}; } },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {}) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    assert.equal(command.name, 'preset');
    assert.match((await command.handler({ rawInput: 'on', agent: { session } })).text, /已开启/);
    assert.equal((await store.read()).bindings.s.enabled, true);
    assert.match((await command.handler({ rawInput: 'status', agent: { session } })).text, /已开启/);
    assert.match((await command.handler({ rawInput: '', agent: { session } })).text, /已关闭/);
    assert.equal((await store.read()).bindings.s.enabled, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('auto-enabled modes only affect conversations created after the mode was selected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-mode-time-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    await store.transaction(state => {
      state.presets.push({ id: 'p', name: 'Auto', preset: { prompts: [{ identifier: 'p', role: 'system', content: 'AUTO' }] } });
      state.defaultPresetId = 'p';
      state.autoEnableModes.push('standard');
      state.autoEnableSince.standard = 100;
    });
    const sessions = {
      old: { id: 'old', header: { agentPreset: 'standard', createdAt: 99 }, snapshotEvents: () => [] },
      fresh: { id: 'fresh', header: { agentPreset: 'standard', createdAt: 100 }, snapshotEvents: () => [] },
    };
    const ctx = {
      sessions: { get: id => sessions[id] },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: () => () => {} },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        calls.push(options);
        yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    for (const sessionId of ['old', 'fresh']) {
      for await (const _ of ctx.llm.stream({ sessionId, provider: 'mock', model: 'mock',
        messages: [msg('u', 'user', 'hello')] })) {}
    }
    assert.deepEqual(calls[0].messages.map(item => item.content[0].text), ['hello']);
    assert.deepEqual(calls[1].messages.map(item => item.content[0].text), ['AUTO', 'hello']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('a preset can remove or retain the DSH system prompt in other modes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-system-toggle-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    await store.transaction(state => {
      state.presets.push({
        id: 'p', name: 'Auto',
        preset: {
          dsh_system_prompt_enabled: false,
          prompts: [{ identifier: 'p', role: 'system', content: 'PRESET' }],
        },
      });
      state.defaultPresetId = 'p';
      state.selectedPresetId = 'p';
      state.autoEnableModes.push('standard');
      state.autoEnableSince.standard = 0;
    });
    const sessions = {
      off: { id: 'off', header: { agentPreset: 'standard', createdAt: 1 }, snapshotEvents: () => [] },
      on: { id: 'on', header: { agentPreset: 'standard', createdAt: 2 }, snapshotEvents: () => [] },
    };
    const ctx = {
      sessions: { get: id => sessions[id] },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: () => () => {} },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        calls.push(options);
        yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const system = {
      id: 'dsh-system', role: 'system', content: [{ type: 'text', text: 'DSH SYSTEM' }],
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
    };
    const runtime = {
      id: 'dsh-runtime', role: 'user', content: [{ type: 'text', text: 'DSH RUNTIME' }],
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt', form: 'snapshot' },
    };
    const request = sessionId => ({ sessionId, provider: 'mock', model: 'mock',
      messages: [system, runtime, msg('u', 'user', 'hello')] });

    for await (const _ of ctx.llm.stream(request('off'))) {}
    assert.deepEqual(calls[0].messages.map(message => message.content[0].text), ['PRESET', 'hello']);

    await store.transaction(state => {
      state.presets[0].preset.dsh_system_prompt_enabled = true;
      state.revision++;
    });
    for await (const _ of ctx.llm.stream(request('on'))) {}
    // The two leading system messages (the preset's own prompt and the retained DSH
    // system prompt) are merged into one ordered message. The host's Messages serializer
    // keeps only the LAST leading system snapshot (protocols/messages/serialize.ts:83-95),
    // so leaving them split would silently drop the preset prompt on a Messages
    // connection - and on the chat path reached by rerouting an official Messages request.
    assert.deepEqual(calls[1].messages.map(message => message.content[0].text),
      ['PRESET\n\nDSH SYSTEM', 'DSH RUNTIME', 'hello']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('system prompt toggle filters durable DSH history in requests and previews without changing the session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-durable-system-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    const preset = { prompts: [{ identifier: 'p', role: 'system', content: 'PRESET' }] };
    await store.transaction(state => {
      state.presets.push({ id: 'p', preset });
      for (const id of ['standard', AGENT_PRESET_ID]) state.bindings[id] = { enabled: true, presetId: 'p' };
    });
    const owned = (id, role, text, source) => ({ ...msg(id, role, text), source });
    const history = [
      owned('old-system', 'system', 'OLD SYSTEM', { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }),
      msg('human', 'user', 'Current runtime context. This is a real user message.'),
      owned('old-runtime', 'user', 'OLD RUNTIME', { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt', form: 'snapshot' }),
      msg('answer', 'assistant', 'reply'),
      owned('new-system', 'system', 'NEW SYSTEM', { kind: 'system-prompt' }),
      owned('new-runtime', 'user', 'NEW RUNTIME', { kind: 'runtime-context', form: 'snapshot', sections: [] }),
      owned('cleared', 'user', 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.', { kind: 'runtime-context' }),
      owned('other-plugin', 'user', 'OTHER', { kind: 'plugin', plugin: 'other-plugin' }),
    ];
    const original = structuredClone(history);
    const sessions = Object.fromEntries(['standard', AGENT_PRESET_ID].map(id => [id, {
      id, header: { agentPreset: id }, snapshotEvents: () => [], deriveMessages: () => history,
    }]));
    let apiHandler;
    const ctx = {
      sessions: { get: id => sessions[id] },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: definition => {
        if (definition.path === '/preset-enhance/api') apiHandler = definition.handler;
        return () => {};
      } },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        calls.push(options);
        yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    // Repeat the disabled request to exercise cached compilation, then re-enable
    // in the same conversation: filtering must never rewrite durable history.
    for (const enabled of [true, false, false, true]) {
      await store.transaction(state => {
        state.presets[0].preset.dsh_system_prompt_enabled = enabled;
        state.revision++;
      });
      for (const sessionId of ['standard', AGENT_PRESET_ID]) {
        const stripped = !enabled || sessionId === AGENT_PRESET_ID;
        const kept = stripped ? [history[1], history[3], history[7]] : history;
        for await (const _ of ctx.llm.stream({ sessionId, provider: 'mock', model: 'mock', messages: history })) {}
        const expected = ['PRESET', ...kept.map(m => m.content[0].text)];
        if (!stripped) expected.splice(0, 2, 'PRESET\n\nOLD SYSTEM');
        assert.deepEqual(calls.at(-1).messages.map(m => m.content[0].text), expected);

        const req = Readable.from([JSON.stringify({ action: 'preview', sessionId,
          preset: { ...preset, dsh_system_prompt_enabled: enabled } })]);
        Object.assign(req, { method: 'POST', url: '/preset-enhance/api',
          headers: { 'content-type': 'application/json', host: 'localhost' } });
        let status, preview;
        await apiHandler(req, { writeHead: value => { status = value; },
          end: value => { preview = JSON.parse(String(value)); } });
        assert.equal(status, 200, preview?.error);
        assert.deepEqual(preview.messages, calls.at(-1).messages, 'preview includes the same system-message adaptation as dispatch');
        assert.deepEqual(history, original);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('selecting a preset rebinds only the current session and drops the previous preset cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-switch-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file), listeners = {}, calls = [];
    await store.transaction(state => {
      state.presets = ['A', 'B'].map((id, index) => ({ id, name: id, preset: {
        prompts: [{ identifier: 'p', role: 'system', content: `${id}:{{incvar::count}}:{{user}}` }],
        prompt_order: [{ character_id: index + 1, order: [{ identifier: 'p', enabled: true }] }],
      } }));
      state.selectedPresetId = state.defaultPresetId = 'A';
      for (const id of ['s', 'other', 'disabled']) state.bindings[id] = {
        enabled: id !== 'disabled', presetId: 'A', characterId: 1,
        values: { user: 'Alice' }, markers: { custom: 'keep' },
      };
    });
    const sessions = Object.fromEntries(['s', 'other', 'disabled', 'fresh'].map(id => [id, {
      id, header: { agentPreset: AGENT_PRESET_ID }, snapshotEvents: () => [],
    }]));
    let apiHandler;
    const ctx = {
      sessions: { get: id => sessions[id] }, on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(), webServer: { register: definition => {
        if (definition.path === '/preset-enhance/api') apiHandler = definition.handler;
        return () => {};
      } },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        calls.push(options); yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const send = async (sessionId = 's') => {
      for await (const _ of ctx.llm.stream({ sessionId, provider: 'mock', model: 'mock',
        messages: [msg('u', 'user', 'hello')] })) {}
      return calls.at(-1).messages[0].content[0].text;
    };
    const post = async (body, sessionId = '') => {
      const req = Readable.from([JSON.stringify({ revision: (await store.read()).revision, ...body })]);
      Object.assign(req, { method: 'POST', url: '/preset-enhance/api?sessionId=' + encodeURIComponent(sessionId),
        headers: { 'content-type': 'application/json', host: 'localhost' } });
      let status, result;
      await apiHandler(req, { writeHead: value => { status = value; }, end: value => { result = JSON.parse(String(value)); } });
      assert.equal(status, 200, result?.error);
      return result;
    };
    assert.equal(await send(), 'A:1:Alice');
    assert.equal(await send(), 'A:1:Alice');
    await post({ action: 'select-preset', id: 'B', sessionId: 's' });
    const switched = await store.read();
    assert.equal(switched.sessions.s, undefined);
    assert.deepEqual(switched.bindings.s, { enabled: true, presetId: 'B', characterId: null,
      values: { user: 'Alice' }, markers: { custom: 'keep' } });
    assert.equal(switched.bindings.other.presetId, 'A');
    assert.equal(await send(), 'B:1:Alice');
    assert.equal(await send(), 'B:1:Alice');
    assert.equal(await send('other'), 'A:1:Alice');

    // A sidebar-only choice changes the default, not an existing conversation.
    await post({ action: 'select-preset', id: 'A' });
    assert.equal(await send(), 'B:1:Alice');
    await post({ action: 'select-preset', id: 'B', sessionId: 'disabled' });
    assert.equal((await new PresetStore(file).read()).bindings.disabled.enabled, false);
    assert.equal(await send('disabled'), 'hello');
    await post({ action: 'select-preset', id: 'B', sessionId: 'fresh' });
    assert.equal(await send('fresh'), 'B:1:User');

    // Explicit Apply also switches the preset without carrying its old macro cache.
    await post({ action: 'bind', sessionId: 's', binding: { ...switched.bindings.s, presetId: 'A' } });
    assert.equal(await send(), 'A:1:Alice');
    const presetB = (await store.read()).presets.find(record => record.id === 'B').preset;
    for (const body of [
      { action: 'set-default', id: 'B' },
      { action: 'save', id: 'B', name: 'Updated B', preset: presetB },
      { action: 'import', name: 'Imported B', document: presetB },
    ]) {
      // The editor carries session context on the URL for global save/import actions.
      const result = await post(body, 's');
      const current = await new PresetStore(file).read();
      assert.equal(current.selectedPresetId, result.id);
      assert.equal(current.bindings.s.presetId, result.id);
      assert.equal(result.binding.presetId, result.id);
      assert.equal(current.bindings.other.presetId, 'A');
      assert.match(await send(), /^B:\d+:Alice$/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('mode defaults and picker writes resolve the first request independently per session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mode-picker-'));
  const file = join(dir, 'state.json');
  const store = new PresetStore(file);
  const listeners = {};
  const calls = [];
  const sessions = new Map([
    ['standard', { id: 'standard', header: { agentPreset: 'standard' } }],
    ['fresh', { id: 'fresh', header: { agentPreset: 'st-preset' } }],
    ['custom', { id: 'custom', header: { agentPreset: 'plugin-mode' } }],
  ]);
  const disposers = [];
  let api;
  const ctx = {
    sessions: { get: id => sessions.get(id) },
    agentPresets: { list: async () => ['standard', 'st-preset', 'plugin-mode'].map(id => ({ id, name: id })) },
    on: (name, fn) => { listeners[name] = fn; },
    effect(setup) { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose); },
    webServer: { register(definition) {
      if (definition.path === '/preset-enhance/api') api = definition.handler;
      return () => {};
    } },
    llm: { stream: options => listeners['llm/stream'](options, async function* () { calls.push(options); }) },
  };
  try {
    await store.transaction(state => {
      state.selectedPresetId = 'A';
      state.autoEnableModes.push('standard');
      state.presets = ['A', 'B', 'C'].map(id => ({ id, name: id, preset: { prompts: [
        { identifier: 'p', role: 'system', content: 'Opening ' + id },
        { identifier: 'chatHistory', role: 'user', marker: true },
      ] } }));
    });
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, 'modes') });
    const request = async (query = '', body, expected = 200) => {
      const req = Readable.from(body ? [JSON.stringify({ revision: (await store.read()).revision, ...body })] : []);
      Object.assign(req, { url: '/preset-enhance/api' + query, method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', host: 'localhost' } });
      let status, result;
      await api(req, { writeHead: code => { status = code; }, end: value => { result = JSON.parse(String(value)); } });
      assert.equal(status, expected, result?.error);
      return result;
    };
    const setDefault = (modeId, presetId) => request('', { action: 'save-mode-default', modeId, presetId });
    const select = (sessionId, presetId, expected) => request('', { action: 'select-session-preset', sessionId, presetId }, expected);
    const readPicker = sessionId => request('?picker&sessionId=' + sessionId);
    const send = async sessionId => {
      for await (const _ of ctx.llm.stream({ sessionId, provider: 'mock', model: 'mock', messages: [msg('u', 'user', 'hi')] })) {}
      return calls.at(-1).messages[0].content[0].text;
    };
    await setDefault('standard', 'B');
    await setDefault('plugin-mode', 'C');
    assert.deepEqual((await new PresetStore(file).read()).modeDefaultPresets, { standard: 'B', 'plugin-mode': 'C' });
    assert.equal((await readPicker('standard')).preview.entries[0].text, 'Opening B');
    assert.equal((await readPicker('custom')).enabled, false);
    assert.deepEqual((await store.read()).bindings, {}, 'read-only preview does not bind');
    await select('missing', 'C', 400);
    await select('standard', 'C');
    assert.equal(await send('standard'), 'Opening C');
    assert.equal(await send('standard'), 'Opening C');
    const retained = sessions.get('standard');
    sessions.delete('standard');
    assert.equal((await readPicker('standard')).presetId, 'C', 'a saved binding remains visible when the host temporarily releases the session');
    sessions.set('standard', retained);
    assert.equal(await send('fresh'), 'Opening A');
    assert.equal(await send('custom'), 'hi');
    await select('custom', 'B');
    assert.equal(await send('custom'), 'Opening B');
    assert.equal(await send('custom'), 'Opening B');
    assert.equal((await store.read()).selectedPresetId, 'A');
    await select('standard', null);
    assert.equal(await send('standard'), 'Opening B');
    await request('', { action: 'delete-preset', id: 'B' });
    assert.deepEqual((await store.read()).modeDefaultPresets, { 'plugin-mode': 'C' });
  } finally {
    await Promise.all(disposers.map(dispose => dispose()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('tool catalogs are resolved independently for every built-in and plugin-provided mode', async () => {
  const mounted = [];
  const ctx = {
    agentPresets: {
      standingKeyFor: async id => {
        mounted.push(id);
        if (id === 'mount-fails') throw new Error('plugin dependency unavailable');
        return 'scope:' + id;
      },
    },
    tools: {
      schemas: scope => scope === 'scope:standard'
        ? [{ name: 'shell', description: 'Shell' }, { name: 'read', description: 'Read' }]
        : [{ name: 'plugin.custom', description: 'Third-party tool' }],
    },
  };
  const modes = [
    { id: 'standard', name: 'Standard' },
    { id: 'third-party-mode', name: 'Plugin mode' },
    { id: 'declared-broken', name: 'Broken', broken: 'invalid composition' },
    { id: 'mount-fails', name: 'Mount fails' },
  ];
  const result = await discoverModeToolCatalogs(ctx, modes);
  assert.deepEqual(mounted, ['standard', 'third-party-mode', 'mount-fails']);
  assert.deepEqual(result.catalogs.standard.map(tool => tool.name), ['read', 'shell']);
  assert.deepEqual(result.catalogs['third-party-mode'].map(tool => tool.name), ['plugin.custom']);
  assert.equal(result.errors['declared-broken'], 'invalid composition');
  assert.equal(result.errors['mount-fails'], 'plugin dependency unavailable');
});

test('saved imports are global and the last library selection survives reopening', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-selection-'));
  try {
    const file = join(dir, 'state.json'), listeners = {};
    let apiHandler;
    const ctx = {
      sessions: { get: () => undefined },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => fn(),
      webServer: { register: definition => {
        if (definition.path === '/preset-enhance/api') apiHandler = definition.handler;
        return () => {};
      } },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {}) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const postRaw = async body => {
      const req = Readable.from([JSON.stringify(body)]);
      req.method = 'POST';
      req.url = '/preset-enhance/api';
      req.headers = { 'content-type': 'application/json', host: 'localhost' };
      let statusCode, payload;
      const res = {
        writeHead(code) { statusCode = code; },
        end(value) { payload = JSON.parse(String(value)); },
      };
      await apiHandler(req, res);
      return { statusCode, payload };
    };
    const post = async body => {
      const { statusCode, payload } = await postRaw(body);
      assert.equal(statusCode, 200, payload?.error);
      return payload;
    };
    const preset = {
      prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' }],
      prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
    };
    const first = await post({ revision: 0, action: 'save', name: 'A', preset });
    const second = await post({ revision: 1, action: 'save', name: 'B', preset });
    await post({ revision: 2, action: 'select-preset', id: first.id });
    await post({ revision: 3, action: 'save-deepseek-beta', enabled: true, forcePrefill: true, toolCalls: true, extractOutput: true, removeNonOfficialTools: false, postToolPrefixMode: 'custom', postToolPrefixText: 'Review results' });

    const reopened = await new PresetStore(file).read();
    assert.deepEqual(reopened.presets.map(item => item.name), ['A', 'B']);
    assert.equal(reopened.selectedPresetId, first.id);
    assert.equal(reopened.defaultPresetId, first.id);
    assert.equal(reopened.deepseekBetaPrefix, true);
    assert.equal(reopened.forcePrefill, true);
    assert.equal(reopened.prefixToolCalls, true);
    assert.equal(reopened.prefixOutputExtraction, true);
    assert.equal(reopened.postToolPrefixMode, 'custom');
    assert.equal(reopened.postToolPrefixText, 'Review results');
    assert.equal(reopened.prefixNonOfficialRemoveTools, false);
    assert.equal(Object.hasOwn(reopened, 'prefixRelayUrl'), false);
    assert.notEqual(first.id, second.id);

    const rejected = await postRaw({
      revision: reopened.revision,
      action: 'save-deepseek-beta',
      enabled: true,
      removeNonOfficialTools: null,
    });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.payload.error, /工具移除开关/);
    assert.equal((await new PresetStore(file).read()).prefixNonOfficialRemoveTools, false);

    for (const invalid of [{ postToolPrefixMode: 'unknown' }, { postToolPrefixText: null }, { forcePrefill: 'yes' }]) {
      const response = await postRaw({ revision: reopened.revision,
        action: 'save-deepseek-beta', enabled: true, ...invalid });
      assert.equal(response.statusCode, 400);
      assert.equal((await new PresetStore(file).read()).postToolPrefixText, 'Review results');
      assert.equal((await new PresetStore(file).read()).forcePrefill, true);
    }


    // A save that started from an older revision must not clobber another window's commit.
    const stale = await postRaw({ revision: 0, action: 'save', id: first.id, name: 'A', preset });
    assert.equal(stale.statusCode, 400);
    assert.match(stale.payload.error, /其他窗口更新/);
    const retried = await postRaw({ revision: reopened.revision, baseVersion: null,
      action: 'save', id: first.id, name: 'stale draft', preset });
    assert.equal(retried.statusCode, 400);
    assert.match(retried.payload.error, /保留草稿/);
    assert.equal((await new PresetStore(file).read()).presets.find(p => p.id === first.id).name, 'A');


    const external = new PresetStore(file);
    await external.transaction(state => {
      state.bindings.bound = {
        enabled: true,
        presetId: first.id,
        characterId: 100001,
        values: { user: 'User' },
        markers: {},
      };
      state.sessions.bound = { presetId: first.id, key: 'stale' };
      state.revision++;
    });
    const deleted = await post({ revision: 5, action: 'delete-preset', id: first.id });
    assert.equal(deleted.id, second.id);
    const afterFirstDelete = await external.read();
    assert.deepEqual(afterFirstDelete.presets.map(item => item.name), ['B']);
    assert.equal(afterFirstDelete.selectedPresetId, second.id);
    assert.equal(afterFirstDelete.defaultPresetId, second.id);
    assert.equal(afterFirstDelete.bindings.bound.enabled, true);
    assert.equal(afterFirstDelete.bindings.bound.presetId, second.id);
    assert.equal(afterFirstDelete.bindings.bound.characterId, null);
    assert.equal(afterFirstDelete.sessions.bound, undefined);

    const deletedLast = await post({ revision: 6, action: 'delete-preset', id: second.id });
    assert.equal(deletedLast.id, null);
    const empty = await external.read();
    assert.equal(empty.presets.length, 0);
    assert.equal(empty.selectedPresetId, null);
    assert.equal(empty.defaultPresetId, null);
    assert.equal(empty.bindings.bound.enabled, false);
    assert.equal(empty.bindings.bound.presetId, '');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('negative order and trailing ordered assistant compile as a prefix', () => {
  const preset = {
    prompts: [
      { identifier: 'chatHistory', marker: true, role: 'user' },
      { identifier: 'negative', role: 'system', content: '', injection_order: -999 },
      { identifier: 'prefix', role: 'model', content: '<think>continue here' },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'chatHistory', enabled: true },
      { identifier: 'negative', enabled: true },
      { identifier: 'prefix', enabled: true },
    ] }],
  };
  const result = compilePreset(preset, [msg('u', 'user', 'hello')], { characterId: 100001 });
  assert.deepEqual(result.messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(result.assistantPrefix, {
    active: true,
    kind: 'ordered-prompt',
    messageId: 'preset:preview:prefix',
  });
  assert.match(result.warnings.at(-1), /assistant prefix/);

  const ordinary = compilePreset({ prompts: [] }, [
    { ...msg('a', 'assistant', 'answer'), source: { kind: 'model', provider: 'mock', model: 'mock' } },
  ]);
  assert.equal(ordinary.assistantPrefix.active, false);
});

test('prefill detection ignores trailing placeholders instead of the assistant prefill', () => {
  // An empty marker or a blank prompt at the end of the order produces no message at all, so it must
  // not hide the assistant prefill in front of it. Tavern markers are content-bearing: chatHistory
  // stands for the conversation, which makes the final message the chat's rather than the preset's.
  const system = { identifier: 'sys', role: 'system', content: 'S' };
  const history = { identifier: 'chatHistory', marker: true, role: 'user' };
  const prefill = { identifier: 'prefix', role: 'assistant', content: '好的现在我是猫' };
  const presetOf = (order, prompts) => ({
    prompts,
    prompt_order: [{ character_id: 100001, order: order.map(identifier => ({ identifier, enabled: true })) }],
  });
  const chat = [msg('u', 'user', 'hello')];
  const cases = [
    ['trailing empty marker', presetOf(['sys', 'chatHistory', 'prefix', 'empty'], [system, history, prefill, { identifier: 'empty', role: 'system', marker: true }]), 'assistant'],
    ['prefill closes the order', presetOf(['sys', 'chatHistory', 'prefix'], [system, history, prefill]), 'assistant'],
    ['trailing blank content', presetOf(['sys', 'chatHistory', 'prefix', 'blank'], [system, history, prefill, { identifier: 'blank', role: 'system', content: '   ' }]), 'assistant'],
    ['trailing depth injection', presetOf(['sys', 'chatHistory', 'prefix', 'deep'], [system, history, prefill, { identifier: 'deep', role: 'system', content: 'deep', injection_position: 1 }]), 'assistant'],
    ['chatHistory closes the order', presetOf(['sys', 'prefix', 'chatHistory'], [system, prefill, history]), 'other'],
    ['trailing real system text', presetOf(['sys', 'chatHistory', 'prefix', 'tail'], [system, history, prefill, { identifier: 'tail', role: 'system', content: 'real' }]), 'other'],
    ['no chatHistory marker', presetOf(['sys', 'prefix'], [system, prefill]), 'other'],
  ];
  for (const [name, preset, expected] of cases) {
    assert.equal(lastContentRole(preset, 100001), expected, name);
    // The workbench badge and the request path must agree on every shape.
    assert.equal(compilePreset(preset, chat, { characterId: 100001 }).assistantPrefix.active, expected === 'assistant', name + ': compile');
  }

  // A marker does carry content when the caller supplies its text, so it can then be the final message.
  const marker = presetOf(['sys', 'chatHistory', 'prefix', 'worldInfoAfter'],
    [system, history, prefill, { identifier: 'worldInfoAfter', marker: true, role: 'system' }]);
  assert.equal(lastContentRole(marker, 100001), 'assistant');
  assert.equal(lastContentRole(marker, 100001, { worldInfoAfter: 'lore' }), 'other');
  assert.equal(compilePreset(marker, chat, { characterId: 100001, markers: { worldInfoAfter: 'lore' } }).assistantPrefix.active, false);
});

test('the forced prefill switch fills in the last assistant preset entry', () => {
  // Manual fallback: the order may close with system prompts or markers, so take the last assistant
  // entry the preset itself declares and move it to the end.
  const system = { identifier: 'sys', role: 'system', content: 'S' };
  const history = { identifier: 'chatHistory', marker: true, role: 'user' };
  const prefill = { identifier: 'prefix', role: 'assistant', content: '好的现在我是猫' };
  const presetOf = (order, prompts) => ({
    prompts,
    prompt_order: [{ character_id: 100001, order: order.map(identifier => ({ identifier, enabled: true })) }],
  });
  const chat = [msg('u', 'user', 'hello')];
  const trailing = presetOf(['sys', 'chatHistory', 'prefix', 'tail'],
    [system, history, prefill, { identifier: 'tail', role: 'system', content: '真正内容' }]);

  assert.equal(compilePreset(trailing, chat, { characterId: 100001 }).assistantPrefix.active, false);
  const forced = compilePreset(trailing, chat, { characterId: 100001, forcePrefill: true });
  assert.equal(forced.assistantPrefix.active, true);
  assert.deepEqual(forced.messages.map(message => message.role), ['system', 'user', 'system', 'assistant']);
  assert.match(forced.messages.at(-1).content[0].text, /好的现在我是猫/);
  assert.match(forced.warnings.join('\n'), /强制启用预填充/);

  // Assistant text a Tavern marker injects is never adopted as the prefill.
  const marked = presetOf(['sys', 'chatHistory', 'prefix', 'marker'],
    [system, history, prefill, { identifier: 'marker', marker: true, role: 'assistant' }]);
  const adopted = compilePreset(marked, chat, { characterId: 100001, forcePrefill: true, markers: { marker: '标记里的助手文本' } });
  assert.equal(adopted.assistantPrefix.active, true);
  assert.equal(adopted.messages.at(-1).content[0].text, '好的现在我是猫');

  // Nothing to adopt: the request stays ordinary.
  const noAssistant = presetOf(['sys', 'chatHistory', 'tail'],
    [system, history, { identifier: 'tail', role: 'system', content: 'x' }]);
  assert.equal(compilePreset(noAssistant, chat, { characterId: 100001, forcePrefill: true }).assistantPrefix.active, false);
});

test('the dynamic prefill marker supplies the trailing continuation instead of injecting in place', () => {
  // The one entry exempt from injection: its rendered text becomes the final assistant message, so
  // the prefill can change per request through the marker value without reordering the preset.
  const system = { identifier: 'sys', role: 'system', content: 'S' };
  const history = { identifier: 'chatHistory', marker: true, role: 'user' };
  const dynamic = { identifier: DYNAMIC_PREFILL_ID, marker: true, role: 'assistant', content: '默认续写' };
  const trailing = { identifier: 'tail', role: 'system', content: '结尾系统条目' };
  const preset = {
    prompts: [system, history, dynamic, trailing],
    prompt_order: [{ character_id: 100001, order: [system, history, dynamic, trailing]
      .map(prompt => ({ identifier: prompt.identifier, enabled: true })) }],
  };
  const chat = [msg('u', 'user', 'hello')];

  const fallback = compilePreset(preset, chat, { characterId: 100001 });
  assert.equal(fallback.assistantPrefix.active, true);
  assert.deepEqual(fallback.messages.map(message => message.role), ['system', 'user', 'system', 'assistant']);
  assert.equal(fallback.messages.at(-1).content[0].text, '默认续写');
  // The entry itself never appears where it sits in the order.
  assert.equal(fallback.messages.filter(message => message.content[0].text === '默认续写').length, 1);

  // Marker values drive it, so the continuation can differ per request.
  const first = compilePreset(preset, chat, { characterId: 100001, markers: { [DYNAMIC_PREFILL_ID]: '动态一' } });
  const second = compilePreset(preset, chat, { characterId: 100001, markers: { [DYNAMIC_PREFILL_ID]: '动态二' } });
  assert.equal(first.messages.at(-1).content[0].text, '动态一');
  assert.equal(second.messages.at(-1).content[0].text, '动态二');

  // It is appended after everything, so it outranks an earlier ordered assistant prompt.
  const overlapped = compilePreset({
    prompts: [system, history, { identifier: 'prefix', role: 'assistant', content: '前面的 assistant' }, dynamic],
    prompt_order: [{ character_id: 100001, order: ['sys', 'chatHistory', 'prefix', DYNAMIC_PREFILL_ID]
      .map(identifier => ({ identifier, enabled: true })) }],
  }, chat, { characterId: 100001, markers: { [DYNAMIC_PREFILL_ID]: '最终动态' } });
  assert.deepEqual(overlapped.messages.map(message => message.role), ['system', 'user', 'assistant', 'assistant']);
  assert.equal(overlapped.messages.at(-1).content[0].text, '最终动态');

  // Without text it contributes nothing at all.
  const emptied = compilePreset({
    prompts: [system, history, { ...dynamic, content: '' }, trailing],
    prompt_order: [{ character_id: 100001, order: ['sys', 'chatHistory', DYNAMIC_PREFILL_ID, 'tail']
      .map(identifier => ({ identifier, enabled: true })) }],
  }, chat, { characterId: 100001 });
  assert.equal(emptied.assistantPrefix.active, false);
  assert.deepEqual(emptied.messages.map(message => message.role), ['system', 'user', 'system']);

  // Detection agrees on every shape above.
  assert.equal(lastContentRole(preset, 100001), 'assistant');
  assert.equal(lastContentRole({ ...preset, prompts: [system, history, { ...dynamic, content: '' }, trailing] }, 100001), 'other');
});

test('preset context files validate their type, bytes and sources', () => {
  const presetOf = contextFile => ({ prompts: [{ identifier: 'ctx', role: 'user', content: '', contextFile }] });
  const png = Buffer.from('png-bytes').toString('base64');
  assert.doesNotThrow(() => validatePreset(presetOf({ kind: 'image', mediaType: 'image/png', data: png })));
  assert.doesNotThrow(() => validatePreset(presetOf({ kind: 'file', mediaType: 'application/pdf', asset: 'a'.repeat(64) })));
  assert.throws(() => validatePreset(presetOf({ kind: 'image', mediaType: 'text/plain', data: png })), /不支持的类型/);
  assert.throws(() => validatePreset(presetOf({ kind: 'image', mediaType: 'image/png' })), /需要 data、asset 或 attachmentId/);
  assert.throws(() => validatePreset(presetOf({ kind: 'image', mediaType: 'image/png', data: 'not base64!!' })), /规范 base64/);
  assert.throws(() => validatePreset(presetOf({ kind: 'file', mediaType: 'application/pdf', asset: 'zz' })), /sha256/);
});

test('a context file compiles into an identity block and is never a text prefix', () => {
  const contextFile = { kind: 'image', mediaType: 'image/png', data: Buffer.from('png-bytes').toString('base64') };
  const preset = {
    prompts: [
      { identifier: 'chatHistory', marker: true, role: 'user' },
      { identifier: 'ctx', role: 'user', content: '看这张图', contextFile },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'chatHistory', enabled: true }, { identifier: 'ctx', enabled: true },
    ] }],
  };
  const compiled = compilePreset(preset, [msg('u', 'user', 'hi')], { characterId: 100001 });
  const ctxMessage = compiled.messages.find(message => message.id === 'preset:preview:ctx');
  // The text stays first and the block carries identity only, so no bytes enter the compiled result.
  assert.deepEqual(ctxMessage.content.map(block => block.type), ['text', PRESET_CONTEXT_BLOCK]);
  assert.equal(ctxMessage.content[1].identifier, 'ctx');
  assert.equal(ctxMessage.content[1].kind, 'image');
  assert.equal(JSON.stringify(compiled.messages).includes(contextFile.data), false, 'bytes must not reach the compiled result');

  // A context-only entry is content, so it must not be dropped.
  const contextOnly = compilePreset({
    ...preset,
    prompts: [preset.prompts[0], { identifier: 'ctx', role: 'user', contextFile }],
  }, [msg('u', 'user', 'hi')], { characterId: 100001 });
  const only = contextOnly.messages.find(message => message.id === 'preset:preview:ctx');
  assert.deepEqual(only.content.map(block => block.type), [PRESET_CONTEXT_BLOCK]);

  // Context files may only live on user entries: the host refuses images in any other role.
  assert.throws(() => compilePreset({
    ...preset,
    prompts: [preset.prompts[0], { identifier: 'ctx', role: 'assistant', content: '好的', contextFile }],
  }, [msg('u', 'user', 'hi')], { characterId: 100001 }), /角色必须是 user/);
  const forcedWithAttachment = compilePreset({
    prompts: [
      { identifier: 'prefix', role: 'assistant', content: 'Continue' },
      { identifier: 'ctx', role: 'user', content: 'Image context', contextFile },
      { identifier: 'last', role: 'system', content: 'Final instruction' },
    ],
    prompt_order: [{ character_id: 100001, order: ['prefix', 'ctx', 'last'].map(identifier => ({ identifier, enabled: true })) }],
  }, [], { characterId: 100001, forcePrefill: true });
  assert.equal(forcedWithAttachment.messages.at(-1).content[0].text, 'Continue');
  assert.equal(forcedWithAttachment.assistantPrefix.active, true);


});

test('preset context files are admitted through the host attachment service', async () => {
  const data = Buffer.from('png-bytes').toString('base64');
  const preset = { prompts: [{ identifier: 'ctx', role: 'user', content: '', contextFile: { kind: 'image', mediaType: 'image/png', data } }] };
  const messages = [{
    id: 'm', role: 'user', content: [
      { type: 'text', text: '看' },
      { type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index: 0, kind: 'image', mediaType: 'image/png' },
      // An image already in the conversation is not this plugin's to police.
      { type: 'image', attachment: { attachmentId: 'history-image' } },
    ],
  }];
  const calls = [];
  const admission = {
    admitPromptContent: async parts => {
      calls.push(parts);
      return parts.map(part => (part.type === 'image' && part.data !== undefined ? { type: 'image', attachment: { attachmentId: 'admitted-1' } } : part));
    },
  };
  const admitted = await materializePresetContext({ preset, messages, admission });
  assert.equal(calls.length, 1);
  assert.deepEqual(admitted.messages[0].content[1], { type: 'image', attachment: { attachmentId: 'admitted-1' } });
  assert.deepEqual(admitted.messages[0].content[2], { type: 'image', attachment: { attachmentId: 'history-image' } });
  assert.equal(admitted.imageCount, 1, 'only the injected image counts');
  assert.deepEqual(admitted.warnings, []);

  // Without admission the bytes cannot be sent: skip that block, keep the rest, and warn.
  const skipped = await materializePresetContext({ preset, messages, admission: undefined });
  assert.deepEqual(skipped.messages[0].content.map(block => block.type), ['text', 'image']);
  assert.equal(skipped.imageCount, 0);
  assert.match(skipped.warnings.join('\n'), /无法入库/);

  // Our own adapter can still upload the bytes: same shape as a user attachment, plus the payload
  // and a content-addressed identity so the Files upload is reused across turns.
  const inline = await materializePresetContext({ preset, messages, admission: undefined, allowInline: true });
  const inlineBlock = inline.messages[0].content[1];
  assert.equal(inlineBlock.type, 'image');
  assert.equal(inlineBlock.attachment.attachmentId, 'sha256:' + contextFileHash(Buffer.from('png-bytes')));
  assert.equal(inlineBlock.presetData, data);
  assert.equal(inline.imageCount, 1);
  assert.deepEqual(inline.warnings, []);
});

test('each fabricated call answers with its own result, and the calling turn can speak', () => {
  const preset = {
    prompts: [{
      identifier: 'multi', role: 'tool', content: 'fallback',
      reasoning: '要查两个城市。', call_text: '我同时查一下。',
      tool_calls: [
        { name: 'get_weather', arguments: { city: '北京' } },
        { name: 'get_weather', arguments: { city: '上海' } },
      ],
      tool_results: ['{"temp_c":-2}', '{"temp_c":11}'],
      tool_call_id: 'self',
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'multi', enabled: true }] }],
  };
  validatePreset(preset);
  const compiled = compilePreset(preset, [msg('u1', 'user', '对比两市')], { characterId: 100001 });
  const call = compiled.messages.find(message => message.content.some(block => block.type === 'tool-call'));
  // One assistant turn: thinking, spoken text, then both calls.
  assert.deepEqual(call.content.map(block => block.type), ['reasoning', 'text', 'tool-call', 'tool-call']);
  assert.equal(call.content[1].text, '我同时查一下。');
  const results = compiled.messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 2, 'one tool message per call');
  assert.deepEqual(results.map(message => message.content[0].text), ['{"temp_c":-2}', '{"temp_c":11}']);
  const callIds = call.content.filter(block => block.type === 'tool-call').map(block => block.id);
  assert.deepEqual(results.map(message => message.toolCallId), callIds, 'each result answers its own call');

  // Without tool_results every call reuses the shared body (unchanged behaviour).
  const shared = compilePreset({ ...preset, prompts: [{ ...preset.prompts[0], tool_results: undefined, content: 'same' }] },
    [msg('u1', 'user', 'x')], { characterId: 100001 });
  assert.deepEqual(shared.messages.filter(message => message.role === 'tool').map(message => message.content[0].text), ['same', 'same']);

  // A mismatched list is refused rather than silently mislabelled.
  assert.throws(() => validatePreset({ prompts: [{
    identifier: 'bad', role: 'tool', tool_calls: [{ name: 'a' }, { name: 'b' }], tool_results: ['only-one'],
  }] }), /必须一一对应/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'bad', role: 'tool', tool_calls: [{ name: 'a' }], tool_results: [1] }] }), /必须是文本数组/);
});

test('preset user prefix merges into the newest user message only', () => {
  const history = [
    msg('u1', 'user', 'older turn'),
    msg('a1', 'assistant', 'reply'),
    msg('u2', 'user', 'current turn'),
  ];
  const preset = { dsh_user_prefix: '需求如下：', prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }] };
  validatePreset(preset);
  const compiled = compilePreset(preset, history, { characterId: 100001 });
  const userRows = compiled.messages.filter(message => message.role === 'user');
  assert.equal(userRows.at(-1).content[0].text, '需求如下：\n\ncurrent turn', 'merged with a blank line');
  assert.equal(userRows[0].content[0].text, 'older turn', 'earlier turns are untouched');
  // The source history is not mutated, so a later request cannot accumulate the prefix.
  assert.equal(history[2].content[0].text, 'current turn');
  assert.throws(() => validatePreset({ ...preset, dsh_user_prefix: 5 }), /dsh_user_prefix 必须是文本/);
});

test('reasoning is emitted ahead of the message it belongs to', () => {
  const call = {
    identifier: 'lookup', role: 'tool', content: '{"temp":21}',
    reasoning: '用户问天气，先调用工具。',
    tool_calls: [{ name: 'get_weather', arguments: '{ }' }], tool_call_id: 'self',
  };
  validatePreset({ prompts: [call] });
  const compiled = compilePreset({ prompts: [call], prompt_order: [{ character_id: 100001, order: [{ identifier: 'lookup', enabled: true }] }] }, [], { characterId: 100001 });
  const assistant = compiled.messages.find(message => message.role === 'assistant');
  // Thinking must ride on the assistant turn that owns the call, ahead of the tool-call block.
  assert.deepEqual(assistant.content.map(block => block.type), ['reasoning', 'tool-call']);
  assert.equal(assistant.content[0].text, '用户问天气，先调用工具。');

  // A plain assistant entry gets thinking ahead of its text.
  const plain = compilePreset({
    prompts: [{ identifier: 'a', role: 'assistant', content: '好的', reasoning: '先想想。' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'a', enabled: true }] }],
  }, [], { characterId: 100001 });
  const row = plain.messages.find(message => message.role === 'assistant');
  assert.deepEqual(row.content.map(block => block.type), ['reasoning', 'text']);

  // Thinking on a role that cannot carry it is refused rather than silently dropped.
  assert.throws(() => validatePreset({ prompts: [{ identifier: 's', role: 'system', content: 'x', reasoning: 't' }] }), /角色必须是 assistant、model 或 tool/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'u', role: 'user', content: 'x', reasoning: 't' }] }), /角色必须是 assistant、model 或 tool/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'a', role: 'assistant', content: 'x', reasoning: 5 }] }), /reasoning 必须是文本/);
});

test('a tool entry fabricates a call and answers it with a compiler-minted id', () => {
  const history = [msg('h1', 'user', '查天气')];
  const preset = {
    prompts: [
      { identifier: 'chatHistory', marker: true, role: 'user' },
      { identifier: 'lookup', role: 'tool', content: '{"temp":21}', tool_calls: [{ name: 'get_weather', arguments: { city: '北京' } }], tool_call_id: 'self' },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'chatHistory', enabled: true }, { identifier: 'lookup', enabled: true },
    ] }],
  };
  validatePreset(preset);
  const compiled = compilePreset(preset, history, { characterId: 100001 });
  const call = compiled.messages.find(message => message.content.some(block => block.type === 'tool-call'));
  const result = compiled.messages.find(message => message.role === 'tool');
  assert.equal(call.role, 'assistant', 'the call is a normal assistant turn');
  assert.equal(result.toolCallId, call.content.find(block => block.type === 'tool-call').id, 'the result answers that exact call');
  assert.equal(compiled.messages.indexOf(result), compiled.messages.indexOf(call) + 1, 'a tool result directly follows its call');
  assert.equal(JSON.parse(call.content.find(block => block.type === 'tool-call').arguments).city, '北京', 'object arguments are serialized');
  assert.equal(result.content[0].text, '{"temp":21}');
  // The same preset + seed must produce the same id, so a retried request keeps its pairing.
  const again = compilePreset(preset, history, { characterId: 100001 });
  assert.equal(again.messages.find(message => message.role === 'tool').toolCallId, result.toolCallId);

  // Shape errors are refused instead of reaching the wire as an unpaired result.
  assert.throws(() => validatePreset({ prompts: [{ identifier: 't', role: 'tool', content: 'x' }] }), /需要 tool_calls/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 't', role: 'tool', marker: true, tool_calls: [{ name: 'a' }] }] }), /不能是标记条目/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 't', role: 'tool', content: 'x',
    tool_calls: [{ name: 'a', id: 'c1' }], tool_call_id: 'nope' }] }), /不匹配/);
  // Context files stay user-only, so a tool entry cannot smuggle an image into a result turn.
  assert.throws(() => validatePreset({ prompts: [{ identifier: 't', role: 'tool', content: 'x',
    tool_calls: [{ name: 'a' }], contextFiles: [{ kind: 'image', mediaType: 'image/png', data: 'AAAA' }] }] }), /角色必须是 user/);
});

test('image admission preserves reasoning and tool blocks and counts only admitted files', async () => {
  const data = Buffer.from('fictional').toString('base64');
  const preset = { prompts: [{ identifier: 'ctx', role: 'user', contextFiles: [
    { kind: 'image', mediaType: 'image/png', data },
    { kind: 'file', mediaType: 'text/plain', data },
  ] }] };
  const retained = [{ type: 'reasoning', text: 'fictional' }, { type: 'tool-call', id: 'call', name: 'example', arguments: {} }];
  const messages = [{ role: 'user', content: [retained[0],
    { type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index: 0, kind: 'image', mediaType: 'image/png' },
    retained[1], { type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index: 1, kind: 'file', mediaType: 'text/plain' }] }];
  const result = await materializePresetContext({ preset, messages, admission: {
    admitPromptContent: async parts => {
      assert.deepEqual(parts.map(part => part.type), ['image']);
      return [{ type: 'image', attachment: { attachmentId: 'fixture' } }];
    },
    admitEncodedFile: async () => { throw Error('refused'); },
  } });
  assert.deepEqual(result.messages[0].content, [retained[0], { type: 'image', attachment: { attachmentId: 'fixture' } }, retained[1]]);
  assert.equal(result.imageCount, 1);
  assert.equal(result.fileCount, 0);
});

test('context files are refused on non-user entries and non-user messages skip them', async () => {
  const data = Buffer.from('fictional').toString('base64');
  const file = { kind: 'image', mediaType: 'image/png', data };
  // The host refuses images outside user messages, so validation must not let the state exist.
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'sys', role: 'system', contextFiles: [file] }] }), /角色必须是 user/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'as', role: 'assistant', contextFile: file }] }), /角色必须是 user/);
  validatePreset({ prompts: [{ identifier: 'ok', role: 'user', contextFiles: [file] }] });
  validatePreset({ prompts: [{ identifier: 'plain', role: 'system', content: 'no files' }] });

  // Defense in depth: a hand-edited state file or an older package must not break the request.
  const preset = { prompts: [{ identifier: 'ctx', role: 'system', contextFiles: [file] }] };
  const messages = [{ id: 'm', role: 'system', content: [
    { type: 'text', text: 'keep me' },
    { type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index: 0, kind: 'image', mediaType: 'image/png' },
  ] }];
  let admitted = 0;
  const result = await materializePresetContext({ preset, messages, admission: {
    admitPromptContent: async () => { admitted += 1; return []; },
    admitEncodedFile: async () => null,
  } });
  assert.equal(admitted, 0, 'nothing is admitted for a non-user message');
  assert.deepEqual(result.messages[0].content, [{ type: 'text', text: 'keep me' }]);
  assert.equal(result.imageCount, 0);
  assert.match(result.warnings.join('\n'), /只接受 user 消息中的图片/);
});

test('images above the host per-message batch are admitted in batches instead of failing', async () => {
  const data = Buffer.from('fictional').toString('base64');
  const files = Array.from({ length: ADMIT_IMAGE_BATCH + 3 }, () => ({ kind: 'image', mediaType: 'image/png', data }));
  const preset = { prompts: [{ identifier: 'ctx', role: 'user', contextFiles: files }] };
  const blocks = files.map((_, index) => ({ type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index, kind: 'image', mediaType: 'image/png' }));
  const batches = [];
  const result = await materializePresetContext({ preset, messages: [{ id: 'm', role: 'user', content: blocks }], admission: {
    admitPromptContent: async parts => { batches.push(parts.length); return parts.map((_, index) => ({ type: 'image', attachment: { attachmentId: 'ref-' + (batches.length * 100 + index) } })); },
    admitEncodedFile: async () => null,
  } });
  assert.deepEqual(batches, [ADMIT_IMAGE_BATCH, 3], 'the batch is split at the host limit');
  assert.equal(result.imageCount, ADMIT_IMAGE_BATCH + 3);
});

test('a failed preset image batch does not discard successful batches', async () => {
  const data = Buffer.from('fictional').toString('base64');
  const files = Array.from({ length: ADMIT_IMAGE_BATCH + 1 }, () => ({ kind: 'image', mediaType: 'image/png', data }));
  const preset = { prompts: [{ identifier: 'ctx', role: 'user', contextFiles: files }] };
  const blocks = files.map((_, index) => ({ type: PRESET_CONTEXT_BLOCK, identifier: 'ctx', index, kind: 'image', mediaType: 'image/png' }));
  for (const allowInline of [false, true]) {
    const result = await materializePresetContext({ preset, allowInline, messages: [{ id: 'm', role: 'user', content: blocks }], admission: {
      admitPromptContent: async parts => {
        if (parts.length === 1) throw new Error('attachment rejected');
        return parts.map((_, index) => ({ type: 'image', attachment: { attachmentId: 'ref-' + index } }));
      },
      admitEncodedFile: async () => null,
    } });
    const parts = result.messages[0].content;
    assert.equal(result.imageCount, ADMIT_IMAGE_BATCH + Number(allowInline));
    assert.equal(parts[0].attachment.attachmentId, 'ref-0');
    assert.equal(parts[ADMIT_IMAGE_BATCH - 1].attachment.attachmentId, 'ref-' + (ADMIT_IMAGE_BATCH - 1));
    assert.equal(parts[ADMIT_IMAGE_BATCH]?.presetData, allowInline ? data : undefined);
    assert.ok(result.warnings.some(warning => warning.includes('attachment rejected')));
  }
});

test('the aggregate context budget counts base64, and a preset just under it still saves', () => {
  // The budget is measured on the stored base64 text, because that is what the 32 MiB request cap
  // counts: a decoded-byte budget would let a 24 MiB preset expand to 32 MiB and fail on the wire.
  const file = { kind: 'image', mediaType: 'image/png', data: Buffer.alloc(8 * 1024 * 1024).toString('base64') };
  const encoded = presetContextEncodedBytes({ contextFiles: [file] });
  assert.equal(encoded, 4 * Math.ceil((8 * 1024 * 1024) / 3));
  assert.ok(encoded > 8 * 1024 * 1024, 'base64 is larger than the decoded size');

  // Three files are ~32 MiB of base64, already over the 24 MiB budget.
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'big', role: 'user', contextFiles: [file, file, file] }] }), /base64 编码后.*MiB 上限/);
  // A preset that fits the budget encodes to less than the request cap, so headroom remains.
  const small = { kind: 'image', mediaType: 'image/png', data: Buffer.alloc(5 * 1024 * 1024).toString('base64') };
  validatePreset({ prompts: [{ identifier: 'ok', role: 'user', contextFiles: [small, small, small] }] });
  assert.ok(3 * presetContextEncodedBytes({ contextFiles: [small] }) < MAX_PRESET_CONTEXT_BYTES);
});

test('a prompt carries several context files and same-named ones get distinct request names', async () => {
  const png = Buffer.from('png-bytes').toString('base64');
  // Two entries intentionally share one clipboard-style name.
  const preset = { prompts: [{ identifier: 'ctx', role: 'user', content: '', contextFiles: [
    { kind: 'image', mediaType: 'image/png', data: png, name: 'image.png' },
    { kind: 'image', mediaType: 'image/png', data: png, name: 'image.png' },
    { kind: 'file', mediaType: 'application/pdf', data: png, name: 'image.png' },
  ] }] };
  validatePreset(preset);

  // The legacy single field still validates and compiles.
  validatePreset({ prompts: [{ identifier: 'one', role: 'user', contextFile: { kind: 'image', mediaType: 'image/png', data: png } }] });
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'bad', role: 'user', contextFiles: [1] }] }), /contextFile/);
  assert.throws(() => validatePreset({ prompts: [{ identifier: 'many', contextFiles: Array.from({ length: 25 }, () => ({ kind: 'image', mediaType: 'image/png', data: png })) }] }), /最多 24 项/);

  const compiled = compilePreset({
    prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' }, ...preset.prompts],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'chatHistory', enabled: true }, { identifier: 'ctx', enabled: true },
    ] }],
  }, [msg('u', 'user', 'hi')], { characterId: 100001 });
  const injected = compiled.messages.find(message => message.id === 'preset:preview:ctx');
  assert.deepEqual(injected.content.map(block => block.type), [PRESET_CONTEXT_BLOCK, PRESET_CONTEXT_BLOCK, PRESET_CONTEXT_BLOCK]);
  assert.deepEqual(injected.content.map(block => block.index), [0, 1, 2]);

  const messages = [{ id: 'm', role: 'user', content: injected.content }];
  const seenFiles = [];
  const admission = {
    admitPromptContent: async parts => parts.map(part => (part.type === 'image'
      ? { type: 'image', attachment: { attachmentId: 'img-' + seenFiles.length } } : part)),
    admitEncodedFile: async input => { seenFiles.push(input.name); return { attachmentId: 'file-1' }; },
  };
  const out = await materializePresetContext({ preset: preset, messages, admission });
  assert.equal(out.imageCount, 2);
  assert.equal(out.fileCount, 1);
  // Duplicate display names are harmless: the attachment service keys on content, so the name is
  // passed through exactly as the clipboard supplied it (DSH's own semantics).
  assert.deepEqual(seenFiles, ['image.png']);
  // Admitted parts carry references; the display names stayed in the preset and never leak out.
  assert.deepEqual(out.messages[0].content.map(block => block.type), ['image', 'image', 'file']);
  assert.equal(out.messages[0].content.some(block => block.name !== undefined), false);
});

test('the forced prefill switch persists on its own and rejects junk values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-force-'));
  try {
    const file = join(dir, 'state.json'), store = new PresetStore(file);
    await store.transaction(state => { state.forcePrefill = 'yes'; });
    assert.equal((await new PresetStore(file).read()).forcePrefill, false, 'junk normalizes to false');
    await store.transaction(state => { state.forcePrefill = true; });
    assert.equal((await new PresetStore(file).read()).forcePrefill, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('DeepSeek Beta bridge supplies reasoning fields only for the activated official prefix request', () => {
  const prefix = '<think>\ncontinue the plan';
  const body = {
    model: 'deepseek-v4-flash',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'previous answer' },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: prefix },
    ],
    thinking: { type: 'enabled' },
    tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
    stream: true,
  };
  const registry = new Map([['session-1', new Map([[prefix, 1], ['Answer: ', 1]])]]);
  const init = {
    method: 'POST',
    headers: { 'x-deepseek-harness-session-id': 'session-1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
  const rewritten = rewriteDeepSeekPrefixFetch('https://api.deepseek.com/chat/completions', init, [registry]);
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.input, 'https://api.deepseek.com/beta/chat/completions');
  const rewrittenBody = JSON.parse(rewritten.init.body);
  const messages = rewrittenBody.messages;
  assert.equal(rewrittenBody.tools, undefined);
  assert.equal(messages[1].reasoning_content, '');
  assert.deepEqual(messages.at(-1), {
    role: 'assistant',
    content: '',
    reasoning_content: 'continue the plan',
    prefix: true,
  });
  assert.equal(JSON.parse(init.body).messages.at(-1).reasoning_content, undefined);

  const plainBody = { ...body, messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Answer: ' }] };
  const plain = rewriteDeepSeekPrefixFetch('https://api.deepseek.com/v1/chat/completions', {
    ...init,
    body: JSON.stringify(plainBody),
  }, [registry]);
  assert.deepEqual(JSON.parse(plain.init.body).messages.at(-1), {
    role: 'assistant', content: 'Answer: ', reasoning_content: '', prefix: true,
  });

  const disabledBody = { ...body, thinking: { type: 'disabled' } };
  const disabled = rewriteDeepSeekPrefixFetch('https://api.deepseek.com/chat/completions', {
    ...init,
    body: JSON.stringify(disabledBody),
  }, [registry]);
  assert.equal(JSON.parse(disabled.init.body).messages.at(-1).content, prefix);
  assert.equal(JSON.parse(disabled.init.body).messages.at(-1).reasoning_content, undefined);

  // Without an activation nothing is rewritten, and non chat-completion URLs are never touched.
  assert.equal(rewriteDeepSeekPrefixFetch('https://adapter.example.com/v1/chat/completions', init, []).changed, false);
  assert.equal(rewriteDeepSeekPrefixFetch('https://adapter.example.com/v1/files', init, [registry]).changed, false);
  assert.equal(rewriteDeepSeekPrefixFetch('https://api.deepseek.com/chat/completions', {
    ...init,
    headers: { ...init.headers, 'x-deepseek-harness-session-id': 'another-session' },
  }, [registry]).changed, false);
});

test('non-official adapter supports pass-through, removal and DSML tool handling', () => {
  const prefix = '<think>\ncontinue the plan';
  const tools = [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }];
  const body = {
    model: 'adapter-model',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'previous answer' },
      { role: 'assistant', content: prefix },
    ],
    thinking: { type: 'enabled' },
    tools,
    tool_choice: 'auto',
    parallel_tool_calls: false,
    stream: true,
  };
  const init = {
    method: 'POST',
    headers: { 'x-deepseek-harness-session-id': 'session-1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
  const endpoint = 'https://adapter.example.com/v1/chat/completions';

  const removingRegistry = new Map([['session-1', new Map([[
    prefix, { count: 1, removeNonOfficialTools: true },
  ]])]]);
  const removed = rewriteDeepSeekPrefixFetch(endpoint, init, [removingRegistry]);
  assert.equal(removed.changed, true);
  assert.equal(removed.mode, 'adapter');
  assert.equal(removed.input, endpoint);
  const removedBody = JSON.parse(removed.init.body);
  assert.equal(removedBody.tools, undefined);
  assert.equal(removedBody.tool_choice, undefined);
  assert.equal(removedBody.parallel_tool_calls, undefined);
  assert.deepEqual(removedBody.messages.at(-1), {
    role: 'assistant', content: '', reasoning_content: 'continue the plan', prefix: true,
  });
  assert.equal(removedBody.messages[1].reasoning_content, '');

  const passThroughRegistry = new Map([['session-1', new Map([[
    prefix, { count: 1, removeNonOfficialTools: false },
  ]])]]);
  const passThrough = rewriteDeepSeekPrefixFetch(endpoint, init, [passThroughRegistry]);
  const passThroughBody = JSON.parse(passThrough.init.body);
  assert.deepEqual(passThroughBody.tools, tools);
  assert.equal(passThroughBody.tool_choice, 'auto');
  assert.equal(passThroughBody.parallel_tool_calls, false);
  assert.equal(passThroughBody.messages.at(-1).prefix, true);

  const emulatingRegistry = new Map([['session-1', new Map([[
    prefix, { count: 1, toolCalls: true, removeNonOfficialTools: false },
  ]])]]);
  const emulated = rewriteDeepSeekPrefixFetch(endpoint, init, [emulatingRegistry]);
  const emulatedBody = JSON.parse(emulated.init.body);
  assert.equal(emulatedBody.tools, undefined);
  assert.equal(emulatedBody.tool_choice, undefined);
  assert.match(emulatedBody.messages[0].content, /## Tools/);
  assert.match(emulatedBody.messages[0].content, /noop/);
  assert.deepEqual(emulated.responseTransform, {
    contentPrefix: '',
    reasoningPrefix: 'continue the plan',
  });

  const extractingRegistry = new Map([['session-1', new Map([[
    prefix, { count: 1, extractOutput: true, removeNonOfficialTools: false },
  ]])]]);
  const extracting = rewriteDeepSeekPrefixFetch(endpoint, init, [extractingRegistry]);
  assert.deepEqual(extracting.responseTransform, {
    contentPrefix: '',
    reasoningPrefix: '',
    extractOutput: true,
  });

  const official = rewriteDeepSeekPrefixFetch('https://api.deepseek.com/chat/completions', init, [passThroughRegistry]);
  assert.equal(official.mode, 'official');
  assert.equal(official.input, 'https://api.deepseek.com/beta/chat/completions');
  assert.equal(JSON.parse(official.init.body).tools, undefined);

  assert.equal(rewriteDeepSeekPrefixFetch('https://adapter.example.com/v1/files', init, [passThroughRegistry]).changed, false);
});

test('adapter replays historical tool reasoning from tags and compatible aliases', () => {
  const prefix = 'Answer: ';
  const toolCalls = [{
    id: 'call-weather',
    type: 'function',
    function: { name: 'lookup_weather', arguments: '{"city":"Shanghai"}' },
  }];
  const body = {
    messages: [
      { role: 'user', content: 'Check the weather.' },
      { role: 'assistant', content: '<think>\nI should call the weather tool.</think>\n', tool_calls: toolCalls },
      { role: 'tool', tool_call_id: 'call-weather', content: '{"temperature":22}' },
      { role: 'assistant', content: 'Earlier answer.', reasoning: 'Summarize the tool result.' },
      { role: 'user', content: 'Continue.' },
      { role: 'assistant', content: prefix },
    ],
    thinking: { type: 'enabled' },
    tools: [{ type: 'function', function: { name: 'lookup_weather' } }],
  };
  const init = {
    headers: { 'x-deepseek-harness-session-id': 's' },
    body: JSON.stringify(body),
  };
  const registry = new Map([['s', new Map([[
    prefix, { count: 1, removeNonOfficialTools: true },
  ]])]]);

  const rewritten = rewriteDeepSeekPrefixFetch('https://adapter.example.com/v1/chat/completions', init, [registry]);
  const messages = JSON.parse(rewritten.init.body).messages;
  assert.deepEqual(messages[1], {
    role: 'assistant',
    content: '',
    reasoning_content: 'I should call the weather tool.',
    tool_calls: toolCalls,
  });
  assert.equal(messages[3].reasoning, 'Summarize the tool result.');
  assert.equal(messages[3].reasoning_content, 'Summarize the tool result.');
  assert.equal(JSON.parse(rewritten.init.body).tools, undefined);
});

test('active assistant prefix is detected on any non-official adapter address', () => {
  const prefix = 'Answer: ';
  const makeInit = content => ({
    method: 'POST',
    headers: { 'x-deepseek-harness-session-id': 's' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content }],
      tools: [{ type: 'function', function: { name: 'noop' } }],
    }),
  });
  const activated = new Map([['s', new Map([[
    prefix, { count: 1, removeNonOfficialTools: false },
  ]])]]);

  for (const endpoint of [
    'https://first.example.com/v1/chat/completions',
    'http://127.0.0.1:8080/chat/completions',
  ]) {
    const rewritten = rewriteDeepSeekPrefixFetch(endpoint, makeInit(prefix), [activated]);
    assert.equal(rewritten.changed, true);
    assert.equal(rewritten.mode, 'adapter');
    assert.equal(rewritten.input, endpoint);
    assert.deepEqual(JSON.parse(rewritten.init.body).tools, [
      { type: 'function', function: { name: 'noop' } },
    ]);
  }
  assert.equal(rewriteDeepSeekPrefixFetch(
    'https://first.example.com/v1/chat/completions', makeInit('different'), [activated],
  ).changed, false);
  assert.equal(rewriteDeepSeekPrefixFetch(
    'https://first.example.com/v1/chat/completions', makeInit(prefix), [],
  ).changed, false);
});

test('the installed fetch bridge rewrites only an activated adapter prefill request', async () => {
  resetFetchBridge();
  const previous = globalThis.fetch;
  const calls = [];
  const stub = async (input, init) => { calls.push({ input: String(input), init }); return { ok: true, status: 200 }; };
  globalThis.fetch = stub;
  try {
    const controller = installDeepSeekBetaBridge({ effect: fn => { fn(); } });
    const init = { method: 'POST', headers: { 'x-deepseek-harness-session-id': 's' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '<think>\ncontinue' }],
        tools: [{ type: 'function', function: { name: 'noop' } }] }) };
    const release = controller.activate('s', '<think>\ncontinue', { removeNonOfficialTools: true });
    await globalThis.fetch('https://adapter.example.com/v1/chat/completions', init);
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.messages.at(-1).prefix, true);
    assert.equal(body.tools, undefined);

    release();
    await globalThis.fetch('https://adapter.example.com/v1/chat/completions', init);
    assert.equal(calls[1].init, init);

    controller.dispose();
    assert.equal(globalThis.fetch, stub);
  } finally {
    resetFetchBridge();
    globalThis.fetch = previous;
  }
});

test('the installed bridge rewrites a prefill the host passes as a Request object', async () => {
  // The host inspector normalizes every fetch call into `new Request(input, init)` before the
  // plugin bridge sees it. Reading only `init.body` therefore saw no body at all and silently
  // skipped the rewrite, so no prefix ever reached the beta endpoint.
  resetFetchBridge();
  const previous = globalThis.fetch;
  const calls = [];
  const stub = async (input, init) => { calls.push({ input, init }); return { ok: true, status: 200 }; };
  globalThis.fetch = stub;
  try {
    const controller = installDeepSeekBetaBridge({ effect: fn => { fn(); } });
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '<think>\ncontinue' }],
      tools: [{ type: 'function', function: { name: 'noop' } }] });
    const request = new Request('https://api.deepseek.com/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-deepseek-harness-session-id': 's' }, body,
    });
    const release = controller.activate('s', '<think>\ncontinue', { removeNonOfficialTools: true });
    await globalThis.fetch(request);
    assert.equal(calls.length, 1);
    // The rewrite reached the official beta endpoint and carried the continuation flag.
    assert.equal(String(calls[0].input), 'https://api.deepseek.com/beta/chat/completions');
    const rewritten = JSON.parse(calls[0].init.body);
    assert.equal(rewritten.messages.at(-1).prefix, true);
    assert.equal(rewritten.tools, undefined);

    release();
    // Without an activation the caller's own request object is forwarded untouched.
    await globalThis.fetch(request);
    assert.equal(calls[1].input, request);

    controller.dispose();
    assert.equal(globalThis.fetch, stub);
  } finally {
    resetFetchBridge();
    globalThis.fetch = previous;
  }
});

test('the installed bridge reads every BodyInit shape the host may pass', async () => {
  resetFetchBridge();
  const previous = globalThis.fetch;
  const calls = [];
  const stub = async (input, init) => { calls.push({ input, init }); return { ok: true, status: 200 }; };
  globalThis.fetch = stub;
  try {
    const controller = installDeepSeekBetaBridge({ effect: fn => { fn(); } });
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'continue' }],
      tools: [{ type: 'function', function: { name: 'noop' } }] });
    const url = 'https://api.deepseek.com/chat/completions';
    const headers = { 'content-type': 'application/json', 'x-deepseek-harness-session-id': 's' };
    const encoded = () => new TextEncoder().encode(body);
    const shapes = {
      Uint8Array: () => encoded(),
      ArrayBuffer: () => encoded().buffer,
      Blob: () => new Blob([body]),
      ReadableStream: () => new ReadableStream({ start(controller) { controller.enqueue(encoded()); controller.close(); } }),
    };
    const release = controller.activate('s', 'continue', { removeNonOfficialTools: true });
    for (const [name, make] of Object.entries(shapes)) {
      calls.length = 0;
      await globalThis.fetch(url, { method: 'POST', headers, body: make() });
      assert.equal(calls.length, 1, name + ': should reach the transport');
      assert.equal(String(calls[0].input), 'https://api.deepseek.com/beta/chat/completions', name + ': should switch to beta');
      const rewritten = JSON.parse(calls[0].init.body);
      assert.equal(rewritten.messages.at(-1).prefix, true, name + ': should carry the prefix flag');
      assert.equal(rewritten.tools, undefined, name + ': should drop native tools');
    }
    release();
    // A body nobody had to consume keeps the caller's own init object; a consumed one is forwarded
    // from the normalized pair, because the original stream is gone.
    calls.length = 0;
    const init = { method: 'POST', headers, body };
    await globalThis.fetch(url, init);
    assert.equal(calls[0].init, init, 'an untouched body keeps the caller init object');
    calls.length = 0;
    await globalThis.fetch(url, { method: 'POST', headers, body: new Blob([body]) });
    assert.equal(typeof calls[0].init.body, 'string', 'a consumed body is forwarded as text');
    assert.equal(JSON.parse(calls[0].init.body).messages.at(-1).prefix, undefined);
    controller.dispose();
    assert.equal(globalThis.fetch, stub);
  } finally {
    resetFetchBridge();
    globalThis.fetch = previous;
  }
});

test('installed fetch bridge converts an emulated adapter response back to tool calls', async () => {
  resetFetchBridge();
  const previous = globalThis.fetch;
  const calls = [];
  const dsml = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="noop">',
    '<｜｜DSML｜｜ parameter name="value" string="false">7</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>',
  ].join('\n');
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return new Response(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: dsml, reasoning_content: '' },
        finish_reason: 'stop',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const controller = installDeepSeekBetaBridge({ effect: fn => fn() });
    const release = controller.activate('s', 'Prefix: ', { toolCalls: true });
    const response = await globalThis.fetch('https://adapter.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-deepseek-harness-session-id': 's', 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'use a tool' }, { role: 'assistant', content: 'Prefix: ' }],
        tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
        tool_choice: 'auto',
      }),
    });

    const outgoing = JSON.parse(calls[0].init.body);
    assert.equal(outgoing.tools, undefined);
    assert.equal(outgoing.tool_choice, undefined);
    assert.match(outgoing.messages[0].content, /## Tools/);

    const data = await response.json();
    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    assert.equal(data.choices[0].message.content, 'Prefix: ');
    assert.equal(data.choices[0].message.tool_calls[0].function.name, 'noop');
    assert.deepEqual(JSON.parse(data.choices[0].message.tool_calls[0].function.arguments), { value: 7 });

    release();
    controller.dispose();
  } finally {
    resetFetchBridge();
    globalThis.fetch = previous;
  }
});


test('adapter tool settings drive prefix rewriting end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preset-adapter-'));
  resetFetchBridge();
  const previous = globalThis.fetch;
  const posted = [], disposers = [], listeners = {};
  try {
    globalThis.fetch = async (input, init) => {
      posted.push({ input: String(input), init });
      return new Response(JSON.stringify({ choices: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const file = join(dir, 'state.json'), store = new PresetStore(file);
    await store.transaction(state => {
      state.presets.push({ id: 'p', name: 'Prefix', preset: {
        prompts: [
          { identifier: 'chatHistory', marker: true, role: 'user' },
          { identifier: 'prefix', role: 'assistant', content: '<think>\n继续' },
        ],
        prompt_order: [{ character_id: 100001, order: [
          { identifier: 'chatHistory', enabled: true },
          { identifier: 'prefix', enabled: true },
        ] }],
      } });
      state.selectedPresetId = 'p';
      state.defaultPresetId = 'p';
      state.bindings.s = { enabled: true, presetId: 'p', characterId: null, values: {}, markers: {} };
      state.deepseekBetaPrefix = true;
      state.prefixToolCalls = true;
      state.prefixNonOfficialRemoveTools = true;
    });
    const session = { id: 's', header: { agentPreset: 'standard' }, snapshotEvents: () => [] };
    const nativeTools = [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }];
    const ctx = {
      sessions: { get: id => id === 's' ? session : undefined },
      on: (name, fn) => listeners[name] = fn,
      effect: fn => { const disposer = fn(); if (typeof disposer === 'function') disposers.push(disposer); return disposer; },
      webServer: { register: () => () => {} },
      llm: { stream: options => listeners['llm/stream'](options, async function* () {
        await globalThis.fetch('https://adapter.example.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'x-deepseek-harness-session-id': options.sessionId, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'adapter-model',
            messages: options.messages.map(message => ({
              role: message.role,
              content: message.content.map(block => block.type === 'text' ? block.text : '').join(''),
            })),
            thinking: { type: 'enabled' },
            tools: nativeTools,
            tool_choice: 'auto',
            parallel_tool_calls: false,
          }),
        });
        yield { type: 'finish', reason: { kind: 'completed' } };
      }) },
    };
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
    const send = async (messages = [msg('u', 'user', 'hi')]) => {
      const before = posted.length;
      for await (const _ of ctx.llm.stream({
        sessionId: 's',
        provider: 'plugin-provided-adapter',
        model: 'adapter-model',
        messages,
      })) {}
      assert.equal(posted.length, before + 1);
      return JSON.parse(posted.at(-1).init.body);
    };
    const configure = async values => {
      await store.transaction(state => {
        Object.assign(state, values);
        state.revision++;
      });
    };

    const emulated = await send();
    assert.deepEqual(emulated.messages.at(-1), {
      role: 'assistant', content: '', reasoning_content: '继续', prefix: true,
    });
    assert.equal(emulated.tools, undefined);
    assert.match(emulated.messages[0].content, /## Tools/);

    const toolHistory = [msg('u', 'user', 'hi'), {
      ...msg('result', 'user', 'tool output'), source: { kind: 'tool' },
    }];
    assert.equal((await send(toolHistory)).messages.at(-1).reasoning_content, '继续');
    await configure({ postToolPrefixMode: 'custom', postToolPrefixText: '<think>\nReview {{lastmessage}}' });
    assert.equal((await new PresetStore(file).read()).postToolPrefixText, '<think>\nReview {{lastmessage}}');
    assert.equal((await send(toolHistory)).messages.at(-1).reasoning_content, 'Review tool output');
    assert.equal((await send([...toolHistory, {
      ...msg('result2', 'user', 'second output'), source: { kind: 'tool' },
    }])).messages.at(-1).reasoning_content, 'Review second output');
    assert.equal((await send([...toolHistory, msg('new', 'user', 'next turn')])).messages.at(-1).reasoning_content, '继续');
    await configure({ postToolPrefixText: 'Updated continuation' });
    assert.equal((await send(toolHistory)).messages.at(-1).reasoning_content, 'Updated continuation');
    await configure({ deepseekBetaPrefix: false });
    assert.equal((await send(toolHistory)).messages.at(-1).content, '<think>\n继续');
    await configure({ deepseekBetaPrefix: true, postToolPrefixText: '' });
    assert.equal((await send(toolHistory)).messages.at(-1).reasoning_content, '继续');
    await configure({ postToolPrefixMode: 'inherit', postToolPrefixText: 'unused' });
    assert.equal((await send(toolHistory)).messages.at(-1).reasoning_content, '继续');

    await configure({ prefixToolCalls: false, prefixNonOfficialRemoveTools: false });
    const passedThrough = await send();
    assert.deepEqual(passedThrough.tools, nativeTools);
    assert.equal(passedThrough.tool_choice, 'auto');
    assert.equal(passedThrough.parallel_tool_calls, false);
    assert.doesNotMatch(passedThrough.messages[0].content, /## Tools/);

    await store.transaction(state => { state.presets[0].preset.dsh_prefill_target = 'content'; });
    const bodyPrefix = (await send()).messages.at(-1);
    assert.equal(bodyPrefix.content, '<think>\n继续', 'explicit body target preserves the exact prefix');
    assert.equal(bodyPrefix.reasoning_content, '');

    await configure({ prefixNonOfficialRemoveTools: true });
    const removed = await send();
    assert.equal(removed.tools, undefined);
    assert.equal(removed.tool_choice, undefined);
    assert.equal(removed.parallel_tool_calls, undefined);
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
    resetFetchBridge();
    globalThis.fetch = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- compaction checkpoints (proposal A) */

const checkpoint = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'compact-checkpoint', compactionId: id } });

test('a compaction checkpoint is not treated as the latest user message', () => {
  const preset = { prompts: [
    { identifier: 'p', role: 'system', content: 'last={{lastusermessage}}' },
  ] };
  // Real user turn first, checkpoint last: the macro must read what the user wrote.
  const withUser = compilePreset(preset, [msg('u', 'user', '真实提问'), checkpoint('c1', '这是模型写的摘要')]);
  assert.equal(withUser.messages[0].content[0].text, 'last=真实提问');
  // Only a checkpoint: there is no user-authored turn, so the macro must not surface the summary.
  const onlyCheckpoint = compilePreset(preset, [checkpoint('c1', '这是模型写的摘要')]);
  assert.equal(onlyCheckpoint.messages[0].content[0].text, 'last=');
  // The checkpoint itself still reaches the model through history.
  assert.equal(onlyCheckpoint.messages.some(m => JSON.stringify(m).includes('这是模型写的摘要')), true);
});

test('a message whose text merely contains the marker word is still a real user turn', () => {
  const preset = { prompts: [{ identifier: 'p', role: 'system', content: 'last={{lastusermessage}}' }] };
  const spoken = msg('u', 'user', '我说了 compact-checkpoint 这个词');
  assert.equal(compilePreset(preset, [spoken]).messages[0].content[0].text, 'last=我说了 compact-checkpoint 这个词');
});

test('lastusermessage ignores trailing runtime context and uses the latest real input, including image turns', () => {
  const preset = { prompts: [{ identifier: 'p', role: 'system', content: 'last={{lastusermessage}}' }] };
  const image = { type: 'image', attachment: { attachmentId: 'example-image' } };
  const context = { ...msg('ctx', 'user', 'DSH runtime context'), source: { kind: 'runtime-context', form: 'snapshot' } };
  const toolResult = { id: 'tool', role: 'user', content: [{ type: 'tool-result', toolCallId: 'example', content: [] }] };
  const earlier = msg('earlier', 'user', 'previous question');
  for (const [content, expected] of [
    [[{ type: 'text', text: 'steered input' }, image], 'steered input'],
    [[image], ''],
  ]) {
    const latest = { id: 'latest', role: 'user', source: { kind: 'user' }, content };
    const result = compilePreset(preset, [earlier, msg('assistant', 'assistant', 'reply'), latest, context, toolResult]);
    assert.equal(result.messages[0].content[0].text, 'last=' + expected);
    assert.deepEqual(result.messages.find(message => message.id === 'latest').content, content);
    assert.ok(result.messages.some(message => message.id === 'ctx'));
  }
  assert.equal(compilePreset(preset, [context, toolResult]).messages[0].content[0].text, 'last=');
});

test('history edits refuse to rewrite a compaction checkpoint', () => {
  const target = checkpoint('c1', '摘要正文');
  // Validation rejects the patch with a clear reason rather than silently rewriting it.
  assert.throws(() => validateHistoryPatches({ patches: [{ operation: 'replace-text', depth: 0, text: '篡改', textIndex: 0 }] }, [target]),
    /压缩检查点/);
  // Insertions next to a checkpoint are unaffected.
  const insertion = validateHistoryPatches({ patches: [{ operation: 'insert', depth: 1, role: 'user', text: '插入' }] }, [target]);
  assert.equal(insertion.length, 1);
});

test('prompt regex never rewrites a compaction checkpoint', () => {
  const preset = { prompts: [], extensions: { 'dsh-preset-enhance': { promptRegex: { enabled: true, scripts: [
    { scriptName: 'rewrite', findRegex: '/摘要/u', replaceString: '改掉', placement: [1], disabled: false, markdownOnly: false, promptOnly: true, runOnEdit: false, substituteRegex: 0 },
  ] } } } };
  const compiled = compilePreset(preset, [checkpoint('c1', '摘要正文'), msg('u', 'user', '摘要正文')], { seed: 's' });
  const serialized = JSON.stringify(compiled.messages);
  // The user's own message may be rewritten; the checkpoint's copy must remain intact.
  assert.equal(serialized.includes('摘要正文'), true, 'the checkpoint text survives');
});

test('picker can toggle prompt entries and apply quick inline edits with validation and version guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-picker-inline-'));
  const file = join(dir, 'state.json');
  const store = new PresetStore(file);
  const listeners = {};
  const calls = [];
  const session = { id: 's1', header: { agentPreset: 'standard' } };
  const disposers = [];
  let api;
  const ctx = {
    sessions: { get: id => id === 's1' ? session : undefined },
    agentPresets: { list: async () => [{ id: 'standard', name: 'Standard' }] },
    on: (name, fn) => { listeners[name] = fn; },
    effect(setup) { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose); },
    webServer: { register(definition) {
      if (definition.path === '/preset-enhance/api') api = definition.handler;
      return () => {};
    } },
    llm: { stream: options => listeners['llm/stream'](options, async function* () { calls.push(options); }) },
  };
  try {
    await store.transaction(state => {
      state.selectedPresetId = 'p1';
      state.autoEnableModes.push('standard');
      state.presets = [{
        id: 'p1',
        name: 'Quick Edit Preset',
        editVersion: 'v1',
        preset: {
          assistant_prefill: '起始前缀',
          prompts: [
            { identifier: 'sys1', name: '主系统', role: 'system', content: '初始指令', injection_position: 0, injection_depth: 4, injection_order: 100 },
            { identifier: 'note1', name: '用户备注', role: 'user', content: '附带图', contextFiles: [{ kind: 'image', name: 'img.png', mediaType: 'image/png', data: 'AQID', size: 3 }] },
            { identifier: 'worldInfoBefore', name: '世界书前', role: 'system', marker: true },
            { identifier: 'chatHistory', name: '聊天记录', role: 'user', marker: true },
          ],
          prompt_order: [{
            character_id: 100001,
            order: [
              { identifier: 'sys1', enabled: true },
              { identifier: 'note1', enabled: true },
              { identifier: 'worldInfoBefore', enabled: true },
              { identifier: 'chatHistory', enabled: true },
            ],
          }],
        },
      }];
    });
    await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, 'modes') });
    const request = async (query = '', body, expected = 200) => {
      const req = Readable.from(body ? [JSON.stringify({ revision: (await store.read()).revision, ...body })] : []);
      Object.assign(req, { url: '/preset-enhance/api' + query, method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', host: 'localhost' } });
      let status, result;
      await api(req, { writeHead: code => { status = code; }, end: value => { result = JSON.parse(String(value)); } });
      assert.equal(status, expected, result?.error);
      return result;
    };
    const initial = await request('?picker&sessionId=s1');
    assert.equal(initial.preview.editVersion, 'v1');
    assert.equal(initial.preview.characterId, '100001');
    const sysMeta = initial.preview.entries.find(e => e.identifier === 'sys1');
    assert.equal(sysMeta.canToggle, true);
    assert.equal(sysMeta.canEdit, true);
    assert.equal(sysMeta.rawContent, '初始指令');
    assert.equal(initial.preview.entries.find(e => e.identifier === 'chatHistory').canEdit, false);
    assert.equal(initial.preview.entries.find(e => e.identifier === 'note1').canEditRole, false);

    // Reject stale version, marker edits, and invalid role changes for entries with context files.
    await request('', { action: 'picker-update-prompt', sessionId: 's1', presetId: 'p1', baseVersion: 'stale', identifier: 'sys1', enabled: false }, 400);
    await request('', { action: 'picker-update-prompt', sessionId: 's1', presetId: 'p1', baseVersion: 'v1', identifier: 'chatHistory', patch: { content: 'bad' } }, 400);
    await request('', { action: 'picker-update-prompt', sessionId: 's1', presetId: 'p1', baseVersion: 'v1', identifier: 'worldInfoBefore', patch: { content: 'bad' } }, 400);
    await request('', { action: 'picker-update-prompt', sessionId: 's1', presetId: 'p1', baseVersion: 'v1', identifier: 'note1', patch: { role: 'system' } }, 400);

    // Inline edit sys1 name, role, depth position, and content.
    const edited = await request('', {
      action: 'picker-update-prompt',
      sessionId: 's1',
      presetId: 'p1',
      baseVersion: 'v1',
      characterId: '100001',
      identifier: 'sys1',
      patch: { name: '新系统名', role: 'user', injection_position: 1, injection_depth: 0, injection_order: 12, content: '更新后指令' },
    });
    assert.notEqual(edited.editVersion, 'v1');
    const updatedSys = edited.preview.entries.find(e => e.identifier === 'sys1');
    assert.equal(updatedSys.name, '新系统名');
    assert.equal(updatedSys.role, 'user');
    assert.equal(updatedSys.depth, 0);
    assert.equal(updatedSys.text, '更新后指令');

    // Toggle sys1 off and back on, verifying next compiled stream respects it.
    const disabled = await request('', {
      action: 'picker-update-prompt',
      sessionId: 's1',
      presetId: 'p1',
      baseVersion: edited.editVersion,
      characterId: '100001',
      identifier: 'sys1',
      enabled: false,
    });
    assert.equal(disabled.preview.entries.find(e => e.identifier === 'sys1').enabled, false);
    for await (const _ of ctx.llm.stream({ sessionId: 's1', provider: 'mock', model: 'mock', messages: [msg('u', 'user', 'hi')] })) {}
    assert.equal(JSON.stringify(calls.at(-1).messages).includes('更新后指令'), false);

    const reenabled = await request('', {
      action: 'picker-update-prompt',
      sessionId: 's1',
      presetId: 'p1',
      baseVersion: disabled.editVersion,
      characterId: '100001',
      identifier: 'sys1',
      enabled: true,
    });
    assert.equal(reenabled.preview.entries.find(e => e.identifier === 'sys1').enabled, true);
    for await (const _ of ctx.llm.stream({ sessionId: 's1', provider: 'mock', model: 'mock', messages: [msg('u', 'user', 'hi')] })) {}
    assert.equal(JSON.stringify(calls.at(-1).messages).includes('更新后指令'), true);

    // Edit assistant_prefill via kind: 'prefill'.
    const prefillEdited = await request('', {
      action: 'picker-update-prompt',
      sessionId: 's1',
      presetId: 'p1',
      baseVersion: reenabled.editVersion,
      kind: 'prefill',
      content: '新前缀：',
    });
    assert.equal(prefillEdited.preview.prefixText, '新前缀：');
  } finally {
    await Promise.all(disposers.map(dispose => dispose()));
    await rm(dir, { recursive: true, force: true });
  }
});
