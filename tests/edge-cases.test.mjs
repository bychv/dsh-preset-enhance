import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePreset, validatePreset } from '../lib/preset.mjs';
import { serializeMessages } from '../vendor/deepseek-chat/serialize.mjs';

const NL = String.fromCharCode(10);
const order = ids => [{ character_id: 100001, order: ids.map(identifier => ({ identifier, enabled: true })) }];
const presetOf = (prompts, extra = {}) => ({ prompts, prompt_order: order(prompts.map(prompt => prompt.identifier)), ...extra });
const chatOnly = extra => ({ prompts: [{ identifier: 'h', marker: true, role: 'user' }], prompt_order: order(['h']), ...extra });
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] });
const wireOf = messages => serializeMessages(messages.map(m => ({ role: m.role, content: m.content, toolCallId: m.toolCallId })));
const callsOf = wire => wire.filter(m => Array.isArray(m.tool_calls)).flatMap(m => m.tool_calls.map(call => call.id));
const resultsOf = wire => wire.filter(m => m.role === 'tool').map(m => m.tool_call_id);

/* ------------------------------------------------------ user prefix edges */

test('a blank user prefix leaves the history byte-identical', () => {
  const history = [user('u1', 'OLD'), user('u2', 'NEW')];
  const snapshot = JSON.stringify(history);
  // Absent, empty, spaces, blank lines, tabs and a full-width space are all "no prefix".
  for (const value of [undefined, '', '   ', NL + NL, String.fromCharCode(9) + '　']) {
    const preset = chatOnly({});
    if (value !== undefined) preset.dsh_user_prefix = value;
    validatePreset(preset);
    assert.equal(JSON.stringify(compilePreset(preset, history).messages), snapshot, 'value ' + JSON.stringify(value) + ' must not inject');
  }
});

test('the user prefix merges into the newest message without mutating the input', () => {
  const history = [
    user('u1', 'OLD'),
    { id: 'u2', role: 'user', content: [{ type: 'text', text: 'FIRST' }, { type: 'text', text: 'SECOND' }] },
  ];
  const snapshot = JSON.stringify(history);
  const preset = chatOnly({ dsh_user_prefix: 'PRE' });
  const out = compilePreset(preset, history).messages.filter(m => m.role === 'user');
  // Only the first text block carries the prefix; the rest of the message survives untouched.
  assert.deepEqual(out.at(-1).content.map(block => block.text), ['PRE' + NL + NL + 'FIRST', 'SECOND']);
  assert.deepEqual(out[0].content.map(block => block.text), ['OLD'], 'older turns stay untouched');
  assert.equal(JSON.stringify(history), snapshot, 'the caller history is not written through');
  // Compiling twice from the same history is stable: nothing accumulated between calls.
  assert.deepEqual(compilePreset(preset, history).messages, compilePreset(preset, history).messages);
});

test('the user prefix survives an image-only turn, macros and disabled chatHistory', () => {
  const imageTurn = [{ id: 'i', role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + 'b'.repeat(64) } }] }];
  const withImage = compilePreset(chatOnly({ dsh_user_prefix: 'PRE' }), imageTurn).messages.find(m => m.role === 'user');
  assert.deepEqual(withImage.content.map(block => block.type), ['text', 'image'], 'the image block is preserved after the prefix');
  assert.equal(withImage.content[0].text, 'PRE');

  const macro = compilePreset(chatOnly({ dsh_user_prefix: 'hi {{user}}' }), [user('u', 'X')], { values: { user: 'ALICE' } });
  assert.equal(macro.messages.find(m => m.role === 'user').content[0].text, 'hi ALICE' + NL + NL + 'X', 'macros render');

  // The order table not naming chatHistory still leaves the real history in the request.
  const disabled = { prompts: [{ identifier: 'h', marker: true, role: 'user' }], prompt_order: order([]), dsh_user_prefix: 'PRE' };
  assert.equal(compilePreset(disabled, [user('u', 'X')]).messages.find(m => m.role === 'user').content[0].text, 'PRE' + NL + NL + 'X');

  // No user turn at all: nothing to merge into, and nothing is invented.
  const none = compilePreset(chatOnly({ dsh_user_prefix: 'PRE' }), [{ id: 's', role: 'system', content: [{ type: 'text', text: 'S' }] }]);
  assert.deepEqual(none.messages.map(m => m.role), ['system']);
});

/* ------------------------------------------------------- tool role edges */

