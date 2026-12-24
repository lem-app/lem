// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

export interface AgentNames {
    full: string;
    short: string;
}

export declare const UNKNOWN_AGENT: Readonly<AgentNames>;
export declare function agentNames(id: string): Readonly<AgentNames>;
