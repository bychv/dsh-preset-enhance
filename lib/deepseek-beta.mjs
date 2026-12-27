import { bufferedResponseToSse } from './buffered-response.mjs';
import { preservePartialChatResponse } from './chat-refusal.mjs';
import { emulateToolCallRequest, transformToolCallResponse } from './toolcall-prefill.mjs';
import { classifyProtocolPath, detectProtocol, observeProtocolRequest, protocolCapability } from './protocol.mjs';
import { captureOutgoingRequest } from './request-preview.mjs';
import { activeRegistry, activeSafetyCheck, activeSessionId, reportConvertedResponse, withUserAgentHeader } from './request-options.mjs';
import { messagesRequestHeadersToChat, messagesRequestToChat, translateChatResponse } from './messages-translate.mjs';
export const DEEPSEEK_OFFICIAL_PROVIDER = 'deepseek-official';
export const DEEPSEEK_BETA_BASE_URL = 'https://api.deepseek.com/beta';
const BRIDGE = Symbol.for('dsh-preset-enhance.deepseek-beta-fetch-bridge');
function requestUrl(input) {
    if (typeof input === 'string' || input instanceof URL)
        return String(input);
    return typeof Request !== 'undefined' && input instanceof Request ? input.url : '';
}
function parsedUrl(input) {
    try {
        return new URL(requestUrl(input));
    }
    catch {
        return null;
    }
}
const OFFICIAL_API_ORIGIN = 'https://api.deepseek.com';
function officialBetaUrl(url) {
    if (url?.origin !== OFFICIAL_API_ORIGIN)
        return null;
    if (!/^\/(?:beta\/|v1\/)?chat\/completions\/?$/u.test(url.pathname))
        return null;
    const beta = new URL(DEEPSEEK_BETA_BASE_URL + '/chat/completions');
    beta.search = url.search;
    return beta.toString();
}
/** Official chat/completions endpoint of the same host as the Messages root. */
export const DEEPSEEK_OFFICIAL_CHAT_URL = 'https://api.deepseek.com/chat/completions';
/**
 * True only for the official DeepSeek Messages endpoint. Adapter and gateway
 * endpoints are never switched, however the request was compiled.
 */
function officialMessagesUrl(url) {
    if (url?.origin !== OFFICIAL_API_ORIGIN)
        return false;
    return classifyProtocolPath(url.pathname) === 'messages';
}
function entryCount(entry) {
    if (typeof entry === 'number')
        return entry;
    return entry && typeof entry === 'object' && typeof entry.count === 'number' ? entry.count : 0;
}
/**
 * Legacy registries (plain counts and objects without a mode) predate the
 * protocol switch and always mean 'messages': only an activation explicitly
 * armed for chat mode may reroute an official Messages request.
 */
