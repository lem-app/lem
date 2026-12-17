// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !race

package ptyholder

// raceBuild says whether the race detector watches this build, where everything is many times slower.
const raceBuild = false
