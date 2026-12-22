// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Starts Claude Code in the terminal the dashboard has just made for a new session, and holds the
// session's first message until one is linked. What is typed is one of the two lines below, whole
// and fixed: the folder is where the shell was started, and the message goes over the session's own
// stream, so nothing anyone wrote is ever read by a shell.

import { plain } from './agent-box.js';

const LINES = Object.freeze({ start: 'claude\r', resume: 'claude --resume\r' });
export const START = Object.freeze({ plugin: 5_000, prompt: 10_000 });

// Without these a session of Claude Code never reaches this page.
const NEEDS_PLUGIN = new Set(['not_installed', 'broken']);

/**
 * host: opened() the user's own typing stream is open; asks() that stream offers the plugin's
 * question; ask() what asks it, null while it loads; agent() that stream offers the agent's;
 * prompt() the shell's line editor waits on the normal screen; full() a program has the whole
 * screen; type(line); show(what) draws the strip, null for none; ended() nothing is held any more.
 * at: 'plugin' (is it there), 'asking' (its question is open), 'prompt', 'typed' or 'late'.
 */
export class AgentStart {
    constructor({ host, what, text, later = setTimeout, cancel = clearTimeout }) {
        this.host = host;
        this.what = what;
        this.text = text;
        this.later = (fn, ms) => later(fn, ms);
        this.cancel = (t) => cancel(t);
        this.at = Object.hasOwn(LINES, what) ? 'plugin' : 'typed';
        this.timer = 0;
        this.asked = false;
        this.touched = false;
        this.state = '';
        this.show();
        this.step();
    }

    // Something it waits for may have come.
    step() {
        const { host } = this;
        if (!host.opened()) return;
        if (this.at === 'plugin') {
            if (this.timer === 0) this.timer = this.later(() => this.goOn(), START.plugin);
            if (!host.asks()) this.goOn();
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
        } else if (this.at === 'prompt' && host.prompt()) this.type();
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

    // The user typed first: from here on the line could end up behind theirs.
    typed() {
        if (this.at === 'typed') return;
        this.touched = true;
        this.go('late');
    }

    // Once, whatever becomes of it: the same line typed twice could be an answer to a question.
    type() {
        if (this.at === 'typed' || !this.host.opened()) return;
        this.go('typed');
        this.host.type(LINES[this.what]);
    }

    get startable() { return this.at === 'late' && !this.touched && !this.host.full(); }

    end() {
        this.cancel(this.timer);
        this.at = 'typed';
        this.host.show(null);
        this.host.ended();
    }

    show() {
        const waits = this.at === 'typed';
        const cannot = waits && this.host.opened() && (!this.host.agent() || NEEDS_PLUGIN.has(this.state));
        const label = !waits ? (this.at === 'late' ? 'Claude was not started' : 'Starting Claude')
            : this.state === 'no_claude' ? 'Claude Code was not found'
                : cannot ? 'Message not sent' : 'Waiting for Claude';
        const shown = this.text !== '' || this.at === 'late' || (waits && this.state === 'no_claude');
        this.host.show(shown ? { label, text: this.text, startable: this.startable } : null);
    }
}

// The strip under the terminal's grid, which gives up a row's height for it: it covers none of
// what the shell or Claude asks there.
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
    const starts = button('Start Claude', start);
    const copies = button('Copy', copy);
    copies.setAttribute('aria-label', 'Copy message');
    root.append(label, words, starts, copies, button('Dismiss', dismiss));
    root.hidden = true;
    document.body.append(root);
    return (what) => {
        root.hidden = what === null;
        document.body.classList.toggle('lem-starting', what !== null);
        if (what === null) return;
        if (label.textContent !== what.label) label.textContent = what.label;
        words.textContent = plain(what.text);
        starts.hidden = !what.startable;
        copies.hidden = what.text === '';
    };
}
