// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asked before a browser that the person did not trust makes a passkey. "Not now" to "Trust this browser?"
// does not say that the device is another's.

import { useState } from 'react';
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
import { useLem, useLock } from '@/app-context';
import { NOT_TRUSTED } from '@/components/TrustQuestion';
import { useArming } from '@/lib/arming';
import { settingsPath } from '@/lib/settings-pages';
import { tabStorage } from '@/lib/sharing';
import type { PressedFor } from '@/session/step-up';
import { pressTrust } from '@/session/trust-press';
import { forget } from '@/session/waiting';

export interface OwnDevice {
  asks: boolean;
  what: PressedFor;
  elsewhere: () => void;
}

export function useOwnDevice(what: PressedFor): OwnDevice {
  const { trusted } = useLock();
  const [answered, setAnswered] = useState(false);
  return { asks: !trusted && !answered, what, elsewhere: () => setAnswered(true) };
}

export function OwnDeviceQuestion({ own, close }: { own: OwnDevice; close: () => void }) {
  const { session } = useLem();
  const [failed, setFailed] = useState(false);
  const { armed, guard, say } = useArming();
  const mine = () => setFailed(!pressTrust(tabStorage(), session, settingsPath('lock'), own.what));
  // Any other answer takes back a press that was given up at the provider.
  const instead = (then: () => void) => () => {
    forget(tabStorage(), 'trip');
    then();
  };
  const cancel = instead(close);
  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogHeader>
        <DialogTitle>Is this your own device?</DialogTitle>
        <DialogDescription>
          Lock will save a passkey on it or in its password manager. Anyone who can unlock that could use your
          passkey.
        </DialogDescription>
      </DialogHeader>
      {failed && (
        <DialogBody>
          <Alert variant="destructive">{NOT_TRUSTED}</Alert>
        </DialogBody>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={cancel}>
          Cancel
        </Button>
        <Button variant="outline" onClick={instead(own.elsewhere)}>
          Use my phone or security key
        </Button>
        <Button data-arm="mine" aria-disabled={!armed} onClick={guard('mine', mine)}>
          {say('mine', "It's my device")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
