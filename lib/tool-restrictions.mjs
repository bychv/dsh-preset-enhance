import { readToolDefinitions } from './modes.mjs';
import { planToolRestriction } from './tool-presets.mjs';
/** Install a reversible service-method bridge, preserving Cordis caller tracing. */
function bridgePreparation(service, name, contextFor, before, after) {
    // Reading service[name] binds it to the plugin's Cordis context. Read the raw
    // descriptor instead so calls from agent scopes retain their original `this`.
    let owner = service;
    while (owner && !Object.getOwnPropertyDescriptor(owner, name))
        owner = Object.getPrototypeOf(owner);
    const original = owner && Object.getOwnPropertyDescriptor(owner, name)?.value;
    if (typeof original !== 'function')
        return () => { };
    const own = Object.getOwnPropertyDescriptor(service, name);
    let active = true;
    const wrapped = async function (...args) {
        const context = contextFor(args);
        if (active)
            await before(context);
        const result = await original.apply(this, args);
        if (active)
            after?.(result, context);
        return result;
    };
    Object.defineProperty(service, name, { configurable: true, writable: true, value: wrapped });
    return () => {
        active = false;
        if (Object.getOwnPropertyDescriptor(service, name)?.value !== wrapped)
            return;
        if (own)
            Object.defineProperty(service, name, own);
        else
            Reflect.deleteProperty(service, name);
    };
}
/** Apply policy before the host locks the tools of a model step. */
export function installToolRestrictions(ctx, snapshot, modeOf, prepareTools, acceptedAssembly) {
    const systemPrompt = typeof ctx.get === 'function'
        ? ctx.get('systemPrompt') : ctx.systemPrompt;
    if (!systemPrompt || !ctx.tools?.get)
        return;
    const releases = new Map();
    const pending = new WeakMap();
    const tracked = new WeakSet();
    const retired = new WeakSet();
    let closed = false;
    const bridges = new Map();
    ctx.effect(() => () => {
        closed = true;
        for (const release of bridges.values())
            release();
        bridges.clear();
        for (const release of releases.values())
            release();
        releases.clear();
    });
    async function refresh(agent) {
        const tools = agent.ctx?.tools;
        if (closed || retired.has(agent) || !agent.session || !tools?.restrict || (!tools.schemas && !tools.getAll))
            return;
        if (!tracked.has(agent) && agent.ctx?.effect) {
            tracked.add(agent);
            agent.ctx.effect(() => () => { retired.add(agent); releases.get(agent)?.(); releases.delete(agent); });
        }
        releases.get(agent)?.();
        releases.delete(agent);
        await prepareTools?.(agent);
        if (closed || retired.has(agent))
            return;
        const modeId = modeOf(agent.session);
        if (tools.getAll && !tools.schemas) {
            // The composable registry applies deny only to inherited definitions.
            // Read the actual agent scope, which may retain an older mode revision.
            const plan = planToolRestriction(snapshot(), agent.session.id, modeId, readToolDefinitions(tools, agent));
            if (plan)
                releases.set(agent, tools.restrict(plan));
            return;
        }
        const lease = await ctx.agentPresets?.acquireScope?.(modeId || undefined);
        try {
            const standing = lease?.key ?? await ctx.agentPresets?.standingKeyFor?.(modeId);
            if (closed || retired.has(agent))
                return;
            const catalog = readToolDefinitions(tools, agent);
            // Mode-owned tools are inherited too; root-only lookup misses these.
            // Agent-local overrides cannot be restricted and remain execution-guarded.
            const restrictable = catalog.filter(tool => {
                const inherited = ctx.tools?.get?.(tool.name, standing);
                return inherited !== undefined && tools.get?.(tool.name, agent) === inherited;
            }).map(tool => tool.name);
            const plan = planToolRestriction(snapshot(), agent.session.id, modeId, catalog, { restrictable });
            if (plan)
                releases.set(agent, tools.restrict(plan));
        }
        finally {
            await lease?.[Symbol.asyncDispose]();
        }
    }
    function prepare(context) {
        const agent = context.agent;
        if (!agent)
            return Promise.resolve();
        const work = (pending.get(agent) ?? Promise.resolve()).catch(() => { }).then(() => refresh(agent));
        pending.set(agent, work);
        return work;
    }
    if (ctx.tools.getAll && !ctx.tools.schemas) {
        // 0.2.3-alpha.3 captures ToolStep inside preStep, before any async request hook.
        const attach = (agent) => {
            if (closed || !agent?.session || bridges.has(agent))
                return;
            bridges.set(agent, bridgePreparation(agent, 'preStep', () => ({ agent }), prepare));
        };
        ctx.on('agent/created', ({ agent }) => attach(agent));
        ctx.on('agent/disposed', ({ agent }) => { bridges.get(agent)?.(); bridges.delete(agent); });
        for (const agent of ctx.agents?.list?.() ?? [])
            attach(agent);
    }
    else {
        ctx.effect(() => bridgePreparation(ctx.tools, 'resolve', ([context]) => context ?? {}, prepare));
    }
    ctx.effect(() => bridgePreparation(systemPrompt, 'assemble', ([context]) => context ?? {}, context => context.toolSet === undefined && context.toolStep === undefined ? prepare(context) : Promise.resolve(), acceptedAssembly));
}
