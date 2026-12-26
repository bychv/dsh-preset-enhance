import test from 'node:test';
import assert from 'node:assert/strict';
import { dshTemplateUiScript } from './fixtures/dsh-template-ui.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { PresetStore } from '../lib/store.mjs';
import { apply } from '../index.mjs';

/* ------------------------------------------------------------------ API side */

async function createHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-regex-ui-'));
  const file = join(dir, 'state.json');
  const disposers = [];
  let handler;
  const ctx = {
    sessions: { get: () => undefined },
    on: () => {},
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; },
    webServer: { register: definition => {
      if (definition.path === '/preset-enhance/api') handler = definition.handler;
      return () => {};
    } },
    tools: { guard: () => () => {}, schemas: () => [] },
    commands: { register: () => () => {} },
    agentPresets: { readDocument: async () => ({ content: '' }), list: async () => [], standingKeyFor: async id => 'scope:' + id },
    llm: { stream: () => (async function* () {})() },
  };
  await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, '.agent-presets') });
  const post = async body => {
    const req = Readable.from([JSON.stringify(body)]);
    req.method = 'POST';
    req.url = '/preset-enhance/api';
    req.headers = { 'content-type': 'application/json', host: 'localhost' };
    let statusCode;
    let payload;
    await handler(req, { writeHead(code) { statusCode = code; }, end(value) { payload = JSON.parse(String(value)); } });
    return { statusCode, payload };
  };
  return { post, store: new PresetStore(file), cleanup: async () => {
    for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
    await rm(dir, { recursive: true, force: true });
  } };
}

const rule = (over = {}) => ({
  id: 'r1', scriptName: '去掉括号', findRegex: '/\\(.*?\\)/g', replaceString: '',
  placement: [1, 2], promptOnly: true, minDepth: -1, maxDepth: -1, disabled: false, ...over,
});
const presetWith = (scripts, options = {}) => ({
  prompts: [{ identifier: 'chatHistory', role: 'user', marker: true }],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
  extensions: {
    regex_scripts: scripts,
    'dsh-preset-enhance': { promptRegex: { enabled: options.enabled !== false, includePrefill: options.includePrefill === true } },
    untouched: { keep: true },
  },
});
const test$ = (harness, preset, body) => harness.post({ action: 'regex-test', preset, text: '', target: 'user', depth: 0, ...body });

test('regex-test runs the preset rules on the request copy and reports the plan', async () => {
  const harness = await createHarness();
  try {
    const result = await test$(harness, presetWith([rule()]), { text: 'a(b)c' });
    assert.equal(result.statusCode, 200);
    assert.equal(result.payload.result.before, 'a(b)c');
    assert.equal(result.payload.result.after, 'ac');
    assert.equal(result.payload.result.changed, true);
    assert.deepEqual(result.payload.result.applied, ['去掉括号']);
    assert.equal(result.payload.depth, 0);
    assert.equal(result.payload.target, 'user');
    assert.equal(result.payload.rules.length, 1);
    assert.equal(result.payload.rules[0].hit, true);
    assert.equal(result.payload.rules[0].applicable, true);
    assert.equal(result.payload.rules[0].name, '去掉括号');
  } finally { await harness.cleanup(); }
});

test('regex-test keeps 已停用 / 当前不支持 / 深度窗口外 apart, with the engine reason text', async () => {
  const harness = await createHarness();
  try {
    const scripts = [
      rule({ id: 'off', scriptName: '停用的', disabled: true }),
      rule({ id: 'display', scriptName: '显示侧', promptOnly: false }),
      rule({ id: 'placement', scriptName: '斜杠命令', promptOnly: true, placement: 3 }),
      rule({ id: 'deep', scriptName: '只要深层', minDepth: 2, maxDepth: 5 }),
      rule({ id: 'empty', scriptName: '空查找式', findRegex: '' }),
    ];
    const { payload } = await test$(harness, presetWith(scripts), { text: 'nothing matches' });
    const by = name => payload.rules.find(entry => entry.name === name);
    assert.equal(by('停用的').reason, '已停用');
    assert.equal(by('停用的').supported, true);
    assert.equal(by('显示侧').supported, false);
    assert.match(by('显示侧').reason, /显示侧/);
    assert.equal(by('斜杠命令').supported, false);
    assert.match(by('斜杠命令').reason, /placement 3/);
    assert.equal(by('只要深层').supported, true);
    assert.equal(by('只要深层').runs, false);
    assert.match(by('只要深层').reason, /深度 0 不在规则窗口内/);
    assert.equal(by('空查找式').supported, false);
    assert.match(by('空查找式').reason, /查找式为空/);
    for (const entry of payload.rules) assert.equal(entry.hit, false);
    assert.deepEqual(payload.result.applied, []);
  } finally { await harness.cleanup(); }
});

test('regex-test honours the target, the depth and the prefill switch', async () => {
  const harness = await createHarness();
  try {
    const userOnly = rule({ scriptName: '只处理用户', placement: 1 });
    const assistantRule = rule({ id: 'r2', scriptName: '只处理助手', placement: 2 });
    const user = await test$(harness, presetWith([userOnly, assistantRule]), { text: 'x(y)', target: 'user' });
    assert.deepEqual(user.payload.result.applied, ['只处理用户']);
    assert.equal(user.payload.rules.find(entry => entry.name === '只处理助手').applicable, false);
    assert.equal(user.payload.rules.find(entry => entry.name === '只处理助手').hit, false);

    const assistant = await test$(harness, presetWith([userOnly, assistantRule]), { text: 'x(y)', target: 'assistant' });
    assert.deepEqual(assistant.payload.result.applied, ['只处理助手']);
    assert.equal(assistant.payload.rules.find(entry => entry.name === '只处理用户').applicable, false);

    const deep = await test$(harness, presetWith([rule({ maxDepth: 0 })]), { text: 'x(y)', depth: 4 });
    assert.deepEqual(deep.payload.result.applied, []);
    assert.match(deep.payload.rules[0].reason, /深度 4 不在规则窗口内/);
    const shallow = await test$(harness, presetWith([rule({ maxDepth: 0 })]), { text: 'x(y)', depth: 0 });
    assert.deepEqual(shallow.payload.result.applied, ['去掉括号']);

    // No depth is supplied here on purpose: a prefill test must default to the synthetic -1 floor.
    const prefill = await harness.post({ action: 'regex-test', preset: presetWith([rule({ placement: 2 })], { includePrefill: false }),
      text: 'x(y)', target: 'prefill' });
    assert.equal(prefill.payload.target, 'prefill');
    assert.equal(prefill.payload.depth, -1);
    assert.equal(prefill.payload.appliedTarget, 'assistant');
    assert.ok(prefill.payload.notes.some(note => note.includes('同时处理预填充')), JSON.stringify(prefill.payload.notes));
  } finally { await harness.cleanup(); }
});

