// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which SVG files the viewer draws, and the text it draws of one: judge(text).
//
// What an SVG costs to draw has little to do with its size. A few hundred bytes in which elements
// use elements that use others stand for millions, and drawing them stops the whole tab, the
// dashboard with it. The ways to do that do not end, so none is looked for here. The file is copied
// instead, and only what is named below is copied: shapes, text, plain and gradient paint, clips,
// masks, and uses of those. Anything else that would show refuses the file, and the viewer has its
// source. The copy is then counted as it will be drawn, with what is used counted at each use. The
// copy is also what is drawn, so nothing is drawn that was not counted.

const SVG_NS = 'http://www.w3.org/2000/svg';
const FILE_SVG_NS = `x-${SVG_NS}`;
const FILE_XLINK_NS = 'x-http://www.w3.org/1999/xlink';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const words = (text) => new Set(text.trim().split(/\s+/));

// text: characters in the file. cost: of everything drawn. An element is 1, a millisecond or two of
// a software renderer where it fills the picture, and what takes one as long is counted the same:
// `chars` characters of a path, `dashes` dashes, a tenth of a layer (what is masked or see-through
// as a whole is painted apart, then put on the rest). deep: elements inside one another. links: a
// use of a use of a use. selectors: in its styles.
export const LIMIT = Object.freeze({ text: 48 * 1024, cost: 500, chars: 100, dashes: 100, layer: 10, deep: 64, links: 3, selectors: 300 });

const SHAPES = words('path rect circle ellipse line polyline polygon');
const DRAWN = new Set([...SHAPES, ...words(`svg g a defs symbol use text tspan linearGradient radialGradient stop
    clipPath mask style`)]);
// These show nothing. Nor does an element of another namespace, where editors keep their own.
const SILENT = words('title desc metadata');
// How it is painted: an attribute, or a declaration in a style.
const PAINT = words(`fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin
    stroke-miterlimit stroke-dasharray stroke-dashoffset paint-order color opacity stop-color stop-opacity
    clip-path clip-rule mask mask-type transform display visibility overflow font font-family font-size
    font-style font-weight font-stretch font-variant letter-spacing word-spacing text-anchor text-align
    text-decoration text-decoration-line text-decoration-style text-decoration-color text-indent
    text-transform text-rendering line-height white-space direction unicode-bidi writing-mode text-orientation
    dominant-baseline alignment-baseline baseline-shift shape-rendering color-rendering image-rendering
    color-interpolation color-interpolation-filters pointer-events cursor background background-color`);
// The picture's own size, in a style.
const SIZE = words('width height max-width max-height');
// Its shape: an attribute alone, of numbers and names. None of these can refer to anything.
const LENGTHS = words('x y width height rx ry cx cy r x1 y1 x2 y2 d points pathLength');
const SHAPE = new Set([...LENGTHS, ...words(`id class type fx fy fr dx dy rotate textLength lengthAdjust viewBox
    preserveAspectRatio offset gradientUnits gradientTransform spreadMethod clipPathUnits maskUnits
    maskContentUnits`)]);
