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

package install_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// releaseServer serves a release directory over TLS at /rel/, and the
// hostile endpoints: /endless/ (no size, never ends), /redirect/ (to the
// same files over plain HTTP). It records every request path.
type releaseServer struct {
	tls, plain *httptest.Server
	mu         sync.Mutex
	paths      []string
	plainHits  atomic.Int64
	endless    atomic.Int64 // bytes written by /endless/
}

func newReleaseServer(t *testing.T, dir string) *releaseServer {
	t.Helper()
	rs := &releaseServer{}
	files := http.StripPrefix("/rel/", http.FileServer(http.Dir(dir)))
	rs.plain = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rs.plainHits.Add(1)
		files.ServeHTTP(w, r)
	}))
	rs.tls = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rs.mu.Lock()
		rs.paths = append(rs.paths, r.URL.Path)
		rs.mu.Unlock()
		switch {
		case strings.HasPrefix(r.URL.Path, "/endless/"):
			buf := make([]byte, 32<<10)
			for rs.endless.Load() < 64<<20 {
				if _, err := w.Write(buf); err != nil {
					return
				}
				rs.endless.Add(int64(len(buf)))
				w.(http.Flusher).Flush()
			}
		case strings.HasPrefix(r.URL.Path, "/redirect/"):
			http.Redirect(w, r, rs.plain.URL+"/rel/"+strings.TrimPrefix(r.URL.Path, "/redirect/"), http.StatusFound)
		default:
			files.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(rs.tls.Close)
	t.Cleanup(rs.plain.Close)
	return rs
}

func (rs *releaseServer) requested(suffix string) bool {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	for _, p := range rs.paths {
		if strings.HasSuffix(p, suffix) {
			return true
		}
	}
	return false
}

func fetching(m *installtest.Machine, rs *releaseServer, path string) *install.Installer {
	in := m.Installer()
	in.HTTP = rs.tls.Client()
	in.Download = rs.tls.URL + path
	return in
}

func noStaging(t *testing.T, m *installtest.Machine) {
	t.Helper()
	if names, _ := filepath.Glob(lib(m, ".staging-*")); len(names) != 0 {
		t.Fatalf("a staging directory is left: %v", names)
	}
}

// lem update without --from fetches the release, verifies it and updates:
// the path the v0.1.0 binary updates every later release by.
func TestUpdateFetchesTheRelease(t *testing.T) {
	m := installed(t, "0.1.0")
	rs := newReleaseServer(t, m.Release(spec("0.2.0")))
	if err := fetching(m, rs, "/rel").Update(ctx, install.UpdateOptions{}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if got := link(t, lib(m, "current")); got != "0.2.0" {
		t.Fatalf("current -> %q", got)
	}
	if m.Sys.Running() != "0.2.0" || !rs.requested("/lem_0.2.0_linux_amd64.tar.gz") {
		t.Fatalf("running %q, requests %v", m.Sys.Running(), rs.paths)
	}
	noStaging(t, m)
}

// --check fetches the manifest and its signature only, and verifies them.
func TestUpdateCheckFetchesTheManifestOnly(t *testing.T) {
	m := installed(t, "0.1.0")
	rs := newReleaseServer(t, m.Release(spec("0.2.0")))
	if err := fetching(m, rs, "/rel").Update(ctx, install.UpdateOptions{Check: true}); err != nil {
		t.Fatal(err)
	}
	if rs.requested(".tar.gz") || !strings.Contains(m.Lines(), "an update is available") {
		t.Fatalf("requests %v\n%s", rs.paths, m.Lines())
	}
	if got := link(t, lib(m, "current")); got != "0.1.0" {
		t.Fatalf("current -> %q", got)
	}
	noStaging(t, m)
}

// Nothing more is fetched before the manifest's signature passes; a
// refused fetch changes nothing and leaves nothing.
func TestFetchRefusals(t *testing.T) {
	other := releasetest.NewKey()
	for name, c := range map[string]struct {
		setup    func(m *installtest.Machine) (dir string, opt install.UpdateOptions)
		path     string
		want     error
		noTarObj bool
	}{
		"signed by another key": {func(m *installtest.Machine) (string, install.UpdateOptions) {
			d := filepath.Join(t.TempDir(), "other")
			if _, err := releasetest.Write(d, other, spec("0.2.0")); err != nil {
				t.Fatal(err)
			}
			return d, install.UpdateOptions{}
		}, "/rel", release.ErrUnknownKey, true},
		"a tarball changed after signing": {func(m *installtest.Machine) (string, install.UpdateOptions) {
			d := m.Release(spec("0.2.0"))
			p := filepath.Join(d, "lem_0.2.0_linux_amd64.tar.gz")
			b, _ := os.ReadFile(p)
			b[len(b)/2] ^= 1
			if err := os.WriteFile(p, b, 0o600); err != nil {
				t.Fatal(err)
			}
			return d, install.UpdateOptions{}
		}, "/rel", release.ErrHash, false},
		"another version than asked for": {func(m *installtest.Machine) (string, install.UpdateOptions) {
			return m.Release(spec("0.2.0")), install.UpdateOptions{Version: "v0.3.0"}
		}, "/rel", install.ErrFetch, true},
		"an endless manifest of unannounced size": {func(m *installtest.Machine) (string, install.UpdateOptions) {
			return m.Release(spec("0.2.0")), install.UpdateOptions{}
		}, "/endless", install.ErrFetch, true},
		"a redirect to http://": {func(m *installtest.Machine) (string, install.UpdateOptions) {
			return m.Release(spec("0.2.0")), install.UpdateOptions{}
		}, "/redirect", install.ErrFetch, true},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			dir, opt := c.setup(m)
			rs := newReleaseServer(t, dir)
			err := fetching(m, rs, c.path).Update(ctx, opt)
			if !errors.Is(err, c.want) {
				t.Fatalf("%v (want %v)\n%s", err, c.want, m.Lines())
			}
			if got := link(t, lib(m, "current")); got != "0.1.0" || m.Sys.Running() != "0.1.0" {
				t.Fatalf("current -> %q, running %q", got, m.Sys.Running())
			}
			if c.noTarObj && rs.requested(".tar.gz") {
				t.Fatalf("the tarball was fetched: %v", rs.paths)
			}
			if rs.plainHits.Load() != 0 {
				t.Fatal("a plain-HTTP request was made")
			}
			if n := rs.endless.Load(); n > 16<<20 {
				t.Fatalf("%d bytes of an endless body were read", n)
			}
			noStaging(t, m)
		})
	}
}

