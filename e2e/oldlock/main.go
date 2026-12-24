// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// oldlock makes a lock as they were before passkeys had names, for the account a machine is enrolled in:
// old-lock.json, what a machine that has it keeps on disk, and old-lock-passkey.json, its passkey with
// the private key, as Chromium's virtual authenticator takes one. No page makes such a lock any more.
//
//	lem-oldlock <the machine's enrollment.json> <the directory to write to>
package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "oldlock: an enrollment.json and a directory")
		os.Exit(2)
	}
	if err := write(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, "oldlock:", err)
		os.Exit(1)
	}
}

func write(enrollment, dir string) error {
	b, err := os.ReadFile(enrollment)
	if err != nil {
		return err
	}
	var e struct {
		Owner struct {
			Sub string `json:"sub"`
		} `json:"owner"`
	}
	if err := json.Unmarshal(b, &e); err != nil || e.Owner.Sub == "" {
		return fmt.Errorf("%s names no account: %v", enrollment, err)
	}
	p, now := locktest.NewPasskey(), time.Now()
	l := locktest.New(e.Owner.Sub, p, locktest.NewBrowser(), now.Add(-time.Hour), time.Minute)
	b64, head := protocol.EncodeBase64URL, l.Head()
	content, err := json.Marshal(struct {
		Ended []string `json:"ended"`
		// Past any that a machine just added has: it makes a new secret, as when Lock is turned on.
		SecretEpoch uint32 `json:"secret_epoch"`
		Chain       any    `json:"chain"`
	}{[]string{}, 100, struct {
		LockID  string   `json:"lock_id"`
		Genesis string   `json:"genesis"`
		First   string   `json:"first"`
		Changes []string `json:"changes"`
		Head    string   `json:"head"`
		Since   int64    `json:"since"`
	}{b64(l.ID[:]), b64(l.Genesis), locktest.Text(l.First), []string{}, b64(head[:]), now.Unix()}})
	if err != nil {
		return err
	}
	sum := sha256.Sum256(content)
	id, key, err := p.Credential()
	if err != nil {
		return err
	}
	std := base64.StdEncoding.EncodeToString
	passkey, err := json.Marshal(map[string]any{"credentialId": std(id), "isResidentCredential": true, "rpId": locktest.RPID,
		"privateKey": std(key), "userHandle": std(l.ID[:]), "signCount": 1, "backupEligibility": true, "backupState": true})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "old-lock-passkey.json"), passkey, 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "old-lock.json"), fmt.Appendf(nil, `{"schema":1,"sha256":%q,"content":%s}`, b64(sum[:]), content), 0o644)
}
