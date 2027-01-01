// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// In a test binary productionDeps and the command runner refuse, so `lem
// uninstall --yes` changes nothing even with a HOME that holds an installation.
func TestProductionWiringRefusesInTests(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("XDG_STATE_HOME", "")
	canary := filepath.Join(home, ".local", "lib", "lem", "0.1.0", "lem")
	if err := os.MkdirAll(filepath.Dir(canary), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(canary, []byte("x"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"uninstall", "--yes"}, {"install", "--from", t.TempDir()}, {"update", "--rollback"}} {
		code, _, stderr := lem(t, args...)
		if code != 1 || !strings.Contains(stderr, "test binary") {
			t.Errorf("%v: exit %d, %q", args, code, stderr)
		}
	}
	if _, err := os.Stat(canary); err != nil {
		t.Fatal("a test reached the real installer")
	}
	if _, _, _, err := (execRunner{}).Run(context.Background(), []string{"true"}); !errors.Is(err, errTestBinary) {
		t.Fatalf("the command runner ran in a test binary: %v", err)
	}
}

func fakeDeps(m *installtest.Machine) depsFunc {
	return func(io.Reader, io.Writer, string) (*installDeps, error) {
		return &installDeps{
			env: m.Env, euid: os.Geteuid(), self: m.L.CurrentBin(), keys: releasetest.KeySet(m.Key),
			systemd: m.Sys, runner: m.Runner, host: m.Host, clock: m.Clock, prompt: m.Prompt,
			enroller: m.Enroll, leave: m.Leave,
		}, nil
	}
}

func lemWith(d depsFunc, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := runWith(d, args, strings.NewReader(""), &out, &errb)
	return code, out.String(), errb.String()
}

func TestInstallCommands(t *testing.T) {
	m := installtest.NewMachine(t)
	d := fakeDeps(m)
	v1 := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	if code, out, stderr := lemWith(d, "install", "--release-dir", v1, "--cp", "https://cp.example"); code != 0 {
		t.Fatalf("install: %d\n%s\n%s", code, out, stderr)
	}
	v2 := m.Release(releasetest.Spec{Version: "0.2.0", Arch: runtime.GOARCH})
	if code, out, _ := lemWith(d, "update", "--from", v2, "--check"); code != 0 || !strings.Contains(out, "an update is available") {
		t.Fatalf("update --check: %d %q", code, out)
	}
	if code, _, stderr := lemWith(d, "update", "--from", v2, "--version", "v0.3.0"); code != 1 || !strings.Contains(stderr, "not 0.3.0") {
		t.Fatalf("update --version: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "update", "--from", v2); code != 0 {
		t.Fatalf("update: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "update"); code != 1 || !strings.Contains(stderr, "--from DIR") {
		t.Fatalf("update without --from: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "uninstall"); code != 1 || !strings.Contains(stderr, "not uninstalled: there is no terminal here to ask on") || !strings.Contains(stderr, "lem uninstall --yes") {
		t.Fatalf("uninstall unattended without --yes: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "uninstall", "--yes"); code != 0 {
		t.Fatalf("uninstall: %d %q", code, stderr)
	}
	for _, args := range [][]string{{"install", "extra"}, {"update", "--nope"}, {"uninstall", "--from"}} {
		if code, _, _ := lemWith(d, args...); code != 2 {
			t.Errorf("%v: exit %d", args, code)
		}
	}
}

// Without --cp the binary enrols to the hosted service; the fake enroller
// contacts nothing.
func TestInstallControlPlaneFlags(t *testing.T) {
	m := installtest.NewMachine(t)
	if code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})); code != 0 ||
		!strings.Contains(out, "enrolling this machine to https://app.lem.gg, the hosted service") {
		t.Fatalf("no --cp: %d\n%s\n%s", code, out, stderr)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != "https://app.lem.gg" {
		t.Fatalf("enrolled to %v", m.Enroll.Origins)
	}
	m = installtest.NewMachine(t)
	if code, _, stderr := lemWith(fakeDeps(m), "install", "--release-dir", m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH}), "--cp", "https://cp.example/"); code != 0 {
		t.Fatalf("--cp: %d %s", code, stderr)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != "https://cp.example" {
		t.Fatalf("--cp: enrolled to %v", m.Enroll.Origins)
	}
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--ca-file", "ca.pem"}, "--ca-file needs --cp"},
		{[]string{"--no-enroll", "--cp", "https://cp.example"}, "--no-enroll cannot be combined"},
		{[]string{"--cp", "http://cp.example"}, "--cp must be an https origin"},
	} {
		code, _, stderr := lemWith(fakeDeps(m), append([]string{"install", "--release-dir", "/nonexistent"}, c.args...)...)
		if code != 2 || !strings.Contains(stderr, c.want) {
			t.Errorf("%v: exit %d, %q", c.args, code, stderr)
		}
	}
	o := install.InstallOptions{CP: "https://cp.example", CAFile: "ca.pem"}
	if err := checkInstallFlags(&o); err != nil {
		t.Fatalf("--ca-file with --cp: %v", err)
	}
}

func TestUninstallAccountFlags(t *testing.T) {
	m := installtest.NewMachine(t)
	d := fakeDeps(m)
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	if code, out, stderr := lemWith(d, "install", "--release-dir", rel, "--cp", "https://cp.example"); code != 0 {
		t.Fatalf("install: %d\n%s\n%s", code, out, stderr)
	}
	if code, _, stderr := lemWith(d, "uninstall", "--yes", "--remove-from-account", "--keep-in-account"); code != 2 || m.Sys.Running() == "" {
		t.Fatalf("both answers at once: exit %d, %q", code, stderr)
	}
	if code, out, stderr := lemWith(d, "uninstall", "--yes", "--remove-from-account"); code != 0 || len(m.Leaves) != 1 {
		t.Fatalf("exit %d, left the account %d times\n%s\n%s", code, len(m.Leaves), out, stderr)
	}
}

// What the control plane's side of a leave does to what the person is told.
func TestLeaveAccountTellsWhatFailed(t *testing.T) {
	challenge, err := wire.Encode(wire.ChanHTTP, wire.MachineLeaveChallengeResponse{Challenge: protocol.EncodeBase64URL(make([]byte, 32))})
	if err != nil {
		t.Fatal(err)
	}
	enrolled := func(t *testing.T, srv *httptest.Server, origin string) {
		t.Helper()
		t.Setenv("XDG_STATE_HOME", t.TempDir())
		ca := filepath.Join(t.TempDir(), "ca.pem")
		if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv(tlstrust.CAFileEnv, ca)
		d, err := openState()
		if err != nil {
			t.Fatal(err)
		}
		key, err := devstate.GenerateKey()
		if err != nil {
			t.Fatal(err)
		}
		pub := key.Public()
		if err := errors.Join(d.SaveKey(key), d.SaveEnrollment(&devstate.Enrollment{CPOrigin: origin, MachineID: "m_new", KeyVersion: 1,
			Owner: devstate.Owner{Iss: origin, Sub: "u_alice", Ten: "t_alice"}, ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
			PermitAnchors: []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(pub[:])}}})); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("no answer", func(t *testing.T) {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/challenge") {
				panic(http.ErrAbortHandler)
			}
			_, _ = w.Write(challenge)
		}))
		defer srv.Close()
		enrolled(t, srv, srv.URL)
		if err := leaveAccount(t.Context()); !errors.Is(err, install.ErrLeaveUnanswered) {
			t.Fatalf("leaveAccount: %v", err)
		}
	})
	// The names in a certificate are in the error before anything vouches for it.
	t.Run("a certificate that writes to the terminal", func(t *testing.T) {
		pub, priv, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatal(err)
		}
		der, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour),
			DNSNames: []string{"\x1b[2Jremoved"}}, &x509.Certificate{}, pub, priv)
		if err != nil {
			t.Fatal(err)
		}
		srv := httptest.NewUnstartedServer(http.NotFoundHandler())
		srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}}}
		srv.StartTLS()
		defer srv.Close()
		enrolled(t, srv, strings.Replace(srv.URL, "127.0.0.1", "localhost", 1))
		err = leaveAccount(t.Context())
		if err == nil || !strings.Contains(err.Error(), "valid for removed") || strings.ContainsRune(err.Error(), 0x1b) {
			t.Fatalf("leaveAccount: %q", err)
		}
	})
}

