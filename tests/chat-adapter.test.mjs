/**
 * Unit tests for the vendored DeepSeek Chat Completions adapter (DSH 0.1.7 wiring).
 * Imports the BUILT tree: run `node scripts/build.mjs` first.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withRequestOptions } from '../lib/request-options.mjs';
import { retainToolCallReasoning } from '../lib/tool-history.mjs';
import { transformToolCallResponse } from '../lib/toolcall-prefill.mjs';
import {
  ATTRIBUTION_PRODUCT, ATTRIBUTION_URL, ATTRIBUTION_VERSION_FALLBACK, DEFAULT_REQUEST_IMAGE_MAX_BYTES, DEEPSEEK_CHAT_BASE_URL,
  DEEPSEEK_CHAT_PROVIDER_ID, DEEPSEEK_CHAT_PROVIDER_NAME, DeepSeekFileStore, DeepSeekUploadIndex, FileResolutionFailure,
  IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, RequestFiles,
  createDeepSeekChatAdapter, deepSeekFileScope, deepSeekFilesIndexPath, deepSeekImageRequestPricing, deepSeekImageTokens,
  deepSeekRequestImageDimensions, longEdgeDimensions, mapUsage, offloadedImageText, requestImageDimensions,
  resolveChatConnection, resolveRetryPolicy, resolveRequestImageMaxBytes, resolveRequestImageTarget, serializeRequest,
  serializeRequestWithImages, textOnlyImageText,
} from '../vendor/deepseek-chat/index.mjs';

/** Temp directories created by the Files-path tests; removed after the run. */
const filesDirs = [];
after(async () => {
  for (const dir of filesDirs) await rm(dir, { recursive: true, force: true });
});

async function filesDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-chat-files-'));
  filesDirs.push(dir);
  return dir;
}

const NL = String.fromCharCode(10);
const KEY = 'test-key-never-printed';
// Built from the exported constant so the expected header cannot drift from the vendored default.
const ATTRIBUTION = {
  'user-agent': ATTRIBUTION_PRODUCT + '/' + ATTRIBUTION_VERSION_FALLBACK + ' (+' + ATTRIBUTION_URL + ')',
};

/** One SSE response whose bytes are emitted in configurable slices. */
function sseResponse(payloads, options = {}) {
  const chunkSize = options.chunkSize ?? (1 << 20);
  const text = payloads.map(payload => 'data: ' + (typeof payload === 'string' ? payload : JSON.stringify(payload)) + NL + NL).join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let index = 0; index < bytes.length; index += chunkSize) controller.enqueue(bytes.slice(index, index + chunkSize));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream', ...options.headers } });
}

/** A stream that yields one event and then stalls forever (idle-timeout probe). */
function stalledResponse(payload, signal) {
  const bytes = new TextEncoder().encode('data: ' + JSON.stringify(payload) + NL + NL);
  return new Response(new ReadableStream({
start(controller) { controller.enqueue(bytes); signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function textChunk(text, reasoning) {
  return {
    id: 'r', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { ...reasoning === undefined ? {} : { reasoning_content: reasoning }, content: text }, finish_reason: null }],
  };
}

/** Build an adapter over a stub fetch; returns the adapter plus the captured requests. */
function makeAdapter(respond, overrides = {}) {
  const requests = [];
  const keys = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50, ...overrides });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async (config, options) => { keys.push({ baseURL: config.baseURL, sessionId: options.sessionId }); return KEY; },
    resolveUserId: () => 'tester',
    fetch: async (url, init) => {
      requests.push({ url, init, body: init?.body === undefined ? null : JSON.parse(init.body), headers: init.headers });
return typeof respond === 'function' ? respond(requests.length, init) : respond;
    },
  });
  return { adapter, connection, requests, keys };
}

function baseOptions() {
  return {
    provider: DEEPSEEK_CHAT_PROVIDER_ID,
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  };
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test('in-band errors stop Chat before tools close regardless of review setting', async () => {
  const failure = { error: { type: 'invalid_request_error', message: 'fixture failure' } };
  const call = { choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
  for (const level of ['omit', 'high']) {
    for (const frames of [[call, failure], [failure, call], [textChunk('partial'), failure]]) {
      const { adapter } = makeAdapter(sseResponse([...frames, '[DONE]']));
      const seen = [];
      await assert.rejects(async () => {
        for await (const event of withRequestOptions(undefined, level, () => adapter.stream(baseOptions()))) seen.push(event);
      }, { code: 'INVALID_REQUEST' });
      assert.ok(!seen.some(e => e.type === 'block-end' || e.type === 'finish'));
    }
  }
});

test('plugin Chat connection defaults to the official Chat root, never the Messages base', () => {
  const connection = resolveChatConnection();
  assert.equal(connection.baseURL, 'https://api.deepseek.com');
  assert.equal(DEEPSEEK_CHAT_BASE_URL, 'https://api.deepseek.com');
  assert.equal(connection.baseURL.includes('anthropic'), false);
  assert.equal(DEEPSEEK_CHAT_PROVIDER_ID, 'preset-deepseek-chat');
  assert.equal(DEEPSEEK_CHAT_PROVIDER_NAME, 'DeepSeek-预设增强');
});

test('Chat streams visible text before default/low refusal and never completes the refused tool calls', async () => {
  const refusal = { choices: [{ index: 0, delta: { content: 'WITHHELD', refusal: 'refused' }, finish_reason: 'content_filter' }] };
  const pendingTool = { choices: [{ index: 0, delta: {
    tool_calls: [{ index: 0, id: 'refused-call', function: { name: 'fixture', arguments: '{}' } }],
  }, finish_reason: null }] };
  const usage = { choices: [], usage: { prompt_tokens: 4, completion_tokens: 5 } };
  for (const level of ['omit', 'low']) {
    let output;
    const write = event => output.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    const makeResponse = () => new Response(new ReadableStream({ start(controller) {
      output = controller;
      write(textChunk('已收到的正文。'));
    } }), { headers: { 'content-type': 'text/event-stream' } });
    const { adapter } = makeAdapter(makeResponse, { streamIdleTimeoutMs: 2000 });
    const iterator = withRequestOptions(undefined, level, () => adapter.stream(baseOptions()));
    try {
      assert.equal((await iterator.next()).value.type, 'block-start');
      assert.equal((await iterator.next()).value.text, '已收到的正文。');
      write(pendingTool);
      write(refusal);
      write(textChunk('LATE'));
      write(usage);
      output.close(); // The definitive refusal also works without an upstream [DONE].
      const chunks = await collect(iterator);
      assert.equal(chunks.find(event => event.type === 'block-end').block.text, '已收到的正文。\n\n> 回复因内容安全审核中止。');
      assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' });
      assert.equal(chunks.find(event => event.type === 'usage').usage.outputTokens, 5);
      assert.doesNotMatch(JSON.stringify(chunks), /refused-call|WITHHELD|LATE/u);
    } finally { await iterator.return(); }
  }
  for (const [level, prefix] of [['high', [textChunk('partial')]], ['omit', []]]) {
    const { adapter } = makeAdapter(() => sseResponse([...prefix, refusal, '[DONE]']));
    const chunks = await collect(withRequestOptions(undefined, level, () => adapter.stream(baseOptions())));
    assert.equal(chunks.at(-1).reason.failure.code, 'CONTENT_REFUSED');
    assert.doesNotMatch(JSON.stringify(chunks), /审核中止/u);
  }
  const { adapter } = makeAdapter(() => sseResponse([textChunk('', 'Earlier reasoning'), refusal, '[DONE]']));
  const chunks = await collect(adapter.stream(baseOptions()));
  assert.ok(chunks.some(event => event.type === 'reasoning-delta' && event.text === 'Earlier reasoning'));
  assert.match(chunks.find(event => event.type === 'text-delta').text, /审核中止/u);
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('one plain-text request completes end to end and carries attribution', async () => {
  const response = sseResponse([
    textChunk('Hello'), textChunk(' world'),
    { id: 'r', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } },
    '[DONE]',
  ], { chunkSize: 7 });
  const parts = makeAdapter(response);
  const chunks = await collect(parts.adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash', sessionId: 'session-42',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }));
  assert.equal(parts.requests.length, 1);
  assert.equal(parts.requests[0].url, DEEPSEEK_CHAT_BASE_URL + '/chat/completions');
  // Attribution contract: every provider request carries the host user-agent shape.
  const userAgent = parts.requests[0].headers['user-agent'];
  assert.equal(userAgent, ATTRIBUTION['user-agent']);
  assert.equal(userAgent.startsWith('deepseek-harness/'), true);
  assert.equal(userAgent.endsWith('(+https://github.com/deepseek-ai/deepseek-harness)'), true);
  assert.equal(parts.requests[0].headers.authorization, 'Bearer ' + KEY);
  assert.equal(parts.requests[0].headers['content-type'], 'application/json');
  assert.equal(parts.requests[0].headers.accept, 'text/event-stream');
  assert.equal(parts.requests[0].headers['x-deepseek-harness-user-id'], undefined);
  assert.equal(parts.requests[0].headers['x-deepseek-harness-session-id'], undefined);
  assert.equal(parts.requests[0].headers['x-deepseek-harness-compact'], undefined);
  assert.equal(parts.requests[0].body.model, 'deepseek-flash');
  assert.equal(parts.requests[0].body.stream, true);
  assert.deepEqual(parts.requests[0].body.stream_options, { include_usage: true });
  assert.deepEqual(parts.requests[0].body.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(parts.requests[0].body.tools, undefined);
  assert.deepEqual(parts.keys, [{ baseURL: DEEPSEEK_CHAT_BASE_URL, sessionId: 'session-42' }]);
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello' },
    { type: 'text-delta', index: 0, text: ' world' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world' } },
    { type: 'usage', usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
});

test('the key resolver runs once per request and is never cached', async () => {
  const parts = makeAdapter(() => sseResponse([textChunk('ok'), { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '[DONE]']));
  const options = { provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }] };
  await collect(parts.adapter.stream(options));
  await collect(parts.adapter.stream({ ...options, sessionId: 'second', purpose: 'compaction' }));
  assert.equal(parts.requests.length, 2);
  assert.deepEqual(parts.keys.map(entry => entry.sessionId), [undefined, 'second']);
  assert.equal(parts.requests[1].headers['x-deepseek-harness-session-id'], undefined);
  assert.equal(parts.requests[1].headers['x-deepseek-harness-compact'], undefined);
});

test('message role order is preserved, including a system prompt after chatHistory', () => {
  const body = serializeRequest({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash', system: 'leading system',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'history user' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'history answer' }] },
      { role: 'system', content: [{ type: 'text', text: 'system after chatHistory' }] },
      { role: 'user', content: [{ type: 'text', text: 'next question' }] },
    ],
  });
  assert.deepEqual(body.messages.map(message => message.role), ['system', 'user', 'assistant', 'system', 'user']);
  assert.equal(body.messages[0].content, 'leading system');
  assert.equal(body.messages[3].content, 'system after chatHistory');
  assert.equal(body.messages[4].content, 'next question');
});

test('assistant reasoning and tool-call history keep ids and result association', () => {
  const body = serializeRequest({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
      { role: 'assistant', content: [
        { type: 'reasoning', text: 'need the tool' },
        { type: 'text', text: '' },
        { type: 'tool-call', id: 'call-1', name: 'get_weather', arguments: '{"city":"Shanghai"}' },
      ] },
      { role: 'user', content: [
        { type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: '22C' }] },
      ] },
    ],
  });
  assert.deepEqual(body.messages.map(message => message.role), ['user', 'assistant', 'tool']);
  assert.deepEqual(body.messages[1], {
    role: 'assistant', content: '', reasoning_content: 'need the tool',
    tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }],
  });
  assert.deepEqual(body.messages[2], { role: 'tool', tool_call_id: 'call-1', content: '22C' });
});

