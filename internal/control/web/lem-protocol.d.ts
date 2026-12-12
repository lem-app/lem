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

// Types for lem-protocol.js, for the dashboard (web/dashboard), which uses
// the module as is.

export declare class ProtocolError extends Error {}

export declare const DOMAIN_CONNECT_HOST: string;
export declare function encodeDomain(tag: string): Uint8Array;
export declare function encodeStr16(s: string): Uint8Array;
export declare function validateOrigin(s: string): void;
export declare function decodeBase64Url(s: string): Uint8Array;
export declare function encodeBase64Url(bytes: Uint8Array): string;
export declare function parseSdpFingerprint(sdp: string): Uint8Array;
export declare function bytesEqual(a: Uint8Array, b: Uint8Array): boolean;
export declare function x5tS256(fp: Uint8Array): string;
export declare function permitHash(permit: string): Promise<Uint8Array>;
export declare function encodeHostProof(m: {
    cpOrigin: string;
    cid: string;
    machineId: string;
    keyVersion: number;
    permitHash: Uint8Array;
    hostFingerprint: Uint8Array;
}): Uint8Array;
export declare function verifyEd25519(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): Promise<boolean>;
export declare function humanFingerprint(pub: Uint8Array): Promise<string>;

export interface OfferCheck {
    cpOrigin: string;
    cid: string;
    machineId: string;
    keyVersion: number;
    permit: string;
    hostKey: string;
    proof: string;
    offerSdp: string;
}

/** Resolves to fp_H; rejects with ProtocolError('host identity check failed'). */
export declare function verifyOffer(check: OfferCheck): Promise<Uint8Array>;
