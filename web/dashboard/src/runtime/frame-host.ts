// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Messages are taken only from exactly this iframe's window and origin, with no ports, in the
// schema,
// frame-to-D types only; sends name the exact target origin. The frame's title, icon and location
// are never read.

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import type {
  AgentBar,
  AgentId,
  AgentLayout,
  AgentStart,
  AppPage,
  FrameIn,
  FrameLink,
  FrameOut,
  OpenState,
  SessionRow,
  SessionsSaid,
  TerminalTimings,
} from '@/api/types';
import { chromium, markGiven } from './focus-guard';
import { onPanesMode, panesMode } from './panes-mode';
import {
  LatestGate,
  REAL_CLOCK,
  SIGNAL_TYPES,
  chromeFolder,
  chromeTitle,
  resetSignals,
  takeSignal,
  type SignalMessage,
} from './terminal-signals';
import { backdropOf, currentLook, onLookChange } from './term-look';
import { onOverhangChange, overhangNow } from '@/lib/viewport';

// machine: Lem's page of a connection to a machine with no terminal open, never shown.
export type FrameKind = 'terminal' | 'app' | 'machine';

// No allow-top-navigation for any frame. A terminal's downloads are the files its viewer saves,
// only at the owner's press of Download.
export const SANDBOX: Record<FrameKind, string> = {
  terminal: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads',
  app: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals',
  machine: 'allow-scripts allow-same-origin',
};
export const ALLOW: Record<FrameKind, string> = {
  terminal: 'clipboard-write',
  app: 'clipboard-write; fullscreen',
  machine: '',
};
export const ENTRY: Record<FrameKind, string> = {
  terminal: '/__bb/term',
  app: '/__bb/start',
  machine: '/__bb/machine',
};

export const GIVE_WAIT_MS = 10_000;

let waiting: { host: FrameHost; at: number; kept: boolean } | null = null;

export function dropWaitingGive(host?: FrameHost): void {
  if (host === undefined || waiting?.host === host) waiting = null;
}

const AGENT_STATES: ReadonlySet<unknown> = new Set([
  'none',
  'idle',
  'busy',
  'waiting',
  'ended',
  'reconnecting',
]);
const AGENT_LAYOUTS: ReadonlySet<unknown> = new Set(['agent', 'terminal', 'both', 'asking']);

const SESSION_STATES: ReadonlySet<unknown> = new Set(['idle', 'working', 'blocked']);
const SESSIONS_MAX = 64;

// What a machine can be asked for over a frame's connection. A new kind is a row here, with its own
// two messages in the frame's schema: nothing passes from a machine to the dashboard unread.
export interface MachineSaid {
  sessions: SessionsSaid;
}
export type MachineKind = keyof MachineSaid;

const MACHINE_ASK: Record<MachineKind, (on: boolean) => FrameOut> = {
  sessions: (on) => ({
    v: 1,
    t: 'sessions_ask',
    on,
    ...(on && panesMode() === 'every' ? { panes: 'every' } : {}),
  }),
};
const MACHINE_TAKE: { [K in MachineKind]: (m: unknown) => MachineSaid[K] | null } = {
  sessions: takeSessions,
};

// Cleaned again as every word from a frame is for the dashboard's own chrome, whatever the frame
// did, and one row a session, or a terminal where it names none.
export function takeSessions(m: unknown): SessionsSaid | null {
  const said = m as SessionsSaid;
  if (said.s === 'cannot' || said.s === 'ended') return { s: said.s };
  if (said.s !== 'list' || !Array.isArray(said.sessions)) return null;
  const rows = new Map<string, SessionRow>();
  for (const r of said.sessions) {
    const key = r.session ?? r.terminal;
    if (!SESSION_STATES.has(r.state) || rows.has(key) || rows.size === SESSIONS_MAX) continue;
    rows.set(key, {
      terminal: r.terminal,
      title: chromeTitle(r.title),
      folder: chromeFolder(r.folder),
      state: r.state,
      since: r.since,
      ...(r.session === undefined ? {} : { session: r.session, terminals: r.terminals ?? [r.terminal] }),
    });
  }
  const agents = said.agents === undefined ? {} : { agents: [...new Set(said.agents)] };
  return { s: 'list', sessions: [...rows.values()], more: said.more === true, ...agents };
}