test('regex-test reports the master switch without hiding the rule effect', async () => {
  const harness = await createHarness();
  try {
    const { payload } = await test$(harness, presetWith([rule()], { enabled: false }), { text: 'a(b)c' });
    assert.equal(payload.enabled, false);
    assert.ok(payload.notes.some(note => note.includes('总开关未开启')), JSON.stringify(payload.notes));
    assert.equal(payload.result.after, 'ac', 'the box still shows what the rule would do');
  } finally { await harness.cleanup(); }
});

test('regex-test never writes the chat text to a server log', async () => {
  const harness = await createHarness();
  const seen = [];
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const key of Object.keys(originals)) console[key] = (...args) => { seen.push(args.map(String).join(' ')); };
  try {
    const secret = 'SECRET-CHAT-TEXT-42';
    const { payload } = await test$(harness, presetWith([rule({ findRegex: 'SECRET', replaceString: 'X' })]), { text: secret });
    assert.equal(payload.result.before, secret, 'the caller that supplied the text gets it back');
    assert.equal(payload.result.after, 'X-CHAT-TEXT-42');
    assert.equal(seen.some(line => line.includes(secret)), false, 'the text never reached a log: ' + seen.join(' | '));
  } finally {
    for (const [key, fn] of Object.entries(originals)) console[key] = fn;
    await harness.cleanup();
  }
});

test('the switches and rules the workbench writes are the ones the compile path reads', async () => {
  const harness = await createHarness();
  try {
    const on = await harness.post({ action: 'preview', preset: presetWith([rule()], { enabled: true }), input: 'a(b)c' });
    assert.equal(on.statusCode, 200);
    assert.equal(on.payload.promptRegex.enabled, true);
    assert.equal(on.payload.promptRegex.rules, 1);
    assert.deepEqual(on.payload.promptRegex.applied, ['去掉括号']);
    const off = await harness.post({ action: 'preview', preset: presetWith([rule()], { enabled: false }), input: 'a(b)c' });
    assert.equal(off.payload.promptRegex.enabled, false);
    assert.deepEqual(off.payload.promptRegex.applied, []);
  } finally { await harness.cleanup(); }
});

test('regex-test filters out non-runnable rules before sending to the worker while returning full plan', async () => {
  const harness = await createHarness();
  try {
    const promptScripts = [
      ...Array.from({ length: 201 }, (_, i) => rule({ id: 'off-' + i, scriptName: '停用-' + i, disabled: true })),
      rule({ id: 'disp', scriptName: '仅显示', promptOnly: false, markdownOnly: true }),
      rule({ id: 'other-target', scriptName: '仅助手', placement: 2 }),
      rule({ id: 'active', scriptName: '启用规则' }),
    ];
    const promptRes = await test$(harness, presetWith(promptScripts), { channel: 'prompt', target: 'user', text: 'a(b)c' });
    assert.equal(promptRes.statusCode, 200);
    assert.equal(promptRes.payload.result.after, 'ac');
    assert.deepEqual(promptRes.payload.result.applied, ['启用规则']);
    assert.equal(promptRes.payload.rules.length, promptScripts.length);
    assert.equal(promptRes.payload.rules.find(r => r.id === 'active').hit, true);
    assert.equal(promptRes.payload.rules.find(r => r.id === 'disp').runs, false);

    const displayScripts = [
      ...Array.from({ length: 201 }, (_, i) => rule({ id: 'prompt-' + i, scriptName: '仅提示词-' + i, promptOnly: true, markdownOnly: false })),
      rule({ id: 'd-active', scriptName: '显示生效', promptOnly: false, markdownOnly: true, placement: 2 }),
    ];
    const displayRes = await test$(harness, presetWith(displayScripts), { channel: 'display', text: 'a(b)c' });
    assert.equal(displayRes.statusCode, 200);
    assert.equal(displayRes.payload.result.after, 'ac');
    assert.deepEqual(displayRes.payload.result.applied, ['显示生效']);
    assert.equal(displayRes.payload.rules.length, displayScripts.length);
    assert.equal(displayRes.payload.rules.find(r => r.id === 'd-active').hit, true);
  } finally { await harness.cleanup(); }
});

/* ----------------------------------------------------------------- editor side */

const basePreset = extra => ({
  dsh_system_prompt_enabled: true,
  prompts: [{ identifier: 'chatHistory', name: 'Chat History', marker: true, role: 'user' }],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
  ...extra,
});

function element(tag) {
  const node = {
    tagName: tag, children: [], _text: '', checked: false, value: '', disabled: false, hidden: false,
    className: '', dataset: {}, style: { setProperty(name, value) { this[name] = value; } }, type: '', rows: 0, placeholder: '', title: '', spellcheck: true,
    min: '', step: '', files: undefined, files: undefined,
    classList: {
      _set: new Set(),
      toggle(name, on) { if (on === undefined ? !this._set.has(name) : on) this._set.add(name); else this._set.delete(name); },
      add(name) { this._set.add(name); }, remove(name) { this._set.delete(name); },
      contains(name) { return this._set.has(name); },
    },
    append(...kids) { for (const kid of kids) node.children.push(kid); },
    replaceChildren(...kids) { node.children = kids.slice(); },
    setAttribute() {}, removeAttribute() {}, addEventListener() {},
    querySelector() { return element('span'); }, querySelectorAll() { return []; },
  };
  Object.defineProperty(node, 'textContent', {
    get() { return node._text; },
    set(value) { node._text = String(value); node.children = []; },
  });
  return node;
}
const textOf = node => [node._text, ...(node.children ?? []).map(textOf)].join(' ');