// Preflight and the lock come before the fetch (review installer-release-2,
// F-1): a machine preflight refuses downloads nothing, and while another
// install or update holds the lock nothing is downloaded either (that run's
// cleanStaging would remove this run's staging directory).
func TestFetchAfterPreflightAndTheLock(t *testing.T) {
	for name, c := range map[string]struct {
		setup func(t *testing.T, m *installtest.Machine, in *install.Installer)
		want  error
	}{
		"another run holds the lock": {func(t *testing.T, m *installtest.Machine, in *install.Installer) {
			f, err := os.OpenFile(lib(m, ".lock"), os.O_RDWR|os.O_CREATE, 0o600)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { f.Close() })
			if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
				t.Fatal(err)
			}
		}, install.ErrLocked},
		"as root": {func(t *testing.T, m *installtest.Machine, in *install.Installer) { in.EUID = 0 }, install.ErrRoot},
		"HOME on NFS": {func(t *testing.T, m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "50 22 0:60 / " + filepath.Dir(m.Home) + " rw - nfs4 srv:/home rw\n"
		}, install.ErrNetworkHome},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			rs := newReleaseServer(t, m.Release(spec("0.2.0")))
			in := fetching(m, rs, "/rel")
			c.setup(t, m, in)
			if err := in.Update(ctx, install.UpdateOptions{}); !errors.Is(err, c.want) {
				t.Fatalf("%v (want %v)", err, c.want)
			}
			if len(rs.paths) != 0 {
				t.Fatalf("requested before being refused: %v", rs.paths)
			}
			noStaging(t, m)
		})
	}
}

// --version is parsed before it is put into a URL (F-2).
func TestFetchVersionIsParsed(t *testing.T) {
	m := installed(t, "0.1.0")
	rs := newReleaseServer(t, m.Release(spec("0.2.0")))
	for _, v := range []string{"../../x", "v0.2.0/../../x", "0.2", "v1.2.3?x=1", "01.2.3"} {
		for _, mirror := range []string{"", "/rel"} {
			in := fetching(m, rs, mirror)
			if mirror == "" {
				in.Download = ""
			}
			if err := in.Update(ctx, install.UpdateOptions{Version: v}); !errors.Is(err, install.ErrFetch) {
				t.Errorf("--version %q (mirror %q): %v", v, mirror, err)
			}
		}
	}
	if len(rs.paths) != 0 {
		t.Fatalf("requested: %v", rs.paths)
	}
	noStaging(t, m)
}

// Only an https:// release URL is used, before anything is requested.
func TestFetchHTTPSOnly(t *testing.T) {
	m := installed(t, "0.1.0")
	rs := newReleaseServer(t, m.Release(spec("0.2.0")))
	in := fetching(m, rs, "/rel")
	in.Download = rs.plain.URL + "/rel"
	if err := in.Update(ctx, install.UpdateOptions{}); !errors.Is(err, install.ErrFetch) {
		t.Fatal(err)
	}
	if rs.plainHits.Load() != 0 {
		t.Fatal("an http:// URL was requested")
	}
	in.HTTP = nil
	in.Download = ""
	if err := in.Update(ctx, install.UpdateOptions{}); !errors.Is(err, install.ErrFetch) {
		t.Fatalf("no client: %v", err)
	}
	noStaging(t, m)
}
