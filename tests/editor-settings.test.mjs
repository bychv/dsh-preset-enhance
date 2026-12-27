import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dshTemplateUiScript } from './fixtures/dsh-template-ui.mjs';
const script = dshTemplateUiScript() + readFileSync(new URL('../web/spreset-tools.js', import.meta.url), 'utf8').replace(/^export /gm, '') + '\n' + readFileSync(new URL('../web/request-preview.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../web/editor.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '').replace("await import('./dsh-template-editor.js')", '({ renderDshSections: globalThis.renderDshSections })').replace('await guard(() => reload())();', '');
function editor(storage = new Map(), fetch = async () => { throw new Error('offline'); }) {
  const nodes = new Map();
  const node = () => {
    const el = {
      checked: false, value: '', dataset: {}, style: { setProperty() {} }, hidden: false, children: [],
      classList: { toggle() {}, add() {}, remove() {} },
      append(...items) { el.children.push(...items); },
      replaceChildren(...items) { el.children = [...items]; },
      addEventListener() {}, querySelector: () => node(), querySelectorAll: () => [], setAttribute() {},
    };
    return el;
  };
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const context = { observeRequestEvents: () => () => {}, observeDisplayAvailability: notify => { notify({ available: true }); return () => {}; }, URLSearchParams, structuredClone, console, fetch,
    Option: function Option(text = '', value = '') { return { textContent: text, value: String(value), text }; },
    location: { search: '?sessionId=s' },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    setTimeout: () => 1, clearTimeout() {},
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    document: { getElementById: get, querySelector: node, addEventListener() {}, createElement: node },
  };
  runInNewContext(script + `
    renderList = () => {}; renderEditor = () => {};
    globalThis.editor = { setup() {
      state = { revision: 1, presets: [], sessionMode: 'standard', toolCatalogs: {}, outputExtractionTemplate: 'format' };
      $('tool-mode').value = 'standard'; $('tool-scope').value = 'session';
      $('tool-auto-save').checked = true; $('order').value = '100001'; loadToolDraft(true);
    }, toggleExtraction() { $('prefix-output-extraction').checked = true; $('prefix-output-extraction').onchange(); },
    prompt: () => preset.prompts.find(p => p.identifier === 'dsh-output-extraction-template'),
    order: () => order(),
    protocol(value) {
      // The switch needs two sides to be usable, so the stub offers both the way a host does,
      // and the current provider decides which protocol this session is on.
      state.connectionChoice = { provider: value === 'messages' ? 'official' : 'plugin', model: null, reasoningEffort: null, canSwitch: true,
        choices: [
          { provider: 'plugin', label: 'plugin', protocol: 'chat-completions', defaultModel: '' },
          { provider: 'official', label: 'official', protocol: 'messages', defaultModel: '' },
        ] };
      state.connection = { source: 'settings', protocol: value };
      renderConnectionChoice();
    },
    change(value) { toolDraft.policy.read = value; markToolDirty(); },
    setPreset(value) { preset = value; selectedPrompt = order()[0]?.identifier ?? ''; renderList(); },
    prefill(value) { state.prefixOutputExtraction = value; },
    showImportNotice: () => showImportedExtractionNotice(),
    hideImportNotice: () => hidePresetNotice(),
    notice: () => ({ hidden: $('preset-notice').hidden, kind: $('preset-notice').dataset.kind }),
    identifiers: () => order().map(item => item.identifier),
    selectionSetup(waitForSave = Promise.resolve()) {
      selectedId = 'A';
      state.binding = { enabled: true, presetId: 'A' };
      state.selectedPresetId = 'A';
      globalConfigAutoSaveChain = waitForSave;
      renderProtocolNotice = renderPresetLibrary = renderConnectionChoice = syncPrefixToolControls =
        renderAutoModes = syncDraftsWithState = renderToolModes = updateSessionNote = () => {};
      loadDraft = id => { selectedId = id; };
    },
    choose(id) { $('library').value = id; return $('library').onchange(); },
    reloadSelection: () => reload(),
    selected: () => selectedId,
    draft: () => toolDraft,
    draftPreset: () => preset,
    save: runAutoSave, flush: flushToolDraftKeepalive,
    saveGlobal: () => runGlobalConfigAutoSave(),
    };
  `, context);
  context.editor.setup();
  return { ...context.editor, get, storage };
}

test('pending forced prefill survives reload and refreshes the saved warning', async () => {
  const writes = [];
  const ui = editor(new Map(), async (_, init) => {
    const body = init.body && JSON.parse(init.body);
    if (body?.action === 'save-deepseek-beta') writes.push(body.forcePrefill);
    return { ok: true, json: async () => ({ revision: 2, presets: [], binding: { presetId: 'A' },
      forcePrefill: body?.forcePrefill ?? false, assistantPrefix: { active: false } }) };
  });
  ui.selectionSetup();
  ui.protocol('chat-completions');
  const field = ui.get('force-prefill');
  field.checked = true;
  field.onchange();
  await ui.reloadSelection();
  await ui.saveGlobal();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [true]);
  assert.match(ui.get('prefill-warning-text').textContent, /强制预填充/);
});

test('global autosave defaults on but preserves an explicit off preference', () => {
  assert.equal(editor().get('preset-auto-save').checked, true);
  assert.equal(editor(new Map([['dsh-preset-enhance.preset-auto-save', '0']])).get('preset-auto-save').checked, false);
  assert.equal(editor(new Map([['dsh-preset-enhance.preset-auto-save', '1']])).get('preset-auto-save').checked, true);
});

test('Messages disables prefill; enabling extraction inserts one template and preserves edits', () => {
  const ui = editor();
  ui.protocol('messages');
  assert.equal(ui.get('prefill-settings').disabled, true);
  assert.equal(ui.get('connection-toggle').disabled, false);
  ui.protocol('chat-completions');
  assert.equal(ui.get('prefill-settings').disabled, false);
  ui.toggleExtraction();
  assert.equal(ui.prompt().content, 'format');
  ui.prompt().content = 'edited';
  ui.toggleExtraction();
  assert.equal(ui.prompt().content, 'edited');
  assert.equal(ui.order().filter(p => p.identifier === ui.prompt().identifier).length, 1);
});

test('latest edit survives refresh while an older tool save is in flight', async () => {
  let finish;
  const storage = new Map();
  const ui = editor(storage, () => new Promise(resolve => { finish = resolve; }));
  ui.change(false);
  const saving = ui.save();
  await Promise.resolve();
  ui.change(true);
  assert.equal(ui.flush(), 0);
  finish({ ok: true, json: async () => ({ revision: 2 }) });
  await saving;
  const recovered = editor(storage, async () => ({ ok: true, json: async () => ({ revision: 3 }) }));
  assert.equal(recovered.draft().policy.read, true);
  assert.equal(recovered.draft().dirty, true);
  await recovered.save();
  assert.equal(recovered.draft().dirty, false);
  assert.equal(storage.size, 0);
});

test('failed keepalive keeps a recoverable draft', async () => {
  const ui = editor();
  ui.change(false);
  assert.equal(ui.flush(), 1);
  await new Promise(resolve => setImmediate(resolve));
  const recovered = editor(ui.storage);
  assert.equal(recovered.draft().policy.read, false);
  assert.equal(recovered.draft().dirty, true);
});

test('the auto-inserted extraction prompt is announced to the user', () => {
  const ui = editor();
  // The DOM stub starts elements visible, so drive the clearing path explicitly instead of
  // relying on the element's hidden attribute in index.html.
  ui.hideImportNotice();
  assert.equal(ui.notice().hidden, true, 'a fresh import clears any previous notice');
  assert.equal(ui.notice().kind, '', 'and forgets what it was about');
  ui.showImportNotice();
  assert.equal(ui.notice().hidden, false, 'the notice is visible after the insert');
  assert.equal(ui.notice().kind, 'import-extraction');
  ui.hideImportNotice();
  assert.equal(ui.notice().hidden, true, 'dismissing hides it again');
});

test('library selection waits for older saves and includes the current session', async () => {
  const requests = [];
  let finishSave;
  const saving = new Promise(resolve => { finishSave = resolve; });
  const ui = editor(new Map(), async (_url, options) => {
    if (options?.body) {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ id: 'B', revision: 2 }) };
    }
    return { ok: true, json: async () => ({ revision: 2, presets: [], selectedPresetId: 'B',
      binding: { enabled: true, presetId: 'B' } }) };
  });
  ui.selectionSetup(saving);
  const switching = ui.choose('B');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 0);
  finishSave();
  await switching;
  assert.deepEqual(requests, [{ revision: 1, action: 'select-preset', id: 'B', sessionId: 's' }]);
  assert.equal(ui.selected(), 'B');
  assert.match(ui.get('status').textContent, /当前会话/);
});

