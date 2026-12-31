// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Card } from '@lem/design-system/react/card';
import { BrowserNotifications } from '@/components/BrowserNotifications';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { PushNotifications } from '@/components/PushNotifications';

export function NotificationsPage() {
  return (
    <SettingsSection
      title="Notifications"
      underPageTitle
      description="When a terminal needs you or finishes."
    >
      <Card className="p-5">
        <div className="flex flex-col gap-4">
          <BrowserNotifications absent />
          <PushNotifications />
        </div>
      </Card>
    </SettingsSection>
  );
}
