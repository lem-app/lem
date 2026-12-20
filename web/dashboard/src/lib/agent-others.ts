// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whether a terminal's Agent view marks the messages its page did not send: the one rule of the
// dashboard's panes and of the standalone tab, so that the two never disagree.

// What the control plane said of a terminal: a guest who may type has connected under a share of
// it (connected), none has (none), or it could not be learnt (unknown).
export type TypistFact = 'none' | 'connected' | 'unknown';

// A guest always marks them: the owner may have typed. The owner, once a guest who may type has
// connected, whatever became of that share, as what they typed stays in the conversation; and
// whenever that is not known, so that what may be another's is never left unmarked.
export function marksOthers(guest: boolean, fact: TypistFact): boolean {
  return guest || fact !== 'none';
}

// The fact as an answer gives it. An answer that does not say (a control plane from before it
// did) counts as not known where a live share may type, as such a share's guest may have typed.
export function typistFact(connected: boolean | undefined, liveTypist: boolean): TypistFact {
  if (connected === undefined) return liveTypist ? 'unknown' : 'none';
  return connected ? 'connected' : 'none';
}

// The strongest of several: any connection, else any not known.
export function anyFact(facts: readonly TypistFact[]): TypistFact {
  if (facts.includes('connected')) return 'connected';
  return facts.includes('unknown') ? 'unknown' : 'none';
}
