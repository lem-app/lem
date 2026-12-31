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
import { Button } from '@lem/design-system/react/button';
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@lem/design-system/react/card';
import { ProblemError } from '@/api/client';
import type { ShareItem, ShareRole, TabResolveResponse } from '@/api/types';
import { useLem, useLock, type Lem } from '@/app-context';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { ownTabCost } from '@/components/own-tab/OwnTab';
import { Text } from '@/components/sharing/bits';
import { GuestMarker } from '@/components/sharing/Presence';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import {
  landUrlOk,
  markDelegated,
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
  takeIntentOnce,
  withHandover,
  withName,
  writeIntent,
  type TabKey,
  type TabOpenRecord,
} from '@/lib/own-tab';
import { navigate } from '@/lib/router';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { guestMachine, tabStorage } from '@/lib/sharing';
import type { Lock } from '@/lock/keeper';
import { LockStop, STOP_TEXT, type Stop } from '@/lock/stop';
import { readHandover } from '@/lock/tab';
import { isPlaceholder } from '@/machine/open-names';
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
  // This browser needs a touch before it can let the tab in.
  | { s: 'unlock'; target: Target }
  | { s: 'stopped'; stop: Stop }
  | { s: 'opening' }
  | { s: 'used' }
  | { s: 'failed'; message: string }
  | { s: 'stuck' };

const message = (e: unknown): string => (e instanceof Error ? e.message : 'Failed.');

const STRANGER = 'This is listed as shared by somebody else, but it was opened as your own.';
const NOT_KEPT = 'This browser does not let Lem keep data, so the tab could not be opened.';

// For a tab that sent a key, and only after its own w was good: asks for the handover first, so that
// where there is none no code is minted either.
async function letIn(
  lem: Lem,
  rec: TabOpenRecord,
  key: TabKey,
  label: string,
  target: Target,
  stuck: () => void,
): Promise<Step> {
  if (rec.used) return { s: 'used' };
  rec.used = true;
  let word: Uint8Array | 'off' | 'none';
  try {
    const { machineId, resource } = target;
    const got = await lem.lock.delegate({ machineId, resource }, decodeBase64Url(key.k));
    // Its answer is in by now. What was signed under the wrong lock goes nowhere.
    if (lem.lock.view.machines.get(machineId)?.other === true) throw new LockStop('unlock');
    // Not off: that a tab may forget its machine's key is said only where the lock is known to be over.
    word = got === null ? 'none' : got === 'off' ? 'off' : got.handover;
  } catch (e) {
    if (!(e instanceof LockStop)) return { s: 'failed', message: message(e) };
    if (e.what !== 'unlock') return { s: 'stopped', stop: e.what };
    // Once a card is on screen the click is over: whatever comes next opens the tab again with a key
    // of its own, and this one is never signed for.
    rec.used = false;
    rec.intent = false;
    return { s: 'unlock', target };
  }
  rec.used = false;
  const step = await mint(lem, rec, label, target, stuck, (url) => withHandover(url, word, key.n));
  const { until } = lem.lock.view;
  if (
    step.s === 'opening' &&
    until !== null &&
    typeof word !== 'string' &&
    (readHandover(word)?.delegation ?? null) !== null
  )
    markDelegated(pageStorage(), until);
  return step;
}

// Opens the tab again from its start, with a w of this page's own. Whatever key the address held is
// dropped unread.
function again(
  lem: Lem,
  rec: TabOpenRecord,
  label: string,
  target: Target,
  locked: boolean,
  stuck: () => void,
): Step {
  if (rec.used || rec.frag.kind !== 'open') return { s: 'used' };
  const w = writeIntent(pageStorage(), label, lem.session.user.id);
  if (w === null) return { s: 'failed', message: NOT_KEPT };
  rec.used = true;
  const lock = locked && target.shareId === undefined ? { r: rec.frag.i } : null;
  tabNav.replace(startUrl(label, lem.cfg, w, null, lock), stuck);
  return { s: 'opening' };
}

// Until what this browser keeps of its lock has been read, the view says neither locked nor open.
function stored(lock: Lock): Promise<void> {
  return new Promise((resolve) => {
    let off = () => {};
    const look = () => {
      if (lock.view.kept === 'loading') return;
      off();
      resolve();
    };
    off = lock.subscribe(look);
    look();
  });
}

