// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package probe

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The browser a person signs in with: the run's one fixed browser of theirs, the one the
// browser suite seeds its contexts with (e2e/devseed), so a machine linked by either admits both.
var (
	devMu   sync.Mutex
	devices = map[string]*devicetest.Device{}
)

func DeviceOf(sub string) *devicetest.Device {
	devMu.Lock()
	defer devMu.Unlock()
	d, ok := devices[sub]
	if !ok {
		d = devicetest.Fixture(sub)
		devices[sub] = d
	}
	return d
}

// A row of the pins file the enroll phase writes from its page's IndexedDB, as the dashboard
// stores it.
type PinRow struct {
	User       string `json:"user"`
	Machine    string `json:"machine"`
	Pub        string `json:"pub"`
	KeyVersion uint32 `json:"key_version"`
	Hostname   string `json:"hostname"`
}

func (tp Topology) PinsFile() string { return filepath.Join(tp.Logs, "device-pins.json") }

// LoadPins pins every machine the file names; none when there is no file yet.
func (tp Topology) LoadPins() ([]PinRow, error) {
	raw, err := os.ReadFile(tp.PinsFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var rows []PinRow
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, fmt.Errorf("%s: %w", tp.PinsFile(), err)
	}
	for _, r := range rows {
		pub, err := protocol.DecodeBase64URL(r.Pub)
		if err != nil || len(pub) != 32 {
			return nil, fmt.Errorf("%s: machine %s: a key of %d bytes", tp.PinsFile(), r.Machine, len(pub))
		}
		Pin(protocol.MachineKeys{Pub: [32]byte(pub), MachineID: r.Machine, KeyVersion: r.KeyVersion})
	}
	return rows, nil
}

func (tp Topology) SavePins(rows []PinRow) error {
	raw, err := json.MarshalIndent(rows, "", "  ")
	if err != nil {
		return err
	}
	tmp := tp.PinsFile() + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o666); err != nil {
		return err
	}
	return os.Rename(tmp, tp.PinsFile())
}

func Pinned(machineID string) bool {
	pinMu.Lock()
	defer pinMu.Unlock()
	_, ok := pins[machineID]
	return ok
}

