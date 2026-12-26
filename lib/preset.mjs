import { DYNAMIC_PREFILL_ID } from './external-prefill.mjs';
import { isCompactionCheckpoint, isUserAuthored } from './compaction.mjs';
import { DSH_TEMPLATE_ID, validateDshTemplates, validateDshSections } from './dsh-system-template.mjs';
import { dshTemplateParts } from './dsh-template-source.mjs';
import { validateRequestSettings } from './request-settings.mjs';
import { MAX_PRESET_CONTEXT_BYTES, PRESET_CONTEXT_BLOCK, contextFilesOf, presetContextEncodedBytes, validateContextFiles } from './context-files.mjs';
import { applyHistoryPatches, historyInsertionIndex, validateHistoryPatches } from './history-patches.mjs';
import { createMacroContext, renderMacros } from './macros.mjs';
import { resolveTemplateBindings, templateBindings } from './template-bindings.mjs';
import { PREFILL_DEPTH, applyChatSegments, buildChatDepths, chatTargetOf, depthInWindow, isPatternUsable, planChatMessage, readPromptRegexOptions, readRegexScripts, regexName, regexPlacement } from './prompt-regex.mjs';
import { getRegexRunner } from './regex-runner.mjs';
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// 'tool' is a wire role with hard protocol requirements (a matching tool_call_id, and it must
// directly follow the assistant call it answers), so it is accepted here but constrained below.
const PRESET_ROLES = ['system', 'user', 'assistant', 'model', 'tool'];
/**
 * `tool_call_id` value meaning "answer the call this same entry fabricates". The compiler mints a
 * real id for the pair, so a preset never has to guess or keep two fields in sync.
 */
export const SELF_TOOL_CALL_ID = 'self';
/**
 * Deterministic call id for a fabricated exchange: same preset, same entry, same seed -> same id,
 * so the compiled result is stable and a relayed/retried request keeps its pairing.
 */
function toolCallIdFor(identifier, index) {
    return 'preset-' + identifier + '-' + index;
}
/** Normalize `tool_calls`; returns null when the shape is unusable. */
function toolCallIds(value) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        return null;
    const out = [];
    for (const raw of value) {
        if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name.trim())
            return null;
        const args = raw.arguments === undefined ? '{}'
            : typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments);
        out.push({ name: raw.name.trim(), arguments: args, ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}) });
    }
    return out;
}
/**
 * Validate untrusted preset JSON (file import, share package, editor save) and
 * return it unchanged. Validation is intentionally structural: unknown fields
 * survive, only the fields the compiler relies on are checked.
 */
