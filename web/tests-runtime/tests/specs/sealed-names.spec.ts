// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What machines and workspaces are called, and the layout, where the deployment asks the page to seal them:
// in two real browsers, against a control plane that keeps every byte it is sent. Its store of the sealed
// documents is this file's.

import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, go, open, signIn } from '../lib/rt.ts';

const ALPHA = RES.termA.machine;

interface Doc {
  revision: number;
  sealed: string;
}
interface Sealed {
  names?: Doc;
  workspace?: Doc;
  wraps?: string;
}

class Host {
  sealed: Sealed = {};
  heard: string[] = [];
  private user = '';

  // Around each edit, for the page saves a second after it: the save of an earlier one could pass for this one's.
  async saves(edit: () => Promise<void>): Promise<void> {
    const before = this.sealed.workspace?.revision ?? 0;
    await edit();
    await expect.poll(() => this.sealed.workspace?.revision ?? 0, 'the layout was not saved').toBeGreaterThan(before);
  }

  async take(ctx: BrowserContext): Promise<void> {
    ctx.on('request', (r) => this.heard.push(`${r.method()} ${r.url()} ${r.postData() ?? ''}`));
    ctx.on('page', (p) =>
      p.on('websocket', (ws) => ws.on('framesent', (f) => this.heard.push(`socket ${f.payload.toString()}`))),
    );
    await ctx.route(`${D}/v1/me`, async (route) => {
      const r = await route.fetch();
      if (!r.ok()) return route.fulfill({ response: r });
      const me = (await r.json()) as { user: { id: string } };
      this.user = me.user.id;
      return route.fulfill({ response: r, json: { ...me, sealed_names: true } });
    });
    await ctx.route(`${D}/v1/sealed`, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { user_id: this.user, ...this.sealed } });
      const { names, workspace: layout, wraps } = route.request().postDataJSON() as Sealed;
      const stale = (next?: Doc, was?: Doc) => next !== undefined && next.revision !== (was?.revision ?? 0);
      if (stale(names, this.sealed.names) || stale(layout, this.sealed.workspace))
        return route.fulfill({
          status: 409,
          contentType: 'application/problem+json',
          body: JSON.stringify({ type: 'about:blank', title: 'Conflict', status: 409, code: 'conflict', user_id: this.user, ...this.sealed }),
        });
      const kept = (d: Doc) => ({ ...d, revision: d.revision + 1 });
      if (names !== undefined) this.sealed = { ...this.sealed, names: kept(names), wraps };
      if (layout !== undefined) this.sealed = { ...this.sealed, workspace: kept(layout) };
      return route.fulfill({
        json: {
          ...(names === undefined ? {} : { names_revision: names.revision + 1 }),
          ...(layout === undefined ? {} : { workspace_revision: layout.revision + 1 }),
        },
      });
    });
  }
}

const title = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });

test('sealed, no name and no layout leaves the page readable, and a second browser reads them', { tag: '@security' }, async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const host = new Host();
  await host.take(page.context());
  await signIn(page);
  await expect.poll(() => host.sealed.workspace?.revision ?? 0, 'nothing was sealed').toBeGreaterThan(0);
  host.heard = [];

  await go(page, `/machines/${ALPHA}`);
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  const field = page.getByRole('dialog', { name: 'Rename machine' }).getByRole('textbox', { name: 'Name' });
  await expect(field).toHaveValue('alpha');
  await field.fill('moonbase');
  await field.press('Enter');
  await expect(title(page, 'moonbase')).toBeVisible();

  await host.saves(() => open(page, RES.termA));
  await host.saves(() => page.getByRole('button', { name: 'New workspace' }).first().click());
  await host.saves(async () => {
    await page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]').last().locator('button').first().dblclick();
    const called = page.getByRole('textbox', { name: 'Workspace name' });
    await called.fill('tax fraud');
    await called.press('Enter');
    await expect(page.getByTestId('workspace-list-sidebar')).toContainText('tax fraud');
  });
  const text = host.heard.join('\n');
  expect(text).toContain('PUT https://app.lem.test/v1/sealed');
  expect(text).not.toMatch(/moonbase|tax fraud|\/rename|"panes"|"workspaces"|PUT \S+\/v1\/workspace\b/);

  const theirs = await browser.newContext();
  await host.take(theirs);
  const two = await theirs.newPage();
  await two.setViewportSize({ width: 1440, height: 900 });
  await signIn(two, 'u1', `/machines/${ALPHA}`);
  await expect(title(two, 'moonbase')).toBeVisible();
  await go(two, '/workspaces');
  await expect(two.getByTestId('workspace-list-sidebar')).toContainText('tax fraud');

  await page.reload();
  await go(page, `/machines/${ALPHA}`);
  await expect(title(page, 'moonbase')).toBeVisible();
  await theirs.close();
});

test('a browser that no machine gives the key shows a placeholder and no error, and writes nothing', { tag: '@security' }, async ({
  page,
  browser,
}) => {
  const host = new Host();
  await host.take(page.context());
  await signIn(page);
  await expect.poll(() => host.sealed.workspace?.revision ?? 0, 'nothing was sealed').toBeGreaterThan(0);

  const theirs = await browser.newContext();
  await host.take(theirs);
  await theirs.route(`${D}/v1/secrets`, (r) =>
    r.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' }),
    }),
  );
  const two = await theirs.newPage();
  const written: string[] = [];
  theirs.on('request', (r) => r.method() === 'PUT' && written.push(r.url()));
  await signIn(two, 'u1', `/machines/${ALPHA}`);
  await expect(title(two, 'Machine · t9ma')).toBeVisible();
  await expect(two.getByRole('alert')).toHaveCount(0);
  expect(written).toEqual([]);
  await theirs.close();
});
