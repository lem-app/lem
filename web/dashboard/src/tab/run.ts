// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells one run of the browser from the next. Only a cookie without an end goes when the browser closes,
// as the dashboard's own sign-in does where the person does not trust the browser. No server reads it: a
// request carries its value. With the tab's key that value opens the tab, so what is stored is its hash.

import { codeHash, randomB64 } from './keys';

const NAME = '__Host-lem-run';

const inCookie = (): string | null =>
  document.cookie
    .split('; ')
    .find((c) => c.startsWith(`${NAME}=`))
    ?.slice(NAME.length + 1) ?? null;

export class BrowserRun {
  // A page goes on where cookies are cleared or blocked under it.
  private kept: string | null = null;

  // The cookie first: another window may have noted a new one since, and opened this tab again with it.
  private get(): string | null {
    this.kept = inCookie() ?? this.kept;
    return this.kept;
  }

  // Under the exclusive lock, or two windows opening at once each note their own.
  note(): string {
    const run = this.get() ?? randomB64(16);
    document.cookie = `${NAME}=${run}; Path=/; Secure; SameSite=Strict`;
    this.kept = inCookie() ?? run;
    return this.kept;
  }

  with<T extends object>(body: T): T & { run?: string } {
    const run = this.get();
    return run === null ? body : { ...body, run };
  }

  async hash(): Promise<string | null> {
    const run = this.get();
    return run === null ? null : codeHash(run);
  }
}
