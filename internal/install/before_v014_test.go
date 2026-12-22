// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"maps"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release"
)

// grammarV1 turns version v's directory into one of a release from before v0.1.4: a v1 manifest, and
// the engine's unit under the name it had then.
func grammarV1(t *testing.T, m *installtest.Machine, v string) {
	t.Helper()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	man, unit, agent := lib(m, v+"/lem-release.txt"), lib(m, v+"/units/lem-engine.service"), lib(m, v+"/units/lem-agent.service")
	b, err := os.ReadFile(man)
	must(err)
	old := strings.Replace(string(b), "lem-release v3\n", "lem-release v1\n", 1)
	must(os.WriteFile(man, []byte(old), 0o644))
	must(os.Rename(unit, agent))
	rec, err := os.ReadFile(lib(m, "install.json"))
	must(err)
	was, is := sha256.Sum256(b), sha256.Sum256([]byte(old))
	out := string(rec)
	for from, to := range map[string]string{hex.EncodeToString(was[:]): hex.EncodeToString(is[:]), unit: agent} {
		if !strings.Contains(out, from) {
			t.Fatalf("install.json does not name %s", from)
		}
		out = strings.ReplaceAll(out, from, to)
	}
	must(os.WriteFile(lib(m, "install.json"), []byte(out), 0o600))
}

// Its engine runs under a unit this installer does not know, which would go on beside the new one.
func TestUpdateFromBeforeV014Refused(t *testing.T) {
	m := installed(t, "0.1.0")
	grammarV1(t, m, "0.1.0")
	from := m.Release(spec("0.2.0"))
	snap, pid := m.Snapshot(), m.Sys.PID("lem-engine.service")
	for name, run := range map[string]func() error{
		"install": func() error { return m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}) },
		"update":  func() error { return m.Installer().Update(ctx, install.UpdateOptions{From: from}) },
	} {
		if err := run(); !errors.Is(err, release.ErrManifestOld) {
			t.Fatalf("%s: %v\n%s", name, err, m.Lines())
		}
		if !maps.Equal(snap, m.Snapshot()) || m.Sys.PID("lem-engine.service") != pid {
			t.Fatalf("%s: refused, and something changed: %v", name, m.Sys.Calls)
		}
	}
}

// A machine that came to its version from one before v0.1.4 still has that one's directory.
func TestUpdateRemovesTheVersionFromBeforeV014(t *testing.T) {
	m := installed(t, "0.1.0")
	for _, v := range []string{"0.2.0", "0.3.0"} {
		if v == "0.3.0" {
			grammarV1(t, m, "0.1.0")
		}
		if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec(v)), CP: cp}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
	}
	oneEngine(t, m, "0.3.0", "updated")
	if _, err := os.Lstat(lib(m, "0.1.0")); !os.IsNotExist(err) {
		t.Fatalf("0.1.0 is still there: %v\n%s", err, m.Lines())
	}
}
