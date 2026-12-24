// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells one run of the browser from the next. Only a cookie without an end goes when the browser closes,
// as the dashboard's own sign-in does where the person does not trust the browser. No server reads it.

import { randomB64 } from './keys';

const NAME = '__Host-lem-run';

export const thisRun = (): string | null =>
  document.cookie
    .split('; ')
    .find((c) => c.startsWith(`${NAME}=`))
    ?.slice(NAME.length + 1) ?? null;

export function noteRun(): string {
  const run = thisRun() ?? randomB64(16);
  document.cookie = `${NAME}=${run}; Path=/; Secure; SameSite=Strict`;
  return run;
}
