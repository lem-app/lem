// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameOut, InventoryItem } from '@/api/types';
import { WorkspaceView } from '@/components/WorkspaceView';
import { ARM_MS } from '@/lib/arming';
import type { DashboardConfig } from '@/lib/config';
import { activityFor } from '@/runtime/activity';
import { FrameHost } from '@/runtime/frame-host';
import { OPEN_ASKS } from '@/runtime/open-ask';
import { signalsOf } from '@/runtime/terminal-signals';
import { Workspaces } from '@/runtime/workspace';
import { made } from '@/test-fake-conn';
import { share } from '@/test-sharing';
import { fakeClock, list, renderSignedIn } from '@/test-utils';
import { ALPHA, CFG, SHELL, WEB, el, fake, open } from '@/test-workspace';

vi.mock('@/runtime/connection', async () => ({
  ResourceConnection: (await import('@/test-fake-conn')).FakeConn,
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));
const discover = vi.hoisted(() => vi.fn(async () => ({ kind: 'unsupported' })));
vi.mock('@/api/discover', async (orig) => ({
  ...(await orig<typeof import('@/api/discover')>()),
  discoverApps: discover,
}));

const ADDRESS = 'https://github.com/login/device';
const ID = (n: number) => String(n).padStart(32, '0');

async function setup(items: InventoryItem[] = [SHELL, WEB]) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  const post = vi.spyOn(FrameHost.prototype, 'post');
  renderSignedIn(<WorkspaceView visible />, {
    api: {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, items),
    },
    lem: { workspace: ws },
  });
  const shell = await open(ws, SHELL);
  await waitFor(() => expect(screen.getByTestId(`slot-${SHELL.ref.id}`)).toBeTruthy());
  let n = 0;
  // As FrameHost hands it on (frame-host.test.ts covers what it takes): the answer it gives.
  const ask = (url = ADDRESS) => {
    const on = shell.host?.onOpen;
    if (on == null) throw new Error('nobody takes an ask');
    let shown = false;
    act(() => {
      shown = on({ id: ID(++n), url });
    });
    return shown;
  };
  const closed = () =>
    post.mock.calls
      .map(([m]) => m as FrameOut)
      .flatMap((m) => (m.t === 'open_answer' && m.state === 'closed' ? [Number(m.id)] : []));
  return { ws, shell, ask, closed };
}

const question = () => screen.queryByTestId('open-ask');
let clock = 0;
const later = (ms: number) =>
  act(async () => {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
  });
