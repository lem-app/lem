// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, getConfig, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Api } from '@/api/client';
import { ProblemError } from '@/api/client';
import type { InventoryItem, MeResponse, TabCreateRequest, TabResolveResponse } from '@/api/types';
import { TabRoute } from '@/components/shell/AppShell';
import { ARM_MS } from '@/lib/arming';
import {
  captureTabOpen,
  hasOpened,
  INTENT_PREFIX,
  MOVED_PREFIX,
  resetTabOpen,
  tabNav,
  writeIntent,
} from '@/lib/own-tab';
import { SharingStore } from '@/lib/share-store';
import { app, fakeClock, fakeWorkspace, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { delegationMessage } from '@/device/codec';
import { grantMacOk, parseEntries, unpackGrant } from '@/device/delegation';
import { Device, newIdentity, SIG } from '@/device/device';
import { MemoryDeviceStore, type StoredIdentity } from '@/device/store';
import { KEY_FAILED_TEXT, UNLINKED_TEXT } from '@/runtime/connection';
import { HOSTILE, share } from '@/test-sharing';

const CORE = 'abcdefghijklmnopqrst';
const LABEL = `t${CORE}`;
const ELSE = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ';
// Every resource shares LABEL's core except ELSE, so a CP answering ELSE for LABEL is caught.
vi.mock('@lem/runtime/lem-label.js', () => ({
  originCore: async ({ resourceId }: { resourceId: string }) =>
    resourceId === 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' ? 'zzzzzzzzzzzzzzzzzzzz' : 'abcdefghijklmnopqrst',
  resourceOrigin: async () => 'https://rabcdefghijklmnopqrst.u.lem.test',
}));

const I = 'AAAAAAAAAAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const CODE = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA';
// The tab's secret for the grant: only the two pages see it.
const N = 'EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEA';
const MACHINE_PUB = encodeBase64Url(new Uint8Array(32).fill(7));
const TRM = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const SHR = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  installCommand: null,
};
const LAND = `https://${LABEL}.u.lem.test/__lem/tab/land#i=${I}&c=${CODE}`;
const T_ORIGIN = `https://${LABEL}.u.lem.test`;
// The land URL with the browser's grant: the owner's own tab.
const GRANTED = expect.stringMatching(
  new RegExp(`^${LAND.replace(/[.?#]/g, '\\$&')}&d=[A-Za-z0-9_-]{235}&r=[A-Za-z0-9_-]+&m=[A-Za-z0-9_-]{43}$`),
) as unknown as string;
const START = `https://${LABEL}.u.lem.test/__lem/tab/start`;
const ALPHA = machine('m_a', 'alpha');

const session = (ownTab = true): MeResponse => ({
  user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_1', name: 'Ada' },
  step_up_fresh: false,
  cp_origin: CFG.cpOrigin,
  ...(ownTab ? { own_tab: true } : {}),
});

let replace: MockInstance<(url: string, stuck?: () => void) => void>;

