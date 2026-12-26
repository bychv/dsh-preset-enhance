import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { atomicFilePath, cleanAtomicTemps, isErrno, withWriterLock, writeAtomicFile } from './atomic-file.mjs';
import { normalizeToolState } from './tool-presets.mjs';
import { AUTO_PRESET_MODE_IDS } from './modes.mjs';
import { createDefaultSPresetLibrary, normalizeSPresetEditor, normalizeSPresetLibrary } from './s-preset-library.mjs';
import type { PresetState, SessionVariables, SubagentPresetMode, ToolCatalogRow, ToolPolicy } from './types.mjs';

const initialState = (): PresetState => ({
  version: 1,
  revision: 0,
  defaultPresetId: null,
  selectedPresetId: null,
  modeDefaultPresets: {},
  subagentPresetMode: 'inherit',
  subagentPresetId: null,
  subagentPresetSince: 0,
  sidePresetMode: 'inherit',
  sidePresetId: null,
  sidePresetSince: 0,
  deepseekSafetyCheck: 'omit',
  stripHarnessHeaders: false,
  deepseekBetaPrefix: false,
  forcePrefill: false,
  prefixToolCalls: false,
  prefixOutputExtraction: false,
  postToolPrefixMode: 'inherit',
  postToolPrefixText: '',
  prefixNonOfficialRemoveTools: true,
  protocolMode: 'chat-completions',
  autoEnableModes: [...AUTO_PRESET_MODE_IDS],
  autoEnableSince: Object.fromEntries(AUTO_PRESET_MODE_IDS.map(id => [id, 0])),
  toolCatalogs: {},
  modeToolPolicies: {},
  sessionToolPolicies: {},
  toolGroups: [],
  toolPresets: [],
  modeToolSelections: {},
  sessionToolSelections: {},
  presets: [],
  // The SPreset editor library is additive and unrelated to preset documents; a fresh
  // state starts with the seeded templates so the editor is usable immediately.
  sPresetLibrary: createDefaultSPresetLibrary(),
  sPresetEditor: { locks: {} },
  bindings: {},
  global: {},
  sessions: {},
});

/** Persisted JSON is untrusted: keep only plain objects, otherwise use an empty object. */
function recordOf<T>(value: unknown): Record<string, T> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, T> : {};
}

function normalizeOriginPreset(
  rawMode: unknown,
  rawId: unknown,
  rawSince: unknown,
  presetIds: ReadonlySet<string>,
): { mode: SubagentPresetMode; presetId: string | null; since: number } {
  const mode: SubagentPresetMode = rawMode === 'preset' || rawMode === 'disabled' ? rawMode : 'inherit';
  const parsedSince = Number(rawSince);
  const since = Number.isFinite(parsedSince) && parsedSince >= 0 ? parsedSince : 0;
  if (mode === 'preset') {
    if (typeof rawId === 'string' && presetIds.has(rawId)) return { mode, presetId: rawId, since };
    return { mode: 'inherit', presetId: null, since: 0 };
  }
  if (mode === 'disabled') return { mode, presetId: null, since };
  return { mode: 'inherit', presetId: null, since: 0 };
}

/** A replaced preset can retire a group still pinned by existing sessions. */
export function repairOrderGroups(state: PresetState, records = state.presets): void {
  const groups = new Map<string, Set<string>>();
  for (const record of records) {
    if (!record?.preset) continue;
    const order = record.preset.prompt_order;
    if (order != null && !Array.isArray(order)) continue;
    groups.set(record.id, new Set((order ?? []).map(group => String(group?.character_id))));
  }
  for (const binding of Object.values(state.bindings ?? {})) {
    if (binding?.characterId != null && groups.get(binding.presetId)?.has(String(binding.characterId)) === false) {
      binding.characterId = null;
    }
  }
}

// Conversation snapshots can contain private text. Never pick one implicitly, even in an empty library.
export function fallbackPreset(state: PresetState, index = 0) {
  const eligible = (record: PresetState['presets'][number]) => record && !record.sessionSnapshot;
  return [state.presets[index], state.presets[index - 1]].find(eligible) ?? state.presets.find(eligible);
}