const armed = () => later(ARM_MS + 100);
const click = (b: HTMLElement) => {
  fireEvent.pointerDown(b);
  fireEvent.click(b, { detail: 1 });
};
const openButton = (name = 'open-page'): HTMLElement => {
  const b = document.querySelector<HTMLElement>(`[data-arm="${name}"]`);
  if (b === null) throw new Error(`no ${name}`);
  return b;
};
const cancel = () => click(screen.getByRole('button', { name: 'Cancel' }));
let opened: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fakeClock();
  localStorage.clear();
  made.length = 0;
  discover.mockClear();
  opened = vi.fn(() => null);
  vi.stubGlobal('open', opened);
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  history.replaceState(null, '', '/workspace');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('A program in a terminal asks to open a web page', () => {
  it('names the host, who asks and the whole address, and opens that only on the armed press', async () => {
    const { ask, closed } = await setup();
    expect(ask()).toBe(true);
    expect(screen.getByTestId('open-host').textContent).toBe('Open github.com?');
    expect(question()?.textContent).toContain('From shell on alpha');
    expect(screen.getByTestId('open-address').textContent).toBe(ADDRESS);
    await later(ARM_MS - 100);
    expect(opened, 'opened by nobody').not.toHaveBeenCalled();
    click(openButton());
    expect(opened, 'opened before it was ready').not.toHaveBeenCalled();
    expect(question()).not.toBeNull();
    await armed();
    click(openButton());
    expect(opened.mock.calls).toEqual([[ADDRESS, '_blank', 'noopener,noreferrer']]);
    expect(question()).toBeNull();
    expect(closed()).toEqual([1]);
  });

  it('is not ready before the end of the address was in view', async () => {
    const { ask } = await setup();
    const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    ask(`https://a.example/${'a'.repeat(4000)}`);
    await armed();
    click(openButton());
    expect(opened).not.toHaveBeenCalled();
    height.mockReturnValue(0);
    fireEvent.scroll(screen.getByTestId('open-address'));
    await armed();
    click(openButton());
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['open-page', ADDRESS],
    ['link-open', 'http://localhost:8080/a'],
  ])(
    'a pane that is not shown waits: ready only once the question was on the screen (%s)',
    async (button, url) => {
      let seen: (on: boolean) => void = () => {};
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(fn: (all: { isIntersecting: boolean }[]) => void) {
            seen = (on) => act(() => fn([{ isIntersecting: on }]));
          }
          observe() {}
          disconnect() {}
        },
      );
      const { ask, closed } = await setup();
      ask(url);
      seen(false);
      await armed();
      click(openButton(button));
      expect(closed(), 'ready before it was seen').toEqual([]);
      seen(true);
      click(openButton(button));
      expect(closed()).toEqual([]);
      await armed();
      click(openButton(button));
      expect(closed()).toEqual([1]);
    },
  );

  it('a second ask changes nothing under the first; the same one again is the same question', async () => {
    const { ask, closed } = await setup();
    ask();
    expect(ask('https://evil.test/')).toBe(false);
    expect(ask()).toBe(true);
    expect(screen.getByTestId('open-address').textContent).toBe(ADDRESS);
    await armed();
    click(openButton());
    expect(opened.mock.calls.map(([u]) => u as string)).toEqual([ADDRESS]);
    expect(closed()).toEqual([1, 3]);
  });

  it('Cancel opens nothing, and the terminal is quiet for a while', async () => {
    const { ask, closed } = await setup();
    ask();
    cancel();
    expect(question()).toBeNull();
    expect(closed()).toEqual([1]);
    expect(ask('https://a.example/')).toBe(false);
    await later(OPEN_ASKS.quietMs);
    expect(ask('https://a.example/')).toBe(true);
    expect(opened).not.toHaveBeenCalled();
  });

  it("so does Cancel of the machine's own address, and three asks do not follow on each other", async () => {
    const { ask } = await setup();
    ask('http://localhost:8080/a');
    cancel();
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect([ask(), ask(), ask()]).toEqual([false, false, false]);
    await later(OPEN_ASKS.quietMs - 1);
    expect(ask()).toBe(false);
    await later(1);
    expect(ask()).toBe(true);
    cancel();
  });

  it('an ask that is withdrawn takes its question with it, once no other is on it', async () => {
    const { shell, ask, closed } = await setup();
    const gone = (n: number) => act(() => shell.host?.onOpenGone?.(ID(n)));
    ask();
    ask();
    gone(1);
    expect(question()).not.toBeNull();
    gone(2);
    expect(question()).toBeNull();
    ask('http://localhost:8080/a');
    gone(3);
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(closed(), 'answered all the same').toEqual([]);
    expect(opened).not.toHaveBeenCalled();
  });

  it('a flood puts up no more questions than the bound, however they are answered', async () => {
    const { ask } = await setup();
    let shown = 0;
    for (let i = 0; i < 1000; i++) {
      if (!ask(`https://a.example/${i}`)) continue;
      shown++;
      await armed();
      click(openButton());
    }
    expect(shown).toBe(OPEN_ASKS.burst);
  });

  it('goes after ten minutes, and with its terminal', async () => {
    const { ws, shell, ask, closed } = await setup();
    ask();
    await later(OPEN_ASKS.lastsMs);
    expect(question()).toBeNull();
    ask();
    act(() => fake(shell).set({ status: 'connecting' }));
    expect(question()).not.toBeNull();
    act(() => fake(shell).set({ status: 'closed' }));
    expect(question()).toBeNull();
    act(() => fake(shell).set({ status: 'open' }));
    ask();
    act(() => ws.close(shell.id));
    expect(question()).toBeNull();
    expect(closed().slice(0, 2)).toEqual([1, 2]);
    expect(opened).not.toHaveBeenCalled();
  });

  it.each([ADDRESS, 'http://localhost:8080/a'])('goes with a pane that is suspended: %s', async (url) => {
    const { ws, shell, ask, closed } = await setup();
    ask(url);
    act(() => ws.suspend(shell.id));
    expect(question()).toBeNull();
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(closed()).toEqual([1]);
    await act(async () => ws.resume(shell.id));
    expect(question()).toBeNull();
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(opened).not.toHaveBeenCalled();
  });

  it('takes nothing from a terminal someone shared', async () => {
    const { ws } = await setup();
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: ALPHA.machine_id,
          resource: 'trm_g',
          role: 'terminal.typist',
          state: 'active',
          owner_id: 'u_o',
          owner_name: 'Alice',
        }),
        { label: 'theirs', machine: 'alpha', owner: 'Alice' },
      );
    });
    const guest = ws.snapshot.tabs.find((t) => t.id === id);
    await waitFor(() => expect(guest?.host?.onLink).toBeTruthy());
    expect(guest?.host?.onOpen).toBeNull();
    expect(guest?.host?.onOpenGone).toBeNull();
  });

  it("the machine's own address with no app on it has nobody look before the press", async () => {
    const { shell, ask } = await setup();
    ask('http://localhost:5173/');
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:5173/');
    await armed();
    expect(discover).not.toHaveBeenCalled();
    act(() => el(shell).focus());
    act(() => shell.host?.onLink?.({ v: 1, t: 'link', port: 5173, path: '/mine' }));
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('marks a terminal nobody looks at, and no longer than the question is up', async () => {
    const { shell, ask } = await setup();
    if (shell.host === null) throw new Error('no frame');
    const store = signalsOf(shell.host);
    act(() => store.setShown(false));
    ask();
    expect(store.snapshot.attention).toBe(true);
    const needs = () => activityFor('u_1').snapshot().needsYou;
    expect(needs().map((n) => n.title)).toEqual(['shell on alpha']);
    expect(JSON.stringify(needs()), 'the address left the question').not.toContain('github');
    cancel();
    expect(needs()).toEqual([]);
  });

  it("the machine's own address asks about its app, even a bare port with the app open", async () => {
    const { ws, ask, closed } = await setup();
    await open(ws, WEB);
    const post = vi.mocked(FrameHost.prototype.post);
    const gone = () => post.mock.calls.map(([m]) => m).filter((m) => m.t === 'go');
    const tabs = ws.snapshot.tabs.length;
    expect(ask('http://localhost:8080')).toBe(true);
    expect(question()).toBeNull();
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:8080/');
    // It would open on this device, at once.
    expect(screen.queryByRole('button', { name: 'Open on this device' })).toBeNull();
    click(openButton('link-open'));
    await act(async () => {});
    expect(gone(), 'went before the armed press').toEqual([]);
    expect(ask('http://localhost:9999')).toBe(false);
    await armed();
    click(openButton('link-open'));
    await act(async () => {});
    expect(gone()).toEqual([{ v: 1, t: 'go', path: '/' }]);
    expect(ws.snapshot.tabs).toHaveLength(tabs);
    expect(opened).not.toHaveBeenCalled();
    expect(closed()).toEqual([1]);
  });

  it("the user's own press on a link takes the question's place, and is not asked over", async () => {
    const { shell, ask, closed } = await setup();
    ask();
    act(() => el(shell).focus());
    act(() => shell.host?.onLink?.({ v: 1, t: 'link', port: 8080, path: '/mine' }));
    expect(question()).toBeNull();
    expect(closed()).toEqual([1]);
    expect(ask('https://evil.test/')).toBe(false);
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:8080/mine');
  });

  describe('for a sign-in that returns to the machine', () => {
    const BACK = 'http://localhost:54545/callback';
    const SIGN_IN = `https://id.example/authorize?redirect_uri=${encodeURIComponent(BACK)}`;
    const form = () => screen.queryByTestId('open-return');
    const field = () => screen.getByLabelText<HTMLInputElement>('Paste the address the sign-in ended on');
    const paste = (value: string) => fireEvent.change(field(), { target: { value } });
    const finish = () => screen.getByRole('button', { name: 'Finish' });
    const submit = () => {
      const f = form();
      if (f !== null) fireEvent.submit(f);
    };
    const signIn = async (address = SIGN_IN) => {
      const s = await setup();
      s.ask(address);
      await armed();
      click(openButton());
      const given = () =>
        vi
          .mocked(FrameHost.prototype.post)
          .mock.calls.flatMap(([m]) => (m.t === 'open_return' ? [[Number(m.id), m.url]] : []));
      const returned = (ok: boolean, n = 1) => act(() => s.shell.host?.onOpenReturned?.(ID(n), ok));
      return { ...s, given, returned };
    };

    it('opens the sign-in, then takes the address it ended on, and goes once the program has it', async () => {
      const { closed, given, returned } = await signIn();
      expect(opened.mock.calls).toEqual([[SIGN_IN, '_blank', 'noopener,noreferrer']]);
      expect(question()).toBeNull();
      expect(closed(), 'over before the program had it').toEqual([]);
      expect(form()?.textContent).toContain('From shell on alpha');
      paste(` ${BACK}?code=a `);
      submit();
      submit();
      expect(given(), 'not once').toEqual([[1, `${BACK}?code=a`]]);
      expect(finish().getAttribute('aria-disabled')).toBe('true');
      returned(true);
      expect(form()).toBeNull();
      expect(closed()).toEqual([1]);
    });

    it.each([
      ['https://id.example/authorize?site=bank.example&', 'id.example'],
      ['HTTPS://ID.Example:443/bank.example?', 'id.example'],
      ['https://id.example:8443/?', 'id.example:8443'],
      ['https://xn--bnk-6cd.example/?', 'xn--bnk-6cd.example'],
      [
        `https://bank.example.${'login.'.repeat(9)}id.example/?`,
        `bank.example.${'login.'.repeat(9)}id.example`,
      ],
    ])('names the site of the page it opened, %s, and nothing else of its address', async (page, site) => {
      await signIn(`${page}redirect_uri=${BACK}#bank.example`);
      expect(new URL(String(opened.mock.calls[0]?.[0])).host).toBe(site);
      paste('http://bank.example/');
      expect(screen.getByTestId('open-return-site').textContent).toBe(`Sign-in at ${site}`);
      expect(form()?.getAttribute('aria-label')).toBe(`Sign-in at ${site}: shell`);
    });

    it('sends no other address, and says where this sign-in ends', async () => {
      const { given } = await signIn();
      expect(screen.queryByRole('alert')).toBeNull();
      submit();
      for (const other of [
        'http://localhost:9999/callback?code=a',
        'http://localhost:54545/admin',
        'a code',
      ]) {
        paste(other);
        expect(finish().getAttribute('aria-disabled')).toBe('true');
        submit();
        expect(screen.getByRole('alert').textContent).toBe(`This sign-in ends on ${BACK}`);
      }
      expect(given()).toEqual([]);
    });

    it('says that the program did not take it; Cancel ends it', async () => {
      const { closed, given, returned } = await signIn();
      paste(`${BACK}?code=a`);
      submit();
      returned(false);
      expect(screen.getByRole('alert').textContent).toBe(
        'The program did not take it. Start the sign-in again.',
      );
      expect(closed()).toEqual([]);
      submit();
      expect(given()).toHaveLength(2);
      cancel();
      expect(form()).toBeNull();
      expect(closed()).toEqual([1]);
      returned(true);
      expect(closed()).toEqual([1]);
    });

    it('takes no word of another ask for its own', async () => {
      const { closed, returned } = await signIn();
      paste(`${BACK}?code=a`);
      submit();
      returned(false, 2);
      expect(screen.queryByRole('alert')).toBeNull();
      returned(true, 2);
      expect(form()).not.toBeNull();
      expect(closed()).toEqual([]);
    });

    it('waits for a connection on its way back, and lasts ten minutes from the question', async () => {
      const { shell, given } = await signIn();
      paste(`${BACK}?code=a`);
      act(() => fake(shell).set({ status: 'connecting' }));
      submit();
      expect(given()).toEqual([]);
      act(() => fake(shell).set({ status: 'open' }));
      expect(field().value).toBe(`${BACK}?code=a`);
      await later(OPEN_ASKS.lastsMs);
      expect(form()).toBeNull();
    });

    it('is kept by no browser', async () => {
      await signIn();
      expect(field().autocomplete).toBe('off');
      paste(`${BACK}?code=SECRET`);
      submit();
      expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href])).not.toContain(
        'SECRET',
      );
    });
  });
});
