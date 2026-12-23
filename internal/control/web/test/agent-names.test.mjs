// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNKNOWN_AGENT, agentNames } from '../agent-names.js';

test('an agent Lem knows has its name, and any other id is never shown', () => {
    assert.deepEqual(['claude-code', 'opencode', 'pi'].map((id) => Object.values(agentNames(id))),
        [['Claude Code', 'Claude'], ['OpenCode', 'OpenCode'], ['Pi', 'Pi']]);
    for (const id of ['', 'constructor', '__proto__', 'PI', 'pi ', 'Your bank', undefined, null, {}]) assert.equal(agentNames(id), UNKNOWN_AGENT);
});
