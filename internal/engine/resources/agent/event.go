// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package agent is the engine's end of a coding agent's session that runs in one of its
// terminals: what the agent's plugin says of the session comes in over a socket private to the
// user, is checked, kept in memory and handed to the pages that may read it. None of it is
// written to a file, a log line or the control plane.
package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// What is taken of one session. A text past its limit is cut and says so; a line past its own
// ends the link it came on.
const (
	// MaxLine is the longest line either way on the socket, and of one event to a page.
	MaxLine = wire.MaxAgentLine

	maxText    = wire.MaxAgentText
	maxResult  = wire.MaxAgentResult
	maxInput   = wire.MaxAgentInput
	maxPatch   = wire.MaxAgentInput
	maxID      = 128
	maxName    = wire.MaxAgentName
	maxField   = 4096
	maxSession = wire.MaxAgentSession
	maxItems   = wire.MaxAgentItems
	maxAbout   = wire.MaxAgentAbout
	// The most commands, and models or modes, a session says it has.
	maxCommands = wire.MaxAgentCommands
	maxChoices  = wire.MaxAgentChoices
	// Of one card: its questions, the choices of each, the answers to one.
	maxQuestions = 16
	maxOptions   = 32
	// How deep a call's arguments may be nested and still be shown, and so be allowed.
	maxDepth = wire.MaxAgentDepth
	// What an item costs beside its texts.
	itemCost = 512
)

// Event is one event as a page is sent it, and, less its number, as the plugin sends it.
type Event struct {
	Kind string `json:"kind"`
	Seq  uint64 `json:"seq,omitempty"`
	ID   string `json:"id,omitempty"`
	At   int64  `json:"at,omitempty"`

	// message, delta, result
	Role string  `json:"role,omitempty"`
	Text *string `json:"text,omitempty"`
	Done *bool   `json:"done,omitempty"`
	// Whose words a user's message is.
	Source string `json:"source,omitempty"`

	// tool, result
	Name  string          `json:"name,omitempty"`
	Input json.RawMessage `json:"input,omitempty"`
	State string          `json:"state,omitempty"`
	Patch Patch           `json:"patch,omitempty"`

	// The tool whose subagent an item is of; the subagent itself where the tool is not known.
	Agent string `json:"agent,omitempty"`
	Cut   bool   `json:"cut,omitempty"`

	// state
	Status     string `json:"status,omitempty"`
	WaitingFor string `json:"waiting_for,omitempty"`
	Model      string `json:"model,omitempty"`
	// The permission mode, by Claude's own name for it.
	Mode    string   `json:"mode,omitempty"`
	Context *Context `json:"context,omitempty"`
	// The messages that wait for the turn's end, by the actions that brought them.
	Queue []Queued `json:"queue,omitempty"`

	// commands, choices: each list whole, an empty one too, so a pointer.
	Commands *[]Command `json:"commands,omitempty"`
	Models   *[]Choice  `json:"models,omitempty"`
	Modes    *[]Choice  `json:"modes,omitempty"`

	// question, approval: what the agent waits for a person to answer, about the call of tool
	// Tool, and who answered it.
	Tool      string              `json:"tool,omitempty"`
	Questions []Question          `json:"questions,omitempty"`
	Answers   map[string][]string `json:"answers,omitempty"`
	Reason    *string             `json:"reason,omitempty"`
	Plan      *string             `json:"plan,omitempty"`
	Choices   []string            `json:"choices,omitempty"`
	By        string              `json:"by,omitempty"`
}

// Context is how much of its context window the session's last request used, in tokens.
// Both are there, or it is none.
type Context struct {
	Used *int64 `json:"used"`
	Max  *int64 `json:"max"`
}

