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
export declare function resourceOrigin(ids: OriginIds, suffix: string, port: string): Promise<string>;
export declare function isOriginHost(host: string, suffix: string): boolean;
