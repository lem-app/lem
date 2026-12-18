// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the terminal's own machine, pressed in it (runtime/local-link.ts). The question is the
// dashboard's own element over the frame's edge, so no frame can draw, click or answer it, and its
// buttons are armed: making an app lets this account reach that port.

import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { discoverApps, type DiscoveredListener } from '@/api/discover';
import { appCreate, type ListenerApproval } from '@/api/operations';
import type { FrameLink, InventoryItem } from '@/api/types';
import { useLem } from '@/app-context';
import { listenerText } from '@/components/dialogs/AppDialog';
import { useCreateResource } from '@/components/dialogs/create';
import { suggestedName } from '@/components/dialogs/FoundApps';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/card';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { namesOn, nextName } from '@/lib/names';
import { appOnPort, hereHref, linkTaken, LinkRate } from '@/runtime/local-link';
import { WorkspaceFull, type Tab } from '@/runtime/workspace';

interface Ask {
  port: number;
  path?: string;
  name: string;
  named: boolean;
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
  const rate = useMemo(() => new LinkRate(), []);
  const invNow = useRef(inv);
  invNow.current = inv;

  const show = (item: InventoryItem, path: string | undefined) => {
    const open = workspace.snapshot.tabs.some((t) => t.ref.id === item.ref.id && t.guest === undefined);
    const p = open
      ? workspace.open(tab.machineId, tab.machineAlias, item)
      : workspace.beside(tab.id, tab.machineId, tab.machineAlias, item, path);
    p.catch(given);
  };

  useLayoutEffect(() => {
    if (tab.idle !== null) return;
    const host = tab.host;
    const take = (m: FrameLink) => {
      // Every one received counts against the rate.
      if (!rate.take(performance.now())) return;
      const kind = tab.ref.kind;
      if (!linkTaken({ kind, guest: tab.guest !== undefined, el: host.el, doc: document })) return;
      const app = appOnPort(invNow.current.apps, tab.machineId, m.port);
      if (app !== undefined) {
        setAsk(null);
        show(app, m.path);
        return;
      }
      setAsk({
        port: m.port,
        ...(m.path === undefined ? {} : { path: m.path }),
        name: `Port ${m.port}`,
        named: false,
        nothing: false,
        listener: null,
        busy: false,
        error: null,
      });
      void discoverApps(api, signaling, tab.machineId, { signal: workspace.signal }).then((out) => {
        if (!live.current || out.kind !== 'listed') return;
        const here = out.discovery.listeners.filter((l) => l.port === m.port);
        setAsk((a) => {
          if (a === null || a.port !== m.port || a.busy) return a;
          if (here.length === 0) return out.discovery.truncated ? a : { ...a, nothing: true };
          const l = here.find((x) => !x.foreign) ?? here[0];
          if (l === undefined) return a;
          const name = suggestedName(l);
          return { ...a, addr: l.addr, name: a.named || name === '' ? a.name : name };
        });
      });
    };
    host.onLink = take;
    return () => {
      if (host.onLink === take) host.onLink = null;
    };
  });

  const make = async (a: Ask, uid?: number | 'none') => {
    setAsk({ ...a, busy: true, error: null, listener: null });
    const machineId = tab.machineId;
    const name = nextName(a.name.trim() || `Port ${a.port}`, namesOn(invNow.current, machineId, 'app'));
    const out = await create(machineId, appCreate(machineId, name, a.port, uid, a.addr));
    if (!live.current) return;
    if (out.kind === 'created') {
      setAsk(null);
      show(out.item, a.path);
    } else if (out.kind === 'approval') setAsk({ ...a, busy: false, listener: out.listener });
    else setAsk({ ...a, busy: false, error: out.message });
  };

  if (ask === null) return null;
  return (
    <LinkQuestion
      ask={ask}
      id={tab.id}
      label={tab.label}
      machine={tab.machineAlias}
      onName={(name) => setAsk({ ...ask, name, named: true })}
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

function LinkQuestion({
  ask,
  id,
  label,
  machine,
  onName,
  onOpen,
  onAnyway,
  onHere,
  onCancel,
}: {
  ask: Ask;
  id: string;
  label: string;
  machine: string;
  onName: (name: string) => void;
  onOpen: () => void;
  onAnyway: () => void;
  onHere: () => void;
  onCancel: () => void;
}) {
  const { armed, guard, say } = useArming(
    ask.nothing ? 'nothing' : ask.listener !== null ? 'listener' : 'ask',
  );
  const submit = (e: FormEvent) => e.preventDefault();
  const { port } = ask;
  return (
    <form
      role="group"
      aria-label={`Link: ${label}`}
      className="absolute inset-x-2 top-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-sm shadow-sm"
      data-testid="link-ask"
      onSubmit={submit}
    >
      {ask.nothing ? (
        <p className="min-w-0 flex-1" role="status">
          Nothing is running on port {port} on {machine}.
        </p>
      ) : ask.listener !== null ? (
        <p className="min-w-0 flex-1" role="status">
          Port {port} on {machine} is served by {listenerText(ask.listener)}. Opening it sends your requests,
          cookies included, to that program.
        </p>
      ) : (
        <>
          <p className="min-w-0 flex-1" role="status">
            Open port {port} on {machine} as an app?
          </p>
          <span className="flex items-center gap-2">
            <Label htmlFor={`link-name-${id}`} className="sr-only">
              Name
            </Label>
            <Input
              id={`link-name-${id}`}
              value={ask.name}
              maxLength={64}
              disabled={ask.busy}
              className="h-8 w-40"
              onChange={(e) => onName(e.target.value)}
            />
          </span>
        </>
      )}
      <span className="flex shrink-0 flex-wrap gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onHere}>
          Open on this device
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>
          {ask.nothing ? 'Dismiss' : 'Cancel'}
        </Button>
        {!ask.nothing && ask.listener === null && (
          <Button
            type="button"
            size="sm"
            aria-disabled={!armed || ask.busy}
            data-arm="link-open"
            onClick={guard('link-open', () => {
              if (!ask.busy && ask.name.trim() !== '') onOpen();
            })}
          >
            {say('link-open', ask.busy ? 'Opening…' : 'Open')}
          </Button>
        )}
        {ask.listener !== null && (
          <Button
            type="button"
            size="sm"
            aria-disabled={!armed}
            data-arm="link-anyway"
            onClick={guard('link-anyway', onAnyway)}
          >
            {say('link-anyway', 'Open anyway')}
          </Button>
        )}
      </span>
      {ask.error !== null && (
        <p className="w-full text-destructive" role="alert">
          {ask.error}
        </p>
      )}
    </form>
  );
}
