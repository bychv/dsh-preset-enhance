import { renderSPresetTools, bindSPresetTools } from './spreset-tools.js';
import { observeRequestEvents } from './request-events.js';
import { observeDisplayAvailability } from './display-availability.js';
import { mcpTabNames } from './tool-labels.js';
import { rememberWorkbenchScroll } from './scroll-state.js';

// An optional panel must not prevent the workbench from loading saved presets
// while a running host still has the previous version's asset routes.
let dshSectionEditor;
try { dshSectionEditor = (await import('./dsh-template-editor.js')).renderDshSections; }
catch { /* Show the failure inside the DSH panel; the rest of the editor remains usable. */ }

const $ = id => document.getElementById(id);
const sessionId = new URLSearchParams(location.search).get('sessionId') ?? '';
let inputModeId = new URLSearchParams(location.search).get('modeId') ?? '';
let state = { presets: [], revision: 0 }, selectedId = '', selectedPrompt = '', dirty = false;
let preset = blank();
let draftBaseVersion = null;
let displayAvailable = false;
let pluginTemplatePanel = null;
let promptListFilter = 'all';
let promptNarrowPane = 'list';
let promptOrderDrag = null;
let disposePromptOrderDrag = null;
function bindPromptOrderDrag() {
  const list = $('used-prompts');
  if (!list || disposePromptOrderDrag || !promptOrderDrag?.attachPromptOrderDrag) return;
  disposePromptOrderDrag = promptOrderDrag.attachPromptOrderDrag({
    list,
    getOrder: () => order(),
    onCommit: () => {
      markDirty();
      renderList();
      renderEditorNav();
      status('已调整条目顺序');
    },
    onFocusHandle: identifier => {
      const rows = Array.from(list.children ?? []);
      const row = rows.find(node => node.dataset?.promptId === identifier);
      const handle = row?.querySelector?.('.item-drag-handle');
      handle?.focus?.();
    },
  });
}
try {
  import('./prompt-order-drag.js')
    .then(mod => { promptOrderDrag = mod; bindPromptOrderDrag(); })
    .catch(() => { /* Drag sorting is optional if an older host process lacks the static route. */ });
} catch { /* Classic VM test harnesses without dynamic import remain unaffected. */ }
let requestPreview = null, previewController = null, previewGeneration = 0;
const isLinkedTemplate = id => globalThis.PresetPluginTemplates?.linked(preset, id) === true;
const isDynamicPrefill = id => id === 'dshDynamicPrefill';
const DSH_SYSTEM_PROMPT_TEMPLATE_ID = 'dsh-preset-enhance:dsh-system-prompt';
let dshTemplateEditMode = '';
const PRESET_AUTO_SAVE_KEY = 'dsh-preset-enhance.preset-auto-save';
const PRESET_AUTO_SAVE_DELAY = 600;
const GLOBAL_CONFIG_AUTO_SAVE_DELAY = 700;
let presetDraftVersion = 0;
let presetDraftGeneration = 0;
let presetAutoSaveTimer = null;
let presetAutoSaveChain = Promise.resolve();
let globalConfigAutoSaveTimer = null;
let globalConfigAutoSaveChain = Promise.resolve();
let workbenchScroll;
let prefillSettingsDirty = false;
let prefillSettingsVersion = 0;
let autoModesDirty = false;
let autoModesVersion = 0;
const originPresetConfigs = {
  subagent: {
    selectId: 'subagent-preset',
    buttonId: 'save-subagent-preset',
    action: 'save-subagent-preset',
    modeKey: 'subagentPresetMode',
    idKey: 'subagentPresetId',
    sinceKey: 'subagentPresetSince',
    inheritLabel: '继承父会话预设与开关',
    dirtyLabel: 'Subagent 预设尚未保存',
    savedLabel: 'Subagent 预设已保存，仅影响之后新拉起的 Subagent',
  },
  side: {
    selectId: 'side-preset',
    buttonId: 'save-side-preset',
    action: 'save-side-preset',
    modeKey: 'sidePresetMode',
    idKey: 'sidePresetId',
    sinceKey: 'sidePresetSince',
    inheritLabel: '跟随模式默认',
    dirtyLabel: '/side 预设尚未保存',
    savedLabel: '/side 预设已保存，仅影响之后新创建的 /side 对话',
  },
};
const originPresetState = {
  subagent: { dirty: false, version: 0, draft: null },
  side: { dirty: false, version: 0, draft: null },
};
const anyOriginPresetDirty = () => Object.values(originPresetState).some(entry => entry.dirty);
let bindingDirty = false;
const modeDefaultDrafts = new Map();
let bindingVersion = 0;
// 顶部会话连接选择器直接改宿主的 provider/model：选中即切换，不参与任何自动保存。
let connectionSwitchSaving = false;
let safetyCheckSaving = false;
let stripHarnessHeadersSaving = false;

function blank() {
  return {
    dsh_system_prompt_enabled: true,
    prompts: [{ identifier: 'chatHistory', name: 'Chat History', marker: true, role: 'user' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
  };
}
function syncSaveIndicators() {
  const autoOn = $('preset-auto-save')?.checked === true;
  document.body?.classList?.toggle?.('autosave-active', autoOn);
  $('save')?.classList?.toggle?.('is-dirty', dirty);
  $('bind')?.classList?.toggle?.('is-dirty', bindingDirty);
  $('save-tools')?.classList?.toggle?.('is-dirty', toolDraft.dirty);
  $('group-save')?.classList?.toggle?.('is-dirty', groupsDirty);
  $('save-auto-modes')?.classList?.toggle?.('is-dirty', autoModesDirty);
  $('save-mode-default')?.classList?.toggle?.('is-dirty', modeDefaultDrafts.size > 0);
  for (const [kind, cfg] of Object.entries(originPresetConfigs)) {
    $(cfg.buttonId)?.classList?.toggle?.('is-dirty', originPresetState[kind].dirty);
  }
  $('save-deepseek-beta')?.classList?.toggle?.('is-dirty', prefillSettingsDirty);
}
function status(text, error = false) {
  // 无关的保存/刷新不再丢弃未保存的工具草稿，因此成功提示需要附带待保存提醒。
  const pending = [];
  if (toolDraft.dirty) pending.push('工具开关尚未保存');
  if (groupsDirty) pending.push('工具分组尚未保存');
  if (prefillSettingsDirty) pending.push('接口设置尚未保存');
  if (autoModesDirty) pending.push('自动启用模式尚未保存');
  for (const [kind, cfg] of Object.entries(originPresetConfigs)) {
    if (originPresetState[kind].dirty) pending.push(cfg.dirtyLabel);
  }
  if (bindingDirty) pending.push('当前会话设置尚未应用');
  const suffix = !error && pending.length && !text.includes('尚未保存') ? ` · ${pending.join('；')}` : '';
  $('status').textContent = `${text}${suffix}`;
  $('status').className = error ? 'error' : (dirty || pending.length ? 'dirty' : '');
  syncSaveIndicators();
}
function updateDefaultButton() {
  const active = !!selectedId && selectedId === state.selectedPresetId;
  $('mode-default').textContent = active ? '当前默认 ✓' : '设为当前默认';
  $('mode-default').disabled = !selectedId || dirty || active;
  $('delete-preset').disabled = !selectedId || dirty;
}
function modeName(id) {
  return state.agentModes?.find(mode => mode.id === id)?.name ?? (id || '未选择');
}
function updateSessionNote() {
  const chosen = state.modeDefaultName ? `“${state.modeDefaultName}”` : '尚未设置';
  if (!sessionId) $('session-note').textContent = `全局工作台 · 默认预设：${chosen}`;
  else $('session-note').textContent = `当前模式：${modeName(state.sessionMode)} · 对话中可用 /preset 随时切换注入`;
}
function markDirty() {
  ++previewGeneration; previewController?.abort();
  requestPreview?.stale();
  dirty = true;
  presetDraftVersion++;
  status('草稿未保存');
  updateDefaultButton();
  schedulePresetAutoSave();
}
async function api(body, options = {}) {
  const requestedMode = inputModeId;
  const res = await fetch(`/preset-enhance/api?sessionId=${encodeURIComponent(sessionId)}${!sessionId && inputModeId ? '&modeId=' + encodeURIComponent(inputModeId) : ''}${options.connectionOnly ? '&connectionOnly=1' : ''}`, body ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: state.revision, ...(!sessionId && inputModeId ? { modeId: inputModeId } : {}), ...body }),
    ...(options.keepalive === true ? { keepalive: true } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  } : { ...(options.signal ? { signal: options.signal } : {}) });
  const result = await res.json();
  if (!res.ok) {
    const error = new Error(result.error ?? '请求失败');
    error.status = res.status;
    throw error;
  }
  if (!body && !sessionId && requestedMode !== inputModeId) return api(body, options);
  return result;
}
function guard(fn) {
  return async () => {
    try { await fn(); } catch (error) { status(error.message, true); }
  };
}
function order() {
  return preset.prompt_order.find(group => String(group.character_id) === $('order').value)?.order ?? [];
}
function current() {
  if (selectedPrompt === DSH_SYSTEM_PROMPT_TEMPLATE_ID) return dshSystemPromptTemplate();
  return preset.prompts.find(prompt => prompt.identifier === selectedPrompt);
}
function dshSystemPromptTemplate() {
  return {
    identifier: DSH_SYSTEM_PROMPT_TEMPLATE_ID,
    name: `DSH 系统提示词 · ${modeName(state.sessionMode)}`,
    role: 'system',
    marker: true,
    content: Object.hasOwn(preset.dsh_system_prompt_templates ?? {}, state.sessionMode ?? '')
      ? preset.dsh_system_prompt_templates[state.sessionMode ?? '']
      : state.dshSystemTemplate?.template ?? state.dshSystemPromptText ?? '',
  };
}
function isDshSystemPromptTemplate(promptOrId) {
  return (typeof promptOrId === 'string' ? promptOrId : promptOrId?.identifier) === DSH_SYSTEM_PROMPT_TEMPLATE_ID;
}
function options() {
  return {
    characterId: $('order').value,
    values: { user: $('user').value, char: $('char').value },
    markers: JSON.parse($('markers').value),
  };
}
function ensureGroups() {
  if (!preset.prompt_order?.length) {
    preset.prompt_order = [{
      character_id: 100001,
      order: preset.prompts.map(prompt => ({ identifier: prompt.identifier, enabled: prompt.enabled !== false })),
    }];
  }
}
function loadDraft(id) {
  previewController?.abort(); ++previewGeneration; requestPreview?.clear();
  presetDraftGeneration++;
  // 切换草稿后，仍在读取的附件批次必须整批丢弃（identifier 可能在新预设里重名）。
  ++contextFileToken;
  selectedId = id;
  const record = state.presets.find(item => item.id === id);
  preset = structuredClone(record?.preset ?? blank());
  draftBaseVersion = record?.editVersion ?? null;
  const assets = record?.sharePackage?.extensions?.assets;
  if (assets) for (const entry of preset.prompts ?? []) {
    for (const file of entry.contextFiles ?? (entry.contextFile ? [entry.contextFile] : [])) {
      if (!file.data && file.asset && assets[file.asset]?.data) {
        file.data = assets[file.asset].data;
        delete file.asset;
      }
    }
  }
  if (preset.dsh_system_prompt_enabled === undefined) preset.dsh_system_prompt_enabled = true;
  const packaged = record?.sharePackage;
  $('apply-package-prefill').hidden = !packaged?.prefill;
  $('package-note').textContent = packaged
    ? '来自 .dsh-preset.json 分享包：导入时已恢复接口设置，可按需重新应用；工具配置请在「工具策略」中导入。'
    : '';
  $('package-note').hidden = !packaged;
  ensureGroups();
  // 旧的单数 contextFile 在读入时就迁移成 contextFiles，保存路径只写数组。
  migrateContextFiles(preset);
  $('name').value = record?.name ?? '新预设';
  $('library').value = id;
  $('order').replaceChildren(...preset.prompt_order.map(group => new Option(String(group.character_id), String(group.character_id))));
  const binding = state.binding ?? {};
  $('order').value = String(binding.presetId === id && binding.characterId != null ? binding.characterId :
    preset.prompt_order.find(group => String(group.character_id) === '100001')?.character_id ?? preset.prompt_order[0].character_id);
  $('prefill').value = preset.assistant_prefill ?? '';
  $('user-prefix').value = preset.dsh_user_prefix ?? '';
  $('prefix-to-reasoning').checked = preset.dsh_prefill_target !== 'content';
  renderRequestSettings();
  renderSPresetTools(preset);
  selectedPrompt = order()[0]?.identifier ?? preset.prompts[0]?.identifier ?? '';
  dirty = false;
  renderList();
  renderEditor();
  renderRegexPanel();
  updateDefaultButton();
  renderPackageTools(record);
  syncSaveIndicators();
  void refreshPrefillWarning();
}
function renderPresetLibrary() {
  $('library').replaceChildren(new Option('新预设', ''), ...state.presets.map(item =>
    new Option(`${item.id === state.selectedPresetId ? '★ ' : ''}${item.name}`, item.id)));
  $('library').value = selectedId;
}
async function reload(id) {
  ++contextFileToken;
  if (presetAutoSaveIsOn() && dirty) {
    const saved = await flushPendingPresetDraft();
    if (!saved) throw new Error('预设自动保存失败，已保留当前草稿');
  }
  const previousToolMode = $('tool-mode').value;
  state = await api();
  renderProtocolNotice();
  renderPresetLibrary();
  const binding = state.binding ?? {};
  if (!bindingDirty) {
    $('enabled').checked = binding.enabled === true;
    $('user').value = binding.values?.user ?? 'User';
    $('char').value = binding.values?.char ?? 'Assistant';
    $('markers').value = JSON.stringify(binding.markers ?? {}, null, 2);
    validateMarkersInput();
  }
  renderSafetyCheck();
  renderStripHarnessHeaders();
  if (!prefillSettingsDirty) {
    $('deepseek-beta-prefix').checked = state.deepseekBetaPrefix === true;
    $('force-prefill').checked = state.forcePrefill === true;
    $('prefix-tool-calls').checked = state.prefixToolCalls === true;
    $('prefix-output-extraction').checked = state.prefixOutputExtraction === true;
    $('prefix-nonofficial-remove-tools').checked = state.prefixNonOfficialRemoveTools !== false;
    $('post-tool-prefix-mode').value = state.postToolPrefixMode ?? 'inherit';
    $('post-tool-prefix-text').value = state.postToolPrefixText ?? '';
  }
  renderConnectionChoice();
  syncPrefixToolControls();
  if (!autoModesDirty) renderAutoModes();
  else { renderModeDefault(); renderOriginPresets(); }
  syncDraftsWithState();
  renderToolModes(previousToolMode);
  loadDraft(id ?? (binding.presetId || ((sessionId || inputModeId) && state.modeDefaultPresetId) || state.selectedPresetId) ?? '');
  updateSessionNote();
  status('已加载');
}

function syncPrefixToolControls() {
  $('post-tool-prefix-field').hidden = $('post-tool-prefix-mode').value !== 'custom';
  $('prefix-nonofficial-remove-tools').disabled = $('prefix-tool-calls').checked;
}

async function refreshPrefillWarning() {
  const recordId = selectedId;
  try {
    const result = await api({ action: 'prefill-inspect', sessionId, preset, options: options() });
    if (recordId !== selectedId) return;
    if (result.pending) {
      $('prefill-warning').hidden = false;
      $('prefill-warning-text').textContent = '动态模板的预填充状态需在实际解析后确认。';
      return;
    }
    const detected = result.assistantPrefix?.active === true;
    const active = detected || state.forcePrefill === true;
    $('prefill-warning').hidden = !active;
    if (!active) return;
    if (!detected) {
      $('prefill-warning-text').textContent =
        '已开启强制预填充：未自动检测到 assistant 结尾，发送时仍将尝试按预填充续写处理。';
      return;
    }
    if (state.forcePrefill === true || state.deepseekBetaPrefix === true) {
      const tools = state.prefixToolCalls ?
        '工具调用会通过 DSML 转换并恢复为标准 tool_calls。' :
        state.prefixNonOfficialRemoveTools !== false ?
          '官方与非官方接口都会移除原生工具字段。' :
          '官方 Beta 会移除原生工具字段，非官方接口会保留原生工具字段。';
      $('prefill-warning-text').textContent =
        '当前预设以 assistant 结尾，将按预填充续写发送（官方接口自动切换 Beta，非官方地址不变）。' + tools;
    } else {
      $('prefill-warning-text').textContent =
        '当前预设以 assistant 结尾，属于预填充续写。请使用支持预填充的对话补全接口，或在「请求与接口」中开启自动兼容。';
    }
  } catch {
    if (recordId === selectedId) $('prefill-warning').hidden = true;
  }
}

/* ---------- 会话连接：选择会话被路由到的连接（宿主 provider/model） ---------- */

const CONNECTION_PROTOCOL_LABELS = { 'chat-completions': '对话补全接口', messages: 'Messages 接口' };
function connectionProtocolLabel(protocol) {
  return CONNECTION_PROTOCOL_LABELS[protocol] ?? '协议未知';
}
function connectionSelectionState() {
  const selection = state.connectionChoice;
  return selection && typeof selection === 'object' ? selection : null;
}
function connectionChoices() {
  const choices = connectionSelectionState()?.choices;
  return Array.isArray(choices)
    ? choices.filter(choice => choice && typeof choice.provider === 'string' && choice.provider)
    : [];
}
/** 当前会话路由到的连接；宿主没给出信息时不伪造协议。 */
function currentConnectionChoice() {
  const provider = connectionSelectionState()?.provider;
  if (typeof provider !== 'string' || !provider) return null;
  return connectionChoices().find(choice => choice.provider === provider)
    ?? { provider, label: provider, protocol: 'unknown', defaultModel: '' };
}
/** 连接自己声明的协议优先；未知时退回本会话观测到的协议与宿主设置里的连接协议，都不知就是未知。 */
function currentConnectionProtocol() {
  const choice = currentConnectionChoice();
  if (choice && choice.protocol !== 'unknown') return choice.protocol;
  return state.protocol?.protocol ?? state.connection?.protocol ?? 'unknown';
}
function connectionChoiceLabel(choice) {
  return `${choice.label || choice.provider} · ${connectionProtocolLabel(choice.protocol)}`;
}
/** 能切换到的对话补全连接；没有就不给出无法执行的建议。 */
function chatCompletionChoice() {
  if (connectionSelectionState()?.canSwitch !== true) return null;
  return connectionChoices().find(choice => choice.protocol === 'chat-completions') ?? null;
}
/**
 * 顶部选择器：列出宿主提供的连接并标明各自的协议。读不到连接信息或 canSwitch === false 时
 * 禁用控件并说明原因，绝不猜测一个默认连接。
 */
/** 滑块两侧：对话补全连接在左，Messages 连接在右；缺哪一侧就退到剩余的第一项。 */
function connectionSwitchSides() {
  const choices = connectionChoices();
  const left = choices.find(choice => choice.protocol === 'chat-completions') ?? choices[0] ?? null;
  const candidate = choices.find(choice => choice.protocol === 'messages')
    ?? choices.find(choice => choice !== left) ?? null;
  // One available connection must not put the same provider on both sides of the switch.
  return { left, right: candidate === left ? null : candidate };
}
function renderConnectionChoice() {
  const selection = connectionSelectionState();
  const choices = connectionChoices();
  const current = currentConnectionChoice();
  const rows = choices;
  const { left, right } = connectionSwitchSides();
  for (const [side, choice] of [['left', left], ['right', right]]) {
    const button = $('connection-side-' + side);
    button.textContent = choice ? connectionChoiceLabel(choice) : '此侧不可用';
    button.disabled = choice === null;
    button.setAttribute('aria-pressed', current && choice && current.provider === choice.provider ? 'true' : 'false');
  }
  // 滑块位置：指向当前连接；宿主走的是第三种连接时停在中间，绝不把某一侧显示成已选中。
  const activeSide = !current ? 'none'
    : left && current.provider === left.provider ? 'left'
      : right && current.provider === right.provider ? 'right' : 'none';
  $('connection-switch').dataset.side = activeSide;
  const canSwitch = selection?.canSwitch === true && rows.length > 0 && left !== null && right !== null;
  const toggle = $('connection-toggle');
  toggle.setAttribute('aria-checked', activeSide === 'right' ? 'true' : 'false');
  toggle.disabled = !canSwitch || connectionSwitchSaving;
  $('connection-name').textContent = current ? `当前：${current.label || current.provider}` : '';
  // 连接声明为 Messages 时预填充设置不适用：整块禁用并说明原因，而不是让它看起来可用。
  const messages = currentConnectionProtocol() === 'messages';
  $('prefill-settings').disabled = messages;
  $('prefill-disabled-note').hidden = !messages;
  if (!selection) {
    $('connection-note').textContent = '无法读取连接信息，暂不可切换。';
    return;
  }
  if (!rows.length) {
    $('connection-note').textContent = selection.canSwitch === true
      ? '宿主未返回可用连接，暂不可切换。'
      : '当前 DSH 版本不支持切换会话连接。';
    return;
  }
  if (selection.canSwitch !== true) {
    $('connection-note').textContent = '当前 DSH 版本不支持切换会话连接。';
    return;
  }
  if (connectionSwitchSaving) {
    $('connection-note').textContent = '正在切换连接…';
    return;
  }
  const protocol = currentConnectionProtocol();
  const protocolText = protocol === 'unknown'
    ? '协议未知（无法确认是否支持对话补全）'
    : connectionProtocolLabel(protocol);
  $('connection-note').textContent = current
    ? `${protocolText} · ${selection.model ?? "未选择模型"}`
    : '未选择连接。';
}

function renderSafetyCheck() {
  const select = $('deepseek-safety-check');
  if (!safetyCheckSaving) select.value = state.deepseekSafetyCheck ?? 'omit';
  select.disabled = safetyCheckSaving || Boolean(state.startupError);
}
function renderStripHarnessHeaders() {
  const toggle = $('strip-harness-headers');
  if (!toggle) return;
  if (!stripHarnessHeadersSaving) toggle.checked = state.stripHarnessHeaders === true;
  toggle.disabled = stripHarnessHeadersSaving || Boolean(state.startupError);
}
/**
 * 选中即切换：走宿主自己的 provider/model 选择（sessionController），请求记录、模型能力与
 * 真正执行的适配器因此保持一致。切换中禁用选择器；失败时按服务端已确认的选择回退。
 */
async function selectConnectionChoice(provider) {
  if (connectionSwitchSaving || !provider) return;
  connectionSwitchSaving = true;
  try {
    renderConnectionChoice();
    const result = await api({ action: 'select-connection', provider });
    if (result?.connectionChoice) state.connectionChoice = result.connectionChoice;
    const applied = currentConnectionChoice();
    status(`连接已切换：${applied ? connectionChoiceLabel(applied) : provider}`);
  } catch (error) {
    status(`连接切换失败：${error.message}`, true);
  } finally {
    connectionSwitchSaving = false;
    renderConnectionChoice();
    renderProtocolNotice();
  }
}

/**
 * 协议提示只在用户需要知道时出现，且不涉及插件自身的协议切换方案（该方案的 UI 仍隐藏，
 * 实现保留在 src/lib/messages-translate.mts 与 fetch 桥里，默认不启用）：
 * 1. 没有会话、未启用预设注入、或尚未观测到协议时：不显示任何内容；
 * 2. 连接使用 Messages 协议且预设已启用：说明预设兼容路径不适用，并指向顶部的会话连接选择器。
 */
