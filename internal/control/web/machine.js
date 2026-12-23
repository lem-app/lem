// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The page of a connection to a machine with no terminal open in the dashboard (machine.html). It
// speaks the terminal frame's protocol, holds its connection to the same permit, and opens only
// the streams of a whole machine that the dashboard asks for: the live agent sessions. It opens
// no terminal, takes no keys and draws nothing.

import { SessionsStream } from './agent-sessions.js';
import { ResourceFrame } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX } from './lem-config.js';

export function machineFrame({ win, rtc, config }) {
    let sessions = null;
    const frame = new ResourceFrame({
        kind: 'terminal',
        win,
        rtc,
        // The dashboard's alone: a tab of its own shows one resource and no list, so its shell is
        // no parent of this page.
        config: { ...config, ownTab: '' },
        hooks: {
            onSessionsAsk: (on, panes) => sessions.want(on, panes),
            onSession: (s) => sessions.connect(s.swsp),
            onSessionEnd: () => sessions.disconnect(),
            onStreamFrame: (f) => sessions.onFrame(f),
            onStreamReset: (id, why, code) => sessions.onReset(id, code),
        },
    });
    sessions = new SessionsStream({ resource: () => frame.resourceId, post: (m) => frame.post(m) });
    return frame;
}

if (typeof window !== 'undefined' && location.pathname === '/__bb/machine') {
    machineFrame({
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD },
    }).start();
}
