// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

export interface WireContract {
    readonly version: number;
    readonly max_depth: number;
    readonly types: object;
    readonly channels: object;
}

export declare class WireError extends Error {
    readonly path: string;
}

export declare const FRAME_CONTRACT: WireContract;
export declare function parseStrictJSON(text: string, maxDepth?: number): unknown;
export declare function validate(contract: WireContract, channel: string, name: string | null, value: unknown, version?: number): string;
export declare function validateText(contract: WireContract, channel: string, name: string | null, text: string, version?: number): string;
export declare function validateType(contract: WireContract, typeName: string, value: unknown): string;
export declare function isSessionKey(value: unknown): boolean;
export declare function validateFrameMessage(value: unknown): string;
export declare function sanitizeText(s: string, maxBytes: number): string;
export declare function appFirstPath(path: string | undefined, origin: string, hash?: string): string;
export declare function appTarget(path: string, hash: string | undefined, origin: string): string | null;
export declare function appHashError(s: string): string | null;
export declare function appPathError(s: string): string | null;
export declare const LOOPBACK: RegExp;
export declare function openAddress(text: unknown): { href: string; local: boolean; back?: string } | null;
export declare function returnedAddress(back: string, text: unknown): string | null;

export interface ExpectedSender {
    source: MessageEventSource | null;
    origin: string;
}
export declare function acceptFrameEvent(event: MessageEvent, expected: ExpectedSender): string;

export declare function iceCandidateInit(candidate: string): { candidate: string; sdpMid: '0'; sdpMLineIndex: 0 };
