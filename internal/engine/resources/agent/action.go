// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// Actions of one page that have no outcome yet. A message that waits for a long turn's end
	// is one for as long.
	maxWaits = wire.MaxAgentWaits
	// Actions on their way to one link: a plugin that takes none of them is not given more.
	maxOut = 16
	// The actions a link remembers, so that none is taken twice.
	maxSeen   = 4096
	maxQueued = wire.MaxAgentWaits
	maxArgs   = wire.MaxAgentArgs
	// How long after a terminal's pages start again on another pane's session a decision is
	// refused: about the time from seeing a card to pressing it, so that a press aimed at the
	// pane shown before does not answer what now sits under the finger.
	settle = 500 * time.Millisecond
)

// ErrAction is an action that is none: it has no name of its own to be answered by, or one that
// was given before.
var ErrAction = errors.New("agent: not an action")

// The codes of an outcome that say the action was not done. Only the last leaves it open.
var refusals = []string{"invalid", "unsupported", "gone", "busy", "stopped", "failed", "unknown"}

var actions = []string{"send", "queue", "interrupt", "decide", "set", "command", "push", "unpush"}

// The actions that are the machine's to take and no session's: a browser of the owner's to
// tell, with the browser closed, that an agent waits (push), and to tell no more (unpush).
var machines = []string{"push", "unpush"}

// Pusher keeps the browsers the machine tells. Subscribe answers "" or an outcome's code.
type Pusher interface {
	Subscribe(endpoint string, p256dh, auth, key []byte) string
	Unsubscribe(endpoint string)
}

// OnPush sets who keeps the owner's browsers. Without it the two actions are unsupported. Call
// it before the hub serves.
func (h *Hub) OnPush(p Pusher) { h.pusher = p }

// The actions only the terminal's owner may take: what the agent may do without asking, and what
// it runs, is theirs to change. Anyone else's is refused before the session is looked at.
var ownersOnly = []string{"decide", "set", "command", "push", "unpush"}

// The permission modes a page may set, by the agent. OpenCode's two are its agents build and plan, as
// its terminal offers them: the person's settings or the repository's may give either other rules, and
// those come after the person's general ones. Claude Code has none here: its plugin interface
// reaches the running session's mode only by its /plan command, and while planning a shell command
// can be approved by auto mode's classifier instead of the person.
var settableModes = map[string][]string{"opencode": {"Build", "Plan"}}

// Commands that change what Claude may do without asking, refused for the same reason as the modes
// themselves: /plan turns on plan mode, and /sandbox's auto-allow, set with no dialog by
// "/sandbox auto", lets shell commands run unasked. The plugin refuses the same list (askingCommands
// in its register.js); a test holds the two equal.
var askingCommands = []string{"plan", "sandbox"}

// changesAsking says whether a command is one of those, however the session writes its name: with
// its slash or without, in any case, whatever its arguments.
func changesAsking(name string) bool {
	return oneOf(strings.ToLower(strings.TrimPrefix(name, "/")), askingCommands...)
}

// What a session may say it takes beside its actions: "attach", files named in a message.
var takes = []string{"send", "queue", "interrupt", "decide", "set", "command", "attach"}

// action is what a page wants done, as the plugin is told it.
type action struct {
	Do   string `json:"do"`
	ID   string `json:"id"`
	Text string `json:"text,omitempty"`
	// Files already on the machine that go with the message, each by its absolute path.
	Files []string `json:"files,omitempty"`

	// decide: an approval allowed or not, with words for the agent when it is not; or a question's
	// answers, by the question's words.
	Approval string              `json:"approval,omitempty"`
	Allow    *bool               `json:"allow,omitempty"`
	Comment  string              `json:"comment,omitempty"`
	Question string              `json:"question,omitempty"`
	Answers  map[string][]string `json:"answers,omitempty"`

	// set: one of a model or a permission mode, by the session's own name for it.
	Model string `json:"model,omitempty"`
	Mode  string `json:"mode,omitempty"`

	// command: one of the session's slash commands, without its slash, and what follows its name.
	Name string `json:"name,omitempty"`
	Args string `json:"args,omitempty"`

	// push, unpush: the browser's subscription, as the browser has it.
	Endpoint string `json:"endpoint,omitempty"`
	P256DH   string `json:"p256dh,omitempty"`
	Auth     string `json:"auth,omitempty"`
	Key      string `json:"key,omitempty"`

	// The session the page showed as it was asked for.
	epoch string
}

