// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"errors"
	"path/filepath"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

const SessionPrefix = "lem-"

// Provider is the holder as the resource manager sees a terminal provider. A terminal is
// reached by a subscription (View, Type), never by a command to run.
type Provider struct {
	Client *Client
	// nil reads the machine's.
	BootID func() (string, error)
	// Called when the holder does not answer, before a terminal is created; nil never starts
	// one.
	Ensure func(ctx context.Context) error
}

var _ provider.TerminalProvider = (*Provider)(nil)

func (p *Provider) boot() string {
	f := p.BootID
	if f == nil {
		f = hostuser.ReadBootID
	}
	b, _ := f()
	return b
}

func (p *Provider) Capabilities(ctx context.Context) provider.Capabilities {
	c := provider.Capabilities{Provider: "holder", Has: map[provider.Capability]bool{}}
	info, err := p.Client.Hello(ctx)
	switch {
	case errors.Is(err, ErrOtherVersion):
		c.Reason = otherVersion
		return c
	case err != nil:
		c.Reason = "terminal service is not running"
		return c
	case !info.Emulator:
		c.Reason = "terminal service has no emulator"
		return c
	}
	c.Available = true
	c.Has[provider.CapTermPersistent] = true
	c.Has[provider.CapTermSurvivesEngineRestart] = true
	return c
}

// What the user is told while a holder from another version of Lem has the terminals.
// Said of a create that found no holder and that the engine could not get one for in time.
const notStarted = "terminal service did not start; lem status on the machine says why"

const otherVersion = "terminal service is from another version of Lem; its terminals must end before it can be replaced"

// A refusal keeps the holder's fixed text; nothing a terminal showed is ever in one.
func mapErr(err error, internal string) error {
	if errors.Is(err, ErrOtherVersion) {
		return resource.Errorf(resource.ErrUnavailable, otherVersion, err.Error())
	}
	var e *Error
	if !errors.As(err, &e) {
		return resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
	}
	switch e.Code {
	case CodeInvalid:
		return resource.Errorf(resource.ErrInvalidArgument, e.Msg, "")
	case CodeNotFound:
		return resource.Errorf(resource.ErrNotFound, e.Msg, "")
	case CodeUnsupported, CodeVersion:
		return resource.Errorf(resource.ErrUnsupported, e.Msg, "")
	case CodeExhausted:
		return resource.Errorf(resource.ErrTooLarge, "too many terminals", e.Msg)
	case CodeRefused:
		// The holder is on its way out, or the terminal was closed as it was made: asked
		// again, the answer may be another.
		return resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", e.Msg)
	}
	return resource.Errorf(resource.ErrInternal, internal, e.Msg)
}

func (p *Provider) local(id string, info Info) *resource.TerminalLocal {
	return &resource.TerminalLocal{Session: SessionPrefix + id, ServerPID: info.PID, ServerStart: info.Start, BootID: p.boot()}
}

func status(t TermInfo) resource.TerminalStatus {
	if t.Lost {
		return resource.TerminalStatus{State: resource.TermLost}
	}
	if t.Running {
		return resource.TerminalStatus{State: resource.TermRunning}
	}
	return resource.TerminalStatus{State: resource.TermExited, ExitCode: t.ExitCode}
}

func (p *Provider) Create(ctx context.Context, id string, spec resource.TerminalSpec) (resource.TerminalStatus, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if spec.Cols < 2 || spec.Cols > 1000 || spec.Rows < 2 || spec.Rows > 1000 {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "cols and rows must be 2 to 1000", "")
	}
	info, t, err := p.Client.Create(ctx, id, spec.Cwd, spec.Cols, spec.Rows)
	if err != nil && errors.Is(err, ErrUnreachable) && p.Ensure != nil {
		if eerr := p.Ensure(ctx); errors.Is(eerr, ErrOtherVersion) {
			return resource.TerminalStatus{}, mapErr(eerr, "")
		} else if eerr != nil {
			return resource.TerminalStatus{}, resource.Errorf(resource.ErrUnavailable, notStarted, eerr.Error())
		}
		info, t, err = p.Client.Create(ctx, id, spec.Cwd, spec.Cols, spec.Rows)
	}
	if err != nil {
		return resource.TerminalStatus{}, mapErr(err, "terminal could not be created")
	}
	st := status(t)
	st.Local = p.local(id, info)
	return st, nil
}

