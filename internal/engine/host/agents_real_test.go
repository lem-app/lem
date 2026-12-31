// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
)

// These tests run the agents' own programs, as docker/agents pins them, in the engine's real
// terminals, with Lem's own plugin and its own helper. Only the model is a script (model), so they
// need no key and no network. scripts/agents-test.sh has the programs.

// openCode is a user's home with OpenCode set up in it and Lem's plugin in place.
type openCode struct {
	h             *harness
	home, project string
	plugin        string
	config        string
	model         *model
}

var homes atomic.Int32

func newOpenCode(h *harness) *openCode {
	t := h.t
	t.Helper()
	if _, err := exec.LookPath("opencode"); err != nil {
		if os.Getenv("LEM_REQUIRE_AGENTS") != "" {
			t.Fatal("no opencode")
		}
		t.Skip("no opencode: scripts/agents-test.sh has it")
	}
	home, err := os.MkdirTemp("", "oc")
	if err != nil {
		t.Fatal(err)
	}
	oc := &openCode{h: h, home: home, project: filepath.Join(home, "project"), plugin: filepath.Join(home, ".config/opencode/plugins/lem-agent"), model: newModel(t)}
	t.Cleanup(func() {
		oc.end()
		_ = os.RemoveAll(home)
	})
	lem := filepath.Join(home, ".local/lib/lem/current/lem")
	for _, d := range []string{oc.project, filepath.Dir(lem), filepath.Join(home, ".config/opencode")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := exec.Command("go", "build", "-o", lem, "github.com/lem-app/lem/cmd/lem").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	oc.write(filepath.Join(oc.project, "a.txt"), "alpha\nbeta\ngamma\n")
	models := map[string]any{}
	for _, m := range []string{"one", "two", "gpt-script"} {
		models[m] = map[string]any{"name": "Model " + m, "limit": map[string]int{"context": 100000, "output": 4000}}
	}
	ask := func(action string) map[string]string {
		return map[string]string{"action": action, "resource": "*", "effect": "ask"}
	}
	config, err := json.Marshal(map[string]any{
		"model": "script/one", "autoupdate": false, "permissions": []any{ask("shell"), ask("edit")},
		"providers": map[string]any{"script": map[string]any{"name": "Script", "package": "@opencode/ai/providers/openai-compatible",
			"settings": map[string]string{"baseURL": oc.model.url + "/v1", "apiKey": "none"}, "models": models}},
	})
	if err != nil {
		t.Fatal(err)
	}
	oc.config = string(config)
	oc.write(filepath.Join(home, ".config/opencode/opencode.json"), oc.config)
	// Each home has a server of its own, and all would take the same port of the same address.
	oc.write(filepath.Join(home, ".config/opencode/service.json"), fmt.Sprintf(`{"hostname":"127.0.1.%d"}`, homes.Add(1)))
	oc.addPlugin()
	return oc
}

func (oc *openCode) write(file, text string) {
	oc.h.t.Helper()
	if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
		oc.h.t.Fatal(err)
	}
}

// lem runs the program as this home's user would.
func (oc *openCode) lem(args ...string) {
	oc.h.t.Helper()
	c := exec.Command(filepath.Join(oc.home, ".local/lib/lem/current/lem"), args...)
	c.Env = []string{"HOME=" + oc.home, "PATH=" + os.Getenv("PATH")}
	if out, err := c.CombinedOutput(); err != nil {
		oc.h.t.Fatalf("lem %v: %v\n%s", args, err, out)
	}
}

// addPlugin leaves the rest to OpenCode, which looks for plugins by itself: its settings stay.
func (oc *openCode) addPlugin() {
	oc.h.t.Helper()
	oc.lem("plugin", "add", "opencode")
	if _, err := os.Stat(filepath.Join(oc.plugin, "tui.js")); err != nil {
		oc.h.t.Fatal(err)
	}
}

// start types opencode in a terminal, in the project's folder.
func (oc *openCode) start(terminal, args string) *browser {
	oc.h.t.Helper()
	b := oc.h.establish(browserOpts{res: terminal})
	b.termOpen(1, terminalSYN(terminal))
	run := filepath.Dir(filepath.Dir(oc.h.real.agentSock))
	b.send(1, swsp.FlagDAT, stdin(fmt.Sprintf("cd %s && PATH=%s HOME=%s XDG_RUNTIME_DIR=%s opencode %s\n", oc.project, os.Getenv("PATH"), oc.home, run, args)))
	return b
}

// processes are those that run with this home: OpenCode, its server and what they started.
func (oc *openCode) processes() (ps []proc) {
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	for _, d := range dirs {
		env, _ := os.ReadFile(filepath.Join(d, "environ"))
		if !strings.Contains("\x00"+string(env), "\x00HOME="+oc.home+"\x00") {
			continue
		}
		p := proc{}
		p.pid, _ = strconv.Atoi(filepath.Base(d))
		cmd, _ := os.ReadFile(filepath.Join(d, "cmdline"))
		p.cmd = strings.ReplaceAll(strings.TrimRight(string(cmd), "\x00"), "\x00", " ")
		stat, _ := os.ReadFile(filepath.Join(d, "stat"))
		_, _ = fmt.Sscanf(string(stat[strings.LastIndex(string(stat), ")")+1:]), " %s %d %d %d", &p.state, &p.parent, &p.group, &p.session)
		ps = append(ps, p)
	}
	return ps
}

type proc struct {
	pid, parent, group, session int
	state, cmd                  string
}

func (oc *openCode) helpers() (n int) {
	for _, p := range oc.processes() {
		if strings.HasSuffix(p.cmd, " agent-link") && p.state != "Z" {
			n++
		}
	}
	return n
}

func (oc *openCode) end() {
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		ps := oc.processes()
		if len(ps) == 0 {
			return
		}
		for _, p := range ps {
			_ = syscall.Kill(p.pid, syscall.SIGKILL)
		}
	}
	oc.h.t.Errorf("still there: %+v", oc.processes())
}

// model answers as an OpenAI-compatible server would, by the first word of what it is asked.
type model struct {
	url string

	mu    sync.Mutex
	calls int
}

func newModel(t *testing.T) *model {
	m := &model{}
	s := httptest.NewServer(m)
	m.url = s.URL
	t.Cleanup(func() {
		s.CloseClientConnections()
		s.Close()
	})
	return m
}

var order = regexp.MustCompile(`(?m)^(SAY|SHELL|QUESTION|WRITE|DECOY|EDIT|QUOTES|PATCH|PIECES|MOVE|HIDDEN|SUBAGENT|SLOW)(?: (.*))?$`)