// Command is a slash command the session has, without its slash. Its description may be empty,
// and is there all the same.
type Command struct {
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

// Choice is a model or a permission mode the session takes: name is what setting it takes,
// label what Claude shows for it.
type Choice struct {
	Name  string `json:"name"`
	Label string `json:"label"`
}

// Question is one of the questions an agent asks, with the choices it offers.
type Question struct {
	Question string `json:"question"`
	Header   string `json:"header"`
	Multi    bool   `json:"multi"`
	// Its options alone answer it, not the person's own words.
	Only    bool     `json:"only,omitempty"`
	Options []Option `json:"options"`
}

type Option struct {
	Label       string `json:"label"`
	Description string `json:"description"`
}

type Queued struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// Patch is what a tool changed in a file. Any tool may answer with something that goes by this
// name, so one that is none is read as empty, and costs the event its patch and nothing more.
type Patch []Hunk

func (p *Patch) UnmarshalJSON(b []byte) error {
	var hs []Hunk
	*p = Patch{}
	if decode(b, &hs) != nil {
		return nil
	}
	for _, h := range hs {
		if h.Lines == nil {
			return nil
		}
	}
	*p = append(*p, hs...)
	return nil
}

// Hunk is one piece of a change to a file, as a unified diff has it.
type Hunk struct {
	OldStart int      `json:"oldStart"`
	OldLines int      `json:"oldLines"`
	NewStart int      `json:"newStart"`
	NewLines int      `json:"newLines"`
	Lines    []string `json:"lines"`
}

// Session says which agent it is and where it runs.
type Session struct {
	Agent   string `json:"agent"`
	Version string `json:"version"`
	ID      string `json:"id"`
	Cwd     string `json:"cwd"`
}

// pageSession is a session as a page is told of it. Its key (Live.Key) goes to the owner's page alone.
type pageSession struct {
	Session
	Key string `json:"key,omitempty"`
}

// start opens a stream, and comes again whenever the session changes. Session is null when no
// agent runs. Can names the actions the session takes.
type start struct {
	Kind    string       `json:"kind"`
	Epoch   string       `json:"epoch"`
	Resumed bool         `json:"resumed"`
	Cut     bool         `json:"cut"`
	Can     []string     `json:"can"`
	Session *pageSession `json:"session"`
}

// ClaudeCode is the Agent of a session of Claude Code's.
const ClaudeCode = "claude-code"

var errEvent = errors.New("malformed event")

func validID(s string) bool {
	if s == "" || len(s) > maxID {
		return false
	}
	for _, c := range []byte(s) {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.' || c == ':') {
			return false
		}
	}
	return true
}

func oneOf(s string, of ...string) bool {
	for _, o := range of {
		if s == o {
			return true
		}
	}
	return false
}

