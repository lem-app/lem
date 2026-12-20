// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the agent asks the terminal's owner, answered from the view: the oldest card still open,
// whole, laid on the message box. Only where the session takes `decide` from this page: a guest's
// page, or a session that does not, shows the card in the conversation and nothing here.
// The terminal's own dialog stays open beside it; whichever is answered first counts.
//
// Everything of a card is the agent's text, drawn by the view as text nodes or through the fixed
// Markdown renderer. What is answered is what was in sight: a button takes a press only a moment
// after its card appears, a yes only once all of the card has been scrolled through, and an
// answer names the session the card was shown for. Enter in a field here never answers.

// arm: how long a card is shown before its buttons take a press.
export const DECIDE = Object.freeze({ arm: 1000 });

const NOT_TAKEN = {
    gone: 'Already answered, or no longer asked.',
    unsupported: 'Not taken here. Answer in the terminal.',
    unknown: 'May not have been taken. The terminal shows whether it was.',
};
const MORE = 'More below';

function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

// All a card asks, as one text: the same id with other words is another card.
function content(item) {
    const { kind, tool, name, input, reason, plan, choices, cut, questions } = item;
    return JSON.stringify([kind, tool, name, input, reason, plan, choices, cut, questions]);
}

// act(action): the stream's, resolving to the outcome. body(el, item): draws what an approval
// asks, as the conversation's card does, and says whether all of it could be drawn.
// words(el, text): a question's words as text.
export function createDecide({ act, body, words, now = () => performance.now(), later = (fn, ms) => setTimeout(fn, ms) }) {
    const root = make('div', 'lem-agent-decide');
    root.hidden = true;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Asked');
    // The card shown: its id, the session it was shown for, what it asks, and the item it was drawn
    // from.
    let shown = null;
    let armedAt = Infinity;
    let busy = false;
    // Whether all of the card has been in sight.
    let read = false;
    // Sets which buttons may be pressed once armed.
    let ready = () => {};
    let more = null;

    // What is typed here is the card's alone: never the terminal's, nor the message box's.
    for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'paste', 'copy', 'cut']) {
        root.addEventListener(type, (e) => e.stopPropagation());
    }

    // Not displayed, the panel has no box: nothing of it is read, and its wait has not begun.
    // What the card asks scrolls in a pane of its own above the answer's row: nothing that scrolls
    // can lie under the buttons, whatever a browser scrolls to.
    let pane = null;
    const boxed = () => pane !== null && pane.clientHeight > 0 && document.visibilityState !== 'hidden';
    const atEnd = () => boxed() && pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 2;
    function look() {
        if (shown === null || read || !atEnd()) return;
        read = true;
        if (more) more.textContent = '';
        if (now() >= armedAt && !busy) ready();
    }
    // Out of sight and back, a card is read and waited for again from the start: time it was not
    // on the screen does not count.
    let was = false;
    function seen() {
        const is = boxed();
        if (is !== was) {
            was = is;
            if (shown !== null) arm();
            return;
        }
        look();
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(seen).observe(root);
    document.addEventListener('visibilitychange', seen);

    function control(tag, cls, text, press) {
        const b = make(tag, cls, text);
        b.type = 'button';
        b.disabled = true;
        b.addEventListener('click', (e) => {
            // A press that came sooner than the button could be seen is none.
            if (!e.isTrusted || busy || now() < armedAt) return;
            press();
        });
        return b;
    }

    // arm starts the card's wait over, and its reading: only from when it is on the screen.
    let round = 0;
    function arm() {
        const my = ++round;
        read = false;
        armedAt = Infinity;
        for (const b of root.querySelectorAll('button')) b.disabled = true;
        if (more) more.textContent = MORE;
        was = boxed();
        if (!was) return;
        armedAt = now() + DECIDE.arm;
        later(() => {
            if (my === round && !busy) ready();
        }, DECIDE.arm);
        requestAnimationFrame(() => {
            if (my !== round) return;
            if (atEnd() && more) more.textContent = '';
            look();
        });
    }

    function send(action, status, buttons) {
        busy = true;
        for (const b of buttons) b.disabled = true;
        status.textContent = '';
        const card = shown;
        act({ ...action, epoch: card.epoch }).then((o) => {
            if (shown !== card || o.ok) return;
            busy = false;
            status.textContent = NOT_TAKEN[o.code] ?? 'Not taken.';
            if (o.code !== 'gone' && now() >= armedAt) ready();
        });
    }

    function statusLine() {
        const status = make('div', 'lem-agent-decide-status');
        status.setAttribute('role', 'status');
        return status;
    }

    function row(...buttons) {
        const r = make('div', 'lem-agent-decide-row');
        more = make('span', 'lem-agent-decide-more');
        more.setAttribute('role', 'status');
        r.append(more, ...buttons);
        return r;
    }

    function approval(item, inner) {
        const drawn = body(inner, item) !== false;
        const plan = item.plan !== null;
        const status = statusLine();
        let comment = null;
        if (plan) {
            comment = make('textarea', 'lem-agent-decide-comment');
            comment.rows = 2;
            comment.placeholder = 'What to change';
            comment.setAttribute('aria-label', 'What to change');
            inner.append(comment);
        }
        const buttons = [];
        const deny = control('button', 'lem-agent-deny', plan ? 'Keep planning' : 'Deny', () => {
            const words = comment?.value.trim() ?? '';
            send({ do: 'decide', approval: item.id, allow: false, ...(words !== '' ? { comment: words } : {}) }, status, buttons);
        });
        buttons.push(deny);
        // Only what was drawn whole is allowed from here.
        let allow = null;
        if (item.choices.includes('allow') && drawn) {
            allow = control('button', 'lem-agent-allow', plan ? 'Approve' : 'Allow', () => {
                send({ do: 'decide', approval: item.id, allow: true }, status, buttons);
            });
            buttons.push(allow);
        }
        // A plan is approved as shown, never with words that were meant to change it.
        const allowFits = () => read && (comment === null || comment.value.trim() === '');
        comment?.addEventListener('input', () => {
            if (now() >= armedAt && !busy) ready();
        });
        ready = () => {
            deny.disabled = false;
            if (allow) allow.disabled = !allowFits();
        };
        return [row(...buttons), status];
    }

    function question(item, inner) {
        // The answers chosen, by question; one's own words are the last of them.
        const chosen = item.questions.map(() => ({ picked: new Set(), own: '' }));
        const buttons = [];
        const status = statusLine();
        const answer = control('button', 'lem-agent-allow', 'Answer', () => {
            const answers = {};
            item.questions.forEach((q, i) => {
                const c = chosen[i];
                answers[q.question] = [...q.options.filter((o) => c.picked.has(o.label)).map((o) => o.label), ...(c.own.trim() !== '' ? [c.own.trim()] : [])];
            });
            send({ do: 'decide', question: item.id, answers }, status, [...buttons, answer]);
        });
        const whole = () => item.questions.every((q, i) => {
            const n = chosen[i].picked.size + (chosen[i].own.trim() !== '' ? 1 : 0);
            return n > 0 && (q.multi || n === 1);
        });
        item.questions.forEach((q, i) => {
            const c = chosen[i];
            if (q.header !== '') words(inner.appendChild(make('div', 'lem-agent-who')), q.header);
            words(inner.appendChild(make('div', 'lem-agent-asked')), q.question);
            const list = make('div', 'lem-agent-decide-options');
            list.setAttribute('role', 'group');
            const mine = [];
            let other = null;
            for (const o of q.options) {
                // The control carries its label; what the agent says of it is text beside it.
                const b = control('button', 'lem-agent-option', undefined, () => {
                    if (q.multi) {
                        if (c.picked.has(o.label)) c.picked.delete(o.label);
                        else c.picked.add(o.label);
                    } else {
                        c.picked = new Set(c.picked.has(o.label) ? [] : [o.label]);
                        c.own = '';
                        other.value = '';
                    }
                    for (const [x, label] of mine) x.setAttribute('aria-pressed', String(c.picked.has(label)));
                    ready();
                });
                b.setAttribute('aria-pressed', 'false');
                words(b, o.label);
                mine.push([b, o.label]);
                buttons.push(b);
                const one = make('div', 'lem-agent-option-row');
                one.append(b);
                if (o.description !== '') words(one.appendChild(make('div', 'lem-agent-option-about')), o.description);
                list.append(one);
            }
            other = make('input', 'lem-agent-decide-other');
            other.type = 'text';
            other.placeholder = 'Other';
            other.setAttribute('aria-label', 'Other');
            other.addEventListener('input', () => {
                c.own = other.value;
                if (!q.multi && c.own.trim() !== '') {
                    c.picked.clear();
                    for (const [x] of mine) x.setAttribute('aria-pressed', 'false');
                }
                if (now() >= armedAt && !busy) ready();
            });
            list.append(other);
            inner.append(list);
        });
        ready = () => {
            for (const b of buttons) b.disabled = false;
            answer.disabled = !read || !whole();
        };
        return [row(answer), status];
    }

    return {
        element: root,
        // The oldest open card of the model's, when this page decides; epoch: the session's now.
        update({ model, can, epoch }) {
            let item = null;
            if (can.includes('decide') && typeof epoch === 'string') {
                for (const id of model.open) {
                    item = model.items.get(id) ?? null;
                    if (item !== null) break;
                }
            }
            if (item !== null && shown !== null && item.id === shown.id && epoch === shown.epoch && item.state === 'open' && content(item) === shown.content) {
                // The same card again, as it was: what was chosen in it stays.
                shown.item = item;
                return;
            }
            busy = false;
            read = false;
            more = null;
            ready = () => {};
            if (item === null) {
                shown = null;
                pane = null;
                root.hidden = true;
                root.replaceChildren();
                return;
            }
            shown = { id: item.id, epoch, content: content(item), item };
            // Another card in the place of one: it says so as it comes, and is pressed only later.
            const card = make('div', `lem-agent-decide-card lem-agent-${item.kind} lem-agent-decide-new`);
            const inner = make('div', 'lem-agent-decide-body');
            inner.addEventListener('scroll', look, { passive: true });
            card.append(inner, ...(item.kind === 'approval' ? approval(item, inner) : question(item, inner)));
            pane = inner;
            root.replaceChildren(card);
            root.hidden = false;
            arm();
        },
    };
}
