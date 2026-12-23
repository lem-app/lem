// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// New session, from the dialog to the terminal it makes, and what that terminal's shell does
// (fakehost/shell.go).

import type { Frame, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { host } from './agent.ts';
import { HOST_API, RES, cpState, hostLog, resourceFrame, type Res } from './rt.ts';

/** prompt: the shell's line editor waits, as bash's, zsh's and fish's; says: what a command prints. */
export async function shell(as: { prompt?: boolean; says?: Record<string, string> }): Promise<void> {
  const r = await fetch(`${HOST_API}/shell`, { method: 'POST', body: JSON.stringify(as) });
  expect(r.status, await r.text()).toBe(204);
}

export const sessionDialog = (page: Page) => page.getByRole('dialog', { name: 'New session' });

/** The terminal made since t0: what was asked of the machine for it, and its frame. */
export async function made(page: Page, t0: number): Promise<{ args: Record<string, unknown>; res: Res; f: Frame }> {
  const creates = async () => (await cpState()).operations.filter((o) => o.at >= t0 && o.doc.kind === 'terminal.create');
  await expect.poll(async () => (await creates()).length).toBe(1);
  const op = (await creates())[0]!;
  const opened = async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l['type'] === 'terminal').map((l) => String(l['resource']));
  await expect.poll(opened, { timeout: 30_000 }).toHaveLength(1);
  const res = { ...RES.termA, id: (await opened())[0]!, machine: op.machine, label: String(op.doc.args['label']) } as unknown as Res;
  return { args: op.doc.args, res, f: await resourceFrame(page, res) };
}

/** All that was typed in it. */
export const typed = async (res: { id: string }) => (await hostLog('stdin')).filter((l) => l['terminal'] === res.id).map((l) => String(l['data'])).join('');

/** What the terminal's session was sent. */
export const told = async (res: { id: string }) =>
  (await hostLog('agent')).filter((l) => l['terminal'] === res.id && l['action'] !== undefined).map((l) => l['action'] as Record<string, unknown>);

/** Claude Code comes up there and links. */
export async function links(res: { id: string }, session: object): Promise<void> {
  await host('can', '["send","queue","interrupt"]', '', res.id);
  await host('session', JSON.stringify(session), '', res.id);
  await host('say', '{"kind":"state","status":"idle","model":"claude-opus-5-5"}', '', res.id);
}

export const strip = (f: Frame) => f.locator('.lem-start');