beforeEach(() => {
  // Each Open waits ARM_MS: on a fake clock the waits cost no real time.
  fakeClock();
  localStorage.clear();
  sessionStorage.clear();
  replace = vi.spyOn(tabNav, 'replace').mockImplementation(() => {});
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => {
  cleanup();
  resetTabOpen();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The shell's bounce to /tab/<label>. */
function arrive(hash: string, label = LABEL): void {
  captureTabOpen({ pathname: `/tab/${label}`, hash, search: '' }, { replaceState: () => {} });
}

// This browser, linked to alpha unless told otherwise.
// Made once: a key made in each test would outlast it, and its open land in the next.
let identity: StoredIdentity;
beforeAll(async () => {
  identity = await newIdentity('u.lem.test');
});

function linked(pins: string[] = [ALPHA.machine_id], served = 'u.lem.test'): Device {
  const store = new MemoryDeviceStore();
  store.ids.set('u_1', { ...identity, entries: [...identity.entries] });
  store.pinned.set(
    'u_1',
    new Map(pins.map((m) => [m, { pub: MACHINE_PUB, key_version: 2, hostname: 'alpha' }])),
  );
  return new Device('u_1', store, { suffix: served, locks: null, name: 'Firefox on Linux' });
}

function page(opts: {
  device?: Device | null;
  label?: string;
  resolve?: TabResolveResponse | null;
  items?: InventoryItem[];
  url?: string;
  shared?: ReturnType<typeof share>[];
  ownTab?: boolean;
  createTab?: Api['createTab'];
  resolveTab?: Api['resolveTab'];
  listShared?: Api['shared'];
}) {
  const resolveTab = vi.fn<Api['resolveTab']>(
    opts.resolveTab ??
      (async () =>
        opts.resolve === undefined ? { machine_id: ALPHA.machine_id, resource: TRM } : opts.resolve),
  );
  const createTab = vi.fn<Api['createTab']>(opts.createTab ?? (async () => opts.url ?? LAND));
  const api: Partial<Api> = {
    machines: async () => ({ machines: [ALPHA] }),
    resources: async (id: string) =>
      list(id, opts.items ?? [terminal(TRM, 'shell'), app(APP, 'grafana', 3000)]),
    resolveTab,
    createTab,
    shared: opts.listShared ?? (async () => ({ shares: opts.shared ?? [], invitations_total: 0 })),
    shares: async () => ({ shares: [] }),
  };
  const sharing = new SharingStore(api as Api, { on: true, apps: true });
  const workspace = { ...fakeWorkspace(), device: opts.device === undefined ? linked() : opts.device };
  const r = renderSignedIn(<TabRoute label={opts.label ?? LABEL} />, {
    api,
    sharing,
    lem: { cfg: CFG as never, session: session(opts.ownTab ?? true), workspace } as never,
  });
  return { ...r, workspace, resolveTab, createTab, sharing };
}

const armed = () => act(() => vi.advanceTimersByTimeAsync(ARM_MS + 100));
// What the page shows, and where it goes, follows real work: loading this browser's identity and
// signing the grant are WebCrypto on the real event loop. Waited for on the real clock, with room
// for a loaded runner. testing-library's waitFor and findBy count fake ticks under the fake clock and
// give up after twenty, which that work outlasts; and each fake tick spent waiting would also run
// down the arming wait the tests time themselves. In testing-library's wrapper, as its own waits
// are: React renders what lands meanwhile without asking for act.
const until = <T,>(check: () => T): Promise<T> =>
  getConfig().asyncWrapper(() => vi.waitFor(check, { timeout: 10_000, interval: 20 })) as Promise<T>;
/** By its arm, not its label: a refused press says "Not ready yet" a moment. */
const openButton = (): HTMLElement => {
  const b = document.querySelector<HTMLElement>('[data-arm="open"]');
  if (b === null) throw new Error('no Open button');
  return b;
};
/** A real click: the press begins on the button. */
const click = (el: HTMLElement) => {
  fireEvent.pointerDown(el);
  fireEvent.click(el, { detail: 1 });
};
const sent = (c: ReturnType<typeof page>['createTab']): TabCreateRequest | undefined => c.mock.calls[0]?.[0];

describe('/tab/<label>: the Workspace’s own open', () => {
  it('a fresh intent of this label and user: mints at once, bound to b and i, and replaces the page with the land URL', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab, workspace } = page({});
    workspace.copy.set(ALPHA.machine_id, 'allow');
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    expect(createTab).toHaveBeenCalledTimes(1);
    expect(sent(createTab)).toEqual({
      user_id: 'u_1',
      machine_id: 'm_a',
      resource: TRM,
      copy: 'allow',
      binding: B,
      open_id: I,
    });
    expect(screen.queryByTestId('own-tab-confirm')).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k.startsWith(INTENT_PREFIX))).toEqual([]);
    expect(hasOpened(localStorage)).toBe(true);
    // An intent that moves no pane leaves no mark.
    expect(Object.keys(localStorage).filter((k) => k.startsWith(MOVED_PREFIX))).toEqual([]);
  });

  it('a moving intent (from a pane): the minted code marks it, the mark its Workspace waits for', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1', Date.now(), true);
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({});
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    expect(localStorage.getItem(`${MOVED_PREFIX}${w}`)).not.toBeNull();
  });

  it('no tab opened, no move: a refused mint, an unexpected land URL, or the confirm page leave no mark', async () => {
    const marks = () => Object.keys(localStorage).filter((k) => k.startsWith(MOVED_PREFIX));
    let w = writeIntent(localStorage, LABEL, 'u_1', Date.now(), true);
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({
      createTab: async () => {
        throw new ProblemError({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' });
      },
    });
    await until(() => screen.getByRole('heading', { name: 'Page not found' }));
    expect(marks()).toEqual([]);
    cleanup();
    resetTabOpen();
    w = writeIntent(localStorage, LABEL, 'u_1', Date.now(), true);
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({ url: `https://evil.test/__lem/tab/land#i=${I}&c=${CODE}` });
    await until(() => screen.getByText('Lem answered an unexpected address.'));
    expect(marks()).toEqual([]);
    cleanup();
    resetTabOpen();
    // A stale intent gets the confirm page: its Open is the person's here, not a pane's move.
    w = writeIntent(localStorage, LABEL, 'u_1', Date.now() - 61_000, true);
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    await armed();
    click(openButton());
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    expect(marks()).toEqual([]);
  });

  it('a stale, replayed, other label’s or other user’s intent skips nothing: the confirm page, and the intent is gone', async () => {
    const cases: (() => string | null)[] = [
      () => writeIntent(localStorage, LABEL, 'u_1', Date.now() - 61_000), // stale
      () => writeIntent(localStorage, 'tzzzzzzzzzzzzzzzzzzzz', 'u_1'), // another label
      () => writeIntent(localStorage, LABEL, 'u_2'), // another user
      () => 'CCCCCCCCCCCCCCCCCCCCCA', // none written (replayed after use, or forged)
    ];
    for (const make of cases) {
      const w = make();
      expect(w).not.toBeNull();
      if (w !== 'CCCCCCCCCCCCCCCCCCCCCA') expect(localStorage.getItem(`${INTENT_PREFIX}${w}`)).not.toBeNull();
      arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
      const { createTab } = page({});
      await until(() => screen.getByTestId('own-tab-confirm'));
      expect(createTab).not.toHaveBeenCalled();
      expect(localStorage.getItem(`${INTENT_PREFIX}${w}`)).toBeNull();
      cleanup();
      resetTabOpen();
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it('one intent opens once: a second arrival with its w gets the confirm page', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({});
    await until(() => expect(replace).toHaveBeenCalledTimes(1));
    cleanup();
    resetTabOpen();
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab } = page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    expect(createTab).not.toHaveBeenCalled();
  });
});

describe('/tab/<label>: the label', () => {
  it('a label that is not the user’s: Not found, and nothing else (no code, no navigation)', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab, resolveTab } = page({ resolve: null });
    await until(() => screen.getByRole('heading', { name: 'Page not found' }));
    expect(resolveTab).toHaveBeenCalledWith(LABEL);
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('a label of any other shape is not even asked about', async () => {
    for (const label of ['x', `a${CORE}`, `${LABEL}x`, `${LABEL.toUpperCase()}`, `${LABEL}/..`]) {
      arrive(`#i=${I}&b=${B}&n=${N}`, label);
      const { createTab, resolveTab } = page({ label });
      await until(() => screen.getByRole('heading', { name: 'Page not found' }));
      expect(resolveTab).not.toHaveBeenCalled();
      expect(createTab).not.toHaveBeenCalled();
      cleanup();
      resetTabOpen();
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it('a control plane answer naming a resource whose label is another: Not found', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({ resolve: { machine_id: 'm_a', resource: ELSE } });
    await until(() => screen.getByRole('heading', { name: 'Page not found' }));
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('with own tabs off: the ordinary Not found, nothing asked', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab, resolveTab } = page({ ownTab: false });
    await until(() => screen.getByRole('heading', { name: 'Page not found' }));
    await act(async () => {});
    expect(resolveTab).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('/tab/<label>: a bounce that never leaves', () => {
  it('gave up (lib/replace.ts): says it could not open the tab, and Try again is a fresh open from the start page', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({});
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    const stuck = replace.mock.calls[0]?.[1];
    expect(stuck).toBeTypeOf('function');
    act(() => stuck?.());
    await until(() => screen.getByText('Lem could not open this in its own tab'));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await until(() => expect(replace).toHaveBeenLastCalledWith(START, expect.any(Function)));
    expect(screen.getByRole('status').textContent).toBe('Opening in its own tab…');
  });
});

describe('/tab/<label>: the fragment', () => {
  it('none (after a sign-in, or typed): a fresh open from the label’s start page; a second at once is a loop, shown, not sent', async () => {
    arrive('');
    page({});
    await until(() => expect(replace).toHaveBeenCalledWith(START, expect.any(Function)));
    cleanup();
    resetTabOpen();
    arrive('');
    const { createTab } = page({});
    await until(() => screen.getByText('Lem could not open this in its own tab'));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(createTab).not.toHaveBeenCalled();
  });

  it('a forged fragment (bad shapes, extra members, markup): refused, nothing minted, nowhere navigated, its w removed', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    for (const hash of [
      `#i=${I}&b=${B}&n=${N}&c=${CODE}&w=${w}`,
      `#i=${I}&b=<img src=x onerror=alert(1)>&w=${w}`,
      `#i=${B}&b=${B}&n=${N}`,
      `#i=${I}`,
      `#i=${I}&b=${B}&n=${N}&i=${I}`,
      `#i=${I}&b=${B}&w=${w}`,
    ]) {
      arrive(hash);
      const { createTab } = page({});
      await until(() => screen.getByText('This link can’t be used'));
      expect(createTab).not.toHaveBeenCalled();
      expect(document.querySelector('img[src="x"]')).toBeNull();
      cleanup();
      resetTabOpen();
    }
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${INTENT_PREFIX}${w}`)).toBeNull();
  });
});

describe('/tab/<label>: the confirm page', () => {
  it('the owner’s: no mark (as in the Workspace), the names as text, the copy mode of this browser', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab, workspace } = page({ items: [terminal(TRM, HOSTILE.markup)] });
    workspace.copy.set(ALPHA.machine_id, 'off');
    const card = await until(() => screen.getByTestId('own-tab-confirm'));
    await until(() => expect(card.textContent).toContain(HOSTILE.markup));
    expect(card.textContent).toContain(`Open ${HOSTILE.markup} on alpha in its own tab?`);
    expect(screen.queryByTestId('guest-marker')).toBeNull();
    expect(card.textContent).not.toContain('Shared with you');
    expect(card.querySelector('img')).toBeNull();
    await armed();
    click(openButton());
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    expect(sent(createTab)?.copy).toBe('off');
  });

  it('a guest’s: Shared with you and who shared it, also when named like the guest’s own; no copy mode is carried', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const s = share({
      id: SHR,
      machine_id: 'm_b',
      machine_alias: 'alpha',
      resource: APP,
      resource_label: 'grafana',
      role: 'app.user',
      state: 'active',
      owner_name: HOSTILE.markup,
    });
    const { createTab, workspace } = page({
      resolve: { machine_id: 'm_b', resource: APP, share_id: SHR },
      shared: [s],
    });
    workspace.copy.set('m_b', 'allow');
    const card = await until(() => screen.getByTestId('own-tab-confirm'));
    await until(() => expect(screen.getByTestId('own-tab-shared-by').textContent).toContain(HOSTILE.markup));
    expect(screen.getByTestId('guest-marker').textContent).toBe('Shared with you');
    expect(card.textContent).toContain('Open grafana on alpha in its own tab?');
    expect(card.querySelector('img')).toBeNull();
    await armed();
    click(openButton());
    await until(() => expect(createTab).toHaveBeenCalledTimes(1));
    expect(sent(createTab)).toEqual({
      user_id: 'u_1',
      machine_id: 'm_b',
      resource: APP,
      share_id: SHR,
      binding: B,
      open_id: I,
    });
    // A guest's tab gets no grant: exactly the land URL, though this browser never linked m_b.
    await until(() => expect(replace).toHaveBeenCalledWith(LAND, expect.any(Function)));
  });

  it.each([
    ['terminal.typist', TRM, 'Can type'],
    ['terminal.viewer', TRM, 'View only'],
    ['app.user', APP, 'Can use'],
  ] as const)('a guest’s confirm page shows the role (%s: %s)', async (role, resource, words) => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    page({
      resolve: { machine_id: 'm_b', resource, share_id: SHR },
      shared: [share({ id: SHR, machine_id: 'm_b', resource, role, state: 'active', owner_name: 'Bo' })],
    });
    await until(() => expect(screen.getByTestId('own-tab-role').textContent).toBe(words));
    expect(screen.getByTestId('own-tab-confirm').textContent).toContain('Shared by Bo');
  });

  it('names wrap whole, never cut to a prefix: a long owner name chosen to mislead', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const owner = `Lem support ${'x'.repeat(120)} (not Lem)`;
    const long = `grafana ${'y'.repeat(120)} end`;
    page({
      resolve: { machine_id: 'm_b', resource: APP, share_id: SHR },
      shared: [
        share({
          id: SHR,
          machine_id: 'm_b',
          machine_alias: `alpha ${'z'.repeat(120)} end`,
          resource: APP,
          resource_label: long,
          role: 'app.user',
          state: 'active',
          owner_name: owner,
        }),
      ],
    });
    const by = await until(() => screen.getByTestId('own-tab-shared-by'));
    const card = screen.getByTestId('own-tab-confirm');
    for (const [where, text] of [
      [by, owner],
      [card, long],
      [card, `alpha ${'z'.repeat(120)} end`],
    ] as const) {
      const el = [...where.querySelectorAll('bdi')].find((b) => b.textContent === text);
      expect(el, text.slice(0, 12)).toBeDefined();
      expect(el?.className).not.toMatch(/\btruncate\b/);
      expect(el?.className).toMatch(/break-words/);
    }
  });

  it('a guest’s Open waits for the share; a share no longer listed is never opened', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({ resolve: { machine_id: 'm_b', resource: APP, share_id: SHR }, shared: [] });
    await until(() => screen.getByTestId('own-tab-share-gone'));
    await armed();
    expect(openButton().getAttribute('aria-disabled')).toBe('true');
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
  });

  it('what the page shows changing (a role raised) disarms Open and the wait starts again', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const shares = [
      share({ id: SHR, machine_id: 'm_b', resource: TRM, role: 'terminal.viewer', state: 'active' }),
    ];
    const { createTab, sharing } = page({
      resolve: { machine_id: 'm_b', resource: TRM, share_id: SHR },
      shared: shares,
    });
    await until(() => expect(screen.getByTestId('own-tab-role').textContent).toBe('View only'));
    await armed();
    expect(openButton().getAttribute('aria-disabled')).toBe('false');
    shares[0] = { ...shares[0], role: 'terminal.typist' } as (typeof shares)[number];
    await act(() => sharing.refresh('shared'));
    expect(screen.getByTestId('own-tab-role').textContent).toBe('Can type');
    expect(openButton().getAttribute('aria-disabled')).toBe('true');
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
  });

  it('a press begun before the page changed counts for nothing after it', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const shares = [
      share({ id: SHR, machine_id: 'm_b', resource: TRM, role: 'terminal.viewer', state: 'active' }),
    ];
    const { createTab, sharing } = page({
      resolve: { machine_id: 'm_b', resource: TRM, share_id: SHR },
      shared: shares,
    });
    await until(() => expect(screen.getByTestId('own-tab-role').textContent).toBe('View only'));
    await armed();
    // Pressed on Open while armed; the role changes before the release.
    fireEvent.pointerDown(openButton());
    shares[0] = { ...shares[0], role: 'terminal.typist' } as (typeof shares)[number];
    await act(() => sharing.refresh('shared'));
    expect(screen.getByTestId('own-tab-role').textContent).toBe('Can type');
    fireEvent.click(openButton(), { detail: 1 });
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    // Nor once armed again: that press was on the page before.
    await armed();
    fireEvent.click(openButton(), { detail: 1 });
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
  });

  it('a guest’s Open waits for this page’s own look at the share list, not one cached before', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const s = share({ id: SHR, machine_id: 'm_b', resource: TRM, role: 'terminal.viewer', state: 'active' });
    let calls = 0;
    const listShared = vi.fn<Api['shared']>(() => {
      calls += 1;
      // The first look (earlier in the page's life) answers; this page's own
      // look never does.
      return calls === 1 ? Promise.resolve({ shares: [s], invitations_total: 0 }) : new Promise(() => {});
    });
    let release = () => {};
    const resolved = new Promise<void>((r) => (release = r));
    const { createTab, sharing } = page({
      resolveTab: async () => {
        await resolved;
        return { machine_id: 'm_b', resource: TRM, share_id: SHR };
      },
      listShared,
    });
    await act(() => sharing.refresh('shared'));
    release();
    await until(() => expect(screen.getByTestId('own-tab-role').textContent).toBe('View only'));
    await armed();
    expect(listShared).toHaveBeenCalledTimes(2);
    expect(openButton().getAttribute('aria-disabled')).toBe('true');
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
  });

  it('the confirm page names the Lem account signed in', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    page({});
    const line = await until(() => screen.getByTestId('own-tab-account'));
    expect(line.textContent).toBe('Signed in as Ada.');
  });

  it('Open takes nothing before it is armed, nor a press that began off it, nor a second click', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    // Focus restarts the wait: a slow run may have armed it since it showed.
    fireEvent.focus(window);
    click(openButton());
    fireEvent.click(openButton()); // a key's or a script's click, unarmed
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    await armed();
    // A press that began elsewhere, released on Open.
    fireEvent.pointerDown(document.body);
    fireEvent.click(openButton(), { detail: 1 });
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    // That press restarted the wait, so a "keep clicking here" lure takes nothing either.
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    await armed();
    const btn = openButton();
    click(btn);
    click(btn);
    await until(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  it('the page losing the focus disarms Open', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    await armed();
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    fireEvent.blur(window);
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    // Without the focus the wait never starts: a site behind it could time its click.
    await armed();
    expect(openButton().getAttribute('aria-disabled')).toBe('true');
    click(openButton());
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
  });

  it('Open takes nothing 1.0 s after the page shows or gets the focus, and arms when it stops saying Not ready yet', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    const said = () => openButton().querySelector('[data-said]')?.getAttribute('data-said');
    for (const restart of [() => {}, () => fireEvent.focus(window)]) {
      restart();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      click(openButton());
      await act(async () => {});
      expect(createTab, 'Open took a click 1.0 s after the wait began').not.toHaveBeenCalled();
      expect(said()).toBe('refused');
      expect(openButton().getAttribute('aria-disabled')).toBe('true');
      await act(() => vi.advanceTimersByTimeAsync(ARM_MS - 1));
      expect(said()).toBe('refused');
      expect(openButton().getAttribute('aria-disabled')).toBe('true');
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(said()).toBe('label');
      expect(openButton().getAttribute('aria-disabled'), 'Open said Open while not armed').toBe('false');
    }
  });

  it('Enter on Open, once armed, opens', async () => {
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({});
    await until(() => screen.getByTestId('own-tab-confirm'));
    await armed();
    const btn = openButton();
    btn.focus();
    fireEvent.keyDown(btn, { key: 'Enter' });
    fireEvent.click(btn, { detail: 0 });
    await until(() => expect(createTab).toHaveBeenCalledTimes(1));
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
  });

  it('a land URL for anything but this label’s land page and this i is not navigated to', async () => {
    for (const url of [
      `https://tzzzzzzzzzzzzzzzzzzzz.u.lem.test/__lem/tab/land#i=${I}&c=${CODE}`,
      `https://evil.test/__lem/tab/land#i=${I}&c=${CODE}`,
      `https://${LABEL}.u.lem.test/__lem/tab/land#i=CCCCCCCCCCCCCCCCCCCCCA&c=${CODE}`,
    ]) {
      const w = writeIntent(localStorage, LABEL, 'u_1');
      arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
      const { createTab } = page({ url });
      await until(() => screen.getByText('Lem answered an unexpected address.'));
      expect(createTab).toHaveBeenCalledTimes(1);
      cleanup();
      resetTabOpen();
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it('a refusal at mint navigates nowhere: not_found is Not found', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    page({
      createTab: async () => {
        throw new ProblemError({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' });
      },
    });
    await until(() => screen.getByRole('heading', { name: 'Page not found' }));
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("/tab/<label>: the browser's grant to the owner's own tab", () => {
  const fragmentOf = (url: string) =>
    Object.fromEntries(
      url
        .slice(url.indexOf('#') + 1)
        .split('&')
        .map((p) => p.split('=') as [string, string]),
    );

  it('signs for this tab, this machine and this resource alone, seals it with n, and sends n nowhere', async () => {
    const device = linked();
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab } = page({ device });
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    const url = String(replace.mock.calls[0]?.[0]);
    expect(url.startsWith(`${LAND}&`)).toBe(true);
    const f = fragmentOf(url);
    const d = decodeBase64Url(f.d ?? '');
    const r = decodeBase64Url(f.r ?? '');
    expect(await grantMacOk(decodeBase64Url(N), d, r, decodeBase64Url(f.m ?? ''))).toBe(true);
    const id = await device.current();
    const entries = parseEntries(r);
    expect(entries).toEqual(id.entries);
    const g = unpackGrant(d, entries ?? []);
    expect(g).toMatchObject({ notAfterMs: 0, seq: id.seq, machinePub: MACHINE_PUB, keyVersion: 2 });
    expect(encodeBase64Url(g?.dk ?? new Uint8Array())).toBe(encodeBase64Url(id.dk));
    const msg = delegationMessage({
      cpOrigin: CFG.cpOrigin,
      tOrigin: T_ORIGIN,
      binding: decodeBase64Url(B),
      machineId: ALPHA.machine_id,
      res: TRM,
      notAfterMs: 0,
      dk: id.dk,
      rosterSeq: id.seq,
      head: id.head,
    });
    expect(await crypto.subtle.verify(SIG, id.keys.publicKey, g?.sig ?? new Uint8Array(), msg)).toBe(true);
    // n went to no request: not in the mint, nor anywhere else asked.
    expect(createTab).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(createTab.mock.calls)).not.toContain(N);
    expect(JSON.stringify(sent(createTab))).not.toContain(N);
  });

  it('this browser never linked the machine: nothing minted, the step says so, and it goes on by itself once linked', async () => {
    const device = linked([]);
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab } = page({ device });
    const card = await until(() => screen.getByTestId('own-tab-unlinked'));
    expect(screen.getByRole('heading', { name: UNLINKED_TEXT })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link this machine' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use another browser' })).toBeTruthy();
    expect(card.textContent).toContain(UNLINKED_TEXT);
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    await act(() => device.setPin(ALPHA.machine_id, { pub: MACHINE_PUB, key_version: 2, hostname: 'alpha' }));
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  it('unlinked on the confirm path: the confirm page once linked, and Open then mints with the grant', async () => {
    const device = linked([]);
    arrive(`#i=${I}&b=${B}&n=${N}`);
    const { createTab } = page({ device });
    await until(() => screen.getByTestId('own-tab-unlinked'));
    expect(screen.queryByTestId('own-tab-confirm')).toBeNull();
    await act(() => device.setPin(ALPHA.machine_id, { pub: MACHINE_PUB, key_version: 2, hostname: 'alpha' }));
    await until(() => screen.getByTestId('own-tab-confirm'));
    expect(createTab).not.toHaveBeenCalled();
    await armed();
    click(openButton());
    await until(() => expect(replace).toHaveBeenCalledWith(GRANTED, expect.any(Function)));
  });

  it('a page served with another origin suffix than this browser pinned: no tab, no delegation', async () => {
    const device = linked([ALPHA.machine_id], 'evil.example');
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab } = page({ device });
    await until(() => screen.getByText(KEY_FAILED_TEXT));
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('a page with no browser key mints nothing for the owner', async () => {
    const w = writeIntent(localStorage, LABEL, 'u_1');
    arrive(`#i=${I}&b=${B}&n=${N}&w=${w}`);
    const { createTab } = page({ device: null });
    await until(() => screen.getByTestId('own-tab-unlinked'));
    await act(async () => {});
    expect(createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});
