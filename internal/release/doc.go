// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The signature is checked over the exact manifest bytes before any byte is parsed; the tarball
// is hashed while staged and only the staged copy is read after. The manifest grammar v2 and
// the allowlist are frozen: older binaries read them.
package release
