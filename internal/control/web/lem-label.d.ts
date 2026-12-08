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

// Types for lem-label.js, for the dashboard (web/dashboard).

export interface OriginIds {
    cpOrigin: string;
    userId: string;
    machineId: string;
    resourceId: string;
}

export declare const DOMAIN_ORIGIN: string;
export declare const CORE_LENGTH: number;
export declare function prefixFor(resourceId: string): 'a' | 'r';
export declare function originCore(ids: OriginIds): Promise<string>;
export declare function originHost(ids: OriginIds, suffix: string): Promise<string>;
export declare function labelOrigin(kind: 'a' | 'r' | 't', core: string, suffix: string, port: string): string;
export declare function resourceOrigin(ids: OriginIds, suffix: string, port: string): Promise<string>;
export declare function isOriginHost(host: string, suffix: string): boolean;

/** Where a resource frame is: its own location's parts. */
export interface FrameLocation {
    hostname: string;
    port: string;
    protocol: string;
}
/** ADR-0014 §3.2: https://t<own core>.<suffix>[:port] for an a or r host, else null. */
export declare function tabOrigin(loc: FrameLocation, suffix: string, port: string): string | null;
/** The parent origins a frame at loc admits: D's, and its tab shell's where ownTab is "on". */
export declare function frameParents(loc: FrameLocation, config: { cpOrigin: string; suffix: string; port: string; ownTab: string }): string[];