function editor(presetValue = basePreset(), fetchImpl) {
  const nodes = new Map();
  const get = id => { if (!nodes.has(id)) nodes.set(id, element('div')); return nodes.get(id); };
  const requests = [];
  const fetch = fetchImpl ?? (async (url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ revision: 1 }) };
  });
  const script = dshTemplateUiScript() + readFileSync(new URL('../web/spreset-tools.js', import.meta.url), 'utf8').replace(/^export /gm, '') + '\n' + readFileSync(new URL('../web/request-preview.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../web/editor.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace("await import('./dsh-template-editor.js')", '({ renderDshSections: globalThis.renderDshSections })').replace('await guard(() => reload())();', '');
  const context = {
    URLSearchParams, structuredClone, console, fetch, __initialPreset: presetValue,
    observeRequestEvents: () => () => {},
    observeDisplayAvailability: notify => { context.notifyAvailability = notify; notify({ available: true }); return () => {}; },
    location: { search: '?sessionId=s' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 1, clearTimeout() {},
    confirm: () => true,
    Option: function (text, value) { const option = element('option'); option.textContent = text; option.value = value; return option; },
    crypto: { randomUUID: () => 'uuid' },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    document: { getElementById: get, querySelector: () => element('section'), addEventListener() {}, createElement: element, createTextNode: text => ({ _text: text, children: [] }) },
  };
  runInNewContext(script + `
    const __originalRenderEditor = renderEditor;
    renderList = () => {}; renderEditor = () => {};
    function __textOf(node) { return [node._text || '', ...((node.children ?? []).map(__textOf))].join(' '); }
    preset = structuredClone(__initialPreset);
    globalThis.regexUi = {
      load(value) { preset = value; selectedId = ''; renderRegexPanel(); return preset; },
      preset: () => preset,
      requestSettings: () => renderRequestSettings(),
      openDsh(info) { state.sessionMode = info.modeId; state.dshSystemTemplate = info; selectedPrompt = DSH_SYSTEM_PROMPT_TEMPLATE_ID; __originalRenderEditor(); },
      scripts: () => regexScripts(),
      options: () => regexOptions(),
      dirty: () => dirty,
      add: () => regexAdd(),
      remove: index => regexRemove(index),
      move: (index, delta) => regexMove(index, delta),
      duplicate: index => regexDuplicate(index),
      importRules: parsed => { const result = regexImportRules(parsed); renderRegexPanel();
        return { added: result.added, updated: result.updated, skipped: result.skipped }; },
      addPlan(plan) { regexPlan = plan; renderRegexSkipped(); renderRegexList(); },
      showResult(value) { regexTestResult = value; renderRegexTest(); },
      list: () => $('regex-list').children.map(__textOf),
      skipped: () => $('regex-skipped-body').children.map(__textOf),
      hits: () => $('regex-test-result').children.map(__textOf),
      beforePlan: () => regexPlan,
      editorText: () => __textOf($('regex-editor')),
      editorBox: () => $('regex-editor'),
      savePreset: () => persistPresetDraft({ force: true }),
      previewWarnings: result => { show(result); return $('warnings').textContent; },
    };
  `, context);
  return { ...context.regexUi, get, requests, nodes, availability: value => context.notifyAvailability({ available: value }) };
}

test('the regex list shows name, order, enabled state, target and depth range', () => {
  const ui = editor(basePreset({
    extensions: {
      regex_scripts: [
        { id: 'a', scriptName: '清理括号', findRegex: '\\(x\\)', replaceString: '', placement: [1, 2], promptOnly: true, minDepth: 0, maxDepth: 3 },
        { id: 'b', scriptName: '显示侧规则', findRegex: 'y', replaceString: '', placement: 2, promptOnly: false, disabled: true },
      ],
      untouched: { keep: true },
    },
  }));
  ui.load(ui.preset());
  const rows = ui.list();
  assert.equal(rows.length, 2);
  assert.match(rows[0], /1\. 清理括号/);
  assert.match(rows[0], /用户正文 \+ 助手正文/);
  assert.match(rows[0], /深度 0–3/);
  assert.match(rows[1], /2\. 显示侧规则/);
  assert.match(rows[1], /助手正文/);
  assert.match(rows[1], /全部深度/);
});

test('the panel edits the preset draft the existing save path persists', () => {
  const ui = editor(basePreset({ extensions: { regex_scripts: [], untouched: { keep: true } } }));
  ui.load(ui.preset());
  ui.add();
  assert.equal(ui.scripts().length, 1);
  assert.equal(ui.scripts()[0].promptOnly, true);
  assert.deepEqual([...ui.scripts()[0].placement], [1, 2]);
  assert.equal(ui.dirty(), true, 'editing rules marks the preset draft dirty for save/auto-save');

  const firstId = ui.scripts()[0].id;
  ui.duplicate(0);
  assert.equal(ui.scripts().length, 2);
  assert.equal(ui.scripts()[1].id !== firstId, true, 'the copy gets its own id');
  assert.match(ui.scripts()[1].scriptName, /副本/);

  ui.scripts()[1].scriptName = '第二条';
  ui.move(0, 1);
  assert.equal(ui.scripts()[0].scriptName, '第二条');
  ui.move(1, -1);
  assert.equal(ui.scripts()[0].id, firstId);

  ui.remove(0);
  assert.equal(ui.scripts().length, 1);
  assert.deepEqual({ ...ui.preset().extensions.untouched }, { keep: true }, 'other extension fields survive');

  // The switches merge into the plugin namespace and keep every other field.
  const onchange = ui.get('regex-enabled').onchange;
  ui.get('regex-enabled').checked = true;
  onchange();
  assert.equal(ui.options().enabled, true);
  assert.deepEqual({ ...ui.preset().extensions.untouched }, { keep: true });
  ui.get('regex-include-prefill').checked = true;
  ui.get('regex-include-prefill').onchange();
  assert.equal(ui.options().includePrefill, true);
  assert.equal(ui.options().enabled, true);
});

test('importing ST rules merges into the array and never turns the master switch on', () => {
  const ui = editor(basePreset({
    extensions: {
      regex_scripts: [{ id: 'keep', scriptName: '已有规则', findRegex: 'a', replaceString: 'b', placement: 1, promptOnly: true }],
      'dsh-preset-enhance': { promptRegex: { enabled: false, includePrefill: false }, other: 7 },
    },
  }));
  ui.load(ui.preset());
  const result = ui.importRules([
    { id: 'keep', scriptName: '已有规则改名', findRegex: 'a', replaceString: 'c', placement: 1, promptOnly: true },
    { scriptName: '新规则', findRegex: 'q', replaceString: 'w', placement: 2, promptOnly: false },
    { scriptName: '新规则', findRegex: 'q', replaceString: 'w', placement: 2, promptOnly: false },
  ]);
  assert.deepEqual({ added: result.added, updated: result.updated, skipped: result.skipped },
    { added: 1, updated: 1, skipped: 1 });
  assert.equal(ui.scripts().length, 2);
  assert.equal(ui.scripts()[0].replaceString, 'c', 'an exported id updates the rule with that id');
  assert.equal(ui.scripts()[1].promptOnly, false, 'import must not promote a display-side rule');
  assert.equal(ui.scripts()[1].id.length > 0, true, 'imported rules get an id');
  assert.equal(ui.options().enabled, false, 'the master switch is untouched by import');
  assert.equal(ui.preset().extensions['dsh-preset-enhance'].other, 7, 'other namespace fields survive');
});

test('the skipped area lists disabled, unsupported and out-of-window rules separately', () => {
  const ui = editor(basePreset({ extensions: { regex_scripts: [
    { id: 'a', scriptName: '停用', findRegex: 'x', replaceString: '', placement: [1], promptOnly: true, disabled: true },
    { id: 'b', scriptName: '显示侧', findRegex: 'x', replaceString: '', placement: [1], promptOnly: false },
    { id: 'c', scriptName: '深层', findRegex: 'x', replaceString: '', placement: [1], promptOnly: true, minDepth: 3 },
  ] } }));
  ui.load(ui.preset());
  ui.addPlan([
    { index: 0, name: '停用', runs: false, supported: true, targets: ['user'], unsupportedPlacements: [], reason: '已停用' },
    { index: 1, name: '显示侧', runs: false, supported: false, targets: ['user'], unsupportedPlacements: [], reason: '仅作用于显示侧或消息写入阶段，本次请求不执行' },
    { index: 2, name: '深层', runs: false, supported: true, targets: ['user'], unsupportedPlacements: [], reason: '深度 0 不在规则窗口内' },
  ]);
  const blocks = ui.skipped();
  const joined = blocks.join(' || ');
  assert.match(joined, /已停用（1）/);
  assert.match(joined, /当前不支持（1）/);
  assert.match(joined, /深度窗口外（1）/);
  assert.match(joined, /仅作用于显示侧或消息写入阶段/);
  assert.match(joined, /深度 0 不在规则窗口内/);
});

test('findRegex and replaceString are edited directly, the rest sits under 高级选项', () => {
  const ui = editor(basePreset({ extensions: { regex_scripts: [
    { id: 'a', scriptName: '规则', findRegex: 'x', replaceString: 'y', placement: [1], promptOnly: true },
  ] } }));
  ui.load(ui.preset());
  const box = ui.editorBox();
  const find = box.children.find(n => textOf(n.children[0] ?? {}) === '查找式 findRegex').children[1];
  const replace = box.children.find(n => textOf(n.children[0] ?? {}) === '替换串 replaceString').children[1];
  assert.equal(find.value, 'x');
  assert.equal(replace.value, 'y');
  find.value = 'foo(';
  find.oninput();
  replace.value = 'bar';
  replace.oninput();
  assert.equal(ui.scripts()[0].findRegex, 'foo(');
  assert.equal(ui.scripts()[0].replaceString, 'bar');
  const advanced = ui.editorText();
  assert.match(advanced, /trimStrings/);
  assert.match(advanced, /substituteRegex/);
  assert.match(advanced, /runOnEdit/);
});

test('regex edits ride the existing preset save', async () => {
  const ui = editor(basePreset({ extensions: { regex_scripts: [] } }));
  ui.load(ui.preset());
  ui.add();
  assert.equal(ui.dirty(), true);
  await ui.savePreset();
  const saved = ui.requests.find(request => request.action === 'save');
  assert.ok(saved, 'the preset save posts the draft');
  assert.equal(saved.preset.extensions.regex_scripts.length, 1);
  assert.equal(saved.preset.extensions.regex_scripts[0].scriptName, '新规则 1');
});

test('the request preview shows the prompt summary, and the card states both channels', async () => {
  const ui = editor();
  const warnings = ui.previewWarnings({
    messages: [], warnings: ['已有提示'],
    assistantPrefix: { active: false },
    promptRegex: { enabled: true, includePrefill: false, rules: 3, applied: ['清理'] },
  });
  assert.match(warnings, /提示词正则：已启用 · 规则 3 条 · 本次命中：清理/);
  assert.match(warnings, /已有提示/);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /提示词正则处理请求副本/);
  assert.match(html, /正文正则处理聊天显示/);
  assert.match(html, /id="regex-display-enabled"/);
  assert.match(html, /id="regex-test-text"/);
  assert.match(html, /id="regex-skipped"/);
});

test('the test box posts to the shared regex entry and keeps 命中 / 未命中 / 不适用 apart', async () => {
  const ui = editor(basePreset({ extensions: { regex_scripts: [
    { id: 'a', scriptName: '命中规则', findRegex: 'x', replaceString: '', placement: [1], promptOnly: true },
  ] } }));
  ui.load(ui.preset());
  ui.get('regex-test-text').value = 'a(b)c';
  ui.get('regex-test-target').value = 'user';
  ui.get('regex-test-depth').value = '2';
  await ui.get('regex-test-run').onclick();
  assert.equal(ui.requests.length, 1);
  const body = ui.requests[0];
  assert.equal(body.action, 'regex-test');
  assert.equal(body.text, 'a(b)c');
  assert.equal(body.target, 'user');
  assert.equal(body.depth, 2);
  // The draft is posted as-is (JSON comparison: the vm realm makes the objects reference-unequal).
  assert.equal(JSON.stringify(body.preset), JSON.stringify(ui.preset()), 'the draft preset is sent as-is');
  assert.deepEqual(body.preset.extensions.regex_scripts.map(script => script.id), ['a']);

  ui.showResult({
    depth: -1, target: 'prefill', notes: ['未开启“同时处理预填充”：真实请求不会处理预填充'],
    rules: [
      { index: 0, name: '命中规则', applicable: true, hit: true, reason: '' },
      { index: 1, name: '没匹配上', applicable: true, hit: false, reason: '' },
      { index: 2, name: '显示侧', applicable: false, hit: false, reason: '仅作用于显示侧或消息写入阶段，本次请求不执行' },
    ],
    result: { before: 'before', after: 'after', applied: ['命中规则'], changed: true },
  });
  const rendered = ui.hits().join(' || ');
  assert.match(rendered, /命中：命中规则/);
  assert.match(rendered, /未命中（规则可执行，但这段文本没有匹配）：没匹配上/);
  assert.match(rendered, /仅作用于显示侧或消息写入阶段，本次请求不执行：显示侧/);
  assert.match(ui.get('regex-test-note').textContent, /使用深度 -1/);
  assert.match(ui.get('regex-test-note').textContent, /预填充/);
});


test('request sliders and manual inputs stay synchronized, clamp the range, and save with stream selection', async () => {
  const ui = editor(basePreset()); ui.requestSettings();
  assert.equal(ui.get('request-max-tokens').value, '0'); assert.equal(ui.get('request-stream').checked, true);
  ui.get('request-max-tokens-range').value = '789012'; ui.get('request-max-tokens-range').oninput();
  assert.equal(ui.get('request-max-tokens').value, '789012'); assert.equal(ui.preset().dsh_request.max_tokens, 789012);
  ui.get('request-max-tokens').value = '2000000'; ui.get('request-max-tokens').oninput();
  assert.equal(ui.get('request-max-tokens-range').value, '1000000');
  ui.get('request-max-tokens').value = '-1'; ui.get('request-max-tokens').oninput();
  assert.equal(ui.get('request-max-tokens-range').value, '0');
  ui.get('request-stream').checked = false; ui.get('request-stream').onchange(); await ui.savePreset();
  const saved = ui.requests.find(request => request.action === 'save');
  assert.equal(saved.preset.dsh_request.max_tokens, 0); assert.equal(saved.preset.dsh_request.stream, false);
});

test('pinned DSH body is editable by mode and reset removes only its override', async () => {
  const info = { available: true, modeId: 'standard', template: 'Default {{dsh::var::model}}', variables: ['model'], sections: [] };
  const ui = editor(basePreset(), async () => ({ ok: true, json: async () => info }));
  ui.openDsh(info); assert.equal(ui.get('content').disabled, false); assert.equal(ui.get('content').value, info.template);
  assert.equal(ui.get('role').disabled, true);
  ui.get('content').value = 'Custom {{dsh::var::model}}'; ui.get('content').oninput();
  assert.equal(ui.preset().dsh_system_prompt_templates.standard, 'Custom {{dsh::var::model}}');
  ui.preset().dsh_system_prompt_templates.other = 'Other template';
  await ui.get('dsh-template-reset').onclick();
  assert.equal(ui.preset().dsh_system_prompt_templates.standard, undefined); assert.equal(ui.preset().dsh_system_prompt_templates.other, 'Other template');
});


test('changing modes displays its own default or edited template without overwriting the other mode draft', () => {
  const ui = editor(basePreset());
  const info = modeId => ({ available: true, modeId, template: 'Default ' + modeId, variables: [], sections: [] });
  ui.openDsh(info('standard')); ui.get('content').value = 'Edited standard'; ui.get('content').oninput();
  ui.openDsh(info('plugin-mode')); assert.equal(ui.get('content').value, 'Default plugin-mode');
  ui.get('content').value = 'Edited plugin'; ui.get('content').oninput();
  ui.openDsh(info('standard')); assert.equal(ui.get('content').value, 'Edited standard');
  ui.openDsh(info('plugin-mode')); assert.equal(ui.get('content').value, 'Edited plugin');
  ui.openDsh(info('untouched')); assert.equal(ui.get('content').value, 'Default untouched');
  assert.equal(ui.preset().dsh_system_prompt_templates.untouched, undefined);
});


test('workbench persists independent prompt/display switches and shared rule channels', async () => {
  const p = basePreset({extensions:{regex_scripts:[rule({markdownOnly:false})],
    'dsh-preset-enhance':{promptRegex:{enabled:true,includePrefill:true},displayRegex:{enabled:false,keep:'future'}},untouched:{keep:true}}});
  const ui=editor(p);ui.load(ui.preset());
  assert.equal(ui.get('regex-enabled').checked,true);assert.equal(ui.get('regex-display-enabled').checked,false);
  ui.get('regex-display-enabled').checked=true;ui.get('regex-display-enabled').onchange();
  const controls=ui.editorBox().children.find(n=>n.children.some(c=>c.children?.[1]?.id==='regex-rule-display'));
  const display=controls.children.find(n=>n.children[1].id==='regex-rule-display').children[1];
  const prompt=controls.children.find(n=>n.children[1].id==='regex-rule-prompt').children[1];
  display.checked=true;display.onchange();prompt.checked=false;prompt.onchange();
  await ui.savePreset();const saved=ui.requests.find(r=>r.action==='save');
  assert.equal(saved.preset.extensions.regex_scripts[0].markdownOnly,true);
  assert.equal(saved.preset.extensions.regex_scripts[0].promptOnly,false);
  assert.equal(saved.preset.extensions['dsh-preset-enhance'].promptRegex.includePrefill,true);
  assert.equal(saved.preset.extensions['dsh-preset-enhance'].promptRegex.enabled,true);
  assert.equal(saved.preset.extensions['dsh-preset-enhance'].displayRegex.enabled,true);
  assert.equal(saved.preset.extensions['dsh-preset-enhance'].displayRegex.keep,'future');
  ui.load(saved.preset);assert.equal(ui.get('regex-display-enabled').checked,true);
});

test('workbench display trial selects assistant and discards a reply after changing channels', async () => {
  let finish;const ui=editor(basePreset({extensions:{regex_scripts:[rule({markdownOnly:true})]}}),async()=>new Promise(resolve=>{finish=()=>resolve({ok:true,json:async()=>({channel:'display',depth:0,target:'assistant',notes:[],rules:[],result:{before:'a',after:'b',applied:[],changed:true}})});}));
  ui.load(ui.preset());ui.get('regex-test-target').value='prefill';ui.get('regex-test-depth').value='-1';
  ui.get('regex-test-channel').value='display';ui.get('regex-test-channel').onchange();
  assert.equal(ui.get('regex-test-target').value,'assistant');assert.equal(ui.get('regex-test-target').disabled,true);assert.equal(ui.get('regex-test-depth').value,'0');
  const pending=ui.get('regex-test-run').onclick();
  ui.get('regex-test-channel').value='prompt';ui.get('regex-test-channel').onchange();finish();await pending;
  assert.equal(ui.get('regex-test-target').disabled,false);assert.equal(ui.get('regex-test-note').textContent,'');
});

test('display regex-test uses display applicability without executing prompt-only rules or mutating variables', async () => {
  const harness=await createHarness();try {
    const p=presetWith([rule({id:'d',scriptName:'正文',findRegex:'/foo/g',replaceString:'bar',promptOnly:false,markdownOnly:true,placement:2}),rule({id:'p',scriptName:'提示词',findRegex:'bar',replaceString:'wrong',markdownOnly:false})],{enabled:false});
    p.extensions['dsh-preset-enhance'].displayRegex={enabled:true};
    const result=await test$(harness,p,{channel:'display',text:'foo',target:'user'});
    assert.equal(result.statusCode,200);assert.equal(result.payload.channel,'display');assert.equal(result.payload.target,'assistant');assert.equal(result.payload.enabled,true);
    assert.equal(result.payload.result.after,'bar');assert.deepEqual(result.payload.result.applied,['正文']);assert.equal(result.payload.rules[0].applicable,true);assert.equal(result.payload.rules[1].applicable,false);
    assert.equal(result.payload.rules[1].reason,'未选择正文显示');assert.deepEqual(result.payload.notes,[]);
    const prompt=await test$(harness,p,{channel:'prompt',target:'assistant',text:'foo'});assert.equal(prompt.payload.result.after,'foo');
    p.extensions['dsh-preset-enhance'].displayRegex.enabled=false;
    const off=await test$(harness,p,{channel:'display',text:'foo',depth:0});assert.equal(off.payload.result.after,'bar');assert.equal(off.payload.enabled,false);assert.match(off.payload.notes[0],/正文总开关/);
  } finally {await harness.cleanup();}
});

 test('unavailable display package disables the switch without changing the persisted preference', async () => {
  const p = basePreset({ extensions: { regex_scripts: [], 'dsh-preset-enhance': { displayRegex: { enabled: true }, promptRegex: { enabled: true } } } });
  const ui = editor(p); ui.load(ui.preset());
  ui.availability(false);
  assert.equal(ui.get('regex-display-enabled').checked, false);
  assert.equal(ui.get('regex-display-enabled').disabled, true);
  assert.equal(ui.preset().extensions['dsh-preset-enhance'].displayRegex.enabled, true);
  assert.equal(ui.get('regex-enabled').checked, true);
  assert.equal(ui.dirty(), false);
  ui.get('regex-display-enabled').checked = true; ui.get('regex-display-enabled').onchange();
  assert.equal(ui.get('regex-display-enabled').checked, false);
  ui.availability(true);
  assert.equal(ui.get('regex-display-enabled').checked, true);
  assert.equal(ui.get('regex-display-enabled').disabled, false);
  ui.preset().extensions['dsh-preset-enhance'].displayRegex.enabled = false;
  ui.availability(false); ui.availability(true);
  assert.equal(ui.get('regex-display-enabled').checked, false);
});

test('DSH section controls write the shared preset draft, keep inherited sections and reveal missing sources', async () => {
  const info={available:true,modeId:'standard',template:'{{dsh::section::identity}}',text:'Default model',values:{'dsh::section::identity':'Default model','dsh::var::model':'model'},variables:['model'],sections:[{name:'identity',order:-1000,template:'Default {{dsh::var::model}}',text:'Default model',macro:'{{dsh::section::identity}}'}],contexts:[{name:'cwd',text:'/fictional'}]};
  const ui=editor(basePreset());ui.openDsh(info);
  assert.equal(ui.get('content-field').hidden,true);
  const root=ui.get('dsh-template-sections');
  const preview=root.children.find(n=>n.tagName==='details'&&n.children[0].textContent==='完整组装预览');
  preview.open=true;preview.ontoggle({target:preview});
  const layer=root.children.find(n=>n.tagName==='details'&&n.dataset.dshLayer==='identity');
  assert.ok(layer,'identity section should be grouped under the identity layer');
  const panel=layer.children[1].children.find(n=>n.tagName==='details'&&n.dataset.dshSection==='identity');
  assert.ok(panel);
  const select=panel.children[1].children[0],input=panel.children[2];
  select.value='custom';select.onchange();input.value='Edited {{dsh::var::model}}';input.oninput();
  assert.equal(ui.preset().dsh_system_prompt_sections.standard.identity.template,input.value);
  assert.match(textOf(root),/Edited model/);
  assert.match(textOf(panel.children[0]),/自定义/);
  select.value='disabled';select.onchange();assert.equal(ui.preset().dsh_system_prompt_sections.standard.identity.mode,'disabled');
  assert.match(textOf(panel.children[0]),/已禁用/);
  select.value='default';select.onchange();assert.equal(ui.preset().dsh_system_prompt_sections.standard,undefined);
  input.value='Saved';select.value='custom';select.onchange();await ui.savePreset();
  assert.equal(ui.requests.find(r=>r.action==='save').preset.dsh_system_prompt_sections.standard.identity.template,'Saved');
  ui.openDsh({...info,sections:[]});
  const dormantLayer=root.children.find(n=>n.tagName==='details'&&n.dataset.dshLayer==='dormant');
  assert.ok(dormantLayer,'missing sources should appear in the dormant layer');
  assert.match(textOf(root),/来源不可用/);
  assert.equal(ui.preset().dsh_system_prompt_sections.standard.identity.template,'Saved');
});

test('DSH sections group by canonical order bands, skip empty layers and fall back by name/prefix', () => {
  const sections=[
    {name:'harness:identity',order:-1000,template:'id',text:'id',macro:'{{dsh::section::harness:identity}}'},
    {name:'deployment:persona-prefix',order:0,complete:true,template:'pre',text:'pre',macro:'{{dsh::section::deployment:persona-prefix}}'},
    {name:'plan:policy',order:500,template:'plan',text:'plan',macro:'{{dsh::section::plan:policy}}'},
    {name:'tool:bash',order:1000,template:'bash',text:'bash',macro:'{{dsh::section::tool:bash}}'},
    {name:'tools:sdk',order:5000,template:'sdk',text:'sdk',macro:'{{dsh::section::tools:sdk}}'},
    {name:'app:web-surface',order:10100,template:'web',text:'web',macro:'{{dsh::section::app:web-surface}}'},
    {name:'deployment:persona-suffix',order:10200,template:'suf',text:'suf',macro:'{{dsh::section::deployment:persona-suffix}}'},
    {name:'custom:unknown',template:'unk',text:'unk',macro:'{{dsh::section::custom:unknown}}'},
    {name:'behavior:custom',template:'beh',text:'beh',macro:'{{dsh::section::behavior:custom}}'},
    {name:'tool:custom',template:'tc',text:'tc',macro:'{{dsh::section::tool:custom}}'},
    {name:'mcp:demo',template:'mcp',text:'mcp',macro:'{{dsh::section::mcp:demo}}'},
    {name:'ui:card',template:'ui',text:'ui',macro:'{{dsh::section::ui:card}}'},
  ];
  const info={available:true,modeId:'standard',template:'',text:'',values:{},variables:[],sections,contexts:[]};
  const ui=editor(basePreset());ui.openDsh(info);
  const root=ui.get('dsh-template-sections');
  const layerIds=root.children.filter(n=>n.tagName==='details'&&n.dataset.dshLayer).map(n=>n.dataset.dshLayer);
  assert.deepEqual(layerIds,['identity','behavior','tools','integrations','surface','suffix','other']);
  const identityLayer=root.children.find(n=>n.dataset?.dshLayer==='identity');
  const prefixPanel=identityLayer.children[1].children.find(n=>n.dataset?.dshSection==='deployment:persona-prefix');
  assert.match(textOf(prefixPanel.children[0]),/完整覆盖/);
  assert.match(textOf(prefixPanel.children[0]),/order 0/);
  const behaviorLayer=root.children.find(n=>n.dataset?.dshLayer==='behavior');
  assert.deepEqual(behaviorLayer.children[1].children.filter(n=>n.dataset?.dshSection).map(n=>n.dataset.dshSection),['plan:policy','behavior:custom']);
  const toolsLayer=root.children.find(n=>n.dataset?.dshLayer==='tools');
  assert.deepEqual(toolsLayer.children[1].children.filter(n=>n.dataset?.dshSection).map(n=>n.dataset.dshSection),['tool:bash','tool:custom']);
  const integrationsLayer=root.children.find(n=>n.dataset?.dshLayer==='integrations');
  assert.deepEqual(integrationsLayer.children[1].children.filter(n=>n.dataset?.dshSection).map(n=>n.dataset.dshSection),['tools:sdk','mcp:demo']);
  const surfaceLayer=root.children.find(n=>n.dataset?.dshLayer==='surface');
  assert.deepEqual(surfaceLayer.children[1].children.filter(n=>n.dataset?.dshSection).map(n=>n.dataset.dshSection),['app:web-surface','ui:card']);

  // Empty active layers are omitted.
  ui.openDsh({...info,sections:[sections[0],sections[6]]});
  const sparseIds=root.children.filter(n=>n.tagName==='details'&&n.dataset.dshLayer).map(n=>n.dataset.dshLayer);
  assert.deepEqual(sparseIds,['identity','suffix']);
});

test('DSH layer bulk disable, layer reset and dormant cleanup stay scoped to current mode', () => {
  const sections=[
    {name:'harness:identity',order:-1000,template:'id',text:'id',macro:'{{dsh::section::harness:identity}}'},
    {name:'tool:bash',order:1000,template:'bash',text:'bash',macro:'{{dsh::section::tool:bash}}'},
    {name:'tool:read',order:1100,template:'read',text:'read',macro:'{{dsh::section::tool:read}}'},
  ];
  const preset=basePreset({dsh_system_prompt_sections:{
    standard:{'gone:plugin':{mode:'custom',template:'old'}},
    other:{'tool:bash':{mode:'custom',template:'other mode'}},
  }});
  const ui=editor(preset);
  const info={available:true,modeId:'standard',template:'',text:'',values:{},variables:[],sections,contexts:[]};
  ui.openDsh(info);
  const root=ui.get('dsh-template-sections');
  const toolsLayer=root.children.find(n=>n.dataset?.dshLayer==='tools');
  const toolsActions=toolsLayer.children[1].children[0].children[1];
  const disableAllBtn=toolsActions.children[0],resetLayerBtn=toolsActions.children[1];
  assert.equal(disableAllBtn.disabled,false);
  assert.equal(resetLayerBtn.disabled,true);
  disableAllBtn.onclick();
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['tool:bash'].mode,'disabled');
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['tool:read'].mode,'disabled');
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['harness:identity'],undefined);
  assert.equal(ui.preset().dsh_system_prompt_sections.other['tool:bash'].template,'other mode');
  assert.equal(disableAllBtn.disabled,true);
  assert.equal(resetLayerBtn.disabled,false);
  resetLayerBtn.onclick();
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['tool:bash'],undefined);
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['tool:read'],undefined);
  assert.equal(ui.preset().dsh_system_prompt_sections.standard['gone:plugin'].template,'old');

  const dormantLayer=root.children.find(n=>n.dataset?.dshLayer==='dormant');
  const clearBtn=dormantLayer.children[1].children[0].children[1].children[0];
  clearBtn.onclick();
  assert.equal(ui.preset().dsh_system_prompt_sections.standard,undefined);
  assert.equal(ui.preset().dsh_system_prompt_sections.other['tool:bash'].template,'other mode');
});