// decode reads exactly one JSON value into v and refuses a member v does not have. A tool's
// input is kept and sent on as it came, so what came has to be text.
func decode(b []byte, v any) error {
	if !utf8.Valid(b) {
		return errEvent
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil {
		return errEvent
	}
	if _, err := d.Token(); err != io.EOF {
		return errEvent
	}
	return nil
}

// encode is v on a line of its own.
func encode(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(v) // every type here encodes
	return b.Bytes()
}

func cutText(s string, n int) (string, bool) {
	if len(s) <= n {
		return s, false
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	// Without a copy what was cut off would stay in memory with the rest.
	return strings.Clone(s[:n]), true
}

// cut holds the text to n bytes.
func (e *Event) cut(n int) {
	if t, cut := cutText(*e.Text, n); cut {
		e.Text, e.Cut = &t, true
	}
}

// check refuses an event that is not of a kind the plugin sends, or lacks or exceeds what that
// kind has, and cuts its texts.
func (e *Event) check() error {
	ok := false
	// What is left once the kind's own members are taken out must be nothing.
	rest := *e
	rest.Kind = ""
	switch e.Kind {
	case "message":
		rest.ID, rest.At, rest.Role, rest.Text, rest.Done, rest.Source, rest.Agent, rest.Cut = "", 0, "", nil, nil, "", "", false
		ok = validID(e.ID) && oneOf(e.Role, "user", "assistant", "thinking", "summary") && e.Text != nil && e.Done != nil &&
			(e.Source == "" || e.Role == "user" && oneOf(e.Source, "terminal", "lem", "other"))
		if ok {
			e.cut(maxText)
		}
	case "delta":
		rest.ID, rest.Text = "", nil
		ok = validID(e.ID) && e.Text != nil && len(*e.Text) <= maxText
	case "tool":
		rest.ID, rest.At, rest.Name, rest.Input, rest.State, rest.Agent, rest.Cut = "", 0, "", nil, "", "", false
		ok = validID(e.ID) && e.Name != "" && len(e.Name) <= maxName &&
			oneOf(e.State, "writing", "running", "done", "failed", "refused", "stopped")
		if len(e.Input) > maxInput {
			e.Input, e.Cut = nil, true
		}
	case "result":
		rest.ID, rest.State, rest.Text, rest.Patch, rest.Cut = "", "", nil, nil, false
		ok = validID(e.ID) && e.Text != nil && oneOf(e.State, "done", "failed", "refused", "stopped")
		if ok {
			e.cut(maxResult)
		}
		if e.Patch != nil && len(e.Patch) == 0 || patchSize(e.Patch) > maxPatch {
			e.Patch, e.Cut = nil, true
		}
	case "question":
		rest.ID, rest.At, rest.Tool, rest.State, rest.Questions, rest.Answers, rest.By = "", 0, "", "", nil, nil, ""
		ok = validID(e.ID) && validID(e.Tool) && oneOf(e.State, "open", "answered", "gone") && e.questionsOK() &&
			(e.Answers == nil || e.State == "answered" && e.answersOK(e.Answers)) && oneOf(e.By, "", "terminal", "lem")
	case "approval":
		rest.ID, rest.At, rest.Tool, rest.Name, rest.Input, rest.Reason, rest.State, rest.Plan, rest.Choices, rest.By, rest.Cut =
			"", 0, "", "", nil, nil, "", nil, nil, "", false
		ok = validID(e.ID) && validID(e.Tool) && e.Name != "" && len(e.Name) <= maxName && e.Reason != nil &&
			(e.Input != nil || e.Cut) && oneOf(e.State, "open", "allowed", "denied", "gone") && oneOf(e.By, "", "terminal", "lem") &&
			choicesOK(e.Choices)
		if ok {
			e.whole()
		}
	case "state":
		rest.Status, rest.WaitingFor, rest.Model, rest.Mode, rest.Context, rest.Queue = "", "", "", "", nil, nil
		ok = oneOf(e.Status, "idle", "busy", "waiting") && len(e.Model) <= maxName && len(e.Mode) <= maxName &&
			(e.WaitingFor == "" || e.Status == "waiting" && oneOf(e.WaitingFor, "permission", "input", "dialog")) && len(e.Queue) <= maxQueued &&
			(e.Context == nil || e.Context.valid())
		for _, q := range e.Queue {
			ok = ok && validID(q.ID) && len(q.Text) <= maxField
		}
	case "commands":
		rest.Commands = nil
		ok = e.Commands != nil && len(*e.Commands) <= maxCommands
		for _, c := range ptrList(e.Commands) {
			ok = ok && c.Name != "" && len(c.Name) <= maxName && c.Description != nil && len(*c.Description) <= maxAbout
		}
	case "choices":
		rest.Models, rest.Modes = nil, nil
		ok = e.Models != nil && e.Modes != nil && len(*e.Models) <= maxChoices && len(*e.Modes) <= maxChoices
		for _, l := range [][]Choice{ptrList(e.Models), ptrList(e.Modes)} {
			for _, c := range l {
				ok = ok && c.Name != "" && len(c.Name) <= maxName && c.Label != "" && len(c.Label) <= maxName
			}
		}
	}
	if !ok || e.At < 0 || e.Agent != "" && !validID(e.Agent) || !rest.empty() {
		return errEvent
	}
	// A list is sent on whole and never cut, and the encoder writes some characters longer than
	// they came (U+2028 as six bytes): one that would go to a page past a line is refused here.
	if (e.Kind == "commands" || e.Kind == "choices") && len(encode(e))+seqRoom > MaxLine {
		return errEvent
	}
	return nil
}

func (e *Event) empty() bool {
	return e.Kind == "" && e.Seq == 0 && e.ID == "" && e.At == 0 && e.Role == "" && e.Text == nil && e.Done == nil &&
		e.Source == "" && e.Name == "" && e.Input == nil && e.State == "" && e.Patch == nil && e.Agent == "" && !e.Cut &&
		e.Status == "" && e.WaitingFor == "" && e.Model == "" && e.Mode == "" && e.Context == nil && e.Queue == nil &&
		e.Commands == nil && e.Models == nil && e.Modes == nil &&
		e.Tool == "" && e.Questions == nil && e.Answers == nil && e.Reason == nil && e.Plan == nil && e.Choices == nil && e.By == ""
}

// What the number the engine gives an event adds to its line, at most.
const seqRoom = len(`,"seq":18446744073709551615`)

// The largest count of tokens taken as one: beyond any context window there is, and exact in a
// page's numbers.
const maxTokens = 1 << 53

func (c *Context) valid() bool {
	return c.Used != nil && c.Max != nil && *c.Used >= 0 && *c.Used <= maxTokens && *c.Max > 0 && *c.Max <= maxTokens
}

func ptrList[T any](p *[]T) []T {
	if p == nil {
		return nil
	}
	return *p
}

// whole makes an approval one that can be allowed only as it is shown: all of the call and of its
// plan, or neither.
func (e *Event) whole() {
	if t, cut := cutText(*e.Reason, maxField); cut {
		e.Reason = &t
	}
	if len(e.Input) > maxInput || depth(e.Input) > maxDepth {
		e.Input, e.Cut = nil, true
	}
	if e.Plan != nil && len(*e.Plan) > maxText {
		e.Plan, e.Cut = nil, true
	}
	if e.Cut {
		e.Choices = []string{"deny"}
	}
}

func choicesOK(cs []string) bool {
	if len(cs) == 0 || len(cs) > 2 || len(cs) == 2 && cs[0] == cs[1] {
		return false
	}
	for _, c := range cs {
		if !oneOf(c, "allow", "deny") {
			return false
		}
	}
	return true
}

// depth is how deeply JSON b nests its arrays and objects.
func depth(b []byte) int {
	most, d, quoted, escaped := 0, 0, false, false
	for _, c := range b {
		switch {
		case escaped:
			escaped = false
		case quoted:
			escaped = c == '\\'
			quoted = c != '"'
		case c == '"':
			quoted = true
		case c == '{' || c == '[':
			if d++; d > most {
				most = d
			}
		case c == '}' || c == ']':
			d--
		}
	}
	return most
}

func (e *Event) questionsOK() bool {
	if len(e.Questions) == 0 || len(e.Questions) > maxQuestions {
		return false
	}
	asked := map[string]bool{}
	for _, q := range e.Questions {
		// Answers are keyed by the question's words.
		if q.Question == "" || asked[q.Question] || len(q.Question) > maxField || len(q.Header) > maxField ||
			len(q.Options) == 0 || len(q.Options) > maxOptions {
			return false
		}
		asked[q.Question] = true
		for _, o := range q.Options {
			if o.Label == "" || len(o.Label) > maxField || len(o.Description) > maxField {
				return false
			}
		}
		if q.Only && !q.answerable() {
			return false
		}
	}
	return true
}

// answerable says whether each option can be the answer, and no other's: a page's answer has no
// character that typed leaves out, and is not blank.
func (q *Question) answerable() bool {
	seen := map[string]bool{}
	for _, o := range q.Options {
		if typed(o.Label) != o.Label || strings.TrimSpace(o.Label) == "" || seen[o.Label] {
			return false
		}
		seen[o.Label] = true
	}
	return true
}

// answersOK says whether answers answer each of e's questions, and only those: one choice, or the
// person's own words, for a question of one; as many as it has for one of many. Where only its options
// answer a question, each answer is the label of one of its own, byte for byte.
func (e *Event) answersOK(answers map[string][]string) bool {
	if len(answers) != len(e.Questions) {
		return false
	}
	for _, q := range e.Questions {
		a := answers[q.Question]
		if len(a) == 0 || !q.Multi && len(a) > 1 || len(a) > len(q.Options)+1 {
			return false
		}
		for _, s := range a {
			if strings.TrimSpace(s) == "" || len(s) > maxField {
				return false
			}
		}
		if q.Only && !q.offers(a) {
			return false
		}
	}
	return true
}

// offers says whether each of answers is the label of an option of its own.
func (q *Question) offers(answers []string) bool {
	left := map[string]bool{}
	for _, o := range q.Options {
		left[o.Label] = true
	}
	for _, s := range answers {
		if !left[s] {
			return false
		}
		left[s] = false
	}
	return true
}

func patchSize(p Patch) int {
	n := 0
	for _, h := range p {
		n += 64
		for _, l := range h.Lines {
			n += len(l) + 16 // the string itself
		}
	}
	return n
}

func (s *Session) check() error {
	if s == nil || !validID(s.Agent) || !validID(s.ID) || len(s.Version) > maxName || s.Cwd == "" || len(s.Cwd) > maxField {
		return errEvent
	}
	return nil
}