function protocolNoteList(notes) {
  return Array.isArray(notes) ? notes.filter(note => typeof note === 'string' && note.trim() !== '') : [];
}
function renderProtocolNotice() {
  const box = $('protocol-notice');
  const binding = state.binding ?? {};
  const observation = state.protocol ?? null;
  const currentProtocol = currentConnectionProtocol();
  const notes = currentProtocol === 'messages' ? protocolNoteList(state.protocolNotes) : [];
  const hide = () => { box.hidden = true; box.className = 'notice'; box.replaceChildren(); };
  if (!sessionId || binding.enabled !== true) { hide(); return; }
  if (!currentProtocol && notes.length === 0) { hide(); return; }
  const parts = [];
  if (currentProtocol === 'messages') {
    const head = document.createElement('strong');
    const body = document.createElement('p');
    head.textContent = '当前连接使用 Messages 接口：预填充与兼容能力暂不生效';
    const target = chatCompletionChoice();
    body.textContent = '预填充续写、工具调用转换与思考正文分离仅在对话补全接口下生效。' +
      (target
        ? `如需使用，请在顶部“会话连接”中切换至「${target.label || target.provider}」。`
        : '如需使用，请切换至支持对话补全的连接。');
    parts.push(head, body);
  }
  if (notes.length) {
    const head = document.createElement('strong');
    const intro = document.createElement('p');
    head.textContent = 'Messages 接口暂不支持以下能力';
    intro.textContent = '以下内容将保持原样，不会转换：';
    const list = document.createElement('ul');
    for (const note of notes) {
      const item = document.createElement('li');
      item.textContent = note;
      list.append(item);
    }
    parts.push(head, intro, list);
  }
  if (!parts.length) { hide(); return; }
  box.className = 'notice warning';
  box.hidden = false;
  box.replaceChildren(...parts);
}

