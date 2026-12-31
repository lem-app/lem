// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"fmt"
	"io/fs"
	"regexp"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/agentplugin"
)

// A session of a plugin that takes a model and commands, with what it last said it has.
const (
	beginSteer   = `{"t":"begin","conv":7,"can":["send","queue","interrupt","decide","set","command"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`
	steerList    = `{"kind":"commands","commands":[{"name":"compact","description":"Compact"},{"name":"review:pr","description":""},{"name":"plan","description":"Plan"},{"name":"/plan","description":""},{"name":"Plan","description":""},{"name":"sandbox","description":"Sandbox"},{"name":"/sandbox","description":""},{"name":"Sandbox","description":""}]}`
	steerChoices = `{"kind":"choices","models":[{"name":"sonnet","label":"sonnet"},{"name":"opus[1m]","label":"opus[1m]"}],"modes":[{"name":"default","label":"default"},{"name":"acceptEdits","label":"acceptEdits"},{"name":"plan","label":"plan"},{"name":"bypassPermissions","label":"bypassPermissions"}]}`
)

func (r *rig) steering(lines ...string) (c *conn, p *page, epoch string) {
	r.t.Helper()
	if lines == nil {
		lines = []string{event(steerList), event(steerChoices)}
	}
	c = r.link(append(append([]string{beginSteer}, lines...), live)...)
	r.linked()
	p = r.page(termA, "", 0)
	return c, p, p.until("ready")[0]["epoch"].(string)
}

func steerAs(id, epoch, rest string) string {
	return fmt.Sprintf(`{"id":%q,"epoch":%q,%s}`, id, epoch, rest)
}

// The owner's choice reaches the plugin once, as the session named it, and a command's words go
// as data without what would control a terminal.
func TestSteerReachesThePlugin(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.steering()
	if can := fmt.Sprint(r.whole()[0]["can"]); can != "[send queue interrupt decide set command]" {
		t.Fatalf("can: %s", can)
	}
	p.do(steerAs("s1", epoch, `"do":"set","model":"opus[1m]"`))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"set","id":"s1","model":"opus[1m]"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	p.do(steerAs("s2", epoch, `"do":"command","name":"review:pr","args":"a \"b\" $(id) \u001b[2J; c\r\n/clear"`))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"command","id":"s2","name":"review:pr","args":"a \"b\" $(id) [2J; c\n/clear"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	p.do(steerAs("s3", epoch, `"do":"command","name":"compact"`))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"command","id":"s3","name":"compact"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	c.say(`{"t":"outcome","re":"s1","ok":true}`, `{"t":"outcome","re":"s2","ok":false,"code":"failed"}`, `{"t":"outcome","re":"s3","ok":true}`)
	p.answered("s1", true, "")
	p.answered("s2", false, "failed")
	p.answered("s3", true, "")
}

// Planted: a guest who may type, with a page that sends set and command whatever it is told.
// Nothing reaches the plugin, and the guest's page is not told that the session takes them. The
// owner's page asked as someone else by now is refused the same.
func TestGuestDoesNotSteer(t *testing.T) {
	r := newRig(t, nil)
	c, owner, epoch := r.steering()
	guest := &page{t, r.hub.Subscribe(termA, "", 0, false)}
	t.Cleanup(guest.sub.Close)
	if can := fmt.Sprint(guest.until("ready")[0]["can"]); can != "[send queue interrupt]" {
		t.Fatalf("a guest is told can %s", can)
	}
	for i, rest := range []string{
		`"do":"set","model":"sonnet"`,
		`"do":"command","name":"compact"`,
		`"do":"command","name":"review:pr","args":"x"`,
	} {
		id := fmt.Sprint("g", i)
		guest.do(steerAs(id, epoch, rest))
		guest.answered(id, false, "unsupported")
	}
	if err := owner.sub.DoAs([]byte(steerAs("o1", epoch, `"do":"set","model":"sonnet"`)), false); err != nil {
		t.Fatal(err)
	}
	owner.answered("o1", false, "unsupported")
	// Sent after all of those: the first thing the plugin hears.
	guest.do(sendAs("g9", epoch, "words"))
	if got := c.hears(); !strings.Contains(got, `"g9"`) {
		t.Fatalf("the plugin was told %s", got)
	}
}