function entryMode(entry) {
    return typeof entry === 'object' && entry !== null && entry.mode === 'chat-completions'
        ? 'chat-completions' : 'messages';
}
/** True when this session has at least one activation explicitly armed for chat mode. */
function sessionArmedForChat(registries, sessionId) {
    for (const registry of registries) {
        const texts = registry.get(sessionId);
        if (!texts)
            continue;
        for (const entry of texts.values()) {
            if (entryCount(entry) > 0 && entryMode(entry) === 'chat-completions')
                return true;
        }
    }
    return false;
}
function sessionActive(registries, sessionId) {
    if (!sessionId)
        return false;
    for (const registry of registries)
        if (registry.has(sessionId))
            return true;
    return false;
}
function activeEntry(registries, sessionId, content) {
    for (const registry of registries) {
        const entry = registry.get(sessionId)?.get(content);
        if (entryCount(entry) > 0)
            return entry ?? null;
    }
    return null;
}
function entryHandlesToolCalls(entry) {
    return typeof entry === 'object' && entry !== null && entry.toolCalls === true;
}
function entryRemovesNonOfficialTools(entry) {
    return typeof entry !== 'object' || entry === null || entry.removeNonOfficialTools !== false;
}
function entryExtractsOutput(entry) {
    return typeof entry === 'object' && entry !== null && entry.extractOutput === true;
}
function entryFillsMissingReasoning(entry) {
    return typeof entry !== 'object' || entry === null || entry.fillMissingReasoning !== false;
}
/** Split a leading SillyTavern think/thinking block into DeepSeek wire fields. */
export function splitReasoningPrefix(content) {
    const open = /^\s*<\s*(think|thinking)\s*>[ \t]*(?:\r?\n)?/iu.exec(content);
    if (!open)
        return { tagged: false, content, reasoningContent: '' };
    const start = open[0].length;
    const close = new RegExp('</\\s*' + open[1] + '\\s*>', 'iu').exec(content.slice(start));
    if (!close)
        return { tagged: true, content: '', reasoningContent: content.slice(start) };
    return {
        tagged: true,
        content: content.slice(start + close.index + close[0].length).replace(/^\r?\n/u, ''),
        reasoningContent: content.slice(start, start + close.index),
    };
}
function thinkingMessages(messages, enabled, fillMissingReasoning = true) {
    if (!enabled)
        return [...messages];
    return messages.map((message) => {
        if (message?.role !== 'assistant')
            return message;
        if (typeof message.reasoning_content === 'string' && (message.reasoning_content.length > 0 ||
            (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) ||
            !fillMissingReasoning))
            return message;
        if (typeof message.content === 'string') {
            const split = splitReasoningPrefix(message.content);
            if (split.tagged)
                return { ...message, content: split.content, reasoning_content: split.reasoningContent };
        }
        if (typeof message.reasoning_content === 'string')
            return message;
        // Generic OpenAI-compatible providers can preserve the same reasoning block under
        // one of these aliases. DeepSeek requires it to be replayed as reasoning_content,
        // especially on assistant messages that contain tool_calls.
        for (const field of ['reasoning', 'reasoning_text']) {
            if (typeof message[field] === 'string')
                return { ...message, reasoning_content: message[field] };
        }
        return fillMissingReasoning ? { ...message, reasoning_content: '' } : message;
    });
}
/** Only the matched trailing prefill changes channels; historical messages keep their fields. */
function targetPrefix(original, normalized, entry, thinking) {
    const target = typeof entry === 'object' && entry !== null ? entry.target : undefined;
    // Legacy bridge callers without a target keep the old tag-based projection.
    if (!target)
        return { ...normalized, prefix: true };
    if (target === 'content' || !thinking)
        return {
            ...normalized, content: original.content, prefix: true,
            ...(thinking ? { reasoning_content: typeof original.reasoning_content === 'string' ? original.reasoning_content : '' } : {}),
        };
    const split = splitReasoningPrefix(String(original.content ?? ''));
    const reasoning = split.tagged ? split.reasoningContent + (split.content ? '\n' + split.content : '') : original.content;
    return { ...normalized, content: '', reasoning_content: reasoning, prefix: true };
}
/**
 * Rewrite an activated assistant-prefix request. Official DeepSeek requests always remove
 * native tool fields. Non-official adapters can either keep or remove them. When DSML tool
 * handling is enabled, both destinations emulate tools and convert the response back to
 * standard tool calls.
 *
 * DSH 0.1.6 defaults the official connection to the Messages protocol. In chat mode the
 * official Messages endpoint is switched to the official chat/completions endpoint and
 * translated both directions; a session with no chat-mode activation, a non-official
 * host, or messages mode is reported through `protocol`/`skipped` instead of silently
 * pretending the compatibility path applied.
 */