test('thinking config and reasoning effort reach the wire without exposing off', () => {
  const on = serializeRequest({ provider: 'p', model: 'm', system: 's', messages: [], reasoningEffort: 'max' }, { thinking: 'enabled' });
  assert.deepEqual(on.thinking, { type: 'enabled' });
  assert.equal(on.reasoning_effort, 'max');
  const off = serializeRequest({ provider: 'p', model: 'm', system: 's', messages: [] }, { reasoningEffort: 'off' });
  assert.deepEqual(off.thinking, { type: 'disabled' });
  assert.equal(off.reasoning_effort, undefined);
  const disabled = serializeRequest({ provider: 'p', model: 'm', system: 's', messages: [], purpose: 'session-title' }, { thinking: 'enabled', reasoningEffort: 'high' });
  assert.deepEqual(disabled.thinking, { type: 'disabled' });
  assert.throws(() => serializeRequest({ provider: 'p', model: 'm', system: 's', messages: [], reasoningEffort: 'turbo' }, {}), (error) => error instanceof LlmError && error.code === 'UNSUPPORTED_REASONING_EFFORT');
});

test('SSE increments survive arbitrary chunk boundaries and terminate on [DONE]', async () => {
  const payloads = [
    textChunk(String.fromCharCode(0x4F60)), textChunk(String.fromCharCode(0x597D)),
    { id: 'r', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-7', function: { name: 'get_weather', arguments: '{"city":' } }] } }] },
    { id: 'r', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Shanghai"}' } }] }, finish_reason: 'tool_calls' }] },
    { id: 'r', choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, prompt_cache_hit_tokens: 2 } },
    '[DONE]',
  ];
  const oneShot = await collect(makeAdapter(sseResponse(payloads)).adapter.stream(baseOptions()));
  for (const chunkSize of [1, 3, 17]) {
    const split = await collect(makeAdapter(sseResponse(payloads, { chunkSize })).adapter.stream(baseOptions()));
    assert.deepEqual(split, oneShot, 'chunk size ' + chunkSize);
  }
  assert.equal(oneShot.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), String.fromCharCode(0x4F60, 0x597D));
  assert.deepEqual(oneShot.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage), [{ inputTokens: 3, outputTokens: 3, totalTokens: 8, cacheReadTokens: 2 }]);
  assert.deepEqual(oneShot.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  const toolChunks = oneShot.filter(chunk => chunk.type === 'tool-call-delta');
  assert.equal(toolChunks.at(-1).name, 'get_weather');
  assert.equal(toolChunks.map(chunk => chunk.argumentsDelta).join(''), '{"city":"Shanghai"}');
  assert.equal(toolChunks[0].id, 'call-7');
});

test('tool replies retain empty reasoning in durable content even with request completion disabled', async () => {
  const tool = { index: 0, id: 'durable-tool', function: { name: 'noop', arguments: '{}' } };
  const { adapter } = makeAdapter(sseResponse([
    { choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] }, '[DONE]',
  ]), { fillMissingReasoning: false });
  const chunks = await collect(adapter.stream({ ...baseOptions(), reasoningEffort: 'off' }));
  const content = JSON.parse(JSON.stringify(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)));
  assert.deepEqual(content, [
    { type: 'tool-call', id: 'durable-tool', name: 'noop', arguments: '{}' },
    { type: 'reasoning', text: '' },
  ]);
  assert.equal(new Set(chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.index)).size, 2);
  const request = serializeRequest({ ...baseOptions(), messages: [
    { role: 'assistant', content },
    { role: 'tool', toolCallId: 'durable-tool', content: [{ type: 'text', text: 'OK' }] },
  ] }, { fillMissingReasoning: false });
  assert.equal(request.messages[0].reasoning_content, '');
  assert.equal(request.messages[1].tool_call_id, 'durable-tool');
});

test('durable reasoning completion is streaming, idempotent and invalidates only changed replay metadata', async () => {
  const tool = { type: 'tool-call', id: 'one', name: 'noop', arguments: '{}' };
  const second = { ...tool, id: 'two' };
  const replayState = { response: { kind: 'fixture' }, blocks: [{ type: 'text' }, { type: 'tool-call' }, { type: 'tool-call' }] };
  let finalized = false;
  async function* source() {
    yield { type: 'text-delta', index: 4, text: 'Streaming text' };
    yield { type: 'block-end', index: 12, block: tool };
    yield { type: 'block-end', index: 18, block: second };
    finalized = true;
    yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState };
  }
  const output = retainToolCallReasoning(retainToolCallReasoning(source()));
  assert.deepEqual((await output.next()).value, { type: 'text-delta', index: 4, text: 'Streaming text' });
  assert.equal(finalized, false);
  const rest = await collect(output);
  assert.deepEqual(rest.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [tool, second, { type: 'reasoning', text: '' }]);
  assert.equal(rest.find(chunk => chunk.type === 'block-start').index, 19);
  assert.equal(Object.hasOwn(rest.at(-1), 'replayState'), false);
  assert.equal(replayState.blocks.length, 3);
});