// Whether this browser's lock has a say in an opening, or why there is none to be. The lock is asked as a
// pane asks it: a machine it knows is refused where the control plane calls it somebody else's, or the
// person another account's.
async function lockSays(lem: Lem, rec: TabOpenRecord, target: Target): Promise<Step | boolean> {
  const { lock } = lem;
  const guest = target.shareId !== undefined;
  await stored(lock);
  if (lock.view.kept !== 'none' && !guest) return true;
  try {
    await lock.machine(target.machineId, null, guest);
  } catch (e) {
    return e instanceof LockStop ? { s: 'stopped', stop: e.what } : { s: 'failed', message: message(e) };
  }
  // Only a click on one of the owner's own asks a tab for a key.
  if (guest)
    return rec.frag.kind === 'open' && rec.frag.lock !== undefined
      ? { s: 'failed', message: STRANGER }
      : false;
  if (rec.frag.kind !== 'open' || rec.frag.refused !== true) return false;
  // The machine is asked itself: that it has a lock is not the tab's word to give.
  const { machines } = await lem.api.machines();
  const there = machines.filter((m) => m.machine_id === target.machineId);
  return (await lock.look(there)) === 'locked' || lock.view.kept !== 'none';
}

// Whether the next step is a touch: there is a lock, this browser has no pass, and the machine is not
// known to stand open. Or the machine has another lock than the one this browser is open under.
function needsTouch(lem: Lem, target: Target): boolean {
  const { state, machines } = lem.lock.view;
  const m = machines.get(target.machineId);
  return m?.other === true || (state === 'locked' && m?.off !== true);
}

// Longer than a list takes to come. The tab opens without its name rather than wait.
const NAME_WAIT_MS = 2_000;

// For one of the owner's own whose machine sealed its name, which the tab cannot open.
async function ownName(lem: Lem, target: Target): Promise<string | null> {
  if (target.shareId !== undefined) return null;
  const late = new Promise<null>((r) => setTimeout(() => r(null), NAME_WAIT_MS));
  const list = await Promise.race([lem.api.resources(target.machineId).catch(() => null), late]);
  const item = list?.resources.find((r) => r.ref.id === target.resource);
  return item?.name === undefined || isPlaceholder(item) ? null : item.label;
}

// Once per page load (rec.used): a double click, a second render or a remount asks no more.
async function mint(
  lem: Lem,
  rec: TabOpenRecord,
  label: string,
  target: Target,
  stuck: () => void,
  answer: (land: string) => string = (land) => land,
): Promise<Step> {
  const frag = rec.frag;
  if (rec.used || frag.kind !== 'open') return { s: 'used' };
  rec.used = true;
  // Program copy goes only with the owner's own terminal; a guest's is never sent.
  const copy =
    target.shareId === undefined && target.resource.startsWith('trm_')
      ? lem.workspace.copy.mode(target.machineId)
      : undefined;
  const name = ownName(lem, target);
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
  if (rec.intent === true && rec.move && frag.w !== null) markMoved(pageStorage(), frag.w);
  tabNav.replace(withName(answer(url), await name), stuck);
  return { s: 'opening' };
}

