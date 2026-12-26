import { createSPresetTools, spresetSettings, consumeSPresetStream } from './lib/spreset-tools.mjs';
import { planDisplayRegex } from './lib/display-regex.mjs';
import { installDisplayConfig } from './lib/display-config.mjs';
import { readDshSystemTemplate, withoutDshPrompt } from './lib/dsh-system-template.mjs';
import { createDshAssemblyTracker } from './lib/dsh-assembly.mjs';
import { readRequestSettings } from './lib/request-settings.mjs';
import { createPresetReader, PRESET_READ_BASE } from './lib/preset-reader.mjs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
export { Config } from './lib/plugin-config.mjs';
import { createChatModelCatalog } from './lib/chat-models.mjs';
import { fallbackPreset, repairOrderGroups, PresetStore } from './lib/store.mjs';
import { CompilationCache, macroChanges, replayMacros } from './lib/session-compilation.mjs';
import { createTemplateRegistry } from './lib/template-registry.mjs';
import { resolveTemplateBindings, selectTemplate, templateCatalogWithFingerprints, templateBindings } from './lib/template-bindings.mjs';
import { prepareDynamicTemplates } from './lib/dynamic-templates.mjs';
import { projectConversationMessage, DYNAMIC_PREFILL_ID, trackPrefillTurns } from './lib/external-prefill.mjs';
import { RequestSnapshots, traceRequest, previewMessages, messageOrigins } from './lib/request-preview.mjs';
import { PRESET_TEMPLATES_SERVICE } from './templates.mjs';
import { compilePreset, validatePreset, getOrder, dshSystemPromptEnabled, lastContentRole } from './lib/preset.mjs';
import { materializePresetContext } from './lib/preset-context.mjs';
import { PRESET_CONTEXT_BLOCK, contextFilesOf } from './lib/context-files.mjs';
import { decodePresetDocument, encodePresetPackage, attachPrefillSettings, applyPackagePrefill, ensurePackageExtractionTemplate } from './lib/preset-package.mjs';
import { deleteLibraryEntry, presetLocks, restoreDefaultTemplates, saveLibraryEntry, setPresetLock, summarizeSPreset, syncSPresetMirror, } from './lib/s-preset-library.mjs';
import { installDeepSeekBetaBridge, rewriteDeepSeekPrefixFetch, withDeepSeekSafetyCheck } from './lib/deepseek-beta.mjs';
import { retainToolCallReasoning } from './lib/tool-history.mjs';
import { withRequestOptions } from './lib/request-options.mjs';
import { createProtocolObserver } from './lib/protocol.mjs';
import { connectionSelection, selectConnection, sessionConnection, writeConnectionProtocol } from './lib/connection.mjs';
import { installToolRestrictions } from './lib/tool-restrictions.mjs';
import { disposeRegexRunner, getRegexRunner } from './lib/regex-runner.mjs';
import { AUTO_PRESET_MODE_IDS, PRESET_MODE_ID, PRESET_PTC_MODE_ID, createPresetModeController, isPresetMode, modeCapability, readModeToolCatalog, readToolDefinitions, readToolSchemas, withPtcPrompt } from './lib/modes.mjs';
import { attributionHeaders, createDeepSeekChatAdapter, DEEPSEEK_CHAT_PROVIDER_ID, DeepSeekFileStore, deepSeekFilesIndexPath, resolveChatConnection, resolveRequestImageTarget, serializeRequest, } from './vendor/deepseek-chat/index.mjs';
import { adaptPresetForMessages } from './lib/messages.mjs';
import { applyPromptRegex, planRegexScript, PREFILL_DEPTH, readPromptRegexOptions, readRegexScripts, regexName } from './lib/prompt-regex.mjs';
import { createMacroContext, seededRandom } from './lib/macros.mjs';
import { clearPresetEnhanceUnavailableReason, markPresetEnhanceActive, setPresetEnhanceUnavailableReason, } from './lib/availability.mjs';
import { OUTPUT_EXTRACTION_PROMPT_TEMPLATE } from './lib/output-extractor.mjs';
import { normalizeToolGroups, normalizeToolPreset, normalizeToolSelection, assertPresetGroupIds, toolPolicySnapshot, effectiveToolEnabled, effectiveToolPolicy, remapToolPackage, editableToolCatalog, presetReferenceCounts, unresolvedToolRefs, resetPresetSelections, exportToolsSection, TOOL_PRESET_LIMIT, } from './lib/tool-presets.mjs';
export const name = 'preset-enhance';
export const inject = ['llm', 'sessions', 'webServer', 'commands', 'tools', 'agentPresets', 'agents'];
export const AGENT_PRESET_ID = PRESET_MODE_ID;
const BASE = '/preset-enhance';
const DSH_SYSTEM_PROMPT = '@deepseek-ai/dsh-system-prompt';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const PRESET_COMPILER_VERSION = 10;
function compilationKey(preset, messages, options, protocol, references, dynamicBodies) {
    return digest({ compiler: PRESET_COMPILER_VERSION, preset, messages, characterId: String(options.characterId ?? 100001),
        values: { user: 'User', char: 'Assistant', ...options.values }, markers: options.markers ?? {},
        trigger: options.trigger ?? 'normal', postToolPrefix: options.postToolPrefix, protocol, references, dshSystemTemplate: options.dshSystemTemplate,
        forcePrefill: options.forcePrefill === true ? true : undefined,
        dynamicBodies: dynamicBodies && Object.keys(dynamicBodies).length ? dynamicBodies : undefined });
}
const ownGet = (object, key) => key !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;
const assign = (object, key, value) => {
    Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
};
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
/** Actions that need the DSH mode registry; catalog-backed ones also enumerate mode tools. */
const MODE_ACTIONS = new Set(['save-auto-modes', 'save-mode-default', 'save-mode-tools', 'save-session-tools',
    'save-tool-groups', 'save-tool-preset', 'select-tool-policy', 'import-package-tools']);
const CATALOG_ACTIONS = new Set(['save-mode-tools', 'save-session-tools',
    'save-tool-groups', 'save-tool-preset', 'import-package-tools']);
/**
 * Ordered teardown shared by every activation.
 *
 * Disabling the plugin must not leave duplicated routes, commands or listeners
 * behind, and a save that is already in flight must not repopulate state through
 * an instance that is being released. Teardown therefore (1) refuses new work,
 * (2) waits for everything already tracked, and only then (3) releases the
 * process-global fetch bridge.
 */
function createPluginLifecycle() {
    let closing = false;
    let drained = null;
    const inflight = new Set();
    return {
        get closing() { return closing; },
        /** Track an already-started unit of work so teardown can wait for it. */
        track(work) {
            if (closing)
                return work;
            const tracked = work.then(() => undefined, () => undefined);
            inflight.add(tracked);
            void tracked.then(() => inflight.delete(tracked));
            return work;
        },
        dispose(release) {
            if (drained)
                return drained;
            closing = true;
            drained = (async () => {
                while (inflight.size > 0)
                    await Promise.all([...inflight]);
                await release();
            })();
            return drained;
        },
    };
}
/** Managed preset files are compared before writing; the host derives its standing generation from mtime+size. */
async function writeManagedFile(file, content) {
    const desired = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const existing = await readFile(file).catch(() => null);
    if (existing !== null && Buffer.compare(existing, desired) === 0)
        return false;
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, desired);
    await rename(temp, file);
    return true;
}
/** Compose one startup failure message that names the stage, the path and the cause. */
function describeStartupFailure(stage, detail, error) {
    const cause = error instanceof Error ? error.message : String(error);
    return `预设工作台初始化失败：${stage}（${detail}）：${cause}`;
}
/**
 * Minimal payload so the workbench can still mount and explain why the plugin
 * degraded instead of injecting. It deliberately carries no preset data.
 */
