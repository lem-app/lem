// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@lem/design-system/react/button';
import { PlusIcon } from '@phosphor-icons/react';
import type { Meta, StoryObj } from '@storybook/react-vite';

const variants = [
  'default',
  'secondary',
  'outline',
  'ghost',
  'link',
  'destructive',
  'destructive-outline',
] as const;
const sizes = ['lg', 'default', 'sm', 'xs'] as const;

const meta = {
  component: Button,
  args: { children: 'Add machine', variant: 'default', size: 'default', disabled: false },
  argTypes: {
    variant: { control: 'select', options: variants },
    size: { control: 'select', options: [...sizes, 'icon', 'icon-sm'] },
  },
} satisfies Meta<typeof Button>;
export default meta;

export const Playground: StoryObj<typeof meta> = {};

export const Variants: StoryObj<typeof meta> = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      {variants.map((variant) => (
        <Button key={variant} variant={variant}>
          {variant}
        </Button>
      ))}
    </div>
  ),
};

export const Sizes: StoryObj<typeof meta> = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      {sizes.map((size) => (
        <Button key={size} size={size}>
          <PlusIcon />
          {size}
        </Button>
      ))}
      <Button size="icon" aria-label="Add">
        <PlusIcon />
      </Button>
      <Button size="icon-sm" aria-label="Add">
        <PlusIcon />
      </Button>
    </div>
  ),
};
