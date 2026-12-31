// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useId, useState } from 'react';
import { Card } from '@lem/design-system/react/card';
import { Switch } from '@lem/design-system/react/switch';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { newRendererOn, setNewRenderer } from '@/runtime/renderer-pref';

export function RendererSection() {
  return (
    <SettingsSection title="This device">
      <Card className="p-5">
        <NewRenderer />
      </Card>
    </SettingsSection>
  );
}

// Kept in this browser; a terminal opened after the change draws by it. On staging only.
function NewRenderer() {
  const id = useId();
  const [on, setOn] = useState(() => newRendererOn(true));
  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className="text-sm font-medium">
        New terminal renderer
      </label>
      <Switch
        id={id}
        checked={on}
        onCheckedChange={(v) => {
          setNewRenderer(v);
          setOn(newRendererOn(true));
        }}
      />
    </div>
  );
}
