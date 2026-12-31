// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Card } from '@lem/design-system/react/card';
import type { MachineNotice, SessionListResponse } from '@/api/types';
import type { Loaded } from '@/app-context';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { MachineChangeList, NOT_YOU } from '@/components/SecurityLists';
import { Loading } from './Loading';

const LATEST = 5;

export function MachineChanges({ list }: { list: Loaded<SessionListResponse> }) {
  return (
    <SettingsSection title="Machine changes" description="Machines added or re-keyed in the last 90 days.">
      {list.state === 'loading' && <Loading label="Loading machine changes" />}
      {list.state === 'error' && (
        <p className="text-sm text-muted-foreground">Not shown: the list could not be read.</p>
      )}
      {list.state === 'ok' && (
        <Changes changes={list.value.machine_changes ?? []} more={list.value.machine_changes_more === true} />
      )}
    </SettingsSection>
  );
}

function Changes({ changes, more }: { changes: MachineNotice[]; more: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? changes : changes.slice(0, LATEST);
  const whole = shown.length === changes.length;
  return (
    <>
      {changes.length === 0 ? (
        <p className="text-sm text-muted-foreground">None.</p>
      ) : (
        <Card>
          <MachineChangeList changes={shown} label="Machine changes" />
        </Card>
      )}
      {!whole && (
        <Button size="sm" variant="ghost" className="-ml-3 self-start" onClick={() => setAll(true)}>
          Show all {changes.length}
        </Button>
      )}
      {whole && more && <p className="text-xs text-muted-foreground">The {changes.length} most recent.</p>}
      <p className="text-xs text-muted-foreground">{NOT_YOU}</p>
    </>
  );
}