export function rewriteDeepSeekPrefixFetch(input, init = {}, registries = [], options = {}) {
    return prepareFetch(input, init, registries, options).rewrite;
}
function prepareFetch(input, init, registries, options, level) {
    const detectOpts = options.sessionId ? { sessionId: options.sessionId } : undefined;
    const detected = detectProtocol(input, init, detectOpts);
    const sessionId = detected.sessionId;
    const original = sessionActive(registries, sessionId) && ['chat-completions', 'messages'].includes(detected.protocol)
        ? jsonBody(init) : undefined;
    const { outgoing, ...rewrite } = rewritePrefixFetch(input, init, registries, options, detected, original);
    let body = outgoing ?? original;
    if (sessionId && body && (rewrite.protocol === 'chat-completions' || rewrite.protocol === 'messages')) {
        const settings = requestSettings(registries, sessionId, original, rewrite);
        if (settings && typeof settings === 'object' && (settings.maxTokens !== undefined || settings.stream !== undefined)) {
            if (settings.maxTokens && settings.maxTokens > 0) {
                // DSH 0.4.0 can lower the cap between llm/stream and adapter dispatch.
                const cap = body.max_tokens;
                body.max_tokens = Number.isSafeInteger(cap) && cap > 0 ? Math.min(cap, settings.maxTokens) : settings.maxTokens;
            }
            if (settings.stream !== undefined)
                body.stream = settings.stream;
            if (settings.stream === false) {
                delete body.stream_options;
                rewrite.bufferedResponseProtocol = rewrite.protocol;
            }
            rewrite.changed = true;
        }
    }
    if (safetyApplies(rewrite.input, rewrite.init, level)) {
        if (body === undefined)
            body = jsonBody(init);
        if (body && applySafety(body, level))
            rewrite.changed = true;
    }
    if (rewrite.changed && body) {
        rewrite.init = { ...rewrite.init, body: JSON.stringify(body) };
        if (rewrite.init.headers !== undefined) {
            const headers = new Headers(rewrite.init.headers);
            if (headers.has('content-length')) {
                headers.delete('content-length');
                rewrite.init.headers = headers;
            }
        }
    }
    return { rewrite, body };
}
function requestSettings(registries, sessionId, original, rewritten) {
    const last = Array.isArray(original?.messages) ? original.messages.at(-1) : undefined;
    const matching = last?.role === 'assistant' && typeof last.content === 'string' && !last.tool_calls?.length
        ? activeEntry(registries, sessionId, last.content) : null;
    let settings = matching ?? undefined;
    if (!settings)
        for (const registry of registries) {
            const texts = registry.get(sessionId);
            const entry = texts?.get('') ?? (rewritten.translateResponseTo === 'messages' && rewritten.mode !== 'none'
                ? [...texts?.values() ?? []].find(e => typeof e === 'object' && e.mode === 'chat-completions') : undefined);
            if (entryCount(entry) > 0) {
                settings = entry;
                break;
            }
        }
    return settings;
}
/** Remove only the SDK we prepended. Messages adapters may merge leading system rows. */
function withoutPtc(body, entry) {
    const sdk = typeof entry === 'object' && entry.ptcPrompt;
    const first = body.messages?.[0];
    if (!sdk || first?.role !== 'system' || typeof first.content !== 'string')
        return body;
    const text = first.content;
    if (text === sdk)
        return { ...body, messages: body.messages.slice(1) };
    if (!text.startsWith(sdk + '\n\n'))
        return body;
    return { ...body, messages: [{ ...first, content: text.slice(sdk.length + 2) }, ...body.messages.slice(1)] };
}
function rewritePrefixFetch(input, init, registries, options, detected, body) {
    const untouched = {
        input, init, changed: false, mode: 'none', protocol: detected.protocol,
    };
    const url = parsedUrl(input);
    const pathProtocol = url ? classifyProtocolPath(url.pathname) : 'unknown';
    if (pathProtocol === 'messages' && url && options.reroute === true) {
        // Chat mode switches the OFFICIAL Messages endpoint to the official
        // chat/completions endpoint and translates both directions. Everything
        // else (non-official host, no armed chat-mode activation, unparseable
        // body) stays untouched and is reported exactly like before.
        const switched = switchOfficialMessagesRequest(input, init, url, detected, registries, body);
        if (switched)
            return switched;
    }
    if (pathProtocol !== 'chat-completions') {
        // Report every classified non-chat-completions LLM request that carries a
        // session, plus an unknown endpoint that still holds an armed activation,
        // so the workbench sees an explicit unsupported state instead of silence
        // (the panel must never have to guess from activation timing).
        const reportable = detected.sessionId !== null &&
            (detected.protocol !== 'unknown' || sessionActive(registries, detected.sessionId));
        return reportable
            ? { ...untouched, skipped: { protocol: detected.protocol, reason: detected.capability.reason } }
            : untouched;
    }
    const sessionId = detected.sessionId;
    if (!sessionId)
        return untouched;
    const betaUrl = officialBetaUrl(url);
    if (!body)
        return untouched;
    const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
    if (!last || last.role !== 'assistant' || typeof last.content !== 'string') {
        return untouched;
    }
    if (!last.content || last.tool_calls?.length)
        return untouched;
    const entry = activeEntry(registries, sessionId, last.content);
    if (!entry)
        return untouched;
    const thinkingEnabled = body.thinking?.type !== 'disabled';
    const messages = thinkingMessages(body.messages, thinkingEnabled, entryFillsMissingReasoning(entry));
    messages[messages.length - 1] = targetPrefix(last, messages.at(-1), entry, thinkingEnabled);
    const prefixedBody = { ...body, messages };
    const emulation = entryHandlesToolCalls(entry) && Array.isArray(prefixedBody.tools) &&
        prefixedBody.tools.length > 0 ? emulateToolCallRequest(prefixedBody) : null;
    const extractOutput = entryExtractsOutput(entry);
    const source = emulation?.body ?? prefixedBody;
    const removeNativeTools = !!betaUrl || entryHandlesToolCalls(entry) || entryRemovesNonOfficialTools(entry);
    let compatibleBody = source;
    if (removeNativeTools) {
        const { tools: _tools, tool_choice: _toolChoice, parallel_tool_calls: _parallelToolCalls, ...rest } = source;
        compatibleBody = emulation ? rest : withoutPtc(rest, entry);
    }
    return {
        input: betaUrl ?? input,
        init, outgoing: compatibleBody,
        changed: true,
        mode: betaUrl ? 'official' : 'adapter',
        protocol: detected.protocol,
        ...(emulation || extractOutput ? {
            responseTransform: {
                contentPrefix: emulation?.contentPrefix ?? '',
                reasoningPrefix: emulation?.reasoningPrefix ?? '',
                ...(extractOutput ? { extractOutput: true } : {}),
            },
        } : {}),
    };
}
/**
 * Decode every body shape a synchronous caller can read by itself. Blob, ReadableStream and
 * FormData cannot be decoded here; the ones the bridge can consume are read by
 * {@link materializeRequest} before the rewriter ever runs.
 */
