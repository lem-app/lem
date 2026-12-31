// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// Every kind of stream there is, and one there is not, on each resource of the harness's.
func everyStream() map[string]string {
	return map[string]string{
		"control":              terminalSYN(trmA),
		"view":                 viewSYN(trmA),
		"another terminal":     viewSYN(trmB),
		"file":                 fileSYN(trmA, 1),
		"folder":               folderSYN(trmA),
		"read":                 readSYN(trmA, "/etc/passwd"),
		"list":                 listSYN(trmA, "~"),
		"agent":                agentSYN(trmA),
		"agent-setup":          setupSYN(trmA, `,"do":"state"`),
		"sessions":             sessionsSYN(trmA),
		"the machine's list":   sessionsSYN(testMachine),
		"open":                 openSYN(trmA),
		"http":                 appHTTPSYN("GET", "/hello"),
		"websocket":            fmt.Sprintf(`{"type":"websocket","resource":%q,"pathname":"/ws"}`, appA),
		"a kind there is not":  fmt.Sprintf(`{"type":"service","resource":%q}`, trmA),
		"file on an app":       fileSYN(appA, 1),
		"sessions on an app":   sessionsSYN(appA),
		"agent on an app":      agentSYN(appA),
		"control on an app":    terminalSYN(appA),
		"tcp":                  tcpSYN(trmA),
		"tcp on an app":        tcpSYN(appA),
		"http on the terminal": fmt.Sprintf(`{"type":"http","resource":%q,"method":"GET","pathname":"/"}`, trmA),
	}
}

func (hc *hostConn) given(t *testing.T, streams map[string]string) (got []string) {
	t.Helper()
	for stream, syn := range streams {
		switch _, _, _, r := hc.admitSteps([]byte(syn)); r {
		case nil:
			got = append(got, stream)
		case refuseNotFound:
		default:
			t.Errorf("%s: refused with %+v, which tells it from what does not exist", stream, r)
		}
	}
	slices.Sort(got)
	return got
}

// Each kind of guest asks for every kind of stream, on what is shared and beside it, and gets the
// ones the share is for.
func TestAGuestIsGivenNoStreamButTheShares(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		role protocol.Role
		act  protocol.Action
		ref  protocol.Ref
		may  []string
	}{
		"who may watch":   {protocol.RoleTerminalViewer, protocol.ActTerminalView, protocol.Ref{Kind: protocol.KindTerminal, ID: trmA}, []string{"view"}},
		"who may type":    {protocol.RoleTerminalTypist, protocol.ActTerminalAttach, protocol.Ref{Kind: protocol.KindTerminal, ID: trmA}, []string{"control", "view", "agent"}},
		"who uses an app": {protocol.RoleAppUser, protocol.ActAppOpen, protocol.Ref{Kind: protocol.KindApp, ID: appA}, []string{"http", "websocket"}},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: sharingCP})
			h.res.setShare(protocol.Share{ID: shareID, Subject: guestSub, Resource: c.ref, Role: c.role, NotAfter: h.cp.cpNow().Add(time.Hour)})
			g := h.establish(browserOpts{res: c.ref.ID, permitMut: guestPermit(c.act)})
			got := h.engine.conn(g.cid).given(t, everyStream())
			if want := slices.Sorted(slices.Values(c.may)); !slices.Equal(got, want) {
				t.Errorf("given %q, want %q", got, want)
			}
		})
	}
}
