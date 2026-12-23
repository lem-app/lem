// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MD, markdown } from '../markdown.js';
import { localLink, pathLinks, safeLink } from '../term.js';
import { prettyJson } from '../viewer.js';

// As much of a document as the module may use: anything else throws, as innerHTML would here.
class El {
    constructor(tag) {
        this.tag = tag;
        this.childNodes = [];
        this.attrs = {};
        this.on = {};
    }
    get lastChild() { return this.childNodes[this.childNodes.length - 1]; }
    appendChild(c) {
        // A browser's time for it grows with the square of what is in it.
        assert.ok(this.attrs.dir === undefined, 'filled after its dir was set');
        this.childNodes.push(c);
    }
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); }
    setAttribute(k, v) { this.attrs[k] = v; }
    addEventListener(k, f) { this.on[k] = f; }
    set className(v) { this.attrs.class = v; }
}
const doc = { createElement: (t) => Object.seal(new El(t)), createTextNode: (s) => s };
const link = (u) => localLink(u)?.href ?? safeLink(u);

function make(pieces, opts = {}) {
    const md = markdown({ doc, link, ...opts });
    for (const p of [pieces].flat()) md.append(p);
    return md;
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const html = (n) => (typeof n === 'string' ? esc(n) : `<${n.tag}${Object.entries(n.attrs).filter(([k, v]) => v !== '' && !['dir', 'role', 'tabindex'].includes(k))
    .map(([k, v]) => ` ${k}="${v}"`).join('')}>${n.childNodes.map(html).join('')}</${n.tag}>`);
const out = (t, o) => make(t, o).el.childNodes.map(html).join('');
const all = (n, f = []) => {
    if (typeof n !== 'string') {
        f.push(n);
        n.childNodes.forEach((c) => all(c, f));
    }
    return f;
};
const textOf = (n) => (typeof n === 'string' ? n : n.childNodes.map(textOf).join(''));
const depthOf = (n) => (typeof n === 'string' ? 0 : 1 + Math.max(0, ...n.childNodes.map(depthOf)));

test('the set of Markdown', () => {
    const is = (t, want) => assert.equal(out(t), want, t);
    is('# One #\n## Two\nThree\n---\nFour\n===', '<h1>One</h1><h2>Two</h2><h2>Three</h2><h1>Four</h1>');
    is('a\nb  \nc\\\nd\n\n#tag', '<p>a b  <br></br>c<br></br>d</p><p>#tag</p>');
    is('*a* __b__ ***c*** ~~d~~ **a*b*** snake_case_name 2 * 3 * 4', '<p><em>a</em> <strong>b</strong> <em><strong>c</strong></em> <del>d</del> <strong>a<em>b</em></strong> snake_case_name 2 * 3 * 4</p>');
    is('`a*b*` `` x`y `` `open \\*no\\* &lt;b&gt; &amp;lt;', '<p><code>a*b*</code> <code>x`y</code> `open *no* &lt;b> &amp;lt;</p>');
    is('```js\nif (a) {\n\tb\n}\n```\nend', '<pre><code>if (a) {\n\tb\n}</code></pre><p>end</p>');
    is('    old\n\n      style\n\nend', '<pre><code>old\n\n  style</code></pre><p>end</p>');
    is('> a\n> > b\n\nc', '<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote><p>c</p>');
    is('- a\n  - b\n    more\n- c\n* other', '<ul><li>a<ul><li>b more</li></ul></li><li>c</li></ul><ul><li>other</li></ul>');
    is('3. a\n4. b\n\n5. c', '<ol start="3"><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li></ol>');
    is('1. Do:\n   ```\n   x\n   ```\n2. Next', '<ol><li>Do:<pre><code>x</code></pre></li><li>Next</li></ol>');
    is('- [x] done\n- [ ] not', '<ul><li class="lem-md-task"><span class="lem-md-box" aria-label="Done">\u2611</span>done</li><li class="lem-md-task"><span class="lem-md-box" aria-label="Not done">\u2610</span>not</li></ul>');
    is('a\n\n***\n\nb\n- x', '<p>a</p><hr></hr><p>b</p><ul><li>x</li></ul>');
    is('|a|b\\|c|\n|:-:|--:|\n|1|*2*|extra|\n|3|\ntext', '<div class="lem-md-table"><table><thead><tr><th class="lem-md-center">a</th><th class="lem-md-right">b|c</th></tr></thead>'
        + '<tbody><tr><td class="lem-md-center">1</td><td class="lem-md-right"><em>2</em></td></tr><tr><td class="lem-md-center">3</td></tr></tbody></table></div><p>text</p>');
    is('[a **b**](https://x.example/p_(q) "t") <https://y.example/> see https://z.example/a_b.', '<p><a class="lem-md-link" title="https://x.example/p_(q)">a <strong>b</strong></a> '
        + '<a class="lem-md-link" title="https://y.example/">https://y.example/</a> see <a class="lem-md-link" title="https://z.example/a_b">https://z.example/a_b</a>.</p>');
    is('*open [a](b **c', '<p>*open [a](b **c</p>');
});

// A file the owner opens and an agent's words are both hostile.
test('planted: HTML is text, and no element or attribute but the set’s is made', () => {
    const t = '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a>\n\n<svg/onload=alert(1)>\n'
        + '![p](https://evil.example/p.png) [l](https://a.example/)\n\n- [x] a\n\n|a|\n|-|\n|b|\n\n```"><img src=x>\nc\n```\n3) x';
    const md = make(t);
    assert.ok(textOf(md.el).includes('<script>alert(1)</script>'));
    assert.ok(textOf(md.el).includes('<img src=x onerror=alert(1)>'));
    const tags = new Set(['div', 'p', 'ul', 'ol', 'li', 'span', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'a']);
    const attrs = new Set(['class', 'dir', 'role', 'aria-label', 'tabindex', 'title', 'start']);
    for (const n of all(md.el)) {
        assert.ok(tags.has(n.tag), n.tag);
        for (const k of Object.keys(n.attrs)) assert.ok(attrs.has(k), `${n.tag} ${k}`);
    }
    // Nor does the module name a way to make one from text, or to navigate.
    const code = readFileSync(new URL('../markdown.js', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacent|DOMParser|createContextualFragment|document\.write|\.(?:src|srcset|style)\s*=|\.href\b|window\.|location/);
});

test('planted: only an address the caller allows is a link; another is shown, as text', () => {
    for (const to of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', '&#106;avascript:alert(1)', 'data:text/html,x', 'vbscript:x',
        'file:///etc/passwd', 'blob:https://a/b', '//evil.example', 'docs/a.md', 'https://bank.example@evil.example/']) {
        const md = make([`[go](<${to}>)`]);
        assert.equal(all(md.el).filter((n) => n.tag === 'a').length, 0, to);
        assert.equal(textOf(md.el), `go (${to})`);
    }
    assert.equal(out('[part](#part)'), '<p>part</p>');
    // With no rule given there are no links.
    assert.equal(textOf(make('[a](https://a.example/)', { link: undefined }).el), 'a (https://a.example/)');
    assert.equal(all(make('[a](https://a.example/)', { link: undefined }).el).filter((n) => n.tag === 'a').length, 0);
});

test('a link only tells its caller; its own address is what is told, whatever its text says', () => {
    const told = [];
    const md = make('[https://bank.example/](https://evil.example/x) [https://one.example [in](https://two.example)](https://three.example)', { open: (href) => told.push(href) });
    const links = all(md.el).filter((n) => n.tag === 'a');
    assert.equal(links.length, 2);
    links[0].on.click({});
    let kept = false;
    links[1].on.keydown({ key: 'Enter', preventDefault: () => { kept = true; } });
    assert.equal(kept, true);
    links[1].on.keydown({ key: 'Enter', repeat: true, preventDefault: () => {} });
    links[1].on.keydown({ key: 'a' });
    assert.deepEqual(told, ['https://evil.example/x', 'https://three.example/']);
    assert.equal(links[0].attrs.title, 'https://evil.example/x');
});

test('planted: a picture is its description and address, and neither a link nor an element that loads', () => {
    assert.equal(out('![a *b*](https://evil.example/p.png) ![](x.png)'), '<p><span class="lem-md-image">a b (https://evil.example/p.png)</span> <span class="lem-md-image">x.png</span></p>');
    const long = textOf(make(`![x](data:image/png;base64,${'A'.repeat(5000)})`).el);
    assert.ok(long.length < MD.address + 10);
});

test('planted: nothing reorders or hides what is shown, in text, code, a link or an address', () => {
    const bad = '\u202e\u2066\u200b\x1b\x00\u{e0041}';
    const t = `a${bad}\n\n\`b${bad}\` [c${bad}](https://x.example/${bad}) [d](q${bad}) ![e](f${bad})\n\n\`\`\`\ng${bad}\u200d\n\`\`\``;
    const md = make(t);
    const shown = textOf(md.el) + all(md.el).map((n) => n.attrs.title ?? '').join('');
    assert.doesNotMatch(shown, /[\u202a-\u202e\u2066-\u2069\u200b\x00\x1b]|\u{e0041}/u);
    assert.ok(textOf(md.el).includes('g' + '\ufffd'.repeat(7)));
    // Emoji of several keep their joiner in text.
    assert.equal(out('\u{1f469}\u200d\u{1f680}'), '<p>\u{1f469}\u200d\u{1f680}</p>');
});

test('planted: nesting is bounded, with its text kept', () => {
    for (const t of [`${'> '.repeat(3000)}deep`, `${'- '.repeat(3000)}deep`, Array.from({ length: 500 }, (_, i) => `${' '.repeat(2 * i)}- deep`).join('\n'),
        `${'*a **b '.repeat(2000)}deep${' c** d*'.repeat(2000)}`, `${'['.repeat(3000)}deep${'](https://x.example)'.repeat(3000)}`, `${'!['.repeat(3000)}deep${'](x)'.repeat(3000)}`]) {
        const md = make(t);
        assert.ok(depthOf(md.el) <= 2 * MD.depth + MD.inline + 4, `${depthOf(md.el)} deep: ${t.slice(0, 20)}`);
        assert.ok(textOf(md.el).includes('deep'));
    }
});

test('paths in words and in code are pressed, those in a link or a code block are not', () => {
    const opened = [];
    const md = make('See `src/a.ts:3` and lib/b.go, not [c/d.ts](https://x.example/).\n\n    e/f.ts', { paths: { find: pathLinks, open: (p) => opened.push([p.path, p.line]) } });
    const links = all(md.el).filter((e) => e.attrs.class === 'lem-md-path');
    assert.deepEqual(links.map(textOf), ['src/a.ts:3', 'lib/b.go']);
    assert.equal(textOf(md.el), 'See src/a.ts:3 and lib/b.go, not c/d.ts.e/f.ts');
    links[0].on.click({});
    links[1].on.keydown({ key: 'Enter', preventDefault() {} });
    links[1].on.keydown({ key: 'Enter', repeat: true, preventDefault() {} });
    assert.deepEqual(opened, [['src/a.ts', 3], ['lib/b.go', 0]]);
    assert.ok(links.every((e) => e.attrs.href === undefined));
    assert.equal(all(make('`src/a.ts`').el).some((e) => e.attrs.class === 'lem-md-path'), false);
});

test('planted: size is bounded, and time does not grow with the square of it', () => {
    const units = ['[', '![', '](', '[a](', '[a](<', '[a](b "', "[a](b '", '[a](b (', '*a ', '*a _b ', 'a* ', '**a*', '`', '` `` ', '<https://', 'https://a(', '\\', '&amp', '~~a', '> ', '- ',
        '|', '|-', '#', '# ', '   ', '\t', '***', '* * ', '[a](b)', '![a](b)', 'x\n', '|a\n', '|-|\n', '- a\n', '> a\n', '1. a\n\n', '```\n', '---\n', '  \n', 'a\n--\n', '![a](b) [', '_a_b', '**a** ', '-\n'];
    // Lines as long as may be, and many of them.
    const fill = (u, n) => {
        const l = u.endsWith('\n') ? u : `${u.repeat(Math.ceil(MD.line / u.length)).slice(0, MD.line)}\n`;
        return l.repeat(Math.ceil(n / l.length));
    };
    // And as many opened as can be closed after them.
    const half = Math.floor(MD.chars / 10);
    const shapes = [...units.map((u) => [u, fill(u, MD.chars)]), ['![a ](x)', '![a \n'.repeat(half) + '](x)\n'.repeat(half)],
        ...['.', 'a.', './', 'a/', ':1', 'a.b:1 ', 'a/b.c '].flatMap((u) => [[`${u} path`, fill(u, MD.chars)], [`x${u}x path`, `${'.'.repeat(MD.line - 1)}x\n`.repeat(MD.chars / MD.line)]])];
    for (const [u, t] of shapes) {
        const from = performance.now();
        const md = make(t, { paths: { find: pathLinks, open() {} } });
        const took = performance.now() - from;
        assert.ok(took < 5000, `${JSON.stringify(u)}: ${Math.round(took)} ms`);
        assert.ok(all(md.el).length <= MD.nodes + 1);
    }
    const long = make('x'.repeat(MD.chars + 1));
    assert.equal(long.cut, true);
    assert.equal(textOf(long.el).length, MD.line + 1);
    assert.equal(make('*a* '.repeat(5000)).cut, false);
    assert.equal(make('*a*\n'.repeat(MD.nodes)).cut, true);
});

const SAMPLE = '# Plan\n\nFirst *words* that\ngo on\n- one\n- two\n\n  more\n  ```sh\n  ls\n  ```\nlazy\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n| 3 |\nafter\n===\n'
    + '> quote\n> - in it\n\n```js\nconst a = 1;\n\n# not a heading\n```\n#tag\n1. x\n   1. y\n2026. not a list\n***\na | b\n- | -\nc | d\r\n\n    code\n\nhttps://a.example/x [l](https://b.example) end\n~~~\nopen';

test('text that grows looks at every step as if it had come at once', () => {
    let md = make([]);
    for (let i = 0; i < SAMPLE.length; i++) {
        md.append(SAMPLE[i]);
        assert.equal(md.el.childNodes.map(html).join(''), out(SAMPLE.slice(0, i + 1)), JSON.stringify(SAMPLE.slice(0, i + 1)));
    }
    // And pieces of any size, of lines put together at random.
    let seed = 7;
    const next = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const lines = [...SAMPLE.split('\n'), '', '', '---', '  - z', '|-|-|', '|x|y|', '#', '-', '>', '```', '   ', '\tq', '* * *', '2) b', '[x', '**y'];
    for (let k = 0; k < 400; k++) {
        const t = Array.from({ length: 12 }, () => lines[next(lines.length)]).join('\n');
        md = make([]);
        for (let i = 0; i < t.length;) {
            const n = 1 + next(9);
            md.append(t.slice(i, i + n));
            i += n;
        }
        assert.equal(md.el.childNodes.map(html).join(''), out(t), JSON.stringify(t));
    }
});

test('settled blocks stay the same nodes; an open fence or table shows as one', () => {
    const md = make('# A\n\npara\n\n```js\nconst a');
    assert.equal(html(md.el.childNodes[2]), '<pre><code>const a</code></pre>');
    md.append(' = 1;\n');
    const [h, p] = md.el.childNodes;
    md.append('let b;\n```\n\n| a | b |\n|--');
    md.append('-|---|\n| 1');
    const fence = md.el.childNodes[2];
    assert.equal(html(md.el.childNodes[3]), '<div class="lem-md-table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div>');
    md.append(' | 2 |\n\nend\n\nmore');
    assert.equal(md.el.childNodes[0], h);
    assert.equal(md.el.childNodes[1], p);
    assert.equal(md.el.childNodes[2], fence);
    assert.equal(md.el.childNodes.length, 6);
});

test('JSON indented changes white space alone', () => {
    const t = '{"id":12345678901234567890, "id":1.0,"e":{},"l":[ ],"a":[1,{"s":"{,}: \\"\\u202e"}],"n":null}';
    const p = prettyJson(t);
    assert.equal(p, '{\n  "id": 12345678901234567890,\n  "id": 1.0,\n  "e": {},\n  "l": [],\n  "a": [\n    1,\n    {\n      "s": "{,}: \\"\\u202e"\n    }\n  ],\n  "n": null\n}');
    assert.equal(prettyJson('{a:1}'), null);
    assert.equal(prettyJson('"x"'), '"x"');
    // Deep or large: shown as it is stored, or bounded, and never thrown out of.
    const deep = prettyJson('['.repeat(200000) + ']'.repeat(200000));
    assert.ok(deep === null || deep.length < 6 * 1024 * 1024);
});

test('the caller is given each code block as it was written, alone, however it is nested and however it comes', () => {
    const bad = 'x\u202e\u{e0041}\u200b\u200dy';
    const long = `\t${'l'.repeat(MD.line)}end`;
    const text = ['one', '```js', 'const a = 1;', '', `  ${bad}`, '```', '- item', '', '  ~~~', '  if (b)', '      c();', '  ~~~', '- [x] ```', '  task', '  ```',
        '> quoted', '> ```sh', `> ls ${bad}`, '> - no list', '> ```', '> 1. in', '>    ```', `>    ${bad}`, '>    ```', '', '    indented', '', `      ${bad}`, '', '```', long, '```', '```', '```', '````', '```', 'open'];
    const want = [`const a = 1;\n\n  ${bad}`, 'if (b)\n    c();', 'task', `ls ${bad}\n- no list`, bad, `indented\n\n  ${bad}`, long, '', '```\nopen'];
    const given = (pieces) => {
        const sources = new Map();
        const md = make(pieces, { code: (el, source) => sources.set(el, source) });
        return all(md.el).filter((n) => n.attrs.class === 'lem-md-code').map((n) => sources.get(n)());
    };
    assert.deepEqual(given(text.join('\n')), want);
    assert.deepEqual(given(text.join('\n').match(/[^]{1,7}/g)), want);
    assert.deepEqual(given(text.join('\r\n')), want);
    assert.equal(all(make(text.join('\n')).el).filter((n) => n.attrs.class === 'lem-md-code').length, 0);
});
