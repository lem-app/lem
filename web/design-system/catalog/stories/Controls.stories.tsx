// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Kbd, modShortcut } from '@lem/design-system/react/kbd';
import { Progress } from '@lem/design-system/react/progress';
import { Separator } from '@lem/design-system/react/separator';
import { Switch } from '@lem/design-system/react/switch';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

const meta: Meta = { title: 'Switch, progress, separator, shortcut' };
export default meta;

function Toggle({ disabled }: { disabled: boolean }) {
  const [on, setOn] = useState(true);
  return <Switch checked={on} onCheckedChange={setOn} disabled={disabled} aria-label="Notifications" />;
}

export const InASwitch: StoryObj<{ disabled: boolean }> = {
  name: 'Switch',
  args: { disabled: false },
  render: ({ disabled }) => <Toggle disabled={disabled} />,
};

export const Usage: StoryObj<typeof Progress> = {
  name: 'Progress',
  args: { value: 40, max: 100, tone: 'default' },
  argTypes: {
    value: { control: { type: 'range', min: 0, max: 100 } },
    tone: { control: 'inline-radio', options: ['default', 'warning', 'destructive'] },
  },
  render: (args) => <Progress {...args} className="max-w-sm" aria-label="Relay used" />,
};

export const Rule: StoryObj = {
  name: 'Separator',
  render: () => (
    <div className="flex max-w-sm flex-col gap-3 text-sm">
      Above
      <Separator />
      Below
    </div>
  ),
};

export const Shortcut: StoryObj = { render: () => <Kbd>{modShortcut('K')}</Kbd> };