type outcome struct {
	Kind string `json:"kind"`
	Re   string `json:"re"`
	OK   bool   `json:"ok"`
	Code string `json:"code,omitempty"`
}

// parseAction reads a page's line. An action with a name and a fault is returned with the code
// it is answered by.
func parseAction(line []byte) (a action, code string, err error) {
	m, err := protocol.ParseStrictObject(line)
	if err != nil {
		return a, "", ErrAction
	}
	text := func(name string) (s string, ok bool) {
		raw := m[name]
		return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
	}
	a.ID, _ = text("id")
	if !validID(a.ID) || len(a.ID) > 64 {
		return a, "", ErrAction
	}
	do, ok := text("do")
	if !ok {
		return a, "invalid", nil
	}
	if !oneOf(do, actions...) {
		return a, "unsupported", nil
	}
	a.Do = do
	want := 3
	switch do {
	case "push", "unpush":
		// Of no session: no epoch.
		want = 3
		if a.Endpoint, ok = text("endpoint"); !ok || len(a.Endpoint) > 512 {
			return a, "invalid", nil
		}
		if do == "push" {
			want = 6
			var ok1, ok2, ok3 bool
			a.P256DH, ok1 = text("p256dh")
			a.Auth, ok2 = text("auth")
			a.Key, ok3 = text("key")
			if !ok1 || !ok2 || !ok3 || len(a.P256DH) != 87 || len(a.Auth) != 22 || len(a.Key) != 43 {
				return a, "invalid", nil
			}
		}
		if len(m) != want {
			return a, "invalid", nil
		}
		return a, "", nil
	case "interrupt":
	case "decide":
		if want, ok = decision(m, &a); !ok {
			return a, "invalid", nil
		}
	case "set":
		want = 4
		model, isModel := m["model"]
		mode, isMode := m["mode"]
		switch {
		case isModel && !isMode:
			a.Model, ok = name(model)
		case isMode && !isModel:
			a.Mode, ok = name(mode)
		default:
			ok = false
		}
		if !ok {
			return a, "invalid", nil
		}
	case "command":
		want = 4
		if a.Name, ok = name(m["name"]); !ok {
			return a, "invalid", nil
		}
		if _, there := m["args"]; there {
			want = 5
			words, ok := text("args")
			// Sent as data and never typed: no character of it can end the command or begin another.
			if a.Args = typed(words); !ok || len(a.Args) > maxArgs {
				return a, "invalid", nil
			}
		}
	default:
		want = 4
		if raw, there := m["files"]; there {
			want = 5
			if a.Files, ok = paths(raw); !ok {
				return a, "invalid", nil
			}
		}
		words, ok := text("text")
		// Files alone are a message.
		if a.Text = typed(words); !ok || strings.TrimSpace(a.Text) == "" && len(a.Files) == 0 {
			return a, "invalid", nil
		}
	}
	if a.epoch, ok = text("epoch"); !ok || len(m) != want {
		return a, "invalid", nil
	}
	return a, "", nil
}

// name reads a name of the session's own, a model's, a mode's or a command's, as it must be to be
// one: a string the session could have sent, and so nothing that is not one byte for byte.
func name(raw json.RawMessage) (string, bool) {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, s != "" && len(s) <= maxName && utf8.ValidString(s) && typed(s) == s && !strings.ContainsAny(s, "\n\t")
}

// paths reads the files of a message: 1 to MaxAgentFiles absolute paths, each as clean as
// filepath makes it and written only with what can be typed, so that a path names one file and
// shows as the one it names.
func paths(raw json.RawMessage) ([]string, bool) {
	var list []string
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &list) != nil || len(list) == 0 || len(list) > wire.MaxAgentFiles {
		return nil, false
	}
	for _, p := range list {
		if len(p) > wire.MaxAgentPath || !filepath.IsAbs(p) || filepath.Clean(p) != p || typed(p) != p ||
			strings.ContainsAny(p, "\n\t") || strings.ContainsRune(p, utf8.RuneError) || !utf8.ValidString(p) {
			return nil, false
		}
	}
	return list, true
}