function normalize(state: PresetState): PresetState {
  state.presets = Array.isArray(state.presets) ? state.presets : [];
  repairOrderGroups(state);
  state.defaultPresetId ??= null;
  const presetIds = new Set(state.presets.map(preset => preset?.id));
  state.modeDefaultPresets = Object.fromEntries(Object.entries(recordOf<string>(state.modeDefaultPresets))
    .filter(([modeId, presetId]) => modeId && typeof presetId === 'string' && presetIds.has(presetId)));
  const subagent = normalizeOriginPreset(state.subagentPresetMode, state.subagentPresetId, state.subagentPresetSince, presetIds);
  state.subagentPresetMode = subagent.mode;
  state.subagentPresetId = subagent.presetId;
  state.subagentPresetSince = subagent.since;
  const side = normalizeOriginPreset(state.sidePresetMode, state.sidePresetId, state.sidePresetSince, presetIds);
  state.sidePresetMode = side.mode;
  state.sidePresetId = side.presetId;
  state.sidePresetSince = side.since;
  const safetyCheck: unknown = state.deepseekSafetyCheck;
  state.deepseekSafetyCheck = safetyCheck === true || safetyCheck === 'high' ? 'high' : safetyCheck === 'low' ? 'low' : 'omit';
  state.stripHarnessHeaders = state.stripHarnessHeaders === true;
  state.deepseekBetaPrefix = state.deepseekBetaPrefix === true;
  state.forcePrefill = state.forcePrefill === true;
  state.prefixToolCalls = state.prefixToolCalls === true;
  state.prefixOutputExtraction = state.prefixOutputExtraction === true;
  state.prefixNonOfficialRemoveTools = state.prefixNonOfficialRemoveTools !== false;
  state.postToolPrefixMode = state.postToolPrefixMode === 'custom' ? 'custom' : 'inherit';
  state.postToolPrefixText = typeof state.postToolPrefixText === 'string' ? state.postToolPrefixText : '';
  // Absent on every state written before the protocol switch existed: default to the
  // fully compatible chat-completions path rather than silently choosing Messages.
  state.protocolMode = state.protocolMode === 'messages' ? 'messages' : 'chat-completions';
  delete state.prefixRelayUrl;
  state.selectedPresetId ??= state.defaultPresetId ?? fallbackPreset(state)?.id ?? null;
  if (!state.presets.some(preset => preset?.id === state.selectedPresetId)) {
    state.selectedPresetId = state.presets.find(preset => preset?.id === state.defaultPresetId)?.id ??
      fallbackPreset(state)?.id ?? null;
  }
  state.autoEnableModes = [...new Set([...AUTO_PRESET_MODE_IDS, ...(Array.isArray(state.autoEnableModes) ? state.autoEnableModes : [])])];
  state.autoEnableSince = recordOf<number>(state.autoEnableSince);
  for (const id of AUTO_PRESET_MODE_IDS) state.autoEnableSince[id] = 0;
  state.toolCatalogs = recordOf<ToolCatalogRow[]>(state.toolCatalogs);
  state.modeToolPolicies = recordOf<ToolPolicy>(state.modeToolPolicies);
  state.sessionToolPolicies = recordOf<ToolPolicy>(state.sessionToolPolicies);
  // Migrate the short-lived single-mode draft without losing a user's choices.
  if (Array.isArray(state.toolCatalog) && !state.toolCatalogs['st-preset']) state.toolCatalogs['st-preset'] = state.toolCatalog as ToolCatalogRow[];
  if (state.toolPolicy && !state.modeToolPolicies['st-preset']) state.modeToolPolicies['st-preset'] = recordOf<boolean>(state.toolPolicy);
  delete state.toolCatalog;
  delete state.toolPolicy;
  // Tool groups, presets and selections are additive; old states simply have none.
  normalizeToolState(state);
  // A state file written before the SPreset library existed gets the seeded templates once;
  // a library the user emptied stays empty, because the field is then present with zero entries.
  state.sPresetLibrary = normalizeSPresetLibrary(state.sPresetLibrary);
  state.sPresetEditor = normalizeSPresetEditor(state.sPresetEditor);
  return state;
}

