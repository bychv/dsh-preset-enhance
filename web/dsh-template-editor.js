import { createMacroContext, renderMacros } from './regex/macros.mjs';
import { dshTemplateSource, dshTemplateParts } from './regex/dsh-template-source.mjs';
export const DSH_SECTION_LAYERS = [
    {
        id: 'identity',
        index: '1',
        title: '前置身份与模式提示词',
        rangeLabel: 'order < 100',
        description: '最先注入的框架身份与当前模式（persona prefix）开场提示词。',
        defaultOpen: true,
    },
    {
        id: 'behavior',
        index: '2',
        title: '行为与协作策略',
        rangeLabel: 'order 100–999',
        description: '进度汇报、计划模式、侧栏/团队协作、PTC 模式与文件引用规则。',
        defaultOpen: false,
    },
    {
        id: 'tools',
        index: '3',
        title: '内置工具指引',
        rangeLabel: 'order 1000–3099',
        description: 'Shell、文件读写检索、作业、终端、网页、LSP、目标、计划任务、子代理与电脑操控等工具说明。',
        defaultOpen: false,
    },
    {
        id: 'integrations',
        index: '4',
        title: 'MCP 与工具 SDK',
        rangeLabel: 'order 3100–8999',
        description: 'MCP 服务器说明、资源目录以及动态生成的工具 SDK（tools:sdk）。',
        defaultOpen: false,
    },
    {
        id: 'surface',
        index: '5',
        title: '输出规范与宿主环境',
        rangeLabel: 'order 9000–10199',
        description: '交付物文件引用规范以及 DSH 源码/Web 界面说明。',
        defaultOpen: false,
    },
    {
        id: 'suffix',
        index: '6',
        title: '模式后缀与末尾注入',
        rangeLabel: 'order ≥ 10200',
        description: '跟在第一方指引之后的模式后缀（persona suffix）及更高顺序段落。',
        defaultOpen: true,
    },
    {
        id: 'other',
        index: '·',
        title: '其他段落',
        rangeLabel: '未分类',
        description: '未提供有效 order 且未命中已知名称或前缀规则的活跃段落。',
        defaultOpen: false,
    },
    {
        id: 'dormant',
        index: '休眠',
        title: '来源不可用（已休眠覆盖）',
        rangeLabel: '已休眠',
        description: '当前模式已保存但宿主暂未注册的段落覆盖；不会注入，来源恢复后自动生效。',
        defaultOpen: true,
    },
];
const titles = {
    'harness:identity': '框架身份',
    'deployment:persona-prefix': '模式提示词（前缀）',
    'behavior:progress-updates': '进度汇报',
    'timeline:planning': '时间线规划',
    'plan:policy': '计划规则',
    'plan:status': '计划状态',
    'sidechat:policy': '侧栏对话规则',
    'team:policy': '团队协作规则',
    'tools:ptc-only': 'PTC 工具模式说明',
    'context:file-reference': '本地文件引用',
    'tool:bash': 'Bash 工具指引',
    'tool:pwsh': 'PowerShell 工具指引',
    'tool:read': '文件读取指引',
    'tool:write': '文件写入指引',
    'tool:edit': '文件编辑指引',
    'tool:apply_patch': '补丁编辑指引',
    'tool:glob': '文件匹配指引',
    'tool:grep': '内容搜索指引',
    'tool:jobs': '后台作业指引',
    'tool:pty': '持久终端指引',
    'tool:pty-panel': '终端面板指引',
    'tool:web_search': '网页搜索指引',
    'tool:web_fetch': '网页抓取指引',
    'tool:lsp': 'LSP 导航指引',
    'tool:session-query': '会话查询指引',
    'tool:goal': '目标管理指引',
    'tool:schedule': '定时任务指引',
    'tool:subagent': '子代理委派指引',
    'tool:report': '报告输出指引',
    'tool:im': 'IM 工具指引',
    'computer-use:dsh-cua': '电脑操控指引 (DSH CUA)',
    'computer-use:cua-driver-native': '电脑操控指引 (Native)',
    'browser-use:stagehand-native': '浏览器操控指引',
    'mcp-resource-servers': 'MCP 资源服务器',
    'tools:sdk': '工具 SDK',
    'ui:deliverable-file-references': '交付物文件引用',
    'harness:source': 'DSH 源码环境说明',
    'app:web-surface': 'Web 界面说明',
    'deployment:persona-suffix': '模式后缀',
};
const NAME_LAYER_FALLBACK = {
    'harness:identity': 'identity',
    'deployment:persona-prefix': 'identity',
    'behavior:progress-updates': 'behavior',
    'timeline:planning': 'behavior',
    'plan:policy': 'behavior',
    'plan:status': 'behavior',
    'sidechat:policy': 'behavior',
    'team:policy': 'behavior',
    'tools:ptc-only': 'behavior',
    'context:file-reference': 'behavior',
    'mcp-resource-servers': 'integrations',
    'tools:sdk': 'integrations',
    'ui:deliverable-file-references': 'surface',
    'harness:source': 'surface',
    'app:web-surface': 'surface',
    'deployment:persona-suffix': 'suffix',
};
function hasFiniteOrder(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function sectionTitle(name) {
    return Object.hasOwn(titles, name) ? titles[name] : name;
}
/** Classify a live DSH section using its canonical order band first, then known name/prefix fallbacks. */
export function classifyDshSectionLayer(section) {
    if (hasFiniteOrder(section.order)) {
        if (section.order < 100)
            return 'identity';
        if (section.order < 1000)
            return 'behavior';
        if (section.order < 3100)
            return 'tools';
        if (section.order < 9000)
            return 'integrations';
        if (section.order < 10200)
            return 'surface';
        return 'suffix';
    }
    if (Object.hasOwn(NAME_LAYER_FALLBACK, section.name))
        return NAME_LAYER_FALLBACK[section.name];
    const name = section.name;
    if (/^(?:behavior|plan|sidechat|team|context|timeline):/.test(name))
        return 'behavior';
    if (/^(?:tool|computer-use|browser-use):/.test(name))
        return 'tools';
    if (name.startsWith('mcp:'))
        return 'integrations';
    if (/^(?:ui|app):/.test(name))
        return 'surface';
    return 'other';
}
/** Group live sections in host order into DSH injection layers, followed by any dormant saved overrides. */
export function groupDshSections(sections, overrides = {}) {
    const buckets = new Map();
    const active = new Set();
    for (const section of sections) {
        active.add(section.name);
        const layerId = classifyDshSectionLayer(section);
        const list = buckets.get(layerId) ?? [];
        list.push({
            name: section.name,
            source: section,
            saved: Object.hasOwn(overrides, section.name) ? overrides[section.name] : undefined,
            title: sectionTitle(section.name),
        });
        buckets.set(layerId, list);
    }
    for (const name of Object.keys(overrides)) {
        if (active.has(name))
            continue;
        const list = buckets.get('dormant') ?? [];
        list.push({
            name,
            saved: overrides[name],
            title: sectionTitle(name),
        });
        buckets.set('dormant', list);
    }
    const groups = [];
    for (const layer of DSH_SECTION_LAYERS) {
        const entries = buckets.get(layer.id);
        if (entries?.length)
            groups.push({ layer, entries });
    }
    return groups;
}
function own(object, key, value) {
    Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true });
}
function readStorage(key) {
    try {
        return localStorage.getItem(key);
    }
    catch {
        return null;
    }
}
function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value ? '1' : '0');
    }
    catch { }
}
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className)
        node.className = className;
    if (text !== undefined)
        node.textContent = text;
    return node;
}
function details(key, title, className = 'dsh-section', prefix = 'dsh-section') {
    const node = el('details', className), summary = el('summary', undefined, title);
    node.append(summary);
    const storageKey = 'dsh-preset-enhance:disclosure:' + prefix + ':' + key;
    node.open = readStorage(storageKey) === '1';
    node.ontoggle = event => { if (event.target === node)
        writeStorage(storageKey, node.open); };
    return node;
}
function button(text, action, className) {
    const node = el('button', className, text);
    node.type = 'button';
    node.onclick = action;
    return node;
}
function sectionBadgeMeta(entry, override) {
    if (!entry.source)
        return { text: '来源不可用', state: 'dormant' };
    if (override?.mode === 'custom')
        return { text: '自定义', state: 'custom' };
    if (override?.mode === 'disabled')
        return { text: '已禁用', state: 'disabled' };
    if (!entry.source.text)
        return { text: '默认（当前为空）', state: 'empty' };
    return { text: '跟随默认', state: 'default' };
}
function layerStatText(entries, readOverride, isDormant) {
    if (isDormant)
        return entries.length + ' 段休眠';
    let custom = 0, disabled = 0, empty = 0;
    for (const entry of entries) {
        const saved = readOverride(entry.name);
        if (saved?.mode === 'custom')
            custom++;
        else if (saved?.mode === 'disabled')
            disabled++;
        else if (!entry.source?.text)
            empty++;
    }
    const parts = [entries.length + ' 段'];
    if (custom)
        parts.push(custom + ' 自定义');
    if (disabled)
        parts.push(disabled + ' 禁用');
    if (empty)
        parts.push(empty + ' 空');
    return parts.join(' · ');
}
export function renderDshSections({ preset, info, mode, changed, refresh }) {
    const root = document.getElementById('dsh-template-sections');
    if (!root)
        return;
    root.replaceChildren();
    if (!info?.available)
        return;
    const legacy = Object.hasOwn(preset.dsh_system_prompt_templates ?? {}, mode);
    const toolbar = el('div', 'row dsh-sections-toolbar');
    toolbar.append(button(legacy ? '改为分段编辑' : '编辑整篇', () => {
        if (legacy) {
            if (!confirm('切换为分段编辑将移除当前模式的整篇修改，继续？'))
                return;
            delete preset.dsh_system_prompt_templates[mode];
        }
        else {
            preset.dsh_system_prompt_templates ??= {};
            own(preset.dsh_system_prompt_templates, mode, dshTemplateSource(preset, info));
        }
        changed();
        refresh();
    }));
    root.append(toolbar);
    const preview = details(mode + ':preview', '完整组装预览', 'dsh-section dsh-meta-panel'), output = el('pre');
    let previewDirty = true;
    function updatePreview() {
        previewDirty = true;
        if (!preview.open)
            return;
        try {
            const context = createMacroContext({ values: info.values, seed: 'dsh-template-preview' });
            output.textContent = dshTemplateParts(preset, info).map(part => renderMacros(part, context)).filter(Boolean).join('\n\n');
        }
        catch (error) {
            output.textContent = String(error);
        }
        previewDirty = false;
    }
    const rememberPreview = preview.ontoggle;
    preview.ontoggle = event => { rememberPreview?.call(preview, event); if (preview.open && previewDirty)
        updatePreview(); };
    if (!legacy) {
        const readOverride = (name) => {
            const map = preset.dsh_system_prompt_sections?.[mode];
            return map && Object.hasOwn(map, name) ? map[name] : undefined;
        };
        const writeOverride = (name, value) => {
            preset.dsh_system_prompt_sections ??= {};
            if (!Object.hasOwn(preset.dsh_system_prompt_sections, mode))
                own(preset.dsh_system_prompt_sections, mode, {});
            const saved = preset.dsh_system_prompt_sections[mode];
            if (value)
                own(saved, name, value);
            else
                delete saved[name];
            if (!Object.keys(saved).length)
                delete preset.dsh_system_prompt_sections[mode];
        };
        const layerControllers = [];
        let filtering = false;
        const filterInput = el('input', 'dsh-section-filter');
        filterInput.type = 'search';
        filterInput.placeholder = '筛选段落名称、标题或正文';
        filterInput.setAttribute('aria-label', '筛选 DSH 段落');
        const expandAll = button('全部展开', () => {
            for (const layer of layerControllers)
                layer.setOpen(true, true);
        });
        const collapseAll = button('全部收起', () => {
            for (const layer of layerControllers)
                layer.setOpen(false, true);
        });
        toolbar.append(filterInput, expandAll, collapseAll);
        const guide = el('p', 'muted dsh-layer-guide', '以下分组按 DSH 自身的注入顺序（order）排列；修改单段覆盖不会改变宿主顺序或其他段落。');
        root.append(guide);
        const emptyNotice = el('p', 'muted dsh-filter-empty', '没有匹配的段落。');
        emptyNotice.hidden = true;
        const groups = groupDshSections(info.sections, preset.dsh_system_prompt_sections?.[mode] ?? {});
        for (const group of groups) {
            const { layer, entries } = group;
            const isDormant = layer.id === 'dormant';
            const hasOverride = entries.some(entry => !!readOverride(entry.name));
            const layerNode = el('details', isDormant ? 'dsh-layer is-dormant' : 'dsh-layer');
            layerNode.dataset.dshLayer = layer.id;
            const storageKey = 'dsh-preset-enhance:disclosure:dsh-layer:' + mode + ':' + layer.id;
            const stored = readStorage(storageKey);
            let rememberedOpen = stored === null ? (layer.defaultOpen || hasOverride) : stored === '1';
            layerNode.open = rememberedOpen;
            const summary = el('summary', 'dsh-layer-summary');
            const indexBadge = el('span', isDormant ? 'dsh-layer-index is-dormant' : 'dsh-layer-index', layer.index);
            const titleSpan = el('span', 'dsh-layer-title', layer.title);
            const rangeSpan = el('span', 'dsh-layer-range', layer.rangeLabel);
            const statSpan = el('span', 'dsh-layer-stat');
            summary.append(indexBadge, titleSpan, rangeSpan, statSpan);
            const body = el('div', 'dsh-layer-body');
            const head = el('div', 'row dsh-layer-head');
            const desc = el('span', 'muted dsh-layer-desc', layer.description);
            const actions = el('div', 'dsh-layer-actions');
            const sectionControllers = [];
            let disableLayerBtn;
            let resetLayerBtn;
            let clearDormantBtn;
            const updateLayerMeta = () => {
                statSpan.textContent = layerStatText(entries, readOverride, isDormant);
                if (isDormant) {
                    if (clearDormantBtn)
                        clearDormantBtn.disabled = !entries.some(entry => !!readOverride(entry.name));
                }
                else {
                    if (disableLayerBtn)
                        disableLayerBtn.disabled = entries.every(entry => readOverride(entry.name)?.mode === 'disabled');
                    if (resetLayerBtn)
                        resetLayerBtn.disabled = !entries.some(entry => !!readOverride(entry.name));
                }
            };
            if (isDormant) {
                clearDormantBtn = button('清除不可用覆盖', () => {
                    if (!confirm('将移除当前模式下所有「来源不可用」的已保存覆盖，继续？'))
                        return;
                    for (const entry of entries)
                        writeOverride(entry.name);
                    changed();
                    refresh();
                }, 'danger');
                actions.append(clearDormantBtn);
            }
            else {
                disableLayerBtn = button('本层全部禁用', () => {
                    let dirtyLayer = false;
                    for (const controller of sectionControllers) {
                        if (readOverride(controller.entry.name)?.mode === 'disabled')
                            continue;
                        const next = { mode: 'disabled' };
                        writeOverride(controller.entry.name, next);
                        controller.sync(next);
                        dirtyLayer = true;
                    }
                    if (!dirtyLayer)
                        return;
                    updateLayerMeta();
                    changed();
                    updatePreview();
                });
                resetLayerBtn = button('本层恢复默认', () => {
                    let dirtyLayer = false;
                    for (const controller of sectionControllers) {
                        if (!readOverride(controller.entry.name))
                            continue;
                        writeOverride(controller.entry.name);
                        controller.sync(undefined);
                        dirtyLayer = true;
                    }
                    if (!dirtyLayer)
                        return;
                    updateLayerMeta();
                    changed();
                    updatePreview();
                });
                actions.append(disableLayerBtn, resetLayerBtn);
            }
            head.append(desc, actions);
            body.append(head);
            for (const entry of entries) {
                const source = entry.source;
                const initialSaved = readOverride(entry.name);
                const panel = details(mode + ':' + entry.name, '', 'dsh-section');
                panel.dataset.dshSection = entry.name;
                const secSummary = panel.children[0];
                secSummary.className = 'dsh-section-summary';
                const secTitle = el('span', 'dsh-section-title', entry.title);
                secSummary.append(secTitle);
                if (entry.title !== entry.name) {
                    secSummary.append(el('span', 'dsh-section-id', entry.name));
                }
                if (source && hasFiniteOrder(source.order)) {
                    secSummary.append(el('span', 'dsh-section-order', 'order ' + source.order));
                }
                if (source?.complete === true) {
                    secSummary.append(el('span', 'dsh-badge is-complete', '完整覆盖'));
                }
                const badge = el('span', 'dsh-badge');
                secSummary.append(badge);
                const row = el('div', 'row dsh-section-controls');
                const select = el('select');
                select.setAttribute('aria-label', entry.name + ' 状态');
                for (const [value, title] of [['default', '跟随默认'], ['custom', '自定义'], ['disabled', '禁用']]) {
                    const option = el('option', undefined, title);
                    option.value = value;
                    select.append(option);
                }
                const editor = el('textarea');
                editor.rows = 7;
                editor.spellcheck = false;
                editor.setAttribute('aria-label', entry.name + ' 正文');
                editor.value = initialSaved?.mode === 'custom' ? initialSaved.template : source?.template ?? '';
                editor.disabled = !source;
                const original = el('pre', 'dsh-section-default');
                original.textContent = !source ? '段落来源暂未加载' : source.text || '（默认正文当前为空，触发条件满足时将动态注入）';
                const resetBtn = button('恢复默认', () => {
                    if (!source) {
                        writeOverride(entry.name);
                        changed();
                        refresh();
                        return;
                    }
                    writeOverride(entry.name);
                    controller.sync(undefined);
                    updateLayerMeta();
                    changed();
                    updatePreview();
                });
                const sync = (saved) => {
                    const modeValue = saved?.mode ?? 'default';
                    select.value = modeValue;
                    if (saved?.mode === 'custom' && editor.value !== saved.template)
                        editor.value = saved.template;
                    else if (!saved && source && editor.value !== source.template)
                        editor.value = source.template;
                    editor.hidden = modeValue !== 'custom';
                    original.hidden = modeValue === 'custom';
                    const meta = sectionBadgeMeta(entry, saved);
                    badge.textContent = meta.text;
                    badge.className = 'dsh-badge is-' + meta.state;
                    panel.classList.toggle('is-custom', saved?.mode === 'custom');
                    panel.classList.toggle('is-disabled', saved?.mode === 'disabled');
                    panel.classList.toggle('is-dormant', !source);
                    resetBtn.disabled = !saved;
                };
                const matches = (query, saved) => {
                    if (!query)
                        return true;
                    const haystack = [
                        entry.name,
                        entry.title,
                        source?.text ?? '',
                        saved?.mode === 'custom' ? saved.template : '',
                    ].join('\n').toLowerCase();
                    return haystack.includes(query);
                };
                const controller = { node: panel, entry, select, editor, original, badge, resetBtn, sync, matches };
                select.disabled = !source;
                select.onchange = () => {
                    const next = select.value === 'custom'
                        ? { mode: 'custom', template: editor.value }
                        : select.value === 'disabled'
                            ? { mode: 'disabled' }
                            : undefined;
                    writeOverride(entry.name, next);
                    sync(next);
                    updateLayerMeta();
                    changed();
                    updatePreview();
                };
                editor.oninput = () => {
                    if (!source || select.value !== 'custom')
                        return;
                    const next = { mode: 'custom', template: editor.value };
                    writeOverride(entry.name, next);
                    sync(next);
                    updateLayerMeta();
                    changed();
                    updatePreview();
                };
                sync(initialSaved);
                row.append(select, resetBtn);
                panel.append(row, editor, original);
                sectionControllers.push(controller);
                body.append(panel);
            }
            layerNode.ontoggle = event => {
                if (event.target !== layerNode || filtering)
                    return;
                rememberedOpen = layerNode.open;
                writeStorage(storageKey, layerNode.open);
            };
            layerNode.append(summary, body);
            updateLayerMeta();
            const layerController = {
                node: layerNode,
                get rememberedOpen() { return rememberedOpen; },
                storageKey,
                setOpen(open, persist) {
                    layerNode.open = open;
                    if (persist) {
                        rememberedOpen = open;
                        writeStorage(storageKey, open);
                    }
                },
                updateSummary: updateLayerMeta,
                applyFilter(query) {
                    let matched = 0;
                    for (const controller of sectionControllers) {
                        const hit = controller.matches(query, readOverride(controller.entry.name));
                        controller.node.hidden = !hit;
                        if (hit)
                            matched++;
                    }
                    if (!query) {
                        layerNode.hidden = false;
                        layerNode.open = rememberedOpen;
                        return matched;
                    }
                    layerNode.hidden = matched === 0;
                    if (matched > 0)
                        layerNode.open = true;
                    return matched;
                },
            };
            layerControllers.push(layerController);
            root.append(layerNode);
        }
        root.append(emptyNotice);
        filterInput.oninput = () => {
            const query = filterInput.value.trim().toLowerCase();
            filtering = query.length > 0;
            let totalHits = 0;
            for (const layer of layerControllers)
                totalHits += layer.applyFilter(query);
            emptyNotice.hidden = !filtering || totalHits > 0;
        };
    }
    updatePreview();
    preview.append(output);
    root.append(preview);
    const context = details(mode + ':context', '运行环境上下文（只读 · 独立 user 快照）', 'dsh-section dsh-meta-panel'), text = el('pre');
    text.textContent = (info.contexts ?? []).filter(item => item.text).map(item => item.name + '\n' + item.text).join('\n\n') || '暂无运行环境上下文';
    context.append(text);
    root.append(context);
}
