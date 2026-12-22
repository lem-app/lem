// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, FingerprintIcon, KeyIcon, LockIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import type { MachineSummary } from '@/api/types';
import { useLem, useLock } from '@/app-context';
import { useDialogs, type DialogProps } from '@/components/dialogs/controller';
import { Text } from '@/components/sharing/bits';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { LockStop, passkeys, STANDING_TEXT, STOP_TEXT, type LockView } from '@/lock/keeper';
import { FAILED, failure, OUTCOME_TEXT, useAttempt } from './attempt';
import { Names } from './Names';
import { passkeyName } from './passkey-name';
import {
  isOn,
  lockRows,
  lockTitle,
  rowName,
  standingText,
  unheard,
  untold,
  UNTOLD,
  type LockRow,
} from './standing';
import { UnlockCard } from './UnlockCard';

export function TurnOn() {
  const dialogs = useDialogs();
  return (
    <Button onClick={() => dialogs.open({ kind: 'lock-on' })}>
      <LockIcon aria-hidden="true" />
      Turn on Lock
    </Button>
  );
}

type Step =
  | { s: 'checking' }
  // Whether there is a lock already could not be found out, so none may be made.
  | { s: 'stopped'; why: string }
  | { s: 'locked'; made: boolean }
  // The very machines that were asked and are shown: one listed later is not locked unseen.
  | { s: 'ready'; machines: MachineSummary[]; silent: ReadonlyMap<string, string> }
  | { s: 'creating' }
  | { s: 'created'; again: () => void }
  | { s: 'using' }
  // why: null where it threw, which useAttempt has the words for.
  | { s: 'not-on'; why: string | null; made: boolean }
  | { s: 'over' };

const NO_MACHINE = 'Add a machine first.';
const UNREAD = 'Your machines could not be read.';
const SILENT = 'None of your machines answered, so Lem cannot tell whether Lock is on already.';