test('DSH layer filter expands matches without overwriting saved disclosure state and expand/collapse buttons persist', () => {
  const storage=new Map();
  const sections=[
    {name:'harness:identity',order:-1000,template:'id',text:'Harness opener',macro:'{{dsh::section::harness:identity}}'},
    {name:'tool:bash',order:1000,template:'bash',text:'Check exit code marker',macro:'{{dsh::section::tool:bash}}'},
    {name:'tool:read',order:1100,template:'read',text:'Inspect text files',macro:'{{dsh::section::tool:read}}'},
  ];
  const info={available:true,modeId:'standard',template:'',text:'',values:{},variables:[],sections,contexts:[]};
  const nodes=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,element('div'));return nodes.get(id);};
  const script=dshTemplateUiScript()+readFileSync(new URL('../web/spreset-tools.js',import.meta.url),'utf8').replace(/^export /gm,'')+'\n'+
    readFileSync(new URL('../web/request-preview.js',import.meta.url),'utf8')+'\n'+
    readFileSync(new URL('../web/editor.js',import.meta.url),'utf8').replace(/^import .*;\r?\n/gm,'')
      .replace("await import('./dsh-template-editor.js')",'({ renderDshSections: globalThis.renderDshSections })')
      .replace('await guard(() => reload())();','');
  const context={
    URLSearchParams,structuredClone,console,fetch:async()=>({ok:true,json:async()=>({revision:1})}),
    observeRequestEvents:()=>()=>{},observeDisplayAvailability:notify=>{notify({available:true});return ()=>{};},
    location:{search:'?sessionId=s'},
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    setTimeout:()=>1,clearTimeout(){},confirm:()=>true,
    Option:function(text,value){const o=element('option');o.textContent=text;o.value=value;return o;},
    crypto:{randomUUID:()=>'uuid'},
    window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},
    document:{getElementById:get,querySelector:()=>element('section'),addEventListener(){},createElement:element,createTextNode:t=>({_text:t,children:[]})},
  };
  runInNewContext(script+`;globalThis.openInfo=(p,i)=>{preset=p;state={revision:1,presets:[],sessionMode:'standard',dshSystemTemplate:i};selectedPrompt=DSH_SYSTEM_PROMPT_TEMPLATE_ID;renderEditor();};`,context);
  context.openInfo(basePreset(),info);
  const root=get('dsh-template-sections');
  const toolbar=root.children[0];
  const filter=toolbar.children[1],expandAll=toolbar.children[2],collapseAll=toolbar.children[3];
  const identityLayer=root.children.find(n=>n.dataset?.dshLayer==='identity');
  const toolsLayer=root.children.find(n=>n.dataset?.dshLayer==='tools');
  assert.equal(identityLayer.open,true,'identity defaults open');
  assert.equal(toolsLayer.open,false,'tools defaults collapsed');

  filter.value='exit code';filter.oninput();
  assert.equal(identityLayer.hidden,true);
  assert.equal(toolsLayer.hidden,false);
  assert.equal(toolsLayer.open,true);
  assert.equal(storage.get('dsh-preset-enhance:disclosure:dsh-layer:standard:tools'),undefined,'filtering does not overwrite disclosure preference');
  const bashPanel=toolsLayer.children[1].children.find(n=>n.dataset?.dshSection==='tool:bash');
  const readPanel=toolsLayer.children[1].children.find(n=>n.dataset?.dshSection==='tool:read');
  assert.equal(bashPanel.hidden,false);
  assert.equal(readPanel.hidden,true);

  filter.value='';filter.oninput();
  assert.equal(identityLayer.hidden,false);
  assert.equal(toolsLayer.hidden,false);
  assert.equal(toolsLayer.open,false,'clearing filter restores previous collapsed state');
  assert.equal(readPanel.hidden,false);

  expandAll.onclick();
  assert.equal(toolsLayer.open,true);
  assert.equal(storage.get('dsh-preset-enhance:disclosure:dsh-layer:standard:tools'),'1');
  collapseAll.onclick();
  assert.equal(identityLayer.open,false);
  assert.equal(toolsLayer.open,false);
  assert.equal(storage.get('dsh-preset-enhance:disclosure:dsh-layer:standard:identity'),'0');
  assert.equal(storage.get('dsh-preset-enhance:disclosure:dsh-layer:standard:tools'),'0');

  filter.value='no-such-section-xyz';filter.oninput();
  const emptyNotice=root.children.find(n=>n.className==='muted dsh-filter-empty');
  assert.equal(emptyNotice.hidden,false);
});

