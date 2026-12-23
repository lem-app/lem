// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asks whether Lem's plugin may go into this machine's Claude Code, or come out of it: shows the
// file and the lines that would change, as the engine says them, and passes a person's yes back
// with the digest of exactly that. The engine decides who may ask and what is written.
// Paths and settings are text from another machine: text nodes only, and what hides or reorders
// text shows as U+FFFD.

import { FLAG_FIN, FLAG_SYN } from './connection.js';

export const ASK = Object.freeze({ settle: 500, maxBytes: 256 * 1024 });

const HIDDEN = /[\x00-\x1f\x7f-\x9f\xad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udfff]/g;
export const plainText = (s) => s.replace(HIDDEN, '\ufffd');

const STATES = new Set(['no_claude', 'not_installed', 'installed', 'outdated', 'broken']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string';

// The engine's answer, or null for anything that is not one: what is shown and agreed to must be
// whole.
export function setupAnswer(text) {
    let v;
    try {
        v = JSON.parse(text);
    } catch (e) {
        return null;
    }
    if (!isObject(v) || !STATES.has(v.state) || ![v.why, v.claude, v.error].every((x) => x === undefined || isText(x))) return null;
    if (v.plan === undefined) return v;
    const p = v.plan;
    const ok = isObject(p) && ['install', 'remove'].includes(p.action) && isText(p.settings) && isText(p.folder)
        && (p.target === undefined || isText(p.target)) && isText(p.digest) && /^[0-9a-f]{64}$/.test(p.digest)
        && Array.isArray(p.changes) && p.changes.every((c) => isObject(c) && Array.isArray(c.path) && c.path.length === 2 && c.path.every(isText));
    return ok ? v : null;
}

// What changes in the settings, as rows [mark, text]: '+' comes, '-' goes, ' ' is where.
export function changeRows(changes) {
    const entry = (key, v) => `${JSON.stringify(key)}: ${JSON.stringify(v, null, 2)}`.split('\n').map((l) => `  ${l}`);
    return changes.flatMap(({ path: [outer, key], old, new: now }) => [
        [' ', `${JSON.stringify(outer)}: {`],
        ...(old === undefined ? [] : entry(key, old).map((l) => ['-', l])),
        ...(now === undefined ? [] : entry(key, now).map((l) => ['+', l])),
        [' ', '}'],
    ]).map(([mark, l]) => [mark, plainText(l)]);
}

// Why nothing was done, by the engine's code.
export function setupFailure(code) {
    switch (code) {
    case 'busy': return 'Another change to the plugin is under way. Try again in a moment.';
    case 'no_claude': return 'Claude Code was not found on this machine.';
    case 'old_claude': return 'Claude Code on this machine is too old for the Agent view. Update Claude Code, then open this again.';
    case 'not_installed': return 'The plugin is not installed.';
    case 'settings_invalid': return "Claude Code's settings file is not plain JSON, so Lem leaves it alone. A comment or a stray comma is enough.";
    case 'settings_unsafe': return "Claude Code's settings file is read-only, or not a plain file of yours alone, so Lem leaves it alone.";
    case 'conflict': return "Claude Code's settings already have something else called lem.";
    case 'not_found': return 'The Agent view is not available in this terminal.';
    case 'disconnected': return 'The connection dropped. This goes on once it is back.';
    default: return 'This did not work. On the machine, lem plugin says what is there.';
    }
}

const BROKEN = {
    off: 'The plugin is switched off in Claude Code.',
    settings: "Claude Code's settings cannot be read, or name only part of the plugin.",
    files: "The plugin's files are missing or were changed.",
    record: 'The plugin is there, and Lem has no record of adding it.',
};
const DROPPED = 'The connection dropped, so the change may have been made. What is there shows here once the connection is back.';
const DONE = { Add: 'Added', Update: 'Updated', 'Turn on': 'Turned on', Repair: 'Repaired' };
const WHAT = 'This plugin for Claude Code shows its sessions in Lem as a conversation.';
const RESTART = 'If Claude Code was already running, type /exit, then run claude --continue in the same terminal.';

// A yes is one press by a person who can have read what is shown: begun, not only ended, once it
// had been there for a moment, by no script, and not a key still held from before. By the time of
// the press itself: its event comes late where the page is busy.
export class PressGuard {
    constructor() {
        this.began = null;
        this.hidden();
    }

    // A press that is still down then stays one begun too soon, however late it is let go.
    hidden() {
        this.at = Infinity;
        if (this.began !== null) this.began = -Infinity;
    }

    shown(at) { this.at = at; }

    // False for a key held down, whose click must not come.
    key(e) {
        if (e.key !== 'Enter' && e.key !== ' ') return true;
        if (e.repeat) return false;
        this.press(e);
        return true;
    }

    press(e) {
        if (e.isTrusted) this.began = e.timeStamp;
    }

    click(e) {
        const began = this.began ?? e.timeStamp;
        this.began = null;
        return e.isTrusted === true && began - this.at >= ASK.settle;
    }
}

const codeError = (code) => Object.assign(new Error(code), { code });

// The page's end of the "agent-setup" stream: one ask a stream, an empty SYN, the answer's JSON
// as DATs, a FIN; a reset says why not.
export class SetupStream {
    constructor(resource) {
        this.resource = resource;
        this.open = new Map();
        this.swsp = null;
    }

    owns(id) { return this.open.has(id); }

    ask(what, digest) {
        const swsp = this.swsp;
        if (swsp === null) return Promise.reject(codeError('disconnected'));
        const id = swsp.newStreamId();
        return new Promise((resolve, reject) => {
            this.open.set(id, { swsp, parts: [], got: 0, resolve, reject });
            swsp.openCredit(id);
            const syn = { type: 'agent-setup', resource: this.resource(), do: what, ...(digest === undefined ? {} : { digest }) };
            if (!swsp.send(id, FLAG_SYN, JSON.stringify(syn))) this.fail(id, 'disconnected');
        });
    }

    onFrame(f) {
        const s = this.open.get(f.streamId);
        s.swsp.onArrived(f, true);
        if (!(f.flags & FLAG_SYN) && f.payload.byteLength > 0) {
            s.got += f.payload.byteLength;
            if (s.got > ASK.maxBytes) {
                s.swsp.resetStream(f.streamId, 'cancelled', 'setup stopped');
                this.fail(f.streamId, 'failed');
                return;
            }
            s.parts.push(new Uint8Array(f.payload));
        }
        if (!(f.flags & FLAG_FIN)) return;
        const all = new Uint8Array(s.got);
        let at = 0;
        for (const p of s.parts) {
            all.set(p, at);
            at += p.byteLength;
        }
        const answer = setupAnswer(new TextDecoder().decode(all));
        if (answer === null) this.fail(f.streamId, 'failed');
        else this.end(f.streamId).resolve(answer);
    }

    onReset(id, code) { this.fail(id, code || 'failed'); }

    end(id) {
        const s = this.open.get(id);
        this.open.delete(id);
        s.swsp.dropCredit(id);
        return s;
    }

    fail(id, code) { this.end(id).reject(codeError(code)); }

    endAll() {
        this.swsp = null;
        for (const id of [...this.open.keys()]) this.fail(id, 'disconnected');
    }
}

const make = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls !== '') n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
};

