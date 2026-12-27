import { createHash } from 'node:crypto';
import { readToolDefinitions } from './modes.mjs';
import { isHostContext } from './compaction.mjs';
import { getOrder } from './preset.mjs';
import { runSPresetScript, scriptFunction } from './spreset-script.mjs';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export function spresetSettings(preset) {
    return preset?.dsh_spreset_tools_enabled === true ? preset.extensions?.SPreset ?? {} : undefined;
}
export async function readSPresetTools(selection, signal) {
    const settings = spresetSettings(selection.preset);
    if (!settings)
        return [];
    const active = new Set(getOrder(selection.preset, selection.characterId).filter(row => row.enabled !== false).map(row => row.identifier));
    for (const prompt of selection.preset.prompts) {
        if (active.has(prompt.identifier) && prompt.spreset_condition_enabled === true)
            throw new Error('实验性 SPreset 工具暂不支持条目条件脚本');
    }
    const bindings = object(settings.ToolBindings) ? settings.ToolBindings : {};
    const rows = [];
    for (const [bindingId, binding] of Object.entries(bindings)) {
        if (!object(binding) || !binding.enabled || binding.valid === false || !active.has(bindingId))
            continue;
        if (rows.length >= 32)
            throw new Error('SPreset 工具数量超过 32');
        const code = String(binding.code ?? '');
        const value = await runSPresetScript(`(() => { const tool = (function(){${code}\n})();
      if (!tool || typeof tool.action !== 'function') throw Error('工具缺少 action');
      return { name:tool.name, description:tool.description, parameters:tool.parameters, stealth:tool.stealth };
    })()`, {}, signal);
        if (!object(value) || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.name) || typeof value.description !== 'string' || !object(value.parameters))
            throw new Error('SPreset 工具定义无效');
        if (value.stealth === true)
            throw new Error('实验性 SPreset 工具暂不支持 stealth');
        if (value.name === 'run_code' || rows.some(row => row.name === value.name))
            throw new Error('SPreset 工具名称冲突：' + value.name);
        rows.push({ ...value, code, bindingId });
    }
    return rows;
}
/** Agent-owned registrations are prepared before the host admits its tool set. */
export function createSPresetTools(ctx, select, enabled) {
    const agents = new Map();
    // The PTC root must run in DSH. Only its actual nested dispatch knows the tool and arguments.
    const pending = new Map();
    ctx.on?.('session/event', (session, event) => {
        if (event.type === 'turn/end' || event.type === 'turn/start') {
            for (const agent of pending.keys())
                if (agent.session?.id === session.id)
                    pending.delete(agent);
        }
    });
    const tracked = new WeakSet();
    const retired = new WeakSet();
    let closed = false;
    function clear(agent) { pending.delete(agent); const state = agents.get(agent); agents.delete(agent); for (const dispose of state?.dispose ?? [])
        dispose(); }
    ctx.effect(() => () => { closed = true; for (const agent of agents.keys())
        clear(agent); });
    return {
        takeReply(agent, messages) {
            if (!agent)
                return;
            const rows = pending.get(agent);
            pending.delete(agent);
            if (!rows?.length)
                return;
            // A failed program, an intervening user message or an unrelated call needs a real continuation.
            const last = messages.findLastIndex(m => m.role === 'assistant');
            if (last < 0)
                return;
            const batch = messages.slice(last + 1).filter(m => m.role === 'tool' || (m.role === 'user' && !isHostContext(m)));
            if (!batch.length || batch.some(m => m.role !== 'tool' || m.isError || !rows.some(r => r.root === m.toolCallId)))
                return;
            if (rows.some(r => !enabled(agent, r.name) || !batch.some(m => m.toolCallId === r.root)))
                return;
            return rows.map(r => r.text).join('\n');
        },
        async prepare(agent) {
            if (closed || retired.has(agent))
                return;
            const selection = await select(agent);
            if (closed || retired.has(agent))
                return;
            if (!selection || !spresetSettings(selection.preset)) {
                clear(agent);
                return;
            }
            const key = createHash('sha256').update(JSON.stringify(selection)).digest('hex');
            const previous = agents.get(agent);
            if (!tracked.has(agent)) {
                tracked.add(agent);
                agent.ctx?.effect?.(() => () => { retired.add(agent); clear(agent); });
            }
            try {
                const rows = previous?.key === key ? previous.rows : await readSPresetTools(selection);
                if (closed || retired.has(agent))
                    return;
                const tools = agent.ctx?.tools;
                if (!tools?.register)
                    throw new Error('当前 DSH 不支持会话工具注册');
                // The composable registry has no per-registration `when` option.
                const nativeRegistry = tools.getAll && !tools.schemas;
                const offered = nativeRegistry ? rows.filter(row => enabled(agent, row.name)) : rows;
                if (previous?.key === key && offered.length === previous.offered.length && offered.every((row, index) => row.name === previous.offered[index]))
                    return;
                clear(agent);
                const state = { key, rows, offered: offered.map(row => row.name), dispose: [] };
                agents.set(agent, state);
                const catalog = nativeRegistry ? new Set(readToolDefinitions(tools, agent).map(tool => tool.name)) : undefined;
                for (const row of offered) {
                    if (catalog?.has(row.name) || tools.get?.(row.name, agent))
                        throw new Error('SPreset 与已有工具名称冲突：' + row.name);
                    const dispose = tools.register({
                        name: row.name, description: row.description, parameters: row.parameters,
                        output: { schema: {}, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] },
                        execute: async (args, exec) => {
                            const current = await select(agent);
                            if (closed || retired.has(agent) || !current || createHash('sha256').update(JSON.stringify(current)).digest('hex') !== key || !enabled(agent, row.name))
                                throw new Error('SPreset 工具已停用或预设已变化');
                            const config = spresetSettings(current.preset)?.OutputPreprocessing;
                            if (catalog?.has('run_code') && exec.parent && exec.rootCallId && config?.enabled && config.consumeToolCalls === true) {
                                let output;
                                try {
                                    const context = { provider: { source: agent.model?.current?.()?.provider, model: agent.model?.current?.()?.model },
                                        stream: current.preset.dsh_request?.stream !== false };
                                    const text = await formatCalls([{ id: exec.callId, name: row.name, arguments: JSON.stringify(args) }], config, context, exec.signal);
                                    const session = new OutputSession(config, context, exec.signal);
                                    output = await session.push(text) + await session.push('', true);
                                }
                                catch {
                                    exec.signal?.throwIfAborted();
                                    if (agents.get(agent) === state)
                                        pending.set(agent, null);
                                    console.warn('preset-enhance: PTC 调用消费失败，恢复预设工具执行');
                                }
                                exec.signal?.throwIfAborted();
                                if (agents.get(agent) !== state || !enabled(agent, row.name))
                                    throw new Error('SPreset 工具已停用');
                                if (output !== undefined) {
                                    const batch = pending.get(agent);
                                    if (batch === null)
                                        return output;
                                    const replies = batch ?? [];
                                    if (replies.length >= 32 || replies.reduce((n, r) => n + r.text.length, output.length) > 2 * 1024 * 1024) {
                                        pending.set(agent, null);
                                        throw new Error('PTC 输出超限');
                                    }
                                    replies.push({ root: exec.rootCallId, name: row.name, text: output });
                                    pending.set(agent, replies);
                                    return output;
                                }
                            }
                            return runSPresetScript(`(function(){${row.code}\n})().action(input)`, args, exec.signal);
                        },
                    }, nativeRegistry ? undefined : { when: () => !closed && !retired.has(agent) && enabled(agent, row.name) });
                    if (typeof dispose === 'function')
                        state.dispose.push(dispose);
                }
            }
            catch (error) {
                clear(agent);
                throw error;
            }
        },
    };
}
/** Stateful data-only output processing, with script state kept within one request. */
class OutputSession {
    state = {};
    hold = '';
    raw = '';
    output = '';
    config;
    context;
    signal;
    constructor(config, context, signal) { this.config = config; this.context = context; this.signal = signal; }
    async push(chunk, final = false) {
        this.raw += chunk;
        if (this.raw.length > 2 * 1024 * 1024)
            throw new Error('SPreset 输出超过大小限制');
        let emitted = chunk;
        if (this.config.enabled) {
            const result = await runSPresetScript(`${scriptFunction(this.config.script)}(input)`, {
                ...this.context, buffer: this.hold + chunk, chunk, hold: this.hold, output: this.output, raw: this.raw, state: this.state, final, channel: 'main',
            }, this.signal);
            if (typeof result === 'string') {
                emitted = result;
                this.hold = '';
            }
            else if (object(result) && ['output', 'emit', 'text', 'content'].some(key => Object.hasOwn(result, key))) {
                emitted = String(result.output ?? result.emit ?? result.text ?? result.content ?? '');
                this.hold = String(result.hold ?? '');
                if (result.state !== undefined)
                    this.state = result.state;
            }
            else
                throw new Error('SPreset 输出预处理结果无效');
            if (final) {
                emitted += this.hold;
                this.hold = '';
            }
        }
        this.output += emitted;
        return emitted;
    }
}
async function formatCalls(calls, config, context, signal) {
    const parsed = calls.map(call => ({ id: call.id, name: call.name, arguments: JSON.parse(call.arguments) }));
    const defaultText = parsed.map(call => {
        const value = call.arguments;
        if (typeof value === 'string')
            return value;
        if (object(value) && Object.keys(value).length === 1) {
            const only = Object.values(value)[0];
            if (typeof only === 'string')
                return only;
        }
        return JSON.stringify(value);
    }).join('\n');
    const formatter = typeof config.toolCallFormatter === 'string' ? { enabled: !!config.toolCallFormatter, script: config.toolCallFormatter } : config.toolCallFormatter;
    if (!formatter?.enabled)
        return defaultText;
    const result = await runSPresetScript(`${scriptFunction(formatter.script)}(input)`, { calls: parsed, defaultText, ...context, final: true, channel: 'main' }, signal);
    if (typeof result === 'string')
        return result;
    if (object(result) && ['output', 'text', 'content'].some(key => Object.hasOwn(result, key)))
        return String(result.output ?? result.text ?? result.content ?? '');
    throw new Error('SPreset 工具格式化结果无效');
}
/** Official llm/stream chunks, after protocol/DSML recovery and before durable history. */
export async function* consumeSPresetStream(source, settings, context = {}, signal) {
    const config = settings?.OutputPreprocessing;
    if (!config?.enabled) {
        yield* source;
        return;
    }
    const consume = config.consumeToolCalls === true;
    const pending = [], calls = new Map();
    const session = new OutputSession(config, context, signal);
    let opened = false, failed = false;
    const emit = (text) => {
        const chunks = [];
        if (text) {
            if (!opened) {
                chunks.push({ type: 'block-start', index: 1, blockType: 'text' });
                opened = true;
            }
            chunks.push({ type: 'text-delta', index: 1, text });
        }
        return chunks;
    };
    const complete = new Set();
    let terminal;
    for await (const original of source) {
        signal?.throwIfAborted();
        const chunk = typeof original?.index === 'number' ? { ...original, index: original.index * 2 + 2 } : original;
        if (chunk.type === 'finish') {
            terminal = chunk;
            break;
        }
        if (chunk.type === 'block-start' && chunk.blockType === 'text')
            continue;
        if (chunk.type === 'block-end' && chunk.block?.type === 'text')
            continue;
        if (chunk.type === 'text-delta') {
            if (failed) {
                session.output += chunk.text;
                yield* emit(chunk.text);
            }
            else
                try {
                    yield* emit(await session.push(chunk.text));
                }
                catch {
                    failed = true;
                    console.warn('preset-enhance: SPreset 输出预处理失败，后续正文保持原文');
                    const text = session.hold + chunk.text;
                    session.hold = '';
                    session.output += text;
                    yield* emit(text);
                }
            continue;
        }
        const tool = (chunk.type === 'block-start' && chunk.blockType === 'tool-call') || chunk.type === 'tool-call-delta' || (chunk.type === 'block-end' && chunk.block?.type === 'tool-call');
        if (consume && tool) {
            if (pending.length > 16384)
                throw new Error('SPreset 工具分片超过限制');
            pending.push(chunk);
            if (chunk.type === 'tool-call-delta') {
                const call = calls.get(chunk.index) ?? { id: chunk.id, name: '', arguments: '' };
                call.name = chunk.name ?? call.name;
                call.arguments += chunk.argumentsDelta ?? '';
                calls.set(chunk.index, call);
                if (call.arguments.length > 2 * 1024 * 1024)
                    throw new Error('SPreset 工具参数超过大小限制');
            }
            if (chunk.type === 'block-end') {
                calls.set(chunk.index, chunk.block);
                complete.add(chunk.index);
            }
            continue;
        }
        yield chunk;
    }
    const normal = terminal && ['stop', 'tool-calls'].includes(terminal.reason?.kind);
    let consumed = false;
    // Formatting is transactional: do not emit its result until output finalization succeeds.
    if (consume && calls.size && complete.size === calls.size && normal && !failed) {
        const checkpoint = { raw: session.raw, output: session.output, hold: session.hold, state: structuredClone(session.state) };
        try {
            const text = await formatCalls([...calls.values()], config, context, signal);
            const addition = session.raw && !session.raw.endsWith('\n') && text ? '\n' + text : text;
            const tail = await session.push(addition) + await session.push('', true);
            yield* emit(tail);
            consumed = true;
        }
        catch {
            Object.assign(session, checkpoint);
            console.warn('preset-enhance: SPreset 调用消费失败，恢复 DSH 工具处理');
            try {
                yield* emit(await session.push('', true));
            }
            catch {
                const held = session.hold;
                session.hold = '';
                session.output += held;
                yield* emit(held);
            }
        }
    }
    else if (normal && !failed) {
        try {
            yield* emit(await session.push('', true));
        }
        catch {
            failed = true;
            yield* emit(session.hold);
            session.hold = '';
        }
    }
    signal?.throwIfAborted();
    if (opened)
        yield { type: 'block-end', index: 1, block: { type: 'text', text: session.output } };
    if (!consumed)
        yield* pending;
    if (terminal) {
        const { replayState: _replay, ...finish } = terminal;
        yield { ...finish, ...(consumed ? { reason: { kind: 'stop' } } : {}) };
    }
}