// What the machine's page has to say to the dashboard besides that: a connection's own steps.
const CONNECTS = new Set(['ready', 'fp', 'answer', 'ice', 'state', 'pong']);

const F_TO_D = new Set([
  'ready',
  'fp',
  'answer',
  'ice',
  'state',
  'copy_ask',
  'copy_supported',
  'kept',
  'view_size',
  'stream_end',
  'content',
  'pong',
  'screen_keep',
]);

// Null past the frame's edge, or for an event that moves nothing.
export function wheelMessage(
  e: WheelEvent,
  at: { left: number; top: number; width: number; height: number },
): Extract<FrameOut, { t: 'wheel' }> | null {
  const x = Math.floor(e.clientX - at.left);
  const y = Math.floor(e.clientY - at.top);
  if (x < 0 || y < 0 || x >= at.width || y >= at.height) return null;
  const whole = (n: number, most: number) => Math.min(most, Math.round(Math.abs(n)));
  const dx = whole(e.deltaX * 100, 1e7);
  const dy = whole(e.deltaY * 100, 1e7);
  if (dx === 0 && dy === 0) return null;
  const { wheelDeltaX: wx, wheelDeltaY: wy } = e as { wheelDeltaX?: number; wheelDeltaY?: number };
  return {
    v: 1,
    t: 'wheel',
    x,
    y,
    dx,
    dy,
    unit: e.deltaMode,
    ...(wx === undefined || wy === undefined ? {} : { wx: whole(wx, 1e6), wy: whole(wy, 1e6) }),
    ...(e.deltaX < 0 ? { left: true } : {}),
    ...(e.deltaY < 0 ? { up: true } : {}),
    ...(e.shiftKey ? { shift: true } : {}),
    ...(e.altKey ? { alt: true } : {}),
  };
}

const TOUCH_PHASE = {
  pointerdown: 'start',
  pointermove: 'move',
  pointerup: 'end',
  pointercancel: 'cancel',
} as const;

// Every terminal frame mounted, so a change of the look reaches each: its element's colour at
// once, the frame by message once its init has gone (init carries the look itself).
const terminals = new Set<FrameHost>();
let lookSent = '';
onLookChange(() => {
  const look = currentLook();
  const text = JSON.stringify(look);
  const again = text !== lookSent;
  lookSent = text;
  for (const h of terminals) {
    h.tint();
    if (again && h.isInited) h.post({ v: 1, t: 'look', look });
  }
});

onOverhangChange(() => {
  for (const h of terminals) h.overhang();
});

// This browser's push subscription and the key made for it: what a machine needs to send its
// owner a push notification.
export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
  key: string;
}

// What the user has on now. It goes into the frames of terminals the user owns, and into no
// other frame: each host decides for itself (FrameHost.push).
let pushNow: PushSub | null = null;

export function setPush(sub: PushSub): void {
  pushNow = sub;
  for (const h of terminals) h.push(sub);
}

// endpoint null: nothing is on, and there is nobody to tell.
export function endPush(endpoint: string | null): void {
  pushNow = null;
  if (endpoint !== null) for (const h of terminals) h.unpush(endpoint);
}

export interface FrameHostLike {
  // The element is in place at once, empty until load().
  mount(parent: HTMLElement): void;
  load(): void;
  post(msg: FrameOut): void;
  // keepKeys: the keys stay with the frame if it has them now, and nobody takes them meanwhile.
  reload(keepKeys?: boolean): void;
  // The frame's document is taken down and the element stays where it is; reload() brings a new
  // one.
  blank(): void;
  unmount(): void;
  focus?(): void;
  onMessage: ((m: FrameIn) => void) | null;
  // Its document has loaded, or the browser's error page in its place.
  onLoad: (() => void) | null;
}

