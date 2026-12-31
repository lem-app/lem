// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    // Its index loads thousands of modules: bundled once, they load as one.
    deps: { optimizer: { client: { enabled: true, include: ['@phosphor-icons/react'] } } },
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