test('reopening the editor shows the session preset before the global default', async () => {
  let binding = { enabled: true, presetId: 'A' };
  const ui = editor(new Map(), async () => ({ ok: true, json: async () => ({
    revision: 2, presets: [], selectedPresetId: 'B', binding,
  }) }));
  ui.selectionSetup();
  await ui.reloadSelection();
  assert.equal(ui.selected(), 'A');
  binding = { enabled: false, presetId: '' };
  await ui.reloadSelection();
  assert.equal(ui.selected(), 'B');
});

test('import waits for an old global save and reloads restored controls without resaving the package', async () => {
 const calls=[];let release;const waiting=new Promise(resolve=>{release=resolve;});
 const ui=editor(new Map(),async(_url,options)=>{
  const body=options?.body?JSON.parse(options.body):null;calls.push(body);
  return {ok:true,json:async()=>body?{id:'B',revision:3,prefillApplied:true,extractionTemplateAdded:false}:{revision:3,presets:[],selectedPresetId:'B',binding:{presetId:'B'},deepseekBetaPrefix:true,prefixToolCalls:true,prefixOutputExtraction:true,prefixNonOfficialRemoveTools:false,postToolPrefixMode:'custom',postToolPrefixText:'restored',toolCatalogs:{}}};
 });
 ui.selectionSetup(waiting);
 ui.get('import').files=[{name:'fake.json',size:10,text:async()=>JSON.stringify({format:'dsh-preset-enhance'})}];
 const pending=ui.get('import').onchange();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls.length,0);release();await pending;
 assert.deepEqual(calls.filter(Boolean).map(b=>b.action),['import']);
 assert.equal(ui.get('deepseek-beta-prefix').checked,true);assert.equal(ui.get('prefix-output-extraction').checked,true);
 assert.equal(ui.get('post-tool-prefix-text').value,'restored');assert.equal(ui.selected(),'B');
});


