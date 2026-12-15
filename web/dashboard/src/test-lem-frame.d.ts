// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one function of the resource frame that a dashboard test reads: the frame's module has no
// types of its own, and the dashboard itself never imports it.
declare module '@lem/runtime/lem-frame.js' {
  interface Server {
    urls: string[];
    username?: string;
    credential?: string;
  }
  export function iceServersFor(
    servers: Server[],
    relay: boolean,
    tier: number,
  ): { servers: Server[]; tier: number };
}