function parseState(raw: string): { state: PresetState; legacySessions: boolean } {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) {
    throw new Error('不支持的预设数据库版本');
  }
  const state = normalize(parsed as PresetState);
  const sessions: [string, SessionVariables][] = [];
  let legacySessions = false;
  for (const [id, entry] of Object.entries(recordOf<SessionVariables & { key?: string }>(state.sessions))) {
    if (typeof entry?.presetId !== 'string') { legacySessions = true; continue; }
    const local = recordOf<string>(entry.result?.local);
    // Keep the old key for deduplication, but never let an older build treat this
    // compact row as a usable compiled result. Older builds can still read local.
    if (typeof entry.key === 'string') {
      legacySessions = true;
      sessions.push([id, { presetId: entry.presetId, result: { local }, replay: { key: entry.key } }]);
    } else {
      sessions.push([id, { presetId: entry.presetId, result: { local }, ...(entry.replay ? { replay: entry.replay } : {}) }]);
    }
  }
  state.sessions = Object.fromEntries(sessions);
  return { state, legacySessions };
}

const CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;

interface StoreQueue {
  tail: Promise<unknown>;
  listeners?: Set<(state: Readonly<PresetState>) => void>;
  nextCleanup?: number;
  snapshot?: { stamp: string; state: PresetState } | undefined;
  loading?: { stamp: string; promise: Promise<PresetState> } | undefined;
}

function deepFreeze<T>(root: T): T {
  if (!root || typeof root !== 'object') return root;
  const pending: object[] = [root];
  while (pending.length) {
    const value = pending.pop()!;
    if (Object.isFrozen(value)) continue;
    Object.freeze(value);
    for (const child of Object.values(value)) if (child && typeof child === 'object') pending.push(child);
  }
  return root;
}

interface TransactionOptions<T> {
  shouldWrite?: (result: T) => boolean;
  compactLegacy?: boolean;
  signal?: AbortSignal;
}

const QUEUES_KEY = Symbol.for('dsh-preset-enhance.preset-store-queues');

function sharedQueues(): Map<string, StoreQueue> {
  const globals = globalThis as unknown as Record<symbol, Map<string, StoreQueue> | undefined>;
  let queues = globals[QUEUES_KEY];
  if (!queues) { queues = new Map<string, StoreQueue>(); globals[QUEUES_KEY] = queues; }
  return queues;
}

function queueFor(key: string): StoreQueue {
  const queues = sharedQueues();
  let queue = queues.get(key);
  if (!queue) { queue = { tail: Promise.resolve() }; queues.set(key, queue); }
  return queue;
}

/** Append one job to its path queue. The stored tail never rejects, so one failure cannot stall the queue. */
function enqueueWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const queue = queueFor(key);
  const work = queue.tail.then(task);
  queue.tail = work.then(() => undefined, () => undefined);
  return work;
}

/** Thrown when a transaction is started on a PresetStore instance that was already closed. */
export class PresetStoreClosedError extends Error {
  readonly code = 'PRESET_STORE_CLOSED';
  constructor(file: string) {
    super('预设存储已关闭，已拒绝新的写入：' + file);
    this.name = 'PresetStoreClosedError';
  }
}

/** Serialized atomic updates prevent lost editor writes. */
export class PresetStore {
  readonly file: string;
  #key: string;
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(file: string) {
    this.file = file;
    this.#key = resolve(file);
  }

  /** Whether close() was called; from then on new transactions are refused. */
  get closed(): boolean { return this.#closed; }

  async #read(file = this.file): Promise<ReturnType<typeof parseState> & { missing: boolean }> {
    try {
      return { ...parseState(await readFile(file, 'utf8')), missing: false };
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
      return { state: initialState(), legacySessions: false, missing: true };
    }
  }

  /** Side-effect free: reading a missing file returns a fresh state and does not create it. */
  async read(): Promise<PresetState> {
    return structuredClone(await this.snapshot());
  }

