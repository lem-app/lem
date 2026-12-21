// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's address opened at top level (label-open.html): on to the app's own tab, with the page in
// the fragment, which no request carries. The tab asks before it opens the page (address.ts).

const page = location.pathname + location.search + location.hash;
const to = `https://t${location.host.slice(1)}/${page === '/' ? '' : `#at=${encodeURIComponent(page)}`}`;

// Never an entry of the history: going back would ask the network for the page's address again.
const go = () => location.replace(to);
go();
// WebKit sometimes never commits a navigation to a page of another browsing context group, and says
// nothing: asked again while this page stays.
for (const ms of [6_000, 18_000, 42_000]) setTimeout(go, ms);
