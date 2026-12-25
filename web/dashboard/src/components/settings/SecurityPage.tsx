// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useLem, useLoad, useSignInEnd } from '@/app-context';
import { MachineChanges } from './MachineChanges';
import { SignIns } from './SignIns';

export function SecurityPage() {
  const { api } = useLem();
  const trusted = useSignInEnd() === null;
  const [list, reload] = useLoad(() => api.sessions(), `sessions ${trusted}`);
  return (
    <>
      <SignIns list={list} onChanged={reload} />
      <MachineChanges list={list} />
    </>
  );
}