test('late real reasoning and explicit empty reasoning keep their blocks and replay metadata', async () => {
  for (const text of ['', 'Real reasoning arriving after the tool']) {
    const chunks = [
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'one', name: 'noop', arguments: '{}' } },
      { type: 'block-end', index: 3, block: { type: 'reasoning', text } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: {}, blocks: [] } },
    ];
    assert.deepEqual(await collect(retainToolCallReasoning((async function* () { yield* chunks; })())), chunks);
  }
});

test('failed, truncated and text-only streams do not gain durable reasoning blocks', async () => {
  const tool = { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'one', name: 'noop', arguments: '{}' } };
  for (const kind of ['error', 'aborted', 'max-tokens']) {
    const chunks = [tool, { type: 'finish', reason: { kind } }];
    assert.deepEqual(await collect(retainToolCallReasoning((async function* () { yield* chunks; })())), chunks);
  }
  const text = [{ type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }, { type: 'finish', reason: { kind: 'stop' } }];
  assert.deepEqual(await collect(retainToolCallReasoning((async function* () { yield* text; })())), text);
  const seen = [];
  await assert.rejects(async () => {
    for await (const chunk of retainToolCallReasoning((async function* () { yield tool; throw Error('Interrupted'); })())) seen.push(chunk);
  }, /Interrupted/);
  assert.deepEqual(seen, [tool]);
});

test('a truncated SSE stream fails instead of completing silently', async () => {
  const parts = makeAdapter(() => sseResponse([textChunk('partial')]));
  await assert.rejects(collect(parts.adapter.stream(baseOptions())), (error) => error instanceof LlmError && error.code === 'STREAM_CLOSED');
});

test('a recovered DSML EOF completes through the real Chat adapter but incomplete and errored calls do not', async () => {
  const call = '<｜DSML｜ calls><｜DSML｜ invoke name="noop"></｜DSML｜ invoke></｜DSML｜ calls>';
  for (const ending of ['eof', 'stop-without-done', 'incomplete', 'error']) {
    const payloads = [{ choices: [{ index: 0,
      delta: { content: ending === 'incomplete' ? call.slice(0, 40) : call },
      finish_reason: ending === 'stop-without-done' ? 'stop' : null,
    }] }, ...ending === 'error' ? [{ error: { message: 'upstream failed' } }] : []];
    const { adapter } = makeAdapter(() => transformToolCallResponse(sseResponse(payloads), { extractOutput: true }));
    if (ending === 'error' || ending === 'incomplete') {
      await assert.rejects(collect(adapter.stream(baseOptions())), { code: ending === 'error' ? 'PROVIDER_ERROR' : 'STREAM_CLOSED' });
    } else {
      const chunks = await collect(adapter.stream(baseOptions()));
      assert.equal(chunks.at(-1).reason.kind, 'tool-calls', ending);
      assert.equal(chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').length, 1);
      assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning'));
    }
  }
});

test('returning the Chat stream releases its upstream reader before and after the finish event', async () => {
  for (const phase of ['text', 'finish']) {
    let controller, cancelled = false;
    const body = new ReadableStream({
      start(value) {
        controller = value;
        const payload = phase === 'text' ? textChunk('streaming') : {
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'fixture',
            function: { name: 'noop', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
        };
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(payload) + '\n\n' +
          (phase === 'finish' ? 'data: [DONE]\n\n' : '')));
      },
      cancel() { cancelled = true; },
    });
    const { adapter } = makeAdapter(() => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      { streamIdleTimeoutMs: 1000 });
    const iterator = withRequestOptions(undefined, 'high', () => adapter.stream(baseOptions()));
    try {
      if (phase === 'text') await iterator.next();
      else while ((await iterator.next()).value?.type !== 'finish') { /* consumer stops on finish */ }
      await iterator.return();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true, phase + ': no reader or upstream transport remains open');
    } finally {
      if (!cancelled) controller.close();
      await iterator.return();
    }
  }
});

test('caller cancellation surfaces as ABORTED', async () => {
  const parts = makeAdapter((count, init) => stalledResponse(textChunk('first'), init.signal));
  const controller = new AbortController();
  const iterator = parts.adapter.stream({ ...baseOptions(), signal: controller.signal })[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value.type, 'block-start');
  const second = await iterator.next();
  assert.equal(second.value.type, 'text-delta');
  assert.equal(second.value.text, 'first');
  controller.abort();
  await assert.rejects(iterator.next(), (error) => error instanceof LlmError && error.code === 'ABORTED');
});

test('an idle stream surfaces as TIMEOUT', async () => {
  const parts = makeAdapter(() => stalledResponse(textChunk('first')));
  await assert.rejects(collect(parts.adapter.stream(baseOptions())), (error) => error instanceof LlmError && error.code === 'TIMEOUT');
});

test('HTTP failures map to stable codes with provider detail', async () => {
  const cases = [
    { status: 401, body: { error: { message: 'bad key' } }, code: 'AUTH' },
    { status: 400, body: { error: { message: 'invalid request' } }, code: 'INVALID_REQUEST' },
    { status: 400, body: { error: { message: 'maximum context length is 65536 tokens' } }, code: 'CONTEXT_WINDOW_EXCEEDED' },
    { status: 429, body: { error: { message: 'rate limited' } }, code: 'RATE_LIMIT' },
    { status: 402, body: { error: { message: 'Insufficient Balance' } }, code: 'QUOTA_EXCEEDED' },
    { status: 503, body: {}, code: 'SERVER' },
  ];
  for (const entry of cases) {
    const parts = makeAdapter(() => new Response(JSON.stringify(entry.body), {
      status: entry.status,
      headers: { 'content-type': 'application/json', 'retry-after': '2', 'x-request-id': 'req-1' },
    }));
    await assert.rejects(collect(parts.adapter.stream(baseOptions())), (error) => {
      assert.equal(error.code, entry.code);
      assert.equal(error.status, entry.status);
      assert.equal(error.providerRetryAfterMs, 2000);
      assert.equal(error.requestId, 'req-1');
      return true;
    }, String(entry.status));
  }
  const parts = makeAdapter(() => new Response('gateway text', { status: 502 }));
  await assert.rejects(collect(parts.adapter.stream(baseOptions())), (error) => error.code === 'SERVER' && error.message.includes('HTTP 502'));
});

test('official response identifiers follow the success, refusal and transport failure shapes of DSH 0.4', async () => {
  const headers = { 'x-ds-request-id': 'official-request', 'request-id': 'gateway-request', 'x-ds-trace-id': 'official-trace' };
  const identity = { requestId: 'official-request', traceId: 'official-trace' };
  const stopped = makeAdapter(sseResponse([textChunk('reply'), '[DONE]'], { headers }));
  assert.deepEqual((await collect(stopped.adapter.stream(baseOptions()))).at(-1), {
    type: 'finish', reason: { kind: 'stop' }, ...identity,
  });
  const refused = makeAdapter(sseResponse([{ choices: [{ finish_reason: 'content_filter' }] }, '[DONE]'], { headers }));
  const failure = (await collect(refused.adapter.stream(baseOptions()))).at(-1).reason.failure;
  assert.equal(failure.requestId, identity.requestId);
  assert.equal(failure.traceId, identity.traceId);
  const cut = makeAdapter(sseResponse([textChunk('incomplete')], { headers }));
  await assert.rejects(collect(cut.adapter.stream(baseOptions())), error =>
    error.failure?.requestId === identity.requestId && error.failure?.traceId === identity.traceId);
  const gateway = makeAdapter(new Response('', { status: 503, headers: { 'x-ds-trace-id': identity.traceId } }));
  await assert.rejects(collect(gateway.adapter.stream(baseOptions())), error =>
    error.failure?.requestId === undefined && error.failure?.traceId === identity.traceId);
});

test('usage mapping keeps counts disjoint and omits an inconsistent total', () => {
  assert.deepEqual(mapUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } }),
    { inputTokens: 60, outputTokens: 20, totalTokens: 120, cacheReadTokens: 40, reasoningTokens: 5 });
  assert.deepEqual(mapUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 999 }), { inputTokens: 10, outputTokens: 5 });
});

