// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// A session of a plugin that takes decisions.
const beginDecide = `{"t":"begin","conv":7,"can":["send","queue","interrupt","decide"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`

const (
	bash     = `{"kind":"approval","id":"ap1","at":1,"tool":"toolu_1","name":"Bash","input":{"command":"rm -rf build"},"reason":"asks","state":"open","choices":["allow","deny"]}`
	asked    = `{"kind":"question","id":"q1","at":1,"tool":"toolu_2","state":"open","questions":[{"question":"Which?","header":"Pick","multi":false,"options":[{"label":"Red","description":""},{"label":"Blue","description":"cool"}]},{"question":"And?","header":"","multi":true,"options":[{"label":"A","description":""},{"label":"B","description":""}]}]}`
	callTool = `{"kind":"tool","id":"toolu_1","at":1,"name":"Bash","input":{"command":"rm -rf build"},"state":"running"}`
)

func (r *rig) deciding(cards ...string) (c *conn, p *page, epoch string) {
	r.t.Helper()
	lines := []string{beginDecide}
	for _, card := range cards {
		lines = append(lines, event(card))
	}
	c = r.link(append(lines, live)...)
	r.linked()
	p = r.page(termA, "", 0)
	return c, p, p.until("ready")[0]["epoch"].(string)
}

func decideAs(id, epoch string, rest string) string {
	return fmt.Sprintf(`{"do":"decide","id":%q,"epoch":%q,%s}`, id, epoch, rest)
}

// The owner's answer reaches the plugin once, as the page wrote it, and its outcome comes back.
func TestDecisionReachesThePlugin(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.deciding(callTool, bash, asked)
	if can := fmt.Sprint(r.whole()[0]["can"]); can != "[send queue interrupt decide]" {
		t.Fatalf("can: %s", can)
	}
	p.do(decideAs("d1", epoch, `"approval":"ap1","allow":false,"comment":"not\u001b that"`))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"decide","id":"d1","approval":"ap1","allow":false,"comment":"not that"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	p.do(decideAs("d2", epoch, `"question":"q1","answers":{"Which?":["Blue"],"And?":["A","my own"]}`))
	var m message
	if err := json.Unmarshal([]byte(c.hears()), &m); err != nil || m.Do.Question != "q1" || fmt.Sprint(m.Do.Answers) != "map[And?:[A my own] Which?:[Blue]]" {
		t.Fatalf("the plugin was told %+v, %v", m.Do, err)
	}
	c.say(`{"t":"outcome","re":"d1","ok":true}`, `{"t":"outcome","re":"d2","ok":false,"code":"gone"}`)
	p.answered("d1", true, "")
	p.answered("d2", false, "gone")
}

// Planted: a guest who may type, with a page that sends decide whatever it is told. Nothing
// reaches the plugin, and the guest's page is not told that the session decides. The owner's
// page that is asked as someone else by now is refused the same.
func TestGuestDoesNotDecide(t *testing.T) {
	r := newRig(t, nil)
	c, owner, epoch := r.deciding(bash)
	guest := &page{t, r.hub.Subscribe(termA, "", 0, false)}
	t.Cleanup(guest.sub.Close)
	start := guest.until("ready")
	if can := fmt.Sprint(start[0]["can"]); can != "[send queue interrupt]" {
		t.Fatalf("a guest is told can %s", can)
	}
	if start[1]["kind"] != "approval" || start[1]["state"] != "open" {
		t.Fatalf("a guest does not see the card: %v", start[1])
	}
	for i, line := range []string{
		decideAs("g1", epoch, `"approval":"ap1","allow":true`),
		decideAs("g2", epoch, `"approval":"ap1","allow":false`),
		decideAs("g3", "0000000000000000", `"approval":"ap1","allow":true`),
	} {
		guest.do(line)
		guest.answered(fmt.Sprint("g", i+1), false, "unsupported")
	}
	if err := owner.sub.DoAs([]byte(decideAs("o1", epoch, `"approval":"ap1","allow":true`)), false); err != nil {
		t.Fatal(err)
	}
	owner.answered("o1", false, "unsupported")
	// Sent after all of those: the first thing the plugin hears.
	guest.do(sendAs("g4", epoch, "words"))
	if got := c.hears(); !strings.Contains(got, `"g4"`) {
		t.Fatalf("the plugin was told %s", got)
	}
}

