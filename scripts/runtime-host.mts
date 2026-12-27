import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Use the selected DSH installation, including its own copy of Cordis. */
export async function loadRuntimeHost(root: string) {
  const entry = (name: string) => join(root, '@deepseek-ai', name, 'lib/index.js');
  const load = (name: string) => import(pathToFileURL(entry(name)).href);
  const { Context } = await load('cordis');
  const llm = await load('dsh-llm');
  const nativeTools = ['dsh-tool-registry-native', 'dsh-tool-executor-native']
    .find(name => existsSync(entry(name)));
  const modules = [
    llm,
    ...(existsSync(entry('dsh-session-store'))
      ? [await load('dsh-session-store'), await load('dsh-session-data-persisted')]
      : [await load('dsh-session')]),
    await load('dsh-session-projection'),
    await load('dsh-system-prompt'),
    await load('dsh-tools'),
    ...(nativeTools ? [await load(nativeTools)] : []),
    await load('dsh-agent'),
    await load('dsh-agent-loop'),
  ];
  return { Context, llm, plugins: modules.map(module => module.default ?? module) };
}

/** Start a sandbox session on the current registry, with a fallback for older DSH installations. */
export async function createRuntimeAgent(ctx: any, sessionId: string, agentOptions: object, meta: object) {
  if (typeof ctx.agents?.create === 'function') {
    return (await ctx.agents.create({ sessionId, agentOptions, meta })).agent;
  }
  return ctx.agentLoop.create(sessionId, agentOptions, meta);
}
