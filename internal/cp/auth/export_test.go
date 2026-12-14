// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import "context"

// PermitAnyIDToken replaces the OIDC library's id_token check with a stub
// that accepts everything. Test only.
func PermitAnyIDToken(s *Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.libVerify = func(context.Context, *provider, string) error { return nil }
}
