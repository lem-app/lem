// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { IconDefaults } from '@lem/design-system/react/icons';
import type { Preview } from '@storybook/react-vite';
import '../catalog.css';

const preview: Preview = {
  decorators: [
    (Story) => (
      <IconDefaults>
        <Story />
      </IconDefaults>
    ),
  ],
  parameters: { backgrounds: { disabled: true } },
};

export default preview;