test('a call with no result text still answers, so no tool_call is left dangling', () => {
  // A tool_call without a matching tool message makes the provider reject the whole request.
  const cases = [
    { label: 'no body', prompt: { tool_calls: [{ name: 'x' }], tool_call_id: 'self', content: '' } },
    { label: 'empty item', prompt: { tool_calls: [{ name: 'x' }], tool_results: [''], tool_call_id: 'self' } },
    { label: 'blank item', prompt: { tool_calls: [{ name: 'x' }], tool_results: ['   '], tool_call_id: 'self' } },
    { label: 'half filled', prompt: { tool_calls: [{ name: 'a' }, { name: 'b' }], tool_results: ['r1', ''], tool_call_id: 'self' } },
  ];
  for (const item of cases) {
    const preset = presetOf([{ identifier: 't', role: 'tool', ...item.prompt }]);
    validatePreset(preset);
    const wire = wireOf(compilePreset(preset, [user('u', 'U')]).messages);
    const calls = callsOf(wire);
    const results = resultsOf(wire);
    assert.equal(calls.length, results.length, item.label + ': every call must be answered');
    assert.deepEqual(new Set(calls), new Set(results), item.label + ': ids must pair');
    for (const message of wire.filter(m => m.role === 'tool')) {
      assert.ok(String(message.content).trim(), item.label + ': the fallback body is never empty');
    }
  }
});

test('per-call results keep their order and the calling turn keeps its shape', () => {
  const preset = presetOf([{
    identifier: 'm', role: 'tool', content: 'fallback',
    reasoning: 'R', call_text: 'SAY',
    tool_calls: [{ name: 'a', arguments: { k: 1 } }, { name: 'b', arguments: '{"k":2}' }],
    tool_results: ['A', 'B'], tool_call_id: 'self',
  }]);
  const messages = compilePreset(preset, [user('u', 'U')]).messages;
  const call = messages.find(m => m.content.some(block => block.type === 'tool-call'));
  assert.deepEqual(call.content.map(block => block.type), ['reasoning', 'text', 'tool-call', 'tool-call']);
  const results = messages.filter(m => m.role === 'tool');
  assert.deepEqual(results.map(m => m.content[0].text), ['A', 'B']);
  assert.deepEqual(results.map(m => m.toolCallId), call.content.filter(b => b.type === 'tool-call').map(b => b.id));
  // Object arguments are serialized, string arguments are passed through as JSON text.
  const wire = wireOf(messages);
  const calls = wire.find(m => m.tool_calls).tool_calls;
  assert.deepEqual(calls.map(c => c.function.arguments), ['{"k":1}', '{"k":2}']);
});

test('tool shapes that cannot pair are refused', () => {
  // A literal id with no calls of its own would emit a result nobody asked for.
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', content: 'r', tool_call_id: 'foreign' }])), /只能是 self/);
  // Two calls sharing one id cannot be told apart.
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', content: 'r',
    tool_calls: [{ name: 'a', id: 'X' }, { name: 'b', id: 'X' }], tool_call_id: 'self' }])), /重复 id/);
  // Results must line up with the calls one to one.
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', tool_calls: [{ name: 'a' }, { name: 'b' }], tool_results: ['only'] }])), /一一对应/);
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', tool_calls: [{ name: 'a' }], tool_results: [1] }])), /文本数组/);
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', tool_call_id: 'self' }])), /需要 tool_calls/);
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', marker: true, tool_calls: [{ name: 'a' }] }])), /不能是标记条目/);
});

test('an assistant entry that only thinks is dropped instead of sending an empty turn', () => {
  const preset = presetOf([{ identifier: 'a', role: 'assistant', reasoning: 'only thinking' }]);
  assert.deepEqual(compilePreset(preset, [user('u', 'U')]).messages.map(m => m.role), ['user']);
  // With text it is sent, thinking first.
  const withText = presetOf([{ identifier: 'a', role: 'assistant', reasoning: 'th', content: 'say' }]);
  const message = compilePreset(withText, [user('u', 'U')]).messages.find(m => m.role === 'assistant');
  assert.deepEqual(message.content.map(block => block.type), ['reasoning', 'text']);
});