export function TurnOnDialog({ close }: DialogProps<'lock-on'>) {
  const { lock, session } = useLem();
  const inv = useInventory();
  const view = useLock();
  const [step, setStep] = useState<Step>({ s: 'checking' });
  const { failed, run, stop } = useAttempt();
  const name = useRef(passkeyName(session.user));
  // A passkey is in the person's password manager, whatever came of it.
  const made = useRef(false);
  const listed = inv.machines;
  const list = useRef(listed);
  list.current = listed;

  const checking = step.s === 'checking' && listed.state !== 'loading';
  useEffect(() => {
    if (!checking) return;
    let live = true;
    const show = (s: Step) => {
      if (live) setStep(s);
    };
    const l = list.current;
    if (l.state !== 'ok') return show({ s: 'stopped', why: UNREAD });
    const machines = l.value.filter((m) => m.status === 'active');
    if (machines.length === 0) return show({ s: 'stopped', why: NO_MACHINE });
    lock.look(machines).then(
      (found) => {
        if (untold(lock.view)) return show({ s: 'stopped', why: STOP_TEXT.storage });
        if (found === 'locked') return show({ s: 'locked', made: made.current });
        if (found === 'silent') return show({ s: 'stopped', why: SILENT });
        // What the browser could not learn of a machine, and so says before the first touch.
        const silent = new Map<string, string>();
        for (const m of machines) {
          const at = lock.view.machines.get(m.machine_id);
          const why = unheard({ stands: at?.stands ?? 'unknown', reached: at?.reached ?? false });
          if (why !== null) silent.set(m.machine_id, why);
        }
        show({ s: 'ready', machines, silent });
      },
      (e: unknown) => show({ s: 'stopped', why: e instanceof LockStop ? e.message : SILENT }),
    );
    return () => {
      live = false;
    };
  }, [checking, lock]);

  const turnOn = (machines: MachineSummary[]) => {
    setStep({ s: 'creating' });
    void run((signal) => {
      const k = passkeys(signal);
      const create: typeof k.create = async (o) => {
        const c = await k.create(o);
        made.current = true;
        return c;
      };
      // Left meanwhile: going on with the signal over ends it without a dialog.
      return lock.turnOn({ ...k, create }, name.current, machines, (again) =>
        signal.aborted ? again() : setStep({ s: 'created', again }),
      );
    }).then((out) => {
      if ((typeof out === 'object' && out !== null) || signed(lock.view)) return setStep({ s: 'over' });
      if (out === 'locked') return setStep({ s: 'locked', made: made.current });
      setStep({ s: 'not-on', why: out === null ? null : OUTCOME_TEXT[out], made: made.current });
    });
  };

  // How it ended is for the press to say and not for the closing: the touch may have been given already,
  // and a passkey that Lock now hangs on must not be called useless.
  const leave = () => {
    if (step.s !== 'created' && step.s !== 'using' && !(step.s === 'creating' && made.current))
      return close();
    stop();
    if (step.s === 'created') step.again();
  };
  const handing = step.s === 'using' && signed(view);

  const ready = step.s === 'ready' ? step : null;
  const names = ready?.machines.map((m) => `${rowName(m)} ${ready.silent.get(m.machine_id)}`).join('\n');
  const { armed, guard, say } = useArming(
    `${step.s}\n${names ?? ''}`,
    step.s !== 'ready' && step.s !== 'created',
  );

  const rows = lockRows(view, listed.state === 'ok' ? listed.value : []);
  const [title, description] = ((): [string, string] => {
    switch (step.s) {
      case 'locked':
      case 'over':
        if (untold(view)) return [UNTOLD, STOP_TEXT.storage];
        return [
          lockTitle(rows),
          rows.every(isOn)
            ? 'Your machines open only with your passkey, except for what you share.'
            : 'A machine that is not locked still opens for any browser signed in to your account, and what is open there stays open.',
        ];
      case 'not-on':
        return ['Lock is not on', step.why ?? failed ?? FAILED];
      case 'created':
      case 'using':
        if (handing) return ['Turning on Lock', 'Waiting for your machines to say that they are locked.'];
        return ['Passkey created', 'Use it once to turn Lock on. Nothing is locked yet.'];
      default:
        return [
          'Turn on Lock',
          'Your machines then open only with your passkey. Each browser asks for it once every 30 days.',
        ];
    }
  })();

  if (step.s === 'locked' && view.state !== 'open')
    return (
      <Dialog open onOpenChange={(open) => !open && close()}>
        <DialogHeader>
          <DialogTitle>{view.known ? 'Lock is on already' : 'A machine says it has a lock'}</DialogTitle>
          {!view.known && (
            <DialogDescription>
              This browser could not check whose lock it is, so it did not turn on Lock.
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogBody className="pb-6">
          {step.made && <Made name={name.current} />}
          <UnlockCard bare onUnlocked={close} />
        </DialogBody>
      </Dialog>
    );
  // Locked, and this browser is in: there is nothing to unlock, only how each machine stands.
  const over = step.s === 'over' || step.s === 'locked';
  const asking = step.s === 'checking' || step.s === 'stopped' || step.s === 'ready' || step.s === 'creating';
  return (
    <Dialog open onOpenChange={(open) => !open && leave()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{description}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        {asking && (
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
            <li>Every share ends, and what is open now closes.</li>
            <li>
              If you lose every passkey, the only way back is <code className="font-mono">lem unlock</code> in
              a terminal on each machine.
            </li>
          </ul>
        )}
        {step.s === 'checking' && <Busy>Asking your machines…</Busy>}
        {step.s === 'creating' && <Busy>Waiting for your passkey…</Busy>}
        {step.s === 'using' && <Busy>Turning on Lock…</Busy>}
        {step.s === 'stopped' && <Alert variant="warning">{step.why}</Alert>}
        {ready !== null && (
          <Machines machines={ready.machines} silent={ready.silent} again={view.mayRetire} />
        )}
        {step.s === 'not-on' && step.made && <Made name={name.current} />}
        {(over || handing) && !untold(view) && (
          <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Machines">
            {rows.map((r) => (
              <Row key={r.id} row={r} asked={handing} />
            ))}
          </ul>
        )}
      </DialogBody>
      <DialogFooter>
        {over ? (
          <Button onClick={close}>Done</Button>
        ) : handing ? null : (
          <Button variant="outline" onClick={leave}>
            {step.s === 'not-on' ? 'Close' : 'Cancel'}
          </Button>
        )}
        {(step.s === 'not-on' || (step.s === 'stopped' && step.why !== NO_MACHINE)) && (
          <Button
            onClick={() => {
              if (listed.state === 'error') void inv.reload();
              setStep({ s: 'checking' });
            }}
          >
            Try again
          </Button>
        )}
        {(step.s === 'checking' || step.s === 'ready' || step.s === 'creating') && (
          <Button
            data-arm="create"
            disabled={ready === null}
            aria-disabled={!armed}
            onClick={guard('create', () => ready !== null && turnOn(ready.machines))}
          >
            {say(
              'create',
              <span className="flex items-center gap-2">
                <KeyIcon aria-hidden="true" />
                Create passkey
              </span>,
            )}
          </Button>
        )}
        {(step.s === 'created' || (step.s === 'using' && !handing)) && (
          <Button
            data-arm="use"
            disabled={step.s === 'using'}
            aria-disabled={!armed}
            onClick={guard('use', () => {
              if (step.s !== 'created') return;
              setStep({ s: 'using' });
              step.again();
            })}
          >
            {say(
              'use',
              <span className="flex items-center gap-2">
                <FingerprintIcon aria-hidden="true" />
                Use passkey
              </span>,
            )}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

// The touch was given and this browser holds the lock. A pass of a lock that is being replaced is not
// that.
const signed = (v: LockView): boolean => v.state === 'open' && !v.mayRetire;

function Made({ name }: { name: string }) {
  return (
    <>
      <Names rows={[['Passkey made', name]]} />
      <p className="text-sm">If you stop here, you can delete it from your password manager.</p>
    </>
  );
}

function Busy({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}

// This browser takes the keys of these machines for true from here on, on the control plane's word if
// it never met them: the one look at the list is the person's.
function Machines({
  machines,
  silent,
  again,
}: {
  machines: MachineSummary[];
  silent: ReadonlyMap<string, string>;
  // In the place of a lock that is lost: one that does not answer may still have it, and then opens for
  // nobody until it is unlocked there.
  again: boolean;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label="Machines to lock">
      <p className="text-sm font-medium">Check that these machines are yours</p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {machines.map((m) => (
          <li
            key={m.machine_id}
            className="flex flex-wrap items-center justify-between gap-x-3 px-3.5 py-2.5 text-sm"
          >
            <Text wrap value={rowName(m)} className="min-w-0 font-medium" />
            {silent.has(m.machine_id) && (
              <span className="text-xs text-muted-foreground">
                {/* Its "on" is one that nobody vouches for, and it does not keep the lost lock in place. */}
                {again && silent.get(m.machine_id) === STANDING_TEXT.key
                  ? 'Not checked'
                  : silent.get(m.machine_id)}
                : {again ? 'may still have the old lock' : 'may not be locked'}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// asked: it is being handed the lock right now.
function Row({ row, asked }: { row: LockRow; asked: boolean }) {
  const { lock } = useLem();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const again = () => {
    setBusy(true);
    setFailed(null);
    lock
      .lockMachine(row.id)
      .catch((e: unknown) => setFailed(failure(e)))
      .finally(() => setBusy(false));
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-2.5 text-sm">
      <Text value={row.name} className="min-w-0 font-medium" />
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        {isOn(row) && <LockIcon className="size-3.5" aria-hidden="true" />}
        {asked && !isOn(row) ? 'Waiting for its answer' : standingText(row)}
        {/* One never heard from has no key here yet, and is locked only once its code was compared. */}
        {!asked && row.stands === 'never' && (
          <Button size="xs" variant="outline" disabled={busy} onClick={again} aria-label={`Lock ${row.name}`}>
            Lock
          </Button>
        )}
      </span>
      {failed !== null && !isOn(row) && (
        <p role="alert" className="w-full text-xs text-red-700">
          {failed}
        </p>
      )}
    </li>
  );
}