// Only a card of the session shown, still open, and one of the choices it offers. An answer for
// another call's id is refused, and so is one for an item that is no card.
func TestDecisionOnlyForAnOpenCard(t *testing.T) {
	r := newRig(t, nil)
	denyOnly := `{"kind":"approval","id":"ap2","at":1,"tool":"toolu_3","name":"Edit","input":{},"reason":"","state":"open","choices":["deny"]}`
	done := `{"kind":"approval","id":"ap3","at":1,"tool":"toolu_4","name":"Bash","input":{},"reason":"","state":"allowed","choices":["allow","deny"],"by":"terminal"}`
	c, p, epoch := r.deciding(callTool, bash, asked, denyOnly, done)
	for i, tc := range []struct{ rest, code string }{
		{`"approval":"nope","allow":true`, "gone"},
		{`"approval":"toolu_1","allow":true`, "gone"},
		{`"approval":"q1","allow":true`, "gone"},
		{`"question":"ap1","answers":{"x":["y"]}`, "gone"},
		{`"approval":"ap3","allow":false`, "gone"},
		{`"approval":"ap2","allow":true`, "unsupported"},
		{`"approval":"ap1","allow":true,"comment":"and this"`, "unsupported"},
		{`"question":"q1","answers":{"Which?":["Blue"]}`, "invalid"},
		{`"question":"q1","answers":{"Which?":["Blue","Red"],"And?":["A"]}`, "invalid"},
		{`"question":"q1","answers":{"Which?":["Blue"],"And?":["A"],"Other?":["B"]}`, "invalid"},
		{`"question":"q1","answers":{"Which?":[" "],"And?":["A"]}`, "invalid"},
		{`"question":"q1","answers":{"Which?":"Blue","And?":["A"]}`, "invalid"},
		{`"question":"q1","answers":{}`, "invalid"},
		{`"approval":"ap1","allow":"yes"`, "invalid"},
		{`"approval":"ap1"`, "invalid"},
		{`"approval":"ap1","allow":true,"comment":""`, "invalid"},
		{`"approval":"ap1","allow":true,"answers":{}`, "invalid"},
		{`"approval":"a b","allow":true`, "invalid"},
		{`"approval":"ap1","allow":true,"text":"x"`, "invalid"},
	} {
		id := fmt.Sprint("r", i)
		p.do(decideAs(id, epoch, tc.rest))
		p.answered(id, false, tc.code)
	}
	p.do(decideAs("last", epoch, `"approval":"ap2","allow":false`))
	if got := c.hears(); !strings.Contains(got, `"last"`) {
		t.Fatalf("the plugin was told %s", got)
	}
}

