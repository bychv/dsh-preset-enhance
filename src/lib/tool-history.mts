import type { StreamChunk } from '../vendor/deepseek-chat/host-types.mjs';

/** Preserve an explicit empty reasoning block before the host persists a tool reply. */
export async function* retainToolCallReasoning(source: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0;
  let hasReasoning = false;
  let hasToolCall = false;
  for await (const chunk of source) {
    if ('index' in chunk) nextIndex = Math.max(nextIndex, chunk.index + 1);
    hasReasoning ||= chunk.type === 'reasoning-delta' ||
      (chunk.type === 'block-start' && chunk.blockType === 'reasoning') ||
      (chunk.type === 'block-end' && chunk.block.type === 'reasoning');
    hasToolCall ||= chunk.type === 'block-end' && chunk.block.type === 'tool-call';
    if (chunk.type === 'finish' && hasToolCall && !hasReasoning &&
        (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls')) {
      yield { type: 'block-start', index: nextIndex, blockType: 'reasoning' };
      yield { type: 'block-end', index: nextIndex, block: { type: 'reasoning', text: '' } };
      hasReasoning = true;
      // Native replay metadata indexes the original blocks. After adding a block, the
      // durable content is authoritative; stale metadata must not shift signatures.
      const { replayState: _replay, ...finish } = chunk;
      yield finish;
    } else yield chunk;
  }
}