export function TabOpenPage({ label, notFound }: { label: string; notFound: ReactNode }) {
  const lem = useLem();
  const [step, setStep] = useState<Step>({ s: 'resolving' });
  const [attempt, setAttempt] = useState(0);
  const rec = useRef<TabOpenRecord>(tabOpenFor(`${TAB_PATH_PREFIX}${label}`));
  const now = useRef(lem);
  // Whether the open goes by this browser's lock, once that is known.
  const asked = useRef(false);
  now.current = lem;

  useEffect(() => {
    const r = tabOpenFor(`${TAB_PATH_PREFIX}${label}`);
    rec.current = r;
    const { api, cfg, session } = now.current;
    let live = true;
    const show = (s: Step) => live && setStep(s);
    // Any w found is removed, whatever the outcome.
    if (r.intent === null)
      r.taking ??=
        r.frag.kind !== 'none' && r.frag.w !== null
          ? takeIntentOnce(navigator.locks, pageStorage(), r.frag.w, label, session.user.id)
          : Promise.resolve('none');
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
      if (r.intent === null) {
        const kind = await (r.taking ?? 'none');
        r.intent = kind !== 'none';
        r.move = kind === 'move';
      }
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
      const { lock } = r.frag;
      let locked: Step | boolean;
      try {
        locked = await lockSays(now.current, r, target);
      } catch (e) {
        return show({ s: 'failed', message: message(e) });
      }
      if (!live) return;
      if (typeof locked !== 'boolean') return show(locked);
      asked.current = locked;
      const stuck = () => show({ s: 'stuck' });
      if (r.intent === true) {
        // The tab was not asked for a key and should have been, or the other way round: once more, and
        // never a code for a tab that could not be let in.
        if (locked !== (lock !== undefined)) {
          if (!mayRestart(tabStorage(), label)) return show({ s: 'loop' });
          return show(again(now.current, r, label, target, locked, stuck));
        }
        restartAnswered(tabStorage());
        show({ s: 'opening' });
        return show(
          lock === undefined
            ? await mint(now.current, r, label, target, stuck)
            : await letIn(now.current, r, lock, label, target, stuck),
        );
      }
      restartAnswered(tabStorage());
      show(locked && needsTouch(now.current, target) ? { s: 'unlock', target } : { s: 'confirm', target });
    })();
    return () => {
      live = false;
    };
  }, [label, attempt]);

  const reopen = (target: Target) =>
    setStep(again(lem, rec.current, label, target, true, () => setStep({ s: 'stuck' })));

  switch (step.s) {
    case 'not-found':
      return notFound;
    case 'unlock':
      return (
        <Unlock
          target={step.target}
          onUnlocked={() => reopen(step.target)}
          onOpened={() => setStep({ s: 'confirm', target: step.target })}
        />
      );
    case 'stopped':
      return <Notice title="Lem could not open this in its own tab">{STOP_TEXT[step.stop]}</Notice>;
    case 'resolving':
    case 'opening':
      return <Busy>{step.s === 'resolving' ? 'Checking…' : 'Opening in its own tab…'}</Busy>;
    case 'confirm':
      return (
        <Confirm
          target={step.target}
          onOpen={() => {
            const { frag } = rec.current;
            if (asked.current || (frag.kind === 'open' && frag.lock !== undefined))
              return setStep(
                again(lem, rec.current, label, step.target, asked.current, () => setStep({ s: 'stuck' })),
              );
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

function useOwnNames(target: Target): { name: string | undefined; machine: string | undefined } {
  const inv = useInventory();
  if (target.shareId !== undefined) return { name: undefined, machine: undefined };
  const list = inv.resources[target.machineId];
  return {
    machine: inv.machine(target.machineId)?.alias,
    name:
      list?.state === 'ok'
        ? list.value.resources.find((r) => r.ref.id === target.resource)?.label
        : undefined,
  };
}

// How long the card may still say that the touch was its own, once this browser is unlocked.
export const OWN_TOUCH_MS = 1_000;

// A touch on this card is the person's yes to opening what it names. A pass that came any other way,
// such as from another tab, is not: they are asked as on any other arrival.
function Unlock({
  target,
  onUnlocked,
  onOpened,
}: {
  target: Target;
  onUnlocked: () => void;
  onOpened: () => void;
}) {
  const view = useLock();
  const open = view.state === 'open' && view.machines.get(target.machineId)?.other !== true;
  const { name, machine } = useOwnNames(target);
  const app = target.resource.startsWith('app_');
  const opened = useRef(onOpened);
  opened.current = onOpened;
  // The card may answer after the person has left this page, which must not take them back.
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => opened.current(), OWN_TOUCH_MS);
    return () => window.clearTimeout(t);
  }, [open]);
  return (
    <UnlockCard
      className="mx-auto max-w-md"
      machineId={target.machineId}
      opens={{
        name: name ?? (app ? 'this app' : 'this terminal'),
        machine: machine ?? 'its machine',
        note: app && <p>{ownTabCost('app')}</p>,
      }}
      onUnlocked={() => here.current && onUnlocked()}
    />
  );
}

function Confirm({ target, onOpen }: { target: Target; onOpen: () => void }) {
  const { session } = useLem();
  const own = useOwnNames(target);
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
  let { name, machine } = own;
  let share: ShareItem | undefined;
  if (guest) {
    share = shared.state === 'ok' ? shared.value.find((s) => s.id === target.shareId) : undefined;
    name = share?.resource_label;
    machine = share === undefined ? undefined : guestMachine(share.machine_alias, share.owner_name);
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
