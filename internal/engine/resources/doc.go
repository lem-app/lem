// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package resources is the engine's resource side. Its providers live under internal/, so the Manager's
// admission is the only way to a terminal or an upstream. Never wrap AppUpstream.RoundTrip in an
// http.Client (it would follow redirects); build every refusal from NotFound() so refusals are byte-identical.
package resources
