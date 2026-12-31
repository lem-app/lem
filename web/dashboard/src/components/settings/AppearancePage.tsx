// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Card } from '@lem/design-system/react/card';
import { useAgentViewOn, useLem } from '@/app-context';
import { AgentAppearanceSettings } from '@/components/AgentAppearance';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { AppearanceSettings } from '@/components/TerminalAppearance';
import { RendererSection } from './RendererSection';

export function AppearancePage() {
  const { cfg } = useLem();
  const agentView = useAgentViewOn();
  return (
    <>
      <SettingsSection title="Terminal">
        <Card className="p-5">
          <AppearanceSettings />
        </Card>
      </SettingsSection>
      {agentView && (
        <SettingsSection title="Agent view">
          <Card className="p-5">
            <AgentAppearanceSettings />
          </Card>
        </SettingsSection>
      )}
      {cfg.staging && <RendererSection />}
    </>
  );
}
