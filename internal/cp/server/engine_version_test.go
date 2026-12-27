// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func machinesOf(t *testing.T, b *cptest.Browser) []wire.MachineSummary {
	t.Helper()
	return cptest.Body[wire.MachineListResponse](t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines
}

// Waits: the hello is recorded just after hello_ack is sent.
func listedAs(t *testing.T, b *cptest.Browser, what string, ok func(wire.MachineSummary) bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		ms := machinesOf(t, b)
		if len(ms) == 1 && ok(ms[0]) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: %+v", what, ms)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestMachineListEngineVersion(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming)
	alice, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	m := cptest.EnrollMachine(t, alice, h.NewEngine("192.0.2.10"))

	if ms := machinesOf(t, alice); len(ms) != 1 || ms[0].EngineVersion != "" {
		t.Fatalf("before any hello: %+v", ms)
	}
	m.EngineVersion = "lem-0.1.3"
	ctl := m.Connect(t, h)
	listedAs(t, alice, "after the hello", func(s wire.MachineSummary) bool {
		return s.Online && s.EngineVersion == "lem-0.1.3"
	})

	r := bob.Do(http.MethodGet, "/v1/machines", nil)
	if ms := cptest.Body[wire.MachineListResponse](t, r, "machine.list.response").Machines; len(ms) != 0 ||
		bytes.Contains(r.Body, []byte("lem-0.1.3")) {
		t.Fatalf("Bob's list: %s", r.Body)
	}

	ctl.Close()
	listedAs(t, alice, "offline", func(s wire.MachineSummary) bool {
		return !s.Online && s.EngineVersion == "lem-0.1.3"
	})

	m.EngineVersion = "lem-0.1.4"
	ctl = m.Connect(t, h)
	defer ctl.Close()
	listedAs(t, alice, "after an update", func(s wire.MachineSummary) bool {
		return s.Online && s.EngineVersion == "lem-0.1.4"
	})
}

func TestMeLatestEngineVersion(t *testing.T) {
	for _, c := range []struct{ version, want string }{
		{"0.1.4", "v0.1.4"},
		{"12.0.345", "v12.0.345"},
		{"dev", ""},
		{"", ""},
		{"untagged", ""},
		{"v0.1.4", ""}, // the release build stamps the version without its v
		{"0.1.4-rc.1", ""},
		{"0.01.4", ""},
		{"0.1", ""},
		{"0.1.4\n", ""},
	} {
		if got := server.LatestEngineVersion(c.version); got != c.want {
			t.Errorf("LatestEngineVersion(%q) = %q, want %q", c.version, got, c.want)
		}
	}

	h := cptest.New(t, func(s *cptest.Setup) { s.Server.Version = "0.1.4" })
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.LatestEngineVersion != "v0.1.4" {
		t.Fatalf("a release build: %+v", me)
	}
	dev := cptest.New(t, func(s *cptest.Setup) { s.Server.Version = "dev" })
	b, _, _ = signedIn(t, dev, "idp", cptest.Alice.Subject)
	r := b.Do(http.MethodGet, "/v1/me", nil)
	if me := cptest.Body[wire.MeResponse](t, r, "me.response"); me.LatestEngineVersion != "" ||
		bytes.Contains(r.Body, []byte("latest_engine_version")) {
		t.Fatalf("a development build: %s", r.Body)
	}
}

// The deploy's engine_release replaces the build's own version in what the dashboard offers;
// empty leaves the build's.
func TestMeEngineRelease(t *testing.T) {
	for _, c := range []struct{ build, setting, want string }{
		{"0.1.4", "v0.2.2", "v0.2.2"},
		{"dev", "v0.2.2", "v0.2.2"},
		{"0.1.4", "", "v0.1.4"},
		{"dev", "", ""},
	} {
		h := cptest.New(t, func(s *cptest.Setup) { s.Server.Version = c.build; s.Config.EngineRelease = c.setting })
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.LatestEngineVersion != c.want {
			t.Errorf("build %q, engine_release %q: offered %q, want %q", c.build, c.setting, me.LatestEngineVersion, c.want)
		}
	}
}

