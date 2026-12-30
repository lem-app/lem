// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-terminal-edge. What is
// between a terminal's grid and its pane, on a phone and a desktop.

import { expect, test } from '../lib/fixtures.ts';
import { RES, drawn, hostPrint, open, resourceFrame, setTheme, signIn } from '../lib/rt.ts';
import { shown } from '../lib/screen.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const program = (cols: number, rows: number, [bg, fg, panel]: readonly [string, string, string], bar = bg) => {
  const at = (y: number, x: number, colours: string, text: string) => `\x1b[${y};${x}H\x1b[${colours}m${text}`;
  const w = Math.min(cols - 6, 72);
  const x = Math.floor((cols - w) / 2) + 1;
  const y = Math.floor(rows / 2) - 4;
  return `\x1b[?1049h\x1b[?25l\x1b[${bg};${fg}m\x1b[2J${[0, 1, 2, 3].map((i) => at(y + i, x, `${panel};${fg}`, `  ${['', 'Ask anything', '', 'Build'][i]}`.padEnd(w))).join('')}${at(rows, 1, `${bar};${fg}`, '  ~/project:main'.padEnd(cols))}`;
};
const DARK = ['48;2;10;10;10', '38;2;238;238;238', '48;2;30;30;30'] as const;
const LIGHT = ['48;2;250;250;250', '38;2;30;30;30', '48;2;235;235;235'] as const;
const THEMED = ['49', '39', '100'] as const;

for (const [name, viewport, phone] of [
  ['phone', { width: 390, height: 844 }, true],
  ['desktop', { width: 1280, height: 800 }, false],
] as const) {
  test.describe(name, () => {
    test.use({ viewport, deviceScaleFactor: phone ? 3 : 1, hasTouch: phone, isMobile: phone });
    test(`the edges of a terminal on a ${name}`, async ({ page }) => {
      if (phone) {
        const cdp = await page.context().newCDPSession(page);
        await (cdp.send as (m: string, p: object) => Promise<unknown>)('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
      }
      await signIn(page);
      for (const [shot, theme, colours, bar] of [
        ['dark-program-light-theme', 'Solarized Light', DARK, undefined],
        ['dark-program-bar-light-theme', 'Solarized Light', DARK, '48;2;52;101;164'],
        ['light-program-dark-theme', 'Tokyo Night', LIGHT, undefined],
        ['themed-program', 'Solarized Light', THEMED, undefined],
        ['shell-light-theme', 'Solarized Light', null, undefined],
        ['shell-dark-theme', 'Tokyo Night', null, undefined],
      ] as const) {
        await setTheme(page, theme);
        await open(page, RES.termA);
        const f = await resourceFrame(page, RES.termA);
        await expect(f.locator('.lem-test-rows')).toContainText('$');
        const { cols, rows } = await shown(f);
        await hostPrint(RES.termA, colours === null ? '$ ls\r\nREADME.md  docs  src\r\n$ ' : program(cols, rows, colours, bar));
        await expect(f.locator('.lem-test-rows')).toContainText(colours === null ? 'README.md' : 'project:main');
        await drawn(page);
        await page.screenshot({ path: `${OUT}/${name}-${shot}.png` });
        await hostPrint(RES.termA, '\x1b[0m\x1b[?25h\x1b[?1049l\x1b[2J\x1b[H$ ');
      }
    });
  });
}
