// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@lem/design-system/react/button';
import { Input, Label } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { MenuButton } from '@lem/design-system/react/menu';
import { Popover } from '@lem/design-system/react/popover';
import { Tooltip } from '@lem/design-system/react/tooltip';
import { DotsThreeIcon, PencilSimpleIcon, TrashIcon } from '@phosphor-icons/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

const meta: Meta = { title: 'Dialog, menu, popover, tooltip' };
export default meta;

function RenameDialog({ size }: { size: 'sm' | 'default' | 'lg' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Rename</Button>
      <Dialog open={open} onOpenChange={setOpen} size={size}>
        <DialogHeader>
          <DialogTitle>Rename studio</DialogTitle>
          <DialogDescription>Everyone it is shared with sees the new name.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Label htmlFor="new-name">Name</Label>
          <Input id="new-name" defaultValue="studio" data-autofocus="" />
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={() => setOpen(false)}>Rename</Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

export const InADialog: StoryObj<{ size: 'sm' | 'default' | 'lg' }> = {
  name: 'Dialog',
  args: { size: 'default' },
  argTypes: { size: { control: 'inline-radio', options: ['sm', 'default', 'lg'] } },
  render: ({ size }) => <RenameDialog size={size} />,
};

function ViewMenu() {
  const [view, setView] = useState('grid');
  return (
    <MenuButton
      variant="outline"
      size="icon"
      aria-label="More"
      menuLabel="Machine"
      align="start"
      items={[
        { label: 'Rename', icon: <PencilSimpleIcon />, onSelect: () => undefined },
        {
          label: 'View',
          items: ['grid', 'list'].map((v) => ({
            label: v,
            kind: 'radio' as const,
            checked: view === v,
            onSelect: () => setView(v),
          })),
        },
        { label: 'Remove', icon: <TrashIcon />, onSelect: () => undefined, disabled: true },
      ]}
    >
      <DotsThreeIcon />
    </MenuButton>
  );
}

export const Menu: StoryObj = { render: () => <ViewMenu /> };

function DetailsPopover() {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative inline-flex">
      <Button size="xs" variant="outline" aria-expanded={open} onClick={() => setOpen(true)}>
        Details
      </Button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        align="start"
        label="Details"
        className="p-3 text-xs"
        testId="popover"
        backdropTestId="popover-backdrop"
      >
        Connected directly.
      </Popover>
    </div>
  );
}

export const InAPopover: StoryObj = { name: 'Popover', render: () => <DetailsPopover /> };

export const WithATooltip: StoryObj = {
  name: 'Tooltip',
  render: () => (
    <Tooltip content="Rename">
      <Button size="icon" variant="ghost" aria-label="Rename">
        <PencilSimpleIcon />
      </Button>
    </Tooltip>
  ),
};
