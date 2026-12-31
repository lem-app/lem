// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CommandBox, Dot, PageHeader } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta: Meta = { title: 'Page header, command, status' };
export default meta;

export const Header: StoryObj = {
  render: () => (
    <PageHeader title="Machines" description="3 connected" actions={<Button size="sm">Add machine</Button>} />
  ),
};

export const Command: StoryObj<typeof CommandBox> = {
  args: { command: 'curl -fsSL https://lem.gg/install.sh | sh', prompt: true, wrap: false },
  render: (args) => <CommandBox {...args} />,
};

export const Status: StoryObj<{ pulse: boolean }> = {
  args: { pulse: false },
  render: ({ pulse }) => (
    <div className="flex gap-5 text-sm">
      {(['green', 'amber', 'red', 'grey'] as const).map((tone) => (
        <span key={tone} className="flex items-center gap-2">
          <Dot tone={tone} pulse={pulse} />
          {tone}
        </span>
      ))}
    </div>
  ),
};