test('whole-body/section switches are explicit and preserve overrides of other modes', () => {
  const ui=editor(basePreset({dsh_system_prompt_templates:{standard:'Old entire body',other:'Other body'},dsh_system_prompt_sections:{other:{x:{mode:'disabled'}}}}));
  const info={available:true,modeId:'standard',template:'',values:{},variables:[],sections:[]};ui.openDsh(info);
  assert.equal(ui.get('content-field').hidden,false);assert.equal(ui.get('content').value,'Old entire body');
  ui.get('dsh-template-sections').children[0].children[0].onclick();
  ui.openDsh(info);
  assert.equal(ui.preset().dsh_system_prompt_templates.standard,undefined);
  assert.equal(ui.get('content-field').hidden,true);
  assert.equal(ui.preset().dsh_system_prompt_templates.other,'Other body');
  assert.equal(ui.preset().dsh_system_prompt_sections.other.x.mode,'disabled');
  ui.get('dsh-template-sections').children[0].children[0].onclick();
  ui.openDsh(info);
  assert.equal(ui.preset().dsh_system_prompt_templates.standard,'');
  assert.equal(ui.get('content-field').hidden,false);
});

test('a missing optional DSH module does not block the complete workbench bootstrap or saved preset loading', async () => {
  const nodes=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,element('div'));return nodes.get(id);};
  const preset=basePreset();
  const config={revision:7,presets:[{id:'saved',name:'Fictional saved preset',preset}],selectedPresetId:'saved',sessionMode:'standard',
    binding:{enabled:true,presetId:'saved',values:{user:'Fictional user',char:'Fictional assistant'},markers:{}},toolCatalogs:{},
    dshSystemTemplate:{available:true,modeId:'standard',template:'Default',variables:[],sections:[]}};
  const requests=[];
  const source=readFileSync(new URL('../web/spreset-tools.js',import.meta.url),'utf8').replace(/^export /gm,'')+'\n'+
    readFileSync(new URL('../web/request-preview.js',import.meta.url),'utf8')+'\n'+
    readFileSync(new URL('../web/editor.js',import.meta.url),'utf8').replace(/^import .*;\r?\n/gm,'')
      .replace("import('./dsh-template-editor.js')","Promise.reject(new Error('404 optional editor unavailable'))");
  const context={URLSearchParams,structuredClone,AbortController,console,
    observeRequestEvents:()=>()=>{},observeDisplayAvailability:notify=>{notify({available:true});return ()=>{};},
    location:{search:'?sessionId=s'},CSS:{escape:value=>value},
    localStorage:{getItem:()=>null,setItem(){},removeItem(){}},setTimeout:()=>1,clearTimeout(){},
    confirm:()=>true,crypto:{randomUUID:()=> 'fictional'},
    Option:function(text,value){const option=element('option');option.textContent=text;option.value=value;return option;},
    window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},
    document:{getElementById:get,createElement:element,querySelector:()=>element('div'),addEventListener(){},createTextNode:text=>({_text:text,children:[]})},
    fetch:async(_url,options)=>{const body=options?.body?JSON.parse(options.body):null;requests.push(body);return {ok:true,json:async()=>body?.action==='prefill-inspect'?{assistantPrefix:{active:false}}:config};},
  };
  await runInNewContext('(async()=>{'+source+`;globalThis.openDsh=()=>{selectedPrompt=DSH_SYSTEM_PROMPT_TEMPLATE_ID;renderEditor();};})()`,context);
  assert.equal(get('status').textContent,'已加载');
  assert.equal(get('name').value,'Fictional saved preset');
  assert.equal(get('library').value,'saved');
  assert.equal(get('enabled').checked,true);
  assert.equal(get('user').value,'Fictional user');
  assert.ok(get('used-prompts').children.length>0);
  context.openDsh();
  assert.match(get('dsh-template-sections').textContent,/未能加载/);
  assert.equal(get('content').disabled,true,'failed optional panel cannot accidentally overwrite section settings');
  assert.equal(get('library').value,'saved');
  assert.equal(requests.filter(body=>body?.action==='save').length,0,'loading failure never clears or writes saved configuration');
});