function degradedPayload(reason) {
    return {
        startupError: reason,
        revision: 0,
        presets: [],
        binding: { enabled: false },
        selectedPresetId: null,
        defaultPresetId: null,
        modeDefaultPresetId: null,
        modeDefaultName: null,
        modeDefaultPresets: {},
        subagentPresetMode: 'inherit',
        subagentPresetId: null,
        subagentPresetSince: 0,
        sidePresetMode: 'inherit',
        sidePresetId: null,
        sidePresetSince: 0,
        postToolPrefixMode: 'inherit',
        postToolPrefixText: '',
        deepseekSafetyCheck: 'omit',
        stripHarnessHeaders: false,
        deepseekBetaPrefix: false,
        prefixToolCalls: false,
        prefixOutputExtraction: false,
        prefixNonOfficialRemoveTools: true,
        outputExtractionTemplate: OUTPUT_EXTRACTION_PROMPT_TEMPLATE,
        presetMode: false,
        sessionMode: '',
        agentModes: [],
        autoEnableModes: [],
        dshSystemPromptText: '',
        toolCatalogs: {},
        mcpToolGroups: {},
        toolCatalogErrors: {},
        modeToolPolicies: {},
        sessionToolPolicy: null,
        toolGroups: [],
        toolPresets: [],
        modeToolSelections: {},
        sessionToolSelection: null,
        toolPresetRefCounts: {},
        unresolvedToolRefs: [],
        last: null,
        protocol: null,
    };
}
export async function apply(ctx, config = {}) {
    const sessionPresets = createSessionPresetBindings(ctx.sessions);
    const { autoBindingForSession, defaultRecordForSession, resolveSessionBinding } = sessionPresets;
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    const store = new PresetStore(resolve(config.dataFile ?? join(home, 'preset-enhance', 'state.json')));
    const presetRoot = resolve(config.agentPresetRoot ?? join(home, '.agent-presets'));
    // Claim availability before the first await so the generated st-preset mode can
    // never be mounted against a plugin that is not actually injecting.
    const releaseAvailability = markPresetEnhanceActive();
    ctx.effect(() => () => releaseAvailability(), 'preset-enhance: mode availability');
    // Regex rules run in a worker; stopping the plugin must not leave it running.
    ctx.effect(() => () => disposeRegexRunner(), 'preset-enhance: prompt regex runner');
    const lifecycle = createPluginLifecycle();
    const routed = new WeakSet();
    const snapshots = new RequestSnapshots();
    const compilations = new CompilationCache();
    // DSH 0.1.6 defaults the official connection to the Messages protocol, where the
    // assistant-prefix/toolcall compatibility bridge cannot apply. Observations are
    // recorded per session so the workbench can say so instead of pretending.
    const protocolObserver = createProtocolObserver();
    // 0.1.7 removed the official Chat Completions protocol and routes plain requests through
    // pi-ai, which rewrites system prompts; the plugin ships its own adapter so preset
    // ordering, the prefill bridge, DSML conversion and extraction keep a Chat wire format.
    /**
   * The public Chat root, unless the deployment points it elsewhere. This honours the same
   * $DEEPSEEK_BASE_URL the official adapter documents, so a full host request can be aimed at a
   * capture endpoint during verification; leaving it unset keeps the public API.
   */
    const chatModels = createChatModelCatalog(ctx, config);
    const chatFillMissingReasoning = () => {
        const setting = config.chatFillMissingReasoning;
        return (typeof setting === 'boolean' ? setting : setting?.get?.()) !== false;
    };
    const chatConnection = () => {
        const baseURL = process.env.DEEPSEEK_BASE_URL?.trim();
        return resolveChatConnection({ ...(baseURL ? { baseURL } : {}), models: chatModels.models(),
            fillMissingReasoning: chatFillMissingReasoning() });
    };
    // The upload cache is owner-private and lives next to the plugin's own state file; the
    // index is keyed by a hash of the endpoint and key, so no credential reaches disk.
    const chatFiles = new DeepSeekFileStore({ indexPath: deepSeekFilesIndexPath(store.file) });
    const chatErrorFactory = await resolveHostErrorFactory();
    const chatAttribution = await resolveHostAttribution();
    const chatAdapter = createDeepSeekChatAdapter({
        connection: chatConnection,
        refreshModels: chatModels.refresh,
        resolveFiles: () => chatFiles,
        ...(chatErrorFactory ? { createError: chatErrorFactory } : {}),
        ...(chatAttribution ? { attributionHeaders: chatAttribution } : {}),
        resolveApiKey: async () => resolveChatApiKey(ctx, config.chatApiKeyEnv ?? DEFAULT_CHAT_API_KEY_ENV),
        // Images keep going through the host's attachment service: we only turn the
        // retained references into the bytes the provider request needs.
        resolveRequestImages: async (options, signal) => buildRequestImages(ctx, chatConnection, options, signal),
        resolveImageAccess: ref => imageAccessOf(ctx, ref),
    });
    const disposeChatAdapter = ctx.llm?.registerAdapter?.([DEEPSEEK_CHAT_PROVIDER_ID], chatAdapter);
    // The in-app official-request switch is parked behind an explicit opt-in; the shipped
    // default leaves the host's own protocol behaviour untouched.
    const deepSeekBeta = installDeepSeekBetaBridge(ctx, {
        observer: protocolObserver, reroute: config.reroute === true, managedLifecycle: true,
    });
    // Cordis runs disposers concurrently. This callback alone owns bridge teardown,
    // keeping it available until every tracked stream and queued write has settled.
    ctx.effect(() => async () => {
        await lifecycle.dispose(async () => {
            await store.close();
            disposeChatAdapter?.();
            deepSeekBeta.dispose();
            snapshots.close();
            compilations.clear();
        });
    }, 'preset-enhance: ordered teardown');
    // 0.1.7 declares agent presets through the registry; 0.1.6 materialised a mode file on
    // disk. Probe once and take whichever shape this host actually offers.
    const presetModeCapability = modeCapability(ctx);
    const presetMode = createPresetModeController(ctx, {
        description: '使用酒馆预设组织提示词，保留标准模式工具。先在预设工作台导入并选择预设，再新建对话，自动从首轮启用。',
    });
    // Startup is staged and names the failing stage together with its path. It must
    // Keep the recovery UI available even when initialization fails. A failed
    // stage degrades the plugin — the workbench still
    // mounts and reports the reason, request injection stays off, and user data is
    // never cleared as a recovery step.
    let startupError = null;
    let standard;
    if (!presetModeCapability.declarative) {
        // 0.1.6 only. A 0.1.7 host registers declarations instead of scanning a directory, and
        // 0.1.7-rc.1 re-added a readDocument with a different shape that REJECTS an unknown preset -
        // calling it there made activation depend on composition order, and its result is unused on
        // a declarative host anyway.
        try {
            standard = config.standardComposition ??
                (ctx.agentPresets?.readDocument ? (await ctx.agentPresets.readDocument('standard')).content : undefined);
        }
        catch (error) {
            startupError = describeStartupFailure('无法读取 standard 模式组成', `服务 agentPresets，模式目录 ${presetRoot}`, error);
        }
    }
    if (!startupError) {
        if (presetModeCapability.declarative) {
            // The registry owns the mode: no directory write, and the registration is released
            // with the rest of the plugin.
            try {
                if (!presetMode.standard())
                    throw new Error(presetModeCapability.reason || 'ctx.loader 中找不到 standard 模式声明');
                const registration = await presetMode.register();
                ctx.effect(() => async () => { await registration.dispose(); }, 'preset-enhance: preset mode registration');
            }
            catch (error) {
                startupError = describeStartupFailure('无法注册预设模式', 'agentPresets.register（声明式注册）', error);
            }
        }
        else {
            try {
                await ensurePresetAgentMode(presetRoot, standard);
            }
            catch (error) {
                startupError = describeStartupFailure('无法写入预设模式目录', join(presetRoot, AGENT_PRESET_ID), error);
            }
        }
    }
    if (!startupError && presetModeCapability.declarative && ctx.tools?.getAll && !ctx.tools.schemas) {
        const ptc = createPresetModeController(ctx, {
            standardId: 'ptc', id: PRESET_PTC_MODE_ID, name: '预设模式（PTC）', order: 5,
            description: '自动加载预设，使用 PTC 工具集。',
        });
        if (ptc.standard()) {
            try {
                await ptc.register();
                ctx.effect(() => () => ptc.dispose(), 'preset-enhance: PTC preset mode registration');
            }
            catch (error) {
                console.warn('preset-enhance: 无法注册预设模式（PTC）', error);
            }
        }
    }
    let policySnapshot = toolPolicySnapshot();
    let deepseekSafetyCheck = 'omit';
    let stripHarnessHeaders = false;
    if (!startupError) {
        try {
            const state = await store.read();
            policySnapshot = toolPolicySnapshot(state);
            deepseekSafetyCheck = state.deepseekSafetyCheck;
            stripHarnessHeaders = state.stripHarnessHeaders === true;
            // A locked file can still be read and used. A later actual commit can compact it.
            await store.maintain().catch(error => console.warn('preset-enhance: state maintenance failed', error));
        }
        catch (error) {
            startupError = describeStartupFailure('无法读取状态文件', `${store.file}（插件不会自动清空它，请修复或移走该文件后重新启用）`, error);
        }
    }
    if (startupError) {
        // Loaded but unable to inject: the preset mode must refuse to mount with this
        // exact reason rather than silently running without any preset.
        setPresetEnhanceUnavailableReason(startupError);
        releaseAvailability();
    }
    else {
        clearPresetEnhanceUnavailableReason();
    }
    const refreshPolicies = (state) => { policySnapshot = toolPolicySnapshot(state); };
    ctx.effect(() => store.observe(state => {
        refreshPolicies(state);
        deepseekSafetyCheck = state.deepseekSafetyCheck;
        stripHarnessHeaders = state.stripHarnessHeaders === true;
    }), 'preset-enhance: committed request settings');
    const templateRegistry = createTemplateRegistry(error => console.warn('preset-enhance: template catalog listener failed', error));
    ctx.effect(() => () => templateRegistry.close(), 'preset-enhance: template registry');
    const templateServiceAvailable = !startupError && typeof ctx.provide === 'function';
    if (templateServiceAvailable)
        ctx.provide(PRESET_TEMPLATES_SERVICE, templateRegistry.service);
    const spresetTools = createSPresetTools(ctx, async (agent) => {
        const session = agent.session;
        if (!session?.id || ctx.agents?.get(session.id) !== agent)
            return undefined;
        const state = await store.snapshot();
        refreshPolicies(state);
        const binding = resolveSessionBinding(state, session, session.id);
        const record = binding?.enabled ? state.presets.find(row => row.id === binding.presetId) : undefined;
        return record ? { id: record.id, preset: record.preset, characterId: binding?.characterId } : undefined;
    }, (agent, tool) => effectiveToolEnabled(policySnapshot, agent.session?.id, sessionModeId(agent.session), tool));
    const dshAssemblies = createDshAssemblyTracker(ctx, sessionModeId);
    const prefillTurn = trackPrefillTurns(ctx);
    if (!startupError)
        installToolRestrictions(ctx, () => policySnapshot, sessionModeId, agent => spresetTools.prepare(agent), dshAssemblies.capture);
    const tools = ctx.tools;
    if (tools?.guard && !startupError) {
        const guard = tools.guard.bind(tools);
        ctx.effect(() => guard((exec) => {
            const session = exec.agent?.session;
            if (!session)
                return;
            if (effectiveToolEnabled(policySnapshot, session.id, sessionModeId(session), exec.name) !== false)
                return;
            return `工具 ${exec.name} 已在预设工作台中关闭`;
        }), 'preset-enhance: tool policy guard');
    }
    const commands = ctx.commands;
    if (commands?.register && !startupError) {
        const register = commands.register.bind(commands);
        ctx.effect(() => register(presetCommand(store, sessionPresets)), 'preset-enhance: /preset');
    }
    async function* injectStream(options, next, onDispatch) {
        const dispatch = (source, onConverted, registry) => withRequestOptions(config.requestUserAgent, deepseekSafetyCheck, source, {
            stripHarnessHeaders,
            registry: registry ?? null,
            ...(typeof options.sessionId === 'string' && options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(onConverted ? { onConverted } : {}),
        });
        // A degraded startup never injects a partial preset: requests pass through untouched.
        if (startupError) {
            yield* dispatch(next);
            return;
        }
        const sessionId = options.sessionId;
        const session = sessionId ? ctx.sessions.get(sessionId) : undefined;
        if (routed.has(options) || options.purpose || !session || !sessionId) {
            yield* dispatch(next);
            return;
        }
        const templateCatalog = templateRegistry.service.list();
        const connectionInfo = sessionConnection(ctx, sessionId, options.provider);
        const modeId = sessionModeId(session);
        const exclusive = isPresetMode(modeId);
        const incoming = options.messages ?? [];
        const reply = spresetTools.takeReply(ctx.agents?.get(sessionId), incoming);
        if (reply !== undefined) {
            options.signal?.throwIfAborted();
            onDispatch();
            if (reply) {
                yield { type: 'block-start', index: 0, blockType: 'text' };
                yield { type: 'text-delta', index: 0, text: reply };
                yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
            }
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
        }
        const history = exclusive ? presetModeHistory(incoming) : incoming;
        const observed = catalogFromTools(options.tools);
        const initial = await store.snapshot();
        refreshPolicies(initial);
        const effectiveBinding = (state) => resolveSessionBinding(state, session, sessionId);
        const catalogChanged = observed.length > 0 && !sameCatalog(initial.toolCatalogs[modeId] ?? [], editableToolCatalog([initial.toolCatalogs, { [modeId]: observed }])[modeId]);
        let compiled = null;
        let requestState = initial;
        let requestRecord;
        // Resolver I/O must not hold the shared store's write queue.
        const dependencyKey = (state) => {
            const binding = effectiveBinding(state);
            return digest({ binding, mode: sessionModeId(session), record: state.presets.find(p => p.id === binding?.presetId), global: state.global,
                local: sessionVariables(state, sessionId, binding?.presetId)?.result.local, protocol: connectionProtocolFor(state, sessionConnection(ctx, sessionId, options.provider)),
                beta: state.deepseekBetaPrefix, postToolPrefixMode: state.postToolPrefixMode, postToolPrefixText: state.postToolPrefixText,
                prefixToolCalls: state.prefixToolCalls, prefixNonOfficialRemoveTools: state.prefixNonOfficialRemoveTools, prefixOutputExtraction: state.prefixOutputExtraction, forcePrefill: state.forcePrefill });
        };
        const initialBinding = effectiveBinding(initial);
        const needsPin = initialBinding !== undefined && !ownGet(initial.bindings, sessionId);
        const initialRecord = initial.presets.find(p => p.id === initialBinding?.presetId);
        const refs = initialRecord && templateBindings(initialRecord.preset, templateCatalog);
        const dynamic = initialBinding?.enabled && initialRecord && Object.values(refs ?? {}).some(ref => ref?.mode === 'linked-dynamic');
        const needsDsh = initialBinding?.enabled && initialRecord && !exclusive && dshSystemPromptEnabled(initialRecord.preset);
        const expectedDependency = dynamic || needsDsh ? dependencyKey(initial) : undefined;
        const dshSystemTemplate = needsDsh ? dshAssemblies.forRequest(options, modeId)
            ?? await lifecycle.track(readDshSystemTemplate(ctx, sessionId, modeId, options.signal, options)) : undefined;
        if (needsDsh && !dshSystemTemplate?.available && (Object.hasOwn(initialRecord.preset.dsh_system_prompt_templates ?? {}, modeId) || Object.hasOwn(initialRecord.preset.dsh_system_prompt_sections ?? {}, modeId)))
            throw new Error('当前无法读取 DSH 提示词服务，无法展开自定义模式模板');
        const preparedHistory = (preset) => exclusive || !dshSystemPromptEnabled(preset)
            ? presetModeHistory(history) : dshSystemTemplate?.available ? withoutDshPrompt(history) : history;
        let requestSettings;
        let prefixTarget = 'reasoning';
        const historyRevision = dynamic && session.deriveMessages ? digest(session.deriveMessages()) : undefined;
        const requestHistory = initialRecord ? preparedHistory(initialRecord.preset) : history;
        const prepare = (record, binding) => {
            const protocol = connectionProtocolFor(initial, connectionInfo);
            const compileOptions = { ...binding, local: sessionVariables(initial, sessionId, record.id)?.result.local, global: initial.global,
                dshSystemTemplate, forcePrefill: initial.forcePrefill };
            return prepareDynamicTemplates(templateRegistry, record.preset, requestHistory, {
                ...compileOptions, sessionId, presetId: record.id, mode: modeId, protocol, purpose: 'request', signal: options.signal, templateCatalog,
                prefill: { ...prefillTurn(options), enabled: (initial.deepseekBetaPrefix || initial.forcePrefill) &&
                        (connectionInfo?.protocol === 'chat-completions' || options.provider === DEEPSEEK_CHAT_PROVIDER_ID),
                    revision: initial.revision, target: record.preset.dsh_prefill_target === 'content' ? 'content' : 'reasoning',
                    bindingKey: digest({ binding: persistedBinding(binding), preset: record.preset, editVersion: record.editVersion, postToolPrefixMode: initial.postToolPrefixMode, postToolPrefixText: initial.postToolPrefixText }),
                    watch: invalidate => store.observe(current => {
                        if (dependencyKey(current) !== expectedDependency)
                            invalidate();
                    }),
                    tail: bodies => prefillTail(record.preset, requestHistory, { ...compileOptions, templateCatalog, dynamicBodies: bodies }) },
            });
        };
        const preparedTemplates = dynamic ? await lifecycle.track(prepare(initialRecord, initialBinding)) : undefined;
        const dynamicBodies = preparedTemplates?.bodies;
        if (initialBinding?.enabled || catalogChanged || needsPin) {
            const prepared = await lifecycle.track(store.transaction((current) => {
                preparedTemplates?.assertAvailable();
                if (expectedDependency !== undefined && (dependencyKey(current) !== expectedDependency ||
                    (historyRevision !== undefined && digest(session.deriveMessages()) !== historyRevision)))
                    throw new Error('动态解析期间预设、变量或会话已变化，请重新发送');
                let changed = false;
                if (observed.length > 0 && syncToolCatalog(current, modeId, observed))
                    changed = true;
                let binding = ownGet(current.bindings, sessionId);
                if (!binding) {
                    const automatic = autoBindingForSession(current, session);
                    if (automatic) {
                        binding = persistedBinding(automatic);
                        assign(current.bindings, sessionId, binding);
                        changed = true;
                    }
                }
                if (changed)
                    current.revision++;
                if (!binding?.enabled)
                    return { changed, current };
                const record = current.presets.find(p => p.id === binding.presetId);
                if (!record)
                    throw new Error('当前会话启用的预设不存在');
                const presetHistory = preparedHistory(record.preset);
                requestSettings = readRequestSettings(record.preset);
                prefixTarget = record.preset.dsh_prefill_target === 'content' ? 'content' : 'reasoning';
                const postToolPrefix = current.deepseekBetaPrefix && current.postToolPrefixMode === 'custom'
                    ? current.postToolPrefixText : undefined;
                const templateReferences = resolveTemplateBindings(record.preset, templateCatalog, new Set(getOrder(record.preset, binding.characterId).filter(item => item.enabled).map(item => item.identifier))).references;
                const protocol = connectionProtocolFor(current, connectionInfo);
                const forcePrefill = current.forcePrefill === true;
                const key = compilationKey(record.preset, presetHistory, { ...binding, postToolPrefix, dshSystemTemplate, forcePrefill }, protocol, templateReferences, dynamicBodies);
                const saved = ownGet(current.sessions, sessionId);
                const prior = saved?.presetId === record.id ? saved : undefined;
                const local = prior?.result.local ?? {};
                const global = current.global;
                const variables = digest({ local, global, replay: prior?.replay?.key });
                const hit = compilations.get(sessionId, record.id, key, variables);
                if (hit)
                    return { changed, current, record, compilation: hit, variables, hit: true };
                const replay = prior?.replay?.key === key ? prior.replay : undefined;
                const compiledResult = compilePreset(record.preset, presetHistory, {
                    ...binding, seed: key, local: replayMacros(local, replay?.local), global: replayMacros(global, replay?.global),
                    postToolPrefix, templateCatalog, dynamicBodies, dshSystemTemplate, forcePrefill,
                });
                options.signal?.throwIfAborted();
                // The host serializes the request with whichever protocol its connection uses, and
                // its Messages serializer keeps only the LAST leading system snapshot
                // (protocols/messages/serialize.ts:83-95: \`historySystem = text\` overwrites). Leading
                // preset system prompts are therefore merged into one ordered message in BOTH modes:
                // it is a no-op for a chat connection and for a preset with fewer than two leading
                // system prompts, and it is the only thing that keeps every preset prompt alive when
                // the chat path is reached by rerouting an official Messages request, because that
                // collapse already happened before the fetch bridge could reroute anything.
                const adapted = adaptPresetForMessages(compiledResult.messages);
                const messagesMode = protocol === 'messages';
                const result = messagesMode ? {
                    ...compiledResult,
                    messages: adapted.messages,
                    // No prefix flag exists on the Messages wire format: never claim one.
                    assistantPrefix: { active: false },
                } : { ...compiledResult, messages: adapted.messages };
                if (!replay) {
                    const localBefore = macroChanges(local, result.local);
                    const globalBefore = macroChanges(global, result.global);
                    if (localBefore || globalBefore || saved?.replay || (saved && saved.presetId !== record.id)) {
                        current.global = result.global;
                        assign(current.sessions, sessionId, { presetId: record.id, result: { local: result.local },
                            ...(localBefore || globalBefore ? { replay: { key, local: localBefore, global: globalBefore } } : {}) });
                        changed = true;
                    }
                }
                const compilation = {
                    key, at: new Date().toISOString(), presetId: record.id, result,
                    ...(messagesMode ? { protocolNotes: adapted.notes } : {}),
                };
                const committed = sessionVariables(current, sessionId, record.id);
                return { changed, current, record, compilation, variables: digest({
                        local: committed?.result.local ?? {}, global: current.global, replay: committed?.replay?.key,
                    }), hit: false };
            }, { shouldWrite: result => result.changed, signal: options.signal }));
            requestState = prepared.current;
            requestRecord = prepared.record;
            refreshPolicies(requestState);
            displayAvailability.sessionChanged(sessionId, prepared.current);
            if (prepared.compilation) {
                if (!prepared.hit)
                    compilations.set(sessionId, prepared.compilation, prepared.variables);
                compiled = prepared.compilation.result;
            }
        }
        const policy = effectiveToolPolicy(policySnapshot, sessionId, modeId, options.tools);
        const filteredTools = filterTools(options.tools, policy);
        const toolsChanged = (options.tools?.length ?? 0) !== filteredTools.length;
        const baseMessages = compiled?.messages ?? history;
        const { messages: compiledMessages, ptcPrompt } = attachPtc(modeId, incoming, baseMessages, filteredTools);
        // Preset context files are materialized per request. The compiled result carries their
        // identity only, so a cached per-session compilation never duplicates the bytes.
        // Check modality before admission so a text-only model never uploads or normalizes images it
        // cannot receive.
        const compiledImageCount = (compiledMessages ?? []).reduce((total, message) => total + (message.content ?? []).filter((block) => block?.type === PRESET_CONTEXT_BLOCK && block.kind === 'image').length, 0);
        if (compiledImageCount > 0)
            await assertImageInput(ctx, options);
        const context = compiled !== null && requestRecord !== undefined
            ? await materializePresetContext({
                preset: requestRecord.preset,
                messages: compiledMessages,
                assets: presetShareAssets(requestRecord),
                admission: presetContextAdmission(ctx),
                // Only our own adapter can upload bytes the attachment service never admitted.
                allowInline: options.provider === DEEPSEEK_CHAT_PROVIDER_ID,
            })
            : undefined;
        const messages = context === undefined ? compiledMessages : context.messages;
        preparedTemplates?.assertAvailable();
        options.signal?.throwIfAborted();
        if (context !== undefined && context.imageCount > 0)
            await assertImageInput(ctx, options);
        const messagesChanged = compiled !== null || messages !== options.messages;
        if (!toolsChanged && !messagesChanged) {
            onDispatch();
            yield* traceRequest(snapshots, sessionId, options, dispatch(next));
            return;
        }
        const spreset = compiled && requestRecord ? spresetSettings(requestRecord.preset) : undefined;
        // Never consume the program source as if it were a preset tool's arguments.
        const outputSettings = spreset?.OutputPreprocessing?.consumeToolCalls && filteredTools.some(t => t.name === 'run_code')
            ? { ...spreset, OutputPreprocessing: { ...spreset.OutputPreprocessing, consumeToolCalls: false } } : spreset;
        const request = routedRequest({ ...options, ...(requestSettings?.maxTokens ? { maxTokens: requestSettings.maxTokens } : {}) }, messages, filteredTools);
        // The compatibility bridge is chat-completions only: under the Messages mode it
        // must never arm, so an unadapted prefix is never sent.
        // `forcePrefill` is the manual fallback: when detection cannot see the prefill the workbench
        // can still ask for the compatibility path, and it implies the compatibility switch itself.
        const betaEnabled = requestState.deepseekBetaPrefix === true || requestState.forcePrefill === true;
        const assistantPrefill = compiled?.assistantPrefix?.active === true ||
            (compiled !== null && requestState.forcePrefill === true);
        const betaPrefix = connectionProtocolFor(requestState, connectionInfo) !== 'messages' &&
            betaEnabled && assistantPrefill;
        // Arm the fetch bridge only when this request actually carries an injected preset:
        // Endpoint and payload rewrites are limited to requests with presets.
        // The content key arms the assistant-prefix path, so it is only the plugin's own
        // trailing prefill; an empty key can never match a real assistant message and keeps
        // the bridge to the reroute/translation role for ordinary injected requests.
        const prefixKey = betaPrefix ? messageText(messages.at(-1)) : '';
        const releaseBeta = compiled !== null ? deepSeekBeta.activate(sessionId, prefixKey, {
            mode: connectionProtocolFor(requestState, connectionInfo),
            ...requestSettings,
            target: prefixTarget, ptcPrompt,
            fillMissingReasoning: chatFillMissingReasoning(),
            toolCalls: requestState.prefixToolCalls === true,
            removeNonOfficialTools: requestState.prefixNonOfficialRemoveTools !== false,
            extractOutput: requestState.prefixOutputExtraction === true,
        }) : undefined;
        routed.add(request);
        try {
            onDispatch();
            let convertedByBridge = false;
            const source = dispatch(() => ctx.llm.stream(request), converted => { convertedByBridge = converted; }, releaseBeta?.registry);
            const content = consumeSPresetStream(source, outputSettings, {
                provider: { source: request.provider, model: request.model },
                stream: requestSettings?.stream !== false,
            }, options.signal);
            const output = compiled !== null ? retainToolCallReasoning(content, () => convertedByBridge) : content;
            yield* traceRequest(snapshots, sessionId, request, output, compiled ? {
                warnings: [...compiled.warnings, ...(context?.warnings ?? [])],
                promptRegex: compiled.promptRegex,
            } : undefined);
        }
        finally {
            releaseBeta?.();
            routed.delete(request);
        }
    }
    ctx.on('llm/stream', async function* (options, next) {
        if (lifecycle.closing)
            throw new Error('插件正在停用，请稍后重试');
        let finish;
        lifecycle.track(new Promise(resolve => { finish = resolve; }));
        let dispatched = false;
        try {
            yield* injectStream(options, next, () => { dispatched = true; });
        }
        catch (error) {
            if (!dispatched && !routed.has(options) && !options.purpose && options.sessionId && !startupError)
                snapshots.preparationFailed(options.sessionId, error);
            throw error;
        }
        finally {
            finish();
        }
    });
    const displayAvailability = installDisplayConfig(ctx, store, () => !startupError && !lifecycle.closing, (state, sessionId) => {
        const session = ctx.sessions.get(sessionId);
        return resolveSessionBinding(state, session, sessionId) ?? defaultBinding(state, sessionModeId(session));
    });
    const assets = new Map([
        [BASE, ['web/index.html', 'text/html']],
        [`${BASE}/preset-picker.css`, ['web/preset-picker.css', 'text/css']],
        [`${BASE}/regex-editor.js`, ['web/regex-editor.js', 'text/javascript']],
        [`${BASE}/regex-worker.js`, ['web/regex-worker.js', 'text/javascript']],
        [`${BASE}/workbench-activity.js`, ['web/workbench-activity.js', 'text/javascript']],
        [`${BASE}/request-events.js`, ['web/request-events.js', 'text/javascript']],
        [`${BASE}/display-availability.js`, ['web/display-availability.js', 'text/javascript']],
        ...['display-regex', 'prompt-regex', 'macros', 'compaction', 'dsh-template-source'].map(file => [`${BASE}/regex/${file}.mjs`, [`lib/${file}.mjs`, 'text/javascript']]),
        [`${BASE}/spreset-tools.js`, ['web/spreset-tools.js', 'text/javascript']],
        [`${BASE}/dsh-template-editor.js`, ['web/dsh-template-editor.js', 'text/javascript']],
        [`${BASE}/disclosures.js`, ['web/disclosures.js', 'text/javascript']],
        [`${BASE}/scroll-state.js`, ['web/scroll-state.js', 'text/javascript']],
        [`${BASE}/editor.js`, ['web/editor.js', 'text/javascript']],
        [`${BASE}/tool-labels.js`, ['web/tool-labels.js', 'text/javascript']],
        [`${BASE}/context-attachments.js`, ['web/context-attachments.js', 'text/javascript']],
        [`${BASE}/context-attachments.css`, ['web/context-attachments.css', 'text/css']],
        [`${BASE}/editor.css`, ['web/editor.css', 'text/css']],
        // SPreset editor: its own page, script and stylesheet. The page URL stays /editor
        // because the workbench's own script already owns /editor.js.
        [`${BASE}/editor`, ['web/spreset.html', 'text/html']],
        [`${BASE}/spreset.js`, ['web/spreset.js', 'text/javascript']],
        [`${BASE}/spreset.css`, ['web/spreset.css', 'text/css']],
        [`${BASE}/plugin-templates.js`, ['web/plugin-templates.js', 'text/javascript']],
        [`${BASE}/plugin-templates.css`, ['web/plugin-templates.css', 'text/css']],
        [`${BASE}/request-preview.js`, ['web/request-preview.js', 'text/javascript']],
    ]);
    const reader = createPresetReader(ctx, async () => {
        if (startupError || lifecycle.closing)
            throw new Error('预设服务不可用');
        return await store.snapshot();
    }, (state, sessionId) => resolveSessionBinding(state, ctx.sessions.get(sessionId), sessionId), () => templateRegistry.service.list());
    ctx.effect(() => () => reader.close(), 'preset-enhance: read API cleanup');
    ctx.provide?.('presetReader', reader.service);
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PRESET_READ_BASE, handler: reader.handler }), 'preset-enhance: read API');
    if (ctx.tools?.register)
        ctx.effect(() => ctx.tools.register(reader.tool), 'preset-enhance: read tool');
    const templateEventClosers = new Set();
    ctx.effect(() => () => { for (const close of [...templateEventClosers])
        close(); }, 'preset-enhance: template event cleanup');
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path: `${BASE}/api/template-events`, handler: (req, res) => {
            if (req.method !== 'GET')
                return respond(res, 405, { error: 'Method not allowed' });
            if (lifecycle.closing || !templateServiceAvailable || !res.write)
                return respond(res, 503, { error: '模板通知不可用' });
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
            const send = (revision) => res.write(`data: ${JSON.stringify({ revision, display: displayAvailability.status() })}\n\n`);
            const unsubscribe = templateRegistry.service.subscribe(send);
            const unsubscribeDisplay = displayAvailability.subscribe(() => send(templateRegistry.service.list().revision));
            const timer = setInterval(() => res.write(': keepalive\n\n'), 25000);
            const close = () => { clearInterval(timer); unsubscribe(); unsubscribeDisplay(); templateEventClosers.delete(close); res.end(); };
            templateEventClosers.add(close);
            res.on?.('close', () => { clearInterval(timer); unsubscribe(); unsubscribeDisplay(); templateEventClosers.delete(close); });
            send(templateRegistry.service.list().revision);
        },
    }), 'preset-enhance: template event route');
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path: `${BASE}/api/templates`, handler: async (req, res) => {
            if (req.method !== 'GET')
                return respond(res, 405, { error: 'Method not allowed' });
            if (lifecycle.closing || !templateServiceAvailable)
                return respond(res, 503, {
                    error: startupError ?? (lifecycle.closing ? '插件正在停用，请稍后重试' : '宿主未提供模板服务注册能力'),
                });
            return respond(res, 200, templateCatalogWithFingerprints(templateRegistry.service.list()));
        },
    }), 'preset-enhance: template catalog route');
    const modeWatchers = new Set();
    ctx.on('agent-preset/selected', (sessionId) => {
        for (const watcher of modeWatchers)
            if (watcher.sessionId === sessionId)
                watcher.notify();
    });
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path: `${BASE}/api/request-events`, handler: (req, res) => {
            if (req.method !== 'GET')
                return respond(res, 405, { error: 'Method not allowed' });
            if (lifecycle.closing || !res.write)
                return respond(res, 503, { error: '请求预览通知不可用' });
            const sessionId = new URL(String(req.url ?? ''), 'http://preset.local').searchParams.get('sessionId') ?? '';
            if (!sessionId || !ctx.sessions.get(sessionId))
                return respond(res, 400, { error: '需要当前会话' });
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
            const send = (id) => res.write(`data: ${JSON.stringify({ id })}\n\n`);
            let timer;
            const watcher = { sessionId, notify: () => res.write('event: mode\ndata: {}\n\n') };
            modeWatchers.add(watcher);
            const unsubscribe = snapshots.subscribe(sessionId, send, () => { clearInterval(timer); modeWatchers.delete(watcher); res.end(); });
            timer = setInterval(() => res.write(': keepalive\n\n'), 25000);
            res.on?.('close', () => { clearInterval(timer); modeWatchers.delete(watcher); unsubscribe(); });
            send(snapshots.latestId(sessionId) ?? '');
        },
    }), 'preset-enhance: request snapshot notifications');
    for (const [path, [file, mime]] of assets)
        ctx.effect(() => ctx.webServer.register({
            kind: 'exact', path,
            handler: async (req, res) => {
                if (req.method !== 'GET')
                    return respond(res, 405, { error: 'Method not allowed' });
                res.writeHead(200, {
                    'content-type': `${mime}; charset=utf-8`,
                    'cache-control': 'no-store',
                    // `img-src data:` carries the preset context-file thumbnails: they are inline base64 by
                    // design, so a strict `default-src 'self'` would render them blank.
                    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
                });
                res.end(await readFile(new URL(file, import.meta.url)));
            },
        }), `preset-enhance: ${path}`);
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path: `${BASE}/api`, handler: async (req, res) => {
            if (lifecycle.closing)
                return respond(res, 503, { error: '插件正在停用，请稍后重试' });
            // Writes are refused while degraded; GET still answers so the workbench can
            // mount and show the reason.
            if (startupError && req.method !== 'GET')
                return respond(res, 503, { error: startupError });
            try {
                const url = new URL(String(req.url ?? ''), 'http://preset.local');
                if (req.method === 'GET') {
                    let state;
                    try {
                        state = await store.snapshot();
                    }
                    catch (error) {
                        return respond(res, 200, degradedPayload(startupError ?? describeStartupFailure('无法读取状态文件', store.file, error)));
                    }
                    refreshPolicies(state);
                    const sessionId = url.searchParams.get('sessionId') ?? '';
                    const lastBinding = ownGet(state.bindings, sessionId);
                    const lastCompilation = lastBinding?.enabled ? compilations.latest(sessionId, lastBinding.presetId) : undefined;
                    const session = sessionId ? ctx.sessions.get(sessionId) : undefined;
                    const inputMode = url.searchParams.get('modeId') ?? '';
                    const liveMode = sessionModeId(session) || inputMode || ctx.agentPresets?.defaultId || '';
                    const fallback = !lastBinding ? autoBindingForSession(state, session, liveMode) : undefined;
                    if (url.searchParams.has('picker')) {
                        const mode = inputMode || liveMode;
                        const binding = lastBinding ?? autoBindingForSession(state, session, mode);
                        const presetId = (binding?.presetId ?? defaultRecord(state, mode)?.id) || null;
                        const picked = state.presets.find(record => record.id === (url.searchParams.get('presetId') ?? presetId));
                        const modes = await agentModeRows(ctx);
                        return respond(res, 200, {
                            revision: state.revision, sessionReady: !!session, mode: modes.find(row => row.id === mode)?.name ?? mode,
                            presets: state.presets.map(({ id, name }) => ({ id, name })),
                            presetId,
                            explicit: !!lastBinding, enabled: binding?.enabled ?? Boolean(presetId && !session && state.autoEnableModes.includes(mode)),
                            preview: picked ? presetPickerPreview(picked, binding?.presetId === picked.id ? binding : undefined, templateBindings(picked.preset, templateRegistry.service.list())) : null,
                        });
                    }
                    const modeDefault = defaultRecordForSession(state, session, liveMode);
                    let dshSystemTemplate;
                    try {
                        dshSystemTemplate = await readDshSystemTemplate(ctx, sessionId, liveMode);
                    }
                    catch (error) {
                        dshSystemTemplate = { available: false, modeId: liveMode, warnings: [String(error)] };
                    }
                    const connectionState = {
                        dshSystemTemplate,
                        revision: state.revision,
                        startupError,
                        deepseekSafetyCheck: state.deepseekSafetyCheck,
                        stripHarnessHeaders: state.stripHarnessHeaders === true,
                        modeDefaultPresetId: modeDefault?.id ?? null,
                        modeDefaultName: modeDefault?.name ?? null,
                        subagentPresetMode: state.subagentPresetMode,
                        subagentPresetId: state.subagentPresetId,
                        subagentPresetSince: state.subagentPresetSince,
                        sidePresetMode: state.sidePresetMode,
                        sidePresetId: state.sidePresetId,
                        sidePresetSince: state.sidePresetSince,
                        presetMode: isPresetMode(liveMode),
                        sessionMode: liveMode,
                        protocol: sessionId ? protocolObserver.last(sessionId) ?? null : null,
                        connectionChoice: connectionSelection(ctx, sessionId),
                        protocolNotes: lastCompilation?.protocolNotes ?? [],
                    };
                    if (url.searchParams.get('connectionOnly') === '1')
                        return respond(res, 200, connectionState);
                    const connectionInfo = sessionConnection(ctx, sessionId);
                    const modes = await agentModeRows(ctx);
                    const discovered = await discoverModeToolCatalogs(ctx, modes);
                    const catalogs = requestToolCatalogs(ctx, state, discovered.catalogs, sessionId);
                    return respond(res, 200, {
                        ...connectionState,
                        presets: state.presets,
                        binding: ownGet(state.bindings, sessionId) ?? fallback ?? { enabled: false },
                        selectedPresetId: state.selectedPresetId ?? defaultRecord(state)?.id ?? null,
                        postToolPrefixMode: state.postToolPrefixMode,
                        postToolPrefixText: state.postToolPrefixText,
                        deepseekBetaPrefix: state.deepseekBetaPrefix === true,
                        forcePrefill: state.forcePrefill === true,
                        prefixToolCalls: state.prefixToolCalls === true,
                        prefixOutputExtraction: state.prefixOutputExtraction === true,
                        prefixNonOfficialRemoveTools: state.prefixNonOfficialRemoveTools !== false,
                        outputExtractionTemplate: OUTPUT_EXTRACTION_PROMPT_TEMPLATE,
                        modeDefaultPresets: state.modeDefaultPresets,
                        agentModes: modes,
                        autoEnableModes: state.autoEnableModes,
                        dshSystemPromptText: dshSystemPromptText(session?.deriveMessages?.() ?? []),
                        toolCatalogs: catalogs,
                        mcpToolGroups: mcpToolGroups(catalogs),
                        toolCatalogErrors: discovered.errors,
                        modeToolPolicies: state.modeToolPolicies,
                        sessionToolPolicy: sessionId ? ownGet(state.sessionToolPolicies, sessionId) ?? null : null,
                        toolGroups: state.toolGroups,
                        toolPresets: state.toolPresets,
                        // SPreset editor library: the editor's own collection, unrelated to presets.
                        sPresetLibrary: state.sPresetLibrary,
                        // Editor-side entry locks, keyed by preset id.
                        sPresetEditor: state.sPresetEditor,
                        modeToolSelections: state.modeToolSelections,
                        sessionToolSelection: sessionId ? ownGet(state.sessionToolSelections, sessionId) ?? null : null,
                        toolPresetRefCounts: presetReferenceCounts(state),
                        unresolvedToolRefs: unresolvedToolRefs(state, catalogs),
                        last: lastCompilation ?? null,
                        protocolMode: state.protocolMode,
                        connection: connectionInfo,
                        // Editors use this to warn before an image reaches a text-only model.
                        imageSupport: await imageSupportOf(ctx, sessionId),
                        protocolSwitched: Boolean(sessionId && protocolObserver.last(sessionId)?.switchedFrom),
                        protocolMismatch: presetProtocolMismatch(state, sessionId, (lastBinding ?? fallback)?.enabled === true, protocolObserver, connectionInfo),
                    });
                }
                if (req.method !== 'POST')
                    return respond(res, 405, { error: 'Method not allowed' });
                if (!String(req.headers['content-type'] ?? '').startsWith('application/json'))
                    throw new Error('需要 application/json');
                if (req.headers.origin && new URL(String(req.headers.origin)).host !== req.headers.host)
                    throw new Error('拒绝跨来源写入');
                const body = await readJson(req);
                if (body.action === 'dsh-system-template') {
                    const sessionId = String(body.sessionId ?? '');
                    const modeId = String(body.modeId ?? sessionModeId(ctx.sessions.get(sessionId)));
                    return respond(res, 200, await readDshSystemTemplate(ctx, sessionId, modeId));
                }
                if (body.action === 'request-snapshot') {
                    return respond(res, 200, { snapshot: snapshots.read(String(body.sessionId ?? url.searchParams.get('sessionId') ?? ''), body.snapshotId) });
                }
                if (body.action === 'template-select') {
                    const draft = validatePreset(body.preset);
                    const current = await store.read();
                    const locks = presetLocks(current.sPresetEditor, String(body.presetId ?? ''));
                    const result = selectTemplate(draft, templateRegistry.service.list(), body.selection ?? {}, locks);
                    validatePreset(result.preset);
                    return respond(res, 200, result);
                }
                if (body.action === 'preview') {
                    const sessionId = String(body.sessionId ?? '');
                    const current = await store.snapshot();
                    const session = ctx.sessions.get(sessionId);
                    const mode = sessionModeId(session) || (!session ? String(body.modeId ?? '') : '') || ctx.agentPresets?.defaultId || '';
                    const connection = sessionConnection(ctx, sessionId);
                    const protocol = connectionProtocolFor(current, connection);
                    const incoming = session?.deriveMessages?.() ?? [];
                    let history = previewHistory(incoming, mode, body);
                    const controller = new AbortController();
                    res.on?.('close', () => controller.abort(new Error('预览已取消')));
                    const dshSystemTemplate = !isPresetMode(mode) && dshSystemPromptEnabled(body.preset)
                        ? await readDshSystemTemplate(ctx, sessionId, mode, controller.signal) : undefined;
                    if (!isPresetMode(mode) && dshSystemPromptEnabled(body.preset) && !dshSystemTemplate?.available && (Object.hasOwn(body.preset.dsh_system_prompt_templates ?? {}, mode) || Object.hasOwn(body.preset.dsh_system_prompt_sections ?? {}, mode)))
                        throw new Error('当前无法读取 DSH 提示词服务，无法展开自定义模式模板');
                    if (dshSystemTemplate?.available)
                        history = withoutDshPrompt(history);
                    const requestSettings = readRequestSettings(validatePreset(body.preset));
                    const options = { ...body.options, dshSystemTemplate, local: sessionVariables(current, sessionId, body.presetId ?? ownGet(current.bindings, sessionId)?.presetId)?.result.local, global: current.global,
                        postToolPrefix: current.deepseekBetaPrefix && current.postToolPrefixMode === 'custom' ? current.postToolPrefixText : undefined };
                    const catalog = templateRegistry.service.list();
                    const prepared = await prepareDynamicTemplates(templateRegistry, validatePreset(body.preset), history, {
                        ...options, sessionId, presetId: body.presetId, mode, protocol, purpose: 'preview', signal: controller.signal, templateCatalog: catalog,
                        prefill: { phase: 'preview', target: body.preset.dsh_prefill_target === 'content' ? 'content' : 'reasoning',
                            revision: current.revision, enabled: (current.deepseekBetaPrefix || current.forcePrefill) &&
                                (connection?.protocol === 'chat-completions' || connectionSelection(ctx, sessionId).provider === DEEPSEEK_CHAT_PROVIDER_ID),
                            allowPreview: body.resolveExternalPrefill === true,
                            tail: bodies => prefillTail(body.preset, history, { ...options, templateCatalog: catalog, dynamicBodies: bodies, forcePrefill: current.forcePrefill }) },
                    });
                    prepared.assertAvailable();
                    const references = resolveTemplateBindings(body.preset, prepared.catalog, new Set(getOrder(body.preset, options.characterId).filter(i => i.enabled).map(i => i.identifier))).references;
                    const key = compilationKey(body.preset, history, { ...options, forcePrefill: current.forcePrefill }, protocol, references, prepared.bodies);
                    const compiled = compilePreset(body.preset, history, { ...options, seed: key, templateCatalog: prepared.catalog, dynamicBodies: prepared.bodies, dshSystemTemplate, forcePrefill: current.forcePrefill === true });
                    const selection = connectionSelection(ctx, sessionId);
                    const provider = selection.provider ?? connection?.provider ?? '';
                    const agent = ctx.agents?.get(sessionId);
                    const scopedTools = agent?.ctx?.tools;
                    const agentTools = scopedTools?.schemas || scopedTools?.getAll ? readToolSchemas(scopedTools, agent) : undefined;
                    const tools = filterTools(agentTools ?? [], effectiveToolPolicy(toolPolicySnapshot(current), sessionId, mode, agentTools));
                    const adapted = adaptPresetForMessages(compiled.messages);
                    const { messages, ptcPrompt } = attachPtc(mode, incoming, adapted.messages, tools);
                    const result = { ...compiled, messages,
                        ...(protocol === 'messages' ? { assistantPrefix: { active: false }, warnings: [...compiled.warnings, ...adapted.notes] } : {}) };
                    let callConfig = { provider, model: selection.model ?? '', reasoningEffort: selection.reasoningEffort ?? undefined };
                    if (ctx.llm.resolveCallConfig && provider === DEEPSEEK_CHAT_PROVIDER_ID) {
                        callConfig = await ctx.llm.resolveCallConfig(callConfig, controller.signal);
                    }
                    const request = { ...callConfig, ...(requestSettings.maxTokens ? { maxTokens: requestSettings.maxTokens } : {}),
                        sessionId, messages: result.messages, ...(tools.length ? { tools } : {}) };
                    let raw = JSON.stringify(request), source = 'adapter-input';
                    if (provider === DEEPSEEK_CHAT_PROVIDER_ID) {
                        try {
                            const config = chatConnection();
                            const wire = serializeRequest(request, { thinking: config.thinking, reasoningEffort: config.reasoningEffort,
                                fillMissingReasoning: config.fillMissingReasoning });
                            const prefillActive = result.assistantPrefix.active === true || current.forcePrefill === true;
                            const content = (current.deepseekBetaPrefix === true || current.forcePrefill === true) && prefillActive
                                ? messageText(result.messages.at(-1)) : '';
                            const registry = new Map([[sessionId, new Map([[content, { count: 1, ...requestSettings, ptcPrompt, mode: 'chat-completions', target: body.preset.dsh_prefill_target === 'content' ? 'content' : 'reasoning', fillMissingReasoning: config.fillMissingReasoning, toolCalls: current.prefixToolCalls === true,
                                                removeNonOfficialTools: current.prefixNonOfficialRemoveTools !== false, extractOutput: current.prefixOutputExtraction === true }]])]]);
                            const rewritten = rewriteDeepSeekPrefixFetch(config.baseURL + '/chat/completions', {
                                method: 'POST', headers: { 'x-deepseek-harness-session-id': sessionId }, body: JSON.stringify(wire),
                            }, [registry]);
                            const outgoing = withDeepSeekSafetyCheck(rewritten.input, rewritten.init, current.deepseekSafetyCheck);
                            raw = String((outgoing ?? rewritten.init).body ?? JSON.stringify(wire));
                            source = 'draft-wire';
                        }
                        catch {
                            result.warnings.push('附件或适配器需要发送阶段准备；当前预览为适配器输入，实际发送后可查看最终 Raw');
                        }
                    }
                    else
                        result.warnings.push('当前适配器未提供纯序列化预览；显示适配器输入，实际发送后可查看最终 Raw');
                    if (!agentTools)
                        result.warnings.push('当前会话工具范围尚未建立；以发送时的工具列表为准');
                    if (!isPresetMode(mode) && dshSystemPromptEnabled(body.preset) && !dshSystemTemplate?.available)
                        result.warnings.push('当前无法读取 DSH 提示词服务；宿主提示词以实际请求为准');
                    if (mode === PRESET_PTC_MODE_ID)
                        result.warnings.push('PTC 工具说明按发送时的工具集合生成，以实际请求为准');
                    return respond(res, 200, { ...result, raw, source, snapshotId: randomUUID(), displayMessages: previewMessages(JSON.parse(raw), messageOrigins(result.messages)),
                        previewHistoryIds: history.map(m => m.id), at: new Date().toISOString() });
                }
                if (body.action === 'prefill-inspect') {
                    const preset = validatePreset(body.preset);
                    const order = getOrder(preset, body.options?.characterId).filter(i => i.enabled);
                    const ids = new Set(order.map(i => i.identifier));
                    const catalog = templateRegistry.service.list();
                    const bindings = templateBindings(preset, catalog);
                    const dynamic = Object.entries(bindings).some(([id, ref]) => ids.has(id) && ref?.mode === 'linked-dynamic');
                    // Entries that produce no message never become the final message, so an empty marker or a
                    // blank prompt at the end of the order must not hide an assistant prefill in front of it.
                    const role = lastContentRole(preset, body.options?.characterId, body.options?.markers);
                    const ref = bindings[DYNAMIC_PREFILL_ID];
                    const externalPrefill = ids.has(DYNAMIC_PREFILL_ID) && ref?.mode === 'linked-dynamic' &&
                        catalog.providers.some(provider => provider.providerId === ref.providerId &&
                            provider.templates.some(template => template.id === ref.templateId && template.version === ref.templateVersion && template.dynamic?.prefill));
                    return respond(res, 200, { pending: dynamic, externalPrefill, assistantPrefix: { active: !!preset.assistant_prefill?.trim() || role === 'assistant' } });
                }
                // The workbench test box. Regular expressions, the placement/depth plan and the macro engine
                // all come from the same modules a request uses; nothing returns or logs the chat text.
                if (body.action === 'regex-test')
                    return respond(res, 200, regexTestResult(body));
                // SPreset editor library: its own collection in the state file, never inside a preset.
                if (body.action === 'library-save') {
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        const result = saveLibraryEntry(current.sPresetLibrary, body.entry);
                        current.sPresetLibrary = result.library;
                        current.revision++;
                        return { revision: current.revision, entry: result.entry, created: result.created, entries: result.library.entries };
                    }));
                }
                if (body.action === 'library-delete') {
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        const result = deleteLibraryEntry(current.sPresetLibrary, body.id);
                        if (!result.removed)
                            throw new Error('资源库条目不存在');
                        current.sPresetLibrary = result.library;
                        current.revision++;
                        return { revision: current.revision, entries: result.library.entries };
                    }));
                }
                if (body.action === 'library-restore-templates') {
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        current.sPresetLibrary = restoreDefaultTemplates(current.sPresetLibrary);
                        current.revision++;
                        return { revision: current.revision, entries: current.sPresetLibrary.entries };
                    }));
                }
                // SPreset editor entry locks. They live in the plugin state (never in the preset) and are
                // an editor-side guard only: the request path neither reads nor acts on them.
                if (body.action === 's-preset-lock') {
                    const lockPresetId = typeof body.presetId === 'string' ? body.presetId : '';
                    const identifier = typeof body.identifier === 'string' ? body.identifier : '';
                    if (!lockPresetId)
                        throw new Error('缺少预设 ID');
                    if (!identifier)
                        throw new Error('缺少条目 ID');
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        current.sPresetEditor = setPresetLock(current.sPresetEditor, lockPresetId, identifier, body.locked === true);
                        current.revision++;
                        return { revision: current.revision, locks: presetLocks(current.sPresetEditor, lockPresetId) };
                    }));
                }
                // Read-only view of one draft preset's extensions.SPreset block; regex verdicts come from
                // the shared prompt-regex engine, so the editor never re-implements channel/depth rules.
                if (body.action === 's-preset-plan') {
                    const preset = validatePreset(body.preset);
                    const depth = Number.isInteger(body.depth) ? body.depth : 0;
                    return respond(res, 200, summarizeSPreset(preset, depth));
                }
                if (body.action === 'export-package') {
                    const state = (await store.read());
                    if (body.revision !== state.revision)
                        throw new Error('预设已被其他窗口更新，请重新加载后再导出');
                    const record = state.presets.find(preset => preset.id === body.id);
                    const requested = typeof body.toolPresetId === 'string' ? body.toolPresetId : '';
                    const toolPresetId = requested && state.toolPresets.some(preset => preset.id === requested) ? requested : null;
                    const tools = toolPresetId ? exportToolsSection(state, toolPresetId) : record?.sharePackage?.tools;
                    return respond(res, 200, encodePresetPackage({
                        ...record, name: String(body.name || record?.name || '未命名预设').slice(0, 200),
                        preset: body.preset ?? record?.preset,
                    }, state, tools));
                }
                const needsModes = MODE_ACTIONS.has(body.action);
                const modeRows = needsModes ? await agentModeRows(ctx) : [];
                const knownModes = new Set(modeRows.map(mode => mode.id));
                const discovered = CATALOG_ACTIONS.has(body.action) ?
                    await discoverModeToolCatalogs(ctx, modeRows) : { catalogs: {}, errors: {} };
                if (body.action === 'select-connection') {
                    const provider = body.provider;
                    if (typeof provider !== 'string' || !provider)
                        throw new Error('缺少连接标识');
                    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
                    const choice = await selectConnection(ctx, provider, model, url.searchParams.get('sessionId') ?? '');
                    return respond(res, 200, { connectionChoice: choice });
                }
                if (body.action === 'save-connection-protocol') {
                    const protocol = body.protocol;
                    if (protocol !== 'chat-completions' && protocol !== 'messages')
                        throw new Error('连接协议无效');
                    // Re-read right before writing so the merge carries a fresh settings revision.
                    const connectionSessionId = url.searchParams.get('sessionId') ?? '';
                    const info = sessionConnection(ctx, connectionSessionId);
                    if (!info)
                        throw new Error('当前 DSH 未暴露可配置的连接，无法切换协议');
                    if (info.source !== 'settings')
                        throw new Error('当前 DSH 未提供设置服务，无法切换连接协议');
                    await writeConnectionProtocol(ctx, info, protocol);
                    const connectionInfo = sessionConnection(ctx, connectionSessionId);
                    return respond(res, 200, { connection: connectionInfo });
                }
                if (body.action === 'save-tool-groups') {
                    const state = (await store.read());
                    const catalogs = requestToolCatalogs(ctx, state, discovered.catalogs, url.searchParams.get('sessionId') ?? '');
                    const groups = normalizeToolGroups(body.groups, { catalogs, existing: state.toolGroups });
                    const warnings = unresolvedWarnings(unresolvedToolRefs({ toolGroups: groups }, catalogs));
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        current.toolGroups = groups;
                        current.revision++;
                        return { revision: current.revision, groups: current.toolGroups, warnings };
                    }));
                }
                if (body.action === 'save-tool-preset') {
                    if (!isRecord(body.preset))
                        throw new Error('工具预设必须是对象');
                    const state = (await store.read());
                    const requestedId = typeof body.id === 'string' && body.id ? body.id
                        : typeof body.preset.id === 'string' && body.preset.id ? body.preset.id : null;
                    const existing = requestedId ? state.toolPresets.find(preset => preset.id === requestedId) : undefined;
                    if (!existing && state.toolPresets.length >= TOOL_PRESET_LIMIT) {
                        throw new Error(`工具预设最多 ${TOOL_PRESET_LIMIT} 个`);
                    }
                    const preset = normalizeToolPreset({ ...body.preset, id: existing ? requestedId : null });
                    assertPresetGroupIds(preset, state.toolGroups);
                    const record = { ...preset, id: existing && requestedId ? requestedId : randomUUID() };
                    const warnings = unresolvedWarnings(unresolvedToolRefs({ toolPresets: [record] }, requestToolCatalogs(ctx, state, discovered.catalogs, url.searchParams.get('sessionId') ?? '')));
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        const index = current.toolPresets.findIndex(item => item.id === record.id);
                        if (index >= 0)
                            current.toolPresets[index] = record;
                        else
                            current.toolPresets.push(record);
                        current.revision++;
                        return { id: record.id, warnings };
                    }));
                }
                if (body.action === 'delete-tool-preset') {
                    const state = (await store.read());
                    if (!state.toolPresets.some(preset => preset.id === body.id))
                        throw new Error('请选择要删除的工具预设');
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        const index = current.toolPresets.findIndex(preset => preset.id === body.id);
                        if (index < 0)
                            throw new Error('请选择要删除的工具预设');
                        current.toolPresets.splice(index, 1);
                        const { modes, sessions } = resetPresetSelections(current, body.id);
                        current.revision++;
                        return { id: body.id, modes, sessions };
                    }));
                }
                if (body.action === 'select-tool-policy') {
                    const state = (await store.read());
                    let key;
                    let id;
                    let selection;
                    if (body.scope === 'mode') {
                        if (typeof body.modeId !== 'string' || !knownModes.has(body.modeId))
                            throw new Error('请选择有效的 DSH 模式');
                        key = 'modeToolSelections';
                        id = body.modeId;
                        selection = normalizeToolSelection(body.selection, 'mode');
                    }
                    else if (body.scope === 'session') {
                        const session = typeof body.sessionId === 'string' ? ctx.sessions.get(body.sessionId) : undefined;
                        if (!session)
                            throw new Error('缺少有效的会话 ID');
                        key = 'sessionToolSelections';
                        id = body.sessionId;
                        selection = normalizeToolSelection(body.selection, 'session');
                    }
                    else {
                        throw new Error('未知的工具策略范围');
                    }
                    if (selection.kind === 'preset' &&
                        !state.toolPresets.some(preset => preset.id === selection.presetId)) {
                        throw new Error('请选择有效的工具预设');
                    }
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        assign(current[key], id, selection);
                        current.revision++;
                        return { selection };
                    }));
                }
                if (body.action === 'save-mode-tools') {
                    if (typeof body.modeId !== 'string' || !knownModes.has(body.modeId))
                        throw new Error('请选择有效的 DSH 模式');
                    const state = (await store.read());
                    const catalogs = requestToolCatalogs(ctx, state, discovered.catalogs, url.searchParams.get('sessionId') ?? '');
                    const policy = validateToolPolicy(body.policy, catalogs[body.modeId]);
                    const selection = { kind: 'custom' };
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        assign(current.modeToolPolicies, body.modeId, policy);
                        assign(current.modeToolSelections, body.modeId, selection);
                        current.revision++;
                        return { modeId: body.modeId, selection, revision: current.revision };
                    }));
                }
                if (body.action === 'save-session-tools') {
                    const session = typeof body.sessionId === 'string' ? ctx.sessions.get(body.sessionId) : undefined;
                    if (!session)
                        throw new Error('缺少有效的会话 ID');
                    const modeId = sessionModeId(session);
                    if (!knownModes.has(modeId))
                        throw new Error('当前会话没有可识别的 DSH 模式');
                    const inherit = body.inherit === true;
                    const state = (await store.read());
                    const catalogs = requestToolCatalogs(ctx, state, discovered.catalogs, body.sessionId);
                    const policy = inherit ? null : validateToolPolicy(body.policy, catalogs[modeId]);
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        if (inherit) {
                            delete current.sessionToolPolicies[body.sessionId];
                            delete current.sessionToolSelections[body.sessionId];
                        }
                        else {
                            assign(current.sessionToolPolicies, body.sessionId, policy);
                            assign(current.sessionToolSelections, body.sessionId, { kind: 'custom' });
                        }
                        current.revision++;
                        return { inherited: inherit, revision: current.revision };
                    }));
                }
                if (body.action === 'import-package-tools') {
                    const state = (await store.read());
                    const record = state.presets.find(preset => preset.id === body.id);
                    if (!record)
                        throw new Error('请选择带有工具配置的预设包');
                    if (!record.sharePackage?.tools)
                        throw new Error('该预设包不包含工具配置');
                    const plan = remapToolPackage(record.sharePackage.tools, state, {
                        catalogs: requestToolCatalogs(ctx, state, discovered.catalogs, url.searchParams.get('sessionId') ?? ''),
                    });
                    if (body.dryRun === true) {
                        return respond(res, 200, {
                            applied: false, stats: plan.stats, groups: plan.tools.groups, presets: plan.tools.presets,
                        });
                    }
                    return respond(res, 200, await store.transaction((current) => {
                        assertRevision(current, body);
                        current.toolGroups.push(...plan.tools.groups);
                        current.toolPresets.push(...plan.tools.presets);
                        current.revision++;
                        return { applied: true, stats: plan.stats, groups: plan.tools.groups, presets: plan.tools.presets };
                    }));
                }
                const result = await store.transaction((state) => {
                    assertRevision(state, body);
                    // A global preset change made inside a conversation also applies there.
                    // The sidebar has no session context, and other bindings stay pinned.
                    const selectPreset = (record) => {
                        const sessionId = body.sessionId ?? url.searchParams.get('sessionId');
                        if (sessionId) {
                            const session = ctx.sessions.get(sessionId);
                            if (!session)
                                throw new Error('缺少有效的会话 ID');
                            const previous = resolveSessionBinding(state, session, sessionId);
                            validateBinding(state, { sessionId, binding: {
                                    ...previous,
                                    enabled: previous?.enabled ?? false,
                                    presetId: record.id,
                                    characterId: previous?.presetId === record.id ? previous.characterId : null,
                                } });
                        }
                        state.selectedPresetId = record.id;
                        state.defaultPresetId = record.id;
                        state.revision++;
                        return { id: record.id, revision: state.revision,
                            ...(sessionId ? { binding: ownGet(state.bindings, sessionId) } : {}) };
                    };
                    if (body.action === 'save' || body.action === 'import') {
                        // Two editors can hold the same preset; a caller that supplies the revision it started
                        // from must not silently overwrite changes another window already committed.
                        if (body.action === 'save' && body.revision !== undefined)
                            assertRevision(state, body);
                        const imported = body.action === 'import' ? decodePresetDocument(body.document, String(body.name || '未命名预设')) : null;
                        if (imported?.preset.dsh_spreset_tools_enabled === true)
                            imported.preset.dsh_spreset_tools_enabled = false;
                        validatePreset(imported?.preset ?? body.preset);
                        // The SPreset editor asks for the settings mirror; every other caller saves verbatim.
                        const source = imported?.preset ?? body.preset;
                        const mirrored = body.mirrorSPreset === true ? syncSPresetMirror(source) : { preset: source, changed: false };
                        const old = body.action === 'save' ? state.presets.find(p => p.id === body.id) : undefined;
                        if (body.action === 'save' && body.baseVersion !== undefined &&
                            ((body.id && !old) || body.baseVersion !== (old?.editVersion ?? null)))
                            throw new Error('当前预设已有其他修改，请保留草稿并重新载入后合并');
                        const record = {
                            ...old,
                            ...imported,
                            id: old?.id ?? randomUUID(),
                            name: String(imported?.name || body.name || '未命名预设').slice(0, 200),
                            editVersion: randomUUID(),
                            preset: mirrored.preset,
                        };
                        const prefillApplied = !!imported?.sharePackage?.prefill;
                        if (prefillApplied)
                            applyPackagePrefill(state, record);
                        const extractionTemplateAdded = imported ? ensurePackageExtractionTemplate(record.preset, state.prefixOutputExtraction === true, !prefillApplied) : false;
                        if (old) {
                            state.presets[state.presets.indexOf(old)] = record;
                            repairOrderGroups(state, [record]);
                        }
                        else
                            state.presets.push(record);
                        // Deleted prompt bodies must not leave editor guards attached to stale identifiers.
                        const promptIds = new Set(record.preset.prompts.map((prompt) => prompt.identifier));
                        for (const identifier of presetLocks(state.sPresetEditor, record.id)) {
                            if (!promptIds.has(identifier))
                                state.sPresetEditor = setPresetLock(state.sPresetEditor, record.id, identifier, false);
                        }
                        return { ...selectPreset(record), editVersion: record.editVersion, prefillApplied, extractionTemplateAdded };
                    }
                    if (body.action === 'delete-preset') {
                        const index = state.presets.findIndex(preset => preset.id === body.id);
                        if (index < 0)
                            throw new Error('请选择要删除的已保存预设');
                        const [removed] = state.presets.splice(index, 1);
                        const fallback = state.presets.find(preset => preset.id === state.selectedPresetId) ??
                            state.presets.find(preset => preset.id === state.defaultPresetId) ??
                            fallbackPreset(state, index);
                        if (state.selectedPresetId === removed.id)
                            state.selectedPresetId = fallback?.id ?? null;
                        if (state.defaultPresetId === removed.id)
                            state.defaultPresetId = fallback?.id ?? null;
                        for (const [modeId, presetId] of Object.entries(state.modeDefaultPresets)) {
                            if (presetId === removed.id)
                                delete state.modeDefaultPresets[modeId];
                        }
                        if (state.subagentPresetMode === 'preset' && state.subagentPresetId === removed.id) {
                            state.subagentPresetMode = 'inherit';
                            state.subagentPresetId = null;
                            state.subagentPresetSince = 0;
                        }
                        if (state.sidePresetMode === 'preset' && state.sidePresetId === removed.id) {
                            state.sidePresetMode = 'inherit';
                            state.sidePresetId = null;
                            state.sidePresetSince = 0;
                        }
                        for (const [sessionId, binding] of Object.entries(state.bindings)) {
                            if (binding?.presetId !== removed.id)
                                continue;
                            assign(state.bindings, sessionId, {
                                ...binding,
                                enabled: !!fallback && binding.enabled === true,
                                presetId: fallback?.id ?? '',
                                characterId: null,
                            });
                        }
                        for (const [sessionId, cached] of Object.entries(state.sessions)) {
                            if (cached?.presetId === removed.id)
                                delete state.sessions[sessionId];
                        }
                        state.revision++;
                        return { id: fallback?.id ?? null };
                    }
                    if (body.action === 'set-deepseek-safety-check') {
                        const level = body.level;
                        if (level !== 'omit' && level !== 'low' && level !== 'high')
                            throw new Error('请选择不传、low 或 high');
                        state.deepseekSafetyCheck = level;
                        state.revision++;
                        return { revision: state.revision, level };
                    }
                    if (body.action === 'set-strip-harness-headers') {
                        if (typeof body.enabled !== 'boolean')
                            throw new Error('请求头移除开关值无效');
                        state.stripHarnessHeaders = body.enabled;
                        state.revision++;
                        return { revision: state.revision, enabled: state.stripHarnessHeaders };
                    }
                    if (body.action === 'set-default') {
                        const record = state.presets.find(p => p.id === body.id);
                        if (!record)
                            throw new Error('请先保存并选择预设');
                        return selectPreset(record);
                    }
                    if (body.action === 'select-preset') {
                        const record = state.presets.find(p => p.id === body.id);
                        if (!record)
                            throw new Error('请选择有效的预设');
                        return selectPreset(record);
                    }
                    if (body.action === 'apply-package-prefill') {
                        const record = state.presets.find(preset => preset.id === body.id);
                        if (!record?.sharePackage)
                            throw new Error('请选择带有接口设置的预设包');
                        applyPackagePrefill(state, record);
                        ensurePackageExtractionTemplate(record.preset, state.prefixOutputExtraction === true);
                        state.revision++;
                        return { id: record.id };
                    }
                    if (body.action === 'save-deepseek-beta') {
                        if (typeof body.enabled !== 'boolean')
                            throw new Error('预填充接口开关值无效');
                        if (body.toolCalls !== undefined) {
                            if (typeof body.toolCalls !== 'boolean')
                                throw new Error('工具调用处理开关值无效');
                            state.prefixToolCalls = body.toolCalls;
                        }
                        if (body.extractOutput !== undefined) {
                            if (typeof body.extractOutput !== 'boolean')
                                throw new Error('正文/工具调用提取开关值无效');
                            state.prefixOutputExtraction = body.extractOutput;
                        }
                        if (body.removeNonOfficialTools !== undefined) {
                            if (typeof body.removeNonOfficialTools !== 'boolean')
                                throw new Error('非官方接口工具移除开关值无效');
                            state.prefixNonOfficialRemoveTools = body.removeNonOfficialTools;
                        }
                        if (body.postToolPrefixMode !== undefined) {
                            if (!['inherit', 'custom'].includes(body.postToolPrefixMode))
                                throw new Error('工具调用后预填充模式无效');
                            state.postToolPrefixMode = body.postToolPrefixMode;
                        }
                        if (body.postToolPrefixText !== undefined) {
                            if (typeof body.postToolPrefixText !== 'string')
                                throw new Error('工具调用后预填充必须为文本');
                            state.postToolPrefixText = body.postToolPrefixText;
                        }
                        state.deepseekBetaPrefix = body.enabled;
                        if (body.forcePrefill !== undefined) {
                            if (typeof body.forcePrefill !== 'boolean')
                                throw new Error('强制启用预填充开关值无效');
                            state.forcePrefill = body.forcePrefill;
                        }
                        if (body.presetId) {
                            const record = state.presets.find(preset => preset.id === body.presetId);
                            if (!record)
                                throw new Error('请选择有效的已保存预设');
                            ensurePackageExtractionTemplate(record.preset, state.prefixOutputExtraction === true);
                            attachPrefillSettings(record, state);
                        }
                        state.revision++;
                        return {
                            revision: state.revision,
                            enabled: state.deepseekBetaPrefix,
                            forcePrefill: state.forcePrefill === true,
                            toolCalls: state.prefixToolCalls === true,
                            extractOutput: state.prefixOutputExtraction === true,
                            removeNonOfficialTools: state.prefixNonOfficialRemoveTools !== false,
                        };
                    }
                    if (body.action === 'save-protocol-mode') {
                        const mode = body.mode;
                        if (mode !== 'chat-completions' && mode !== 'messages')
                            throw new Error('协议模式无效');
                        state.protocolMode = mode;
                        state.revision++;
                        return { mode };
                    }
                    if (body.action === 'save-auto-modes') {
                        if (!Array.isArray(body.modes) || body.modes.some(id => typeof id !== 'string' || !knownModes.has(id))) {
                            throw new Error('自动启用模式列表包含未知模式');
                        }
                        const previous = new Set(state.autoEnableModes);
                        const selected = [...new Set([...AUTO_PRESET_MODE_IDS, ...body.modes])];
                        const now = Date.now();
                        for (const id of selected)
                            if (!previous.has(id))
                                state.autoEnableSince[id] = now;
                        for (const id of Object.keys(state.autoEnableSince))
                            if (!selected.includes(id))
                                delete state.autoEnableSince[id];
                        for (const id of AUTO_PRESET_MODE_IDS)
                            state.autoEnableSince[id] = 0;
                        state.autoEnableModes = selected;
                        state.revision++;
                        return { revision: state.revision, modes: selected };
                    }
                    if (body.action === 'save-mode-default') {
                        if (typeof body.modeId !== 'string' || !knownModes.has(body.modeId))
                            throw new Error('请选择有效的 DSH 模式');
                        if (body.presetId === null)
                            delete state.modeDefaultPresets[body.modeId];
                        else {
                            const preset = state.presets.find(record => record.id === body.presetId);
                            if (!preset)
                                throw new Error('请选择有效的预设');
                            assign(state.modeDefaultPresets, body.modeId, preset.id);
                        }
                        state.revision++;
                        return { revision: state.revision, modeDefaultPresets: state.modeDefaultPresets };
                    }
                    if (body.action === 'save-subagent-preset') {
                        return applyOriginPresetSave(state, body, 'Subagent', 'subagentPresetMode', 'subagentPresetId', 'subagentPresetSince');
                    }
                    if (body.action === 'save-side-preset') {
                        return applyOriginPresetSave(state, body, '/side', 'sidePresetMode', 'sidePresetId', 'sidePresetSince');
                    }
                    if (body.action === 'select-session-preset') {
                        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
                        const session = sessionId && ctx.sessions.get(sessionId);
                        if (!session)
                            throw new Error('当前会话尚未就绪，请重试');
                        const binding = resolveSessionBinding(state, session, sessionId);
                        if (body.presetId === null) {
                            delete state.bindings[sessionId];
                            if (binding?.presetId !== defaultRecordForSession(state, session)?.id)
                                delete state.sessions[sessionId];
                        }
                        else {
                            validateBinding(state, { sessionId, binding: {
                                    ...binding, presetId: body.presetId, enabled: true,
                                    characterId: binding?.presetId === body.presetId ? binding?.characterId : null,
                                } });
                        }
                        state.revision++;
                        return { revision: state.revision };
                    }
                    if (body.action === 'picker-update-prompt') {
                        const presetId = typeof body.presetId === 'string' ? body.presetId : '';
                        const oldIndex = presetId ? state.presets.findIndex(p => p.id === presetId) : -1;
                        if (oldIndex < 0)
                            throw new Error('找不到指定的预设');
                        const old = state.presets[oldIndex];
                        if (body.baseVersion !== undefined && body.baseVersion !== (old.editVersion ?? null)) {
                            throw new Error('当前预设已有其他修改，请刷新后重试');
                        }
                        const nextPreset = structuredClone(old.preset);
                        const templates = templateBindings(nextPreset, templateRegistry.service.list());
                        const kind = body.kind === 'prefill' ? 'prefill' : 'prompt';
                        if (kind === 'prefill') {
                            if (typeof body.content !== 'string')
                                throw new Error('预填充正文必须是文本');
                            nextPreset.assistant_prefill = body.content;
                        }
                        else {
                            const identifier = typeof body.identifier === 'string' ? body.identifier : '';
                            const prompt = nextPreset.prompts.find(p => p.identifier === identifier);
                            if (!prompt)
                                throw new Error('找不到指定的提示词条目');
                            const hasToggle = typeof body.enabled === 'boolean';
                            const hasPatch = body.patch !== undefined && body.patch !== null && typeof body.patch === 'object' && !Array.isArray(body.patch);
                            if (!hasToggle && !hasPatch)
                                throw new Error('缺少要更新的提示词字段');
                            if (hasToggle) {
                                if (!nextPreset.prompt_order?.length) {
                                    nextPreset.prompt_order = [{
                                            character_id: 100001,
                                            order: nextPreset.prompts.map(p => ({ identifier: p.identifier, enabled: p.enabled !== false })),
                                        }];
                                }
                                const characterId = body.characterId === undefined || body.characterId === '' ? null : body.characterId;
                                const group = resolveOrderGroup(nextPreset, characterId);
                                const orderItem = group?.order.find(item => item.identifier === identifier);
                                if (!orderItem)
                                    throw new Error('当前顺序表中找不到该提示词条目');
                                orderItem.enabled = body.enabled;
                            }
                            if (hasPatch) {
                                const linked = templates[identifier]?.mode === 'linked' || templates[identifier]?.mode === 'linked-dynamic';
                                if (identifier === 'chatHistory')
                                    throw new Error('chatHistory 标记不可编辑正文');
                                if (linked)
                                    throw new Error('已关联插件模板的条目请在工作台「插件模板」区管理');
                                if (prompt.marker && identifier !== DYNAMIC_PREFILL_ID)
                                    throw new Error('标记条目请在工作台编辑');
                                const patch = body.patch;
                                if (patch.name !== undefined) {
                                    if (typeof patch.name !== 'string')
                                        throw new Error('条目名称必须是文本');
                                    prompt.name = patch.name.slice(0, 200);
                                }
                                if (patch.content !== undefined) {
                                    if (typeof patch.content !== 'string')
                                        throw new Error('提示词正文必须是文本');
                                    prompt.content = patch.content;
                                }
                                if (identifier !== DYNAMIC_PREFILL_ID) {
                                    if (patch.role !== undefined)
                                        prompt.role = patch.role;
                                    if (patch.injection_position !== undefined)
                                        prompt.injection_position = patch.injection_position;
                                    if (patch.injection_depth !== undefined)
                                        prompt.injection_depth = patch.injection_depth;
                                    if (patch.injection_order !== undefined)
                                        prompt.injection_order = patch.injection_order;
                                }
                            }
                        }
                        validatePreset(nextPreset);
                        const record = { ...old, editVersion: randomUUID(), preset: nextPreset };
                        state.presets[oldIndex] = record;
                        state.revision++;
                        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
                        const binding = sessionId ? resolveSessionBinding(state, ctx.sessions.get(sessionId), sessionId) : undefined;
                        return {
                            revision: state.revision,
                            editVersion: record.editVersion,
                            preview: presetPickerPreview(record, binding?.presetId === record.id ? binding : undefined, templateBindings(record.preset, templateRegistry.service.list())),
                        };
                    }
                    if (body.action === 'bind') {
                        validateBinding(state, body);
                        state.revision++;
                        return { revision: state.revision, ok: true };
                    }
                    throw new Error('未知操作');
                });
                respond(res, 200, result);
            }
            catch (error) {
                respond(res, 400, { error: error instanceof Error ? error.message : String(error) });
            }
        },
    }), 'preset-enhance: API');
}
function prefillTail(preset, history, options) {
    return compilePreset(preset, history, { ...options, omitDynamicPrefill: true }).messages.at(-1)?.role;
}
function sessionVariables(state, sessionId, presetId) {
    const row = ownGet(state.sessions, sessionId);
    return row?.presetId === presetId ? row : undefined;
}
function messageText(message) {
    return message?.content?.filter(block => block.type === 'text').map(block => block.text).join('') ?? '';
}
function validateBinding(state, body) {
    if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 200) {
        throw new Error('缺少有效的会话 ID');
    }
    const record = state.presets.find(p => p.id === body.binding?.presetId);
    if (body.binding?.enabled && !record)
        throw new Error('请先保存并选择预设');
    if (record)
        getOrder(record.preset, body.binding.characterId);
    const values = body.binding?.values ?? {};
    const markers = body.binding?.markers ?? {};
    for (const map of [values, markers]) {
        if (!isRecord(map) || Object.values(map).some(value => typeof value !== 'string')) {
            throw new Error('角色变量和标记内容必须是文本映射');
        }
    }
    if (ownGet(state.bindings, body.sessionId)?.presetId !== record?.id)
        delete state.sessions[body.sessionId];
    assign(state.bindings, body.sessionId, {
        enabled: body.binding.enabled === true,
        presetId: record?.id ?? '',
        characterId: body.binding.characterId ?? null,
        values,
        markers,
    });
}
async function saveConversation(store, session, name) {
    if (name.length > 200)
        return { kind: 'error', text: '预设名称不能超过 200 个字符' };
    const prompts = [];
    for (const message of session.deriveMessages?.() ?? []) {
        // DSH also uses the user role for skill catalogs, clock updates and other host context.
        const source = message.source?.kind;
        if (source && source !== 'user' && source !== 'model')
            continue;
        const row = projectConversationMessage(message);
        if (!row?.text)
            continue;
        const number = prompts.length + 1;
        // Replaying a conversation must not execute macros supplied by either participant.
        const content = row.text.replace(/[{}]/g, '\\$&');
        if (content.length > 2_000_000 || number >= 2000) {
            return { kind: 'error', text: '会话超过预设条目或单条正文长度限制，未保存。' };
        }
        prompts.push({ identifier: 'dialogue-' + number, role: row.role, content,
            name: (row.role === 'user' ? '用户 ' : '助手 ') + number });
    }
    if (!prompts.length)
        return { kind: 'error', text: '当前会话没有可保存的对话正文。' };
    prompts.push({ identifier: 'chatHistory', name: '聊天记录', role: 'user', marker: true });
    const preset = validatePreset({ prompts, prompt_order: [{ character_id: 100001,
                order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }] });
    if (Buffer.byteLength(JSON.stringify(preset)) > 30 * 1024 * 1024) {
        return { kind: 'error', text: '会话超过预设编辑器大小限制，未保存。' };
    }
    const title = name || '会话 ' + new Date().toLocaleString('zh-CN', { hour12: false });
    return store.transaction(state => {
        if (state.presets.some(record => record.name === title)) {
            return { kind: 'error', text: '已有同名预设，请用 /preset save 其他名称 保存。' };
        }
        state.presets.push({ id: randomUUID(), editVersion: randomUUID(), name: title, preset, sessionSnapshot: true });
        state.revision++;
        return { kind: 'success', text: `已将 ${prompts.length - 1} 条正文保存为预设「${title}」，可在右侧栏选择使用。` };
    });
}
function presetCommand(store, { resolveSessionBinding, defaultRecordForSession }) {
    return {
        name: 'preset',
        description: '切换预设注入、查看状态或将当前会话保存为预设',
        input: { hint: '[on|off|status|save [名称]]' },
        handler: async (invocation) => {
            const raw = String(invocation.rawInput ?? '').trim();
            const save = /^save(?:\s+(.+))?$/i.exec(raw);
            if (save)
                return saveConversation(store, invocation.agent.session, save[1] ?? '');
            const input = raw.toLowerCase();
            if (!['', 'on', 'off', 'status'].includes(input)) {
                return { kind: 'error', text: '用法：/preset [on|off|status|save [名称]]' };
            }
            const session = invocation.agent.session;
            const sessionKey = session.id ?? '';
            const before = (await store.read());
            const binding = resolveSessionBinding(before, session, sessionKey);
            const mode = sessionModeId(session);
            const enabled = binding?.enabled ?? false;
            if (input === 'status') {
                const record = binding ? before.presets.find(p => p.id === binding.presetId) : defaultRecordForSession(before, session);
                return { kind: 'success', text: `预设注入：${enabled ? '已开启' : '已关闭'}${record ? `（${record.name}）` : ''}` };
            }
            const target = input === 'on' ? true : input === 'off' ? false : !enabled;
            return await store.transaction((state) => {
                const current = resolveSessionBinding(state, session, sessionKey);
                const record = current?.presetId ? state.presets.find(p => p.id === current.presetId)
                    : (defaultRecordForSession(state, session) ?? defaultRecord(state, mode));
                if (target && !record)
                    return { kind: 'error', text: '尚未保存模式默认预设，请先在预设工作台中设置。' };
                assign(state.bindings, sessionKey, {
                    enabled: target,
                    presetId: record?.id ?? '',
                    characterId: current?.characterId ?? null,
                    values: current?.values ?? {},
                    markers: current?.markers ?? {},
                });
                state.revision++;
                return { kind: 'success', text: `预设注入已${target ? '开启' : '关闭'}${record ? `：${record.name}` : ''}` };
            });
        },
    };
}
/**
 * Explain the one case where the selected protocol mode cannot be honoured.
 *
 * Chat mode asks the fetch bridge to switch an official Messages request to
 * chat/completions. If that cannot happen (the endpoint is not the official one,
 * or nothing has been observed yet) the compatibility path silently does not
 * apply, which the user has to see. A request the plugin never armed for — no
 * preset injected — is reported as null: the plugin intervenes not at all.
 */
