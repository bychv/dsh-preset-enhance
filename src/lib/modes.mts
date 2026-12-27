/**
 * DSH 0.1.7 declarative agent-mode registration and scoped tool catalogs.
 *
 * 0.1.7 removed the `.agent-presets` directory scan and the
 * `agentPresets.readDocument()/standingKeyFor()` surface: an agent mode is now
 * declared as a `@deepseek-ai/dsh-agent-preset` loader row whose config is a
 * `PresetDefinition`, and a mode's tool catalog is read from a scope lease
 * acquired with `agentPresets.acquireScope()`.
 *
 * Verified against the 0.1.7-alpha.1 source (commit c36a83ff6b):
 *
 * - `ctx.agentPresets` is `AgentPresetRegistry`
 *   (packages/preset/agent-preset-registry/src/index.ts:49). `register()`
 *   (index.ts:84-104) eagerly mounts the definition and returns the idempotent
 *   unregister disposer the declaring plugin owns; a duplicate id throws.
 *   `acquireScope(id?)` (index.ts:326-335) returns `{ key } & AsyncDisposable`;
 *   releasing it decrements the generation's users and collects the scope.
 * - `ctx.loader` is the Cordis `Loader extends EntryTree`
 *   (vendor/loader/src/index.ts:77, src/config/tree.ts:7-33). `loader.entries()`
 *   yields entries whose `options` is the complete `EntryOptions`
 *   (src/config/entry.ts:10-23, 50), so the host's *current* `standard`
 *   declaration — including its whole `config.plugins` list with `!!js` nodes
 *   intact — is read straight from the entry, never rebuilt from
 *   `compositionInventory()`, whose rows carry no `config` at all
 *   (composition-inventory.ts:21-35, index.ts:340-350).
 * - Ordering: sibling entries are created through `Promise.all` and their
 *   `options` are assigned before `init()` is awaited
 *   (src/config/group.ts:56-64, src/config/entry.ts:116-155), so a synchronous
 *   scan already sees every declaration. This module never awaits
 *   `loader.await()` (src/config/tree.ts:43-49 would wait on the calling
 *   plugin's own entry) and never calls `agentPresets.list()/resolve()/
 *   acquireScope()` while a plugin is still activating (registry
 *   `diagnostic()` awaits `loader.await()`: index.ts:135-146 reached from
 *   `retain()` line 200), which is what avoids the mutual wait the plan warns
 *   about.
 * - `register()` itself is safe during activation: `mountPreset`
 *   (src/mount.ts:254-268) awaits only its own scope fiber and its own subtree,
 *   and a row waiting for a Host service stays mounted as `pending` instead of
 *   failing (mount.ts:244-252).
 * - `ctx.tools.schemas(scope?: ScopeKey)` (packages/core/tools/src/index.ts:1247)
 *   and `ctx.tools.get(name, scope?)` (index.ts:1217) both take the lease key,
 *   so a catalog read is always paired with a released lease.
 *
 * Sessions are the other half of the rule: an old session can still hold the
 * revision it joined while the registry serves a newer one, so a live session's
 * catalog is read from that session's own agent context and the newest mode
 * catalog is never substituted for it (see {@link readSessionToolCatalog}).
 *
 * The module is pure apart from the host calls it is given, holds no module
 * state, and is directly unit-testable with stubs.
 */

import type { HostMessage, ToolSchemaRow } from '../host-types.mjs';
import { TOOL_ENTRY_NAME } from './tool-presets.mjs';

/** Id of the preset-enhance agent mode declared on 0.1.7. */
export const PRESET_MODE_ID = 'st-preset';
export const PRESET_PTC_MODE_ID = 'st-preset-ptc';
export const AUTO_PRESET_MODE_IDS = [PRESET_MODE_ID, PRESET_PTC_MODE_ID] as const;

export function isPresetMode(id: string): boolean {
  return AUTO_PRESET_MODE_IDS.some(mode => mode === id);
}

const PTC_SECTIONS = ['tools:ptc-only', 'tools:sdk'];