  async snapshot(): Promise<PresetState> {
    if (this.#closed) {
      const { state } = await this.#read();
      return deepFreeze(state);
    }
    const queue = queueFor(this.#key);
    const info = await stat(this.file, { bigint: true }).catch(error => {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    });
    if (!info) {
      queue.snapshot = undefined;
      queue.loading = undefined;
      return deepFreeze(initialState());
    }
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    if (queue.snapshot?.stamp === stamp) return queue.snapshot.state;
    if (queue.loading?.stamp === stamp) return await queue.loading.promise;
    const loading: { stamp: string; promise: Promise<PresetState> } = { stamp, promise: null! };
    loading.promise = (async () => {
      const { state, missing } = await this.#read();
      deepFreeze(state);
      if (queue.loading === loading) {
        if (missing) queue.snapshot = undefined;
        else if (!this.#closed) queue.snapshot = { stamp, state };
      }
      return state;
    })();
    queue.loading = loading;
    try {
      return await loading.promise;
    } finally {
      if (queue.loading === loading) queue.loading = undefined;
    }
  }

  /** Clean abandoned temps and compact legacy sessions on activation. */
  async maintain(): Promise<void> {
    // A missing parent is normal on a new install. Leave it untouched until a write.
    const entries = await readdir(dirname(this.#key)).catch(error => {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    });
    if (entries.some(name => name === basename(this.#key) || name.startsWith(basename(this.#key) + '.'))) {
      await this.transaction(() => undefined, { shouldWrite: () => false, compactLegacy: true });
    }
  }

  /** Post-commit notifications, shared across instances of the same state file. */
  subscribe(listener: (state: PresetState) => void): () => void {
    return this.observe(state => listener(structuredClone(state)));
  }

  observe(listener: (state: Readonly<PresetState>) => void): () => void {
    const queue = queueFor(this.#key);
    (queue.listeners ??= new Set()).add(listener);
    return () => { queue.listeners?.delete(listener); };
  }

  /** Lock the complete read-modify-write across processes. Observers see committed state only. */
  transaction<T>(fn: (state: PresetState) => T | Promise<T>, options: TransactionOptions<T> = {}): Promise<T> {
    if (this.#closed) return Promise.reject(new PresetStoreClosedError(this.file));
    return enqueueWrite(this.#key, async () => {
      options.signal?.throwIfAborted();
      await mkdir(dirname(this.#key), { recursive: true, mode: 0o700 });
      const file = await atomicFilePath(this.#key);
      const queue = queueFor(this.#key);
      const outcome = await withWriterLock(file, async () => {
        if (options.compactLegacy || Date.now() >= (queue.nextCleanup ?? 0)) {
          queue.nextCleanup = Date.now() + CLEANUP_INTERVAL_MS;
          await cleanAtomicTemps(file).catch(error => console.warn('preset-enhance: could not scan abandoned state files', error));
        }
        const { state, legacySessions } = await this.#read(file);
        options.signal?.throwIfAborted();
        const result = await fn(state);
        options.signal?.throwIfAborted();
        const write = (options.compactLegacy && legacySessions) || (options.shouldWrite?.(result) ?? true);
        if (write) {
          await writeAtomicFile(file, JSON.stringify(state), options.signal);
          queue.snapshot = undefined;
          queue.loading = undefined;
        }
        return { result, committed: write ? state : undefined };
      }, options.signal);
      const { committed } = outcome;
      if (committed && queue.listeners?.size) {
        for (const listener of [...queue.listeners]) {
          try { listener(committed); } catch { /* Observers cannot fail a committed write. */ }
        }
      }
      return outcome.result;
    });
  }

  /**
   * Wait for every write queued on this path so far (including writes made by
   * other instances). Never rejects and is safe to call twice: a failed
   * transaction is reported by its own promise, not by the drain.
   */
  async drain(): Promise<void> {
    await queueFor(this.#key).tail;
  }

  /**
   * Dispose this instance: refuse new transactions, let already-queued work
   * finish, then resolve once the path queue is empty. Idempotent - the second
   * call returns the same promise. Reads stay available (they never write).
   */
  close(): Promise<void> {
    this.#closed = true;
    const queue = queueFor(this.#key);
    queue.snapshot = undefined;
    queue.loading = undefined;
    this.#closing ??= this.drain();
    return this.#closing;
  }
}
