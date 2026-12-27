// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server

import (
	"fmt"
	"log/slog"
	"regexp"
	"sync"

	"github.com/lem-app/lem/internal/cp/config"
)

// What deploy/bin/lem-offer-release writes: the release, its commit and the commit it was checked
// against. A person may write the release alone, or empty the file to withdraw it.
var releaseFile = regexp.MustCompile(`^(?:(v(?:(?:0|[1-9][0-9]{0,8})\.){2}(?:0|[1-9][0-9]{0,8}))(?: [0-9a-f]{40}){0,2}\n?)?$`)

// More than the pattern can match.
const maxReleaseFile = 256

// The release the dashboard offers: the configured engine_release, else the one in
// engine_release_file, else this build's own. The file is read at each call, so a new release is
// offered without a restart; one that cannot be read leaves what was offered.
func EngineRelease(cfg *config.Config, version string) func() string {
	own := LatestEngineVersion(version)
	if cfg.EngineRelease != "" {
		own = cfg.EngineRelease
	}
	if cfg.EngineRelease != "" || cfg.EngineReleaseFile == "" {
		return func() string { return own }
	}
	var mu sync.Mutex
	offered, problem := own, ""
	return func() string {
		b, err := readCapped(cfg.EngineReleaseFile, maxReleaseFile)
		m := releaseFile.FindSubmatch(b)
		if err == nil && m == nil {
			err = fmt.Errorf("%s names no stable release vX.Y.Z", cfg.EngineReleaseFile)
		}
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if err.Error() != problem {
				problem = err.Error()
				slog.Warn("cp: the engine release offered stays as it was", "offered", offered, "err", err)
			}
			return offered
		}
		problem, offered = "", string(m[1])
		if offered == "" {
			offered = own
		}
		return offered
	}
}
