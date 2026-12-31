// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Card } from '@lem/design-system/react/card';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { RelayUsage, useRelayUsage } from '@/components/RelayUsage';

export function RelaySection() {
  const relay = useRelayUsage();
  if (relay === null) return null;
  return (
    <SettingsSection
      title="Relay usage"
      description="Traffic relayed when a direct connection is not possible. What is shared with you has its own allowance."
    >
      <Card className="p-5">
        <RelayUsage usage={relay} />
      </Card>
    </SettingsSection>
  );
}