/** Carry only the host's current PTC instructions across exclusive preset injection. */
export function withPtcPrompt(incoming: HostMessage[], messages: HostMessage[], tools: ToolSchemaRow[]): HostMessage[] {
  if (!tools.some(tool => tool.name === TOOL_ENTRY_NAME)) return messages;
  const active = new Map<string, string>();
  for (const { source, content } of incoming) {
    if (source?.kind !== 'system-prompt') continue;
    if (source.reset || !source.sections) active.clear();
    for (const section of source.sections ?? []) {
      if (!PTC_SECTIONS.includes(section.name)) continue;
      if (section.state === 'retired') {
        active.delete(section.name);
      } else {
        const block = content?.[section.contentIndex];
        if (block?.type === 'text' && typeof block.text === 'string') active.set(section.name, block.text);
      }
    }
  }
  const text = PTC_SECTIONS.map(section => active.get(section)).filter(Boolean).join('\n\n');
  if (!text) return messages;
  return [{
    id: 'preset:ptc-sdk', role: 'system', content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'dsh-preset-enhance' },
  }, ...messages];
}
/** Id of the host's standard mode declaration. */
export const STANDARD_MODE_ID = 'standard';
/** Loader row name that declares a preset definition. */
export const AGENT_PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset';
/** Persona row replaced inside the standard composition. */
export const PERSONA_PLUGIN = '@deepseek-ai/dsh-persona';
/** Row appended to the copied standard composition for the preset mode itself. */
export const PRESET_MODE_ENTRY_ID = 'preset-enhance-mode';
export const PRESET_MODE_ENTRY_NAME = 'dsh-preset-enhance/mode';

/** One child plugin row of a preset composition. */
export interface ModePluginRow {
  id?: string;
  name: string;
  config?: unknown;
  group?: boolean | null;
  disabled?: unknown;
  inject?: unknown;
}

/** A preset definition as the registry's `register()` takes it. */
export interface ModeDefinition {
  id: string;
  name?: string;
  description?: string;
  order?: number;
  plugins: readonly ModePluginRow[];
}

