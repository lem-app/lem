// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useState } from 'react';

type Phone = 'can' | 'other-browser' | 'no-bluetooth';

// Whether this browser can ask a phone. Only a plain false says it cannot: an older browser says
// nothing, and one may leave this out. Chromium says false where it finds no Bluetooth, so another
// browser on the same computer would not help; Firefox says it wherever it has not built this. Only
// Chromium has userAgentData.
async function askPhone(): Promise<Phone> {
  try {
    const all = await PublicKeyCredential.getClientCapabilities();
    if (all['hybridTransport'] !== false) return 'can';
    return 'userAgentData' in navigator ? 'no-bluetooth' : 'other-browser';
  } catch {
    return 'can';
  }
}

const TITLE: Record<Phone, string> = {
  can: 'Passkey on a phone or tablet?',
  'other-browser': 'This browser cannot use a passkey on a phone',
  'no-bluetooth': 'Passkey on a phone or tablet?',
};

// Inside the unlock card, after a try that failed. A browser does not tell a page whether the person
// closed its dialog or had no passkey to choose, so this claims neither.
export function PhoneHelp() {
  const [phone, setPhone] = useState<Phone | null>(null);
  useEffect(() => {
    let live = true;
    void askPhone().then((v) => live && setPhone(v));
    return () => {
      live = false;
    };
  }, []);
  // There from the first: a screen reader tells what comes into it.
  if (phone === null) return <div role="status" />;
  return (
    <div role="status" className="flex w-full flex-col gap-1.5 text-left text-sm" data-testid="phone-help">
      <h3 className="font-medium">{TITLE[phone]}</h3>
      {phone === 'can' && (
        <ol className="list-decimal space-y-1 pl-5 text-secondary-foreground">
          <li>Turn on Bluetooth on both devices.</li>
          <li>Press “Use passkey”. If you are asked where, choose the phone or tablet.</li>
          <li>Scan the code with its camera.</li>
        </ol>
      )}
      {phone === 'other-browser' && (
        <p className="text-secondary-foreground">
          Open <span className="font-medium [overflow-wrap:anywhere]">{window.location.host}</span> in Chrome
          or Edge, or use a security key that holds one.
        </p>
      )}
      {phone === 'no-bluetooth' && (
        <p className="text-secondary-foreground">
          That needs Bluetooth, and this browser finds none here. Use a security key that holds one.
        </p>
      )}
    </div>
  );
}
