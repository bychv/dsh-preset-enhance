import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { PresetStore } from '../lib/store.mjs';
import { serializeMessages } from '../vendor/deepseek-chat/serialize.mjs';
import { encodePresetPackage, decodePresetDocument } from '../lib/preset-package.mjs';
import { compilePreset } from '../lib/preset.mjs';
import { apply } from '../index.mjs';

const msg = (id, role, text) => ({ id, role, content: [{ type: 'text', text }], source: { kind: 'user' } });

function presetRecord(id, name, opening) {
  return {
    id,
    name,
    preset: {
      prompts: [
        { identifier: 'p', role: 'system', content: opening },
        { identifier: 'chatHistory', role: 'user', marker: true },
      ],
      prompt_order: [{
        character_id: 100001,
        order: [
          { identifier: 'p', enabled: true },
          { identifier: 'chatHistory', enabled: true },
        ],
      }],
    },
  };
}

test('PresetStore normalizes subagent preset fields and legacy state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-subagent-store-'));
  const file = join(dir, 'state.json');
  try {
    const fresh = await new PresetStore(file).read();
    assert.equal(fresh.subagentPresetMode, 'inherit');
    assert.equal(fresh.subagentPresetId, null);
    assert.equal(fresh.subagentPresetSince, 0);
    assert.equal(fresh.sidePresetMode, 'inherit');
    assert.equal(fresh.sidePresetId, null);
    assert.equal(fresh.sidePresetSince, 0);

    // Invalid mode or missing preset resets to inherit; disabled clears presetId; bad since resets to 0.
    await writeFile(file, JSON.stringify({
      version: 1,
      presets: [presetRecord('A', 'Preset A', 'Opening A')],
      subagentPresetMode: 'preset',
      bindings: { stale: { presetId: 'A', characterId: 42, enabled: true } },
      subagentPresetId: 'missing',
      subagentPresetSince: 12345,
      sidePresetMode: 'preset',
      sidePresetId: 'missing',
      sidePresetSince: 12345,
    }));
    const missingPreset = await new PresetStore(file).read();
    assert.equal(missingPreset.bindings.stale.characterId, null);
    assert.equal(missingPreset.subagentPresetMode, 'inherit');
    assert.equal(missingPreset.subagentPresetId, null);
    assert.equal(missingPreset.subagentPresetSince, 0);
    assert.equal(missingPreset.sidePresetMode, 'inherit');
    assert.equal(missingPreset.sidePresetId, null);
    assert.equal(missingPreset.sidePresetSince, 0);

    await writeFile(file, JSON.stringify({
      version: 1,
      presets: [presetRecord('A', 'Preset A', 'Opening A')],
      subagentPresetMode: 'disabled',
      subagentPresetId: 'A',
      subagentPresetSince: -10,
      sidePresetMode: 'disabled',
      sidePresetId: 'A',
      sidePresetSince: -10,
    }));
    const disabledState = await new PresetStore(file).read();
    assert.equal(disabledState.subagentPresetMode, 'disabled');
    assert.equal(disabledState.subagentPresetId, null);
    assert.equal(disabledState.subagentPresetSince, 0);
    assert.equal(disabledState.sidePresetMode, 'disabled');
    assert.equal(disabledState.sidePresetId, null);
    assert.equal(disabledState.sidePresetSince, 0);

    await writeFile(file, JSON.stringify({
      version: 1,
      presets: [presetRecord('A', 'Preset A', 'Opening A')],
      subagentPresetMode: 'bogus',
      subagentPresetId: 'A',
      subagentPresetSince: 500,
      sidePresetMode: 'bogus',
      sidePresetId: 'A',
      sidePresetSince: 500,
    }));
    const bogusState = await new PresetStore(file).read();
    assert.equal(bogusState.subagentPresetMode, 'inherit');
    assert.equal(bogusState.subagentPresetId, null);
    assert.equal(bogusState.subagentPresetSince, 0);
    assert.equal(bogusState.sidePresetMode, 'inherit');
    assert.equal(bogusState.sidePresetId, null);
    assert.equal(bogusState.sidePresetSince, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function createSubagentHarness(seed) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-subagent-api-'));
  const file = join(dir, 'state.json');
  const store = new PresetStore(file);
  const sessions = new Map();
  const agents = new Map();
  const routes = new Map();
  const tools = new Map();
  const commands = new Map();
  const listeners = {};
  const calls = [];
  const disposers = [];
  let preStepHook = null;

  const ctx = {
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    agentPresets: { list: async () => ['standard', 'st-preset'].map(id => ({ id, name: id })) },
    on: (name, fn) => {
      if (name === 'agent/pre-step') preStepHook = fn;
      else listeners[name] = fn;
    },
    effect(setup) {
      const dispose = setup();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    webServer: {
      register(definition) {
        routes.set(definition.path, definition.handler);
        return () => {};
      },
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => {}; },
    },
    commands: {
      register(def) { commands.set(def.name, def); return () => {}; },
    },
    llm: {
      stream: options => listeners['llm/stream'](options, async function* () { calls.push(options); }),
    },
  };

  if (seed) await store.transaction(seed);
  await apply(ctx, { dataFile: file, agentPresetRoot: join(dir, 'modes') });

  const registerSession = (id, header = {}) => {
    const session = { id, header: { agentPreset: 'st-preset', ...header }, snapshotEvents: () => [] };
    sessions.set(id, session);
    const agent = { id, session, ctx: { tools: {} } };
    agents.set(id, agent);
    return { session, agent };
  };

  const request = async (path, query = '', body, expected = 200) => {
    const handler = routes.get(path);
    assert.ok(handler, `missing route ${path}`);
    const req = Readable.from(body ? [JSON.stringify({ revision: (await store.read()).revision, ...body })] : []);
    Object.assign(req, {
      url: path + query,
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', host: 'localhost' },
    });
    let status, result;
    await handler(req, {
      writeHead: code => { status = code; },
      end: value => { result = JSON.parse(String(value)); },
    });
    assert.equal(status, expected, result?.error);
    return result;
  };

  const send = async (sessionId, text = 'hi') => {
    await preStepHook?.({ agent: agents.get(sessionId) }, async () => {});
    for await (const _ of ctx.llm.stream({ sessionId, provider: 'mock', model: 'mock', messages: [msg('u', 'user', text)] })) {}
    return calls.at(-1).messages[0].content[0].text;
  };

  return {
    dir,
    file,
    store,
    sessions,
    agents,
    tools,
    commands,
    registerSession,
    getApi: (query = '') => request('/preset-enhance/api', query),
    postApi: (body, expected = 200) => request('/preset-enhance/api', '', body, expected),
    getDisplay: sessionId => request('/preset-enhance/api/display', '?sessionId=' + encodeURIComponent(sessionId)),
    send,
    cleanup: async () => {
      await Promise.all(disposers.map(dispose => dispose()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('subagents inherit the parent’s effective preset and enablement, then pin them independently', async () => {
  const h = await createSubagentHarness(state => {
    state.presets = [presetRecord('A', 'Preset A', 'Opening A'), presetRecord('B', 'Preset B', 'Opening B')];
    state.selectedPresetId = 'A';
    state.bindings.parent = {
      presetId: 'B', enabled: true, characterId: 100001, values: { user: 'Parent' }, markers: { extra: 'Parent only' },
    };
  });
  try {
    const subagent = (id, parentSession, agentPreset = 'standard') =>
      h.registerSession(id, { agentPreset, origin: 'subagent', parentSession });
    h.registerSession('parent');
    subagent('child', 'parent');
    subagent('grandchild', 'child');

    const picker = await h.getApi('?picker&sessionId=child');
    assert.equal(picker.presetId, 'B');
    assert.equal(picker.enabled, true);
    assert.equal(picker.explicit, false);
    assert.equal(picker.preview.characterId, '100001');
    assert.equal((await h.getApi('?sessionId=child')).binding.presetId, 'B');
    assert.equal((await h.getDisplay('child')).presetId, 'B');
    assert.equal(await h.send('grandchild'), 'Opening B');
    assert.equal(await h.send('child'), 'Opening B');
    let { bindings } = await h.store.read();
    assert.deepEqual(bindings.child, { presetId: 'B', enabled: true, characterId: 100001, values: {}, markers: {} });

    const command = h.commands.get('preset');
    await command.handler({ rawInput: 'off', agent: h.agents.get('parent') });
    assert.equal(await h.send('child'), 'Opening B');
    h.sessions.delete('parent'); // A stored parent binding also works when the parent is no longer mounted.
    subagent('disabled-child', 'parent', 'st-preset');
    const disabled = await h.getApi('?picker&sessionId=disabled-child');
    assert.equal(disabled.presetId, 'B');
    assert.equal(disabled.enabled, false);
    assert.equal(await h.send('disabled-child', 'ordinary'), 'ordinary');
    ({ bindings } = await h.store.read());
    assert.equal(bindings['disabled-child'].enabled, false);
    assert.equal(bindings['disabled-child'].presetId, 'B');
    const status = await command.handler({ rawInput: 'status', agent: h.agents.get('disabled-child') });
    assert.match(status.text, /已关闭.*Preset B/);

    h.registerSession('unbound-parent', { agentPreset: 'standard' });
    subagent('unbound-child', 'unbound-parent', 'st-preset');
    assert.equal(await h.send('unbound-child', 'no parent injection'), 'no parent injection');
    subagent('missing-parent', 'unavailable', 'st-preset');
    assert.equal(await h.send('missing-parent'), 'Opening A');
    subagent('cycle-a', 'cycle-b', 'st-preset');
    subagent('cycle-b', 'cycle-a', 'st-preset');
    assert.equal(await h.send('cycle-a'), 'Opening A');
  } finally {
    await h.cleanup();
  }
});

test('subagent preset setting applies only to subsequently launched subagents and preserves existing ones', async () => {
  const h = await createSubagentHarness(state => {
    state.presets = [
      presetRecord('A', 'Preset A', 'Opening A'),
      presetRecord('B', 'Preset B', 'Opening B'),
      presetRecord('C', 'Preset C', 'Opening C'),
    ];
    state.selectedPresetId = 'A';
    state.defaultPresetId = 'A';
  });
  try {
    h.registerSession('parent-main', { agentPreset: 'st-preset', createdAt: 1000 });
    h.registerSession('side-conv', { agentPreset: 'st-preset', origin: 'side', parentSession: 'parent-main', createdAt: 9999999999999 });
    h.registerSession('old-sub-unpinned', { agentPreset: 'st-preset', origin: 'subagent', parentSession: 'parent-main', createdAt: 1000 });
    h.registerSession('old-sub-pinned', { agentPreset: 'st-preset', origin: 'subagent', parentSession: 'parent-main', createdAt: 2000 });

    // Run old-sub-pinned before any override exists so it pins Preset A.
    assert.equal(await h.send('old-sub-pinned'), 'Opening A');

    // Initial GET exposes default inherit fields.
    const initialGet = await h.getApi('?sessionId=parent-main');
    assert.equal(initialGet.subagentPresetMode, 'inherit');
    assert.equal(initialGet.subagentPresetId, null);
    assert.equal(initialGet.subagentPresetSince, 0);

    // Validation errors.
    await h.postApi({ action: 'save-subagent-preset', mode: 'invalid', presetId: null }, 400);
    await h.postApi({ action: 'save-subagent-preset', mode: 'preset', presetId: 'nonexistent' }, 400);

    // Save subagent preset = B.
    const savedB = await h.postApi({ action: 'save-subagent-preset', mode: 'preset', presetId: 'B' });
    assert.equal(savedB.subagentPresetMode, 'preset');
    assert.equal(savedB.subagentPresetId, 'B');
    const sinceB = savedB.subagentPresetSince;
    assert.ok(sinceB > 0);

    // Re-saving the exact same selection does not advance subagentPresetSince.
    const resavedB = await h.postApi({ action: 'save-subagent-preset', mode: 'preset', presetId: 'B' });
    assert.equal(resavedB.subagentPresetSince, sinceB);

    // Ordinary session, side session, and pre-change subagents keep Preset A.
    assert.equal(await h.send('parent-main'), 'Opening A');
    assert.equal(await h.send('side-conv'), 'Opening A');
    assert.equal(await h.send('old-sub-unpinned'), 'Opening A');
    assert.equal(await h.send('old-sub-pinned'), 'Opening A');

    // New subagent in st-preset mode gets Preset B, and also in standard mode (even without autoEnableModes).
    h.registerSession('new-sub-st', { agentPreset: 'st-preset', origin: 'subagent', parentSession: 'parent-main', createdAt: sinceB + 10 });
    h.registerSession('new-sub-std', { agentPreset: 'standard', origin: 'subagent', parentSession: 'parent-main', createdAt: sinceB + 20 });
    assert.equal(await h.send('new-sub-st'), 'Opening B');
    assert.equal(await h.send('new-sub-std'), 'Opening B');

    // Changing setting to Preset C only affects subagents created after the new save, not already-pinned ones.
    const savedC = await h.postApi({ action: 'save-subagent-preset', mode: 'preset', presetId: 'C' });
    const sinceC = Math.max(savedC.subagentPresetSince, sinceB + 50);
    assert.equal(await h.send('new-sub-st'), 'Opening B');
    assert.equal(await h.send('new-sub-std'), 'Opening B');

    // Picker, preset_read, and display-config reflect the override for a fresh unpinned subagent.
    h.registerSession('new-sub-c', { agentPreset: 'standard', origin: 'subagent', parentSession: 'parent-main', createdAt: sinceC + 10 });
    const pickerC = await h.getApi('?picker&sessionId=new-sub-c');
    assert.equal(pickerC.presetId, 'C');
    assert.equal(pickerC.enabled, true);
    const readTool = h.tools.get('preset_read');
    const readCurrent = JSON.parse(await readTool.execute({ action: 'current' }, { agent: h.agents.get('new-sub-c') }));
    assert.equal(readCurrent.presetId, 'C');
    assert.equal(readCurrent.enabled, true);
    const displayC = await h.getDisplay('new-sub-c');
    assert.equal(displayC.presetId, 'C');

    // Deleting Preset C resets subagentPresetMode to inherit.
    await h.postApi({ action: 'delete-preset', id: 'C' });
    const afterDelete = await h.getApi();
    assert.equal(afterDelete.subagentPresetMode, 'inherit');
    assert.equal(afterDelete.subagentPresetId, null);
    assert.equal(afterDelete.subagentPresetSince, 0);

    // Setting mode = disabled skips injection even in st-preset mode, and pins enabled: false on turn 1.
    const disabledSave = await h.postApi({ action: 'save-subagent-preset', mode: 'disabled', presetId: null });
    assert.equal(disabledSave.subagentPresetMode, 'disabled');
    const sinceDisabled = disabledSave.subagentPresetSince;
    h.registerSession('new-sub-off', { agentPreset: 'st-preset', origin: 'subagent', parentSession: 'parent-main', createdAt: sinceDisabled + 10 });
    const pickerOff = await h.getApi('?picker&sessionId=new-sub-off');
    assert.equal(pickerOff.enabled, false);
    const displayOff = await h.getDisplay('new-sub-off');
    assert.equal(displayOff.presetId, null);
    assert.equal(await h.send('new-sub-off', 'plain hello'), 'plain hello');

    // Reverting to inherit does not retroactively inject into new-sub-off because turn 1 pinned enabled: false.
    await h.postApi({ action: 'save-subagent-preset', mode: 'inherit', presetId: null });
    assert.equal(await h.send('new-sub-off', 'follow-up hello'), 'follow-up hello');

    // Manual override via /preset on/off/status and select-session-preset works on subagent sessions.
    const presetCmd = h.commands.get('preset');
    const statusBefore = await presetCmd.handler({ rawInput: 'status', agent: h.agents.get('new-sub-off') });
    assert.match(statusBefore.text, /已关闭/);
    const turnedOn = await presetCmd.handler({ rawInput: 'on', agent: h.agents.get('new-sub-off') });
    assert.equal(turnedOn.kind, 'success');
    assert.equal(await h.send('new-sub-off', 'after /preset on'), 'Opening A');

    await h.postApi({ action: 'select-session-preset', sessionId: 'new-sub-off', presetId: 'B' });
    assert.equal(await h.send('new-sub-off', 'after manual bind'), 'Opening B');
  } finally {
    await h.cleanup();
  }
});

test('side preset setting applies independently to new /side sessions without affecting parent or subagents', async () => {
  const h = await createSubagentHarness(state => {
    state.presets = [
      presetRecord('A', 'Preset A', 'Opening A'),
      presetRecord('B', 'Preset B', 'Opening B'),
      presetRecord('C', 'Preset C', 'Opening C'),
    ];
    state.selectedPresetId = 'A';
    state.defaultPresetId = 'A';
  });
  try {
    h.registerSession('parent-main', { agentPreset: 'st-preset', createdAt: 1000 });
    h.registerSession('old-side-unpinned', { agentPreset: 'st-preset', origin: 'side', parentSession: 'parent-main', createdAt: 1000 });
    h.registerSession('old-side-pinned', { agentPreset: 'st-preset', origin: 'side', parentSession: 'parent-main', createdAt: 2000 });
    assert.equal(await h.send('old-side-pinned'), 'Opening A');

    const initialGet = await h.getApi('?sessionId=parent-main');
    assert.equal(initialGet.sidePresetMode, 'inherit');
    assert.equal(initialGet.sidePresetId, null);
    assert.equal(initialGet.sidePresetSince, 0);

    await h.postApi({ action: 'save-side-preset', mode: 'invalid', presetId: null }, 400);
    await h.postApi({ action: 'save-side-preset', mode: 'preset', presetId: 'nonexistent' }, 400);

    // Configure subagent = B and /side = C simultaneously.
    const savedSub = await h.postApi({ action: 'save-subagent-preset', mode: 'preset', presetId: 'B' });
    const savedSide = await h.postApi({ action: 'save-side-preset', mode: 'preset', presetId: 'C' });
    assert.equal(savedSide.sidePresetMode, 'preset');
    assert.equal(savedSide.sidePresetId, 'C');
    const sinceSide = savedSide.sidePresetSince;
    assert.ok(sinceSide > 0);
    assert.equal((await h.postApi({ action: 'save-side-preset', mode: 'preset', presetId: 'C' })).sidePresetSince, sinceSide);

    // Existing /side sessions and parent stay on A; new subagent gets B; new /side (st-preset or standard) gets C.
    assert.equal(await h.send('parent-main'), 'Opening A');
    assert.equal(await h.send('old-side-unpinned'), 'Opening A');
    assert.equal(await h.send('old-side-pinned'), 'Opening A');

    h.registerSession('new-sub', { agentPreset: 'standard', origin: 'subagent', parentSession: 'parent-main', createdAt: savedSub.subagentPresetSince + 10 });
    h.registerSession('new-side-st', { agentPreset: 'st-preset', origin: 'side', parentSession: 'parent-main', createdAt: sinceSide + 10 });
    h.registerSession('new-side-std', { agentPreset: 'standard', origin: 'side', parentSession: 'parent-main', createdAt: sinceSide + 20 });
    assert.equal(await h.send('new-sub'), 'Opening B');
    assert.equal(await h.send('new-side-st'), 'Opening C');
    assert.equal(await h.send('new-side-std'), 'Opening C');

    // Picker, preset_read, and display-config reflect C for an unpinned /side session.
    h.registerSession('new-side-preview', { agentPreset: 'standard', origin: 'side', parentSession: 'parent-main', createdAt: sinceSide + 30 });
    const pickerSide = await h.getApi('?picker&sessionId=new-side-preview');
    assert.equal(pickerSide.presetId, 'C');
    assert.equal(pickerSide.enabled, true);
    const readTool = h.tools.get('preset_read');
    const readCurrent = JSON.parse(await readTool.execute({ action: 'current' }, { agent: h.agents.get('new-side-preview') }));
    assert.equal(readCurrent.presetId, 'C');
    const displaySide = await h.getDisplay('new-side-preview');
    assert.equal(displaySide.presetId, 'C');

    // Changing /side preset to B does not change already-pinned new-side-st/std.
    await h.postApi({ action: 'save-side-preset', mode: 'preset', presetId: 'B' });
    assert.equal(await h.send('new-side-st'), 'Opening C');
    assert.equal(await h.send('new-side-std'), 'Opening C');

    // Deleting Preset C leaves sidePresetMode = 'preset' on B, then deleting B resets sidePresetMode to inherit.
    await h.postApi({ action: 'delete-preset', id: 'C' });
    assert.equal((await h.getApi()).sidePresetMode, 'preset');
    await h.postApi({ action: 'delete-preset', id: 'B' });
    const afterDeleteB = await h.getApi();
    assert.equal(afterDeleteB.sidePresetMode, 'inherit');
    assert.equal(afterDeleteB.sidePresetId, null);
    assert.equal(afterDeleteB.sidePresetSince, 0);

    // Setting /side = disabled skips injection and pins enabled: false across revert to inherit.
    const disabledSave = await h.postApi({ action: 'save-side-preset', mode: 'disabled', presetId: null });
    h.registerSession('new-side-off', { agentPreset: 'st-preset', origin: 'side', parentSession: 'parent-main', createdAt: disabledSave.sidePresetSince + 10 });
    assert.equal((await h.getApi('?picker&sessionId=new-side-off')).enabled, false);
    assert.equal((await h.getDisplay('new-side-off')).presetId, null);
    assert.equal(await h.send('new-side-off', 'plain side'), 'plain side');

    await h.postApi({ action: 'save-side-preset', mode: 'inherit', presetId: null });
    assert.equal(await h.send('new-side-off', 'follow-up side'), 'follow-up side');

    // Manual /preset on and select-session-preset override still work on /side sessions.
    const presetCmd = h.commands.get('preset');
    assert.equal((await presetCmd.handler({ rawInput: 'on', agent: h.agents.get('new-side-off') })).kind, 'success');
    assert.equal(await h.send('new-side-off', 'after /preset on'), 'Opening A');
  } finally {
    await h.cleanup();
  }
});

test('reselecting and editing preserve inherited order until the group is retired', async () => {
  const record = presetRecord('A', 'Test', 'default group');
  record.preset.prompts.push({ identifier: 'q', role: 'system', content: 'custom group' });
  record.preset.prompt_order.push({ character_id: 100002, order: [
    { identifier: 'q', enabled: true }, { identifier: 'chatHistory', enabled: true },
  ] });
  const h = await createSubagentHarness(state => {
    state.presets = [record];
    state.bindings.parent = { presetId: 'A', enabled: true, characterId: 100002, values: {}, markers: {} };
  });
  try {
    h.registerSession('parent');
    for (const id of ['child', 'second', 'third']) h.registerSession(id, { origin: 'subagent', parentSession: 'parent' });
    const changed = await h.postApi({ action: 'picker-update-prompt', sessionId: 'child', presetId: 'A',
      identifier: 'q', characterId: '100002', enabled: true });
    assert.equal(changed.preview.characterId, '100002');
    await h.postApi({ action: 'select-session-preset', sessionId: 'child', presetId: 'A' });
    await h.postApi({ action: 'set-default', sessionId: 'second', id: 'A' });
    for (const id of ['child', 'second']) assert.equal(await h.send(id), 'custom group');
    record.preset.prompt_order.pop();
    await h.postApi({ action: 'save', name: record.name, id: 'A', preset: record.preset });
    for (const id of ['parent', 'child', 'third']) assert.equal(await h.send(id), 'default group');
  } finally { await h.cleanup(); }
});

test('/preset save stores literal dialogue without switching sessions or leaking host context', async () => {
  const h = await createSubagentHarness();
  try {
    const { agent, session } = h.registerSession('source');
    const run = rawInput => h.commands.get('preset').handler({ rawInput, agent });
    assert.equal((await run('save')).kind, 'error');
    const input = 'Hello {{setglobalvar::x::1}} \\{JSON}';
    session.deriveMessages = () => [
      msg('s', 'system', 'private'),
      ...['skill-catalog', 'time-context', 'runtime-context', 'compact-checkpoint', 'plugin'].map(kind =>
        ({ ...msg(kind, 'user', 'private'), source: { kind } })),
      { ...msg('u', 'user', input), content: [{ type: 'text', text: input }, { type: 'image', data: 'private' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [
        { type: 'reasoning', text: 'reason A' }, { type: 'text', text: '<think>reason B</think>Reply' },
      ] },
    ];
    assert.equal((await run('save Demo ABC')).kind, 'success');
    assert.equal((await run('save Demo ABC')).kind, 'error');
    const state = await h.store.read();
    assert.equal(state.presets.length, 1);
    assert.equal(state.selectedPresetId, null);
    assert.equal(state.bindings.source, undefined);
    const [record] = state.presets;
    assert.equal(record.name, 'Demo ABC');
    assert.doesNotMatch(JSON.stringify(record), /private/);
    const compiled = compilePreset(record.preset, [msg('next', 'user', 'New')], {});
    assert.equal(compiled.messages[1].content[0].text, 'reason A\nreason B');
    assert.deepEqual(compiled.messages.map(m => [m.role, m.content.at(-1).text]),
      [['user', input], ['assistant', 'Reply'], ['user', 'New']]);
    assert.equal(compiled.global.x, undefined);
    h.registerSession('other');
    assert.equal(await h.send('other', 'New'), 'New');
    await h.postApi({ action: 'select-session-preset', sessionId: 'other', presetId: record.id });
    assert.equal(await h.send('other', 'New'), input);
    assert.equal((await run('save')).kind, 'success');
    assert.equal((await h.store.read()).presets.length, 2);
  } finally { await h.cleanup(); }
});

test('/preset save round-trips reasoning, parallel calls and ordered results through the share format', async () => {
  const h = await createSubagentHarness();
  try {
    const { agent, session } = h.registerSession('calls');
    const literal = '{{incglobalvar::x}}';
    const arg = JSON.stringify({ query: literal });
    const history = [
      msg('u', 'user', 'start'),
      { role: 'assistant', source: { kind: 'model' }, content: [
        { type: 'reasoning', text: 'R' }, { type: 'reasoning', text: '1' },
        { type: 'text', text: literal },
        { type: 'tool-call', id: 'a', name: 'one', arguments: arg },
        { type: 'tool-call', id: 'b', name: 'two', arguments: { n: 2 } },
      ] },
      { role: 'tool', toolCallId: 'b', isError: true, content: [{ type: 'text', text: 'failed' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'a' }, content: [
        { type: 'text', text: literal }, { type: 'image', data: 'omitted' },
      ] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'three', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: 'OK' }] }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: literal }, { type: 'text', text: 'Done' }] },
    ];
    session.deriveMessages = () => history;
    const before = structuredClone(history);
    const run = () => h.commands.get('preset').handler({ rawInput: 'save Tools', agent });
    assert.equal((await run()).kind, 'success');
    assert.deepEqual(history, before);
    const state = await h.store.read();
    const doc = encodePresetPackage(state.presets[0], state);
    assert.doesNotMatch(JSON.stringify(doc), /omitted/);
    const { preset } = decodePresetDocument(JSON.parse(JSON.stringify(doc)));
    const compiled = compilePreset(preset, [msg('q', 'user', 'next')]);
    const wire = serializeMessages(compiled.messages, { fillMissingReasoning: false });
    assert.deepEqual(wire.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'assistant', 'user']);
    assert.equal(wire[1].reasoning_content, 'R1');
    assert.equal(wire[1].content, literal);
    assert.deepEqual(wire[1].tool_calls.map(t => [t.id, t.function.name, t.function.arguments]),
      [['a', 'one', arg], ['b', 'two', '{"n":2}']]);
    assert.deepEqual(wire.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content]),
      [['a', literal], ['b', 'failed'], ['c', 'OK']]);
    assert.equal(compiled.messages[3].isError, true);
    assert.equal(wire[4].reasoning_content, '');
    assert.equal(wire[6].reasoning_content, literal);
    assert.equal(compiled.global.x, undefined);
  } finally { await h.cleanup(); }
});

test('/preset save refuses incomplete or ambiguous tool history without creating a partial preset', async () => {
  const h = await createSubagentHarness();
  try {
    const { agent, session } = h.registerSession('stale');
    const call = { type: 'tool-call', id: 'a', name: 'one', arguments: '{}' };
    const assistant = { role: 'assistant', content: [call] };
    const result = { role: 'tool', toolCallId: 'a', content: [] };
    for (const rows of [[assistant], [result], [assistant, msg('u2', 'user', 'another turn'), result],
      [assistant, result, result], [{ role: 'assistant', content: [call, call] }]]) {
      session.deriveMessages = () => [msg('u', 'user', 'start'), ...rows];
      const reply = await h.commands.get('preset').handler({ rawInput: 'save Tools', agent });
      assert.equal(reply.kind, 'error');
      assert.equal((await h.store.read()).presets.length, 0);
    }
  } finally { await h.cleanup(); }
});
