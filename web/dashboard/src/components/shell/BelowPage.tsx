// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useOverhang } from '@/lib/viewport';

// Beside a fixed shell that reaches below the viewport. WebKit on iOS cuts what is fixed at the end
// of the document or of the viewport, whichever is lower (WKContentView's updateFixedClippingView),
// so the document is as long as the shell. Absolute, because the body clips what is in its flow.
export function BelowPage() {
  const over = useOverhang();
  if (over === 0) return null;
  return (
    <div
      aria-hidden="true"
      className="invisible absolute top-0 w-px"
      style={{ height: `calc(100lvh + ${over}px)` }}
    />
  );
}