export class FrameHost implements FrameHostLike {
  readonly origin: string;
  readonly kind: FrameKind;
  private readonly own: boolean;
  private frameEl: HTMLIFrameElement;
  private readonly elementWatchers = new Set<(el: HTMLIFrameElement, was: HTMLIFrameElement) => void>();
  onMessage: ((m: FrameIn) => void) | null = null;
  onLoad: (() => void) | null = null;
  onKeys: ((has: boolean) => void) | null = null;
  onFocusOut: (() => void) | null = null;
  // A link to the machine itself the user pressed in a terminal: its port, app path and fragment
  // only.
  onLink: ((m: FrameLink) => void) | null = null;
  // A web page a program in the user's own terminal wants opened; whether the question is up.
  onOpen: ((m: { id: string; url: string }) => boolean) | null = null;
  onOpenGone: ((id: string) => void) | null = null;
  // Whether the program took the address its sign-in ended on.
  onOpenReturned: ((id: string, ok: boolean) => void) | null = null;
  // Where an app's content frame is: set by a tab's shell alone, which keeps it in its own address.
  // The frame sends it to a tab's shell only, and app script can forge it.
  onAt: ((page: AppPage) => void) | null = null;
  // A terminal's answer to timings_ask; whoever asked decides whether it waits for one.
  onTimings: ((t: TerminalTimings) => void) | null = null;
  private readonly listener: (e: MessageEvent) => void;
  // What this frame says of its coding agent's bar; null while there is none to show.
  private agentBar: AgentBar | null = null;
  // A new session asked for in this terminal, until its frame says it is done with it.
  // agent is null until the machine has said which it has.
  private starting: {
    agent: AgentId | null;
    do: Exclude<AgentStart, 'hold'>;
    again: boolean;
    text: string;
  } | null = null;
  // This document may have reached the machine, and typed there. Until its offer it cannot have.
  private offered = false;
  // The session the user opened here, until its frame can be told.
  private opening: string | null = null;
  private offPanes: () => void = () => {};
  private readonly agentWatchers = new Set<() => void>();
  private readonly agentGate = new LatestGate<AgentBar | null>(REAL_CLOCK, (bar) => {
    const was = this.agentBar;
    if (
      was === bar ||
      (was?.state === bar?.state && was?.layout === bar?.layout && was?.session === bar?.session)
    )
      return;
    this.setAgentBar(bar);
  });
  private inited = false;
  private agentSetup = false;
  private finger: {
    id: number;
    x: number;
    y: number;
    clientX: number;
    clientY: number;
    at: number;
  } | null = null;
  private readonly asked = new Map<MachineKind, (m: never) => void>();
  private readonly machineGate = {
    sessions: new LatestGate<SessionsSaid>(REAL_CLOCK, (m) => this.tell('sessions', m)),
  };
  private readonly setupWatchers = new Set<() => void>();

  static title(kind: FrameKind, label: string): string {
    return kind === 'machine'
      ? 'Connection to a machine'
      : `${kind === 'app' ? 'App' : 'Terminal'}: ${label}`;
  }

