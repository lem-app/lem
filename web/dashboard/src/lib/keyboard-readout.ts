// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A diagnostic, to be removed once a phone's keyboard is understood: this page's own numbers for
// where the keyboard leaves the workspace, drawn at the top of the page. Only when the address the
// page was loaded with carries ?readout=keyboard. Nothing of it is kept, sent or told to a frame.

export function readoutAsked(search: string): boolean {
  return new URLSearchParams(search).get('readout') === 'keyboard';
}

type Span = readonly [number, number];
interface Seen {
  now: number;
  old: Span;
  cur: Span;
}

function numbers(win: Window): Record<string, number> {
  const doc = win.document;
  const v = win.visualViewport;
  // Not what reaches below the page.
  const end = (el: Element | null | undefined) =>
    el == null
      ? NaN
      : el.getBoundingClientRect().bottom - (parseFloat(win.getComputedStyle(el).paddingBottom) || 0);
  const frame = [...doc.querySelectorAll('iframe')].find((f) => f.getBoundingClientRect().height > 0);
  return {
    inner: win.innerHeight,
    scroll: win.scrollY,
    vvh: v?.height ?? NaN,
    vvtop: v?.offsetTop ?? NaN,
    shell: end(doc.querySelector('[data-testid="tab-shell"]') ?? doc.querySelector('#root > div')),
    panes: end(doc.querySelector('[data-testid="panes"]')),
    top: frame?.getBoundingClientRect().top ?? NaN,
    end: end(frame?.parentElement),
  };
}

// Each number with the least and the most it has been in the last five to ten seconds: what moves
// for one key press and comes back is gone between two looks at a clock, and what the keyboard did
// as it came up is forgotten by the time a key is pressed.
export function keyboardReadoutText(seen: ReadonlyMap<string, Seen>, win: Window = window): string {
  const doc = win.document;
  const n = (k: string): string => {
    const s = seen.get(k);
    if (s === undefined) return '?';
    const min = Math.min(s.old[0], s.cur[0]);
    const max = Math.max(s.old[1], s.cur[1]);
    return min === max ? `${s.now}` : `${s.now} (${min}..${max})`;
  };
  return [
    `page inner ${n('inner')} scroll ${n('scroll')}`,
    `vv h ${n('vvh')} top ${n('vvtop')} scale ${(win.visualViewport?.scale ?? 1).toFixed(2)}`,
    `shell end ${n('shell')} chrome ${doc.querySelector('[data-chrome]') === null ? 'here' : 'away'}`,
    `panes end ${n('panes')}`,
    `frame ${n('top')} to ${n('end')}`,
    `focus ${doc.activeElement?.tagName ?? 'none'}`,
  ].join('\n');
}

// The pop-out tab reads the ask before its address becomes /, and passes it.
export function keyboardReadout(win: Window = window, asked = readoutAsked(win.location.search)): void {
  if (!asked) return;
  const out = win.document.createElement('pre');
  out.dataset.testid = 'keyboard-readout';
  out.style.cssText = [
    'position:fixed;top:env(safe-area-inset-top);right:8px;z-index:2147483647;pointer-events:none',
    'margin:0;padding:4px 6px;border-radius:4px;background:rgba(120,0,0,.85);color:#fff',
    'font:11px/1.3 ui-monospace,Menlo,monospace;white-space:pre',
  ].join(';');
  win.document.body.append(out);
  const seen = new Map<string, Seen>();
  let turned = win.performance.now();
  const look = () => {
    const at = win.performance.now();
    const turn = at - turned >= 5000;
    if (turn) turned = at;
    for (const [k, raw] of Object.entries(numbers(win))) {
      if (Number.isNaN(raw)) continue;
      const now = Math.round(raw);
      const was = seen.get(k) ?? { now, old: [now, now], cur: [now, now] };
      const old = turn ? was.cur : was.old;
      const cur: Span = turn ? [now, now] : [Math.min(now, was.cur[0]), Math.max(now, was.cur[1])];
      seen.set(k, { now, old, cur });
    }
    win.requestAnimationFrame(look);
  };
  look();
  const draw = () => {
    out.textContent = keyboardReadoutText(seen, win);
  };
  draw();
  win.setInterval(draw, 250);
}