test('inline image serialization and its request budget', () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const image = { attachmentId: 'att-1', mediaType: 'image/png', name: 'chart.png' };
  const options = {
    provider: 'p', model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: image }] }],
  };
  const images = {
    representation: { kind: 'base64' },
    requestImages: new Map([['att-1', { mediaType: 'image/png', data: bytes, bytes: bytes.byteLength, width: 2, height: 2 }]]),
    maxRequestImageBytes: 1024,
  };
  const body = serializeRequestWithImages(options, images, {});
  const content = body.messages[0].content;
  assert.equal(Array.isArray(content), true);
  assert.equal(content[0].text, 'look');
  assert.equal(content[1].text.includes('att-1'), true);
  assert.equal(content[2].type, 'image_url');
  assert.equal(content[2].image_url.url, 'data:image/png;base64,' + Buffer.from(bytes).toString('base64'));
  const offloaded = { ...options, messages: [{ role: 'user', content: [{ type: 'image', attachment: image, offloaded: true }] }] };
  const textOnly = serializeRequestWithImages(offloaded, images, {});
  assert.equal(typeof textOnly.messages[0].content, 'string');
  assert.equal(textOnly.messages[0].content.includes('omitted to fit request image limits'), true);
  assert.throws(() => serializeRequestWithImages(options, { ...images, maxRequestImageBytes: 2 }, {}),
    (error) => error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE && error.offloadImages === 1);
  // The provider rejects images in assistant and system messages, so those degrade to the
  // placeholder text rather than failing an otherwise valid turn.
  const assistantImage = { ...options, messages: [{ role: 'assistant', content: [{ type: 'image', attachment: image }] }] };
  const degraded = JSON.stringify(serializeRequestWithImages(assistantImage, images, {}).messages);
  assert.equal(degraded.includes('image_url'), false, 'no image part is sent in an assistant message');
  assert.equal(degraded.includes('att-1'), true, 'the occurrence is still named, not silently dropped');
});

test('adapter metadata answers the host catalog questions', async () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  assert.deepEqual(parts.adapter.providerInfo(DEEPSEEK_CHAT_PROVIDER_ID), { id: DEEPSEEK_CHAT_PROVIDER_ID, name: DEEPSEEK_CHAT_PROVIDER_NAME });
  const models = await parts.adapter.listModels(DEEPSEEK_CHAT_PROVIDER_ID);
  assert.deepEqual(models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
  const resolved = await parts.adapter.resolveModel(DEEPSEEK_CHAT_PROVIDER_ID, 'deepseek-flash');
  assert.equal(resolved.name, 'DeepSeek-V41-Flash');
  assert.equal(resolved.context.contextWindow, 1000000);
  assert.equal(resolved.defaultMaxTokens, 65536);
  assert.equal(resolved.reasoning.defaultEffort, 'high');
  assert.equal(parts.adapter.providerRetryPolicy(DEEPSEEK_CHAT_PROVIDER_ID).maxRetries, 5);
  const prepared = await parts.adapter.prepareCall(DEEPSEEK_CHAT_PROVIDER_ID, 'deepseek-flash');
  assert.equal(prepared.model.id, 'deepseek-flash');
  assert.equal(typeof prepared.stream, 'function');
});

test('request-image target maths never enlarges and converges under the caps', () => {
  // Small images are never enlarged on any path.
  assert.deepEqual(longEdgeDimensions(100, 80, 4096), { width: 100, height: 80 });
  assert.deepEqual(requestImageDimensions(100, 80, 512 * 512), { width: 100, height: 80 });
  assert.deepEqual(deepSeekRequestImageDimensions(100, 80), { width: 100, height: 80 });
  // A huge source converges to the published token cap and the provider per-side cap.
  const huge = resolveRequestImageTarget({ id: 'm', name: 'M', inputModalities: ['image'] }, { width: 8000, height: 6000 });
  assert.equal(Math.max(huge.width, huge.height) <= 4096, true);
  assert.equal(deepSeekImageTokens(huge.width, huge.height) <= 1024, true);
  assert.equal(huge.width < 8000 && huge.height < 6000, true);
  assert.equal(huge.maxBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES);
  assert.equal(huge.imageTargetBytes, 2 * 1024 * 1024);
  assert.equal(huge.maxImageBytes, 32 * 1024 * 1024);
  const restricted = resolveRequestImageTarget({ id: 'm', name: 'M', imageMaxBytes: 4096, imageTargetBytes: 8192 }, huge);
  assert.equal(restricted.maxImageBytes, 4096);
  assert.equal(restricted.imageTargetBytes, 4096);
  assert.deepEqual(deepSeekRequestImageDimensions(huge.width, huge.height), { width: huge.width, height: huge.height });
  // A low-detail pixel budget is a total-pixel cap and still never enlarges.
  const low = resolveRequestImageTarget({ id: 'm', name: 'M', inputModalities: ['image'], imagePixelBudget: 'low' }, { width: 4000, height: 4000 });
  assert.equal(low.width * low.height <= 512 * 512, true);
  const lowSmall = resolveRequestImageTarget({ id: 'm', name: 'M', imagePixelBudget: 'low' }, { width: 100, height: 80 });
  assert.deepEqual({ width: lowSmall.width, height: lowSmall.height }, { width: 100, height: 80 });
  // The per-route byte target is configurable.
  assert.equal(resolveRequestImageMaxBytes({ id: 'm', name: 'M', imageMaxBytes: 1234 }), 1234);
});

test('pricing prices retained, offloaded and text-only occurrences', () => {
  const connection = resolveChatConnection();
  const ref = { attachmentId: 'sha256:abcdef1234567890', mediaType: 'image/png', width: 2000, height: 1000 };
  const pricing = deepSeekImageRequestPricing(connection, 'deepseek-flash');
  const target = resolveRequestImageTarget(connection.models[0], ref);
  const [retained] = pricing.priceImages([{ type: 'image', attachment: ref }]);
  assert.equal(retained.visualTokens, deepSeekImageTokens(target.width, target.height));
  assert.equal(retained.visualTokens > 0, true);
  assert.equal(retained.visualTokens <= 1024, true);
  assert.equal(retained.text.includes('request preview'), true);
  const [offloaded] = pricing.priceImages([{ type: 'image', attachment: ref, offloaded: true }]);
  assert.deepEqual(offloaded, { visualTokens: 0, text: offloadedImageText(ref) });
  // A text-only or uncatalogued route substitutes deterministic text and prices no vision tokens.
  const substituted = deepSeekImageRequestPricing(connection, 'not-a-model').priceImages([{ type: 'image', attachment: ref }])[0];
  assert.deepEqual(substituted, { visualTokens: 0, text: textOnlyImageText(ref) });
  assert.equal(substituted.text.includes('sha256:abcdef'), true);
  assert.equal(deepSeekImageRequestPricing(connection, 'deepseek-v4-pro').priceImages([{ type: 'image', attachment: ref }])[0].visualTokens, 0);
  // The access resolver feeds the same handle text the serializer sends.
  const withPath = deepSeekImageRequestPricing(connection, 'deepseek-flash', () => ({ readonlyPath: '/world/img.png' }));
  assert.equal(withPath.priceImages([{ type: 'image', attachment: ref }])[0].text.includes('/world/img.png'), true);
});

test('the adapter exposes real image pricing for image routes', () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const pricing = parts.adapter.imageRequestPricing(DEEPSEEK_CHAT_PROVIDER_ID, 'deepseek-flash');
  assert.equal(typeof pricing.priceImages, 'function');
  const ref = { attachmentId: 'sha256:qwertyuiop', mediaType: 'image/png', width: 640, height: 480 };
  assert.equal(pricing.priceImages([{ type: 'image', attachment: ref }])[0].visualTokens > 0, true);
  const textOnly = parts.adapter.imageRequestPricing(DEEPSEEK_CHAT_PROVIDER_ID, 'deepseek-v4-pro');
  assert.equal(textOnly.priceImages([{ type: 'image', attachment: ref }])[0].visualTokens, 0);
});

test('a retained image without prepared bytes fails before anything is sent', () => {
  const image = { attachmentId: 'att-missing', mediaType: 'image/png', width: 10, height: 10 };
  const options = { provider: 'p', model: 'deepseek-flash', messages: [{ role: 'user', content: [{ type: 'image', attachment: image }] }] };
  assert.throws(() => serializeRequestWithImages(options, { representation: { kind: 'base64' }, requestImages: new Map(), maxRequestImageBytes: 1024 }, {}),
    (error) => error instanceof LlmError && error.code === 'INVALID_REQUEST' && error.message.includes('att-missing'));
});

