// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What became of the lock since the person last looked at it in this browser. It goes by the history this
// browser checked and a note of its own, so the control plane can neither make up news nor mark it seen.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Chain } from './chain';
import { passkeysAt } from './changes';
import type { LockView } from './keeper';
import { mustWrite, read, write } from './local';
import type { Phase } from './phase';
import { keepsAll } from './state';
import type { Passkey } from './statements';

export interface Note {
  lock: string;
  // The newest state the person has seen here.
  head: string;
  at: number;
  // Heads that this browser signed for itself. A pass in a Change is no sign of that: whoever signs one
  // chooses the browser key it names.
  own: readonly string[];
  // What has yet to be said of the lock as it was when it was first noted.
  say: 'count' | 'again' | null;
  // Each machine having taken the lock off, which no Change tells, was seen.
  freed: boolean;
}

export interface News {
  what: 'off' | 'again' | 'added' | 'removed' | 'changed' | 'count';
  // Those added since, also one that is gone again.
  added: readonly Passkey[];
  removed: readonly Passkey[];
  // How many the lock has.
  passkeys: number;
  // When the one that was added says it was, unless that cannot be so.
  addedAt: number | null;
  lock: string;
  upTo: string;
  freed: boolean;
}

const MAX_OWN = 32;
const AHEAD_S = 5 * 60;

const KEY = 'lem.lock-seen.v1:';

export function readNote(account: string): string | null {
  return read(KEY + account, null, (text) => text);
}

export function writeNote(account: string, text: string): boolean {
  return write(KEY + account, text);
}

export const forgetNote = (account: string): void => mustWrite(KEY + account, null);

export function watchNote(account: string, fn: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const heard = (e: StorageEvent) => {
    if (e.key === null || e.key === KEY + account) fn();
  };
  window.addEventListener('storage', heard);
  return () => window.removeEventListener('storage', heard);
}

export function parseNote(text: string | null): Note | null {
  if (text === null) return null;
  try {
    const n = JSON.parse(text) as Partial<Note> | null;
    if (typeof n?.lock !== 'string' || typeof n.head !== 'string' || typeof n.at !== 'number') return null;
    return {
      lock: n.lock,
      head: n.head,
      at: n.at,
      own: Array.isArray(n.own) ? n.own.filter((h) => typeof h === 'string') : [],
      say: n.say === 'count' || n.say === 'again' ? n.say : null,
      freed: n.freed === true,
    };
  } catch {
    return null;
  }
}

const headsOf = (c: Chain): string[] => c.heads.map(encodeBase64Url);
const lockOf = (c: Chain): string => encodeBase64Url(c.state.lockId);
const without = (all: readonly Passkey[], set: readonly Passkey[]) =>
  all.filter((p) => !keepsAll({ passkeys: [p] }, set));

// Step by step: between the two ends one may have come and gone. A history that lacks what was seen is not
// the one the person saw, and all of it is news.
function since(chain: Chain, note: Note): Pick<News, 'added' | 'removed'> & { off: boolean } {
  const heads = headsOf(chain);
  const added: Passkey[] = [];
  const removed: Passkey[] = [];
  let was = passkeysAt(chain, Math.max(heads.indexOf(note.head), 0));
  for (let i = Math.max(heads.indexOf(note.head), 0) + 1; i < heads.length; i++) {
    const is = passkeysAt(chain, i);
    if (!note.own.includes(heads[i] ?? '')) {
      added.push(...without(is, was));
      removed.push(...without(was, is));
    }
    was = is;
  }
  const last = heads.at(-1) ?? '';
  return { added, removed, off: !chain.state.locked && last !== note.head && !note.own.includes(last) };
}

export function newsOf(chain: Chain, note: Note, freed: boolean, now: number): News | null {
  if (note.lock !== lockOf(chain)) return null;
  const { added, removed, off } = since(chain, note);
  const [only] = added;
  const dated = only !== undefined && only.addedAt >= note.at && only.addedAt <= now + AHEAD_S;
  const inForce = chain.state.locked && !freed;
  const what = (): News['what'] | null => {
    if (off || (freed && !note.freed)) return 'off';
    if (inForce && note.say === 'again') return 'again';
    if (added.length > 0) return removed.length > 0 || goneAgain(chain, added) ? 'changed' : 'added';
    if (removed.length > 0) return 'removed';
    return inForce && chain.state.passkeys.length > 1 ? note.say : null;
  };
  const is = what();
  if (is === null) return null;
  return {
    what: is,
    added,
    removed,
    passkeys: chain.state.passkeys.length,
    addedAt: dated ? only.addedAt : null,
    lock: note.lock,
    upTo: headsOf(chain).at(-1) ?? '',
    freed,
  };
}

const goneAgain = (chain: Chain, added: readonly Passkey[]) =>
  without(added, chain.state.passkeys).length > 0;

