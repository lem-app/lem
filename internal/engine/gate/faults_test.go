// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// Whether the tests see a fault: each one of testdata/faults.json is put in the source, and the test it names
// has to go red. web/dashboard/scripts/faults.mjs does the same for the page.
func TestFaultsAreSeen(t *testing.T) {
	if testing.Short() {
		t.Skip("builds this package once for each fault")
	}
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command here")
	}
	b, err := os.ReadFile(filepath.Join("testdata", "faults.json"))
	var faults []struct{ ID, File, Find, Put, Test string }
	if err != nil || json.Unmarshal(b, &faults) != nil || len(faults) == 0 {
		t.Fatalf("testdata/faults.json: %v", err)
	}
	for _, f := range faults {
		t.Run(f.ID, func(t *testing.T) {
			t.Parallel()
			src, err := os.ReadFile(f.File)
			if err != nil {
				t.Fatal(err)
			}
			if n := strings.Count(string(src), f.Find); n != 1 {
				t.Fatalf(`its "Find" is %d times in %s. Write it anew, so that the same thing goes wrong.`, n, f.File)
			}
			path, err := filepath.Abs(f.File)
			if err != nil {
				t.Fatal(err)
			}
			planted, overlay := filepath.Join(t.TempDir(), "planted.go"), filepath.Join(t.TempDir(), "overlay.json")
			over, err := json.Marshal(map[string]map[string]string{"Replace": {path: planted}})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(planted, []byte(strings.Replace(string(src), f.Find, f.Put, 1)), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(overlay, over, 0o600); err != nil {
				t.Fatal(err)
			}
			run := "^" + regexp.QuoteMeta(f.Test) + "$"
			if f.Test == "" {
				run = "Test[^F]"
			}
			out, err := exec.Command("go", "test", "-count=1", "-overlay", overlay, "-run", run, ".").CombinedOutput()
			red := regexp.MustCompile(`(?m)^--- FAIL: (\w+)`).FindAllStringSubmatch(string(out), -1)
			switch {
			case f.Test == "":
				t.Errorf(`it has no "Test" yet. These go red: %v`, red)
			case err == nil:
				t.Errorf("%s stays green with it, so nothing holds this any more.", f.Test)
			case len(red) == 0:
				t.Errorf("no test ran with it, which proves none:\n%s", out)
			}
		})
	}
}
