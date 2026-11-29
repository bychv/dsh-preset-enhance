import { createSseDecoder, DONE } from '../vendor/deepseek-chat/sse.mjs';
const NOTICE = '\n\n> 回复因内容安全审核中止。';
const processed = new WeakSet();
/** Keep already streamed output on low/default refusal. Tools need an accepted completion. */
export function preservePartialChatResponse(response) {
    if (processed.has(response) || !response.ok || !response.body ||
        !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream'))
        return response;
    const encoder = new TextEncoder();
    const comments = [];
    const decoder = createSseDecoder(comment => comments.push(comment));
    const tools = [];
    let hasOutput = false, refused = false, retained = false, done = false, failed = false;
    function write(controller, payload) {
        controller.enqueue(encoder.encode(payload.split('\n').map(line => 'data: ' + line).join('\n') + '\n\n'));
    }
    function forward(payloads, controller) {
        for (const comment of comments.splice(0))
            controller.enqueue(encoder.encode(': ' + comment + '\n\n'));
        for (const payload of payloads) {
            if (done)
                break;
            if (payload === DONE) {
                done = true;
                for (const frame of tools.splice(0))
                    write(controller, frame);
                write(controller, payload);
                break;
            }
            let frame;
            try {
                frame = JSON.parse(payload);
            }
            catch {
                frame = null;
            }
            if (failed || !frame || frame.error) {
                failed = true;
                tools.length = 0;
                write(controller, payload);
                continue;
            }
            const choices = Array.isArray(frame.choices) ? frame.choices : [];
            if (refused) {
                if (frame.usage)
                    write(controller, JSON.stringify({ ...frame, choices: [] }));
                continue;
            }
            const refusal = choices.find(choice => choice?.finish_reason === 'content_filter');
            if (refusal) {
                refused = true;
                tools.length = 0;
                retained = hasOutput;
                const delta = retained ? { content: NOTICE } : { refusal: refusal.delta?.refusal };
                write(controller, JSON.stringify({ ...frame, choices: [{ ...refusal, delta,
                            finish_reason: retained ? 'stop' : 'content_filter' }] }));
                continue;
            }
            hasOutput ||= choices.some(choice => [choice?.delta?.content, choice?.delta?.reasoning_content]
                .some(text => typeof text === 'string' && text.trim().length > 0));
            const deferred = [];
            const visible = choices.map(choice => {
                if (!choice)
                    return choice;
                const { tool_calls, ...delta } = choice.delta ?? {};
                const hasTools = Array.isArray(tool_calls) && tool_calls.length > 0;
                if (!hasTools && !(choice.finish_reason && (tools.length || deferred.length)))
                    return choice;
                deferred.push({ ...choice, delta: hasTools ? { tool_calls } : {} });
                return { ...choice, delta, finish_reason: null };
            });
            if (deferred.length) {
                const { usage: _usage, ...envelope } = frame;
                tools.push(JSON.stringify({ ...envelope, choices: deferred }));
            }
            write(controller, deferred.length ? JSON.stringify({ ...frame, choices: visible }) : payload);
        }
    }
    const body = response.body.pipeThrough(new TransformStream({
        transform(bytes, controller) { forward(decoder.push(bytes), controller); },
        flush(controller) {
            forward(decoder.flush(), controller);
            // An explicit refusal is conclusive even when the server omits the sentinel.
            if (retained && !done && !failed)
                write(controller, DONE);
            if (!refused && !failed)
                for (const frame of tools.splice(0))
                    write(controller, frame);
        },
    }));
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    const result = new Response(body, { status: response.status, statusText: response.statusText, headers });
    processed.add(result);
    return result;
}
