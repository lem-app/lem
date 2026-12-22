// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-sessions. The sessions
// list on Home, in the sidebar and in search. The rows come from the fake host's own stream; the
// machines and terminals around them are filled in on the way from the control plane.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, drawn, hostSessions, setHooks, signIn, type HostSession } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 180_000 });

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,390,768,1280').split(',').map(Number);
const MIN = 60_000;

const extra = (i: number) => `trm_01JDX5Q0Z8K3M4N5P6R7S8T${String(i).padStart(3, '0')}`;
const row = (terminal: string, title: string, folder: string, state: HostSession['state'], min: number): HostSession => ({ terminal, title, folder, state, since: Date.now() - min * MIN });

const ALPHA = [
  row(RES.termA.id, 'Fix the flaky login test', '/home/u/web', 'blocked', 2),
  row(extra(1), 'Add CSV export', '/home/u/web', 'working', 12),
  row(extra(2), 'Upgrade the linter', '/home/u/web', 'idle', 1500),
];
const BETA = [
  row(RES.termB.id, 'Move uploads to a queue', '/srv/api', 'blocked', 6),
  row(extra(3), 'Tidy the release notes', '/srv/site', 'idle', 65),
];

interface World {
  versions?: Record<string, string>;
  offline?: string[];
  more?: { alias: string; engine?: string }[];
  none?: boolean;
  on?: boolean;
  // How many terminals each machine has besides its first.
  extras?: number;
}

async function world(page: Page, { versions = {}, offline = [], more = [], none = false, on = true, extras = 16 }: World = {}): Promise<void> {
  await page.route(`${D}/v1/machines`, async (r) => {
    const res = await r.fetch();
    const { machines, ...rest } = (await res.json()) as { machines: { machine_id: string; alias: string; online: boolean }[] };
    const own = machines.map((m) => ({
      ...m,
      engine_version: versions[m.alias] ?? 'v0.3.0',
      ...(offline.includes(m.alias) ? { online: false, last_seen: Date.now() - 26 * 60 * MIN } : {}),
    }));
    const added = more.map((m, i) => ({
      machine_id: `m_01JDX5Q0Z8K3M4N5P6R7S8T9X${i}`,
      alias: m.alias,
      status: 'active',
      online: m.engine !== undefined,
      key_version: 1,
      engine_version: m.engine ?? 'v0.3.0',
      last_seen: Date.now() - 26 * 60 * MIN,
    }));
    await r.fulfill({ response: res, json: { ...rest, machines: none ? [] : [...own, ...added] } });
  });
  await page.route(`${D}/v1/machines/*/resources`, async (r) => {
    const id = new URL(r.request().url()).pathname.split('/')[3] ?? '';
    const term = (tid: string) => ({ ref: { kind: 'terminal', id: tid }, label: 'shell', created_at: 1, updated_at: 1, state: 'running', attached: 0 });
    const resources = Array.from({ length: extras }, (_, i) => term(extra(i + 1)));
    if (id !== RES.termA.machine && id !== RES.termB.machine)
      return r.fulfill({ json: { machine_id: id, state_id: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 1, resources: [], unknown: [] } });
    const res = await r.fetch();
    const body = (await res.json()) as { resources: unknown[] };
    return r.fulfill({ response: res, json: { ...body, resources: [...body.resources, ...resources] } });
  });
  await signIn(page);
  await setHooks(page, on ? ['agent-view'] : []);
  await page.reload();
}

const section = (page: Page) => page.getByRole('region', { name: 'Sessions' });
const list = (page: Page) => section(page).getByRole('list', { name: 'Sessions' });

