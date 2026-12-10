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

package wire

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const root = "../../.."

type vcase struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	JSON string `json:"json"`
	OK   bool   `json:"ok"`
	// Version, on an operation document only, is the control version it
	// is checked at (the carrying session's); 0: none, the newest.
	Version int `json:"version"`
}

func loadCases(t testing.TB, channel string) []vcase {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", channel+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Channel string  `json:"channel"`
		Cases   []vcase `json:"cases"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if f.Channel != channel || len(f.Cases) == 0 {
		t.Fatalf("%s: bad vector file", channel)
	}
	return f.Cases
}

// validateCase is what an implementation decides for a vector.
func validateCase(channel string, c vcase) (string, error) {
	if c.Version != 0 {
		if channel != ChanOperation {
			return "", errAt(channel, "a vector version on a channel whose messages carry v")
		}
		return ValidateOperationAt([]byte(c.JSON), c.Version)
	}
	name := ""
	if channel == ChanHTTP {
		name = c.Name
	}
	return Validate(channel, name, []byte(c.JSON))
}

// TestVectors: every golden example is accepted or refused as it says,
// and every accepted one decodes into its Go type and encodes back to the
// same bytes.
func TestVectors(t *testing.T) {
	for _, ch := range Contract().Channels {
		seen := map[string]bool{}
		for _, c := range loadCases(t, ch.Name) {
			got, err := validateCase(ch.Name, c)
			if c.OK != (err == nil) {
				t.Errorf("%s/%s: ok=%v, Validate: %v", ch.Name, c.ID, c.OK, err)
				continue
			}
			if !c.OK {
				continue
			}
			if got != c.Name {
				t.Errorf("%s/%s: decoded as %q, want %q", ch.Name, c.ID, got, c.Name)
			}
			seen[c.Name] = true
			name := ""
			if ch.Name == ChanHTTP {
				name = c.Name
			}
			v, err := Decode(ch.Name, name, []byte(c.JSON))
			if err != nil {
				t.Errorf("%s/%s: Decode: %v", ch.Name, c.ID, err)
				continue
			}
			b, err := reencode(ch.Name, v)
			if err != nil {
				t.Errorf("%s/%s: Encode: %v", ch.Name, c.ID, err)
				continue
			}
			if !bytes.Equal(b, []byte(c.JSON)) {
				t.Errorf("%s/%s: round trip\n got %s\nwant %s", ch.Name, c.ID, b, c.JSON)
			}
		}
		for _, m := range ch.Messages {
			if !seen[m.Name] {
				t.Errorf("%s/%s: no accepted example", ch.Name, m.Name)
			}
		}
	}
}

// TestTypesMatchSchema: every schema message has a Go type and vice
// versa, and member names, optionality and nested objects agree.
func TestTypesMatchSchema(t *testing.T) {
	n := 0
	for _, ch := range Contract().Channels {
		for _, m := range ch.Messages {
			typ, ok := registry[key{ch.Name, m.Name}]
			if !ok {
				t.Errorf("%s/%s: no Go type", ch.Name, m.Name)
				continue
			}
			n++
			fields := m.AllFields()
			if ch.Discriminator != "" {
				fields = append(append([]Field{{Name: ch.Discriminator, Spec: &Spec{Type: "string"}}}, ch.Envelope...), fields...)
			}
			checkStruct(t, ch.Name+"/"+m.Name, typ, fields, goOptional(m))
		}
	}
	if n != len(registry) {
		t.Errorf("%d registered types, %d schema messages", len(registry), n)
	}
}

// goOptional: a member Go may omit is optional in the message, or absent
// from, or optional in, at least one variant.
func goOptional(m *Message) map[string]bool {
	opt := map[string]bool{}
	for k := range m.Optional {
		opt[k] = true
	}
	for _, v := range m.Variants {
		in := map[string]bool{}
		for _, f := range v.Fields {
			in[f.Name] = !v.Optional[f.Name]
		}
		for _, f := range m.AllFields() {
			if req, ok := in[f.Name]; (!ok || !req) && !contains(m.Fields, f.Name) {
				opt[f.Name] = true
			}
		}
	}
	return opt
}

func contains(fs []Field, name string) bool {
	for _, f := range fs {
		if f.Name == name {
			return true
		}
	}
	return false
}

// S5: plain encoding/json into any message type fails; only Decode fills
// them.
func TestPlainUnmarshalRefused(t *testing.T) {
	for k, typ := range registry {
		v := reflect.New(typ).Interface()
		if err := json.Unmarshal([]byte(`{"v":7,"type":"hello_ack","CID":"x","extra":1}`), v); err == nil {
			t.Errorf("%s/%s: json.Unmarshal succeeded", k.channel, k.name)
		}
	}
	raw := []byte(`{"type":"lease.extend","v":1,"id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","cid":"` + strings.Repeat("A", 22) + `"}`)
	if _, err := Decode(ChanControl, "", raw); err != nil {
		t.Fatalf("Decode refused a valid message: %v", err)
	}
}

// The Go HTTP body caps (4 KiB) are below the channel cap, so a body that
// is valid but padded with whitespace past 4 KiB tests the body cap alone.
func TestHTTPBodyCap(t *testing.T) {
	body := `{"user_code":"BCDFGHJK"` + strings.Repeat(" ", 4096) + `}`
	if _, err := Validate(ChanHTTP, "enrollment.lookup.request", []byte(body)); err == nil {
		t.Fatal("a 4 KiB+ lookup body was accepted")
	}
	if _, err := Validate(ChanHTTP, "enrollment.lookup.request", []byte(`{"user_code":"BCDFGHJK"   }`)); err != nil {
		t.Fatalf("a small padded body was refused: %v", err)
	}
}

type goField struct {
	name      string
	omitempty bool
	typ       reflect.Type
}

func jsonFields(t reflect.Type) []goField {
	var out []goField
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if f.Anonymous {
			out = append(out, jsonFields(f.Type)...)
			continue
		}
		tag := f.Tag.Get("json")
		name, opts, _ := strings.Cut(tag, ",")
		if name == "-" {
			continue
		}
		out = append(out, goField{name: name, omitempty: strings.Contains(opts, "omitempty"), typ: f.Type})
	}
	return out
}

func checkStruct(t *testing.T, where string, typ reflect.Type, fields []Field, optional map[string]bool) {
	t.Helper()
	gf := jsonFields(typ)
	byName := map[string]goField{}
	for _, f := range gf {
		byName[f.name] = f
	}
	if len(gf) != len(fields) {
		t.Errorf("%s: Go has %d members, schema %d", where, len(gf), len(fields))
	}
	for _, f := range fields {
		g, ok := byName[f.Name]
		if !ok {
			t.Errorf("%s: schema member %q missing in Go", where, f.Name)
			continue
		}
		if optional[f.Name] && !g.omitempty && g.typ.Kind() != reflect.Pointer {
			t.Errorf("%s.%s: optional in the schema, always sent by Go", where, f.Name)
		}
		if !optional[f.Name] && g.omitempty {
			t.Errorf("%s.%s: required in the schema, omitempty in Go", where, f.Name)
		}
		sp := Contract().Resolve(f.Spec)
		gt := g.typ
		for gt.Kind() == reflect.Pointer {
			gt = gt.Elem()
		}
		if sp.Type == "object" && len(sp.OneOf) == 0 && gt.Kind() == reflect.Struct && gt != reflect.TypeOf(ListenerUID{}) {
			checkStruct(t, where+"."+f.Name, gt, sp.Fields, sp.Optional)
		}
		if sp.Type == "array" && gt.Kind() == reflect.Slice {
			it := Contract().Resolve(sp.Items)
			if it.Type == "object" && len(it.OneOf) == 0 && gt.Elem().Kind() == reflect.Struct {
				checkStruct(t, where+"."+f.Name+"[]", gt.Elem(), it.Fields, it.Optional)
			}
		}
	}
}

// TestWorkspaceStateMatchesSchema: workspace_state and workspace_pane are
// one_of, which TestTypesMatchSchema does not descend into, so each
// alternative is checked here: version 1 against WorkspaceState's own
// members, version 2 against v and WorkspaceStateV2's (ADR-0015 §4.2),
// and both pane kinds against WorkspacePane.
func TestWorkspaceStateMatchesSchema(t *testing.T) {
	sp := Contract().Resolve(&Spec{Ref: "workspace_state"})
	if len(sp.OneOf) != 2 {
		t.Fatalf("workspace_state: %d alternatives, want versions 1 and 2", len(sp.OneOf))
	}
	v1, v2 := Contract().Resolve(sp.OneOf[0]), Contract().Resolve(sp.OneOf[1])
	checkStruct(t, "workspace_state v1", reflect.TypeOf(WorkspaceState{}), v1.Fields, v1.Optional)
	checkStruct(t, "workspace_state v2", reflect.TypeOf(workspaceV2{}), v2.Fields, v2.Optional)
	for i, a := range Contract().Resolve(&Spec{Ref: "workspace_pane"}).OneOf {
		a = Contract().Resolve(a)
		checkStruct(t, fmt.Sprintf("workspace_pane[%d]", i), reflect.TypeOf(WorkspacePane{}), a.Fields, a.Optional)
	}
}

// Version 2 round-trips through the Go type, and the two versions are
// encoded apart: a version-2 state carries none of version 1's members,
// and its pane list is never null.
func TestWorkspaceStateVersions(t *testing.T) {
	zero := 0
	two := WorkspaceState{V: 2, V2: &WorkspaceStateV2{
		Workspaces: []WorkspaceItem{{ID: "ws_000001"}},
		Cells: []WorkspaceCell{{Workspace: 0, Weight: 10000, Split: "row"},
			{Workspace: 0, Parent: &zero, Weight: 5000}, {Workspace: 0, Parent: &zero, Weight: 5000}},
	}}
	b, err := json.Marshal(two)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"v":2,"workspaces":[{"id":"ws_000001"}],"panes":[],"cells":[{"workspace":0,"weight":10000,"split":"row"},` +
		`{"workspace":0,"parent":0,"weight":5000},{"workspace":0,"parent":0,"weight":5000}]}`
	if string(b) != want {
		t.Fatalf("version 2:\n got %s\nwant %s", b, want)
	}
	var back WorkspaceState
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	two.V2.Panes = []WorkspacePane{}
	if !reflect.DeepEqual(back, two) {
		t.Fatalf("version 2 read back: %+v", back)
	}
	if _, err := json.Marshal(WorkspaceState{V: 2}); err == nil {
		t.Fatal("version 2 without its document was encoded")
	}
	one := WorkspaceState{V: 1, Tabs: []WorkspaceTab{}, Layout: "single", Panes: []string{"", ""}}
	if b, err := json.Marshal(one); err != nil || string(b) != `{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}` {
		t.Fatalf("version 1: %s %v", b, err)
	}
}

