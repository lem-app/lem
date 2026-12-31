// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@lem/design-system/react/button';
import { useLem } from '@/app-context';
import type { Offer } from '@/lock/keeper';

const ASKS: Record<Offer, { ask: string; add: string }> = {
  here: { ask: 'Add a passkey on this device?', add: 'Add a passkey on this device' },
  second: { ask: 'Add a second passkey?', add: 'Add a second passkey' },
};

export function PasskeyOffer({ offer, onAdd }: { offer: Offer; onAdd: () => void }) {
  const { lock } = useLem();
  const { ask, add } = ASKS[offer];
  return (
    <div
      className="flex items-center justify-between gap-1.5 sm:gap-2"
      data-testid={`passkey-offer-${offer}`}
    >
      <p className="text-[13px]">{ask}</p>
      <div className="flex shrink-0 gap-1 sm:gap-1.5">
        <Button size="xs" aria-label={add} onClick={onAdd}>
          Add
        </Button>
        <Button size="xs" variant="outline" onClick={() => lock.answered(offer)}>
          Not now
        </Button>
      </div>
    </div>
  );
}