function presetProtocolMismatch(state, sessionId, enabled, observer, connection) {
    if (connectionProtocolFor(state, connection) === 'messages')
        return null;
    if (!enabled)
        return null;
    const observed = observer.last(sessionId);
    if (!observed)
        return null;
    if (observed.protocol === 'messages' && !observed.switchedFrom) {
        return '当前连接使用 Messages 协议：预填充续写、工具调用转换与正文提取不会生效，插件也不会改写该请求。'
            + '可在工作台的「Assistant 预填充接口」里把这个连接的协议切换为对话补全接口，保存后立即生效。';
    }
    return null;
}
/**
 * Protocol this request will really travel over.
 *
 * The host connection's own setting wins because that is what serializes the request;
 * the plugin-local preference is only a fallback for a host that does not expose it.
 */
function connectionProtocolFor(state, connection) {
    if (connection?.protocol === 'messages' || connection?.protocol === 'chat-completions') {
        return connection.protocol;
    }
    return state.protocolMode === 'messages' ? 'messages' : 'chat-completions';
}
const DEFAULT_CHAT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
/**
 * The host classifies a failed turn by class identity
 * (core/agent-loop/src/agent.ts:355 — `error instanceof LlmError ? error.failure : { code: 'UNKNOWN' }`),
 * and its own docs state that duck-typed or cross-realm errors do not narrow. Our
 * structural error therefore cannot carry a code to the panel on its own, so we use the
 * host's class when it is resolvable from the profile. When it is not, we keep the
 * structural error and accept the generic code rather than faking an identity we do not have.
 */
