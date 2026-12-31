// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every byte goes through term.js's one input path, so whatever gates it (the stale history view,
// a view-only terminal) gates the bar too.

export const KEYBAR = Object.freeze({
    doubleTap: 400,
    repeatDelay: 400,
    repeatEvery: 50,
    slop: 10,
    // More than iPadOS's shortcut bar (about 55-70), less than any on-screen keyboard (about 160 on
    // a landscape phone). Must match KEYBOARD_MIN in lib/viewport.ts. On a phone less: the
    // dashboard's chrome leaves in the same pass and gives the frame its room.
    keyboard: 150,
    keyboardPhone: 100,
    // A phone's shorter side is under this; a tablet's chrome stays.
    phoneSide: 500,
    // The chrome may leave after the keyboard came, so the frame grows back by less than the
    // keyboard.
    settle: 8,
    minTerminal: 48,
    // The longest the bar waits for a keyboard that goes once the focus has left.
    leave: 500,
    hideQuiet: 1000,
});

export const KEYS = Object.freeze([
    { id: 'esc', label: 'esc', aria: 'Escape', kind: 'key', key: 'Escape', code: 'Escape', keyCode: 27 },
    { id: 'tab', label: 'tab', aria: 'Tab', kind: 'key', key: 'Tab', code: 'Tab', keyCode: 9 },
    { id: 'ctrl', label: 'ctrl', aria: 'Control', kind: 'mod' },
    { id: 'alt', label: 'alt', aria: 'Alt', kind: 'mod' },
    { id: 'left', label: '←', aria: 'Left', kind: 'key', key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, repeat: true, narrow: true, group: true },
    { id: 'down', label: '↓', aria: 'Down', kind: 'key', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, repeat: true, narrow: true },
    { id: 'up', label: '↑', aria: 'Up', kind: 'key', key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, repeat: true, narrow: true },
    { id: 'right', label: '→', aria: 'Right', kind: 'key', key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, repeat: true, narrow: true },
    { id: 'slash', label: '/', aria: 'Slash', kind: 'char', ch: '/', group: true },
    { id: 'bar', label: '|', aria: 'Vertical bar', kind: 'char', ch: '|' },
    { id: 'backslash', label: '\\', aria: 'Backslash', kind: 'char', ch: '\\' },
    { id: 'tilde', label: '~', aria: 'Tilde', kind: 'char', ch: '~' },
    { id: 'hyphen', label: '-', aria: 'Hyphen', kind: 'char', ch: '-' },
    { id: 'underscore', label: '_', aria: 'Underscore', kind: 'char', ch: '_' },
    { id: 'home', label: 'home', aria: 'Home', kind: 'key', key: 'Home', code: 'Home', keyCode: 36, group: true },
    { id: 'end', label: 'end', aria: 'End', kind: 'key', key: 'End', code: 'End', keyCode: 35 },
    { id: 'pgup', label: 'pgup', aria: 'Page up', kind: 'key', key: 'PageUp', code: 'PageUp', keyCode: 33, repeat: true },
    { id: 'pgdn', label: 'pgdn', aria: 'Page down', kind: 'key', key: 'PageDown', code: 'PageDown', keyCode: 34, repeat: true },
    { id: 'find', label: 'find', aria: 'Find', kind: 'action', group: true },
]);

export function barKeys({ find }) {
    return find ? KEYS : KEYS.filter((k) => k.kind !== 'action');
}

// Backspace, Tab, Enter, Escape, and page, end, home and arrow keys: by keyCode, as xterm reads
// them.
const MODDED_KEYS = new Set([8, 9, 13, 27, 33, 34, 35, 36, 37, 38, 39, 40]);

export const MOD_OFF = Object.freeze({ state: 'off', at: -Infinity });

export function modTap(m, now, doubleTap = KEYBAR.doubleTap) {
    if (m.state === 'off') return { state: 'armed', at: now };
    if (m.state === 'armed' && now - m.at <= doubleTap) return { state: 'locked', at: now };
    return { state: 'off', at: now };
}

export function modUsed(m) {
    return m.state === 'armed' ? { state: 'off', at: m.at } : m;
}

// Agrees with xterm's own Ctrl for every key xterm maps, and adds Ctrl+/ (^_) and Ctrl+? (DEL)
// for keyboards without the other keys.
export function ctrlByte(ch) {
    if (typeof ch !== 'string' || ch.length !== 1) return null;
    const c = ch.charCodeAt(0);
    if (c >= 0x40 && c <= 0x7e) return String.fromCharCode(c & 0x1f);
    if (ch === ' ' || ch === '2') return '\x00';
    if (c >= 0x33 && c <= 0x37) return String.fromCharCode(c - 0x33 + 0x1b);
    if (ch === '8' || ch === '?') return '\x7f';
    if (ch === '/') return '\x1f';
    return null;
}

