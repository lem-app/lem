// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { ProblemError } from '@/api/client';
import { describe, expect, it, vi } from 'vitest';
import type { ShareItem, SharingLimit } from '@/api/types';
import { SHR, TOKEN, share as base, shareN } from '@/test-sharing';
import {
  accountAge,
  captureInvitation,
  DEFAULT_LIFETIME,
  durationText,
  endText,
  forgetInvitation,
  forgetOnSignOut,
  granteeName,
  heldGuestText,
  heldOwnerText,
  invitationLink,
  invitationToken,
  inviteeRoleLine,
  isAppShare,
  isHeld,
  lifetimes,
  limitKind,
  limitText,
  mailtoHref,
  markPendingOpen,
  plain,
  readResume,
  resourceName,
  resumePath,
  roleFits,
  roleLine,
  saveDraft,
  stateText,
  takeDraft,
  takePendingOpen,
  toastName,
  timeLeft,
} from './sharing';

const share = (over: Partial<ShareItem> = {}) => base({ owner_name: 'Alice', ...over });
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX';

describe('plain: text from another person', () => {
  it('[secure] removes bidi overrides, control and zero-width characters', () => {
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
  it('words for every state', () => {
    expect(stateText(share({ state: 'accepted' }), 'owner')).toBe('Waiting for you to give access');
    expect(stateText(share({ state: 'accepted' }), 'grantee')).toMatch(
      /^Waiting for Alice to give you access · until /,
    );
    expect(stateText(share({ state: 'invited' }), 'grantee')).toBe('Invited');
    expect(stateText(share({ state: 'revoked' }), 'grantee')).toBe('Alice stopped sharing');
    expect(stateText(share({ state: 'left' }), 'owner')).toBe('They left');
    expect(stateText(share({ state: 'ended', end_reason: 'resource_gone' }), 'owner')).toBe('Ended');
    expect(endText(share({ state: 'ended', end_reason: 'lost_on_machine' }), 'owner')).toMatch(/Share again/);
    expect(endText(share({ state: 'active' }), 'owner')).toBeNull();
  });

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

  it('open invitations, people on a terminal, then the day (inferred when the refusal does not say)', () => {
    expect(limitText('create', many(20, { state: 'invited' }))).toBe(
      'You have 20 open invitations, the most at once. Cancel one, or wait for one to be accepted.',
    );
    const where = { machineId: 'm_1', resourceId: share().resource };
    expect(limitText('create', many(10, { state: 'active' }), where)).toMatch(
      /^10 people have this terminal/,
    );
    expect(limitText('create', [], where)).toMatch(/today/);
    expect(limitText('confirm', many(25, { state: 'active' }))).toBe(
      "You're sharing 25 terminals with people, the most at once. Stop one, then give access here.",
    );
  });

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
  it('puts the token in the fragment only', () => {
    const link = invitationLink('https://app.lem.test', TOKEN);
    expect(link).toBe(`https://app.lem.test/i#${TOKEN}`);
    expect(new URL(link).search).toBe('');
    expect(() => invitationLink('https://app.lem.test', 'short')).toThrow();
  });

  it('[secure] the page takes the token into this tab and drops it from the address bar', () => {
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
    // Elsewhere nothing is touched.
    replaceState.mockClear();
    captureInvitation({ pathname: '/settings', hash: `#${TOKEN}`, search: '' }, { replaceState }, storage);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('[secure] says whether this load brought a token; a link with a bad one drops the one kept', () => {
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
  it('[secure] a plain address becomes an encoded mailto:, anything else no link', () => {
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
    };
    saveDraft(s, d);
    expect(takeDraft(s)).toEqual(d);
    saveDraft(s, { ...d, role: 'terminal.viewer' });
    expect(takeDraft(s)).toBeNull();
    saveDraft(s, { ...d, resourceId: 'trm_x' });
    expect(takeDraft(s)).toBeNull();
  });
});

describe('apps (ADR-0013)', () => {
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

  it('an unnamed app is "App"', () => {
    expect(resourceName(app({ resource_label: undefined }))).toBe('App');
    expect(resourceName(share({ resource_label: undefined }))).toBe('Terminal');
  });

  it('held: only an active share; what each side reads', () => {
    const held = app({ state: 'active', held: 'listener_changed', upstream: { port: 3000, family: 'v4' } });
    expect(isHeld(held)).toBe(true);
    expect(isHeld({ ...held, state: 'revoked' })).toBe(false);
    expect(isHeld(app({ state: 'active' }))).toBe(false);
    // "Changed", never "another program": a restart with other flags holds it too.
    expect(heldOwnerText(held)).toBe('Paused for guests: the program on port 3000 changed.');
    expect(heldOwnerText({ ...held, upstream: undefined })).toBe(
      'Paused for guests: the program serving this app changed.',
    );
    // The owner's item has no port: the inventory's, given.
    expect(heldOwnerText({ ...held, upstream: undefined }, 8080)).toBe(
      'Paused for guests: the program on port 8080 changed.',
    );
    expect(heldGuestText(held)).toBe('The app changed. Waiting for Alice to continue sharing.');
  });

  it('why it ended: deleted, or lost on its machine (reset, or an engine too old)', () => {
    const gone = app({ state: 'ended', end_reason: 'resource_gone' });
    const lost = app({ state: 'ended', end_reason: 'lost_on_machine' });
    expect(endText(gone, 'owner')).toBe('The app was deleted.');
    expect(endText(gone, 'grantee')).toBe('The app no longer exists.');
    expect(endText(lost, 'owner')).toBe(
      'The machine no longer had it (reset, or its Lem Engine is too old to share apps). Share again.',
    );
    expect(endText(lost, 'grantee')).toBe('Its machine was reset, or needs a newer Lem Engine.');
  });

  it('limits name the app; the active limit counts terminals and apps together', () => {
    const where = { machineId: 'm_1', resourceId: APP };
    const said = (limit: SharingLimit) =>
      new ProblemError({ type: 'about:blank', title: 'Limit', status: 429, code: 'limit_reached', limit });
    expect(limitText('create', [], where, said('people_per_resource'))).toBe(
      'This app has as many people as it can. Stop sharing with one to add someone else.',
    );
    expect(limitText('confirm', [], where, said('guest_connections'))).toBe(
      'This app has as many people connected as its owner allows. Try again later.',
    );
    expect(limitText('confirm', [], where, said('shares'))).toBe(
      "You're sharing as many terminals and apps as you can at once. Stop one, then give access here.",
    );
  });
});

describe('security review: what a tab keeps', () => {
  it('[secure] L1: every sign-out forgets the share draft and open markers; the invitation only by the deliberate switch', () => {
    const kept = () => {
      sessionStorage.clear();
      sessionStorage.setItem('lem-share-draft', '{}');
      sessionStorage.setItem('lem-invitation', TOKEN);
      sessionStorage.setItem(`lem-pending-open:${SHR}`, '1');
      sessionStorage.setItem('other', 'x');
    };
    kept();
    forgetOnSignOut(sessionStorage, false);
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
    expect(sessionStorage.getItem('lem-invitation')).toBeNull();
    expect(sessionStorage.getItem(`lem-pending-open:${SHR}`)).toBeNull();
    expect(sessionStorage.getItem('other')).toBe('x');
    kept();
    forgetOnSignOut(sessionStorage, true);
    expect(sessionStorage.getItem('lem-share-draft')).toBeNull();
    expect(sessionStorage.getItem('lem-invitation')).toBe(TOKEN);
    sessionStorage.clear();
  });

  it('[secure] P1: an open marker is for one share, and used once', () => {
    sessionStorage.clear();
    markPendingOpen(sessionStorage, SHR);
    expect(takePendingOpen(sessionStorage, SHR)).toBe(true);
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
  });

  it('[secure] reading ?open= clears every marker, the matching one or not', () => {
    sessionStorage.clear();
    markPendingOpen(sessionStorage, SHR);
    markPendingOpen(sessionStorage, shareN(2).id);
    expect(takePendingOpen(sessionStorage, shareN(3).id)).toBe(false);
    // An abandoned sign-in's marker is gone too: it cannot open later.
    expect(takePendingOpen(sessionStorage, SHR)).toBe(false);
    expect(takePendingOpen(sessionStorage, shareN(2).id)).toBe(false);
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('lem-pending-open:'))).toEqual([]);
  });

  it('[secure] a marker older than 10 minutes, or not a time, opens nothing', () => {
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

  it('[secure] a name in a note cannot close its quotes', () => {
    expect(toastName('Bob" joined "your shell')).toBe('"Bob joined your shell"');
    expect(toastName('\u201CBob\u201D \u201E\u201F\uFF02x\u2033')).toBe('"Bob x"');
  });

  it('[secure] L3: a name in a note: quoted, plain, at most 48 characters', () => {
    expect(toastName('Bob')).toBe('"Bob"');
    expect(toastName(`${'a'.repeat(60)}`)).toBe(`"${'a'.repeat(47)}…"`);
    expect(toastName('Bob\u202Efdp.exe')).not.toContain('\u202E');
  });
});
