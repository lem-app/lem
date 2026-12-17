// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"strings"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// askColour has the shell ask the terminal's background colour and print what came back.
func askColour(mark string) []byte {
	return stdin(`stty -echo -icanon min 0 time 10; printf '\033]11;?\033\\'; dd bs=1 count=200 2>/dev/null | od -An -c | tr -d ' \n'; echo; stty sane; echo ` + mark + "$((6*7))\n")
}

// The SYN reply of a stream that may type offers colours; a view's does not, and a view's tag
// 14 is dropped. The engine answers a colour query from the page's colours, and nothing before
// any were given or from a tag 14 of another length.
func TestTheEngineAnswersColoursFromThePage(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP, real: true})
	id := h.realTerminal()
	h.realShare(id, protocol.RoleTerminalViewer)
	owner := h.establish(browserOpts{res: id})
	if reply := owner.termOpen(1, terminalSYN(id)); reply["colours"] != true {
		t.Fatalf("the owner's SYN reply: %v", reply)
	}
	g := h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalView)})
	if reply := g.termOpen(1, viewSYN(id)); reply["colours"] != nil {
		t.Fatalf("a view's SYN reply offers colours: %v", reply)
	}
	var c [19][3]byte
	c[1] = [3]byte{0x10, 0x20, 0x30}
	good := wire.EncodeColours(c)
	g.send(1, swsp.FlagDAT, good)
	owner.send(1, swsp.FlagDAT, good[:len(good)-1])
	var seen termSeen
	owner.send(1, swsp.FlagDAT, askColour("none"))
	if !owner.read(1, &seen, 15*time.Second, func() bool { return strings.Contains(seen.out.String(), "none42") }) {
		t.Fatalf("the shell never answered: %q", seen.out.String())
	}
	if strings.Contains(seen.out.String(), "rgb:") {
		t.Fatalf("answered with no colours of the page's: %q", seen.out.String())
	}
	owner.send(1, swsp.FlagDAT, good)
	owner.send(1, swsp.FlagDAT, askColour("given"))
	if !owner.read(1, &seen, 15*time.Second, func() bool { return strings.Contains(seen.out.String(), "given42") }) {
		t.Fatalf("the shell never answered: %q", seen.out.String())
	}
	if n := strings.Count(seen.out.String(), "rgb:1010/2020/3030"); n != 1 {
		t.Fatalf("%d answers from the page's colours: %q", n, fmt.Sprint(seen.out.String()))
	}
}

type colourTerminal struct {
	echoTerminal
	got int
}

func (c *colourTerminal) CarriesColours() bool { return true }
func (c *colourTerminal) Colours([]byte)       { c.got++ }

// The planted attack: a view's frame sends tag 14, the view filter taken out. The control: the
// host passes no view's colours on, whatever else lets them through.
func TestAViewsColoursGoNowhere(t *testing.T) {
	parallel(t)
	var c [19][3]byte
	p := wire.EncodeColours(c)
	for _, mode := range []AttachMode{AttachView, AttachControl} {
		ts := &colourTerminal{}
		hc := unitConn(nil)
		hc.a.cfg.hooks.noViewFilter = true
		h := &terminalHandler{hc: hc, ts: ts, mode: mode}
		if err := h.OnDAT(nil, p); err != nil {
			t.Fatal(err)
		}
		if want := map[AttachMode]int{AttachView: 0, AttachControl: 1}[mode]; ts.got != want {
			t.Errorf("mode %v: passed on %d times", mode, ts.got)
		}
	}
}