/**
 * Use the running host's attribution identity, so the provider sees the harness version we
 * are actually inside. The host package is resolvable from the plugin location at runtime
 * and exports attributionHeaders()/APP_IDENTITY; when neither is reachable we keep the
 * vendored replica rather than inventing a version.
 */
async function resolveHostAttribution() {
    try {
        const specifier = '@deepseek-ai/dsh-llm';
        const host = await import(specifier);
        if (typeof host.attributionHeaders === 'function') {
            const hostHeaders = host.attributionHeaders;
            return () => hostHeaders();
        }
        const version = host.APP_IDENTITY?.version;
        if (typeof version === 'string' && version.length > 0)
            return () => attributionHeaders(version);
    }
    catch {
        // Fall through to the vendored replica.
    }
    return undefined;
}
async function resolveHostErrorFactory() {
    try {
        // A variable specifier keeps the compiler from requiring a package we deliberately
        // do not depend on at build time; the class only exists at runtime inside the host.
        const specifier = '@deepseek-ai/dsh-llm';
        const host = await import(specifier);
        const HostLlmError = host.LlmError;
        if (typeof HostLlmError !== 'function')
            return undefined;
        return (message, code, details) => new HostLlmError(message, code, details);
    }
    catch {
        return undefined;
    }
}
/** Admission capability for preset context files; undefined when the host does not expose it. */
function presetContextAdmission(ctx) {
    const attachments = ctx.get?.('attachments');
    const admitPromptContent = typeof attachments?.admitPromptContent === 'function'
        ? attachments.admitPromptContent.bind(attachments) : undefined;
    const admitEncodedFile = typeof attachments?.admitEncodedFile === 'function'
        ? attachments.admitEncodedFile.bind(attachments) : undefined;
    if (admitPromptContent === undefined && admitEncodedFile === undefined)
        return undefined;
    return {
        ...(admitPromptContent === undefined ? {} : { admitPromptContent: admitPromptContent }),
        ...(admitEncodedFile === undefined ? {} : { admitEncodedFile: admitEncodedFile }),
    };
}
/** Share-package assets of one preset record, keyed by sha256. */
function presetShareAssets(record) {
    const extensions = record.sharePackage?.extensions;
    if (extensions === null || typeof extensions !== 'object')
        return undefined;
    const assets = extensions.assets;
    if (assets === null || typeof assets !== 'object')
        return undefined;
    return assets;
}
/**
 * Refuse a preset that carries images on a model without image input. The host dispatch layer
 * projects such images away without telling anyone, so this reproduces the official admission
 * failure — same code and wording — at the boundary where the plugin hands the request over.
 */
