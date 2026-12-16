// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// xterm.js 6 as the terminal frame sets it up (internal/control/web/term.js):
// its options and addons, its scrollback. 'webgl' loads the WebGL addon,
// which the product does only with a GPU; 'dom' is what it draws with here.
const V = '/web/vendor';
const SCRIPTS = [
    `${V}/xterm-6.0.0/lib/xterm.js`,
    `${V}/addon-fit-0.11.0/lib/addon-fit.js`,
    `${V}/addon-webgl-0.19.0/lib/addon-webgl.js`,
    `${V}/addon-search-0.16.0/lib/addon-search.js`,
    `${V}/addon-web-links-0.12.0/lib/addon-web-links.js`,
    `${V}/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js`,
];
let loaded = null;
function load() {
    if (loaded) return loaded;
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = `${V}/xterm-6.0.0/css/xterm.css`;
    document.head.appendChild(css);
    loaded = Promise.all(SCRIPTS.map((src) => new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = false;
        s.onload = res;
        s.onerror = () => rej(new Error(`load ${src}`));
        document.head.appendChild(s);
    })));
    return loaded;
}

export async function create(el, { cols, rows, fontSize, fontFamily, renderer }) {
    await load();
    const H = window.__H;
    /* global Terminal, WebglAddon, SearchAddon, WebLinksAddon, UnicodeGraphemesAddon */
    const term = new Terminal({
        cursorBlink: false, fontFamily, fontSize, scrollback: 5000, convertEol: false, cols, rows,
        macOptionClickForcesSelection: true, allowProposedApi: true,
    });
    term.open(el);
    term.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
    term.unicode.activeVersion = '15-graphemes';
    term.loadAddon(new SearchAddon.SearchAddon());
    term.loadAddon(new WebLinksAddon.WebLinksAddon());
    if (renderer === 'webgl') term.loadAddon(new WebglAddon.WebglAddon());
    term.onRender(() => H.drawn());
    return {
        kind: `xterm-${renderer}`,
        // A message: bytes of output.
        write(msg, idx) {
            term.write(msg, () => {
                H.parsed = Math.max(H.parsed, idx);
            });
        },
        info: () => ({ cols: term.cols, rows: term.rows }),
        dispose: () => term.dispose(),
    };
}
