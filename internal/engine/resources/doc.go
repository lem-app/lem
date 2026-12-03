// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Package resources is the resource side of the Lem engine (ADR-0004):
// everything behind the transport's question "may this stream open on
// this resource?", and every mutation. The transport side (enrollment, the
// control channel, permit verification, WebRTC, the SWSP stream router)
// calls the Manager and nothing else here: the providers (tmux, the
// attach adapter, the loopback upstream) are under internal/, so the
// Manager's admission is the only way to a terminal or an upstream, and its
// entry points take only values the verifier made (*ConnectionLease,
// VerifiedOperation).
//
// # Wiring (the integration task)
//
//	dir, _ := state.DefaultDir()
//	if err := state.CheckDir(dir, os.Geteuid()); err != nil { exit non-zero }   // T36
//	store, opened, err := state.Open(dir, keyMaterialPresent, time.Now())
//	var v *protocol.PermitVerifier
//	m, err := resources.New(ctx, resources.Config{
//		MachineID: enrolled.MachineID,
//		Owner:     enrolled.Owner,               // the same Principal as VerifierConfig.Owner
//		CPNow:     func() (time.Time, bool) { return v.CPNow() },
//		Store:     store, Opened: opened, Journal: state.OpenJournal(dir),
//		EngineUID:  uint32(os.Getuid()),          // tmux and its socket default to PATH and %t/lem-tmux/tmux.sock
//	})                                           // Origins: from each hello_ack, through SetOrigins
//	v, err = protocol.NewPermitVerifier(protocol.VerifierConfig{
//		..., Policy: store, Resources: m.ResourceExists, Named: m.ResourceNamed, Replay: m.OperationReplay, Clock: protocol.SystemClock(),
//	})
//	go m.Run(ctx)
//
// # Control channel
//
//   - hello: Manager.Hello gives state_id, inventory_seq, degraded and
//     capabilities.
//   - hello_ack: Manager.SetOrigins(origin_suffix, origin_port), then
//     Manager.HelloAck(policy_epoch), then v.PolicyChanged(). HelloAck only
//     ever raises the persisted epoch (T31).
//   - policy.revoke: Manager.PolicyRevoke(epoch, permit_ids, cpNow), then
//     v.PolicyChanged(); the verifier closes the affected leases, whose
//     Done() closes every stream opened under them (T32).
//   - inventory.snapshot: send Manager.Snapshot after hello and whenever
//     Manager.Changes() fires (already debounced to 1 s).
//   - inventory.ack: nothing to call. No control-plane message changes
//     local state except an admitted operation (§6.3, T34).
//   - operation.request: op, err := v.VerifyOperationRequest(permit,
//     requestBytes). On err send RefusedResult(envelopeID, err). Otherwise
//     o := m.ApplyOperation(ctx, op, sendAccepted) and send
//     o.Result(envelopeID). A resend of a finished stop or delete passes
//     the verifier through Replay and returns the existing operation.
//
// # Streams (one call per admitted SYN)
//
//   - Both stream methods take the *protocol.ConnectionLease that
//     VerifyConnection returned for this connection, after AcceptAnswer and
//     CheckPeerCertificate; anything else grants nothing.
//   - type "terminal" {resource, mode, cols, rows}: OpenTerminalStream
//     returns a *TerminalStream: Read gives output, Write sends input,
//     Resize sets the PTY size, and Close is what a FIN, a reset, or the
//     end of the stream must call (it SIGHUPs and reaps the attach
//     client). The engine itself closes it on lease end or revocation and
//     on terminal.stop. Done() tells the router when to send its FIN.
//   - type "http" or "websocket" (or no type) {resource, ...}:
//     OpenAppStream returns an *AppUpstream. For http, build an
//     *http.Request from {method, pathname, headers, body} and call
//     RoundTrip: never wrap it in an http.Client, which would follow
//     redirects. For websocket call DialWebSocket(ctx, path, query,
//     headers) and relay frames; the selected subprotocol is
//     conn.Subprotocol(). Close it when the stream ends. A
//     foreign_listener error is a 502 for the browser, permission_denied
//     (the Origin rule refused an unsafe request or an upgrade) a 403.
//   - A SYN with no resource, a resource of the other kind, or anything
//     the grant does not cover gets the error NotFound(): the reset must
//     be built from its Code and Message only, so every refusal is
//     byte-identical (T1). Codes other than not_found are for the owner.
//
// The SWSP framing of terminals and of HTTP/WebSocket onto streams is the
// integration task's: the fork's HTTP/WebSocket handlers carry the
// dynamic-target, probe and redirect logic ADR-0004 §4.2 deletes, and do
// not fit behind this package.
package resources