/**
 * Whether the session's current model accepts image input, for the editors' non-fatal pre-check.
 * `null` means the host did not declare the capability, which is not a refusal: the request path
 * only rejects a model that declares a modality list without 'image'.
 */
const imageSupportCache = new Map();
const IMAGE_SUPPORT_TTL_MS = 15_000;
async function imageSupportOf(ctx, sessionId) {
    if (!sessionId)
        return null;
    let provider = null;
    let model = null;
    try {
        const selection = connectionSelection(ctx, sessionId);
        provider = selection?.provider ?? null;
        model = selection?.model ?? null;
    }
    catch {
        return null;
    }
    if (!provider || !model)
        return null;
    const key = provider + '/' + model;
    const cached = imageSupportCache.get(key);
    if (cached !== undefined && Date.now() - cached.at < IMAGE_SUPPORT_TTL_MS)
        return cached.value;
    const llm = (ctx.get?.('llm') ?? ctx.llm);
    let supportsImages = null;
    if (typeof llm?.resolveModelInfo === 'function') {
        try {
            const info = await llm.resolveModelInfo(provider, model);
            const modalities = info?.inputModalities;
            // Undeclared is unknown, not a refusal: the editors must not warn on a guess.
            supportsImages = Array.isArray(modalities) ? modalities.includes('image') : null;
        }
        catch {
            supportsImages = null;
        }
    }
    const value = { provider, model, supportsImages };
    if (imageSupportCache.size > 16)
        imageSupportCache.clear();
    imageSupportCache.set(key, { at: Date.now(), value });
    return value;
}
async function assertImageInput(ctx, options) {
    const llm = (ctx.get?.('llm') ?? ctx.llm);
    const provider = typeof options.provider === 'string' ? options.provider : undefined;
    const model = typeof options.model === 'string' ? options.model : undefined;
    if (typeof llm?.resolveModelInfo !== 'function' || provider === undefined || model === undefined)
        return;
    let info;
    try {
        info = await llm.resolveModelInfo(provider, model);
    }
    catch {
        return;
    }
    const modalities = info?.inputModalities;
    // An undeclared capability is not a refusal: the host only checks declared modalities too.
    if (!Array.isArray(modalities) || modalities.includes('image'))
        return;
    const message = 'Model "' + model + '" does not support image input.';
    const factory = await resolveHostErrorFactory();
    const error = factory === undefined
        ? Object.assign(new Error(message), { code: 'MODEL_DOES_NOT_SUPPORT_IMAGES' })
        : factory(message, 'MODEL_DOES_NOT_SUPPORT_IMAGES');
    throw error;
}
/**
 * Collect the retained image references of one request and resolve each through the
 * host attachment service, at the size target this model route asks for. Offloaded
 * occurrences stay placeholders and are neither read nor uploaded.
 */
