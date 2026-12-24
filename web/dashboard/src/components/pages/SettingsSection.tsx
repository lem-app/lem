// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useId, type ReactNode } from 'react';

export function SettingsSection({
  title,
  underPageTitle = false,
  description,
  action,
  children,
}: {
  title: string;
  // The page's own title says the same: the section is named, and not titled again.
  underPageTitle?: boolean;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      className="flex flex-col gap-3"
      {...(underPageTitle ? { 'aria-label': title } : { 'aria-labelledby': id })}
    >
      {(!underPageTitle || description !== undefined || action !== undefined) && (
        <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            {!underPageTitle && (
              <h2 id={id} className="text-base font-semibold tracking-tight">
                {title}
              </h2>
            )}
            {description !== undefined && <p className="text-sm text-muted-foreground">{description}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}