export function withMods(ch, { ctrl = false, alt = false } = {}) {
    const s = ctrl ? (ctrlByte(ch) ?? ch) : ch;
    return alt ? `\x1b${s}` : s;
}

// Data starting with ESC is a key's sequence or xterm's reply to the program: untouched. More than
// one
// code point (an IME or dictation commit) goes as it is and uses the modifiers up.
export function typedWithMods(data, mods) {
    if ((!mods.ctrl && !mods.alt) || data === '' || data.charCodeAt(0) === 0x1b) return { data, used: false };
    const one = [...data].length === 1;
    return { data: one ? withMods(data, mods) : data, used: true };
}

// Without the focus, ref follows the height unless the frame is a whole keyboard shorter: a
// keyboard raised
// for something else stays up as the focus moves here. A frame with no size (a hidden pane) changes
// nothing.
export function keyboardState(s, { width, height, editing }, min = KEYBAR.keyboard) {
    if (s !== null && (width <= 0 || height <= 0)) return s;
    if (!editing) {
        const kept = s !== null && width === s.width && s.ref !== null && s.ref - height >= min;
        return { width, ref: kept ? s.ref : height, low: height, up: false };
    }
    if (s === null || width !== s.width) {
        return s !== null && s.up ? { width, ref: null, low: height, up: true } : { width, ref: height, low: height, up: false };
    }
    if (s.ref === null) {
        const low = Math.min(s.low, height);
        return height - low >= min ? { width, ref: height, low: height, up: false } : { width, ref: null, low, up: true };
    }
    const short = s.ref - height;
    return { width, ref: s.ref, low: Math.min(s.low, height), up: s.up ? short > KEYBAR.settle : short >= min };
}

export function repeater(fire, { delay = KEYBAR.repeatDelay, every = KEYBAR.repeatEvery, timers = globalThis } = {}) {
    let first = null;
    let next = null;
    let fired = 0;
    const stop = () => {
        if (first !== null) timers.clearTimeout(first);
        if (next !== null) timers.clearInterval(next);
        first = null;
        next = null;
    };
    const tick = () => {
        fired++;
        fire();
    };
    return {
        start() {
            stop();
            fired = 0;
            first = timers.setTimeout(() => {
                first = null;
                next = timers.setInterval(tick, every);
                tick();
            }, delay);
        },
        stop,
        get running() {
            return first !== null || next !== null;
        },
        get fired() {
            return fired;
        },
    };
}

function hideIcon(doc) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({
        width: '22', height: '22', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
    })) svg.setAttribute(k, v);
    const rect = doc.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({ x: '2.5', y: '3.5', width: '19', height: '11', rx: '2' })) rect.setAttribute(k, v);
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', 'M6 7h.01M9 7h.01M12 7h.01M15 7h.01M18 7h.01M6 10.5h.01M18 10.5h.01M9 10.5h6M9 18l3 3 3-3');
    svg.append(rect, path);
    return svg;
}