test('every accepted tool preset serializes without a dangling call', () => {
  // Regression net for the invariant above: whatever the editor saves, the wire stays pairable.
  const presets = [
    presetOf([{ identifier: 'a', role: 'tool', tool_calls: [{ name: 'x' }], tool_call_id: 'self' }]),
    presetOf([{ identifier: 'b', role: 'tool', tool_calls: [{ name: 'x' }, { name: 'y' }], tool_results: ['1', '2'], tool_call_id: 'self' }]),
    presetOf([{ identifier: 'c', role: 'tool', reasoning: 'r', call_text: 't', content: 'body', tool_calls: [{ name: 'x' }], tool_call_id: 'self' }]),
  ];
  for (const preset of presets) {
    validatePreset(preset);
    const wire = wireOf(compilePreset(preset, [user('u', 'U')]).messages);
    assert.deepEqual(new Set(callsOf(wire)), new Set(resultsOf(wire)));
    assert.equal(JSON.stringify(wire).includes('undefined'), false);
  }
});
test('fabricated calls coexist with a real tool exchange already in history', () => {
  const history = [
    user('u1', 'REAL Q'),
    { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'real-call-1', name: 'get_weather', arguments: '{}' }] },
    { id: 't1', role: 'tool', toolCallId: 'real-call-1', content: [{ type: 'text', text: 'REAL RESULT' }] },
    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'REAL ANSWER' }] },
    user('u2', 'FOLLOW UP'),
  ];
  const preset = {
    dsh_user_prefix: 'PRE',
    prompts: [
      { identifier: 'fake', role: 'tool', reasoning: 'R', content: 'FAKE RESULT',
        tool_calls: [{ name: 'job_list', arguments: '{}' }], tool_call_id: 'self' },
      { identifier: 'h', marker: true, role: 'user' },
    ],
    prompt_order: order(['fake', 'h']),
  };
  validatePreset(preset);
  const wire = wireOf(compilePreset(preset, history).messages);
  const calls = callsOf(wire);
  const results = resultsOf(wire);
  assert.equal(calls.length, 2);
  assert.deepEqual(new Set(calls), new Set(results), 'both the fabricated and the real call are answered');
  assert.ok(results.includes('real-call-1'), 'the real exchange is preserved verbatim');
  assert.deepEqual(wire.filter(m => m.role === 'tool').map(m => String(m.content)), ['FAKE RESULT', 'REAL RESULT']);
  // The prefix still lands on the newest user turn.
  assert.equal(wire.filter(m => m.role === 'user').at(-1).content, 'PRE' + NL + NL + 'FOLLOW UP');
  // Every tool_calls message is followed immediately by its own results, in order.
  for (let i = 0; i < wire.length; i += 1) {
    const message = wire[i];
    if (!Array.isArray(message.tool_calls)) continue;
    message.tool_calls.forEach((call, offset) => {
      const next = wire[i + 1 + offset];
      assert.equal(next?.role, 'tool');
      assert.equal(next?.tool_call_id, call.id);
    });
  }
});

test('two fabricated exchanges in one preset keep distinct ids and adjacent results', () => {
  const preset = presetOf([
    { identifier: 'one', role: 'tool', content: 'R1', tool_calls: [{ name: 'a' }], tool_call_id: 'self' },
    { identifier: 'two', role: 'tool', content: 'R2', tool_calls: [{ name: 'b' }], tool_call_id: 'self' },
  ]);
  validatePreset(preset);
  const wire = wireOf(compilePreset(preset, [user('u', 'U')]).messages);
  const calls = callsOf(wire);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls).size, 2, 'ids do not collide across entries');
  assert.deepEqual(callsOf(wire), resultsOf(wire), 'order matches: each call answered right after');
});
/* ------------------------------------- pairing review (2026-12-19 note) */

test('a multi-call entry cannot name a single tool_call_id', () => {
  // One explicit id cannot cover several calls; the compiler must answer every call in order.
  assert.throws(() => validatePreset(presetOf([{ identifier: 't', role: 'tool', content: 'r',
    tool_calls: [{ name: 'a', id: 'a1' }, { name: 'b', id: 'b1' }], tool_call_id: 'a1' }])), /只能留空或写 self/);
  // A single call may still pin its own id and keeps working.
  const single = presetOf([{ identifier: 't', role: 'tool', content: 'r',
    tool_calls: [{ name: 'a', id: 'only' }], tool_call_id: 'only' }]);
  validatePreset(single);
  const wire = wireOf(compilePreset(single, [user('u', 'U')]).messages);
  assert.deepEqual(callsOf(wire), ['only']);
  assert.deepEqual(resultsOf(wire), ['only']);
});

test('a blank per-call result falls back to the shared body before the placeholder', () => {
  const cases = [
    { results: ['A', ''], expected: ['A', 'FALLBACK'] },
    { results: ['A', '   '], expected: ['A', 'FALLBACK'] },
    { results: undefined, expected: ['FALLBACK', 'FALLBACK'] },
  ];
  for (const item of cases) {
    const preset = presetOf([{ identifier: 't', role: 'tool', content: 'FALLBACK',
      tool_calls: [{ name: 'a' }, { name: 'b' }], ...(item.results === undefined ? {} : { tool_results: item.results }),
      tool_call_id: 'self' }]);
    validatePreset(preset);
    const wire = wireOf(compilePreset(preset, [user('u', 'U')]).messages);
    assert.deepEqual(wire.filter(m => m.role === 'tool').map(m => m.content), item.expected);
  }
  // With nothing to fall back to, the placeholder keeps the pairing intact.
  const bare = presetOf([{ identifier: 't', role: 'tool', tool_calls: [{ name: 'a' }], tool_results: [''], tool_call_id: 'self' }]);
  const wireBare = wireOf(compilePreset(bare, [user('u', 'U')]).messages);
  assert.deepEqual(wireBare.filter(m => m.role === 'tool').map(m => m.content), ['(no output)']);
});