/** The scope lease `acquireScope()` hands out. */
export interface ModeScopeLease {
  /** Opaque host scope identity; pass it to `tools.schemas()`. */
  readonly key: unknown;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The 0.1.7 registry surface this module uses. */
export interface ModePresetServiceLike {
  register?(definition: ModeDefinition): Promise<() => Promise<void>>;
  acquireScope?(id?: string): Promise<ModeScopeLease>;
}

/** One loader entry, read structurally (`Entry` from the Cordis loader). */
export interface LoaderEntryLike {
  readonly id?: string;
  readonly options?: { id?: string; name?: string; config?: unknown };
}

/** The loader surface this module uses. */
export interface ModeLoaderLike {
  entries(): Iterable<LoaderEntryLike>;
}

/** The tools surface this module uses. */
export interface ModeToolsLike {
  schemas?(scope?: unknown): ToolSchemaRow[];
  getAll?(scope?: unknown): readonly ToolSchemaRow[];
}

/** One live agent, read structurally. */
export interface LiveAgentLike {
  readonly ctx?: { readonly tools?: ModeToolsLike };
}

/**
 * The host surface this module needs. Every member is optional and structural,
 * so the plugin's own `PluginContext` satisfies it without a cast even while
 * its declaration still carries the 0.1.6 shapes.
 */
export interface ModeHostLike {
  readonly loader?: ModeLoaderLike;
  readonly agentPresets?: ModePresetServiceLike;
  readonly tools?: ModeToolsLike;
  readonly agents?: { get(id: string): LiveAgentLike | undefined };
}

/** What the running host can do for declarative mode registration. */
export interface ModeCapability {
  /** `agentPresets.register()` is available. */
  declarative: boolean;
  /** `agentPresets.acquireScope()` is available for catalog reads. */
  scopeLease: boolean;
  /** The 0.1.6 directory surface is present instead. */
  legacyDirectory: boolean;
  /** Empty when both 0.1.7 capabilities exist, otherwise a user-facing reason. */
  reason: string;
}

/** One resolved `standard` declaration plus the entry it came from. */
export interface StandardModeDeclaration {
  /** Loader entry id of the declaring row (e.g. `preset-standard`). */
  entryId: string;
  /** The complete declaration, including its full `plugins` list. */
  definition: ModeDefinition;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function isPluginRow(value: unknown): value is ModePluginRow {
  const row = recordOf(value);
  return typeof row.name === 'string' && row.name !== '';
}

/**
 * Probe the host for the 0.1.7 declarative API. Never calls the host: pure
 * feature detection, so it is safe during activation.
 */
export function modeCapability(host: ModeHostLike | undefined): ModeCapability {
  const service = host?.agentPresets as
    | { register?: unknown; acquireScope?: unknown; readDocument?: unknown; standingKeyFor?: unknown }
    | undefined;
  const declarative = typeof service?.register === 'function';
  const scopeLease = typeof service?.acquireScope === 'function';
  const legacyDirectory = typeof service?.readDocument === 'function' || typeof service?.standingKeyFor === 'function';
  if (declarative && scopeLease) return { declarative, scopeLease, legacyDirectory, reason: '' };
  if (!declarative && legacyDirectory) {
    return { declarative, scopeLease, legacyDirectory,
      reason: '当前 DSH 只提供 0.1.6 的目录扫描接口（agentPresets.readDocument/standingKeyFor），没有声明式模式注册（agentPresets.register）。' };
  }
  const missing = [!declarative ? 'agentPresets.register' : '', !scopeLease ? 'agentPresets.acquireScope' : '']
    .filter(Boolean).join('、');
  return { declarative, scopeLease, legacyDirectory,
    reason: `当前 DSH 未提供 ${missing}，无法声明式注册预设模式或读取模式工具目录。` };
}

/**
 * Find the host's current `standard` declaration in the loader entry tree.
 *
 * Reads `entry.options.config` — the *composed* row, so a Web-editor override
 * saved into the profile patch is honoured — and never
 * `compositionInventory()`, whose rows carry no plugin config.
 *
 * @param loader - `ctx.loader`, or undefined on a host without it.
 * @param standardId - declaration id to match, `standard` by default.
 * @returns the first matching declaration, or null when the host declares none.
 */
export function findStandardModeDeclaration(
  loader: ModeLoaderLike | undefined, standardId: string = STANDARD_MODE_ID,
): StandardModeDeclaration | null {
  if (loader === undefined || typeof loader.entries !== 'function') return null;
  for (const entry of loader.entries()) {
    const options = entry?.options;
    if (options === undefined || options.name !== AGENT_PRESET_PLUGIN) continue;
    const config = recordOf(options.config);
    if (config.id !== standardId) continue;
    if (!Array.isArray(config.plugins)) continue;
    return {
      entryId: typeof options.id === 'string' ? options.id : (typeof entry.id === 'string' ? entry.id : ''),
      definition: {
        id: standardId,
        ...(typeof config.name === 'string' ? { name: config.name } : {}),
        ...(typeof config.description === 'string' ? { description: config.description } : {}),
        ...(typeof config.order === 'number' ? { order: config.order } : {}),
        plugins: config.plugins.filter(isPluginRow),
      },
    };
  }
  return null;
}

/** {@link findStandardModeDeclaration} for a whole host surface. */
export function standardModeDeclaration(
  host: ModeHostLike | undefined, standardId: string = STANDARD_MODE_ID,
): StandardModeDeclaration | null {
  return findStandardModeDeclaration(host?.loader, standardId);
}

/** Options of {@link buildPresetModeDefinition}. */
export interface BuildPresetModeOptions {
  id?: string;
  name?: string;
  description?: string;
  order?: number;
  /** Plugin specifier of the preset-enhance mode marker row. */
  presetEntryName?: string;
  /** Extra rows appended after the marker row. */
  append?: readonly ModePluginRow[];
}

/**
 * Build the preset mode declaration from the host's standard declaration: the
 * same child plugins, with the persona replaced by the preset workbench's own
 * empty persona and the preset-enhance mode row appended exactly once. Mirrors
 * the 0.1.6 `buildPresetModeComposition()` string transform, on the object
 * representation 0.1.7 registers.
 *
 * The input declaration is never mutated.
 *
 * @throws when the standard composition has no persona row: registering it
 *   would mount the deployment persona and silently change every prompt.
 */
export function buildPresetModeDefinition(
  standard: ModeDefinition, options: BuildPresetModeOptions = {},
): ModeDefinition {
  const plugins = standard.plugins.map(row => ({ ...row }));
  const personaIndex = plugins.findIndex(row => row.name === PERSONA_PLUGIN);
  if (personaIndex < 0) throw new Error(`${standard.id} 模式组成中找不到 persona 条目`);
  plugins[personaIndex] = {
    ...plugins[personaIndex],
    // A complete persona would hide the ToolStep's PTC SDK sections before request injection.
    config: { prefix: '', complete: options.id !== PRESET_PTC_MODE_ID, includeRuntimeContext: false },
  };
  const entryName = options.presetEntryName ?? PRESET_MODE_ENTRY_NAME;
  const hasEntry = plugins.some(row => row.id === PRESET_MODE_ENTRY_ID || row.name === entryName);
  if (!hasEntry) plugins.push({ id: PRESET_MODE_ENTRY_ID, name: entryName });
  if (Array.isArray(options.append)) {
    for (const row of options.append) if (isPluginRow(row)) plugins.push({ ...row });
  }
  return {
    id: options.id ?? PRESET_MODE_ID,
    name: options.name ?? '预设模式',
    description: options.description ?? '使用酒馆预设组织提示词，保留标准模式工具。先在预设工作台导入并选择预设，再新建对话，自动从首轮启用。',
    order: options.order ?? 4,
    plugins,
  };
}

/** Bounded wait options for {@link waitForStandardDeclaration}. */
export interface WaitForStandardOptions {
  /** Give up after this many milliseconds; default 5000. */
  timeoutMs?: number;
  /** Re-scan interval; default 50 ms. */
  intervalMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

/**
 * Wait for the host's standard declaration to appear in the loader tree.
 *
 * The loaders composes sibling entries together, but the preset row may be
 * inserted into a group that is composed after the calling plugin's own group,
 * so a first synchronous scan can legitimately come up empty. This retries on a
 * bounded timer and deliberately does NOT call `loader.await()`: waiting for
 * the whole host tree from inside a plugin's own activation is the mutual wait
 * the 0.1.7 plan forbids (`tree.await()` includes the caller's own entry).
 *
 * @returns the declaration once found, or null after the timeout.
 */
export async function waitForStandardDeclaration(
  host: ModeHostLike | undefined, options: WaitForStandardOptions = {},
  standardId: string = STANDARD_MODE_ID,
): Promise<StandardModeDeclaration | null> {
  const immediate = findStandardModeDeclaration(host?.loader, standardId);
  if (immediate !== null) return immediate;
  const timeoutMs = Math.max(0, options.timeoutMs ?? 5000);
  const intervalMs = Math.max(1, options.intervalMs ?? 50);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(intervalMs);
    const found = findStandardModeDeclaration(host?.loader, standardId);
    if (found !== null) return found;
  }
  return findStandardModeDeclaration(host?.loader, standardId);
}

/** One live registration returned by {@link createPresetModeController}. */
export interface PresetModeRegistration {
  readonly id: string;
  readonly definition: ModeDefinition;
  readonly standard: StandardModeDeclaration;
  /** Idempotent: unregisters from the host exactly once. */
  dispose(): Promise<void>;
}

/** Options of {@link createPresetModeController}. */
export interface PresetModeControllerOptions extends BuildPresetModeOptions {
  /** Standard declaration id to copy. */
  standardId?: string;
}

/** Default rows mirrored from the 0.1.6 generated mode directory. */
export interface PresetModeController {
  readonly capability: ModeCapability;
  /** The host's current standard declaration, read synchronously from the loader. */
  standard(): StandardModeDeclaration | null;
  /** Register the mode; safe to call repeatedly and concurrently. */
  register(): Promise<PresetModeRegistration>;
  /** Wait (bounded) for a late-composed standard declaration, then register. */
  registerWhenAvailable(wait?: WaitForStandardOptions): Promise<PresetModeRegistration>;
  /** The current registration, or null. */
  current(): PresetModeRegistration | null;
  /** Idempotent teardown; also unregisters a registration still in flight. */
  dispose(): Promise<void>;
}

/** Release one scope lease, tolerating the spellings a host may use. */
export async function releaseModeScope(lease: ModeScopeLease | undefined | null): Promise<void> {
  if (lease == null) return;
  const releasable = lease as {
    [Symbol.asyncDispose]?: () => Promise<void>;
    release?: () => Promise<void>;
    dispose?: () => Promise<void>;
  };
  const release = releasable[Symbol.asyncDispose] ?? releasable.release ?? releasable.dispose;
  if (typeof release !== 'function') throw new Error('模式作用域租约无法释放：宿主未提供异步释放方法');
  await release.call(lease);
}

function rowsOf(value: unknown): ToolSchemaRow[] {
  return Array.isArray(value) ? value.filter(entry => typeof recordOf(entry).name === 'string') as ToolSchemaRow[] : [];
}

/** Model-facing schemas, excluding executable fields on newer tool definitions. */
export function readToolSchemas(tools: ModeToolsLike | undefined, scope?: unknown): ToolSchemaRow[] {
  if (tools?.schemas) return rowsOf(tools.schemas(scope));
  if (tools?.getAll) return rowsOf(tools.getAll(scope)).map(({ name, description, parameters, deferLoading }) => ({
    name, description, parameters, ...(deferLoading === true ? { deferLoading } : {}),
  }));
  throw new Error('当前 DSH 未提供工具枚举服务（tools.schemas 或 tools.getAll）');
}

/** PTC exposes only its transport as a model entry. Read the selected root's bindings for the editor. */
export function readToolDefinitions(tools: ModeToolsLike, scope?: unknown): ToolSchemaRow[] {
  if (tools.schemas) return readToolSchemas(tools, scope);
  const entries = rowsOf(tools.getAll?.(scope));
  if (!entries.some(tool => tool.name === 'run_code')) return entries;
  const service = tools as ModeToolsLike & { selectRoot?(scope?: unknown): { bindings?(scope?: unknown): readonly ToolSchemaRow[] } };
  const root = service.selectRoot?.(scope);
  return [...entries, ...rowsOf(root?.bindings?.(scope))];
}

/**
 * Create the preset mode's registration controller.
 *
 * `register()` reads the standard declaration synchronously and then calls the
 * registry, which is why it is safe to start during the plugin's own
 * activation. The controller never touches `loader.await()`.
 */
export function createPresetModeController(
  host: ModeHostLike | undefined, options: PresetModeControllerOptions = {},
): PresetModeController {
  const capability = modeCapability(host);
  const standardId = options.standardId ?? STANDARD_MODE_ID;
  let active: PresetModeRegistration | null = null;
  let inflight: Promise<PresetModeRegistration> | null = null;
  let epoch = 0;

  async function performRegistration(): Promise<PresetModeRegistration> {
    if (!capability.declarative) throw new Error(capability.reason);
    const declaration = findStandardModeDeclaration(host?.loader, standardId);
    if (declaration === null) {
      throw new Error(`loader 条目中没有 ${AGENT_PRESET_PLUGIN} 且 config.id=${standardId} 的声明，无法复制标准模式组成。`);
    }
    const definition = buildPresetModeDefinition(declaration.definition, options);
    const register = host?.agentPresets?.register;
    if (typeof register !== 'function') throw new Error(capability.reason);
    const unregister = await register.call(host?.agentPresets, definition);
    let disposed = false;
    return {
      id: definition.id, definition, standard: declaration,
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        await unregister();
      },
    };
  }