export function validatePreset(preset) {
    if (!isRecord(preset) || !Array.isArray(preset.prompts) || preset.prompts.length > 2000)
        throw new Error('预设必须包含 prompts 数组（最多 2000 项）');
    if (preset.dsh_system_prompt_enabled != null && typeof preset.dsh_system_prompt_enabled !== 'boolean') {
        throw new Error('dsh_system_prompt_enabled 必须是布尔值');
    }
    if (preset.dsh_spreset_tools_enabled !== undefined && typeof preset.dsh_spreset_tools_enabled !== 'boolean')
        throw new Error('dsh_spreset_tools_enabled 必须是布尔值');
    if (preset.dsh_user_prefix !== undefined && typeof preset.dsh_user_prefix !== 'string') {
        throw new Error('dsh_user_prefix 必须是文本');
    }
    validateDshTemplates(preset.dsh_system_prompt_templates);
    validateDshSections(preset.dsh_system_prompt_sections);
    validateRequestSettings(preset.dsh_request);
    if (preset.dsh_prefill_target !== undefined && preset.dsh_prefill_target !== 'reasoning' && preset.dsh_prefill_target !== 'content') {
        throw new Error('dsh_prefill_target 必须为 reasoning 或 content');
    }
    const ids = new Set();
    let presetBytes = 0;
    templateBindings(preset);
    for (const p of preset.prompts) {
        if (!isRecord(p) || typeof p.identifier !== 'string' || !p.identifier || ids.has(p.identifier))
            throw new Error('提示词 identifier 缺失或重复');
        ids.add(p.identifier);
        if (p.content != null && typeof p.content !== 'string')
            throw new Error('content 必须是文本');
        if (p.role != null && !PRESET_ROLES.includes(p.role))
            throw new Error(`不支持的角色：${String(p.role)}`);
        if (p.injection_position != null && ![0, 1].includes(p.injection_position))
            throw new Error('injection_position 必须是 0 或 1');
        if (p.injection_depth != null && (!Number.isInteger(p.injection_depth) || p.injection_depth < 0))
            throw new Error('injection_depth 必须是非负整数');
        if (p.injection_order != null && !Number.isInteger(p.injection_order))
            throw new Error('injection_order 必须是整数');
        if (p.injection_trigger != null && !Array.isArray(p.injection_trigger))
            throw new Error('injection_trigger 必须是数组');
        validateContextFiles(p.contextFiles, p.contextFile, '提示词 ' + String(p.identifier));
        // The host refuses images outside user messages: its Messages serializer throws
        // UNSUPPORTED_CONTENT and the chat serializer silently degrades the image to a placeholder.
        // An entry carrying context files therefore has to be a user entry.
        if (contextFilesOf(p).length > 0 && p.role !== 'user') {
            throw new Error('提示词 ' + String(p.identifier) + ' 带上下文文件，角色必须是 user：宿主只接受 user 消息中的图片');
        }
        // Thinking only exists on assistant turns: a system/user row carrying respecting_content would
        // be rejected by the provider, and a tool row's thinking belongs to its call message.
        if (p.reasoning !== undefined) {
            if (typeof p.reasoning !== 'string')
                throw new Error('提示词 ' + String(p.identifier) + ' 的 reasoning 必须是文本');
            if (p.reasoning.trim() && !['assistant', 'model', 'tool'].includes(String(p.role ?? ''))) {
                throw new Error('提示词 ' + String(p.identifier) + ' 有 reasoning，角色必须是 assistant、model 或 tool');
            }
        }
        // A tool message is a result, never a request: it needs the id of the call it answers, and it
        // has to sit exactly where that call happened. Both are checked by the compiler, which knows
        // the final order; here only the entries that can never satisfy them are refused.
        if (p.role === 'tool') {
            // A preset-authored exchange: the entry fabricates the call (`tool_calls`), its result
            // (`tool_call_id`), or both. "self"/空白 means "the call this entry creates itself", so the
            // editor never has to invent an id and never has to keep two fields in sync.
            if (p.marker === true)
                throw new Error('提示词 ' + String(p.identifier) + ' 是 tool 角色，不能是标记条目');
            const callIds = toolCallIds(p.tool_calls);
            if (callIds === null)
                throw new Error('提示词 ' + String(p.identifier) + ' 的 tool_calls 必须是 { name, arguments } 数组');
            const answers = typeof p.tool_call_id === 'string' ? p.tool_call_id.trim() : '';
            if (callIds.length === 0 && (!answers || answers === SELF_TOOL_CALL_ID)) {
                throw new Error('提示词 ' + String(p.identifier) + ' 是 tool 角色，需要 tool_calls（虚构工具调用）或 tool_call_id（回答哪个调用）');
            }
            // Without its own calls the entry can only answer itself; a literal foreign id would emit a
            // tool message nobody called, which the provider rejects.
            if (callIds.length === 0 && answers !== SELF_TOOL_CALL_ID) {
                throw new Error('提示词 ' + String(p.identifier) + ' 没有 tool_calls 时，tool_call_id 只能是 self');
            }
            // Duplicate ids would emit two calls with one identity and break the pairing.
            const seenIds = new Set();
            for (const call of callIds) {
                if (call.id === undefined)
                    continue;
                if (seenIds.has(call.id))
                    throw new Error('提示词 ' + String(p.identifier) + ' 的 tool_calls 存在重复 id：' + call.id);
                seenIds.add(call.id);
            }
            if (callIds.length > 1) {
                // One explicit id cannot cover several calls: the compiler must answer every call, so a
                // single id would leave the rest unanswered. Multi-call entries use self (or leave it out).
                if (answers && answers !== SELF_TOOL_CALL_ID) {
                    throw new Error('提示词 ' + String(p.identifier) + ' 有 ' + callIds.length +
                        ' 个 tool_calls：tool_call_id 只能留空或写 self，不能指定单个 id');
                }
            }
            else if (callIds.length === 1 && answers && answers !== SELF_TOOL_CALL_ID && !callIds.some(call => call.id === answers)) {
                // A single call may pin its id; anything else would answer a call that does not exist.
                throw new Error('提示词 ' + String(p.identifier) + ' 的 tool_call_id 与本条 tool_calls 不匹配');
            }
            // Per-call results are index-aligned: a shorter or longer list would silently mislabel data.
            if (p.tool_results !== undefined) {
                if (!Array.isArray(p.tool_results) || p.tool_results.some(item => typeof item !== 'string')) {
                    throw new Error('提示词 ' + String(p.identifier) + ' 的 tool_results 必须是文本数组');
                }
                if (callIds.length > 0 && p.tool_results.length !== callIds.length) {
                    throw new Error('提示词 ' + String(p.identifier) + ' 的 tool_results 有 ' + p.tool_results.length +
                        ' 项，但 tool_calls 有 ' + callIds.length + ' 个调用，必须一一对应');
                }
            }
            if (p.call_text !== undefined && typeof p.call_text !== 'string') {
                throw new Error('提示词 ' + String(p.identifier) + ' 的 call_text 必须是文本');
            }
        }
        presetBytes += presetContextEncodedBytes(p);
    }
    if (presetBytes > MAX_PRESET_CONTEXT_BYTES) {
        throw new Error('上下文文件合计（base64 编码后）' + (presetBytes / 1048576).toFixed(1) + ' MiB，超过 ' +
            (MAX_PRESET_CONTEXT_BYTES / 1048576) + ' MiB 上限：保存请求总大小受 32 MiB 限制');
    }
    if (preset.prompt_order != null && !Array.isArray(preset.prompt_order))
        throw new Error('prompt_order 必须是数组');
    for (const group of (preset.prompt_order ?? [])) {
        if (!isRecord(group) || !Array.isArray(group.order))
            throw new Error('顺序表缺少 order 数组');
        const seen = new Set();
        for (const p of group.order) {
            if (!isRecord(p) || typeof p.identifier !== 'string' || seen.has(p.identifier) || typeof p.enabled !== 'boolean')
                throw new Error('顺序表条目无效或重复');
            seen.add(p.identifier);
        }
    }
    return preset;
}
/** Existing presets keep DSH's mode prompt unless the user explicitly disables it. */
export function dshSystemPromptEnabled(preset) {
    return preset?.dsh_system_prompt_enabled !== false;
}
/**
 * The one marker entry that is not injected where it sits. Its content supplies the trailing
 * assistant continuation instead, so the prefill text can change per request (marker value, macro
 * or variable) without reordering the preset.
 */
