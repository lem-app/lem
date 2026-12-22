// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ProblemError } from '@/api/client';
import { describe, expect, it, vi } from 'vitest';
import type { ShareItem, SharingLimit } from '@/api/types';
import { SHR, TOKEN, share as base, shareN } from '@/test-sharing';
import {
  accountAge,
  atStart,
  captureInvitation,
  DEFAULT_LIFETIME,
  durationText,
  forgetInvitation,
  forgetOnSignOut,
  granteeName,
  guestMachine,
  invitationLink,
  invitationToken,
  inviteeRoleLine,
  isAppShare,
  lifetimes,
  limitKind,
  limitText,
  mailtoHref,
  markPendingOpen,
  plain,
  readResume,
  resumePath,
  roleFits,
  roleLine,
  saveDraft,
  takeDraft,
  takePendingOpen,
  toastName,
  timeLeft,
} from './sharing';
import { parseRoute } from './router';

const share = (over: Partial<ShareItem> = {}) => base({ owner_name: 'Alice', ...over });
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX';

describe('plain: text from another person', () => {
  it('removes bidi overrides, control and zero-width characters', () => {
    expect(plain('evil\u202Egnp.exe')).toBe('evilgnp.exe');
    expect(plain('a\u0000b\u0007c\u200Bd\u2066e\u2069')).toBe('abcde');
    expect(plain('line\u2028two\u2029')).toBe('linetwo');
    expect(plain('\n\tBob\r\n')).toBe('Bob');
  });

  it('keeps right-to-left letters and markup as characters', () => {
    expect(plain('עברית')).toBe('עברית');
    expect(plain('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
  });

  it('caps the length', () => {
    expect(plain('x'.repeat(1000)).length).toBe(257);
  });
});

describe("a machine whose own name a guest is not given: its owner's", () => {
  it.each([
    ['Ana', "Ana's machine"],
    ['James', "James's machine"],
    ['נועם כהן', "נועם כהן's machine"],
    ['\u202eAna\u200b ', "Ana's machine"],
    ['Unnamed account', "the owner's machine"],
    ['', "the owner's machine"],
    ['\u200b', "the owner's machine"],
    [undefined, "the owner's machine"],
  ])('%j: %s', (owner, words) => {
    expect(guestMachine(undefined, owner)).toBe(words);
    expect(guestMachine('', owner)).toBe(words);
    expect(guestMachine('nas', owner)).toBe('nas');
  });

  it('starts a sentence with a capital, and leaves a name as it is', () => {
    expect(atStart(guestMachine(undefined, ''))).toBe("The owner's machine");
    expect(atStart(guestMachine(undefined, 'ana'))).toBe("ana's machine");
    expect(atStart('nas')).toBe('nas');
  });
});

describe('times and roles', () => {
  it('durations and expiries per role', () => {
    expect(durationText(3600)).toBe('1 hour');
    expect(durationText(8 * 3600)).toBe('8 hours');
    expect(durationText(86400)).toBe('24 hours');
    expect(durationText(7 * 86400)).toBe('7 days');
    expect(lifetimes('terminal.typist').at(-1)).toBe(30 * 86400);
    expect(lifetimes('terminal.viewer').at(-1)).toBe(90 * 86400);
  });

  it('time left and account age', () => {
    const now = 1_000_000_000_000;
    expect(timeLeft(now - 1, now)).toBe('ending now');
    expect(timeLeft(now + 30 * 60_000, now)).toBe('under an hour left');
    expect(timeLeft(now + 20 * 3600_000, now)).toBe('20 hours left');
    expect(timeLeft(now + 6.5 * 86400_000, now)).toBe('6 days left');
    expect(accountAge(now - 3 * 86400_000, now)).toBe('joined Lem 3 days ago');
    expect(accountAge(now - 1000, now)).toBe('joined Lem today');
    expect(accountAge(now - 400 * 86400_000, now)).toMatch(/^on Lem since /);
  });
});

describe('states, each side', () => {
  it('who: the account, the bound address, else the link; an ended share without a person', () => {
    expect(granteeName(share({ grantee_name: 'Bob', email: 'b@example.com' }))).toBe('Bob');
    expect(granteeName(share({ email: 'b@example.com' }))).toBe('b@example.com');
    expect(granteeName(share())).toBe('Link invitation');
    expect(granteeName(share({ state: 'ended', end_reason: 'resource_gone' }))).toBe('Unused link');
    // 30 days after the end, only the account's ID is left.
    expect(granteeName(share({ state: 'revoked', grantee_id: 'u_2' }))).toBe('A former participant');
    expect(granteeName(share({ state: 'revoked', email: 'b@example.com' }))).toBe('b@example.com');
    expect(granteeName(share({ grantee_name: '\u202E' }))).toBe('Unnamed account');
  });
});

describe('limits: which one, from the lists', () => {
  const many = (n: number, over: Partial<ShareItem>) => Array.from({ length: n }, (_, i) => shareN(i, over));

  it("the refusal's limit, as the API names it, wins over the lists", () => {
    const said = (limit: SharingLimit) =>
      new ProblemError({ type: 'about:blank', title: 'Limit', status: 429, code: 'limit_reached', limit });
    const where = { machineId: 'm_1', resourceId: share().resource };
    expect(limitKind('create', said('invitations_per_day'), many(20, { state: 'invited' }), where)).toBe(
      'per_day',
    );
    expect(limitKind('create', said('invitations_pending'), [], where)).toBe('pending');
    expect(limitKind('create', said('people_per_resource'), [], where)).toBe('per_terminal');
    expect(limitKind('confirm', said('shares'), [])).toBe('active');
    expect(limitKind('confirm', said('guest_connections'), [])).toBe('connections');
    expect(limitText('create', [], where, said('invitations_pending'))).toMatch(/as many open invitations/);
    // None said: the lists tell.
    const none = new ProblemError({
      type: 'about:blank',
      title: 'Limit',
      status: 429,
      code: 'limit_reached',
    });
    expect(limitKind('create', none, many(20, { state: 'invited' }), where)).toBe('pending');
  });
});

describe('the invitation link', () => {
  it('puts the token in the fragment only, the share ID in the path for the preview', () => {
    const id = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
    const link = invitationLink('https://app.lem.test', TOKEN, id);
    expect(link).toBe(`https://app.lem.test/i/${id}#${TOKEN}`);
    expect(new URL(link).search).toBe('');
    expect(new URL(link).pathname).not.toContain(TOKEN);
    expect(() => invitationLink('https://app.lem.test', 'short', id)).toThrow();
    expect(() => invitationLink('https://app.lem.test', TOKEN, '../x')).toThrow();
  });

  it('the page takes the token from a link with the share ID, and drops both from the address bar', () => {
    const store = new Map<string, string>();
    const storage = {
      setItem: (k: string, v: string) => void store.set(k, v),
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => void store.delete(k),
    };
    const replaceState = vi.fn();
    expect(
      captureInvitation(
        { pathname: '/i/shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW', hash: `#${TOKEN}`, search: '' },
        { replaceState },
        storage,
      ),
    ).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/i');
    expect(invitationToken(storage)).toBe(TOKEN);
    expect(parseRoute('/i/shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW')).toEqual({ name: 'invitation' });
    expect(parseRoute('/i/a/b')).toEqual({ name: 'not-found' });
  });

  it('the page takes the token into this tab and drops it from the address bar', () => {
    const store = new Map<string, string>();
    const storage = {
      setItem: (k: string, v: string) => void store.set(k, v),
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => void store.delete(k),
    };
    const replaceState = vi.fn();
    captureInvitation({ pathname: '/i', hash: `#${TOKEN}`, search: '' }, { replaceState }, storage);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/i');
    expect(invitationToken(storage)).toBe(TOKEN);
    forgetInvitation(storage);
    expect(invitationToken(storage)).toBeNull();
    // A fragment that is no token is dropped too, and nothing is kept.
    captureInvitation({ pathname: '/i', hash: '#<script>', search: '' }, { replaceState }, storage);
    expect(invitationToken(storage)).toBeNull();
    replaceState.mockClear();
    captureInvitation({ pathname: '/settings', hash: `#${TOKEN}`, search: '' }, { replaceState }, storage);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('says whether this load brought a token; a link with a bad one drops the one kept', () => {
    const store = new Map<string, string>();
    const storage = {
      setItem: (k: string, v: string) => void store.set(k, v),
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => void store.delete(k),
    };
    const replaceState = vi.fn();
    expect(
      captureInvitation({ pathname: '/i', hash: `#${TOKEN}`, search: '' }, { replaceState }, storage),
    ).toBe(true);
    // Bare: nothing brought this load (the kept one is App's to judge).
    expect(captureInvitation({ pathname: '/i', hash: '', search: '' }, { replaceState }, storage)).toBe(
      false,
    );
    expect(invitationToken(storage)).toBe(TOKEN);
    // A mistyped link: the earlier invitation is not shown in its place.
    expect(captureInvitation({ pathname: '/i', hash: '#nope', search: '' }, { replaceState }, storage)).toBe(
      false,
    );
    expect(invitationToken(storage)).toBeNull();
    expect(store.has('lem-invitation')).toBe(false);
    expect(
      captureInvitation({ pathname: '/', hash: `#${TOKEN}`, search: '' }, { replaceState }, storage),
    ).toBe(false);
  });
});

describe('the abuse contact', () => {
  it('a plain address becomes an encoded mailto:, anything else no link', () => {
    expect(mailtoHref('abuse@lem.example')).toBe('mailto:abuse%40lem.example');
    expect(mailtoHref('javascript:alert(1)')).toBeNull();
    expect(mailtoHref('a@b.c?bcc=x@y.z')).toBeNull();
    expect(mailtoHref('a@b.c\nBcc: x@y.z')).toBeNull();
    expect(mailtoHref('"x"@b.c')).toBeNull();
  });
});

describe('across a sign-in', () => {
  it('the form waits in this tab, once, and only a valid one comes back', () => {
    const m = new Map<string, string>();
    const s = {
      setItem: (k: string, v: string) => void m.set(k, v),
      getItem: (k: string) => m.get(k) ?? null,
      removeItem: (k: string) => void m.delete(k),
    };
    const d = {
      machineId: 'm_1',
      resourceId: 'trm_x',
      email: 'b@example.com',
      role: 'terminal.typist' as const,
      lifetime: 86400,
      name: 'build',
    };
    saveDraft(s, d);
    expect(takeDraft(s)).toEqual(d);
    expect(takeDraft(s)).toBeNull();
    saveDraft(s, { ...d, lifetime: 90 * 86400 }); // longer than Can type allows
    expect(takeDraft(s)).toBeNull();
  });

  it('the return path names what to pick up; nothing else is read from it', () => {
    expect(resumePath('/workspace', { share: 'resume' })).toBe('/workspace?share=resume');
    expect(resumePath('/', { confirm: SHR })).toBe(`/?confirm=${SHR}`);
    expect(readResume(`?confirm=${SHR}`)).toEqual({ confirm: SHR });
    expect(readResume('?confirm=shr_<x>')).toBeNull();
    expect(readResume('?share=resume')).toEqual({ share: 'resume' });
    expect(readResume('')).toBeNull();
    expect(resumePath('/apps', { repin: SHR })).toBe(`/apps?repin=${SHR}`);
    expect(readResume(`?repin=${SHR}`)).toEqual({ repin: SHR });
    expect(readResume('?repin=shr_<x>')).toBeNull();
  });

  it("an app's draft: Can use only, up to 90 days; a terminal role on an app, or Can use on a terminal, is dropped", () => {
    const m = new Map<string, string>();
    const s = {
      setItem: (k: string, v: string) => void m.set(k, v),
      getItem: (k: string) => m.get(k) ?? null,
      removeItem: (k: string) => void m.delete(k),
    };
    const d = {
      machineId: 'm_1',
      resourceId: APP,
      email: '',
      role: 'app.user' as const,
      lifetime: 90 * 86400,
      name: 'grafana',
    };
    saveDraft(s, d);
    expect(takeDraft(s)).toEqual(d);
    saveDraft(s, { ...d, role: 'terminal.viewer' });
    expect(takeDraft(s)).toBeNull();
    saveDraft(s, { ...d, resourceId: 'trm_x' });
    expect(takeDraft(s)).toBeNull();
  });
});

describe('apps', () => {
  const app = (over: Partial<ShareItem> = {}) =>
    share({ resource: APP, resource_label: 'grafana', role: 'app.user', ...over });

  it('Can use: what it gives, both sides; 7 days by default, at most 90', () => {
    expect(roleLine('app.user', 'nas')).toBe('Can use this app as you can from nas.');
    expect(inviteeRoleLine('app.user', 'Alice', 'nas')).toBe(
      'You use this app as Alice can. Alice and the app can see what you do in it. It runs in your browser like any website; Lem never asks you to sign in inside it.',
    );
    expect(DEFAULT_LIFETIME['app.user']).toBe(7 * 86400);
    expect(lifetimes('app.user').at(-1)).toBe(90 * 86400);
    expect(roleFits(APP, 'app.user')).toBe(true);
    expect(roleFits(APP, 'terminal.viewer')).toBe(false);
    expect(roleFits('trm_x', 'app.user')).toBe(false);
    expect(isAppShare(app())).toBe(true);
    expect(isAppShare(share())).toBe(false);
  });
});

describe('what a tab keeps', () => {
  it('every sign-out forgets the share draft and open markers; the invitation only by the deliberate switch', () => {
    const kept = () => {
      sessionStorage.clear();
      sessionStorage.setItem('lem-share-draft', '{}');
      sessionStorage.setItem('lem-invitation', TOKEN);
      sessionStorage.setItem(`lem-pending-open:${SHR}`, '1');
      sessionStorage.setItem('lem.add', 'k');
      sessionStorage.setItem('other', 'x');
    };
    kept();
    forgetOnSignOut(sessionStorage, false);
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
    expect(sessionStorage.getItem('lem-invitation')).toBeNull();
    // A machine's link secret is not left for whoever signs in next in this tab.
    expect(sessionStorage.getItem('lem.add')).toBeNull();
    expect(sessionStorage.getItem(`lem-pending-open:${SHR}`)).toBeNull();
    expect(sessionStorage.getItem('other')).toBe('x');
    kept();
    forgetOnSignOut(sessionStorage, true);
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
    expect(sessionStorage.getItem('lem-invitation')).toBe(TOKEN);
    expect(sessionStorage.getItem('lem.add')).toBeNull();
    kept();
    // The link this load brought, on its page, waits for the sign-in.
    forgetOnSignOut(sessionStorage, false, true);
    expect(sessionStorage.getItem('lem.add')).toBe('k');
    sessionStorage.clear();
  });

  it('an open marker is for one share, and used once', () => {
    sessionStorage.clear();
    markPendingOpen(sessionStorage, SHR);
    expect(takePendingOpen(sessionStorage, SHR)).toBe(true);
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
  });

  it('reading ?open= clears every marker, the matching one or not', () => {
    sessionStorage.clear();
    markPendingOpen(sessionStorage, SHR);
    markPendingOpen(sessionStorage, shareN(2).id);
    expect(takePendingOpen(sessionStorage, shareN(3).id)).toBe(false);
    // An abandoned sign-in's marker is gone too: it cannot open later.
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
    expect(takePendingOpen(sessionStorage, shareN(2).id)).toBe(false);
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('lem-pending-open:'))).toEqual([]);
  });

  it('a marker older than 10 minutes, or not a time, opens nothing', () => {
    sessionStorage.clear();
    const t0 = 1_000_000_000_000;
    markPendingOpen(sessionStorage, SHR, t0);
    expect(sessionStorage.getItem(`lem-pending-open:${SHR}`)).toBe(String(t0));
    expect(takePendingOpen(sessionStorage, SHR, t0 + 10 * 60_000 + 1)).toBe(false);
    markPendingOpen(sessionStorage, SHR, t0);
    expect(takePendingOpen(sessionStorage, SHR, t0 + 9 * 60_000)).toBe(true);
    sessionStorage.setItem(`lem-pending-open:${SHR}`, '1');
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
    sessionStorage.setItem(`lem-pending-open:${SHR}`, 'soon');
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
    // One from the future (a clock moved back, or written by hand): no.
    markPendingOpen(sessionStorage, SHR, t0 + 60_000);
    expect(takePendingOpen(sessionStorage, SHR, t0)).toBe(false);
  });

  it('a name in a note cannot close its quotes', () => {
    expect(toastName('Bob" joined "your shell')).toBe('"Bob joined your shell"');
    expect(toastName('\u201CBob\u201D \u201E\u201F\uFF02x\u2033')).toBe('"Bob x"');
  });

  it('a name in a note: quoted, plain, at most 48 characters', () => {
    expect(toastName('Bob')).toBe('"Bob"');
    expect(toastName(`${'a'.repeat(60)}`)).toBe(`"${'a'.repeat(47)}…"`);
    expect(toastName('Bob\u202Efdp.exe')).not.toContain('\u202E');
  });
});
