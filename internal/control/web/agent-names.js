// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a coding agent is called, by the id its session gives. The id is the machine's own text: one
// that is not known is never shown.

const AGENTS = new Map([
    ['claude-code', { full: 'Claude Code', short: 'Claude' }],
    ['opencode', { full: 'OpenCode', short: 'OpenCode' }],
    ['pi', { full: 'Pi', short: 'Pi' }],
]);
export const UNKNOWN_AGENT = Object.freeze({ full: 'Agent', short: 'The agent' });

export const agentNames = (id) => AGENTS.get(id) ?? UNKNOWN_AGENT;
