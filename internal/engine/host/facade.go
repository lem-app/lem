// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The resource side admits again with the verifier's own values; every refusal before
// the provider's is resource.NotFound().
type Resources interface {
	Hello(ctx context.Context) HelloInfo
	Snapshot() (inv Inventory, ok bool)
	Changed() <-chan struct{}

	// Runs with verifier locks held: answer from memory, never block.
	Exists(ref protocol.Ref) bool

	SetOrigins(suffix string, port int) error
	// Only ever raises the epoch.
	HelloAck(epoch uint64) error
	PolicyRevoke(epoch uint64, permitIDs []string, cpNow time.Time) error

	OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies, follow bool) (TerminalStream, error)
	OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error)
	// A connection to service ref, for the machine whose access l is made under.
	OpenServiceStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (ServiceStream, error)
	// A file the owner's typing permit puts on the machine through terminal ref (resources.OpenFile);
	// folder is the one the page showed for a drop, "" for a paste, and session the key of the
	// session it was dropped on, "" for the terminal.
	OpenFile(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session, into, folder, name string, size int64) (FileWrite, error)
	// Where a file dropped on terminal ref, or on that session in it, would go, and the user's home; the owner's alone, as OpenFile.
	TerminalFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session string) (folder, home string, err error)
	// A file the owner's typing permit reads through terminal ref (resources.OpenRead).
	OpenRead(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string, whole bool) (FileRead, error)
	// A folder the owner's typing permit lists through terminal ref (resources.ListFolder): the
	// listing's JSON document.
	ListFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string) ([]byte, error)

	// Whether pages that may type may ask for a terminal's agent, and such a page's reading of it
	// (resources.OpenAgent).
	HasAgents() bool
	OpenAgent(l *protocol.ConnectionLease, ref protocol.Ref, key, epoch string, seq uint64) (AgentRead, error)

	// The list of the machine's live agent sessions, for the owner's page (resources.OpenSessions).
	OpenSessions(l *protocol.ConnectionLease, ref protocol.Ref, every bool) (SessionsRead, error)

	// Whether the owner's pages may take what programs in a terminal want opened, and such a page's
	// reading of it (resources.OpenOpens).
	HasOpens() bool
	OpenOpens(l *protocol.ConnectionLease, ref protocol.Ref) (OpensRead, error)

	// Whether the owner's pages may ask about the agent view's plugin, and one such ask
	// (resources.AgentSetup): the answer's JSON document.
	HasAgentSetup() bool
	AgentSetup(l *protocol.ConnectionLease, ref protocol.Ref, agent, do, digest string) ([]byte, error)

	// The one answer to the operation, to be sealed for the browser that asked.
	ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int) wire.OperationReply
	// Whether the operation log has one under this key, which ApplyOperation then answers with.
	Ran(op protocol.VerifiedOperation) bool
}

// A stream is read either as DATs it makes itself (NextDAT) or as plain output (io.Reader).
type TerminalStream interface {
	io.WriteCloser
	Resize(cols, rows uint16)
	Done() <-chan struct{}
	Exit() []byte
}

// FileWrite is a file on its way: Commit names it and says where it is; Abort, or any error,
// leaves nothing of it.
type FileWrite interface {
	Write(p []byte) error
	Commit() (string, error)
	Abort()
}

// FileRead is a file being read: Info says what was opened, Read gives its bytes up to its
// size at the open, Done is closed once Close has ended it.
type FileRead interface {
	io.ReadCloser
	Info() (path, home string, size int64, bytes bool)
	Done() <-chan struct{}
}

// AgentRead is a page's reading of a terminal's agent: whole lines of JSON, until an error.
// Do takes one line of the page's: an action, answered among the lines.
type AgentRead interface {
	Next() ([]byte, error)
	Do(line []byte) error
	Done() <-chan struct{}
	Close()
}

// SessionsRead is a page's reading of the machine's live agent sessions: a whole line of JSON at a
// time, until an error.
type SessionsRead interface {
	Next() ([]byte, error)
	Done() <-chan struct{}
	Close()
}

