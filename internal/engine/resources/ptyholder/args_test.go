// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"reflect"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

func TestLimitsCrossTheCommandLine(t *testing.T) {
	for _, lim := range []screen.Limits{{}, {Terminal: 16 << 20, Machine: 512 << 20}, {Machine: 64 << 20}} {
		got, rest, err := ParseArgs(append(LimitArgs(lim), "/run/x/holder.sock"))
		if err != nil || got != lim || !reflect.DeepEqual(rest, []string{"/run/x/holder.sock"}) {
			t.Errorf("%+v came back as %+v, %v, %v", lim, got, rest, err)
		}
	}
	for _, bad := range [][]string{{"--terminal-memory=0"}, {"--terminal-memory=lots"}, {"--machine-memory=-1"}, {"--other=1", "sock"}} {
		if _, _, err := ParseArgs(bad); err == nil {
			t.Errorf("%v was taken", bad)
		}
	}
}
