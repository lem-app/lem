// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, FingerprintIcon, KeyIcon, LockIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { MachineSummary } from '@/api/types';
import { useLem, useLock } from '@/app-context';
import { useDialogs, type DialogProps } from '@/components/dialogs/controller';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { tidyLabel } from '@/lock/label';
import { defaultName } from '@/lock/passkey-kind';
import { LockStop, passkeys, STANDING_TEXT, STOP_TEXT, type LockView, type Standing } from '@/lock/keeper';
import { VERIFY_FIRST } from '@/lock/stop';
import { onThisDevice } from '@/lock/transports';
import { FAILED, failure, OUTCOME_TEXT, useAttempt } from './attempt';
import { KeepAccess } from './KeepAccess';
import { KeepShares, useKeepShares } from './KeepShares';
import { Names } from './Names';
import { OwnDeviceQuestion, useOwnDevice } from './OwnDevice';
import { passkeyName } from './passkey-name';
import { canBeCalled, PasskeyNameField } from './PasskeyName';
import {
  isLocked,
  isOn,
  lockRows,
  lockTitle,
  rowName,
  standingText,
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
  | { s: 'stopped'; why: string; verify?: MachineSummary[] }
  | { s: 'locked'; made: boolean }
  // The very machines that were asked and are shown: one listed later is not locked unseen.
  | { s: 'ready'; machines: MachineSummary[]; away: ReadonlyMap<string, Standing> }
  | { s: 'creating' }
  | { s: 'created'; again: (called?: string) => void }
  | { s: 'using' }
  // why: null where it threw, which useAttempt has the words for.
  | { s: 'not-on'; why: string | null; verify?: MachineSummary[]; made: boolean }
  | { s: 'over' };

const NO_MACHINE = 'Add a machine first.';
const UNREAD = 'Your machines could not be read.';
const SILENT = OUTCOME_TEXT['no-machine'];
const unheard = (view: Pick<LockView, 'machines'>, machines: readonly MachineSummary[]) => {
  const verify = machines.filter((m) => view.machines.get(m.machine_id)?.stands === 'changed');
  if (verify.length === 0) return { why: SILENT };
  return { why: verify.length === 1 ? VERIFY_FIRST : 'Verify these machines first.', verify };
};
const SAVED_HERE =
  'This device saved the passkey, so anyone who can unlock it could use it. Once Lock is on, add a passkey on your phone or a security key, then remove this one.';

export function TurnOnDialog({ close }: DialogProps<'lock-on'>) {
  const { lock, session } = useLem();
  const inv = useInventory();
  const view = useLock();
  const [step, setStep] = useState<Step>({ s: 'checking' });
  const { failed, run, stop } = useAttempt();
  const keep = useKeepShares();
  // Where shares end: nothing changes on a machine that did not answer.
  const [ends, setEnds] = useState<readonly string[]>([]);
  const name = useRef(passkeyName(session.user));
  // A passkey is in the person's password manager, whatever came of it.
  const made = useRef(false);
  const [called, setCalled] = useState('');
  const own = useOwnDevice('lock-on');
  const [savedHere, setSavedHere] = useState(false);
  const listed = inv.machines;
  const list = useRef(listed);
  list.current = listed;

  const checking = step.s === 'checking' && !own.asks && listed.state !== 'loading';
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
        if (untold(lock.view)) return show({ s: 'stopped', why: STOP_TEXT[lock.view.unread] });
        if (found === 'locked') return show({ s: 'locked', made: made.current });
        if (found === 'silent') return show({ s: 'stopped', ...unheard(lock.view, machines) });
        // These are not locked by the touches, so the person hears of them before the first.
        const ids = machines.map((m) => m.machine_id);
        const stands = (id: string) => lock.view.machines.get(id)?.stands ?? 'offline';
        const away = new Map(
          ids.map((id) => [id, stands(id)] as const).filter(([, s]) => s === 'offline' || s === 'changed'),
        );
        if (live) setEnds(ids.filter((id) => !away.has(id)));
        show({ s: 'ready', machines, away });
      },
      (e: unknown) => show({ s: 'stopped', why: e instanceof LockStop ? e.message : SILENT }),
    );
    return () => {
      live = false;
    };
  }, [checking, lock]);

  // A press that is under way may yet turn Lock on, and says how it ended.
  const pressed = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (!pressed.current) lock.leaveNew();
    };
  }, [lock]);

  const turnOn = (machines: MachineSummary[]) => {
    pressed.current = true;
    setStep({ s: 'creating' });
    void run((signal) => {
      const k = passkeys(signal);
      let from: Awaited<ReturnType<typeof k.create>> | null = null;
      const create: typeof k.create = async (o) => {
        from = await k.create(o);
        made.current = true;
        setSavedHere(!lock.view.trusted && onThisDevice(from));
        return from;
      };
      // Left meanwhile: going on with the signal over ends it without a dialog.
      return lock.turnOn({ ...k, create }, name.current, machines, (again, passkey) => {
        void defaultName(passkey, from ?? {}, []).then((n) => {
          setCalled(n);
          if (signal.aborted) again();
          else setStep({ s: 'created', again });
        });
      });
    }).then((out) => {
      pressed.current = false;
      if (gone.current) lock.leaveNew();
      if ((typeof out === 'object' && out !== null) || signed(lock.view)) {
        void keep.run(typeof out === 'object' && out !== null ? out.locked : []);
        return setStep({ s: 'over' });
      }
      if (out === 'locked') return setStep({ s: 'locked', made: made.current });
      const why =
        out === 'no-machine'
          ? unheard(lock.view, machines)
          : { why: out === null ? null : OUTCOME_TEXT[out] };
      setStep({ s: 'not-on', ...why, made: made.current });
    });
  };

  // How it ended is for the press to say and not for the closing: the touch may have been given already,
  // and a passkey that Lock now hangs on must not be called useless.
  const leave = () => {
    // What became of the shares is said here and nowhere else.
    if (keep.running) return;
    if (step.s !== 'created' && step.s !== 'using' && !(step.s === 'creating' && made.current))
      return close();
    stop();
    if (step.s === 'created') step.again();
  };
  const handing = step.s === 'using' && signed(view);

  const ready = step.s === 'ready' ? step : null;
  const verify = (step.s === 'stopped' || step.s === 'not-on') && step.verify;
  const names = ready?.machines.map((m) => `${rowName(m)} ${ready.away.get(m.machine_id)}`).join('\n');
  const { armed, guard, say } = useArming(
    `${step.s}\n${names ?? ''}`,
    step.s !== 'ready' && step.s !== 'created',
  );

  const rows = lockRows(view, listed.state === 'ok' ? listed.value : []);
  const [title, description] = ((): [string, string] => {
    switch (step.s) {
      case 'locked':
      case 'over':
        if (untold(view)) return [UNTOLD, STOP_TEXT[view.unread]];
        return [
          lockTitle(rows),
          rows.every(isLocked)
            ? "Your machines open only with your passkey. People you share with don't need one."
            : 'A machine that is not locked still opens for any browser signed in to your account, and what is open there stays open.',
        ];
      case 'not-on':
        return ['Lock is not on', step.why ?? failed ?? FAILED];
      case 'created':
      case 'using':
        if (handing) return ['Turning on Lock', 'Waiting for your machines to confirm that they are locked.'];
        return ['Passkey created', 'Use it once to turn on Lock. Nothing is locked yet.'];
      default:
        return [
          'Turn on Lock',
          'Your machines then open only with your passkey. A browser you trust asks for it once every 30 days.',
        ];
    }
  })();

  const early = step.s === 'checking' || step.s === 'stopped' || step.s === 'ready';
  if (early && own.asks) return <OwnDeviceQuestion own={own} close={close} />;
  if (step.s === 'locked' && view.state !== 'open')
    return (
      <Dialog open onOpenChange={(open) => !open && close()}>
        <DialogHeader>
          <DialogTitle>Lock is on already</DialogTitle>
        </DialogHeader>
        <DialogBody className="pb-6">
          {step.made && <Made name={name.current} />}
          <UnlockCard bare onUnlocked={close} />
        </DialogBody>
      </Dialog>
    );
  // Locked, and this browser is in: there is nothing to unlock, only how each machine stands.
  const over = step.s === 'over' || step.s === 'locked';
  const asking = early || step.s === 'creating';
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
              If you lose every passkey, the only way back is <code className="font-mono">lem lock off</code>{' '}
              in a terminal on each machine.
            </li>
          </ul>
        )}
        {(step.s === 'created' || (step.s === 'using' && !handing)) && (
          <PasskeyNameField value={called} passkeys={[]} disabled={step.s === 'using'} onChange={setCalled} />
        )}
        {step.s === 'checking' && <Busy>Checking your machines…</Busy>}
        {step.s === 'creating' && <Busy>Waiting for your passkey…</Busy>}
        {step.s === 'using' && <Busy>Turning on Lock…</Busy>}
        {step.s === 'stopped' && <Alert variant="warning">{step.why}</Alert>}
        {verify && (
          <Machines machines={verify} away={new Map(verify.map((m) => [m.machine_id, 'changed']))} />
        )}
        {ready !== null && <Machines machines={ready.machines} away={ready.away} />}
        <fieldset
          className="min-w-0"
          disabled={step.s !== 'ready'}
          hidden={step.s !== 'ready' && step.s !== 'creating' && step.s !== 'over'}
        >
          <KeepShares machineIds={ends} {...keep.props} />
        </fieldset>
        {over && <KeepAccess isNew />}
        {savedHere && (over || step.s === 'created' || step.s === 'using') && (
          <Alert variant="warning">{SAVED_HERE}</Alert>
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
          <Button disabled={keep.running} onClick={close}>
            Done
          </Button>
        ) : handing ? null : (
          <Button variant="outline" onClick={leave}>
            {step.s === 'not-on' || verify ? 'Close' : 'Cancel'}
          </Button>
        )}
        {!verify && (step.s === 'not-on' || (step.s === 'stopped' && step.why !== NO_MACHINE)) && (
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
            disabled={step.s === 'using' || !canBeCalled(called, [])}
            aria-disabled={!armed}
            onClick={guard('use', () => {
              if (step.s !== 'created') return;
              setStep({ s: 'using' });
              step.again(tidyLabel(called));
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
      <Names rows={[['Passkey created', name]]} />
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

function Machines({ machines, away }: { machines: MachineSummary[]; away: ReadonlyMap<string, Standing> }) {
  return (
    <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Machines">
      {machines.map((m) => {
        const stands = away.get(m.machine_id);
        return (
          <li
            key={m.machine_id}
            className="flex flex-wrap items-center justify-between gap-x-3 px-3.5 py-2.5 text-sm"
          >
            <Text wrap value={rowName(m)} className="min-w-0 font-medium" />
            {stands !== undefined && (
              <span className="text-xs text-muted-foreground">{STANDING_TEXT[stands]}</span>
            )}
          </li>
        );
      })}
    </ul>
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
        {/* While it is being handed the lock, its last word is about to change. */}
        {(!asked || isOn(row)) && standingText(row)}
        {!asked && row.stands === 'unlocked' && (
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
