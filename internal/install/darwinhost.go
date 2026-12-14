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

package install

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

// Untagged so the Linux lanes test these parsers; only the sysctl and getfsstat calls are darwin-only.

// Rendered as mountinfo lines so one tested parser serves both platforms.
func mountinfoLines(ms []mount) []byte {
	esc := strings.NewReplacer(" ", `\040`, "\t", `\011`, "\n", `\012`, `\`, `\134`)
	var b bytes.Buffer
	for i, m := range ms {
		fs := m.fstype
		if fs == "" || strings.ContainsAny(fs, " \t\n") {
			fs = "unknown"
		}
		fmt.Fprintf(&b, "%d 0 0:0 / %s rw - %s none rw\n", i+1, esc.Replace(m.point), fs)
	}
	return b.Bytes()
}

func cString(b []byte) string {
	if i := bytes.IndexByte(b, 0); i >= 0 {
		b = b[:i]
	}
	return string(b)
}

var errProcargs = errors.New("kern.procargs2 holds no executable path")

// launchd does not resolve a symlink in the path.
func parseProcargs2(b []byte) (string, error) {
	if len(b) < 5 {
		return "", errProcargs
	}
	if argc := binary.LittleEndian.Uint32(b[:4]); argc == 0 || argc > 1<<16 {
		return "", fmt.Errorf("%w: argc %d", errProcargs, argc)
	}
	rest := b[4:]
	i := bytes.IndexByte(rest, 0)
	if i <= 0 {
		return "", errProcargs
	}
	p := string(rest[:i])
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("%w: %q is not absolute", errProcargs, p)
	}
	return p, nil
}

// XNU's and the FUSE ports' names, not measured: a runner has no network mount.
var darwinNetworkFS = regexp.MustCompile(`^(nfs|smbfs|afpfs|webdav|ftp|cifs|macfuse|osxfuse|fusefs|fuse.*)$`)
