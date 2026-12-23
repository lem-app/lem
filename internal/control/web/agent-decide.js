// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the agent asks the terminal's owner, answered from the view: the oldest card still open,
// whole, laid on the message box, and the one place it is asked. Only where the session takes
// `decide` from this page: a guest's page, or a session that does not, shows the card in the
// conversation and nothing here.
// The terminal's own dialog stays open beside it; whichever is answered first counts.
//
// Everything of a card is the agent's text, drawn by the view as text nodes or through the fixed
// Markdown renderer. What is answered is what was in sight: a control takes a press only a moment
// after its card appears, one that began on it and no earlier; a yes or a choice only once all of
// the card has been scrolled through; and an answer names the session the card was shown for.
// Enter in a field never answers.

// arm: how long a card is shown before it takes a press, and again after an answer was refused.
export const DECIDE = Object.freeze({ arm: 1000 });

const NOT_TAKEN = {
    gone: 'Already answered, or no longer asked.',
    unsupported: 'Not taken here. Answer in the terminal.',
    unknown: 'May not have been taken. The terminal shows whether it was.',
};
const MORE = 'More below';
const FILES = 'Remove the files to approve';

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

// What a row names and describes itself by.
let ids = 0;

// act(action): the stream's, resolving to the outcome. body(el, item): draws what an approval
// asks, and says whether all of it could be drawn. words(el, text): a question's words as text.
// own: the message box beneath the panel, whose words go with an answer. element is where it
// stands; words() what would go, '' for none; empty() whether nothing at all is held there; take()
// empties it and returns what put() puts back; focus() gives it the keys, after a press.
export function createDecide({ act, body, words, own, now = () => performance.now(), later = (fn, ms) => setTimeout(fn, ms) }) {
    const root = make('div', 'lem-agent-decide');
    root.hidden = true;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Asked');
    // Always there, outside the panel: what a reader is to say is missed in an element that comes
    // with its text.
    const said = make('div', 'lem-agent-asked-said');
    said.setAttribute('role', 'status');
    // The card shown: its id, the session it was shown for, what it asks, and the item it was drawn
    // from.
    let shown = null;
    let armedAt = Infinity;
    let busy = false;
    // Whether all of the card has been in sight.
    let read = false;
    // Sets which controls may be pressed once armed.
    let ready = () => {};
    // Says what the box's words would do.
    let names = () => {};
    let more = null;
    // Why a yes still waits once all of the card was read, '' when nothing holds it back.
    let holds = () => '';
    // The last press begun on the page: on which control of the panel, null for none, and whether
    // that took one as it began.
    let begun = null;
    // The box was asked for the person's own answer: its row stays in sight as they write.
    let writing = false;

    // What is typed here is the card's alone: never the terminal's, nor the message box's.
    for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'paste', 'copy', 'cut']) {
        root.addEventListener(type, (e) => e.stopPropagation());
    }

    // Marked, not disabled: a disabled button drops the keys it has to the page, and is not told
    // of a press that begins on it.
    const open = (b) => b.getAttribute('aria-disabled') !== 'true';
    const allow = (b, on) => b.setAttribute('aria-disabled', String(!on));
    const armed = () => now() >= armedAt && !busy;

    // The control of the panel a press is on, null anywhere else.
    const under = (t) => (t instanceof Element && root.contains(t) ? t.closest('button') : null);
    const begin = (e) => {
        moved();
        const b = under(e.target);
        begun = { b, on: b !== null && armed() && open(b) };
    };
    // On the whole page: a finger that went down beside the panel is no press on what it is lifted
    // from.
    document.addEventListener('pointerdown', begin, true);
    document.addEventListener('pointercancel', () => { begun = null; }, true);
    // A press that ended elsewhere is over; a control's own click looks at it first.
    document.addEventListener('click', (e) => {
        if (under(e.target) === null) begun = null;
    }, true);
    root.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        // A key held down presses once, not whatever comes under it.
        if (!(e.target instanceof HTMLButtonElement)) return;
        if (!e.repeat) begin(e);
        else e.preventDefault();
    }, true);

    // Not displayed, the panel has no box: nothing of it is read, and its wait has not begun.
    // What the card asks scrolls in a pane of its own above the answer's row: nothing that scrolls
    // can lie under the buttons, whatever a browser scrolls to.
    let pane = null;
    // Whether the panel is on the screen as the browser sees it: a frame in a pane that is not shown
    // keeps its size in WebKit, and hears of no other change.
    let sighted = false;
    const boxed = () => pane !== null && pane.clientHeight > 0 && sighted && document.visibilityState !== 'hidden';
    const atEnd = () => boxed() && pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 2;
    function look() {
        if (shown === null) return;
        // Reached with the keys only where there is something to scroll.
        pane.tabIndex = pane.scrollHeight - pane.clientHeight > 2 ? 0 : -1;
        if (!read) {
            if (!boxed()) return;
            if (!atEnd()) {
                more.hidden = false;
                more.textContent = MORE;
                return;
            }
            read = true;
            if (armed()) ready();
        }
        // Its line stays where it was shown: nothing moves under a finger as the end is reached.
        const why = holds();
        if (why !== '') more.hidden = false;
        if (more.textContent !== why) more.textContent = why;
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
        if (writing && is) pane.scrollTop = pane.scrollHeight;
        look();
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(seen).observe(root);
    new IntersectionObserver((entries) => {
        sighted = entries[entries.length - 1].isIntersecting;
        seen();
    }).observe(root);
    document.addEventListener('visibilitychange', seen);

    function control(cls, text, press) {
        const card = shown;
        const b = make('button', cls, text);
        b.type = 'button';
        allow(b, false);
        b.addEventListener('click', (e) => {
            // A press that began sooner than this could be seen, or on something else, is none.
            // A screen reader's comes with no beginning.
            const from = begun;
            begun = null;
            if (!e.isTrusted || shown !== card || !armed() || !open(b)) return;
            if (from !== null && (from.b !== b || !from.on)) return;
            press();
        });
        return b;
    }

    let round = 0;
    // The box's height as the wait began.
    let tall = 0;
    // Nothing takes a press for a moment.
    function wait() {
        const my = ++round;
        for (const b of root.querySelectorAll('button')) allow(b, false);
        tall = own.element.offsetHeight;
        armedAt = now() + DECIDE.arm;
        later(() => {
            if (my === round && !busy) ready();
        }, DECIDE.arm);
    }

    // The panel stands on the box: one that changed its height, as when its files go, moved every
    // control under a finger that was tapping something else. Seen when it is drawn, and again as a
    // press begins, which can come sooner.
    function moved() {
        if (shown !== null && armedAt !== Infinity && !busy && own.element.offsetHeight !== tall) wait();
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(moved).observe(own.element);

    // Nothing takes one until the next wait.
    function never() {
        round++;
        armedAt = Infinity;
    }

    // arm starts the card's wait over, and its reading: only from when it is on the screen.
    function arm() {
        read = false;
        was = boxed();
        wait();
        if (!was) {
            never();
            return;
        }
        more.hidden = true;
        look();
    }

    // held: what the box had, where its words go with the answer. Whatever may not have been taken
    // is put back there.
    function send(action, status, held = null) {
        busy = true;
        for (const b of root.querySelectorAll('button')) allow(b, false);
        status.textContent = '';
        const card = shown;
        act({ ...action, epoch: card.epoch }).then((o) => {
            if (!o.ok && held !== null) own.put(held);
            if (shown !== card || o.ok) return;
            busy = false;
            status.textContent = NOT_TAKEN[o.code] ?? 'Not taken.';
            // What is said here moves the rows: a second tap of the same finger is on another one.
            if (o.code === 'gone') never();
            else wait();
        });
    }

    function statusLine() {
        const status = make('div', 'lem-agent-decide-status');
        status.setAttribute('role', 'status');
        return status;
    }

    function row(...buttons) {
        const r = make('div', 'lem-agent-decide-row');
        r.append(...buttons);
        return r;
    }

    function approval(item, inner) {
        const drawn = body(inner, item) !== false;
        const plan = item.plan !== null;
        const status = statusLine();
        const no = plan ? 'Keep planning' : 'Deny';
        const deny = control('lem-agent-deny', no, () => {
            const comment = own.words();
            const held = comment === '' ? null : own.take();
            send({ do: 'decide', approval: item.id, allow: false, ...(held === null ? {} : { comment }) }, status, held);
        });
        // Only what was drawn whole is allowed from here.
        let yes = null;
        if (item.choices.includes('allow') && drawn) {
            yes = control('lem-agent-allow', plan ? 'Approve' : 'Allow', () => {
                send({ do: 'decide', approval: item.id, allow: true }, status);
            });
        }
        names = () => {
            const name = own.words() === '' ? no : `${no} and send`;
            if (deny.textContent !== name) deny.textContent = name;
        };
        holds = () => (plan && yes !== null && own.words() === '' && !own.empty() ? FILES : '');
        ready = () => {
            allow(deny, true);
            // A plan is approved as shown, never with something in the box meant to change it.
            if (yes !== null) allow(yes, read && (!plan || own.empty()));
        };
        return [row(deny, ...(yes === null ? [] : [yes])), status];
    }

    // One option as a row: what it is, and what is said of it.
    function option(label, about, press) {
        const b = control('lem-agent-option', undefined, press);
        const id = `lem-decide-${++ids}`;
        const name = make('span', 'lem-agent-option-name');
        const says = make('span', 'lem-agent-option-about');
        name.id = `${id}-name`;
        says.id = `${id}-about`;
        b.setAttribute('aria-labelledby', name.id);
        b.setAttribute('aria-describedby', says.id);
        words(name, label);
        if (about !== '') words(says, about);
        b.append(name, says);
        return { b, says };
    }

    function question(item, inner) {
        const status = statusLine();
        const single = item.questions.length === 1;
        const answered = (answers) => ({ do: 'decide', question: item.id, answers });
        // The one-choice question by itself is answered by the press on its row.
        const direct = single && !item.questions[0].multi;
        // The answers chosen, by question; one's own words are the last of them.
        const chosen = item.questions.map(() => ({ picked: new Set(), own: '', box: false }));
        const rows = [];
        const draws = [];
        const wordsOf = (c) => (c.box ? own.words() : c.own.trim());
        const answer = direct ? null : control('lem-agent-allow', 'Answer', () => {
            const answers = {};
            let held = null;
            item.questions.forEach((q, i) => {
                const c = chosen[i];
                const mine = wordsOf(c);
                answers[q.question] = [...q.options.filter((o) => c.picked.has(o.label)).map((o) => o.label), ...(mine !== '' ? [mine] : [])];
                if (c.box && mine !== '') {
                    held = own.take();
                    // Still the choice, should the words come back.
                    c.box = true;
                }
            });
            send(answered(answers), status, held);
        });
        const whole = () => item.questions.every((q, i) => {
            const n = chosen[i].picked.size + (wordsOf(chosen[i]) !== '' ? 1 : 0);
            return n > 0 && (q.multi || n === 1);
        });
        // With nothing written yet, the press asks for the words.
        const write = () => {
            writing = true;
            own.focus();
            seen();
        };
        item.questions.forEach((q, i) => {
            const c = chosen[i];
            if (q.header !== '') words(inner.appendChild(make('div', 'lem-agent-who')), q.header);
            const asked = inner.appendChild(make('div', 'lem-agent-asked'));
            asked.id = `lem-decide-${++ids}`;
            words(asked, q.question);
            const list = make('div', 'lem-agent-decide-options');
            list.setAttribute('role', 'group');
            list.setAttribute('aria-labelledby', asked.id);
            const mine = [];
            let field = null;
            const draw = () => {
                for (const [b, on] of mine) b.setAttribute('aria-pressed', String(on()));
            };
            for (const o of q.options) {
                const { b } = option(o.label, o.description, direct ? () => {
                    send(answered({ [q.question]: [o.label] }), status);
                } : () => {
                    if (q.multi) {
                        if (c.picked.has(o.label)) c.picked.delete(o.label);
                        else c.picked.add(o.label);
                    } else {
                        c.picked = new Set(c.picked.has(o.label) ? [] : [o.label]);
                        c.own = '';
                        if (field !== null) field.value = '';
                    }
                    draw();
                    ready();
                });
                if (!direct) mine.push([b, () => c.picked.has(o.label)]);
                rows.push(b);
                list.append(b);
            }
            if (single && !q.only) {
                // One's own answer is what the box has, shown in the row before it goes.
                const { b, says } = option('Other', '', () => {
                    if (own.words() === '') write();
                    else if (direct) {
                        const mine = own.words();
                        send(answered({ [q.question]: [mine] }), status, own.take());
                    } else {
                        c.box = !c.box;
                        draw();
                        ready();
                    }
                });
                b.classList.add('lem-agent-option-own');
                if (!direct) mine.push([b, () => c.box]);
                rows.push(b);
                list.append(b);
                draws.push(() => {
                    const mine = own.words();
                    if (mine === '' && !busy) c.box = false;
                    // A line of it is shown, however long it is.
                    words(says, mine.slice(0, 300));
                    draw();
                });
            } else if (!q.only) {
                field = make('input', 'lem-agent-decide-other');
                field.type = 'text';
                field.placeholder = 'Other';
                field.setAttribute('aria-label', 'Other');
                field.addEventListener('input', () => {
                    c.own = field.value;
                    if (!q.multi && c.own.trim() !== '') c.picked.clear();
                    draw();
                    if (armed()) ready();
                });
                list.append(field);
            }
            draw();
            inner.append(list);
        });
        names = () => { for (const draw of draws) draw(); };
        ready = () => {
            // Where a press on a row is the answer, it is read to the end first, as a yes is.
            for (const b of rows) allow(b, read || !direct);
            if (answer !== null) allow(answer, read && whole());
        };
        return [...(answer === null ? [] : [row(answer)]), status];
    }

    return {
        element: root,
        said,
        moved,
        // What the box holds changed.
        wrote() {
            if (shown === null) return;
            names();
            if (armed()) ready();
            if (writing) seen();
            else look();
        },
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
            writing = false;
            // A press under way is one on what was there before.
            if (begun !== null) begun = { b: null, on: false };
            ready = () => {};
            names = () => {};
            holds = () => '';
            if (item === null) {
                if (shown === null) return;
                shown = null;
                pane = null;
                more = null;
                said.textContent = '';
                root.hidden = true;
                root.replaceChildren();
                return;
            }
            shown = { id: item.id, epoch, content: content(item), item };
            // Another card in the place of one: it says so as it comes, and is pressed only later.
            const card = make('div', `lem-agent-decide-card lem-agent-${item.kind} lem-agent-decide-new`);
            const inner = make('div', 'lem-agent-decide-body');
            inner.addEventListener('scroll', look, { passive: true });
            more = make('div', 'lem-agent-decide-more');
            more.hidden = true;
            more.setAttribute('role', 'status');
            const rest = item.kind === 'approval' ? approval(item, inner) : question(item, inner);
            card.append(inner, more, ...rest);
            pane = inner;
            names();
            root.replaceChildren(card);
            root.hidden = false;
            said.textContent = Array.from(inner.querySelectorAll('.lem-agent-asked'), (e) => e.textContent).join(' ');
            arm();
        },
    };
}
