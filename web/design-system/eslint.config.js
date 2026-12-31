// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist', '**/dist-admin', '**/node_modules'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.strict],
    languageOptions: { ecmaVersion: 2023, globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // Named, not the recommended set: that adds the React Compiler's rules, and nothing here is
      // compiled by it.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      // One icon set: Phosphor, as on lem.gg (react/icons.tsx).
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'lucide-react', message: 'Icons are Phosphor (@phosphor-icons/react), as on lem.gg.' },
          ],
          patterns: [
            {
              group: ['lucide-react/*', 'lucide', 'lucide/*', '@lucide/*'],
              message: 'Icons are Phosphor (@phosphor-icons/react), as on lem.gg.',
            },
          ],
        },
      ],
      // The dashboard's build keeps only these weights' paths (its vite.config.ts).
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='weight']:not(:has(Literal[value=/^(bold|regular)$/]))",
          message:
            'An icon is weight="bold" (the default) or weight="regular" (20 to 24 px): react/icons.tsx in the design system.',
        },
      ],
    },
  },
);
