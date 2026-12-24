// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useLem, useLoad } from '@/app-context';
import { AccountSection } from './AccountSection';
import { RelaySection } from './RelaySection';
import { SignInProviders } from './SignInProviders';

export function AccountPage() {
  const { api } = useLem();
  const [list, reload] = useLoad(() => api.sessions(), 'sessions');
  return (
    <>
      <AccountSection provider={list.state === 'ok' ? list.value.provider : null} />
      <SignInProviders list={list} onChanged={reload} />
      <RelaySection />
    </>
  );
}
