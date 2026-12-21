// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
import { LinkMachineButton, usePin } from '@/components/dialogs/LinkMachineDialog';
import { grantMembers } from '@/device/delegation';
import type { MachinePin } from '@/device/device';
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
import { KEY_FAILED_TEXT, UNLINKED_TEXT } from '@/runtime/connection';
import { pageStorage } from '@/runtime/persist';
import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';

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
  // The owner's machine is not linked to this browser: the tab could connect to nothing. then: what
  // follows once it is.
  | { s: 'unlinked'; target: Target; then: 'mint' | 'confirm' }
  | { s: 'opening' }
  | { s: 'used' }
  | { s: 'failed'; message: string }
  | { s: 'stuck' };

const message = (e: unknown): string => (e instanceof Error ? e.message : 'Failed.');

// This browser's pin of the owner's machine; null when it has none (or no key at all). Throws when
// the page names another origin suffix than the key was made under: no tab is asked for then.
async function ownPin(lem: Lem, target: Target): Promise<MachinePin | null> {
  const device = lem.workspace.device;
  if (device === null) return null;
  await device.originSuffix();
  return device.pin(target.machineId);
}

// Once per page load (rec.used): a double click, a second render or a remount asks no more.
async function mint(
  lem: Lem,
  rec: TabOpenRecord,
  label: string,
  target: Target,
  stuck: () => void,
): Promise<Step> {
  const frag = rec.frag;
  if (rec.used || frag.kind !== 'open') return { s: 'used' };
  const device = lem.workspace.device;
  let pin: MachinePin | null = null;
  if (target.shareId === undefined) {
    // Before the one try is spent: a tab opened without the browser's grant connects to nothing.
    try {
      pin = await ownPin(lem, target);
    } catch {
      return { s: 'failed', message: KEY_FAILED_TEXT };
    }
    if (pin === null) return { s: 'unlinked', target, then: 'mint' };
    if (rec.used) return { s: 'used' };
  }
  rec.used = true;
  // Program copy goes only with the owner's own terminal; a guest's is never sent.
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
  // The owner's own tab gets this browser's grant for this one resource, sealed with n, which the
  // control plane never saw. A guest's gets none.
  if (pin !== null && device !== null) {
    try {
      const { d, entries, tOrigin } = await device.delegate({
        cpOrigin: lem.cfg.cpOrigin,
        tLabel: label,
        originPort: lem.cfg.originPort,
        binding: decodeBase64Url(frag.b),
        machineId: target.machineId,
        res: target.resource,
        pin,
      });
      // The grant goes only to a tab under the suffix this browser pinned.
      if (!url.startsWith(`${tOrigin}/`))
        return { s: 'failed', message: 'Lem answered an unexpected address.' };
      url += await grantMembers(d, entries, frag.n);
    } catch {
      return { s: 'failed', message: KEY_FAILED_TEXT };
    }
  }
  markOpened(pageStorage());
  if (rec.intent === true && rec.move && frag.w !== null) markMoved(pageStorage(), frag.w);
  tabNav.replace(url, stuck);
  return { s: 'opening' };
}

export function TabOpenPage({ label, notFound }: { label: string; notFound: ReactNode }) {
  const lem = useLem();
  const [step, setStep] = useState<Step>({ s: 'resolving' });
  const [attempt, setAttempt] = useState(0);
  const rec = useRef<TabOpenRecord>(tabOpenFor(`${TAB_PATH_PREFIX}${label}`));
  const now = useRef(lem);
  now.current = lem;

  useEffect(() => {
    const r = tabOpenFor(`${TAB_PATH_PREFIX}${label}`);
    rec.current = r;
    const { api, cfg, session } = now.current;
    let live = true;
    const show = (s: Step) => live && setStep(s);
    // Any w found is removed, whatever the outcome.
    if (r.intent === null) {
      const kind =
        r.frag.kind !== 'none' && r.frag.w !== null
          ? takeIntentKind(pageStorage(), r.frag.w, label, session.user.id)
          : 'none';
      r.intent = kind !== 'none';
      r.move = kind === 'move';
    }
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
      // The CP says which resource it is; this dashboard computes its label again and refuses a
      // mismatch.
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
      // Unless the shell already sent us back with none (a loop: shown, not sent).
      if (r.frag.kind === 'none') {
        if (!mayRestart(tabStorage(), label)) return show({ s: 'loop' });
        r.used = true;
        show({ s: 'opening' });
        tabNav.replace(startUrl(label, cfg), () => show({ s: 'stuck' }));
        return;
      }
      if (r.frag.kind === 'bad') return show({ s: 'bad-link' });
      restartAnswered(tabStorage());
      if (target.shareId === undefined) {
        let pin: MachinePin | null;
        try {
          pin = await ownPin(now.current, target);
        } catch {
          return show({ s: 'failed', message: KEY_FAILED_TEXT });
        }
        if (!live) return;
        if (pin === null)
          return show({ s: 'unlinked', target, then: r.intent === true ? 'mint' : 'confirm' });
      }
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
    case 'unlinked':
      return (
        <Unlinked
          machineId={step.target.machineId}
          onLinked={() => {
            if (step.then === 'confirm') return setStep({ s: 'confirm', target: step.target });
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

// Goes on by itself once this browser holds the machine's pin, as a pane waiting for it does.
function Unlinked({ machineId, onLinked }: { machineId: string; onLinked: () => void }) {
  const { workspace } = useLem();
  const pin = usePin(workspace.device, machineId);
  const went = useRef(false);
  const go = useRef(onLinked);
  go.current = onLinked;
  useEffect(() => {
    if (pin === null || pin === undefined || went.current) return;
    went.current = true;
    go.current();
  }, [pin]);
  return (
    <Card className="mx-auto max-w-md" data-testid="own-tab-unlinked">
      <CardHeader className="gap-2 p-7 pb-2">
        <CardTitle className="text-xl">{UNLINKED_TEXT}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap justify-end gap-2 p-7 pt-4">
        <LinkMachineButton machineId={machineId} />
      </CardContent>
    </Card>
  );
}

function Confirm({ target, onOpen }: { target: Target; onOpen: () => void }) {
  const { session } = useLem();
  const inv = useInventory();
  const { shared } = useSharing();
  const sharing = useSharingStore();
  const guest = target.shareId !== undefined;
  const app = target.resource.startsWith('app_');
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
  // A guest's Open waits for this page's own look at the share list: a cached share could show a
  // role since changed.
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