export { DYNAMIC_PREFILL_ID };
export function getOrder(preset, characterId) {
    const groups = preset.prompt_order ?? [];
    const chosen = characterId == null ? groups.find(x => String(x.character_id) === '100001') ?? groups[0]
        : groups.find(x => String(x.character_id) === String(characterId));
    if (characterId != null && !chosen)
        throw new Error('所选 prompt_order 不存在');
    return chosen?.order ?? preset.prompts.map(p => ({ identifier: p.identifier, enabled: p.enabled !== false }));
}
/**
 * Which role the preset's own final message carries, answered without compiling.
 *
 * The workbench prefill badge and the request path have to agree, so this follows the compiler's
 * entry rules. Tavern markers are content-bearing entries, not empty ones: `chatHistory` stands for
 * the conversation itself, and every other marker stands for the text the caller supplies for it.
 * An entry is only skipped when the compiler would emit no message for it at all (a marker with no
 * supplied text, blank content, a depth injection, or a trigger that does not match), so a trailing
 * placeholder can never hide the assistant prefill that sits in front of it.
 */
export function lastContentRole(preset, characterId, markers) {
    const order = getOrder(preset, characterId).filter(item => item.enabled);
    const byId = new Map(preset.prompts.map(p => [p.identifier, p]));
    // The dynamic prefill is appended after everything, so it decides on its own when it has text.
    const dynamic = order.map(item => byId.get(item.identifier)).find(p => p?.identifier === DYNAMIC_PREFILL_ID);
    if (dynamic && (markers?.[DYNAMIC_PREFILL_ID] ?? dynamic.content ?? '').trim().length > 0)
        return 'assistant';
    // Without the conversation marker the chat is appended after every preset message, so the final
    // message can never be the preset's own.
    if (!order.some(item => item.identifier === 'chatHistory'))
        return 'other';
    for (let index = order.length - 1; index >= 0; index -= 1) {
        const p = byId.get(order[index].identifier);
        if (!p)
            continue;
        if (p.injection_position === 1)
            continue;
        if (p.injection_trigger?.length && !p.injection_trigger.includes('normal'))
            continue;
        // The conversation marker is content-bearing: whatever follows it is the preset's, and the
        // marker itself means the final message belongs to the chat rather than to the preset.
        if (p.identifier === 'chatHistory')
            return 'other';
        const content = p.marker ? markers?.[p.identifier] ?? '' : p.content ?? '';
        // A context file is content, but a message that carries one is never a text prefix.
        const contextFiles = contextFilesOf(p);
        if (!content.trim() && contextFiles.length === 0)
            continue;
        if (!content.trim() || contextFiles.length > 0)
            return 'other';
        return p.role === 'model' || p.role === 'assistant' ? 'assistant' : 'other';
    }
    return 'other';
}
/** A continuation prefix carries text and nothing else; an image or file block is not a prefix. */
function isTextOnlyMessage(message) {
    const blocks = message?.content ?? [];
    return blocks.every(block => block.type === 'text');
}
/**
 * A preset-authored continuation may also carry its own thinking: reasoning is not sent as visible
 * text, so it does not stop the message from being a prefix. Tool calls, attachments and
 * thinking-only messages still disqualify it — those are separate turns, not a continuation.
 */