func TestInstallPendingEnrollment(t *testing.T) {
	m := installtest.NewMachine(t)
	m.Enroll.NeedsTerm = true
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", rel)
	cmdline := m.L.CurrentBin() + " install --from " + rel
	if code != exitEnrollPending || stderr != "" || !strings.Contains(out, "\n    "+cmdline+"\n") || strings.Contains(out, "lem install:") {
		t.Fatalf("exit %d\nstdout:\n%s\nstderr:\n%s", code, out, stderr)
	}
	m.Enroll.NeedsTerm = false
	args := strings.Fields(cmdline)[1:]
	if code, out, stderr := lemWith(fakeDeps(m), args...); code != 0 || m.Sys.Running() != "0.1.0" {
		t.Fatalf("the printed command: exit %d\n%s\n%s", code, out, stderr)
	}
}

// install.sh hands a line's token over in the environment; lem install enrolls with it and no
// terminal, and the token stays out of what it prints.
func TestInstallWithALine(t *testing.T) {
	m := installtest.NewMachine(t)
	m.Enroll.NeedsTerm = true
	tok := "lem1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	m.Env[tokenEnv] = tok
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", rel)
	if code != 0 || len(m.Enroll.Tokens) != 1 || m.Enroll.Tokens[0] != tok || m.Sys.Running() != "0.1.0" {
		t.Fatalf("exit %d, tokens %v\n%s\n%s", code, m.Enroll.Tokens, out, stderr)
	}
	if strings.Contains(out+stderr+m.Lines(), tok) {
		t.Fatal("the token was printed")
	}
	if code, _, stderr := lemWith(fakeDeps(m), "install", "--release-dir", rel, "--no-enroll"); code != 2 || !strings.Contains(stderr, "--no-enroll cannot be combined") {
		t.Fatalf("--no-enroll with a token: %d %q", code, stderr)
	}
}

