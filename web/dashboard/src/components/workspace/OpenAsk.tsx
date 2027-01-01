// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A program in the terminal asks to open a web page (runtime/open-ask.ts). The question is the
// dashboard's own element over the frame's edge, as a link's is (LinkAsk.tsx), and what it opens is
// the address it shows.

import { XIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { FieldError, Input, Label } from '@lem/design-system/react/card';
import { useLem } from '@/app-context';
import { useArming, useOnScreen, useSeenToEnd } from '@/lib/arming';
import { hostEnds, OPEN_ASKS, openPage, pastedReturn, type OpenPage } from '@/runtime/open-ask';
import { signalsOf } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';
import { useConn, type TabStatus } from './conn';

const LIVE: ReadonlySet<TabStatus> = new Set(['loading', 'connecting', 'open']);

// A sign-in the user has gone to, until the program has the address it ended on. sent: that is on its
// way; failed: the program did not take it.
export interface SignIn {
  back: string;
  is: 'open' | 'sent' | 'failed';
}

// The page asked for, while its question is up. busy: another question of this pane is. raise: put
// up the question for an app's page; drop: take it down.
export function useOpenAsk(
  tab: Tab,
  on: { busy: () => boolean; raise: (app: NonNullable<OpenPage['app']>) => void; drop: () => void },
): {
  page: OpenPage | null;
  signIn: SignIn | null;
  connected: boolean;
  went: (back: string) => void;
  giveBack: (address: string) => void;
  end: (cancelled?: boolean) => void;
} {
  const { workspace } = useLem();
  const [page, setPage] = useState<OpenPage | null>(null);
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const held = useRef<{ page: OpenPage; ids: Set<string>; answer: (id: string) => void } | null>(null);
  const now = useRef(on);
  now.current = on;
  const terminal = tab.ref.id;
  const host = tab.host;

  const end = useCallback(
    (cancelled = false) => {
      const h = held.current;
      if (h === null) return;
      held.current = null;
      if (cancelled) workspace.opens.cancelled(terminal, performance.now());
      for (const id of h.ids) h.answer(id);
      setPage(null);
      setSignIn(null);
    },
    [workspace, terminal],
  );
  const drop = useCallback(() => {
    if (held.current === null) return;
    end();
    now.current.drop();
  }, [end]);

  useLayoutEffect(() => {
    if (host === null || tab.guest !== undefined) return;
    const take = ({ id, url }: { id: string; url: string }): boolean => {
      const asked = openPage(url);
      if (asked === null) return false;
      const h = held.current;
      if (h !== null) {
        if (h.page.href !== asked.href || h.ids.size >= OPEN_ASKS.same) return false;
        h.ids.add(id);
        return true;
      }
      if (now.current.busy() || !workspace.opens.take(terminal, tab.machineId, performance.now()))
        return false;
      held.current = { page: asked, ids: new Set([id]), answer: (i) => host.openAnswer(i, 'closed') };
      setPage(asked);
      if (asked.app !== undefined) now.current.raise(asked.app);
      return true;
    };
    const gone = (id: string): void => {
      const h = held.current;
      if (h !== null && h.ids.delete(id) && h.ids.size === 0) drop();
    };
    const returned = (id: string, ok: boolean): void => {
      if (held.current?.ids.has(id) !== true) return;
      if (ok) end();
      else setSignIn((s) => s && { ...s, is: 'failed' });
    };
    host.onOpen = take;
    host.onOpenGone = gone;
    host.onOpenReturned = returned;
    return () => {
      if (host.onOpenReturned === returned) host.onOpenReturned = null;
      if (host.onOpen === take) host.onOpen = null;
      if (host.onOpenGone === gone) host.onOpenGone = null;
      // A question goes with its frame. Where that is gone already, as of a suspended pane, the
      // stream's end tells the engine.
      drop();
    };
  }, [host, tab.guest, tab.machineId, terminal, workspace, drop, end]);

  // A connection on its way back keeps it: the program may be there still.
  const { status } = useConn(tab);
  const stopped = !LIVE.has(status);
  useEffect(() => {
    if (page === null || host === null) return;
    if (stopped) {
      drop();
      return;
    }
    const signals = signalsOf(host);
    signals.ask();
    const timer = window.setTimeout(drop, OPEN_ASKS.lastsMs);
    return () => {
      window.clearTimeout(timer);
      signals.askOver();
    };
  }, [page, stopped, host, drop]);

  const went = (back: string) => setSignIn({ back, is: 'open' });
  const giveBack = (address: string) => {
    const id = [...(held.current?.ids ?? [])].at(-1);
    if (id === undefined || host === null) return;
    setSignIn((s) => s && { ...s, is: 'sent' });
    host.openReturn(id, address);
  };
  return { page, signIn, connected: status === 'open', went, giveBack, end };
}

const BOX =
  'absolute inset-x-2 top-2 z-10 flex flex-col gap-1.5 rounded-lg border border-border bg-surface py-1.5 pr-1.5 pl-3 text-[13px] shadow-sm sm:text-sm';

function Asker({ label, machine }: { label: string; machine: string }) {
  return (
    <p className="break-words text-muted-foreground">
      From <em>{label}</em> on <em>{machine}</em>
    </p>
  );
}

function CancelButton({ onCancel }: { onCancel: () => void }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="shrink-0 px-2 sm:px-3"
      aria-label="Cancel"
      onClick={onCancel}
    >
      <XIcon className="sm:hidden" aria-hidden="true" />
      <span className="hidden sm:inline">Cancel</span>
    </Button>
  );
}