test('attachment preparation failures are reported before any transport attempt', async () => {
  const adapter = createDeepSeekChatAdapter({
    connection: () => resolveChatConnection({}),
    resolveApiKey: async () => KEY,
    resolveRequestImages: async () => { throw new Error('invalid image target'); },
    fetch: async () => assert.fail('attachment error must prevent dispatch'),
  });
  const messages = [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }];
  await assert.rejects(collect(adapter.stream({ ...baseOptions(), messages })), {
    code: 'INVALID_REQUEST', message: /图片准备失败.*invalid image target/,
  });
});

test('an image request without the attachment bridge is refused', async () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const messages = [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 4, height: 4 } }] }];
  await assert.rejects(collect(parts.adapter.stream({ ...baseOptions(), messages })),
    (error) => error instanceof LlmError && error.code === 'UNSUPPORTED_CONTENT');
});

test('image requests use the injected attachment bridge as inline base64', async () => {
  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    resolveRequestImages: async () => new Map([['a1', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), bytes: 3, width: 2, height: 2 }]]),
    resolveImageAccess: () => ({ readonlyPath: '/world/img.png' }),
    fetch: async (url, init) => { requests.push({ body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({ provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash', messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 2, height: 2 } }] }] }));
  const content = requests[0].body.messages[0].content;
  assert.equal(Array.isArray(content), true);
  assert.equal(content[0].text.includes('/world/img.png'), true);
  assert.equal(content[1].image_url.url.startsWith('data:image/png;base64,'), true);
});

test('an image a tool returned is sent on that tool message, keeping its call id', async () => {
  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    resolveRequestImages: async () => new Map([['a1', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), bytes: 3, width: 2, height: 2 }]]),
    fetch: async (url, init) => { requests.push({ body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't1', content: [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 2, height: 2 } }] },
    ],
  }));
  const wire = requests[0].body.messages;
  const toolMessage = wire.find(message => message.role === 'tool');
  assert.ok(toolMessage, 'the tool result stays a tool message');
  assert.equal(toolMessage.tool_call_id, 't1');
  assert.equal(Array.isArray(toolMessage.content), true, 'the image travels on the tool message itself');
  assert.equal(toolMessage.content.some(part => part.type === 'image_url'), true);
  assert.equal(JSON.stringify(wire).includes('Attached image(s) from tool result:'), false, 'no synthetic user turn is needed');
});

test('a text tool result the host writes with camelCase toolCallId stays a tool message', async () => {
  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    fetch: async (url, init) => { requests.push({ body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'file contents' }] },
    ],
  }));
  const wire = requests[0].body.messages;
  const assistantIndex = wire.findIndex(message => message.role === 'assistant' && message.tool_calls);
  const toolMessage = wire[assistantIndex + 1];
  assert.equal(toolMessage?.role, 'tool', 'the result immediately follows its tool_calls message');
  assert.equal(toolMessage.tool_call_id, 't1');
  assert.equal(wire.some(message => message.role === 'user' && String(message.content).includes('file contents')), false,
    'the result is never re-emitted as a user message');
});

test('a tool message without any call id fails loudly instead of mis-pairing', async () => {
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    fetch: async () => sseResponse(['[DONE]']),
  });
  await assert.rejects(collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [{ role: 'tool', content: [{ type: 'text', text: 'orphan' }] }],
  })), (error) => error.code === 'INVALID_REQUEST' && String(error.message).includes('tool call id'));
});

/* ------------------------------------------------------------------ Files API */

const PNG_BYTES = new Uint8Array([1, 2, 3, 4]);
const ATTACHMENT_ID = 'sha256:' + 'a'.repeat(64);
const VARIANT_ID = 'sha256:' + 'b'.repeat(64);
const FILE_KEY = 'files-secret-key';
const FILE_CONNECTION = { baseURL: DEEPSEEK_CHAT_BASE_URL, apiKey: FILE_KEY, protocol: 'chat-completions' };
const FILE_POLICY = { expiresAfterSeconds: 3600, refreshMarginSeconds: 60, quotaCleanupBatch: 10 };
const FILE_VERSION = {
  mediaType: 'image/png', data: PNG_BYTES, bytes: PNG_BYTES.byteLength, width: 2, height: 2,
  attachment: { attachmentId: ATTACHMENT_ID, mediaType: 'image/png' }, variantId: VARIANT_ID,
};

/** One valid Chat Completions /files upload response body. */
function uploadedFile(id, bytes, createdAt, expiresAt) {
  return new Response(JSON.stringify({
    id, object: 'file', bytes, created_at: createdAt, filename: 'dsh-test.png', purpose: 'user_data', expires_at: expiresAt,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('the Files scope hashes endpoint and key without ever persisting the key', async () => {
  const dir = await filesDir();
  const path = join(dir, 'deepseek-files.json');
  const scope = deepSeekFileScope('https://api.deepseek.com/', FILE_KEY);
  assert.match(scope, /^[0-9a-f]{64}$/);
  assert.equal(scope, deepSeekFileScope('https://api.deepseek.com///', FILE_KEY), 'trailing slashes are stripped');
  assert.notEqual(scope, deepSeekFileScope('https://api.deepseek.com', 'another-key'));

  const index = new DeepSeekUploadIndex(path);
  const record = { scope, attachmentId: ATTACHMENT_ID, variantId: VARIANT_ID, fileId: 'file-1', bytes: 4, createdAt: 1_000, expiresAt: 10_000 };
  assert.deepEqual(await index.commit(record, 1_000, 0), { record, accepted: true });
  assert.deepEqual((await readdir(dir)).sort(), ['deepseek-files.json', 'deepseek-files.json.write-lock.sqlite'],
    'atomic writes leave no temp files and use a single persistent lock');
  const stored = await readFile(path, 'utf8');
  assert.equal(stored.includes(FILE_KEY), false, 'the API key is hash input only');
  assert.equal(JSON.parse(stored).formatVersion, 3);
  // Re-opening the same path reads the durable mapping; a second commit keeps the winner.
  const reopened = new DeepSeekUploadIndex(path);
  assert.deepEqual(await reopened.get(scope, VARIANT_ID, 1_000, 0), record);
  const again = await reopened.commit({ ...record, fileId: 'file-2' }, 1_000, 0);
  assert.equal(again.accepted, false);
  assert.equal(again.record.fileId, 'file-1');

  // Duplicate keys, invalid records and unknown formats are discarded, never trusted.
  await writeFile(path, JSON.stringify({ formatVersion: 3, records: [record, { ...record, fileId: 'file-2' }] }));
  assert.equal(await reopened.get(scope, VARIANT_ID, 1_000, 0), undefined);
  await writeFile(path, JSON.stringify({ formatVersion: 3, records: [{ ...record, variantId: 'not-a-digest' }] }));
  assert.equal(await reopened.get(scope, VARIANT_ID, 1_000, 0), undefined);
  await writeFile(path, JSON.stringify({ formatVersion: 2, records: [record] }));
  assert.equal(await reopened.get(scope, VARIANT_ID, 1_000, 0), undefined);
});

test('one stubbed provider upload serves every later request and stays durable', async () => {
  const dir = await filesDir();
  const path = deepSeekFilesIndexPath(join(dir, 'state.json'));
  assert.equal(path, join(dir, 'deepseek-files.json'), 'the index lives beside the plugin state file');
  const calls = [];
  let uploads = 0;
  const uploadFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    uploads += 1;
    return uploadedFile('file-1', PNG_BYTES.byteLength, 1_000, 9_999);
  };
  const store = new DeepSeekFileStore({ indexPath: path, now: () => 1_000_000, fetch: uploadFetch });
  const first = await store.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY);
  assert.equal(first.uploaded, true);
  assert.equal(first.record.fileId, 'file-1');
  assert.equal(first.record.bytes, PNG_BYTES.byteLength);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEEPSEEK_CHAT_BASE_URL + '/files');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer ' + FILE_KEY);
  assert.equal(calls[0].body.get('purpose'), 'user_data');
  assert.equal(calls[0].body.get('expires_after[anchor]'), 'created_at');
  assert.equal(calls[0].body.get('expires_after[seconds]'), '3600');
  assert.equal(calls[0].body.get('file').type, 'image/png');

  const second = await store.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY);
  assert.equal(second.uploaded, false);
  assert.equal(second.record.fileId, 'file-1');
  assert.equal(uploads, 1, 'the second request reuses the cached file id');
  const reopened = new DeepSeekFileStore({ indexPath: path, now: () => 1_000_000, fetch: uploadFetch });
  assert.equal((await reopened.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY)).uploaded, false);
  assert.equal(uploads, 1, 'the durable index is reused across store instances');
});

