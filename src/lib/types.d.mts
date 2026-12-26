/**
 * Domain model shared by the storage, preset compiler, tool policy and the
 * plugin entry. Field names mirror what is persisted in state.json and in
 * exported preset packages; every persisted shape keeps an index signature so
 * unknown fields written by a newer plugin version survive a round trip.
 */
import type { ContentBlock, HostMessage, MessageSource } from '../host-types.mjs';

export type { ContentBlock, HostMessage, MessageSource };

/* ------------------------------------------------------------------ macros */

export interface MacroContext {
  /** Preset-local variables (never global state). */
  local: Record<string, string>;
  /** Variables shared across the session and persisted with the state file. */
  global: Record<string, string>;
  values: Record<string, string>;
  warnings: string[];
  random: () => number;
  /** Present when the stream is seeded; a worker replays its draws to continue it. */
  seed?: string;
  /** Macro random draws consumed so far. */
  draws: number;
  remaining: number;
  /** Applied to every macro-resolved value at the outermost level only (regex ESCAPED mode). */
  valueTransform?: (value: string) => string;
}

export interface MacroContextOptions {
  local?: Record<string, string>;
  global?: Record<string, string>;
  values?: Record<string, unknown>;
  random?: () => number;
  /** Seeded stream; omit only when the caller supplies its own random function. */
  seed?: string | number;
  valueTransform?: (value: string) => string;
}

/** One matchable text run, with the channel and floor it belongs to. */
export interface RegexSegment {
  text: string;
  target: PromptRegexTarget;
  depth: number;
}

/** Bounds enforced around one worker task. */
export interface RegexLimits {
  timeoutMs: number;
  maxRules: number;
  maxSegmentChars: number;
  maxTotalChars: number;
  maxOutputChars: number;
  maxReplacements: number;
}

/** One preparation handed to the worker: every segment of a single compilation. */
export interface RegexPreparation {
  channel?: 'prompt' | 'display';
  segments: RegexSegment[];
  scripts: readonly RegexScript[];
  seed?: string;
  draws: number;
  local: Record<string, string>;
  global: Record<string, string>;
  values: Record<string, string>;
}

export interface RegexPreparationResult {
  texts: string[];
  applied: string[];
  local: Record<string, string>;
  global: Record<string, string>;
  draws: number;
  warnings: string[];
  replacements: number;
}

export interface RegexWorkerTask extends RegexPreparation {
  limits: RegexLimits;
  /** Two int32 slots: 0 signals completion, 1 carries the running rule index. */
  control: SharedArrayBuffer;
}

export interface RegexWorkerReply {
  ok: boolean;
  error?: string;
  rule?: string;
  texts?: string[];
  applied?: string[];
  local?: Record<string, string>;
  global?: Record<string, string>;
  draws?: number;
  warnings?: string[];
  replacements?: number;
}

export interface RegexRunnerOptions {
  timeoutMs?: number;
  maxRules?: number;
  maxSegmentChars?: number;
  maxTotalChars?: number;
  maxOutputChars?: number;
  maxReplacements?: number;
}

/** Synchronous, terminable regex execution. */
export interface RegexRunner {
  run(preparation: RegexPreparation): RegexPreparationResult;
  dispose(): void;
}

/* ---------------------------------------------------------- prompt regex */

/** One Tavern regex script as stored in a preset; unknown fields survive a round trip. */
export interface RegexScript {
  id?: string;
  scriptName?: string;
  findRegex?: string;
  replaceString?: string;
  trimStrings?: string[];
  /** Tavern placement set: 1 = user_input, 2 = ai_output; other values are kept but not run. */
  placement?: number | number[];
  markdownOnly?: boolean;
  promptOnly?: boolean;
  runOnEdit?: boolean;
  /** 0/NONE keeps the pattern as written, 1/RAW expands macros, 2/ESCAPED escapes expanded values. */
  substituteRegex?: number | string;
  minDepth?: number;
  maxDepth?: number;
  disabled?: boolean;
  [key: string]: unknown;
}

/** This plugin's own execution switches, stored beside the rules. */
export interface PromptRegexOptions {
  enabled: boolean;
  includePrefill: boolean;
}

