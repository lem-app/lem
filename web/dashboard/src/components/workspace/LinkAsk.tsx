// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the terminal's own machine, pressed in it (runtime/local-link.ts). The question is the
// dashboard's own element over the frame's edge, so no frame can draw, click or answer it, and its
// buttons are armed: making an app lets this account reach that port, and a page of an app is a
// request with the user's cookies for it, which a program's text must not choose. So a link that
// names a page always asks, showing the whole address, even with the app open; a bare port opens
// as ever.

import { XIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import { discoverApps, type DiscoveredListener } from '@/api/discover';
import { appCreate, type ListenerApproval } from '@/api/operations';
import type { AppPage, FrameLink, InventoryItem } from '@/api/types';
import { useLem } from '@/app-context';
import { listenerText } from '@/components/dialogs/AppDialog';
import { useCreateResource } from '@/components/dialogs/create';
import { suggestedName } from '@/components/dialogs/FoundApps';
import { useLive } from '@/components/dialogs/use-live';
import { useArming, useOnScreen, useSeenToEnd } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { namesOn, nextName } from '@/lib/names';
import {
  appOnPort,
  hereHref,
  linkAddress,
  linkPage,
  linkPressed,
  linkTaken,
  LinkRate,
} from '@/runtime/local-link';
import { WorkspaceFull, type Tab } from '@/runtime/workspace';
import { OpenQuestion, SignInReturn, useOpenAsk } from './OpenAsk';

interface Ask {
  port: number;
  page?: AppPage;
  // The app already on that port: the question is only whether to open this page of it.
  app?: InventoryItem;
  name: string;
  addr?: DiscoveredListener['addr'];
  nothing: boolean;
  listener: ListenerApproval | null;
  busy: boolean;
  error: string | null;
}

const given = (e: unknown) => {
  if (!((e instanceof DOMException && e.name === 'AbortError') || e instanceof WorkspaceFull)) throw e;
};

export function LinkAsk({ tab }: { tab: Tab }) {
  const { api, signaling, workspace } = useLem();
  const inv = useInventory();
  const create = useCreateResource();
  const live = useLive();
  const [ask, setAsk] = useState<Ask | null>(null);
  const [away, setAway] = useState(false);
  const rate = useMemo(() => new LinkRate(), []);
  const invNow = useRef(inv);
  invNow.current = inv;
  const askNow = useRef(ask);
  askNow.current = ask;

  // page only after the user's click on the question that showed it: the new pane's first init
  // carries it, or an open pane is told to go there.
  const show = (item: InventoryItem, page?: AppPage) => {
    const open = workspace.snapshot.tabs.some((t) => t.ref.id === item.ref.id && t.guest === undefined);
    const p = open
      ? workspace.open(tab.machineId, tab.machineAlias, item)
      : workspace.beside(tab.id, tab.machineId, tab.machineAlias, item, page);
    if (open && page !== undefined) workspace.appGo(item.ref.id, page);
    p.catch(given);
  };

  const question = (port: number, page?: AppPage, app?: InventoryItem) => {
    setAsk({
      port,
      ...(page === undefined ? {} : { page }),
      ...(app === undefined ? {} : { app }),
      name: app === undefined ? `Port ${port}` : app.label,
      nothing: false,
      listener: null,
      busy: false,
      error: null,
    });
  };

  // The user's own press alone has the machine say what serves the port.
  const lookUp = (port: number) => {
    void discoverApps(api, signaling, workspace, tab.machineId, { signal: workspace.signal }).then((out) => {
      if (!live.current || out.kind !== 'listed') return;
      const here = out.discovery.listeners.filter((l) => l.port === port);
      setAsk((a) => {
        if (a === null || a.port !== port || a.busy || a.app !== undefined) return a;
        if (here.length === 0) return out.discovery.truncated ? a : { ...a, nothing: true };
        const l = here.find((x) => !x.foreign) ?? here[0];
        if (l === undefined) return a;
        const name = suggestedName(l);
        return { ...a, addr: l.addr, name: name === '' ? a.name : name };
      });
    });
  };
  // Always asked, even for a bare port with its app open: no press brought it.
  const opens = useOpenAsk(tab, {
    busy: () => askNow.current !== null,
    raise: ({ port, page }) => question(port, page, appOnPort(invNow.current.apps, tab.machineId, port)),
    drop: () => setAsk(null),
  });
  const done = (cancelled = false) => {
    opens.end(cancelled);
    setAsk(null);
  };

  // A tab put to rest takes its note with it.
  useEffect(() => {
    if (tab.idle !== null) setAway(false);
  }, [tab.idle]);

  useLayoutEffect(() => {
    if (tab.idle !== null) return;
    const host = tab.host;
    const take = (m: FrameLink) => {
      // Every one received counts against the rate.
      if (!rate.take(performance.now())) return;
      const kind = tab.ref.kind;
      // A guest has no permit to the owner's apps, and the press must not quietly do nothing.
      if (tab.guest !== undefined) {
        if (linkPressed({ kind, el: host.el, doc: document })) setAway(true);
        return;
      }
      if (!linkTaken({ kind, guest: tab.guest !== undefined, el: host.el, doc: document })) return;
      // The user's own press comes before what a program asked.
      opens.end();
      const app = appOnPort(invNow.current.apps, tab.machineId, m.port);
      const page = linkPage(m);
      if (app !== undefined && page === undefined) {
        setAsk(null);
        show(app);
        return;
      }
      question(m.port, page, app);
      if (app === undefined) lookUp(m.port);
    };
    host.onLink = take;
    return () => {
      if (host.onLink === take) host.onLink = null;
    };
  });

  const make = async (a: Ask, uid?: number | 'none') => {
    setAsk({ ...a, busy: true, error: null, listener: null });
    const machineId = tab.machineId;
    const name = nextName(a.name, namesOn(invNow.current, machineId, 'app'));
    const out = await create(machineId, appCreate(machineId, name, a.port, uid, a.addr));
    if (!live.current) return;
    if (out.kind === 'created') {
      done();
      show(out.item, a.page);
    } else if (out.kind === 'approval') setAsk({ ...a, busy: false, listener: out.listener });
    else setAsk({ ...a, busy: false, error: out.message });
  };

  if (away && tab.idle === null) return <AwayNote label={tab.label} onDismiss={() => setAway(false)} />;
  if (opens.page !== null && opens.page.app === undefined) {
    const { href, host, back } = opens.page;
    if (opens.signIn !== null)
      return (
        <SignInReturn
          site={host}
          signIn={opens.signIn}
          connected={opens.connected}
          label={tab.label}
          machine={tab.machineAlias}
          onGive={opens.giveBack}
          onCancel={() => done(true)}
        />
      );
    return (
      <OpenQuestion
        page={opens.page}
        label={tab.label}
        machine={tab.machineAlias}
        onOpen={() => {
          if (back === undefined) done();
          else opens.went(back);
          window.open(href, '_blank', 'noopener,noreferrer');
        }}
        onCancel={() => done(true)}
      />
    );
  }
  if (ask === null) return null;
  return (
    <LinkQuestion
      ask={ask}
      label={tab.label}
      machine={tab.machineAlias}
      onOpen={() => {
        if (ask.app === undefined) {
          void make(ask);
          return;
        }
        done();
        show(ask.app, ask.page);
      }}
      onAnyway={() => {
        const l = ask.listener;
        if (l !== null) void make(ask, l === 'none' ? 'none' : l.uid);
      }}
      // Only what the user pressed: this button waits for nothing.
      onHere={
        opens.page !== null
          ? undefined
          : () => {
              setAsk(null);
              window.open(hereHref(ask.port, ask.page), '_blank', 'noopener,noreferrer');
            }
      }
      onCancel={() => done(true)}
    />
  );
}

const AWAY = "This link opens on the owner's machine only.";

function AwayNote({ label, onDismiss }: { label: string; onDismiss: () => void }) {
  return (
    <div
      role="group"
      aria-label={`Link: ${label}`}
      className="absolute inset-x-2 top-2 z-10 flex items-center gap-2 rounded-lg border border-border bg-surface py-1.5 pr-1.5 pl-3 text-[13px] shadow-sm sm:text-sm"
      data-testid="link-away"
    >
      <p className="min-w-0 flex-1 truncate" role="status" title={AWAY}>
        {AWAY}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0 px-2 sm:px-3"
        aria-label="Dismiss"
        onClick={onDismiss}
      >
        <XIcon className="sm:hidden" aria-hidden="true" />
        <span className="hidden sm:inline">Dismiss</span>
      </Button>
    </div>
  );
}

// One row at any width: the words give way (whole in their title), the buttons never. On a phone
// the machine's name and Open on this device step aside: the phone is not the machine. A link to
// a page takes more rows, so its whole address can be read.
function LinkQuestion({
  ask,
  label,
  machine,
  onOpen,
  onAnyway,
  onHere,
  onCancel,
}: {
  ask: Ask;
  label: string;
  machine: string;
  onOpen: () => void;
  onAnyway: () => void;
  onHere: (() => void) | undefined;
  onCancel: () => void;
}) {
  const { port } = ask;
  const [short, long] =
    ask.error !== null
      ? [ask.error, ask.error]
      : ask.nothing
        ? [`Nothing on port ${port}.`, `Nothing is running on port ${port} on ${machine}.`]
        : ask.listener !== null
          ? [
              `Who serves port ${port}?`,
              `Port ${port} on ${machine} is served by ${listenerText(ask.listener)}. Opening it sends your requests, cookies included, to that program.`,
            ]
          : ask.app !== undefined
            ? [`Open this page of ${ask.name}?`, `Open this page of ${ask.name}?`]
            : [`Port ${port}`, `Add port ${port} on ${machine} as an app?`];
  const address = ask.page === undefined ? null : linkAddress(port, ask.page);
  const asking = ask.error === null && !ask.nothing && ask.listener === null;
  // By all that is asked: another link changes the port or page under a button that was ready for
  // the first.
  // A page of an app: the whole address the click consents to, readable without a sideways
  // scroll, at every step that opens it. The bar takes the rows it needs: the words, the address
  // (port first), the buttons.
  const paged = address !== null && (asking || ask.listener !== null);
  // A long address scrolls in its box: nothing arms until its end has been in view.
  // Each step that opens it is judged on its own.
  const screen = useOnScreen<HTMLDivElement>();
  const end = useSeenToEnd<HTMLElement>(
    paged && screen.on ? `${ask.listener === null ? 'open' : 'anyway'}\n${address}` : null,
  );
  const { armed, guard, say } = useArming(
    address === null ? long : `${long}\n${address}`,
    !screen.on || !end.seen,
  );
  const buttons = (
    <>
      {onHere !== undefined && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="hidden shrink-0 sm:inline-flex"
          onClick={onHere}
        >
          Open on this device
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0 px-2 sm:px-3"
        aria-label={ask.nothing ? 'Dismiss' : 'Cancel'}
        onClick={onCancel}
      >
        <XIcon className="sm:hidden" aria-hidden="true" />
        <span className="hidden sm:inline">{ask.nothing ? 'Dismiss' : 'Cancel'}</span>
      </Button>
      {!ask.nothing && ask.listener === null && (
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          aria-disabled={!armed || ask.busy}
          data-arm="link-open"
          onClick={guard('link-open', () => {
            if (!ask.busy) onOpen();
          })}
        >
          {say(
            'link-open',
            ask.app !== undefined ? (
              'Open'
            ) : ask.busy ? (
              'Adding…'
            ) : (
              <>
                <span className="sm:hidden">Add as app</span>
                <span className="hidden sm:inline">Add</span>
              </>
            ),
          )}
        </Button>
      )}
      {ask.listener !== null && (
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          aria-disabled={!armed}
          data-arm="link-anyway"
          onClick={guard('link-anyway', onAnyway)}
        >
          {say('link-anyway', 'Open anyway')}
        </Button>
      )}
    </>
  );
  if (paged)
    return (
      <div
        ref={screen.ref}
        role="group"
        aria-label={`Link: ${label}`}
        className="absolute inset-x-2 top-2 z-10 flex flex-col gap-1.5 rounded-lg border border-border bg-surface py-1.5 pr-1.5 pl-3 text-[13px] shadow-sm sm:text-sm"
        data-testid="link-ask"
      >
        <p role="status" title={long}>
          {long}
        </p>
        <code
          ref={end.ref}
          tabIndex={0}
          className="block max-h-40 overflow-y-auto rounded bg-subtle px-1.5 py-1 font-mono text-xs break-all whitespace-pre-wrap"
          data-testid="link-address"
          data-seen={end.seen ? 'end' : 'start'}
        >
          {address}
        </code>
        <div className="flex justify-end gap-2">{buttons}</div>
      </div>
    );
  return (
    <div
      ref={screen.ref}
      role="group"
      aria-label={`Link: ${label}`}
      className="absolute inset-x-2 top-2 z-10 flex items-center gap-2 rounded-lg border border-border bg-surface py-1.5 pr-1.5 pl-3 text-[13px] shadow-sm sm:text-sm"
      data-testid="link-ask"
    >
      <p
        className={cn('min-w-0 flex-1 truncate', ask.error !== null && 'text-destructive')}
        role={ask.error !== null ? 'alert' : 'status'}
        title={long}
      >
        <span className="sm:hidden">{short}</span>
        <span className="hidden sm:inline">{long}</span>
      </p>
      {buttons}
    </div>
  );
}