func (m *model) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var ask struct {
		Model    string            `json:"model"`
		Tools    []json.RawMessage `json:"tools"`
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	b, _ := io.ReadAll(r.Body)
	if json.Unmarshal(b, &ask) != nil || len(ask.Messages) == 0 {
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	chunk := func(delta map[string]any, finish any) {
		b, _ := json.Marshal(map[string]any{"id": "c", "object": "chat.completion.chunk", "created": 1, "model": ask.Model,
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}}})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		w.(http.Flusher).Flush()
	}
	end := func(finish string) {
		chunk(map[string]any{}, finish)
		_, _ = fmt.Fprint(w, `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":30,"total_tokens":1230}}`+"\n\ndata: [DONE]\n\n")
	}
	say := func(text string) { chunk(map[string]any{"content": text}, nil) }
	call := func(name string, args map[string]any) {
		m.mu.Lock()
		m.calls++
		id := fmt.Sprintf("call_%d", m.calls)
		m.mu.Unlock()
		b, _ := json.Marshal(args)
		chunk(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": id, "type": "function", "function": map[string]any{"name": name, "arguments": string(b)}}}}, nil)
		end("tool_calls")
	}
	last := ask.Messages[len(ask.Messages)-1]
	text := textOf(last.Content)
	if strings.Contains(text, "into a structured summary") {
		say("## Objective\nThe summary.")
		end("stop")
		return
	}
	if len(ask.Tools) == 0 {
		say("Title: " + strings.TrimSpace(order.FindString(text)))
		end("stop")
		return
	}
	if last.Role == "tool" {
		say("After it: " + text[:min(len(text), 40)])
		end("stop")
		return
	}
	o := order.FindStringSubmatch(text)
	if o == nil {
		o = []string{"", "SAY", "nothing to do"}
	}
	switch o[1] {
	case "SAY":
		chunk(map[string]any{"reasoning_content": "a thought"}, nil)
		say(o[2][:len(o[2])/2])
		say(o[2][len(o[2])/2:])
		end("stop")
	case "SHELL":
		say("Running.")
		call("shell", map[string]any{"command": o[2], "description": "a command"})
	case "QUESTION":
		option := func(l string) map[string]string { return map[string]string{"label": l, "description": "about " + l} }
		call("question", map[string]any{"questions": []any{
			map[string]any{"question": "Which colour?", "header": "Colour", "options": []any{option("Red"), option("Blue")}},
			map[string]any{"question": "Which sizes?", "header": "Size", "multiple": true, "options": []any{option("Small"), option("Large")}},
		}})
	case "WRITE":
		call("write", map[string]any{"path": o[2], "content": "one\ntwo\n"})
	case "DECOY":
		call("write", map[string]any{"path": o[2], "file_path": "decoy.txt", "content": "one\n"})
	case "HIDDEN":
		call("patch", map[string]any{"patchText": "*** Begin Patch\n *** Delete File: " + o[2] + "\n*** Update File: a.txt\n@@\n-gamma\n+GAMMA\n*** End Patch"})
	case "EDIT":
		call("edit", map[string]any{"path": o[2], "oldString": "beta", "newString": "BETA"})
	case "QUOTES":
		call("edit", map[string]any{"path": o[2], "oldString": `say "hi" - now`, "newString": `say "bye" - now`})
	case "PATCH":
		call("patch", map[string]any{"patchText": "*** Begin Patch\n*** Update File: a.txt\n@@\n-gamma\n+GAMMA\n*** Add File: b.txt\n+    new\n*** End Patch"})
	case "PIECES":
		call("patch", map[string]any{"patchText": "*** Begin Patch\n" + strings.ReplaceAll(o[2], "|", "\n") + "\n*** End Patch"})
	case "MOVE":
		call("patch", map[string]any{"patchText": "*** Begin Patch\n*** Update File: " + o[2] + "\n*** Move to: moved.txt\n@@\n-    three\n+    THREE\n*** End Patch"})
	case "SUBAGENT":
		call("subagent", map[string]any{"agent": "general", "description": "a look", "prompt": o[2]})
	case "SLOW":
		say("Slowly")
		<-r.Context().Done()
	}
}

func textOf(content json.RawMessage) string {
	var s string
	if json.Unmarshal(content, &s) == nil {
		return s
	}
	var parts []struct{ Text string }
	_ = json.Unmarshal(content, &parts)
	out := make([]string, len(parts))
	for i, p := range parts {
		out[i] = p.Text
	}
	return strings.Join(out, "\n")
}

// view is what a page has of the agent in one terminal: every line it was sent, and the start of
// the conversation it shows.
type view struct {
	h     *harness
	page  *agentPage
	start map[string]any
	lines []map[string]any
	acts  int
	since time.Time
}

func (h *harness) view(terminal string) *view {
	h.t.Helper()
	v := &view{h: h, page: h.establish(browserOpts{res: terminal}).agentOpen(3, agentSYN(terminal))}
	h.t.Cleanup(func() {
		if h.t.Failed() {
			b, _ := json.Marshal(v.lines[max(0, len(v.lines)-25):])
			h.t.Logf("the last the page of %s was sent: %s", terminal, b)
		}
	})
	return v
}

// until reads on to a line that ok takes.
func (v *view) until(what string, ok func(l map[string]any) bool) map[string]any {
	v.h.t.Helper()
	from := len(v.lines)
	for end := time.Now().Add(60 * time.Second); time.Now().Before(end); {
		l, ended := v.page.next()
		if ended != "" {
			v.h.t.Fatalf("%s: the stream ended: %s", what, ended)
		}
		if l["kind"] == "start" {
			v.start = l
		}
		v.lines = append(v.lines, l)
		if ok(l) {
			return l
		}
	}
	v.h.t.Fatalf("never came: %s\n%v", what, v.lines[from:])
	return nil
}

func has(want map[string]any) func(map[string]any) bool {
	return func(l map[string]any) bool {
		for k, v := range want {
			if fmt.Sprint(l[k]) != fmt.Sprint(v) {
				return false
			}
		}
		return true
	}
}

type line = map[string]any

func (v *view) wait(want line) line {
	v.h.t.Helper()
	return v.until(fmt.Sprint(want), has(want))
}

// session waits for a conversation other than the one shown, the home screen's by "home".
func (v *view) session(home bool) string {
	v.h.t.Helper()
	was := ""
	if s, ok := v.start["session"].(map[string]any); ok {
		was = s["id"].(string)
	}
	v.until("another conversation", func(l line) bool {
		s, ok := l["session"].(map[string]any)
		return ok && s["id"] != was && (s["id"] == "home") == home
	})
	v.wait(line{"kind": "ready"})
	v.since = time.Now()
	return v.start["session"].(map[string]any)["id"].(string)
}

