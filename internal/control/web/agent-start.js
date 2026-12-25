// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Starts a coding agent in the terminal the dashboard has just made for a new session, and holds the
// session's first message until one is linked. What is typed is one of the lines below, whole
// and fixed: the folder is where the shell was started, and the message goes over the session's own
// stream, so nothing anyone wrote is ever read by a shell.

import { plain } from './paths.js';

const LINES = new Map([
    ['claude-code', new Map([['start', 'claude\r'], ['resume', 'claude --resume\r']])],
    ['opencode', new Map([['start', 'opencode\r'], ['resume', 'opencode -c\r']])],
]);
export const START = Object.freeze({ plugin: 5_000, prompt: 10_000 });

// Without these a session of Claude Code never reaches this page.
const NEEDS_PLUGIN = new Set(['not_installed', 'broken']);

// The shell's line editor waits: it takes a paste as one. whole: the screen is no half-drawn past.
export const atPrompt = ({ buffer, modes }, whole) => whole && buffer.active.type === 'normal' && modes.bracketedPasteMode;

// Whether anything came to the prompt line since it first showed. The page sees its own keys only:
// what another tab or a guest types reaches it as output, as does a shell that draws its prompt
// anew. The two cannot be told apart, so either counts.
export class PromptLine {
    first = null;
    echoed = new Set();
    is = false;

    changed(term, whole) {
        if (this.is || !whole || term.buffer.active.type !== 'normal') return this.is;
        const { before, after } = cursorLine(term.buffer.active);
        if (before.trim() === '' && after === '') return false;
        if (!atPrompt(term, whole)) {
            if (this.first === null) this.echoed.add(before);
        // Typed before there was a prompt, the terminal shows it once by itself and the shell
        // again behind its prompt. In between zsh writes a line of its own.
        } else if (this.first === null) {
            this.first = { before, after };
            this.is = [...this.echoed].some((e) => e.trim() !== '' && e !== before && before.endsWith(e));
        // A shell clears what it shows at the right end to draw it again; typing clears nothing.
        } else this.is = before !== this.first.before || (after !== '' && after !== this.first.after);
        return this.is;
    }
}

// The line as the shell wrote it, over as many rows as it wraps to, on either side of the cursor.
function cursorLine(active) {
    let y = active.baseY + active.cursorY;
    const row = active.getLine(y)?.translateToString() ?? '';
    let before = row.slice(0, active.cursorX);
    while (active.getLine(y)?.isWrapped === true) before = (active.getLine(--y)?.translateToString() ?? '') + before;
    return { before, after: row.slice(active.cursorX).trim() };
}

/**
 * agent: whose lines they are; one that is not here has none, and nothing is typed. name: what it is called.
 * what: 'hold' is before it is known whose: nothing is typed, and another follows with the agent's.
 * again: a page before this one was told to start it, and its word of what was typed there may be
 * lost with it. So this one types nothing, offers nothing that would, and says what to type; the
 * message is written in the session's box for the user to send. touched: the user
 * has typed here already.
 * host: opened() the user's own typing stream is open; asks() that stream offers the plugin's
 * question; ask() what asks it, null while it loads; agent() that stream offers the agent's;
 * prompt() the shell's line editor waits on the normal screen; changed() something came to its line; held() the user has
 * words on their way there, composed or dictated; full() a program has the whole screen; type(line); show(what) draws the strip, null for none; told(is) 'typed' as
 * anything is typed, 'done' as nothing is held any more.
 * at: 'held' (no agent yet), 'plugin' (is it there), 'asking' (its question is open), 'prompt', 'typed' or 'late'.
 */
export class AgentStart {
    constructor({ host, agent, name, what, text, again = false, touched = false, later = setTimeout, cancel = clearTimeout }) {
        this.host = host;
        this.name = name;
        this.line = LINES.get(agent)?.get(what);
        // The question about the plugin is Claude Code's alone (agent-ask.js).
        this.asksPlugin = agent === 'claude-code';
        this.text = text;
        this.later = (fn, ms) => later(fn, ms);
        this.cancel = (t) => cancel(t);
        this.at = what === 'hold' ? 'held' : this.line === undefined ? 'typed' : again ? 'late' : 'plugin';
        this.again = again;
        this.timer = 0;
        this.asked = false;
        this.touched = false;
        this.own = false;
        this.over = false;
        this.state = '';
        this.drawn = '';
        if (touched) this.typed();
        this.show();
        this.step();
    }