  // own: a terminal of the user's own machine, opened as its owner. Only such a frame is handed
  // the browser's push subscription.
  constructor(kind: FrameKind, origin: string, title: string, own = false) {
    this.kind = kind;
    // A machine's page is only ever the user's own machine's.
    this.own = kind === 'terminal' && own;
    this.origin = origin;
    this.frameEl = this.make(title);
    this.listener = (e: MessageEvent) => {
      const w = this.el.contentWindow;
      if (w === null) return;
      let t: string;
      try {
        t = acceptFrameEvent(e, { source: w, origin: this.origin });
      } catch (err) {
        if (err instanceof WireError) return;
        throw err;
      }
      if (t === 'keys') {
        if (this.kind === 'terminal') this.onKeys?.((e.data as { has: boolean }).has);
        return;
      }
      // An app frame's realm is app script's: its focus_out is dropped whatever it says.
      if (t === 'focus_out') {
        if (this.kind === 'terminal') this.onFocusOut?.();
        return;
      }
      // An app frame's realm is app script's: its link is dropped whatever it says.
      if (t === 'link') {
        if (this.kind === 'terminal') {
          const { port, path, hash } = e.data as FrameLink;
          this.onLink?.({
            v: 1,
            t: 'link',
            port,
            ...(path === undefined ? {} : { path }),
            ...(hash === undefined ? {} : { hash }),
          });
        }
        return;
      }
      // An app's script can say it too, and a guest's terminal runs someone else's programs.
      if (t === 'open_ask') {
        if (!this.own || !this.inited) return;
        const { id, url } = e.data as { id: string; url: string };
        this.openAnswer(id, this.onOpen?.({ id, url }) === true ? 'shown' : 'refused');
        return;
      }
      if (t === 'open_gone') {
        if (this.own && this.inited) this.onOpenGone?.((e.data as { id: string }).id);
        return;
      }
      if (t === 'open_returned') {
        const { id, ok } = e.data as { id: string; ok: boolean };
        if (this.own && this.inited) this.onOpenReturned?.(id, ok);
        return;
      }
      // From app frames only, and taken only where onAt is set: a tab's shell.
      if (t === 'at') {
        if (this.kind === 'app' && this.inited) {
          const { path, hash } = e.data as AppPage;
          this.onAt?.(hash === undefined ? { path } : { path, hash });
        }
        return;
      }
      // From terminal frames only, to whoever asked; display only.
      if (t === 'timings') {
        if (this.kind === 'terminal') {
          const { r, key, open, back, opening } = e.data as TerminalTimings;
          this.onTimings?.(opening === undefined ? { r, key, open, back } : { r, key, open, back, opening });
        }
        return;
      }
      // From terminal frames only: whether the menu has the entry. Not from a document that is
      // stopped or not begun, as with agent below.
      if (t === 'agent_setup') {
        if (this.kind === 'terminal' && this.inited) this.setAgentSetup((e.data as { on: boolean }).on);
        return;
      }
      // From the terminal frame that was asked to start one.
      if (t === 'agent_started') {
        if (!this.inited || this.starting === null) return;
        const { is } = e.data as { is: unknown };
        if (is === 'done') this.starting = null;
        else if (is === 'typed' && this.starting.agent !== null) this.starting.do = 'wait';
        return;
      }
      // From terminal frames only; display only, in this page's own words. Not from a document that
      // is stopped or not begun: one on its way as the pane is blanked still has its window.
      if (t === 'agent') {
        if (this.kind !== 'terminal' || !this.inited) return;
        const { state, layout, session } = e.data as { state: unknown; layout: unknown; session?: string };
        if (!AGENT_STATES.has(state) || (layout !== 'none' && !AGENT_LAYOUTS.has(layout))) return;
        const key = this.own && session !== undefined ? { session } : {};
        this.agentGate.offer(layout === 'none' ? null : ({ state, layout, ...key } as AgentBar));
        return;
      }
      // From terminal frames only; display only.
      if (SIGNAL_TYPES.has(t)) {
        if (this.kind === 'terminal') takeSignal(this, e.data as SignalMessage);
        return;
      }
      // Only what was asked for, from the frame it was asked of, and not from a document that is
      // stopped or not begun. App script can say it too: an app's frame is never asked.
      if (Object.hasOwn(MACHINE_TAKE, t)) {
        const k = t as MachineKind;
        if (!this.inited || !this.asked.has(k)) return;
        const m = MACHINE_TAKE[k](e.data);
        if (m !== null) this.machineGate[k].offer(m);
        return;
      }
      // From the frame that was given a key, and not once it is stopped.
      if (t === 'screen_keep' && !(this.own && this.inited)) return;
      if (!F_TO_D.has(t) || (this.kind === 'machine' && !CONNECTS.has(t))) return;
      this.onMessage?.(e.data as FrameIn);
    };
  }

  get el(): HTMLIFrameElement {
    return this.frameEl;
  }

  get isInited(): boolean {
    return this.inited;
  }

  agent = (): AgentBar | null => this.agentBar;

  onAgent = (fn: () => void): (() => void) => {
    this.agentWatchers.add(fn);
    return () => this.agentWatchers.delete(fn);
  };

  // A guest's frame, a shared terminal's and an app's are given nothing: what goes in here is
  // a key to notify this browser, for the user's own machine alone.
  push(sub: PushSub): void {
    if (this.own && this.inited) this.post({ v: 1, t: 'agent_push', ...sub });
  }

  unpush(endpoint: string): void {
    if (this.own && this.inited) this.post({ v: 1, t: 'agent_unpush', endpoint });
  }

