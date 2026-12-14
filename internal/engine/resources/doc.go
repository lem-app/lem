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

// Package resources is the engine's resource side. Its providers live under internal/, so the Manager's
// admission is the only way to a terminal or an upstream. Never wrap AppUpstream.RoundTrip in an
// http.Client (it would follow redirects); build every refusal from NotFound() so refusals are byte-identical.
package resources