function bodyText(body) {
    if (typeof body === 'string')
        return body;
    if (body instanceof Uint8Array)
        return new TextDecoder().decode(body);
    if (body instanceof ArrayBuffer)
        return new TextDecoder().decode(new Uint8Array(body));
    if (ArrayBuffer.isView(body)) {
        return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    }
    if (body instanceof URLSearchParams)
        return body.toString();
    return null;
}
function jsonBody(init) {
    const raw = bodyText(init.body);
    if (raw == null)
        return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}
/** Apply the selected level to the official inference request after any protocol conversion. */
export function withDeepSeekSafetyCheck(input, init, level) {
    if (!safetyApplies(input, init, level))
        return;
    const body = jsonBody(init);
    if (!body || !applySafety(body, level))
        return;
    const headers = new Headers(init.headers);
    headers.delete('content-length');
    return { ...init, headers, body: JSON.stringify(body) };
}
function safetyApplies(input, init, level) {
    if (level === undefined || init.method?.toUpperCase() !== 'POST')
        return false;
    const url = parsedUrl(input);
    return url?.origin === OFFICIAL_API_ORIGIN &&
        /^\/(?:anthropic\/v1\/messages|(?:v1\/)?(?:messages|responses)|(?:v1\/|beta\/)?chat\/completions)\/?$/u.test(url.pathname);
}
function applySafety(body, level) {
    if (level === 'omit') {
        if (!Object.hasOwn(body, 'safety_check'))
            return;
        delete body.safety_check;
    }
    else {
        if (body.safety_check?.level === level)
            return;
        body.safety_check = { level };
    }
    return true;
}
/**
 * Switch one official Messages request to the official chat/completions
 * endpoint. Fires only when the session has an activation explicitly armed for
 * chat mode, so a session whose preset was never injected is never touched.
 *
 * The activation content key keeps its prefill meaning: an exact match on the
 * translated trailing assistant message turns on 'prefix' (and sends the
 * request to the beta endpoint that supports it). Without a match the request
 * is still switched and translated, using the session's aggregated activation
 * options.
 */