  // Asks this frame's machine for something, or no longer does (null). A guest's frame, a shared
  // terminal's and an app's are never asked: it is the user's own machine's to tell its user.
  ask<K extends MachineKind>(kind: K, to: ((m: MachineSaid[K]) => void) | null): void {
    if (this.kind !== 'machine' && !this.own) return;
    const was = this.asked.has(kind);
    this.machineGate[kind].drop();
    if (to === null) this.asked.delete(kind);
    else this.asked.set(kind, to);
    if (this.inited && was !== (to !== null)) this.post(MACHINE_ASK[kind](to !== null));
  }

  private tell<K extends MachineKind>(kind: K, m: MachineSaid[K]): void {
    (this.asked.get(kind) as ((m: MachineSaid[K]) => void) | undefined)?.(m);
  }

  openAnswer(id: string, state: OpenState): void {
    if (this.own && this.inited) this.post({ v: 1, t: 'open_answer', id, state });
  }

  openReturn(id: string, url: string): void {
    if (this.own && this.inited) this.post({ v: 1, t: 'open_return', id, url });
  }

  // Starts a coding agent in this terminal, just made for it, once its frame has its init. Never a
  // guest's: this types. A frame loaded again types and sends nothing by itself: the one before may
  // have, and its word of it is lost where it was still on its way.
  // With null it holds the message and types nothing, until nameAgent() says which agent. Named
  // otherwise after that, the frame says what to type instead and types nothing, and once anything
  // was typed there it stays as it is.
  startAgent(agent: AgentId | null, how: 'start' | 'resume', text: string): void {
    if (!this.own) return;
    this.starting = { agent, do: how, again: false, text };
    if (this.inited) this.tellStart();
  }

  nameAgent(agent: AgentId): void {
    if (this.starting === null || this.starting.agent === agent || this.starting.do === 'wait') return;
    if (this.starting.agent !== null) this.starting.again = true;
    this.starting.agent = agent;
    if (this.inited) this.tellStart();
  }

  private tellStart(): void {
    if (this.starting === null) return;
    const { agent, do: how, again, text } = this.starting;
    this.post({
      v: 1,
      t: 'agent_start',
      do: agent === null ? 'hold' : how,
      ...(agent === null || agent === 'claude-code' ? {} : { agent }),
      ...(again ? { again } : {}),
      ...(text === '' ? {} : { text }),
    });
  }

  // An open app's content frame goes to a page the user chose in this page's own chrome.
  go(page: AppPage): void {
    if (this.kind === 'app' && this.inited) this.post({ v: 1, t: 'go', ...page });
  }

  // Shows this session's conversation, by the key its machine gave.
  openSession(key: string): void {
    if (!this.own) return;
    this.opening = key;
    if (this.inited) this.tellOpening();
  }

  private tellOpening(): void {
    if (this.opening === null) return;
    this.post({ v: 1, t: 'agent_session', session: this.opening });
    this.opening = null;
  }

  private tellPanes(): void {
    if (this.own) this.post({ v: 1, t: 'agent_panes', panes: panesMode() });
  }

  // The message moves no keys; whoever asks gives them after it (workspace/agent-bar.ts showLayout).
  agentLayout(layout: AgentLayout): void {
    if (this.inited) this.post({ v: 1, t: 'agent_layout', layout });
  }

  private agentGone(): void {
    for (const gate of Object.values(this.machineGate)) gate.drop();
    this.agentGate.drop();
    if (this.agentBar === null) return;
    this.setAgentBar(null);
  }

  private setAgentBar(bar: AgentBar | null): void {
    this.agentBar = bar;
    this.tint();
    for (const fn of [...this.agentWatchers]) fn();
  }

  tint(el = this.el): void {
    if (this.kind === 'terminal') el.style.backgroundColor = backdropOf(currentLook(), this.agentBar?.layout);
  }

  // The frame keeps its grid above it, and paints it.
  overhang(el = this.el): void {
    if (this.kind !== 'terminal') return;
    const px = overhangNow();
    el.style.height = px === 0 ? '' : `calc(100% + ${px}px)`;
    if (this.inited) this.post({ v: 1, t: 'overhang', px });
  }