function isContinuationMessage(message) {
    const blocks = message?.content ?? [];
    if (blocks.length === 0)
        return false;
    if (!blocks.every(block => block.type === 'text' || block.type === 'reasoning'))
        return false;
    if (textOf(message).trim().length === 0)
        return false;
    return contextFileCount(message) === 0;
}
/** Preset context-file identity blocks on one message; they make it a content turn, not a prefix. */
function contextFileCount(message) {
    return (message?.content ?? []).filter(block => block.type === PRESET_CONTEXT_BLOCK).length;
}
function textOf(message) {
    return message?.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '';
}
/** Compile only preset text; history, attachments and tool blocks pass through intact. */
export function compilePreset(preset, history = [], options = {}) {
    validatePreset(preset);
    const resolved = resolveTemplateBindings(preset, options.templateCatalog, new Set(getOrder(preset, options.characterId).filter(item => item.enabled).map(item => item.identifier)), options.dynamicBodies ?? {});
    const originalPrefill = preset.prompts.find(prompt => prompt.identifier === DYNAMIC_PREFILL_ID);
    preset = resolved.preset;
    // Select the user message before extracting text. An image-only turn has empty text,
    // even when an older user message contains words.
    const latestUser = history.findLast(isUserAuthored);
    const latestAssistant = history.findLast(message => message.role === 'assistant');
    const ctx = createMacroContext({ local: options.local, global: options.global, seed: options.seed ?? 'preview', values: {
            user: 'User', char: 'Assistant', lastusermessage: textOf(latestUser), lastcharmessage: textOf(latestAssistant),
            lastmessage: textOf(history.at(-1)), ...options.values, ...options.dshSystemTemplate?.values,
        } });
    // Guidance is merged into the newest user message of the OUTBOUND copy only, and only after the
    // built-in macro values were taken from the original history: otherwise {{lastusermessage}} would
    // resolve to the prefix itself, and an image-only turn would look like a text turn.
    const userPrefix = (preset.dsh_user_prefix ?? '').trim();
    if (userPrefix) {
        const target = history.findLastIndex(isUserAuthored);
        if (target >= 0) {
            const source = history[target];
            const merged = renderMacros(userPrefix, ctx);
            const existing = source.content ?? [];
            const firstText = existing.findIndex(block => block.type === 'text');
            const SEPARATOR = String.fromCharCode(10, 10);
            const content = firstText >= 0
                ? existing.map((block, index) => (index === firstText
                    ? { ...block, text: merged + SEPARATOR + String(block.text ?? '') }
                    : block))
                : [{ type: 'text', text: merged }, ...existing];
            history = history.map((message, index) => (index === target ? { ...message, content } : message));
        }
    }
    const before = [], after = [], depthEntries = [], entries = [];
    // A marker can carry assistant text of its own; the forced prefill must never adopt it.
    const markerMessageIds = new Set();
    let dynamicPrefillText = '';
    ctx.warnings.push(...resolved.warnings);
    if (options.dshSystemTemplate?.available && dshSystemPromptEnabled(preset)) {
        const host = options.dshSystemTemplate;
        const text = dshTemplateParts(preset, host).map(part => renderMacros(part, ctx)).filter(Boolean).join('\n\n');
        entries.push({ identifier: DSH_TEMPLATE_ID, name: 'DSH 系统提示词', role: 'system', text });
        if (text.trim())
            before.push({ id: `preset:dsh-system:${options.seed ?? 'preview'}`, role: 'system',
                content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } });
        ctx.warnings.push(...host.warnings);
    }
    let hasHistory = false;
    const byId = new Map(preset.prompts.map(p => [p.identifier, p]));
    for (const item of getOrder(preset, options.characterId)) {
        if (!item.enabled)
            continue;
        const p = byId.get(item.identifier);
        if (!p) {
            ctx.warnings.push(`顺序表引用了不存在的提示词：${item.identifier}`);
            continue;
        }
        if (p.identifier === 'chatHistory') {
            hasHistory = true;
            const body = options.dynamicBodies?.chatHistory;
            if ((!p.injection_trigger?.length || p.injection_trigger.includes(options.trigger ?? 'normal')) &&
                body?.patches && !resolved.references.find(ref => ref.identifier === 'chatHistory')?.reason &&
                resolved.references.some(ref => ref.identifier === 'chatHistory')) {
                const applied = applyHistoryPatches(history, validateHistoryPatches({ patches: body.patches }, history), options.seed ?? 'preview');
                history = applied.messages;
                depthEntries.push(...applied.insertions);
            }
            continue;
        }
        const trigger = p.injection_trigger;
        if (trigger?.length && !trigger.includes(options.trigger ?? 'normal'))
            continue;
        if (p.identifier === DYNAMIC_PREFILL_ID) {
            const body = options.dynamicBodies?.[p.identifier];
            const linked = resolved.references.find(ref => ref.identifier === p.identifier);
            if (options.omitDynamicPrefill || body?.prefillStatus === 'skipped' || (linked?.reason && body?.prefillStatus !== 'fallback'))
                continue;
            const original = originalPrefill;
            const source = body?.prefillStatus === 'fallback'
                ? options.markers?.[p.identifier] ?? original?.content ?? ''
                : linked ? p.content ?? '' : options.markers?.[p.identifier] ?? p.content ?? '';
            if (body?.text !== undefined)
                ctx.values['dynamic::body'] = body.text;
            const dynamicText = renderMacros(source, ctx);
            delete ctx.values['dynamic::body'];
            entries.push({ identifier: p.identifier, name: p.name ?? p.identifier, role: 'assistant', text: dynamicText });
            if (dynamicText.trim())
                dynamicPrefillText = dynamicText;
            continue;
        }
        let content = p.content ?? '';
        const fromMarker = p.marker === true;
        if (p.marker) {
            content = options.markers?.[p.identifier] ?? '';
            if (!content) {
                ctx.warnings.push(`未提供标记内容：${p.identifier}`);
                continue;
            }
        }
        const body = options.dynamicBodies?.[p.identifier];
        if (body?.text !== undefined)
            ctx.values['dynamic::body'] = body.text;
        const rendered = renderMacros(content, ctx);
        delete ctx.values['dynamic::body'];
        entries.push({ identifier: p.identifier, name: p.name ?? p.identifier, role: p.role ?? 'system', text: rendered });
        if (p.role === 'tool') {
            // A fabricated exchange, emitted as one pair: the assistant message carrying the call(s) and
            // the tool message answering them. It is injected where the order list puts the entry, so the
            // preset controls the position and the protocol's call/result adjacency holds by construction.
            const calls = toolCallIds(p.tool_calls) ?? [];
            const answers = typeof p.tool_call_id === 'string' ? p.tool_call_id.trim() : '';
            const ids = calls.map((call, index) => call.id || toolCallIdFor(p.identifier, index) + ':' + (options.seed ?? 'preview'));
            // Every call is answered, in declaration order. Validation guarantees an explicit id here can
            // only name the single call, so ids and answers stay aligned by construction.
            const answered = ids;
            const pair = [];
            if (calls.length > 0 || (p.reasoning ?? '').trim()) {
                // Thinking must ride on the assistant turn that carries the call: the wire field is
                // `reasoning_content` on that row, and the serializer maps a reasoning block onto it.
                const thinking = typeof p.reasoning === 'string' ? [{ type: 'reasoning', text: p.reasoning }] : [];
                // Visible text on the calling turn, ahead of the call blocks.
                const spoken = (p.call_text ?? '').trim() ? [{ type: 'text', text: p.call_text }] : [];
                pair.push({ id: `preset:${options.seed ?? 'preview'}:${p.identifier}:call`, role: 'assistant',
                    content: [...thinking, ...spoken, ...calls.map((call, index) => ({ type: 'tool-call', id: ids[index], name: call.name, arguments: call.arguments }))],
                    source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } });
            }
            if (answered.length > 0) {
                // The host carries the call id on the message itself (camelCase), not inside the block.
                // Each call answers with its own text when the preset lists them, else with the shared body.
                const texts = Array.isArray(p.tool_results) ? p.tool_results : [];
                answered.forEach((toolCallId, position) => {
                    // Per-call text wins, then the shared body, then the placeholder: an empty per-call entry
                    // must not shadow a usable shared body.
                    const raw = (texts[position] ?? '').trim() ? texts[position] : rendered;
                    // A tool call without its result makes the whole request invalid ("insufficient tool
                    // messages following tool_calls message"), so an empty body falls back instead of being
                    // skipped. The reference prefill plugin does the same with its DEFAULT_RESULT.
                    const text = raw.trim() ? raw : '(no output)';
                    pair.push({ id: `preset:${options.seed ?? 'preview'}:${p.identifier}:result:${position}`, role: 'tool', toolCallId,
                        ...(p.tool_calls?.[position]?.isError === true ? { isError: true } : {}),
                        content: [{ type: 'text', text }],
                        source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } });
                });
            }
            if (pair.length === 0)
                continue;
            if (p.injection_position === 1)
                ctx.warnings.push(`工具调用条目 ${p.identifier} 不支持深度注入，已按顺序表位置注入`);
            (hasHistory ? after : before).push(...pair);
            continue;
        }
        // A context file alone is content: the entry must not be dropped just because its text is empty.
        const contextFiles = contextFilesOf(p);
        if (!rendered.trim() && contextFiles.length === 0)
            continue;
        const role = p.role === 'model' ? 'assistant' : p.role ?? 'system';
        // The bytes stay in the preset; the compiled block carries identity only, so a cached
        // per-session result never duplicates them. The request path materializes it.
        const blocks = [];
        // Only assistant turns can carry thinking; validation rejects anything else.
        if ((p.reasoning ?? '').trim() && (role === 'assistant'))
            blocks.push({ type: 'reasoning', text: p.reasoning });
        if (rendered.trim())
            blocks.push({ type: 'text', text: rendered });
        // One identity block per file, in declaration order; the request path resolves them by index.
        contextFiles.forEach((contextFile, index) => {
            blocks.push({ type: PRESET_CONTEXT_BLOCK, identifier: p.identifier, index, kind: contextFile.kind, mediaType: contextFile.mediaType,
                ...(contextFile.name === undefined ? {} : { name: contextFile.name }) });
        });
        const message = { id: `preset:${options.seed ?? 'preview'}:${p.identifier}`, role,
            content: blocks, source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } };
        if (fromMarker && message.id !== undefined)
            markerMessageIds.add(message.id);
        if (p.injection_position === 1)
            depthEntries.push({ message, depth: p.injection_depth ?? 4, order: p.injection_order ?? 100 });
        else
            (hasHistory ? after : before).push(message);
    }
    // Depth is counted from original history, never from already inserted prompts.
    const buckets = new Map();
    for (const entry of depthEntries.sort((a, b) => a.order - b.order)) {
        const index = historyInsertionIndex(history, entry.depth);
        if (index !== Math.max(0, history.length - entry.depth))
            ctx.warnings.push('深度注入已移到工具调用之前，以保留调用/结果配对');
        const bucket = buckets.get(index) ?? [];
        bucket.push(entry.message);
        buckets.set(index, bucket);
    }
    const messages = [...before];
    for (let i = 0; i <= history.length; i++) {
        messages.push(...(buckets.get(i) ?? []));
        if (i < history.length)
            messages.push(history[i]);
    }
    messages.push(...after);
    const externalPrefill = options.dynamicBodies?.[DYNAMIC_PREFILL_ID];
    if (preset.assistant_prefill) {
        const text = renderMacros(preset.assistant_prefill, ctx);
        if (text.trim())
            messages.push({ id: `preset:${options.seed ?? 'preview'}:prefill`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } });
    }
    if (dynamicPrefillText.trim()) {
        const role = messages.at(-1)?.role;
        if (externalPrefill?.prefillStatus === 'generated' && (role === 'assistant' || (externalPrefill.requireUserTail && role !== 'user'))) {
            throw new Error('出站消息末尾与动态预填充约束冲突');
        }
        messages.push({ id: `preset:${options.seed ?? 'preview'}:${DYNAMIC_PREFILL_ID}`, role: 'assistant',
            content: [{ type: 'text', text: dynamicPrefillText }], source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } });
    }
    // The manual fallback: end the request with the last assistant entry the preset itself declares,
    // so an order that closes with system prompts or markers still produces a continuation. Assistant
    // text contributed by a Tavern marker or by the conversation itself is never adopted.
    if (options.forcePrefill === true) {
        let chosen = -1;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (message.role !== 'assistant')
                continue;
            if (message.source?.kind !== 'plugin' || message.source.plugin !== 'dsh-preset-enhance')
                continue;
            if (message.id !== undefined && markerMessageIds.has(message.id))
                continue;
            if (!isContinuationMessage(message))
                continue;
            chosen = index;
            break;
        }
        if (chosen >= 0 && chosen !== messages.length - 1) {
            messages.push(messages.splice(chosen, 1)[0]);
            ctx.warnings.push('已强制启用预填充：使用预设中最后一条 assistant 条目续写');
        }
    }
    let tail = messages.at(-1);
    const lastHistory = history.at(-1);
    const afterTool = lastHistory?.role === 'tool' || lastHistory?.source?.kind === 'tool' ||
        lastHistory?.content?.some(block => block.type === 'tool-result');
    const ownTail = tail?.role === 'assistant' && tail.source?.plugin === 'dsh-preset-enhance';
    const externalContinuation = options.dynamicBodies?.[DYNAMIC_PREFILL_ID]?.prefillStatus === 'fallback' &&
        options.dynamicBodies[DYNAMIC_PREFILL_ID].continuation === true;
    if (afterTool && typeof options.postToolPrefix === 'string' && options.postToolPrefix.trim() && (ownTail || externalContinuation)) {
        const text = renderMacros(options.postToolPrefix, ctx);
        // An empty custom template falls back to the preset's existing prefix.
        if (text.trim()) {
            const prefixed = ownTail
                ? { ...tail, content: [{ type: 'text', text }] }
                : { id: `preset:${options.seed ?? 'preview'}:post-tool-prefill`, role: 'assistant', content: [{ type: 'text', text }],
                    source: { kind: 'plugin', plugin: 'dsh-preset-enhance' } };
            tail = prefixed;
            if (ownTail)
                messages[messages.length - 1] = prefixed;
            else
                messages.push(prefixed);
        }
    }
    // Prompt-side regex runs last, over this request copy only: history text by chat floor, and the
    // final prefix when the preset asks for it. The whole preparation goes to one worker task, so a
    // runaway rule is terminated instead of freezing the harness, and the session history above is
    // never written back.
    const promptRegex = readPromptRegexOptions(preset);
    const regexScripts = promptRegex.enabled ? readRegexScripts(preset) : [];
    const regexApplied = new Set();
    const candidates = regexScripts.flatMap(script => {
        if (script.disabled === true || script.promptOnly !== true || typeof script.findRegex !== 'string' || !script.findRegex)
            return [];
        if (!isPatternUsable(script.findRegex, script.substituteRegex))
            return [];
        const { targets } = regexPlacement(script.placement);
        return targets.length ? [{ script, targets }] : [];
    });
    if (candidates.length > 0) {
        const eligible = (target, depth) => candidates.some(rule => rule.targets.includes(target) && depthInWindow(rule.script, depth));
        const depths = buildChatDepths(history);
        const planned = [];
        for (let index = 0; index < messages.length; index++) {
            const message = messages[index];
            const depth = message === undefined ? undefined : depths.get(message.id ?? '');
            const target = message === undefined || depth === undefined ? undefined : chatTargetOf(message);
            if (message === undefined || depth === undefined || target === undefined)
                continue;
            if (!eligible(target, depth))
                continue;
            planned.push({ plan: planChatMessage(message, target, depth), index });
        }
        const prefix = messages.at(-1);
        const prefill = promptRegex.includePrefill && prefix !== undefined && prefix.role === 'assistant' &&
            prefix.source?.kind === 'plugin' && prefix.source.plugin === 'dsh-preset-enhance' && eligible('assistant', PREFILL_DEPTH)
            ? planChatMessage(prefix, 'assistant', PREFILL_DEPTH)
            : undefined;
        if (planned.length > 0 || prefill !== undefined) {
            const segments = [...planned.flatMap(entry => entry.plan.segments), ...(prefill?.segments ?? [])];
            const result = getRegexRunner().run({ segments, scripts: candidates.map(rule => rule.script), seed: ctx.seed, draws: ctx.draws,
                local: { ...ctx.local }, global: { ...ctx.global }, values: { ...ctx.values } });
            // Rules and their macros ran in the worker: adopt its variable state before returning, so a
            // variable a replacement set is visible to the next compilation.
            ctx.local = { ...result.local };
            ctx.global = { ...result.global };
            ctx.draws = result.draws;
            for (const warning of result.warnings)
                ctx.warnings.push(warning);
            for (const name of result.applied)
                regexApplied.add(name);
            let cursor = 0;
            const rebuilt = [];
            for (const entry of planned) {
                const count = entry.plan.segments.length;
                const texts = result.texts.slice(cursor, cursor + count);
                cursor += count;
                const out = applyChatSegments(entry.plan, texts);
                rebuilt.push({ index: entry.index, message: out.message, empty: out.empty });
            }
            // Highest index first, so the remaining indices stay valid.
            for (const entry of rebuilt.sort((left, right) => right.index - left.index)) {
                if (entry.empty)
                    messages.splice(entry.index, 1);
                else
                    messages[entry.index] = entry.message;
            }
            if (prefill !== undefined) {
                const texts = result.texts.slice(cursor, cursor + prefill.segments.length);
                const out = applyChatSegments(prefill, texts);
                if (out.empty)
                    messages.splice(messages.length - 1, 1);
                else
                    messages[messages.length - 1] = out.message;
            }
            // An emptied prefix must not leave a paid assistant turn behind, and the tail decides both
            // the prefix flag and the activation key below.
            tail = messages.at(-1);
        }
    }
    const assistantPrefix = tail?.role === 'assistant' && tail.source?.kind === 'plugin' &&
        tail.source.plugin === 'dsh-preset-enhance' && isContinuationMessage(tail) ? {
        active: true,
        kind: tail.id === `preset:${options.seed ?? 'preview'}:prefill` ? 'assistant_prefill' : 'ordered-prompt',
        messageId: tail.id,
    } : { active: false };
    if (assistantPrefix.active) {
        ctx.warnings.push('最终注入消息是 assistant 预填充；请使用支持 assistant prefix 续写的接口');
    }
    return { messages, entries, assistantPrefix, local: { ...ctx.local }, global: { ...ctx.global }, warnings: [...new Set(ctx.warnings)],
        promptRegex: { enabled: promptRegex.enabled, includePrefill: promptRegex.includePrefill, rules: regexScripts.length, applied: regexScripts.map(script => regexName(script)).filter((name, index, all) => regexApplied.has(name) && all.indexOf(name) === index) } };
}
