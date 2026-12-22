// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Text } from '@/components/sharing/bits';

// Names that somebody else chose, each in a row of its own. Inside a sentence of Lem's, a name could
// be worded to finish it.
export function Names({ rows }: { rows: readonly (readonly [label: string, name: string])[] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-left text-sm">
      {rows.map(([label, name]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0">
            <Text wrap value={name} className="font-medium text-foreground" />
          </dd>
        </div>
      ))}
    </dl>
  );
}
