import { PRESET_DISPLAY_SERVICE, PRESET_DISPLAY_EVENT } from '../display-api.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { buildChatDepths, readRegexScripts } from './prompt-regex.mjs';
/** Authenticated browser configuration; intentionally excludes preset text and history. */
export function installDisplayConfig(ctx, store, available, bindingOf) {
    const instance = randomUUID();
    const capability = () => {
        const service = ctx.get?.(PRESET_DISPLAY_SERVICE);
        return { apiVersion: 1, available: available() && service?.apiVersion === 1 && service.ready === true,
            instance: service?.instance ?? null };
    };
    const statusListeners = new Set();
    const notifyStatus = () => { for (const notify of statusListeners)
        notify(); };
    ctx.on(PRESET_DISPLAY_EVENT, notifyStatus);
    // Cordis exposes provided services only after their fiber activates. The
    // optional dependency scope supplies the committed activation notification.
    ctx.inject?.([PRESET_DISPLAY_SERVICE], scoped => {
        notifyStatus();
        scoped.effect(() => () => notifyStatus(), 'preset-enhance: display capability scope');
    });
    const closers = new Set();
    const sessionListeners = new Map();
    const snapshot = (state, sessionId) => {
        const session = ctx.sessions.get(sessionId);
        if (!session)
            throw new Error('会话不存在');
        const binding = bindingOf(state, sessionId);
        const record = state.presets.find(p => p.id === binding?.presetId);
        const namespace = record?.preset.extensions?.['dsh-preset-enhance'];
        const cached = state.sessions[sessionId];
        const value = { apiVersion: 1, instance, sessionId, presetId: record?.id ?? null,
            enabled: capability().available && namespace?.displayRegex?.enabled === true,
            configuredEnabled: namespace?.displayRegex?.enabled === true, available: capability().available,
            scripts: record ? readRegexScripts(record.preset) : [],
            local: cached?.presetId === record?.id ? cached?.result.local ?? {} : {}, global: state.global,
            values: { user: 'User', char: 'Assistant', ...binding?.values },
            depths: Object.fromEntries(buildChatDepths(session.deriveMessages?.() ?? [])),
        };
        return { ...value, revision: createHash('sha256').update(JSON.stringify(value)).digest('hex') };
    };
    const json = (res, code, data) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
    for (const streaming of [false, true])
        ctx.effect(() => ctx.webServer.register({
            kind: 'exact', path: '/preset-enhance/api/display' + (streaming ? '-events' : ''),
            handler: async (req, res) => {
                if (req.method !== 'GET')
                    return json(res, 405, { error: 'Method not allowed' });
                if (!available())
                    return json(res, 503, { error: '预设服务不可用' });
                const sessionId = new URL(String(req.url ?? ''), 'http://preset.local').searchParams.get('sessionId') ?? '';
                if (!sessionId || !ctx.sessions.get(sessionId))
                    return json(res, 400, { error: '需要有效会话' });
                if (!streaming || !res.write) {
                    try {
                        return json(res, 200, snapshot(await store.snapshot(), sessionId));
                    }
                    catch {
                        return json(res, 503, { error: '显示配置不可用' });
                    }
                }
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
                let closed = false, last = '', seen = -1;
                const send = (state) => {
                    if (closed || !available() || state.revision < seen)
                        return;
                    seen = state.revision;
                    try {
                        const value = snapshot(state, sessionId);
                        if (value.revision !== last) {
                            last = value.revision;
                            res.write('data: ' + JSON.stringify(value) + '\n\n');
                        }
                    }
                    catch {
                        close();
                    }
                };
                const notify = () => { void store.snapshot().then(send).catch(close); };
                statusListeners.add(notify);
                const unsubscribe = store.observe(send);
                let listeners = sessionListeners.get(sessionId);
                if (!listeners)
                    sessionListeners.set(sessionId, listeners = new Set());
                listeners.add(send);
                const timer = setInterval(() => { if (!available())
                    close();
                else
                    res.write(': keepalive\n\n'); }, 15000);
                const close = () => {
                    if (closed)
                        return;
                    closed = true;
                    clearInterval(timer);
                    unsubscribe();
                    listeners.delete(send);
                    if (!listeners.size)
                        sessionListeners.delete(sessionId);
                    statusListeners.delete(notify);
                    closers.delete(close);
                    res.end();
                };
                closers.add(close);
                res.on?.('close', close);
                try {
                    send(await store.snapshot());
                }
                catch {
                    close();
                }
            },
        }), 'preset-enhance: display configuration');
    for (const streaming of [false, true])
        ctx.effect(() => ctx.webServer.register({
            kind: 'exact', path: '/preset-enhance/api/display-status' + (streaming ? '-events' : ''),
            handler: (req, res) => {
                if (req.method !== 'GET')
                    return json(res, 405, { error: 'Method not allowed' });
                if (!streaming || !res.write)
                    return json(res, 200, capability());
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
                let closed = false;
                const send = () => { if (!closed)
                    res.write('data: ' + JSON.stringify(capability()) + '\n\n'); };
                const timer = setInterval(() => { if (!closed)
                    res.write(': keepalive\n\n'); }, 15000);
                const close = () => { if (closed)
                    return; closed = true; clearInterval(timer); statusListeners.delete(send); closers.delete(close); res.end(); };
                statusListeners.add(send);
                closers.add(close);
                res.on?.('close', close);
                send();
            },
        }), 'preset-enhance: display availability');
    ctx.effect(() => () => { for (const close of [...closers])
        close(); }, 'preset-enhance: display cleanup');
    return {
        status: capability,
        subscribe(notify) { statusListeners.add(notify); return () => { statusListeners.delete(notify); }; },
        sessionChanged(sessionId, state) {
            for (const send of sessionListeners.get(sessionId) ?? [])
                send(state);
        },
    };
}
