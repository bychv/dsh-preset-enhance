const INTERACTIVE_SKIP_SELECTOR = 'input,select,textarea,a,label,.item-move,.membership';
const HANDLE_SELECTOR = '.item-drag-handle';
const TOUCH_THRESHOLD = 4;
const POINTER_THRESHOLD = 6;
const MAX_X_DRIFT = 24;
/** Move `draggedId` immediately before `beforeId` (or to the end when `beforeId` is null). */
export function reorderPromptOrder(items, draggedId, beforeId) {
    const from = items.findIndex(item => item.identifier === draggedId);
    if (from < 0 || beforeId === draggedId)
        return false;
    let target;
    if (beforeId === null) {
        target = items.length - 1;
    }
    else {
        const to = items.findIndex(item => item.identifier === beforeId);
        if (to < 0)
            return false;
        target = to > from ? to - 1 : to;
    }
    if (target === from)
        return false;
    const [moved] = items.splice(from, 1);
    items.splice(target, 0, moved);
    return true;
}
/** Shift `identifier` by a relative step or jump to the start/end of the order list. */
export function movePromptOrderByDelta(items, identifier, delta) {
    const from = items.findIndex(item => item.identifier === identifier);
    if (from < 0)
        return false;
    const target = delta === 'start'
        ? 0
        : delta === 'end'
            ? items.length - 1
            : Math.max(0, Math.min(items.length - 1, from + delta));
    if (target === from)
        return false;
    const [moved] = items.splice(from, 1);
    items.splice(target, 0, moved);
    return true;
}
function reducedMotion() {
    try {
        return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    }
    catch {
        return false;
    }
}
/** Attach delegated pointer (mouse/pen/touch) and keyboard reordering to a prompt order list container. */
export function attachPromptOrderDrag({ list, getOrder, onCommit, onFocusHandle, }) {
    let activeCancel = null;
    const onPointerDown = (event) => {
        const target = event.target;
        if (!target)
            return;
        const isTouch = event.pointerType === 'touch';
        if (!isTouch && event.button !== 0)
            return;
        if (target.closest?.(INTERACTIVE_SKIP_SELECTOR))
            return;
        const row = target.closest?.('[data-prompt-id]');
        if (!row || row.parentNode !== list || row.dataset?.fixed === '1' || row.dataset?.movable !== '1')
            return;
        const onHandle = !!target.closest?.(HANDLE_SELECTOR);
        // On touch devices, only the explicit drag handle initiates sorting so body swipes keep scrolling naturally.
        if (isTouch && !onHandle)
            return;
        const identifier = row.dataset.promptId;
        if (!identifier)
            return;
        activeCancel?.();
        const order = getOrder();
        const original = [...order];
        const startY = event.clientY;
        const startX = event.clientX;
        const threshold = isTouch ? TOUCH_THRESHOLD : POINTER_THRESHOLD;
        let pointerY = startY;
        let pointerX = startX;
        let lifted = false;
        let gap = null;
        let bounds = null;
        let frame = 0;
        const movableRows = () => Array.from(list.children).filter((node) => node !== row && node.dataset?.movable === '1');
        const update = () => {
            if (!gap || !bounds)
                return;
            row.style.top = `${bounds.top + pointerY - startY}px`;
            const driftX = Math.max(-MAX_X_DRIFT, Math.min(MAX_X_DRIFT, pointerX - startX));
            row.style.left = `${bounds.left + driftX}px`;
            const siblings = movableRows();
            const before = siblings.find(node => {
                const rect = node.getBoundingClientRect();
                return pointerY < rect.top + rect.height / 2;
            }) ?? null;
            const beforeId = before?.dataset?.promptId ?? null;
            const currentPositions = reducedMotion()
                ? null
                : new Map(siblings.map(node => [node, node.getBoundingClientRect().top]));
            const moved = reorderPromptOrder(order, identifier, beforeId);
            if (!moved)
                return;
            if (before)
                list.insertBefore(gap, before);
            else
                list.insertBefore(gap, null);
            if (currentPositions) {
                for (const node of siblings) {
                    const prevTop = currentPositions.get(node);
                    if (prevTop === undefined)
                        continue;
                    const delta = prevTop - node.getBoundingClientRect().top;
                    if (delta) {
                        node.animate?.([{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], { duration: 130, easing: 'ease-out' });
                    }
                }
            }
        };
        const autoScroll = () => {
            if (!lifted)
                return;
            if (list.scrollHeight > list.clientHeight + 1) {
                const viewport = list.getBoundingClientRect();
                const direction = pointerY < viewport.top + 36 ? -1 : pointerY > viewport.bottom - 36 ? 1 : 0;
                if (direction) {
                    list.scrollTop += direction * 9;
                    update();
                }
            }
            else if (typeof window !== 'undefined') {
                const vh = window.innerHeight || 0;
                const direction = pointerY < 48 ? -1 : vh > 0 && pointerY > vh - 48 ? 1 : 0;
                if (direction) {
                    window.scrollBy?.(0, direction * 10);
                    update();
                }
            }
            if (typeof requestAnimationFrame === 'function')
                frame = requestAnimationFrame(autoScroll);
        };
        const lift = () => {
            lifted = true;
            bounds = row.getBoundingClientRect();
            gap = document.createElement('div');
            gap.className = 'item-drag-placeholder';
            gap.style.height = `${bounds.height}px`;
            list.insertBefore(gap, row);
            document.body.append(row);
            row.classList.add('is-dragging');
            row.style.width = `${bounds.width}px`;
            row.style.height = `${bounds.height}px`;
            row.style.top = `${bounds.top}px`;
            row.style.left = `${bounds.left}px`;
            document.body.classList?.add('is-prompt-dragging');
            row.setPointerCapture?.(event.pointerId);
            if (isTouch)
                try {
                    navigator.vibrate?.(10);
                }
                catch { }
            if (typeof requestAnimationFrame === 'function')
                frame = requestAnimationFrame(autoScroll);
        };
        const onMove = (e) => {
            if (e.pointerId !== event.pointerId)
                return;
            pointerY = e.clientY;
            pointerX = e.clientX;
            if (!lifted && Math.hypot(pointerY - startY, pointerX - startX) < threshold)
                return;
            e.preventDefault();
            if (!lifted)
                lift();
            update();
        };
        const finish = (cancelled, commit = true) => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('blur', onBlur);
            window.removeEventListener('keydown', onKey);
            activeCancel = null;
            if (!lifted)
                return;
            if (typeof cancelAnimationFrame === 'function' && frame)
                cancelAnimationFrame(frame);
            if (cancelled)
                order.splice(0, order.length, ...original);
            const changed = !cancelled && order.some((item, index) => item !== original[index]);
            row.releasePointerCapture?.(event.pointerId);
            gap?.replaceWith(row);
            row.classList.remove('is-dragging');
            row.removeAttribute?.('style');
            document.body.classList?.remove('is-prompt-dragging');
            // Suppress only the synthetic click fired right after releasing a lifted drag.
            const suppress = (clickEvent) => {
                clickEvent.preventDefault();
                clickEvent.stopPropagation();
            };
            window.addEventListener('click', suppress, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', suppress, true), 0);
            if (commit && changed)
                onCommit(identifier);
        };
        const onUp = (e) => {
            if (e.pointerId === event.pointerId)
                finish(false);
        };
        const onCancel = (e) => {
            if (e.pointerId === undefined || e.pointerId === event.pointerId)
                finish(true);
        };
        const onBlur = () => finish(true);
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                finish(true);
            }
        };
        activeCancel = () => finish(true, false);
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('blur', onBlur);
        window.addEventListener('keydown', onKey);
    };
    const onKeyDown = (event) => {
        const target = event.target;
        const handle = target?.closest?.(HANDLE_SELECTOR);
        if (!handle)
            return;
        const row = handle.closest?.('[data-prompt-id]');
        if (!row || row.parentNode !== list || row.dataset?.fixed === '1' || row.dataset?.movable !== '1')
            return;
        const identifier = row.dataset.promptId;
        if (!identifier)
            return;
        let delta = null;
        if (event.key === 'ArrowUp')
            delta = -1;
        else if (event.key === 'ArrowDown')
            delta = 1;
        else if (event.key === 'Home')
            delta = 'start';
        else if (event.key === 'End')
            delta = 'end';
        if (delta === null)
            return;
        event.preventDefault();
        if (!movePromptOrderByDelta(getOrder(), identifier, delta))
            return;
        onCommit(identifier);
        onFocusHandle?.(identifier);
    };
    list.addEventListener('pointerdown', onPointerDown);
    list.addEventListener('keydown', onKeyDown);
    return () => {
        activeCancel?.();
        list.removeEventListener('pointerdown', onPointerDown);
        list.removeEventListener('keydown', onKeyDown);
    };
}