// deploy/bin/lem-offer-release rewrites the file while lem-control runs.
func TestMeEngineReleaseFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), "engine-release")
	offers := func(build, pin string) func() string {
		h := cptest.New(t, func(s *cptest.Setup) {
			s.Server.Version = build
			s.Config.EngineRelease, s.Config.EngineReleaseFile = pin, file
		})
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		return func() string {
			return cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response").LatestEngineVersion
		}
	}
	write := func(s string) {
		if err := os.WriteFile(file, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dev, pinned, release := offers("dev", ""), offers("dev", "v0.2.9"), offers("0.3.0", "")
	if a, b := dev(), release(); a != "" || b != "v0.3.0" {
		t.Fatalf("no file yet: %q %q", a, b)
	}
	commits := " " + strings.Repeat("a", 40) + " " + strings.Repeat("b", 40)
	write("v0.3.1" + commits + "\n")
	if a, b, c := dev(), release(), pinned(); a != "v0.3.1" || b != "v0.3.1" || c != "v0.2.9" {
		t.Fatalf("the file names v0.3.1: %q %q, pinned to v0.2.9: %q", a, b, c)
	}
	for _, bad := range []string{"v0.3.2-rc.1" + commits, "0.3.2", "latest", "v0.03.2", "v0.3.2\nv0.3.3\n", "v0.3.2 x", "\n",
		"v0.3.2 " + strings.Repeat("a", 39), `v0.3.2"`, "v0.3.2" + strings.Repeat(" ", 300)} {
		write(bad)
		if got := dev(); got != "v0.3.1" {
			t.Errorf("%q: offered %q, want what was offered before", bad, got)
		}
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if got := dev(); got != "v0.3.1" {
		t.Errorf("the file gone: offered %q", got)
	}
	write("v0.3.0\n")
	if got := dev(); got != "v0.3.0" {
		t.Errorf("written by hand: offered %q", got)
	}
	write("")
	if a, b := dev(), release(); a != "" || b != "v0.3.0" {
		t.Errorf("withdrawn: %q, a release build %q, want its own", a, b)
	}
	write("garbage")
	if a, b := dev(), release(); a != "" || b != "v0.3.0" {
		t.Errorf("garbage after a withdrawal: %q, a release build %q, want its own", a, b)
	}
}

// Whatever is at the path, every page load asks: no call may wait, take much memory or fill the log.
func TestEngineReleaseFileNotAsWritten(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	file := filepath.Join(t.TempDir(), "engine-release")
	for _, c := range []struct {
		name string
		make func() error
	}{
		{"a FIFO", func() error { return syscall.Mkfifo(file, 0o644) }},
		{"a directory", func() error { return os.Mkdir(file, 0o755) }},
		{"a large file", func() error {
			if err := os.WriteFile(file, nil, 0o644); err != nil {
				return err
			}
			return os.Truncate(file, 64<<20)
		}},
	} {
		if err := os.WriteFile(file, []byte("v0.3.1"), 0o644); err != nil {
			t.Fatal(err)
		}
		offered := server.EngineRelease(&config.Config{EngineReleaseFile: file}, "dev")
		if got := offered(); got != "v0.3.1" {
			t.Fatalf("offered %q", got)
		}
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
		if err := c.make(); err != nil {
			t.Fatal(err)
		}
		logs.Reset()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		done := make(chan string, 3)
		go func() {
			for range 3 {
				done <- offered()
			}
		}()
		for range 3 {
			select {
			case got := <-done:
				if got != "v0.3.1" {
					t.Errorf("%s: offered %q, want what was offered before", c.name, got)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("%s: the call waits", c.name)
			}
		}
		runtime.ReadMemStats(&after)
		if n := after.TotalAlloc - before.TotalAlloc; n > 1<<20 {
			t.Errorf("%s: %d bytes allocated", c.name, n)
		}
		if n := strings.Count(logs.String(), "stays as it was"); n != 1 {
			t.Errorf("%s: %d log lines for 3 calls, want 1:\n%s", c.name, n, &logs)
		}
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
}

// Page loads ask at the same time: the race detector watches what they share.
func TestEngineReleaseFileConcurrent(t *testing.T) {
	file := filepath.Join(t.TempDir(), "engine-release")
	offered := server.EngineRelease(&config.Config{EngineReleaseFile: file}, "0.3.0")
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 100 {
				if got := offered(); got != "v0.3.0" && got != "v0.3.1" {
					t.Errorf("offered %q", got)
				}
			}
		})
	}
	for i := range 100 {
		if err := os.WriteFile(file+".new", []byte([]string{"v0.3.1", "garbage"}[i%2]), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(file+".new", file); err != nil {
			t.Fatal(err)
		}
	}
	wg.Wait()
}