// A terminal recorded under another boot or another run of the holder is lost: its shell went
// with that holder. One this holder no longer has ended and was forgotten. With the holder
// unreachable it still reports terminals whose boot ID changed.
func (p *Provider) Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error) {
	boot := p.boot()
	out := map[string]resource.TerminalStatus{}
	for id, l := range recorded {
		if boot != "" && l.BootID != "" && boot != l.BootID {
			out[id] = resource.TerminalStatus{State: resource.TermLost}
		}
	}
	info, terms, err := p.Client.List(ctx)
	if err != nil {
		return out, nil, mapErr(err, "terminals could not be listed")
	}
	have := map[string]TermInfo{}
	for _, t := range terms {
		have[t.ID] = t
	}
	for id, l := range recorded {
		if _, lost := out[id]; lost {
			continue
		}
		t, present := have[id]
		switch {
		case l.ServerPID != info.PID || l.ServerStart != info.Start:
			out[id] = resource.TerminalStatus{State: resource.TermLost}
		case !present:
			out[id] = resource.TerminalStatus{State: resource.TermExited}
		default:
			out[id] = status(t)
			if !t.Running {
				// The exit status is in the answer; the holder need not keep it.
				_ = p.Client.Close(ctx, id)
			}
		}
	}
	var orphans []string
	for id := range have {
		if _, known := recorded[id]; !known && resource.ParseID(resource.PrefixTerminal, id) {
			orphans = append(orphans, id)
		}
	}
	return out, orphans, nil
}

func (p *Provider) Stop(ctx context.Context, id string) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if err := p.Client.Close(ctx, id); err != nil {
		return mapErr(err, "terminal could not be stopped")
	}
	return nil
}

func (p *Provider) Adopt(ctx context.Context, id string) (resource.TerminalStatus, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	info, t, err := p.Client.Status(ctx, id)
	if err != nil {
		return resource.TerminalStatus{}, mapErr(err, "terminal could not be read")
	}
	st := status(t)
	st.Local = p.local(id, info)
	return st, nil
}

// The one size every subscriber sees: the terminal's own.
func (p *Provider) ViewSize(ctx context.Context, id string) (cols, rows uint16, err error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return 0, 0, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	_, t, err := p.Client.Status(ctx, id)
	if err != nil {
		return 0, 0, mapErr(err, "terminal could not be read")
	}
	return t.Cols, t.Rows, nil
}

// View subscribes with no way to type, resize or signal. guest: the attachment is a guest's.
func (p *Provider) View(ctx context.Context, id string, guest bool) (*View, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	v, err := p.Client.ViewAs(ctx, id, guest)
	if err != nil {
		return nil, mapErr(err, "terminal could not be attached")
	}
	v.whole = p.guestWhole(ctx, guest)
	return v, nil
}

func (p *Provider) Type(ctx context.Context, id string, guest bool) (*Typist, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	t, err := p.Client.TypeAs(ctx, id, guest)
	if err != nil {
		return nil, mapErr(err, "terminal could not be attached")
	}
	t.whole = p.guestWhole(ctx, guest)
	t.colours = p.Client.takesColours(ctx)
	return t, nil
}

// guestWhole is how large a snapshot a guest's subscription takes, gathered whole, from a
// holder that does not say it keeps guests apart (one from before it did, which outlives an
// engine upgrade); 0 where snapshots are streamed: the owner's, and guests' on a holder that
// keeps them apart.
func (p *Provider) guestWhole(ctx context.Context, guest bool) int {
	if !guest {
		return 0
	}
	if info, err := p.Client.Hello(ctx); err == nil && info.Guests {
		return 0
	}
	return GuestWhole
}

// Whose is the terminal process pid runs in; its errors are the holder's own (CodeOf).
func (p *Provider) Whose(ctx context.Context, pid int) (string, error) {
	return p.Client.Whose(ctx, pid)
}

// TakesFolders says whether the holder can say where a terminal works (Folder).
func (p *Provider) TakesFolders(ctx context.Context) bool { return p.Client.takesFolders(ctx) }

// FoldersNeedRestart says whether the holder is too old to say where a terminal works: its
// restart, not an update of the engine, brings one that can.
func (p *Provider) FoldersNeedRestart(ctx context.Context) bool {
	return p.Client.oldForFolders(ctx)
}

// Folder is where the terminal's program in front works, its shell's when that cannot be read,
// and the user's home; both absolute.
func (p *Provider) Folder(ctx context.Context, id string) (folder, home string, err error) {
	folder, home, _, err = p.FolderInFront(ctx, id)
	return folder, home, err
}

// FolderInFront is Folder and the process ID of the program in front whose folder it is, 0
// when it is the shell's or the holder does not say.
func (p *Provider) FolderInFront(ctx context.Context, id string) (folder, home string, front int, err error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return "", "", 0, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	folder, home, front, err = p.Client.FolderInFront(ctx, id)
	if err != nil {
		return "", "", 0, mapErr(err, "the terminal's folder could not be read")
	}
	if !filepath.IsAbs(folder) || !filepath.IsAbs(home) {
		return "", "", 0, resource.Errorf(resource.ErrUnavailable, "the terminal's folder could not be read", "")
	}
	if front <= 1 {
		front = 0
	}
	return folder, home, front, nil
}
