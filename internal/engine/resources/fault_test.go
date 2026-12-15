// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The switch that takes a control away is linked into the engine. A binary that is not a
// test's is built here and asks for each fault: it must be refused before anything is set.
// Without the check in PlantFault this program prints "planted".
func TestPlantFaultRefusesInAProgramThatIsNoTest(t *testing.T) {
	parallel(t)
	bin := filepath.Join(t.TempDir(), "plantfault")
	if out, err := exec.Command("go", "build", "-o", bin, "./testdata/plantfault").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	out, err := exec.Command(bin).CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 3 || !strings.Contains(string(out), "refused: resources: PlantFault outside a test") || strings.Contains(string(out), "planted") {
		t.Fatalf("a program that is no test planted a fault: %v\n%s", err, out)
	}
}

// In a test it takes the control from the manager it is asked of, and from no other.
func TestPlantFaultIsOneManagers(t *testing.T) {
	parallel(t)
	a, b := &Manager{}, &Manager{}
	a.PlantFault(FaultViewCanType)
	if !a.hooks.viewAsTypist || a.hooks.noCopyPolicy || b.hooks.viewAsTypist || b.hooks.noCopyPolicy {
		t.Fatalf("planted in one manager: %+v, the other %+v", a.hooks, b.hooks)
	}
}