/**
 * host: resource() the terminal's id; offer(on) tells the dashboard whether there is something to
 * ask about; closed() gives the keys back; gone() that the question is no longer open.
 */
export class AgentAsk {
    constructor({ host }) {
        this.host = host;
        this.stream = new SetupStream(host.resource);
        this.guard = new PressGuard();
        this.asks = false;
        this.armed = 0;
        this.acting = false;
        this.lost = false;
        this.offered = false;
        this.turn = 0;
        this.box = make('dialog', 'lem-ask');
        this.box.tabIndex = -1;
        this.box.setAttribute('aria-label', 'Agent view');
        // One element for the dialog's life: a screen reader reads out what changes in it, not one
        // that arrives with its words.
        this.body = make('div', 'lem-ask-body');
        this.body.id = 'lem-ask-body';
        this.body.setAttribute('role', 'status');
        this.box.setAttribute('aria-describedby', this.body.id);
        this.foot = make('div', 'lem-ask-foot');
        this.box.append(make('h2', '', 'Agent view'), this.body, this.foot);
        this.box.addEventListener('close', () => {
            this.gone();
            if (document.hasFocus()) this.host.closed();
        });
        this.box.addEventListener('cancel', (e) => {
            e.preventDefault();
            this.leave();
        });
        document.addEventListener('visibilitychange', () => {
            if (this.asks) this.arm();
        });
        // In the capture: before any button's own.
        this.box.addEventListener('keydown', (e) => {
            if (!this.guard.key(e)) e.preventDefault();
            if (e.key === 'Escape') {
                e.preventDefault();
                this.leave();
            }
        }, true);
        this.box.addEventListener('pointerdown', (e) => this.guard.press(e), true);
        document.body.append(this.box);
        // Ahead of the question, which then opens in the user's own press. Without it the words are
        // all there.
        const css = make('link', '');
        css.rel = 'stylesheet';
        css.href = new URL('./agent-ask.css', import.meta.url).href;
        document.head.append(css);
    }