// decision reads what a decide says, and how many members it has with that.
func decision(m map[string]json.RawMessage, a *action) (want int, ok bool) {
	str := func(raw json.RawMessage) (s string, ok bool) {
		return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
	}
	if raw, there := m["approval"]; there {
		a.Approval, ok = str(raw)
		allow := string(m["allow"])
		if !ok || !validID(a.Approval) || allow != "true" && allow != "false" {
			return 0, false
		}
		yes := allow == "true"
		a.Allow = &yes
		raw, there := m["comment"]
		if !there {
			return 5, true
		}
		words, ok := str(raw)
		if a.Comment = typed(words); !ok || strings.TrimSpace(a.Comment) == "" || len(a.Comment) > maxText {
			return 0, false
		}
		return 6, true
	}
	a.Question, ok = str(m["question"])
	var answers map[string][]string
	if !ok || !validID(a.Question) || json.Unmarshal(m["answers"], &answers) != nil || len(answers) == 0 || len(answers) > maxQuestions {
		return 0, false
	}
	a.Answers = map[string][]string{}
	for q, said := range answers {
		if len(said) == 0 || len(said) > maxOptions+1 {
			return 0, false
		}
		for _, s := range said {
			a.Answers[q] = append(a.Answers[q], typed(s))
		}
	}
	return 5, true
}

// typed is a message as a keyboard could have written it. Anything else that controls a terminal
// is left out: pasted with the rest, it shows nowhere, and Claude Code draws the message in one.
func typed(s string) string {
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, s)
}

// link is the way down to one plugin. All but out under the hub's lock.
type link struct {
	// The agent's own process, and its session's key.
	agent peer.Process
	key   string
	out   chan []byte
	seen  map[string]struct{}
	// In order, to forget the oldest.
	ids []string
}

func newLink() *link { return &link{out: make(chan []byte, maxOut), seen: map[string]struct{}{}} }

func (l *link) remember(id string) {
	l.seen[id] = struct{}{}
	if l.ids = append(l.ids, id); len(l.ids) > maxSeen {
		delete(l.seen, l.ids[0])
		l.ids = l.ids[1:]
	}
}

// Do hands one action of the page's on, with the rights the page was opened with.
func (sub *Sub) Do(line []byte) error { return sub.DoAs(line, sub.owner) }