test('a file id inside the refresh margin is re-uploaded instead of reused', async () => {
  const dir = await filesDir();
  const path = join(dir, 'deepseek-files.json');
  let clock = 1_000_000;
  let uploads = 0;
  const uploadFetch = async () => {
    uploads += 1;
    const createdAt = Math.floor(clock / 1_000);
    return uploadedFile('file-' + uploads, PNG_BYTES.byteLength, createdAt, createdAt + 120);
  };
  const store = new DeepSeekFileStore({ indexPath: path, now: () => clock, fetch: uploadFetch });
  assert.equal((await store.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY)).uploaded, true);
  clock += 30_000;
  assert.equal((await store.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY)).uploaded, false, '90s remaining beats the 60s margin');
  assert.equal(uploads, 1);
  clock += 40_000;
  const refreshed = await store.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY);
  assert.equal(refreshed.uploaded, true, '50s remaining is inside the 60s refresh margin');
  assert.equal(refreshed.record.fileId, 'file-2');
  assert.equal(uploads, 2);
  const reopened = new DeepSeekFileStore({ indexPath: path, now: () => clock, fetch: uploadFetch });
  assert.equal((await reopened.ensureUploaded(FILE_VERSION, FILE_CONNECTION, FILE_POLICY)).record.fileId, 'file-2');
});

test('image requests can travel as provider file ids with one chat request', async () => {
  const dir = await filesDir();
  const path = join(dir, 'deepseek-files.json');
  const chatRequests = [];
  let uploads = 0;
  const adapter = createDeepSeekChatAdapter({
    connection: () => resolveChatConnection({ streamIdleTimeoutMs: 50 }),
    resolveApiKey: async () => FILE_KEY,
    resolveRequestImages: async () => new Map([[ATTACHMENT_ID, FILE_VERSION]]),
    resolveFiles: () => new DeepSeekFileStore({
      indexPath: path, now: () => 1_000_000,
      fetch: async (url, init) => (init.method === 'POST' ? (uploads += 1, uploadedFile('file-42', PNG_BYTES.byteLength, 1_000, 9_999)) : new Response('{}')),
    }),
    fetch: async (url, init) => { chatRequests.push({ url, body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: ATTACHMENT_ID, mediaType: 'image/png', width: 2, height: 2 } }] }],
  }));
  assert.equal(uploads, 1);
  assert.equal(chatRequests.length, 1);
  const content = chatRequests[0].body.messages[0].content;
  assert.equal(Array.isArray(content), true);
  assert.deepEqual(content[1], { type: 'file', file_id: 'file-42' });
  assert.equal(JSON.stringify(chatRequests[0].body).includes('base64'), false);
});

test('a Files resolution failure downgrades the request to inline base64 exactly once', async () => {
  const dir = await filesDir();
  const path = join(dir, 'deepseek-files.json');
  const chatRequests = [];
  const fileCalls = [];
  const adapter = createDeepSeekChatAdapter({
    connection: () => resolveChatConnection({ streamIdleTimeoutMs: 50 }),
    resolveApiKey: async () => FILE_KEY,
    resolveRequestImages: async () => new Map([[ATTACHMENT_ID, FILE_VERSION]]),
    resolveFiles: () => new DeepSeekFileStore({
      indexPath: path, now: () => 1_000_000,
      fetch: async (url, init) => {
        fileCalls.push({ url, method: init.method });
        return new Response(JSON.stringify({ error: { message: 'upload exploded' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      },
    }),
    fetch: async (url, init) => { chatRequests.push({ url, body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: ATTACHMENT_ID, mediaType: 'image/png', width: 2, height: 2 } }] }],
  }));
  assert.equal(fileCalls.length, 1, 'the upload is attempted once');
  assert.equal(chatRequests.length, 1, 'only the downgraded body is sent');
  const content = chatRequests[0].body.messages[0].content;
  assert.equal(content[1].type, 'image_url');
  assert.equal(content[1].image_url.url, 'data:image/png;base64,' + Buffer.from(PNG_BYTES).toString('base64'));
  assert.equal(JSON.stringify(chatRequests[0].body).includes('file_id'), false);
});

test('a request version without variantId fails the file path and degrades to base64', async () => {
  const dir = await filesDir();
  const path = join(dir, 'deepseek-files.json');
  let fileCalls = 0;
  const store = new DeepSeekFileStore({
    indexPath: path, now: () => 1_000_000,
    fetch: async () => { fileCalls += 1; return uploadedFile('file-x', PNG_BYTES.byteLength, 1_000, 9_999); },
  });
  // The invariant at the unit boundary: a version without its cache identity never uploads.
  const requestFiles = new RequestFiles(store, FILE_CONNECTION, FILE_POLICY, 5_000, new AbortController().signal);
  await assert.rejects(
    requestFiles.resolve({ mediaType: 'image/png', data: PNG_BYTES, bytes: PNG_BYTES.byteLength }, { message: 1, image: 1 }),
    (error) => error instanceof FileResolutionFailure);
  assert.equal(fileCalls, 0);

  const chatRequests = [];
  const adapter = createDeepSeekChatAdapter({
    connection: () => resolveChatConnection({ streamIdleTimeoutMs: 50 }),
    resolveApiKey: async () => FILE_KEY,
    resolveRequestImages: async () => new Map([['a1', { mediaType: 'image/png', data: PNG_BYTES, bytes: PNG_BYTES.byteLength, width: 2, height: 2, attachment: { attachmentId: ATTACHMENT_ID } }]]),
    resolveFiles: () => store,
    fetch: async (url, init) => { chatRequests.push({ url, body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 2, height: 2 } }] }],
  }));
  assert.equal(fileCalls, 0, 'the upload path is never reached without a variant id');
  assert.equal(chatRequests.length, 1);
  assert.equal(chatRequests[0].body.messages[0].content[1].type, 'image_url');
});

test('the file path refuses an image above the 32 MiB request-version limit', async () => {
  const dir = await filesDir();
  let uploads = 0;
  const store = new DeepSeekFileStore({
    indexPath: join(dir, 'deepseek-files.json'), now: () => 1_000_000,
    fetch: async () => { uploads += 1; return uploadedFile('file-y', 4, 1_000, 9_999); },
  });
  await assert.rejects(
    store.ensureUploaded({ ...FILE_VERSION, bytes: 33 * 1024 * 1024 }, FILE_CONNECTION, FILE_POLICY),
    (error) => error instanceof LlmError && error.code === 'INVALID_REQUEST');
  assert.equal(uploads, 0);
});

test('the file representation reports each true occurrence location to resolveFileId', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const version = id => ({ mediaType: 'image/png', data: bytes, bytes: bytes.byteLength, variantId: 'variant-' + id });
  const options = {
    provider: 'p', model: 'deepseek-flash',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'image', attachment: { attachmentId: 'i1' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [
        { type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'i2' } }] },
        { type: 'image', attachment: { attachmentId: 'i3' } },
      ] },
    ],
  };
  const seen = [];
  const body = await serializeRequestWithImages(options, {
    representation: {
      kind: 'file',
      resolveFileId: async (resolved, block, location) => {
        seen.push({ id: block.attachment.attachmentId, variant: resolved.variantId, ...location });
        return 'file-' + block.attachment.attachmentId;
      },
    },
    requestImages: new Map([['i1', version('i1')], ['i2', version('i2')], ['i3', version('i3')]]),
    maxRequestImageBytes: 1024,
  }, {});
  // Regular blocks precede tool-result blocks of the same message, and the
  // per-message image counter continues across both.
  assert.deepEqual(seen, [
    { id: 'i1', variant: 'variant-i1', message: 1, image: 1 },
    { id: 'i3', variant: 'variant-i3', message: 3, image: 1 },
    { id: 'i2', variant: 'variant-i2', message: 3, image: 2 },
  ]);
  assert.deepEqual(body.messages[0].content[2], { type: 'file', file_id: 'file-i1' });
  assert.deepEqual(body.messages[2].content[1], { type: 'file', file_id: 'file-i3' });
  assert.deepEqual(body.messages[4].content[1], { type: 'file', file_id: 'file-i2' });
});