// OpensRead is a page's reading of what the programs in a terminal want opened: a whole line of JSON
// at a time, until an error. Answer takes one line of the page's.
type OpensRead interface {
	SessionsRead
	Answer(line []byte) error
}

type AppUpstream interface {
	RoundTrip(req *http.Request) (*http.Response, error)
	DialWebSocket(ctx context.Context, path, rawQuery string, h http.Header) (*websocket.Conn, *http.Response, error)
	Done() <-chan struct{}
	Close() error
}

// ServiceStream is the connection to a service. CloseWrite tells the service that it has everything; Done is
// closed once Close has ended both ways.
type ServiceStream interface {
	io.ReadWriteCloser
	CloseWrite() error
	Done() <-chan struct{}
}

type HelloInfo struct {
	StateID      string
	InventorySeq uint64
	Degraded     string
	Capabilities []wire.Capability
}

type Inventory struct {
	StateID       string
	Seq           uint64
	Items         []wire.InventoryItem
	Grants        []wire.ShareItem
	AttachedBy    []wire.Attachment
	TerminalsLack []string

	AccessRev     string
	MachineGrants []wire.MachineGrantItem
	Links         []resources.NamedLink
}

// MachineKeeper is who holds the access of the owner's machines to each other.
type MachineKeeper interface {
	protocol.GrantStore
	Link(id string) (l state.Link, held bool)
	Links() []state.Link
	HasPort(port int) bool
	MachineAccess(id string) (notAfter, after int64, held bool)
	AccessRev() string
	// LookForEnds writes down what has ended by itself, which replaces the rev.
	LookForEnds()
	RevokeMachineGrants(ids []string) error
	SetProven(p resources.Proven)
}

type Sharer interface {
	protocol.ShareStore
	RevokeShares(ids []string, cpNow time.Time) error
	OnSharesChanged(f func())
	// gone is asked in the write that a share.grant makes to the list: whether that share ended for good.
	RefuseShares(gone func(id string, listed bool) bool)
}

type AttachMode string

const (
	AttachControl AttachMode = "control"
	AttachView    AttachMode = "view"
)

type StreamType string

const (
	StreamHTTP      StreamType = "http"
	StreamWebSocket StreamType = "websocket"
	StreamFile      StreamType = "file"
	StreamFolder    StreamType = "folder"
	StreamRead      StreamType = "read"
	StreamList      StreamType = "list"
	StreamAgent     StreamType = "agent"

	StreamAgentSetup StreamType = "agent-setup"
	StreamSessions   StreamType = "sessions"
	StreamOpen       StreamType = "open"
	StreamTCP        StreamType = "tcp"
)

func FromManager(m *resources.Manager) Resources { return managerResources{m} }

type managerResources struct{ m *resources.Manager }

var _ MachineKeeper = managerResources{}

func (r managerResources) Hello(ctx context.Context) HelloInfo {
	h := r.m.Hello(ctx)
	return HelloInfo{StateID: h.StateID, InventorySeq: h.InventorySeq, Degraded: h.Degraded, Capabilities: h.Capabilities}
}

func (r managerResources) Snapshot() (Inventory, bool) {
	s, links, ok := r.m.Inventory()
	return Inventory{StateID: s.StateID, Seq: s.Seq, Items: s.Resources, Grants: s.Grants, AttachedBy: s.AttachedBy, TerminalsLack: s.TerminalsLack,
		AccessRev: s.AccessRev, MachineGrants: s.MachineGrants, Links: links}, ok
}

func (r managerResources) MachineGrant(id, machine string) (protocol.MachineGrant, bool) {
	return r.m.MachineGrant(id, machine)
}
func (r managerResources) HasPort(port int) bool             { return r.m.HasPort(port) }
func (r managerResources) Link(id string) (state.Link, bool) { return r.m.Link(id) }
func (r managerResources) Links() []state.Link               { return r.m.Links() }
func (r managerResources) MachineAccess(id string) (int64, int64, bool) {
	return r.m.MachineAccess(id)
}
func (r managerResources) AccessRev() string { return r.m.AccessRev() }
func (r managerResources) LookForEnds()      { r.m.LookForEnds() }
func (r managerResources) RevokeMachineGrants(ids []string) error {
	return r.m.RevokeMachineGrants(ids)
}
func (r managerResources) SetProven(p resources.Proven) { r.m.SetProven(p) }