function switchOfficialMessagesRequest(input, init, url, detected, registries, body) {
    const sessionId = detected.sessionId;
    if (!sessionId || !officialMessagesUrl(url))
        return null;
    if (!sessionArmedForChat(registries, sessionId))
        return null;
    if (!body || !Array.isArray(body.messages))
        return null;
    const translated = messagesRequestToChat(body);
    const chat = translated.body;
    const messages = Array.isArray(chat.messages) ? [...chat.messages] : [];
    const last = messages.at(-1);
    const key = typeof last?.content === 'string' ? last.content : '';
    const matched = key.length > 0 ? activeEntry(registries, sessionId, key) : null;
    // Native prefix continuation, DSML tool emulation and body extraction apply
    // only to the plugin's own trailing assistant prefill, exactly as on the
    // chat/completions path. An ordinary injected request whose preset has no
    // prefill is rerouted and translated only, so native tools keep working.
    const entry = matched && entryMode(matched) === 'chat-completions' && last?.role === 'assistant' && !last.tool_calls?.length ? matched : null;
    let finalBody = { ...chat, messages };
    let responseTransform;
    if (entry) {
        messages[messages.length - 1] = targetPrefix(last, last, entry, chat.thinking?.type !== 'disabled');
        const prefixed = { ...chat, messages };
        const emulation = entryHandlesToolCalls(entry) && Array.isArray(prefixed.tools) && prefixed.tools.length > 0
            ? emulateToolCallRequest(prefixed) : null;
        const extractOutput = entryExtractsOutput(entry);
        // The official destination always drops native tool fields, mirroring the
        // existing official chat/completions rewrite.
        const { tools: _tools, tool_choice: _toolChoice, parallel_tool_calls: _parallelToolCalls, ...rest } = emulation?.body ?? prefixed;
        finalBody = emulation ? rest : withoutPtc(rest, entry);
        if (emulation || extractOutput) {
            responseTransform = {
                contentPrefix: emulation?.contentPrefix ?? '',
                reasoningPrefix: emulation?.reasoningPrefix ?? '',
                ...(extractOutput ? { extractOutput: true } : {}),
            };
        }
    }
    // Prefix completion and DSML emulation need the beta endpoint, exactly like
    // the pre-existing official chat rewrite; a plain protocol switch uses the
    // general chat/completions endpoint.
    const target = entry ? new URL(DEEPSEEK_BETA_BASE_URL + '/chat/completions')
        : new URL(DEEPSEEK_OFFICIAL_CHAT_URL);
    target.search = url.search;
    const upstreamModel = typeof finalBody.model === 'string' ? finalBody.model : undefined;
    return {
        input: target.toString(),
        init: { ...init, headers: messagesRequestHeadersToChat(init.headers) }, outgoing: finalBody,
        changed: true,
        mode: 'switch',
        protocol: 'chat-completions',
        switchedFrom: 'messages',
        translateResponseTo: 'messages',
        ...upstreamModel === undefined ? {} : { upstreamModel },
        ...responseTransform === undefined ? {} : { responseTransform },
    };
}
const bridgeStore = () => globalThis;
const currentHost = () => bridgeStore()[BRIDGE];
export const BRIDGE_DISPOSED_REASON = '预设增强桥接已停止，激活未生效：请求按原样发出（不会静默套用兼容转换）。';
export const BRIDGE_UNAVAILABLE_REASON = 'globalThis.fetch 不可用或安装失败，预设增强桥接未安装：请求按原样发出。';
export const BRIDGE_INPUT_REASON = '缺少会话 ID 或前缀文本，激活未生效：请求按原样发出。';
/**
 * The wrapper is created once per host and reads the host's live registries and observers
 * on every call, so a controller that installs later shares the same wrapper instead of
 * stacking a new one, and an existing (foreign) wrapper is never replaced.
 */
