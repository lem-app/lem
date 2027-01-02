// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are in the owner's network, with a switch each and one touch for all that was switched.

import { CircleNotchIcon, FingerprintIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { Button } from '@lem/design-system/react/button';
import { Alert, Card } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Switch } from '@lem/design-system/react/switch';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import type { NetworkView } from '@/lock/network';
import { MAX_MACHINES } from '@/lock/roster';
import { called } from '@/lock/passkey-kind';
import { VerifyDialog } from './LockMachines';
import { useActive, useLockRows } from './MachineNames';
import { useOpenToAll } from './OpenToAll';
import { RemovePasskeyDialog } from './RemovePasskey';
import type { LockRow } from './standing';
import { FULL, listedIn, useBefore, useNetwork, useSigning } from './use-network';

const KEY_CHANGED = 'Machine key changed. Verify it, then switch it off and on.';
const KEY_VERIFIED = 'Machine key changed. Switch it off and on.';

export function LockNetwork() {
  const network = useNetwork();
  const isToKeep = useBefore().length > 0;
  const isAlone = useActive().length < 2;
  if (network === null || isToKeep || (isAlone && listedIn(network).length === 0)) return null;
  return <NetworkCard network={network} />;
}

function NetworkCard({ network }: { network: NetworkView }) {
  const all = useLockRows();
  const active = useActive();
  const listed = useMemo(() => listedIn(network), [network]);
  const rows = useMemo(() => {
    const row = (id: string): LockRow | undefined => all.find((r) => r.id === id);
    const gone = listed.filter((id) => row(id) === undefined).map((id) => ({ id, name: notListed(id) }));
    const here = new Set([...active.map((m) => m.machine_id), ...listed]);
    return [...all.filter((r) => here.has(r.id)), ...gone];
  }, [all, active, listed]);
  // Made from the list on the screen: another one starts it anew.
  const made = listed.join(' ');
  const [draft, setDraft] = useState<{ from: string; ids: ReadonlySet<string> } | null>(null);
  const ids = draft?.from === made ? draft.ids : new Set(listed);
  const [verify, setVerify] = useState<{ id: string; name: string } | null>(null);
  const { busy, failed, sign } = useSigning();

  const isChanged = ids.size !== listed.length || listed.some((id) => !ids.has(id));
  const asks = (isChanged || network.split.length > 0) && network.lastBy === null;
  const isAdding = asks && [...ids].some((id) => !listed.includes(id));
  const opens = useOpenToAll(isAdding ? [...ids] : []);
  const shown = [...[...ids].sort(), opens.shown].join(' ');
  const { armed, guard, say } = useArming(shown, !asks || busy);
  const set = (id: string, on: boolean) => {
    const next = new Set(ids);
    if (on) next.add(id);
    else next.delete(id);
    setDraft({ from: made, ids: next });
  };
  const go = async () => {
    if (await sign([...ids], network)) setDraft(null);
  };
  return (
    <Card>
      <p className="flex min-h-13 items-center border-b border-border px-5 py-2.5 text-sm text-secondary-foreground">
        In your network
      </p>
      {network.lastBy !== null && <TakenUp by={network.lastBy} />}
      <ul className="divide-y divide-border" aria-label="In your network">
        {rows.map(({ id, name }) => {
          const on = ids.has(id);
          const isRekeyed = network.rekeyed.includes(id);
          const text = isRekeyed ? rekeyedText(network, id) : statusOf(network, id);
          const isUnknown = !network.may.includes(id);
          return (
            <li key={id} className="flex min-h-13 items-center gap-3.5 px-5 py-2.5 text-sm">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <Text value={name} className="font-medium" />
                {text !== null && (
                  <span className={cn('text-xs text-muted-foreground', isRekeyed && 'text-red-700')}>
                    {text}
                  </span>
                )}
              </div>
              {isUnknown && !on ? (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Verify ${name}`}
                  onClick={() => setVerify({ id, name })}
                >
                  Verify
                </Button>
              ) : (
                <Switch
                  aria-label={name}
                  checked={on}
                  disabled={busy || network.lastBy !== null || (!on && ids.size >= MAX_MACHINES)}
                  onCheckedChange={(next) => set(id, next)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {ids.size >= MAX_MACHINES && rows.length > ids.size && (
        <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">{FULL}</p>
      )}
      {failed !== null && (
        <p role="alert" className="border-t border-border px-5 py-3 text-sm text-red-700">
          {failed}
        </p>
      )}
      {opens.text !== null && <div className="border-t border-border px-5 py-3 text-sm">{opens.text}</div>}
      {asks && (
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          {isChanged && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          )}
          <Button
            size="sm"
            data-arm="network"
            disabled={busy || opens.isAsking}
            aria-disabled={!armed}
            onClick={guard('network', () => void go())}
          >
            {busy ? (
              <CircleNotchIcon className="animate-spin" aria-hidden="true" />
            ) : (
              <FingerprintIcon aria-hidden="true" />
            )}
            {say('network', 'Use passkey')}
          </Button>
        </div>
      )}
      {verify !== null && <VerifyDialog row={verify} close={() => setVerify(null)} />}
    </Card>
  );
}

export const notListed = (id: string): string => `Not in your list (${id.slice(-6)})`;

const rekeyedText = (network: NetworkView, id: string): string =>
  network.verified.includes(id) ? KEY_VERIFIED : KEY_CHANGED;

function statusOf(network: NetworkView, id: string): string | null {
  if (network.split.includes(id)) return 'Has a different list';
  return network.waiting.includes(id) ? 'Waiting for a change' : null;
}

function TakenUp({ by }: { by: Uint8Array }) {
  const { passkeys } = useLock();
  const [removes, setRemoves] = useState(false);
  const signer = passkeys.find((p) => encodeBase64Url(p.credentialId) === encodeBase64Url(by));
  const isOneOfSeveral = signer?.state === 'in' && passkeys.filter((p) => p.state === 'in').length > 1;
  return (
    <div className="border-b border-border p-5">
      <Alert variant="warning" icon={ShieldWarningIcon}>
        <div className="flex flex-col items-start gap-2">
          <p>
            This list takes no more changes until you remove a passkey, or sign out your other browsers in
            Security.
            {signer !== undefined && ' The last change used this passkey:'}
          </p>
          {signer !== undefined && <Text wrap value={called(signer)} className="font-medium" />}
          {isOneOfSeveral && (
            <Button size="sm" variant="outline" onClick={() => setRemoves(true)}>
              Remove passkey
            </Button>
          )}
        </div>
      </Alert>
      {removes && signer !== undefined && (
        <RemovePasskeyDialog passkey={signer} close={() => setRemoves(false)} />
      )}
    </div>
  );
}
