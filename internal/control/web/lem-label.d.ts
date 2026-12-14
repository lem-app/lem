// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

export interface FrameLocation {
    hostname: string;
    port: string;
    protocol: string;
}
export declare function tabOrigin(loc: FrameLocation, suffix: string, port: string): string | null;
export declare function frameParents(loc: FrameLocation, config: { cpOrigin: string; suffix: string; port: string; ownTab: string }): string[];