async function buildRequestImages(ctx, connection, options, signal) {
    const prepared = new Map();
    const refs = new Map();
    const inline = new Map();
    for (const message of options.messages ?? []) {
        for (const block of (message.content ?? [])) {
            if (block?.type !== 'image' || block.offloaded === true)
                continue;
            const ref = block.attachment;
            if (typeof ref?.attachmentId !== 'string' || !ref.attachmentId)
                continue;
            // Inline preset bytes carry their payload on the block; the attachment service never saw them.
            if (typeof block.presetData === 'string')
                inline.set(ref.attachmentId, block);
            else
                refs.set(ref.attachmentId, ref);
        }
    }
    for (const [attachmentId, block] of inline) {
        const bytes = new Uint8Array(Buffer.from(block.presetData, 'base64'));
        const identity = attachmentId.startsWith('preset:') ? attachmentId.slice('preset:'.length) : attachmentId;
        const width = block.attachment?.width;
        const height = block.attachment?.height;
        prepared.set(attachmentId, {
            mediaType: block.mediaType ?? 'image/png',
            data: bytes,
            bytes: bytes.byteLength,
            ...(typeof width === 'number' ? { width } : {}),
            ...(typeof height === 'number' ? { height } : {}),
            attachment: { attachmentId, ...(block.name === undefined ? {} : { name: block.name }) },
            // Stable across turns for the same bytes, so the Files upload is reused.
            variantId: 'preset-' + identity,
        });
    }
    const attachments = ctx.get?.('attachments');
    if (typeof attachments?.readImageRequest !== 'function')
        return prepared;
    const routes = connection().models ?? [];
    const route = routes.find(item => item.id === options.model) ?? routes[0];
    if (route === undefined)
        return prepared;
    for (const ref of refs.values()) {
        const target = resolveRequestImageTarget(route, ref);
        prepared.set(ref.attachmentId, await attachments.readImageRequest(ref, target, signal));
    }
    return prepared;
}
/** Read-only handle text for one image reference, so the wire shows a real path when the host has one. */
function imageAccessOf(ctx, ref) {
    const attachments = ctx.get?.('attachments');
    let hostPath;
    try {
        // Inline preset bytes carry an identity the attachment service never admitted; asking the
        // host for its path throws INVALID_ATTACHMENT_REF, which would fail the whole request.
        hostPath = attachments?.imageHostPath?.(ref);
    }
    catch {
        return undefined;
    }
    if (hostPath === undefined)
        return undefined;
    const world = ctx.get?.('fs')
        ?.processPathFromHostPath?.(hostPath);
    return world === undefined ? undefined : { readonlyPath: world };
}
/**
 * Resolve the bundled Chat provider's key for one request: the host credentials
 * service first (by reference), then the launching environment. Never cached, and
 * never written into the preset store or an exported package.
 */
