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

// Command gen writes the wire contract's derived files:
//
//	protocol/vectors/wire/<channel>.json      golden examples, accept and reject
//	protocol/vectors/wire/terminal-history.json  terminal DAT tag 6, accept and reject
//	protocol/vectors/wire/terminal-size.json     terminal DAT tag 7, accept and reject
//	protocol/vectors/wire/workspace-v2.json      workspace_state v2, the CP's checks (ADR-0015 §4.3)
//	docs/protocol/messages.md                the message catalogue
//	internal/control/web/lem-wire-frame.js    the frame channel's contract, for frames
//
// Accepted examples are Go values encoded by wire.Encode, so the Go round
// trip reproduces them byte for byte. Rejects are derived from each
// accepted example and the schema (an unknown member, each required member
// removed, a case-folded duplicate, another version), plus hand-written
// cases. main_test.go fails if the committed files differ.
//
//	go run ./internal/protocol/wire/gen -root .
package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/lem-app/lem/internal/protocol/wire"
)

func main() {
	root := flag.String("root", ".", "repository root")
	flag.Parse()
	files, err := generate()
	if err != nil {
		log.Fatal(err)
	}
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		p := filepath.Join(*root, n)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			log.Fatal(err)
		}
		if err := os.WriteFile(p, files[n], 0o644); err != nil {
			log.Fatal(err)
		}
		fmt.Println("wrote", n)
	}
}

// Case is one golden example.
type Case struct {
	ID   string `json:"id"`
	Name string `json:"name"` // the message it is (ok) or claims to be; for http, the expected body
	JSON string `json:"json"`
	OK   bool   `json:"ok"`
	Note string `json:"note,omitempty"`
	// Version, on an operation document only, is the control version it is
	// checked at: the version of the session that carries it. Absent, the
	// newest (wire.Validate).
	Version int `json:"version,omitempty"`
}

type vectorFile struct {
	Comment string `json:"$comment"`
	Channel string `json:"channel"`
	Cases   []Case `json:"cases"`
}

func generate() (map[string][]byte, error) {
	frame, err := frameModule()
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{
		"docs/protocol/messages.md":              wire.Catalogue(),
		"internal/control/web/lem-wire-frame.js": frame,
	}
	hist, err := historyVectors()
	if err != nil {
		return nil, err
	}
	files["protocol/vectors/wire/terminal-history.json"] = hist
	size, err := sizeVectors()
	if err != nil {
		return nil, err
	}
	files["protocol/vectors/wire/terminal-size.json"] = size
	ws, err := workspaceVectors()
	if err != nil {
		return nil, err
	}
	files["protocol/vectors/wire/workspace-v2.json"] = ws
	ex := examples()
	for _, c := range wire.Contract().Channels {
		var cases []Case
		for _, m := range c.Messages {
			list := ex[c.Name+"/"+m.Name]
			if len(list) == 0 {
				return nil, fmt.Errorf("no example for %s/%s", c.Name, m.Name)
			}
			for i, e := range list {
				version := e.version
				if version == 0 {
					version = wire.Version
				}
				b, err := wire.EncodeV(c.Name, version, e.v)
				if err != nil {
					return nil, fmt.Errorf("%s/%s example %d: %w", c.Name, m.Name, i, err)
				}
				id := m.Name + "-" + e.id
				opVersion := 0
				if c.Name == wire.ChanOperation && e.version != 0 {
					// An operation document is checked at its session's
					// version: the example must pass there.
					if _, err := wire.ValidateOperationAt(b, e.version); err != nil {
						return nil, fmt.Errorf("%s/%s example %d at version %d: %w", c.Name, m.Name, i, e.version, err)
					}
					opVersion = e.version
				}
				cases = append(cases, Case{ID: id, Name: m.Name, JSON: string(b), OK: true, Note: e.note, Version: opVersion})
				if i == 0 && !m.Empty {
					rej, err := derivedRejects(c, m, b)
					if err != nil {
						return nil, err
					}
					cases = append(cases, rej...)
				}
			}
		}
		cases = append(cases, handRejects(c.Name)...)
		if c.Name == wire.ChanHTTP {
			rej, err := workspaceRejects()
			if err != nil {
				return nil, err
			}
			cases = append(cases, rej...)
		}
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(vectorFile{
			Comment: "Golden examples of the " + c.Name + " channel, generated by internal/protocol/wire/gen from " +
				"internal/protocol/wire/schema.json. json is the exact message text; ok says whether the contract " +
				"accepts it as name. Go (wire.Validate) and JavaScript (lem-wire.js) must both agree with ok.",
			Channel: c.Name, Cases: cases,
		}); err != nil {
			return nil, err
		}
		files["protocol/vectors/wire/"+c.Name+".json"] = buf.Bytes()
	}
	return files, nil
}

// ---------------------------------------------------------------------------
// Terminal DAT tag 6 (wire/termhistory.go)

type histReq struct {
	ID    string `json:"id"`
	Hex   string `json:"hex"`
	OK    bool   `json:"ok"`
	Op    byte   `json:"op,omitempty"`
	Snap  uint32 `json:"snap,omitempty"`
	From  uint32 `json:"from,omitempty"`
	Lines uint16 `json:"lines,omitempty"`
}

type histAns struct {
	ID    string `json:"id"`
	Hex   string `json:"hex"`
	OK    bool   `json:"ok"`
	Op    byte   `json:"op,omitempty"`
	Snap  uint32 `json:"snap,omitempty"`
	Total uint32 `json:"total,omitempty"`
	From  uint32 `json:"from,omitempty"`
	Count uint16 `json:"count,omitempty"`
	Flags byte   `json:"flags,omitempty"`
	Text  string `json:"text,omitempty"`
}

// historyVectors: every case is checked here against the Go decoder, so a
// vector that disagrees with it stops the generator.
func historyVectors() ([]byte, error) {
	enc := wire.EncodeHistoryRequest
	req := func(id string, r wire.HistoryRequest) histReq {
		return histReq{ID: id, Hex: fmt.Sprintf("%x", enc(r)), OK: true, Op: r.Op, Snap: r.Snap, From: r.From, Lines: r.Lines}
	}
	bad := func(id string, b []byte) histReq { return histReq{ID: id, Hex: fmt.Sprintf("%x", b)} }
	open := enc(wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 200})
	reqs := []histReq{
		req("open", wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 200}),
		req("page", wire.HistoryRequest{Op: wire.HistoryPage, Snap: 7, From: 200, Lines: 1000}),
		req("page-from-0", wire.HistoryRequest{Op: wire.HistoryPage, Snap: 0xfffffffe, Lines: 1}),
		req("close", wire.HistoryRequest{Op: wire.HistoryClose, Snap: 7}),
		bad("short", open[:11]),
		bad("long", append(append([]byte{}, open...), 0)),
		bad("other-tag", append([]byte{5}, open[1:]...)),
		bad("op-0", enc(wire.HistoryRequest{Op: 0, Lines: 1})),
		bad("op-4", enc(wire.HistoryRequest{Op: 4, Snap: 1, Lines: 1})),
		bad("open-with-snap", enc(wire.HistoryRequest{Op: wire.HistoryOpen, Snap: 1, Lines: 1})),
		bad("open-with-from", enc(wire.HistoryRequest{Op: wire.HistoryOpen, From: 1, Lines: 1})),
		bad("open-0-lines", enc(wire.HistoryRequest{Op: wire.HistoryOpen})),
		bad("open-too-many", enc(wire.HistoryRequest{Op: wire.HistoryOpen, Lines: wire.MaxHistoryPage + 1})),
		bad("page-no-snap", enc(wire.HistoryRequest{Op: wire.HistoryPage, Lines: 1})),
		bad("page-0-lines", enc(wire.HistoryRequest{Op: wire.HistoryPage, Snap: 1})),
		bad("close-with-lines", enc(wire.HistoryRequest{Op: wire.HistoryClose, Snap: 1, Lines: 1})),
		bad("close-no-snap", enc(wire.HistoryRequest{Op: wire.HistoryClose})),
	}
	for _, c := range reqs {
		b, _ := hexBytes(c.Hex)
		if _, err := wire.DecodeHistoryRequest(b); (err == nil) != c.OK {
			return nil, fmt.Errorf("history request %s: ok %v, decoder %v", c.ID, c.OK, err)
		}
	}
	ans := func(id string, a wire.HistoryAnswer) histAns {
		return histAns{ID: id, Hex: fmt.Sprintf("%x", wire.EncodeHistoryAnswer(a)), OK: true, Op: a.Op, Snap: a.Snap,
			Total: a.Total, From: a.From, Count: a.Count, Flags: a.Flags, Text: string(a.Text)}
	}
	badA := func(id string, a wire.HistoryAnswer) histAns {
		return histAns{ID: id, Hex: fmt.Sprintf("%x", wire.EncodeHistoryAnswer(a))}
	}
	text := []byte("\x1b[0;1;38;5;208mone\x1b[0m\n\nthree \xe4\xb8\xad\n")
	page := wire.HistoryAnswer{Op: wire.HistoryPage, Snap: 7, Total: 500, From: 200, Count: 3, Text: text}
	with := func(f func(a *wire.HistoryAnswer)) wire.HistoryAnswer {
		a := page
		f(&a)
		return a
	}
	answers := []histAns{
		ans("open", wire.HistoryAnswer{Op: wire.HistoryOpen, Snap: 7, Total: 500, Count: 3, Text: text}),
		ans("page", page),
		ans("start-of-history", with(func(a *wire.HistoryAnswer) { a.From = 497 })),
		ans("cut", with(func(a *wire.HistoryAnswer) { a.Flags = wire.HistoryCut })),
		ans("empty-history", wire.HistoryAnswer{Op: wire.HistoryOpen, Snap: 1}),
		ans("alt", wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: wire.HistoryAlt}),
		ans("unavailable", wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: wire.HistoryUnavailable}),
		ans("gone", wire.HistoryAnswer{Op: wire.HistoryPage, Flags: wire.HistoryGone}),
		badA("op-close", with(func(a *wire.HistoryAnswer) { a.Op = wire.HistoryClose })),
		badA("unknown-flag", with(func(a *wire.HistoryAnswer) { a.Flags = 16 })),
		badA("past-total", with(func(a *wire.HistoryAnswer) { a.From = 498 })),
		badA("count-more-than-lines", with(func(a *wire.HistoryAnswer) { a.Count = 4 })),
		badA("count-fewer-than-lines", with(func(a *wire.HistoryAnswer) { a.Count = 2 })),
		badA("unended-line", with(func(a *wire.HistoryAnswer) { a.Text = append(append([]byte{}, text...), 'x') })),
		badA("no-snap", with(func(a *wire.HistoryAnswer) { a.Snap = 0 })),
		badA("alt-with-lines", with(func(a *wire.HistoryAnswer) { a.Flags = wire.HistoryAlt })),
		badA("gone-with-snap", wire.HistoryAnswer{Op: wire.HistoryPage, Snap: 7, Flags: wire.HistoryGone}),
		{ID: "short", Hex: fmt.Sprintf("%x", wire.EncodeHistoryAnswer(page)[:wire.HistoryAnswerHead-1])},
		{ID: "over-a-chunk", Hex: fmt.Sprintf("%x", wire.EncodeHistoryAnswer(wire.HistoryAnswer{Op: wire.HistoryPage, Snap: 1,
			Total: 1, Count: 1, Text: append(bytes.Repeat([]byte{'x'}, wire.MaxHistoryAnswer-wire.HistoryAnswerHead), '\n')}))},
	}
	for _, c := range answers {
		b, _ := hexBytes(c.Hex)
		if _, err := wire.DecodeHistoryAnswer(b); (err == nil) != c.OK {
			return nil, fmt.Errorf("history answer %s: ok %v, decoder %v", c.ID, c.OK, err)
		}
	}
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	err := e.Encode(struct {
		Comment  string    `json:"$comment"`
		Requests []histReq `json:"requests"`
		Answers  []histAns `json:"answers"`
	}{
		Comment: "Terminal stream DAT tag 6 (the history view), generated by internal/protocol/wire/gen from " +
			"internal/protocol/wire/termhistory.go. hex is the whole DAT payload, tag included; ok says whether it " +
			"is valid, and the other members are its decoded fields. Go (wire.DecodeHistoryRequest, " +
			"wire.DecodeHistoryAnswer) and the frame (term.js) must both agree.",
		Requests: reqs, Answers: answers,
	})
	return buf.Bytes(), err
}

func hexBytes(s string) ([]byte, error) { return hex.DecodeString(s) }

// ---------------------------------------------------------------------------
// Terminal DAT tag 7 (wire/termsize.go)

