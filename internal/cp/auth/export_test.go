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

package auth

import "context"

// PermitAnyIDToken replaces the OIDC library's id_token check with a stub
// that accepts everything (N-01's "permissive stub verifier"). Test only.
func PermitAnyIDToken(s *Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.libVerify = func(context.Context, *provider, string) error { return nil }
}