// The note as it stands without a press: a lock met for the first time, and what is no news.
export function noted(note: Note | null, chain: Chain, freed: boolean, now: number): Note {
  const lock = lockOf(chain);
  const heads = headsOf(chain);
  const [first = ''] = heads;
  const head = heads.at(-1) ?? '';
  const inForce = chain.state.locked && !freed;
  const fresh = { lock, at: now, own: note?.own ?? [], freed };
  if (note === null)
    return { ...fresh, head, say: inForce && chain.state.passkeys.length > 1 ? 'count' : null };
  if (note.lock !== lock)
    return note.own.includes(first)
      ? { ...fresh, head: first, say: null }
      : { ...fresh, head, say: inForce ? 'again' : null };
  const next = note.freed && !freed ? { ...note, freed } : note;
  if (next.head === head || !heads.includes(next.head)) return next;
  const { added, removed, off } = since(chain, next);
  if (off || added.length > 0 || removed.length > 0) return next;
  return { ...next, head, at: now, own: next.own.filter((h) => !heads.includes(h)) };
}

export const withOwn = (note: Note, head: string): Note => ({
  ...note,
  own: [...note.own, head].slice(-MAX_OWN),
});

// The note after a press on this news: what came since it was drawn is still to be said.
export function saw(note: Note, chain: Chain, news: News, now: number): Note {
  if (note.lock !== news.lock) return note;
  if (news.what === 'again') return { ...note, say: null };
  const heads = headsOf(chain);
  const say = news.what === 'count' ? null : note.say;
  const next = { ...note, say, freed: note.freed || news.freed };
  if (heads.indexOf(news.upTo) <= heads.indexOf(note.head)) return next;
  const after = heads.slice(heads.indexOf(news.upTo) + 1);
  return {
    ...next,
    head: news.upTo,
    at: now,
    own: note.own.filter((h) => after.includes(h) || !heads.includes(h)),
  };
}

// What it goes by of the page.
export interface Page {
  now(): number;
  chain(): Chain | null;
  phase(): Phase;
  view(): Pick<LockView, 'news' | 'passkeys'>;
  load(): Promise<void>;
  draw(): void;
}

export class NewsReader {
  // The note, and the text in the store it goes with: another text there is another tab's.
  private note: Note | null = null;
  private noteText: string | null = null;
  private marked: readonly string[] = [];
  reviewing: News | null = null;

  constructor(
    private readonly account: string,
    private readonly page: Page,
  ) {}

  take(text: string | null): void {
    if (this.note === null || text !== this.noteText) this.note = parseNote(text);
  }

  // Also where nothing could be made of the rest of the store.
  hasRead(text: string | null): void {
    this.noteText = text;
  }

  keepUp(chain: Chain): void {
    this.put(noted(this.note, chain, this.page.phase() === 'freed', this.page.now()));
  }

  // Another tab wrote the note since this one read it.
  get isBehind(): boolean {
    return readNote(this.account) !== this.noteText;
  }

  // A note that cannot be written holds in this page alone, and the news comes again in the next.
  private put(next: Note): void {
    if (next === this.note) return;
    this.note = next;
    const text = JSON.stringify(next);
    if (writeNote(this.account, text)) this.noteText = text;
  }

  // On what the tabs of this browser noted last. Within a turn.
  async renote(fn: (note: Note) => Note): Promise<void> {
    if (this.isBehind) await this.page.load();
    if (this.note !== null) this.put(fn(this.note));
  }

  get news(): News | null {
    const { note } = this;
    const chain = this.page.chain();
    if (chain === null || note === null) return null;
    return this.isBehind
      ? this.page.view().news
      : newsOf(chain, note, this.page.phase() === 'freed', this.page.now());
  }

  async saw(news: News, marked: boolean): Promise<void> {
    this.reviewing = null;
    if (marked) this.marked = [...this.marked, ...this.freshIn(this.page.view().passkeys)];
    const chain = this.page.chain();
    if (chain !== null) await this.renote((n) => saw(n, this.page.chain() ?? chain, news, this.page.now()));
    this.page.draw();
  }

  review(news: News): void {
    this.reviewing = news;
    this.page.draw();
  }

  // Of a lock that took another's place, all but the passkey that was used here.
  private freshIn(passkeys: LockView['passkeys']): string[] {
    const { news } = this;
    const fresh =
      news?.what === 'again' ? passkeys.filter((p) => p.state === 'in' && !p.usedHere) : (news?.added ?? []);
    return fresh.map((p) => encodeBase64Url(p.credentialId));
  }

  fresh(passkeys: LockView['passkeys']): string[] {
    return [...this.freshIn(passkeys), ...this.marked];
  }

  close(): void {
    this.note = this.reviewing = null;
  }
}
