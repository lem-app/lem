// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Types for lem-wire.js, for the dashboard (web/dashboard). Values come
// back as `unknown`: the caller narrows them to its own types only after
// validate/validateText accepted them.

/** A contract as schema.json (or FRAME_CONTRACT) holds it. Opaque here. */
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
export declare function validateFrameMessage(value: unknown): string;
export declare function sanitizeText(s: string, maxBytes: number): string;
/** Why s is not an app path (init.path: the frame contract's pattern), or null. */
export declare function appFirstPath(path: string | undefined, origin: string): string;
export declare function appPathError(s: string): string | null;

export interface ExpectedSender {
    source: MessageEventSource | null;
    origin: string;
}
export declare function acceptFrameEvent(event: MessageEvent, expected: ExpectedSender): string;

export declare function iceCandidateInit(candidate: string): { candidate: string; sdpMid: '0'; sdpMLineIndex: 0 };