export function mountKeyBar({ term, el, enabled = () => true, onFind = () => {}, find = true, held = () => false, onMod = () => {} }) {
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const ta = term.textarea;
    const coarse = win.matchMedia('(pointer: coarse)');

    const bar = doc.createElement('div');
    bar.className = 'lem-keybar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Terminal keys');
    bar.hidden = true;
    const row = doc.createElement('div');
    row.className = 'lem-keys';
    const buttons = new Map();
    for (const k of barKeys({ find })) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.tabIndex = -1;
        b.className = `lem-key lem-key-${k.kind}${k.narrow ? ' lem-arrow' : ''}${k.group ? ' lem-group' : ''}`;
        b.dataset.key = k.id;
        b.textContent = k.label;
        b.setAttribute('aria-label', k.aria);
        if (k.kind === 'mod') {
            b.setAttribute('aria-pressed', 'false');
            b.dataset.state = 'off';
        }
        buttons.set(b, k);
        row.append(b);
    }
    const hide = doc.createElement('button');
    hide.type = 'button';
    hide.tabIndex = -1;
    hide.className = 'lem-key lem-hide';
    hide.setAttribute('aria-label', 'Hide keyboard');
    hide.append(hideIcon(doc));
    bar.append(row, hide);
    doc.body.append(bar);

    const mods = { ctrl: MOD_OFF, alt: MOD_OFF };
    const on = () => ({ ctrl: mods.ctrl.state !== 'off', alt: mods.alt.state !== 'off' });
    const paint = () => {
        for (const [b, k] of buttons) {
            if (k.kind !== 'mod') continue;
            const s = mods[k.id].state;
            b.dataset.state = s;
            b.setAttribute('aria-pressed', s === 'off' ? 'false' : 'true');
            if (s === 'locked') b.setAttribute('aria-description', 'locked');
            else b.removeAttribute('aria-description');
        }
    };
    const used = () => {
        mods.ctrl = modUsed(mods.ctrl);
        mods.alt = modUsed(mods.alt);
        paint();
    };
    const reset = () => {
        mods.ctrl = MOD_OFF;
        mods.alt = MOD_OFF;
        paint();
    };

    // The bar's own input, which typed() must pass through untouched.
    let sending = false;
    const sendKey = (k, m, shift = false) => {
        sending = true;
        try {
            for (const type of ['keydown', 'keyup']) {
                const e = new win.KeyboardEvent(type, {
                    key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode,
                    ctrlKey: m.ctrl, altKey: m.alt, shiftKey: shift, bubbles: true, cancelable: true,
                });
                // An engine that ignores the legacy members: xterm reads keyCode.
                if (e.keyCode !== k.keyCode) {
                    Object.defineProperty(e, 'keyCode', { get: () => k.keyCode });
                    Object.defineProperty(e, 'which', { get: () => k.keyCode });
                }
                ta.dispatchEvent(e);
            }
        } finally {
            sending = false;
        }
    };
    const sendChar = (ch, m) => {
        sending = true;
        try {
            term.input(withMods(ch, m));
        } finally {
            sending = false;
        }
    };
    const act = (k) => {
        if (held() || leaving !== 0) return;
        if (k.kind === 'key') sendKey(k, on());
        else if (k.kind === 'char') sendChar(k.ch, on());
    };

    // xterm's paste runs inside the paste event's dispatch, after this listener.
    let pasting = false;
    win.addEventListener('paste', () => {
        pasting = true;
        used();
        win.setTimeout(() => { pasting = false; }, 0);
    }, true);

    // The focus has left and the frame has not grown yet: the bar, dead, keeps its room until it
    // does, so the terminal takes one new size for both. Not where the focus left the frame on a
    // tablet: another pane beside this one may have the keys and the keyboard now.
    let leaving = 0;
    const leftNow = () => {
        win.clearTimeout(leaving);
        leaving = 0;
    };

    let press = null;
    let lastTap = -Infinity;
    const rep = repeater(() => {
        if (press !== null) {
            press.repeated = true;
            act(press.k);
        }
    });
    const endPress = () => {
        if (press === null) return;
        press.b.classList.remove('lem-down');
        rep.stop();
        if (press.repeated) used();
        press = null;
    };
    const keepFocus = () => {
        const a = doc.activeElement;
        if (a instanceof win.HTMLTextAreaElement || a instanceof win.HTMLInputElement) return;
        term.focus();
    };
    // Swallow the rest of the hide tap: iOS Safari dispatches its click on a later run-loop turn,
    // onto the grid
    // once the bar is gone, and that focus raises the keyboard again. Capture, on window, ahead of
    // the terminal.
    let quietUntil = 0;
    const quiet = (e) => {
        if (performance.now() >= quietUntil) return;
        if (e.cancelable) e.preventDefault();
        if (e.type !== 'touchend') e.stopPropagation();
    };
    for (const type of ['touchend', 'mousedown', 'mouseup', 'click']) {
        win.addEventListener(type, quiet, { capture: true, passive: false });
    }
    for (const type of ['pointerdown', 'touchstart']) {
        win.addEventListener(type, () => { quietUntil = 0; }, { capture: true, passive: true });
    }
    const tapped = (b, byPointer = false) => {
        if (leaving !== 0) return;
        if (b === hide) {
            reset();
            if (byPointer) quietUntil = performance.now() + KEYBAR.hideQuiet;
            if (doc.activeElement instanceof win.HTMLElement) doc.activeElement.blur();
            return;
        }
        const k = buttons.get(b);
        if (k === undefined || held()) return;
        if (k.kind === 'action') {
            onFind();
            return;
        }
        if (k.kind === 'mod') {
            // It is for what is typed next, not for words still being composed.
            onMod();
            mods[k.id] = modTap(mods[k.id], performance.now());
            paint();
        } else {
            act(k);
            used();
        }
        keepFocus();
    };
    const target = (e) => (e.target instanceof win.Element ? e.target.closest('.lem-key') : null);
    bar.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const b = target(e);
        endPress();
        if (b === null || (e.pointerType === 'mouse' && e.button !== 0)) return;
        const k = buttons.get(b);
        press = { b, k, id: e.pointerId, x: e.clientX, y: e.clientY, repeated: false };
        b.classList.add('lem-down');
        if (k?.repeat) rep.start();
    });
    bar.addEventListener('pointermove', (e) => {
        if (press === null || e.pointerId !== press.id) return;
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) >= KEYBAR.slop) endPress();
    });
    bar.addEventListener('pointerup', (e) => {
        if (press === null || e.pointerId !== press.id) return;
        const { b, repeated } = press;
        endPress();
        lastTap = performance.now();
        if (!repeated) tapped(b, true);
        else if (leaving === 0) keepFocus();
    });
    for (const type of ['pointercancel', 'pointerleave']) {
        bar.addEventListener(type, (e) => {
            if (press !== null && e.pointerId === press.id) endPress();
        });
    }
    // A click with no press before it (a screen reader's activation, a keyboard) acts as a tap.
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    bar.addEventListener('contextmenu', (e) => e.preventDefault());
    bar.addEventListener('selectstart', (e) => e.preventDefault());
    bar.addEventListener('click', (e) => {
        e.preventDefault();
        const b = target(e);
        if (b !== null && performance.now() - lastTap > 600) tapped(b);
    });
    win.addEventListener('blur', endPress);
    doc.addEventListener('visibilitychange', endPress);

    const editing = () => {
        if (!doc.hasFocus()) return false;
        const a = doc.activeElement;
        return (a instanceof win.HTMLTextAreaElement || a instanceof win.HTMLInputElement) && !a.readOnly && !a.disabled;
    };
    let kb = keyboardState(null, { width: win.innerWidth, height: win.visualViewport?.height ?? win.innerHeight, editing: false });
    let shown = false;
    let at = { width: 0, height: 0 };
    // By the window's own events: its blur comes after the field's focusout, where hasFocus() still
    // says yes.
    let away = false;
    const phone = () => Math.min(win.screen.width, win.screen.height) < KEYBAR.phoneSide;
    const update = () => {
        const was = kb.up;
        const before = at;
        const vv = win.visualViewport;
        // In the dashboard's frame the keyboard ends the frame; on a page of its own on iOS it only
        // shrinks the
        // visual viewport, so its offset is the keyboard's top.
        at = { width: win.innerWidth, height: vv ? vv.height : win.innerHeight };
        kb = keyboardState(kb, { ...at, editing: editing() },
            phone() ? KEYBAR.keyboardPhone : KEYBAR.keyboard);
        if (kb.up || at.width !== before.width || at.height !== before.height) leftNow();
        else if (shown && was && (phone() || !away)) {
            leaving = win.setTimeout(() => {
                leaving = 0;
                update();
            }, KEYBAR.leave);
        }
        const pane = doc.body.clientHeight;
        const below = vv ? Math.max(0, Math.round(pane - (vv.offsetTop + vv.height))) : 0;
        const want = enabled() && coarse.matches && (kb.up || leaving !== 0);
        const h0 = held();
        bar.classList.toggle('lem-held', h0);
        if (h0) bar.setAttribute('aria-disabled', 'true');
        else bar.removeAttribute('aria-disabled');
        if (want) {
            bar.hidden = false;
            bar.style.bottom = `${below}px`;
        }
        const h = want ? bar.offsetHeight : 0;
        const show = want && pane - below - h >= KEYBAR.minTerminal;
        bar.hidden = !show;
        if (show) {
            el.style.bottom = `${below + h}px`;
            doc.body.style.setProperty('--lem-keybar-space', `${below + h}px`);
        } else {
            el.style.bottom = '';
            doc.body.style.removeProperty('--lem-keybar-space');
        }
        doc.body.classList.toggle('lem-keybar-on', show);
        if (shown && (!show || leaving !== 0)) {
            endPress();
            reset();
            row.scrollLeft = 0;
        }
        shown = show;
    };
    // focusout comes before the new element has the focus: settle before looking.
    let queued = 0;
    const soon = () => {
        if (queued !== 0) return;
        queued = win.setTimeout(() => {
            queued = 0;
            update();
        }, 0);
    };
    win.addEventListener('resize', update);
    win.visualViewport?.addEventListener('resize', update);
    win.visualViewport?.addEventListener('scroll', update);
    doc.addEventListener('focusin', soon);
    doc.addEventListener('focusout', soon);
    win.addEventListener('focus', () => {
        away = false;
        soon();
    });
    win.addEventListener('blur', () => {
        away = true;
        if (!phone()) leftNow();
        soon();
    });
    coarse.addEventListener?.('change', update);

    return {
        key(e) {
            const m = on();
            if (!e.isTrusted || e.type !== 'keydown' || (!m.ctrl && !m.alt) || e.isComposing
                || e.ctrlKey || e.altKey || e.metaKey || !MODDED_KEYS.has(e.keyCode)) return false;
            e.preventDefault();
            sendKey({ key: e.key, code: e.code, keyCode: e.keyCode }, m, e.shiftKey);
            used();
            return true;
        },
        armed() {
            const m = on();
            return m.ctrl || m.alt;
        },
        typed(data) {
            if (sending || pasting) return data;
            const r = typedWithMods(data, on());
            if (r.used) used();
            return r.data;
        },
        update,
    };
}