/** Chat text a rule can target in this version. */
export type PromptRegexTarget = 'user' | 'assistant';

/** Why one rule runs or does not, for the workbench to display. */
export interface RegexScriptPlan {
  runs: boolean;
  supported: boolean;
  targets: PromptRegexTarget[];
  unsupportedPlacements: number[];
  reason: string;
}

/* ------------------------------------------------------------------ preset */

export type PresetRole = 'system' | 'user' | 'assistant' | 'model' | 'tool';

/**
 * One context file a preset prompt carries. Bytes reach the request either from an
 * editor-pasted `data` payload or from an `asset` shipped with a share package;
 * `attachmentId` caches the durable reference taken the first time those bytes were
 * admitted by the host attachment service.
 */
export interface PresetContextFile {
  kind: 'image' | 'file';
  mediaType: string;
  /** Canonical base64 without a data-URL prefix. */
  data?: string;
  /** sha256 hex of the bytes, when the bytes travel with the package assets. */
  asset?: string;
  /** Durable host attachment reference cached after the first admission. */
  attachmentId?: string;
  name?: string;
  width?: number;
  height?: number;
}

export interface PresetPrompt {
  identifier: string;
  name?: string;
  content?: string;
  role?: PresetRole;
  /**
   * Thinking text emitted ahead of this entry's message. Reaches the wire as DeepSeek's
   * `reasoning_content`; allowed on assistant/model entries and on tool entries, where it is the
   * thinking that preceded the fabricated call. Counts towards prompt tokens.
   */
  reasoning?: string;
  /**
   * Only for `role: 'tool'`: the fabricated call(s) this entry emits. The compiler mints the ids and
   * pairs them with the entry's text, so the reset works without touching a real tool.
   */
  tool_calls?: { name: string; arguments?: string | Record<string, unknown>; id?: string; isError?: boolean }[];
  /**
   * Only for `role: 'tool'`: which call the text answers. `"self"` (or empty) means the call this
   * same entry fabricates; any other value must be one of the entry's own call ids.
   */
  tool_call_id?: string;
  /**
   * Only for `role: 'tool'`: one result text per fabricated call, aligned with `tool_calls` by
   * index. When present its length must match; `content` stays the fallback for every call.
   */
  tool_results?: string[];
  /**
   * Only for `role: 'tool'`: visible assistant text placed ahead of the tool-call blocks, so one
   * assistant turn can both say something and call tools.
   */
  call_text?: string;
  /** Optional images/files injected with this prompt, ahead of its text. */
  contextFiles?: PresetContextFile[];
  /** Legacy single-file field; still honoured and treated as a one-element list. */
  contextFile?: PresetContextFile;
  injection_position?: number;
  injection_depth?: number;
  injection_order?: number;
  injection_trigger?: string[];
  enabled?: boolean;
  marker?: boolean;
  [key: string]: unknown;
}

export interface PromptOrderEntry {
  identifier: string;
  enabled: boolean;
}

export interface PromptOrderGroup {
  character_id?: string | number;
  order: PromptOrderEntry[];
}

