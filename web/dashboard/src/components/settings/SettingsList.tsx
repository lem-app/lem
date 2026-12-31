// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CaretRightIcon } from '@phosphor-icons/react';
import { Fragment } from 'react';
import { Eyebrow } from '@lem/design-system/react/brand';
import { Card } from '@lem/design-system/react/card';
import { NavLink } from '@/components/shell/nav';
import { navigate } from '@/lib/router';
import {
  settingsPath,
  type SettingsFacts,
  type SettingsPageEntry,
  type SettingsPageId,
} from '@/lib/settings-pages';

function groups(pages: readonly SettingsPageEntry[]) {
  return [...new Set(pages.map((p) => p.group))].map((name) => ({
    name,
    pages: pages.filter((p) => p.group === name),
  }));
}

/** Beside the page. */
export function SettingsNav({
  pages,
  current,
}: {
  pages: readonly SettingsPageEntry[];
  current: SettingsPageId;
}) {
  return (
    <nav aria-label="Settings" className="sticky top-0 flex w-44 shrink-0 flex-col gap-0.5 self-start">
      {groups(pages).map((g) => (
        <Fragment key={g.name ?? ''}>
          {g.name !== undefined && <Eyebrow className="px-2.5 pt-5 pb-1.5">{g.name}</Eyebrow>}
          {g.pages.map((p) => (
            <NavLink key={p.id} variant="side" path={settingsPath(p.id)} current={p.id === current}>
              {p.name}
            </NavLink>
          ))}
        </Fragment>
      ))}
    </nav>
  );
}

/** A screen of its own, where there is no room for the page beside it. */
export function SettingsList({
  pages,
  facts,
}: {
  pages: readonly SettingsPageEntry[];
  facts: SettingsFacts;
}) {
  return (
    <nav aria-label="Settings" className="flex flex-col gap-6">
      {groups(pages).map((g) => (
        <div key={g.name ?? ''} className="flex flex-col gap-2">
          {g.name !== undefined && <Eyebrow className="px-5">{g.name}</Eyebrow>}
          <Card className="overflow-hidden">
            <ul className="divide-y divide-border">
              {g.pages.map((p) => (
                <li key={p.id}>
                  <ListRow page={p} glance={p.glance?.(facts) ?? null} />
                </li>
              ))}
            </ul>
          </Card>
        </div>
      ))}
    </nav>
  );
}

function ListRow({ page, glance }: { page: SettingsPageEntry; glance: string | null }) {
  const path = settingsPath(page.id);
  return (
    <a
      href={path}
      className="flex min-h-12 items-center gap-3 px-5 py-3 text-sm transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      <span className="min-w-0 flex-1 truncate font-medium">{page.name}</span>
      {glance !== null && <span className="shrink-0 text-muted-foreground">{glance}</span>}
      <CaretRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </a>
  );
}
