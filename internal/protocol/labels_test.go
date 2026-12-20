// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type labelsVectorFile struct {
	KeyInfo   string `json:"key_info"`
	LabelsKey string `json:"labels_key"`
	RawNames  []struct {
		ID         string `json:"id"`
		ResourceID string `json:"resource_id"`
		Label      string `json:"label"`
		Sealed     string `json:"sealed"`
	} `json:"names"`
	NameRejects []struct {
		ID         string `json:"id"`
		ResourceID string `json:"resource_id"`
		Sealed     string `json:"sealed"`
	} `json:"name_rejects"`
	Args []struct {
		ID        string `json:"id"`
		Kind      string `json:"kind"`
		TargetID  string `json:"target_id"`
		Key       string `json:"key"`
		Plaintext string `json:"plaintext"`
		Sealed    string `json:"sealed"`
	} `json:"args"`
	ArgsRejects []struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		TargetID string `json:"target_id"`
		Key      string `json:"key"`
		Sealed   string `json:"sealed"`
	} `json:"args_rejects"`
	KeyReplies []struct {
		ID         string `json:"id"`
		RecipientD string `json:"recipient_d"`
		Key        string `json:"key"`
		Plaintext  string `json:"plaintext"`
		Sealed     string `json:"sealed"`
	} `json:"key_replies"`
	KeyReplyRejects []struct {
		ID         string `json:"id"`
		RecipientD string `json:"recipient_d"`
		Key        string `json:"key"`
		Sealed     string `json:"sealed"`
	} `json:"key_reply_rejects"`
}

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := DecodeBase64URL(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The generator is the standard library alone: this code must agree with it on every case.
func TestLabelsVectors(t *testing.T) {
	raw, err := os.ReadFile("../../protocol/labels-v1-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v labelsVectorFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if v.KeyInfo != LabelsKeyInfo {
		t.Fatalf("key_info %q", v.KeyInfo)
	}
	k := mustB64(t, v.LabelsKey)
	if len(v.RawNames) == 0 || len(v.NameRejects) == 0 || len(v.Args) == 0 || len(v.ArgsRejects) == 0 ||
		len(v.KeyReplies) == 0 || len(v.KeyReplyRejects) == 0 {
		t.Fatal("a section of the vectors is empty")
	}
	for _, c := range v.RawNames {
		got, err := OpenName(k, c.ResourceID, c.Sealed)
		if err != nil || got != c.Label {
			t.Errorf("name %s: %q %v", c.ID, got, err)
		}
	}
	for _, c := range v.NameRejects {
		if got, err := OpenName(k, c.ResourceID, c.Sealed); err == nil {
			t.Errorf("name reject %s opened: %q", c.ID, got)
		}
	}
	for _, c := range v.Args {
		got, err := OpenArgs(k, c.Kind, c.TargetID, c.Key, c.Sealed)
		if err != nil || string(got) != c.Plaintext {
			t.Errorf("args %s: %q %v", c.ID, got, err)
		}
	}
	for _, c := range v.ArgsRejects {
		if got, err := OpenArgs(k, c.Kind, c.TargetID, c.Key, c.Sealed); err == nil {
			t.Errorf("args reject %s opened: %q", c.ID, got)
		}
	}
	for _, c := range v.KeyReplies {
		priv, err := ecdh.P256().NewPrivateKey(mustB64(t, c.RecipientD))
		if err != nil {
			t.Fatal(err)
		}
		got, err := OpenLabelsKey(priv, c.Key, mustB64(t, c.Sealed))
		if err != nil || !bytes.Equal(got, mustB64(t, c.Plaintext)) {
			t.Errorf("key reply %s: %v", c.ID, err)
		}
	}
	for _, c := range v.KeyReplyRejects {
		priv, err := ecdh.P256().NewPrivateKey(mustB64(t, c.RecipientD))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := OpenLabelsKey(priv, c.Key, mustB64(t, c.Sealed)); err == nil {
			t.Errorf("key reply reject %s opened", c.ID)
		}
	}
}

func labelsKey(t *testing.T) []byte {
	k := make([]byte, LabelsKeyLen)
	if _, err := rand.Read(k); err != nil {
		t.Fatal(err)
	}
	return k
}

const (
	lblResA = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"
	lblResB = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VZ"
)

// The control plane holds every name: one moved onto another resource must not open as that
// resource's.
func TestNameBoundToResource(t *testing.T) {
	k := labelsKey(t)
	s, err := SealName(k, lblResA, "payroll")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := OpenName(k, lblResA, s); err != nil || got != "payroll" {
		t.Fatalf("own resource: %q %v", got, err)
	}
	if got, err := OpenName(k, lblResB, s); err == nil {
		t.Fatalf("a name moved to another resource opened: %q", got)
	}
	if _, err := OpenName(labelsKey(t), lblResA, s); err == nil {
		t.Fatal("opened under another machine's key")
	}
}

// Its size must tell nothing of the label's length.
func TestNamePadded(t *testing.T) {
	k := labelsKey(t)
	short, _ := SealName(k, lblResA, "a")
	long, err := SealName(k, lblResA, strings.Repeat("é", 32))
	if err != nil {
		t.Fatal(err)
	}
	if len(short) != len(long) || len(mustB64(t, short)) != SealedNameLen || SealedNameLen != 92 {
		t.Fatalf("sizes %d and %d, want both %d bytes", len(mustB64(t, short)), len(mustB64(t, long)), SealedNameLen)
	}
	if _, err := SealName(k, lblResA, strings.Repeat("x", 65)); err == nil {
		t.Fatal("a label over 64 bytes sealed")
	}
	a1, _ := SealArgs(k, "terminal.rename", lblResA, "k", []byte(`{"label":"a"}`))
	a2, _ := SealArgs(k, "terminal.rename", lblResA, "k", []byte(`{"label":"`+strings.Repeat("b", 64)+`"}`))
	if len(a1) != len(a2) {
		t.Fatalf("sealed arguments of different labels: %d and %d", len(a1), len(a2))
	}
}

// The same label sealed twice must not give the same bytes: the control plane would learn which
// resources share a name, and GCM under a repeated nonce leaks the key stream.
func TestNameNonceFresh(t *testing.T) {
	k := labelsKey(t)
	seen := map[string]bool{}
	nonces := map[string]bool{}
	for range 64 {
		s, err := SealName(k, lblResA, "build")
		if err != nil {
			t.Fatal(err)
		}
		if seen[s] {
			t.Fatal("the same name sealed to the same bytes twice")
		}
		seen[s] = true
		n := string(mustB64(t, s)[:12])
		if nonces[n] {
			t.Fatal("a nonce reused")
		}
		nonces[n] = true
	}
}

// What the control plane relays it must not be able to change or move.
func TestArgsBound(t *testing.T) {
	k := labelsKey(t)
	s, err := SealArgs(k, "terminal.create", "m_1", "opkey-1", []byte(`{"label":"build","cwd":"/srv"}`))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := OpenArgs(k, "terminal.create", "m_1", "opkey-1", s); err != nil || string(got) != `{"label":"build","cwd":"/srv"}` {
		t.Fatalf("open: %q %v", got, err)
	}
	b := mustB64(t, s)
	for i := range b {
		c := append([]byte{}, b...)
		c[i] ^= 0x80
		if _, err := OpenArgs(k, "terminal.create", "m_1", "opkey-1", EncodeBase64URL(c)); err == nil {
			t.Fatalf("byte %d changed and the arguments still opened", i)
		}
	}
	for _, x := range [][3]string{{"app.create", "m_1", "opkey-1"}, {"terminal.create", "m_2", "opkey-1"}, {"terminal.create", "m_1", "opkey-2"}} {
		if _, err := OpenArgs(k, x[0], x[1], x[2], s); err == nil {
			t.Errorf("opened as %v", x)
		}
	}
}

// Only the holder of the reply key's private half reads the labels key; app.discover's answer
// and this one never open as each other.
func TestLabelsKeyReply(t *testing.T) {
	k := labelsKey(t)
	r, _ := ecdh.P256().GenerateKey(rand.Reader)
	other, _ := ecdh.P256().GenerateKey(rand.Reader)
	s, err := SealLabelsKey(r.PublicKey().Bytes(), "opkey-1", k)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(s, k) {
		t.Fatal("the key travels in plain")
	}
	if got, err := OpenLabelsKey(r, "opkey-1", s); err != nil || !bytes.Equal(got, k) {
		t.Fatalf("open: %v", err)
	}
	if _, err := OpenLabelsKey(other, "opkey-1", s); err == nil {
		t.Fatal("opened without the reply key")
	}
	if _, err := OpenDiscovery(r, "opkey-1", s); err == nil {
		t.Fatal("the labels key opened as an app.discover answer")
	}
	d, _ := SealDiscovery(r.PublicKey().Bytes(), "opkey-1", k)
	if _, err := OpenLabelsKey(r, "opkey-1", d); err == nil {
		t.Fatal("an app.discover answer opened as the labels key")
	}
}
