// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func lem(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := run(args, strings.NewReader(""), &out, &errb)
	return code, out.String(), errb.String()
}

func stateHome(t *testing.T) string {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("non-root only")
	}
	home := t.TempDir()
	t.Setenv("XDG_STATE_HOME", home)
	// lem status reads the installation, and tlstrust looks for
	// ~/.config/lem/ca.pem.
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	return filepath.Join(home, "lem")
}

func TestOnlyTheAlphaCommands(t *testing.T) {
	stateHome(t)
	for _, args := range [][]string{
		nil, {"serve"}, {"connect", "x"}, {"share"}, {"link"}, {"grant"}, {"cp", "a", "b"},
		{"devices"}, {"engine"}, {"engine", "start"}, {"status", "extra"},
		{"agent"}, {"agent", "start"}, {"agent", "run", "x"}, // only the hidden alias below (legacy.go)
	} {
		if code, _, stderr := lem(t, args...); code != 2 || !strings.Contains(stderr, "lem enroll") {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if code, out, _ := lem(t, "version"); code != 0 || !strings.HasPrefix(out, "lem ") {
		t.Fatalf("version: %d %q", code, out)
	}
}

func TestEnrollRefusesUnattendedWithoutBothFlags(t *testing.T) {
	path := stateHome(t)
	for _, args := range [][]string{
		{"enroll", "--cp", "https://lem.example"},
		{"enroll", "--cp", "https://lem.example", "--expect-issuer", "https://accounts.google.com"},
		{"enroll", "--cp", "https://lem.example", "--expect-account", "a@example.com"},
	} {
		code, _, stderr := lem(t, args...)
		if code != 2 || !strings.Contains(stderr, "--expect-issuer and --expect-account") {
			t.Errorf("%v: exit %d, %q", args, code, stderr)
		}
	}
	if _, err := os.Stat(filepath.Join(path, devstate.KeyFile)); err == nil {
		t.Fatal("a key was made")
	}
	code, out, stderr := lem(t, "enroll")
	if code != 2 || !strings.Contains(out, "Enrolling this machine to https://app.lem.gg, the hosted service") ||
		!strings.Contains(stderr, "--expect-issuer and --expect-account") {
		t.Fatalf("enroll without --cp: exit %d, %q, %q", code, out, stderr)
	}
	if _, err := os.Stat(filepath.Join(path, devstate.KeyFile)); err == nil {
		t.Fatal("a key was made")
	}
}

// The default is the one constant a fork changes.
func TestEnrollOrigin(t *testing.T) {
	if enroll.DefaultCPOrigin != "https://app.lem.gg" {
		t.Fatalf("the default is %s", enroll.DefaultCPOrigin)
	}
	for in, want := range map[string]string{
		"":                     "https://app.lem.gg",
		"https://lem.example":  "https://lem.example",
		"https://lem.example/": "https://lem.example",
	} {
		got, line, err := enrollOrigin(in, "")
		if err != nil || got != want || !strings.Contains(line, want) {
			t.Errorf("%q: %q %q %v", in, got, line, err)
		}
	}
	for _, bad := range []string{"http://lem.example", "lem.example", "https://lem.example/x"} {
		if _, _, err := enrollOrigin(bad, ""); err == nil {
			t.Errorf("%q accepted", bad)
		}
		if _, _, err := enrollOrigin("", bad); err == nil {
			t.Errorf("%q, kept, accepted", bad)
		}
	}
}

func TestStatusAndEngineBeforeEnrollment(t *testing.T) {
	stateHome(t)
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "not enrolled") {
		t.Fatalf("status: %d %q", code, out)
	}
	if code, _, stderr := lem(t, "engine", "run"); code != 1 || !strings.Contains(stderr, "identity.key") {
		t.Fatalf("engine run: %d %q", code, stderr)
	}
}

// The pre-v0.1.4 unit runs `lem agent run` with current/lem, so it starts
// this binary between the update's switch and that unit's retirement
// (legacy.go; delete after v0.2).
func TestLegacyAgentRunIsEngineRun(t *testing.T) {
	stateHome(t)
	code, _, stderr := lem(t, "agent", "run")
	if code != 1 || !strings.Contains(stderr, "identity.key") {
		t.Fatalf("agent run: %d %q", code, stderr)
	}
	if !strings.Contains(stderr, "started by the engine's unit from before v0.1.4") || !strings.Contains(stderr, "run the installer again") {
		t.Fatalf("agent run does not say why or what to do: %q", stderr)
	}
	if n := strings.Count(stderr, "before v0.1.4"); n != 1 {
		t.Fatalf("said %d times: %q", n, stderr)
	}
	_, _, engineErr := lem(t, "engine", "run")
	if strings.Contains(engineErr, "before v0.1.4") {
		t.Fatalf("engine run says it too: %q", engineErr)
	}
	_, help, _ := lem(t, "help")
	_, _, usage := lem(t)
	if strings.Contains(help+usage, "agent") {
		t.Fatal("the alias is in the usage or the help")
	}
}

func TestEngineRefusesToRunAsRoot(t *testing.T) {
	path := stateHome(t)
	geteuid = func() int { return 0 }
	t.Cleanup(func() { geteuid = os.Geteuid })
	code, _, stderr := lem(t, "engine", "run")
	if code != 1 || !strings.Contains(stderr, "refusing to run as root") {
		t.Fatalf("engine run as root: want exit 1 refusing root, got %d %q", code, stderr)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("engine run as root touched the state directory %s: %v", path, err)
	}
}

func TestEngineRefusesALooseKey(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	if err := d.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(path, devstate.KeyFile), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := lem(t, "engine", "run"); code != 1 || !strings.Contains(stderr, "0644") {
		t.Fatalf("engine run with a 0644 key: %d %q", code, stderr)
	}
}

func TestStatusShowsEnrollmentAndControlState(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	_ = d.SaveKey(k)
	pub := k.Public()
	if err := d.SaveEnrollment(&devstate.Enrollment{
		CPOrigin: "https://lem.example", MachineID: "m_1", KeyVersion: 1,
		Owner:           devstate.Owner{Iss: "https://lem.example", Sub: "u_1", Ten: "t_1"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(pub[:])}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
	}); err != nil {
		t.Fatal(err)
	}
	code, out, _ := lem(t, "status")
	if code != 0 || !strings.Contains(out, "m_1") || !strings.Contains(out, k.Fingerprint()) || !strings.Contains(out, "never run") {
		t.Fatalf("%d %q", code, out)
	}
	// Nobody is approved yet, and status says what to run.
	if !strings.Contains(out, "approved:       none") || !strings.Contains(out, "lem approve") {
		t.Fatalf("status with no approved browser: %q", out)
	}
	dev := devicetest.New()
	if err := d.SaveTrust(devstate.NewTrust("m_1", dev.Chain, map[protocol.DeviceID]string{dev.ID: "Firefox on Linux"})); err != nil {
		t.Fatal(err)
	}
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "approved:       Firefox on Linux ("+dev.ID.Fingerprint()+")\n") {
		t.Fatalf("status with an approved browser: %q", out)
	}
	// A second browser the first added is listed too, and a fork the engine recorded is said
	// in words a person cannot miss.
	second := devicetest.NewKey()
	dev.Add(second)
	two := devstate.NewTrust("m_1", dev.Chain, map[protocol.DeviceID]string{dev.ID: "Firefox on Linux"})
	if err := d.SaveTrust(two); err != nil {
		t.Fatal(err)
	}
	want := "approved:       Firefox on Linux (" + dev.ID.Fingerprint() + "), a browser (" + second.ID.Fingerprint() + ")\n"
	if _, out, _ := lem(t, "status"); !strings.Contains(out, want) {
		t.Fatalf("status with two approved browsers: %q", out)
	}
	two.SawFork(devstate.TrustFork{At: 1, Seq: 1, Theirs: protocol.EncodeBase64URL(make([]byte, 32)), By: protocol.EncodeBase64URL(second.ID[:])})
	if err := d.SaveTrust(two); err != nil {
		t.Fatal(err)
	}
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "ROSTER FORK") {
		t.Fatalf("status after a recorded fork: %q", out)
	}
	// A roster pinned for another enrollment admits nobody, and status does not show it as approved.
	if err := d.SaveTrust(devstate.NewTrust("m_2", dev.Chain, nil)); err != nil {
		t.Fatal(err)
	}
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "approved:       none") {
		t.Fatalf("status with another enrollment's roster: %q", out)
	}
	_ = d.SaveStatus(devstate.Status{PID: os.Getpid(), Control: devstate.ControlConnected, Connections: 2})
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "control channel: connected") || !strings.Contains(out, "connections:     2") ||
		!strings.Contains(out, fmt.Sprintf("engine: pid %d\n", os.Getpid())) {
		t.Fatalf("%q", out)
	}
	_ = d.SaveStatus(devstate.Status{PID: 1 << 30, Control: devstate.ControlConnected})
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "not running") {
		t.Fatalf("a dead pid shown as connected: %q", out)
	}
	for _, c := range []string{devstate.ControlConnected, devstate.ControlStopped, devstate.ControlRevoked} {
		_ = d.SaveStatus(devstate.Status{PID: 1 << 30, Control: c})
		_, out, _ := lem(t, "status")
		if strings.Contains(out, fmt.Sprintf("engine: pid %d", 1<<30)) || !strings.Contains(out, fmt.Sprintf("engine: not running (pid %d was the last run's)", 1<<30)) {
			t.Fatalf("%s: a dead pid shown as the engine's: %q", c, out)
		}
	}
}