async function resolveChatApiKey(ctx, ref) {
    const service = ctx.get?.('credentials');
    const hit = await service?.resolve?.(ref).catch(() => undefined);
    const fromStore = hit && typeof hit.value === 'string' ? hit.value : '';
    const key = fromStore.trim() || String(process.env[ref] ?? '').trim();
    if (!key)
        throw new Error(`预设增强：连接缺少 API Key（引用 ${ref}）`);
    return key;
}
// Inheritance is a UI hint. Pinning the same selection must not change its retry identity.
function persistedBinding({ inherited: _inherited, ...binding }) {
    return binding;
}
function bindingFromRecord(record) {
    return {
        enabled: record !== undefined,
        presetId: record?.id ?? '',
        characterId: null,
        values: {},
        markers: {},
        inherited: true,
    };
}
function defaultRecord(state, modeId) {
    const modeDefault = ownGet(state.modeDefaultPresets, modeId);
    return state.presets.find(p => p.id === modeDefault) ??
        state.presets.find(p => p.id === state.selectedPresetId) ??
        state.presets.find(p => p.id === state.defaultPresetId) ?? fallbackPreset(state);
}
function defaultBinding(state, modeId) {
    const record = defaultRecord(state, modeId);
    return record ? bindingFromRecord(record) : undefined;
}
function applyOriginPresetSave(state, body, label, modeKey, idKey, sinceKey) {
    const mode = body.mode;
    if (mode !== 'inherit' && mode !== 'disabled' && mode !== 'preset') {
        throw new Error(`请选择有效的 ${label} 预设模式`);
    }
    let presetId = null;
    if (mode === 'preset') {
        const preset = state.presets.find(record => record.id === body.presetId);
        if (!preset)
            throw new Error('请选择有效的预设');
        presetId = preset.id;
    }
    const changed = state[modeKey] !== mode || state[idKey] !== presetId;
    state[modeKey] = mode;
    state[idKey] = presetId;
    if (mode === 'inherit')
        state[sinceKey] = 0;
    else if (changed)
        state[sinceKey] = Date.now();
    state.revision++;
    return {
        revision: state.revision,
        [modeKey]: state[modeKey],
        [idKey]: state[idKey],
        [sinceKey]: state[sinceKey],
    };
}
function sessionCreatedAt(session) {
    const raw = session?.header?.createdAt;
    if (raw === null || raw === undefined || raw === '')
        return Number.POSITIVE_INFINITY;
    const numeric = Number(raw);
    if (Number.isFinite(numeric))
        return numeric;
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}
function sessionOriginPresetOverride(state, session) {
    const origin = session?.header?.origin;
    const config = origin === 'subagent'
        ? { mode: state.subagentPresetMode, presetId: state.subagentPresetId, since: state.subagentPresetSince }
        : origin === 'side'
            ? { mode: state.sidePresetMode, presetId: state.sidePresetId, since: state.sidePresetSince }
            : undefined;
    if (!config || config.mode === 'inherit')
        return { kind: 'none' };
    const since = Number(config.since ?? 0);
    if (sessionCreatedAt(session) < (Number.isFinite(since) ? since : 0))
        return { kind: 'none' };
    if (config.mode === 'disabled')
        return { kind: 'disabled' };
    if (config.mode === 'preset') {
        const record = state.presets.find(p => p.id === config.presetId);
        if (record)
            return { kind: 'preset', record };
    }
    return { kind: 'none' };
}
function createSessionPresetBindings(sessions) {
    function modeBinding(state, session, modeId = sessionModeId(session)) {
        const enabled = modeId === sessionModeId(session) ? shouldAutoEnable(state, session) : state.autoEnableModes.includes(modeId);
        return enabled ? defaultBinding(state, modeId) : undefined;
    }
    function fromParent(binding) {
        // Each subagent has its own variable state and marker overrides.
        return { ...bindingFromRecord(), enabled: binding?.enabled === true,
            presetId: binding?.presetId ?? '', characterId: binding?.characterId ?? null };
    }
    function autoBindingForSession(state, session, modeId) {
        if (!session)
            return undefined;
        const seen = new Set([session.id]);
        let current = session;
        while (true) {
            const override = sessionOriginPresetOverride(state, current);
            if (override.kind === 'disabled')
                return bindingFromRecord();
            if (override.kind === 'preset')
                return bindingFromRecord(override.record);
            const parentId = current.header?.origin === 'subagent' ? current.header.parentSession : undefined;
            if (!parentId)
                break;
            if (seen.has(parentId))
                return modeBinding(state, session, modeId);
            const pinned = ownGet(state.bindings, parentId);
            if (pinned)
                return fromParent(pinned);
            const parent = sessions.get(parentId);
            if (!parent)
                break;
            seen.add(parentId);
            current = parent;
        }
        return current === session ? modeBinding(state, session, modeId) : fromParent(modeBinding(state, current));
    }
    function defaultRecordForSession(state, session, modeId) {
        const automatic = autoBindingForSession(state, session, modeId);
        return automatic ? state.presets.find(p => p.id === automatic.presetId) : defaultRecord(state, modeId ?? sessionModeId(session));
    }
    function resolveSessionBinding(state, session, sessionId = session?.id) {
        return ownGet(state.bindings, sessionId) ?? autoBindingForSession(state, session);
    }
    return { autoBindingForSession, defaultRecordForSession, resolveSessionBinding };
}
function resolveOrderGroup(preset, characterId) {
    const groups = preset.prompt_order ?? [];
    const chosen = characterId == null
        ? groups.find(x => String(x.character_id) === '100001') ?? groups[0]
        : groups.find(x => String(x.character_id) === String(characterId));
    if (characterId != null && !chosen)
        throw new Error('所选 prompt_order 不存在');
    return chosen;
}
function presetPickerPreview(record, binding, templates) {
    const { preset } = record;
    const prompts = new Map(preset.prompts.map(prompt => [prompt.identifier, prompt]));
    const chosenGroup = resolveOrderGroup(preset, binding?.characterId);
    return {
        id: record.id,
        editVersion: record.editVersion ?? null,
        characterId: chosenGroup ? String(chosenGroup.character_id) : null,
        prefix: Boolean(preset.assistant_prefill?.trim() || lastContentRole(preset, binding?.characterId, binding?.markers) === 'assistant'),
        prefixText: preset.assistant_prefill || '',
        entries: getOrder(preset, binding?.characterId).flatMap(({ identifier, enabled }) => {
            const prompt = prompts.get(identifier);
            if (!prompt)
                return [];
            const linked = templates[identifier]?.mode === 'linked' || templates[identifier]?.mode === 'linked-dynamic';
            const hasContextFiles = contextFilesOf(prompt).length > 0;
            const canEdit = identifier === DYNAMIC_PREFILL_ID ? true : (!prompt.marker && identifier !== 'chatHistory' && !linked);
            const readOnlyReason = identifier === 'chatHistory'
                ? '聊天记录占位标记，不可编辑正文'
                : linked
                    ? '已关联插件模板，请在工作台「插件模板」区管理'
                    : prompt.marker && identifier !== DYNAMIC_PREFILL_ID
                        ? '标记条目请在工作台编辑'
                        : '';
            return [{
                    identifier,
                    name: prompt.name || identifier,
                    rawName: prompt.name ?? '',
                    role: prompt.role || 'system',
                    enabled,
                    marker: Boolean(prompt.marker || identifier === 'chatHistory' || identifier === DYNAMIC_PREFILL_ID),
                    dynamic: identifier === DYNAMIC_PREFILL_ID || templates[identifier]?.mode === 'linked-dynamic',
                    linked,
                    position: prompt.injection_position === 1 ? 1 : 0,
                    depth: prompt.injection_position === 1 ? prompt.injection_depth ?? 0 : null,
                    injectionDepth: prompt.injection_depth ?? 4,
                    injectionOrder: prompt.injection_order ?? 100,
                    hasContextFiles,
                    canToggle: true,
                    canEdit,
                    canEditRole: canEdit && identifier !== DYNAMIC_PREFILL_ID && !hasContextFiles,
                    canEditPosition: canEdit && identifier !== DYNAMIC_PREFILL_ID,
                    readOnlyReason,
                    rawContent: prompt.content ?? '',
                    text: identifier === 'chatHistory' ? '' : binding?.markers?.[identifier] ?? prompt.content ?? '',
                }];
        }),
    };
}
function sessionModeId(session) {
    if (!session)
        return '';
    let selected = session.header?.agentPreset ?? '';
    for (const event of session.snapshotEvents?.() ?? []) {
        if (event.type === 'agent-preset/selected')
            selected = event.data?.agentPreset ?? '';
    }
    return selected;
}
function shouldAutoEnable(state, session) {
    if (!session)
        return false;
    const modeId = sessionModeId(session);
    if (!state.autoEnableModes.includes(modeId))
        return false;
    const since = Number(state.autoEnableSince[modeId] ?? 0);
    return sessionCreatedAt(session) >= since;
}
// Keep the SDK separate from preset content, including in the draft wire preview.
function attachPtc(mode, incoming, base, tools) {
    const messages = mode === PRESET_PTC_MODE_ID ? withPtcPrompt(incoming, base, tools) : base;
    return { messages, ptcPrompt: messages !== base ? messageText(messages[0]) : undefined };
}
function presetModeHistory(messages) {
    // Newer DSH sessions persist prompt/runtime messages with dedicated source kinds.
    // Remove all historical snapshots and cleared markers, retaining the legacy plugin check.
    return messages.filter(message => message.role !== 'system' &&
        message.source?.kind !== 'system-prompt' && message.source?.kind !== 'runtime-context' &&
        !(message.source?.kind === 'plugin' && message.source.plugin === DSH_SYSTEM_PROMPT));
}
function dshSystemPromptText(messages) {
    return messages.filter(message => message.role === 'system')
        .map(messageText).filter(Boolean).join('\n\n');
}
/** Live catalogs plus the last catalog seen for each mode, so a removed plugin is not silently forgotten. */
function knownToolCatalogs(state, discovered) {
    return editableToolCatalog([state?.toolCatalogs, discovered]);
}
/** Match GET's catalog view for writes opened from a live conversation. */
function requestToolCatalogs(ctx, state, discovered, sessionId) {
    const catalogs = knownToolCatalogs(state, discovered);
    const session = sessionId ? ctx.sessions.get(sessionId) : undefined;
    const modeId = sessionModeId(session);
    const live = liveToolCatalog(ctx, sessionId);
    if (live.length > 0 && modeId) {
        // The union keeps rows a restricted or dynamic catalog no longer reports (the editor must
        // stay able to switch them back on), and the sort keeps the workbench ordering stable.
        const merged = editableToolCatalog([catalogs, { [modeId]: live }])[modeId] ?? [];
        assign(catalogs, modeId, [...merged].sort((a, b) => a.name.localeCompare(b.name)));
    }
    return catalogs;
}
/** Group DSH MCP public tool names by their stable server namespace. */
export function mcpToolGroups(catalogs) {
    const result = {};
    for (const [modeId, catalog] of Object.entries(catalogs ?? {})) {
        if (!Array.isArray(catalog))
            continue;
        const servers = new Map();
        for (const tool of catalog) {
            const match = /^mcp__([A-Za-z0-9_-]{1,32})__(.+)$/.exec(String(tool?.name ?? ''));
            if (!match)
                continue;
            const serverName = match[1];
            const tools = servers.get(serverName) ?? [];
            tools.push(tool.name);
            servers.set(serverName, tools);
        }
        const groups = [...servers].sort(([left], [right]) => left.localeCompare(right))
            .map(([serverName, tools]) => ({ serverName, tools: [...new Set(tools)].sort() }));
        if (groups.length > 0)
            assign(result, modeId, groups);
    }
    return result;
}
function unresolvedWarnings(refs) {
    return refs.length > 0
        ? [`${refs.length} 条工具引用在当前模式目录中不存在，已保留待插件恢复后重新匹配`]
        : [];
}
function assertRevision(state, body) {
    if (body.revision !== state.revision)
        throw new Error('预设已被其他窗口更新，请重新加载后再保存');
}
function validateToolPolicy(value, catalog) {
    if (!isRecord(value))
        throw new Error('工具开关必须是对象');
    if (!Array.isArray(catalog))
        throw new Error('无法读取该模式的工具目录');
    const allowed = new Set(catalog.map(tool => tool.name));
    const policy = {};
    for (const [tool, enabled] of Object.entries(value)) {
        if (typeof enabled !== 'boolean')
            throw new Error('工具开关值必须是布尔值');
        if (!allowed.has(tool))
            throw new Error('工具不属于当前模式或已被移除');
        assign(policy, tool, enabled);
    }
    return policy;
}
function catalogFromTools(tools) {
    if (!Array.isArray(tools))
        return [];
    return tools.map(tool => ({
        name: String(tool.name),
        description: String(tool.description ?? '').slice(0, 500),
    })).filter(tool => tool.name.length > 0).sort((a, b) => a.name.localeCompare(b.name));
}
function sameCatalog(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
function syncToolCatalog(state, modeId, observed) {
    if (!modeId)
        return false;
    const merged = editableToolCatalog([state.toolCatalogs, { [modeId]: observed }])[modeId];
    if (sameCatalog(state.toolCatalogs[modeId] ?? [], merged))
        return false;
    assign(state.toolCatalogs, modeId, merged);
    return true;
}
function filterTools(tools, policy) {
    return Array.isArray(tools) ? tools.filter(tool => policy[tool.name] !== false) : [];
}
function routedRequest(options, messages, tools) {
    const { tools: _tools, ...request } = options;
    return Object.freeze({ ...request, messages, ...(tools.length > 0 ? { tools } : {}) });
}
export async function discoverModeToolCatalogs(ctx, modes) {
    const catalogs = {};
    const errors = {};
    for (const mode of modes) {
        if (mode.broken) {
            assign(errors, mode.id, String(mode.broken));
            continue;
        }
        try {
            if (!ctx.tools?.schemas && !ctx.tools?.getAll)
                throw new Error('当前 DSH 未提供模式工具枚举服务');
            if (ctx.agentPresets?.acquireScope) {
                // 0.1.7: lease the mode's scope, read it, release it again.
                const leased = await readModeToolCatalog(ctx, mode.id);
                assign(catalogs, mode.id, catalogFromTools(leased.tools));
            }
            else if (ctx.agentPresets?.standingKeyFor) {
                // 0.1.6: a standing key the host keeps alive for the process.
                const scope = await ctx.agentPresets.standingKeyFor(mode.id);
                assign(catalogs, mode.id, catalogFromTools(readToolDefinitions(ctx.tools, scope)));
            }
            else {
                throw new Error('当前 DSH 未提供模式工具枚举服务');
            }
        }
        catch (error) {
            assign(errors, mode.id, error instanceof Error ? error.message : String(error));
        }
    }
    return { catalogs, errors };
}
function liveToolCatalog(ctx, sessionId) {
    if (!sessionId)
        return [];
    try {
        const agent = ctx.agents?.get?.(sessionId);
        const tools = agent?.ctx?.tools;
        return tools?.schemas || tools?.getAll ? catalogFromTools(readToolDefinitions(tools, agent)) : [];
    }
    catch {
        return [];
    }
}
async function agentModeRows(ctx) {
    if (!ctx.agentPresets?.list)
        return [{ id: AGENT_PRESET_ID, name: '预设模式' }];
    return (await ctx.agentPresets.list()).map(mode => ({
        id: mode.id,
        name: mode.name ?? mode.id,
        description: mode.description ?? '',
        trust: mode.trust,
        broken: mode.broken ?? null,
    }));
}
export function buildPresetModeComposition(standard) {
    const persona = `- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: ''
    complete: true
    includeRuntimeContext: false

`;
    const pattern = /^- id: persona\r?\n[\s\S]*?(?=^- id: )/m;
    if (!pattern.test(standard))
        throw new Error('standard 模式组成中找不到 persona 条目');
    const transformed = standard.replace(pattern, persona).trimEnd();
    if (transformed.includes('dsh-preset-enhance/mode'))
        return `${transformed}\n`;
    return `${transformed}

- id: preset-enhance-mode
  name: dsh-preset-enhance/mode
`;
}
/**
 * Materialise the dedicated preset mode next to the user's other modes.
 *
 * Both files are managed, but they are only rewritten when their bytes actually
 * change: the host derives a new standing generation from the directory's
 * mtime+size, and generations from earlier activations are not reclaimed yet, so
 * rewriting identical content on every apply would leak one generation per
 * enable. Changed content is replaced atomically through a temp file + rename so
 * a half-written composition can never be enumerated. Files the user placed in
 * the directory are never touched.
 */
export async function ensurePresetAgentMode(root, standard) {
    const destination = join(root, AGENT_PRESET_ID);
    await mkdir(destination, { recursive: true });
    const composition = standard ? buildPresetModeComposition(standard) :
        await readFile(new URL('agent-mode/agent.cordis.yml', import.meta.url), 'utf8');
    const template = await readFile(new URL('agent-mode/preset.yml', import.meta.url));
    await writeManagedFile(join(destination, 'preset.yml'), template);
    await writeManagedFile(join(destination, 'agent.cordis.yml'), composition);
    return destination;
}
/**
 * Plan and run either shared regex channel over one text for the workbench test box.
 *
 * The request path runs the same engine through compilePreset; a standalone text box has no history
 * to compile, so this entry hands one segment to the shared worker at the depth the user asked for.
 * That keeps the box inside the same timeout, cancellation and size limits a real request has, and it
 * is deliberately the only extra regex entry: nothing here re-implements matching, replacement or
 * depth windows, and the text is never written to a log - only returned to the caller that supplied it.
 */
function regexTestResult(body) {
    const preset = validatePreset(body.preset);
    const options = readPromptRegexOptions(preset);
    const channel = body.channel === 'display' ? 'display' : 'prompt';
    const displayEnabled = preset.extensions?.['dsh-preset-enhance']?.displayRegex?.enabled === true;
    const scripts = readRegexScripts(preset);
    const requested = channel === 'display' ? 'assistant' : body.target === 'assistant' || body.target === 'prefill' ? body.target : 'user';
    const target = requested === 'prefill' ? 'assistant' : requested;
    const text = typeof body.text === 'string' ? body.text : '';
    const depth = Number.isInteger(body.depth) ? body.depth
        : requested === 'prefill' ? PREFILL_DEPTH : 0;
    // Same macro context compilePreset builds for a one-message view of the session's values.
    const ctx = createMacroContext({
        local: body.options?.local, global: body.options?.global,
        // Seeded rather than a captured closure, so the worker can replay the macro stream exactly.
        seed: 'regex-test',
        values: {
            user: 'User', char: 'Assistant',
            lastusermessage: requested === 'user' ? text : '',
            lastcharmessage: requested === 'user' ? '' : text,
            lastmessage: text,
            ...body.options?.values,
        },
    });
    const plan = scripts.map((script, index) => {
        const entry = channel === 'display' ? planDisplayRegex(script, depth) : planRegexScript(script, depth);
        return {
            index,
            id: typeof script.id === 'string' ? script.id : '',
            name: regexName(script),
            runs: entry.runs,
            supported: entry.supported,
            targets: entry.targets,
            unsupportedPlacements: entry.unsupportedPlacements,
            reason: entry.reason,
        };
    });
    const notes = [];
    if (channel === 'display' && !displayEnabled)
        notes.push('正文总开关未开启：聊天显示不会替换，下面是规则本身的效果');
    if (channel === 'prompt' && !options.enabled)
        notes.push('总开关未开启：真实请求不会执行任何规则，下面是规则本身的效果');
    if (channel === 'prompt' && requested === 'prefill' && !options.includePrefill)
        notes.push('未开启“同时处理预填充”：真实请求不会处理预填充');
    const runnable = scripts.filter((_, index) => {
        const entry = plan[index];
        return entry.runs && entry.targets.includes(target);
    });
    // The box always runs the rules so a user can author them; the notes above say whether a real
    // request would run them (the switches are reported, not silently applied).
    const prepared = getRegexRunner().run({
        channel,
        segments: [{ text, target, depth }],
        scripts: runnable,
        seed: ctx.seed,
        draws: ctx.draws,
        local: { ...ctx.local },
        global: { ...ctx.global },
        values: { ...ctx.values },
    });
    const ran = { text: prepared.texts[0] ?? text, applied: prepared.applied };
    const rules = plan.map(entry => ({ ...entry, applicable: entry.runs && entry.targets.includes(target),
        hit: ran.applied.includes(entry.name) }));
    return {
        channel,
        enabled: channel === 'display' ? displayEnabled : options.enabled,
        includePrefill: options.includePrefill,
        target: requested,
        depth,
        appliedTarget: target,
        rules,
        notes,
        result: { before: text, after: ran.text, applied: ran.applied, changed: ran.text !== text },
    };
}
function previewHistory(derived, mode, body) {
    const history = isPresetMode(mode) || !dshSystemPromptEnabled(body.preset) ? presetModeHistory(derived) : derived;
    return body.input ? [...history, {
            id: 'preview-user',
            role: 'user',
            content: [{ type: 'text', text: String(body.input) }],
            source: { kind: 'user' },
        }] : history;
}
async function readJson(req) {
    const parts = [];
    let size = 0;
    for await (const part of req) {
        const bytes = Buffer.from(part);
        size += bytes.length;
        if (size > 32 * 1024 * 1024)
            throw new Error('请求总大小不能超过 32 MiB');
        parts.push(bytes);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
function respond(res, status, value) {
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(JSON.stringify(value));
}