async function shoot(page: Page, name: string): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 800 });
    await drawn(page);
    await page.screenshot({ path: `${OUT}/sessions-${name}-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test.afterEach(async () => {
  await hostSessions(RES.termA, 'refuse');
  await hostSessions(RES.termB, 'refuse');
});

test('several machines, and search', async ({ page }) => {
  await hostSessions(RES.termA, ALPHA);
  await hostSessions(RES.termB, BETA);
  await world(page);
  await expect(list(page).getByRole('button')).toHaveCount(5);
  await shoot(page, 'several');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 800 });
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByRole('option').first()).toContainText('Move uploads to a queue');
    await drawn(page);
    await page.screenshot({ path: `${OUT}/sessions-search-${width}.png` });
    await page.keyboard.press('Escape');
  }
});

test('terminals beside the sessions, and none but theirs', async ({ page }) => {
  await hostSessions(RES.termA, ALPHA.slice(0, 1));
  await hostSessions(RES.termB, []);
  await world(page, { extras: 0 });
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Terminals' }).getByRole('listitem')).toHaveCount(1);
  await expect(section(page)).not.toContainText('Connecting');
  await shoot(page, 'home-mixed');
  await hostSessions(RES.termB, BETA.slice(0, 1));
  await expect(list(page).getByRole('button')).toHaveCount(2);
  await expect(page.getByText('Continue working')).toHaveCount(0);
  await shoot(page, 'home-emptied');
});

test('one session', async ({ page }) => {
  await hostSessions(RES.termA, ALPHA.slice(1, 2));
  await hostSessions(RES.termB, []);
  await world(page);
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await shoot(page, 'one');
});

test('many sessions, long titles and long folders', async ({ page }) => {
  const long = 'Work out why the nightly import of the customer ledger stops at the same row every time it runs';
  await hostSessions(RES.termA, [
    row(RES.termA.id, long, '/home/u/projects/a-very-long-folder-name-that-somebody-really-did-give-to-a-repository', 'blocked', 3),
    row(extra(1), 'Averyveryverylongsingleworktitlewithoutanyspacesinitatallwhichhasnowheretobreak', '/home/u/web', 'working', 200),
    ...Array.from({ length: 11 }, (_, i) => row(extra(i + 2), `Review part ${i + 1} of the billing change`, `/home/u/billing-${i + 1}`, 'idle', 60 * (i + 1))),
  ]);
  await hostSessions(RES.termB, BETA);
  await world(page);
  await expect(section(page).getByRole('button', { name: 'Show all 15' })).toBeVisible();
  await shoot(page, 'many');
});

test('machines and no sessions', async ({ page }) => {
  await hostSessions(RES.termA, []);
  await hostSessions(RES.termB, []);
  await world(page);
  await expect(section(page)).toContainText('No sessions running.');
  await shoot(page, 'none');
});

test('a machine offline and one too old, beside one that lists', async ({ page }) => {
  await hostSessions(RES.termA, ALPHA);
  await world(page, { offline: ['beta'], more: [{ alias: 'attic', engine: 'v0.2.4' }] });
  await expect(list(page).getByRole('button')).toHaveCount(3);
  await shoot(page, 'offline-and-old');
});

test('machines with no direct path', async ({ page, context }) => {
  await context.addInitScript(() => {
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(c?: RTCConfiguration) {
        super({ ...c, iceTransportPolicy: 'relay' });
      }
    };
  });
  await hostSessions(RES.termA, ALPHA);
  await hostSessions(RES.termB, BETA);
  await world(page);
  await expect(section(page)).toContainText('Open a terminal on alpha and beta to see their sessions.', { timeout: 90_000 });
  await shoot(page, 'no-direct-path');
});

test('every machine offline', async ({ page }) => {
  await world(page, { offline: ['alpha', 'beta'] });
  await expect(section(page)).toContainText('alpha and beta are offline.');
  await shoot(page, 'all-offline');
});

test('the only machine there is to ask is too old', async ({ page }) => {
  await world(page, { versions: { alpha: 'v0.2.4', beta: 'v0.2.4' } });
  await expect(section(page)).toContainText('to list sessions.');
  await shoot(page, 'too-old');
});

test('no machines', async ({ page }) => {
  await world(page, { none: true });
  await expect(page.getByText('Add your first machine')).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  await shoot(page, 'no-machines');
});

test('the Agent view off', async ({ page }) => {
  await hostSessions(RES.termA, ALPHA);
  await world(page, { on: false });
  await expect(page.getByRole('heading', { name: 'Continue working' })).toBeVisible();
  await expect(page.getByText('Sessions', { exact: true })).toHaveCount(0);
  await shoot(page, 'off');
});
