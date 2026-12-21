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
	// The machine's secret, which its operations are sealed under.
	KM string `json:"km,omitempty"`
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
		if r.KM != "" {
			km, err := protocol.DecodeBase64URL(r.KM)
			if err != nil || len(km) != protocol.MachineSecretLen {
				return nil, fmt.Errorf("%s: machine %s: a secret of %d bytes", tp.PinsFile(), r.Machine, len(km))
			}
			PinSecret(r.Machine, protocol.MachineSecret(km))
		}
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
// played here: the harness has machine name (a, b or c) run the token's lem approve line,
// unattended for this key only, and this side answers the machine's hello. The machine is
// pinned once it approved.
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
	var hello wire.LinkHelloResponse
	deadline := time.Now().Add(2 * time.Minute)
	for {
		hdr := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"}}
		resp, raw := b.Raw(http.MethodGet, b.Top.CP+"/v1/links/"+url.PathEscape(ridS), nil, hdr)
		if resp.StatusCode == http.StatusOK {
			v, err := wire.Decode(wire.ChanHTTP, "link.hello.response", raw)
			if err != nil {
				return PinRow{}, fmt.Errorf("the machine's hello: %v (%s)", err, raw)
			}
			hello = *v.(*wire.LinkHelloResponse)
			break
		}
		if resp.StatusCode != http.StatusNoContent {
			return PinRow{}, fmt.Errorf("GET /v1/links/{rid}: %d %s", resp.StatusCode, raw)
		}
		select {
		case err := <-asked:
			return PinRow{}, fmt.Errorf("lem approve on machine %s ended before its hello: %v", name, err)
		default:
		}
		if time.Now().After(deadline) {
			return PinRow{}, fmt.Errorf("no hello from machine %s", name)
		}
		time.Sleep(250 * time.Millisecond)
	}
	keys, e1 := protocol.DecodeBase64URL(hello.Keys)
	mac, e2 := protocol.DecodeBase64URL(hello.MAC)
	sealed, e3 := protocol.DecodeBase64URL(hello.Sealed)
	if err := errors.Join(e1, e2, e3); err != nil {
		return PinRow{}, err
	}
	lm, err := ls.OpenMachineHello(protocol.LinkHello{Kind: hello.Kind, Keys: keys, MAC: mac, Sealed: sealed})
	mk, host := lm.Keys, lm.Hostname
	if err != nil {
		return PinRow{}, fmt.Errorf("the machine's hello: %w", err)
	}
	reply, err := ls.Reply(keys, "Lem probe", d.ID, d.Chain)
	if err != nil {
		return PinRow{}, err
	}
	body := mustJSONLink(wire.LinkReplyRequest{MAC: protocol.EncodeBase64URL(reply.MAC), Sealed: protocol.EncodeBase64URL(reply.Sealed)})
	if st, raw := b.APIRaw(http.MethodPost, "/v1/links/"+url.PathEscape(ridS)+"/reply", body); st != http.StatusNoContent {
		return PinRow{}, fmt.Errorf("POST /v1/links/{rid}/reply: %d %s", st, raw)
	}
	if err := <-asked; err != nil {
		return PinRow{}, fmt.Errorf("lem approve on machine %s: %w", name, err)
	}
	Pin(mk)
	PinSecret(mk.MachineID, lm.Secret)
	return PinRow{User: b.UserID, Machine: mk.MachineID, Pub: protocol.EncodeBase64URL(mk.Pub[:]), KeyVersion: mk.KeyVersion, Hostname: host,
		KM: protocol.EncodeBase64URL(lm.Secret[:])}, nil
}

func mustJSONLink(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}