test('the retry policy handed to the host is complete (live TypeError regression)', () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const policy = parts.adapter.providerRetryPolicy(DEEPSEEK_CHAT_PROVIDER_ID);
  assert.equal(policy.mode, 'normal');
  assert.equal(Array.isArray(policy.retryableCodes), true);
  assert.equal(policy.retryableCodes.length > 0, true);
  assert.equal(Number.isInteger(policy.maxRetries), true);
  assert.equal(Number.isFinite(policy.initialDelayMs), true);
  assert.equal(Number.isFinite(policy.maxDelayMs), true);
  assert.equal(Number.isFinite(policy.jitterRatio), true);
  // The exact host expression (packages/llm/llm-retry/src/index.ts:215) must not throw.
  assert.equal(policy.retryableCodes.includes('SERVER'), true);
  assert.equal(policy.retryableCodes.includes('RATE_LIMIT'), true);
  // A partial caller-supplied policy is completed, never passed through as a partial shape.
  const partial = makeAdapter(() => sseResponse(['[DONE]']), { retryPolicy: { mode: 'normal', maxRetries: 3 } });
  const completed = partial.adapter.providerRetryPolicy(DEEPSEEK_CHAT_PROVIDER_ID);
  assert.equal(completed.maxRetries, 3);
  assert.equal(Array.isArray(completed.retryableCodes), true);
  assert.equal(completed.retryableCodes.length > 0, true);
  assert.equal(Number.isFinite(completed.initialDelayMs), true);
  const always = resolveRetryPolicy({ mode: 'always' });
  assert.equal(always.mode, 'always');
  assert.equal(Number.isFinite(always.jitterRatio), true);
});

test('an unlisted model id still resolves complete metadata', async () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const model = 'deepseek-nonexistent-model-x';
  const resolved = await parts.adapter.resolveModel(DEEPSEEK_CHAT_PROVIDER_ID, model);
  assert.equal(resolved.id, model);
  assert.equal(Array.isArray(resolved.inputModalities), true);
  assert.equal(resolved.inputModalities.length > 0, true);
  assert.equal(resolved.context.contextWindow > 0, true);
  assert.equal(resolved.defaultMaxTokens > 0, true);
  assert.equal(Array.isArray(resolved.reasoning.efforts), true);
  assert.equal(resolved.reasoning.efforts.length > 0, true);
  // An image turn against the unlisted id resolves metadata and prices text-only, without a host TypeError.
  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    resolveRequestImages: async () => new Map([['b1', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), bytes: 3, width: 2, height: 2 }]]),
    fetch: async (url, init) => { requests.push(JSON.parse(init.body)); return sseResponse(['[DONE]']); },
  });
  const attachment = { attachmentId: 'b1', mediaType: 'image/png', width: 2, height: 2 };
  const chunks = await collect(adapter.stream({ provider: DEEPSEEK_CHAT_PROVIDER_ID, model, messages: [{ role: 'user', content: [{ type: 'image', attachment }] }] }));
  assert.equal(requests.length, 1);
  assert.equal(chunks.at(-1).type, 'finish');
  const pricing = adapter.imageRequestPricing(DEEPSEEK_CHAT_PROVIDER_ID, model);
  assert.equal(pricing.priceImages([{ type: 'image', attachment }])[0].visualTokens, 0);
});

test('adapter failures expose the fields the host reads (agent-loop agent.ts:359-361)', async () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const attachment = { attachmentId: 'tool-img', mediaType: 'image/png', width: 4, height: 4 };
  // The live case: an image arrives inside a role:tool message and the serializer refuses it.
  const messages = [{ role: 'tool', tool_call_id: 't1', content: [{ type: 'image', attachment }] }];
  await assert.rejects(collect(parts.adapter.stream({ ...baseOptions(), messages })), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_CONTENT');
    // The host normalizes with: error instanceof LlmError ? error.failure : { code: 'UNKNOWN' }.
    assert.equal(error.failure.code, 'UNSUPPORTED_CONTENT');
    assert.equal(typeof error.failure.message, 'string');
    assert.equal(error.failure.message.length > 0, true);
    assert.equal(Object.isFrozen(error.failure), true);
    return true;
  });
  // Every other code carries the same shape (checked on the HTTP mapping path).
  const denied = makeAdapter(() => new Response('{}', { status: 429 }));
  await assert.rejects(collect(denied.adapter.stream(baseOptions())), (error) => {
    assert.equal(error.code, 'RATE_LIMIT');
    assert.equal(error.failure.code, 'RATE_LIMIT');
    return true;
  });
});

test('an injected error factory builds every failure with host class identity', async () => {
  class HostLikeLlmError extends Error {
    constructor(message, code, details = {}) {
      super(message);
      this.name = 'LlmError';
      this.code = code;
      this.failure = Object.freeze({
        message, code,
        ...details.offloadImages === undefined ? {} : { offloadImages: details.offloadImages },
        ...details.status === undefined ? {} : { status: details.status },
      });
    }
  }
  const created = [];
  const createError = (message, code, details) => {
    const error = new HostLikeLlmError(message, code, details);
    created.push(error);
    return error;
  };
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    createError,
    fetch: async () => { throw new TypeError('fetch failed'); },
  });
  await assert.rejects(collect(adapter.stream(baseOptions())), (error) => {
    assert.equal(error instanceof HostLikeLlmError, true);
    assert.equal(error.code, 'TRANSPORT');
    assert.equal(error.failure.code, 'TRANSPORT');
    return true;
  });
  // A failure carrying provider facts keeps them through the seam (budget -> IMAGE_OFFLOAD_REQUIRED).
  const offloadConnection = resolveChatConnection({ streamIdleTimeoutMs: 50, maxInlineRequestImageBytes: 2 });
  const offloadAdapter = createDeepSeekChatAdapter({
    connection: () => offloadConnection,
    resolveApiKey: async () => 'k',
    createError,
    resolveRequestImages: async () => new Map([['a1', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), bytes: 3, width: 2, height: 2 }]]),
    fetch: async () => sseResponse(['[DONE]']),
  });
  const attachment = { attachmentId: 'a1', mediaType: 'image/png', width: 2, height: 2 };
  await assert.rejects(collect(offloadAdapter.stream({ ...baseOptions(), messages: [{ role: 'user', content: [{ type: 'image', attachment }] }] })), (error) => {
    assert.equal(error instanceof HostLikeLlmError, true);
    assert.equal(error.code, IMAGE_OFFLOAD_REQUIRED_CODE);
    assert.equal(error.failure.code, IMAGE_OFFLOAD_REQUIRED_CODE);
    assert.equal(error.failure.offloadImages, 1);
    return true;
  });
  assert.equal(created.length >= 2, true);
});
/**
 * Tool-pairing wire fixtures. The host shape was decoded from a REAL DSH 0.1.7-alpha.2 session
 * transcript: the host writes tool results as top-level role:tool messages whose id is camelCase
 * toolCallId (no nested tool-result block). Reading only snake_case emitted every result as a user
 * message and the provider rejected the follow-up with "insufficient tool messages following
 * tool_calls message" (fixed in afff1d0). These tests capture the actual outgoing body so that
 * regression is pinned at the wire level, not only by "multi-step turns now complete".
 */
async function toolPairingSnapshot() {
  const url = new URL('../src/vendor/deepseek-chat/fixtures/tool-pairing.snapshot.json', import.meta.url);
  return JSON.parse(await readFile(url, 'utf8'));
}

/** Structure-only projection of one wire messages array (no volatile fields). */
function normalizeMessages(messages) {
  return messages.map(message => {
    const kinds = typeof message.content === "string"
      ? ["text"]
      : (message.content ?? []).map(part => part.type === "text" ? "text" : part.type);
    return {
      role: message.role,
      content: kinds,
      ...message.tool_call_id === undefined ? {} : { tool_call_id: message.tool_call_id },
      ...Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls.map(call => call.id) } : {},
      ...message.role === "assistant" || message.tool_calls !== undefined
        ? { reasoning: typeof message.reasoning_content === "string" && message.reasoning_content.length > 0 }
        : {},
    };
  });
}

function hostShapedConversation() {
  return [
    { role: 'user', content: [{ type: 'text', text: 'what is the weather in Shanghai?' }] },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'need the weather tool' },
      { type: 'tool-call', id: 'call_weather_1', name: 'get_weather', arguments: '{"city":"Shanghai"}' },
    ] },
    // The host shape: top-level tool message, camelCase id, own content.
    { role: 'tool', toolCallId: 'call_weather_1', content: [{ type: 'text', text: '22C and sunny' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'It is 22C and sunny.' }] },
  ];
}

