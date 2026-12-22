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
import { LockStop, passkeys } from '@/lock/keeper';
import { FAILED, failure, OUTCOME_TEXT, useAttempt } from './attempt';
import { KeepShares, useKeepShares } from './KeepShares';
import { passkeyName } from './passkey-name';
import { isOn, lockRows, lockTitle, rowName, standingText, type LockRow } from './standing';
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
  | { s: 'locked' }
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
  const keep = useKeepShares();
  // Where shares end: nothing changes on a machine that did not answer.
  const [ends, setEnds] = useState<readonly string[]>([]);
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
        if (found === 'locked') return show({ s: 'locked' });
        if (found === 'silent') return show({ s: 'stopped', why: SILENT });
        // What the browser could not learn of a machine, and so says before the first touch.
        const silent = new Map<string, string>();
        for (const m of machines) {
          const at = lock.view.machines.get(m.machine_id);
          if (at?.stands === 'key') silent.set(m.machine_id, 'Could not be checked');
          else if (at?.reached !== true) silent.set(m.machine_id, 'No answer');
        }
        if (live) setEnds(machines.map((m) => m.machine_id).filter((id) => !silent.has(id)));
        show({ s: 'ready', machines, silent });
      },
      (e: unknown) => show({ s: 'stopped', why: e instanceof LockStop ? e.message : SILENT }),
    );
    return () => {
      live = false;
    };
  }, [checking, lock]);

  const name = useRef(passkeyName(session.user));
  const made = useRef(false);
  const turnOn = (machines: MachineSummary[]) => {
    setStep({ s: 'creating' });
    void run((signal) =>
      lock.turnOn(passkeys(signal), name.current, machines, (again) => {
        made.current = true;
        if (!signal.aborted) setStep({ s: 'created', again });
      }),
    ).then((out) => {
      if (out === 'done') {
        void keep.run();
        return setStep({ s: 'over' });
      }
      if (out === 'locked') return setStep({ s: 'locked' });
      setStep({ s: 'not-on', why: out === null ? null : OUTCOME_TEXT[out], made: made.current });
    });
  };

  // A passkey that was made is in the person's password manager and good for nothing yet: closing says
  // so first.
  const leave = () => {
    // What became of the shares is said here and nowhere else.
    if (keep.running) return;
    if (step.s !== 'created' && step.s !== 'using') return close();
    stop();
    setStep({ s: 'not-on', why: OUTCOME_TEXT.declined, made: true });
  };

  const ready = step.s === 'ready' ? step : null;
  const names = ready?.machines.map((m) => `${rowName(m)} ${ready.silent.get(m.machine_id)}`).join('\n');
  const { armed, guard, say } = useArming(
    `${step.s}\n${names ?? ''}`,
    step.s !== 'ready' && step.s !== 'created',
  );

  const rows = lockRows(view, listed.state === 'ok' ? listed.value : []);
  const [title, description] = ((): [string, string] => {
    switch (step.s) {
      case 'over':
        return [
          lockTitle(rows),
          rows.every(isOn)
            ? 'Your machines open only with your passkey, except for what you share.'
            : 'A machine that is not locked still opens for any browser signed in to your account.',
        ];
      case 'not-on':
        return ['Lock is not on', step.why ?? failed ?? FAILED];
      case 'created':
      case 'using':
        return ['Passkey created', 'Use it once to turn Lock on. Nothing is locked yet.'];
      default:
        return [
          'Turn on Lock',
          'Your machines then open only with your passkey. Each browser asks for it once every 30 days.',
        ];
    }
  })();

  if (step.s === 'locked')
    return (
      <Dialog open onOpenChange={(open) => !open && close()}>
        <DialogHeader>
          <DialogTitle>Lock is on already</DialogTitle>
        </DialogHeader>
        <DialogBody className="pb-6">
          <UnlockCard bare onUnlocked={close} />
        </DialogBody>
      </Dialog>
    );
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
            <li>What is open now closes.</li>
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
        <fieldset
          className="min-w-0"
          disabled={step.s !== 'ready'}
          hidden={step.s !== 'ready' && step.s !== 'creating' && step.s !== 'over'}
        >
          <KeepShares machineIds={ends} {...keep.props} />
        </fieldset>
        {step.s === 'not-on' && step.made && (
          <p className="text-sm">
            The passkey <Text wrap value={name.current} className="font-medium" /> was made. If you stop here,
            you can delete it from your password manager.
          </p>
        )}
        {step.s === 'over' && (
          <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Machines">
            {rows.map((r) => (
              <Row key={r.id} row={r} />
            ))}
          </ul>
        )}
      </DialogBody>
      <DialogFooter>
        {step.s === 'over' ? (
          <Button disabled={keep.running} onClick={close}>
            Done
          </Button>
        ) : (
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
        {(step.s === 'created' || step.s === 'using') && (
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
                {silent.get(m.machine_id)}: {again ? 'may still have the old lock' : 'nothing changes there'}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Row({ row }: { row: LockRow }) {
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
        {standingText(row)}
        {(row.stands === 'never' || row.stands === 'unknown') && (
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