func TestCatalogueIsCurrent(t *testing.T) {
	got, err := os.ReadFile(filepath.Join(root, "docs", "protocol", "messages.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, Catalogue()) {
		t.Fatal("docs/protocol/messages.md differs from the schema; run go run ./internal/protocol/wire/gen -root .")
	}
}

// The not_found body is one fixed byte string: an unknown resource and an
// unauthorised one cannot be told apart, and there is no forbidden code.
func TestProblemNotFoundIsFixed(t *testing.T) {
	p, err := NewProblem("not_found")
	if err != nil {
		t.Fatal(err)
	}
	b, err := Encode(ChanHTTP, p)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"type":"about:blank","title":"Not found","status":404,"code":"not_found"}` {
		t.Fatalf("not_found body %s", b)
	}
	if _, err := NewProblem("forbidden"); err == nil {
		t.Fatal("a forbidden problem exists")
	}
	for code, p := range problems {
		if _, err := Encode(ChanHTTP, p); err != nil {
			t.Errorf("%s: %v", code, err)
		}
	}
}

func TestEncodeRefusesInvalid(t *testing.T) {
	if _, err := Encode(ChanControl, LeaseExtend{CID: "short"}); err == nil {
		t.Fatal("encoded an invalid cid")
	}
	if _, err := Encode(ChanControl, FrameReady{}); err == nil {
		t.Fatal("encoded a frame message on the control channel")
	}
	if _, err := Encode(ChanControl, PolicyRevoke{Envelope: Envelope{ID: "01JDX5Q0Z8K3M4N5P6R7S8T9AA"}}); err == nil {
		t.Fatal("encoded a nil permit_ids as null")
	}
}

func TestUserCode(t *testing.T) {
	for in, want := range map[string]string{"bcdf-ghjk": "BCDFGHJK", " BCDF GHJK ": "BCDFGHJK", "bcdfghjk": "BCDFGHJK"} {
		if got, err := NormalizeUserCode(in); err != nil || got != want {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
	for _, in := range []string{"BCDFGHJ", "BCDFGHJKL", "BCDFGHJA", "BCDF\tGHJK", "BCDFGHJK", "BCDFGHJ1"} {
		if _, err := NormalizeUserCode(in); err == nil {
			t.Errorf("%q accepted", in)
		}
	}
	if FormatUserCode("BCDFGHJK") != "BCDF-GHJK" {
		t.Fatal("format")
	}
}

// IdP names are sanitised, not refused: refused characters dropped, the
// result cut at a character boundary, and then valid text.
func TestSanitizeText(t *testing.T) {
	for in, want := range map[string]string{
		"Ada Lovelace": "Ada Lovelace",
		"\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645": "\u0645\u06cc\u062e\u0648\u0627\u0647\u0645", // ZWNJ dropped
		"A\u001b[31mB\u202e":         "A[31mB",
		"\U0001f469\u200d\U0001f4bb": "\U0001f469\U0001f4bb",
		"bad\xffutf8":                "badutf8",
	} {
		got := SanitizeText(in, 128)
		if got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
		if got != "" && checkFormat("text", got) != nil {
			t.Errorf("%q: sanitised text still refused", in)
		}
	}
	if got := SanitizeText("\u00e9\u00e9\u00e9", 5); got != "\u00e9\u00e9" {
		t.Errorf("cut inside a character: %q", got)
	}
}
