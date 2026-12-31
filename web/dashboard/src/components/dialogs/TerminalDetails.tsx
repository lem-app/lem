// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowCounterClockwiseIcon, CopyIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@lem/design-system/react/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { FrameOut, TerminalTimings } from '@/api/types';
import { useLem } from '@/app-context';
import { pathWord, useConn } from '@/components/workspace/conn';
import {
  OPENING_STEPS,
  RENDERER_NAME,
  TIMING_ROWS,
  TIMINGS_ASK_MS,
  ms,
  timingsOk,
  timingsText,
} from '@/runtime/timings';
import type { DialogProps } from './controller';

export interface TimingsHost {
  post(msg: FrameOut): void;
  onTimings: ((t: TerminalTimings) => void) | null;
}

// Asks while shown, and takes one answer per ask: a frame cannot fill the view unasked.
function useTimings(host: TimingsHost) {
  const [t, setT] = useState<TerminalTimings | null>(null);
  const waiting = useRef(false);
  const ask = useCallback(
    (reset: boolean) => {
      waiting.current = true;
      host.post(reset ? { v: 1, t: 'timings_ask', reset: true } : { v: 1, t: 'timings_ask' });
    },
    [host],
  );
  useEffect(() => {
    const take = (m: TerminalTimings) => {
      if (!waiting.current) return;
      waiting.current = false;
      if (timingsOk(m)) setT(m);
    };
    host.onTimings = take;
    ask(false);
    const every = setInterval(() => {
      if (document.visibilityState === 'visible') ask(false);
    }, TIMINGS_ASK_MS);
    return () => {
      clearInterval(every);
      if (host.onTimings === take) host.onTimings = null;
      waiting.current = false;
    };
  }, [host, ask]);
  return { t, startOver: () => ask(true) };
}

export function TerminalDetails({
  host,
  label,
  machineAlias,
  path,
  close,
}: {
  host: TimingsHost;
  label: string;
  machineAlias: string;
  path: string;
  close: () => void;
}) {
  const { t, startOver } = useTimings(host);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (t === null) return;
    void navigator.clipboard.writeText(timingsText(t, path)).then(
      () => setCopied(true),
      () => {},
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Terminal details</DialogTitle>
        <DialogDescription>
          {label} on {machineAlias}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Renderer</dt>
          <dd data-testid="timings-renderer">{t === null ? '—' : RENDERER_NAME[t.r]}</dd>
          <dt className="text-muted-foreground">Path</dt>
          <dd>{path}</dd>
        </dl>
        <table className="w-full text-sm tabular-nums" data-testid="timings">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 text-left font-normal" />
              <th className="py-1 text-right font-normal">Median</th>
              <th className="py-1 text-right font-normal">95th</th>
              <th className="py-1 text-right font-normal">Count</th>
            </tr>
          </thead>
          <tbody>
            {TIMING_ROWS.map(([k, name]) => {
              const f = t?.[k];
              const none = f === undefined || f.n === 0;
              return (
                <tr key={k} data-testid={`timings-${k}`}>
                  <th scope="row" className="py-1 pr-2 text-left font-normal">
                    {name}
                  </th>
                  <td className="py-1 text-right">{none ? '—' : ms(f.p50)}</td>
                  <td className="py-1 text-right">{none ? '—' : ms(f.p95)}</td>
                  <td className="py-1 text-right">{f?.n ?? 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <table className="w-full text-sm tabular-nums" data-testid="opening">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 text-left font-normal">Last opening</th>
              <th className="py-1 text-right font-normal" />
            </tr>
          </thead>
          <tbody>
            {OPENING_STEPS.map(([k, name]) => {
              const v = t?.opening?.[k];
              return (
                <tr key={k} data-testid={`opening-${k}`}>
                  <th scope="row" className="py-1 pr-2 text-left font-normal">
                    {name}
                  </th>
                  <td className="py-1 text-right">{v === undefined ? '—' : ms(v)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={startOver}>
          <ArrowCounterClockwiseIcon aria-hidden="true" />
          Start over
        </Button>
        <Button onClick={copy} disabled={t === null}>
          <CopyIcon aria-hidden="true" />
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function pathText(p: string | null): string {
  return p === null ? 'Not connected' : p.charAt(0).toUpperCase() + p.slice(1);
}

export function TerminalDetailsDialog({ request, close }: DialogProps<'terminal-details'>) {
  const { workspace } = useLem();
  const tab = useSyncExternalStore(workspace.subscribe, () =>
    workspace.snapshot.tabs.find((x) => x.id === request.tabId),
  );
  const framed = tab !== undefined && tab.host !== null && tab.ref.kind === 'terminal' ? tab : null;
  useEffect(() => {
    if (framed === null) close();
  }, [framed, close]);
  const s = useConn(tab ?? { conn: null, idle: 'unchecked' });
  if (framed === null) return null;
  return (
    <TerminalDetails
      host={framed.host}
      label={framed.label}
      machineAlias={framed.machineAlias}
      path={pathText(pathWord(s))}
      close={close}
    />
  );
}