    // The user's own way out. A change that is on its way has an answer, and the dialog stays for it.
    leave() {
        if (!this.acting) this.shut();
    }

    // Never by close(): it gives the keys back to what had them, though that may be the terminal
    // and an agent have begun to ask in it, or the user be typing in another page.
    shut() {
        if (!this.box.open) return;
        this.box.remove();
        this.box.removeAttribute('open');
        document.body.append(this.box);
        this.gone();
        if (document.hasFocus()) this.host.closed();
    }

    gone() {
        this.turn++;
        this.draw([], []);
        this.acting = false;
        this.lost = false;
        this.host.gone?.();
    }

    get keys() { return this.box.open; }
    owns(node) { return this.box.open && this.box.contains(node); }

    focus() {
        if (!this.box.contains(document.activeElement)) this.take();
    }

    // Onto the dialog, never a button: a key on its way presses nothing, and one that is disabled
    // swallows keys. Only where this page has the keys already: while the user types in another,
    // it would take them from there. It gets them when the user is back (term.js).
    take() {
        if (document.hasFocus()) this.box.focus({ preventScroll: true });
    }

    look(theme) {
        const n = parseInt(theme.background.slice(1), 16);
        const light = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 140;
        for (const [k, v] of Object.entries({ bg: theme.background, text: theme.foreground, green: theme.green, red: theme.red, ink: light ? '#000000' : '#ffffff' })) {
            this.box.style.setProperty(`--lem-ask-${k}`, v);
        }
    }

    // A connection whose engine takes these asks: the menu has the entry where Claude Code is.
    connect(swsp) {
        this.stream.swsp = swsp;
        this.stream.ask('state').then((a) => this.offer(a.state !== 'no_claude'), () => this.offer(false));
        if (this.lost) void this.begin();
    }

    offer(on) {
        if (on === this.offered) return;
        this.offered = on;
        this.host.offer(on);
    }

    disconnect() { this.stream.endAll(); }

    // This terminal's page may not ask, or no longer.
    stop() {
        this.disconnect();
        this.offer(false);
        this.shut();
    }