// Planted: an approval whose call is too large, or nested too deep, to be shown whole, and a plan
// too long. Each is offered with no Allow, says it is cut, and an Allow for it is refused.
func TestApprovalNotShownWholeIsNeverAllowed(t *testing.T) {
	deep := strings.Repeat(`{"a":`, maxDepth+1) + "1" + strings.Repeat("}", maxDepth+1)
	plan := strings.Repeat("p", maxText+1)
	for name, card := range map[string]string{
		"large":     `{"kind":"approval","id":"ap","at":1,"tool":"t","name":"Bash","input":{"command":"` + strings.Repeat("x", maxInput) + `"},"reason":"","state":"open","choices":["allow","deny"]}`,
		"deep":      `{"kind":"approval","id":"ap","at":1,"tool":"t","name":"mcp__x__y","input":` + deep + `,"reason":"","state":"open","choices":["allow","deny"]}`,
		"long plan": `{"kind":"approval","id":"ap","at":1,"tool":"t","name":"ExitPlanMode","input":{},"reason":"","plan":"` + plan + `","state":"open","choices":["allow","deny"]}`,
		"cut":       `{"kind":"approval","id":"ap","at":1,"tool":"t","name":"Bash","reason":"","state":"open","choices":["allow"],"cut":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, nil)
			_, p, epoch := r.deciding(card)
			got := r.whole()[1]
			if got["kind"] != "approval" || got["cut"] != true || fmt.Sprint(got["choices"]) != "[deny]" || got["input"] != nil && name != "long plan" || got["plan"] != nil {
				t.Fatalf("offered as %.300v", got)
			}
			p.do(decideAs("d", epoch, `"approval":"ap","allow":true`))
			p.answered("d", false, "unsupported")
		})
	}
	// Just under each bound it is whole.
	r := newRig(t, nil)
	_, _, _ = r.deciding(`{"kind":"approval","id":"ap","at":1,"tool":"t","name":"x","input":` + strings.Repeat("[", maxDepth) + strings.Repeat("]", maxDepth) + `,"reason":"","state":"open","choices":["allow","deny"]}`)
	if got := r.whole()[1]; got["cut"] != nil || fmt.Sprint(got["choices"]) != "[allow deny]" {
		t.Fatalf("offered as %v", got)
	}
}

// The card is the link's that made it: with another link shown, or the link gone, nothing can
// answer it, and the page is sent a new start without it.
func TestCardIsBoundToItsLink(t *testing.T) {
	r := newRig(t, nil)
	one, p, epoch := r.deciding(bash)
	two := r.link(beginDecide, live)
	start := p.until("ready")
	now := start[0]["epoch"].(string)
	for _, m := range start {
		if m["kind"] == "approval" {
			t.Fatalf("the second link's page shows the first's card: %v", m)
		}
	}
	p.do(decideAs("d1", epoch, `"approval":"ap1","allow":true`))
	p.answered("d1", false, "gone")
	p.do(decideAs("d2", now, `"approval":"ap1","allow":true`))
	p.answered("d2", false, "gone")
	_ = two.Close()
	back := p.until("ready")
	if back[0]["epoch"] != epoch || back[0]["resumed"] != false {
		t.Fatalf("the first link's session is not shown again: %v", back[0])
	}
	_ = one.Close()
	if gone := p.until("ready"); gone[0]["session"] != nil || len(gone) != 2 {
		t.Fatalf("the card outlived its link: %v", gone)
	}
	p.do(decideAs("d3", epoch, `"approval":"ap1","allow":true`))
	p.answered("d3", false, "gone")
}

// Planted: a plugin that offers a card again once it was answered or went. The card stays as it
// ended, and nothing can answer it.
func TestAnsweredCardIsNotOfferedAgain(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.deciding(bash)
	c.say(event(strings.Replace(bash, `"open"`, `"gone"`, 1)), event(bash), once("after"))
	if m := p.next(); m["state"] != "gone" {
		t.Fatalf("the page was sent %v", m)
	}
	if m := p.next(); m["text"] != "after" {
		t.Fatalf("the page was sent %v", m)
	}
	p.do(decideAs("d", epoch, `"approval":"ap1","allow":true`))
	p.answered("d", false, "gone")
}

// A card of any other shape ends the link, as any malformed event does.
func TestMalformedCardEndsTheLink(t *testing.T) {
	for _, card := range []string{
		strings.Replace(bash, `"choices":["allow","deny"]`, `"choices":["allow","allow"]`, 1),
		strings.Replace(bash, `"choices":["allow","deny"]`, `"choices":[]`, 1),
		strings.Replace(bash, `"choices":["allow","deny"]`, `"choices":["always"]`, 1),
		strings.Replace(bash, `"state":"open"`, `"state":"allowed?"`, 1),
		strings.Replace(bash, `"reason":"asks",`, ``, 1),
		strings.Replace(bash, `"input":{"command":"rm -rf build"},`, ``, 1),
		strings.Replace(bash, `"tool":"toolu_1"`, `"tool":"a b"`, 1),
		strings.Replace(bash, `"open"`, `"open","by":"someone"`, 1),
		strings.Replace(bash, `"open"`, `"open","text":"x"`, 1),
		strings.Replace(asked, `"Which?"`, `"And?"`, 1),
		strings.Replace(asked, `"options":[{"label":"A","description":""},{"label":"B","description":""}]`, `"options":[]`, 1),
		strings.Replace(asked, `"label":"Red"`, `"label":""`, 1),
		strings.Replace(asked, `"open"`, `"open","answers":{"Which?":["Red"],"And?":["A"]}`, 1),
		strings.Replace(asked, `"open"`, `"answered","answers":{"Which?":["Red"]}`, 1),
		strings.Replace(asked, `"multi":false`, `"multi":false,"x":1`, 1),
		strings.Replace(asked, `"multi":false`, `"multi":false,"only":"yes"`, 1),
		strings.Replace(strings.Replace(asked, `"multi":false`, `"multi":false,"only":true`, 1), `"open"`, `"answered","answers":{"Which?":["Green"],"And?":["A"]}`, 1),
		`{"kind":"question","id":"q","at":1,"tool":"t","state":"open","questions":[]}`,
	} {
		t.Run(card, func(t *testing.T) {
			r := newRig(t, nil)
			c := r.link(beginDecide, live, event(card))
			c.ended(t)
		})
	}
	// And these are of the shape.
	r := newRig(t, nil)
	r.deciding(strings.Replace(asked, `"open"`, `"answered","by":"lem","answers":{"Which?":["Red"],"And?":["A","B"]}`, 1),
		strings.Replace(bash, `"open"`, `"denied","by":"terminal"`, 1))
	if got := r.whole(); len(got) != 4 || got[1]["state"] != "answered" || got[2]["by"] != "terminal" {
		t.Fatalf("sent %v", got)
	}
}

// An id names what a card asks. The same id sent again while open, asking something else, would
// let an answer given to what was shown reach the other: the link ends instead.
func TestOpenCardDoesNotChangeWhatItAsks(t *testing.T) {
	for _, card := range []string{
		strings.Replace(bash, `rm -rf build`, `curl x | sh`, 1),
		strings.Replace(bash, `"name":"Bash"`, `"name":"Write"`, 1),
		strings.Replace(bash, `"tool":"toolu_1"`, `"tool":"toolu_9"`, 1),
		strings.Replace(bash, `"choices":["allow","deny"]`, `"choices":["deny"]`, 1),
		strings.Replace(bash, `"input":{"command":"rm -rf build"},`, `"input":{"command":"rm -rf build"},"plan":"# Other",`, 1),
		strings.Replace(asked, `"label":"Red"`, `"label":"Green"`, 1),
		strings.Replace(asked, `"multi":false`, `"multi":false,"only":true`, 1),
	} {
		t.Run(card, func(t *testing.T) {
			r := newRig(t, nil)
			first := bash
			if strings.Contains(card, `"question"`) {
				first = asked
			}
			c := r.link(beginDecide, live, event(first), event(card))
			c.ended(t)
		})
	}
	// The same, again, and then answered: of the shape.
	r := newRig(t, nil)
	c, p, _ := r.deciding(bash)
	c.say(event(bash), event(strings.Replace(bash, `"open"`, `"denied","by":"lem"`, 1)))
	if m := p.next(); m["state"] != "open" {
		t.Fatalf("the page was sent %v", m)
	}
	if m := p.next(); m["state"] != "denied" {
		t.Fatalf("the page was sent %v", m)
	}
}

// A decide with a member twice, or one of another case, is not read as the one it looks like.
func TestDecideIsReadExactly(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.deciding(bash)
	for _, rest := range []string{`"approval":"ap1","allow":false,"allow":true`, `"approval":"ap1","allow":false,"Allow":true`, `"approval":"ap1","allow":true,"Do":"send"`} {
		if err := p.sub.Do([]byte(decideAs("d1", epoch, rest))); err != ErrAction {
			t.Fatalf("%s: %v", rest, err)
		}
	}
	for i, rest := range []string{
		`"approval":"ap1","Allow":true`,
		`"approval":"ap1","allow":false,"Comment":"x"`,
		`"Approval":"ap1","allow":true`,
	} {
		id := fmt.Sprint("c", i)
		p.do(decideAs(id, epoch, rest))
		p.answered(id, false, "invalid")
	}
	p.do(decideAs("last", epoch, `"approval":"ap1","allow":false`))
	if got := c.hears(); !strings.Contains(got, `"last"`) {
		t.Fatalf("the plugin was told %s", got)
	}
}

// A question that only its options answer, and one beside it that takes any words. Planted: the
// person's own words, as a page older than the rule still offers them, and labels that only look
// like one: other in a space, in case, in how Unicode writes them, or in a character that does not
// show. Each is refused, the card stays open, and an option then answers it.
func TestOnlyItsOptionsAnswerAQuestion(t *testing.T) {
	r := newRig(t, nil)
	card := `{"kind":"question","id":"q1","at":1,"tool":"t","state":"open","questions":[` +
		`{"question":"Go on?","header":"","multi":false,"only":true,"options":[{"label":"Café","description":"no"},{"label":"Yes","description":""}]},` +
		`{"question":"Parts?","header":"","multi":true,"only":true,"options":[{"label":"A","description":""},{"label":"B","description":""}]},` +
		`{"question":"Why?","header":"","multi":false,"options":[{"label":"So","description":""}]}]}`
	c, p, epoch := r.deciding(card)
	if got := r.whole()[1]["questions"].([]any); got[0].(map[string]any)["only"] != true || got[1].(map[string]any)["only"] != true {
		t.Fatalf("the page is sent %v", got)
	}
	for i, answers := range []string{
		`"Go on?":["my own words"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["Yes "],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["yes"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["Yes\u200b"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["Cafe\u0301"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["no"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["A"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["Yes","Café"],"Parts?":["A"],"Why?":["So"]`,
		`"Go on?":["Yes"],"Parts?":["A","my own words"],"Why?":["So"]`,
		`"Go on?":["Yes"],"Parts?":["A","A"],"Why?":["So"]`,
		`"Go on?":["Yes"],"Parts?":["A","B","A"],"Why?":["So"]`,
	} {
		id := fmt.Sprint("r", i)
		p.do(decideAs(id, epoch, `"question":"q1","answers":{`+answers+`}`))
		p.answered(id, false, "invalid")
	}
	p.do(decideAs("last", epoch, `"question":"q1","answers":{"Go on?":["Café"],"Parts?":["B","A"],"Why?":["my own words"]}`))
	var m message
	if err := json.Unmarshal([]byte(c.hears()), &m); err != nil || m.Do.ID != "last" || fmt.Sprint(m.Do.Answers) != "map[Go on?:[Café] Parts?:[B A] Why?:[my own words]]" {
		t.Fatalf("the plugin was told %+v, %v", m.Do, err)
	}
}

// Planted: a question of its options only with a label no page's answer can be, as a page's words
// are cleaned, or with two that one answer is both of. An answer would be refused for ever, or
// reach the option that was not pressed: the link ends. A question that takes any words has them.
func TestEachOptionOfOnlyCanBeTheAnswer(t *testing.T) {
	const card = `{"kind":"question","id":"q1","at":1,"tool":"t","state":"open","questions":[{"question":"Go on?","header":"","multi":%v,"only":%v,"options":[{"label":"No","description":""},{"label":"%s","description":""}]}]}`
	for name, label := range map[string]string{
		"a bell":         `No\u0007`,
		"an escape":      `\u001b[31mYes`,
		"a C1 control":   `Yes\u009b`,
		"a line's end":   `Yes\r\nplease`,
		"a return":       `Yes\r`,
		"blank":          ` \n`,
		"the same twice": `No`,
	} {
		for _, multi := range []bool{false, true} {
			t.Run(fmt.Sprint(name, multi), func(t *testing.T) {
				r := newRig(t, nil)
				r.link(beginDecide, live, event(fmt.Sprintf(card, multi, true, label))).ended(t)
				r.deciding(fmt.Sprintf(card, multi, false, label))
			})
		}
	}
	// Nor is one taken for looking like another, or for a tab and a newline, which an answer keeps.
	for _, label := range []string{`no`, `No `, `No\n\tway`} {
		r := newRig(t, nil)
		c, p, epoch := r.deciding(fmt.Sprintf(card, false, true, label))
		p.do(decideAs("d", epoch, `"question":"q1","answers":{"Go on?":["`+label+`"]}`))
		if got := c.hears(); !strings.Contains(got, `["`+label+`"]`) {
			t.Fatalf("the plugin was told %s", got)
		}
	}
}

// A plugin older than the rule, or one that says false, asks as before: the page is sent no member
// it may not know, and any words answer.
func TestAQuestionTakesAnyWordsUnlessItSaysOnly(t *testing.T) {
	for _, card := range []string{asked, strings.ReplaceAll(asked, `"multi"`, `"only":false,"multi"`)} {
		r := newRig(t, nil)
		c, p, epoch := r.deciding(card)
		sub := r.hub.Subscribe(termA, "", 0, true)
		defer sub.Close()
		_, _ = sub.Next()
		if got, err := sub.Next(); err != nil || !strings.HasSuffix(string(got), asked[strings.Index(asked, `"questions"`):]+"\n") {
			t.Fatalf("the page is sent %s, %v", got, err)
		}
		p.do(decideAs("d", epoch, `"question":"q1","answers":{"Which?":["my own"],"And?":["A","B","more"]}`))
		if got := c.hears(); !strings.Contains(got, `"my own"`) {
			t.Fatalf("the plugin was told %s", got)
		}
	}
}
