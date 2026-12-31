// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// TestMachinesForABrowser is no test of its own: e2e/tests/specs/machines.spec.ts runs it for as long as its page
// needs the control plane and the two machines of TestMachinesReachEachOther. It says where they are in one line, and
// then answers each line, a service and a machine, with what laptop's lem connect gives for it.
func TestMachinesForABrowser(t *testing.T) {
	dashboard := os.Getenv("LEM_PROBE_DASHBOARD")
	if dashboard == "" {
		t.Skip("e2e/tests/specs/machines.spec.ts runs it")
	}
	live.SupportedProto = append(live.SupportedProto, wire.VersionMachines)
	r := newMachinesRig(t, func(s *cptest.Setup) {
		s.Config.DashboardDir, s.Config.RuntimeDir = dashboard, os.Getenv("LEM_PROBE_RUNTIME")
	})
	laptop, devbox := r.enrolls("192.0.2.1"), r.enrolls("192.0.2.2")
	for m, alias := range map[*probedMachine]string{laptop: "laptop", devbox: "devbox"} {
		body, err := json.Marshal(map[string]string{"alias": alias})
		if err != nil {
			t.Fatal(err)
		}
		if resp := r.b.Do("POST", "/v1/machines/"+m.enr.MachineID+"/rename", body); resp.Status >= 300 {
			t.Fatalf("rename: %d %s", resp.Status, resp.Body)
		}
		m.starts(func(*state.State) {})
	}
	says := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Printf("machines: %s\n", b)
	}
	says(map[string]string{"front": r.front, "laptop": laptop.enr.MachineID, "devbox": devbox.enr.MachineID})
	for in := bufio.NewScanner(os.Stdin); in.Scan(); {
		service, machine, _ := strings.Cut(in.Text(), " ")
		var out bytes.Buffer
		ctx, done := context.WithTimeout(context.Background(), time.Minute)
		err := connector.Connect(ctx, laptop.connect, service, machine, strings.NewReader("select 1"), false, &out)
		done()
		said := map[string]string{"out": out.String()}
		if err != nil {
			said["error"] = err.Error()
		}
		says(said)
	}
}