// DoAs hands one action of the page's to the session it names, if that is still the one shown. It
// is written to that session's link once or not at all, and is answered by one outcome, unless
// the page is sent a new start first: whether it was done is then not known. owner is whether the
// one who asks now is the terminal's owner, who alone decides.
func (sub *Sub) DoAs(line []byte, owner bool) error {
	a, code, err := parseAction(line)
	if err != nil {
		return err
	}
	if code == "" && len(a.Files) > 0 {
		// Asked before the hub's lock: where a terminal works is the holder's to say.
		code = "unsupported"
		if sub.attach != nil {
			code = sub.attach(a.Files)
		}
	}
	h := sub.h
	if code == "" && oneOf(a.Do, machines...) {
		// Before the hub's lock: it writes a file. A guest is refused before anything is kept.
		code = h.pushed(a, owner)
		h.mu.Lock()
		defer h.mu.Unlock()
		if sub.err != nil {
			return sub.err
		}
		sub.answer(outcome{Re: a.ID, OK: code == "", Code: code})
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if sub.err != nil {
		return sub.err
	}
	t := h.terms[sub.term]
	s := sub.shows
	if s != nil {
		if _, seen := s.link.seen[a.ID]; seen {
			return ErrAction
		}
	}
	switch {
	case code != "":
	// Whatever the page shows: a guest is refused before anything of the session is looked at.
	case oneOf(a.Do, ownersOnly...) && !owner:
		code = "unsupported"
	case s == nil || s.epoch != a.epoch:
		code = "gone"
	case a.Do == "decide" && sub.key == "" && clock().Sub(t.moved) < settle:
		code = "gone"
	case !oneOf(a.Do, s.can...), len(a.Files) > 0 && !oneOf("attach", s.can...):
		code = "unsupported"
	case a.Do == "decide" && s.undecidable(a) != "":
		code = s.undecidable(a)
	case (a.Do == "set" || a.Do == "command") && !s.offers(a):
		code = "unsupported"
	case len(sub.waits) >= maxWaits:
		code = "busy"
	default:
		select {
		case s.link.out <- encode(message{T: "do", Conv: s.conv, Do: &a}):
			s.link.remember(a.ID)
			sub.waits[a.ID] = s.link
			return nil
		default:
			code = "busy"
		}
	}
	sub.answer(outcome{Re: a.ID, Code: code})
	return nil
}

// undecidable is why decision a cannot be passed on, "" when it can: it answers a card of this
// session's that is still open, with one of the choices that card offers. Anything else, an id
// of another kind of item included, is no card any more.
func (s *session) undecidable(a action) string {
	id := a.Approval + a.Question
	it := s.byID[id]
	kind := "approval"
	if a.Question != "" {
		kind = "question"
	}
	if it == nil || it.ev.Kind != kind || it.ev.State != "open" {
		return "gone"
	}
	if kind == "question" {
		if !it.ev.answersOK(a.Answers) {
			return "invalid"
		}
		return ""
	}
	// The agent takes words only with a refusal.
	if *a.Allow && (a.Comment != "" || !oneOf("allow", it.ev.Choices...)) || !*a.Allow && !oneOf("deny", it.ev.Choices...) {
		return "unsupported"
	}
	return ""
}

// offers says whether a set or a command names what the session itself last said it has, byte
// for byte: the page's choice is passed on only when the session offered it, never a name of the
// page's own. A mode must also be one the engine lets a page set.
func (s *session) offers(a action) bool {
	var names []string
	want := a.Model
	switch {
	case a.Do == "command":
		if changesAsking(a.Name) || s.commands == nil {
			return false
		}
		for _, c := range *s.commands.Commands {
			names = append(names, c.Name)
		}
		want = a.Name
	case s.choices == nil:
		return false
	case a.Mode != "":
		if !oneOf(a.Mode, settableModes[s.who.Agent]...) {
			return false
		}
		for _, c := range *s.choices.Modes {
			names = append(names, c.Name)
		}
		want = a.Mode
	default:
		for _, c := range *s.choices.Models {
			names = append(names, c.Name)
		}
	}
	return oneOf(want, names...)
}

func (sub *Sub) answer(o outcome) {
	o.Kind = "outcome"
	sub.put([]any{encode(o)}, true)
}

// outcome takes a plugin's word on an action. It counts for the page that asked this link, and
// for one that still waits.
func (h *Hub) outcome(term string, l *link, o outcome) {
	h.mu.Lock()
	defer h.mu.Unlock()
	// The page that asked may be another terminal's than term: the link names the action.
	for _, t := range h.terms {
		for sub := range t.subs {
			if sub.waits[o.Re] == l {
				delete(sub.waits, o.Re)
				sub.answer(o)
			}
		}
	}
}

// pushed keeps or forgets a browser of the owner's, and answers "" or the outcome's code.
func (h *Hub) pushed(a action, owner bool) string {
	if !owner || h.pusher == nil {
		return "unsupported"
	}
	if a.Do == "unpush" {
		h.pusher.Unsubscribe(a.Endpoint)
		return ""
	}
	p256dh, err1 := base64.RawURLEncoding.Strict().DecodeString(a.P256DH)
	secret, err2 := base64.RawURLEncoding.Strict().DecodeString(a.Auth)
	key, err3 := base64.RawURLEncoding.Strict().DecodeString(a.Key)
	if err1 != nil || err2 != nil || err3 != nil {
		return "invalid"
	}
	return h.pusher.Subscribe(a.Endpoint, p256dh, secret, key)
}