func TestEnrollPrintsNoRawControlPlaneText(t *testing.T) {
	stateHome(t)
	mux := http.NewServeMux()
	var origin string
	mux.HandleFunc("POST /v1/enrollments", func(w http.ResponseWriter, r *http.Request) {
		b, _ := wire.Encode(wire.ChanHTTP, wire.EnrollmentStartResponse{
			EnrollmentID: "enr_1", DeviceCode: protocol.EncodeBase64URL(make([]byte, 32)),
			UserCode: "BCDFGHJK", VerificationURI: origin + "/enroll",
			EnrollChallenge: protocol.EncodeBase64URL(make([]byte, 32)), ExpiresIn: 600, Interval: 1,
		})
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write(b)
	})
	mux.HandleFunc("POST /v1/enrollments/exchange", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"enrollment_id":"enr_1","\u001b]0;pwned\u0007\u001b[2J":1,` +
			`"approver":{"name":"A","email":"a@example.com","email_verified":true,"issuer":"https://accounts.google.com"},` +
			`"tenant":{"id":"t","name":"T"},"owner_user_id":"u"}`))
	})
	srv := httptest.NewTLSServer(mux)
	defer srv.Close()
	origin = srv.URL
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(tlstrust.CAFileEnv, ca)
	code, out, stderr := lem(t, "enroll", "--cp", origin, "--expect-issuer", "https://accounts.google.com", "--expect-account", "a@example.com")
	if code != 1 || !strings.Contains(stderr, "unknown member") {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	if strings.ContainsAny(stderr+out, "\x1b\x07") {
		t.Fatalf("raw control characters printed: %q", stderr)
	}
}

func TestStatusAndEngineRunForAHostileOrRevokedState(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	_ = d.SaveKey(k)
	pub := k.Public()
	if err := d.SaveEnrollment(&devstate.Enrollment{
		CPOrigin: "https://lem.example", MachineID: "m_1", KeyVersion: 1,
		Owner:           devstate.Owner{Iss: "https://lem.example", Sub: "u_1", Ten: "t_1"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(pub[:])}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.WriteFile(devstate.StatusFile, []byte(`{"pid":1,"control":"disconnected","since":0,"last_error":"close 4000 \u001b]0;pwned\u0007\u001b[2J","connections":0}`)); err != nil {
		t.Fatal(err)
	}
	_, out, _ := lem(t, "status")
	if !strings.Contains(out, "close 4000") || strings.ContainsAny(out, "\x1b\x07") {
		t.Fatalf("%q", out)
	}
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	saved := releaseVersion
	t.Cleanup(func() { releaseVersion = saved })
	for v, line := range map[string]string{
		"v0.2.3":      "curl -fsSL https://lem.gg/install.sh | sh\n",
		"v0.2.3-rc.2": "curl -fsSL https://lem.gg/install.sh | sh -s -- --version v0.2.3-rc.2\n",
	} {
		releaseVersion = func() string { return v }
		if _, out, _ := lem(t, "status"); !strings.Contains(out, "REMOVED") || !strings.Contains(out, line) {
			t.Fatalf("%s, status: %q", v, out)
		}
		code, _, stderr := lem(t, "engine", "run")
		if code != exitRevoked || !strings.Contains(stderr, line) {
			t.Fatalf("%s, engine run on a revoked machine: %d %q", v, code, stderr)
		}
		if code, _, stderr := lem(t, "enroll", "--expect-issuer", "https://accounts.google.com", "--expect-account", "a@example.com"); code != 1 || !strings.Contains(stderr, line) {
			t.Fatalf("%s, enroll on a revoked machine: %d %q", v, code, stderr)
		}
	}
}

func TestApproveCommand(t *testing.T) {
	stateHome(t)
	for _, args := range [][]string{{"approve"}, {"approve", "a", "b"}, {"approve", "--replace", "--expect-key", "AAAA", "lem1_x"}} {
		if code, _, stderr := lem(t, args...); code != 2 || !strings.Contains(stderr, "lem approve") {
			t.Errorf("%v: exit %d %q", args, code, stderr)
		}
	}
	if code, _, stderr := lem(t, "approve", "lem1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"); code != 1 || !strings.Contains(stderr, "not enrolled") {
		t.Fatalf("approve before enroll: %d %q", code, stderr)
	}
}