// The browser went to back, which is the machine's own and nothing on this device. The address it
// has there holds the sign-in's code: it is in this field and goes to the program alone.
export function SignInReturn({
  site,
  signIn,
  connected,
  label,
  machine,
  onGive,
  onCancel,
}: {
  // The host of the page that was opened, in ASCII.
  site: string;
  signIn: SignIn;
  connected: boolean;
  label: string;
  machine: string;
  onGive: (address: string) => void;
  onCancel: () => void;
}) {
  const field = useId();
  const [start, end] = hostEnds(site);
  const [text, setText] = useState('');
  const address = pastedReturn(signIn.back, text);
  const ready = address !== null && connected && signIn.is !== 'sent';
  const wrong =
    text.trim() !== '' && address === null
      ? `This sign-in ends on ${signIn.back}`
      : signIn.is === 'failed'
        ? 'The program did not take it. Start the sign-in again.'
        : null;
  return (
    <form
      aria-label={`Sign-in at ${site}: ${label}`}
      className={BOX}
      data-testid="open-return"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onGive(address);
      }}
    >
      <div>
        <Label htmlFor={field}>Paste the address the sign-in ended on</Label>
        <p className="flex font-medium" data-testid="open-return-site">
          <span className="shrink-0 whitespace-pre">Sign-in at </span>
          {start !== '' && <span className="min-w-6 shrink-9999 truncate">{start}</span>}
          {/* A line starts at a label, or the end of notbank.example could stand there as bank.example. */}
          <span className="min-w-0">
            {end.split(/(?<=\.)/).map((l, i) => (
              <span key={i} className="inline-block break-all">
                {l}
              </span>
            ))}
          </span>
        </p>
        <Asker label={label} machine={machine} />
      </div>
      <Input
        id={field}
        type="text"
        inputMode="url"
        // Browsers keep what a field had, for the page's next load, unless it says so.
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={signIn.back}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {wrong !== null && (
        <FieldError role="alert" className="break-words">
          {wrong}
        </FieldError>
      )}
      <div className="flex justify-end gap-2">
        <CancelButton onCancel={onCancel} />
        <Button type="submit" size="sm" className="shrink-0" aria-disabled={!ready}>
          Finish
        </Button>
      </div>
    </form>
  );
}

export function OpenQuestion({
  page,
  label,
  machine,
  onOpen,
  onCancel,
}: {
  page: OpenPage;
  label: string;
  machine: string;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const screen = useOnScreen<HTMLDivElement>();
  const end = useSeenToEnd<HTMLElement>(screen.on ? page.href : null);
  const { armed, guard, say } = useArming(page.href, !screen.on || !end.seen);
  return (
    <div
      ref={screen.ref}
      role="group"
      aria-label={`Web page: ${label}`}
      className={BOX}
      data-testid="open-ask"
    >
      <div role="status">
        <p className="font-medium break-all" data-testid="open-host">
          Open {page.host}?
        </p>
        <Asker label={label} machine={machine} />
      </div>
      <code
        ref={end.ref}
        tabIndex={0}
        className="block max-h-40 overflow-y-auto rounded bg-subtle px-1.5 py-1 font-mono text-xs break-all whitespace-pre-wrap"
        data-testid="open-address"
        data-seen={screen.on && end.seen ? 'end' : 'start'}
      >
        {page.href}
      </code>
      <div className="flex justify-end gap-2">
        <CancelButton onCancel={onCancel} />
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          aria-disabled={!armed}
          data-arm="open-page"
          onClick={guard('open-page', onOpen)}
        >
          {say('open-page', 'Open')}
        </Button>
      </div>
    </div>
  );
}
