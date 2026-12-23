// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What New session sends. The folder goes to the machine as the new terminal's own, and the message
// to the session: neither is ever typed.

import { sanitizeText } from '@lem/runtime/lem-wire.js';
import type { AgentId } from '@/api/types';
import type { SessionsSnapshot } from '@/runtime/sessions';

const FOLDERS_MAX = 12;
// The wire's own limits: `path`, and agent_start's text.
const PATH_MAX_BYTES = 4096;
const MESSAGE_MAX_BYTES = 32_768;

const utf8 = new TextEncoder();

export function folderError(path: string): string | null {
  if (!path.startsWith('/')) return 'Write the whole path, from / on.';
  if (utf8.encode(path).length > PATH_MAX_BYTES) return 'This path is too long.';
  if (/[#;]/.test(path) || sanitizeText(path, PATH_MAX_BYTES) !== path)
    return 'A path with #, ; or a hidden character cannot be used here.';
  return null;
}

// Those a machine may have, for as long as it has not said which.
export const AGENTS: readonly AgentId[] = ['claude-code', 'opencode'];

// The agents set up on a machine, null until it has said which. It says so over a running terminal.
export function agentsOn(
  view: SessionsSnapshot | null,
  machineId: string | undefined,
): readonly AgentId[] | null {
  return view?.machines.find((m) => m.machine.machine_id === machineId)?.agents ?? null;
}

// The first of these that is there: the one chosen, the one last used, Claude Code.
export function agentOf(agents: readonly AgentId[], chosen: string | null, last: string | null): AgentId {
  const there = (id: string | null) => agents.find((a) => a === id);
  return there(chosen) ?? there(last) ?? there('claude-code') ?? agents[0] ?? 'claude-code';
}

// The folders of the sessions a machine lists, the latest first. They are listed to be shown: a long
// one as its end, which is no path, and one with a space maybe with fewer than it has.
export function seenFolders(view: SessionsSnapshot | null, machineId: string): string[] {
  const mine = (view?.sessions ?? []).filter((s) => s.machine.machine_id === machineId);
  const paths = [...mine].sort((a, b) => b.since - a.since).map((s) => s.folder.replace(/(?<=.)\/+$/, ''));
  return [...new Set(paths)].filter((p) => folderError(p) === null && !p.includes(' ')).slice(0, FOLDERS_MAX);
}

// As the engine would take it: without the control characters it takes out.
export function firstMessage(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\t\n])[\p{Cc}\p{Cs}]/gu, '')
    .trim();
}

export function messageTooLong(text: string): string | null {
  return utf8.encode(text).length > MESSAGE_MAX_BYTES ? 'This message is too long to start with.' : null;
}
