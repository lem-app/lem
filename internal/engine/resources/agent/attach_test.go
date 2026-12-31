// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

const beginAttach = `{"t":"begin","conv":7,"can":["send","queue","interrupt","attach"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`

func (r *rig) attachPage(attach Attach, offer bool) (*page, string) {
	r.t.Helper()
	p, st := r.attachStart(attach, offer)
	return p, st["epoch"].(string)
}

func (r *rig) attachStart(attach Attach, offer bool) (*page, map[string]any) {
	r.t.Helper()
	p := &page{r.t, r.hub.SubscribeAttach(termA, "", "", 0, attach, offer)}
	r.t.Cleanup(p.sub.Close)
	return p, p.until("ready")[0]
}

func withFiles(do, id, epoch, text string, files any) string {
	b, _ := json.Marshal(map[string]any{"do": do, "id": id, "epoch": epoch, "text": text, "files": files})
	return string(b)
}

// Files go to the plugin with the message once the page's check let them, and only a page that
// may send them is told that the session takes them.
func TestFilesGoWithAMessage(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(beginAttach, live)
	r.linked()
	var asked [][]string
	p, st := r.attachStart(func(paths []string) string {
		asked = append(asked, paths)
		return ""
	}, true)
	epoch := st["epoch"].(string)
	if can := fmt.Sprint(st["can"]); can != "[send queue interrupt attach]" {
		t.Fatalf("the owner's page was told %s", can)
	}
	if can := fmt.Sprint(r.whole()[0]["can"]); can != "[send queue interrupt]" {
		t.Fatalf("a page without files was told %s", can)
	}
	if _, st := r.attachStart(func([]string) string { return "" }, false); fmt.Sprint(st["can"]) != "[send queue interrupt]" {
		t.Fatalf("a guest's page was told %v", st["can"])
	}
	p.do(withFiles("send", "f1", epoch, "look", []string{"/h/.lem/pasted/paste-1.png", "/w/a b.txt"}))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"send","id":"f1","text":"look","files":["/h/.lem/pasted/paste-1.png","/w/a b.txt"]}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	// Files alone are a message.
	p.do(withFiles("queue", "f2", epoch, "", []string{"/w/a"}))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"queue","id":"f2","files":["/w/a"]}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	if fmt.Sprint(asked) != "[[/h/.lem/pasted/paste-1.png /w/a b.txt] [/w/a]]" {
		t.Fatalf("the check was asked %v", asked)
	}
}

// Planted: files the check refuses, a page that takes none, a session whose plugin takes none,
// and lists of no proper form. Nothing reaches the plugin.
func TestFilesRefused(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(beginAttach, live)
	r.linked()
	p, epoch := r.attachPage(func(paths []string) string {
		if strings.HasPrefix(paths[0], "/secret") {
			return "invalid"
		}
		return ""
	}, true)
	p.do(withFiles("send", "r1", epoch, "x", []string{"/secret/key"}))
	p.answered("r1", false, "invalid")
	none := r.page(termA, "", 0)
	e2 := none.until("ready")[0]["epoch"].(string)
	none.do(withFiles("send", "r2", e2, "x", []string{"/w/a"}))
	none.answered("r2", false, "unsupported")
	tooMany := make([]string, 17)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("/w/%d", i)
	}
	for i, files := range []any{[]string{}, []string{"w/a"}, []string{"/w/../etc/passwd"}, []string{"/w//a"}, []string{"/w/a\n"},
		[]string{"/w/\x1b[2J"}, []any{1}, "/w/a", nil, tooMany, []string{"/" + strings.Repeat("a", 4096)}} {
		id := fmt.Sprintf("b%d", i)
		p.do(withFiles("send", id, epoch, "x", files))
		p.answered(id, false, "invalid")
	}
	p.do(`{"do":"interrupt","id":"b99","epoch":"` + epoch + `","files":["/w/a"]}`)
	p.answered("b99", false, "invalid")
	// A plugin that does not say it takes files is sent none.
	c.say(`{"t":"begin","conv":8,"can":["send","queue"],"session":{"agent":"claude-code","version":"2","id":"s2","cwd":"/w"}}`, live)
	p.until("ready")
	e3 := ""
	r.until("the new session", func() bool {
		e3 = r.whole()[0]["epoch"].(string)
		return e3 != epoch
	})
	p.do(withFiles("send", "r3", e3, "x", []string{"/w/a"}))
	p.answered("r3", false, "unsupported")
	c.say(once("after"))
	if m := p.next(); m["text"] != "after" {
		t.Fatalf("the page was sent %v", m)
	}
}