/**
 * The host inspector normalizes every fetch call into a `Request` before this bridge sees it, so
 * `init` is empty and a body that only lives on the request is invisible to the rewriter. Callers
 * may also hand the body in any BodyInit shape, while the rewriter is synchronous. Materialize both
 * here, where awaiting is allowed.
 *
 * `rebuilt` marks a normalization that consumed the caller's body, which a stream cannot survive;
 * such a call must be forwarded from the normalized pair even when nothing was rewritten. A
 * `Request` is only ever cloned, so it stays forwardable exactly as the caller passed it.
 */
async function materializeRequest(input, init) {
    const RequestCtor = globalThis.Request;
    if (typeof RequestCtor === 'function' && input instanceof RequestCtor) {
        const request = input;
        let body = init?.body ?? undefined;
        if (body === undefined && request.body !== null) {
            try {
                body = await request.clone().text();
            }
            catch {
                body = undefined;
            }
        }
        const text = await readableBodyText(body);
        return {
            input: request.url,
            init: {
                method: request.method,
                headers: request.headers,
                signal: request.signal,
                credentials: request.credentials,
                redirect: request.redirect,
                cache: request.cache,
                integrity: request.integrity,
                keepalive: request.keepalive,
                mode: request.mode,
                referrer: request.referrer,
                referrerPolicy: request.referrerPolicy,
                ...init,
                ...(body === undefined ? {} : { body: text ?? body }),
            },
            rebuilt: text !== null,
        };
    }
    const text = await readableBodyText(init?.body);
    if (text === null)
        return { input, init, rebuilt: false };
    return { input, init: { ...(init ?? {}), body: text }, rebuilt: true };
}
/**
 * Read a body the synchronous rewriter cannot decode on its own. Returns null when the body needs
 * no help, when another owner already holds the stream, or when reading fails; the call is then
 * left exactly as the caller wrote it.
 */