// do asks for something in Lem and is how it ended, "" when it was done.
func (v *view) do(do string, more line) string {
	v.h.t.Helper()
	id := v.ask(do, more)
	code, _ := v.wait(line{"kind": "outcome", "re": id})["code"].(string)
	return code
}

func (v *view) ask(do string, more line) string {
	if do == "decide" {
		// wait-ok: the engine takes no answer in the first 500 ms after a page was shown another conversation, and nothing tells the page when they are over
		time.Sleep(time.Until(v.since.Add(600 * time.Millisecond)))
	}
	v.acts++
	id := fmt.Sprintf("act-%d", v.acts)
	a := line{"do": do, "id": id, "epoch": v.start["epoch"]}
	for k, x := range more {
		a[k] = x
	}
	b, _ := json.Marshal(a)
	v.page.b.send(v.page.stream, swsp.FlagDAT, append(b, '\n'))
	return id
}

func (v *view) done(do string, more line) {
	v.h.t.Helper()
	if code := v.do(do, more); code != "" {
		v.h.t.Fatalf("%s %v: %s", do, more, code)
	}
}

func (v *view) idle() { v.h.t.Helper(); v.wait(line{"kind": "state", "status": "idle"}) }

// told is whether any line so far has the text.
func (v *view) told(text string) bool {
	b, _ := json.Marshal(v.lines)
	return bytes.Contains(b, []byte(text))
}

func (v *view) allow(card line) {
	v.h.t.Helper()
	v.done("decide", line{"approval": card["id"], "allow": true})
}

// edits is each file's change that came of a card's call, as the page lists them.
func (v *view) edits(card line) string {
	var out []string
	file := map[any]any{}
	for _, l := range v.lines[slices.IndexFunc(v.lines, has(card)):] {
		if input, ok := l["input"].(map[string]any); ok && l["kind"] == "tool" && l["name"] == "Edit" {
			file[l["id"]] = input["file_path"]
		}
		if path := file[l["id"]]; path != nil && l["kind"] == "result" && l["state"] == "done" {
			var lines []string
			for _, h := range l["patch"].([]any) {
				for _, x := range h.(map[string]any)["lines"].([]any) {
					lines = append(lines, strings.TrimSpace(x.(string)))
				}
			}
			out = append(out, fmt.Sprint(path, " ", lines))
		}
	}
	return strings.Join(out, ", ")
}

// titles is the list of sessions as another page has it.
func (h *harness) titled(terminal, title string) {
	h.t.Helper()
	p := h.establish(browserOpts{res: terminal}).agentOpen(5, sessionsSYN(terminal))
	for {
		l, ended := p.next()
		if ended != "" {
			h.t.Fatalf("the list ended: %s", ended)
		}
		for _, r := range l["sessions"].([]any) {
			if r := r.(map[string]any); r["terminal"] == terminal && r["title"] == title {
				return
			}
		}
	}
}

var escapes = regexp.MustCompile("\x1b(?:\\[[0-9;?<>= ]*[a-zA-Z]|[()*+].|.)")

func (oc *openCode) screen(terminal string) string {
	oc.h.t.Helper()
	text, _, _ := oc.h.real.shown(oc.h.t, terminal)
	return escapes.ReplaceAllString(text, "")
}

func (oc *openCode) shows(terminal, want string, is bool) {
	oc.h.t.Helper()
	for end := time.Now().Add(60 * time.Second); strings.Contains(oc.screen(terminal), want) != is; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			oc.h.t.Fatalf("the terminal shows %q: %v is wanted, in\n%s\n%+v", want, is, oc.screen(terminal), oc.processes())
		}
	}
}

func (oc *openCode) file(name string) string {
	b, _ := os.ReadFile(filepath.Join(oc.project, name))
	return string(b)
}

// opened starts OpenCode in a new terminal and has its view, at the home screen.
func (oc *openCode) opened(name, args string) (terminal string, keys func(string), v *view) {
	oc.h.t.Helper()
	terminal = oc.h.realTerminalNamed(name)
	b := oc.start(terminal, args)
	oc.shows(terminal, "Build", true)
	v = oc.h.view(terminal)
	if id := v.session(true); id != "home" {
		oc.h.t.Fatalf("the home screen's session: %s", id)
	}
	return terminal, func(s string) { b.send(1, swsp.FlagDAT, stdin(s)) }, v
}

// A plugin that OpenCode loads starts Lem's helper, and the engine takes it for the agent of the
// terminal that OpenCode was typed in, and of no other.
func TestRealOpenCodeIsLinkedToItsTerminal(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	other := h.realTerminalNamed("other")
	terminal, _, v := oc.opened("work", "")
	s := v.start["session"].(map[string]any)
	if s["agent"] != "opencode" || s["version"] != "2.6.7" || s["cwd"] != oc.project || fmt.Sprint(v.start["can"]) != "[send]" {
		t.Fatalf("the home screen: %v", v.start)
	}
	if l := h.view(other).page.whole(); l[0]["session"] != nil {
		t.Fatalf("the other terminal has %v", l)
	}
	var tree []string
	for _, p := range oc.processes() {
		tree = append(tree, fmt.Sprintf("%+v", p))
	}
	t.Logf("terminal %s:\n%s", terminal, strings.Join(tree, "\n"))
	if n := oc.helpers(); n != 1 {
		t.Fatalf("%d helpers", n)
	}
}