// Planted: names the session did not offer, byte for byte, any permission mode (one that skips
// every check included, though the plugin listed it), the commands that let Claude do more without
// asking (/plan, /sandbox), and words past their bound. None reaches the plugin.
func TestSteerOnlyWhatTheSessionOffers(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.steering()
	for i, tc := range []struct{ rest, code string }{
		{`"do":"set","model":"haiku"`, "unsupported"},
		{`"do":"set","model":"Sonnet"`, "unsupported"},
		{`"do":"set","model":"opus"`, "unsupported"},
		{`"do":"set","mode":"bypassPermissions"`, "unsupported"},
		{`"do":"set","mode":"acceptEdits"`, "unsupported"},
		{`"do":"set","mode":"plan"`, "unsupported"},
		{`"do":"set","mode":"default"`, "unsupported"},
		{`"do":"command","name":"plan"`, "unsupported"},
		{`"do":"command","name":"plan","args":"x"`, "unsupported"},
		{`"do":"command","name":"/plan"`, "unsupported"},
		{`"do":"command","name":"Plan"`, "unsupported"},
		{`"do":"command","name":"sandbox"`, "unsupported"},
		{`"do":"command","name":"sandbox","args":"auto"`, "unsupported"},
		{`"do":"command","name":"/sandbox"`, "unsupported"},
		{`"do":"command","name":"Sandbox"`, "unsupported"},
		{`"do":"command","name":"/compact"`, "unsupported"},
		{`"do":"command","name":"login"`, "unsupported"},
		{`"do":"set","model":"sonnet "`, "unsupported"},
		{`"do":"set","model":"sonnet\n"`, "invalid"},
		{`"do":"set","model":"sonnet\u001b"`, "invalid"},
		{`"do":"set","model":""`, "invalid"},
		{`"do":"set","model":"` + strings.Repeat("s", maxName+1) + `"`, "invalid"},
		{`"do":"set","model":"sonnet","mode":"plan"`, "invalid"},
		{`"do":"set"`, "invalid"},
		{`"do":"set","model":7`, "invalid"},
		{`"do":"set","model":"sonnet","text":"x"`, "invalid"},
		{`"do":"command"`, "invalid"},
		{`"do":"command","name":"compact","args":7`, "invalid"},
		{`"do":"command","name":"compact","args":"` + strings.Repeat("a", maxArgs+1) + `"`, "invalid"},
		{`"do":"command","name":"compact","text":"x"`, "invalid"},
	} {
		id := fmt.Sprint("r", i)
		p.do(steerAs(id, epoch, tc.rest))
		p.answered(id, false, tc.code)
	}
	// What a page is offered of the modes: none; of the commands, none that lets Claude ask less.
	seen := 0
	for _, m := range r.whole() {
		switch m["kind"] {
		case "choices":
			seen++
			if m["modes"] == nil || len(m["modes"].([]any)) != 0 || len(m["models"].([]any)) != 2 {
				t.Fatalf("choices: %v", m)
			}
		case "commands":
			seen++
			var names []string
			for _, c := range m["commands"].([]any) {
				names = append(names, c.(map[string]any)["name"].(string))
			}
			if fmt.Sprint(names) != "[compact review:pr]" {
				t.Fatalf("commands: %v", names)
			}
		}
	}
	if seen != 2 {
		t.Fatalf("the snapshot had %d of the lists", seen)
	}
	p.do(steerAs("last", epoch, `"do":"command","name":"compact","args":"`+strings.Repeat("a", maxArgs)+`"`))
	if got := c.hears(); !strings.Contains(got, `"last"`) {
		t.Fatalf("the plugin was told %.200s", got)
	}
}

// Planted: a choice made on what one session offered, pressed once another has the terminal, or
// before the session said what it has. Nothing reaches either plugin.
func TestSteerForASessionThatIsGone(t *testing.T) {
	r := newRig(t, nil)
	_, p, epoch := r.steering()
	// The newer one has said nothing yet of its commands or models.
	two := r.link(beginSteer, live)
	now := p.until("ready")[0]["epoch"].(string)
	p.do(steerAs("p1", epoch, `"do":"set","model":"sonnet"`))
	p.answered("p1", false, "gone")
	p.do(steerAs("p2", epoch, `"do":"command","name":"compact"`))
	p.answered("p2", false, "gone")
	p.do(steerAs("p3", now, `"do":"set","model":"sonnet"`))
	p.answered("p3", false, "unsupported")
	p.do(steerAs("p4", now, `"do":"command","name":"compact"`))
	p.answered("p4", false, "unsupported")
	// Once it has, they go to it.
	two.say(event(steerList))
	p.next()
	p.do(steerAs("p5", now, `"do":"command","name":"compact"`))
	if got := two.hears(); !strings.Contains(got, `"p5"`) {
		t.Fatalf("the second was told %s", got)
	}
}