function renderAutoModes() {
  $('auto-mode-list').replaceChildren();
  for (const mode of state.agentModes ?? []) {
    const label = document.createElement('label');
    const locked = mode.id === 'st-preset' || mode.id === 'st-preset-ptc';
    label.className = `check-entry ${locked ? 'locked' : ''}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.mode = mode.id;
    input.checked = locked || state.autoEnableModes?.includes(mode.id);
    input.disabled = locked || !!mode.broken;
    input.onchange = markAutoModesDirty;
    const text = document.createElement('span');
    text.textContent = mode.name;
    const small = document.createElement('small');
    small.textContent = mode.broken ? `不可用：${mode.broken}` : locked ? '专用模式，自动启用预设' : mode.id;
    text.append(small);
    label.append(input, text);
    $('auto-mode-list').append(label);
  }
  const modeSelect = $('mode-default-mode');
  if (!modeSelect) return;
  const previous = modeSelect.value || state.sessionMode;
  const modes = state.agentModes ?? [];
  modeSelect.replaceChildren(...modes.map(mode => new Option(mode.name, mode.id)));
  if (modes.some(mode => mode.id === previous)) modeSelect.value = previous;
  renderModeDefault();
  renderOriginPresets();
}
function renderModeDefault() {
  const mode = $('mode-default-mode').value;
  const presets = $('mode-default-preset');
  presets.replaceChildren(new Option('跟随全局', ''),
    ...state.presets.map(record => new Option(record.name, record.id)));
  const saved = Object.hasOwn(state.modeDefaultPresets ?? {}, mode) ? state.modeDefaultPresets[mode] : '';
  presets.value = modeDefaultDrafts.get(mode) ?? saved;
  $('save-mode-default').disabled = !mode;
}
function savedOriginPresetValue(cfg) {
  const mode = state[cfg.modeKey];
  const presetId = state[cfg.idKey];
  if (mode === 'disabled') return 'disabled';
  if (mode === 'preset' && (state.presets ?? []).some(record => record.id === presetId)) {
    return `preset:${presetId}`;
  }
  return 'inherit';
}
function parseOriginPresetValue(value) {
  if (value === 'disabled') return { mode: 'disabled', presetId: null };
  if (typeof value === 'string' && value.startsWith('preset:')) {
    return { mode: 'preset', presetId: value.slice('preset:'.length) };
  }
  return { mode: 'inherit', presetId: null };
}
function renderOriginPreset(kind) {
  const cfg = originPresetConfigs[kind];
  const draftState = originPresetState[kind];
  const select = $(cfg.selectId);
  if (!select) return;
  const presetOptions = (state.presets ?? []).map(record => new Option(record.name, `preset:${record.id}`));
  select.replaceChildren(
    new Option(cfg.inheritLabel, 'inherit'),
    new Option('不启用预设注入', 'disabled'),
    ...presetOptions,
  );
  const desired = draftState.dirty && draftState.draft !== null ? draftState.draft : savedOriginPresetValue(cfg);
  const hasDesired = desired === 'inherit' || desired === 'disabled' ||
    (typeof desired === 'string' && desired.startsWith('preset:') &&
      (state.presets ?? []).some(record => `preset:${record.id}` === desired));
  if (draftState.dirty && !hasDesired) {
    draftState.dirty = false;
    draftState.draft = null;
    syncSaveIndicators();
  }
  select.value = hasDesired ? desired : savedOriginPresetValue(cfg);
}
function renderOriginPresets() {
  for (const kind of Object.keys(originPresetConfigs)) renderOriginPreset(kind);
}
/* ---------- 工具预设、分组标签与草稿模型 ---------- */
const TOOL_TABS_COLLAPSED_KEY = 'dsh-preset-enhance.tool-tabs-collapsed';
const TOOL_CONTENT_OPEN_KEY = 'dsh-preset-enhance.tool-group-content-open';
const TOOL_LAST_MODE_KEY = 'dsh-preset-enhance.tool-last-mode';
const TOOL_AUTO_SAVE_KEY = 'dsh-preset-enhance.tool-auto-save';
const TOOL_AUTO_SAVE_DELAY = 400;
const TOOL_PRESET_PREFIX = 'preset:';
const toolActiveGroupKey = modeId => `dsh-preset-enhance.tool-active-group:${modeId}`;
// PTC 程序调用入口：DSH 保留 run_code 作为传输层名称，任何工具策略都不能关闭它，
// 也不能把它从模型工具说明中移除（见 src/lib/tool-presets.mts 的 TOOL_ENTRY_NAME）。
// 面板只展示入口行，不参与开关、批量操作和预设规则生成。
const TOOL_ENTRY_NAME = 'run_code';
const TOOL_ENTRY_NOTE = '程序调用入口（PTC）：始终启用，不受工具策略影响';
const isToolEntry = name => name === TOOL_ENTRY_NAME;
const setToolEnabled = (policy, name, enabled) => {
  if (isToolEntry(name)) return;
  policy[name] = enabled;
};
const compactToolTabs = window.matchMedia?.('(max-width:760px)') ?? { matches: false, addEventListener() {} };

let toolDraft = { key: '', policy: {}, dirty: false };
let toolDraftVersion = 0;
let autoSaveTimer = null;
let autoSaveChain = Promise.resolve();
let autoSaveInFlight = false;
let keepaliveFlushedVersion = -1;
let groupDraft = [];
let groupsDirty = false;
let groupDraftVersion = 0;
let groupPageOpen = false;
let toolView = { sessionScope: false, modeId: '', tabs: [], active: '@all' };
let packageToolsRecordId = '';
const groupEditorModes = new Map();

function storageGet(key, fallback = null) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch { return fallback; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 隐私模式下写入失败时保持内存状态 */ }
}
function toolCatalog(modeId) {
  return state.toolCatalogs?.[modeId] ?? [];
}
function findToolPreset(id) {
  return (state.toolPresets ?? []).find(item => item.id === id) ?? null;
}
function toolSelection(scope, modeId) {
  return scope === 'session' ? state.sessionToolSelection ?? null : state.modeToolSelections?.[modeId] ?? null;
}
function toolSelectionKind(scope, modeId) {
  const kind = toolSelection(scope, modeId)?.kind;
  if (kind === 'inherit' || kind === 'custom' || kind === 'preset') return kind;
  return scope === 'session' ? state.sessionToolPolicy ? 'custom' : 'inherit' : 'custom';
}
function normalizeToolPolicy(raw, modeId) {
  const policy = {};
  for (const tool of toolCatalog(modeId)) policy[tool.name] = isToolEntry(tool.name) ? true : raw?.[tool.name] !== false;
  return policy;
}
function expandToolPreset(preset, modeId) {
  const policy = {};
  for (const tool of toolCatalog(modeId)) policy[tool.name] = isToolEntry(tool.name) ? true : preset.defaultEnabled !== false;
  for (const rule of preset.rules ?? []) {
    if (rule.modeId === modeId && !isToolEntry(rule.toolName)) policy[rule.toolName] = rule.enabled !== false;
  }
  return policy;
}
function modeToolPolicy(modeId) {
  const selection = toolSelection('mode', modeId);
  const preset = selection?.kind === 'preset' ? findToolPreset(selection.presetId) : null;
  return preset ? normalizeToolPolicy(expandToolPreset(preset, modeId), modeId) :
    normalizeToolPolicy(state.modeToolPolicies?.[modeId] ?? {}, modeId);
}
function sessionToolPolicy(modeId) {
  const kind = toolSelectionKind('session', modeId);
  if (kind === 'preset') {
    const preset = findToolPreset(toolSelection('session', modeId)?.presetId);
    if (preset) return normalizeToolPolicy(expandToolPreset(preset, modeId), modeId);
    return modeToolPolicy(modeId);
  }
  if (kind === 'custom') {
    // GET 在没有保存会话策略时返回 null：服务端把 null 解析为模式结果，显式 {} 才是全部启用。
    return state.sessionToolPolicy == null
      ? modeToolPolicy(modeId)
      : normalizeToolPolicy(state.sessionToolPolicy, modeId);
  }
  return modeToolPolicy(modeId);
}
function effectiveToolPolicy(modeId, sessionScope) {
  return sessionScope ? sessionToolPolicy(modeId) : modeToolPolicy(modeId);
}
function toolContext() {
  const sessionScope = $('tool-scope').value === 'session';
  const modeId = sessionScope ? (state.sessionMode ?? $('tool-mode').value) : $('tool-mode').value;
  return { sessionScope, modeId };
}
function toolJournalKey(key = toolDraft.key) {
  return 'dsh-preset-enhance.pending-tools:' + (key.startsWith('session:') ? sessionId + ':' : '') + key;
}
function journalToolDraft() {
  if (autoSaveIsOn() && toolDraft.dirty) storageSet(toolJournalKey(), JSON.stringify(toolDraft.policy));
}
function acknowledgeToolDraft(key, policy) {
  const storageKey = toolJournalKey(key);
  if (storageGet(storageKey, '') === JSON.stringify(policy)) {
    try { localStorage.removeItem(storageKey); } catch { /* keep the draft for recovery */ }
  }
}
function loadToolDraft(force) {
  const { sessionScope, modeId } = toolContext();
  const key = `${sessionScope ? 'session' : 'mode'}:${modeId}`;
  if (force && toolDraft.dirty && toolDraft.key === key) {
    // 保留尚未保存的草稿：无关的 reload()（保存预设、保存接口设置等）不得丢弃用户的开关改动。
  } else if (force || toolDraft.key !== key) {
    toolDraft = { key, policy: effectiveToolPolicy(modeId, sessionScope), dirty: false };
    const pending = storageGet(toolJournalKey(key), '');
    if (pending) {
      try {
        const policy = JSON.parse(pending);
        if (policy && typeof policy === 'object' && !Array.isArray(policy) &&
            Object.values(policy).every(value => typeof value === 'boolean')) {
          toolDraft = { key, policy, dirty: true };
          toolDraftVersion++;
          scheduleAutoSave();
        }
      } catch { /* ignore malformed browser storage */ }
    }
  }
  toolView.sessionScope = sessionScope;
  toolView.modeId = modeId;
}
function resetToolDraft() {
  toolDraft = { key: '', policy: {}, dirty: false };
}
function resetGroupDraft() {
  groupDraft = structuredClone(state.toolGroups ?? []);
  groupsDirty = false;
  groupEditorModes.clear();
}
function syncDraftsWithState() {
  // reload() 之后刷新基线，但保留仍然脏的草稿，避免静默丢弃。
  if (!toolDraft.dirty) resetToolDraft();
  if (!groupsDirty) resetGroupDraft();
}
function markToolDirty() {
  toolDraft.dirty = true;
  toolDraftVersion++;
  journalToolDraft();
  status('工具开关草稿尚未保存');
  scheduleAutoSave();
}
function markGroupsDirty() {
  groupsDirty = true;
  groupDraftVersion++;
  status('工具分组草稿尚未保存');
  scheduleGlobalConfigAutoSave();
}
function presetDiscardOkay() {
  return !dirty || confirm('放弃尚未保存的预设草稿？');
}
function toolDiscardOkay() {
  if (!toolDraft.dirty) return true;
  if (!confirm('放弃尚未保存的工具开关草稿？')) return false;
  acknowledgeToolDraft(toolDraft.key, toolDraft.policy);
  resetToolDraft();
  return true;
}
function groupDiscardOkay() {
  if (!groupsDirty) return true;
  if (!confirm('放弃尚未保存的工具分组草稿？')) return false;
  resetGroupDraft();
  return true;
}

/* ---------- 预设自动保存（浏览器本地开关，未设置时默认开启） ---------- */
function presetAutoSaveIsOn() {
  return $('preset-auto-save').checked === true;
}
function cancelPresetAutoSave() {
  if (presetAutoSaveTimer !== null) {
    clearTimeout(presetAutoSaveTimer);
    presetAutoSaveTimer = null;
  }
}
function schedulePresetAutoSave() {
  if (!presetAutoSaveIsOn()) return;
  cancelPresetAutoSave();
  presetAutoSaveTimer = setTimeout(() => {
    presetAutoSaveTimer = null;
    void runPresetAutoSave();
  }, PRESET_AUTO_SAVE_DELAY);
}
async function persistPresetDraft({ force = false } = {}) {
  if (!dirty && !force) return { ok: true, skipped: true };
  const generation = presetDraftGeneration;
  const version = presetDraftVersion;
  const recordId = selectedId;
  const name = $('name').value;
  const document = structuredClone(preset);
  const baseVersion = draftBaseVersion;
  const send = () => api({ action: 'save', baseVersion, revision: state.revision, id: recordId, name, preset: document });
  let result;
  try {
    result = await send();
  } catch (error) {
    if (!isRevisionConflict(error)) return { ok: false, error };
    try {
      const latest = await api();
      state.revision = latest.revision;
      result = await send();
    } catch (retryError) {
      return { ok: false, error: retryError };
    }
  }

  state.revision += 1;
  const savedId = result.id;
  const existingIndex = state.presets.findIndex(item => item.id === savedId);
  const existing = existingIndex >= 0 ? state.presets[existingIndex] : undefined;
  if (generation === presetDraftGeneration) draftBaseVersion = result.editVersion ?? null;
  const savedRecord = { ...existing, editVersion: result.editVersion, id: savedId, name: String(name || '未命名预设').slice(0, 200), preset: document };
  if (existingIndex >= 0) state.presets[existingIndex] = savedRecord;
  else state.presets.push(savedRecord);
  if (result.binding) state.binding = structuredClone(result.binding);
  state.selectedPresetId = savedId;
  state.defaultPresetId = savedId;
  state.modeDefaultPresetId = Object.hasOwn(state.modeDefaultPresets ?? {}, state.sessionMode)
    ? state.modeDefaultPresets[state.sessionMode] : savedId;
  state.modeDefaultName = state.presets.find(record => record.id === state.modeDefaultPresetId)?.name ?? null;

  const sameDraft = presetDraftGeneration === generation && selectedId === recordId;
  if (sameDraft) {
    if (!recordId) selectedId = savedId;
    if (presetDraftVersion === version) {
      dirty = false;
    } else {
      schedulePresetAutoSave();
    }
    renderPresetLibrary();
    updateDefaultButton();
    updateSessionNote();
    syncSaveIndicators();
    if (!dirty) void refreshPrefillWarning();
  }
  return { ok: true, id: savedId, version, saved: document };
}
function runPresetAutoSave() {
  presetAutoSaveChain = presetAutoSaveChain.then(async () => {
    const result = await persistPresetDraft();
    if (result.ok) {
      if (!result.skipped && !dirty) status('预设已自动保存');
    } else {
      status(`预设自动保存失败：${result.error.message}（草稿仍保留，可继续编辑或点击“保存预设”）`, true);
    }
    return result;
  }).catch(error => {
    status(`预设自动保存失败：${error.message}（草稿仍保留）`, true);
    return { ok: false, error };
  });
  return presetAutoSaveChain;
}
async function flushPendingPresetDraft() {
  if (!presetAutoSaveIsOn() || !dirty) return true;
  cancelPresetAutoSave();
  await runPresetAutoSave();
  return !dirty;
}
async function presetDraftReady() {
  if (!dirty) return true;
  if (presetAutoSaveIsOn()) return flushPendingPresetDraft();
  return presetDiscardOkay();
}

function markPrefillSettingsDirty() {
  prefillSettingsDirty = true;
  prefillSettingsVersion++;
  status('预填充接口设置尚未保存');
  scheduleGlobalConfigAutoSave();
}
function markAutoModesDirty() {
  autoModesDirty = true;
  autoModesVersion++;
  status('自动启用模式列表尚未保存');
  scheduleGlobalConfigAutoSave();
}
function markBindingDirty() {
  if (!sessionId) return;
  bindingDirty = true;
  bindingVersion++;
  status('当前会话设置尚未应用');
  scheduleGlobalConfigAutoSave();
}
function cancelGlobalConfigAutoSave() {
  if (globalConfigAutoSaveTimer !== null) {
    clearTimeout(globalConfigAutoSaveTimer);
    globalConfigAutoSaveTimer = null;
  }
}
function scheduleGlobalConfigAutoSave() {
  if (!presetAutoSaveIsOn()) return;
  cancelGlobalConfigAutoSave();
  globalConfigAutoSaveTimer = setTimeout(() => {
    globalConfigAutoSaveTimer = null;
    void runGlobalConfigAutoSave();
  }, GLOBAL_CONFIG_AUTO_SAVE_DELAY);
}
async function configWrite(payload) {
  try {
    return await api(payload);
  } catch (error) {
    if (!isRevisionConflict(error)) throw error;
    const latest = await api();
    state.revision = latest.revision;
    return api(payload);
  }
}
function acceptRevision(result) {
  state.revision = Number.isInteger(result?.revision) ? Math.max(state.revision, result.revision) : state.revision + 1;
}
function toolGroupsPayload() {
  return groupDraft.map(group => ({
    id: group.id,
    name: group.name ?? '',
    description: group.description ?? '',
    order: Number(group.order) || 0,
    members: (group.members ?? []).map(member => ({ modeId: member.modeId, toolName: member.toolName })),
  }));
}
async function persistPrefillSettingsDraft() {
  if (!prefillSettingsDirty) return false;
  const version = prefillSettingsVersion;
  if ($('prefill-settings').disabled) return false;
  if (dirty) {
    const saved = await runPresetAutoSave();
    if (!saved?.ok) throw saved?.error ?? new Error('预设保存失败');
  }
  const payload = prefillSettingsPayload();
  const result = await configWrite(payload);
  acceptRevision(result);
  state.deepseekBetaPrefix = result.enabled === true;
  state.forcePrefill = result.forcePrefill ?? payload.forcePrefill;
  state.prefixToolCalls = result.toolCalls === true;
  state.prefixOutputExtraction = result.extractOutput === true;
  state.prefixNonOfficialRemoveTools = result.removeNonOfficialTools !== false;
  state.postToolPrefixMode = payload.postToolPrefixMode;
  state.postToolPrefixText = payload.postToolPrefixText;
  if (prefillSettingsVersion === version) {
    prefillSettingsDirty = false;
    void refreshPrefillWarning();
  }
  else scheduleGlobalConfigAutoSave();
  return true;
}
async function persistAutoModesDraft() {
  if (!autoModesDirty) return false;
  const version = autoModesVersion;
  const modes = [...$('auto-mode-list').querySelectorAll('input[data-mode]:checked')].map(input => input.dataset.mode);
  const result = await configWrite({ action: 'save-auto-modes', modes });
  acceptRevision(result);
  state.autoEnableModes = result.modes;
  if (autoModesVersion === version) autoModesDirty = false;
  else scheduleGlobalConfigAutoSave();
  return true;
}
async function persistModeDefaultDrafts() {
  if (!modeDefaultDrafts.size) return false;
  for (const [modeId, presetId] of [...modeDefaultDrafts]) {
    const result = await configWrite({ action: 'save-mode-default', modeId, presetId: presetId || null });
    acceptRevision(result);
    state.modeDefaultPresets = result.modeDefaultPresets;
    if (modeDefaultDrafts.get(modeId) === presetId) modeDefaultDrafts.delete(modeId);
  }
  const activeMode = state.sessionMode;
  const selected = Object.hasOwn(state.modeDefaultPresets, activeMode) ? state.modeDefaultPresets[activeMode] : state.selectedPresetId;
  state.modeDefaultPresetId = selected;
  state.modeDefaultName = state.presets.find(record => record.id === selected)?.name ?? null;
  updateSessionNote();
  return true;
}
async function persistOriginPresetDraft(kind, force = false) {
  const cfg = originPresetConfigs[kind];
  const draftState = originPresetState[kind];
  if (!force && !draftState.dirty) return false;
  const select = $(cfg.selectId);
  if (!select) return false;
  const version = draftState.version;
  const value = draftState.dirty && draftState.draft !== null ? draftState.draft : select.value;
  const { mode, presetId } = parseOriginPresetValue(value);
  const result = await configWrite({ action: cfg.action, mode, presetId });
  acceptRevision(result);
  state[cfg.modeKey] = result[cfg.modeKey];
  state[cfg.idKey] = result[cfg.idKey];
  state[cfg.sinceKey] = result[cfg.sinceKey];
  if (draftState.version === version) {
    draftState.dirty = false;
    draftState.draft = null;
  } else {
    scheduleGlobalConfigAutoSave();
  }
  return true;
}
async function persistOriginPresetDrafts() {
  let saved = false;
  for (const kind of Object.keys(originPresetConfigs)) {
    if (await persistOriginPresetDraft(kind)) saved = true;
  }
  return saved;
}
async function persistGroupDraft() {
  if (!groupsDirty) return false;
  const version = groupDraftVersion;
  const groups = toolGroupsPayload();
  const result = await configWrite({ action: 'save-tool-groups', groups });
  acceptRevision(result);
  state.toolGroups = structuredClone(result.groups ?? groups);
  if (groupDraftVersion === version) groupsDirty = false;
  else scheduleGlobalConfigAutoSave();
  return true;
}
async function persistBindingDraft() {
  if (!bindingDirty || !sessionId) return false;
  const version = bindingVersion;
  const binding = { enabled: $('enabled').checked, presetId: selectedId, ...options() };
  const result = await configWrite({ action: 'bind', sessionId, binding });
  acceptRevision(result);
  state.binding = structuredClone(binding);
  if (bindingVersion === version) bindingDirty = false;
  else scheduleGlobalConfigAutoSave();
  return true;
}
function runGlobalConfigAutoSave() {
  globalConfigAutoSaveChain = globalConfigAutoSaveChain.then(async () => {
    if (!presetAutoSaveIsOn()) return false;
    if (dirty) {
      cancelPresetAutoSave();
      const saved = await runPresetAutoSave();
      if (!saved?.ok) throw saved?.error ?? new Error('预设自动保存失败');
    }
    if (toolDraft.dirty) {
      cancelAutoSave();
      const saved = await runAutoSave();
      if (!saved?.ok) throw saved?.error ?? new Error('工具开关自动保存失败');
    }
    const saved = [
      await persistPrefillSettingsDraft(),
      await persistAutoModesDraft(),
      await persistModeDefaultDrafts(),
      await persistOriginPresetDrafts(),
      await persistGroupDraft(),
      await persistBindingDraft(),
    ].some(Boolean);
    if (saved) status('全部配置已自动保存');
    return saved;
  }).catch(error => {
    status(`全局自动保存失败：${error.message}（改动仍保留）`, true);
    return false;
  });
  return globalConfigAutoSaveChain;
}

/* ---------- 工具开关自动保存（可关闭；关闭时行为与手工保存完全一致） ---------- */
function autoSaveIsOn() {
  return presetAutoSaveIsOn() || $('tool-auto-save').checked === true;
}
function autoSaveNote() {
  return presetAutoSaveIsOn()
    ? '全局自动保存已开启：工具开关与分组改动会自动保存。'
    : autoSaveIsOn()
      ? '已单独开启工具开关自动保存；分组改动仍需“保存分组”。'
    : '自动保存未开启：工具开关改动需点击“保存工具开关”。';
}
function cancelAutoSave() {
  if (autoSaveTimer !== null) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
}
function scheduleAutoSave() {
  if (!autoSaveIsOn()) return;
  cancelAutoSave();
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    void runAutoSave();
  }, TOOL_AUTO_SAVE_DELAY);
}
function isRevisionConflict(error) {
  return error?.status === 409 || /预设已被其他窗口更新/.test(String(error?.message ?? ''));
}
function toolSaveRequest(scope, modeId, policy) {
  return scope === 'session'
    ? { action: 'save-session-tools', sessionId, policy }
    : { action: 'save-mode-tools', modeId, policy };
}
async function persistToolDraft() {
  if (!toolDraft.dirty) return { ok: true, skipped: true };
  const scope = toolView.sessionScope ? 'session' : 'mode';
  const modeId = toolView.modeId;
  if (!modeId) return { ok: false, error: new Error('当前没有可保存的 DSH 模式') };
  if (scope === 'session' && !sessionId) return { ok: false, error: new Error('当前页面没有会话，无法自动保存') };
  const key = toolDraft.key;
  const version = toolDraftVersion;
  const policy = { ...toolDraft.policy };
  const send = () => api(toolSaveRequest(scope, modeId, policy));
  journalToolDraft();
  let result;
  try {
    result = await send();
  } catch (error) {
    if (!isRevisionConflict(error)) return { ok: false, error };
    try {
      const latest = await api();
      state.revision = latest.revision;
      result = await send();
    } catch (retryError) {
      return { ok: false, error: retryError };
    }
  }
  if (toolDraft.key === key) {
    if (toolDraftVersion === version) {
      // 以刚保存的策略作为新基线：不能清空，否则下一次改动会提交不完整的策略。
      toolDraft = { key, policy: { ...policy }, dirty: false };
    } else {
      scheduleAutoSave();                    // 保存在途时又有新改动，稍后再存一次
    }
  }
  acknowledgeToolDraft(key, policy);
  acceptRevision(result);
  return { ok: true, scope, modeId };
}
function runAutoSave() {
  autoSaveChain = autoSaveChain.then(async () => {
    autoSaveInFlight = true;
    let result;
    try {
      result = await persistToolDraft();
    } finally {
      autoSaveInFlight = false;
    }
    if (result.ok) {
      if (!result.skipped) {
        status(`已自动保存（${result.scope === 'session' ? '当前会话覆盖' : '模式默认'} · ${modeName(result.modeId)}）`);
      }
    } else {
      status(`自动保存失败：${result.error.message}（改动尚未保存，仍保留在草稿中，可继续编辑或点击“保存工具开关”）`, true);
    }
    return result;
  }).catch(error => {
    autoSaveInFlight = false;
    status(`自动保存失败：${error.message}（改动尚未保存，仍保留在草稿中）`, true);
  });
  return autoSaveChain;
}
// 页面卸载/隐藏时的尽力而为冲刷：同一个 payload 构造函数，keepalive 让浏览器在卸载期间完成请求。
// 失败时保留本地草稿；新页面用最新 revision 续存，旧请求的回执不能清除更新的草稿。
function flushToolDraftKeepalive() {
  if (!autoSaveIsOn() || !toolDraft.dirty) return 0;
  journalToolDraft();
  cancelAutoSave();
  if (autoSaveInFlight) return 0;
  if (keepaliveFlushedVersion === toolDraftVersion) return 0;
  const scope = toolView.sessionScope ? 'session' : 'mode';
  const modeId = toolView.modeId;
  if (!modeId || (scope === 'session' && !sessionId)) return 0;
  const version = toolDraftVersion;
  const key = toolDraft.key;
  keepaliveFlushedVersion = version;
  const policy = { ...toolDraft.policy };
  // Keep the revision in sync even though this request is fire-and-forget: without it a
  // second hide/close in the same page lifetime would post the pre-flush revision and be
  // rejected as stale.
  void api(toolSaveRequest(scope, modeId, policy), { keepalive: true })
    .then(result => {
      acceptRevision(result);
      acknowledgeToolDraft(key, policy);
      if (toolDraft.key === key && toolDraftVersion === version) toolDraft.dirty = false;
    })
    .catch(() => {
      if (keepaliveFlushedVersion === version) keepaliveFlushedVersion = -1;
      scheduleAutoSave();
    });
  return 1;
}
// 返回 true 表示没有待处理的自动保存；false 表示自动保存失败且草稿仍处于未保存状态。
async function flushPendingToolDraft() {
  if (!autoSaveIsOn() || !toolDraft.dirty) return true;
  cancelAutoSave();
  await runAutoSave();
  return !toolDraft.dirty;
}

function sortToolGroups(groups) {
  return [...groups].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) ||
    String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN'));
}
function toolTabsFor(modeId) {
  const names = toolCatalog(modeId).map(tool => tool.name);
  const known = new Set(names);
  const tabs = [{ id: '@all', name: '全部', tools: names }];
  const claimed = new Set();
  const userTabs = [];
  for (const group of sortToolGroups(groupDraft)) {
    const tools = [];
    for (const member of group.members ?? []) {
      if (member.modeId === modeId && known.has(member.toolName) && !tools.includes(member.toolName)) tools.push(member.toolName);
    }
    for (const name of tools) claimed.add(name);
    userTabs.push({ id: group.id, name: group.name || '未命名分组', tools });
  }
  const mcpTabs = [];
  const mcpClaimed = new Set();
  for (const group of state.mcpToolGroups?.[modeId] ?? []) {
    const tools = [...new Set((group.tools ?? []).filter(name => known.has(name)))];
    if (!tools.length) continue;
    for (const name of tools) mcpClaimed.add(name);
    const names = mcpTabNames(group.serverName);
    mcpTabs.push({
      id: '@mcp:' + group.serverName,
      name: names.display,
      fullName: names.full,
      tools,
    });
  }
  tabs.push({
    id: '@ungrouped',
    name: '未分组',
    tools: names.filter(name => !claimed.has(name) && !mcpClaimed.has(name)),
  });
  return [...tabs, ...mcpTabs, ...userTabs];
}
function toolSlug(tabId) {
  return tabId === '@all' ? 'v-all' : tabId === '@ungrouped' ? 'v-ungrouped' : String(tabId).replace(/[^A-Za-z0-9_-]/g, '-');
}
function toolTabElementId(tabId) {
  return `tool-tab-${toolSlug(tabId)}`;
}
function toolPanelElementId(tabId) {
  return `tool-panel-${toolSlug(tabId)}`;
}
function toolGroupEnabledCount(tab) {
  return tab.tools.filter(name => isToolEntry(name) || toolDraft.policy[name] !== false).length;
}
function toolTabLabel(tab, full = false) {
  return `${full ? tab.fullName ?? tab.name : tab.name} · ${toolGroupEnabledCount(tab)}/${tab.tools.length}`;
}
function activeToolPanel() {
  return [...$('tool-group-panels').children].find(panel => panel.dataset.group === toolView.active) ?? null;
}

function renderToolModes(previous) {
  const modes = (state.agentModes ?? []).filter(mode => !mode.broken);
  $('tool-mode').replaceChildren(...modes.map(mode => new Option(mode.name, mode.id)));
  const known = id => !!id && modes.some(mode => mode.id === id);
  const stored = storageGet(TOOL_LAST_MODE_KEY, '');
  const preferred = known(previous) ? previous :
    known(stored) ? stored :
      known(state.sessionMode) ? state.sessionMode :
        modes.find(mode => mode.id === 'st-preset')?.id ?? modes[0]?.id ?? '';
  $('tool-mode').value = preferred;
  renderToolPanel({ force: true });
}
function renderToolPanel(options = {}) {
  const sessionScope = $('tool-scope').value === 'session';
  $('tool-mode').disabled = sessionScope;
  if (sessionScope && state.sessionMode) $('tool-mode').value = state.sessionMode;
  loadToolDraft(options.force === true);
  const modeId = toolView.modeId;
  const catalog = toolCatalog(modeId);
  const scope = sessionScope ? 'session' : 'mode';
  const kind = toolSelectionKind(scope, modeId);
  renderToolPresetBar(scope, modeId, kind, catalog);
  renderUnresolvedToolRefs();
  renderToolTabs();
  renderGroupPage();
  $('save-tools').disabled = (sessionScope && !sessionId) || !modeId || catalog.length === 0;
  $('select-all-tools').disabled = $('clear-all-tools').disabled = !modeId || catalog.length === 0;
  $('inherit-tools').hidden = !sessionScope;
  $('inherit-tools').disabled = !sessionId || kind !== 'custom';
  const unmatched = unmatchedToolRuleCount(modeId, scope);
  const catalogError = state.toolCatalogErrors?.[modeId];
  const note = !modeId ? '当前会话没有可识别的 DSH 模式。' :
    catalog.length === 0 ? `${modeName(modeId)} 尚无工具目录；打开该模式的会话后即可配置。${catalogError ? `（${catalogError}）` : ''}` :
      describeToolSelection(scope, modeId, kind, catalog) + (unmatched ? ` · 另有 ${unmatched} 条未匹配工具规则（缺少对应模式或插件）` : '');
  $('tool-note').textContent = `${note} · ${autoSaveNote()}`;
}
function describeToolSelection(scope, modeId, kind, catalog) {
  const name = modeName(modeId);
  if (kind === 'preset') {
    const presetName = findToolPreset(toolSelection(scope, modeId)?.presetId)?.name ?? '已删除的预设';
    return scope === 'session'
      ? `当前会话使用工具预设“${presetName}”，共 ${catalog.length} 个工具；修改预设后下一次请求生效。`
      : `${name} 使用工具预设“${presetName}”，共 ${catalog.length} 个工具。`;
  }
  if (scope === 'session') {
    return kind === 'inherit'
      ? `当前会话继承 ${name} 的模式默认，共 ${catalog.length} 个工具。`
      : `当前会话正在使用独立覆盖，共 ${catalog.length} 个工具；保存后下一次请求生效。`;
  }
  return `${name} 的模式默认工具策略，共 ${catalog.length} 个。`;
}
function unmatchedToolRuleCount(modeId, scope) {
  if (!modeId) return 0;
  const known = new Set(toolCatalog(modeId).map(tool => tool.name));
  const unmatched = new Set();
  const collectRules = rules => {
    for (const rule of rules ?? []) {
      if (rule.modeId === modeId && rule.toolName && !known.has(rule.toolName)) unmatched.add(rule.toolName);
    }
  };
  const collectFlat = policy => {
    for (const toolName of Object.keys(policy ?? {})) if (!known.has(toolName)) unmatched.add(toolName);
  };
  const collectModeLayer = () => {
    const modeSelection = toolSelection('mode', modeId);
    if (modeSelection?.kind === 'preset') {
      const preset = findToolPreset(modeSelection.presetId);
      if (preset) {
        collectRules(preset.rules);
        return;
      }
    }
    collectFlat(state.modeToolPolicies?.[modeId]);
  };
  if (scope === 'mode') {
    collectModeLayer();
  } else {
    const kind = toolSelectionKind('session', modeId);
    if (kind === 'preset') {
      const preset = findToolPreset(toolSelection('session', modeId)?.presetId);
      if (preset) collectRules(preset.rules);
      else collectModeLayer();
    } else if (kind === 'custom' && state.sessionToolPolicy != null) {
      collectFlat(state.sessionToolPolicy);
    } else {
      // inherit，以及选择自定义但尚未保存会话策略（服务端解析为模式结果）
      collectModeLayer();
    }
  }
  for (const ref of state.unresolvedToolRefs ?? []) {
    if (ref.modeId === modeId && ref.toolName && !known.has(ref.toolName)) unmatched.add(ref.toolName);
  }
  return unmatched.size;
}
function renderToolPresetBar(scope, modeId, kind, catalog) {
  const sessionScope = scope === 'session';
  const selection = toolSelection(scope, modeId);
  const presets = state.toolPresets ?? [];
  const options = [];
  if (sessionScope) options.push(new Option('继承模式默认', 'inherit'));
  options.push(new Option('自定义', 'custom'));
  for (const preset of presets) options.push(new Option(preset.name || preset.id, `${TOOL_PRESET_PREFIX}${preset.id}`));
  $('tool-preset').replaceChildren(...options);
  const selectedId = kind === 'preset' && findToolPreset(selection?.presetId) ? selection.presetId : '';
  $('tool-preset').value = selectedId ? `${TOOL_PRESET_PREFIX}${selectedId}` :
    kind === 'inherit' && sessionScope ? 'inherit' : 'custom';
  $('tool-preset-copy').disabled = $('tool-preset-rename').disabled = $('tool-preset-delete').disabled = !selectedId;
  $('tool-preset-new').disabled = !modeId || catalog.length === 0;
  const counts = selectedId ? state.toolPresetRefCounts?.[selectedId] : null;
  $('tool-preset-refs').textContent = !selectedId ? '' : counts
    ? `被 ${counts.modes ?? 0} 个模式、${counts.sessions ?? 0} 个会话引用`
    : `被 ${Object.values(state.modeToolSelections ?? {}).filter(item => item?.kind === 'preset' && item.presetId === selectedId).length} 个模式引用（会话引用计数暂不可用）`;
}
function renderUnresolvedToolRefs() {
  const box = $('unresolved-tools');
  const refs = state.unresolvedToolRefs ?? [];
  box.hidden = refs.length === 0;
  box.replaceChildren();
  if (!refs.length) return;
  const head = document.createElement('p');
  head.textContent = `未匹配引用 ${refs.length} 项（安装对应插件并打开其会话后自动重新匹配）：`;
  box.append(head);
  const list = document.createElement('ul');
  for (const ref of refs.slice(0, 20)) {
    const item = document.createElement('li');
    item.textContent = `${ref.ownerName ?? ref.ownerId ?? '未知来源'} · ${ref.kind === 'group' ? '分组' : '工具预设'} · ${ref.modeId} / ${ref.toolName}`;
    list.append(item);
  }
  if (refs.length > 20) {
    const item = document.createElement('li');
    item.textContent = `… 另有 ${refs.length - 20} 项`;
    list.append(item);
  }
  box.append(list);
}

function renderToolTabs() {
  const tabs = toolTabsFor(toolView.modeId);
  const available = new Set(tabs.map(tab => tab.id));
  const remembered = storageGet(toolActiveGroupKey(toolView.modeId), '@all');
  if (!available.has(toolView.active)) toolView.active = available.has(remembered) ? remembered : '@all';
  toolView.tabs = tabs;
  const collapsed = storageGet(TOOL_TABS_COLLAPSED_KEY, '0') === '1' || compactToolTabs.matches;
  const tablist = $('tool-tablist');
  tablist.hidden = collapsed;
  tablist.replaceChildren(...tabs.map(tab => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.id = toolTabElementId(tab.id);
    button.dataset.group = tab.id;
    button.setAttribute('aria-controls', toolPanelElementId(tab.id));
    button.setAttribute('aria-selected', String(tab.id === toolView.active));
    button.tabIndex = tab.id === toolView.active ? 0 : -1;
    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = toolTabLabel(tab);
    button.title = toolTabLabel(tab, true);
    button.setAttribute('aria-label', button.title);
    button.append(label);
    button.onclick = () => activateToolGroup(tab.id);
    return button;
  }));
  $('tool-group-select-wrap').hidden = !collapsed;
  $('tool-group-select').replaceChildren(...tabs.map(tab => new Option(toolTabLabel(tab, true), tab.id)));
  $('tool-group-select').value = toolView.active;
  $('tool-tabs-toggle').setAttribute('aria-expanded', String(!collapsed));
  $('tool-tabs-toggle').textContent = collapsed ? '展开标签栏' : '收起标签栏';
  const panels = $('tool-group-panels');
  const contentOpen = storageGet(TOOL_CONTENT_OPEN_KEY, '1') !== '0';
  panels.replaceChildren(...tabs.map(tab => {
    const panel = document.createElement('details');
    panel.className = 'tool-group-content';
    panel.id = toolPanelElementId(tab.id);
    panel.dataset.group = tab.id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', toolTabElementId(tab.id));
    panel.open = contentOpen;
    panel.addEventListener('toggle', event => {
      if (event.target === panel) storageSet(TOOL_CONTENT_OPEN_KEY, panel.open ? '1' : '0');
    });
    return panel;
  }));
  syncToolTabs(false);
}
function syncToolTabs(focus) {
  for (const button of $('tool-tablist').querySelectorAll('[role="tab"]')) {
    const selected = button.dataset.group === toolView.active;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (selected) {
      if (focus) button.focus();
      button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }
  $('tool-group-select').value = toolView.active;
  for (const panel of $('tool-group-panels').children) {
    const selected = panel.dataset.group === toolView.active;
    panel.hidden = !selected;
    if (selected) renderToolGroupPanel(panel);
    else panel.replaceChildren();
  }
}
function activateToolGroup(id, options = {}) {
  if (!toolView.tabs.some(tab => tab.id === id)) return;
  toolView.active = id;
  if (options.persist !== false) storageSet(toolActiveGroupKey(toolView.modeId), id);
  syncToolTabs(options.focus === true);
}
function toolButton(text, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.onclick = handler;
  return button;
}
function renderToolGroupPanel(panel) {
  const tab = toolView.tabs.find(item => item.id === panel.dataset.group);
  panel.replaceChildren();
  if (!tab) return;
  const descriptions = new Map(toolCatalog(toolView.modeId).map(tool => [tool.name, tool.description || '无描述']));
  const summary = document.createElement('summary');
  const head = document.createElement('span');
  head.className = 'group-summary';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.className = 'group-switch';
  toggle.setAttribute('aria-label', `全开或全关 ${tab.name}`);
  toggle.onchange = () => {
    for (const name of tab.tools) setToolEnabled(toolDraft.policy, name, toggle.checked);
    markToolDirty();
    rerenderToolGroup();
  };
  const stat = document.createElement('span');
  stat.className = 'group-stat';
  head.append(toggle, stat);
  const actions = document.createElement('span');
  actions.className = 'group-actions';
  for (const [op, text] of [['all-on', '全开'], ['all-off', '全关'], ['only', '仅启用此组'], ['restore', '恢复预设值']]) {
    const button = toolButton(text, () => applyToolBatch(op, tab));
    button.dataset.op = op;
    actions.append(button);
  }
  summary.append(head, actions);
  summary.addEventListener('click', event => {
    if (!event.target.closest('input,button,select,textarea,a')) return;
    const wasOpen = panel.open;
    queueMicrotask(() => { if (panel.open !== wasOpen) panel.open = wasOpen; });
  });
  const listWrap = document.createElement('details');
  listWrap.className = 'tool-list-toggle';
  listWrap.open = true;
  const listSummary = document.createElement('summary');
  const list = document.createElement('div');
  list.className = 'check-list tools';
  list.id = 'tool-list';
  const searchTerm = String($('tool-search')?.value ?? '').trim().toLowerCase();
  const visibleTools = searchTerm
    ? tab.tools.filter(name => name.toLowerCase().includes(searchTerm) || (descriptions.get(name) ?? '').toLowerCase().includes(searchTerm))
    : tab.tools;
  for (const name of visibleTools) {
    const entry = isToolEntry(name);
    const label = document.createElement('label');
    label.className = entry ? 'check-entry locked' : 'check-entry';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.tool = name;
    input.checked = entry ? true : toolDraft.policy[name] !== false;
    input.disabled = entry;
    input.onchange = () => {
      if (entry) return;
      toolDraft.policy[name] = input.checked;
      markToolDirty();
      updateToolGroupSummary(panel);
      refreshToolTabLabels();
    };
    const text = document.createElement('span');
    text.textContent = name;
    const small = document.createElement('small');
    small.textContent = entry ? TOOL_ENTRY_NOTE : descriptions.get(name) ?? '无描述';
    text.append(small);
    label.append(input, text);
    list.append(label);
  }
  if (searchTerm && visibleTools.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = `没有匹配“${searchTerm}”的工具。`;
    list.append(empty);
  }
  listWrap.append(listSummary, list);
  panel.append(summary, listWrap);
  updateToolGroupSummary(panel, visibleTools.length, searchTerm);
}
function updateToolGroupSummary(panel, visibleCount, searchTerm = String($('tool-search')?.value ?? '').trim()) {
  const tab = toolView.tabs.find(item => item.id === panel?.dataset.group);
  if (!tab) return;
  const enabled = toolGroupEnabledCount(tab);
  const total = tab.tools.length;
  const shown = typeof visibleCount === 'number' ? visibleCount : total;
  const toggle = panel.querySelector('.group-switch');
  if (toggle) {
    toggle.checked = total > 0 && enabled === total;
    toggle.indeterminate = enabled > 0 && enabled < total;
    toggle.disabled = total === 0;
  }
  const stat = panel.querySelector('.group-stat');
  if (stat) stat.textContent = `已启用 ${enabled}/${total}`;
  const listSummary = panel.querySelector('.tool-list-toggle>summary');
  if (listSummary) listSummary.textContent = searchTerm ? `工具列表（显示 ${shown} / 共 ${total} 个）` : `工具列表（${total} 个）`;
  const restorable = !!restoreToolReference();
  for (const button of panel.querySelectorAll('[data-op]')) {
    if (button.dataset.op === 'restore') {
      button.disabled = !restorable;
      button.title = restorable ? toolView.sessionScope ? '将本组工具恢复为模式继承值' : '将本组工具恢复为已保存的模式默认值'
        : '仅自定义策略可以恢复预设值';
    } else {
      button.disabled = total === 0;
    }
  }
}
function refreshToolTabLabels() {
  for (const tab of toolView.tabs) {
    const label = toolTabLabel(tab);
    const button = $('tool-tablist').querySelector(`[role="tab"][data-group="${CSS.escape(tab.id)}"]`);
    const span = button?.querySelector('.tab-label');
    if (span) span.textContent = label;
    if (button) {
      button.title = toolTabLabel(tab, true);
      button.setAttribute('aria-label', button.title);
    }
    const option = [...$('tool-group-select').options].find(item => item.value === tab.id);
    if (option) option.textContent = toolTabLabel(tab, true);
  }
}
function rerenderToolGroup() {
  const panel = activeToolPanel();
  if (panel) renderToolGroupPanel(panel);
  refreshToolTabLabels();
}
function restoreToolReference() {
  const scope = toolView.sessionScope ? 'session' : 'mode';
  if (toolSelectionKind(scope, toolView.modeId) !== 'custom') return null;
  return toolView.sessionScope
    ? modeToolPolicy(toolView.modeId)
    : normalizeToolPolicy(state.modeToolPolicies?.[toolView.modeId] ?? {}, toolView.modeId);
}
function applyToolBatch(op, tab) {
  const modeId = toolView.modeId;
  if (op === 'all-on') {
    for (const name of tab.tools) setToolEnabled(toolDraft.policy, name, true);
  } else if (op === 'all-off') {
    for (const name of tab.tools) setToolEnabled(toolDraft.policy, name, false);
  } else if (op === 'only') {
    for (const tool of toolCatalog(modeId)) setToolEnabled(toolDraft.policy, tool.name, false);
    for (const name of tab.tools) setToolEnabled(toolDraft.policy, name, true);
  } else if (op === 'restore') {
    const reference = restoreToolReference();
    if (!reference) return;
    for (const name of tab.tools) setToolEnabled(toolDraft.policy, name, reference[name] !== false);
  } else return;
  markToolDirty();
  rerenderToolGroup();
}

function assignableToolModes() {
  const modes = (state.agentModes ?? []).filter(mode => !mode.broken && toolCatalog(mode.id).length > 0);
  const known = new Set(modes.map(mode => mode.id));
  for (const modeId of Object.keys(state.toolCatalogs ?? {})) {
    if (!known.has(modeId) && toolCatalog(modeId).length > 0) modes.push({ id: modeId, name: modeId });
  }
  return modes;
}
function renderGroupPage() {
  $('tool-groups-page').hidden = !groupPageOpen;
  $('tool-tab-area').hidden = groupPageOpen;
  $('manage-groups').setAttribute('aria-expanded', String(groupPageOpen));
  $('manage-groups').textContent = groupPageOpen ? '隐藏分组管理' : '管理分组';
  if (!groupPageOpen) return;
  const list = $('group-list');
  list.replaceChildren();
  const modes = assignableToolModes();
  const ordered = sortToolGroups(groupDraft);
  if (!ordered.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '还没有自定义分组。点击“＋ 新增分组”，再用复选框把工具分配到分组。';
    list.append(empty);
  }
  for (const [index, group] of ordered.entries()) list.append(groupEditor(group, index, ordered.length, modes));
}
function groupMemberCountText(group, modeId) {
  const members = group.members ?? [];
  if (!modeId) return `本组共 ${members.length} 个成员（暂无可配置模式）`;
  const known = new Set(toolCatalog(modeId).map(tool => tool.name));
  const local = members.filter(member => member.modeId === modeId && known.has(member.toolName)).length;
  const name = (state.agentModes ?? []).find(mode => mode.id === modeId)?.name ?? modeId;
  return `本组共 ${members.length} 个成员（${name} 中 ${local} 个）`;
}
function groupEditor(group, index, count, modes) {
  const box = document.createElement('div');
  box.className = 'group-editor';
  box.dataset.group = group.id;
  const head = document.createElement('div');
  head.className = 'row';
  const nameLabel = document.createElement('label');
  nameLabel.className = 'grow';
  nameLabel.textContent = '分组名称';
  const nameInput = document.createElement('input');
  nameInput.value = group.name ?? '';
  nameInput.oninput = () => {
    group.name = nameInput.value;
    markGroupsDirty();
    renderToolTabs();
  };
  nameLabel.append(nameInput);
  const orderLabel = document.createElement('label');
  orderLabel.textContent = '顺序';
  const orderInput = document.createElement('input');
  orderInput.type = 'number';
  orderInput.min = '0';
  orderInput.value = String(Number(group.order) || 0);
  orderInput.onchange = () => {
    group.order = Math.max(0, Math.round(Number(orderInput.value) || 0));
    markGroupsDirty();
    renderGroupPage();
    renderToolTabs();
  };
  orderLabel.append(orderInput);
  const up = toolButton('↑ 上移', () => moveToolGroup(group.id, -1));
  up.disabled = index === 0;
  const down = toolButton('↓ 下移', () => moveToolGroup(group.id, 1));
  down.disabled = index === count - 1;
  const remove = toolButton('删除', () => {
    if (!confirm(`删除分组“${group.name || '未命名分组'}”？只删除成员关系，不改变工具开关。`)) return;
    groupDraft = groupDraft.filter(item => item.id !== group.id);
    groupEditorModes.delete(group.id);
    markGroupsDirty();
    renderGroupPage();
    renderToolTabs();
  });
  remove.className = 'danger';
  head.append(nameLabel, orderLabel, up, down, remove);
  const descLabel = document.createElement('label');
  descLabel.className = 'grow';
  descLabel.textContent = '分组描述（可选）';
  const descInput = document.createElement('input');
  descInput.value = group.description ?? '';
  descInput.oninput = () => {
    group.description = descInput.value;
    markGroupsDirty();
  };
  descLabel.append(descInput);
  const members = document.createElement('div');
  members.className = 'group-members';
  const modeRow = document.createElement('div');
  modeRow.className = 'row';
  const modeLabel = document.createElement('label');
  modeLabel.textContent = '分配工具的模式';
  const modeSelect = document.createElement('select');
  modeSelect.className = 'group-member-mode';
  modeSelect.replaceChildren(...modes.map(mode => new Option(mode.name, mode.id)));
  const candidates = modes.map(mode => mode.id);
  const preferred = groupEditorModes.get(group.id);
  const chosen = candidates.includes(preferred) ? preferred : candidates.includes(toolView.modeId) ? toolView.modeId : candidates[0] ?? '';
  modeSelect.value = chosen;
  groupEditorModes.set(group.id, chosen);
  modeSelect.onchange = () => {
    groupEditorModes.set(group.id, modeSelect.value);
    renderGroupPage();
  };
  modeLabel.append(modeSelect);
  const counts = document.createElement('span');
  counts.className = 'muted';
  counts.dataset.role = 'member-count';
  counts.textContent = groupMemberCountText(group, chosen);
  modeRow.append(modeLabel, counts);
  const grid = document.createElement('div');
  grid.className = 'check-list tools';
  if (!chosen) {
    const none = document.createElement('p');
    none.className = 'muted';
    none.textContent = '暂无可分配的工具目录；打开对应模式的会话后即可配置。';
    grid.append(none);
  }
  for (const tool of toolCatalog(chosen)) {
    const label = document.createElement('label');
    label.className = 'check-entry';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.mode = chosen;
    input.dataset.tool = tool.name;
    input.checked = (group.members ?? []).some(member => member.modeId === chosen && member.toolName === tool.name);
    input.onchange = () => {
      group.members = (group.members ?? []).filter(member => !(member.modeId === chosen && member.toolName === tool.name));
      if (input.checked) {
        for (const other of groupDraft) {
          if (other.id === group.id) continue;
          other.members = (other.members ?? []).filter(member => !(member.modeId === chosen && member.toolName === tool.name));
        }
        group.members.push({ modeId: chosen, toolName: tool.name });
      }
      markGroupsDirty();
      syncGroupMembership(chosen, tool.name);
      renderToolTabs();
    };
    const text = document.createElement('span');
    text.textContent = tool.name;
    const small = document.createElement('small');
    small.textContent = tool.description || '无描述';
    text.append(small);
    label.append(input, text);
    grid.append(label);
  }
  members.append(modeRow, grid);
  box.append(head, descLabel, members);
  return box;
}
function syncGroupMembership(modeId, toolName) {
  for (const box of $('group-list').querySelectorAll('.group-editor')) {
    const group = groupDraft.find(item => item.id === box.dataset.group);
    if (!group) continue;
    const select = box.querySelector('.group-member-mode');
    const counts = box.querySelector('[data-role="member-count"]');
    if (counts) counts.textContent = groupMemberCountText(group, select ? select.value : '');
    if (!select || select.value !== modeId) continue;
    const input = box.querySelector(`input[data-mode="${CSS.escape(modeId)}"][data-tool="${CSS.escape(toolName)}"]`);
    if (input) input.checked = (group.members ?? []).some(member => member.modeId === modeId && member.toolName === toolName);
  }
}
function moveToolGroup(id, delta) {
  const ordered = sortToolGroups(groupDraft);
  const index = ordered.findIndex(group => group.id === id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= ordered.length) return;
  [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
  ordered.forEach((group, position) => { group.order = (position + 1) * 100; });
  markGroupsDirty();
  renderGroupPage();
  renderToolTabs();
}

function renderPackageTools(record) {
  const tools = record?.sharePackage?.tools;
  const box = $('package-tools');
  const button = $('import-package-tools');
  const note = $('package-tools-note');
  const preview = $('package-tools-preview');
  packageToolsRecordId = '';
  if (!tools || !selectedId) {
    box.hidden = true;
    note.textContent = '';
    preview.replaceChildren();
    button.hidden = true;
    return;
  }
  box.hidden = false;
  button.hidden = false;
  const groups = Array.isArray(tools.groups) ? tools.groups.length : 0;
  const presets = Array.isArray(tools.presets) ? tools.presets.length : 0;
  const supported = Number(tools.version) === 1;
  button.disabled = !supported;
  note.textContent = `包内工具配置：${groups} 个分组 · ${presets} 个工具预设 · tools.version=${tools.version ?? '未标注'}` +
    (supported ? '。导入不会自动应用，需显式点击。' : '（版本未知，禁止应用；仍会随分享文件原样保留）');
  preview.replaceChildren();
  if (!supported) return;
  const recordId = selectedId;
  packageToolsRecordId = recordId;
  preview.textContent = '正在预览导入内容…';
  api({ action: 'import-package-tools', id: recordId, dryRun: true }).then(result => {
    if (packageToolsRecordId !== recordId) return;
    renderPackageToolsPreview(result, '预览导入');
  }).catch(error => {
    if (packageToolsRecordId !== recordId) return;
    preview.textContent = `预览失败：${error.message}`;
  });
}
function renderPackageToolsPreview(result, title) {
  const box = $('package-tools-preview');
  box.replaceChildren();
  const stats = result.stats ?? {};
  const line = document.createElement('p');
  line.className = 'muted';
  line.textContent = `${title}：分组 新增 ${stats.groups?.added ?? 0} / 复用 ${stats.groups?.reused ?? 0} / 重映射 ${stats.groups?.remapped ?? 0}` +
    `；工具预设 新增 ${stats.presets?.added ?? 0} / 复用 ${stats.presets?.reused ?? 0} / 重映射 ${stats.presets?.remapped ?? 0}` +
    `；引用匹配 ${stats.matched ?? 0}、未匹配 ${stats.unmatched ?? 0}`;
  box.append(line);
  const warnings = result.warnings ?? [];
  if (warnings.length) {
    const warning = document.createElement('p');
    warning.className = 'muted';
    warning.textContent = `未匹配警告：${warnings.join('；')}`;
    box.append(warning);
  }
}

function setPromptNarrowPane(pane) {
  promptNarrowPane = pane === 'editor' ? 'editor' : 'list';
  const workspace = $('prompt-workspace');
  if (workspace?.dataset) workspace.dataset.narrowPane = promptNarrowPane;
  $('prompt-view-list')?.setAttribute?.('aria-selected', String(promptNarrowPane === 'list'));
  $('prompt-view-editor')?.setAttribute?.('aria-selected', String(promptNarrowPane === 'editor'));
  $('prompt-view-list')?.classList?.toggle?.('active', promptNarrowPane === 'list');
  $('prompt-view-editor')?.classList?.toggle?.('active', promptNarrowPane === 'editor');
}
function promptNavInfo() {
  const listed = new Set(order().map(item => item.identifier));
  const usedIds = [
    DSH_SYSTEM_PROMPT_TEMPLATE_ID,
    ...order().map(item => item.identifier).filter(id => preset.prompts.some(prompt => prompt.identifier === id)),
  ];
  const unusedIds = [...preset.prompts, ...(pluginTemplatePanel?.unusedMarkers(preset) ?? [])]
    .filter(prompt => prompt.identifier !== DSH_SYSTEM_PROMPT_TEMPLATE_ID && !listed.has(prompt.identifier))
    .map(prompt => prompt.identifier);
  const usedIndex = usedIds.indexOf(selectedPrompt);
  if (usedIndex >= 0) return { label: '顺序表', ids: usedIds, index: usedIndex };
  const unusedIndex = unusedIds.indexOf(selectedPrompt);
  if (unusedIndex >= 0) return { label: '闲置条目', ids: unusedIds, index: unusedIndex };
  return { label: '', ids: [], index: -1 };
}
function renderEditorNav() {
  const prompt = current();
  const mobileCurrent = $('prompt-mobile-current');
  if (mobileCurrent) mobileCurrent.textContent = prompt ? (prompt.name ?? prompt.identifier) : '未选择';
  const info = promptNavInfo();
  const pos = $('prompt-nav-pos');
  if (pos) pos.textContent = info.index >= 0 ? `${info.label} ${info.index + 1} / ${info.ids.length}` : '';
  const prevBtn = $('prompt-prev'), nextBtn = $('prompt-next');
  if (prevBtn) prevBtn.disabled = info.index <= 0;
  if (nextBtn) nextBtn.disabled = info.index < 0 || info.index >= info.ids.length - 1;
  const fixed = isDshSystemPromptTemplate(prompt);
  const item = prompt ? order().find(entry => entry.identifier === prompt.identifier) : null;
  const used = fixed || !!item;
  const orderIndex = !fixed && item ? order().findIndex(entry => entry.identifier === prompt.identifier) : -1;
  if ($('up')) $('up').disabled = fixed || !used || orderIndex <= 0;
  if ($('down')) $('down').disabled = fixed || !used || orderIndex < 0 || orderIndex >= order().length - 1;
}
function stepSelectedPrompt(delta) {
  const info = promptNavInfo();
  const targetIndex = info.index + delta;
  if (info.index < 0 || targetIndex < 0 || targetIndex >= info.ids.length) return;
  selectedPrompt = info.ids[targetIndex];
  renderList();
  renderEditor();
  const active = $('used-prompts')?.querySelector?.('.item.active')
    ?? $('unused-prompts')?.querySelector?.('.item.active');
  active?.scrollIntoView?.({ block: 'nearest' });
}
function matchesPromptFilter(prompt, item, used, term) {
  if (!`${prompt.name ?? ''} ${prompt.identifier} ${prompt.content ?? ''}`.toLowerCase().includes(term)) return false;
  if (promptListFilter === 'enabled') return used && !!item?.enabled;
  if (promptListFilter === 'disabled') return used && !item?.enabled;
  if (promptListFilter === 'depth') return Number(prompt.injection_position) === 1;
  return true;
}
function renderList() {
  bindPromptOrderDrag();
  const term = String($('search')?.value ?? '').toLowerCase();
  const listed = new Set(order().map(item => item.identifier));
  const used = [{
    item: { identifier: DSH_SYSTEM_PROMPT_TEMPLATE_ID, enabled: preset.dsh_system_prompt_enabled !== false },
    prompt: dshSystemPromptTemplate(),
  }, ...order().map(item => ({
    item,
    prompt: preset.prompts.find(prompt => prompt.identifier === item.identifier),
  })).filter(entry => entry.prompt)];
  const unused = [...preset.prompts, ...(pluginTemplatePanel?.unusedMarkers(preset) ?? [])]
    .filter(prompt => prompt.identifier !== DSH_SYSTEM_PROMPT_TEMPLATE_ID && !listed.has(prompt.identifier))
    .map(prompt => ({ prompt }));
  const usedList = $('used-prompts'), unusedList = $('unused-prompts');
  const prevUsedScroll = usedList && typeof usedList.scrollTop === 'number' ? usedList.scrollTop : null;
  const prevUnusedScroll = unusedList && typeof unusedList.scrollTop === 'number' ? unusedList.scrollTop : null;
  const usedEnabled = used.filter(entry => entry.item.enabled).length;
  const isFiltered = promptListFilter !== 'all' || term.length > 0;
  let shownUsed = 0, shownUnused = 0;
  usedList.replaceChildren();
  unusedList.replaceChildren();
  for (const entry of used) {
    if (matchesPromptFilter(entry.prompt, entry.item, true, term)) {
      renderPromptItem(entry.prompt, entry.item, true, usedList);
      shownUsed++;
    }
  }
  for (const entry of unused) {
    if (matchesPromptFilter(entry.prompt, null, false, term)) {
      renderPromptItem(entry.prompt, null, false, unusedList);
      shownUnused++;
    }
  }
  $('used-count').textContent = isFiltered ? `${shownUsed} 匹配 · ${usedEnabled}/${used.length} 启用` : `${usedEnabled}/${used.length} 启用`;
  $('unused-count').textContent = isFiltered ? `${shownUnused}/${unused.length} 项` : `${unused.length} 项`;
  if ($('prompt-mobile-count')) $('prompt-mobile-count').textContent = `(${usedEnabled}/${used.length})`;
  if (isFiltered && !shownUsed) {
    const empty = document.createElement('p');
    empty.className = 'prompt-list-empty';
    empty.textContent = '顺序表中没有匹配条目。';
    usedList.append(empty);
  }
  if (isFiltered && !shownUnused) {
    const empty = document.createElement('p');
    empty.className = 'prompt-list-empty';
    empty.textContent = '闲置条目中没有匹配项。';
    unusedList.append(empty);
  }
  if (prevUsedScroll !== null) usedList.scrollTop = prevUsedScroll;
  if (prevUnusedScroll !== null) unusedList.scrollTop = prevUnusedScroll;
  renderEditorNav();
}
function moveOrderEntry(identifier, delta) {
  const items = order();
  if (promptOrderDrag?.movePromptOrderByDelta) {
    if (!promptOrderDrag.movePromptOrderByDelta(items, identifier, delta)) return;
  } else {
    const index = items.findIndex(entry => entry.identifier === identifier);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target], items[index]];
  }
  markDirty();
  renderList();
  renderEditorNav();
}
function promptRoleBadge(prompt, fixed) {
  if (fixed) return ['DSH', 'dsh'];
  if (prompt.marker) return ['标记', 'marker'];
  const role = prompt.role === 'model' ? 'assistant' : prompt.role ?? 'system';
  if (role === 'tool') return ['TOOL', 'tool'];
  return [role === 'user' ? 'USR' : role === 'assistant' ? 'AST' : 'SYS', role];
}
function renderPromptItem(prompt, item, used, parent) {
  const div = document.createElement('div');
  const fixed = isDshSystemPromptTemplate(prompt);
  div.className = `item ${used ? item.enabled ? '' : 'off' : 'unused'} ${selectedPrompt === prompt.identifier ? 'active' : ''}`;
  if (div.dataset) {
    div.dataset.promptId = prompt.identifier;
    if (fixed) div.dataset.fixed = '1';
    else if (used) div.dataset.movable = '1';
  }
  if (fixed) {
    const pin = document.createElement('span');
    pin.className = 'item-pin';
    pin.title = '固定置顶，不参与拖动排序';
    pin.setAttribute('aria-hidden', 'true');
    div.append(pin);
  } else if (used) {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'item-drag-handle';
    handle.textContent = '⠿';
    handle.title = '拖动排序（键盘方向键上/下移动，Home/End 到首尾）';
    handle.setAttribute('aria-label', `拖动排序 ${prompt.name ?? prompt.identifier}`);
    div.append(handle);
  }
  if (used) {
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = item.enabled;
    toggle.setAttribute('aria-label', `启用 ${prompt.name ?? prompt.identifier}`);
    toggle.onchange = () => {
      setEnabled(prompt.identifier, toggle.checked);
      renderList();
      renderEditor();
    };
    div.append(toggle);
  }
  const button = document.createElement('button');
  button.className = 'entry';
  button.type = 'button';
  button.dataset.promptId = prompt.identifier;
  const nameSpan = document.createElement('span');
  nameSpan.className = 'entry-name';
  nameSpan.textContent = prompt.name ?? prompt.identifier;
  nameSpan.title = prompt.name ?? prompt.identifier;
  button.append(nameSpan);
  if (!fixed && Number(prompt.injection_position) === 1) {
    const depthBadge = document.createElement('span');
    depthBadge.className = 'entry-meta is-depth';
    depthBadge.textContent = `@D${prompt.injection_depth ?? 4}`;
    depthBadge.title = `按深度 ${prompt.injection_depth ?? 4} 插入`;
    button.append(depthBadge);
  }
  const files = !fixed ? contextFileList(prompt) : [];
  if (files.length) {
    const fileBadge = document.createElement('span');
    fileBadge.className = 'entry-meta is-files';
    fileBadge.textContent = `📎${files.length}`;
    fileBadge.title = `包含 ${files.length} 个上下文文件`;
    button.append(fileBadge);
  }
  const [badgeLabel, badgeRole] = promptRoleBadge(prompt, fixed);
  const badge = document.createElement('span');
  badge.className = `entry-badge role-${badgeRole}`;
  badge.textContent = badgeLabel;
  button.append(badge);
  button.disabled = !fixed && !preset.prompts.some(entry => entry.identifier === prompt.identifier);
  button.onclick = () => {
    selectedPrompt = prompt.identifier;
    setPromptNarrowPane('editor');
    renderList();
    renderEditor();
  };
  div.append(button);
  if (used && !fixed) {
    const items = order();
    const orderIndex = items.findIndex(entry => entry.identifier === prompt.identifier);
    const reorder = document.createElement('span');
    reorder.className = 'item-reorder';
    for (const [symbol, label, delta, disabled] of [
      ['↑', '上移', -1, orderIndex <= 0],
      ['↓', '下移', 1, orderIndex < 0 || orderIndex >= items.length - 1],
    ]) {
      const move = document.createElement('button');
      move.type = 'button';
      move.className = 'item-move';
      move.textContent = symbol;
      move.title = `${label} ${prompt.name ?? prompt.identifier}`;
      move.setAttribute('aria-label', move.title);
      move.disabled = disabled;
      move.onclick = () => moveOrderEntry(prompt.identifier, delta);
      reorder.append(move);
    }
    div.append(reorder);
  }
  const membership = document.createElement('button');
  membership.className = 'membership';
  membership.type = 'button';
  membership.textContent = used ? '移出' : '加入';
  membership.disabled = fixed || (used && prompt.identifier === 'chatHistory');
  membership.setAttribute('aria-label', `${used ? '移出顺序表' : '加入顺序表'} ${prompt.name ?? prompt.identifier}`);
  membership.onclick = () => {
    used ? removeFromOrder(prompt.identifier) : addToOrder(prompt.identifier);
    selectedPrompt = prompt.identifier;
    renderList();
    renderEditor();
  };
  div.append(membership);
  parent.append(div);
}
function setEnabled(id, enabled) {
  if (isDshSystemPromptTemplate(id)) {
    preset.dsh_system_prompt_enabled = enabled;
    markDirty();
    return;
  }
  const item = order().find(entry => entry.identifier === id);
  if (!item) return;
  item.enabled = enabled;
  markDirty();
}
function addToOrder(id) {
  if (order().some(item => item.identifier === id)) return;
  if (!preset.prompts.some(prompt => prompt.identifier === id)) {
    const marker = pluginTemplatePanel?.unusedMarkers(preset).find(prompt => prompt.identifier === id);
    if (!marker) return;
    preset.prompts.push(structuredClone(marker));
  }
  const marker = order().findIndex(item => item.identifier === 'chatHistory');
  order().splice(marker < 0 ? order().length : marker, 0, { identifier: id, enabled: true });
  markDirty();
}
function removeFromOrder(id) {
  if (id === 'chatHistory' || isDshSystemPromptTemplate(id)) return;
  const index = order().findIndex(item => item.identifier === id);
  if (index >= 0) {
    order().splice(index, 1);
    markDirty();
  }
}
function updateContentCounter(text = $('content').value) {
  const counter = $('content-counter');
  if (!counter) return;
  const value = String(text ?? '');
  const lines = value ? value.split('\n').length : 0;
  counter.textContent = `${value.length.toLocaleString('en-US')} 字符 · ${lines.toLocaleString('en-US')} 行`;
}
function syncPositionFields(fixed, dynamicPrefill) {
  const byDepth = String($('position').value) === '1';
  const disabled = fixed || dynamicPrefill || !byDepth;
  $('depth').disabled = disabled;
  $('priority').disabled = disabled;
  $('depth-fields')?.classList?.toggle?.('is-inactive', disabled);
}
/**
 * Thinking that precedes this entry's message. It reaches the wire as DeepSeek's
 * `reasoning_content`, so only the roles that can carry it expose the field.
 */
const REASONING_ROLES = ['assistant', 'model', 'tool'];

function renderReasoningField(prompt) {
  const field = $('reasoning-field');
  if (!field) return;
  const allowed = REASONING_ROLES.includes(prompt?.role ?? '');
  field.hidden = !allowed;
  if (!allowed) return;
  $('reasoning').value = prompt.reasoning ?? '';
  $('reasoning-counter').textContent = $('reasoning').value.length + ' 字符';
}

/**
 * A tool entry fabricates one call and answers it. The id is never typed by the user: the compiler
 * mints it and `tool_call_id: 'self'` pairs the entry's text with it.
 */
/**
 * A tool entry fabricates one assistant turn carrying N calls, each answering with its own text.
 * The id is never typed by the user: the compiler mints it and tool_call_id self pairs it.
 */
function renderToolCallField(prompt) {
  const field = $('tool-call-field');
  if (!field) return;
  const isTool = prompt?.role === 'tool';
  field.hidden = !isTool;
  renderReasoningField(prompt);
  if (!isTool) return;
  $('call-text').value = prompt.call_text ?? '';
  $('tool-call-fallback').value = prompt.content ?? '';
  renderToolCallRows(prompt);
}
function renderToolCallRows(prompt) {
  const list = $('tool-call-list');
  if (!list) return;
  list.replaceChildren();
  const calls = Array.isArray(prompt.tool_calls) ? prompt.tool_calls : [];
  const results = Array.isArray(prompt.tool_results) ? prompt.tool_results : [];
  calls.forEach((call, index) => {
    const row = document.createElement('div');
    row.className = 'tool-call-row';
    const name = document.createElement('input');
    name.value = typeof call?.name === 'string' ? call.name : '';
    name.placeholder = '工具名，例如 get_weather';
    name.spellcheck = false;
    const args = document.createElement('textarea');
    args.rows = 2;
    args.spellcheck = false;
    args.placeholder = '参数 JSON';
    const raw = call?.arguments;
    args.value = raw === undefined ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw);
    const result = document.createElement('textarea');
    result.rows = 2;
    result.spellcheck = false;
    result.placeholder = '该调用的结果正文（留空则用后备结果）';
    result.value = typeof results[index] === 'string' ? results[index] : '';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'danger';
    remove.textContent = '删除';
    const sync = () => {
      const live = current();
      if (!live || live.role !== 'tool') return;
      writeToolCalls(live);
      markDirty();
    };
    name.oninput = sync;
    args.oninput = sync;
    result.oninput = sync;
    remove.onclick = () => {
      const live = current();
      if (!live) return;
      const nextCalls = (live.tool_calls ?? []).filter((_, at) => at !== index);
      const nextResults = (live.tool_results ?? []).filter((_, at) => at !== index);
      live.tool_calls = nextCalls;
      if (nextResults.length) live.tool_results = nextResults; else delete live.tool_results;
      markDirty();
      renderToolCallRows(live);
    };
    row.append(name, args, result, remove);
    list.append(row);
  });
}
/** Read the editor rows back into the entry; empty tool names are dropped, not kept as blanks. */
function writeToolCalls(prompt) {
  if (prompt.role !== 'tool') { delete prompt.tool_calls; delete prompt.tool_results; delete prompt.tool_call_id; delete prompt.call_text; return; }
  const rows = [...document.querySelectorAll('#tool-call-list .tool-call-row')];
  const calls = [];
  const results = [];
  let anyResult = false;
  for (const [index, row] of Array.from(rows).entries()) {
    const fields = row.querySelectorAll('input, textarea');
    const toolName = fields[0].value.trim();
    if (!toolName) continue;
    const rawArgs = fields[1].value.trim();
    let parsed = '{}';
    if (rawArgs) { try { parsed = JSON.stringify(JSON.parse(rawArgs)); } catch { parsed = rawArgs; } }
    calls.push({ ...prompt.tool_calls?.[index], name: toolName, arguments: parsed });
    const text = fields[2].value;
    results.push(text);
    if (text.trim()) anyResult = true;
  }
  if (calls.length === 0) { delete prompt.tool_calls; delete prompt.tool_results; }
  else {
    prompt.tool_calls = calls;
    if (anyResult) prompt.tool_results = results; else delete prompt.tool_results;
  }
  prompt.tool_call_id = 'self';
  const callText = $('call-text').value;
  if (callText.trim()) prompt.call_text = callText; else delete prompt.call_text;
  // Clearing the fallback must clear the field, not silently keep the previous text.
  const fallback = $('tool-call-fallback').value;
  if (fallback.trim()) prompt.content = fallback;
  else delete prompt.content;
}
function renderEditor() {
  pluginTemplatePanel?.render();
  const prompt = current();
  $('editor').hidden = !prompt;
  $('empty').hidden = !!prompt;
  if (!prompt) { renderContextFileField(null); updateContentCounter(''); return; }
  const item = order().find(entry => entry.identifier === prompt.identifier);
  const fixed = isDshSystemPromptTemplate(prompt);
  const used = fixed || !!item;
  $('prompt-name').value = prompt.name ?? '';
  $('role').value = prompt.role ?? 'system';
  renderToolCallField(prompt);
  $('position').value = prompt.injection_position ?? 0;
  $('depth').value = prompt.injection_depth ?? 4;
  $('priority').value = prompt.injection_order ?? 100;
  const chatHistory = prompt.identifier === 'chatHistory';
  const dynamicPrefill = isDynamicPrefill(prompt.identifier);
  const templateRef = globalThis.PresetPluginTemplates?.bindings(preset)?.[prompt.identifier];
  $('content').value = chatHistory ? '此内容从当前聊天记录读取' : templateRef?.target === 'marker' && !dynamicPrefill ? templateRef.contentSnapshot ?? '' : prompt.content ?? '';
  for (const id of ['prompt-name', 'role', 'position', 'depth', 'priority']) $(id).disabled = fixed || (dynamicPrefill && id !== 'prompt-name');
  syncPositionFields(fixed, dynamicPrefill);
  $('content').disabled = fixed ? !state.dshSystemTemplate?.available || !dshSectionEditor : !dynamicPrefill && (!!prompt.marker || isLinkedTemplate(prompt.identifier));
  const wholeDshTemplate = Object.hasOwn(preset.dsh_system_prompt_templates ?? {}, state.sessionMode ?? '');
  if ($('content-field')) $('content-field').hidden = fixed && !wholeDshTemplate && !!dshSectionEditor;
  updateContentCounter($('content').value);
  renderContextFileField(prompt);
  $('dsh-template-controls').hidden = !fixed;
  if (fixed) {
    dshTemplateEditMode = state.sessionMode ?? ''; renderDshTemplateMacros();
    if (dshSectionEditor) dshSectionEditor({ preset, info: state.dshSystemTemplate, mode: dshTemplateEditMode, changed: markDirty, refresh: renderEditor });
    else if ($('dsh-template-sections')) $('dsh-template-sections').textContent = '分段编辑器未能加载，请重启 DSH 后刷新页面。';
  }
  $('role').disabled = fixed || dynamicPrefill || isLinkedTemplate(prompt.identifier);
  $('prompt-enabled').checked = fixed ? preset.dsh_system_prompt_enabled !== false : item?.enabled ?? false;
  $('prompt-enabled').disabled = !used;
  renderEditorNav();
  if ($('prompt-duplicate')) $('prompt-duplicate').disabled = fixed || !!prompt.marker || chatHistory || isLinkedTemplate(prompt.identifier);
  if ($('prompt-delete')) $('prompt-delete').disabled = fixed || !!prompt.marker || chatHistory;
  $('marker-note').textContent = fixed ?
    `DSH 模式：${(state.agentModes ?? []).find(m => m.id === state.sessionMode)?.name ?? state.sessionMode ?? '默认'} · 动态宏在每次发送和预览时更新。${state.presetMode ? '专用预设模式不注入 DSH 提示词。' : ''}${state.dshSystemTemplate?.available ? '' : '当前无法读取模式模板。'}` : dynamicPrefill ? '静态回退前缀。外部模板可在插件模板区配置。' : prompt.marker ?
    (templateRef?.target === 'marker' ? `标记 ${prompt.identifier}：正文由插件模板提供；可在插件模板区恢复原标记。` : `标记 ${prompt.identifier}：chatHistory 展开真实会话；其他标记在下方 JSON 中填写。`) :
    `${prompt.identifier}${used ? '' : ' · 当前为闲置条目，加入顺序表后才会参与注入'}${isLinkedTemplate(prompt.identifier) ? ' · 插件关联正文只读；请在插件模板区更新版本或转为本地副本' : ''}`;
}

/* ---------- 上下文文件：粘贴 / 拖拽 / 选择文件 ---------- */

// 与宿主 src/lib/context-files.mts 使用同一份白名单与上限；编辑器只做编辑期拦截，
// 导入与请求侧仍是硬保证。
const CONTEXT_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const CONTEXT_FILE_MEDIA_TYPES = ['application/pdf', 'text/plain', 'application/json'];
const CONTEXT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const CONTEXT_MEDIA_TYPE_BY_EXTENSION = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf', txt: 'text/plain', json: 'application/json',
};
// 读取文件是异步的：切换条目或换文件后，晚到的结果不能再写进当前草稿。
let contextFileToken = 0;

// 与宿主 MAX_CONTEXT_FILES 一致；编辑器提前拦，导入与请求侧仍是硬保证。
const CONTEXT_FILE_MAX_ITEMS = 24;
// 宿主所有 API 请求体上限 32 MiB（src/index.mts readJson）。预算按 base64 编码后的字符数计：
// 24 MiB 编码后的附件给 JSON 结构与其它字段留出 >=8 MiB 余量。
const CONTEXT_TOTAL_BYTES_LIMIT = 24 * 1024 * 1024;
// 单张图片的像素上限：解码后的位图远大于文件字节，防止压缩炸弹拖垮标签页。
const CONTEXT_IMAGE_MAX_PIXELS = 40000000;

/** 读路径：兼容旧的单数 contextFile，按一项处理；不修改草稿。 */
function contextFileList(prompt) {
  if (!prompt) return [];
  if (Array.isArray(prompt.contextFiles) && prompt.contextFiles.length) return prompt.contextFiles;
  return prompt.contextFile ? [prompt.contextFile] : [];
}
/** 写路径：先把旧的单数 contextFile 迁移成数组，保证只留一份数据。 */
function contextFileEditableList(prompt) {
  if (!Array.isArray(prompt.contextFiles)) prompt.contextFiles = contextFileList(prompt);
  delete prompt.contextFile;
  return prompt.contextFiles;
}
/** 载入预设时把旧字段原地迁移，保存路径因此只写 contextFiles。 */
function migrateContextFiles(value) {
  for (const prompt of value?.prompts ?? []) {
    if (!prompt || Array.isArray(prompt.contextFiles) || !prompt.contextFile) continue;
    prompt.contextFiles = [prompt.contextFile];
    delete prompt.contextFile;
  }
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MiB';
}
/**
 * Non-fatal pre-check: the request path rejects an image on a model that declares no image input,
 * so the editor says so up front. It never blocks the draft — the model can change later.
 */
function renderContextModelWarning() {
  const node = $('ctx-model-warning');
  if (!node) return;
  const support = state?.imageSupport;
  const blocked = support && support.supportsImages === false;
  node.hidden = !blocked;
  node.textContent = blocked
    ? '当前模型 ' + (support.model ?? '') + ' 未声明图片输入：发送带图的请求会被宿主拒绝（MODEL_DOES_NOT_SUPPORT_IMAGES），可切换模型或移除图片。'
    : '';
}

function contextFileHint(text = '', kind = '') {
  const hint = $('ctx-file-hint');
  if (!hint) return;
  hint.textContent = text;
  hint.className = 'ctx-hint' + (kind ? ' ' + kind : '');
}
function contextFileMediaType(file) {
  const declared = String(file?.type ?? '').trim().toLowerCase();
  const normalized = declared === 'image/jpg' ? 'image/jpeg' : declared;
  if (CONTEXT_IMAGE_MEDIA_TYPES.includes(normalized) || CONTEXT_FILE_MEDIA_TYPES.includes(normalized)) return normalized;
  // 部分系统从磁盘选文件时 MIME 为空，按扩展名兜底；浏览器明确给出不支持的类型时直接拒绝。
  if (declared) return '';
  const extension = String(file?.name ?? '').split('.').pop()?.toLowerCase() ?? '';
  return CONTEXT_MEDIA_TYPE_BY_EXTENSION[extension] ?? '';
}
function contextFileBase64(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const base64 = comma < 0 ? '' : dataUrl.slice(comma + 1);
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('读取文件失败：编码无效，未写入');
  return base64;
}
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取文件失败，未写入'));
    reader.readAsDataURL(file);
  });
}
function readImageSize(dataUrl) {
  return new Promise(resolve => {
    try {
      const image = new Image();
      image.onload = () => resolve({ width: image.naturalWidth || image.width || 0, height: image.naturalHeight || image.height || 0 });
      image.onerror = () => resolve(null);
      image.src = dataUrl;
    } catch { resolve(null); }
  });
}
// 字节数从 base64 长度反推，避免为了显示再解码一份 8 MiB 数据；分享包里的 asset 没有本地字节。
function contextFileByteLength(file) {
  if (typeof file?.data !== 'string' || !file.data) return null;
  const padding = file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((file.data.length * 3) / 4) - padding);
}
function contextFileMetaText(file) {
  const parts = [file.mediaType || '未知类型'];
  if (file.width && file.height) parts.push(file.width + '×' + file.height);
  const bytes = contextFileByteLength(file);
  if (bytes != null) parts.push(formatFileSize(bytes));
  else if (typeof file.asset === 'string') parts.push('字节随分享包提供');
  else if (typeof file.attachmentId === 'string') parts.push('已入库引用');
  return parts.join(' · ');
}
/** 单个条目已内联字节合计：预算只统计真正会进入保存请求的 data（base64 编码后的字符数）。 */
function contextFileBytesOf(prompt) {
  return contextFileList(prompt).reduce((sum, file) =>
    sum + (typeof file?.data === 'string' ? file.data.length : 0), 0);
}
/** 整份预设的上下文文件合计：宿主按 preset 总量校验，编辑器必须用同一口径。 */
function contextFileTotalBytes() {
  return (preset?.prompts ?? []).reduce((sum, prompt) => sum + contextFileBytesOf(prompt), 0);
}
function contextFileBudgetText(total) {
  return formatFileSize(total) + ' / ' + formatFileSize(CONTEXT_TOTAL_BYTES_LIMIT);
}
/** 像素超限的图片不渲染缩略图：位图体积按宽高平方增长，与文件字节无关。 */
function contextFileOversized(file) {
  return !!(file?.width && file?.height && file.width * file.height > CONTEXT_IMAGE_MAX_PIXELS);
}
function renderContextFileField(prompt) {
  const field = $('context-file-field'), preview = $('ctx-preview');
  if (!field || !preview) return;
  field.hidden = !prompt || isDshSystemPromptTemplate(prompt);
  if (field.hidden) { preview.replaceChildren(); return; }
  contextFileHint('');
  renderContextModelWarning();
  preview.replaceChildren();
  preview.hidden = false;
  const files = contextFileList(prompt);
  const count = $('ctx-file-count');
  if (count) count.textContent = files.length
    ? files.length + ' / ' + CONTEXT_FILE_MAX_ITEMS + ' 项 · ' + contextFileBudgetText(contextFileTotalBytes())
    : '';
  if (!files.length) {
    // 空态：拖拽区本身是入口，这里补一行明确的“未附加”状态。
    const empty = document.createElement('p');
    empty.id = 'ctx-empty';
    empty.className = 'muted';
    empty.textContent = '尚未附加上下文文件';
    preview.append(empty);
    return;
  }
  const list = document.createElement('div');
  list.id = 'ctx-file-list';
  list.className = 'ctx-list';
  files.forEach((file, index) => list.append(contextFileCard(file, index)));
  preview.append(list);
}
// 每一项独立一张卡片；重名文件按数组顺序各自成项，不按 name 去重。
function contextFileCard(file, index) {
  const card = document.createElement('div');
  card.className = 'ctx-card';
  card.dataset.index = String(index);
  const media = document.createElement('div');
  media.className = 'ctx-card-media';
  // 像素超限的图片同样不渲染缩略图：避免为一张图解码 GB 级位图。
  if (file?.kind === 'image' && typeof file.data === 'string' && file.data && !contextFileOversized(file)) {
    const thumb = document.createElement('img');
    thumb.className = 'ctx-thumb';
    thumb.decoding = 'async';
    thumb.alt = file.name ? '上下文图片 ' + file.name : '上下文图片';
    thumb.src = 'data:' + (file.mediaType || 'image/png') + ';base64,' + file.data;
    media.append(thumb);
  } else {
    // 图片也可能只有 asset（字节随分享包提供）或像素超限，此时不伪造缩略图。
    const badge = document.createElement('span');
    badge.className = 'ctx-file-badge';
    badge.textContent = file?.kind === 'image' ? (contextFileOversized(file) ? '图片过大' : 'IMAGE') : 'FILE';
    media.append(badge);
  }
  const info = document.createElement('div');
  info.className = 'ctx-card-info';
  const name = document.createElement('strong');
  name.textContent = file?.name || (file?.kind === 'image' ? '未命名图片' : '未命名文件');
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = contextFileMetaText(file ?? {});
  info.append(name, meta);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.id = 'ctx-remove-' + index;
  remove.className = 'danger';
  remove.textContent = '移除';
  remove.setAttribute('aria-label', '移除上下文文件 ' + (file?.name || index + 1));
  remove.onclick = () => removeContextFileAt(index);
  card.append(media, info, remove);
  globalThis.enhanceContextAttachment?.(card);
  return card;
}
function removeContextFileAt(index) {
  const prompt = current();
  const files = contextFileList(prompt);
  if (!prompt || index < 0 || index >= files.length) return;
  const target = contextFileEditableList(prompt);
  target.splice(index, 1);
  // 清空时连数组一起删掉，避免预设里留下空字段。
  if (!target.length) delete prompt.contextFiles;
  markDirty();
  renderContextFileField(prompt);
  contextFileHint('已移除该项上下文文件');
}
async function attachContextFiles(files) {
  const incoming = Array.from(files ?? []).filter(Boolean);
  const prompt = current();
  if (!prompt) { contextFileHint('先选择一个提示词条目', 'error'); return; }
  if (isDshSystemPromptTemplate(prompt)) { contextFileHint('内置 DSH 系统提示词模板不支持上下文文件', 'error'); return; }
  if (!incoming.length) { contextFileHint('没有读取到文件，未写入', 'error'); return; }
  // 宿主只接受 user 消息里的图片：其它角色保存时会被拒绝，先在这里挡住并说明。
  if (prompt.role !== 'user') {
    contextFileHint('上下文文件只能加在 user 角色条目上（当前 ' + (prompt.role ?? 'system') + '），请先把角色改为 user', 'error');
    return;
  }
  // 捕获对象身份：切换条目或预设后晚到的结果必须整批丢弃（identifier 可能重名）。
  const source = prompt;
  const token = ++contextFileToken;
  const existing = contextFileList(prompt).length;
  let remaining = Math.max(0, CONTEXT_TOTAL_BYTES_LIMIT - contextFileTotalBytes());
  const accepted = [], skipped = [];
  for (const file of incoming) {
    const label = String(file.name ?? '').trim() || '未命名文件';
    const mediaType = contextFileMediaType(file);
    if (!mediaType) { skipped.push(label + '：不支持的类型'); continue; }
    if (!(file.size > 0)) { skipped.push(label + '：文件为空'); continue; }
    if (file.size > CONTEXT_FILE_MAX_BYTES) {
      skipped.push(label + '：超过 ' + formatFileSize(CONTEXT_FILE_MAX_BYTES) + ' 上限');
      continue;
    }
    if (existing + accepted.length >= CONTEXT_FILE_MAX_ITEMS) {
      skipped.push(label + '：超过 ' + CONTEXT_FILE_MAX_ITEMS + ' 项上限');
      continue;
    }
    if (file.size > remaining) {
      skipped.push(label + '：超过合计 ' + formatFileSize(CONTEXT_TOTAL_BYTES_LIMIT) + ' 预算（剩余 ' + formatFileSize(remaining) + '）');
      continue;
    }
    remaining -= file.size;
    accepted.push({ file, mediaType });
  }
  if (!accepted.length) { contextFileHint('没有可附加的文件：' + skipped.join('；'), 'error'); return; }
  contextFileHint(accepted.length > 1 ? '正在读取 ' + accepted.length + ' 个文件…' : '正在读取文件…');
  // 批量内逐个读取：一个失败只跳过它自己，其余照常落地。
  const results = await Promise.all(accepted.map(async ({ file, mediaType }) => {
    const label = String(file.name ?? '').trim() || '未命名文件';
    try {
      const base64 = contextFileBase64(await readFileAsDataUrl(file));
      const entry = { kind: CONTEXT_IMAGE_MEDIA_TYPES.includes(mediaType) ? 'image' : 'file', mediaType, data: base64 };
      const name = String(file.name ?? '').trim().slice(0, 200);
      if (name) entry.name = name;
      if (entry.kind === 'image') {
        const size = await readImageSize('data:' + mediaType + ';base64,' + base64);
        // 预览要能显示、宿主也要能归一化：解码失败说明字节并不是有效图片。
        if (!size) return { skipped: label + '：无法解码为有效图片' };
        if (size.width * size.height > CONTEXT_IMAGE_MAX_PIXELS) {
          return { skipped: label + '：' + size.width + '×' + size.height + ' 超过 ' + (CONTEXT_IMAGE_MAX_PIXELS / 1000000) + ' 万像素上限' };
        }
        // 宿主校验要求正整数且不超过 100000：不合法就不写，宁缺勿错。
        if (Number.isInteger(size.width) && Number.isInteger(size.height) &&
          size.width > 0 && size.height > 0 && size.width <= 100000 && size.height <= 100000) {
          entry.width = size.width;
          entry.height = size.height;
        }
      }
      return { entry };
    } catch (error) {
      return { skipped: label + '：' + (error?.message ?? '读取失败') };
    }
  }));
  // 期间切换了条目或预设、或开了新的一批：整批丢弃，绝不写进任何其它草稿。
  if (token !== contextFileToken || current() !== source) return;
  const live = source;
  const written = results.filter(result => result.entry).map(result => result.entry);
  const failed = results.filter(result => result.skipped).map(result => result.skipped);
  if (!written.length) { contextFileHint('读取失败，未写入：' + failed.join('；'), 'error'); return; }
  contextFileEditableList(live).push(...written);
  markDirty();
  renderContextFileField(live);
  const trouble = skipped.concat(failed);
  // A text-only model is a warning, not a refusal: the draft keeps the attachment.
  const imagesAdded = written.some(entry => entry.kind === 'image');
  const textOnly = imagesAdded && state?.imageSupport?.supportsImages === false;
  const note = textOnly && !trouble.length ? ' · 注意：当前模型不支持图片，发送时会被拒绝' : '';
  contextFileHint('已附加 ' + written.length + ' 项 · 合计 ' + contextFileBudgetText(contextFileTotalBytes())
    + (trouble.length ? ' · 跳过 ' + trouble.length + ' 项：' + trouble.join('；') : '') + note,
    trouble.length || textOnly ? 'warn' : 'ok');
}
function contextPasteFiles(event) {
  const clipboard = event.clipboardData ?? null;
  if (!clipboard) return [];
  const files = [];
  const items = clipboard.items;
  for (let index = 0; items && index < items.length; index++) {
    const item = items[index];
    if (item?.kind !== 'file') continue;
    const file = item.getAsFile?.();
    if (file) files.push(file);
  }
  if (files.length) return files;
  // 有些拖放/粘贴只填 files，不填 items。
  return Array.from(clipboard.files ?? []);
}
function onContextPaste(event) {
  const files = contextPasteFiles(event);
  if (!files.length) {
    // 纯文本粘贴保持原样（正文照常落进 textarea），只在拖拽区里补一句为什么没反应。
    if (event.currentTarget === $('ctx-paste-zone')) contextFileHint('只支持图片或文件；提示词正文请粘贴到上方输入框', 'error');
    return;
  }
  event.preventDefault();
  void attachContextFiles(files);
}

const contextDropZone = $('ctx-paste-zone');
const contextFileInput = $('ctx-file-input');
$('ctx-choose-file').onclick = () => contextFileInput.click();
contextFileInput.onchange = () => {
  const files = Array.from(contextFileInput.files ?? []);
  // 清空后同一个文件再次选择也能触发 change。
  contextFileInput.value = '';
  if (files.length) void attachContextFiles(files);
};
contextDropZone.addEventListener('paste', onContextPaste);
$('content').addEventListener('paste', onContextPaste);
contextDropZone.addEventListener('click', event => {
  if (event.target?.closest?.('button, input')) return;
  contextFileInput.click();
});
contextDropZone.addEventListener('keydown', event => {
  if (event.target !== contextDropZone || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  contextFileInput.click();
});
contextDropZone.addEventListener('dragover', event => {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  contextDropZone.classList.add('dragging');
});
contextDropZone.addEventListener('dragleave', event => {
  if (!contextDropZone.contains(event.relatedTarget)) contextDropZone.classList.remove('dragging');
});
contextDropZone.addEventListener('drop', event => {
  event.preventDefault();
  contextDropZone.classList.remove('dragging');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (!files.length) { contextFileHint('没有识别到文件，可以试试直接粘贴图片', 'error'); return; }
  void attachContextFiles(files);
});
// 拖偏到页面其他位置时浏览器会直接打开文件，丢掉整个未保存草稿：只拦文件拖放。
const isFileDrag = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
document.addEventListener('dragover', event => { if (isFileDrag(event)) event.preventDefault(); });
document.addEventListener('drop', event => { if (isFileDrag(event)) event.preventDefault(); });

$('reasoning').oninput = () => {
  const prompt = current();
  if (!prompt) return;
  const value = $('reasoning').value;
  if (value.trim()) prompt.reasoning = value;
  else delete prompt.reasoning;
  $('reasoning-counter').textContent = value.length + ' 字符';
  markDirty();
};
$('tool-call-add').onclick = () => {
  const prompt = current();
  if (!prompt || prompt.role !== 'tool') return;
  prompt.tool_calls = [...(prompt.tool_calls ?? []), { name: '', arguments: '{}' }];
  markDirty();
  renderToolCallRows(prompt);
};
for (const id of ['call-text', 'tool-call-fallback']) {
  $(id).oninput = () => {
    const prompt = current();
    if (!prompt || prompt.role !== 'tool') return;
    writeToolCalls(prompt);
    markDirty();
  };
}
for (const [id, key, numeric] of [
  ['prompt-name', 'name'], ['role', 'role'], ['position', 'injection_position', true],
  ['depth', 'injection_depth', true], ['priority', 'injection_order', true], ['content', 'content'],
]) {
  $(id).oninput = () => {
    if (!current()) return;
    if (isDshSystemPromptTemplate(selectedPrompt)) {
      if (key === 'content' && state.dshSystemTemplate?.available) {
        preset.dsh_system_prompt_templates ??= {};
        Object.defineProperty(preset.dsh_system_prompt_templates, dshTemplateEditMode, { value: $(id).value, writable: true, configurable: true, enumerable: true });
        markDirty();
        dshSectionEditor?.({ preset, info: state.dshSystemTemplate, mode: dshTemplateEditMode, changed: markDirty, refresh: renderEditor });
      }
      return;
    }
    if (isLinkedTemplate(selectedPrompt) && (key === 'role' || (key === 'content' && !isDynamicPrefill(selectedPrompt)))) return;
    current()[key] = numeric ? Number($(id).value) : $(id).value;
    if (id === 'position') syncPositionFields(false, isDynamicPrefill(selectedPrompt));
    if (id === 'content') updateContentCounter($(id).value);
    if (id === 'role') {
      // Switching into `tool` seeds the pairing fields; switching out drops them.
      const edited = current();
      if (edited.role === 'tool' && !Array.isArray(edited.tool_calls)) { edited.tool_calls = []; edited.tool_call_id = 'self'; }
      else if (edited.role !== 'tool') { delete edited.tool_calls; delete edited.tool_results; delete edited.tool_call_id; delete edited.call_text; }
      // The reasoning field is hidden for roles that cannot carry it, so a stale value would fail
      // validation on a field the user can no longer see. Drop it and say so.
      if (!REASONING_ROLES.includes(edited.role ?? '') && edited.reasoning !== undefined) {
        delete edited.reasoning;
        contextFileHint('已清除思考内容：' + (edited.role ?? 'system') + ' 角色不能承载 reasoning', 'warn');
      }
      renderToolCallField(edited);
    }
    markDirty();
    if (id === 'prompt-name' || id === 'role') renderList();
  };
}
function syncTokenPresetChips(value) {
  for (const button of document.querySelectorAll?.('#request-token-presets [data-token-preset]') ?? []) {
    const presetValue = Number(button.dataset?.tokenPreset);
    button.setAttribute?.('aria-pressed', String(presetValue === value));
  }
}
function renderRequestSettings() {
  const value = preset.dsh_request?.max_tokens ?? 0;
  $('request-max-tokens').value = String(value);
  $('request-max-tokens-range').value = String(value);
  $('request-max-tokens-range').style.setProperty('--token-progress', (value / 10000) + '%');
  $('request-stream').checked = preset.dsh_request?.stream !== false;
  syncTokenPresetChips(value);
}
function updateMaxTokens(id) {
  const number = Number($(id).value);
  if (!Number.isFinite(number)) return;
  const value = Math.max(0, Math.min(1000000, Math.round(number)));
  preset.dsh_request = { ...preset.dsh_request, max_tokens: value };
  $('request-max-tokens').value = String(value);
  $('request-max-tokens-range').value = String(value);
  $('request-max-tokens-range').style.setProperty('--token-progress', (value / 10000) + '%');
  syncTokenPresetChips(value);
  markDirty();
}
for (const id of ['request-max-tokens', 'request-max-tokens-range']) $(id).oninput = () => updateMaxTokens(id);
if ($('request-token-presets')) $('request-token-presets').onclick = event => {
  const button = event.target?.closest?.('[data-token-preset]');
  if (!button) return;
  $('request-max-tokens').value = button.dataset.tokenPreset;
  updateMaxTokens('request-max-tokens');
};
$('request-stream').onchange = () => {
  preset.dsh_request = { ...preset.dsh_request, stream: $('request-stream').checked };
  markDirty();
};
function renderDshTemplateMacros() {
  const box = $('dsh-template-macros'); box.replaceChildren();
  const info = state.dshSystemTemplate;
  const variables = document.createElement('p');
  variables.textContent = (info?.variables ?? []).map(name => '{{dsh::var::' + name + '}}').join(' · ');
  box.append(variables);
  for (const section of info?.sections ?? []) {
    const details = document.createElement('details'), summary = document.createElement('summary'), text = document.createElement('pre');
    const orderLabel = typeof section.order === 'number' && Number.isFinite(section.order) ? ' · order ' + section.order : '';
    summary.textContent = section.name + orderLabel + ' · ' + section.macro;
    text.textContent = section.text;
    const expand = document.createElement('button'); expand.type = 'button'; expand.textContent = '将此段落展开为可编辑正文';
    expand.hidden = !Object.hasOwn(preset.dsh_system_prompt_templates ?? {}, dshTemplateEditMode);
    expand.onclick = () => {
      const content = current()?.content ?? '';
      if (!content.includes(section.macro)) { status('当前模板未使用此段落宏'); return; }
      $('content').value = content.split(section.macro).join(section.template);
      $('content').oninput();
      status('已展开段落；变量宏继续动态更新');
    };
    details.append(summary, expand, text); box.append(details);
  }
}
$('dsh-template-reset').onclick = guard(async () => {
  const modeId = dshTemplateEditMode, generation = presetDraftGeneration;
  const info = await api({ action: 'dsh-system-template', sessionId, modeId });
  if (generation !== presetDraftGeneration) return;
  if (!info.available) throw new Error('当前无法读取 DSH 模式模板');
  if (state.sessionMode === modeId) state.dshSystemTemplate = info;
  if (preset.dsh_system_prompt_templates) delete preset.dsh_system_prompt_templates[modeId];
  if (preset.dsh_system_prompt_sections) delete preset.dsh_system_prompt_sections[modeId];
  markDirty(); renderEditor(); status('已恢复当前模式的默认系统提示词');
});
$('prompt-enabled').onchange = () => {
  setEnabled(selectedPrompt, $('prompt-enabled').checked);
  renderList();
};
$('order').onchange = () => {
  selectedPrompt = order()[0]?.identifier ?? '';
  renderList();
  renderEditor();
};
$('search').oninput = renderList;
$('name').oninput = markDirty;
$('user-prefix').oninput = () => {
  const value = $('user-prefix').value;
  if (value.trim()) preset.dsh_user_prefix = value;
  else delete preset.dsh_user_prefix;
  markDirty();
};
$('prefill').oninput = () => {
  preset.assistant_prefill = $('prefill').value;
  markDirty();
};
$('post-tool-prefix-mode').onchange = () => {
  syncPrefixToolControls();
  markPrefillSettingsDirty();
};
$('post-tool-prefix-text').oninput = markPrefillSettingsDirty;
$('deepseek-beta-prefix').onchange = markPrefillSettingsDirty;
$('force-prefill').onchange = markPrefillSettingsDirty;
$('prefix-to-reasoning').onchange = () => {
  preset.dsh_prefill_target = $('prefix-to-reasoning').checked ? 'reasoning' : 'content';
  markDirty();
};
// 选中即切换：走宿主自己的 provider/model 选择，立即生效。
// 不参与自动保存，也不触碰未保存的工具开关/分组草稿。
$('connection-side-left').onclick = () => {
  const { left } = connectionSwitchSides();
  if (left) void selectConnectionChoice(left.provider);
};
$('connection-side-right').onclick = () => {
  const { right } = connectionSwitchSides();
  if (right) void selectConnectionChoice(right.provider);
};
// 拨动滑块 = 切到另一侧；当前停在第三种连接上时，拨动先走向对话补全一侧。
$('connection-toggle').onclick = () => {
  const { left, right } = connectionSwitchSides();
  if (!left || !right) return;
  const side = $('connection-switch').dataset.side;
  void selectConnectionChoice(side === 'left' ? right.provider : left.provider);
};
$('deepseek-safety-check').onchange = guard(async () => {
  const level = $('deepseek-safety-check').value;
  safetyCheckSaving = true;
  renderSafetyCheck();
  try {
    const result = await configWrite({ action: 'set-deepseek-safety-check', level });
    acceptRevision(result);
    state.deepseekSafetyCheck = result.level;
    previewController?.abort();
    ++previewGeneration;
    requestPreview?.stale();
    status('DeepSeek 官方 API 安全审核已设为 ' + (result.level === 'omit' ? '不传' : result.level));
  } finally {
    safetyCheckSaving = false;
    renderSafetyCheck();
  }
});
if ($('strip-harness-headers')) {
  $('strip-harness-headers').onchange = guard(async () => {
    const enabled = $('strip-harness-headers').checked === true;
    stripHarnessHeadersSaving = true;
    renderStripHarnessHeaders();
    try {
      const result = await configWrite({ action: 'set-strip-harness-headers', enabled });
      acceptRevision(result);
      state.stripHarnessHeaders = result.enabled === true;
      status(state.stripHarnessHeaders
        ? '已开启移除内置适配器 DSH 请求头'
        : '已关闭移除内置适配器 DSH 请求头');
    } finally {
      stripHarnessHeadersSaving = false;
      renderStripHarnessHeaders();
    }
  });
}
$('prefix-tool-calls').onchange = () => {
  syncPrefixToolControls();
  markPrefillSettingsDirty();
};
$('prefix-output-extraction').onchange = () => {
  if ($('prefix-output-extraction').checked) insertOutputExtractionTemplate();
  markPrefillSettingsDirty();
};
$('prefix-nonofficial-remove-tools').onchange = markPrefillSettingsDirty;
function validateMarkersInput() {
  const field = $('markers');
  const errorBox = $('markers-error');
  if (!field || !errorBox) return true;
  try {
    const parsed = JSON.parse(field.value || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('角色标记内容必须是 JSON 对象');
    field.classList?.remove?.('is-invalid');
    errorBox.textContent = '';
    errorBox.hidden = true;
    return true;
  } catch (error) {
    field.classList?.add?.('is-invalid');
    errorBox.textContent = `JSON 格式错误：${error.message}`;
    errorBox.hidden = false;
    return false;
  }
}
for (const id of ['user', 'char', 'markers']) $(id).oninput = () => {
  if (id === 'markers') validateMarkersInput();
  markBindingDirty();
};
$('enabled').onchange = markBindingDirty;
function insertOutputExtractionTemplate() {
  const identifier = 'dsh-output-extraction-template';
  let prompt = preset.prompts.find(item => item.identifier === identifier);
  if (!prompt) {
    prompt = {
      identifier,
      name: '正文/工具调用提取格式（实验）',
      role: 'user',
      content: state.outputExtractionTemplate ?? '',
      injection_position: 0,
    };
    preset.prompts.push(prompt);
  }
  const items = order();
  const oldIndex = items.findIndex(item => item.identifier === identifier);
  if (oldIndex >= 0) items.splice(oldIndex, 1);
  const historyIndex = items.findIndex(item => item.identifier === 'chatHistory');
  const tail = items.findLastIndex(item => item.enabled !== false &&
    ['assistant', 'model'].includes(preset.prompts.find(prompt => prompt.identifier === item.identifier)?.role));
  items.splice(historyIndex >= 0 ? historyIndex + 1 : tail >= 0 ? tail : items.length, 0, { identifier, enabled: true });
  selectedPrompt = identifier;
  markDirty();
  renderList();
  renderEditor();
  status('已将格式提示词加入当前预设，可在条目中编辑；保存接口设置时一并保存');
}
/** Clear the import notice: a fresh import must not leave the previous one on screen. */
function hidePresetNotice() {
  const box = $('preset-notice');
  box.hidden = true;
  box.dataset.kind = '';
  box.replaceChildren();
}

/**
 * Tell the user the import added the extraction format prompt. The entry appears in their list
 * without them asking for it, so say why it is there and that it is theirs to edit or remove.
 */
function showImportedExtractionNotice() {
  const box = $('preset-notice');
  const title = document.createElement('strong');
  title.textContent = '已自动加入正文提取格式提示词';
  const text = document.createElement('p');
  text.textContent = '正文提取已开启，已自动加入「正文/工具调用提取格式（实验）」条目并已保存；可在提示词条目中编辑或删除。';
  const dismiss = document.createElement('button');
  dismiss.textContent = '知道了';
  dismiss.onclick = () => hidePresetNotice();
  box.className = 'notice';
  box.dataset.kind = 'import-extraction';
  box.hidden = false;
  box.replaceChildren(title, text, dismiss);
}

for (const [id, delta] of [['up', -1], ['down', 1]]) $(id).onclick = () => moveOrderEntry(selectedPrompt, delta);
if ($('prompt-prev')) $('prompt-prev').onclick = () => stepSelectedPrompt(-1);
if ($('prompt-next')) $('prompt-next').onclick = () => stepSelectedPrompt(1);
if ($('prompt-view-list')) $('prompt-view-list').onclick = () => setPromptNarrowPane('list');
if ($('prompt-view-editor')) $('prompt-view-editor').onclick = () => setPromptNarrowPane('editor');
if ($('prompt-back-list')) $('prompt-back-list').onclick = () => setPromptNarrowPane('list');
if ($('prompt-filter-chips')) $('prompt-filter-chips').onclick = event => {
  const button = event.target?.closest?.('[data-prompt-filter]');
  if (!button) return;
  promptListFilter = button.dataset.promptFilter || 'all';
  for (const chip of document.querySelectorAll?.('#prompt-filter-chips [data-prompt-filter]') ?? []) {
    chip.setAttribute?.('aria-pressed', String(chip.dataset?.promptFilter === promptListFilter));
  }
  renderList();
};
document.addEventListener?.('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || String(event.key).toLowerCase() !== 's') return;
  event.preventDefault();
  if (dirty && !$('save')?.disabled) $('save')?.onclick?.();
});
function syncWorkbenchHeaderHeight() {
  const header = document.querySelector?.('.workbench-header');
  const height = header?.getBoundingClientRect?.()?.height;
  if (typeof height === 'number' && height > 0) {
    document.documentElement?.style?.setProperty?.('--workbench-header-h', `${Math.ceil(height)}px`);
  }
}
syncWorkbenchHeaderHeight();
if (typeof ResizeObserver === 'function') {
  const header = document.querySelector?.('.workbench-header');
  if (header) new ResizeObserver(syncWorkbenchHeaderHeight).observe(header);
}
window.addEventListener?.('resize', syncWorkbenchHeaderHeight);
if ($('prompt-duplicate')) $('prompt-duplicate').onclick = () => {
  const source = current();
  if (!source || isDshSystemPromptTemplate(source) || source.marker || source.identifier === 'chatHistory' || isLinkedTemplate(source.identifier)) return;
  const identifier = crypto.randomUUID();
  const clone = { ...structuredClone(source), identifier, name: (source.name || source.identifier) + ' 副本' };
  preset.prompts.push(clone);
  const items = order();
  const index = items.findIndex(item => item.identifier === source.identifier);
  items.splice(index >= 0 ? index + 1 : items.length, 0, { identifier, enabled: index >= 0 ? items[index].enabled : true });
  selectedPrompt = identifier;
  setPromptNarrowPane('editor');
  markDirty();
  renderList();
  renderEditor();
};
if ($('prompt-delete')) $('prompt-delete').onclick = () => {
  const source = current();
  if (!source || isDshSystemPromptTemplate(source) || source.marker || source.identifier === 'chatHistory') return;
  const label = source.name || source.identifier;
  if (!confirm(`确定删除条目「${label}」？将从当前预设及所有顺序表中移除。`)) return;
  const identifier = source.identifier;
  preset.prompts = preset.prompts.filter(item => item.identifier !== identifier);
  for (const group of preset.prompt_order ?? []) {
    group.order = (group.order ?? []).filter(item => item.identifier !== identifier);
  }
  const settings = preset.extensions?.['dsh-preset-enhance'];
  if (settings?.templateBindings) delete settings.templateBindings[identifier];
  if (Array.isArray(settings?.autoTemplateDisabled)) {
    settings.autoTemplateDisabled = settings.autoTemplateDisabled.filter(item => item !== identifier);
  }
  selectedPrompt = order()[0]?.identifier ?? preset.prompts[0]?.identifier ?? '';
  markDirty();
  renderList();
  renderEditor();
  status(`已删除条目「${label}」`);
};
$('add').onclick = () => {
  selectedPrompt = crypto.randomUUID();
  preset.prompts.push({
    identifier: selectedPrompt,
    name: '新提示词',
    role: 'system',
    content: '',
    injection_position: 0,
  });
  order().splice(Math.max(0, order().findIndex(item => item.identifier === 'chatHistory')), 0, {
    identifier: selectedPrompt,
    enabled: true,
  });
  setPromptNarrowPane('editor');
  markDirty();
  renderList();
  renderEditor();
};

async function discardOkay() {
  return await presetDraftReady() && toolDiscardOkay() && groupDiscardOkay();
}
$('new').onclick = guard(async () => {
  // 新建提示词预设与工具配置无关：只确认提示词草稿，工具/分组草稿继续保留。
  if (!(await presetDraftReady())) return;
  loadDraft('');
});
$('library').onchange = guard(async () => {
  const id = $('library').value;
  if (!(await discardOkay())) {
    $('library').value = selectedId;
    return;
  }
  if (!id) {
    loadDraft('');
    return;
  }
  // Finish older binding writes before selecting, so an in-flight auto-save
  // cannot reapply the previous preset after this selection.
  cancelGlobalConfigAutoSave();
  await globalConfigAutoSaveChain;
  if (presetAutoSaveIsOn()) {
    await runGlobalConfigAutoSave();
    if (bindingDirty) throw new Error('会话设置自动保存失败，请重试切换预设');
  }
  const result = await configWrite({ action: 'select-preset', id, sessionId });
  acceptRevision(result);
  await reload(id);
  status(sessionId ? '已切换当前会话与全局默认预设，下一次请求生效' : '已切换全局默认注入预设');
});
$('reload').onclick = guard(async () => {
  // 重新加载只刷新提示词预设草稿；未保存的工具/分组草稿会被保留。
  if (await presetDraftReady()) await reload(selectedId);
});
$('delete-preset').onclick = guard(async () => {
  if (!selectedId) throw new Error('请选择要删除的已保存预设');
  if (!(await presetDraftReady())) return;
  const record = state.presets.find(item => item.id === selectedId);
  if (!record || !confirm('确定删除预设“' + record.name + '”？此操作无法撤销。')) return;
  const result = await api({ action: 'delete-preset', id: selectedId });
  await reload(result.id ?? '');
  status('预设已删除');
});
$('import').onchange = guard(async () => {
  const file = $('import').files[0];
  if (!file || !(await discardOkay())) return;
  hidePresetNotice();
  try {
    if (file.size >= 32 * 1024 * 1024) throw new Error('导入请求总大小不能超过 32 MiB');
    const parsed = JSON.parse(await file.text());
    const name = file.name.replace(/(?:\.dsh-preset)?\.json$/i, '');
    cancelGlobalConfigAutoSave();
    await globalConfigAutoSaveChain;
    if (presetAutoSaveIsOn()) await runGlobalConfigAutoSave();
    const result = await configWrite({ action: 'import', name, document: parsed });
    await reload(result.id);
    const autoExtraction = result.extractionTemplateAdded === true;
    if (autoExtraction) showImportedExtractionNotice();
    const imported = result.prefillApplied ? '预设包已导入；包内接口设置已恢复到全局，对其他会话也生效' : '预设已导入、全局保存并设为当前默认；接口设置保持原值';
    status(autoExtraction ? imported + '；已自动加入正文提取格式提示词' : imported);
  } finally {
    $('import').value = '';
  }
});
$('save').onclick = guard(async () => {
  cancelPresetAutoSave();
  await presetAutoSaveChain;
  const result = await persistPresetDraft({ force: !presetAutoSaveIsOn() });
  if (!result.ok) throw result.error;
  if (result.skipped) {
    status('预设已保存');
    return;
  }
  await reload(result.id);
  status('预设已保存');
});
$('mode-default').onclick = guard(async () => {
  if (!(await presetDraftReady())) return;
  await api({ action: 'set-default', id: selectedId });
  await reload(selectedId);
  status('已设为当前默认注入预设');
});
$('bind').disabled = !sessionId;
$('bind').onclick = guard(async () => {
  if (!(await presetDraftReady())) return;
  const version = bindingVersion;
  await api({
    action: 'bind',
    sessionId,
    binding: { enabled: $('enabled').checked, presetId: selectedId, ...options() },
  });
  if (bindingVersion === version) bindingDirty = false;
  await reload(selectedId);
  status('会话设置已应用，下一次请求生效');
});
$('apply-package-prefill').onclick = guard(async () => {
  if (!(await presetDraftReady())) return;
  cancelGlobalConfigAutoSave();
  await globalConfigAutoSaveChain;
  await configWrite({ action: 'apply-package-prefill', id: selectedId });
  await reload(selectedId);
  status('包内接口设置已应用到全局，下一次请求生效');
});
function prefillSettingsPayload() {
  return {
    action: 'save-deepseek-beta',
    presetId: selectedId,
    postToolPrefixMode: $('post-tool-prefix-mode').value,
    postToolPrefixText: $('post-tool-prefix-text').value,
    enabled: $('deepseek-beta-prefix').checked,
    forcePrefill: $('force-prefill').checked,
    toolCalls: $('prefix-tool-calls').checked,
    extractOutput: $('prefix-output-extraction').checked,
    removeNonOfficialTools: $('prefix-nonofficial-remove-tools').checked,
  };
}
$('save-deepseek-beta').onclick = guard(async () => {
  if ($('prefill-settings').disabled) return;
  if (dirty) {
    cancelPresetAutoSave();
    const saved = await runPresetAutoSave();
    if (!saved?.ok) throw saved?.error ?? new Error('预设保存失败');
  }
  const version = prefillSettingsVersion;
  const result = await api(prefillSettingsPayload());
  acceptRevision(result);
  if (prefillSettingsVersion === version) prefillSettingsDirty = false;
  await reload(selectedId);
  status('预填充接口设置已保存');
});
$('save-auto-modes').onclick = guard(async () => {
  const version = autoModesVersion;
  const modes = [...$('auto-mode-list').querySelectorAll('input[data-mode]:checked')].map(input => input.dataset.mode);
  const result = await api({ action: 'save-auto-modes', modes });
  acceptRevision(result);
  if (autoModesVersion === version) autoModesDirty = false;
  await reload(selectedId);
  status('自动启用模式列表已保存，仅影响之后新建的会话');
});
if ($('mode-default-mode')) {
  $('mode-default-mode').onchange = renderModeDefault;
  $('mode-default-preset').onchange = () => {
    modeDefaultDrafts.set($('mode-default-mode').value, $('mode-default-preset').value);
    syncSaveIndicators();
    scheduleGlobalConfigAutoSave();
  };
  $('save-mode-default').onclick = guard(async () => {
    if (await persistModeDefaultDrafts()) status('模式默认预设已保存');
  });
}
for (const [kind, cfg] of Object.entries(originPresetConfigs)) {
  if (!$(cfg.selectId)) continue;
  const draftState = originPresetState[kind];
  $(cfg.selectId).onchange = () => {
    draftState.draft = $(cfg.selectId).value;
    draftState.dirty = true;
    draftState.version++;
    status(cfg.dirtyLabel);
    scheduleGlobalConfigAutoSave();
  };
  $(cfg.buttonId).onclick = guard(async () => {
    if (await persistOriginPresetDraft(kind, true)) {
      renderOriginPreset(kind);
      status(cfg.savedLabel);
    }
  });
}
$('refresh-tools').onclick = guard(async () => {
  if (!(await presetDraftReady())) return;
  await reload(selectedId);
  const { modeId } = toolContext();
  const groups = state.mcpToolGroups?.[modeId] ?? [];
  const toolCount = groups.reduce((sum, group) => sum + (group.tools?.length ?? 0), 0);
  status('工具列表已刷新：' + groups.length + ' 个 MCP 服务，' + toolCount + ' 个 MCP 工具');
});
$('tool-scope').onchange = guard(async () => {
  const previousScope = toolView.sessionScope ? 'session' : 'mode';
  if ((!(await flushPendingToolDraft()) || toolDraft.dirty) && !toolDiscardOkay()) {
    $('tool-scope').value = previousScope;
    renderToolPanel();
    return;
  }
  renderToolPanel({ force: true });
});
$('tool-mode').onchange = guard(async () => {
  const previousMode = toolView.modeId;
  if ((!(await flushPendingToolDraft()) || toolDraft.dirty) && !toolDiscardOkay()) {
    $('tool-mode').value = previousMode;
    renderToolPanel();
    return;
  }
  // 记住用户最后配置的模式，刷新页面后优先回到它，而不是回到会话模式/st-preset。
  storageSet(TOOL_LAST_MODE_KEY, $('tool-mode').value);
  renderToolPanel({ force: true });
});
$('tool-preset').onchange = guard(async () => {
  const value = $('tool-preset').value;
  const sessionScope = $('tool-scope').value === 'session';
  if (sessionScope && !sessionId) throw new Error('当前页面没有会话，无法切换会话工具策略');
  const modeId = sessionScope ? state.sessionMode ?? '' : $('tool-mode').value;
  if (!modeId) {
    renderToolPanel();
    throw new Error('请先选择要配置的 DSH 模式');
  }
  if ((!(await flushPendingToolDraft()) || toolDraft.dirty) && !toolDiscardOkay()) {
    renderToolPanel();
    return;
  }
  const selection = value === 'inherit' ? { kind: 'inherit' } :
    value === 'custom' ? { kind: 'custom' } :
      { kind: 'preset', presetId: value.slice(TOOL_PRESET_PREFIX.length) };
  await api({
    action: 'select-tool-policy',
    scope: sessionScope ? 'session' : 'mode',
    ...(sessionScope ? { sessionId } : { modeId }),
    selection,
  });
  await reload(selectedId);
  status(selection.kind === 'inherit' ? '当前会话已恢复继承模式默认工具，下一次请求生效' :
    selection.kind === 'custom' ? '已切换为逐工具自定义策略，下一次请求生效' :
      `工具预设已应用到当前${sessionScope ? '会话' : '模式'}，下一次请求生效`);
});
$('tool-preset-new').onclick = guard(async () => {
  const { sessionScope, modeId } = toolContext();
  const catalog = toolCatalog(modeId);
  if (!modeId || !catalog.length) throw new Error('当前模式没有可用的工具目录');
  // 新建后会把选择切到新预设：先刷掉待自动保存的改动，再按约定确认。
  if ((!(await flushPendingToolDraft()) || toolDraft.dirty) && !toolDiscardOkay()) return;
  const suggested = `${modeName(modeId)} 工具预设`;
  const input = prompt('新工具预设名称', suggested);
  if (input === null) return;
  const policy = effectiveToolPolicy(modeId, sessionScope);
  const rules = catalog
    .filter(tool => !isToolEntry(tool.name) && policy[tool.name] === false)
    .map(tool => ({ modeId, toolName: tool.name, enabled: false }));
  const name = input.trim() || suggested;
  const created = await api({
    action: 'save-tool-preset',
    id: null,
    preset: { name, description: '', defaultEnabled: true, groupIds: [], rules },
  });
  await api({
    action: 'select-tool-policy',
    scope: sessionScope ? 'session' : 'mode',
    ...(sessionScope ? { sessionId } : { modeId }),
    selection: { kind: 'preset', presetId: created.id },
  });
  await reload(selectedId);
  status(`工具预设“${name}”已新建并应用到当前${sessionScope ? '会话' : '模式'}，下一次请求生效`);
});
$('tool-preset-copy').onclick = guard(async () => {
  const { sessionScope, modeId } = toolContext();
  const preset = findToolPreset(toolSelection(sessionScope ? 'session' : 'mode', modeId)?.presetId);
  if (!preset) throw new Error('请先选择一个工具预设');
  const input = prompt('复制工具预设名称', `${preset.name} 副本`);
  if (input === null) return;
  const name = input.trim() || `${preset.name} 副本`;
  await api({
    action: 'save-tool-preset',
    id: null,
    preset: {
      name,
      description: preset.description ?? '',
      defaultEnabled: preset.defaultEnabled !== false,
      groupIds: [...(preset.groupIds ?? [])],
      rules: structuredClone(preset.rules ?? []),
    },
  });
  await reload(selectedId);
  status(`工具预设已复制为“${name}”；当前选择未改变`);
});
$('tool-preset-rename').onclick = guard(async () => {
  const { sessionScope, modeId } = toolContext();
  const preset = findToolPreset(toolSelection(sessionScope ? 'session' : 'mode', modeId)?.presetId);
  if (!preset) throw new Error('请先选择一个工具预设');
  const input = prompt('重命名工具预设', preset.name);
  if (input === null || !input.trim() || input.trim() === preset.name) return;
  const name = input.trim();
  await api({
    action: 'save-tool-preset',
    id: preset.id,
    preset: {
      name,
      description: preset.description ?? '',
      defaultEnabled: preset.defaultEnabled !== false,
      groupIds: [...(preset.groupIds ?? [])],
      rules: structuredClone(preset.rules ?? []),
    },
  });
  await reload(selectedId);
  status(`工具预设已重命名为“${name}”`);
});
$('tool-preset-delete').onclick = guard(async () => {
  const { sessionScope, modeId } = toolContext();
  const preset = findToolPreset(toolSelection(sessionScope ? 'session' : 'mode', modeId)?.presetId);
  if (!preset) throw new Error('请先选择一个工具预设');
  const counts = state.toolPresetRefCounts?.[preset.id];
  const modes = counts?.modes ?? Object.values(state.modeToolSelections ?? {})
    .filter(item => item?.kind === 'preset' && item.presetId === preset.id).length;
  const sessions = counts?.sessions ?? 0;
  // 删除会让引用它的模式/会话回退：先刷掉待自动保存的改动，再按约定确认。
  if ((!(await flushPendingToolDraft()) || toolDraft.dirty) && !toolDiscardOkay()) return;
  if (!confirm(`确定删除工具预设“${preset.name}”？它被 ${modes} 个模式、${sessions} 个会话引用；删除后这些模式回到自定义策略，会话回到继承模式默认。此操作无法撤销。`)) return;
  await api({ action: 'delete-tool-preset', id: preset.id });
  await reload(selectedId);
  status('工具预设已删除，引用它的模式回到自定义、会话回到继承');
});
for (const [id, checked] of [['select-all-tools', true], ['clear-all-tools', false]]) {
  $(id).onclick = () => {
    for (const tool of toolCatalog(toolView.modeId)) setToolEnabled(toolDraft.policy, tool.name, checked);
    markToolDirty();
    rerenderToolGroup();
  };
}
$('save-tools').onclick = guard(async () => {
  // 显式保存：取消待触发的自动保存，并等待在途自动保存结束，避免同一改动提交两次。
  cancelAutoSave();
  await autoSaveChain;
  const scope = toolView.sessionScope ? 'session' : 'mode';
  const modeId = toolView.modeId;
  const kind = toolSelectionKind(scope, modeId);
  toolDraft.dirty = true;
  const saved = await runAutoSave();
  if (!saved?.ok) throw saved?.error ?? new Error('工具开关保存失败');
  if (scope === 'mode') storageSet(TOOL_LAST_MODE_KEY, modeId);
  await reload(selectedId);
  status(kind === 'preset' ? '工具开关已保存并切换为自定义策略，下一次请求生效' :
    scope === 'session' ? '当前会话工具已更新，下一次请求生效' :
      '模式默认工具已保存，该模式会话的下一次请求生效');
});
$('inherit-tools').onclick = guard(async () => {
  if (!sessionId) throw new Error('当前页面没有会话，无法恢复继承');
  if (!toolDiscardOkay()) return;
  await api({ action: 'save-session-tools', sessionId, inherit: true });
  await reload(selectedId);
  status('当前会话已恢复继承模式默认工具');
});
$('preset-auto-save').onchange = () => {
  const enabled = $('preset-auto-save').checked;
  storageSet(PRESET_AUTO_SAVE_KEY, enabled ? '1' : '0');
  $('tool-auto-save').disabled = enabled;
  if (enabled) {
    status('已开启全局自动保存');
    if (dirty) schedulePresetAutoSave();
    if (toolDraft.dirty) scheduleAutoSave();
    if (groupsDirty || prefillSettingsDirty || autoModesDirty || bindingDirty || modeDefaultDrafts.size || anyOriginPresetDirty()) scheduleGlobalConfigAutoSave();
  } else {
    cancelPresetAutoSave();
    cancelGlobalConfigAutoSave();
    if (!$('tool-auto-save').checked) cancelAutoSave();
    status('已关闭全局自动保存，改动需要使用各区域的保存按钮');
  }
  renderToolPanel();
};
$('tool-auto-save').onchange = () => {
  const enabled = $('tool-auto-save').checked;
  storageSet(TOOL_AUTO_SAVE_KEY, enabled ? '1' : '0');
  if (enabled) {
    status('已开启工具开关自动保存');
    if (toolDraft.dirty) scheduleAutoSave();   // 立即把已有草稿纳入自动保存
  } else {
    cancelAutoSave();
    status('已关闭工具开关自动保存，改动需要点击“保存工具开关”');
  }
  renderToolPanel();
};
if ($('tool-search')) $('tool-search').oninput = () => {
  const panel = activeToolPanel();
  if (panel) renderToolGroupPanel(panel);
};
$('tool-tabs-toggle').onclick = () => {
  const collapsed = storageGet(TOOL_TABS_COLLAPSED_KEY, '0') === '1';
  storageSet(TOOL_TABS_COLLAPSED_KEY, collapsed ? '0' : '1');
  renderToolTabs();
};
$('tool-group-select').onchange = () => activateToolGroup($('tool-group-select').value);
$('tool-tablist').onkeydown = event => {
  const tabs = [...$('tool-tablist').querySelectorAll('[role="tab"]')];
  const index = tabs.indexOf(document.activeElement);
  if (index < 0) return;
  let next = -1;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  else if (event.key === 'Enter' || event.key === ' ') next = index;
  else return;
  event.preventDefault();
  activateToolGroup(tabs[next].dataset.group, { focus: true });
};
$('manage-groups').onclick = () => {
  groupPageOpen = !groupPageOpen;
  renderGroupPage();
};
$('group-back').onclick = () => {
  groupPageOpen = false;
  renderGroupPage();
};
$('group-new').onclick = () => {
  const maxOrder = groupDraft.reduce((max, group) => Math.max(max, Number(group.order) || 0), 0);
  groupDraft.push({
    id: crypto.randomUUID(),
    name: `新分组 ${groupDraft.length + 1}`,
    description: '',
    order: maxOrder + 100,
    members: [],
  });
  markGroupsDirty();
  renderGroupPage();
  renderToolTabs();
};
$('group-save').onclick = guard(async () => {
  const groups = toolGroupsPayload();
  const result = await api({ action: 'save-tool-groups', groups });
  acceptRevision(result);
  resetGroupDraft();
  await reload(selectedId);
  const warnings = result.warnings ?? [];
  status(warnings.length ? `工具分组已保存 · ${warnings.length} 项提示：${warnings.join('；')}` : '工具分组已保存');
});
$('import-package-tools').onclick = guard(async () => {
  if (!selectedId) throw new Error('请先在预设库中选择带工具配置的预设');
  // 导入会替换分组基线；工具开关草稿不受影响，reload 会保留它。
  if (!groupDiscardOkay()) return;
  if (!confirm('导入包内工具配置？会新增或更新工具分组与工具预设，不会自动应用到任何模式或会话。')) return;
  const result = await api({ action: 'import-package-tools', id: selectedId });
  await reload(selectedId);
  const stats = result.stats ?? {};
  status(`包内工具配置已导入：分组新增 ${stats.groups?.added ?? 0} 个、工具预设新增 ${stats.presets?.added ?? 0} 个、未匹配 ${stats.unmatched ?? 0} 个`);
});
compactToolTabs.addEventListener('change', () => renderToolTabs());
$('export-package').onclick = guard(async () => {
  const scope = toolView.sessionScope ? 'session' : 'mode';
  const selection = toolSelection(scope, toolView.modeId);
  const toolPresetId = selection?.kind === 'preset' ? selection.presetId : '';
  const document = await api({
    action: 'export-package',
    id: selectedId,
    name: $('name').value,
    preset,
    ...(toolPresetId ? { toolPresetId } : {}),
  });
  downloadJson(document, `${$('name').value || 'preset'}.dsh-preset.json`);
  status(toolPresetId ? '分享文件已导出，并附带当前选中的工具预设；接口配置取自包内保存值或全局已保存设置' : '分享文件已导出；接口配置取自包内保存值或全局已保存设置');
});
function downloadJson(document, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(document, null, 2)], { type: 'application/json' }));
  const anchor = window.document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('export').onclick = () => downloadJson(preset, `${$('name').value || 'preset'}.json`);

requestPreview = globalThis.PresetRequestPreview.mount({ output: $('output'), warnings: $('warnings'),
  raw: $('preview-raw-body'), rawButton: $('preview-raw'), copyButton: $('preview-copy'), note: $('preview-note'),
  choices: $('preview-requests'), onStatus: status, onChoose: id => { void readRequestSnapshot(id).catch(error => status(error.message, true)); } });
function show(result) {
  requestPreview.show(result);
  status(`已显示 ${(result.displayMessages ?? result.messages ?? []).length} 条请求消息`);
}
$('preview').onclick = guard(async () => {
  previewController?.abort(); previewController = new AbortController();
  const generation = ++previewGeneration;
  const controller = previewController;
  try {
    const draft = structuredClone(preset);
    const previewOptions = options();
    const input = $('input').value;
    const info = await api({ action: 'prefill-inspect', preset: draft, options: previewOptions }, { signal: controller.signal });
    if (generation !== previewGeneration) return;
    const resolveExternalPrefill = info.externalPrefill === true && confirm('解析预览可能调用外部插件生成前缀，并把近期对话正文交给该插件。是否允许本次调用？');
    const result = await api({ action: 'preview', sessionId, presetId: selectedId, preset: draft, input, options: previewOptions, resolveExternalPrefill }, { signal: controller.signal });
    if (generation === previewGeneration) show(result);
  } catch (error) { if (!controller.signal.aborted) throw error; }
});
async function readRequestSnapshot(id) {
  const generation = ++previewGeneration;
  previewController?.abort();
  const result = await api({ action: 'request-snapshot', sessionId, ...(id ? { snapshotId: id } : {}) });
  if (generation !== previewGeneration) return;
  if (!result.snapshot) throw new Error('当前请求快照不可用，请发送后再查看');
  show(result.snapshot);
}
$('last').onclick = guard(async () => {
  await readRequestSnapshot();
});
observeRequestEvents(sessionId, {
  mode: () => { void refreshConnectionState(); },
  snapshot: id => { void readRequestSnapshot(id).catch(error => status(error.message, true)); },
  pause: () => { ++previewGeneration; previewController?.abort(); },
});

document.querySelector('.preview').addEventListener('input', () => { ++previewGeneration; previewController?.abort(); requestPreview.stale(); });
for (const id of ['user', 'char', 'markers', 'order', 'deepseek-beta-prefix', 'force-prefill', 'prefix-to-reasoning', 'prefix-tool-calls', 'prefix-output-extraction', 'prefix-nonofficial-remove-tools', 'post-tool-prefix-mode', 'post-tool-prefix-text', 'enabled', 'request-max-tokens', 'request-max-tokens-range', 'request-stream']) {
  $(id).addEventListener('change', () => { ++previewGeneration; previewController?.abort(); requestPreview.stale(); });
}

/* ---------- 共享正则配置：提示词请求副本 / 正文显示副本 ---------- */

// 共用酒馆规则，通道开关独立保存；适用性和试运行复用服务端 Worker 引擎。

const REGEX_NS = 'dsh-preset-enhance';
const REGEX_PLACEMENT_USER = 1;
const REGEX_PLACEMENT_AI = 2;
const REGEX_PREFILL_DEPTH = -1;
const REGEX_SUBSTITUTE_CHOICES = [['0', 'NONE（默认）'], ['1', 'RAW（先展开宏）'], ['2', 'ESCAPED（只转义宏展开值）']];

let regexSelected = -1;
let regexPlan = [];
let regexTestResult = null;
let regexTestGeneration = 0;
let regexPlanTimer = null;
let regexPlanGeneration = 0;

function regexObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function regexChannel() { return $('regex-test-channel').value === 'display' ? 'display' : 'prompt'; }
function regexDisplayEnabled() { return preset.extensions?.[REGEX_NS]?.displayRegex?.enabled === true; }
function regexOptions() {
  const namespace = regexObject(regexObject(preset.extensions)?.[REGEX_NS]);
  const raw = regexObject(namespace?.promptRegex);
  return { enabled: raw?.enabled === true, includePrefill: raw?.includePrefill === true };
}
/** 合并写入，保留同一个命名空间和其他扩展字段。 */
function regexWriteOptions(patch, channel = 'prompt') {
  const extensions = { ...(regexObject(preset.extensions) ?? {}) };
  const namespace = { ...(regexObject(extensions[REGEX_NS]) ?? {}) };
  const key = channel === 'display' ? 'displayRegex' : 'promptRegex';
  namespace[key] = { ...(regexObject(namespace[key]) ?? {}), ...patch };
  extensions[REGEX_NS] = namespace;
  preset.extensions = extensions;
}
function regexScripts() {
  const list = regexObject(preset.extensions)?.regex_scripts;
  return Array.isArray(list) ? list : [];
}
function regexWriteScripts(list) {
  const extensions = { ...(regexObject(preset.extensions) ?? {}) };
  extensions.regex_scripts = list;
  preset.extensions = extensions;
}
function regexRuleName(script, index = 0) {
  const name = typeof script?.scriptName === 'string' ? script.scriptName.trim() : '';
  if (name) return name;
  return typeof script?.id === 'string' && script.id ? script.id : '规则 ' + (index + 1);
}
function regexPlacementValues(script) {
  const raw = script?.placement;
  return (Array.isArray(raw) ? raw : [raw]).filter(value => typeof value === 'number' && Number.isFinite(value));
}
function regexTargets(script) {
  const values = regexPlacementValues(script);
  const targets = [];
  if (values.includes(REGEX_PLACEMENT_USER)) targets.push('user');
  if (values.includes(REGEX_PLACEMENT_AI)) targets.push('assistant');
  return targets;
}
function regexUnsupportedPlacements(script) {
  return regexPlacementValues(script).filter(value => value !== REGEX_PLACEMENT_USER && value !== REGEX_PLACEMENT_AI);
}
function regexTargetLabel(script) {
  const labels = regexTargets(script).map(target => target === 'user' ? '用户正文' : '助手正文');
  const unsupported = regexUnsupportedPlacements(script);
  const base = labels.length ? labels.join(' + ') : '无可用通道';
  return unsupported.length ? base + '（另有 placement ' + unsupported.join('/') + ' 本版不执行）' : base;
}
function regexDepthLabel(script) {
  const min = typeof script?.minDepth === 'number' && Number.isFinite(script.minDepth) ? script.minDepth : -1;
  const max = typeof script?.maxDepth === 'number' && Number.isFinite(script.maxDepth) ? script.maxDepth : -1;
  if (min < 0 && max < 0) return '全部深度';
  if (min >= 0 && max >= 0) return '深度 ' + min + '–' + max;
  return min >= 0 ? '深度 ≥ ' + min : '深度 ≤ ' + max;
}
/** 补齐缺失或冲突的 ID：已有 ID 不重新生成，新规则不覆盖老规则。 */
function regexMintId(scripts) {
  const taken = new Set(scripts.map(script => (typeof script?.id === 'string' ? script.id : '')).filter(Boolean));
  let index = taken.size + 1;
  while (taken.has('regex-' + index)) index++;
  return 'regex-' + index;
}
function regexPlanFor(index) {
  return regexPlan.find(entry => entry.index === index) ?? null;
}
function regexMarkChanged(message) {
  markDirty();
  scheduleRegexPlan();
  if (message) status(message + '，保存预设后生效');
}
function renderRegexPanel() {
  const options = regexOptions();
  const scripts = regexScripts();
  $('regex-enabled').checked = options.enabled;
  $('regex-display-enabled').checked = displayAvailable && regexDisplayEnabled();
  $('regex-display-enabled').disabled = !displayAvailable;
  $('regex-display-status').textContent = displayAvailable ? '' : '正文显示包未启用';
  $('regex-include-prefill').checked = options.includePrefill;
  $('regex-include-prefill').disabled = !options.enabled;
  $('regex-summary').textContent = scripts.length
    ? ' · ' + scripts.length + ' 条 · 提示词' + (options.enabled ? '开' : '关') + ' / 正文' + (displayAvailable && regexDisplayEnabled() ? '开' : '关')
    : ' · 尚无规则';
  // 载入预设后默认选中第一条，编辑器不会停在空面板上。
  if (!scripts.length) regexSelected = -1;
  else if (regexSelected < 0 || regexSelected >= scripts.length) regexSelected = 0;
  renderRegexList();
  renderRegexEditor();
  renderRegexSkipped();
  scheduleRegexPlan();
}
function renderRegexList() {
  const container = $('regex-list');
  container.replaceChildren();
  const scripts = regexScripts();
  if (!scripts.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '还没有正则规则。可以新增一条，或导入酒馆导出的独立正则 JSON。';
    container.append(empty);
    return;
  }
  scripts.forEach((script, index) => {
    const plan = regexPlanFor(index);
    const row = document.createElement('div');
    row.className = 'regex-row' + (index === regexSelected ? ' active' : '') + (script.disabled === true ? ' off' : '');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = script.disabled !== true;
    toggle.title = '启用规则';
    toggle.onchange = () => {
      script.disabled = !toggle.checked;
      regexMarkChanged(toggle.checked ? '已启用「' + regexRuleName(script, index) + '」' : '已停用「' + regexRuleName(script, index) + '」');
      renderRegexPanel();
    };
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'regex-pick';
    pick.textContent = (index + 1) + '. ' + regexRuleName(script, index);
    pick.onclick = () => { regexSelected = index; renderRegexList(); renderRegexEditor(); };
    const meta = document.createElement('small');
    meta.textContent = [script.promptOnly === true ? '提示词' : '', script.markdownOnly === true ? '正文' : '', regexTargetLabel(script), regexDepthLabel(script), plan && !plan.runs ? plan.reason : '']
      .filter(Boolean).join(' · ');
    const actions = document.createElement('span');
    actions.className = 'regex-actions';
    const actionList = [
      ['↑', '上移', () => regexMove(index, -1)],
      ['↓', '下移', () => regexMove(index, 1)],
      ['复制', '复制为新规则', () => regexDuplicate(index)],
      ['删除', '删除这条规则', () => regexRemove(index)],
    ];
    for (const [label, title, run] of actionList) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.title = title;
      button.onclick = run;
      actions.append(button);
    }
    row.append(toggle, pick, meta, actions);
    container.append(row);
  });
}
function regexField(labelText, control) {
  const label = document.createElement('label');
  const text = document.createElement('span');
  text.textContent = labelText;
  label.append(text, control);
  return label;
}
function renderRegexEditor() {
  const box = $('regex-editor');
  const script = regexScripts()[regexSelected];
  box.replaceChildren();
  if (!script) { box.hidden = true; return; }
  box.hidden = false;
  const name = document.createElement('input');
  name.value = typeof script.scriptName === 'string' ? script.scriptName : '';
  name.placeholder = '规则名称';
  name.oninput = () => { script.scriptName = name.value; markDirty(); renderRegexList(); };
  const targetRow = document.createElement('div');
  targetRow.className = 'row regex-targets';
  const userBox = document.createElement('input');
  userBox.type = 'checkbox';
  userBox.checked = regexTargets(script).includes('user');
  const aiBox = document.createElement('input');
  aiBox.type = 'checkbox';
  aiBox.checked = regexTargets(script).includes('assistant');
  const writePlacement = () => {
    // 不认识的 placement（斜杠命令、世界书等）保持原样，只改 user_input / ai_output 两位。
    const kept = regexUnsupportedPlacements(script);
    const next = [...kept];
    if (userBox.checked) next.push(REGEX_PLACEMENT_USER);
    if (aiBox.checked) next.push(REGEX_PLACEMENT_AI);
    script.placement = next.length === 1 ? next[0] : next;
    regexMarkChanged('已更新「' + regexRuleName(script, regexSelected) + '」的作用对象');
    renderRegexList();
  };
  userBox.onchange = writePlacement;
  aiBox.onchange = writePlacement;
  targetRow.append(regexField('用户正文', userBox), regexField('助手正文', aiBox));
  const minDepth = document.createElement('input');
  minDepth.type = 'number';
  minDepth.min = '-1';
  minDepth.value = String(typeof script.minDepth === 'number' && Number.isFinite(script.minDepth) ? script.minDepth : -1);
  const maxDepth = document.createElement('input');
  maxDepth.type = 'number';
  maxDepth.min = '-1';
  maxDepth.value = String(typeof script.maxDepth === 'number' && Number.isFinite(script.maxDepth) ? script.maxDepth : -1);
  const writeDepth = () => {
    const parse = input => {
      const value = Number(input.value);
      return Number.isFinite(value) ? value : -1;
    };
    script.minDepth = parse(minDepth);
    script.maxDepth = parse(maxDepth);
    markDirty();
    scheduleRegexPlan();
  };
  minDepth.onchange = writeDepth;
  maxDepth.onchange = writeDepth;
  const depthRow = document.createElement('div');
  depthRow.className = 'row regex-depths';
  depthRow.append(regexField('最小深度（-1 不限）', minDepth), regexField('最大深度（-1 不限）', maxDepth));
  const find = document.createElement('textarea');
  find.rows = 2;
  find.spellcheck = false;
  find.value = typeof script.findRegex === 'string' ? script.findRegex : '';
  find.placeholder = '/pattern/flags 或普通模式字符串';
  find.oninput = () => { script.findRegex = find.value; markDirty(); scheduleRegexPlan(); renderRegexList(); };
  const replace = document.createElement('textarea');
  replace.rows = 2;
  replace.spellcheck = false;
  replace.value = typeof script.replaceString === 'string' ? script.replaceString : '';
  replace.placeholder = '支持 {{match}}、$0、$1、$<name>';
  replace.oninput = () => { script.replaceString = replace.value; markDirty(); renderRegexList(); };
  const advanced = document.createElement('details');
  advanced.className = 'regex-advanced';
  const advancedSummary = document.createElement('summary');
  advancedSummary.textContent = '高级选项（酒馆字段）';
  const trim = document.createElement('textarea');
  trim.rows = 2;
  trim.spellcheck = false;
  trim.value = Array.isArray(script.trimStrings) ? script.trimStrings.join('\n') : '';
  trim.placeholder = '每行一个字面量，插入捕获前剔除；留空表示不剔除';
  trim.oninput = () => {
    const parts = trim.value.split('\n').filter(part => part.length > 0);
    if (parts.length) script.trimStrings = parts;
    else delete script.trimStrings;
    markDirty();
  };
  const substitute = document.createElement('select');
  for (const [value, label] of REGEX_SUBSTITUTE_CHOICES) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    substitute.append(option);
  }
  const currentSubstitute = typeof script.substituteRegex === 'number' && Number.isFinite(script.substituteRegex)
    ? String(script.substituteRegex)
    : String(script.substituteRegex ?? 'NONE').toUpperCase();
  substitute.value = ['0', '1', '2'].includes(currentSubstitute) ? currentSubstitute
    : currentSubstitute === 'RAW' ? '1' : currentSubstitute === 'ESCAPED' ? '2' : '0';
  substitute.onchange = () => { script.substituteRegex = Number(substitute.value); markDirty(); };
  const runOnEdit = document.createElement('input');
  runOnEdit.type = 'checkbox';
  runOnEdit.checked = script.runOnEdit === true;
  runOnEdit.onchange = () => { script.runOnEdit = runOnEdit.checked; markDirty(); };
  const promptOnly = document.createElement('input');
  promptOnly.type = 'checkbox';
  promptOnly.id = 'regex-rule-prompt';
  promptOnly.checked = script.promptOnly === true;
  promptOnly.onchange = () => { script.promptOnly = promptOnly.checked; regexMarkChanged(); renderRegexList(); };
  const markdownOnly = document.createElement('input');
  markdownOnly.id = 'regex-rule-display';
  markdownOnly.type = 'checkbox';
  markdownOnly.checked = script.markdownOnly === true;
  markdownOnly.onchange = () => { script.markdownOnly = markdownOnly.checked; regexMarkChanged(); renderRegexList(); };
  const idField = document.createElement('input');
  idField.value = typeof script.id === 'string' ? script.id : '';
  idField.onchange = () => { script.id = idField.value.trim() || regexMintId(regexScripts()); markDirty(); };
  const raw = document.createElement('pre');
  raw.className = 'regex-raw';
  raw.textContent = JSON.stringify(script, null, 2);
  const advancedNote = document.createElement('p');
  advancedNote.className = 'muted';
  advancedNote.textContent = '未在这里列出的字段原样保留，导出时不会丢失。';
  advanced.append(
    advancedSummary,
    regexField('trimStrings（每行一个）', trim),
    regexField('substituteRegex', substitute),
    regexField('runOnEdit（原样保存，本版不据此执行）', runOnEdit),
    regexField('规则 ID', idField),
    advancedNote,
    raw,
  );
  const channels = document.createElement('div');
  channels.className = 'row regex-targets';
  channels.append(regexField('发送提示词', promptOnly), regexField('正文显示', markdownOnly));
  const title = document.createElement('strong');
  title.textContent = '规则 ' + (regexSelected + 1) + ' · ' + regexRuleName(script, regexSelected);
  box.append(
    title,
    regexField('规则名称', name),
    channels,
    targetRow,
    depthRow,
    regexField('查找式 findRegex', find),
    regexField('替换串 replaceString', replace),
    advanced,
  );
  const plan = regexPlanFor(regexSelected);
  if (plan && !plan.runs && plan.reason) {
    const why = document.createElement('p');
    why.className = 'regex-why';
    why.textContent = (regexChannel() === 'display' ? '正文通道：' : '提示词通道：') + plan.reason;
    box.append(why);
  }
}
function renderRegexSkipped() {
  const body = $('regex-skipped-body');
  body.replaceChildren();
  const scripts = regexScripts();
  const groups = [
    ['已停用', (script, index) => script.disabled === true || (regexPlanFor(index)?.reason === '已停用')],
    ['当前不支持', (script, index) => script.disabled !== true && regexPlanFor(index)?.supported === false],
    ['深度窗口外', (script, index) => script.disabled !== true && regexPlanFor(index)?.supported === true && regexPlanFor(index)?.runs === false],
  ];
  let total = 0;
  for (const [label, match] of groups) {
    const entries = scripts.map((script, index) => ({ script, index })).filter(({ script, index }) => match(script, index));
    if (!entries.length) continue;
    total += entries.length;
    const head = document.createElement('strong');
    head.textContent = label + '（' + entries.length + '）';
    const list = document.createElement('ul');
    for (const { script, index } of entries) {
      const item = document.createElement('li');
      const plan = regexPlanFor(index);
      item.textContent = (index + 1) + '. ' + regexRuleName(script, index) + '：' + (plan?.reason || '原因未读取到');
      list.append(item);
    }
    body.append(head, list);
  }
  $('regex-skipped-count').textContent = total ? ' · ' + total + ' 条' : ' · 无';
  if (!total) {
    const none = document.createElement('p');
    none.className = 'muted';
    none.textContent = regexPlan.length
      ? '当前通道规则可执行，是否命中取决于文本和深度。'
      : '尚未读取到适用性信息，点“刷新适用性”重试。';
    body.append(none);
  }
}
function renderRegexTest() {
  const note = $('regex-test-note');
  const box = $('regex-test-result');
  box.replaceChildren();
  if (!regexTestResult) { note.textContent = ''; return; }
  const data = regexTestResult;
  note.textContent = (data.channel === 'display' ? '正文显示 · ' : '提示词 · ') + '使用深度 ' + data.depth + '（作用对象：' + (data.target === 'prefill' ? '预填充 → assistant' : data.target)
    + '）' + (data.notes.length ? ' · ' + data.notes.join('；') : '');
  const result = data.result;
  if (!result) return;
  const summary = document.createElement('p');
  summary.className = 'muted';
  summary.textContent = result.changed
    ? '替换前后不同 · 命中 ' + result.applied.length + ' 条规则：' + (result.applied.join('、') || '（无）')
    : '替换前后相同 · 没有规则命中';
  const diff = document.createElement('div');
  diff.className = 'regex-diff';
  for (const [label, value] of [['替换前', result.before], ['替换后', result.after]]) {
    const side = document.createElement('div');
    const head = document.createElement('b');
    head.textContent = label;
    const pre = document.createElement('pre');
    pre.textContent = value;
    side.append(head, pre);
    diff.append(side);
  }
  const hits = document.createElement('ul');
  hits.className = 'regex-hits';
  for (const rule of data.rules) {
    const item = document.createElement('li');
    const state = !rule.applicable
      ? (rule.reason || '本版不执行')
      : rule.hit ? '命中' : '未命中（规则可执行，但这段文本没有匹配）';
    item.className = rule.applicable ? (rule.hit ? 'hit' : 'miss') : 'skip';
    item.textContent = state + '：' + rule.name;
    hits.append(item);
  }
  box.append(summary, diff, hits);
}
function scheduleRegexPlan() {
  ++regexTestGeneration;
  ++regexPlanGeneration;
  if (regexPlanTimer !== null) clearTimeout(regexPlanTimer);
  regexPlanTimer = setTimeout(() => {
    regexPlanTimer = null;
    void refreshRegexPlan();
  }, 300);
}
/** 适用性来自服务端的 planRegexScript：客户端只显示它的结论，不自己判断通道和深度。 */
async function refreshRegexPlan() {
  const generation = ++regexPlanGeneration;
  const scripts = regexScripts();
  if (!scripts.length) {
    regexPlan = [];
    renderRegexSkipped();
    renderRegexList();
    return;
  }
  const depth = Number($('regex-test-depth').value);
  try {
    const result = await api({ action: 'regex-test', preset, channel: regexChannel(), text: '', target: regexChannel() === 'display' ? 'assistant' : 'user',
      depth: Number.isFinite(depth) ? depth : 0 });
    if (generation !== regexPlanGeneration) return;
    regexPlan = Array.isArray(result.rules) ? result.rules : [];
    renderRegexSkipped();
    renderRegexList();
  } catch (error) {
    if (generation !== regexPlanGeneration) return;
    $('regex-skipped-count').textContent = ' · 读取失败';
    status('正则适用性读取失败：' + error.message, true);
  }
}
function regexAdd() {
  const scripts = regexScripts();
  const script = {
    id: regexMintId(scripts),
    scriptName: '新规则 ' + (scripts.length + 1),
    findRegex: '',
    replaceString: '',
    placement: [REGEX_PLACEMENT_USER, REGEX_PLACEMENT_AI],
    disabled: false,
    promptOnly: true,
    minDepth: -1,
    maxDepth: -1,
  };
  scripts.push(script);
  regexWriteScripts(scripts);
  regexSelected = scripts.length - 1;
  regexMarkChanged('已新增正则规则');
  renderRegexPanel();
}
function regexRemove(index) {
  const scripts = regexScripts();
  if (!scripts[index]) return;
  if (!confirm('删除规则「' + regexRuleName(scripts[index], index) + '」？')) return;
  scripts.splice(index, 1);
  regexWriteScripts(scripts);
  regexSelected = Math.min(regexSelected, scripts.length - 1);
  regexMarkChanged('已删除正则规则');
  renderRegexPanel();
}
function regexMove(index, delta) {
  const scripts = regexScripts();
  const target = index + delta;
  if (target < 0 || target >= scripts.length) return;
  const [moved] = scripts.splice(index, 1);
  scripts.splice(target, 0, moved);
  regexWriteScripts(scripts);
  regexSelected = target;
  regexMarkChanged('已调整规则顺序');
  renderRegexPanel();
}
function regexDuplicate(index) {
  const scripts = regexScripts();
  const source = scripts[index];
  if (!source) return;
  const copy = structuredClone(source);
  copy.id = regexMintId(scripts);
  copy.scriptName = regexRuleName(source, index) + ' 副本';
  scripts.splice(index + 1, 0, copy);
  regexWriteScripts(scripts);
  regexSelected = index + 1;
  regexMarkChanged('已复制正则规则');
  renderRegexPanel();
}
/** 只导入规则数组：总开关和“同时处理预填充”保持用户原来的状态。 */
function regexImportRules(parsed) {
  const list = Array.isArray(parsed) ? parsed
    : Array.isArray(parsed?.regex_scripts) ? parsed.regex_scripts
      : Array.isArray(parsed?.scripts) ? parsed.scripts
        : parsed && typeof parsed === 'object' && (typeof parsed.findRegex === 'string' || typeof parsed.replaceString === 'string') ? [parsed]
          : null;
  if (!list) throw new Error('没有找到正则规则数组（支持 ST 导出的数组、regex_scripts 或单条规则对象）');
  const scripts = regexScripts();
  let added = 0, updated = 0, skipped = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { skipped++; continue; }
    const incoming = structuredClone(raw);
    const id = typeof incoming.id === 'string' ? incoming.id.trim() : '';
    const existing = id ? scripts.findIndex(script => script.id === id) : -1;
    if (existing >= 0) {
      scripts[existing] = incoming;
      updated++;
      continue;
    }
    const twin = scripts.findIndex(script => script.scriptName === incoming.scriptName
      && script.findRegex === incoming.findRegex && script.replaceString === incoming.replaceString);
    if (twin >= 0) { skipped++; continue; }
    if (!id) incoming.id = regexMintId(scripts);
    scripts.push(incoming);
    added++;
  }
  regexWriteScripts(scripts);
  return { added, updated, skipped };
}
$('regex-display-enabled').onchange = () => {
  if (!displayAvailable) { renderRegexPanel(); return; }
  regexWriteOptions({ enabled: $('regex-display-enabled').checked }, 'display');
  regexMarkChanged($('regex-display-enabled').checked ? '已启用正文正则' : '已停用正文正则');
  renderRegexPanel();
};
$('regex-enabled').onchange = () => {
  regexWriteOptions({ enabled: $('regex-enabled').checked });
  regexMarkChanged($('regex-enabled').checked ? '已启用提示词正则' : '已停用提示词正则');
  renderRegexPanel();
};
$('regex-include-prefill').onchange = () => {
  regexWriteOptions({ includePrefill: $('regex-include-prefill').checked });
  regexMarkChanged($('regex-include-prefill').checked ? '已开启同时处理预填充' : '已关闭同时处理预填充');
  renderRegexPanel();
};
$('regex-add').onclick = () => regexAdd();
$('regex-refresh').onclick = guard(async () => {
  await refreshRegexPlan();
  renderRegexTest();
  status('已刷新正则适用性');
});
$('regex-import').onchange = guard(async () => {
  const file = $('regex-import').files?.[0];
  try {
    if (!file) return;
    const parsed = JSON.parse(await file.text());
    // 规则数据原样进入预设：不补 promptOnly、不打开总开关，显示侧规则不会因此开始改写请求。
    const result = regexImportRules(parsed);
    regexMarkChanged('已导入正则规则：新增 ' + result.added + ' 条，更新 ' + result.updated + ' 条，跳过 ' + result.skipped + ' 条（总开关保持原状态）');
    renderRegexPanel();
  } finally {
    $('regex-import').value = '';
  }
});
$('regex-test-run').onclick = guard(async () => {
  const generation = ++regexTestGeneration;
  const depth = Number($('regex-test-depth').value);
  const result = await api({
    action: 'regex-test',
    channel: regexChannel(),
    preset,
    text: $('regex-test-text').value,
    target: $('regex-test-target').value,
    depth: Number.isFinite(depth) ? depth : 0,
  });
  if (generation !== regexTestGeneration) return;
  regexTestResult = result;
  regexPlan = Array.isArray(result.rules) ? result.rules : regexPlan;
  renderRegexSkipped();
  renderRegexList();
  renderRegexTest();
  status('正则测试完成：命中 ' + (result.result?.applied.length ?? 0) + ' 条规则');
});
$('regex-test-clear').onclick = () => {
  ++regexTestGeneration;
  regexTestResult = null;
  renderRegexTest();
};
$('regex-test-channel').onchange = () => {
  ++regexPlanGeneration;
  regexPlan = [];
  regexTestResult = null;
  const display = regexChannel() === 'display';
  if (display) {
    if ($('regex-test-target').value === 'prefill') $('regex-test-depth').value = '0';
    $('regex-test-target').value = 'assistant';
  }
  $('regex-test-target').disabled = display;
  renderRegexList();
  renderRegexEditor();
  renderRegexSkipped();
  renderRegexTest();
  scheduleRegexPlan();
};
$('regex-test-target').onchange = () => {
  if ($('regex-test-target').value === 'prefill') $('regex-test-depth').value = String(REGEX_PREFILL_DEPTH);
};

const WORKBENCH_PANES = ['prompts', 'tools', 'interface', 'regex', 'templates'];
const WORKBENCH_PANE_KEY = 'dsh-preset-enhance.workbench-pane:' + (sessionId || 'global');
let activeWorkbenchPane = 'prompts';
function activateWorkbenchPane(paneId, { persist = true, focus = false } = {}) {
  const target = WORKBENCH_PANES.includes(paneId) ? paneId : 'prompts';
  activeWorkbenchPane = target;
  for (const tab of document.querySelectorAll?.('[data-workbench-tab]') ?? []) {
    const selected = tab.dataset?.workbenchTab === target;
    tab.setAttribute?.('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) tab.focus?.();
  }
  for (const pane of document.querySelectorAll?.('[data-workbench-pane]') ?? []) {
    pane.hidden = pane.dataset?.workbenchPane !== target;
  }
  if (persist) {
    try { globalThis.sessionStorage?.setItem?.(WORKBENCH_PANE_KEY, target); } catch { /* ignore */ }
  }
}
if ($('workbench-tabs')) {
  $('workbench-tabs').onclick = event => {
    const button = event.target?.closest?.('[data-workbench-tab]');
    if (!button) return;
    activateWorkbenchPane(button.dataset.workbenchTab);
  };
  $('workbench-tabs').onkeydown = event => {
    const tabs = [...(document.querySelectorAll?.('[data-workbench-tab]') ?? [])];
    const index = tabs.indexOf(document.activeElement);
    if (index < 0) return;
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    activateWorkbenchPane(tabs[next].dataset.workbenchTab, { focus: true });
  };
  let savedPane = 'prompts';
  try { savedPane = globalThis.sessionStorage?.getItem?.(WORKBENCH_PANE_KEY) || 'prompts'; } catch { /* ignore */ }
  activateWorkbenchPane(savedPane, { persist: false });
}
const navMoreMenu = $('nav-more-menu');
if (navMoreMenu) {
  navMoreMenu.addEventListener?.('click', event => {
    if (event.target?.closest?.('button')) navMoreMenu.open = false;
  });
  document.addEventListener?.('click', event => {
    if (navMoreMenu.open && !navMoreMenu.contains?.(event.target)) navMoreMenu.open = false;
  });
  document.addEventListener?.('keydown', event => {
    if (event.key === 'Escape' && navMoreMenu.open) {
      navMoreMenu.open = false;
      navMoreMenu.querySelector?.('summary')?.focus?.();
    }
  });
}

// 在工作台自己的 iframe 内切换页面，保留宿主导航。
$('spreset-open').onclick = () => {
  const url = '/preset-enhance/editor' + (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '');
  workbenchScroll?.preserveOnNavigation();
  window.location.assign(url);
};
$('preset-auto-save').checked = storageGet(PRESET_AUTO_SAVE_KEY, '1') !== '0';
$('tool-auto-save').checked = storageGet(TOOL_AUTO_SAVE_KEY, '0') === '1';
$('tool-auto-save').disabled = presetAutoSaveIsOn();
syncSaveIndicators();
$('tool-scope').querySelector('option[value="session"]').disabled = !sessionId;
$('tool-scope').value = sessionId ? 'session' : 'mode';
window.addEventListener('beforeunload', event => {
  if (dirty || toolDraft.dirty || groupsDirty || bindingDirty || prefillSettingsDirty ||
      autoModesDirty || modeDefaultDrafts.size || anyOriginPresetDirty()) {
    event.preventDefault();
    event.returnValue = '';
  }
});
// 自动保存开启时，页面隐藏/卸载前尽力把最近的工具开关改动发出去（keepalive），避免丢失最后一次编辑。
window.addEventListener('pagehide', () => { flushToolDraftKeepalive(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushToolDraftKeepalive();
  else void refreshConnectionState();
});
let connectionRefreshGeneration = 0;
async function refreshConnectionState() {
  if (connectionSwitchSaving) return;
  const generation = ++connectionRefreshGeneration;
  try {
    const latest = await api(undefined, { connectionOnly: true });
    if (generation !== connectionRefreshGeneration || connectionSwitchSaving) return;
    const modeChanged = state.sessionMode !== latest.sessionMode;
    const safetyChanged = !safetyCheckSaving && latest.revision >= state.revision && state.deepseekSafetyCheck !== latest.deepseekSafetyCheck;
    if (safetyChanged) {
      state.deepseekSafetyCheck = latest.deepseekSafetyCheck;
      renderSafetyCheck();
    }
    const stripHeadersChanged = !stripHarnessHeadersSaving && latest.revision >= state.revision &&
      Boolean(state.stripHarnessHeaders) !== Boolean(latest.stripHarnessHeaders);
    if (stripHeadersChanged) {
      state.stripHarnessHeaders = latest.stripHarnessHeaders === true;
      renderStripHarnessHeaders();
    }
    for (const [kind, cfg] of Object.entries(originPresetConfigs)) {
      if (originPresetState[kind].dirty || latest.revision < state.revision) continue;
      if (state[cfg.modeKey] !== latest[cfg.modeKey] ||
        state[cfg.idKey] !== latest[cfg.idKey] ||
        state[cfg.sinceKey] !== latest[cfg.sinceKey]) {
        state[cfg.modeKey] = latest[cfg.modeKey];
        state[cfg.idKey] = latest[cfg.idKey];
        state[cfg.sinceKey] = latest[cfg.sinceKey];
        renderOriginPreset(kind);
      }
    }
    state.sessionMode = latest.sessionMode;
    state.presetMode = latest.presetMode;
    state.modeDefaultPresetId = latest.modeDefaultPresetId;
    state.modeDefaultName = latest.modeDefaultName;
    state.dshSystemTemplate = latest.dshSystemTemplate;
    state.connectionChoice = latest.connectionChoice;
    state.protocol = latest.protocol;
    state.protocolNotes = latest.protocolNotes;
    if (modeChanged || safetyChanged) { previewController?.abort(); ++previewGeneration; requestPreview?.stale(); }
    if (modeChanged) { renderList(); updateSessionNote(); }
    if (isDshSystemPromptTemplate(selectedPrompt)) renderEditor();
    renderConnectionChoice();
    renderProtocolNotice();
  } catch { /* keep the last confirmed state while disconnected */ }
}
window.addEventListener('message', event => {
  if (event.source !== window.parent || event.origin !== location.origin) return;
  if (event.data?.type === 'preset-enhance:binding-changed') {
    if (state && !dirty && !bindingDirty && !groupsDirty && !prefillSettingsDirty && !autoModesDirty && !modeDefaultDrafts.size && !anyOriginPresetDirty()) {
      void guard(() => reload())();
    }
    return;
  }
  if (event.data?.type !== 'preset-enhance:input-mode' || typeof event.data.modeId !== 'string') return;
  if (!sessionId && inputModeId === event.data.modeId) return;
  inputModeId = event.data.modeId;
  if (state) void refreshConnectionState().catch(error => status(error.message, true));
});
window.addEventListener('focus', () => { void refreshConnectionState(); });
pluginTemplatePanel = globalThis.PresetPluginTemplates?.mount($('plugin-template-panel'), {
  api, getPreset: () => preset, getPresetId: () => selectedId, getCharacterId: () => $('order').value,
  getOrder: order, isLocked: id => (state.sPresetEditor?.locks?.[selectedId] ?? []).includes(id),
  onCatalog: () => { renderList(); renderEditor(); },
  onSelect: id => { selectedPrompt = id; renderList(); renderEditor(); activateWorkbenchPane('prompts'); },
  onChange: (draft, id) => { preset = draft; ensureGroups(); selectedPrompt = id; markDirty(); renderList(); renderEditor(); activateWorkbenchPane('prompts'); },
});
await guard(() => reload())();
if (typeof rememberWorkbenchScroll === 'function') workbenchScroll = rememberWorkbenchScroll(document, () => encodeURIComponent(sessionId || 'global') + ':' + encodeURIComponent(selectedId || 'new'));

observeDisplayAvailability(value => { displayAvailable = value.available; renderRegexPanel(); });
// The subscription releases on pagehide and reconnects on pageshow (including BFCache).

// The experimental switch follows normal preset save/autosave.
bindSPresetTools(() => preset, markDirty);
