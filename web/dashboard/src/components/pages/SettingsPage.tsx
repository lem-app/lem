// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CaretLeftIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type RefObject } from 'react';
import { PageHeader } from '@lem/design-system/react/brand';
import { cn } from '@lem/design-system/react/cn';
import { AccountPage } from '@/components/settings/AccountPage';
import { AppearancePage } from '@/components/settings/AppearancePage';
import { LockPage } from '@/components/settings/LockPage';
import { NotificationsPage } from '@/components/settings/NotificationsPage';
import { SecurityPage } from '@/components/settings/SecurityPage';
import { SettingsList, SettingsNav } from '@/components/settings/SettingsList';
import { SharingPage } from '@/components/settings/SharingPage';
import { useSettingsPages } from '@/components/settings/use-pages';
import { backToSettings, settleSettings } from '@/lib/router';
import { SETTINGS_PATH, type SettingsPageId } from '@/lib/settings-pages';

const CONTENT: Record<SettingsPageId, ComponentType> = {
  account: AccountPage,
  security: SecurityPage,
  lock: LockPage,
  sharing: SharingPage,
  appearance: AppearancePage,
  notifications: NotificationsPage,
};

export const WIDE_PX = 720;

// By the room Lem's own sidebar leaves, not by the window. Null until measured. A scrollbar counts as
// room: the page beside the list may bring one that the list alone does not, and the two would take turns.
function useWide(box: RefObject<HTMLElement | null>): boolean | null {
  const [wide, setWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    const scroller = el.closest<HTMLElement>('[data-page-scroll]');
    const read = () => {
      const bar = scroller === null ? 0 : scroller.offsetWidth - scroller.clientWidth;
      setWide(el.clientWidth + bar >= WIDE_PX);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [box]);
  return wide;
}

// Not beside the list: there Tab goes through the list first, and a page chosen in it leaves the focus there.
function useArrival(screen: string, wide: boolean | null): RefObject<HTMLHeadingElement | null> {
  const title = useRef<HTMLHeadingElement>(null);
  const at = useRef<string | null>(null);
  useEffect(() => {
    if (wide === null || at.current === screen) return;
    const first = at.current === null;
    at.current = screen;
    if (!wide && !(first && screen === SETTINGS_PATH)) title.current?.focus();
  }, [screen, wide]);
  return title;
}

export function SettingsPage({ page }: { page?: SettingsPageId }) {
  const { pages, facts } = useSettingsPages();
  const box = useRef<HTMLDivElement>(null);
  const wide = useWide(box);
  const asked = pages.find((p) => p.id === page);
  const shown = asked ?? (wide === true ? pages[0] : undefined);
  const title = useArrival(asked?.id ?? SETTINGS_PATH, wide);
  useLayoutEffect(() => settleSettings(asked?.id), [page, asked?.id]);
  const Content = shown && CONTENT[shown.id];
  return (
    <div ref={box}>
      {wide !== null && (
        <div className={cn('mx-auto', wide ? 'flex max-w-[892px] gap-11' : 'max-w-2xl')}>
          {wide && shown !== undefined && <SettingsNav pages={pages} current={shown.id} />}
          <div className="flex min-w-0 flex-1 flex-col gap-8">
            <div className="flex flex-col gap-3">
              {!wide && shown !== undefined && <BackToList />}
              <PageHeader title={shown?.name ?? 'Settings'} titleRef={title} />
            </div>
            {Content === undefined ? <SettingsList pages={pages} facts={facts} /> : <Content />}
          </div>
        </div>
      )}
    </div>
  );
}

function BackToList() {
  return (
    <a
      href={SETTINGS_PATH}
      className="inline-flex items-center gap-1.5 self-start rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(e) => {
        e.preventDefault();
        backToSettings();
      }}
    >
      <CaretLeftIcon className="size-4" aria-hidden="true" />
      Settings
    </a>
  );
}
