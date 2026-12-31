// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a phone's one row leads to: the terminals that need the user, the workspace's other panes
// and the other workspaces.

import { CheckIcon, HandIcon, PlusIcon, SquaresFourIcon } from '@phosphor-icons/react';
import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import type { MenuItem, Submenu } from '@lem/design-system/react/menu';
import { useLem } from '@/app-context';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { leaves } from '@/runtime/layout/model';
import { keyOf } from '@/runtime/layout/ops';
import { peekSignals, subscribeAny } from '@/runtime/terminal-signals';
import { drawnTab, livePanes, type Tab } from '@/runtime/workspace';
import { SUSPENDED_TEXT } from './conn';
import { kindIcon } from './Panes';
import { STATE_ICON, STATE_WORD } from './TabSignals';
import { hasSuspended, workspaceLabel } from './WorkspaceList';

// A program that says it is blocked, an agent that waits for an answer, or a bell not yet looked at
// from a program that says nothing of its state. Not a turn that ended: that can wait. An agent in
// someone else's terminal waits for its owner.
export function needsUser(tab: Tab): boolean {
  if (tab.host === null || tab.ref.kind !== 'terminal') return false;
  const sig = peekSignals(tab.host)?.snapshot;
  if (sig?.state === 'blocked') return true;
  if (tab.guest === undefined && tab.host.agent()?.state === 'waiting') return true;
  return sig !== undefined && sig.attention && sig.state === null;
}

function useTabs(): readonly Tab[] {
  const { workspace } = useLem();
  return useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
}

function useOf(tabs: readonly Tab[], read: () => string): string {
  const subscribe = useCallback(
    (fn: () => void) => {
      const stops = [
        subscribeAny(fn),
        ...tabs.flatMap((t) => (t.host === null || t.ref.kind !== 'terminal' ? [] : [t.host.onAgent(fn)])),
      ];
      return () => stops.forEach((stop) => stop());
    },
    [tabs],
  );
  return useSyncExternalStore(subscribe, read);
}

/** How many terminals open in this browser need the user, less the one shown. */
export function useNeedsYou(except: string | null): number {
  const tabs = useTabs();
  return Number(useOf(tabs, () => String(tabs.filter((t) => t.id !== except && needsUser(t)).length)));
}

const HAND = <HandIcon aria-hidden="true" weight="bold" className="text-amber-600!" />;

const said = (tab: Tab) => (tab.host === null ? null : (peekSignals(tab.host)?.snapshot.state ?? null));

function paneIcon(tab: Tab, needs: boolean): ReactNode {
  if (needs) return HAND;
  const state = said(tab);
  if (state !== null) {
    const { icon: I, className } = STATE_ICON[state];
    return <I aria-hidden="true" weight="bold" className={className} />;
  }
  const I = kindIcon(tab);
  return <I aria-hidden="true" />;
}

/** The other panes of this workspace, and the workspaces, for the pane's own menu. */
export function usePhoneItems(): (MenuItem | Submenu)[] {
  const { workspace } = useLem();
  const tabs = useTabs();
  const tiles = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tiles);
  // Drawn again as any of it changes, with the menu open too.
  useOf(tabs, () => tabs.map((t) => `${needsUser(t) ? 1 : 0}${said(t) ?? ''}`).join());
  if (tiles === null || tiles.current === null) return [];
  const others = leaves(tiles.current.root)
    .map(keyOf)
    .filter((k) => k !== tiles.selected);
  const panes = others.map((k): MenuItem => {
    const tab = tabs.find((x) => x.id === k);
    const t = tab === undefined ? undefined : drawnTab(tab, tiles);
    const needs = t !== undefined && needsUser(t);
    const name = t === undefined ? 'Empty pane' : `${t.label} on ${t.machineAlias}`;
    const state = t === undefined || needs ? null : said(t);
    const word = needs ? STATE_WORD.blocked : state === null ? null : STATE_WORD[state];
    return {
      id: `pane-${k}`,
      label: word === null ? name : `${name} · ${word}`,
      icon: t === undefined ? <PlusIcon aria-hidden="true" /> : paneIcon(t, needs),
      onSelect: () => workspace.pick(k),
    };
  });
  const needy = new Set(tabs.filter(needsUser).map((t) => t.id));
  const calls = tiles.workspaces.map(
    (w) => w.id !== tiles.current.id && livePanes(w, tiles.live).some((p) => needy.has(p)),
  );
  const [first, ...rest] = panes;
  return [
    ...(first === undefined ? [] : [{ ...first, section: 'Panes' }, ...rest]),
    {
      label: 'Workspaces',
      section: '',
      icon: calls.includes(true) ? HAND : <SquaresFourIcon aria-hidden="true" />,
      items: [
        ...tiles.workspaces.map((w, i): MenuItem => {
          const label = workspaceLabel(w, tabs);
          const word =
            calls[i] === true
              ? STATE_WORD.blocked
              : hasSuspended(w, tabs, tiles.live)
                ? SUSPENDED_TEXT.title
                : null;
          return {
            id: w.id,
            // On the name's own line: a second line would read as a note under a control.
            label: word === null ? label : `${label} · ${word}`,
            icon:
              w.id === tiles.current.id ? (
                <CheckIcon aria-hidden="true" />
              ) : calls[i] === true ? (
                HAND
              ) : (
                <span className="size-3.5 shrink-0" />
              ),
            onSelect: () => {
              workspace.switchTo(w.id);
              navigate(WORKSPACES_PATH);
            },
          };
        }),
        {
          label: 'New workspace',
          icon: <PlusIcon aria-hidden="true" />,
          onSelect: () => void workspace.newWorkspace(),
        },
      ],
    },
  ];
}