async function readableBodyText(body) {
    if (typeof Blob === 'function' && body instanceof Blob) {
        try {
            return await body.text();
        }
        catch {
            return null;
        }
    }
    if (typeof ReadableStream === 'function' && body instanceof ReadableStream) {
        if (body.locked)
            return null;
        try {
            return await new Response(body).text();
        }
        catch {
            return null;
        }
    }
    return null;
}
function createWrapper(host) {
    return async function (input, init) {
        const scoped = activeRegistry();
        const registries = scoped === undefined ? [...host.registries] : scoped ? [scoped] : [];
        const observers = [...host.observers];
        const seen = [];
        const normalized = await materializeRequest(input, init);
        const scopedSessionId = activeSessionId();
        const detectOpts = scopedSessionId ? { sessionId: scopedSessionId } : undefined;
        for (const observer of observers) {
            const observation = observeProtocolRequest(normalized.input, normalized.init, observer, detectOpts);
            if (observation)
                seen.push({ observer, observation });
        }
        const safetyLevel = activeSafetyCheck();
        const { rewrite: rewritten, body } = prepareFetch(normalized.input, normalized.init ?? {}, registries, {
            reroute: host.reroute,
            ...(scopedSessionId ? { sessionId: scopedSessionId } : {}),
        }, safetyLevel);
        if (rewritten.protocol === 'chat-completions' || rewritten.protocol === 'messages') {
            reportConvertedResponse(Boolean(rewritten.responseTransform) || rewritten.translateResponseTo === 'messages');
        }
        if (rewritten.skipped) {
            for (const { observer, observation } of seen) {
                observer.record({ ...observation, skipped: true, skippedReason: rewritten.skipped.reason });
            }
        }
        else {
            const switchedFrom = rewritten.switchedFrom;
            if (switchedFrom) {
                // The workbench reports what really went on the wire: the effective
                // protocol plus the one the caller originally asked for.
                for (const { observer, observation } of seen) {
                    const routed = {
                        ...observation,
                        protocol: 'chat-completions',
                        capability: protocolCapability('chat-completions'),
                        switchedFrom,
                    };
                    observer.record(routed);
                }
            }
        }
        // Observation always sees the readable shape. The transport keeps the caller's own objects
        // unless the normalization had to consume them.
        const captured = captureOutgoingRequest(rewritten.input, rewritten.init);
        let response;
        try {
            const forwardNormalized = rewritten.changed || normalized.rebuilt;
            const forwardedInput = forwardNormalized ? rewritten.input : input;
            const forwardedInit = forwardNormalized ? rewritten.init : init;
            response = await Reflect.apply(host.original, this, [forwardedInput, withUserAgentHeader(forwardedInput, forwardedInit)]);
            captured?.(`HTTP ${response.status}`);
        }
        catch (error) {
            captured?.('传输失败');
            throw error;
        }
        let out = rewritten.responseTransform ?
            await transformToolCallResponse(response, rewritten.responseTransform) : response;
        if (rewritten.mode !== 'none' && rewritten.protocol === 'chat-completions' && safetyLevel !== 'high') {
            if (body?.stream !== false && body?.safety_check?.level !== 'high')
                out = preservePartialChatResponse(out);
        }
        if (rewritten.bufferedResponseProtocol)
            out = await bufferedResponseToSse(out, rewritten.bufferedResponseProtocol);
        if (rewritten.translateResponseTo === 'messages') {
            // Only a response this bridge actually rewrote is translated back.
            out = await translateChatResponse(out, rewritten.upstreamModel === undefined ? {} : { model: rewritten.upstreamModel });
        }
        return out;
    };
}
/**
 * Install (or reuse) the single shared wrapper. A host installed by someone else is never
 * clobbered: when our symbol is already present the existing host is reused, and when
 * setup throws nothing is left behind.
 */
function acquireHost() {
    const existing = currentHost();
    if (existing)
        return existing;
    const original = globalThis.fetch;
    if (typeof original !== 'function')
        return null;
    const host = {
        original: original,
        wrapped: undefined,
        registries: new Set(),
        observers: new Set(),
        reroute: false,
    };
    host.wrapped = createWrapper(host);
    Object.defineProperty(globalThis, BRIDGE, { value: host, configurable: true, writable: true });
    try {
        globalThis.fetch = host.wrapped;
    }
    catch (error) {
        // Roll back the half-installed bridge: keep globalThis.fetch and the symbol slot as found.
        if (bridgeStore()[BRIDGE] === host)
            delete bridgeStore()[BRIDGE];
        if (globalThis.fetch === host.wrapped)
            globalThis.fetch = original;
        throw error;
    }
    return host;
}
function activation(applied, reason, release) {
    const callable = (() => { release(); });
    Object.defineProperty(callable, 'applied', { value: applied, enumerable: true });
    Object.defineProperty(callable, 'reason', { value: reason, enumerable: true });
    return callable;
}
/**
 * Install one scoped client for DeepSeek prefix completion. The shared fetch wrapper is
 * rewrites prefixes when activate() holds an exact session/text pair. The activation also carries the
 * two tool-handling choices used by official and non-official endpoints.
 *
 * Life cycle: activate() after dispose() reports `applied: false` with a reason instead of
 * pretending success, while activations armed before dispose() complete normally and are
 * only detached by their own release(), so a teardown never silently downgrades a rewritten
 * request to an untransformed one.
 */
