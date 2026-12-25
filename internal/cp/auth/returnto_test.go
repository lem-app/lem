// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The browser tests' control plane and the dashboard's tests take the rule from this file: one that goes
// back to more addresses than this one hides what is lost here.
func TestReturnToVectorIsTheRule(t *testing.T) {
	b, err := os.ReadFile("../../../protocol/vectors/return-to-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		MaxBytes int    `json:"max_bytes"`
		Pattern  string `json:"pattern"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if got := returnToRE.String(); v.Pattern != got {
		t.Errorf("pattern %q, the rule's is %q", v.Pattern, got)
	}
	longest := "/" + strings.Repeat("a", v.MaxBytes-1)
	if SafeReturnTo(longest) != longest || SafeReturnTo(longest+"a") != "/" {
		t.Errorf("max_bytes %d is not the longest address taken", v.MaxBytes)
	}
}