    // From when the question can be seen: the second frame comes once the first is on the screen,
    // and none while the page is hidden.
    arm() {
        const n = ++this.armed;
        this.guard.hidden();
        if (document.visibilityState !== 'visible') return;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (n === this.armed && document.visibilityState === 'visible') this.guard.shown(performance.now());
        }));
    }

    open() {
        if (this.box.open) return;
        this.box.showModal();
        this.draw([], []);
        void this.begin();
    }

    // Whatever is asked, only the latest is drawn, and only while the dialog is the same one.
    async run(what, digest) {
        const turn = ++this.turn;
        this.box.setAttribute('aria-busy', 'true');
        this.take();
        for (const b of this.foot.children) b.disabled = this.acting || b.dataset.acts === '';
        let answer;
        try {
            answer = await this.stream.ask(what, digest);
        } catch (e) {
            answer = { state: 'not_installed', error: e.code ?? 'failed' };
        }
        if (turn !== this.turn || !this.box.open) return null;
        this.box.removeAttribute('aria-busy');
        this.lost = answer.error === 'disconnected';
        return answer;
    }

    async begin() {
        const a = await this.run('state');
        if (a === null) return;
        if (a.error !== undefined) {
            this.say(setupFailure(a.error));
            return;
        }
        const remove = ['Remove…', () => this.plan('remove')];
        switch (a.state) {
        case 'no_claude':
            this.say(setupFailure('no_claude'));
            break;
        case 'installed':
            this.draw([WHAT, 'It is installed.', RESTART], [remove]);
            break;
        case 'outdated':
            this.draw([WHAT, 'The one on this machine is from another version of Lem Engine.'], [remove, ['Update…', () => this.plan('install')]]);
            break;
        case 'broken':
            this.draw([WHAT, BROKEN[a.why] ?? BROKEN.files], [remove, [a.why === 'off' ? 'Turn on…' : 'Repair…', () => this.plan('install')]]);
            break;
        default:
            void this.plan('install');
        }
    }

    async plan(action, changed = false) {
        const a = await this.run(`plan-${action}`);
        if (a === null) return;
        const p = a.plan;
        if (a.error !== undefined || p === undefined || p.action !== action) {
            this.say(setupFailure(a.error ?? 'failed'));
            return;
        }
        const install = action === 'install';
        const parts = [];
        if (changed) parts.push('Something changed meanwhile, and nothing was written. This is what would change now.');
        parts.push(install ? WHAT : 'This takes the plugin out of Claude Code.');
        if (p.changes.length === 0) {
            parts.push("Claude Code's settings stay as they are.");
        } else {
            const where = make('p', 'lem-ask-file');
            where.append(p.creates === true ? 'New file ' : 'In ', this.path(p.settings));
            if (p.target !== undefined) where.append(', a link to ', this.path(p.target));
            const pre = make('pre', 'lem-ask-lines');
            for (const [mark, text] of changeRows(p.changes)) {
                const row = make('div', mark === '+' ? 'lem-ask-in' : mark === '-' ? 'lem-ask-out' : '', `${mark} ${text}`);
                // What wraps goes on under the line's own text: never in the marks' column, where
                // it would read as a line of its own.
                row.style.setProperty('--in', String(2 + Math.min(text.search(/\S|$/), 12)));
                pre.append(row);
            }
            parts.push(where, pre);
            if (p.deletes === true) parts.push('Nothing else is in the file, so it goes too.');
        }
        const folder = make('p', 'lem-ask-file');
        folder.append(install ? 'The plugin goes into ' : 'Deleted: ', this.path(p.folder));
        parts.push(folder);
        const label = !install ? 'Remove' : a.state === 'outdated' ? 'Update' : a.state !== 'broken' ? 'Add' : a.why === 'off' ? 'Turn on' : 'Repair';
        this.draw(parts, [[label, (e) => {
            if (this.guard.click(e)) void this.act(action, p.digest, DONE[label]);
        }]], 'Cancel');
        this.asks = true;
        this.arm();
    }

    async act(action, digest, done) {
        this.acting = true;
        const a = await this.run(action, digest);
        if (a === null) return;
        this.acting = false;
        if (this.lost) {
            this.say(DROPPED);
        } else if (a.error === 'changed') {
            void this.plan(action, true);
        } else if (a.error !== undefined) {
            this.say(setupFailure(a.error));
        } else if (action === 'remove') {
            this.draw(['Removed. New Claude Code sessions no longer show up in the Agent view.',
                'Restart any running Claude Code sessions to finish removing the plugin.'], []);
        } else {
            this.draw([`${done}. New Claude Code sessions show up in the Agent view.`,
                RESTART,
                "If an organization manages Claude Code's settings, they can still block it."], []);
        }
    }

    path(s) { return make('bdi', 'lem-ask-path', plainText(s)); }
    say(text) { this.draw([text], []); }

    draw(parts, actions, leave = 'Close') {
        this.asks = false;
        this.armed++;
        this.guard.hidden();
        this.body.replaceChildren(...parts.map((p) => (typeof p === 'string' ? make('p', '', p) : p)));
        const button = (text, press, acts) => {
            const b = make('button', '', text);
            b.type = 'button';
            if (acts) b.dataset.acts = '';
            b.addEventListener('click', press);
            return b;
        };
        this.foot.replaceChildren(button(leave, () => this.leave(), false), ...actions.map(([text, press]) => button(text, press, true)));
        if (this.box.open) this.take();
    }
}
