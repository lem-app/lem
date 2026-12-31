// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

interface IceServer {
    urls: string[];
    username?: string;
    credential?: string;
}

export declare function relayTiers(servers: IceServer[]): [first: IceServer[], fallback: IceServer[]] | null;
export declare function udpAnswers(PC: typeof RTCPeerConnection, servers: IceServer[], ms?: number): Promise<boolean>;
