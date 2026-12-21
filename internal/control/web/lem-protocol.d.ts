// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
    rosterSeq: number;
    rosterHead: Uint8Array;
}): Uint8Array;
export declare function verifyEd25519(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): Promise<boolean>;
export declare function isStrictPoint(b: Uint8Array): boolean;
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
    /** The offer's rs and rh: the roster head hp covers. */
    rosterSeq: number | undefined;
    rosterHead: string | undefined;
}

export declare function verifyOffer(check: OfferCheck): Promise<Uint8Array>;
