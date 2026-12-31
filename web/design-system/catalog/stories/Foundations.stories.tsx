// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import androidIcon from '@lem/design-system/brand/android-chrome-192x192.png';
import { Eyebrow, LemLogo } from '@lem/design-system/react/brand';
import tokens from '@lem/design-system/tokens.css?raw';
import {
  CheckCircleIcon,
  CopyIcon,
  DesktopIcon,
  GearIcon,
  LockIcon,
  ShareNetworkIcon,
  TerminalWindowIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta: Meta = { title: 'Foundations' };
export default meta;

const colors = [...tokens.matchAll(/(--color-[\w-]+): (.+);/g)].map(([, name = '', value = '']) => ({
  name,
  value,
}));

export const Colors: StoryObj = {
  render: () => (
    <ul className="grid grid-cols-2 gap-4 md:grid-cols-4">
      {colors.map(({ name, value }) => (
        <li key={name} className="flex flex-col gap-1.5">
          <span className="h-16 rounded-lg border border-border" style={{ background: `var(${name})` }} />
          <code className="font-mono text-xs">{name}</code>
          <code className="font-mono text-xs text-muted-foreground">{value}</code>
        </li>
      ))}
    </ul>
  ),
};

export const Typography: StoryObj = {
  render: () => (
    <div className="flex flex-col gap-5">
      <Eyebrow>Eyebrow</Eyebrow>
      <p className="text-2xl font-semibold tracking-tight">Page title, semibold</p>
      <p className="text-base font-semibold tracking-tight">Card title, semibold</p>
      <p className="text-sm font-medium">Control, medium</p>
      <p className="text-sm">Body, regular</p>
      <p className="text-sm text-muted-foreground">Description, muted</p>
      <p className="font-mono text-[13px]">Command, the system's monospace</p>
    </div>
  ),
};

export const Icons: StoryObj = {
  render: () => (
    <div className="flex flex-col gap-6">
      <div className="flex gap-4 text-base">
        <TerminalWindowIcon />
        <DesktopIcon />
        <LockIcon />
        <ShareNetworkIcon />
        <GearIcon />
        <CopyIcon />
        <CheckCircleIcon />
        <WarningIcon />
      </div>
      <div className="flex gap-4 text-2xl">
        <TerminalWindowIcon weight="regular" />
        <DesktopIcon weight="regular" />
        <LockIcon weight="regular" />
        <ShareNetworkIcon weight="regular" />
      </div>
    </div>
  ),
};

export const Brand: StoryObj = {
  render: () => (
    <div className="flex items-center gap-10">
      <LemLogo className="h-10" />
      <div className="rounded-lg bg-foreground p-6 text-background">
        <LemLogo className="h-10" />
      </div>
      <img src={androidIcon} alt="App icon" className="size-24" />
    </div>
  ),
};
