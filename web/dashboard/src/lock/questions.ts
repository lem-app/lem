// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// All that this browser asks of its machines at once: whom it asks, how good a word has to be, and what it makes
// of silence and of nobody to ask. What it asks stands where the answer is used. "Accident": nobody chose that
// answer, and a test titled "known accident" pins it.

import type { Of, Question, Which } from './machines';

type Ids = readonly string[];

/* Is there a lock. */

// It is over: one says that it was taken off there, and each that it is off.
export const OVER: Question = {
  of: 'known',
  by: 'last',
  silent: 'no',
  tooOld: 'no',
  nobody: false,
  list: 'not needed',
};

// The one kept here is over, and a machine has another. Neither silence nor another key undoes that.
export const REPLACED: Question = {
  of: 'known',
  by: 'last',
  silent: 'left out',
  tooOld: 'left out',
  nobody: false,
  list: 'not needed',
};

// No machine is under it any more. Accident A1: the known ones are asked too, though docs/protocol/lock.md
// speaks of the list alone.
export const NOWHERE: Question = {
  of: 'known or listed',
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: false,
  list: 'not empty',
};

// One is off, so a new lock may take this one's place. Whoever lost every passkey cannot wait for the silent.
export const MAY_RETIRE: Question = {
  of: 'heard',
  by: 'now',
  silent: 'left out',
  tooOld: 'left out',
  nobody: false,
  list: 'not needed',
};

export const IN_FORCE: Question = {
  of: 'heard',
  by: 'now',
  silent: 'left out',
  tooOld: 'left out',
  nobody: false,
  list: 'not needed',
};

/* A look goes by the answers that its own asking got, and not by the records. */

type Told = 'nothing' | 'its word' | "another key's";

// Whether that is enough to say that there is no lock. each: for a machine that is to be added. Accident A2: else
// another key's answer is one too. Accident A9: an answer counts to the end of the look, though the machine was
// called offline, fell silent or was forgotten since.
export const heardEnough = (told: readonly Told[], each: boolean): boolean =>
  each ? told.every((t) => t === 'its word') : told.length === 0 || told.some((t) => t !== 'nothing');

/* The names of the passkeys. */

// Whom the first name waits for. Accident A3: not for one that was never heard and is too old, though
// MAY_HAVE_NAMES counts it.
export const WAITS_FOR: Which = { of: 'listed, else known', by: 'last', silent: 'yes', tooOld: 'left out' };

export const MAY_HAVE_NAMES: Which = { of: 'listed', by: 'last', silent: 'yes', tooOld: 'yes' };

export const haveNoNames = (ids: Ids): Question => ({
  of: ids,
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: false,
  list: 'not needed',
});

// Which are under the lock as its first name is given.
export const underLock = (ids: Ids): Which => ({ of: ids, by: 'last', silent: 'no', tooOld: 'no' });

/* Is a passkey in nothing any more. */

// Of one that was made here and left. Accident A4: an empty list settles that, and not REMOVED.
export const MADE_AND_LEFT: Question = {
  of: 'known or listed',
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: true,
  list: 'read',
};

// The same of the machines in its note.
export const maybeGiven = (ids: Ids): Question => ({
  of: ids,
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: true,
  list: 'read',
});

export const REMOVED: Question = {
  of: 'known or listed',
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: false,
  list: 'not empty',
};

/* Whom to ask again. */

// Which can tell of Changes that this browser can take.
export const tellsNews = (ids: Ids): Which => ({ of: ids, by: 'last', silent: 'no', tooOld: 'no' });

// Which lack what this browser holds. While Lock is on, one that was never heard may. Accident A5: one that is
// joining lacks it too, and the caller leaves it out.
export const lacking = (of: Of, on: boolean): Which => ({
  of,
  by: 'held',
  silent: on ? 'yes' : 'no',
  tooOld: 'no',
});

/* What a screen shows. */

export const HAS_LOCK: Which = { of: 'known or answered', by: 'held', silent: 'no', tooOld: 'no' };

// Which may still take any passkey that was ever in, for want of a word on where they stand.
export const UNHEARD: Which = { of: 'known or listed', by: 'last', silent: 'yes', tooOld: 'no' };

/* A press. */

// One that is silent since still counts: the page says "since it opened".
export const CHECKED: Question = {
  of: 'heard',
  by: 'visit',
  silent: 'left out',
  tooOld: 'left out',
  nobody: false,
  list: 'not needed',
};

// One is still under the lock kept here, so no other is gone over to.
export const STILL_OURS: Question = {
  of: 'known',
  by: 'last',
  silent: 'left out',
  tooOld: 'left out',
  nobody: false,
  list: 'not needed',
};

// Which are at the state kept here.
export const upToDate = (ids: Ids): Question => ({
  of: ids,
  by: 'now',
  silent: 'no',
  tooOld: 'no',
  nobody: false,
  list: 'not needed',
});

// One reads statements with names, or nobody answers. Accident A7: also under another key, or silent since.
export const newEnough = (ids: Ids): Question => ({
  of: ids,
  by: 'anyone',
  silent: 'left out',
  tooOld: 'left out',
  nobody: true,
  list: 'not needed',
});

/* All of them, whatever they said. */

export const everyOne = (of: Of): Which => ({ of, by: 'held', silent: 'yes', tooOld: 'yes' });

export const ANSWERED_FOR: Which = { of: 'heard', by: 'anyone', silent: 'left out', tooOld: 'left out' };