test('the outgoing body pairs every tool call with a role:tool result (host camelCase id)', async () => {
  const snapshot = await toolPairingSnapshot();
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const messages = hostShapedConversation();
  await collect(parts.adapter.stream({ ...baseOptions(), system: 'sys', messages }));
  assert.equal(parts.requests.length, 1);
  const sent = parts.requests[0].body.messages;
  // Snapshot: structure only, so an unrelated field addition cannot break it.
  const normalized = normalizeMessages(sent);
  assert.deepEqual(normalized, snapshot.case1TextToolResult.messages);
  assert.deepEqual(sent.map(message => message.role), snapshot.case1TextToolResult.roles);
  // The assistant carrying tool_calls is IMMEDIATELY followed by its role:tool result.
  const assistantIndex = sent.findIndex(message => Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
  assert.equal(sent[assistantIndex + 1].role, 'tool');
  assert.equal(sent[assistantIndex + 1].tool_call_id, sent[assistantIndex].tool_calls[0].id);
  // One-to-one pairing in both directions.
  const callIds = sent.flatMap(message => (message.tool_calls ?? []).map(call => call.id));
  const resultIds = sent.filter(message => message.role === 'tool').map(message => message.tool_call_id);
  assert.deepEqual(callIds, ['call_weather_1']);
  assert.deepEqual(resultIds, ['call_weather_1']);
  assert.equal(callIds.length, new Set(callIds).size);
  assert.equal(resultIds.length, new Set(resultIds).size);
  assert.deepEqual([...callIds].sort(), [...resultIds].sort());
  // No tool result was re-emitted as a user message, and role order is otherwise unchanged.
  const userTexts = sent.filter(message => message.role === 'user').map(message => JSON.stringify(message.content)).join(' ');
  assert.equal(userTexts.includes('22C and sunny'), false);
  assert.equal(userTexts.includes('tool_execution_result'), false);
  assert.deepEqual(sent.map(message => message.role), ['system', 'user', 'assistant', 'tool', 'assistant']);
});

test('a tool message carrying an image stays a role:tool message with its image part', async () => {
  const snapshot = await toolPairingSnapshot();
  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    resolveRequestImages: async () => new Map([['tool-image-1', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), bytes: 3, width: 2, height: 2 }]]),
    fetch: async (url, init) => { requests.push(JSON.parse(init.body)); return sseResponse(['[DONE]']); },
  });
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'make a chart' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_image_1', name: 'render_chart', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call_image_1', content: [
      { type: 'text', text: 'chart rendered' },
      { type: 'image', attachment: { attachmentId: 'tool-image-1', mediaType: 'image/png', width: 2, height: 2 } },
    ] },
  ];
  await collect(adapter.stream({ ...baseOptions(), system: 'sys', messages }));
  assert.equal(requests.length, 1);
  const sent = requests[0].messages;
  assert.deepEqual(normalizeMessages(sent), snapshot.case2ImageToolResult.messages);
  const toolRow = sent.find(message => message.role === 'tool');
  assert.equal(toolRow.tool_call_id, 'call_image_1');
  assert.equal(Array.isArray(toolRow.content), true);
  const kinds = toolRow.content.map(part => part.type === 'text' ? 'text' : part.type);
  assert.deepEqual(kinds, ['text', 'text', 'image_url']);
  assert.equal(kinds.at(-1), 'image_url');
  assert.equal(toolRow.content.at(-1).image_url.url.startsWith('data:image/png;base64,'), true);
  assert.equal(toolRow.content.some(part => part.type === 'text' && part.text.includes('tool-image-1')), true);
  // No synthetic "Attached image(s) from tool result:" user turn was introduced.
  const userMessages = sent.filter(message => message.role === 'user');
  assert.equal(userMessages.length, 1);
  assert.equal(JSON.stringify(userMessages[0].content).includes('Attached image(s) from tool result:'), false);
});

test('a tool message without any call id fails before anything is sent', async () => {
  const parts = makeAdapter(() => sseResponse(['[DONE]']));
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'tool', content: [{ type: 'text', text: 'orphan result with no pairing id' }] },
  ];
  await assert.rejects(collect(parts.adapter.stream({ ...baseOptions(), messages })), (error) => {
    assert.equal(error instanceof LlmError, true);
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.equal(error.failure.code, 'INVALID_REQUEST');
    assert.equal(error.message.includes('tool call id'), true);
    assert.equal(error.message.includes('tool'), true);
    return true;
  });
  // Nothing was sent: the failure happens while the body is built.
  assert.equal(parts.requests.length, 0);
});

test('a developer tool-update message never becomes a wire message', async () => {
  // 0.1.7-rc.2 appends developer messages carrying tool-addition/tool-removal blocks when the tool
  // set changes, and strips them for a route that declares no toolUpdate (ours). If one arrives
  // anyway it must be dropped, not serialized as a user turn nor fed to the text-only assertion.
  const options = {
    provider: DEEPSEEK_CHAT_PROVIDER_ID, model: 'deepseek-flash',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'developer', content: [{ type: 'tool-addition', toolName: 'read' }] },
    ],
  };
  const textOnly = serializeRequest(options, {});
  assert.deepEqual(textOnly.messages.map(message => message.role), ['user']);

  const requests = [];
  const connection = resolveChatConnection({ streamIdleTimeoutMs: 50 });
  const adapter = createDeepSeekChatAdapter({
    connection: () => connection,
    resolveApiKey: async () => 'k',
    fetch: async (url, init) => { requests.push({ body: JSON.parse(init.body) }); return sseResponse(['[DONE]']); },
  });
  await collect(adapter.stream({
    ...options,
    messages: [...options.messages, { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
  }));
  assert.deepEqual(requests[0].body.messages.map(message => message.role), ['user', 'assistant']);
});


test('preset-authored assistant replies send empty reasoning without requiring prefill', async () => {
  const { adapter, requests } = makeAdapter(sseResponse([textChunk('done'), '[DONE]']));
  const options = baseOptions();
  options.messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'Example reply' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'empty-reasoning-call', name: 'noop', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'empty-reasoning-call', content: [{ type: 'text', text: 'ok' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'existing reasoning' }, { type: 'text', text: 'Previous reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
  ];
  await collect(adapter.stream(options));
  const messages = requests[0].body.messages;
  assert.equal(messages[0].reasoning_content, '');
  assert.equal(messages[1].reasoning_content, '');
  assert.equal(messages[3].reasoning_content, 'existing reasoning');
  assert.equal(messages[0].prefix, undefined);
  assert.equal(messages[2].reasoning_content, undefined);
  assert.equal(messages[4].reasoning_content, undefined);
});

test('Chat missing reasoning completion can be toggled and preserves existing reasoning and tool results', async () => {
  const options = baseOptions();
  options.tools = [{ name: 'noop', description: 'Fictional tool', parameters: { type: 'object', properties: {} } }];
  options.messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'Fictional earlier answer' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'fictional', name: 'noop', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'fictional', content: [{ type: 'text', text: 'Fictional result' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'Fictional reasoning' }, { type: 'reasoning', text: ' continued' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '' }, { type: 'text', text: 'Explicit empty reasoning' }] },
    { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
  ];
  const original = structuredClone(options);
  for (const enabled of [true, false]) {
    const { adapter, requests } = makeAdapter(() => sseResponse([textChunk('done'), '[DONE]']), { fillMissingReasoning: enabled });
    await collect(adapter.stream(options));
    const messages = requests[0].body.messages;
    for (const index of [0, 1]) {
      assert.equal(Object.hasOwn(messages[index], 'reasoning_content'), enabled);
      if (enabled) assert.equal(messages[index].reasoning_content, '');
    }
    assert.equal(messages[3].reasoning_content, 'Fictional reasoning continued');
    assert.equal(messages[4].reasoning_content, '');
    assert.equal(messages[2].tool_call_id, 'fictional');
    assert.equal(messages[2].reasoning_content, undefined);
    const imagePath = serializeRequestWithImages(options, {
      representation: { kind: 'base64' }, requestImages: new Map(), maxRequestImageBytes: 1024,
    }, { fillMissingReasoning: enabled });
    assert.deepEqual(imagePath.messages.filter(message => message.role === 'assistant'),
      messages.filter(message => message.role === 'assistant'));
  }
  assert.deepEqual(options, original);
});
