// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package enroll

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The request was sent and no answer came: the machine may be out of the account or not.
var ErrUnanswered = errors.New("enroll: no answer")

const leaveTimeout = 20 * time.Second

// Leave removes this machine from the account it is enrolled under, by its own key. The state
// directory then says removed, as after a removal in the dashboard.
func Leave(ctx context.Context, c Config) error {
	e, err := c.Dir.LoadEnrollment()
	if err != nil {
		return err
	}
	key, err := c.Dir.LoadKey()
	if err != nil {
		return err
	}
	c.CPOrigin = e.CPOrigin
	if err := c.defaults(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, leaveTimeout)
	defer cancel()
	path := "/v1/machines/" + url.PathEscape(e.MachineID) + "/leave"
	var start wire.MachineLeaveChallengeResponse
	if err := c.post(ctx, path+"/challenge", nil, http.StatusOK, "machine.leave.challenge.response", &start); err != nil {
		return err
	}
	challenge, err := protocol.DecodeBase64URL(start.Challenge)
	if err != nil {
		return err
	}
	msg, err := protocol.MachineLeave{CPOrigin: e.CPOrigin, MachineID: e.MachineID, KeyVersion: e.KeyVersion,
		Challenge: [32]byte(challenge)}.Encode()
	if err != nil {
		return err
	}
	err = c.post(ctx, path, wire.MachineLeaveRequest{Challenge: start.Challenge, Sig: protocol.EncodeBase64URL(key.Sign(msg))},
		http.StatusNoContent, "", nil)
	var refused *problemError
	if err != nil && !errors.As(err, &refused) {
		return fmt.Errorf("%w: %w", ErrUnanswered, err)
	}
	if err != nil {
		return err
	}
	// The machine is out of the account whether or not this is written: an engine that starts on
	// this state is told so by the control plane, and writes it then.
	_ = c.Dir.MarkRevoked()
	return nil
}