test('a trailing assistant entry with reasoning still counts as the prefill', () => {
  // The reasoning block used to make the tail "not text only", which silently disabled prefill.
  const mk = prompt => ({ prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' }, prompt], prompt_order: order(['chatHistory', prompt.identifier]) });
  const withThinking = mk({ identifier: 'tail', role: 'assistant', reasoning: 'think', content: 'continue' });
  validatePreset(withThinking);
  assert.equal(compilePreset(withThinking, [user('u', 'Q')]).assistantPrefix.active, true, 'auto detection keeps the prefix');
  assert.equal(compilePreset(withThinking, [user('u', 'Q')], { forcePrefill: true }).assistantPrefix.active, true, 'the forced path agrees');
  const tail = compilePreset(withThinking, [user('u', 'Q')]).messages.at(-1);
  assert.deepEqual(tail.content.map(block => block.type), ['reasoning', 'text']);
  // Thinking without visible text, or a tool call, is a different turn and never a prefix.
  assert.equal(compilePreset(mk({ identifier: 't', role: 'assistant', reasoning: 'x' }), [user('u', 'Q')]).assistantPrefix.active, false);
  assert.equal(compilePreset(mk({ identifier: 't', role: 'tool', reasoning: 'x', content: 'r',
    tool_calls: [{ name: 'a' }], tool_call_id: 'self' }), [user('u', 'Q')]).assistantPrefix.active, false);
});

test('the user prefix and lastusermessage skip host context after text and image-only turns', () => {
  const preset = { prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' },
    { identifier: 'p', role: 'system', content: 'last=[{{lastusermessage}}]' }],
    prompt_order: order(['chatHistory', 'p']), dsh_user_prefix: 'PRE' };
  const contexts = ['skill-catalog', 'time-context', 'runtime-context'].map(kind =>
    ({ ...user(kind, 'Injected ' + kind), source: { kind } }));
  const normal = compilePreset(preset, [user('u', 'ORIGINAL'), ...contexts]);
  const seen = normal.messages.find(m => m.role === 'system' && String(m.content?.[0]?.text ?? '').includes('last='));
  assert.equal(String(seen.content[0].text), 'last=[ORIGINAL]', 'the macro sees the real user text');
  assert.equal(normal.messages.find(m => m.id === 'u').content[0].text, 'PRE' + NL + NL + 'ORIGINAL', 'the outbound copy carries it');
  // An image-only turn has no text to pollute: the macro stays empty, the prefix is added as text.
  const imageTurn = [{ id: 'i', role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64) } }] }];
  const imageHistory = [user('previous', 'OLD'), ...imageTurn, ...contexts];
  const imageOut = compilePreset(preset, imageHistory);
  for (const context of contexts) {
    assert.equal(imageOut.messages.find(m => m.id === context.id), context);
  }
  const imageSeen = imageOut.messages.find(m => m.role === 'system' && String(m.content?.[0]?.text ?? '').includes('last='));
  assert.equal(String(imageSeen.content[0].text), 'last=[]');
  assert.deepEqual(imageOut.messages.find(m => m.id === 'i').content.map(b => b.type), ['text', 'image']);
  const empty = compilePreset({ ...preset, dsh_user_prefix: '{{lastusermessage}}' }, imageHistory);
  assert.equal(empty.messages.find(m => m.id === 'i'), imageTurn[0], 'an empty expansion preserves the image-only row');
});

test('the prefix renders the same builtin macros the preset uses', () => {
  const preset = { prompts: [{ identifier: 'chatHistory', marker: true, role: 'user' }],
    prompt_order: order(['chatHistory']), dsh_user_prefix: '{{user}}/{{lastusermessage}}' };
  const out = compilePreset(preset, [user('u', 'ORIGINAL')]);
  assert.equal(out.messages.filter(m => m.role === 'user').at(-1).content[0].text, 'User/ORIGINAL' + NL + NL + 'ORIGINAL');
  // A prefix that renders empty adds nothing at all.
  const empty = compilePreset({ ...preset, dsh_user_prefix: '' }, [user('u', 'ORIGINAL')]);
  assert.equal(empty.messages.filter(m => m.role === 'user').at(-1).content[0].text, 'ORIGINAL');
});