func (r managerResources) Share(id string) (protocol.Share, bool) { return r.m.Share(id) }
func (r managerResources) OnSharesChanged(f func())               { r.m.OnSharesChanged(f) }

func (r managerResources) RefuseShares(gone func(string, bool) bool) { r.m.RefuseShares(gone) }

func (r managerResources) RevokeShares(ids []string, cpNow time.Time) error {
	return r.m.RevokeShares(ids, cpNow)
}

func (r managerResources) Changed() <-chan struct{}     { return r.m.Changes() }
func (r managerResources) Exists(ref protocol.Ref) bool { return r.m.ResourceExists(ref) }

func (r managerResources) SetOrigins(suffix string, port int) error {
	return r.m.SetOrigins(resources.Origins{Suffix: suffix, Port: port})
}

func (r managerResources) HelloAck(epoch uint64) error { return r.m.HelloAck(epoch) }

func (r managerResources) PolicyRevoke(epoch uint64, ids []string, cpNow time.Time) error {
	return r.m.PolicyRevoke(epoch, ids, cpNow)
}

func (r managerResources) OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies, follow bool) (TerminalStream, error) {
	s, err := r.m.OpenTerminalStream(ctx, l, ref, provider.AttachMode(mode), cols, rows, copies, follow)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (r managerResources) OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error) {
	// No client address, so the upstream never sees an X-Forwarded-For.
	u, err := r.m.OpenAppStream(ctx, l, ref, netip.Addr{})
	if err != nil {
		return nil, err
	}
	return u, nil
}

func (r managerResources) OpenServiceStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (ServiceStream, error) {
	s, err := r.m.OpenServiceStream(ctx, l, ref)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (r managerResources) Ran(op protocol.VerifiedOperation) bool { return r.m.Ran(op) }

func (r managerResources) ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int) wire.OperationReply {
	return r.m.ApplyOperation(ctx, op, version).Reply()
}

func (r managerResources) OpenFile(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session, into, folder, name string, size int64) (FileWrite, error) {
	w, err := r.m.OpenFile(ctx, l, ref, session, resources.FileInto(into), folder, name, size)
	if err != nil {
		return nil, err
	}
	return w, nil
}

func (r managerResources) TerminalFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session string) (string, string, error) {
	return r.m.TerminalFolder(ctx, l, ref, session)
}

func (r managerResources) ListFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string) ([]byte, error) {
	fl, err := r.m.ListFolder(ctx, l, ref, path)
	if err != nil {
		return nil, err
	}
	return fl.JSON(), nil
}

func (r managerResources) HasAgents() bool { return r.m.HasAgents() }

func (r managerResources) OpenAgent(l *protocol.ConnectionLease, ref protocol.Ref, key, epoch string, seq uint64) (AgentRead, error) {
	s, err := r.m.OpenAgent(l, ref, key, epoch, seq)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (r managerResources) OpenSessions(l *protocol.ConnectionLease, ref protocol.Ref, every bool) (SessionsRead, error) {
	s, err := r.m.OpenSessions(l, ref, every)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (r managerResources) HasOpens() bool { return r.m.HasOpens() }

func (r managerResources) OpenOpens(l *protocol.ConnectionLease, ref protocol.Ref) (OpensRead, error) {
	p, err := r.m.OpenOpens(l, ref)
	if err != nil {
		return nil, err
	}
	return p, nil
}

func (r managerResources) OpenRead(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string, whole bool) (FileRead, error) {
	f, err := r.m.OpenRead(ctx, l, ref, path, whole)
	if err != nil {
		return nil, err
	}
	return f, nil
}

func (r managerResources) HasAgentSetup() bool { return r.m.HasAgentSetup() }

func (r managerResources) AgentSetup(l *protocol.ConnectionLease, ref protocol.Ref, agent, do, digest string) ([]byte, error) {
	return r.m.AgentSetup(l, ref, agent, do, digest)
}