  private make(title: string): HTMLIFrameElement {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', SANDBOX[this.kind]);
    el.setAttribute('allow', ALLOW[this.kind]);
    el.setAttribute('title', title);
    // Tab must never move the keys from frame to frame: the dashboard could not tell that from a
    // frame
    // taking them.
    el.tabIndex = -1;
    el.className = 'h-full w-full border-0 bg-background';
    // Until its init: one that did not load holds the browser's own error page. Not visibility, with
    // which it could not be given the keys meanwhile.
    el.style.opacity = '0';
    // Not the empty document it starts and ends with. By its address: WebKit reports a look into
    // another origin's frame as an error.
    el.addEventListener('load', () => {
      if (el === this.frameEl && el.src.startsWith(this.origin)) this.onLoad?.();
    });
    // A property, not style text. Until the frame draws, its element's colour is what shows: the
    // look's, so a terminal opens in it.
    this.tint(el);
    this.overhang(el);
    if (this.kind === 'machine') {
      el.hidden = true;
      el.inert = true;
      el.setAttribute('aria-hidden', 'true');
    }
    return el;
  }

  mount(parent: HTMLElement): void {
    if (this.el.parentElement === parent) return;
    window.addEventListener('message', this.listener);
    if (this.kind === 'terminal') terminals.add(this);
    this.offPanes();
    this.offPanes = onPanesMode(() => {
      if (!this.inited) return;
      this.tellPanes();
      if (this.asked.has('sessions')) this.post(MACHINE_ASK.sessions(true));
    });
    parent.appendChild(this.el);
  }

  load(): void {
    this.el.src = this.origin + ENTRY[this.kind];
  }

  post(msg: FrameOut): void {
    this.el.contentWindow?.postMessage(msg, this.origin);
    if (msg.t === 'offer') this.offered = true;
    if (msg.t !== 'init') return;
    if (this.offered && this.starting !== null) this.starting.again = true;
    this.offered = false;
    this.inited = true;
    this.el.style.opacity = '';
    if (overhangNow() > 0) this.overhang();
    if (pushNow !== null) this.push(pushNow);
    this.tellPanes();
    this.tellOpening();
    for (const kind of this.asked.keys()) this.post(MACHINE_ASK[kind](true));
    this.tellStart();
    if (waiting?.host !== this) return;
    const { activeElement, body } = this.el.ownerDocument;
    const { at, kept } = waiting;
    waiting = null;
    const free = !kept || activeElement === this.el || activeElement === body;
    const ok = free && performance.now() - at < GIVE_WAIT_MS;
    if (ok) this.give();
  }

  // A new element is a new window, so anything the outgoing document posts (a forged ready) fails
  // the
  // source check.
  reload(keepKeys = false): void {
    this.inited = false;
    resetSignals(this);
    this.setAgentSetup(false);
    this.agentGone();
    const old = this.frameEl;
    // An element swapped while unmounted would read as never mounted (start() would run again).
    if (old.parentElement === null) {
      old.src = this.origin + ENTRY[this.kind];
      return;
    }
    const had = keepKeys && old.ownerDocument.activeElement === old;
    const fresh = this.make(old.getAttribute('title') ?? '');
    this.frameEl = fresh;
    fresh.src = this.origin + ENTRY[this.kind];
    old.replaceWith(fresh);
    for (const fn of [...this.elementWatchers]) fn(fresh, old);
    if (!had) return;
    this.focus();
    waiting = { host: this, at: performance.now(), kept: true };
  }

  // The element stays mounted, so the pane does not take it for one never started. What ran in it
  // stops at once: its connection, its timers, an app's script.
  blank(): void {
    this.inited = false;
    if (waiting?.host === this) waiting = null;
    resetSignals(this);
    this.setAgentSetup(false);
    this.agentGone();
    this.el.src = 'about:blank';
  }

  onElement(fn: (el: HTMLIFrameElement, was: HTMLIFrameElement) => void): () => void {
    this.elementWatchers.add(fn);
    return () => this.elementWatchers.delete(fn);
  }

