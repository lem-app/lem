// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@lem/design-system/react/button';
import {
  Alert,
  AlertRow,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  FieldError,
  Input,
  Label,
  Select,
  Skeleton,
  Textarea,
} from '@lem/design-system/react/card';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta: Meta = { title: 'Card, fields, badge, alert' };
export default meta;

export const Cards: StoryObj = {
  render: () => (
    <Card className="max-w-sm">
      <CardHeader>
        <CardTitle>studio</CardTitle>
        <CardDescription>Ubuntu 26.04, connected</CardDescription>
      </CardHeader>
      <CardContent>
        <Button size="sm" variant="outline">
          Open terminal
        </Button>
      </CardContent>
    </Card>
  ),
};

export const Fields: StoryObj<{ disabled: boolean; invalid: boolean }> = {
  args: { disabled: false, invalid: false },
  render: ({ disabled, invalid }) => (
    <div className="flex max-w-sm flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Label htmlFor="name">Name</Label>
        <Input
          id="name"
          placeholder="studio"
          disabled={disabled}
          aria-invalid={invalid}
          aria-describedby={invalid ? 'name-error' : undefined}
        />
        {invalid && <FieldError id="name-error">Another machine has this name.</FieldError>}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="role">Access</Label>
        <Select id="role" disabled={disabled}>
          <option>View</option>
          <option>Control</option>
        </Select>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="note">Note</Label>
        <Textarea id="note" rows={3} disabled={disabled} />
      </div>
    </div>
  ),
};

export const Badges: StoryObj = {
  render: () => (
    <div className="flex flex-wrap gap-2">
      {(['default', 'success', 'warning', 'destructive', 'outline', 'muted'] as const).map((variant) => (
        <Badge key={variant} variant={variant}>
          {variant}
        </Badge>
      ))}
    </div>
  ),
};

export const Alerts: StoryObj = {
  render: () => (
    <div className="flex max-w-xl flex-col gap-3">
      {(['default', 'success', 'warning', 'destructive'] as const).map((variant) => (
        <Alert key={variant} variant={variant}>
          An alert, {variant}.
        </Alert>
      ))}
      <Alert>
        <AlertRow
          actions={
            <Button size="xs" variant="outline">
              Update
            </Button>
          }
        >
          A new version is ready.
        </AlertRow>
      </Alert>
    </div>
  ),
};

export const Loading: StoryObj = {
  render: () => (
    <div className="flex max-w-sm flex-col gap-2">
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-16" />
    </div>
  ),
};
