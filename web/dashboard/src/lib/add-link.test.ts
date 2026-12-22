// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { addLink, captureAddLink, forgetAddLink } from './add-link';

const VALUE = 'Yh_HzmiSUJvsG4vDxYezviHx0BFezhWNS7096yLwWdY';

afterEach(() => {
  sessionStorage.clear();
});

describe('a machine’s link', () => {
  it('its secret moves from the fragment to this tab, and the address keeps only /add', () => {
    const replaceState = vi.fn();
    const store = new Map<string, string>();
    const kept = captureAddLink(
      { pathname: '/add', hash: `#k=${VALUE}` },
      { replaceState },
      {
        setItem: (k, v) => store.set(k, v),
      },
    );
    expect(kept).toBe(true);
    expect([...store.values()]).toEqual([VALUE]);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/add');
  });

  it('a fragment that is no secret is dropped from the address all the same, and kept nowhere', () => {
    const replaceState = vi.fn();
    const setItem = vi.fn();
    expect(captureAddLink({ pathname: '/add', hash: '#k=short' }, { replaceState }, { setItem })).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/add');
  });

  it('another page’s fragment is left alone', () => {
    const replaceState = vi.fn();
    const setItem = vi.fn();
    captureAddLink({ pathname: '/machines', hash: `#k=${VALUE}` }, { replaceState }, { setItem });
    expect(setItem).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('read back as rid and secret, until forgotten', () => {
    sessionStorage.setItem('lem.add', VALUE);
    const l = addLink(sessionStorage);
    expect(l?.rid).toHaveLength(16);
    expect(l?.secret).toHaveLength(16);
    forgetAddLink(sessionStorage);
    expect(addLink(sessionStorage)).toBeNull();
  });
});