  // Not this.el.focus(): on Chromium and WebKit a sibling frame can then take the keys unseen. The
  // window's focus(), in the user's act, lets a frame focus itself on Chromium after 5 s idle; the
  // message is for WebKit, where the window's focus() alone moves no keys.
  focus(): void {
    // Before its init the frame drops every message, so the give waits. WebKit gives a frame the keys
    // later only if its window was focused now, in the user's act. On Chromium the keys of one
    // focused now can be lost as its document comes, and focus() then does nothing.
    waiting = this.inited ? null : { host: this, at: performance.now(), kept: false };
    if (this.inited || !chromium(this.el.ownerDocument)) this.give(this.inited);
  }

  // A terminal's Files panel, chosen from its pane's menu: the frame takes the keys for it, and
  // opens it only where its own stream may list folders.
  files(): void {
    if (this.kind !== 'terminal' || !this.inited) return;
    this.give(false);
    this.post({ v: 1, t: 'files' });
  }

  // Whether this terminal's frame has a question about the Claude Code plugin to ask.
  readonly hasAgentSetup = (): boolean => this.agentSetup;

  readonly onAgentSetup = (fn: () => void): (() => void) => {
    this.setupWatchers.add(fn);
    return () => this.setupWatchers.delete(fn);
  };

  private setAgentSetup(on: boolean): void {
    if (on === this.agentSetup) return;
    this.agentSetup = on;
    for (const fn of [...this.setupWatchers]) fn();
  }

  // That question, chosen from the pane's menu: the frame takes the keys for it.
  askAgent(): void {
    if (this.kind !== 'terminal' || !this.inited) return;
    this.give(false);
    this.post({ v: 1, t: 'agent_ask' });
  }

  rearm(): void {
    if (this.inited) this.post({ v: 1, t: 'focus' });
  }

  /** The wheel turned over this terminal's cover. It moves no keys. */
  wheel(e: WheelEvent): void {
    // Ctrl is the browser's zoom, and a pinch on a trackpad.
    if (!this.inited || !e.isTrusted || e.ctrlKey) return;
    const m = wheelMessage(e, this.el.getBoundingClientRect());
    if (m !== null) this.post(m);
  }

  /** A finger on this terminal's cover. It moves no keys. */
  touch(e: PointerEvent): void {
    if (e.type === 'pointerdown' && e.isPrimary && e.pointerType !== 'mouse') {
      const r = this.el.getBoundingClientRect();
      const x = Math.floor(e.clientX - r.left);
      const y = Math.floor(e.clientY - r.top);
      const inside = x >= 0 && y >= 0 && x < r.width && y < r.height;
      this.finger =
        this.inited && inside
          ? { id: e.pointerId, x, y, clientX: e.clientX, clientY: e.clientY, at: e.timeStamp }
          : null;
    }
    const f = this.finger;
    if (f === null || f.id !== e.pointerId) return;
    const phase = TOUCH_PHASE[e.type as keyof typeof TOUCH_PHASE];
    if (phase === 'end' || phase === 'cancel') this.finger = null;
    const dx = Math.round(e.clientX - f.clientX);
    const dy = Math.round(e.clientY - f.clientY);
    this.post({
      v: 1,
      t: 'touch',
      phase,
      x: f.x,
      y: f.y,
      dx: Math.abs(dx),
      dy: Math.abs(dy),
      ...(dx < 0 ? { left: true } : {}),
      ...(dy < 0 ? { up: true } : {}),
      at: Math.max(0, Math.round(e.timeStamp - f.at)),
    });
  }

  private give(andMessage = true): void {
    markGiven(this.el);
    const w = this.el.contentWindow;
    w?.focus();
    // On into the app's own window, in the same act. Handed on by the frame when it hears of it, the
    // keys could by then be elsewhere, which the browser tells that frame late: it took them back.
    if (this.kind === 'app' && w !== null && w.length > 0) w[0]?.focus();
    if (andMessage) this.post({ v: 1, t: 'focus' });
  }

  unmount(): void {
    this.inited = false;
    if (waiting?.host === this) waiting = null;
    window.removeEventListener('message', this.listener);
    for (const gate of Object.values(this.machineGate)) gate.drop();
    this.asked.clear();
    // Nothing of a closed tab goes on calling the user: its mark, and what it had waiting.
    resetSignals(this);
    terminals.delete(this);
    this.offPanes();
    // about:blank first so the frame's PC and app script stop at once.
    this.el.src = 'about:blank';
    this.el.remove();
  }
}
