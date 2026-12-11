window.__ModuleLoader__.load({
    id: 'dsh-preset-enhance',
    factory: (require) => {
        const React = require('react');
        const { Button, Input, Switch, IconCheckOutlineRegular, IconSearchOutlineRegular, SettingsForm, SettingsValueField, SettingsFormModel: HostSettingsFormModel } = require('@deepseek-ai/dsh-client-ui-primitives');
        const SettingsFormModel = HostSettingsFormModel;
        const userAgentField = 'requestUserAgent';
        const missingReasoningField = 'chatFillMissingReasoning';
        const LOCK_STYLE_ATTRIBUTE = 'data-preset-enhance-resize-lock';
        const LOCK_STATE_KEY = '__dshPresetEnhanceResizeLock';
        const WORKBENCH_TITLE = '预设查看与编辑';
        const FRAME_STYLE = { width: '100%', height: '100%', minHeight: '640px', border: 0 };
        function lockState() {
            const host = window;
            const existing = host[LOCK_STATE_KEY];
            if (existing && typeof existing === 'object' && existing.owners instanceof Set)
                return existing;
            const created = { owners: new Set(), style: null };
            host[LOCK_STATE_KEY] = created;
            return created;
        }
        function applyResizeLock() {
            const state = lockState();
            let style = document.querySelector('style[' + LOCK_STYLE_ATTRIBUTE + ']');
            if (!style) {
                style = document.createElement('style');
                style.setAttribute(LOCK_STYLE_ATTRIBUTE, '');
                document.head.appendChild(style);
            }
            style.textContent = '[data-conversation-content]:has([data-preset-enhance-frame-host]) > [data-width-handle]{display:none!important}';
            state.style = style;
        }
        function releaseResizeLock(token) {
            const state = lockState();
            state.owners.delete(token);
            if (state.owners.size > 0)
                return;
            if (state.style && state.style.isConnected !== false)
                state.style.remove();
            state.style = null;
        }
        function useDshResizeLock() {
            React.useEffect(() => {
                const token = {};
                lockState().owners.add(token);
                applyResizeLock();
                return () => releaseResizeLock(token);
            }, []);
        }
        let hostSlots;
        let composerBlocks;
        const pickerKind = 'preset-enhance-picker';
        const workbenchPanelId = 'preset-enhance-editor';
        const keptFrames = new Map();
        const MAX_PARKED_FRAMES = 4;
        const workbenchSrc = (sessionId, modeId = '') => '/preset-enhance?sessionId=' + encodeURIComponent(sessionId) +
            (!sessionId && modeId ? '&modeId=' + encodeURIComponent(modeId) : '');
        const noSubscribe = () => () => { };
        function useInputMode(sessionId) {
            const key = 'conversation.hero.agentPreset';
            const entryOf = () => (hostSlots?.entriesOfSlot?.(key) ?? hostSlots?.entries?.(key) ?? [])[0];
            const entry = React.useSyncExternalStore(listener => hostSlots?.subscribe?.(key, listener) ?? noSubscribe(), entryOf, entryOf);
            // Read the same public slot face used by DSH's mode chip. Do not select a mode.
            const face = entry?.inject?.(sessionId || undefined);
            const source = face?.hooks?.agentPresetSeat;
            const read = () => source?.getSnapshot?.().current ?? '';
            const modeId = React.useSyncExternalStore(source ? listener => source.subscribe(listener) : noSubscribe, read, read);
            React.useEffect(() => { if (source && !read())
                void face.load?.(); }, [entry, source]);
            return modeId;
        }
        function notifyFrameActivity(record, active) {
            record.element.setAttribute('data-preset-enhance-active', String(active));
            record.element.contentWindow?.postMessage({ type: 'preset-enhance:activity', active }, window.location.origin);
        }
        function acquireFrame(key, src) {
            const candidates = keptFrames.get(key) ?? [];
            let record = candidates.find(item => !item.active && item.element.isConnected);
            if (!record) {
                const element = document.createElement('iframe');
                element.title = WORKBENCH_TITLE;
                element.src = src;
                element.style.position = 'fixed';
                element.style.border = '0';
                element.style.visibility = 'hidden';
                element.style.pointerEvents = 'none';
                element.style.left = '-10000px';
                element.style.top = '-10000px';
                element.style.zIndex = '3';
                document.body.appendChild(element);
                record = { element, active: false, lastUsed: 0 };
                candidates.push(record);
                keptFrames.set(key, candidates);
            }
            record.active = true;
            record.element.setAttribute('data-preset-enhance-frame', '');
            record.element.removeAttribute('aria-hidden');
            return record;
        }
        function parkFrame(record) {
            record.active = false;
            record.lastUsed = Date.now();
            const frame = record.element;
            notifyFrameActivity(record, false);
            frame.removeAttribute('data-preset-enhance-frame');
            frame.setAttribute('aria-hidden', 'true');
            frame.style.visibility = 'hidden';
            frame.style.pointerEvents = 'none';
            frame.style.left = '-10000px';
            frame.style.top = '-10000px';
            const parked = [...keptFrames.values()].flat().filter(item => !item.active).sort((a, b) => a.lastUsed - b.lastUsed);
            for (const stale of parked.slice(0, Math.max(0, parked.length - MAX_PARKED_FRAMES))) {
                stale.element.remove();
                for (const [key, entries] of keptFrames) {
                    const index = entries.indexOf(stale);
                    if (index >= 0) {
                        entries.splice(index, 1);
                        if (!entries.length)
                            keptFrames.delete(key);
                        break;
                    }
                }
            }
        }
        function clearFrames() {
            for (const entries of keptFrames.values())
                for (const item of entries)
                    item.element.remove();
            keptFrames.clear();
        }
        function useWorkbenchFrame({ sessionId = '', modeId = '' }, kind) {
            const holder = React.useRef(null);
            const current = React.useRef(null);
            const selectedMode = React.useRef(modeId);
            selectedMode.current = modeId;
            React.useEffect(() => {
                const anchor = holder.current;
                if (!anchor)
                    return;
                const record = acquireFrame(kind + ':' + sessionId, workbenchSrc(sessionId, selectedMode.current));
                current.current = record;
                const frame = record.element;
                const notify = () => {
                    notifyFrameActivity(record, record.active);
                    frame.contentWindow?.postMessage({ type: 'preset-enhance:input-mode', modeId: selectedMode.current }, window.location.origin);
                };
                const position = () => {
                    if (!anchor.isConnected)
                        return;
                    const rect = anchor.getBoundingClientRect();
                    const scrollport = anchor.closest('[data-conversation-scroll]');
                    const bounds = scrollport?.getBoundingClientRect() ?? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
                    frame.style.left = rect.left + 'px';
                    frame.style.top = rect.top + 'px';
                    frame.style.width = rect.width + 'px';
                    frame.style.height = rect.height + 'px';
                    frame.style.clipPath = `inset(${Math.max(0, bounds.top - rect.top)}px ${Math.max(0, rect.right - bounds.right)}px ${Math.max(0, rect.bottom - bounds.bottom)}px ${Math.max(0, bounds.left - rect.left)}px)`;
                    frame.style.visibility = rect.width > 0 && rect.height > 0 ? 'visible' : 'hidden';
                    frame.style.pointerEvents = frame.style.visibility === 'visible' ? 'auto' : 'none';
                };
                frame.addEventListener('load', notify);
                window.addEventListener('resize', position);
                window.addEventListener('scroll', position, true);
                const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null;
                observer?.observe(anchor);
                position();
                notify();
                return () => {
                    observer?.disconnect();
                    window.removeEventListener('resize', position);
                    window.removeEventListener('scroll', position, true);
                    frame.removeEventListener('load', notify);
                    current.current = null;
                    parkFrame(record);
                };
            }, [sessionId, kind]);
            React.useEffect(() => {
                current.current?.element.contentWindow?.postMessage({ type: 'preset-enhance:input-mode', modeId }, window.location.origin);
            }, [sessionId, modeId]);
            return React.createElement('div', { ref: holder, style: FRAME_STYLE, 'data-preset-enhance-frame-host': '' });
        }
        /**
         * Session-scoped workbench. `conversation.view` is declared with
         * `scope: 'session'` (ui-conversation/src/client/contract/slots.ts), so the
         * host always hands the rendered occurrence its own `props.sessionId` — the
         * conversation the user is looking at, including a sidebar child session.
         * There is deliberately no `useSessions.current` fallback here: that hook
         * resolves the MAIN view, so falling back to it would let editing a child
         * session write the main session's binding and tool overrides.
         */
        const SessionFrame = (props) => {
            useDshResizeLock();
            const sessionId = props.sessionId ?? props.injected?.sessionId ?? '';
            const modeId = useInputMode(sessionId);
            const frame = useWorkbenchFrame({ sessionId, modeId }, 'session');
            if (!sessionId) {
                return React.createElement('p', { className: 'muted' }, '未检测到当前会话，暂不可编辑会话设置；请从对话页面或左侧「预设工作台」打开。');
            }
            return frame;
        };
        /**
         * Root-scope workbench, addressed by the sidebar panel id. `main` is a
         * root-scoped keyed slot (ui-sidebar/README.zh.md), so this occurrence gets no
         * sessionId. Current DSH marks the main-view Session via retainedBy.mainView;
         * older hosts expose current directly. A host-provided sessionId still wins.
         */
        const MainPanelFrame = (props) => {
            useDshResizeLock();
            const currentSessionId = typeof props.useSessions === 'function'
                ? props.useSessions(state => Object.values(state.byId ?? {}).find(session => (session.retainedBy?.mainView ?? 0) > 0)?.id ?? state.current)
                : undefined;
            const sessionId = props.sessionId ?? props.injected?.sessionId ?? currentSessionId ?? '';
            const modeId = useInputMode(sessionId);
            return useWorkbenchFrame({ sessionId, modeId }, 'main');
        };
        const PresetIcon = ({ size = 18 }) => React.createElement('svg', {
            width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
            strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        }, React.createElement('path', { d: 'M5 4h14v16H5z' }), React.createElement('path', { d: 'M8 8h8M8 12h5M8 16h8' }), React.createElement('path', { d: 'M16 11v4M14 13h4' }));
        const EditIcon = ({ size = 13 }) => React.createElement('svg', {
            width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9,
            strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        }, React.createElement('path', { d: 'M12 20h9' }), React.createElement('path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }));
        const ChevronIcon = ({ size = 12 }) => React.createElement('svg', {
            className: 'dsh-preset-picker-chevron', width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        }, React.createElement('path', { d: 'm9 18 6-6-6-6' }));
        function notifyAllFrames() {
            for (const entries of keptFrames.values()) {
                for (const record of entries) {
                    record.element.contentWindow?.postMessage({ type: 'preset-enhance:binding-changed' }, window.location.origin);
                }
            }
        }
        function PresetPicker({ sessionId, openWorkbench }) {
            const modeId = useInputMode(sessionId);
            const [filter, setFilter] = React.useState('');
            const [selection, setSelection] = React.useState(null);
            const [reload, setReload] = React.useState(0);
            const [snapshot, setSnapshot] = React.useState(null);
            const [readError, setReadError] = React.useState(null);
            const [notice, setNotice] = React.useState('');
            const [saving, setSaving] = React.useState(false);
            const [expanded, setExpanded] = React.useState({});
            const [editing, setEditing] = React.useState(null);
            const [busyEntry, setBusyEntry] = React.useState(null);
            const pendingSave = React.useRef(false);
            const selectedId = selection?.modeId === modeId ? selection.id : '';
            const query = new URLSearchParams({ picker: '', sessionId, modeId, ...(selectedId ? { presetId: selectedId } : {}) });
            const queryString = query.toString();
            const key = `${reload}:${queryString}`;
            React.useEffect(() => {
                const request = new AbortController();
                void (async () => {
                    try {
                        const response = await fetch('/preset-enhance/api?' + queryString, { signal: request.signal });
                        const data = await response.json();
                        if (!response.ok || data.startupError)
                            throw Error(data.startupError || data.error || '无法读取预设');
                        if (!request.signal.aborted)
                            setSnapshot({ key, data });
                    }
                    catch (error) {
                        if (!request.signal.aborted)
                            setReadError({ key, message: error.message });
                    }
                })();
                return () => request.abort();
            }, [key, queryString]);
            React.useEffect(() => {
                const refresh = () => { if (!document.hidden && !pendingSave.current)
                    setReload(value => value + 1); };
                document.addEventListener('visibilitychange', refresh);
                return () => document.removeEventListener('visibilitychange', refresh);
            }, []);
            const data = snapshot?.data;
            const error = readError?.key === key ? readError.message : '';
            const ready = !!data?.sessionReady && snapshot?.key === key && !saving;
            const candidate = selectedId || data?.presetId;
            const active = data?.presets.find(preset => preset.id === data.presetId);
            const previewPreset = data?.presets.find(preset => preset.id === candidate);
            const presets = data?.presets.filter(preset => preset.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
            const preview = snapshot?.key === key ? data?.preview : null;
            const previewId = preview?.id ?? '';
            React.useEffect(() => {
                setExpanded({});
                setEditing(null);
            }, [previewId]);
            async function save(presetId) {
                if (!ready || !data || pendingSave.current)
                    return;
                pendingSave.current = true;
                setSaving(true);
                setNotice('');
                const blocks = composerBlocks;
                const block = { reason: '正在应用预设…' };
                try {
                    if (blocks && !blocks.storeFor(sessionId).getSnapshot())
                        blocks.set(sessionId, block);
                    const response = await fetch('/preset-enhance/api', {
                        method: 'POST', headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ action: 'select-session-preset', sessionId, presetId, revision: data.revision }),
                    });
                    const result = await response.json();
                    if (!response.ok)
                        throw Error(result.error || '预设应用失败');
                    for (const scope of ['session', 'main']) {
                        for (const record of keptFrames.get(scope + ':' + sessionId) ?? []) {
                            record.element.contentWindow?.postMessage({ type: 'preset-enhance:binding-changed' }, window.location.origin);
                        }
                    }
                    setSelection(null);
                    setNotice(presetId === null ? '已恢复使用默认预设' : '已应用到当前会话');
                }
                catch (cause) {
                    setNotice(cause.message);
                }
                finally {
                    if (blocks?.storeFor(sessionId).getSnapshot() === block)
                        blocks.set(sessionId);
                    pendingSave.current = false;
                    setReload(value => value + 1);
                    setSaving(false);
                }
            }
            async function mutatePrompt(entryKey, payload, successMessage) {
                if (!data || !preview || pendingSave.current)
                    return false;
                pendingSave.current = true;
                setBusyEntry(entryKey);
                setNotice('');
                const blocks = composerBlocks;
                const block = { reason: '正在更新预设…' };
                try {
                    if (sessionId && blocks && !blocks.storeFor(sessionId).getSnapshot())
                        blocks.set(sessionId, block);
                    const response = await fetch('/preset-enhance/api', {
                        method: 'POST', headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            action: 'picker-update-prompt',
                            sessionId,
                            presetId: preview.id,
                            baseVersion: preview.editVersion,
                            characterId: preview.characterId,
                            revision: data.revision,
                            ...payload,
                        }),
                    });
                    const result = await response.json();
                    if (!response.ok)
                        throw Error(result.error || '更新提示词失败');
                    setSnapshot(current => current && current.key === key
                        ? { ...current, data: { ...current.data, revision: result.revision, preview: result.preview } }
                        : current);
                    notifyAllFrames();
                    setNotice(successMessage);
                    return true;
                }
                catch (cause) {
                    setNotice(cause.message);
                    setReload(value => value + 1);
                    return false;
                }
                finally {
                    if (sessionId && blocks?.storeFor(sessionId).getSnapshot() === block)
                        blocks.set(sessionId);
                    pendingSave.current = false;
                    setBusyEntry(null);
                }
            }
            const enabledCount = preview ? preview.entries.filter(entry => entry.enabled).length : 0;
            const h = React.createElement;
            const startEdit = (entry, entryKey, kind) => {
                if (editing?.key === entryKey) {
                    setEditing(null);
                    return;
                }
                setExpanded(current => ({ ...current, [entryKey]: true }));
                setEditing({
                    key: entryKey,
                    kind,
                    identifier: entry.identifier,
                    name: kind === 'prefill' ? entry.name : entry.rawName || entry.name,
                    role: entry.role || 'system',
                    position: entry.position === 1 ? 1 : 0,
                    depth: String(entry.injectionDepth ?? 4),
                    order: String(entry.injectionOrder ?? 100),
                    content: entry.rawContent ?? entry.text ?? '',
                    canEditRole: entry.canEditRole,
                    canEditPosition: entry.canEditPosition,
                });
                setNotice('');
            };
            const saveEdit = async () => {
                if (!editing)
                    return;
                if (editing.kind === 'prefill') {
                    const ok = await mutatePrompt(editing.key, { kind: 'prefill', content: editing.content }, '已保存助手预填充并同步');
                    if (ok)
                        setEditing(null);
                    return;
                }
                const patch = {
                    name: editing.name,
                    content: editing.content,
                };
                if (editing.canEditRole)
                    patch.role = editing.role;
                if (editing.canEditPosition) {
                    patch.injection_position = editing.position;
                    if (editing.position === 1) {
                        const depth = Number(editing.depth.trim());
                        const order = Number(editing.order.trim());
                        if (!Number.isInteger(depth) || depth < 0) {
                            setNotice('深度必须是非负整数');
                            return;
                        }
                        if (!Number.isInteger(order)) {
                            setNotice('同深度排序必须是整数');
                            return;
                        }
                        patch.injection_depth = depth;
                        patch.injection_order = order;
                    }
                }
                const ok = await mutatePrompt(editing.key, {
                    kind: 'prompt',
                    identifier: editing.identifier,
                    patch,
                }, '已保存并同步到预设');
                if (ok)
                    setEditing(null);
            };
            const renderManagedEntry = (entry, entryKey, kind) => {
                const isExpanded = Boolean(expanded[entryKey]);
                const isEditing = editing?.key === entryKey;
                const isBusy = busyEntry !== null || saving;
                const role = { system: '系统', user: '用户', assistant: '助手', model: '模型' }[entry.role] ?? entry.role;
                const meta = [role, entry.dynamic ? '动态模板' : entry.marker ? '标记' : '',
                    entry.depth === null ? '' : `深度 ${entry.depth}`].filter(Boolean).join(' · ');
                return h('div', {
                    key: entryKey,
                    className: 'dsh-preset-picker-entry',
                    'data-enabled': String(entry.enabled),
                    'data-expanded': isExpanded || isEditing ? 'true' : undefined,
                    'data-editing': isEditing ? 'true' : undefined,
                }, h('div', { className: 'dsh-preset-picker-entry-head' }, h('button', {
                    type: 'button',
                    className: 'dsh-preset-picker-entry-trigger',
                    'aria-expanded': isExpanded || isEditing,
                    onClick: () => {
                        if (isEditing)
                            return;
                        setExpanded(current => ({ ...current, [entryKey]: !current[entryKey] }));
                    },
                }, h(ChevronIcon, null), h('span', { className: 'dsh-preset-picker-entry-info' }, h('span', { className: 'dsh-preset-picker-entry-title', title: entry.name }, entry.name), meta && h('small', { className: 'dsh-preset-picker-entry-meta' }, meta))), h('div', { className: 'dsh-preset-picker-entry-controls' }, entry.canEdit && h('button', {
                    type: 'button',
                    className: 'dsh-preset-picker-edit-btn',
                    'aria-label': '编辑 ' + entry.name,
                    title: '编辑条目',
                    'aria-pressed': isEditing,
                    disabled: isBusy,
                    onClick: (event) => {
                        event.stopPropagation();
                        startEdit(entry, entryKey, kind);
                    },
                }, h(EditIcon, null)), entry.canToggle && h('button', {
                    type: 'button',
                    role: 'switch',
                    className: 'dsh-preset-picker-switch',
                    'aria-checked': entry.enabled,
                    'aria-label': (entry.enabled ? '停用 ' : '启用 ') + entry.name,
                    title: entry.enabled ? '已启用（点击停用）' : '已停用（点击启用）',
                    disabled: isBusy,
                    onClick: (event) => {
                        event.stopPropagation();
                        void mutatePrompt(entryKey, {
                            kind: 'prompt',
                            identifier: entry.identifier,
                            enabled: !entry.enabled,
                        }, entry.enabled ? `已停用「${entry.name}」` : `已启用「${entry.name}」`);
                    },
                }, h('span', { className: 'dsh-preset-picker-switch-knob' })))), (isExpanded || isEditing) && h('div', { className: 'dsh-preset-picker-entry-body' }, isEditing && editing
                    ? h('div', {
                        className: 'dsh-preset-picker-editor',
                        onKeyDown: (event) => {
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                setEditing(null);
                            }
                            else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                                event.preventDefault();
                                void saveEdit();
                            }
                        },
                    }, kind === 'prompt' && h('label', { className: 'dsh-preset-picker-field' }, h('span', null, '名称'), h('input', {
                        type: 'text',
                        value: editing.name,
                        disabled: isBusy,
                        onChange: (event) => {
                            const value = event.currentTarget.value;
                            setEditing(current => current ? { ...current, name: value } : current);
                        },
                    })), kind === 'prompt' && h('div', { className: 'dsh-preset-picker-editor-grid' }, h('label', { className: 'dsh-preset-picker-field' }, h('span', null, '角色'), h('select', {
                        value: editing.role,
                        disabled: !editing.canEditRole || isBusy,
                        title: entry.hasContextFiles ? '带上下文文件的条目必须使用 user 角色' : undefined,
                        onChange: (event) => {
                            const value = event.currentTarget.value;
                            setEditing(current => current ? { ...current, role: value } : current);
                        },
                    }, h('option', { value: 'system' }, '系统 (system)'), h('option', { value: 'user' }, '用户 (user)'), h('option', { value: 'assistant' }, '助手 (assistant)'), h('option', { value: 'model' }, '模型 (model)'))), h('label', { className: 'dsh-preset-picker-field' }, h('span', null, '位置'), h('select', {
                        value: String(editing.position),
                        disabled: !editing.canEditPosition || isBusy,
                        onChange: (event) => {
                            const value = event.currentTarget.value === '1' ? 1 : 0;
                            setEditing(current => current ? { ...current, position: value } : current);
                        },
                    }, h('option', { value: '0' }, '按顺序表位置'), h('option', { value: '1' }, '按聊天深度插入')))), kind === 'prompt' && editing.position === 1 && editing.canEditPosition && h('div', { className: 'dsh-preset-picker-editor-grid' }, h('label', { className: 'dsh-preset-picker-field' }, h('span', null, '插入深度'), h('input', {
                        type: 'number',
                        min: 0,
                        value: editing.depth,
                        disabled: isBusy,
                        onChange: (event) => {
                            const value = event.currentTarget.value;
                            setEditing(current => current ? { ...current, depth: value } : current);
                        },
                    })), h('label', { className: 'dsh-preset-picker-field' }, h('span', null, '同深度排序'), h('input', {
                        type: 'number',
                        value: editing.order,
                        disabled: isBusy,
                        onChange: (event) => {
                            const value = event.currentTarget.value;
                            setEditing(current => current ? { ...current, order: value } : current);
                        },
                    }))), h('label', { className: 'dsh-preset-picker-field' }, h('span', null, kind === 'prefill' ? '助手预填充正文' : '提示词正文'), h('textarea', {
                        rows: 7,
                        spellCheck: false,
                        value: editing.content,
                        disabled: isBusy,
                        onChange: (event) => {
                            const value = event.currentTarget.value;
                            setEditing(current => current ? { ...current, content: value } : current);
                        },
                    })), h('div', { className: 'dsh-preset-picker-editor-footer' }, h('small', null, `${editing.content.length} 字`), h('div', { className: 'dsh-preset-picker-editor-actions' }, h(Button, { variant: 'ghost', size: 'sm', disabled: isBusy, onClick: () => setEditing(null) }, '取消'), h(Button, { variant: 'primary', size: 'sm', disabled: isBusy, onClick: () => { void saveEdit(); } }, busyEntry === entryKey ? '保存中…' : '保存'))))
                    : [
                        h('pre', { key: 'pre' }, entry.text || (entry.marker ? '（运行时动态填充）' : '（暂无内容）')),
                        h('div', { key: 'foot', className: 'dsh-preset-picker-entry-foot' }, entry.canEdit
                            ? h('button', {
                                type: 'button',
                                className: 'dsh-preset-picker-inline-link',
                                disabled: isBusy,
                                onClick: () => startEdit(entry, entryKey, kind),
                            }, '编辑内容')
                            : entry.readOnlyReason ? h('small', null, entry.readOnlyReason) : null),
                    ]));
            };
            return h('section', { className: 'dsh-preset-picker' + (preview ? ' has-preview' : ''), 'aria-label': '预设选择' }, h('div', { className: 'dsh-preset-picker-header' }, h('div', { className: 'dsh-preset-picker-current' }, h('strong', { title: active?.name }, active?.name ?? (data ? '未选择预设' : '正在加载…')), data && h('small', null, [data.mode, data.explicit ? '当前会话' : '跟随默认', data.enabled ? '注入已开启' : '注入已关闭'].filter(Boolean).join(' · '))), h(Button, { variant: 'ghost', size: 'sm', onClick: openWorkbench }, '打开工作台')), h(Input, { className: 'dsh-preset-picker-search', value: filter, placeholder: '搜索预设', 'aria-label': '搜索预设',
                icon: h(IconSearchOutlineRegular, null), onChange: (event) => setFilter(event.currentTarget.value) }), h('ul', { className: 'dsh-preset-picker-list', 'aria-label': '预设列表' }, presets?.map(preset => {
                const isActive = data?.enabled === true && preset.id === data.presetId;
                const isPreviewing = candidate === preset.id;
                return h('li', { key: preset.id, 'data-active': isActive ? 'true' : undefined, 'data-previewing': isPreviewing ? 'true' : undefined }, h(Button, { className: 'dsh-preset-picker-choice', variant: 'ghost', size: 'sm', 'aria-pressed': isActive,
                    disabled: !ready,
                    onClick: () => {
                        if (isActive && data.explicit)
                            setSelection(null);
                        else
                            void save(preset.id);
                    } }, h('span', { title: preset.name }, preset.name), isActive && h(IconCheckOutlineRegular, { 'aria-hidden': true })), h(Button, { variant: 'ghost', size: 'sm', 'aria-label': '预览 ' + preset.name, 'aria-pressed': isPreviewing,
                    onClick: () => { setSelection({ modeId, id: preset.id }); setNotice(''); } }, '预览'));
            })), presets?.length === 0 && h('small', null, filter.trim() ? '没有匹配的预设' : '尚未导入预设'), h('div', { className: 'dsh-preset-picker-actions' }, h(Button, { variant: 'primary', size: 'sm', disabled: !ready || !preview || !candidate ||
                    (data?.explicit && data.enabled && candidate === data.presetId), onClick: () => { if (candidate)
                    void save(candidate); } }, '应用此预设'), h(Button, { variant: 'outline', size: 'sm', disabled: !ready || !data?.explicit, onClick: () => { void save(null); } }, '恢复默认')), (saving || error || notice) && h('p', { role: 'status' }, saving ? '正在应用…' : error || notice), error && h(Button, { size: 'sm', variant: 'outline', onClick: () => setReload(value => value + 1) }, '重试'), preview && h('div', { className: 'dsh-preset-picker-preview' }, h('div', { className: 'dsh-preset-picker-preview-head' }, h('h2', null, previewPreset?.name ? `提示词管理 · ${previewPreset.name}` : '提示词管理'), h('span', { className: 'dsh-preset-picker-count' }, `已启用 ${enabledCount} / ${preview.entries.length}`)), h('small', null, preview.prefix ? '改动直接保存到预设并与工作台同步 · 含助手预填充' : '改动直接保存到预设并与工作台同步'), preview.entries.map((entry, index) => renderManagedEntry(entry, `prompt:${entry.identifier || index}`, 'prompt')), preview.prefixText && renderManagedEntry({
                identifier: '__assistant_prefill__',
                name: '助手预填充',
                rawName: '助手预填充',
                role: 'assistant',
                enabled: true,
                marker: false,
                dynamic: false,
                linked: false,
                position: 0,
                depth: null,
                injectionDepth: 4,
                injectionOrder: 100,
                hasContextFiles: false,
                canToggle: false,
                canEdit: true,
                canEditRole: false,
                canEditPosition: false,
                readOnlyReason: '',
                rawContent: preview.prefixText,
                text: preview.prefixText,
            }, 'prefill:__assistant_prefill__', 'prefill')));
        }
        function ComposerPicker({ sidebar, ...props }) {
            const sessionId = props.sessionId ?? props.injected?.sessionId;
            const current = React.useSyncExternalStore(listener => sidebar.mounted.subscribe(listener), () => sidebar.mounted.getSnapshot(), () => undefined);
            return React.createElement(Button, { variant: 'ghost', size: 'sm', icon: React.createElement(PresetIcon, { size: 16 }),
                'aria-label': '选择预设', disabled: !sessionId || current !== sessionId,
                onClick: () => { if (sessionId && sidebar.mounted.getSnapshot() === sessionId)
                    sidebar.openTab(pickerKind, { destination: 'sidebar' }); },
            }, '预设');
        }
        function RequestSettings({ store, actions }) {
            const read = () => store.getSnapshot();
            const state = React.useSyncExternalStore(listener => store.subscribe(listener), read, read);
            return React.createElement(SettingsForm, {
                state, onSave: actions.save, onDiscard: actions.discard,
                labels: { unavailable: '宿主未提供此设置', readOnly: '配置为只读', saveFailed: '保存失败，请重试', save: '保存', saving: '保存中…' },
            }, React.createElement(SettingsValueField, {
                ...state.field,
                id: 'preset-enhance-request-user-agent',
                label: '模型请求 User-Agent',
                placeholder: '留空使用适配器默认值',
                overriddenLabel: '已覆盖',
                resetLabel: '恢复继承值',
                invalidLabel: '请输入可打印的 ASCII 字符',
                disabled: !state.writable || state.saving,
                onEdit: (text) => actions.edit(userAgentField, text),
                onReset: () => actions.resetField(userAgentField),
            }), React.createElement('div', {
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
            }, React.createElement('span', {
                style: { display: 'inline-flex', alignItems: 'center', gap: '8px' },
            }, 'Chat 自动补全缺失思考块', state.missingReasoning.overridden
                ? React.createElement(Button, {
                    variant: 'ghost', size: 'sm', disabled: !state.writable || state.saving,
                    onClick: () => actions.resetField(missingReasoningField),
                }, '恢复继承值')
                : null), React.createElement(Switch, {
                checked: state.missingReasoning.text !== 'false',
                label: 'Chat 自动补全缺失思考块',
                disabled: !state.writable || state.saving,
                onChange: (enabled) => actions.edit(missingReasoningField, String(enabled)),
            })));
        }
        return { inject: ['slots', 'conversation'], apply(ctx) {
                hostSlots = ctx.slots;
                composerBlocks = ctx.conversation?.blocks;
                ctx.effect?.(() => clearFrames);
                ctx.inject?.(['slots', 'configForms'], scoped => {
                    const form = scoped.configForms.get('preset-enhance');
                    const model = new SettingsFormModel(form, [{
                            field: userAgentField,
                            format: value => typeof value === 'string' ? value : '',
                            parse: text => /^[\x20-\x7e]*$/u.test(text) ? { kind: 'set', value: text } : undefined,
                        }, {
                            field: missingReasoningField,
                            format: value => String(value !== false),
                            parse: text => text === 'true' || text === 'false' ? { kind: 'set', value: text === 'true' } : undefined,
                        }]);
                    const store = model.bind(() => ({ ...model.shell(), field: model.field(userAgentField), missingReasoning: model.field(missingReasoningField) }));
                    const actions = model.actions();
                    scoped.effect?.(() => () => model.dispose());
                    scoped.slots.inject('plugins.bundle.config', () => scoped.slots.register({
                        name: 'plugins.bundle.config', key: 'dsh-preset-enhance',
                    }, () => React.createElement(RequestSettings, { store, actions })));
                });
                ctx.inject?.(['slots', 'sidebarRightTabs', 'sidebarRight', 'layout'], scoped => {
                    const sidebar = scoped.sidebarRight;
                    const openWorkbench = () => scoped.layout.selectPanel(workbenchPanelId);
                    scoped.effect?.(() => {
                        const stylesheet = document.createElement('link');
                        stylesheet.rel = 'stylesheet';
                        stylesheet.href = '/preset-enhance/preset-picker.css';
                        document.head.appendChild(stylesheet);
                        return () => stylesheet.remove();
                    });
                    scoped.effect?.(() => scoped.sidebarRightTabs.register({
                        id: pickerKind, kind: pickerKind, title: () => '预设',
                        guide: [{ id: pickerKind, title: () => '预设', order: 30, icon: PresetIcon }],
                    }));
                    scoped.slots.inject('sidebar.right.pane.tab', () => scoped.slots.register({
                        name: 'sidebar.right.pane.tab', key: pickerKind,
                    }, (props) => {
                        const sessionId = props.sessionId ?? props.injected?.sessionId ?? '';
                        return React.createElement(PresetPicker, { key: sessionId, sessionId, openWorkbench });
                    }));
                    scoped.slots.inject('conversation.input.right', () => scoped.slots.register({
                        name: 'conversation.input.right', id: pickerKind, order: 30,
                    }, (props) => React.createElement(ComposerPicker, { ...props, sidebar })));
                });
                // Every registration is fiber-scoped: slots.inject()/register() run through
                // the caller's ctx.effect (ui-renderer/src/client/registry.ts), and the loader
                // disposes the entry fiber on disable/removal and re-materializes the factory
                // on reload. One registration per apply, released with the fiber, is what keeps
                // sidebar buttons, editors and the resize lock from accumulating.
                ctx.slots.inject('conversation.view', () => ctx.slots.register({
                    name: 'conversation.view', id: workbenchPanelId, order: 25,
                    label: '预设',
                }, SessionFrame));
                ctx.slots.inject('main', () => ctx.slots.register({
                    name: 'main', key: workbenchPanelId,
                }, MainPanelFrame));
                ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                    name: 'sidebar.panellist', id: workbenchPanelId, order: 30, label: '预设工作台',
                }, PresetIcon));
            } };
    },
});