// LinkMachine is the Link this machine ceremony with this browser's key, the browser side
// played here, for a machine enrolled without this browser (a topology kept from another run):
// the harness has machine name (a, b or c) run the token's lem approve line, unattended for
// this key only, and this side answers the machine's hello. The machine is pinned once it
// approved.
func (b *Browser) LinkMachine(name string) (PinRow, error) {
	var rid, secret [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(secret[:])
	ls, err := protocol.NewLinkSecret(rid, secret)
	if err != nil {
		return PinRow{}, err
	}
	ridS := protocol.EncodeBase64URL(rid[:])
	if st, body := b.APIRaw(http.MethodPost, "/v1/links", mustJSONLink(wire.LinkOpenRequest{RID: ridS})); st != http.StatusNoContent {
		return PinRow{}, fmt.Errorf("POST /v1/links: %d %s", st, body)
	}
	d := DeviceOf(b.Sub)
	asked := make(chan error, 1)
	go func() {
		asked <- b.Top.AskErr(fmt.Sprintf("approve %s %s %s", name, protocol.EncodeBase64URL(d.ID[:]), protocol.LinkToken(rid, secret)), 3*time.Minute)
	}()
	keys, mk, host, err := b.machineHello(ls, ridS, asked)
	if err != nil {
		return PinRow{}, fmt.Errorf("machine %s: %w", name, err)
	}
	reply, err := ls.Reply(keys, "Lem probe", d.ID, d.Chain)
	if err != nil {
		return PinRow{}, err
	}
	if err := b.sendReply(ridS, reply); err != nil {
		return PinRow{}, err
	}
	if err := <-asked; err != nil {
		return PinRow{}, fmt.Errorf("lem approve on machine %s: %w", name, err)
	}
	Pin(mk)
	return PinRow{User: b.UserID, Machine: mk.MachineID, Pub: protocol.EncodeBase64URL(mk.Pub[:]), KeyVersion: mk.KeyVersion, Hostname: host}, nil
}

// EnrolMachine adds machine name (a, b or c) as the dashboard's Add machine does: this browser
// opens a line, the machine's lem enroll runs with its token and no terminal
// (e2e/config/machine-engine.sh, unattended), and this side claims the machine and names the
// enrollment in its reply. The machine is pinned to this browser as it enrols.
func (b *Browser) EnrolMachine(name, alias string) (PinRow, error) {
	var rid, secret [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(secret[:])
	ls, err := protocol.NewLinkSecret(rid, secret)
	if err != nil {
		return PinRow{}, err
	}
	ridS := protocol.EncodeBase64URL(rid[:])
	if st, body := b.APIRaw(http.MethodPost, "/v1/links", mustJSONLink(wire.LinkOpenRequest{RID: ridS, Enrol: true})); st != http.StatusNoContent {
		return PinRow{}, fmt.Errorf("POST /v1/links: %d %s", st, body)
	}
	if err := b.Top.HandLine(name, protocol.LinkToken(rid, secret), 2*time.Minute); err != nil {
		return PinRow{}, err
	}
	return b.enrol(ls, ridS, alias)
}

// AddShown adds the machine whose lem enroll showed link (e2e/config/machine-engine.sh,
// interactive), as the dashboard's /add page does once the person says Add.
func (b *Browser) AddShown(link, alias string) (PinRow, error) {
	k, ok := strings.CutPrefix(link, b.Top.CP+protocol.LinkAddPath+"#k=")
	raw, err := protocol.DecodeBase64URL(k)
	if !ok || err != nil || len(raw) != 32 {
		return PinRow{}, fmt.Errorf("not a link of this control plane: %q", link)
	}
	ls, err := protocol.NewShownLinkSecret([16]byte(raw[:16]), [16]byte(raw[16:]))
	if err != nil {
		return PinRow{}, err
	}
	return b.enrol(ls, protocol.EncodeBase64URL(raw[:16]), alias)
}

func (b *Browser) enrol(ls protocol.LinkSecret, ridS, alias string) (PinRow, error) {
	keys, mk, host, err := b.machineHello(ls, ridS, nil)
	if err != nil {
		return PinRow{}, err
	}
	if !mk.Enrolling() {
		return PinRow{}, fmt.Errorf("the hello of %s is no enrolling machine's", host)
	}
	_, me := b.Me()
	var claim wire.LinkClaimResponse
	if st, c := b.API(http.MethodPost, "/v1/links/"+url.PathEscape(ridS)+"/claim",
		&wire.LinkClaimRequest{TenantID: me.Tenant.ID, Alias: alias}, "link.claim.response", &claim); st != http.StatusOK {
		return PinRow{}, fmt.Errorf("POST /v1/links/{rid}/claim: %d %s", st, c)
	}
	d := DeviceOf(b.Sub)
	reply, err := ls.EnrolReply(keys, "Lem probe", d.ID, d.Chain, protocol.LinkEnrol{
		MachineID: claim.MachineID, KeyVersion: claim.KeyVersion, Owner: me.User.ID, Tenant: me.Tenant.ID,
	})
	if err != nil {
		return PinRow{}, err
	}
	if err := b.sendReply(ridS, reply); err != nil {
		return PinRow{}, err
	}
	mk.MachineID, mk.KeyVersion = claim.MachineID, claim.KeyVersion
	Pin(mk)
	return PinRow{User: b.UserID, Machine: mk.MachineID, Pub: protocol.EncodeBase64URL(mk.Pub[:]), KeyVersion: mk.KeyVersion, Hostname: host}, nil
}

// The machine's first message on rid, checked against the secret; ended, when it is not nil,
// says the machine's side stopped before it came.
func (b *Browser) machineHello(ls protocol.LinkSecret, ridS string, ended <-chan error) ([]byte, protocol.MachineKeys, string, error) {
	var hello wire.LinkHelloResponse
	deadline := time.Now().Add(2 * time.Minute)
	for {
		hdr := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"}}
		resp, raw := b.Raw(http.MethodGet, b.Top.CP+"/v1/links/"+url.PathEscape(ridS), nil, hdr)
		if resp.StatusCode == http.StatusOK {
			v, err := wire.Decode(wire.ChanHTTP, "link.hello.response", raw)
			if err != nil {
				return nil, protocol.MachineKeys{}, "", fmt.Errorf("the machine's hello: %v (%s)", err, raw)
			}
			hello = *v.(*wire.LinkHelloResponse)
			break
		}
		if resp.StatusCode != http.StatusNoContent {
			return nil, protocol.MachineKeys{}, "", fmt.Errorf("GET /v1/links/{rid}: %d %s", resp.StatusCode, raw)
		}
		select {
		case err := <-ended:
			return nil, protocol.MachineKeys{}, "", fmt.Errorf("the machine's side ended before its hello: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			return nil, protocol.MachineKeys{}, "", errors.New("no hello from the machine")
		}
		time.Sleep(250 * time.Millisecond)
	}
	keys, e1 := protocol.DecodeBase64URL(hello.Keys)
	mac, e2 := protocol.DecodeBase64URL(hello.MAC)
	sealed, e3 := protocol.DecodeBase64URL(hello.Sealed)
	if err := errors.Join(e1, e2, e3); err != nil {
		return nil, protocol.MachineKeys{}, "", err
	}
	mk, host, err := ls.OpenMachineHello(protocol.LinkHello{Kind: hello.Kind, Keys: keys, MAC: mac, Sealed: sealed})
	if err != nil {
		return nil, protocol.MachineKeys{}, "", fmt.Errorf("the machine's hello: %w", err)
	}
	return keys, mk, host, nil
}

func (b *Browser) sendReply(ridS string, reply protocol.LinkReply) error {
	body := mustJSONLink(wire.LinkReplyRequest{MAC: protocol.EncodeBase64URL(reply.MAC), Sealed: protocol.EncodeBase64URL(reply.Sealed)})
	if st, raw := b.APIRaw(http.MethodPost, "/v1/links/"+url.PathEscape(ridS)+"/reply", body); st != http.StatusNoContent {
		return fmt.Errorf("POST /v1/links/{rid}/reply: %d %s", st, raw)
	}
	return nil
}

func mustJSONLink(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}
