// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// kept is the machine's list of browsers, for a test.
type kept struct {
	on   []string
	off  []string
	code string
}

func (k *kept) Subscribe(endpoint string, p256dh, auth, key []byte) string {
	if k.code != "" {
		return k.code
	}
	k.on = append(k.on, fmt.Sprintf("%s %d %d %d", endpoint, len(p256dh), len(auth), len(key)))
	return ""
}

func (k *kept) Unsubscribe(endpoint string) { k.off = append(k.off, endpoint) }

const (
	pushKey  = "BC1xFkK3JrBEAWJ8qfusMvXIUw-xkDzE2wIlhxeSGkiBofzkNjhU_4iM_0uOeHXWAMJoI5BBKoz3mzfQsRFIsPo"
	pushAuth = "AAECAwQFBgcICQoLDA0ODw"
	pushURL  = "https://web.push.apple.com/abc"
	pushPriv = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA"
)

// outcomeOf sends one action and returns the code it is answered with: "ok" or why not.
func outcomeOf(t *testing.T, sub *Sub, line string) string {
	t.Helper()
	if err := sub.Do([]byte(line)); err != nil {
		return "error: " + err.Error()
	}
	for {
		raw, err := sub.Next()
		if err != nil {
			t.Fatal(err)
		}
		var m struct {
			Kind, Code string
			OK         bool
		}
		if json.Unmarshal(raw, &m) == nil && m.Kind == "outcome" {
			if m.OK {
				return "ok"
			}
			return m.Code
		}
	}
}

func pushLine(id string) string {
	return `{"do":"push","id":"` + id + `","endpoint":"` + pushURL + `","p256dh":"` + pushKey + `","auth":"` + pushAuth + `","key":"` + pushPriv + `"}`
}

// The owner's page gives the machine a browser to tell; a guest's page, on the same terminal
// with the same words, gives it none and takes none away.
func TestOnlyTheOwnerGivesTheMachineABrowser(t *testing.T) {
	k := &kept{}
	h := NewHub(func() bool { return true })
	h.OnPush(k)
	guest := h.Subscribe(termA, "", 0, false)
	if got := outcomeOf(t, guest, pushLine("g1-0123456789abcdef")); got != "unsupported" {
		t.Fatalf("a guest's push: %s", got)
	}
	if got := outcomeOf(t, guest, `{"do":"unpush","id":"g2-0123456789abcdef","endpoint":"`+pushURL+`"}`); got != "unsupported" {
		t.Fatalf("a guest's unpush: %s", got)
	}
	if len(k.on)+len(k.off) != 0 {
		t.Fatalf("a guest changed the machine's browsers: %+v", k)
	}
	owner := h.Subscribe(termA, "", 0, true)
	if got := outcomeOf(t, owner, pushLine("o1-0123456789abcdef")); got != "ok" {
		t.Fatalf("the owner's push: %s", got)
	}
	if got := outcomeOf(t, owner, `{"do":"unpush","id":"o2-0123456789abcdef","endpoint":"`+pushURL+`"}`); got != "ok" {
		t.Fatalf("the owner's unpush: %s", got)
	}
	if fmt.Sprint(k.on) != "["+pushURL+" 65 16 32]" || fmt.Sprint(k.off) != "["+pushURL+"]" {
		t.Fatalf("kept %+v", k)
	}
	// The machine's own refusal is the outcome.
	k.code = "invalid"
	if got := outcomeOf(t, owner, pushLine("o3-0123456789abcdef")); got != "invalid" {
		t.Fatalf("refused by the machine: %s", got)
	}
}

func TestPushActionsAreExactAndNeverReachAnAgent(t *testing.T) {
	k := &kept{}
	h := NewHub(func() bool { return true })
	h.OnPush(k)
	owner := h.Subscribe(termA, "", 0, true)
	for name, line := range map[string]string{
		"an extra member":        strings.Replace(pushLine("x1-0123456789abcdef"), `"auth"`, `"text":"hi","auth"`, 1),
		"a short key":            strings.Replace(pushLine("x2-0123456789abcdef"), pushKey, pushKey[:86], 1),
		"a key not text":         strings.Replace(pushLine("x3-0123456789abcdef"), `"`+pushKey+`"`, `1`, 1),
		"a long secret":          strings.Replace(pushLine("x4-0123456789abcdef"), pushAuth, pushAuth+"A", 1),
		"not base64url":          strings.Replace(pushLine("x5-0123456789abcdef"), pushAuth, "AAECAwQFBgcICQoLDA0OD+", 1),
		"no endpoint":            `{"do":"push","id":"x6-0123456789abcdef","p256dh":"` + pushKey + `","auth":"` + pushAuth + `","key":"` + pushPriv + `"}`,
		"a long signing key":     strings.Replace(pushLine("xd-0123456789abcdef"), pushPriv, pushPriv+"A", 1),
		"no key":                 strings.Replace(pushLine("xa-0123456789abcdef"), `,"key":"`+pushPriv+`"`, ``, 1),
		"a short signing key":    strings.Replace(pushLine("xb-0123456789abcdef"), pushPriv, pushPriv[:42], 1),
		"a signing key not text": strings.Replace(pushLine("xc-0123456789abcdef"), `"`+pushPriv+`"`, `{}`, 1),
		"unpush and keys":        strings.Replace(pushLine("x7-0123456789abcdef"), `"do":"push"`, `"do":"unpush"`, 1),
		"a long endpoint":        strings.Replace(pushLine("x8-0123456789abcdef"), pushURL, pushURL+strings.Repeat("a", 512), 1),
	} {
		if got := outcomeOf(t, owner, line); got != "invalid" {
			t.Errorf("%s: %s", name, got)
		}
	}
	if len(k.on)+len(k.off) != 0 {
		t.Fatalf("kept %+v", k)
	}
	// With a session linked, the browser's keys go to the machine and not to the agent's link.
	s := h.begin(termA, newLink(), message{Session: &Session{}, Can: []string{"send", "push", "unpush"}})
	if err := s.goLive(); err != nil {
		t.Fatal(err)
	}
	if oneOf("push", s.can...) || oneOf("unpush", s.can...) {
		t.Fatalf("a session says it takes the machine's actions: %v", s.can)
	}
	if got := outcomeOf(t, owner, pushLine("x9-0123456789abcdef")); got != "ok" {
		t.Fatal(got)
	}
	select {
	case line := <-s.link.out:
		t.Fatalf("the agent's link was written %s", line)
	default:
	}
	// A machine that sends no push.
	bare := NewHub(func() bool { return true })
	if got := outcomeOf(t, bare.Subscribe(termA, "", 0, true), pushLine("y1-0123456789abcdef")); got != "unsupported" {
		t.Fatalf("with nobody to keep it: %s", got)
	}
}
