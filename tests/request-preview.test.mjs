import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestSnapshots, traceRequest, messageOrigins, previewMessages } from '../lib/request-preview.mjs';
import { installDeepSeekBetaBridge } from '../lib/deepseek-beta.mjs';
import { withRequestOptions } from '../lib/request-options.mjs';

test('preview maps repeated content once per occurrence, separately by role', () => {
  const content = [{ type: 'text', text: 'same' }];
  const origins = messageOrigins([
    { role: 'assistant', content, source: { kind: 'plugin' } },
    { role: 'user', content },
    { role: 'assistant', content },
  ]);
  const messages = ['assistant', 'assistant', 'user', 'assistant'].map(role => ({ role, content: 'same' }));
  messages.splice(1, 0, { role: 'assistant', content: 'different' });
  assert.deepEqual(previewMessages({ messages }, origins).map(row => row.previewHistory), [false, false, true, true, false]);
});

test('Raw captures bytes after Beta/DSML transformation and before failed response', async () => {
  const original = globalThis.fetch;
  const store = new RequestSnapshots(), sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url, body: init.body }); return new Response('failure', { status: 400 }); };
  const bridge = installDeepSeekBetaBridge({ effect() {} });
  const release = bridge.activate('s', '<think>', { mode: 'chat-completions', toolCalls: true });
  try {
    const body = { model: 'deepseek-reasoner', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '<think>' }], tools: [{ type: 'function', function: { name: 'search', description: 'search', parameters: { type: 'object' } } }] };
    const events = [];
    const unsubscribe = store.subscribe('s', id => events.push(id), () => {});
    const source = async function* () {
      const response = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', headers: { 'x-deepseek-harness-session-id': 's' }, body: JSON.stringify(body) });
      assert.equal(store.read('s').status, 'HTTP 400');
      assert.equal(response.status, 400); yield 'finish';
    };
    for await (const _ of traceRequest(store, 's', { messages: [] }, source())) {}
    const snapshot = store.read('s');
    assert.equal(snapshot.raw, sent[0].body); assert.equal(snapshot.source, 'wire');
    assert.equal(JSON.parse(snapshot.raw).messages.at(-1).prefix, true);
    assert.equal(JSON.parse(snapshot.raw).tools, undefined);
    assert.match(snapshot.raw, /search/); assert.ok(events.length >= 2);
    unsubscribe();
  } finally { release(); bridge.dispose(); store.close(); globalThis.fetch = original; }
});

test('concurrent sessions, retry attempts and Messages wire stay isolated', async () => {
  const original = globalThis.fetch;
  const store = new RequestSnapshots();
  globalThis.fetch = async () => { await new Promise(r => setTimeout(r, 3)); return new Response('{}'); };
  const bridge = installDeepSeekBetaBridge({ effect() {} });
  try {
    const send = async sessionId => {
      const source = async function* () {
        for (let attempt = 0; attempt < 2; attempt++) {
          const raw = '{"model":"ds","system":"' + sessionId + '","messages":[{"role":"user","content":[{"type":"text","text":"same"}]}],"max_tokens":1e3}';
          await fetch('https://api.deepseek.com/anthropic/v1/messages', { method: 'POST', headers: { 'x-deepseek-harness-session-id': sessionId }, body: raw });
          yield attempt;
        }
      };
      for await (const _ of traceRequest(store, sessionId, { messages: [] }, source())) {}
    };
    await Promise.all(['a', 'b'].map(send));
    for (const id of ['a', 'b']) {
      const row = store.read(id);
      assert.equal(row.protocol, 'messages'); assert.equal(row.attempt, 2); assert.equal(row.choices.length, 2);
      assert.equal(JSON.parse(row.raw).system, id); assert.match(row.raw, /1e3/);
      assert.equal(store.read(id, store.read(id === 'a' ? 'b' : 'a').id), null);
    }
  } finally { bridge.dispose(); store.close(); globalThis.fetch = original; }
});

test('snapshot caps expire old bodies without pretending a summary is the full request', async () => {
  const store = new RequestSnapshots(1000, 2);
  try {
    for (let i = 0; i < 3; i++) { for await (const _ of traceRequest(store, 's', { messages: [{ role: 'user', content: [{ type: 'text', text: String(i) }] }] }, (async function* () {})())) {} }
    assert.equal(store.read('s').choices.length, 2);
    for await (const _ of traceRequest(store, 'large', { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(2000) }] }] }, (async function* () {})())) {}
    assert.equal(store.read('large').raw, undefined); assert.match(store.read('large').unavailable, /上限/);
    assert.equal(store.read('large').source, 'adapter-input');
  } finally { store.close(); }
});

test('prepareFetch combines prefix rewrite, safety_check, content-length stripping, and partial refusal control', async () => {
  const original = globalThis.fetch;
  const store = new RequestSnapshots();
  const forwarded = [];
  const sse = [
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] }),
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }),
    'data: [DONE]',
    '',
  ].join('\n\n');
  globalThis.fetch = async (url, init) => {
    forwarded.push({ url, headers: new Headers(init.headers), body: init.body });
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const bridge = installDeepSeekBetaBridge({ effect() {} });
  const release = bridge.activate('s', '<think>', { mode: 'chat-completions', stream: true });
  try {
    for (const level of ['low', 'high']) {
      let responseText = '';
      const stream = withRequestOptions(undefined, level, async function* () {
        const res = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          headers: { 'x-deepseek-harness-session-id': 's', 'content-length': '999' },
          body: JSON.stringify({ model: 'deepseek-reasoner', stream: true, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '<think>' }] }),
        });
        responseText = await res.text();
        yield 'done';
      }, { sessionId: 's', registry: release.registry });
      for await (const _ of traceRequest(store, 's', { messages: [] }, stream)) {}
      const sent = forwarded.at(-1);
      assert.equal(sent.headers.has('content-length'), false);
      const wire = JSON.parse(sent.body);
      assert.deepEqual(wire.safety_check, { level });
      assert.equal(wire.messages.at(-1).prefix, true);
      assert.equal(store.read('s').raw, sent.body);
      if (level === 'low') assert.match(responseText, /回复因内容安全审核中止/);
      else assert.doesNotMatch(responseText, /回复因内容安全审核中止/);
    }
  } finally { release(); bridge.dispose(); store.close(); globalThis.fetch = original; }
});