const FUNCTIONS = words('url rgb rgba hsl hsla color matrix translate translatex translatey scale scalex scaley rotate skewx skewy');
// These alone may take an address, and it is an id in the file.
const LINKS = words('fill stroke clip-path mask');
// Quotes and brackets that end where they seem to, and no escapes, comments or blocks: a value that
// reads the same here and in the browser.
const VALUE = /^(?![\s\S]*\/\*)(?:[^"'()\\{}@;\n]|"[^"'()\\{}@;\n]*"|'[^"'()\\{}@;\n]*'|\((?:[^"'()\\{}@;\n]|"[^"'()\\{}@;\n]*"|'[^"'()\\{}@;\n]*')*\))*$/;
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

const refuse = (why) => { throw new Error(why); };

const idOf = (href) => /^#([\p{L}\p{N}_.:-]+)$/u.exec(href)?.[1] ?? refuse('an address that is no plain id');

// What the paint of an element adds to what it costs: the ids it refers to, its layers, and how
// long its dashes are.
class Extra {
    ids = [];
    layers = 0;
    dash = Infinity;
    spaced = false;
    sized = false;
    stroked = false;

    add(name, value) {
        if (value.length > 2000 || !VALUE.test(value)) refuse(name);
        for (const before of value.toLowerCase().split('(').slice(0, -1)) {
            // As much as any name there takes: a long one is read once, not from each of its letters.
            const [call] = /[\w-]*$/.exec(before.slice(-16));
            if (!FUNCTIONS.has(call)) refuse(`${call}()`);
        }
        for (const [, of] of value.matchAll(/url\(([^)]*)/gi)) {
            if (!LINKS.has(name)) refuse(name);
            this.ids.push(idOf(of.trim().replace(/^(["'])(.*)\1$/, '$2')));
        }
        // One of the element's own, and not what an element around it has.
        if (/^(?:clip-path|mask)$/.test(name) && !/^(?:none|url\([^)]*\))$/i.test(value)) refuse(name);
        // As large as what it is on, which can be far larger than the picture.
        if (name === 'mask' && value !== 'none') this.layers += 5;
        if (name === 'opacity' && !/^(?:1(?:\.0*)?|100%)$/.test(value)) this.layers += 1;
        if (/^(?:letter|word)-spacing$/.test(name) && !/^(?:0(?:px)?|normal)$/.test(value)) this.spaced = true;
        this.sized ||= SIZE.has(name);
        this.stroked ||= name === 'stroke' && value !== 'none';
        if (name === 'stroke-dasharray' && value !== 'none') {
            if (/[^\d\s.,px]/.test(value)) refuse(name);
            const dashes = value.match(NUMBER) ?? [];
            const mean = dashes.reduce((sum, n) => sum + Number(n), 0) / dashes.length;
            if (mean > 0) this.dash = Math.min(this.dash, mean);
        }
    }
}

// Whether a property is copied. One that is off, or that the browser does not know, shows nothing.
function shows(name, value) {
    if (PAINT.has(name) || SIZE.has(name)) return true;
    if (/^(?:none|normal|auto|isolate|0)$/.test(value.trim()) || !CSS.supports(name, 'inherit')) return false;
    return refuse(name);
}

// The declarations of a style that are copied.
function declarations(css, extra) {
    let kept = '';
    for (const one of css.split(';')) {
        const colon = Math.max(one.indexOf(':'), 0);
        const name = one.slice(0, colon).trim().toLowerCase();
        const value = one.slice(colon + 1).trim();
        if (name === '' || !shows(name, value)) continue;
        extra.add(name, value);
        kept += `${name}:${value};`;
    }
    return kept;
}

// A style sheet as copied: rules alone, of selectors one step long. sheet takes what each adds.
function rules(css, sheet) {
    // The end of one left open would be looked for from every start.
    if (css.lastIndexOf('/*') > css.lastIndexOf('*/')) refuse('a comment left open');
    const parts = css.replace(/\/\*[\s\S]*?\*\//g, ' ').split('}');
    if (parts.pop().trim() !== '') refuse('css');
    return parts.map((rule) => {
        const [selector, body, more] = rule.split('{', 3);
        if (body === undefined || more !== undefined || !/^\s*[\w.#*-]+(?:\s*,\s*[\w.#*-]+)*\s*$/.test(selector)) refuse(`selector ${selector.trim().slice(0, 40)}`);
        const extra = new Extra();
        const kept = declarations(body, extra);
        for (const one of selector.split(',')) sheet.push([one, extra]);
        return `${selector}{${kept}}`;
    }).join('\n');
}

// text is what to draw, and cost what it comes to; or refused is what of the file is not drawn.
export function judge(text) {
    try {
        return judged(text);
    } catch (e) {
        // Whatever went wrong: a file that cannot be judged is not drawn.
        return { text: null, refused: e.message };
    }
}

function judged(text) {
    if (text.length > LIMIT.text) refuse('length');
    // What a document type declares, entities and attributes, multiplies before there is a document.
    if (/<!(?:ENTITY|ATTLIST)/.test(text)) refuse('entities');
    // Read with its namespaces renamed, the file is a tree of names. Under its own, the browser would
    // make each a style, a picture or a handler as it reads, and nested styles alone can crash it.
    const file = new DOMParser().parseFromString(text.replace(/(\sxmlns[^=\s]*\s*=\s*["'])/g, '$1x-'), 'application/xml').documentElement;
    // A file that is not well formed is read up to there, with this put in it.
    if (file.ownerDocument.getElementsByTagNameNS('*', 'parsererror').length > 0) refuse('not well formed');
    if (file.namespaceURI !== FILE_SVG_NS || file.localName !== 'svg') refuse('no svg');
    const doc = document.implementation.createDocument(SVG_NS, 'svg');
    const extras = new Map();
    const sheet = [];
    // Whether glyphs may lie on one another, where each is as much to paint as an element. Set one
    // after the other they cover the picture once, however large they are. A stroke can be wider than
    // the picture round each of them, and text has it from any element around it.
    let piled = false;

    let copied = 0;
    const copy = (from, to, deep) => {
        copied += 1;
        if (deep > LIMIT.deep || copied > LIMIT.cost) refuse('size');
        const extra = new Extra();
        extras.set(to, [extra]);
        for (const { name, namespaceURI, value } of from.attributes) {
            if (name === 'style') to.setAttribute(name, declarations(value, extra));
            else if (namespaceURI !== null || name === 'href') continue;
            else if (/^(?:media|systemLanguage|requiredExtensions)$/.test(name)) refuse(name);
            else if (SHAPE.has(name)) {
                piled ||= name === 'textLength' || (/^d?[xy]$/.test(name) && /\S[\s,]+\S/.test(value));
                to.setAttribute(name, value);
            }
            else if (shows(name, value)) {
                extra.add(name, value.trim());
                to.setAttribute(name, value);
            }
        }
        if (from.getAttributeNS(XML_NS, 'space') === 'preserve') to.setAttributeNS(XML_NS, 'xml:space', 'preserve');
        const href = from.getAttribute('href') ?? from.getAttributeNS(FILE_XLINK_NS, 'href');
        if (href !== null && /^(?:use|linearGradient|radialGradient)$/.test(from.localName)) {
            extra.ids.push(idOf(href.trim()));
            to.setAttribute('href', href.trim());
        }
        if (from.localName === 'style') {
            to.textContent = rules(from.textContent, sheet);
            return;
        }
        for (let node = from.firstChild; node !== null; node = node.nextSibling) {
            if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
                piled ||= /\p{M}/u.test(node.data);
                to.appendChild(doc.createTextNode(node.data));
            }
            if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI !== FILE_SVG_NS || SILENT.has(node.localName)) continue;
            if (!DRAWN.has(node.localName)) refuse(`<${node.localName}>`);
            copy(node, to.appendChild(doc.createElementNS(SVG_NS, node.localName)), deep + 1);
        }
    };
    copy(file, doc.documentElement, 0);
    if (sheet.length > LIMIT.selectors) refuse('selectors');
    for (const [selector, extra] of sheet) for (const el of doc.querySelectorAll(selector)) extras.get(el).push(extra);
    piled ||= [...extras].some(([el, of]) => of.some((extra) => extra.spaced || (extra.stroked && !SHAPES.has(el.localName))));

    let cost = 0;
    // paint: what the gradients of the elements around it cost, which it is painted with too.
    const count = (el, deep, links, paint) => {
        if (deep > LIMIT.deep || links > LIMIT.links) refuse('links');
        let chars = 0;
        for (const { value } of el.attributes) chars += value.length;
        const each = piled && /^(?:text|tspan|a)$/.test(el.localName) ? LIMIT.chars : 1;
        for (let node = el.firstChild; node !== null; node = node.nextSibling) if (node.nodeType === Node.TEXT_NODE) chars += node.length * each;
        cost += 1 + chars / LIMIT.chars + paint;
        for (const extra of extras.get(el)) {
            if (extra.sized && el.localName !== 'svg') refuse('a size in a style');
            cost += extra.layers * LIMIT.layer;
            if (extra.dash < Infinity) cost += reach(el) / extra.dash / LIMIT.dashes;
            for (const id of extra.ids) {
                const used = doc.getElementById(id);
                if (used === null) continue;
                // A clip of one plain shape cuts as it paints. Any other is a mask.
                if (used.localName === 'clipPath' && !(used.children.length === 1 && SHAPES.has(used.children[0].localName))) cost += LIMIT.layer;
                const before = cost;
                count(used, deep + 1, links + 1, el.localName === 'use' ? paint : 0);
                if (used.localName.endsWith('Gradient')) paint += cost - before;
            }
        }
        if (!(cost <= LIMIT.cost)) refuse('cost');
        for (const child of el.children) count(child, deep + 1, links, paint);
    };
    count(doc.documentElement, 0, 0, 0);
    return { text: new XMLSerializer().serializeToString(doc), cost };
}

// About the most a line round a shape can be long: its numbers, each there and back.
function reach(el) {
    if (!SHAPES.has(el.localName)) refuse('dashes for more than one shape');
    // A T turns the curve before it round, so it can be long where its own numbers are 0.
    if (/t/i.test(el.getAttribute('d') ?? '')) refuse('dashes on a T');
    let sum = 0;
    for (const { name, value } of el.attributes) {
        if (!LENGTHS.has(name)) continue;
        if (name !== 'd' && /%|[a-z]{2}/i.test(value)) refuse('dashes and units');
        for (const n of value.match(NUMBER) ?? []) sum += Math.abs(Number(n));
    }
    return 3 * sum;
}