type sizeCase struct {
	ID   string `json:"id"`
	Hex  string `json:"hex"`
	OK   bool   `json:"ok"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
}

// sizeVectors: every case is checked here against the Go decoder.
func sizeVectors() ([]byte, error) {
	ok := func(id string, c, r uint16) sizeCase {
		return sizeCase{ID: id, Hex: fmt.Sprintf("%x", wire.EncodeSize(c, r)), OK: true, Cols: c, Rows: r}
	}
	bad := func(id string, b []byte) sizeCase { return sizeCase{ID: id, Hex: fmt.Sprintf("%x", b)} }
	v := wire.EncodeSize(80, 24)
	cases := []sizeCase{
		ok("80x24", 80, 24),
		ok("smallest", 2, 2),
		ok("largest", 1000, 1000),
		ok("wide", 317, 41),
		bad("short", v[:4]),
		bad("long", append(append([]byte{}, v...), 0)),
		bad("other-tag", append([]byte{4}, v[1:]...)),
		bad("cols-1", wire.EncodeSize(1, 24)),
		bad("rows-0", wire.EncodeSize(80, 0)),
		bad("cols-1001", wire.EncodeSize(1001, 24)),
		bad("rows-65535", wire.EncodeSize(80, 65535)),
	}
	for _, c := range cases {
		b, _ := hexBytes(c.Hex)
		if _, _, err := wire.DecodeSize(b); (err == nil) != c.OK {
			return nil, fmt.Errorf("size %s: ok %v, decoder %v", c.ID, c.OK, err)
		}
	}
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	err := e.Encode(struct {
		Comment string     `json:"$comment"`
		Cases   []sizeCase `json:"cases"`
	}{
		Comment: "Terminal stream DAT tag 7 (a view stream's window size, engine to frame), generated by " +
			"internal/protocol/wire/gen from internal/protocol/wire/termsize.go. hex is the whole DAT payload, tag " +
			"included; ok says whether it is valid, cols and rows its decoded fields. Go (wire.DecodeSize) and the " +
			"frame (term.js sizeMessage) must both agree.",
		Cases: cases,
	})
	return buf.Bytes(), err
}

// ---------------------------------------------------------------------------
// The frame contract as an ES module

const jsHeader = `// SPDX-License-Identifier: AGPL-3.0-or-later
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

// Generated by internal/protocol/wire/gen from internal/protocol/wire/schema.json:
// the frame channel and the types it uses. Do not edit.

`

func frameModule() ([]byte, error) {
	var schema map[string]any
	if err := json.Unmarshal(wire.SchemaJSON(), &schema); err != nil {
		return nil, err
	}
	types := schema["types"].(map[string]any)
	frame := schema["channels"].(map[string]any)["frame"]
	used := map[string]any{}
	// walkSpec follows field specs only: a string is a type name, an object
	// has fields, items or one_of.
	var walkSpec func(v any)
	walkSpec = func(v any) {
		switch x := v.(type) {
		case string:
			if _, seen := used[x]; !seen {
				used[x] = types[x]
				walkSpec(types[x])
			}
		case map[string]any:
			if f, ok := x["fields"].(map[string]any); ok {
				for _, e := range f {
					walkSpec(e)
				}
			}
			if it, ok := x["items"]; ok {
				walkSpec(it)
			}
			if alts, ok := x["one_of"].([]any); ok {
				for _, a := range alts {
					walkSpec(a)
				}
			}
			if vs, ok := x["variants"].([]any); ok {
				for _, v := range vs {
					walkSpec(v)
				}
			}
		}
	}
	fc := frame.(map[string]any)
	for _, m := range fc["envelope"].(map[string]any)["members"].(map[string]any) {
		if m != nil {
			walkSpec(m)
		}
	}
	for _, m := range fc["messages"].(map[string]any) {
		walkSpec(m)
	}
	contract := map[string]any{
		"version":   schema["version"],
		"max_depth": schema["max_depth"],
		"types":     used,
		"channels":  map[string]any{"frame": frame},
	}
	b, err := json.MarshalIndent(contract, "", "  ")
	if err != nil {
		return nil, err
	}
	return []byte(jsHeader + "export const FRAME_CONTRACT = Object.freeze(" + string(b) + ");\n"), nil
}

// ---------------------------------------------------------------------------
// Derived rejects

type kv struct {
	k string
	v json.RawMessage
}

func members(b []byte) ([]kv, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, fmt.Errorf("not an object")
	}
	var out []kv
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, err
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, err
		}
		out = append(out, kv{t.(string), v})
	}
	return out, nil
}

func render(ms []kv) string {
	parts := make([]string, len(ms))
	for i, m := range ms {
		k, _ := json.Marshal(m.k)
		parts[i] = string(k) + ":" + string(m.v)
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func derivedRejects(c *wire.Channel, m *wire.Message, ok []byte) ([]Case, error) {
	ms, err := members(ok)
	if err != nil {
		return nil, err
	}
	var out []Case
	add := func(id, text, note string) {
		out = append(out, Case{ID: m.Name + "-" + id, Name: m.Name, JSON: text, OK: false, Note: note})
	}
	add("unknown-member", render(append(append([]kv(nil), ms...), kv{"x_unknown", json.RawMessage("1")})), "unknown members are refused")
	for i, f := range ms {
		if m.Optional[f.k] {
			continue
		}
		rest := append(append([]kv(nil), ms[:i]...), ms[i+1:]...)
		add("missing-"+f.k, render(rest), "")
	}
	if len(ms) > 0 {
		f := ms[len(ms)-1]
		add("case-folded-duplicate", render(append(append([]kv(nil), ms...), kv{strings.ToUpper(f.k[:1]) + f.k[1:], f.v})),
			"a member duplicated under ASCII case folding")
	}
	other := "2" // a version the channel does not define
	if c.Name == wire.ChanControl {
		other = fmt.Sprint(wire.MaxVersion + 1)
	}
	for i, f := range ms {
		if f.k == "v" {
			bad := append([]kv(nil), ms...)
			bad[i] = kv{"v", json.RawMessage(other)}
			add("other-version", render(bad), "one version per channel")
		}
	}
	return out, nil
}

// ---------------------------------------------------------------------------
// Values

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func bytesOf(label string, n int) []byte {
	var out []byte
	for i := 0; len(out) < n; i++ {
		h := sha256.Sum256([]byte(fmt.Sprintf("%s/%d", label, i)))
		out = append(out, h[:]...)
	}
	return out[:n]
}

func id16(label string) string { return b64(bytesOf(label, 16)) }
func b32(label string) string  { return b64(bytesOf(label, 32)) }

var (
	tabNonce = b64(bytesOf("tab nonce", 56))
	tabSig   = b64(bytesOf("tab sig", 64))
)

func b64sig(label string) string {
	return b64(bytesOf(label, 64))
}

const (
	msgID     = "01JDX5Q0Z8K3M4N5P6R7S8T9AA"
	machineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC"
	userID    = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AB"
	tenantID  = "t_01JDX5Q0Z8K3M4N5P6R7S8T9CD"
	termID    = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"
	shareID   = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9VS"
	appShare  = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP"
	guestID   = "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB"
	appID     = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"
	opID      = "op_01JDX5Q0Z8K3M4N5P6R7S8T9QP"
	cpOrigin  = "https://app.lem.example"
	now       = 1795800010000
)

var (
	cid    = id16("cid")
	reqID  = "01JDX5Q0Z8K3M4N5P6R7S8T9RQ"
	permit = b64([]byte(`{"alg":"EdDSA","typ":"lem-conn+jwt","kid":"cp-2026-11"}`)) + "." + b64(bytesOf("claims", 300)) + "." + b64(bytesOf("sig", 64))
	sdp    = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=fingerprint:sha-256 " +
		strings.TrimSuffix(strings.Repeat("AB:", 32), ":") + "\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n"
	candidate = "candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx raddr 0.0.0.0 rport 0 generation 0"
	ice       = []wire.ICEServer{
		{URLs: []string{"stun:turn.lem.example:3478"}},
		{URLs: []string{"turn:turn.lem.example:3478?transport=udp", "turns:turn.lem.example:5349"}, Username: "1795800070:" + cid, Credential: b64(bytesOf("turn", 20))},
	}
	anchors = []wire.Anchor{{Kid: "cp-2026-11", Pub: b32("anchor")}}
	opDoc   = `{"key":"opkey-1","kind":"terminal.create","target":{"kind":"machine","id":"` + machineID + `"},"args":{"label":"build","cols":80,"rows":24}}`
)

// sealedAnswer stands for an app.discover answer: opaque bytes, E (65)
// and ciphertext and tag; protocol/app-discover-v1-vectors.json has real
// ones.
var sealedAnswer = b64(append([]byte{4}, bytesOf("sealed", 199)...))

// replyKey is an uncompressed P-256 public key, as the dashboard makes one
// for each app.discover.
func replyKey() string {
	k, err := ecdh.P256().NewPrivateKey(bytesOf("reply key", 32))
	if err != nil {
		panic(err)
	}
	return b64(k.PublicKey().Bytes())
}

func env() wire.Envelope             { return wire.Envelope{ID: msgID} }
func fenv() wire.FrameEnvelope       { return wire.FrameEnvelope{} }
func ptr[T any](v T) *T              { return &v }
func uid(n uint32) *wire.ListenerUID { return &wire.ListenerUID{UID: n} }

type example struct {
	id, note string
	v        any
	version  int // the control channel's v; 0 is wire.Version. An operation document's: the session's it is checked at
}

func ex(id string, v any) example { return example{id: id, v: v} }

// exV is an example of a later control-channel version.
func exV(version int, id string, v any) example { return example{id: id, v: v, version: version} }

// The workspace examples: none stored, and a split with a terminal and two
// tabs of one app, the second app tab in the right pane.
var (
	emptyWorkspace = wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{}, Layout: "single", Panes: []string{"", ""}, Focus: 0}
	splitWorkspace = wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{
		{ID: "tab_Kq2mVbX1", MachineID: machineID, Kind: "terminal", Ref: termID},
		{ID: "tab_rT0aYpL3", MachineID: machineID, Kind: "app", Ref: appID},
		{ID: "tab_nW9sKq2m", MachineID: machineID, Kind: "app", Ref: appID},
	}, Layout: "split", Panes: []string{"tab_Kq2mVbX1", "tab_nW9sKq2m"}, Focus: 1}
)

// The sharing examples: an invitation bound to an email, the same
// accepted by Bob, then active, and one that ended with its resource.
var (
	invitedShare = wire.ShareView{ID: shareID, MachineID: machineID, MachineAlias: "build box", Resource: termID, ResourceLabel: "build",
		Role: "terminal.viewer", State: "invited", Lifetime: 604800, CreatedAt: now, InviteExpiresAt: now + 7*86400000,
		Email: "bob@example.com", OwnerID: userID, OwnerName: "Ada Lovelace", OwnerEmail: "ada@example.com", OwnerProvider: "Google"}
	acceptedShare = wire.ShareView{ID: shareID, MachineID: machineID, MachineAlias: "build box", Resource: termID, ResourceLabel: "build",
		Role: "terminal.viewer", State: "accepted", Lifetime: 604800, CreatedAt: now, InviteExpiresAt: now + 7*86400000,
		OwnerID: userID, OwnerName: "Ada Lovelace", OwnerEmail: "ada@example.com", OwnerProvider: "Google",
		GranteeID: guestID, GranteeName: "Bob", GranteeEmail: "bob@example.com", GranteeProvider: "GitHub", GranteeSince: ptr(int64(now - 86400000*400))}
	activeShare = wire.ShareView{ID: shareID, MachineID: machineID, Resource: termID, Role: "terminal.typist", State: "active",
		Lifetime: 86400, CreatedAt: now, InviteExpiresAt: now + 7*86400000, OwnerID: userID, OwnerName: "Ada", OwnerProvider: "GitHub",
		GranteeID: guestID, GranteeName: "Bob", GranteeProvider: "Microsoft", NotAfter: ptr(int64(now + 86400000))}
	endedShare = wire.ShareView{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9VT", MachineID: machineID, Resource: "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VZ",
		Role: "terminal.viewer", State: "ended", Lifetime: 604800, CreatedAt: now - 86400000, InviteExpiresAt: now + 6*86400000,
		OwnerID: userID, OwnerName: "Ada", OwnerProvider: "Google", GranteeID: guestID, GranteeName: "Bob", GranteeProvider: "Google",
		NotAfter: ptr(int64(now + 6*86400000)), EndedAt: ptr(int64(now)), EndReason: "resource_gone"}
	// Sharing apps (ADR-0013): an app share, Can use, invited by link, and
	// the same active and held (another program serves its port).
	invitedAppShare = wire.ShareView{ID: appShare, MachineID: machineID, MachineAlias: "build box", Resource: appID, ResourceLabel: "grafana",
		Upstream: &wire.FrameUpstream{Port: 3000, Family: "v4"}, Role: "app.user", State: "invited", Lifetime: 604800, CreatedAt: now,
		InviteExpiresAt: now + 7*86400000, OwnerID: userID, OwnerName: "Ada", OwnerProvider: "Google"}
	heldAppShare = wire.ShareView{ID: appShare, MachineID: machineID, MachineAlias: "build box", Resource: appID, ResourceLabel: "grafana",
		Upstream: &wire.FrameUpstream{Port: 3000, Family: "v4"}, Role: "app.user", State: "active", Lifetime: 604800, CreatedAt: now,
		InviteExpiresAt: now + 7*86400000, OwnerID: userID, OwnerName: "Ada", OwnerProvider: "Google",
		GranteeID: guestID, GranteeName: "Bob", GranteeProvider: "GitHub", NotAfter: ptr(int64(now + 7*86400000)), Held: wire.HeldListenerChanged}
)

func workspaceConflict(rev uint64, st wire.WorkspaceState) wire.WorkspaceConflict {
	p := mustProblem("conflict")
	return wire.WorkspaceConflict{Type: p.Type, Title: p.Title, Status: p.Status, Code: p.Code, UserID: userID, Revision: rev, State: st}
}

// ---------------------------------------------------------------------------
// Workspace version 2 (ADR-0015 §4.2, §4.3)

const (
	wsMachine2 = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD"
	wsTerm2    = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VY"
	wsApp2     = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VZ"
)

// wc is one cell; parent -1 is none (the root).
func wc(ws, parent, weight int, split, pane string) wire.WorkspaceCell {
	c := wire.WorkspaceCell{Workspace: ws, Weight: weight, Split: split, Pane: pane}
	if parent >= 0 {
		c.Parent = ptr(parent)
	}
	return c
}

func v2(d *wire.WorkspaceStateV2) wire.WorkspaceState { return wire.WorkspaceState{V: 2, V2: d} }

// wsBase is a valid version-2 document, fresh at every call: two
// workspaces, the second named; a terminal, the user's own app twice (a
// duplicate), a shared terminal and a shared app.
//
//	workspace 0: row [ terminal 6000 | column [ app 5000 / empty pane 5000 ] 4000 ]
//	workspace 1: column [ app 3000 / row [ shared terminal 2500 | shared app 7500 ] 7000 ]
func wsBase() *wire.WorkspaceStateV2 {
	return &wire.WorkspaceStateV2{
		Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}, {ID: "ws_side_02", Name: "build"}},
		Panes: []wire.WorkspacePane{
			{ID: "pn_term_01", MachineID: machineID, Kind: "terminal", Ref: termID},
			{ID: "pn_app_01a", MachineID: machineID, Kind: "app", Ref: appID},
			{ID: "pn_app_01b", MachineID: machineID, Kind: "app", Ref: appID},
			{ID: "pn_shterm1", MachineID: wsMachine2, Kind: "terminal", Ref: wsTerm2, ShareID: shareID},
			{ID: "pn_shapp01", MachineID: wsMachine2, Kind: "app", Ref: wsApp2, ShareID: appShare},
		},
		Cells: []wire.WorkspaceCell{
			wc(0, -1, 10000, "row", ""), wc(0, 0, 6000, "", "pn_term_01"), wc(0, 0, 4000, "column", ""),
			wc(0, 2, 5000, "", "pn_app_01a"), wc(0, 2, 5000, "", ""),
			wc(1, -1, 10000, "column", ""), wc(1, 0, 3000, "", "pn_app_01b"), wc(1, 0, 7000, "row", ""),
			wc(1, 2, 2500, "", "pn_shterm1"), wc(1, 2, 7500, "", "pn_shapp01"),
		},
	}
}

// wsEdit is wsBase changed by f.
func wsEdit(f func(d *wire.WorkspaceStateV2)) *wire.WorkspaceStateV2 {
	d := wsBase()
	f(d)
	return d
}

// wsChain is workspace w's tree over leaves (a pane ID, "" for the empty
// pane), at least two: a chain of splits in alternating directions, each
// holding a leaf and the next split, the last two leaves; 2n - 1 cells.
func wsChain(w int, leaves []string) []wire.WorkspaceCell {
	dirs := [2]string{"row", "column"}
	var cells []wire.WorkspaceCell
	parent, weight := -1, 10000
	for i := 0; i < len(leaves)-1; i++ {
		split := len(cells)
		cells = append(cells, wc(w, parent, weight, dirs[i%2], ""), wc(w, split, 5000, "", leaves[i]))
		parent, weight = split, 5000
	}
	return append(cells, wc(w, parent, 5000, "", leaves[len(leaves)-1]))
}

// wsFlat is workspace w as one split of the given direction over leaves,
// equal weights, the remainder to the last.
func wsFlat(w int, split string, leaves []string) []wire.WorkspaceCell {
	cells := []wire.WorkspaceCell{wc(w, -1, 10000, split, "")}
	each := 10000 / len(leaves)
	for i, p := range leaves {
		weight := each
		if i == len(leaves)-1 {
			weight = 10000 - each*(len(leaves)-1)
		}
		cells = append(cells, wc(w, 0, weight, "", p))
	}
	return cells
}

// wsPanes is n terminal panes on machineID, pn_many_00 onwards.
func wsPanes(n int) ([]wire.WorkspacePane, []string) {
	var panes []wire.WorkspacePane
	var ids []string
	for i := range n {
		id := fmt.Sprintf("pn_many_%02d", i)
		panes = append(panes, wire.WorkspacePane{ID: id, MachineID: machineID, Kind: "terminal", Ref: fmt.Sprintf("trm_01JDX5Q0Z8K3M4N5P6R7S8%04d", i)})
		ids = append(ids, id)
	}
	return panes, ids
}

// maximalWorkspace is a near-maximal version-2 document, one the schema
// allows that also passes ADR-0015 §4.3, as measured for M-10: 20 workspaces
// with 32-character IDs and names of 32 '<' (6 bytes each once the CP's
// encoder escapes them); 50 panes with 32-character IDs and a share_id
// each; every workspace's empty pane, so 70 leaves; each tree a chain of
// alternating splits, so 2 × 70 − 20 = 120 cells. Not the exact maximum:
// trees placed on two-digit workspaces, column-first chains and 15-cell
// trees (two-digit parents) would add well under 1 KB, against a margin of
// over 8 KB under the cap.
func maximalWorkspace() *wire.WorkspaceStateV2 {
	long := func(prefix string, i int) string {
		s := fmt.Sprintf("%s%02d", prefix, i)
		return s + strings.Repeat("x", 32-len(s))
	}
	ulid := func(prefix string, i int) string { return fmt.Sprintf("%s_01JDX5Q0Z8K3M4N5P6R7S8%04d", prefix, i) }
	d := &wire.WorkspaceStateV2{}
	for i := range 50 {
		p := wire.WorkspacePane{ID: long("pane_", i), MachineID: ulid("m", i%7), Kind: "terminal", Ref: ulid("trm", i), ShareID: ulid("shr", i)}
		if i%2 == 1 {
			p.Kind, p.Ref = "app", ulid("app", i)
		}
		d.Panes = append(d.Panes, p)
	}
	next := 0
	for w := range 20 {
		d.Workspaces = append(d.Workspaces, wire.WorkspaceItem{ID: long("ws_", w), Name: strings.Repeat("<", 32)})
		n := 2
		if w < 10 {
			n = 3
		}
		var leaves []string
		for range n {
			leaves = append(leaves, d.Panes[next].ID)
			next++
		}
		d.Cells = append(d.Cells, wsChain(w, append(leaves, ""))...)
	}
	return d
}

// maximalUser is a 255-character user ID of '<', the longest str16 and
// the costliest once escaped: with maximalWorkspace, the largest body.
var maximalUser = strings.Repeat("<", 255)

// wsCase is one case of protocol/vectors/wire/workspace-v2.json: a
// version-2 state the schema accepts, and the rule of ADR-0015 §4.3 that
// refuses it (0: none, accepted).
type wsCase struct {
	ID   string `json:"id"`
	Rule int    `json:"rule"`
	Note string `json:"note,omitempty"`
	JSON string `json:"json"`
}

// workspaceVectors: the CP's checks beyond the schema for version 2, one
// case per way to break each rule, every case one edit of wsBase that
// breaks that rule alone (or as noted). Each state is checked here to pass
// the schema, so the cases exercise the checks, not the schema.
func workspaceVectors() ([]byte, error) {
	type c struct {
		id   string
		rule int
		note string
		d    *wire.WorkspaceStateV2
	}
	nine, nineIDs := wsPanes(9)
	eight, eightIDs := wsPanes(7)
	cases := []c{
		{"base", 0, "two workspaces; a terminal, the user's own app twice, a shared terminal and a shared app", wsBase()},
		{"new-user", 0, "one workspace holding the empty pane, no panes", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Cells: []wire.WorkspaceCell{wc(0, -1, 10000, "", "")}}},
		{"one-pane", 0, "a workspace of one leaf: the root is the leaf", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}},
			Panes:      []wire.WorkspacePane{{ID: "pn_term_01", MachineID: machineID, Kind: "terminal", Ref: termID}},
			Cells:      []wire.WorkspaceCell{wc(0, -1, 10000, "", "pn_term_01")}}},
		{"eight-leaves", 0, "8 leaves, one of them the empty pane, under one split of 8 children", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Panes: eight, Cells: wsFlat(0, "row", append(eightIDs, ""))}},
		{"eight-leaves-chain", 0, "8 leaves as a chain of 7 splits: 15 cells, the most one workspace can have, parents up to 12", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Panes: eight, Cells: wsChain(0, append(append([]string{}, eightIDs...), ""))}},
		{"terminal-other-machine", 0, "the same terminal ID on two machines is two terminals", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes[3].Ref = termID
		})},
		{"near-maximal", 0, "the near-maximal document (M-10): within 1 KB of the largest the schema and §4.3 allow", maximalWorkspace()},

		{"workspace-id-twice", 1, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Workspaces[1].ID = "ws_main_01" })},
		{"pane-id-a-workspace-id", 1, "a pane with a workspace's ID (stricter than §4.3: the two sets are apart)", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes[0].ID = "ws_side_02"
			d.Cells[1].Pane = "ws_side_02"
		})},
		{"pane-id-twice", 1, "the second pane's ID repeated, its leaf naming it", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes[2].ID = "pn_app_01a"
			d.Cells[6].Pane = "pn_app_01a"
		})},

		{"cells-past-workspaces", 2, "2 workspaces, the second's cells on workspace 5", wsEdit(func(d *wire.WorkspaceStateV2) {
			for i := 5; i < 10; i++ {
				d.Cells[i].Workspace = 5
			}
		})},
		{"cells-not-grouped", 2, "a cell of workspace 0 after workspace 1's", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells = append(append(d.Cells[:4:4], d.Cells[5:]...), d.Cells[4])
		})},
		{"cells-descending", 2, "workspace 1's cells first", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells = append(append([]wire.WorkspaceCell{}, d.Cells[5:]...), d.Cells[:5]...)
		})},
		{"workspace-without-cells", 2, "a third workspace with no cell", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Workspaces = append(d.Workspaces, wire.WorkspaceItem{ID: "ws_more_03"})
		})},
		{"workspace-gap", 2, "three workspaces, cells on 0 and 2", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Workspaces = append(d.Workspaces, wire.WorkspaceItem{ID: "ws_more_03"})
			for i := 5; i < 10; i++ {
				d.Cells[i].Workspace = 2
			}
		})},
		{"cells-skip-ahead", 2, "a cell of workspace 2 before workspace 1's, then workspace 2's own", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Workspaces = append(d.Workspaces, wire.WorkspaceItem{ID: "ws_more_03"})
			d.Panes = append(d.Panes, wire.WorkspacePane{ID: "pn_more_03", MachineID: machineID, Kind: "app", Ref: appID})
			d.Cells = append(append(append(d.Cells[:5:5], wc(2, -1, 10000, "", "")), d.Cells[5:]...), wc(2, -1, 10000, "", "pn_more_03"))
		})},
		{"cells-on-workspace-count", 2, "2 workspaces, a third tree on workspace 2", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells = append(d.Cells, wc(2, -1, 10000, "", ""))
		})},

		{"root-with-parent", 3, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[5].Parent = ptr(0) })},
		{"root-weight", 3, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[5].Weight = 9000 })},
		{"no-parent", 3, "a later cell with no parent: a second root", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[3].Parent = nil })},
		{"parent-ahead", 3, "a parent after its child", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[1].Parent = ptr(2) })},
		{"parent-self", 3, "a cycle: a cell its own parent", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[2].Parent = ptr(2) })},
		{"parent-past-workspace", 3, "a parent past its workspace's cells: workspace 1's cell named by its index in the document", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells[8].Parent = ptr(7)
		})},
		{"parent-a-leaf", 3, "a leaf under a leaf, the only defect: the split's children still 2, weighing 10000", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}},
			Panes: []wire.WorkspacePane{
				{ID: "pn_term_01", MachineID: machineID, Kind: "terminal", Ref: termID},
				{ID: "pn_app_01a", MachineID: machineID, Kind: "app", Ref: appID},
				{ID: "pn_app_01b", MachineID: machineID, Kind: "app", Ref: appID},
			},
			Cells: []wire.WorkspaceCell{
				wc(0, -1, 10000, "row", ""), wc(0, 0, 5000, "", "pn_term_01"), wc(0, 0, 5000, "", "pn_app_01a"),
				wc(0, 2, 10000, "", "pn_app_01b"),
			}}},
		{"not-pre-order", 3, "a child of a split that an earlier sibling's subtree closed", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells[1], d.Cells[2] = wc(0, 0, 4000, "column", ""), wc(0, 0, 6000, "", "pn_term_01")
			d.Cells[3].Parent, d.Cells[4].Parent = ptr(1), ptr(1)
		})},

		{"split-and-pane", 4, "a split that also names a pane", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[2].Pane = "pn_app_01a" })},
		{"split-one-child", 4, "", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Cells = append(d.Cells[:4:4], d.Cells[5:]...)
			d.Cells[3].Weight = 10000
		})},
		{"split-no-child", 4, "a split with no cell under it", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[4].Split = "row" })},
		{"nine-children", 4, "9 leaves under one split: past rule 5's 8 leaves too, refused by rule 4 first", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Panes: nine, Cells: wsFlat(0, "row", nineIDs)}},
		{"weights-over", 4, "children weighing 10001", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[1].Weight = 6001 })},
		{"weights-under", 4, "children weighing 9999", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[9].Weight = 7499 })},
		{"same-direction", 4, "a row split inside a row split", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[2].Split = "row" })},

		{"nine-leaves", 5, "9 leaves, no split of more than 8 children", &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Panes: nine,
			Cells: append([]wire.WorkspaceCell{wc(0, -1, 10000, "row", ""), wc(0, 0, 2000, "", nineIDs[0])},
				append([]wire.WorkspaceCell{wc(0, 0, 8000, "column", "")}, reparent(wsFlat(0, "", nineIDs[1:])[1:], 2)...)...)}},
		{"two-empty", 5, "a second empty pane in one workspace", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes = d.Panes[1:]
			d.Cells[1].Pane = ""
		})},

		{"leaf-of-no-pane", 6, "", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes = d.Panes[1:]
			d.Cells[1].Pane = "pn_nosuch1"
		})},
		{"pane-in-no-leaf", 6, "", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes = append(d.Panes, wire.WorkspacePane{ID: "pn_loose01", MachineID: machineID, Kind: "app", Ref: appID})
		})},
		{"pane-in-two-leaves", 6, "one workspace", wsEdit(func(d *wire.WorkspaceStateV2) { d.Cells[4].Pane = "pn_term_01" })},
		{"pane-in-two-workspaces", 6, "", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes = append(d.Panes[:2:2], d.Panes[3:]...)
			d.Cells[6].Pane = "pn_app_01a"
		})},

		{"terminal-twice", 7, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Panes[2].Kind, d.Panes[2].Ref = "terminal", termID })},
		{"terminal-twice-one-shared", 7, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Panes[3].MachineID, d.Panes[3].Ref = machineID, termID })},
		{"share-twice", 7, "", wsEdit(func(d *wire.WorkspaceStateV2) { d.Panes[4].ShareID = shareID })},
		{"shared-app-twice", 7, "a shared app duplicated: one share in two panes", wsEdit(func(d *wire.WorkspaceStateV2) {
			d.Panes[2].MachineID, d.Panes[2].Ref, d.Panes[2].ShareID = wsMachine2, wsApp2, appShare
		})},
	}
	out := make([]wsCase, 0, len(cases))
	for _, k := range cases {
		b, err := json.Marshal(v2(k.d))
		if err != nil {
			return nil, fmt.Errorf("workspace case %s: %w", k.id, err)
		}
		if _, err := wire.Validate(wire.ChanHTTP, "workspace.put.request", []byte(`{"user_id":"`+userID+`","revision":0,"state":`+string(b)+`}`)); err != nil {
			return nil, fmt.Errorf("workspace case %s: the schema refuses it: %w", k.id, err)
		}
		out = append(out, wsCase{ID: k.id, Rule: k.rule, Note: k.note, JSON: string(b)})
	}
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	err := e.Encode(struct {
		Comment string   `json:"$comment"`
		Cases   []wsCase `json:"cases"`
	}{
		Comment: "workspace_state version 2 (ADR-0015 §4.2): states the schema accepts, generated by " +
			"internal/protocol/wire/gen. rule is the rule of ADR-0015 §4.3 that refuses the state, 0 for none. " +
			"Every refusing case breaks its rule alone, except nine-children (9 children are also 9 leaves, " +
			"rule 5). A consumer must match rule exactly, not only refuse: the control plane " +
			"(internal/cp/workspace Check), the fake control plane and the dashboard's own check before a " +
			"write.",
		Cases: out,
	})
	return buf.Bytes(), err
}

// reparent gives cells parent p.
func reparent(cells []wire.WorkspaceCell, p int) []wire.WorkspaceCell {
	for i := range cells {
		cells[i].Parent = ptr(p)
	}
	return cells
}

// workspaceRejects are version-2 states the schema itself refuses (ADR-0015
// §4.2; WB-08's schema half), and the 32 KiB body cap.
func workspaceRejects() ([]Case, error) {
	put := func(state string) string { return `{"user_id":"` + userID + `","revision":0,"state":` + state + `}` }
	pane := `{"id":"pn_term_01","machine_id":"` + machineID + `","kind":"terminal","ref":"` + termID + `"}`
	root := `{"workspace":0,"weight":10000}`
	state := func(workspaces, panes, cells string) string {
		return put(`{"v":2,"workspaces":[` + workspaces + `],"panes":[` + panes + `],"cells":[` + cells + `]}`)
	}
	one := `{"id":"ws_main_01"}`
	named := func(name string) string { return `{"id":"ws_main_01","name":"` + name + `"}` }
	leaf := func(extra string) string { return `{"workspace":0,"weight":10000,"pane":"pn_term_01"` + extra + `}` }
	many := func(item string, n int) string { return strings.TrimSuffix(strings.Repeat(item+",", n), ",") }
	r := func(id, text, note string) Case { return rj("workspace-v2-"+id, "workspace.put.request", text, note) }
	// The near-maximal put padded with spaces to one byte past the cap:
	// every member valid, only the body cap refuses it.
	b, err := wire.Encode(wire.ChanHTTP, wire.WorkspacePutRequest{UserID: maximalUser, Revision: 9007199254740991, State: v2(maximalWorkspace())})
	if err != nil {
		return nil, err
	}
	if len(b) <= 16<<10 || len(b) > 32<<10 {
		return nil, fmt.Errorf("the near-maximal workspace is %d bytes: not between 16 and 32 KiB", len(b))
	}
	over := string(b[:len(b)-1]) + strings.Repeat(" ", 32<<10+1-len(b)) + "}"
	return []Case{
		r("oversize", over, "the near-maximal document padded past 32 KiB: every member valid, but the body is capped at 32 KiB"),
		r("unknown-member", put(`{"v":2,"workspaces":[`+one+`],"panes":[],"cells":[`+root+`],"current":0}`), "the current workspace is per device, never stored"),
		r("v1-members", put(`{"v":2,"workspaces":[`+one+`],"panes":[],"cells":[`+root+`],"layout":"single"}`), "version 2 with a version-1 member"),
		r("v3", put(`{"v":3,"workspaces":[`+one+`],"panes":[],"cells":[`+root+`]}`), "no version 3"),
		r("v1-with-cells", put(`{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0,"cells":[`+root+`]}`), "version 1 with a version-2 member"),
		r("no-workspaces", state(``, ``, root), "at least one workspace"),
		r("21-workspaces", state(many(one, 21), ``, root), "at most 20 workspaces"),
		r("no-cells", state(one, ``, ``), "at least one cell"),
		r("121-cells", state(one, ``, many(root, 121)), "at most 120 cells"),
		r("51-panes", state(one, many(pane, 51), leaf("")), "at most 50 panes"),
		r("no-panes-member", put(`{"v":2,"workspaces":[`+one+`],"cells":[`+root+`]}`), "panes is always sent, [] for none"),
		r("workspace-unknown-member", state(`{"id":"ws_main_01","zoom":true}`, ``, root), "zoom is per device, never stored"),
		r("workspace-id-short", state(`{"id":"w1"}`, ``, root), "IDs are 8 to 32 characters"),
		r("name-empty", state(named(""), ``, root), "no name is no member, never an empty one"),
		r("name-33-bytes", state(named(strings.Repeat("あ", 11)), ``, root), "a name is at most 32 UTF-8 bytes: 11 three-byte characters are 33"),
		r("name-control", state(named(`build\u0007`), ``, root), "display text: no control characters"),
		r("name-bidi", state(named(`‮build`), ``, root), "display text: no bidi controls"),
		r("pane-label", state(one, `{"id":"pn_term_01","machine_id":"`+machineID+`","kind":"terminal","ref":"`+termID+`","label":"build"}`, leaf("")), "no names: they come from the inventory"),
		r("machine-not-minted", state(one, `{"id":"pn_term_01","machine_id":"m_alpha","kind":"terminal","ref":"`+termID+`"}`, leaf("")), "a machine ID in the form the CP mints, not any str16"),
		r("machine-long", state(one, `{"id":"pn_term_01","machine_id":"`+strings.Repeat("m", 255)+`","kind":"terminal","ref":"`+termID+`"}`, leaf("")), "a machine ID in the form the CP mints, not any str16"),
		r("kind-ref-mismatch", state(one, `{"id":"pn_term_01","machine_id":"`+machineID+`","kind":"terminal","ref":"`+appID+`"}`, leaf("")), "an app ID under kind terminal"),
		r("share-malformed", state(one, `{"id":"pn_term_01","machine_id":"`+machineID+`","kind":"terminal","ref":"`+termID+`","share_id":"shr_1"}`, leaf("")), ""),
		r("share-empty", state(one, `{"id":"pn_term_01","machine_id":"`+machineID+`","kind":"terminal","ref":"`+termID+`","share_id":""}`, leaf("")), "no share is no member"),
		r("cell-unknown-member", state(one, ``, `{"workspace":0,"weight":10000,"zoom":true}`), "zoom is per device, never stored"),
		r("cell-workspace-20", state(one, ``, `{"workspace":20,"weight":10000}`), "workspace indices are 0 to 19"),
		r("cell-parent-15", state(one, ``, `{"workspace":0,"parent":15,"weight":10000}`), "a workspace has at most 15 cells"),
		r("cell-parent-negative", state(one, ``, `{"workspace":0,"parent":-1,"weight":10000}`), "no parent is no member"),
		r("cell-weight-999", state(one, ``, `{"workspace":0,"weight":999}`), "a child is at least 10 %"),
		r("cell-weight-10001", state(one, ``, `{"workspace":0,"weight":10001}`), "weights are ten-thousandths"),
		r("cell-no-weight", state(one, ``, `{"workspace":0}`), "every cell has a weight, the root's 10000"),
		r("cell-weight-string", state(one, ``, `{"workspace":0,"weight":"10000"}`), ""),
		r("cell-split-grid", state(one, ``, `{"workspace":0,"weight":10000,"split":"grid"}`), "row or column"),
		r("cell-pane-empty", state(one, ``, `{"workspace":0,"weight":10000,"pane":""}`), "the empty pane has no pane member"),
		r("cell-pane-nested", state(one, pane, `{"workspace":0,"weight":10000,"pane":{"id":"pn_term_01"}}`), "a cell's members are scalars: five levels deep"),
	}, nil
}

func examples() map[string][]example {
	termItem := wire.InventoryItem{
		Ref: wire.Ref{Kind: "terminal", ID: termID}, Label: "build", CreatedAt: now - 60000, UpdatedAt: now,
		State: "running", Attached: ptr(1), LastAttachedAt: ptr(int64(now - 1000)),
	}
	exited := wire.InventoryItem{
		Ref: wire.Ref{Kind: "terminal", ID: "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VZ"}, Label: "recovered", Recovered: ptr(true),
		CreatedAt: now - 60000, UpdatedAt: now, State: "exited", ExitCode: ptr(0), Attached: ptr(0), Unavailable: ptr(true),
	}
	appItem := wire.InventoryItem{
		Ref: wire.Ref{Kind: "app", ID: appID}, Label: "vite dev ☃", CreatedAt: now - 60000, UpdatedAt: now,
		Upstream: &wire.Upstream{Kind: "loopback", Port: 5173, Family: "v4"}, Published: ptr(true), Reachability: "reachable",
	}
	hints := wire.Hints{Hostname: "build-box", OS: "linux", EngineVersion: "0.1.0"}
	return map[string][]example{
		// control
		"control/auth.challenge": {ex("ok", wire.AuthChallenge{Envelope: env(), Challenge: b32("challenge")})},
		"control/auth.response": {
			ex("ok", wire.AuthResponse{Envelope: env(), MachineID: machineID, KeyVersion: 1, ContinuityToken: b32("ct"), EngineTime: now, Sig: b64sig("auth")}),
			{id: "no-token", note: "an engine without a continuity token (M_auth hashes the empty string)",
				v: wire.AuthResponse{Envelope: env(), MachineID: machineID, KeyVersion: 2, EngineTime: now, Sig: b64sig("auth")}},
		},
		"control/auth.ok": {ex("ok", wire.AuthOK{Envelope: env(), ContinuityNext: b32("next"), PermitAnchors: anchors})},
		"control/hello": {
			ex("ok", wire.Hello{Envelope: env(), EngineVersion: "0.1.0", Proto: []int{1}, MachineID: machineID, StateID: id16("state"), InventorySeq: 7,
				Capabilities: []wire.Capability{
					{Provider: "tmux", Available: true, Version: "3.4", Has: []string{"terminal.persistent", "terminal.survives_engine_restart"}},
					{Provider: "loopback", Available: true, Has: []string{"app.upstream.loopback"}},
					{Provider: "systemd", Available: true, Has: []string{"host.linger"}},
				}}),
			{id: "newer-engine", note: "an engine that also speaks a future v2 still lists 1", v: wire.Hello{Envelope: env(), EngineVersion: "0.2.0", Proto: []int{2, 1}, MachineID: machineID, StateID: id16("state"), InventorySeq: 7,
				Capabilities: []wire.Capability{}}},
			ex("degraded", wire.Hello{Envelope: env(), EngineVersion: "0.1.0", Proto: []int{1}, MachineID: machineID, StateID: id16("state2"), InventorySeq: 0,
				Degraded: "state_lost", Capabilities: []wire.Capability{{Provider: "tmux", Available: false, Reason: "tmux >= 3.2 not found", Has: []string{}}}}),
		},
		"control/hello_ack": {ex("ok", wire.HelloAck{Envelope: env(), Proto: 1, ServerTime: now, PolicyEpoch: 4, OriginSuffix: "u.lem.test"}),
			ex("with-port", wire.HelloAck{Envelope: env(), Proto: 1, ServerTime: now, PolicyEpoch: 4, OriginSuffix: "u.lem.localhost", OriginPort: 8443})},
		"control/engine.notice":  {{id: "clock-regression", note: "CP time moved back an hour at re-anchoring", v: wire.EngineNotice{Envelope: env(), Code: "cp_clock_regression", Value: 3600000}}},
		"control/continuity.ack": {ex("ok", wire.ContinuityAck{Envelope: env()})},
		"control/heartbeat":      {ex("ok", wire.Heartbeat{Envelope: env(), TS: now})},
		"control/inventory.snapshot": {ex("ok", wire.InventorySnapshot{Envelope: env(), StateID: id16("state"), Seq: 8, Resources: []wire.InventoryItem{termItem, exited, appItem}}), ex("empty", wire.InventorySnapshot{Envelope: env(), StateID: id16("state"), Seq: 9, Resources: []wire.InventoryItem{}}),
			exV(wire.VersionSharing, "shares-v2", wire.InventorySnapshot{Envelope: env(), StateID: id16("state"), Seq: 10, Resources: []wire.InventoryItem{termItem},
				Grants:     []wire.ShareItem{{ID: shareID, Resource: termID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "terminal.viewer", NotAfter: now + 86400000}},
				AttachedBy: []wire.Attachment{{Resource: termID, Sub: userID, Mode: "control"}, {Resource: termID, Sub: guestID, Mode: "view"}}}),
			{id: "app-grant-v3", version: wire.VersionDiscovery, note: "an app grant reported at version 3 (an engine of ADR-0013 §3 F1): the contract still accepts the report, and the CP's reconciliation revokes the grant",
				v: wire.InventorySnapshot{Envelope: env(), StateID: id16("state"), Seq: 11, Resources: []wire.InventoryItem{appItem},
					Grants: []wire.ShareItem{{ID: appShare, Resource: appID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "app.user", NotAfter: now + 7*86400000}}}},
			{id: "apps-v4", version: wire.VersionAppSharing, note: "sharing apps: an app grant held (another program serves its port), and app presence, one entry per connection",
				v: wire.InventorySnapshot{Envelope: env(), StateID: id16("state"), Seq: 12, Resources: []wire.InventoryItem{termItem, appItem},
					Grants: []wire.ShareItem{{ID: shareID, Resource: termID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "terminal.viewer", NotAfter: now + 86400000},
						{ID: appShare, Resource: appID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "app.user", NotAfter: now + 7*86400000, Held: wire.HeldListenerChanged}},
					AttachedBy: []wire.Attachment{{Resource: termID, Sub: userID, Mode: "control"}, {Resource: appID, Sub: userID, Mode: wire.ModeUse},
						{Resource: appID, Sub: userID, Mode: wire.ModeUse}, {Resource: appID, Sub: guestID, Mode: wire.ModeUse}}}}},
		"control/inventory.ack":     {ex("ok", wire.InventoryAck{Envelope: env(), Seq: 8})},
		"control/operation.request": {ex("ok", wire.OperationRequestMsg{Envelope: env(), Request: b64([]byte(opDoc)), Permit: permit})},
		"control/operation.result": {
			{id: "sealed-v3", note: "app.discover's answer sealed to the document's reply_key; from version 3 only", version: wire.VersionDiscovery,
				v: wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-14", State: "succeeded", Sealed: sealedAnswer}},
			ex("running", wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-1", OpID: opID, State: "running", Target: &wire.Ref{Kind: "terminal", ID: termID}}),
			ex("not-found", wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-2", State: "failed", Error: &wire.OpError{Code: "not_found", Message: "not found", Retryable: false}}),
			{id: "refused-before-key", note: "the permit failed before the document was read: no key, the audit reason for the CP only",
				v: wire.OperationResult{Envelope: env(), RequestID: reqID, State: "failed", Error: &wire.OpError{Code: "not_found", Message: "not found", Retryable: false}, Reason: "signature"}},
			ex("foreign-listener", wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-5", State: "failed",
				Error: &wire.OpError{Code: "foreign_listener", Message: "another user owns the listener", Retryable: false, Listener: &wire.OpListener{UID: 999, User: "ollama"}}}),
			ex("listener-none", wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-6", State: "failed",
				Error: &wire.OpError{Code: "foreign_listener", Message: "no listener row", Retryable: false, Listener: &wire.OpListener{None: true}}}),
			ex("name-taken", wire.OperationResult{Envelope: env(), RequestID: reqID, Key: "opkey-7", OpID: opID, State: "failed", Target: &wire.Ref{Kind: "terminal", ID: termID},
				Error: &wire.OpError{Code: "name_taken", Message: "This machine already has a terminal named shell.", Retryable: false}}),
		},
		"control/policy.revoke": {ex("ok", wire.PolicyRevoke{Envelope: env(), Epoch: 5, PermitIDs: []string{id16("jti1"), id16("jti2")}}), ex("epoch-only", wire.PolicyRevoke{Envelope: env(), Epoch: 6, PermitIDs: []string{}}),
			exV(wire.VersionSharing, "grants-v2", wire.PolicyRevoke{Envelope: env(), Epoch: 6, PermitIDs: []string{}, Grants: []string{shareID}})},
		"control/lease.extend":       {ex("ok", wire.LeaseExtend{Envelope: env(), CID: cid})},
		"control/connection.request": {ex("ok", wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: permit, Transport: "relay", ICEServers: ice}), ex("no-transport", wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: permit, ICEServers: []wire.ICEServer{}})},
		"control/connection.offer":   {ex("ok", wire.ConnectionOffer{Envelope: env(), CID: cid, SDP: sdp, HP: b64sig("hp")})},
		"control/connection.answer":  {ex("ok", wire.ConnectionAnswer{Envelope: env(), CID: cid, SDP: sdp})},
		"control/connection.ice": {ex("ok", wire.ConnectionICE{Envelope: env(), CID: cid, Candidate: candidate}), ex("end-of-candidates", wire.ConnectionICE{Envelope: env(), CID: cid, Candidate: ""}),
			ex("relay", wire.ConnectionICE{Envelope: env(), CID: cid, Candidate: "candidate:3 1 udp 41885439 198.51.100.4 50000 typ relay raddr 203.0.113.7 rport 46154"})},
		"control/connection.error":       {ex("ok", wire.EngineConnectionError{Envelope: env(), CID: cid, Code: "rejected", Reason: "signature"})},
		"control/connection.established": {ex("ok", wire.ConnectionEstablished{Envelope: env(), CID: cid})},
		"control/connection.closed":      {ex("ok", wire.ConnectionClosed{Envelope: env(), CID: cid, Reason: "lease"})},
		"control/disconnect":             {ex("ok", wire.Disconnect{Envelope: env(), Code: 4009, Reason: "superseded"})},
		"control/connection.restart": {exV(wire.VersionRestart, "ok", wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: ice}),
			{id: "stun-only", version: wire.VersionRestart, note: "an auto connection's host gets the STUN entries alone, as on connection.request",
				v: wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: ice[:1]}}},
		"control/connection.disconnected": {exV(wire.VersionRestart, "ok", wire.ConnectionDisconnected{Envelope: env(), CID: cid})},

		// signaling
		"signaling/connection.open":         {ex("ok", wire.ConnectionOpen{Envelope: env(), CID: cid})},
		"signaling/connection.offer":        {ex("ok", wire.ConnectionOffer{Envelope: env(), CID: cid, SDP: sdp, HP: b64sig("hp")})},
		"signaling/connection.answer":       {ex("ok", wire.ConnectionAnswer{Envelope: env(), CID: cid, SDP: sdp})},
		"signaling/connection.ice":          {ex("ok", wire.ConnectionICE{Envelope: env(), CID: cid, Candidate: candidate})},
		"signaling/connection.error":        {ex("ok", wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})},
		"signaling/connection.established":  {ex("ok", wire.ConnectionEstablished{Envelope: env(), CID: cid})},
		"signaling/connection.closed":       {ex("ok", wire.ConnectionClosed{Envelope: env(), CID: cid, Reason: "revoked"})},
		"signaling/connection.client_error": {ex("ok", wire.ConnectionClientError{Envelope: env(), CID: cid, Code: "host_identity_check_failed"})},
		"signaling/connection.restart":      {ex("ok", wire.BrowserConnectionRestart{Envelope: env(), CID: cid})},
		"signaling/connection.restarting": {ex("ok", wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice}),
			ex("stun-only", wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice[:1]})},
		"signaling/connection.disconnected": {ex("ok", wire.ConnectionDisconnected{Envelope: env(), CID: cid})},
		"signaling/operation.result": {ex("ok", wire.BrowserOperationResult{Envelope: env(), MachineID: machineID, Key: "opkey-1", OpID: opID, State: "succeeded", Target: &wire.Ref{Kind: "terminal", ID: termID}}),
			{id: "sealed", note: "app.discover's answer, relayed as the engine sealed it (no op_id: nothing is recorded)",
				v: wire.BrowserOperationResult{Envelope: env(), MachineID: machineID, Key: "opkey-14", State: "succeeded", Sealed: sealedAnswer}},
			ex("name-taken", wire.BrowserOperationResult{Envelope: env(), MachineID: machineID, Key: "opkey-7", OpID: opID, State: "failed", Target: &wire.Ref{Kind: "terminal", ID: termID},
				Error: &wire.OpError{Code: "name_taken", Message: "This machine already has a terminal named shell.", Retryable: false}})},
		"signaling/heartbeat":     {ex("ok", wire.Heartbeat{Envelope: env(), TS: now})},
		"signaling/tab.challenge": {ex("ok", wire.TabChallenge{Envelope: env(), Nonce: tabNonce})},
		"signaling/tab.auth":      {ex("ok", wire.TabAuth{Envelope: env(), JKT: b32("jkt"), Sig: tabSig})},
		"signaling/tab.copy":      {ex("off", wire.TabCopy{Envelope: env(), Copy: "off"}), ex("ask", wire.TabCopy{Envelope: env(), Copy: "ask"})},

		// http
		"http/enrollment.start.request":    {ex("ok", wire.EnrollmentStartRequest{DevicePub: b32("device"), Hints: hints}), ex("no-hints", wire.EnrollmentStartRequest{DevicePub: b32("device"), Hints: wire.Hints{}})},
		"http/enrollment.start.response":   {ex("ok", wire.EnrollmentStartResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN", DeviceCode: b32("device code"), UserCode: "BCDFGHJK", VerificationURI: cpOrigin + "/enroll", EnrollChallenge: b32("enroll"), ExpiresIn: 600, Interval: 5})},
		"http/enrollment.exchange.request": {ex("ok", wire.EnrollmentExchangeRequest{DeviceCode: b32("device code")})},
		"http/enrollment.exchange.response": {
			ex("ok", wire.EnrollmentExchangeResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN",
				Approver: wire.Approver{Name: "Ada Lovelace", Email: "ada@example.com", EmailVerified: true, Issuer: "https://accounts.google.com"},
				Tenant:   wire.Tenant{ID: tenantID, Name: "Ada's machines"}, OwnerUserID: userID}),
			ex("replacement", wire.EnrollmentExchangeResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN",
				Approver: wire.Approver{Name: "Ada", Email: "ada@example.com", EmailVerified: false, Issuer: "https://id.example"},
				Tenant:   wire.Tenant{ID: tenantID, Name: "Ada"}, OwnerUserID: userID, ReplacesMachineID: machineID}),
			ex("no-email", wire.EnrollmentExchangeResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN",
				Approver: wire.Approver{Name: "Ada", EmailVerified: false, Issuer: "https://id.example"},
				Tenant:   wire.Tenant{ID: tenantID, Name: "Ada"}, OwnerUserID: userID}),
		},
		"http/enrollment.confirm.request":  {ex("ok", wire.EnrollmentConfirmRequest{DeviceCode: b32("device code"), Decision: "accept", Sig: b64sig("confirm")})},
		"http/enrollment.confirm.response": {ex("ok", wire.EnrollmentConfirmResponse{MachineID: machineID, KeyVersion: 1, Owner: wire.Principal{Iss: cpOrigin, Sub: userID, Ten: tenantID}, ContinuityToken: b32("ct"), PermitAnchors: anchors})},
		"http/enrollment.lookup.request":   {ex("ok", wire.EnrollmentLookupRequest{UserCode: "BCDFGHJK"})},
		"http/enrollment.lookup.response": {ex("ok", wire.EnrollmentLookupResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN", Hints: hints, KeyFingerprint: "ABCD-EFGH-IJKL-MNOP-QRST", StartNetwork: "203.0.113.0/24", ExpiresAt: now + 600000}),
			ex("ipv6", wire.EnrollmentLookupResponse{EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN", Hints: hints, KeyFingerprint: "ABCD-EFGH-IJKL-MNOP-QRST", StartNetwork: "2001:db8:1::/48", ExpiresAt: now + 600000})},
		"http/enrollment.approve.request": {ex("ok", wire.EnrollmentApproveRequest{UserCode: "BCDFGHJK", EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN", TenantID: tenantID, Alias: "build box"}), ex("replace", wire.EnrollmentApproveRequest{UserCode: "BCDFGHJK", EnrollmentID: "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN", TenantID: tenantID, ReplacesMachineID: machineID})},
		"http/connection.create.request": {ex("ok", wire.ConnectionCreateRequest{UserID: userID, MachineID: machineID, Resource: termID, FPB: b32("fp_b"), Transport: "auto"}),
			ex("guest", wire.ConnectionCreateRequest{UserID: guestID, MachineID: machineID, Resource: termID, FPB: b32("fp_b"), Transport: "auto", ShareID: shareID}),
			ex("guest-app", wire.ConnectionCreateRequest{UserID: guestID, MachineID: machineID, Resource: appID, FPB: b32("fp_b"), Transport: "auto", ShareID: appShare}),
			ex("guest-replaces", wire.ConnectionCreateRequest{UserID: guestID, MachineID: machineID, Resource: appID, FPB: b32("fp_b"), Transport: "relay", ShareID: appShare, Replaces: cid})},
		"http/connection.create.response": {ex("ok", wire.ConnectionCreateResponse{CID: cid, Permit: permit, HostKey: wire.HostKey{Pub: b32("host"), KeyVersion: 1}, ICEServers: ice}),
			ex("relay-exhausted", wire.ConnectionCreateResponse{CID: cid, Permit: permit, HostKey: wire.HostKey{Pub: b32("host"), KeyVersion: 1}, ICEServers: []wire.ICEServer{{URLs: []string{"stun:turn.lem.example:3478"}}}, Relay: "exhausted"}),
			ex("guest-view", wire.ConnectionCreateResponse{CID: cid, Permit: permit, HostKey: wire.HostKey{Pub: b32("host"), KeyVersion: 1}, ICEServers: ice, Mode: "view"})},
		"http/share.create.request": {ex("ok", wire.ShareCreateRequest{MachineID: machineID, Resource: termID, Role: "terminal.viewer", Lifetime: 604800, Email: "bob@example.com"}),
			ex("link", wire.ShareCreateRequest{MachineID: machineID, Resource: termID, Role: "terminal.typist"}),
			ex("app", wire.ShareCreateRequest{MachineID: machineID, Resource: appID, Role: "app.user", Lifetime: 604800, Email: "bob@example.com"})},
		"http/share.create.response": {ex("ok", wire.ShareCreateResponse{Share: invitedShare, Token: b32("link")}),
			ex("app", wire.ShareCreateResponse{Share: invitedAppShare, Token: b32("app link")})},
		"http/share.response": {ex("accepted", wire.ShareResponse{Share: acceptedShare}), ex("active", wire.ShareResponse{Share: activeShare}),
			{id: "app-held", note: "an active app share while another program serves its port: guests are paused until the owner continues", v: wire.ShareResponse{Share: heldAppShare}}},
		"http/share.list.response": {ex("ok", wire.ShareListResponse{Shares: []wire.ShareView{activeShare, invitedShare, endedShare}}), ex("none", wire.ShareListResponse{Shares: []wire.ShareView{}}),
			ex("apps", wire.ShareListResponse{Shares: []wire.ShareView{heldAppShare, invitedAppShare, activeShare}})},
		"http/shared.list.response": {ex("ok", wire.SharedListResponse{Shares: []wire.ShareView{activeShare, invitedShare}, InvitationsTotal: 1}),
			ex("app", wire.SharedListResponse{Shares: []wire.ShareView{heldAppShare}, InvitationsTotal: 0})},
		"http/share.confirm.request": {ex("ok", wire.ShareConfirmRequest{GranteeID: guestID, Role: "terminal.viewer", Lifetime: 604800}),
			ex("app", wire.ShareConfirmRequest{GranteeID: guestID, Role: "app.user", Lifetime: 604800})},
		"http/share.revoke.request":  {ex("ok", wire.ShareRevokeRequest{})},
		"http/share.leave.request":   {ex("ok", wire.ShareLeaveRequest{})},
		"http/share.dismiss.request": {ex("ok", wire.ShareDismissRequest{})},
		"http/share.repin.request":   {ex("ok", wire.ShareRepinRequest{})},
		"http/invitation.request":    {ex("token", wire.InvitationRequest{Token: b32("link")}), ex("share-id", wire.InvitationRequest{ShareID: shareID})},
		"http/presence.response": {ex("ok", wire.PresenceResponse{Online: true, AttachedBy: []wire.PresenceItem{
			{Resource: termID, UserID: userID, Mode: "control", Name: "Ada"}, {Resource: termID, UserID: guestID, Mode: "view", Name: "Bob"},
			{Resource: termID, Mode: "view"}}}),
			ex("offline", wire.PresenceResponse{Online: false, AttachedBy: []wire.PresenceItem{}}),
			{id: "app", note: "an app's connections, mode use: the owner in two tabs and a guest", v: wire.PresenceResponse{Online: true, AttachedBy: []wire.PresenceItem{
				{Resource: appID, UserID: userID, Mode: wire.ModeUse, Name: "Ada"}, {Resource: appID, UserID: userID, Mode: wire.ModeUse, Name: "Ada"},
				{Resource: appID, UserID: guestID, Mode: wire.ModeUse, Name: "Bob"}}}},
			{id: "tab-owner", note: "GET /__lem/tab/presence in the owner's own tab: the resource's active shares too", v: wire.PresenceResponse{Online: true, AttachedBy: []wire.PresenceItem{
				{Resource: termID, UserID: userID, Mode: "control", Name: "Ada"}, {Resource: termID, UserID: guestID, Mode: "view", Name: "Bob"}},
				Shares: []wire.TabShare{{ID: shareID, GranteeID: guestID, GranteeName: "Bob", Role: "terminal.viewer", State: "active"}}}}},
		"http/report.create.request": {ex("ok", wire.ReportCreateRequest{ShareID: shareID, Reason: "spam", Text: "an invitation I did not ask for"}),
			ex("no-text", wire.ReportCreateRequest{ShareID: shareID, Reason: "impersonation"}),
			ex("link", wire.ReportCreateRequest{ShareID: shareID, Reason: "phishing", Text: "a link from a stranger", Token: b32("link")})},
		"http/tab.create.request": {
			ex("owner", wire.TabCreateRequest{UserID: userID, MachineID: machineID, Resource: appID, Binding: b32("binding"), OpenID: id16("open")}),
			ex("owner-copy", wire.TabCreateRequest{UserID: userID, MachineID: machineID, Resource: termID, Copy: "ask", Binding: b32("binding"), OpenID: id16("open")}),
			ex("guest", wire.TabCreateRequest{UserID: userID, MachineID: machineID, Resource: termID, ShareID: shareID, Binding: b32("binding"), OpenID: id16("open")}),
		},
		"http/tab.create.response": {ex("ok", wire.TabCreateResponse{URL: "https://tqzk3m7yd2c4v5xn6bwa.u.lem.test/__lem/tab/land#i=" + id16("open") + "&c=" + b32("code")})},
		"http/tab.copy.request":    {ex("off", wire.TabCopyRequest{MachineID: machineID, Copy: "off"}), ex("ask", wire.TabCopyRequest{MachineID: machineID, Copy: "ask"})},
		"http/tab.resolve.response": {ex("owner", wire.TabResolveResponse{MachineID: machineID, Resource: appID}),
			ex("guest", wire.TabResolveResponse{MachineID: machineID, Resource: termID, ShareID: shareID})},
		"http/tab.nonce.request":  {ex("ok", wire.TabNonceRequest{})},
		"http/tab.nonce.response": {ex("ok", wire.TabNonceResponse{Nonce: tabNonce})},
		"http/tab.session.request": {
			ex("exchange", wire.TabSessionRequest{Code: b32("code"), O: b32("o"), JWK: &wire.TabJWK{Kty: "EC", Crv: "P-256", X: b32("x"), Y: b32("y")}, Sig: tabSig}),
			ex("webcrypto-jwk", wire.TabSessionRequest{Code: b32("code"), O: b32("o"), JWK: &wire.TabJWK{Kty: "EC", Crv: "P-256", X: b32("x"), Y: b32("y"), Ext: ptr(true), KeyOps: []string{"verify"}}, Sig: tabSig}),
			{id: "burn", note: "no record of the open in this browser: the code alone, which the CP spends", v: wire.TabSessionRequest{Code: b32("code")}},
		},
		"http/tab.token.request": {ex("ok", wire.TabTokenRequest{Nonce: tabNonce, JKT: b32("jkt"), Sig: tabSig})},
		"http/tab.token.response": {
			ex("live", wire.TabTokenResponse{State: "live", Token: b32("token"), ExpiresIn: 300}),
			ex("signed-out", wire.TabTokenResponse{State: "signed_out"}), ex("expired", wire.TabTokenResponse{State: "expired"}),
			ex("share-ended", wire.TabTokenResponse{State: "share_ended"}), ex("gone", wire.TabTokenResponse{State: "gone"}),
			ex("replaced", wire.TabTokenResponse{State: "replaced"}), ex("rekeyed", wire.TabTokenResponse{State: "rekeyed"}),
		},
		"http/tab.me.response": {
			ex("owner-app", wire.TabMeResponse{UserID: userID, OwnerID: userID, MachineID: machineID, Resource: appID, Kind: "app", Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"},
				EngineVersion: "0.1.9", ResourceLabel: "grafana", MachineAlias: "nas", AccountName: "Ada Lovelace", Copy: "off"}),
			ex("owner-terminal", wire.TabMeResponse{UserID: userID, OwnerID: userID, MachineID: machineID, Resource: termID, Kind: "terminal", ResourceLabel: "shell", MachineAlias: "nas",
				AccountName: "Ada Lovelace", Copy: "allow"}),
			ex("guest-app", wire.TabMeResponse{UserID: guestID, OwnerID: userID, MachineID: machineID, Resource: appID, Kind: "app", Upstream: &wire.FrameUpstream{Port: 3000, Family: "v6"},
				ResourceLabel: "grafana", MachineAlias: "nas", AccountName: "Grace", ShareID: shareID, Role: "app.user", OwnerName: "Ada Lovelace", Held: "listener_changed", Copy: "off"}),
		},
		"http/tab.connection.create.request": {ex("ok", wire.TabConnectionCreateRequest{FPB: b32("fp_b"), Transport: "auto", Nonce: tabNonce, JKT: b32("jkt"), Sig: tabSig}),
			ex("replaces", wire.TabConnectionCreateRequest{FPB: b32("fp_b"), Transport: "relay", Replaces: cid, Nonce: tabNonce, JKT: b32("jkt"), Sig: tabSig})},
		"http/tab.revoke.request":     {ex("ok", wire.TabRevokeRequest{Nonce: tabNonce, JKT: b32("jkt"), Sig: tabSig})},
		"http/report.create.response": {ex("ok", wire.ReportCreateResponse{ID: "rpt01JDX5Q0Z8K3M4N5P6R7S8T9RP"})},
		// The first example is own only: the derived rejects drop each of
		// its members, and without own no pool is left (a variant's rule).
		"http/relay.usage.response": {ex("ok", wire.RelayUsageResponse{Own: &wire.RelayPoolUsage{Used: 3_200_000_000, Allowance: 20_000_000_000}, ResetsAt: 1796083200000}),
			ex("both", wire.RelayUsageResponse{Own: &wire.RelayPoolUsage{Used: 3_200_000_000, Allowance: 20_000_000_000},
				Shared: &wire.RelayPoolUsage{Used: 700_000_000, Allowance: 20_000_000_000}, ResetsAt: 1796083200000}),
			ex("shared-only", wire.RelayUsageResponse{Shared: &wire.RelayPoolUsage{Used: 0, Allowance: 5_000_000_000}, ResetsAt: 1796083200000})},
		"http/operation.create.request":  {ex("ok", wire.OperationCreateRequest{MachineID: machineID, Request: b64([]byte(opDoc))})},
		"http/operation.create.response": {ex("ok", wire.OperationCreateResponse{Key: "opkey-1"})},
		"http/machine.list.response": {ex("ok", wire.MachineListResponse{Machines: []wire.MachineSummary{
			{MachineID: machineID, Alias: "build box", Status: "active", Online: true, KeyVersion: 1, LastSeen: ptr(int64(now))},
			{MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", Alias: "old laptop", Status: "revoked", Online: false, KeyVersion: 2},
		}}), ex("engine-versions", wire.MachineListResponse{Machines: []wire.MachineSummary{
			{MachineID: machineID, Alias: "build box", Status: "active", Online: true, KeyVersion: 1, LastSeen: ptr(int64(now)), EngineVersion: "lem-0.1.3"},
			{MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", Alias: "old laptop", Status: "active", Online: false, KeyVersion: 1,
				LastSeen: ptr(int64(now - 86400000)), EngineVersion: "lem-dev"},
		}})},
		"http/resource.list.response": {ex("ok", wire.ResourceListResponse{MachineID: machineID, StateID: id16("state"), Seq: 8,
			Resources: []wire.InventoryItem{termItem, appItem}, Unknown: []wire.Ref{{Kind: "app", ID: "app_01JDX5Q0Z8K3M4N5P6R7S8T9VY"}}})},
		"http/me.response": {
			ex("ok", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Email: "ada@example.com", Name: "Ada Lovelace"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin}),
			ex("no-email", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://id.example", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: false, CPOrigin: cpOrigin}),
			ex("session-id", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin, SessionID: "sd_9sKq2mVbX1rT0aYpL3nW"}),
			ex("notices", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://github.com", Name: "ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: false, CPOrigin: cpOrigin, SessionID: "sd_9sKq2mVbX1rT0aYpL3nW",
				Notices: []wire.MachineNotice{
					{Seq: 1042, Kind: "rekeyed", MachineID: machineID, Alias: "build box", At: now, Network: "2001:db8:1::/48"},
					{Seq: 1001, Kind: "added", MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9ME", Alias: "studio", CurrentAlias: "workstation", At: now - 86400000},
					{Seq: 1041, Kind: "added", MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", Alias: "old laptop", At: now - 86400000},
				}}),
			ex("latest-engine", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin, SessionID: "sd_9sKq2mVbX1rT0aYpL3nW",
				LatestEngineVersion: "v0.1.4"}),
			ex("sharing", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin, Sharing: true}),
			ex("app-sharing", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin, Sharing: true, AppSharing: true}),
			ex("panes", wire.MeResponse{User: wire.MeUser{ID: userID, Issuer: "https://accounts.google.com", Name: "Ada"},
				Tenant: wire.Tenant{ID: tenantID, Name: "Personal"}, StepUpFresh: true, CPOrigin: cpOrigin, Panes: true}),
		},
		"http/session.list.response": {ex("ok", wire.SessionListResponse{Provider: "Google", Sessions: []wire.SessionInfo{
			{SessionID: "sd_9sKq2mVbX1rT0aYpL3nW", SignedInAt: now, Network: "203.0.113.0/24", Agent: "Firefox on Linux", Current: true},
			{SessionID: "sd_AAAAAAAAAAAAAAAAAAAA", SignedInAt: now - 3600000, Current: false},
		}}), ex("machine-changes", wire.SessionListResponse{Provider: "GitHub", Sessions: []wire.SessionInfo{
			{SessionID: "sd_9sKq2mVbX1rT0aYpL3nW", SignedInAt: now, Current: true},
		}, MachineChanges: []wire.MachineNotice{
			{Seq: 1042, Kind: "rekeyed", MachineID: machineID, Alias: "build box", At: now, Network: "2001:db8:1::/48"},
			{Seq: 1001, Kind: "added", MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9ME", Alias: "studio", CurrentAlias: "workstation", At: now - 86400000},
			{Seq: 977, Kind: "added", MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", Alias: "old laptop", At: now - 30*86400000},
		}})},
		"http/notice.ack.request": {ex("ok", wire.NoticeAckRequest{Seq: 1042})},
		"http/workspace.response": {
			ex("none", wire.WorkspaceResponse{UserID: userID, Revision: 0, State: emptyWorkspace}),
			ex("split", wire.WorkspaceResponse{UserID: userID, Revision: 7, State: splitWorkspace}),
			ex("v2", wire.WorkspaceResponse{UserID: userID, Revision: 8, State: v2(wsBase())}),
			{id: "v2-near-maximal", note: "the near-maximal version-2 document as the CP writes it back, with the longest user ID: about 23.5 KB (ADR-0015 M-10)",
				v: wire.WorkspaceResponse{UserID: maximalUser, Revision: 9007199254740991, State: v2(maximalWorkspace())}},
		},
		"http/workspace.put.request": {
			ex("first", wire.WorkspacePutRequest{UserID: userID, Revision: 0, State: wire.WorkspaceState{V: 1,
				Tabs:   []wire.WorkspaceTab{{ID: "tab_Kq2mVbX1", MachineID: machineID, Kind: "terminal", Ref: termID}},
				Layout: "single", Panes: []string{"tab_Kq2mVbX1", ""}, Focus: 0}}),
			ex("split", wire.WorkspacePutRequest{UserID: userID, Revision: 7, State: splitWorkspace}),
			ex("v2", wire.WorkspacePutRequest{UserID: userID, Revision: 8, State: v2(wsBase())}),
			{id: "v2-near-maximal", note: "the near-maximal version-2 document with the longest user ID: under the 32 KiB cap, over 16 KiB (ADR-0015 M-10)",
				v: wire.WorkspacePutRequest{UserID: maximalUser, Revision: 9007199254740991, State: v2(maximalWorkspace())}},
		},
		"http/workspace.put.response":  {ex("ok", wire.WorkspacePutResponse{Revision: 8})},
		"http/workspace.conflict":      {ex("ok", workspaceConflict(9, splitWorkspace)), ex("v2", workspaceConflict(9, v2(wsBase())))},
		"http/auth.logout_all.request": {ex("ok", wire.LogoutAllRequest{})},
		"http/auth.logout.request":     {ex("ok", wire.LogoutRequest{})},
		"http/machine.revoke.request":  {ex("ok", wire.MachineRevokeRequest{})},
		"http/machine.rename.request":  {ex("ok", wire.MachineRenameRequest{Alias: "workstation"}), ex("unicode", wire.MachineRenameRequest{Alias: "Ada’s laptop"})},
		"http/problem":                 {ex("not-found", mustProblem("not_found")), ex("pending", mustProblem("authorization_pending")), ex("internal", mustProblem("internal")), ex("not-reported", mustProblem("not_reported")), ex("relay-exhausted", mustProblem("relay_exhausted")), ex("alias-taken", mustProblem("alias_taken")), ex("invitation-mismatch", mustProblem("invitation_mismatch")), ex("limit-reached", mustProblem("limit_reached")), ex("limit-named", limitProblem("invitations_pending")), ex("engine-outdated", mustProblem("engine_outdated")), ex("rate-limited-network", networkProblem()), ex("unknown-key", mustProblem("unknown_key"))},

		// frame
		"frame/init": {
			ex("terminal", wire.FrameInit{FrameEnvelope: fenv(), Kind: "terminal", UserID: userID, MachineID: machineID, ResourceID: termID}),
			ex("terminal-scroll", wire.FrameInit{FrameEnvelope: fenv(), Kind: "terminal", UserID: userID, MachineID: machineID, ResourceID: termID, Scroll: ptr(false)}),
			ex("terminal-copy", wire.FrameInit{FrameEnvelope: fenv(), Kind: "terminal", UserID: userID, MachineID: machineID, ResourceID: termID, Copy: ptr(true)}),
			ex("terminal-copy-off", wire.FrameInit{FrameEnvelope: fenv(), Kind: "terminal", UserID: userID, MachineID: machineID, ResourceID: termID, Copy: ptr(false), CopyOff: ptr(true)}),
			ex("app", wire.FrameInit{FrameEnvelope: fenv(), Kind: "app", UserID: userID, MachineID: machineID, ResourceID: appID, Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"}}),
			ex("app-path", wire.FrameInit{FrameEnvelope: fenv(), Kind: "app", UserID: userID, MachineID: machineID, ResourceID: appID, Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"}, Path: "/d/abc/grafana?orgId=1&from=now-6h"}),
			ex("app-path-encoded", wire.FrameInit{FrameEnvelope: fenv(), Kind: "app", UserID: userID, MachineID: machineID, ResourceID: appID, Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"}, Path: "/%E2%9C%93/__bb/..x/.y/_z/__lex?a=/../__bb"}),
			ex("app-path-root-query", wire.FrameInit{FrameEnvelope: fenv(), Kind: "app", UserID: userID, MachineID: machineID, ResourceID: appID, Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"}, Path: "/?q=/__bb/x"}),
			ex("app-path-dots-in-name", wire.FrameInit{FrameEnvelope: fenv(), Kind: "app", UserID: userID, MachineID: machineID, ResourceID: appID, Upstream: &wire.FrameUpstream{Port: 5173, Family: "v4"}, Path: "/.well-known/x/...a/b..?x=../y"}),
		},
		"frame/prepare": {ex("ok", wire.FramePrepare{FrameEnvelope: fenv()})},
		"frame/offer": {ex("ok", wire.FrameOffer{FrameEnvelope: fenv(), CID: cid, SDP: sdp, ICEServers: ice, Transport: "relay"}),
			ex("view", wire.FrameOffer{FrameEnvelope: fenv(), CID: cid, SDP: sdp, ICEServers: ice, Transport: "auto", Mode: "view"})},
		"frame/restart": {ex("ok", wire.FrameRestart{FrameEnvelope: fenv(), CID: cid, SDP: sdp, ICEServers: ice}),
			ex("stun-only", wire.FrameRestart{FrameEnvelope: fenv(), CID: cid, SDP: sdp, ICEServers: []wire.ICEServer{{URLs: []string{"stun:turn.lem.example:3478"}}}})},
		"frame/ice":            {ex("ok", wire.FrameICE{FrameEnvelope: fenv(), CID: cid, Candidate: candidate})},
		"frame/close":          {ex("ok", wire.FrameClose{FrameEnvelope: fenv(), CID: cid, Reason: "signout"})},
		"frame/ready":          {ex("ok", wire.FrameReady{FrameEnvelope: fenv(), Build: "0123456789ab"})},
		"frame/fp":             {ex("ok", wire.FrameFP{FrameEnvelope: fenv(), FPB: b32("fp_b")})},
		"frame/answer":         {ex("ok", wire.FrameAnswer{FrameEnvelope: fenv(), CID: cid, SDP: sdp})},
		"frame/state":          {ex("ok", wire.FrameState{FrameEnvelope: fenv(), CID: cid, S: "open"}), ex("path", wire.FrameState{FrameEnvelope: fenv(), CID: cid, S: "open", Path: "relay"}), ex("disconnected", wire.FrameState{FrameEnvelope: fenv(), CID: cid, S: "disconnected"})},
		"frame/clear":          {ex("ok", wire.FrameClear{FrameEnvelope: fenv()})},
		"frame/focus":          {ex("ok", wire.FrameFocus{FrameEnvelope: fenv()})},
		"frame/cleared":        {ex("ok", wire.FrameCleared{FrameEnvelope: fenv()})},
		"frame/clear_failed":   {ex("ok", wire.FrameClearFailed{FrameEnvelope: fenv()})},
		"frame/copy":           {ex("allow", wire.FrameCopy{FrameEnvelope: fenv(), Allow: true}), ex("ask", wire.FrameCopy{FrameEnvelope: fenv()}), ex("off", wire.FrameCopy{FrameEnvelope: fenv(), Off: ptr(true)}), ex("paused", wire.FrameCopy{FrameEnvelope: fenv(), Allow: true, Paused: ptr(true)})},
		"frame/copy_ask":       {ex("ok", wire.FrameCopyAsk{FrameEnvelope: fenv()})},
		"frame/copy_supported": {ex("ok", wire.FrameCopySupported{FrameEnvelope: fenv()})},
		"frame/keys":           {ex("has", wire.FrameKeys{FrameEnvelope: fenv(), Has: true}), ex("lost", wire.FrameKeys{FrameEnvelope: fenv()})},
		"frame/focus_out":      {ex("ok", wire.FrameFocusOut{FrameEnvelope: fenv()})},
		"frame/view_size":      {ex("ok", wire.FrameViewSize{FrameEnvelope: fenv(), CID: cid, Cols: 120, Rows: 40}), ex("smallest", wire.FrameViewSize{FrameEnvelope: fenv(), CID: cid, Cols: 2, Rows: 2}), ex("largest", wire.FrameViewSize{FrameEnvelope: fenv(), CID: cid, Cols: 1000, Rows: 1000})},
		"frame/stream_end":     {ex("refused", wire.FrameStreamEnd{FrameEnvelope: fenv(), CID: cid, Reason: "refused"}), ex("ended", wire.FrameStreamEnd{FrameEnvelope: fenv(), CID: cid, Reason: "ended"})},
		"frame/title":          {ex("ok", wire.FrameTitle{FrameEnvelope: fenv(), S: "vim main.go — ~/src/lem"}), ex("none", wire.FrameTitle{FrameEnvelope: fenv()}), ex("longest", wire.FrameTitle{FrameEnvelope: fenv(), S: strings.Repeat("é", 60)})},
		"frame/bell":           {ex("ok", wire.FrameBell{FrameEnvelope: fenv()})},
		"frame/status":         {ex("none", wire.FrameStatus{FrameEnvelope: fenv(), S: "none"}), ex("idle", wire.FrameStatus{FrameEnvelope: fenv(), S: "idle"}), ex("working", wire.FrameStatus{FrameEnvelope: fenv(), S: "working"}), ex("blocked", wire.FrameStatus{FrameEnvelope: fenv(), S: "blocked"}), ex("done", wire.FrameStatus{FrameEnvelope: fenv(), S: "done"}), ex("error", wire.FrameStatus{FrameEnvelope: fenv(), S: "error"})},
		"frame/content":        {ex("loading", wire.FrameContent{FrameEnvelope: fenv(), S: "loading"}), ex("loaded", wire.FrameContent{FrameEnvelope: fenv(), S: "loaded"}), ex("failed", wire.FrameContent{FrameEnvelope: fenv(), S: "failed"})},

		// operation documents
		"operation/terminal.create": {
			ex("ok", wire.TerminalCreate{Key: "opkey-1", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.TerminalCreateArgs{Label: "build", Cols: 80, Rows: 24}}),
			ex("cwd", wire.TerminalCreate{Key: "opkey-3", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.TerminalCreateArgs{Label: "café", Cols: 120, Rows: 40, Cwd: "/home/ada/src/lem"}}),
		},
		"operation/terminal.stop": {ex("ok", wire.TerminalStop{Key: "opkey-4", Target: wire.Ref{Kind: "terminal", ID: termID}})},
		"operation/app.create": {
			ex("ok", wire.AppCreate{Key: "opkey-5", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.AppCreateArgs{Label: "vite", Port: 5173}}),
			ex("pinned", wire.AppCreate{Key: "opkey-6", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.AppCreateArgs{Label: "ollama", Port: 11434, Addr: "127.0.0.1", ListenerUID: uid(998)}}),
			ex("none", wire.AppCreate{Key: "opkey-7", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.AppCreateArgs{Label: "dnat", Port: 8080, Addr: "::1", ListenerUID: &wire.ListenerUID{None: true}}}),
		},
		"operation/app.delete": {ex("ok", wire.AppDelete{Key: "opkey-8", Target: wire.Ref{Kind: "app", ID: appID}})},
		"operation/app.discover": {ex("ok", wire.AppDiscover{Key: "opkey-14", Target: wire.Ref{Kind: "machine", ID: machineID},
			Args: wire.AppDiscoverArgs{ReplyKey: replyKey()}}),
			{id: "at-v3", version: wire.VersionDiscovery, note: "on a version 3 session, the first that defines it",
				v: wire.AppDiscover{Key: "opkey-14", Target: wire.Ref{Kind: "machine", ID: machineID}, Args: wire.AppDiscoverArgs{ReplyKey: replyKey()}}}},
		"operation/terminal.rename": {
			ex("ok", wire.TerminalRename{Key: "opkey-9", Target: wire.Ref{Kind: "terminal", ID: termID}, Args: wire.RenameArgs{Label: "build logs"}}),
			ex("unicode", wire.TerminalRename{Key: "opkey-10", Target: wire.Ref{Kind: "terminal", ID: termID}, Args: wire.RenameArgs{Label: "café ☕"}}),
		},
		"operation/app.rename": {ex("ok", wire.AppRename{Key: "opkey-11", Target: wire.Ref{Kind: "app", ID: appID}, Args: wire.RenameArgs{Label: "grafana"}})},
		"operation/share.grant": {ex("ok", wire.ShareGrant{Key: "opkey-12", Target: wire.Ref{Kind: "terminal", ID: termID},
			Args: wire.ShareGrantArgs{GrantID: shareID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "terminal.typist", NotAfter: now + 86400000, Display: "Bob"}}),
			ex("no-display", wire.ShareGrant{Key: "opkey-13", Target: wire.Ref{Kind: "terminal", ID: termID},
				Args: wire.ShareGrantArgs{GrantID: shareID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "terminal.viewer", NotAfter: now + 86400000}}),
			{id: "at-v2", version: wire.VersionSharing, note: "a terminal grant on a version 2 session, as before",
				v: wire.ShareGrant{Key: "opkey-13", Target: wire.Ref{Kind: "terminal", ID: termID},
					Args: wire.ShareGrantArgs{GrantID: shareID, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "terminal.viewer", NotAfter: now + 86400000}}},
			{id: "app", version: wire.VersionAppSharing, note: "an app, Can use: only on a version 4 session (ADR-0013 §10.1); no display",
				v: wire.ShareGrant{Key: "opkey-15", Target: wire.Ref{Kind: "app", ID: appID},
					Args: wire.ShareGrantArgs{GrantID: appShare, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "app.user", NotAfter: now + 7*86400000}}},
			{id: "app-repin", version: wire.VersionAppSharing, note: "Continue sharing: the held share's own values, unchanged, with repin",
				v: wire.ShareGrant{Key: "opkey-16", Target: wire.Ref{Kind: "app", ID: appID},
					Args: wire.ShareGrantArgs{GrantID: appShare, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestID}, Role: "app.user", NotAfter: now + 7*86400000, Repin: true}}}},
	}
}

func mustProblem(code string) wire.Problem {
	p, err := wire.NewProblem(code)
	if err != nil {
		panic(err)
	}
	return p
}

// networkProblem is rate_limited by a wider network's limit.
func networkProblem() wire.Problem {
	p := mustProblem("rate_limited")
	p.Scope = wire.ScopeNetwork
	return p
}

// limitProblem is limit_reached naming the limit hit.
func limitProblem(limit string) wire.Problem {
	p := mustProblem("limit_reached")
	p.Limit = limit
	return p
}

// ---------------------------------------------------------------------------
// Hand-written rejects, by channel

func rj(id, name, text, note string) Case {
	return Case{ID: id, Name: name, JSON: text, OK: false, Note: note}
}

// rjV is a refused operation document checked at a session's version.
func rjV(version int, id, name, text, note string) Case {
	c := rj(id, name, text, note)
	c.Version = version
	return c
}

func handRejects(channel string) []Case {
	e := `"v":1,"id":"` + msgID + `"`
	switch channel {
	case wire.ChanControl:
		big := `{"type":"heartbeat",` + e + `,"ts":1,"pad":"` + strings.Repeat("x", 262144) + `"}`
		return []Case{
			rj("unknown-type", "", `{"type":"auth.bypass",`+e+`}`, "unknown message types are refused"),
			rj("no-type", "", `{`+e+`,"ts":1}`, ""),
			rj("type-case", "", `{"type":"Heartbeat",`+e+`,"ts":1}`, "names are exact"),
			rj("not-object", "", `[{"type":"heartbeat",`+e+`,"ts":1}]`, ""),
			rj("trailing-data", "", `{"type":"heartbeat",`+e+`,"ts":1}{}`, ""),
			rj("oversize", "", big, "over the 256 KiB channel cap"),
			rj("id-lower", "heartbeat", `{"type":"heartbeat","v":1,"id":"01jdx5q0z8k3m4n5p6r7s8t9aa","ts":1}`, "ULIDs are upper case"),
			rj("ts-float", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":1.0}`, "integers are canonical"),
			rj("ts-exponent", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":1e3}`, ""),
			rj("ts-negative", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":-1}`, ""),
			rj("ts-leading-zero", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":01}`, ""),
			rj("ts-string", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":"1"}`, ""),
			rj("ts-2^53", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":9007199254740992}`, ""),
			rj("v-string", "heartbeat", `{"type":"heartbeat","v":"1","id":"`+msgID+`","ts":1}`, ""),
			rj("dup-exact", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":1,"ts":2}`, ""),
			rj("dup-escaped", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":1,"\u0074s":2}`, "a duplicate written as an escape"),
			rj("cid-stray-bits", "lease.extend", `{"type":"lease.extend",`+e+`,"cid":"`+cid[:21]+`B"}`, "16 bytes exactly"),
			rj("cid-padded", "lease.extend", `{"type":"lease.extend",`+e+`,"cid":"`+cid+`=="}`, ""),
			rj("disconnect-code", "disconnect", `{"type":"disconnect",`+e+`,"code":1000,"reason":""}`, "only Lem's close codes"),
			rj("error-reason-unknown", "connection.error", `{"type":"connection.error",`+e+`,"cid":"`+cid+`","code":"rejected","reason":"nope"}`, ""),
			rj("sdp-nul", "connection.answer", `{"type":"connection.answer",`+e+`,"cid":"`+cid+`","sdp":"v=0\u0000"}`, "printable ASCII, CR, LF"),
			rj("sdp-non-ascii", "connection.answer", `{"type":"connection.answer",`+e+`,"cid":"`+cid+`","sdp":"v=0 café"}`, ""),
			rj("grants-at-v1", "policy.revoke", `{"type":"policy.revoke",`+e+`,"epoch":1,"permit_ids":[],"grants":["`+shareID+`"]}`, "a member of version 2 in a version 1 message"),
			rj("inventory-grants-at-v1", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[]}`, "a member of version 2 in a version 1 message"),
			rj("attached-by-at-v1", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[],"attached_by":[]}`, "a member of version 2 in a version 1 message"),
			rj("hello-at-v2", "hello", `{"type":"hello","v":2,"id":"`+msgID+`","engine_version":"0.1.0","proto":[1,2],"machine_id":"`+machineID+`","state_id":"`+id16("state")+`","inventory_seq":0,"capabilities":[]}`, "hello is frozen at version 1"),
			rj("hello-ack-at-v2", "hello_ack", `{"type":"hello_ack","v":2,"id":"`+msgID+`","proto":2,"server_time":1,"policy_epoch":0,"origin_suffix":"lemhost.example"}`, "hello_ack is frozen at version 1"),
			rj("revoke-grant-not-share", "policy.revoke", `{"type":"policy.revoke","v":2,"id":"`+msgID+`","epoch":1,"permit_ids":[],"grants":["`+termID+`"]}`, "shr_ IDs only"),
			rj("share-grantee-link", "inventory.snapshot", `{"type":"inventory.snapshot","v":2,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[{"id":"`+shareID+`","resource":"`+termID+`","grantee":{"kind":"link"},"role":"terminal.viewer","not_after":1}]}`, "a Lem user only in this version"),
			rj("attached-mode-other", "inventory.snapshot", `{"type":"inventory.snapshot","v":2,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"attached_by":[{"resource":"`+termID+`","sub":"u","mode":"admin"}]}`, "control or view"),
			rj("held-at-v3", "inventory.snapshot", `{"type":"inventory.snapshot","v":3,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[{"id":"`+appShare+`","resource":"`+appID+`","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1,"held":"listener_changed"}]}`, "a member of version 4 in a version 3 message"),
			rj("attached-app-at-v3", "inventory.snapshot", `{"type":"inventory.snapshot","v":3,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"attached_by":[{"resource":"`+appID+`","sub":"u","mode":"use"}]}`, "app presence is version 4"),
			rj("attached-use-on-terminal", "inventory.snapshot", `{"type":"inventory.snapshot","v":4,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"attached_by":[{"resource":"`+termID+`","sub":"u","mode":"use"}]}`, "use is an app's mode"),
			rj("attached-control-on-app", "inventory.snapshot", `{"type":"inventory.snapshot","v":4,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"attached_by":[{"resource":"`+appID+`","sub":"u","mode":"control"}]}`, "an app connection's mode is use"),
			rj("held-other", "inventory.snapshot", `{"type":"inventory.snapshot","v":4,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[{"id":"`+appShare+`","resource":"`+appID+`","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1,"held":"program_changed"}]}`, "the reasons a grant is held are fixed"),
			rj("held-empty", "inventory.snapshot", `{"type":"inventory.snapshot","v":4,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[{"id":"`+appShare+`","resource":"`+appID+`","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1,"held":""}]}`, "a grant not held has no held member"),
			rj("held-program", "inventory.snapshot", `{"type":"inventory.snapshot","v":4,"id":"`+msgID+`","state_id":"`+id16("state")+`","seq":1,"resources":[],"grants":[{"id":"`+appShare+`","resource":"`+appID+`","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1,"held":"listener_changed","program":"python3"}]}`, "the program pin never leaves the engine"),
			rj("proto-2", "hello", `{"type":"hello",`+e+`,"engine_version":"0.1.0","proto":[2],"machine_id":"`+machineID+`","state_id":"`+id16("state")+`","inventory_seq":0,"capabilities":[]}`, ""),
			rj("item-mixed", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"terminal","id":"`+termID+`"},"label":"x","created_at":1,"updated_at":1,"state":"running","attached":0,"published":true}]}`, "a terminal item with an app member"),
			rj("item-label-hash", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a#b","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "labels have no #"),
			rj("item-label-bidi", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a‮b","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "no bidi controls"),
			rj("label-lone-surrogate", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a\ud800b","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "lone surrogate escapes are refused"),
			rj("label-lone-low-surrogate", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a\udc00b","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "lone surrogate escapes are refused"),
			rj("ref-kind-id-mismatch", "operation.result", `{"type":"operation.result",`+e+`,"key":"k","state":"running","target":{"kind":"terminal","id":"`+appID+`"}}`, "an app ID under kind terminal"),
			rj("revoke-too-many", "policy.revoke", `{"type":"policy.revoke",`+e+`,"epoch":1,"permit_ids":[`+strings.TrimSuffix(strings.Repeat(`"`+id16("j")+`",`, 1001), ",")+`]}`, "1,001 permit IDs"),
			rj("request-not-b64", "operation.request", `{"type":"operation.request",`+e+`,"request":"e30=","permit":"`+permit+`"}`, "padding"),
			rj("anchors-empty", "auth.ok", `{"type":"auth.ok",`+e+`,"continuity_next":"`+b32("n")+`","permit_anchors":[]}`, ""),
			rj("connection-request-oversize", "connection.request", `{"type":"connection.request",`+e+`,"cid":"`+cid+`","permit":"a.`+strings.Repeat("b", 16300)+`.c","ice_servers":[]}`, "every member valid, but connection.request is capped at 16 KiB"),
			rj("proto-zero", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":0,"server_time":1,"policy_epoch":0,"origin_suffix":"u.lem.test"}`, ""),
			rj("origin-suffix-upper", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":"U.lem.test"}`, "lower case only"),
			rj("origin-suffix-one-label", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":"test"}`, "two or more labels"),
			rj("origin-suffix-dot", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":".u.lem.test"}`, ""),
			rj("origin-suffix-port", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":"u.lem.test:443"}`, "the port is its own member"),
			rj("origin-port-zero", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":"u.lem.test","origin_port":0}`, ""),
			rj("origin-port-443", "hello_ack", `{"type":"hello_ack",`+e+`,"proto":1,"server_time":1,"policy_epoch":0,"origin_suffix":"u.lem.test","origin_port":443}`, "443 is the absent port; engines close 4002 on it"),
			rj("proto-without-1", "hello", `{"type":"hello",`+e+`,"engine_version":"0.2.0","proto":[2,3],"machine_id":"`+machineID+`","state_id":"`+id16("state")+`","inventory_seq":0,"capabilities":[]}`, "hello.proto must contain 1"),
			rj("candidate-a-prefix", "connection.ice", `{"type":"connection.ice",`+e+`,"cid":"`+cid+`","candidate":"a=`+candidate+`"}`, "the attribute value only, no a= prefix"),
			rj("candidate-junk", "connection.ice", `{"type":"connection.ice",`+e+`,"cid":"`+cid+`","candidate":"1 udp 1 198.51.100.4 1 typ host"}`, "a candidate starts with candidate:"),
			rj("result-no-request-id", "operation.result", `{"type":"operation.result",`+e+`,"key":"k","state":"failed"}`, ""),
			rj("result-bad-reason", "operation.result", `{"type":"operation.result",`+e+`,"request_id":"`+reqID+`","state":"failed","reason":"nope"}`, ""),
			rj("listener-uid-string", "operation.result", `{"type":"operation.result",`+e+`,"request_id":"`+reqID+`","state":"failed","error":{"code":"foreign_listener","message":"m","retryable":false,"listener":{"uid":"999"}}}`, ""),
			rj("label-zero-width", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a\u200bb","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "zero-width space"),
			rj("label-bom", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"\ufeffb","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "byte-order mark"),
			rj("label-tag-char", "inventory.snapshot", `{"type":"inventory.snapshot",`+e+`,"state_id":"`+id16("state")+`","seq":1,"resources":[{"ref":{"kind":"app","id":"`+appID+`"},"label":"a\udb40\udc41","created_at":1,"updated_at":1,"upstream":{"kind":"loopback","port":80,"family":"v4"},"published":true,"reachability":"reachable"}]}`, "tag character U+E0041"),
			rj("notice-unknown-code", "engine.notice", `{"type":"engine.notice",`+e+`,"code":"other","value":1}`, ""),
			rj("restart-at-v4", "connection.restart", `{"type":"connection.restart","v":4,"id":"`+msgID+`","cid":"`+cid+`","ice_servers":[]}`, "connection.restart is version 5 (ADR-0017)"),
			rj("disconnected-at-v4", "connection.disconnected", `{"type":"connection.disconnected","v":4,"id":"`+msgID+`","cid":"`+cid+`"}`, "connection.disconnected is version 5 (ADR-0017)"),
			rj("restart-nine-servers", "connection.restart", `{"type":"connection.restart","v":5,"id":"`+msgID+`","cid":"`+cid+`","ice_servers":[`+strings.TrimSuffix(strings.Repeat(`{"urls":["stun:turn.lem.example:3478"]},`, 9), ",")+`]}`, "at most 8 ICE servers"),
		}
	case wire.ChanSignaling:
		return []Case{
			rj("unknown-type", "", `{"type":"connection.request",`+e+`,"cid":"`+cid+`","permit":"`+permit+`","ice_servers":[]}`, "a control-channel message on the browser channel"),
			rj("error-with-reason", "connection.error", `{"type":"connection.error",`+e+`,"cid":"`+cid+`","code":"rejected","reason":"signature"}`, "the browser never sees the audit reason"),
			rj("restart-with-servers", "connection.restart", `{"type":"connection.restart",`+e+`,"cid":"`+cid+`","ice_servers":[]}`, "the browser names no servers: the CP mints them"),
			rj("deep", "heartbeat", `{"type":"heartbeat",`+e+`,"ts":1,"x":{"a":{"b":{"c":{}}}}}`, "deeper than four levels"),
			rj("result-with-reason", "operation.result", `{"type":"operation.result",`+e+`,"machine_id":"`+machineID+`","key":"k","state":"failed","reason":"signature"}`, "the audit reason is never relayed"),
			rj("result-with-request-id", "operation.result", `{"type":"operation.result",`+e+`,"machine_id":"`+machineID+`","key":"k","state":"failed","request_id":"`+reqID+`"}`, "the browser correlates by key"),
		}
	case wire.ChanHTTP:
		return []Case{
			rj("tab-copy-allow", "tab.copy.request", `{"machine_id":"m","copy":"allow"}`, "tab.copy only lowers"),
			rj("tab-create-url", "tab.create.request", `{"user_id":"u","machine_id":"m","resource":"`+appID+`","binding":"`+b32("b")+`","open_id":"`+id16("i")+`","url":"https://evil.test/"}`, "the CP builds the URL: none is taken (OT-02)"),
			rj("tab-create-host", "tab.create.request", `{"user_id":"u","machine_id":"m","resource":"`+appID+`","binding":"`+b32("b")+`","open_id":"`+id16("i")+`","host":"t.evil.test"}`, "no host is taken (OT-02)"),
			rj("tab-create-path", "tab.create.request", `{"user_id":"u","machine_id":"m","resource":"`+appID+`","binding":"`+b32("b")+`","open_id":"`+id16("i")+`","path":"/x"}`, "no path is taken (OT-02)"),
			rj("tab-create-no-binding", "tab.create.request", `{"user_id":"u","machine_id":"m","resource":"`+appID+`","open_id":"`+id16("i")+`"}`, "a code is always bound (OT-01)"),
			rj("tab-create-copy-on", "tab.create.request", `{"user_id":"u","machine_id":"m","resource":"`+appID+`","binding":"`+b32("b")+`","open_id":"`+id16("i")+`","copy":"on"}`, "copy is off, ask or allow"),
			rj("tab-connect-transport-lf", "tab.connection.create.request", `{"fp_b":"`+b32("f")+`","transport":"auto\n","nonce":"`+tabNonce+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`"}`, "a signed field never holds LF"),
			rj("tab-connect-fp-lf", "tab.connection.create.request", `{"fp_b":"`+b32("f")[:42]+`\n","transport":"auto","nonce":"`+tabNonce+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`"}`, "a signed field never holds LF"),
			rj("tab-connect-replaces-lf", "tab.connection.create.request", `{"fp_b":"`+b32("f")+`","transport":"relay","replaces":"`+cid[:15]+`\n","nonce":"`+tabNonce+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`"}`, "a signed field never holds LF"),
			rj("tab-connect-replaces-empty", "tab.connection.create.request", `{"fp_b":"`+b32("f")+`","transport":"relay","replaces":"","nonce":"`+tabNonce+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`"}`, "replaces is a cid or absent"),
			rj("connection-replaces-not-cid", "connection.create.request", `{"user_id":"`+guestID+`","machine_id":"`+machineID+`","resource":"`+termID+`","fp_b":"`+b32("f")+`","transport":"relay","share_id":"`+shareID+`","replaces":"`+termID+`"}`, "replaces is a cid"),
			rj("tab-connect-user", "tab.connection.create.request", `{"fp_b":"`+b32("f")+`","transport":"auto","nonce":"`+tabNonce+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`","machine_id":"m"}`, "the resource comes from the tab session"),
			rj("tab-token-live-no-token", "tab.token.response", `{"state":"live","expires_in":300}`, "live carries a token"),
			rj("tab-token-ended-token", "tab.token.response", `{"state":"signed_out","token":"`+b32("t")+`"}`, "an ended state carries no token"),
			rj("tab-token-unknown-state", "tab.token.response", `{"state":"not_found"}`, "a key no row held is the not_found problem"),
			rj("tab-token-expires-301", "tab.token.response", `{"state":"live","token":"`+b32("t")+`","expires_in":301}`, "at most 300 s"),
			rj("tab-nonce-short", "tab.token.request", `{"nonce":"`+tabNonce[:74]+`","jkt":"`+b32("k")+`","sig":"`+tabSig+`"}`, "a nonce is 56 bytes"),
			rj("tab-session-jwk-extra", "tab.session.request", `{"code":"`+b32("c")+`","jwk":{"kty":"RSA","n":"x","e":"AQAB","crv":"P-256","x":"x","y":"y"}}`, "no other JWK member"),
			rj("unknown-body", "enrollment.bypass", `{}`, "unknown body name"),
			rj("relay-usage-pool-unknown-member", "relay.usage.response", `{"own":{"used":1,"allowance":2,"x_unknown":1},"resets_at":1796083200000}`, "a pool carries used and allowance only"),
			rj("relay-usage-pool-no-allowance", "relay.usage.response", `{"shared":{"used":1},"resets_at":1796083200000}`, "a pool carries its allowance"),
			rj("relay-usage-no-pool", "relay.usage.response", `{"resets_at":1796083200000}`, "at least one pool: with both unlimited the answer is 404 not_found"),
			rj("relay-usage-single-pool-shape", "relay.usage.response", `{"used":1,"allowance":2,"resets_at":1796083200000}`, "the shape before the two pools (ADR-0015 §8.4) is refused, so a dashboard and a control plane of different releases show no usage rather than a wrong one"),
			rj("relay-usage-pool-negative", "relay.usage.response", `{"own":{"used":-1,"allowance":2},"resets_at":1796083200000}`, "bytes are not negative"),
			rj("logout-with-body", "auth.logout.request", `{}`, "the logout body is empty"),
			rj("logout-all-with-body", "auth.logout_all.request", `{"session_id":"sd_9sKq2mVbX1rT0aYpL3nW"}`, "sign out everywhere names no session; the body is empty"),
			rj("sessions-with-sid", "session.list.response", `{"provider":"G","sessions":[{"session_id":"sd_9sKq2mVbX1rT0aYpL3nW","signed_in_at":1,"current":true,"sid":"AAAAAAAAAAAAAAAAAAAAAA"}]}`, "the list never carries the sid permits carry"),
			rj("session-raw-id", "session.list.response", `{"provider":"G","sessions":[{"session_id":"AAAAAAAAAAAAAAAAAAAAAA","signed_in_at":1,"current":true}]}`, "a session is named by its sd_ discriminator only"),
			rj("notice-address", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","notices":[{"seq":1,"kind":"added","machine_id":"m","alias":"x","at":1,"network":"203.0.113.9 "}]}`, "a network, never an address with text"),
			rj("notice-no-seq", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","notices":[{"kind":"added","machine_id":"m","alias":"x","at":1}]}`, "a notice carries the seq an acknowledgement names"),
			rj("latest-engine-lem-prefix", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","latest_engine_version":"lem-0.1.4"}`, "a release is named vX.Y.Z"),
			rj("latest-engine-prerelease", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","latest_engine_version":"v0.1.4-rc.1"}`, "a pre-release is never offered: lem update takes the latest release"),
			rj("latest-engine-dev", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","latest_engine_version":"dev"}`, "a development build names no release: the member is absent"),
			rj("engine-version-space", "machine.list.response", `{"machines":[{"machine_id":"m","alias":"x","status":"active","online":true,"key_version":1,"engine_version":"lem 0.1.3"}]}`, "printable ASCII, no space"),
			rj("engine-version-empty", "machine.list.response", `{"machines":[{"machine_id":"m","alias":"x","status":"active","online":true,"key_version":1,"engine_version":""}]}`, "absent before a hello, never empty"),
			rj("engine-version-65", "machine.list.response", `{"machines":[{"machine_id":"m","alias":"x","status":"active","online":true,"key_version":1,"engine_version":"`+strings.Repeat("v", 65)+`"}]}`, "at most 64 bytes, as the hello"),
			rj("notice-ack-empty", "notice.ack.request", `{}`, "an acknowledgement names the newest notice shown"),
			rj("notice-ack-machine", "notice.ack.request", `{"seq":1,"machine_id":"m"}`, "notices are acknowledged by seq, all of them up to it"),
			rj("revoke-with-body", "machine.revoke.request", `{"machine_id":"m"}`, "the machine is in the path; the body is empty"),
			rj("rename-empty", "machine.rename.request", `{}`, "a rename names the new alias"),
			rj("rename-alias-empty", "machine.rename.request", `{"alias":""}`, "a label is 1 to 64 bytes"),
			rj("rename-alias-65", "machine.rename.request", `{"alias":"`+strings.Repeat("a", 65)+`"}`, "a label is 1 to 64 bytes"),
			rj("rename-alias-hash", "machine.rename.request", `{"alias":"box #2"}`, "no # in a label"),
			rj("rename-alias-bidi", "machine.rename.request", `{"alias":"box\u202e"}`, "no bidi controls in a label"),
			rj("rename-machine-in-body", "machine.rename.request", `{"alias":"box","machine_id":"m"}`, "the machine is in the path"),
			rj("notice-current-alias-empty", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","notices":[{"seq":1,"kind":"added","machine_id":"m","alias":"x","current_alias":"","at":1}]}`, "absent unless renamed since, never empty"),
			rj("workspace-state-unknown", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0,"rail":true}}`, "the rail is a device preference, never stored"),
			rj("workspace-tab-label", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[{"id":"tab_Kq2mVbX1","machine_id":"`+machineID+`","kind":"terminal","ref":"`+termID+`","label":"build"}],"layout":"single","panes":["",""],"focus":0}}`, "no names: they come from the inventory"),
			rj("workspace-tab-nested-ref", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[{"id":"tab_Kq2mVbX1","machine_id":"`+machineID+`","kind":"terminal","ref":{"kind":"terminal","id":"`+termID+`"}}],"layout":"single","panes":["",""],"focus":0}}`, "ref is the resource ID, flat"),
			rj("workspace-kind-ref-mismatch", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[{"id":"tab_Kq2mVbX1","machine_id":"`+machineID+`","kind":"terminal","ref":"`+appID+`"}],"layout":"single","panes":["",""],"focus":0}}`, "an app ID under kind terminal"),
			rj("workspace-tab-id-short", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[{"id":"t1","machine_id":"`+machineID+`","kind":"terminal","ref":"`+termID+`"}],"layout":"single","panes":["",""],"focus":0}}`, "tab IDs are 8 to 32 characters"),
			rj("workspace-51-tabs", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[`+strings.TrimSuffix(strings.Repeat(`{"id":"tab_Kq2mVbX1","machine_id":"m","kind":"terminal","ref":"`+termID+`"},`, 51), ",")+`],"layout":"single","panes":["",""],"focus":0}}`, "at most 50 tabs"),
			rj("workspace-one-pane", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":[""],"focus":0}}`, "two panes, always"),
			rj("workspace-focus-2", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":2}}`, "focus is pane 0 or 1"),
			rj("workspace-layout-grid", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[],"layout":"grid","panes":["",""],"focus":0}}`, ""),
			rj("workspace-v2", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":2,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, "version 2 with version 1's members: each version has its own"),
			rj("workspace-pane-null", "workspace.put.request", `{"user_id":"`+userID+`","revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":[null,null],"focus":0}}`, "an empty pane is the empty string"),
			rj("workspace-negative-revision", "workspace.put.request", `{"user_id":"`+userID+`","revision":-1,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, ""),
			rj("workspace-put-no-user", "workspace.put.request", `{"revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, "a write names the user it is for"),
			rj("workspace-response-no-user", "workspace.response", `{"revision":0,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, "the document says whose it is"),
			rj("workspace-conflict-no-user", "workspace.conflict", `{"type":"about:blank","title":"Conflict","status":409,"code":"conflict","revision":1,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, "the conflict says whose document it carries"),
			rj("workspace-conflict-other-code", "workspace.conflict", `{"type":"about:blank","title":"Not found","status":404,"code":"not_found","user_id":"`+userID+`","revision":1,"state":{"v":1,"tabs":[],"layout":"single","panes":["",""],"focus":0}}`, "the 409 conflict only"),
			rj("share-create-app-terminal-role", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+appID+`","role":"terminal.viewer"}`, "an app is shared Can use only (ADR-0013 §4)"),
			rj("share-create-terminal-app-role", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+termID+`","role":"app.user"}`, "app.user is an app's role"),
			rj("share-create-app-role-unknown", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+appID+`","role":"app.viewer"}`, "no view-only role for apps (ADR-0013 §4)"),
			rj("share-create-app-port", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+appID+`","role":"app.user","port":3000}`, "a share names the app by ID, never a port (ADR-0013 §5.1)"),
			rj("share-repin-with-body", "share.repin.request", `{}`, "the share is in the path; the body is empty"),
			rj("share-repin-program", "share.repin.request", `{"program":"python3 -m http.server"}`, "the CP never learns which program serves the port"),
			rj("share-held-other", "share.response", `{"share":{"id":"`+appShare+`","machine_id":"`+machineID+`","resource":"`+appID+`","role":"app.user","state":"active","lifetime":1,"created_at":1,"invite_expires_at":1,"owner_id":"u","owner_name":"A","owner_provider":"G","held":"paused"}}`, "the reasons a share is held are fixed"),
			rj("share-upstream-port-0", "share.response", `{"share":{"id":"`+appShare+`","machine_id":"`+machineID+`","resource":"`+appID+`","upstream":{"port":0,"family":"v4"},"role":"app.user","state":"active","lifetime":1,"created_at":1,"invite_expires_at":1,"owner_id":"u","owner_name":"A","owner_provider":"G"}}`, "a port is 1..65535"),
			rj("share-upstream-address", "share.response", `{"share":{"id":"`+appShare+`","machine_id":"`+machineID+`","resource":"`+appID+`","upstream":{"port":3000,"family":"v4","addr":"127.0.0.1"},"role":"app.user","state":"active","lifetime":1,"created_at":1,"invite_expires_at":1,"owner_id":"u","owner_name":"A","owner_provider":"G"}}`, "port and family only, as the frame's init"),
			rj("share-confirm-role-unknown", "share.confirm.request", `{"grantee_id":"`+guestID+`","role":"app.admin","lifetime":604800}`, "the roles are fixed"),
			rj("share-lifetime-app-long", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+appID+`","role":"app.user","lifetime":7776001}`, "at most 90 days"),
			rj("presence-share-not-active", "presence.response", `{"online":true,"attached_by":[],"shares":[{"id":"`+shareID+`","grantee_id":"`+guestID+`","role":"terminal.viewer","state":"revoked"}]}`, "only active shares are listed"),
			rj("presence-share-no-grantee", "presence.response", `{"online":true,"attached_by":[],"shares":[{"id":"`+shareID+`","role":"terminal.viewer","state":"active"}]}`, "an active share has its grantee"),
			rj("tab-me-no-owner", "tab.me.response", `{"user_id":"`+userID+`","machine_id":"m","resource":"`+termID+`","kind":"terminal","account_name":"Ada","copy":"off"}`, "owner_id is always sent"),
			rj("presence-use-on-terminal", "presence.response", `{"online":true,"attached_by":[{"resource":"`+termID+`","mode":"use"}]}`, "use is an app's mode"),
			rj("presence-view-on-app", "presence.response", `{"online":true,"attached_by":[{"resource":"`+appID+`","mode":"view"}]}`, "an app connection's mode is use"),
			rj("presence-name-129", "presence.response", `{"online":true,"attached_by":[{"resource":"`+appID+`","user_id":"u","mode":"use","name":"`+strings.Repeat("n", 129)+`"}]}`, "a name is at most 128 bytes"),
			rj("me-app-sharing-string", "me.response", `{"user":{"id":"u","issuer":"https://id.example","name":"A"},"tenant":{"id":"t","name":"T"},"step_up_fresh":true,"cp_origin":"https://app.lem.test","sharing":true,"app_sharing":"true"}`, "app_sharing is a boolean"),
			rj("connection-app-mode-use", "connection.create.response", `{"cid":"`+cid+`","permit":"`+permit+`","host_key":{"pub":"`+b32("host")+`","key_version":1},"ice_servers":[],"mode":"use"}`, "an app connection carries no mode"),
			rj("share-create-lifetime-long", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+termID+`","role":"terminal.viewer","lifetime":7776001}`, "at most 90 days"),
			rj("share-create-grantee", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+termID+`","role":"terminal.viewer","grantee":"`+guestID+`"}`, "an invitation names an address or nothing, never a user"),
			rj("share-create-message", "share.create.request", `{"machine_id":"`+machineID+`","resource":"`+termID+`","role":"terminal.viewer","message":"hi"}`, "no free-text message (ADR-0010 §9)"),
			rj("share-state-unknown", "share.response", `{"share":{"id":"`+shareID+`","machine_id":"`+machineID+`","resource":"`+termID+`","role":"terminal.viewer","state":"paused","lifetime":1,"created_at":1,"invite_expires_at":1,"owner_id":"u","owner_name":"A","owner_provider":"G"}}`, "the states are fixed"),
			rj("share-confirm-not-after", "share.confirm.request", `{"grantee_id":"`+guestID+`","role":"terminal.viewer","lifetime":604800,"not_after":1}`, "the body names what the screen showed; the share's lifetime decides not_after"),
			rj("share-confirm-empty", "share.confirm.request", `{}`, "the body names the grantee, role and lifetime the owner saw"),
			rj("invitation-short-token", "invitation.request", `{"token":"abc"}`, "a link token is 32 bytes"),
			rj("report-create-reason", "report.create.request", `{"share_id":"`+shareID+`","reason":"rude"}`, "the categories are fixed"),
			rj("report-create-user", "report.create.request", `{"share_id":"`+shareID+`","reason":"spam","subject_user_id":"`+userID+`"}`, "the share names the other party"),
			rj("report-create-short-token", "report.create.request", `{"share_id":"`+shareID+`","reason":"spam","token":"abc"}`, "a link token is 32 bytes"),
			rj("report-id-underscore", "report.create.response", `{"id":"rpt_01JDX5Q0Z8K3M4N5P6R7S8T9RP"}`, "rpt and a ULID, letters and digits only"),
			rj("connection-share-app-kind", "connection.create.request", `{"user_id":"`+guestID+`","machine_id":"`+machineID+`","resource":"`+termID+`","fp_b":"`+b32("fp_b")+`","transport":"auto","share_id":"`+termID+`"}`, "share_id is a shr_ ID"),
			rj("connection-mode-other", "connection.create.response", `{"cid":"`+cid+`","permit":"`+permit+`","host_key":{"pub":"`+b32("host")+`","key_version":1},"ice_servers":[],"mode":"admin"}`, "control or view"),
			rj("user-code-dash", "enrollment.lookup.request", `{"user_code":"BCDF-GHJK"}`, "the wire form is normalised"),
			rj("user-code-vowel", "enrollment.lookup.request", `{"user_code":"BCDFGHJA"}`, ""),
			rj("problem-scope-unknown", "problem", `{"type":"about:blank","title":"Too many requests","status":429,"code":"rate_limited","scope":"address"}`, "network is the one scope"),
			rj("problem-limit-unknown", "problem", `{"type":"about:blank","title":"Limit reached","status":429,"code":"limit_reached","limit":"everything"}`, "the limits are a fixed set"),
			rj("problem-forbidden", "problem", `{"type":"about:blank","title":"Forbidden","status":403,"code":"forbidden"}`, "there is no forbidden code for resources: not_found"),
			rj("issuer-http", "enrollment.exchange.response", `{"enrollment_id":"e","approver":{"name":"A","email":"a@b.c","email_verified":true,"issuer":"http://id.example"},"tenant":{"id":"t","name":"T"},"owner_user_id":"u"}`, ""),
			rj("approver-name-esc", "enrollment.exchange.response", `{"enrollment_id":"e","approver":{"name":"A\u001b[31m","email":"a@b.c","email_verified":true,"issuer":"https://id.example"},"tenant":{"id":"t","name":"T"},"owner_user_id":"u"}`, "ESC sequences in display text (ADR-0002 R2-2)"),
			rj("owner-origin-slash", "enrollment.confirm.response", `{"machine_id":"m","key_version":1,"owner":{"iss":"`+cpOrigin+`/","sub":"u","ten":"t"},"continuity_token":"`+b32("c")+`","permit_anchors":[{"kid":"k","pub":"`+b32("p")+`"}]}`, ""),
			rj("connection-machine-resource", "connection.create.request", `{"user_id":"`+userID+`","machine_id":"`+machineID+`","resource":"`+machineID+`","fp_b":"`+b32("f")+`","transport":"auto"}`, "one resource, never the machine"),
			rj("connection-resource-list", "connection.create.request", `{"user_id":"`+userID+`","machine_id":"`+machineID+`","resource":["`+termID+`"],"fp_b":"`+b32("f")+`","transport":"auto"}`, ""),
			rj("connection-no-user", "connection.create.request", `{"machine_id":"`+machineID+`","resource":"`+termID+`","fp_b":"`+b32("f")+`","transport":"auto"}`, "a connection request names the user the page was built for; a page from before user_id gets bad_request"),
			rj("connection-user-empty", "connection.create.request", `{"user_id":"","machine_id":"`+machineID+`","resource":"`+termID+`","fp_b":"`+b32("f")+`","transport":"auto"}`, "never an empty user"),
			rj("start-oversize", "enrollment.start.request", `{"device_pub":"`+b32("d")+`","hints":{"hostname":"`+strings.Repeat("h", 4100)+`"}}`, "4 KiB body cap"),
			rj("lookup-padded-over-4k", "enrollment.lookup.request", `{"user_code":"BCDFGHJK"`+strings.Repeat(" ", 4096)+`}`, "valid except for size: the 4 KiB body cap alone"),
			rj("approve-alias-and-replace", "enrollment.approve.request", `{"user_code":"BCDFGHJK","enrollment_id":"e","tenant_id":"t","alias":"a","replaces_machine_id":"m"}`, "a replacement keeps its alias: never both"),
			rj("approve-neither", "enrollment.approve.request", `{"user_code":"BCDFGHJK","enrollment_id":"e","tenant_id":"t"}`, "a new machine needs an alias"),
			rj("approve-without-enrollment", "enrollment.approve.request", `{"user_code":"BCDFGHJK","tenant_id":"t","alias":"a"}`, "approve echoes the looked-up enrollment_id"),
			rj("approver-name-zwj", "enrollment.exchange.response", `{"enrollment_id":"e","approver":{"name":"A\u200dB","email":"a@b.c","email_verified":true,"issuer":"https://id.example"},"tenant":{"id":"t","name":"T"},"owner_user_id":"u"}`, "zero-width joiner in a display name"),
		}
	case wire.ChanFrame:
		return []Case{
			rj("init-path-fragment", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a#b"}`, "no fragment (OT-12)"),
			rj("init-path-bb", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__bb/x"}`, "never under /__bb (OT-12)"),
			rj("init-path-bb-bare", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__bb"}`, "never under /__bb (OT-12)"),
			rj("init-path-bb-upper", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__BB/x"}`, "never under /__bb in any case"),
			rj("init-path-bb-escaped", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/%5f_bb/x"}`, "no % that could spell /__bb"),
			rj("init-path-bb-escaped-b", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__%62b/x"}`, "no % that could spell /__bb"),
			rj("init-path-bitbang", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__bitbang__/x"}`, "never under /__bitbang__/ (OT-12)"),
			rj("init-path-lem", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__lem/x"}`, "never under /__lem/ (OT-12)"),
			rj("init-path-lem-case", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/__LeM/tab"}`, "never under /__lem/ in any case"),
			rj("init-path-authority", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"//h"}`, "not // (OT-12)"),
			rj("init-path-relative", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"a"}`, "starts with /"),
			rj("init-path-empty", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":""}`, "absent is /, never empty"),
			rj("init-path-cr", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a\rb"}`, "no CR (OT-12)"),
			rj("init-path-lf", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a\nb"}`, "no LF (OT-12)"),
			rj("init-path-space", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a b"}`, "no whitespace"),
			rj("init-path-tab", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a\tb"}`, "no whitespace"),
			rj("init-path-backslash", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a\\b"}`, "no backslash, which a browser reads as /"),
			rj("init-path-dot-segment", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a/./b"}`, "no . segment"),
			rj("init-path-dotdot", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a/../__bb/x"}`, "no .. segment"),
			rj("init-path-dotdot-end", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a/.."}`, "no .. segment"),
			rj("init-path-dot-escaped", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a/%2e%2E/b"}`, "no %2e, which a browser reads as a dot"),
			rj("init-path-slash-escaped", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a/..%2f__bb"}`, "no %2f"),
			rj("init-path-backslash-escaped", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a%5Cb"}`, "no %5c"),
			rj("init-path-bad-escape", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a%zz"}`, "a % is always %XX"),
			rj("init-path-short-escape", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/a%4"}`, "a % is always %XX"),
			rj("init-path-non-ascii", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/é"}`, "printable ASCII only"),
			rj("init-path-2049", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":"/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, "at most 2048 bytes"),
			rj("init-path-number", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"path":1}`, "a string"),
			rj("init-terminal-path", "init", `{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"`+termID+`","path":"/"}`, "a terminal's init has no path (OT-12)"),
			rj("unknown-t", "", `{"v":1,"t":"open","url":"https://evil.example"}`, "no frame message opens a URL"),
			rj("permit-request", "", `{"v":1,"t":"connect","resource_id":"`+appID+`"}`, "no frame message requests a permit"),
			rj("proto-key", "fp", `{"v":1,"t":"fp","fp_b":"`+b32("f")+`","__proto__":{}}`, "an own __proto__ key"),
			rj("offer-mode-control", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"transport":"auto","mode":"control"}`, "mode is view or absent"),
			rj("offer-mode-unknown", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"transport":"auto","mode":"View"}`, "mode is view or absent"),
			rj("offer-mode-empty", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"transport":"auto","mode":""}`, "mode is view or absent"),
			rj("offer-mode-bool", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"transport":"auto","mode":true}`, "mode is a string"),
			rj("view_size-cols-1", "view_size", `{"v":1,"t":"view_size","cid":"`+cid+`","cols":1,"rows":24}`, "cols is 2..1000"),
			rj("view_size-cols-1001", "view_size", `{"v":1,"t":"view_size","cid":"`+cid+`","cols":1001,"rows":24}`, "cols is 2..1000"),
			rj("view_size-rows-65535", "view_size", `{"v":1,"t":"view_size","cid":"`+cid+`","cols":80,"rows":65535}`, "rows is 2..1000"),
			rj("view_size-fraction", "view_size", `{"v":1,"t":"view_size","cid":"`+cid+`","cols":80.5,"rows":24}`, "cols is an integer"),
			rj("view_size-string", "view_size", `{"v":1,"t":"view_size","cid":"`+cid+`","cols":"80","rows":24}`, "cols is a number"),
			rj("stream_end-reason-other", "stream_end", `{"v":1,"t":"stream_end","cid":"`+cid+`","reason":"view guard"}`, "reason is refused or ended"),
			rj("stream_end-message", "stream_end", `{"v":1,"t":"stream_end","cid":"`+cid+`","reason":"ended","message":"from the engine"}`, "no text from the engine"),
			rj("content-other", "content", `{"v":1,"t":"content","s":"shown"}`, "s is loading, loaded or failed"),
			rj("content-title", "content", `{"v":1,"t":"content","s":"loaded","title":"the app's"}`, "nothing of the app's"),
			rj("content-url", "content", `{"v":1,"t":"content","s":"loaded","url":"https://a.example/"}`, "nothing of the app's"),
			rj("offer-sdp-oversize", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"`+strings.Repeat("a", 65537)+`","ice_servers":[],"transport":"auto"}`, "SDP over 64 KiB"),
			rj("ice-servers-9", "offer", `{"v":1,"t":"offer","cid":"`+cid+`","sdp":"v=0","ice_servers":[`+strings.TrimSuffix(strings.Repeat(`{"urls":["stun:s"]},`, 9), ",")+`],"transport":"auto"}`, "at most 8 ICE servers"),
			rj("restart-transport", "restart", `{"v":1,"t":"restart","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"transport":"auto"}`, "a restart keeps the connection's transport: it names none"),
			rj("restart-mode", "restart", `{"v":1,"t":"restart","cid":"`+cid+`","sdp":"v=0","ice_servers":[],"mode":"view"}`, "a restart keeps the connection's mode: it names none"),
			rj("restart-ice-servers-9", "restart", `{"v":1,"t":"restart","cid":"`+cid+`","sdp":"v=0","ice_servers":[`+strings.TrimSuffix(strings.Repeat(`{"urls":["stun:s"]},`, 9), ",")+`]}`, "at most 8 ICE servers"),
			rj("state-reconnect", "state", `{"v":1,"t":"state","cid":"`+cid+`","s":"reconnect"}`, ""),
			rj("state-path-tcp-relay", "state", `{"v":1,"t":"state","cid":"`+cid+`","s":"open","path":"tcp-relay"}`, "path is direct or relay"),
			rj("init-app-no-upstream", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`"}`, "an app init carries upstream"),
			rj("init-terminal-upstream", "init", `{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"`+termID+`","upstream":{"port":80,"family":"v4"}}`, "upstream is app only"),
			rj("init-app-scroll", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"scroll":true}`, "scroll is a terminal's only"),
			rj("init-app-copy", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"copy":true}`, "copy is a terminal's only"),
			rj("copy-allow-string", "copy", `{"v":1,"t":"copy","allow":"true"}`, "allow is a boolean"),
			rj("copy-no-allow", "copy", `{"v":1,"t":"copy"}`, "allow is required"),
			rj("copy-ask-text", "copy_ask", `{"v":1,"t":"copy_ask","text":"pwned"}`, "copy_ask carries no text"),
			rj("init-app-copy-off", "init", `{"v":1,"t":"init","kind":"app","user_id":"u","machine_id":"m","resource_id":"`+appID+`","upstream":{"port":80,"family":"v4"},"copy_off":true}`, "copy_off is a terminal's only"),
			rj("init-copy-off-string", "init", `{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"`+termID+`","copy_off":"true"}`, "copy_off is a boolean"),
			rj("copy-off-string", "copy", `{"v":1,"t":"copy","allow":false,"off":"true"}`, "off is a boolean"),
			rj("copy-paused-string", "copy", `{"v":1,"t":"copy","allow":true,"paused":"yes"}`, "paused is a boolean"),
			rj("copy-paused-number", "copy", `{"v":1,"t":"copy","allow":true,"paused":1}`, "paused is a boolean"),
			rj("copy-paused-null", "copy", `{"v":1,"t":"copy","allow":true,"paused":null}`, "paused is a boolean, never null"),
			rj("copy-supported-allow", "copy_supported", `{"v":1,"t":"copy_supported","allow":true}`, "copy_supported carries nothing"),
			rj("init-scroll-string", "init", `{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"`+termID+`","scroll":"true"}`, "scroll is a boolean"),
			rj("init-kind-prefix-mismatch", "init", `{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"`+appID+`"}`, "kind agrees with the resource_id prefix"),
			rj("title-over-cap", "title", `{"v":1,"t":"title","s":"`+strings.Repeat("a", 121)+`"}`, "SECURE: a title is at most 120 bytes"),
			rj("title-over-cap-multibyte", "title", `{"v":1,"t":"title","s":"`+strings.Repeat("é", 61)+`"}`, "SECURE: 120 bytes, not characters"),
			rj("title-control", "title", `{"v":1,"t":"title","s":"a\u001b[31mb"}`, "SECURE: no control characters in a title"),
			rj("title-newline", "title", `{"v":1,"t":"title","s":"line one\nline two"}`, "SECURE: one line"),
			rj("title-bidi", "title", `{"v":1,"t":"title","s":"abc\u202edcba"}`, "SECURE: no bidi overrides in a title"),
			rj("title-isolate", "title", `{"v":1,"t":"title","s":"abc\u2067x"}`, "SECURE: no bidi isolates in a title"),
			rj("title-zero-width", "title", `{"v":1,"t":"title","s":"a\u200bb"}`, "SECURE: no invisible characters in a title"),
			rj("title-number", "title", `{"v":1,"t":"title","s":7}`, "s is a string"),
			rj("title-html", "title", `{"v":1,"t":"title","s":"x","html":"<b>x</b>"}`, "a title carries text only"),
			rj("bell-text", "bell", `{"v":1,"t":"bell","s":"ding"}`, "bell carries nothing"),
			rj("bell-count", "bell", `{"v":1,"t":"bell","n":5}`, "bell carries nothing"),
			rj("status-other", "status", `{"v":1,"t":"status","s":"urgent"}`, "SECURE: s is one of the six states"),
			rj("status-clear", "status", `{"v":1,"t":"status","s":"clear"}`, "OSC 7501's clear is sent as none"),
			rj("status-case", "status", `{"v":1,"t":"status","s":"Working"}`, "states are lower case"),
			rj("status-msg", "status", `{"v":1,"t":"status","s":"blocked","msg":"Allow rm -rf?"}`, "SECURE: no text from the program"),
			rj("status-progress", "status", `{"v":1,"t":"status","s":"working","progress":50}`, "no progress"),
			rj("focus-out-pane", "focus_out", `{"v":1,"t":"focus_out","pane":"tab_01JDX5Q0Z8K3M4N5P6R7S8T9TB"}`, "SECURE: focus_out names no pane: a frame gives away only its own keys"),
			rj("focus-out-key", "focus_out", `{"v":1,"t":"focus_out","key":"l"}`, "SECURE: focus_out carries no key"),
			rj("focus-out-select", "focus_out", `{"v":1,"t":"focus_out","select":"left"}`, "SECURE: focus_out carries no selection or command"),
			rj("focus-out-text", "focus_out", `{"v":1,"t":"focus_out","s":"press → then Enter"}`, "SECURE: focus_out carries no text"),
			rj("focus-out-v2", "focus_out", `{"v":2,"t":"focus_out"}`, "v is 1"),
			rj("focus-out-null", "focus_out", `{"v":1,"t":"focus_out","has":null}`, "focus_out carries nothing"),
			rj("focus-out-case", "focus_out", `{"v":1,"t":"Focus_Out"}`, "the type is exact"),
			rj("focus-out-padded-over-cap", "focus_out", `{"v":1,"t":"focus_out"`+strings.Repeat(" ", 81920)+`}`, "SECURE: valid except for size: the 80 KiB frame cap"),
			rj("padded-over-cap", "prepare", `{"v":1,"t":"prepare"`+strings.Repeat(" ", 81920)+`}`, "valid except for size: the 80 KiB frame cap"),
		}
	case wire.ChanOperation:
		grant := func(target, args string) string {
			return `{"key":"k","kind":"share.grant","target":` + target + `,"args":` + args + `}`
		}
		app := `{"kind":"app","id":"` + appID + `"}`
		trm := `{"kind":"terminal","id":"` + termID + `"}`
		appArgs := func(extra string) string {
			return `{"grant_id":"` + appShare + `","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1` + extra + `}`
		}
		return []Case{
			rjV(wire.VersionDiscovery, "share-app-at-v3", "share.grant", grant(app, appArgs("")), "SECURE: an app grant only on a version 4 session: engines at 2 and 3 share an app without its controls (ADR-0013 §3 F1)"),
			rjV(wire.VersionSharing, "share-app-at-v2", "share.grant", grant(app, appArgs("")), "SECURE: as at 3"),
			rjV(wire.VersionDiscovery, "share-repin-at-v3", "share.grant", grant(app, appArgs(`,"repin":true`)), "repin is version 4"),
			rjV(wire.Version, "share-grant-at-v1", "share.grant", grant(trm, `{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.viewer","not_after":1}`), "share.grant is version 2"),
			rjV(wire.VersionSharing, "app-discover-at-v2", "app.discover", `{"key":"k","kind":"app.discover","target":{"kind":"machine","id":"m"},"args":{"reply_key":"`+replyKey()+`"}}`, "app.discover is version 3"),
			rj("share-repin-terminal", "share.grant", grant(trm, `{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.viewer","not_after":1,"repin":true}`), "repin is an app grant's only"),
			rj("share-app-terminal-role", "share.grant", grant(app, `{"grant_id":"`+appShare+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.viewer","not_after":1}`), "an app is shared Can use only"),
			rj("share-terminal-app-role", "share.grant", grant(trm, `{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"app.user","not_after":1}`), "the role goes with the target's kind (before version 4's contract, the engine refused this itself)"),
			rj("share-app-role-unknown", "share.grant", grant(app, `{"grant_id":"`+appShare+`","grantee":{"kind":"user","sub":"u"},"role":"app.viewer","not_after":1}`), "no view-only role for apps (ADR-0013 §4)"),
			rj("share-app-id-terminal", "share.grant", grant(`{"kind":"app","id":"`+termID+`"}`, appArgs("")), "a terminal ID under kind app"),
			rj("share-repin-false", "share.grant", grant(app, appArgs(`,"repin":false`)), "repin is true or absent"),
			rj("share-repin-string", "share.grant", grant(app, appArgs(`,"repin":"true"`)), "repin is the boolean true"),
			rj("share-repin-program", "share.grant", grant(app, appArgs(`,"repin":true,"program":"python3"`)), "the CP never names the program: the engine pins what listens"),
			rj("share-app-display-129", "share.grant", grant(app, appArgs(`,"display":"`+strings.Repeat("d", 129)+`"`)), "display is at most 128 bytes"),
			rj("share-app-port", "share.grant", grant(`{"kind":"app","id":"`+appID+`","port":3000}`, appArgs("")), "a grant names the app by ID, never a port"),
			rj("share-grantee-public", "share.grant", `{"key":"k","kind":"share.grant","target":{"kind":"terminal","id":"`+termID+`"},"args":{"grant_id":"`+shareID+`","grantee":{"kind":"public"},"role":"terminal.viewer","not_after":1}}`, "a Lem user only in this version (ADR-0010 §6.3)"),
			rj("share-on-machine", "share.grant", `{"key":"k","kind":"share.grant","target":{"kind":"machine","id":"m"},"args":{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.viewer","not_after":1}}`, "a share names a terminal or an app"),
			rj("share-role-other", "share.grant", `{"key":"k","kind":"share.grant","target":{"kind":"terminal","id":"`+termID+`"},"args":{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.owner","not_after":1}}`, "roles are fixed"),
			rj("share-display-bidi", "share.grant", `{"key":"k","kind":"share.grant","target":{"kind":"terminal","id":"`+termID+`"},"args":{"grant_id":"`+shareID+`","grantee":{"kind":"user","sub":"u"},"role":"terminal.viewer","not_after":1,"display":"a‮b"}}`, "display text rules"),
			rj("unknown-kind", "", `{"key":"k","kind":"terminal.exec","target":{"kind":"machine","id":"m"},"args":{"argv":["sh"]}}`, "no argv anywhere"),
			rj("create-on-terminal", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"terminal","id":"`+termID+`"},"args":{"label":"x","cols":80,"rows":24}}`, "a create targets the machine"),
			rj("args-unknown", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","cols":80,"rows":24,"env":{}}}`, "no env"),
			rj("cols-1", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","cols":1,"rows":24}}`, "2..1000"),
			rj("cwd-relative", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","cols":80,"rows":24,"cwd":"src"}}`, ""),
			rj("cwd-hash", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","cols":80,"rows":24,"cwd":"/tmp/#(touch x)"}}`, "tmux format-expands -c (ADR-0004 T11)"),
			rj("cwd-semicolon", "terminal.create", `{"key":"k","kind":"terminal.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","cols":80,"rows":24,"cwd":"/tmp/x;"}}`, ""),
			rj("addr-other", "app.create", `{"key":"k","kind":"app.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","port":80,"addr":"127.0.0.2"}}`, "loopback literals only (ADR-0004 T16)"),
			rj("port-0", "app.create", `{"key":"k","kind":"app.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","port":0}}`, ""),
			rj("listener-uid-None", "app.create", `{"key":"k","kind":"app.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","port":80,"listener_uid":"None"}}`, ""),
			rj("stop-args", "terminal.stop", `{"key":"k","kind":"terminal.stop","target":{"kind":"terminal","id":"`+termID+`"},"args":{"force":true}}`, ""),
			rj("key-case", "terminal.stop", `{"key":"k","Key":"other","kind":"terminal.stop","target":{"kind":"terminal","id":"`+termID+`"},"args":{}}`, "case-folded duplicate"),
			rj("rename-on-machine", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"machine","id":"m"},"args":{"label":"x"}}`, "a rename targets the terminal"),
			rj("rename-app-as-terminal", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"app","id":"`+appID+`"},"args":{"label":"x"}}`, "terminal.rename names a terminal"),
			rj("rename-terminal-as-app", "app.rename", `{"key":"k","kind":"app.rename","target":{"kind":"terminal","id":"`+termID+`"},"args":{"label":"x"}}`, "app.rename names an app"),
			rj("rename-no-label", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"terminal","id":"`+termID+`"},"args":{}}`, "a rename names the new label"),
			rj("rename-label-empty", "app.rename", `{"key":"k","kind":"app.rename","target":{"kind":"app","id":"`+appID+`"},"args":{"label":""}}`, "a label is 1 to 64 bytes"),
			rj("rename-label-65", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"terminal","id":"`+termID+`"},"args":{"label":"`+strings.Repeat("a", 65)+`"}}`, "a label is 1 to 64 bytes"),
			rj("rename-label-control", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"terminal","id":"`+termID+`"},"args":{"label":"a\u001b[31m"}}`, "no control characters in a label"),
			rj("rename-label-hash", "app.rename", `{"key":"k","kind":"app.rename","target":{"kind":"app","id":"`+appID+`"},"args":{"label":"a #1"}}`, "no # in a label"),
			rj("rename-extra-args", "terminal.rename", `{"key":"k","kind":"terminal.rename","target":{"kind":"terminal","id":"`+termID+`"},"args":{"label":"x","session":"lem-x"}}`, "a rename changes the label only"),
			rj("oversize", "", `{"key":"k","kind":"app.create","target":{"kind":"machine","id":"m"},"args":{"label":"x","port":80},"pad":"`+strings.Repeat("x", 16384)+`"}`, "16 KiB cap"),
		}
	}
	return nil
}
