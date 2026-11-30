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
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

// Fetching a release for `lem update` without --from (ADR-0005 §8.1). The
// installed binary is every later release's updater, so this is the path
// v0.1.0 updates by. It is install.sh's hand-over done in Go: the manifest
// and its signature first, each bounded while it downloads, verified with
// this binary's pinned keys before anything else is fetched; then only the
// one tarball the verified manifest names for this architecture, bounded by
// its signed size. https only, redirects too. The files land in a fresh
// marked staging directory in the library (.staging-<random>, as
// install.sh's), from which the update then runs exactly as with --from:
// it verifies again and copies while hashing. The directory is removed by
// its fixed names afterwards, whatever the outcome.

// ReleasesURL is where releases are published (ADR-0005 §4.4).
const ReleasesURL = "https://github.com/lem-app/lem/releases"

const (
	maxRedirects     = 5
	maxSignatureSize = 4 << 10 // release's own bound on a .minisig file
)

// httpsOnly is c with redirects bounded and kept on https.
func httpsOnly(c *http.Client) *http.Client {
	cc := *c
	cc.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxRedirects {
			return fmt.Errorf("more than %d redirects", maxRedirects)
		}
		if req.URL.Scheme != "https" {
			return fmt.Errorf("redirected to %s://%s: only https is followed", req.URL.Scheme, req.URL.Host)
		}
		return nil
	}
	return &cc
}

// releaseBase is the directory URL the release's files are fetched from:
// the mirror in Download, or GitHub's latest or named release.
func (in *Installer) releaseBase(version string) (string, error) {
	// The version is parsed before it goes into a URL (review
	// installer-release-2, F-2): nothing but X.Y.Z[-rc.N] reaches a request.
	var want string
	if v := strings.TrimPrefix(version, "v"); v != "" {
		pv, err := release.ParseVersion(v)
		if err != nil {
			return "", refuse(ErrFetch, fmt.Sprintf("--version %q is not a release version (vX.Y.Z or vX.Y.Z-rc.N)", version), "")
		}
		want = pv.String()
	}
	base := in.Download
	if base == "" {
		if want != "" {
			base = ReleasesURL + "/download/v" + want
		} else {
			base = ReleasesURL + "/latest/download"
		}
	}
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", refuse(ErrFetch, "the release URL must be an https:// directory URL: "+base,
			"LEM_DOWNLOAD_URL names a mirror holding lem-release.txt, its .minisig and the tarball")
	}
	return strings.TrimSuffix(base, "/"), nil
}

// get downloads base/name into d under name: at most max bytes, refused
// while it downloads beyond that, over TLS only.
func get(ctx context.Context, c *http.Client, base, name string, max int64, d *dir) (err error) {
	src := base + "/" + name
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, src, nil)
	if err != nil {
		return refuse(ErrFetch, "could not download "+src+": "+err.Error(), "")
	}
	resp, err := c.Do(req)
	if err != nil {
		return refuse(ErrFetch, "could not download "+src+": "+err.Error(), "")
	}
	defer resp.Body.Close()
	switch {
	case resp.TLS == nil:
		return refuse(ErrFetch, src+" did not arrive over TLS", "")
	case resp.StatusCode != http.StatusOK:
		return refuse(ErrFetch, fmt.Sprintf("could not download %s: HTTP %d", src, resp.StatusCode), "")
	case resp.ContentLength > max:
		return refuse(ErrFetch, fmt.Sprintf("%s is larger than %d bytes", src, max), "")
	}
	fd, err := unix.Openat(d.fd(), name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("install: %s: %w", d.join(name), err)
	}
	f := os.NewFile(uintptr(fd), d.join(name))
	defer func() {
		if cerr := f.Close(); err == nil && cerr != nil {
			err = cerr
		}
		if err != nil {
			_ = d.unlink(name)
		}
	}()
	n, err := io.Copy(f, io.LimitReader(resp.Body, max+1))
	if err != nil {
		return refuse(ErrFetch, "could not download "+src+": "+err.Error(), "")
	}
	if n > max {
		return refuse(ErrFetch, fmt.Sprintf("%s is larger than %d bytes", src, max), "")
	}
	return nil
}

// fetch downloads the release version ("" for the latest) into a new
// marked staging directory in the library and returns it, and the function
// that removes it again. With manifestOnly, only the manifest and its
// signature are fetched (and verified), as --check needs.
func (in *Installer) fetch(ctx context.Context, version string, manifestOnly bool) (string, func(), error) {
	nop := func() {}
	if in.HTTP == nil {
		return "", nop, refuse(ErrFetch, "this lem cannot fetch releases", "pass --from DIR, a directory holding the release")
	}
	base, err := in.releaseBase(version)
	if err != nil {
		return "", nop, err
	}
	lib, err := openDir(in.Layout.Lib())
	if errors.Is(err, os.ErrNotExist) {
		return "", nop, refuse(ErrNotInstalled, "lem is not installed here ("+in.Layout.Lib()+" does not exist)", "install it with install.sh")
	}
	if err != nil {
		return "", nop, err
	}
	var r [8]byte
	if _, err := rand.Read(r[:]); err != nil {
		lib.close()
		return "", nop, err
	}
	name := ".staging-" + hex.EncodeToString(r[:])
	if err := lib.mkdir(name); err != nil {
		lib.close()
		return "", nop, err
	}
	d, err := lib.sub(name)
	if err != nil {
		_, _ = lib.rmdir(name)
		lib.close()
		return "", nop, err
	}
	var fetched []string
	cleanup := func() {
		for _, n := range fetched {
			_ = d.unlink(n)
		}
		_ = d.unlink(stagingMark)
		d.close()
		_, _ = lib.rmdir(name)
		lib.close()
	}
	fail := func(err error) (string, func(), error) {
		cleanup()
		return "", nop, err
	}
	// The marker first, so a leftover is recognisable (and removed by the
	// next run, §6.7).
	if err := d.writeAtomic(stagingMark, nil, 0o600); err != nil {
		return fail(err)
	}
	c := httpsOnly(in.HTTP)
	in.say("fetching the release manifest from %s", base)
	for _, f := range []struct {
		name string
		max  int64
	}{{release.ManifestName, release.MaxManifest}, {release.SignatureName, maxSignatureSize}} {
		fetched = append(fetched, f.name)
		if err := get(ctx, c, base, f.name, f.max, d); err != nil {
			return fail(err)
		}
	}
	// Nothing more is fetched before the manifest's signature passes.
	rel, err := release.ReadDir(in.Keys, d.path)
	if err != nil {
		return fail(err)
	}
	if want := strings.TrimPrefix(version, "v"); want != "" && want != rel.Manifest.Version.String() {
		return fail(refuse(ErrFetch, fmt.Sprintf("%s holds release %s, not %s", base, rel.Manifest.Version, want), ""))
	}
	if !manifestOnly {
		tb, err := rel.TarballFor(in.Layout.goos(), in.Arch)
		if err != nil {
			return fail(err)
		}
		in.say("verified release %s (%s); fetching %s", rel.Manifest.Version, rel.Manifest.Date, tb.Name)
		fetched = append(fetched, tb.Name)
		if err := get(ctx, c, base, tb.Name, tb.Size, d); err != nil {
			return fail(err)
		}
	}
	return d.path, cleanup, nil
}
