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

// The parsers of DarwinHost (host_darwin.go), untagged so that the Linux
// lanes test them: the sysctl and getfsstat calls themselves are the only
// darwin-only code.

// mountinfoLines renders getfsstat's mounts (mount point, type) as
// /proc/self/mountinfo lines, so that the one tested parser
// (parseMountinfo) and fsTypeOf serve both platforms. Only the fields
// parseMountinfo reads carry meaning: the mount point (octal-escaped as
// the kernel escapes it) and the file-system type.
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

// cString is a NUL-terminated byte array as a string.
func cString(b []byte) string {
	if i := bytes.IndexByte(b, 0); i >= 0 {
		b = b[:i]
	}
	return string(b)
}

var errProcargs = errors.New("kern.procargs2 holds no executable path")

// parseProcargs2 reads the executable path from a kern.procargs2 buffer:
// a 32-bit argc, then the path exactly as it was given to execve (launchd
// does not resolve a symlink in it), NUL-terminated (ADR-0008 §6.1).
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

// darwinNetworkFS are getfsstat's file-system types on which a home may be
// shared between hosts (ADR-0008 §4.2; the names are XNU's and the FUSE
// ports', not measured on a runner, which has no network mount).
var darwinNetworkFS = regexp.MustCompile(`^(nfs|smbfs|afpfs|webdav|ftp|cifs|macfuse|osxfuse|fusefs|fuse.*)$`)
