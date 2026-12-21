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
	"strings"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What adding a machine gave: its id and the name it gave itself in its hello.
type Added struct {
	Machine  string
	Hostname string
}

// EnrolMachine adds machine name (a, b or c) as the dashboard's Add machine does: this browser
// opens a line, the machine's lem enroll runs with its token and no terminal
// (e2e/config/machine-engine.sh, unattended), and this side claims the machine and names the
// enrollment in its reply.
func (b *Browser) EnrolMachine(name, alias string) (Added, error) {
	var rid, secret [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(secret[:])
	ls, err := protocol.NewLinkSecret(rid, secret)
	if err != nil {
		return Added{}, err
	}
	ridS := protocol.EncodeBase64URL(rid[:])
	if st, body := b.APIRaw(http.MethodPost, "/v1/links", mustJSONLink(wire.LinkOpenRequest{RID: ridS})); st != http.StatusNoContent {
		return Added{}, fmt.Errorf("POST /v1/links: %d %s", st, body)
	}
	if err := b.Top.HandLine(name, protocol.LinkToken(rid, secret), 2*time.Minute); err != nil {
		return Added{}, err
	}
	return b.enrol(ls, ridS, alias)
}

// AddShown adds the machine whose lem enroll showed link (e2e/config/machine-engine.sh,
// interactive), as the dashboard's /add page does once the person says Add.
func (b *Browser) AddShown(link, alias string) (Added, error) {
	k, ok := strings.CutPrefix(link, b.Top.CP+protocol.LinkAddPath+"#k=")
	raw, err := protocol.DecodeBase64URL(k)
	if !ok || err != nil || len(raw) != 32 {
		return Added{}, fmt.Errorf("not a link of this control plane: %q", link)
	}
	ls, err := protocol.NewShownLinkSecret([16]byte(raw[:16]), [16]byte(raw[16:]))
	if err != nil {
		return Added{}, err
	}
	return b.enrol(ls, protocol.EncodeBase64URL(raw[:16]), alias)
}

func (b *Browser) enrol(ls protocol.LinkSecret, ridS, alias string) (Added, error) {
	keys, mk, host, err := b.machineHello(ls, ridS)
	if err != nil {
		return Added{}, err
	}
	if !mk.Enrolling() {
		return Added{}, fmt.Errorf("the hello of %s is no enrolling machine's", host)
	}
	_, me := b.Me()
	var claim wire.LinkClaimResponse
	if st, c := b.API(http.MethodPost, "/v1/links/"+url.PathEscape(ridS)+"/claim",
		&wire.LinkClaimRequest{TenantID: me.Tenant.ID, Alias: alias}, "link.claim.response", &claim); st != http.StatusOK {
		return Added{}, fmt.Errorf("POST /v1/links/{rid}/claim: %d %s", st, c)
	}
	reply, err := ls.EnrolReply(keys, "Lem probe", protocol.LinkEnrol{
		MachineID: claim.MachineID, KeyVersion: claim.KeyVersion, Owner: me.User.ID, Tenant: me.Tenant.ID,
	})
	if err != nil {
		return Added{}, err
	}
	if err := b.sendReply(ridS, reply); err != nil {
		return Added{}, err
	}
	return Added{Machine: claim.MachineID, Hostname: host}, nil
}

// The machine's first message on rid, checked against the secret.
func (b *Browser) machineHello(ls protocol.LinkSecret, ridS string) ([]byte, protocol.MachineKeys, string, error) {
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