func TestEngineRunExits4OnANewerEnrollment(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	if err := d.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	newer := []byte(`{"schema":2,"cp_origin":"https://lem.example","added_in_v2":[]}`)
	if err := d.WriteFile(devstate.EnrollmentFile, newer); err != nil {
		t.Fatal(err)
	}
	code, _, stderr := lem(t, "engine", "run")
	if code != 4 || !strings.Contains(stderr, "run lem update") { // 4 is in the unit's RestartPreventExitStatus
		t.Fatalf("engine run: %d %q", code, stderr)
	}
	if b, _ := os.ReadFile(filepath.Join(path, devstate.EnrollmentFile)); !bytes.Equal(b, newer) {
		t.Fatal("the newer enrollment.json was rewritten")
	}
	if _, err := os.Stat(filepath.Join(path, "state.json")); err == nil {
		t.Fatal("state.json was created")
	}
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "newer engine") {
		t.Fatalf("status: %d %q", code, out)
	}
}

func TestVersion(t *testing.T) {
	stateHome(t)
	code, out, _ := lem(t, "version")
	if code != 0 || !strings.HasPrefix(out, "lem unknown (commit unknown)") || !strings.Contains(out, "release keys:") {
		t.Fatalf("%d %q", code, out)
	}
	_, keys, _ := lem(t, "version", "--keys")
	if got := strings.Fields(keys); !slices.Equal(got, release.Pinned().IDs()) && !(len(got) == 0 && len(release.Pinned().IDs()) == 0) {
		t.Fatalf("--keys %q", keys)
	}
	_, offered, _ := lem(t, "version", "--protocol")
	if !strings.HasPrefix(offered, "1\n") || !strings.HasSuffix(offered, fmt.Sprintf("\n%d\n", wire.NewestOffered)) {
		t.Fatalf("--protocol %q", offered)
	}
	_, formats, _ := lem(t, "version", "--formats")
	// state stays 1, what every engine writes and the consent compares;
	// statereads is 4 (the access between machines), what the rollback floor reads.
	if formats != "format enrollment 1\nformat install 1\nformat lock 1\nformat lockreads 3\nformat state 1\nformat statereads 4\n" {
		t.Fatalf("--formats %q", formats)
	}
	m, err := release.ParseManifest([]byte("lem-release v2\nversion 0.1.0\ncommit " + strings.Repeat("a", 40) + "\ndate 2026-11-28\n" + formats +
		"file " + strings.Repeat("0", 64) + " 1 lem_0.1.0_linux_amd64.tar.gz\n"))
	if err != nil || len(m.Formats) != 6 {
		t.Fatalf("the format lines do not parse: %v", err)
	}
	if n, _ := m.Schema("state"); n != 1 {
		t.Fatalf("format state %d", n)
	}
	if n, _ := m.Reads("state"); n != 4 {
		t.Fatalf("reads state %d", n)
	}
	if n, _ := m.Reads("lock"); n != 3 {
		t.Fatalf("reads lock %d", n)
	}
	if code, _, _ := lem(t, "version", "--bogus"); code != 2 {
		t.Fatal("version --bogus")
	}
}

