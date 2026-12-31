// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowUpIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useContext, useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { agentNames } from '@lem/runtime/agent-names.js';
import { Button } from '@lem/design-system/react/button';
import { Alert, FieldError, Input, Select, Textarea } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '@lem/design-system/react/dialog';
import { coarseNow } from '@lem/design-system/react/viewport';
import type { AgentId } from '@/api/types';
import { terminalCreate } from '@/api/operations';
import { useLem } from '@/app-context';
import { newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { TERMINAL_NAME, namesOn, nextName } from '@/lib/names';
import {
  AGENTS,
  agentOf,
  agentsOn,
  firstMessage,
  folderError,
  messageTooLong,
  seenFolders,
} from '@/lib/new-session';
import { useToast } from '@/lib/toasts';
import { pageStorage, readAgent, writeAgent } from '@/runtime/persist';
import { SessionsContext, startSession, useSessions } from '@/runtime/sessions';
import { FULL_NOTICE } from '@/runtime/workspace';
import { AllowanceNote } from './AllowanceNote';
import type { DialogProps } from './controller';
import { useCreateResource } from './create';
import { RunOnUnavailable, useRunOn } from './run-on';
import { useLive } from './use-live';

// No folder's own values: each starts with /.
const HOME = 'home';
const OTHER = 'other';

const PICK = 'h-8 w-auto min-w-0 border-transparent bg-transparent pl-2 pr-6 shadow-none hover:bg-muted';

// Safari ends a composition before the Enter that ended it, which then has the input method's code.
const composes = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

export function SessionDialog({ close }: DialogProps<'session'>) {
  const { workspace, session } = useLem();
  const create = useCreateResource();
  const runOn = useRunOn(undefined);
  const inv = useInventory();
  const view = useSessions();
  const source = useContext(SessionsContext);
  const toast = useToast();
  const live = useLive();
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [last] = useState(() => readAgent(pageStorage(), session.user.id));
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The Agent view was switched off.
  useEffect(() => {
    if (view === null) close();
  }, [view, close]);

  const machine = runOn.machine;
  const seen = machine === undefined ? [] : seenFolders(view, machine.machine_id);
  // One chosen stays, though the session it came from has ended.
  const folders = chosen?.startsWith('/') && !seen.includes(chosen) ? [chosen, ...seen] : seen;
  const folder = chosen ?? seen[0] ?? HOME;
  const cwd = folder === HOME ? undefined : folder === OTHER ? other : folder;
  const said = agentsOn(view, machine?.machine_id);
  const agents = said ?? AGENTS;
  const agent = agentOf(agents, picked, last);
  const needs = machine === undefined ? null : newerEngineNeeded('sessions', machine.engine_version);
  const message = firstMessage(text);
  const wrong =
    needs !== null && machine !== undefined
      ? `${machine.alias} needs Lem Engine ${needs} or newer.`
      : (messageTooLong(message) ?? (folder === OTHER && other !== '' ? folderError(other) : null));
  const ready = machine !== undefined && !busy && wrong === null && cwd !== '';

  const start = async (how: 'start' | 'resume') => {
    if (!ready) return;
    if (workspace.full()) {
      setError(FULL_NOTICE);
      return;
    }
    // Kept as sent: the default would move on as sessions come and go.
    setChosen(folder);
    setBusy(true);
    setError(null);
    const label = nextName(TERMINAL_NAME, namesOn(inv, machine.machine_id, 'terminal'));
    const out = await create(machine.machine_id, terminalCreate(machine.machine_id, label, 80, 24, cwd));
    if (!live.current) return;
    setBusy(false);
    if (out.kind !== 'created') {
      // Of what was asked for, only the folder is the user's own words.
      if (out.kind === 'error' && out.code === 'invalid_argument')
        setError(`This folder can't be used. It has to be one of your own on ${machine.alias}.`);
      else setError(out.kind === 'error' ? out.message : 'Failed.');
      return;
    }
    if (picked === agent) writeAgent(pageStorage(), session.user.id, agent);
    close();
    const which =
      said !== null || picked !== null || source === null
        ? agent
        : { source, of: (there: readonly AgentId[] | null) => agentOf(there ?? AGENTS, null, last) };
    startSession(workspace, machine, out.item, which, how, how === 'start' ? message : '').catch(() => {
      toast({ key: 'new-session', text: "Couldn't open the new terminal.", tone: 'warning' });
    });
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (message !== '') void start('start');
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || composes(e) || e.shiftKey || e.altKey || e.repeat) return;
    if (coarseNow() && !e.metaKey && !e.ctrlKey) return;
    send(e);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={send}>
        <DialogHeader className="min-h-15 flex-row items-center justify-between py-3.5">
          <DialogTitle>New session</DialogTitle>
          {machine !== undefined && runOn.state === 'ok' && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!ready || message !== ''}
              onClick={() => void start('resume')}
            >
              Resume
            </Button>
          )}
        </DialogHeader>
        <DialogBody className="gap-3 pt-0 pb-5">
          {runOn.state !== 'ok' || machine === undefined ? (
            <RunOnUnavailable runOn={runOn} onLeave={close} />
          ) : (
            <div className="rounded-xl border border-input bg-surface focus-within:border-foreground/40">
              {agents.length > 1 && (
                <div className="px-2 pt-2">
                  <Select
                    aria-label="Agent"
                    className={PICK}
                    value={agent}
                    disabled={busy}
                    onChange={(e) => setPicked(e.target.value)}
                  >
                    {agents.map((a) => (
                      <option key={a} value={a}>
                        {agentNames(a).full}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <Textarea
                aria-label="Message"
                placeholder={`Message ${agentNames(agent).short}`}
                rows={4}
                value={text}
                disabled={busy}
                className="block resize-none border-0 bg-transparent px-3.5 py-3 shadow-none focus-visible:ring-0"
                data-autofocus
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onKey}
              />
              {folder === OTHER && (
                <div className="px-2 pb-2">
                  <Input
                    aria-label="Folder path"
                    placeholder="/path/to/folder"
                    value={other}
                    disabled={busy}
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-invalid={wrong !== null}
                    aria-describedby={wrong !== null ? 'session-error' : undefined}
                    onChange={(e) => setOther(e.target.value)}
                  />
                </div>
              )}
              <div className="flex items-center gap-1 p-2 pt-0">
                <Select
                  aria-label="Machine"
                  className={cn(PICK, 'max-w-[40%] shrink-0')}
                  value={machine.machine_id}
                  disabled={busy}
                  onChange={(e) => {
                    runOn.choose(e.target.value);
                    setChosen(null);
                  }}
                >
                  {runOn.machines.map((m) => (
                    <option key={m.machine_id} value={m.machine_id} disabled={!m.online}>
                      {m.online ? m.alias : `${m.alias} (offline)`}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label="Folder"
                  className={PICK}
                  value={folder}
                  disabled={busy}
                  onChange={(e) => setChosen(e.target.value)}
                >
                  {folders.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                  <option value={HOME}>Home folder</option>
                  <option value={OTHER}>Another folder…</option>
                </Select>
                <Button
                  type="submit"
                  size="icon-sm"
                  className="ml-auto rounded-full"
                  aria-label="Send"
                  disabled={!ready || message === ''}
                >
                  {busy ? (
                    <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowUpIcon weight="bold" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
          )}
          {wrong !== null && <FieldError id="session-error">{wrong}</FieldError>}
          {error !== null && <Alert variant="destructive">{error}</Alert>}
          <AllowanceNote />
        </DialogBody>
      </form>
    </Dialog>
  );
}
