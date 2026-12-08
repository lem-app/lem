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

// Harness fixture for the dashboard's /tab/<label> (d-tab.html). The spec
// can set, in this origin's localStorage: rt.tab.copy (the copy the mint
// carries, as D's machine setting would), rt.tab.hold ("1": show the URL
// minted instead of going there, so a spec can carry it elsewhere).

const out = document.getElementById('out');
const label = location.pathname.slice('/tab/'.length);
const frag = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);

async function main() {
    const meRes = await fetch('/v1/me');
    if (meRes.status === 401) {
        location.replace(`/auth/login?return_to=${encodeURIComponent(location.pathname)}`);
        return;
    }
    const me = await meRes.json();
    const i = frag.get('i');
    const b = frag.get('b');
    const headers = { 'Lem-User': me.user.id, 'Content-Type': 'application/json' };
    const rr = await fetch(`/v1/tabs/resolve/${encodeURIComponent(label)}`, { headers });
    if (!rr.ok) {
        out.textContent = 'Not found';
        return;
    }
    const r = await rr.json();
    if (i === null || b === null) {
        location.replace(`${location.protocol}//${label}.u.lem.test/__lem/tab/start`);
        return;
    }
    const body = {
        user_id: me.user.id, machine_id: r.machine_id, resource: r.resource,
        ...(r.share_id === undefined ? {} : { share_id: r.share_id }),
        copy: localStorage.getItem('rt.tab.copy') ?? 'ask', binding: b, open_id: i,
    };
    const res = await fetch('/v1/tabs', { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status !== 201) {
        out.textContent = `refused ${res.status}`;
        return;
    }
    const { url } = await res.json();
    out.dataset.minted = url;
    if (localStorage.getItem('rt.tab.hold') === '1') {
        out.textContent = 'held';
        return;
    }
    location.replace(url);
}

main().catch((e) => { out.textContent = `error ${e}`; });