// Planted: a session that holds a list of modes by some other way than its plugin's events, which
// the engine thins. The engine's own closed list still refuses each.
func TestNoOtherModeIsSettable(t *testing.T) {
	var modes []Choice
	for _, m := range []string{"default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions", "Build", "Plan", "build", "Yolo"} {
		modes = append(modes, Choice{Name: m, Label: m})
	}
	for agent, want := range map[string]string{"claude-code": "[]", "pi": "[]", "": "[]", "opencode": "[Build Plan]"} {
		s := &session{who: Session{Agent: agent}, choices: &Event{Kind: "choices", Models: &[]Choice{}, Modes: &modes}}
		may := []string{}
		for _, m := range modes {
			if s.offers(action{Do: "set", Mode: m.Name}) {
				may = append(may, m.Name)
			}
		}
		if fmt.Sprint(may) != want {
			t.Errorf("of %q may be set: %v, not %s", agent, may, want)
		}
	}
}

// Planted: a mode of the person's own, which may carry any rules, among OpenCode's; a guest who may
// type; and a session that offers only one of the two.
func TestOpenCodeModes(t *testing.T) {
	begin := strings.Replace(beginSteer, "claude-code", "opencode", 1)
	choices := func(names ...string) string {
		var list []string
		for _, n := range names {
			list = append(list, fmt.Sprintf(`{"name":%q,"label":%q}`, n, n))
		}
		return event(`{"kind":"choices","models":[],"modes":[` + strings.Join(list, ",") + `]}`)
	}
	r := newRig(t, nil)
	c := r.link(begin, choices("Build", "Yolo", "Plan"), live)
	r.linked()
	p := r.page(termA, "", 0)
	start := p.until("ready")
	epoch := start[0]["epoch"].(string)
	for _, m := range start {
		if m["kind"] == "choices" && fmt.Sprint(m["modes"]) != "[map[label:Build name:Build] map[label:Plan name:Plan]]" {
			t.Fatalf("the page is offered %v", m["modes"])
		}
	}
	guest := &page{t, r.hub.Subscribe(termA, "", 0, false)}
	t.Cleanup(guest.sub.Close)
	guest.until("ready")
	guest.do(steerAs("g1", epoch, `"do":"set","mode":"Build"`))
	guest.answered("g1", false, "unsupported")
	for i, mode := range []string{"Yolo", "plan", "bypassPermissions"} {
		id := fmt.Sprint("n", i)
		p.do(steerAs(id, epoch, fmt.Sprintf(`"do":"set","mode":%q`, mode)))
		p.answered(id, false, "unsupported")
	}
	p.do(steerAs("y1", epoch, `"do":"set","mode":"Plan"`))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"set","id":"y1","mode":"Plan"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	c.say(`{"t":"outcome","re":"y1","ok":true}`, choices("Build"))
	p.answered("y1", true, "")
	p.until("choices")
	p.do(steerAs("n9", epoch, `"do":"set","mode":"Plan"`))
	p.answered("n9", false, "unsupported")
}

// The plugin refuses the same commands as the engine: a name on one list and not the other would
// be refused by one side alone, its control the other's to keep.
func TestPluginRefusesTheSameCommands(t *testing.T) {
	js, err := fs.ReadFile(agentplugin.Claude, "claude/lem-agent/hooks/register.js")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^const askingCommands = \[([^\]]*)\]$`).FindSubmatch(js)
	if m == nil {
		t.Fatal("register.js has no askingCommands list")
	}
	var names []string
	for _, n := range strings.Split(string(m[1]), ",") {
		names = append(names, strings.Trim(strings.TrimSpace(n), "'"))
	}
	if fmt.Sprint(names) != fmt.Sprint(askingCommands) {
		t.Fatalf("the plugin refuses %v, the engine %v", names, askingCommands)
	}
}

// Planted: a session that holds commands that let Claude ask less by some other way than its
// plugin's events, which the engine thins. Each is still refused, in any form, whatever its words.
func TestNoAskingCommandRuns(t *testing.T) {
	names := []string{"compact", "plan", "/plan", "Plan", "sandbox", "/sandbox", "Sandbox", "/SANDBOX"}
	var commands []Command
	for _, n := range names {
		commands = append(commands, Command{Name: n})
	}
	s := &session{commands: &Event{Kind: "commands", Commands: &commands}}
	if !s.offers(action{Do: "command", Name: "compact"}) {
		t.Fatal("compact, offered, is refused")
	}
	for _, n := range names[1:] {
		for _, args := range []string{"", "auto"} {
			if s.offers(action{Do: "command", Name: n, Args: args}) {
				t.Errorf("%s %s may run", n, args)
			}
		}
	}
}