  function registerMode(): Promise<PresetModeRegistration> {
    if (active !== null) return Promise.resolve(active);
    if (inflight !== null) return inflight;
    const started = epoch;
    const run = (async (): Promise<PresetModeRegistration> => {
      const registration = await performRegistration();
      if (started !== epoch) {
        await registration.dispose();
        throw new Error('预设模式注册在完成前已被释放。');
      }
      active = registration;
      return registration;
    })();
    const tracked = run.finally(() => { if (inflight === tracked) inflight = null; });
    inflight = tracked;
    return tracked;
  }

  return {
    capability,
    standard: () => findStandardModeDeclaration(host?.loader, standardId),
    current: () => active,
    register: registerMode,
    async registerWhenAvailable(wait: WaitForStandardOptions = {}): Promise<PresetModeRegistration> {
      if (findStandardModeDeclaration(host?.loader, standardId) === null) {
        await waitForStandardDeclaration(host, wait, standardId);
      }
      return registerMode();
    },
    async dispose(): Promise<void> {
      epoch += 1;
      const pending = inflight;
      if (pending !== null) { try { await pending; } catch { /* the pending registration released itself */ } }
      const current = active;
      active = null;
      if (current !== null) await current.dispose();
    },
  };
}

/** One mode's tool catalog, read through a lease that was released again. */
export interface ModeToolCatalog {
  readonly modeId: string;
  /** The scope key used for the read; its identity is the mode's generation. */
  readonly scope: unknown;
  readonly tools: ToolSchemaRow[];
}

/**
 * Read one mode's current tool catalog: acquire the scope lease, read
 * `tools.schemas(lease.key)`, then always release the lease.
 */
export async function readModeToolCatalog(host: ModeHostLike | undefined, modeId: string): Promise<ModeToolCatalog> {
  const service = host?.agentPresets;
  if (typeof service?.acquireScope !== 'function') {
    throw new Error('当前 DSH 未提供 agentPresets.acquireScope，无法读取模式工具目录。');
  }
  if (!host?.tools?.schemas && !host?.tools?.getAll) {
    throw new Error('当前 DSH 未提供工具枚举服务（tools.schemas 或 tools.getAll）');
  }
  const lease = await service.acquireScope(modeId);
  try {
    return { modeId, scope: lease.key, tools: readToolDefinitions(host.tools, lease.key) };
  } finally {
    await releaseModeScope(lease);
  }
}

/** Where one session's tool list came from. */
export type SessionCatalogSource = 'session' | 'mode' | 'none';

/** One session's tool list. */
export interface SessionToolCatalog {
  readonly sessionId: string;
  /**
   * `session`: read from the live session's own scope, i.e. the exact revision
   * it joined. `mode`: a cold-session fallback to the mode's CURRENT revision
   * (never proof of what that session used). `none`: no live agent and no
   * fallback requested.
   */
  readonly source: SessionCatalogSource;
  /** Present only for `mode`; the current generation's scope key. */
  readonly scope?: unknown;
  readonly tools: ToolSchemaRow[];
  /** Set when a read was attempted and failed; `tools` is then empty. */
  readonly error?: string;
}

/** Options of {@link readSessionToolCatalog}. */
export interface SessionCatalogOptions {
  /**
   * Mode to fall back to when the session has no live agent. The result is
   * marked `source: 'mode'` because an old session may hold another revision.
   */
  modeId?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read a session's tool list without ever mixing generations.
 *
 * A live session is read from its own agent context, which resolves the scope
 * chain it actually joined — including MCP tools registered dynamically on
 * that scope — even when the registry already serves a newer revision. Only a
 * session with no live agent may fall back to the mode's current revision, and
 * that result is labelled `'mode'` so a caller never presents it as the
 * session's tool set.
 */
export async function readSessionToolCatalog(
  host: ModeHostLike | undefined, sessionId: string, options: SessionCatalogOptions = {},
): Promise<SessionToolCatalog> {
  const agent = sessionId === '' ? undefined : host?.agents?.get(sessionId);
  const tools = agent?.ctx?.tools;
  if (tools?.schemas || tools?.getAll) {
    try {
      return { sessionId, source: 'session', tools: readToolDefinitions(tools, agent) };
    } catch (error) {
      return { sessionId, source: 'session', tools: [], error: errorText(error) };
    }
  }
  const modeId = options.modeId;
  if (modeId !== undefined && modeId !== '') {
    try {
      const catalog = await readModeToolCatalog(host, modeId);
      return { sessionId, source: 'mode', scope: catalog.scope, tools: catalog.tools };
    } catch (error) {
      return { sessionId, source: 'mode', tools: [], error: errorText(error) };
    }
  }
  return { sessionId, source: 'none', tools: [] };
}
