// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Nothing here reads the environment or runs a command; TestNoEnvironmentOrExecBelowMain keeps
// it so. Each write is recorded in install.json before it happens, and uninstall deletes only
// computed ∩ recorded ∩ hash-matching paths, never following a symlink.
package install
