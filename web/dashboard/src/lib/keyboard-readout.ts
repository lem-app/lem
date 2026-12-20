// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A diagnostic, to be removed once a phone's keyboard is understood: this page's own numbers for
// where the keyboard leaves the workspace, drawn at the top of the page. Only when the address the
// page was loaded with carries ?readout=keyboard. Nothing of it is kept, sent or told to a frame.

export function readoutAsked(search: string): boolean {
  return new URLSearchParams(search).get('readout') === 'keyboard';
}

const span = (el: Element | null): string => {
  if (el === null) return 'none';
  const r = el.getBoundingClientRect();
  return `${Math.round(r.top)}..${Math.round(r.bottom)}`;
};

export function keyboardReadoutText(win: Window = window): string {
  const doc = win.document;
  const v = win.visualViewport;
  const frames = [...doc.querySelectorAll('iframe')]
    .filter((f) => f.getBoundingClientRect().height > 0)
    .map(span)
    .join(' ');
  const n = Math.round;
  const chrome = doc.querySelector('[data-chrome]') === null ? 'here' : 'away';
  const view =
    v === null
      ? 'vv none'
      : `vv h ${n(v.height)} top ${n(v.offsetTop)} page ${n(v.pageTop)} scale ${v.scale.toFixed(2)}`;
  return [
    `page inner ${win.innerHeight} client ${doc.documentElement.clientHeight} scroll ${n(win.scrollY)}`,
    view,
    `shell ${span(doc.querySelector('#root > div'))} chrome ${chrome}`,
    `panes ${span(doc.querySelector('[data-testid="panes"]'))} frames ${frames === '' ? 'none' : frames}`,
    `focus ${doc.activeElement?.tagName ?? 'none'}`,
  ].join('\n');
}

export function keyboardReadout(win: Window = window): void {
  if (!readoutAsked(win.location.search)) return;
  const out = win.document.createElement('pre');
  out.dataset.testid = 'keyboard-readout';
  out.style.cssText = [
    'position:fixed;top:env(safe-area-inset-top);right:8px;z-index:2147483647;pointer-events:none',
    'margin:0;padding:4px 6px;border-radius:4px;background:rgba(120,0,0,.85);color:#fff',
    'font:11px/1.3 ui-monospace,Menlo,monospace;white-space:pre',
  ].join(';');
  win.document.body.append(out);
  const draw = () => {
    out.textContent = keyboardReadoutText(win);
  };
  draw();
  // The numbers that matter change without an event the page is told of: looked at on a clock.
  win.setInterval(draw, 250);
}
