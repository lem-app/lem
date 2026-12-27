// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import "context"

// Accepts every id_token. Test only.
func PermitAnyIDToken(s *Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.libVerify = func(context.Context, *provider, string) error { return nil }
}

// The next use of a provider discovers it again, as after a restart. Test only.
func ForgetProviders(s *Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.providers = map[string]*provider{}
}
