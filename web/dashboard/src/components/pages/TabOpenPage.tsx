// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * /tab/<label> (ADR-0014 §4.2 step 4): the dashboard decides whether a
 * resource opens in its own tab. A GET with no side effect until Open. The
 * fragment was read and removed before anything ran (main.tsx,
 * lib/own-tab.ts captureTabOpen); signed out, the sign-in page came first
 * (App.tsx) and the fragment is gone. Then, in this order:
 *
 *   1. the w found, if any, is taken from storage (removed, whatever comes);
 *   2. a label not exactly t[a-z2-7]{20}: Not found, no request;
 *   3. the label resolved through the control plane, and checked to be the
 *      one this dashboard computes for that resource and user: else Not
 *      found, and nothing else (no navigation);
 *   4. no fragment: back to the label's start page (location.replace), a
 *      fresh open; a fragment that is not exactly the shell's: refused;
 *   5. a fresh intent of this label and user (the Workspace's click): Open
 *      at once; otherwise the confirm page, its Open armed (lib/arming.ts);
 *   6. Open: POST /v1/tabs with b as the binding and i as the open ID, then
 *      location.replace to the land URL the control plane built, once it is
 *      checked to be exactly this label's land page for this i.
 */

import {
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  CircleNotchIcon,
  CursorClickIcon,
  EyeIcon,
  KeyboardIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ProblemError } from '@/api/client';
import type { ShareItem, ShareRole, TabResolveResponse } from '@/api/types';
import { useLem, type Lem } from '@/app-context';
import { ownTabCost } from '@/components/own-tab/OwnTab';
import { Text } from '@/components/sharing/bits';
import { GuestMarker } from '@/components/sharing/Presence';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import {
  landUrlOk,
  markMoved,
  markOpened,
  mayRestart,
  restartAnswered,
  startUrl,
  TAB_LABEL_RE,
  TAB_PATH_PREFIX,
  tabLabelFor,
  tabNav,
  tabOpenFor,
  takeIntentKind,
  type TabOpenRecord,
} from '@/lib/own-tab';
import { navigate } from '@/lib/router';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { tabStorage } from '@/lib/sharing';
import { pageStorage } from '@/runtime/persist';

/** The resource a label names for this user, as the control plane said. */
interface Target {
  machineId: string;
  resource: string;
  shareId?: string;
}

type Step =
  | { s: 'resolving' }
  | { s: 'not-found' }
  | { s: 'bad-link' }
  | { s: 'loop' }
  | { s: 'confirm'; target: Target }
  | { s: 'opening' }
  | { s: 'used' }
  | { s: 'failed'; message: string }
  | { s: 'stuck' };

const message = (e: unknown): string => (e instanceof Error ? e.message : 'Failed.');

/**
 * Asks for the code and goes to the land URL. Once per page load
 * (rec.used): a double click, a second render or a remount asks no more.
 * Resolves to what the page shows if it did not leave.
 */
async function mint(
  lem: Lem,
  rec: TabOpenRecord,
  label: string,
  target: Target,
  stuck: () => void,
): Promise<Step> {
  const frag = rec.frag;
  if (rec.used || frag.kind !== 'open') return { s: 'used' };
  rec.used = true;
  // Program copy goes only with the owner's own terminal: this browser's
  // mode for the machine (ADR-0014 §9). A guest's is never sent.
  const copy =
    target.shareId === undefined && target.resource.startsWith('trm_')
      ? lem.workspace.copy.mode(target.machineId)
      : undefined;
  let url: string;
  try {
    url = await lem.api.createTab({
      user_id: lem.session.user.id,
      machine_id: target.machineId,
      resource: target.resource,
      ...(target.shareId === undefined ? {} : { share_id: target.shareId }),
      ...(copy === undefined ? {} : { copy }),
      binding: frag.b,
      open_id: frag.i,
    });
  } catch (e) {
    if (e instanceof ProblemError && e.problem.code === 'not_found') return { s: 'not-found' };
    if (e instanceof ProblemError && e.problem.code === 'rate_limited')
      return {
        s: 'failed',
        message: 'Too many tabs were opened in the last minute. Wait a minute, then try again.',
      };
    return { s: 'failed', message: message(e) };
  }
  // Only this label's land page, with this open's i, is ever navigated to.
  if (!landUrlOk(url, label, lem.cfg, frag.i))
    return { s: 'failed', message: 'Lem answered an unexpected address.' };
  markOpened(pageStorage());
  // The Workspace's own click from a pane: the pane moves here at this
  // mint, before the tab connects (watchMoved; ADR-0014 §13).
  if (rec.intent === true && rec.move && frag.w !== null) markMoved(pageStorage(), frag.w);
  // Asked again while this page stays (lib/replace.ts); stuck, if never left.
  tabNav.replace(url, stuck);
  return { s: 'opening' };
}

export function TabOpenPage({ label, notFound }: { label: string; notFound: ReactNode }) {
  const lem = useLem();
  const [step, setStep] = useState<Step>({ s: 'resolving' });
  const [attempt, setAttempt] = useState(0);
  const rec = useRef<TabOpenRecord>(tabOpenFor(`${TAB_PATH_PREFIX}${label}`));
  // The page's own values, read when its effect runs (it runs per label).
  const now = useRef(lem);
  now.current = lem;

  useEffect(() => {
    const r = tabOpenFor(`${TAB_PATH_PREFIX}${label}`);
    rec.current = r;
    const { api, cfg, session } = now.current;
    let live = true;
    const show = (s: Step) => live && setStep(s);
    // 1. Any w found is removed, whatever the outcome; taken once.
    if (r.intent === null) {
      const kind =
        r.frag.kind !== 'none' && r.frag.w !== null
          ? takeIntentKind(pageStorage(), r.frag.w, label, session.user.id)
          : 'none';
      r.intent = kind !== 'none';
      r.move = kind === 'move';
    }
    // 2. Only a t label is asked about.
    if (!TAB_LABEL_RE.test(label)) {
      show({ s: 'not-found' });
      return;
    }
    if (r.used) {
      show({ s: 'used' });
      return;
    }
    setStep({ s: 'resolving' });
    void (async () => {
      // 3. The control plane says which resource it is, if it is one of
      // this user's; this dashboard computes its label again.
      let found: TabResolveResponse | null;
      try {
        found = await api.resolveTab(label);
      } catch (e) {
        show({ s: 'failed', message: message(e) });
        return;
      }
      if (found === null) return show({ s: 'not-found' });
      const ids = { cpOrigin: cfg.cpOrigin, userId: session.user.id, machineId: found.machine_id };
      const mine = await tabLabelFor({ ...ids, resourceId: found.resource }).catch(() => '');
      if (!live) return;
      if (mine !== label) return show({ s: 'not-found' });
      const target: Target = {
        machineId: found.machine_id,
        resource: found.resource,
        ...(found.share_id === undefined ? {} : { shareId: found.share_id }),
      };
      // 4. No fragment: a fresh open, from the start page; unless the
      // shell sent us back with none already (a loop: shown, not sent).
      if (r.frag.kind === 'none') {
        if (!mayRestart(tabStorage(), label)) return show({ s: 'loop' });
        r.used = true;
        show({ s: 'opening' });
        tabNav.replace(startUrl(label, cfg), () => show({ s: 'stuck' }));
        return;
      }
      if (r.frag.kind === 'bad') return show({ s: 'bad-link' });
      restartAnswered(tabStorage());
      // 5. The Workspace's own click, or the confirm page.
      if (r.intent === true) {
        show({ s: 'opening' });
        show(await mint(now.current, r, label, target, () => show({ s: 'stuck' })));
        return;
      }
      show({ s: 'confirm', target });
    })();
    return () => {
      live = false;
    };
  }, [label, attempt]);

  switch (step.s) {
    case 'not-found':
      return notFound;
    case 'resolving':
    case 'opening':
      return <Busy>{step.s === 'resolving' ? 'Checking…' : 'Opening in its own tab…'}</Busy>;
    case 'confirm':
      return (
        <Confirm
          target={step.target}
          onOpen={() => {
            setStep({ s: 'opening' });
            void mint(lem, rec.current, label, step.target, () => setStep({ s: 'stuck' })).then(setStep);
          }}
        />
      );
    case 'bad-link':
      return (
        <Notice title="This link can’t be used">
          It was not made by Lem for this browser, or it was changed on the way. Open the app or terminal in
          its own tab from Lem again.
        </Notice>
      );
    case 'used':
      return (
        <Notice title="This link was already used">
          Open the app or terminal in its own tab from Lem again.
        </Notice>
      );
    case 'loop':
      return (
        <Notice
          title="Lem could not open this in its own tab"
          action={
            <Button
              variant="outline"
              onClick={() => {
                restartAnswered(tabStorage());
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          }
        >
          The tab came back without what Lem needs to open it.
        </Notice>
      );
    case 'failed':
      return <Notice title="Lem could not open this in its own tab">{step.message}</Notice>;
    case 'stuck':
      // The bounce never left this page (lib/replace.ts gave up): a fresh
      // open from the label's start page.
      return (
        <Notice
          title="Lem could not open this in its own tab"
          action={
            <Button
              variant="outline"
              onClick={() => {
                setStep({ s: 'opening' });
                tabNav.replace(startUrl(label, lem.cfg), () => setStep({ s: 'stuck' }));
              }}
            >
              Try again
            </Button>
          }
        />
      );
  }
}

function Busy({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}

function Notice({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Card className="mx-auto max-w-md" data-testid="own-tab-notice">
      <CardHeader className="gap-2 p-7 pb-2">
        <CardTitle className="text-xl">{title}</CardTitle>
        {children !== undefined && <CardDescription>{children}</CardDescription>}
      </CardHeader>
      <CardContent className="flex justify-end gap-2 p-7 pt-4">
        {action}
        <Button variant="outline" onClick={() => navigate('/')}>
          <ArrowLeftIcon aria-hidden="true" />
          Back to home
        </Button>
      </CardContent>
    </Card>
  );
}

/**
 * The confirm page: what, on which machine, whose (the bar's mark: none on
 * the user's own, as in the Workspace; Shared with you, who shared it and
 * the guest's role), and the Lem
 * account signed in. Names come from the dashboard's own lists, as text,
 * and wrap whole: never cut to a prefix (a tooltip is no help on touch).
 * Open is armed, and waits for a guest's share to be known; Cancel goes
 * home.
 */
function Confirm({ target, onOpen }: { target: Target; onOpen: () => void }) {
  const { session } = useLem();
  const inv = useInventory();
  const { shared } = useSharing();
  const sharing = useSharingStore();
  const guest = target.shareId !== undefined;
  const app = target.resource.startsWith('app_');
  // A guest's share, as the control plane lists it now (its role included):
  // Open waits for it.
  const [looked, setLooked] = useState(false);
  useEffect(() => {
    if (!guest || sharing === null) return;
    let live = true;
    void sharing.refresh('shared').finally(() => live && setLooked(true));
    return () => {
      live = false;
    };
  }, [guest, sharing]);
  let name: string | undefined;
  let machine: string | undefined;
  let share: ShareItem | undefined;
  if (!guest) {
    machine = inv.machine(target.machineId)?.alias;
    const list = inv.resources[target.machineId];
    name =
      list?.state === 'ok'
        ? list.value.resources.find((r) => r.ref.id === target.resource)?.label
        : undefined;
  } else {
    share = shared.state === 'ok' ? shared.value.find((s) => s.id === target.shareId) : undefined;
    name = share?.resource_label;
    machine = share?.machine_alias;
  }
  // A guest's Open waits for this page's own look at the share list: a
  // share cached from before could show a role since changed.
  const ready = !guest || (share !== undefined && looked);
  const gone = guest && share === undefined && (looked || sharing === null);
  const { user } = session;
  const shown = [name, machine, share?.owner_name, share?.owner_email, share?.role].join('\n');
  const { armed, guard, say } = useArming(shown);
  return (
    <Card className="mx-auto max-w-md" data-testid="own-tab-confirm">
      <CardHeader className="gap-3 p-7 pb-2">
        {guest && (
          <span className="flex flex-wrap items-center gap-2">
            <GuestMarker />
            {share !== undefined && <RoleBadge role={share.role} />}
          </span>
        )}
        <CardTitle className="text-xl">
          Open <Text wrap value={name ?? (app ? 'this app' : 'this terminal')} /> on{' '}
          <Text wrap value={machine ?? 'its machine'} /> in its own tab?
        </CardTitle>
        {share !== undefined && (
          <CardDescription data-testid="own-tab-shared-by">
            Shared by <Text wrap value={share.owner_name} />
            {share.owner_email !== undefined && (
              <>
                {' ('}
                <Text wrap value={share.owner_email} />)
              </>
            )}
            .
          </CardDescription>
        )}
        {gone && (
          <CardDescription data-testid="own-tab-share-gone">
            Lem could not find this share. It may have ended.
          </CardDescription>
        )}
        {app && <CardDescription data-testid="own-tab-cost">{ownTabCost('app')}</CardDescription>}
        <CardDescription data-testid="own-tab-account">
          Signed in as <Text wrap value={user.name} className="font-medium text-foreground" />
          {user.email !== undefined && (
            <>
              {' ('}
              <Text wrap value={user.email} />)
            </>
          )}
          .
        </CardDescription>
      </CardHeader>
      <CardContent className="flex justify-end gap-2 p-7 pt-4">
        <Button variant="outline" onClick={() => navigate('/')}>
          Cancel
        </Button>
        <Button
          data-arm="open"
          aria-disabled={!armed || !ready}
          onClick={guard('open', () => {
            if (ready) onOpen();
          })}
        >
          <ArrowSquareOutIcon aria-hidden="true" />
          {say('open', 'Open')}
        </Button>
      </CardContent>
    </Card>
  );
}

/** A guest's role, in the words the guest's bar uses (ADR-0014 §7.1). */
function RoleBadge({ role }: { role: ShareRole }) {
  switch (role) {
    case 'app.user':
      return (
        <Badge variant="outline" data-testid="own-tab-role">
          <CursorClickIcon className="size-3" aria-hidden="true" />
          Can use
        </Badge>
      );
    case 'terminal.viewer':
      return (
        <Badge variant="warning" data-testid="own-tab-role">
          <EyeIcon className="size-3" aria-hidden="true" />
          View only
        </Badge>
      );
    case 'terminal.typist':
      return (
        <Badge variant="outline" data-testid="own-tab-role">
          <KeyboardIcon className="size-3" aria-hidden="true" />
          Can type
        </Badge>
      );
  }
}