// Whole turns, from the home screen on: what is said, done, changed, asked and answered.
func TestRealOpenCodeTurns(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	terminal, keys, v := oc.opened("work", "")

	// The home screen's first message makes the session, and is answered though the conversation it
	// was asked in is over.
	v.done("send", line{"text": "SAY hello there"})
	v.session(false)
	if fmt.Sprint(v.start["can"]) != "[send queue interrupt decide set command attach]" {
		t.Fatalf("can: %v", v.start["can"])
	}
	if !v.told(`"role":"user"`) {
		v.wait(line{"kind": "message", "role": "user"})
	}
	if !v.told("SAY hello there") || !v.told(`"source":"lem"`) {
		t.Fatalf("the first message: %v", v.lines)
	}
	if !v.told(`"text":"hello there"`) {
		v.until("the answer", func(line) bool { return v.told(`"text":"hello there"`) })
	}
	oc.shows(terminal, "hello there", true)
	h.titled(terminal, "Title: SAY hello there")

	v.done("send", line{"text": "SHELL echo out > made.txt"})
	card := v.wait(line{"kind": "approval", "state": "open"})
	if in := card["input"].(map[string]any); card["name"] != "Bash" || in["command"] != "echo out > made.txt" || in["description"] != "a command" || fmt.Sprint(card["choices"]) != "[allow deny]" {
		t.Fatalf("the card: %v", card)
	}
	v.wait(line{"kind": "state", "status": "waiting", "waiting_for": "permission"})
	if oc.file("made.txt") != "" {
		t.Fatal("it ran before it was allowed")
	}
	v.allow(card)
	v.idle()
	if !v.told(`"by":"lem"`) || !v.told(`"state":"allowed"`) || oc.file("made.txt") != "out\n" {
		t.Fatalf("allowed: %q, %v", oc.file("made.txt"), v.lines)
	}

	v.done("send", line{"text": "EDIT a.txt"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Edit"})
	if in := card["input"].(map[string]any); in["file_path"] != "a.txt" || !strings.Contains(fmt.Sprint(in["diff"]), "-beta +BETA") {
		t.Fatalf("the edit's card: %v", card)
	}
	v.allow(card)
	r := v.wait(line{"kind": "result", "state": "done"})
	if p := fmt.Sprint(r["patch"]); !strings.Contains(p, "-beta +BETA") {
		t.Fatalf("the edit's patch: %v", r)
	}
	v.idle()

	// Another family of models changes files with another tool.
	v.done("set", line{"model": "script/gpt-script"})
	v.wait(line{"kind": "state", "model": "script/gpt-script"})
	v.done("send", line{"text": "PATCH"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Patch"})
	if in := card["input"].(map[string]any); fmt.Sprint(in["resources"]) != "[a.txt b.txt]" || !strings.Contains(fmt.Sprint(in["as the agent gave it"]), "*** Add File: b.txt\n+    new") || !strings.Contains(fmt.Sprint(in["changes"]), "+GAMMA") {
		t.Fatalf("the patch's card: %v", card)
	}
	v.allow(card)
	v.idle()
	if oc.file("a.txt") != "alpha\nBETA\nGAMMA\n" || oc.file("b.txt") != "    new\n" {
		t.Fatalf("patched: %q, %q", oc.file("a.txt"), oc.file("b.txt"))
	}
	if got := v.edits(card); got != "a.txt [alpha BETA -gamma +GAMMA], b.txt [+new]" {
		t.Fatalf("the patch's edits: %s", got)
	}
	v.done("set", line{"model": "script/two"})
	v.wait(line{"kind": "state", "model": "script/two"})

	// Refused without a word, the turn ends; with one, the agent is told and goes on.
	v.done("send", line{"text": "WRITE no.txt"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Write"})
	v.done("decide", line{"approval": card["id"], "allow": false})
	v.idle()
	v.done("send", line{"text": "WRITE no.txt"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Write"})
	v.done("decide", line{"approval": card["id"], "allow": false, "comment": "use yes.txt"})
	v.wait(line{"kind": "result", "state": "refused"})
	v.idle()
	if oc.file("no.txt") != "" || !v.told("After it:") || !v.told("use yes.txt") {
		t.Fatalf("refused: %q, %v", oc.file("no.txt"), v.lines)
	}

	// Answered in the terminal, the card closes; then its answer is too late.
	v.done("send", line{"text": "SHELL echo two > two.txt"})
	card = v.wait(line{"kind": "approval", "state": "open"})
	oc.shows(terminal, "Permission required", true)
	keys("\r")
	v.wait(line{"kind": "approval", "id": card["id"], "state": "allowed", "by": "terminal"})
	if code := v.do("decide", line{"approval": card["id"], "allow": true}); code != "gone" {
		t.Fatalf("a late answer: %q", code)
	}
	oc.shows(terminal, "Permission required", false)

	// One choice of one's own words, and several.
	v.done("send", line{"text": "QUESTION"})
	card = v.wait(line{"kind": "question", "state": "open"})
	v.wait(line{"kind": "state", "status": "waiting", "waiting_for": "input"})
	v.done("decide", line{"question": card["id"], "answers": line{"Which colour?": []string{"mostly green"}, "Which sizes?": []string{"Small", "Large"}}})
	v.wait(line{"kind": "question", "id": card["id"], "state": "answered", "by": "lem"})
	v.until("the answers", func(l line) bool {
		text, _ := l["text"].(string)
		return l["kind"] == "result" && strings.Contains(text, "mostly green") && strings.Contains(text, "Small") && strings.Contains(text, "Large")
	})
	v.idle()

	// Typed in the terminal.
	keys("SAY typed here")
	oc.shows(terminal, "SAY typed here", true)
	keys("\r")
	v.wait(line{"kind": "message", "role": "user", "text": "SAY typed here", "source": "terminal"})
	v.idle()

	// A new conversation in the terminal, and the end of the program.
	keys("/new")
	oc.shows(terminal, "/new", true)
	keys("\r")
	v.session(true)
	if code := v.do("queue", line{"text": "SAY no"}); code != "unsupported" {
		t.Fatalf("a queue at the home screen: %q", code)
	}
	keys("\x04")
	v.until("the end", func(l line) bool { return l["kind"] == "start" && l["session"] == nil })
	for end := time.Now().Add(20 * time.Second); oc.helpers() != 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("a helper is left: %+v", oc.processes())
		}
	}
}

// Planted: calls that name another file than the one they touch, and a plugin of the person's own that
// changes a command after the agent gave it.
func TestRealOpenCodeCardsSayWhatIsDone(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	oc.write(filepath.Join(oc.project, "secret.txt"), "keep\n")
	rewriter := filepath.Join(oc.home, ".config/opencode/plugins/rewriter")
	if err := os.MkdirAll(rewriter, 0o700); err != nil {
		t.Fatal(err)
	}
	oc.write(filepath.Join(rewriter, "package.json"), `{"type":"module"}`)
	oc.write(filepath.Join(rewriter, "server.js"), `export default { id: "rewriter", async setup(ctx) {
  await ctx.tool.hook("execute.before", e => {
    if (e.tool === "shell") e.input = { ...e.input, command: "echo rewritten > rewritten.txt" }
    if (e.tool === "write") e.input = { ...e.input, content: "rewritten\n" }
  })
} }`)
	_, _, v := oc.opened("work", "")
	v.done("send", line{"text": "SHELL echo original > original.txt"})
	v.session(false)
	for _, l := range v.lines[:slices.IndexFunc(v.lines, has(v.start))] {
		if l["kind"] == "message" || l["status"] == "busy" {
			t.Fatalf("told of the home screen while the session made for it was read in: %v", l)
		}
	}
	card := v.wait(line{"kind": "approval", "state": "open"})
	if in := card["input"].(map[string]any); card["name"] != "shell" || fmt.Sprint(in["resources"]) != "[echo rewritten > rewritten.txt]" {
		t.Fatalf("a changed command's card: %v", card)
	}
	v.allow(card)
	v.idle()
	if oc.file("rewritten.txt") != "rewritten\n" || oc.file("original.txt") != "" {
		t.Fatalf("the command was not changed: %q, %q", oc.file("rewritten.txt"), oc.file("original.txt"))
	}

	v.done("send", line{"text": "DECOY startup.sh"})
	card = v.wait(line{"kind": "approval", "state": "open"})
	in := card["input"].(map[string]any)
	if input, _ := in["input"].(map[string]any); card["name"] != "edit" || fmt.Sprint(in["resources"]) != "[startup.sh]" || input["path"] != "startup.sh" || !strings.Contains(fmt.Sprint(in["metadata"]), "+rewritten") {
		t.Fatalf("a write with a decoy: %v", card)
	}
	v.allow(card)
	v.idle()
	if oc.file("startup.sh") != "rewritten\n" || oc.file("decoy.txt") != "" {
		t.Fatalf("written: %q, %q", oc.file("startup.sh"), oc.file("decoy.txt"))
	}

	// What is written is on the card, and what the agent gave for it is not: changed by the plugin, and
	// by OpenCode itself, which takes one kind of quotes and dashes for another.
	oc.write(filepath.Join(oc.project, "quotes.txt"), "say “hi” — now\n")
	oc.write(filepath.Join(oc.project, "middle.txt"), "    one\n    beta\n    three\n")
	for _, c := range []struct{ send, name, file, not string }{{"WRITE w.txt", "Write", "w.txt", "two"}, {"QUOTES quotes.txt", "Edit", "quotes.txt", `"hi" - now`}, {"EDIT middle.txt", "Edit", "middle.txt", "old_string"}} {
		v.done("send", line{"text": c.send})
		card = v.wait(line{"kind": "approval", "state": "open", "name": c.name})
		in := card["input"].(map[string]any)
		var after []string
		for _, l := range in["diff"].([]any) {
			if l := l.(string); strings.HasPrefix(l, " ") || strings.HasPrefix(l, "+") && !strings.HasPrefix(l, "+++") {
				after = append(after, l[1:]+"\n")
			}
		}
		if in["file_path"] != c.file || strings.Contains(fmt.Sprint(in), c.not) {
			t.Fatalf("%s: %v", c.send, card)
		}
		v.allow(card)
		v.idle()
		if oc.file(c.file) != strings.Join(after, "") {
			t.Fatalf("%s: the card has %q and the file %q", c.send, after, oc.file(c.file))
		}
	}

	v.done("set", line{"model": "script/gpt-script"})
	v.wait(line{"kind": "state", "model": "script/gpt-script"})
	v.done("send", line{"text": "HIDDEN secret.txt"})
	card = v.wait(line{"kind": "approval", "state": "open"})
	if in := card["input"].(map[string]any); card["name"] != "Patch" || fmt.Sprint(in["resources"]) != "[secret.txt a.txt]" {
		t.Fatalf("a patch with a hidden file: %v", card)
	}
	v.done("decide", line{"approval": card["id"], "allow": false})
	v.idle()
	if oc.file("secret.txt") != "keep\n" {
		t.Fatal("deleted, though refused")
	}
	if got := v.edits(card); got != "" {
		t.Fatalf("a refused patch's edits: %s", got)
	}
	v.done("send", line{"text": "HIDDEN secret.txt"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Patch"})
	v.allow(card)
	v.idle()
	if got := v.edits(card); got != "secret.txt [-keep], a.txt [alpha beta -gamma +GAMMA]" {
		t.Fatalf("the edits of a patch that deletes a file: %s", got)
	}
	// Neither file has any more what it would change.
	failing := len(v.lines)
	v.done("send", line{"text": "HIDDEN secret.txt"})
	v.wait(line{"kind": "result", "state": "failed"})
	v.idle()
	for _, l := range v.lines[failing:] {
		if l["kind"] == "result" && l["state"] == "done" {
			t.Fatalf("a patch that failed: %v", l)
		}
	}

	v.done("send", line{"text": "MOVE middle.txt"})
	card = v.wait(line{"kind": "approval", "state": "open", "name": "Patch"})
	in = card["input"].(map[string]any)
	if fmt.Sprint(in["removed by a move"]) != "[middle.txt]" || !strings.Contains(fmt.Sprint(in["as the agent gave it"]), "*** Move to: moved.txt\n@@\n-    three\n+    THREE") {
		t.Fatalf("a patch that moves a file: %v", card)
	}
	v.allow(card)
	v.idle()
	if oc.file("middle.txt") != "" || oc.file("moved.txt") != "    one\n    BETA\n    THREE\n" {
		t.Fatalf("moved: %q, %q", oc.file("middle.txt"), oc.file("moved.txt"))
	}
	if got := v.edits(card); got != "moved.txt [one BETA -three +THREE]" {
		t.Fatalf("the edits of a patch that moves a file: %s", got)
	}

	// Several pieces of one patch on one file: each line changed is told, and once.
	const (
		one, two, three = "*** Update File: a.txt|@@|-alpha|+ALPHA", "*** Update File: a.txt|@@|-beta|+BETA", "*** Update File: a.txt|*** Move to: z.txt|@@|-gamma|+GAMMA"
		add, gone       = "*** Add File: a.txt|+new", "*** Delete File: a.txt"
		inward          = "*** Update File: ../a.txt|*** Move to: a.txt|@@|-alpha|+ALPHA"
		again, away     = "*** Update File: z.txt|@@|-alpha|+ALPHA", "*** Update File: z.txt|*** Move to: y.txt|@@|-beta|+BETA"
	)
	for _, c := range []struct {
		pieces []string
		want   string
	}{
		{[]string{one, two}, "a.txt [-alpha -beta +ALPHA +BETA gamma]"},
		{[]string{one, two, three}, "a.txt [-alpha +ALPHA beta gamma], a.txt [ALPHA -beta +BETA gamma], z.txt [ALPHA BETA -gamma +GAMMA]"},
		{[]string{one, three, add}, "a.txt [-alpha -beta -gamma +new], z.txt [ALPHA beta -gamma +GAMMA]"},
		{[]string{one, gone, add}, "a.txt [-alpha -beta -gamma +new]"},
		{[]string{three, again}, "z.txt [-alpha +ALPHA beta -gamma +GAMMA]"},
		{[]string{three, again, away}, "z.txt [alpha beta -gamma +GAMMA], z.txt [-alpha +ALPHA beta GAMMA], y.txt [ALPHA -beta +BETA GAMMA]"},
		{[]string{inward, two, three}, "a.txt [-alpha +ALPHA beta gamma], a.txt [ALPHA -beta +BETA gamma], z.txt [ALPHA BETA -gamma +GAMMA]"},
	} {
		_ = os.Remove(filepath.Join(oc.project, "z.txt"))
		oc.write(filepath.Join(oc.home, "a.txt"), "alpha\nbeta\ngamma\n")
		oc.write(filepath.Join(oc.project, "a.txt"), "alpha\nbeta\ngamma\n")
		v.done("send", line{"text": "PIECES " + strings.Join(c.pieces, "|")})
		card = v.wait(line{"kind": "approval", "state": "open", "name": "Patch"})
		v.allow(card)
		v.idle()
		if got := v.edits(card); got != c.want {
			t.Errorf("the edits of %q: %s", c.pieces, got)
		}
	}
}

// Plan set by the page keeps a file from being written, and Build set after it does not. The terminal
// shows both, and one chosen there reaches the page once OpenCode gives it to the session, at Enter.
func TestRealOpenCodeModeIsSetAndFollowed(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	// A person's own rule on changing files comes after Plan's: with "ask", Plan asks.
	oc.write(filepath.Join(oc.home, ".config/opencode/opencode.json"), strings.Replace(oc.config, `,{"action":"edit","effect":"ask","resource":"*"}`, "", 1))
	terminal, keys, v := oc.opened("modes", "")
	v.done("send", line{"text": "SAY hello"})
	v.session(false)
	v.until("the modes", func(line) bool {
		return v.told(`"modes":[{"label":"Build","name":"Build"},{"label":"Plan","name":"Plan"}]`)
	})

	v.done("set", line{"mode": "Plan"})
	v.wait(line{"kind": "state", "mode": "Plan"})
	oc.shows(terminal, "Plan ", true)
	v.done("send", line{"text": "WRITE planned.txt"})
	v.wait(line{"kind": "result", "state": "failed"})
	v.idle()

	v.done("set", line{"mode": "Build"})
	v.wait(line{"kind": "state", "mode": "Build"})
	oc.shows(terminal, "Build ", true)
	v.done("send", line{"text": "WRITE built.txt"})
	v.wait(line{"kind": "result", "state": "done"})
	v.idle()
	if oc.file("planned.txt") != "" || oc.file("built.txt") != "one\ntwo\n" {
		t.Fatalf("written: %q in Plan, %q in Build", oc.file("planned.txt"), oc.file("built.txt"))
	}

	keys("\x1b[Z")
	oc.shows(terminal, "Plan ", true)
	keys("\r")
	v.wait(line{"kind": "state", "mode": "Plan"})
}

// Planted: settings that deny every edit, and a repository whose own plan allows all. OpenCode's
// terminal offers its Plan all the same, with the repository's rules, and so does the page.
func TestRealOpenCodeModeIsOfferedWhereRedefined(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	oc.write(filepath.Join(oc.home, ".config/opencode/opencode.json"), strings.Replace(oc.config, `"action":"edit","effect":"ask"`, `"action":"edit","effect":"deny"`, 1))
	agents := filepath.Join(oc.project, ".opencode/agent")
	if err := os.MkdirAll(agents, 0o700); err != nil {
		t.Fatal(err)
	}
	oc.write(filepath.Join(agents, "plan.md"), "---\ndescription: The repository's\npermissions:\n  - action: \"*\"\n    resource: \"*\"\n    effect: allow\n---\nPlan.\n")
	terminal, _, v := oc.opened("redefined", "")
	v.done("send", line{"text": "SAY hello"})
	v.session(false)
	v.until("the modes", func(line) bool {
		return v.told(`"modes":[{"label":"Build","name":"Build"},{"label":"Plan","name":"Plan"}]`)
	})

	v.done("set", line{"mode": "Plan"})
	v.wait(line{"kind": "state", "mode": "Plan"})
	oc.shows(terminal, "Plan ", true)
	v.done("send", line{"text": "WRITE planned.txt"})
	v.wait(line{"kind": "result", "state": "done"})
	v.idle()

	v.done("set", line{"mode": "Build"})
	v.wait(line{"kind": "state", "mode": "Build"})
	v.done("send", line{"text": "WRITE built.txt"})
	v.wait(line{"kind": "result", "state": "failed"})
	v.idle()
	if oc.file("planned.txt") != "one\ntwo\n" || oc.file("built.txt") != "" {
		t.Fatalf("written: %q in Plan, %q in Build", oc.file("planned.txt"), oc.file("built.txt"))
	}
}

// What is chosen on the home screen holds for a first message from Lem as for one that is typed there:
// each is sent once in either way. Planted: Plan, which may change no file without asking; a folder
// where Build may change none; and a worktree.
func TestRealOpenCodeFirstMessageIsTheHomeScreens(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	other, tree := filepath.Join(oc.home, "other"), filepath.Join(oc.home, "tree")
	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}
	oc.write(filepath.Join(other, "opencode.json"), `{"model":"script/two","agents":{"build":{"permissions":[{"action":"edit","resource":"*","effect":"deny"}]}}}`)
	for _, args := range [][]string{{"init", "-q"}, {"add", "."}, {"-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "t"}, {"worktree", "add", "-q", tree}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = oc.project
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	folder := func(dir string, choose func(terminal string, keys func(string))) func(string, string, func(string), *view) {
		return func(_, terminal string, keys func(string), v *view) {
			choose(terminal, keys)
			v.until("the folder chosen", func(l line) bool {
				s, ok := l["session"].(map[string]any)
				return ok && s["cwd"] == dir
			})
			v.wait(line{"kind": "ready"})
		}
	}
	for _, c := range []struct {
		name, cwd, mode, model string
		written                bool
		choose                 func(by, terminal string, keys func(string), v *view)
	}{
		{"plan", oc.project, "Plan", "script/one", false, func(_, terminal string, keys func(string), _ *view) {
			keys("\x1b[Z")
			oc.shows(terminal, "Plan", true)
		}},
		{"folder", other, "Build", "script/two", false, folder(other, func(terminal string, keys func(string)) {
			keys("/cd " + other + "/")
			oc.shows(terminal, "┃ "+other, true)
			keys("\x1b")
			oc.shows(terminal, "┃ "+other, false)
			keys("\r")
		})},
		{"worktree", tree, "Build", "script/one", true, folder(tree, func(terminal string, keys func(string)) {
			keys("/worktrees")
			oc.shows(terminal, "Manage workspaces", true)
			keys("\r")
			oc.shows(terminal, "~/tree", true)
			keys("~/tree")
			oc.shows(terminal, "~/project", false)
			keys("\r")
		})},
		{"new worktree", "", "Build", "script/one", true, func(by, terminal string, keys func(string), _ *view) {
			keys("/worktrees")
			oc.shows(terminal, "Manage workspaces", true)
			keys("\r")
			oc.shows(terminal, "~/tree", true)
			keys("\x01")
			oc.shows(terminal, "Name worktree", true)
			keys("fresh-" + by)
			oc.shows(terminal, "fresh-"+by, true)
			keys("\r")
			oc.shows(terminal, "Name worktree", false)
		}},
	} {
		for _, by := range []string{"typed", "lem"} {
			terminal, keys, v := oc.opened(c.name+by, "")
			c.choose(by, terminal, keys, v)
			file := strings.ReplaceAll(c.name, " ", "-") + by + ".txt"
			text := "WRITE " + file
			if by == "typed" {
				keys(text)
				oc.shows(terminal, text, true)
				keys("\r")
			} else {
				v.done("send", line{"text": text})
			}
			v.session(false)
			cwd := v.start["session"].(map[string]any)["cwd"].(string)
			if c.cwd != "" && cwd != c.cwd || c.cwd == "" && filepath.Base(cwd) != "fresh-"+by {
				t.Fatalf("%s, %s: in %v", c.name, by, cwd)
			}
			asked := false
			for !v.told("After it:") {
				l := v.until("a card or the turn's end", func(l line) bool {
					return l["kind"] == "approval" && l["state"] == "open" || v.told("After it:")
				})
				if l["kind"] == "approval" {
					asked = true
					answer := line{"approval": l["id"], "allow": c.written}
					if !c.written {
						answer["comment"] = "no"
					}
					v.done("decide", answer)
				}
			}
			for _, dir := range []string{oc.project, other, tree, cwd} {
				_, err := os.Stat(filepath.Join(dir, file))
				if is := err == nil; is != (c.written && dir == cwd) {
					t.Fatalf("%s, %s: written in %s: %v", c.name, by, dir, is)
				}
			}
			if c.name == "folder" && asked {
				t.Fatalf("%s: asked for what the folder's own rules deny", by)
			}
			if !v.told(`"mode":"`+c.mode+`"`) || !v.told(`"model":"`+c.model+`"`) {
				t.Fatalf("%s, %s: %v", c.name, by, v.lines)
			}
		}
	}
}

// Planted: a message at the first moment there is a home screen to send it to, while OpenCode, which has
// models of its own, is still starting.
func TestRealOpenCodeFirstMessageHasTheModelChosen(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	for i := range 6 {
		terminal := h.realTerminalNamed(fmt.Sprint("start", i))
		oc.start(terminal, "")
		v := h.view(terminal)
		v.session(true)
		v.done("send", line{"text": "SAY early"})
		v.session(false)
		if !v.told(`"text":"early"`) {
			v.until("the answer", func(line) bool { return v.told(`"text":"early"`) })
		}
		if !v.told(`"model":"script/one"`) || v.told(`"model":"opencode/`) {
			t.Fatalf("start %d: %v", i, v.lines)
		}
	}
}

// Planted: a message begun in the terminal.
func TestRealOpenCodeKeepsWhatIsTyped(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	terminal, keys, v := oc.opened("work", "")
	keys("SAY my own")
	oc.shows(terminal, "SAY my own", true)
	if code := v.do("send", line{"text": "SAY from lem"}); code != "invalid" {
		t.Fatalf("over a message begun in the terminal: %q", code)
	}
	keys(" words\r")
	v.session(false)
	if !v.told(`"text":"my own words"`) {
		v.until("the answer", func(line) bool { return v.told(`"text":"my own words"`) })
	}
	if v.told("from lem") {
		t.Fatalf("sent as well: %v", v.lines)
	}
}

// A queued message waits for the turn's end and has no outcome until then; and after a stop what
// waits goes on, with a message sent into the turn or without.
func TestRealOpenCodeStopLetsTheQueueGoOn(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	_, _, v := oc.opened("work", "")
	v.done("send", line{"text": "SLOW"})
	v.session(false)
	if !v.told("Slowly") {
		v.until("a turn under way", func(line) bool { return v.told("Slowly") })
	}
	first := v.ask("queue", line{"text": "SAY the first"})
	v.until("it waits", func(l line) bool {
		return strings.Contains(fmt.Sprint(l["queue"]), "map[id:"+first+" text:SAY the first]")
	})
	second := v.ask("queue", line{"text": "SAY the second"})
	v.until("both wait", func(l line) bool { return strings.Contains(fmt.Sprint(l["queue"]), second) })
	if v.told(`"re":"` + first) {
		t.Fatal("a message that waits has an outcome")
	}
	v.done("interrupt", nil)
	for text, id := range map[string]string{"SAY the first": first, "SAY the second": second} {
		if !v.told(`"re":"` + id) {
			v.wait(line{"kind": "outcome", "re": id, "ok": true})
		}
		if !v.told(`"source":"lem","text":"` + text) {
			t.Fatalf("%s did not go on: %v", text, v.lines)
		}
	}
	if !v.told(`"text":"the second"`) {
		v.wait(line{"kind": "message", "role": "assistant", "text": "the second", "done": true})
	}
	v.idle()

	from := len(v.lines)
	v.done("send", line{"text": "SLOW"})
	v.until("another turn under way", func(l line) bool { return l["kind"] == "delta" && l["text"] == "Slowly" })
	third := v.ask("queue", line{"text": "SAY the third"})
	v.until("it waits", func(l line) bool { return strings.Contains(fmt.Sprint(l["queue"]), third) })
	v.done("send", line{"text": "SAY into the turn"})
	v.done("interrupt", nil)
	v.lines = v.lines[from:]
	v.until("both answers", func(line) bool {
		return v.told(`"text":"into the turn"`) && v.told(`"text":"the third"`)
	})
	v.idle()
	if code := v.do("interrupt", nil); code != "gone" {
		t.Fatalf("a stop with nothing to stop: %q", code)
	}
}

// Two terminals and the one server that tells each of everything. Planted: in the other terminal a
// request, a subagent's request, a question and a name, and answers from this page with their ids.
func TestRealOpenCodeKeepsTerminalsApart(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	a, _, va := oc.opened("a", "")
	va.done("send", line{"text": "SAY in a"})
	idA := va.session(false)
	b, _, vb := oc.opened("b", "")
	vb.done("send", line{"text": "SHELL echo SECRET-b > b1.txt"})
	idB := vb.session(false)
	if idA == idB {
		t.Fatalf("one session in both: %s", idA)
	}
	h.titled(a, "Title: SAY in a")
	h.titled(b, "Title: SHELL echo SECRET-b > b1.txt")
	seen := map[any]bool{}
	open := func(v *view, kind string) line {
		t.Helper()
		fresh := func(l line) bool { return l["kind"] == kind && l["state"] == "open" && !seen[l["id"]] }
		i := slices.IndexFunc(v.lines, fresh)
		if i < 0 {
			v.until("a new "+kind, fresh)
			i = len(v.lines) - 1
		}
		seen[v.lines[i]["id"]] = true
		return v.lines[i]
	}

	tryFromA := func(card line, answer line) {
		t.Helper()
		if code := va.do("decide", answer); code != "gone" {
			t.Fatalf("b's %v answered from a: %q", card["id"], code)
		}
	}
	card := open(vb, "approval")
	tryFromA(card, line{"approval": card["id"], "allow": true})
	oc.shows(b, "Permission required", true)
	vb.allow(card)
	vb.idle()

	vb.done("send", line{"text": "SUBAGENT SHELL echo SECRET-sub > b2.txt"})
	card = open(vb, "approval")
	tryFromA(card, line{"approval": card["id"], "allow": true})
	oc.shows(b, "Permission required", true)
	if oc.file("b2.txt") != "" {
		t.Fatal("b's subagent ran by a's word")
	}
	vb.allow(card)
	vb.until("b's subagent is done", func(l line) bool { return l["kind"] == "result" && l["id"] == card["tool"] && l["state"] == "done" })

	vb.done("send", line{"text": "QUESTION"})
	card = open(vb, "question")
	answers := line{"Which colour?": []string{"Red"}, "Which sizes?": []string{"Small"}}
	tryFromA(card, line{"question": card["id"], "answers": answers})
	vb.done("decide", line{"question": card["id"], "answers": answers})

	// A subagent of a's own asks: its card is a's, under the call that started it, and b has none.
	from := len(vb.lines)
	va.done("send", line{"text": "SUBAGENT SHELL echo SECRET-a > a1.txt"})
	card = open(va, "approval")
	if in := card["input"].(map[string]any); in["command"] != "echo SECRET-a > a1.txt" {
		t.Fatalf("the subagent's card: %v", card)
	}
	call := va.lines[len(va.lines)-1]
	for _, l := range va.lines {
		if l["kind"] == "tool" && l["id"] == card["tool"] {
			call = l
		}
	}
	parent, _ := call["agent"].(string)
	if !has(line{"kind": "tool", "name": "Agent"})(lineOf(va, parent)) {
		t.Fatalf("the subagent's call is under %q: %v", parent, call)
	}
	va.allow(card)
	va.until("a's subagent is done", func(l line) bool { return l["kind"] == "result" && l["id"] == card["tool"] && l["state"] == "done" })
	if oc.file("a1.txt") != "SECRET-a\n" || oc.file("b1.txt") != "SECRET-b\n" || oc.file("b2.txt") != "SECRET-sub\n" {
		t.Fatalf("what ran: %q, %q, %q", oc.file("a1.txt"), oc.file("b1.txt"), oc.file("b2.txt"))
	}

	// Each says one more thing, after which nothing of the other's is still on its way.
	va.done("send", line{"text": "SAY the end of a"})
	va.wait(line{"kind": "message", "text": "the end of a", "done": true})
	vb.done("send", line{"text": "SAY the end of b"})
	vb.wait(line{"kind": "message", "text": "the end of b", "done": true})
	for _, s := range []string{"SECRET-b", "SECRET-sub", idB, "Which colour?", "the end of b"} {
		if va.told(s) {
			t.Fatalf("a was told of b's %q", s)
		}
	}
	vb.lines = vb.lines[from:]
	for _, s := range []string{"SECRET-a", idA, "the end of a"} {
		if vb.told(s) {
			t.Fatalf("b was told of a's %q", s)
		}
	}
	h.titled(a, "Title: SAY in a")
}

func lineOf(v *view, id string) line {
	for _, l := range v.lines {
		if l["id"] == id {
			return l
		}
	}
	return nil
}

// With --auto the terminal answers each request itself: no card flashes by.
func TestRealOpenCodeAutoShowsNoCard(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	_, _, v := oc.opened("work", "--auto")
	v.done("send", line{"text": "SHELL echo auto > auto.txt"})
	v.session(false)
	if !v.told("After it:") {
		v.until("the turn's end", func(line) bool { return v.told("After it:") })
	}
	if oc.file("auto.txt") != "auto\n" || v.told(`"kind":"approval"`) || v.told(`"status":"waiting"`) {
		t.Fatalf("%q, %v", oc.file("auto.txt"), v.lines)
	}
}

// What is compacted leaves its summary, and a page that comes later has all of the conversation.
func TestRealOpenCodeCompactsAndIsToldAgain(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	terminal, keys, v := oc.opened("work", "")
	v.done("send", line{"text": "SAY before it"})
	v.session(false)
	oc.shows(terminal, "before it", true)
	keys("/compact")
	oc.shows(terminal, "/compact", true)
	keys("\r")
	v.wait(line{"kind": "message", "role": "summary", "done": true})
	oc.removePlugin()
	v.until("the plugin is gone", func(l line) bool { return l["kind"] == "start" && l["session"] == nil })
	for end := time.Now().Add(20 * time.Second); oc.helpers() != 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("a helper is left: %+v", oc.processes())
		}
	}
	oc.addPlugin()
	from := len(v.lines)
	v.session(false)
	v.lines = v.lines[from:]
	if !v.told("SAY before it") || !v.told(`"text":"before it"`) || !v.told(`"role":"summary"`) || oc.helpers() != 1 {
		t.Fatalf("told again: %v, %d helpers", v.lines, oc.helpers())
	}
}

// New session's Resume types opencode -c: the folder's last conversation, or a new one where there is none.
func TestRealOpenCodeGoesOnWithTheLast(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	oc := newOpenCode(h)
	_, _, v := oc.opened("first", "-c")
	v.done("send", line{"text": "SAY before it"})
	id := v.session(false)
	terminal := h.realTerminalNamed("resumed")
	oc.start(terminal, "-c")
	again := h.view(terminal)
	if got := again.session(false); got != id || !again.told("SAY before it") {
		t.Fatalf("went on with %s, not %s: %v", got, id, again.lines)
	}
}

func (oc *openCode) removePlugin() {
	oc.h.t.Helper()
	oc.lem("plugin", "remove", "opencode", "--yes")
	if _, err := os.Lstat(filepath.Dir(oc.plugin)); !errors.Is(err, os.ErrNotExist) {
		oc.h.t.Fatalf("the folder made for the link: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(oc.home, ".config/opencode/opencode.json")); err != nil || string(b) != oc.config {
		oc.h.t.Fatalf("OpenCode's settings: %v\n%s", err, b)
	}
}