    // Something it waits for may have come.
    step() {
        if (this.over) return;
        const { host } = this;
        if (host.changed()) this.taken();
        this.show();
        if (!host.opened()) return;
        if (this.at === 'plugin') {
            if (this.timer === 0) this.timer = this.later(() => this.goOn(), START.plugin);
            if (!this.asksPlugin || !host.asks()) this.goOn();
            else if (!this.asked && host.ask() !== null) {
                this.asked = true;
                this.find((state) => {
                    if (this.at !== 'plugin') return;
                    if (NEEDS_PLUGIN.has(state)) {
                        this.go('asking');
                        host.ask().open();
                    } else this.goOn();
                });
            }
        } else if (this.at === 'prompt' && host.prompt()) {
            if (host.held()) this.go('late');
            else this.type();
        }
    }

    find(then) {
        this.host.ask().stream.ask('state').then((a) => a.state, () => '').then((state) => {
            this.state = state;
            then(state);
        });
    }

    // The question about the plugin was answered, or left.
    answered() {
        if (this.at === 'asking') this.find(() => { if (this.at === 'asking') this.goOn(); });
    }

    go(at) {
        this.cancel(this.timer);
        this.timer = 0;
        this.at = at;
        this.show();
    }

    goOn() {
        this.go('prompt');
        this.timer = this.later(() => this.late(), START.prompt);
        this.step();
    }

    late() {
        if (this.at !== 'prompt') return;
        if (this.host.opened()) this.go('late');
        else this.timer = this.later(() => this.late(), START.prompt);
    }

    // The user typed here.
    typed() {
        this.own = true;
        this.taken();
        this.show();
    }

    // Someone's words may be on the line: from here on this one could end up behind them.
    taken() {
        if (this.at === 'typed' || this.touched) return;
        this.touched = true;
        this.host.told('typed');
        if (this.at !== 'held') this.go('late');
    }

    // Once, whatever becomes of it: the same line typed twice could be an answer to a question.
    type() {
        if (this.host.changed()) this.taken();
        if (this.at === 'typed' || this.at === 'held' || this.touched || !this.host.opened()) return;
        this.go('typed');
        // First: a page loaded after this one must never take the line for not typed.
        this.host.told('typed');
        this.host.type(this.line);
    }

    press() {
        if (this.startable) this.type();
    }

    get sends() { return !this.again; }

    get startable() { return this.at === 'late' && !this.again && !this.touched && this.host.opened() && !this.host.held() && !this.host.full(); }

    // Whose it is was known, and something was typed.
    get begun() { return this.at !== 'held' && (this.at === 'typed' || this.touched); }

    // Another takes its place.
    drop() {
        this.cancel(this.timer);
        this.at = 'typed';
        this.over = true;
    }

    end() {
        this.drop();
        this.host.show(null);
        this.host.told('done');
    }

    show() {
        if (this.over) return;
        const waits = this.at === 'typed';
        const cannot = waits && this.host.opened() && (!this.host.agent() || NEEDS_PLUGIN.has(this.state));
        const late = this.again && !this.own ? `Type ${this.line?.trim()} to start` : `${this.name} was not started`;
        const label = this.at === 'held' ? 'Starting…' : !waits ? (this.at === 'late' ? late : `Starting ${this.name}`)
            : this.state === 'no_claude' ? 'Claude Code was not found'
                : cannot ? 'Message not sent' : `Waiting for ${this.name}`;
        const shown = this.text !== '' || this.at === 'held' || this.at === 'late' || (waits && this.state === 'no_claude');
        const { startable } = this;
        const drawn = `${shown} ${label} ${startable}`;
        if (drawn === this.drawn) return;
        this.drawn = drawn;
        this.host.show(shown ? { label, name: this.name, text: this.text, startable } : null);
    }
}

// The strip under the terminal's grid, which gives up a row's height for it: it covers none of
// what the shell or the agent asks there.
export function startStrip({ start, copy, dismiss }) {
    const make = (tag, cls) => {
        const n = document.createElement(tag);
        n.className = cls;
        return n;
    };
    const root = make('div', 'lem-start');
    const label = make('span', 'lem-start-label');
    label.setAttribute('role', 'status');
    const words = make('span', 'lem-start-text');
    const button = (text, press) => {
        const b = make('button', '');
        b.type = 'button';
        b.textContent = text;
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => { if (e.isTrusted) press(); });
        return b;
    };
    const starts = button('', start);
    const copies = button('Copy', copy);
    copies.setAttribute('aria-label', 'Copy message');
    root.append(label, words, starts, copies, button('Dismiss', dismiss));
    root.hidden = true;
    document.body.append(root);
    return (what) => {
        root.hidden = what === null;
        document.body.classList.toggle('lem-starting', what !== null);
        if (what === null) return;
        label.textContent = what.label;
        words.textContent = plain(what.text);
        starts.textContent = `Start ${what.name}`;
        starts.hidden = !what.startable;
        copies.hidden = what.text === '';
    };
}