export function installDeepSeekBetaBridge(ctx, options = {}) {
    let host = null;
    let error = '';
    try {
        host = acquireHost();
    }
    catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
        host = null;
    }
    const registry = new Map();
    const pending = new Set();
    host?.registries.add(registry);
    if (options.reroute === true && host)
        host.reroute = true;
    const observer = options.observer;
    if (host && observer)
        host.observers.add(observer);
    let disposed = false;
    let activations = 0;
    const detachIfUnused = () => {
        if (!host)
            return;
        if (host.registries.size > 0)
            return;
        if (globalThis.fetch !== host.wrapped)
            return;
        globalThis.fetch = host.original;
        if (bridgeStore()[BRIDGE] === host)
            delete bridgeStore()[BRIDGE];
    };
    const releaseOne = (sessionId, content, released) => {
        const texts = registry.get(sessionId);
        if (!texts)
            return;
        pending.delete(released);
        if (texts.get(content) === released) {
            let prior = previous.get(released);
            while (prior && !pending.has(prior))
                prior = previous.get(prior);
            if (prior)
                texts.set(content, prior);
            else
                texts.delete(content);
        }
        if (texts.size === 0)
            registry.delete(sessionId);
        if (disposed && activations === 0) {
            host?.registries.delete(registry);
            detachIfUnused();
        }
    };
    const previous = new WeakMap();
    const controller = {
        activate(sessionId, content, activationOptions = {}) {
            if (disposed)
                return activation(false, BRIDGE_DISPOSED_REASON, () => { });
            if (!host)
                return activation(false, error || BRIDGE_UNAVAILABLE_REASON, () => { });
            if (!sessionId || typeof content !== 'string')
                return activation(false, BRIDGE_INPUT_REASON, () => { });
            let texts = registry.get(sessionId);
            if (!texts) {
                texts = new Map();
                registry.set(sessionId, texts);
            }
            const entry = {
                count: 1,
                ...(activationOptions.maxTokens === undefined ? {} : { maxTokens: activationOptions.maxTokens }),
                ...(activationOptions.stream === undefined ? {} : { stream: activationOptions.stream }),
                ...(activationOptions.target ? { target: activationOptions.target } : {}),
                fillMissingReasoning: activationOptions.fillMissingReasoning !== false,
                ptcPrompt: activationOptions.ptcPrompt,
                toolCalls: activationOptions.toolCalls === true,
                removeNonOfficialTools: activationOptions.removeNonOfficialTools !== false,
                extractOutput: activationOptions.extractOutput === true,
                mode: activationOptions.mode === 'chat-completions' ? 'chat-completions' : 'messages',
            };
            const prior = texts.get(content);
            if (prior)
                previous.set(entry, prior);
            pending.add(entry);
            texts.set(content, entry);
            const scoped = new Map([[sessionId, new Map([[content, entry]])]]);
            activations += 1;
            let active = true;
            const release = activation(true, '', () => {
                if (!active)
                    return;
                active = false;
                activations -= 1;
                scoped.clear();
                releaseOne(sessionId, content, entry);
            });
            return Object.assign(release, { registry: scoped });
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            if (!host)
                return;
            if (observer)
                host.observers.delete(observer);
            // Complete-in-flight policy: already-armed requests keep transforming until their own
            // release(), so teardown cannot silently emit an untransformed request. An idle
            // controller detaches from the shared host immediately.
            if (activations > 0)
                return;
            registry.clear();
            host.registries.delete(registry);
            detachIfUnused();
        },
        get disposed() { return disposed; },
        status() {
            return {
                attached: !!host && host.registries.has(registry),
                topmost: !!host && globalThis.fetch === host.wrapped,
                disposed,
                activations,
                registries: host?.registries.size ?? 0,
                observers: host?.observers.size ?? 0,
                error,
            };
        },
    };
    if (!options.managedLifecycle)
        ctx.effect(() => () => controller.dispose(), 'preset-enhance: prefix completion bridge');
    return controller;
}