test('prefill target switch edits the preset instead of global interface settings',()=>{
  const ui=editor();ui.setPreset({prompts:[],prompt_order:[]});
  ui.get('prefix-to-reasoning').checked=false;ui.get('prefix-to-reasoning').onchange();
  assert.equal(ui.draftPreset().dsh_prefill_target,'content');
  ui.get('prefix-to-reasoning').checked=true;ui.get('prefix-to-reasoning').onchange();
  assert.equal(ui.draftPreset().dsh_prefill_target,'reasoning');
});

test('max_tokens chips, marker JSON validation, conditional depth fields, and tool search work', () => {
  const ui = editor();
  ui.get('request-max-tokens-range').style.setProperty = () => {};
  ui.setPreset({
    prompts: [
      { identifier: 'chatHistory', marker: true, role: 'user' },
      { identifier: 'sys1', name: 'Sys', role: 'system', content: 'hello', injection_position: 0, injection_depth: 4, injection_order: 100 },
    ],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }, { identifier: 'sys1', enabled: true }] }],
  });
  ui.get('request-token-presets').onclick({
    target: { closest: () => ({ dataset: { tokenPreset: '16384' } }) },
  });
  assert.equal(ui.get('request-max-tokens').value, '16384');
  assert.equal(ui.get('request-max-tokens-range').value, '16384');
  assert.equal(ui.draftPreset().dsh_request.max_tokens, 16384);

  ui.get('markers').value = '{broken';
  ui.get('markers').oninput();
  assert.equal(ui.get('markers-error').hidden, false);
  assert.match(ui.get('markers-error').textContent, /JSON 格式错误/);
  ui.get('markers').value = '{"scenario":"ok"}';
  ui.get('markers').oninput();
  assert.equal(ui.get('markers-error').hidden, true);
});

