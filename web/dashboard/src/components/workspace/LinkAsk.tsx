// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the terminal's own machine, pressed in it (runtime/local-link.ts). The question is the
// dashboard's own element over the frame's edge, so no frame can draw, click or answer it, and its
// buttons are armed: making an app lets this account reach that port.

import { XIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { discoverApps, type DiscoveredListener } from '@/api/discover';
import { appCreate, type ListenerApproval } from '@/api/operations';
import type { FrameLink, InventoryItem } from '@/api/types';
import { useLem } from '@/app-context';
import { listenerText } from '@/components/dialogs/AppDialog';
import { useCreateResource } from '@/components/dialogs/create';
import { suggestedName } from '@/components/dialogs/FoundApps';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { namesOn, nextName } from '@/lib/names';
import { cn } from '@/lib/utils';
import { appOnPort, hereHref, linkPressed, linkTaken, LinkRate } from '@/runtime/local-link';
import { WorkspaceFull, type Tab } from '@/runtime/workspace';

interface Ask {
  port: number;
  path?: string;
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

  // At /: an app's frame takes a first path only from a tab's own shell, never a pane.
  const show = (item: InventoryItem) => {
    const open = workspace.snapshot.tabs.some((t) => t.ref.id === item.ref.id && t.guest === undefined);
    const p = open
      ? workspace.open(tab.machineId, tab.machineAlias, item)
      : workspace.beside(tab.id, tab.machineId, tab.machineAlias, item);
    p.catch(given);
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
      const app = appOnPort(invNow.current.apps, tab.machineId, m.port);
      if (app !== undefined) {
        setAsk(null);
        show(app);
        return;
      }
      setAsk({
        port: m.port,
        ...(m.path === undefined ? {} : { path: m.path }),
        name: `Port ${m.port}`,
        nothing: false,
        listener: null,
        busy: false,
        error: null,
      });
      void discoverApps(api, signaling, workspace, tab.machineId, { signal: workspace.signal }).then(
        (out) => {
          if (!live.current || out.kind !== 'listed') return;
          const here = out.discovery.listeners.filter((l) => l.port === m.port);
          setAsk((a) => {
            if (a === null || a.port !== m.port || a.busy) return a;
            if (here.length === 0) return out.discovery.truncated ? a : { ...a, nothing: true };
            const l = here.find((x) => !x.foreign) ?? here[0];
            if (l === undefined) return a;
            const name = suggestedName(l);
            return { ...a, addr: l.addr, name: name === '' ? a.name : name };
          });
        },
      );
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
      setAsk(null);
      show(out.item);
    } else if (out.kind === 'approval') setAsk({ ...a, busy: false, listener: out.listener });
    else setAsk({ ...a, busy: false, error: out.message });
  };

  if (away && tab.idle === null) return <AwayNote label={tab.label} onDismiss={() => setAway(false)} />;
  if (ask === null) return null;
  return (
    <LinkQuestion
      ask={ask}
      label={tab.label}
      machine={tab.machineAlias}
      onOpen={() => void make(ask)}
      onAnyway={() => {
        const l = ask.listener;
        if (l !== null) void make(ask, l === 'none' ? 'none' : l.uid);
      }}
      onHere={() => {
        setAsk(null);
        window.open(hereHref(ask.port, ask.path), '_blank', 'noopener,noreferrer');
      }}
      onCancel={() => setAsk(null)}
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
// the machine's name and Open on this device step aside: the phone is not the machine.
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
  onHere: () => void;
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
          : [
              `Port ${port}`,
              `Add port ${port} on ${machine} as an app?${ask.path === undefined ? '' : ` (${ask.path})`}`,
            ];
  // By all that is asked: another link changes the port under a button that was ready for the first.
  const { armed, guard, say } = useArming(long);
  return (
    <div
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
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="hidden shrink-0 sm:inline-flex"
        onClick={onHere}
      >
        Open on this device
      </Button>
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
            ask.busy ? (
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
    </div>
  );
}