// Made absolute, the installer recognises its own staging directory and does not
// clean it away before the tarball is copied.
func TestRelativeReleaseDir(t *testing.T) {
	m := installtest.NewMachine(t)
	staging := filepath.Join(m.L.Lib(), ".staging-abc123")
	if _, err := releasetest.Write(staging, m.Key, releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, ".lem-staging"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(m.L.Lib())
	if code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", ".staging-abc123", "--cp", "https://cp.example"); code != 0 {
		t.Fatalf("exit %d\n%s\n%s", code, out, stderr)
	}
	if _, err := os.Stat(staging); !os.IsNotExist(err) {
		t.Fatalf("install.sh's staging directory was not removed after the install: %v", err)
	}
	if m.Sys.Running() != "0.1.0" {
		t.Fatal("not installed")
	}
}

// Their init panics at run time too; this catches it at build time.
func TestTestHelpersAreNotInTheBinary(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "-f", "{{.ImportPath}}", ".").Output()
	if err != nil {
		t.Fatalf("go list: %v", err)
	}
	deps := strings.Fields(string(out))
	if !slices.Contains(deps, "github.com/lem-app/lem/internal/install") {
		t.Fatalf("go list -deps did not list the installer: %v", deps)
	}
	for _, d := range deps {
		if strings.HasSuffix(d, "/releasetest") || strings.HasSuffix(d, "/installtest") || strings.HasSuffix(d, "/holdertest") {
			t.Errorf("the lem binary depends on %s", d)
		}
	}
}

// As root, a line's token is never used: Lem installs for one user, and a token spent under root
// would give root's machine to the browser that made the line.
func TestInstallWithALineAsRoot(t *testing.T) {
	m := installtest.NewMachine(t)
	m.Env[tokenEnv] = "lem1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	root := func(in io.Reader, out io.Writer, cmd string) (*installDeps, error) {
		d, err := fakeDeps(m)(in, out, cmd)
		if d != nil {
			d.euid = 0
		}
		return d, err
	}
	code, out, stderr := lemWith(root, "install", "--release-dir", rel)
	if code == 0 || !strings.Contains(out+stderr, "refuses to run as root") || len(m.Enroll.Tokens) != 0 || m.Sys.Running() != "" {
		t.Fatalf("exit %d, tokens %v\n%s\n%s", code, m.Enroll.Tokens, out, stderr)
	}
}