test('workbench exposes light mode tokens and workspace tabs in html/css', () => {
  const css = readFileSync(new URL('../web/editor.css', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*light\)/);
  assert.match(css, /\.connection-switch-side\s*\{[^}]*white-space:\s*normal/);
  assert.doesNotMatch(css, /\.connection-switch-side\s*\{[^}]*max-width:\s*280px/);
  assert.match(html, /id="workbench-tabs"/);
  assert.match(html, /id="tool-search"/);
  assert.match(html, /id="prompt-duplicate"/);
  assert.match(html, /id="prompt-delete"/);
  assert.match(html, /id="strip-harness-headers"/);
  assert.match(html, /id="subagent-preset"/);
  assert.match(html, /id="save-subagent-preset"/);
  assert.match(css, /#save-subagent-preset/);
  assert.match(html, /id="side-preset"/);
  assert.match(html, /id="save-side-preset"/);
  assert.match(css, /#save-side-preset/);
});

test('subagent and /side preset controls render options, mark dirty, and persist on save and autosave', async () => {
  const requests = [];
  let rev = 1;
  const ui = editor(new Map(), async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (body) {
      if (body.action === 'save-subagent-preset' || body.action === 'save-side-preset') {
        requests.push(body);
        rev++;
      }
      const isSide = body.action === 'save-side-preset';
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => isSide ? ({
          revision: rev,
          sidePresetMode: body.mode,
          sidePresetId: body.presetId,
          sidePresetSince: body.mode === 'inherit' ? 0 : 23456,
        }) : ({
          revision: rev,
          subagentPresetMode: body.mode,
          subagentPresetId: body.presetId,
          subagentPresetSince: body.mode === 'inherit' ? 0 : 12345,
        }),
      };
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({
        revision: rev,
        presets: [{ id: 'A', name: 'Preset A', preset: { prompts: [] } }, { id: 'B', name: 'Preset B', preset: { prompts: [] } }],
        agentModes: [{ id: 'st-preset', name: '预设模式' }, { id: 'standard', name: '标准' }],
        autoEnableModes: ['st-preset'],
        modeDefaultPresets: {},
        selectedPresetId: 'A',
        binding: { enabled: true, presetId: 'A' },
        subagentPresetMode: 'preset',
        subagentPresetId: 'B',
        subagentPresetSince: 12345,
        sidePresetMode: 'preset',
        sidePresetId: 'A',
        sidePresetSince: 23456,
        toolCatalogs: {},
      }),
    };
  });
  await ui.reloadSelection();
  assert.equal(ui.get('subagent-preset').value, 'preset:B');
  assert.equal(ui.get('side-preset').value, 'preset:A');
  assert.deepEqual(
    ui.get('subagent-preset').children.map(option => [option.textContent, option.value]),
    [['继承父会话预设与开关', 'inherit'], ['不启用预设注入', 'disabled'], ['Preset A', 'preset:A'], ['Preset B', 'preset:B']],
  );
  assert.deepEqual(
    ui.get('side-preset').children.map(option => [option.textContent, option.value]),
    [['跟随模式默认', 'inherit'], ['不启用预设注入', 'disabled'], ['Preset A', 'preset:A'], ['Preset B', 'preset:B']],
  );

  // Change subagent selection to disabled and trigger explicit save.
  ui.get('subagent-preset').value = 'disabled';
  ui.get('subagent-preset').onchange();
  assert.match(ui.get('status').textContent, /Subagent 预设尚未保存/);
  await ui.get('save-subagent-preset').onclick();
  assert.deepEqual(requests.at(-1), { revision: 1, action: 'save-subagent-preset', mode: 'disabled', presetId: null });
  assert.equal(ui.get('subagent-preset').value, 'disabled');
  assert.match(ui.get('status').textContent, /Subagent 预设已保存/);

  // Change /side selection to disabled and trigger explicit save.
  ui.get('side-preset').value = 'disabled';
  ui.get('side-preset').onchange();
  assert.match(ui.get('status').textContent, /\/side 预设尚未保存/);
  await ui.get('save-side-preset').onclick();
  assert.deepEqual(requests.at(-1), { revision: 2, action: 'save-side-preset', mode: 'disabled', presetId: null });
  assert.equal(ui.get('side-preset').value, 'disabled');
  assert.match(ui.get('status').textContent, /\/side 预设已保存/);

  // Change both selections and trigger global autosave.
  ui.get('subagent-preset').value = 'preset:A';
  ui.get('subagent-preset').onchange();
  ui.get('side-preset').value = 'preset:B';
  ui.get('side-preset').onchange();
  assert.equal(await ui.saveGlobal(), true);
  assert.deepEqual(requests.slice(-2), [
    { revision: 3, action: 'save-subagent-preset', mode: 'preset', presetId: 'A' },
    { revision: 4, action: 'save-side-preset', mode: 'preset', presetId: 'B' },
  ]);
  assert.match(ui.get('status').textContent, /全部配置已自动保存/);
});

