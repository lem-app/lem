// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { useLem, useLoad } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import { since } from '@/lib/utils';

export function MachineList() {
  const { api } = useLem();
  const [list, reload] = useLoad(() => api.machines(), 'machines');
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>Machines</CardTitle>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={reload}>
            Refresh
          </Button>
          <Button size="sm" onClick={() => navigate('/enroll')}>
            Enroll a machine
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {list.state === 'loading' && <p className="text-sm text-neutral-600">Loading…</p>}
        {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
        {list.state === 'ok' && list.value.machines.length === 0 && (
          <p className="text-sm text-neutral-600">
            No machines yet. Run lem-agent enroll on a machine, then enter its code here.
          </p>
        )}
        {list.state === 'ok' && list.value.machines.length > 0 && (
          <ul className="divide-y divide-neutral-200" aria-label="Machines">
            {list.value.machines.map((m) => (
              <li key={m.machine_id} className="flex items-center justify-between gap-4 py-3">
                <div className="flex min-w-0 flex-col">
                  <a
                    href={`/machines/${encodeURIComponent(m.machine_id)}`}
                    className="truncate font-medium hover:underline"
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/machines/${encodeURIComponent(m.machine_id)}`);
                    }}
                  >
                    {m.alias}
                  </a>
                  <span className="text-xs text-neutral-600">
                    {m.online
                      ? 'Online now'
                      : m.last_seen !== undefined
                        ? `Last seen ${since(m.last_seen)}`
                        : 'Never seen'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {m.status === 'revoked' && <Badge variant="destructive">Removed</Badge>}
                  <Badge variant={m.online ? 'success' : 'outline'}>{m.online ? 'online' : 'offline'}</Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
