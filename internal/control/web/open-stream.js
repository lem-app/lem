// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The page's end of the "open" stream: the web pages the terminal's programs ask to have opened.
// Nothing opens here: each address is checked and posted to the dashboard (open_ask), which checks
// it again and asks the user, and what it answers goes back to the engine. Nothing is stored or
// logged: an address may hold a secret. A sign-in that returns to the machine stays asked, whatever
// becomes of the stream, until the dashboard has its end: the user is at it in another tab, and this
// page may sleep. The address it ended on goes to the engine alone.

import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from './connection.js';
import { openAddress, returnedAddress } from './lem-wire.js';

// line: characters of one ask. asks: how many wait for the dashboard's last word at once. settleMs:
// how long one is kept back, as a page that slept gets an ask and its withdrawal together.
export const OPENS = Object.freeze({ line: 64 << 10, asks: 16, settleMs: 50 });

const ID = /^[0-9a-f]{32}$/;

// One line's ask, or what became of a return, or null for a line that is neither.
export function openLine(line) {
    let v = null;
    try {
        v = JSON.parse(line);
    } catch (e) {
    }
    return v !== null && typeof v === 'object' && typeof v.id === 'string' && ID.test(v.id)
        ? typeof v.returned === 'boolean' ? { id: v.id, returned: v.returned } : { id: v.id, url: v.url } : null;
}

export class OpenStream {
    constructor({ resource, post }) {
        this.resource = resource;
        this.post = post;
        this.s = null;
        // By id: the timer an ask is kept back by, 0 once it was posted.
        this.asks = new Map();
        // By id: a sign-in the dashboard was posted, with where it returns to, and whether an address
        // it ended on is on its way.
        this.signIns = new Map();
    }

    owns(id) { return this.s !== null && this.s.id === id; }

    // The connection the terminal is on now.
    connect(swsp) {
        if (this.s?.swsp === swsp) return;
        this.drop();
        const id = swsp.newStreamId();
        this.s = { id, swsp, text: new TextDecoder(), line: '' };
        swsp.openCredit(id);
        if (!swsp.send(id, FLAG_SYN, JSON.stringify({ type: 'open', resource: this.resource(), v: 1 }))) this.drop();
    }

    // The stream is gone, and what it asked with it: an answer still to come goes nowhere.
    drop() {
        this.s?.swsp.dropCredit(this.s.id);
        this.s = null;
        for (const timer of this.asks.values()) clearTimeout(timer);
        this.asks.clear();
        // What became of it is said on that stream alone: the terminal shows it.
        for (const [id, { sent }] of this.signIns) if (sent) this.over(id);
    }

    close(why = 'no longer read') {
        const s = this.s;
        this.drop();
        s?.swsp.resetStream(s.id, 'cancelled', why);
    }

    onFrame(f) {
        const s = this.s;
        if (s === null || f.streamId !== s.id) return;
        s.swsp.onArrived(f, true);
        if (!(f.flags & FLAG_SYN) && f.payload.byteLength > 0) {
            const parts = (s.line + s.text.decode(new Uint8Array(f.payload), { stream: true })).split('\n');
            s.line = parts.pop();
            const asks = parts.map((line) => (line.length > OPENS.line ? null : openLine(line)));
            if (s.line.length > OPENS.line || asks.includes(null)) {
                this.close('not an ask');
                return;
            }
            for (const a of asks) this.take(a);
        }
        if (f.flags & FLAG_FIN) this.drop();
    }

    take({ id, url, returned }) {
        if (returned !== undefined) {
            const signIn = this.signIns.get(id);
            if (signIn?.sent !== true) return;
            signIn.sent = false;
            this.post({ v: 1, t: 'open_returned', id, ok: returned });
            return;
        }
        if (url === '') {
            this.withdraw(id);
            return;
        }
        const address = openAddress(url);
        if (address === null || this.asks.size >= OPENS.asks) {
            this.say(id, 'refused');
            return;
        }
        this.asks.set(id, setTimeout(() => {
            this.asks.set(id, 0);
            if (address.back !== undefined) this.signIns.set(id, { back: address.back, sent: false });
            this.post({ v: 1, t: 'open_ask', id, url: address.href });
        }, OPENS.settleMs));
    }

    // Whoever asked was told that nobody would: there is nothing left to answer.
    withdraw(id) {
        const timer = this.asks.get(id);
        if (timer === undefined) return;
        this.asks.delete(id);
        if (timer === 0) this.over(id);
        else clearTimeout(timer);
    }

    over(id) {
        this.signIns.delete(id);
        this.post({ v: 1, t: 'open_gone', id });
    }

    // The dashboard's word on an ask it was posted.
    answer(id, state) {
        const signIn = this.signIns.has(id);
        if (!this.asks.has(id) && !signIn) return;
        if (state !== 'shown') {
            this.asks.delete(id);
            this.signIns.delete(id);
        }
        if (this.s !== null) this.say(id, state);
    }

    // The address the sign-in of ask id ended on, once at a time.
    giveBack(id, url) {
        const signIn = this.signIns.get(id);
        if (signIn === undefined || signIn.sent || returnedAddress(signIn.back, url) === null) return;
        if (this.s === null) {
            this.post({ v: 1, t: 'open_returned', id, ok: false });
            return;
        }
        signIn.sent = true;
        this.write({ id, return: url });
    }

    say(id, state) {
        this.write({ id, state });
    }

    write(answer) {
        const s = this.s;
        const line = new TextEncoder().encode(`${JSON.stringify(answer)}\n`);
        s.swsp.queueOnStream(s, s.id, [[FLAG_DAT, line]]).then((sent) => {
            if (!sent && this.s === s) this.close('not sent');
        });
    }
}