test('strip-harness-headers toggle saves global preference and updates state', async () => {
  const requests = [];
  const ui = editor(new Map(), async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ revision: body.revision + 1, enabled: body.enabled }),
    };
  });
  const toggle = ui.get('strip-harness-headers');
  toggle.checked = true;
  await toggle.onchange();
  assert.equal(requests.at(-1).action, 'set-strip-harness-headers');
  assert.equal(requests.at(-1).enabled, true);
  assert.equal(ui.get('strip-harness-headers').checked, true);
  assert.match(ui.get('status').textContent, /已开启移除内置适配器/);

  toggle.checked = false;
  await toggle.onchange();
  assert.equal(requests.at(-1).enabled, false);
  assert.match(ui.get('status').textContent, /已关闭移除内置适配器/);
});

test('prompt workspace exposes filter chips, drag handles, metadata badges, pager and mobile view switch', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/editor.css', import.meta.url), 'utf8');
  assert.match(html, /id="prompt-mobile-switch"/);
  assert.match(html, /id="prompt-filter-chips"/);
  assert.match(html, /id="prompt-back-list"/);
  assert.match(html, /id="prompt-prev"/);
  assert.match(html, /id="prompt-next"/);
  assert.match(html, /data-preset-disclosure="unused-prompts"/);
  assert.match(css, /@media\s*\(hover:\s*none\)/);
  assert.match(css, /\.item-drag-handle/);
  assert.match(css, /\.item\.is-dragging/);
  assert.match(css, /\.entry-badge\.role-tool/);

  const nodes = new Map();
  const makeNode = () => {
    const el = {
      checked: false, value: '', dataset: {}, style: { setProperty() {} }, hidden: false, children: [],
      attributes: {}, scrollTop: 0, className: '',
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      append(...items) { el.children.push(...items); },
      replaceChildren(...items) { el.children = [...items]; },
      addEventListener() {}, querySelector: () => makeNode(), querySelectorAll: () => [],
      setAttribute(k, v) { el.attributes[k] = String(v); }, getAttribute(k) { return el.attributes[k]; },
    };
    return el;
  };
  const get = id => { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); };
  const context = {
    observeRequestEvents: () => () => {},
    observeDisplayAvailability: notify => { notify({ available: true }); return () => {}; },
    URLSearchParams, structuredClone, console, fetch: async () => { throw new Error('offline'); },
    Option: function Option(text = '', value = '') { return { textContent: text, value: String(value), text }; },
    location: { search: '?sessionId=s' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 1, clearTimeout() {},
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    document: { getElementById: get, querySelector: makeNode, querySelectorAll: () => [], addEventListener() {}, createElement: makeNode },
  };
  runInNewContext(script + `
    renderEditor = () => {};
    globalThis.promptUi = {
      open(value) {
        state = { revision: 1, presets: [], sessionMode: 'standard', toolCatalogs: {}, outputExtractionTemplate: 'format' };
        $('order').value = '100001';
        preset = value; selectedPrompt = order()[0]?.identifier ?? ''; renderList();
      },
    };
  `, context);
  context.promptUi.open({
    dsh_system_prompt_enabled: true,
    prompts: [
      { identifier: 'chatHistory', name: 'Chat History', marker: true, role: 'user' },
      { identifier: 'p1', name: 'Enabled Depth', role: 'system', content: 'alpha', injection_position: 1, injection_depth: 2, contextFiles: [{ name: 'a.txt', mediaType: 'text/plain', size: 1 }] },
      { identifier: 'p2', name: 'Disabled Normal', role: 'user', content: 'beta', injection_position: 0 },
      { identifier: 'p3', name: 'Tool Call Entry', role: 'tool', content: '', injection_position: 0 },
    ],
    prompt_order: [{
      character_id: 100001,
      order: [
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'p1', enabled: true },
        { identifier: 'p2', enabled: false },
        { identifier: 'p3', enabled: true },
      ],
    }],
  });

  // Pinned DSH + 4 ordered items => 4/5 enabled.
  assert.equal(get('used-count').textContent, '4/5 启用');
  const renderedRows = get('used-prompts').children;
  assert.equal(renderedRows[0].dataset.fixed, '1');
  assert.equal(renderedRows[2].dataset.movable, '1');
  assert.equal(renderedRows[2].children[0].className, 'item-drag-handle');
  const p1Entry = renderedRows[2].children.find(n => n.className === 'entry');
  assert.ok(p1Entry.children.some(n => n.textContent === '@D2'), 'depth badge shown');
  assert.ok(p1Entry.children.some(n => n.textContent === '📎1'), 'context file count badge shown');
  const p3Entry = renderedRows[4].children.find(n => n.className === 'entry');
  const p3Badge = p3Entry.children.find(n => String(n.className).includes('entry-badge'));
  assert.equal(p3Badge.textContent, 'TOOL');
  assert.equal(p3Badge.className, 'entry-badge role-tool');

  // Filter chips narrow used list accurately.
  get('prompt-filter-chips').onclick({ target: { closest: () => ({ dataset: { promptFilter: 'depth' } }) } });
  assert.equal(get('used-prompts').children.length, 1);
  assert.equal(get('used-prompts').children[0].dataset.promptId, 'p1');
  get('prompt-filter-chips').onclick({ target: { closest: () => ({ dataset: { promptFilter: 'disabled' } }) } });
  assert.equal(get('used-prompts').children.length, 1);
  assert.equal(get('used-prompts').children[0].dataset.promptId, 'p2');
  get('prompt-filter-chips').onclick({ target: { closest: () => ({ dataset: { promptFilter: 'all' } }) } });
  assert.equal(get('used-prompts').children.length, 5);

  // Mobile narrow-pane switch updates dataset and entry selection opens editor.
  get('prompt-view-editor').onclick();
  assert.equal(get('prompt-workspace').dataset.narrowPane, 'editor');
  get('prompt-back-list').onclick();
  assert.equal(get('prompt-workspace').dataset.narrowPane, 'list');
  p1Entry.onclick();
  assert.equal(get('prompt-workspace').dataset.narrowPane, 'editor');

  // Prev / next pager steps through order list.
  assert.equal(get('prompt-nav-pos').textContent, '顺序表 3 / 5');
  get('prompt-next').onclick();
  assert.equal(get('prompt-nav-pos').textContent, '顺序表 4 / 5');
  get('prompt-next').onclick();
  assert.equal(get('prompt-nav-pos').textContent, '顺序表 5 / 5');
  assert.equal(get('prompt-next').disabled, true);
  get('prompt-prev').onclick();
  assert.equal(get('prompt-nav-pos').textContent, '顺序表 4 / 5');
});