export interface SillyTavernPreset {
  dsh_prefill_target?: 'reasoning' | 'content';
  /**
   * Guidance prepended to the newest user message of each request, separated by one blank line.
   * Only the message that is last on this request carries it, so it never accumulates in history.
   */
  dsh_user_prefix?: string;
  dsh_spreset_tools_enabled?: boolean;
  prompts: PresetPrompt[];
  prompt_order?: PromptOrderGroup[];
  assistant_prefill?: string;
  dsh_system_prompt_enabled?: boolean;
  dsh_system_prompt_templates?: Record<string, string>;
  dsh_system_prompt_sections?: import('./dsh-system-template.mjs').DshSectionTemplates;
  dsh_request?: { max_tokens?: number; stream?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}

export interface CompiledEntry {
  identifier: string;
  name: string;
  role: string;
  text: string;
}

export interface AssistantPrefix {
  active: boolean;
  /** `assistant_prefill` or `ordered-prompt`; widened while the compiler module migrates. */
  kind?: string;
  messageId?: string;
}

/** What one compilation did with the preset's prompt-side regex rules. */
export interface PromptRegexSummary {
  enabled: boolean;
  includePrefill: boolean;
  rules: number;
  applied: string[];
}
export interface CompiledPreset {
  messages: HostMessage[];
  entries: CompiledEntry[];
  assistantPrefix: AssistantPrefix;
  local: Record<string, string>;
  global: Record<string, string>;
  warnings: string[];
  /** Present on every compilation so the workbench can show rule state. */
  promptRegex?: PromptRegexSummary;
}

export interface CompilePresetOptions {
  templateCatalog?: import('../template-api.mjs').TemplateCatalogSnapshot;
  omitDynamicPrefill?: boolean;
  dynamicBodies?: Record<string, import('./template-bindings.mjs').DynamicBody>;
  dshSystemTemplate?: import('./dsh-system-template.mjs').DshSystemTemplate;
  seed?: string;
  local?: Record<string, string>;
  global?: Record<string, string>;
  values?: Record<string, unknown>;
  markers?: Record<string, string>;
  characterId?: string | number | null;
  trigger?: string;
  postToolPrefix?: string;
  /**
   * Manual fallback: close the request with the last assistant entry the preset itself declares,
   * ignoring assistant text that Tavern markers or the conversation contribute.
   */
  forcePrefill?: boolean;
}

/* -------------------------------------------------------------------- tools */

export interface ToolRef {
  modeId: string;
  toolName: string;
}

export interface ToolGroup {
  id: string;
  name: string;
  description: string;
  order: number;
  members: ToolRef[];
}

export interface ToolPresetRule extends ToolRef {
  enabled: boolean;
}

/** A validated preset body whose id is still null until it is stored. */
export interface ToolPresetDraft {
  id: string | null;
  name: string;
  description: string;
  defaultEnabled: boolean;
  groupIds: string[];
  rules: ToolPresetRule[];
  updatedAt: string;
}

export interface ToolPreset extends Omit<ToolPresetDraft, 'id'> {
  id: string;
}

export type ToolSelection =
  | { kind: 'inherit' }
  | { kind: 'custom' }
  | { kind: 'preset'; presetId: string };

export interface ToolCatalogRow {
  name: string;
  description: string;
}

export type ToolCatalogMap = Record<string, ToolCatalogRow[]>;
export type ToolPolicy = Record<string, boolean>;

/* -------------------------------------------------------- preset packages */

export interface PresetPackagePrefill {
  enabled: boolean;
  toolCalls: boolean;
  removeNonOfficialTools: boolean;
  extractOutput?: boolean;
  postToolPrefix: { mode: 'inherit' | 'custom'; text: string };
}

export interface ToolsSection {
  version: number;
  applicable?: boolean;
  activePresetId: string | null;
  presets: ToolPreset[];
  groups: ToolGroup[];
  [key: string]: unknown;
}

export interface PresetPackageDocument {
  format: string;
  version: number;
  metadata?: { name?: string; [key: string]: unknown };
  preset?: { format?: string; data?: SillyTavernPreset; [key: string]: unknown };
  prefill?: PresetPackagePrefill;
  tools?: ToolsSection;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PresetRecord {
  sessionSnapshot?: boolean;
  id: string;
  name: string;
  preset: SillyTavernPreset;
  sharePackage?: PresetPackageDocument;
  [key: string]: unknown;
}

export interface PresetBinding {
  enabled: boolean;
  presetId: string;
  characterId: string | null;
  values: Record<string, string>;
  markers: Record<string, string>;
  inherited?: boolean;
  [key: string]: unknown;
}

export interface SessionCompilation {
  key: string;
  at: string;
  presetId: string;
  result: CompiledPreset;
  /** Messages-mode adaptation notes for this compilation; absent for chat-completions. */
  protocolNotes?: string[];
  [key: string]: unknown;
}

/** Previous values of the keys modified by a committed compilation. Null means absent. */
export type MacroBefore = Record<string, string | null>;

export interface SessionVariables {
  presetId: string;
  result: { local: Record<string, string> };
  /** A matching compilation must render again without committing the same macro effects twice. */
  replay?: { key: string; local?: MacroBefore; global?: MacroBefore };
}

/* ------------------------------------------------------------- state file */

/** Wire protocol the plugin adapts the preset injection to. */
export type PresetProtocol = 'chat-completions' | 'messages';

/* ------------------------------------------------------------ SPreset editor */

/**
 * One reusable entry in the SPreset editor's own library.
 *
 * The library lives in the plugin state file, never inside a preset document, so
 * browsing or editing templates can never change what a preset contains or exports.
 */
export interface SPresetLibraryEntry {
  id: string;
  title: string;
  role: string;
  content: string;
  /** 'template' entries are the seeded starting points; 'snippet' entries are the user's own. */
  kind: 'template' | 'snippet';
  /** True for the templates the plugin seeds, so the editor can offer to restore them. */
  builtin: boolean;
  /**
   * Insertion shape carried into the preset when the template joins the chain. Only fields the
   * compiler reads: injection_position, injection_depth, injection_order, injection_trigger.
   */
  injectionPosition?: 0 | 1;
  injectionDepth?: number;
  injectionOrder?: number;
  injectionTrigger?: string[];
  /** Context files carried along when the entry joins the chain. */
  contextFiles?: PresetContextFile[];
  /** Reference-editor flags kept for round-tripping; this plugin does not read them. */
  hideFromList?: boolean;
  forbidOverrides?: boolean;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface SPresetLibrary {
  entries: SPresetLibraryEntry[];
}

/**
 * SPreset editor state that belongs to the editor, not to any preset document.
 *
 * Entry locks live here rather than being derived from a preset field: the Tavern field
 * (forbid_overrides) already exists in imported presets with its own meaning, so reading it as
 * "locked in this editor" would lock most entries of a normal preset the first time it is opened.
 */
export interface SPresetEditorState {
  /** presetId -> identifiers whose body is locked against editing in this editor. */
  locks: Record<string, string[]>;
}

export type DeepSeekSafetyCheckLevel = 'omit' | 'low' | 'high';

export type SubagentPresetMode = 'inherit' | 'preset' | 'disabled';

export interface PresetState {
  version: number;
  revision: number;
  defaultPresetId: string | null;
  selectedPresetId: string | null;
  modeDefaultPresets: Record<string, string>;
  subagentPresetMode: SubagentPresetMode;
  subagentPresetId: string | null;
  subagentPresetSince: number;
  sidePresetMode: SubagentPresetMode;
  sidePresetId: string | null;
  sidePresetSince: number;
  deepseekSafetyCheck: DeepSeekSafetyCheckLevel;
  stripHarnessHeaders: boolean;
  deepseekBetaPrefix: boolean;
  /**
   * Manual fallback for prefill detection: send the assistant-prefix continuation even when the
   * preset does not look like a prefill preset. It also implies `deepseekBetaPrefix`, so one
   * switch is enough to reach the compatibility path.
   */
  forcePrefill: boolean;
  prefixToolCalls: boolean;
  prefixOutputExtraction: boolean;
  postToolPrefixMode: 'inherit' | 'custom';
  postToolPrefixText: string;
  prefixNonOfficialRemoveTools: boolean;
  /**
   * Which protocol the preset injection is compiled for. Defaults to
   * chat-completions, where the full compatibility path applies.
   */
  protocolMode: PresetProtocol;
  autoEnableModes: string[];
  autoEnableSince: Record<string, number>;
  toolCatalogs: ToolCatalogMap;
  modeToolPolicies: Record<string, ToolPolicy>;
  sessionToolPolicies: Record<string, ToolPolicy>;
  toolGroups: ToolGroup[];
  toolPresets: ToolPreset[];
  modeToolSelections: Record<string, ToolSelection>;
  sessionToolSelections: Record<string, ToolSelection>;
  presets: PresetRecord[];
  /** SPreset editor library: its own collection, deliberately unrelated to preset documents. */
  sPresetLibrary: SPresetLibrary;
  /** SPreset editor entry locks, keyed by preset id. */
  sPresetEditor: SPresetEditorState;
  bindings: Record<string, PresetBinding>;
  global: Record<string, string>;
  sessions: Record<string, SessionVariables>;
  /** Fields written by a newer version are preserved but not modelled. */
  [key: string]: unknown;
}
