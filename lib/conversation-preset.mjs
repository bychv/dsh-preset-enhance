import { validatePreset } from './preset.mjs';
const blockText = (blocks, type = 'text') => blocks.filter(block => block.type === type).map(block => block.text ?? '').join('');
/** Only content goes through renderMacros. Reasoning, call_text, arguments and results are literal. */
function literal(text) {
    const content = text.replace(/[{}]/g, '\\$&');
    if (content.length > 2_000_000)
        throw new Error('会话单条正文过长，未保存。');
    return content;
}
/** Capture model-visible history, without importing host context, replay signatures or executable tools. */
export function conversationPreset(messages) {
    const prompts = [];
    const pending = new Map();
    const requireComplete = () => {
        if (pending.size)
            throw new Error('会话中有工具调用缺少结果，未保存。请等待工具完成后重试。');
    };
    const answer = (id, text, isError) => {
        const key = typeof id === 'string' ? id : '';
        const target = pending.get(key);
        if (!target)
            throw new Error('会话中的工具结果无法与调用配对，未保存。');
        target.results[target.index] = text;
        if (isError === true)
            target.call.isError = true;
        pending.delete(key);
    };
    for (const message of messages) {
        const blocks = message.content ?? [];
        const source = message.source?.kind;
        if (source && !['user', 'model', 'tool'].includes(source))
            continue;
        const nested = blocks.filter(b => b.type === 'tool-result');
        if (nested.length) {
            for (const block of nested) {
                const text = Array.isArray(block.content) ? blockText(block.content) : String(block.content ?? '');
                answer(block.toolCallId ?? block.tool_call_id, text, block.isError);
            }
        }
        else if (message.role === 'tool' || source === 'tool') {
            answer(message.toolCallId ?? message.tool_call_id ?? message.source?.callId, blockText(blocks), message.isError);
            continue;
        }
        if (message.role !== 'user' && message.role !== 'assistant')
            continue;
        let text = blockText(blocks);
        if (message.role === 'user' && !text.trim())
            continue;
        requireComplete();
        const number = prompts.length + 1;
        if (number >= 2000)
            throw new Error('会话超过预设条目数量限制，未保存。');
        const identifier = 'dialogue-' + number;
        if (message.role === 'user') {
            prompts.push({ identifier, role: 'user', name: '用户 ' + number, content: literal(text) });
            continue;
        }
        let reasoning = blockText(blocks, 'reasoning');
        // Older connections can store thinking inline rather than in structured blocks.
        const inline = /^\s*<(think|thinking|reasoning)>([\s\S]*?)<\/\1>/i.exec(text);
        if (inline) {
            reasoning = [reasoning, inline[2]].filter(Boolean).join('\n');
            text = text.slice(inline[0].length);
        }
        const calls = [];
        const results = [];
        for (const block of blocks) {
            if (block.type !== 'tool-call')
                continue;
            const { id, name } = block;
            if (typeof id !== 'string' || !id || pending.has(id) || typeof name !== 'string' || !name.trim()) {
                throw new Error('会话中的工具调用缺少名称、ID 或 ID 重复，未保存。');
            }
            const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {});
            const call = { id, name, arguments: args };
            pending.set(id, { call, results, index: calls.length });
            calls.push(call);
        }
        if (calls.length) {
            prompts.push({ identifier, role: 'tool', name: '工具 ' + number, reasoning,
                call_text: text, tool_calls: calls, tool_results: results, tool_call_id: 'self' });
        }
        else if (text.trim() || reasoning.trim()) {
            prompts.push({ identifier, role: 'assistant', name: '助手 ' + number, content: literal(text),
                ...(reasoning ? { reasoning } : {}) });
        }
    }
    requireComplete();
    if (!prompts.length)
        throw new Error('当前会话没有可保存的对话记录。');
    prompts.push({ identifier: 'chatHistory', name: '聊天记录', role: 'user', marker: true });
    const preset = validatePreset({ prompts, prompt_order: [{ character_id: 100001,
                order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }] });
    if (Buffer.byteLength(JSON.stringify(preset)) > 30 * 1024 * 1024) {
        throw new Error('会话超过预设编辑器大小限制，未保存。');
    }
    return preset;
}
