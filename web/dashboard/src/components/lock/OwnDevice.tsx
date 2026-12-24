// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asked before a browser that the person did not trust makes a passkey. "Not now" to "Trust this browser?"
// does not say that the device is another's.

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem, useLock } from '@/app-context';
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
import { leavePage, problemCode, tabStorage } from '@/lib/sharing';
import { keepPress, type PressedFor } from '@/session/trust-press';

export interface OwnDevice {
  asks: boolean;
  // The press from before the person signed in again is being made good.
  returning: boolean;
  busy: boolean;
  failed: boolean;
  mine: () => void;
  elsewhere: () => void;
}

// pressed: before the person signed in again for it.
export function useOwnDevice(what: PressedFor, pressed: boolean): OwnDevice {
  const { api, lock, session, sessionChanged } = useLem();
  const { trusted } = useLock();
  const [answered, setAnswered] = useState(false);
  const [state, setState] = useState<'asking' | 'returning' | 'busy' | 'failed'>(
    pressed ? 'returning' : 'asking',
  );
  const gone = useRef(false);

  const trust = useCallback(
    async (again: boolean) => {
      try {
        await api.trustBrowser();
      } catch (e) {
        const code = problemCode(e);
        if (gone.current) return;
        if (code === 'reauth_required' && again && keepPress(tabStorage(), session, what))
          return leavePage.to(stepUpUrl('/settings'));
        if (code !== 'unauthenticated') return setState('failed');
      }
      await sessionChanged().catch(() => {});
      if (!gone.current) setState(lock.view.trusted ? 'asking' : 'failed');
    },
    [api, lock, session, sessionChanged, what],
  );

  const first = useRef(pressed);
  useEffect(() => {
    gone.current = false;
    if (first.current) void trust(false);
    first.current = false;
    return () => {
      gone.current = true;
    };
  }, [trust]);

  return {
    asks: !trusted && !answered,
    returning: state === 'returning',
    busy: state === 'busy',
    failed: state === 'failed',
    mine: () => {
      setState('busy');
      void trust(true);
    },
    elsewhere: () => setAnswered(true),
  };
}

export function OwnDeviceQuestion({ own, close }: { own: OwnDevice; close: () => void }) {
  const { armed, guard, say } = useArming('', own.busy);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogHeader>
        <DialogTitle>Is this your own device?</DialogTitle>
        <DialogDescription>
          Lock will save a passkey on it or in its password manager. Anyone who can unlock that could use your
          passkey.
        </DialogDescription>
      </DialogHeader>
      {own.failed && (
        <DialogBody>
          <Alert variant="destructive">This browser couldn&apos;t be trusted. Try again.</Alert>
        </DialogBody>
      )}
      <DialogFooter>
        <Button variant="outline" disabled={own.busy} onClick={close}>
          Cancel
        </Button>
        <Button variant="outline" disabled={own.busy} onClick={own.elsewhere}>
          Use my phone or security key
        </Button>
        <Button
          data-arm="mine"
          disabled={own.busy}
          aria-disabled={!armed}
          aria-busy={own.busy}
          onClick={guard('mine', own.mine)}
        >
          {own.busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
          {say('mine', "It's my device")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
