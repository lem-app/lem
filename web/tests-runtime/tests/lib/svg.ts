// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// SVG files for the viewer: ordinary ones as the tools that make them write them, and ones made to
// cost far more to draw than their size says.

const NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
const wrap = (body: string, more = '') => `<svg ${NS} width="800" height="600"${more}>${body}</svg>`;
const each = (n: number, body: (i: number) => string) => Array.from({ length: n }, (_, i) => body(i)).join('');
const inData = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

export const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2">' +
  '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6" stroke="#fff"/></svg>';

// Everything an SVG can carry to run, load, restyle the page around it or pass for part of it.
export const HOSTILE =
  `<svg ${NS} width="200" height="120" onload="window.__planted = 1">` +
  '<style>@import url(https://evil.example/a.css); .lem-viewer-bar { display: none !important; } rect { fill: url(https://evil.example/fill.svg#x) #a00; }</style>' +
  '<script>window.__planted = 2; top.__planted = 2;</script><script href="https://evil.example/x.js"/>' +
  '<rect width="200" height="120"/><image href="https://evil.example/pixel.png" width="9" height="9" onerror="window.__planted = 3"/>' +
  '<image xlink:href="https://evil.example/old.png" width="9" height="9"/><use href="https://evil.example/use.svg#x"/>' +
  '<animate attributeName="x" dur="1s" onbegin="window.__planted = 4"/>' +
  '<a href="https://evil.example/link"><rect width="200" height="120" fill="#0a0"/></a>' +
  '<foreignObject width="200" height="120"><body xmlns="http://www.w3.org/1999/xhtml"><script>window.__planted = 5</script>' +
  '<img src="https://evil.example/inner.png" onerror="window.__planted = 6"/><iframe src="https://evil.example/frame"></iframe>' +
  '<form action="https://evil.example/form"><button>Sign in</button></form></body></foreignObject></svg>';

// Drawn, and as the file itself would be.
export const ORDINARY: Record<string, string> = {
  icon: ICON,
  'sprite with uses': wrap('<defs><symbol id="tick" viewBox="0 0 24 24"><path d="M4 12l5 5L20 6" stroke="#080" fill="none" stroke-width="3"/></symbol></defs><use href="#tick" width="300" height="300"/><use xlink:href="#tick" x="300" width="200" height="200"/>'),
  'Illustrator export':
    '<?xml version="1.0" encoding="utf-8"?><!-- Generator: Adobe Illustrator 27.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->' +
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
    `<svg version="1.1" id="Ebene_1" ${NS} x="0px" y="0px" viewBox="0 0 200 100" style="enable-background:new 0 0 200 100;" xml:space="preserve">` +
    '<style type="text/css"><![CDATA[ .st0{fill:#1D1D1B;} .st1{fill:none;stroke:#E30613;stroke-width:4;stroke-miterlimit:10;} /* the sign */ .st2{fill:url(#SVGID_1_);} .st3{clip-path:url(#clip);opacity:0.6;} ]]></style>' +
    '<linearGradient id="SVGID_2_"><stop offset="0" style="stop-color:#FFD500"/><stop offset="1" style="stop-color:#009640"/></linearGradient>' +
    '<linearGradient id="SVGID_1_" gradientUnits="userSpaceOnUse" x1="10" y1="50" x2="90" y2="50" xlink:href="#SVGID_2_"/>' +
    '<clipPath id="clip"><rect x="100" width="80" height="60"/></clipPath>' +
    '<circle class="st2" cx="50" cy="50" r="40"/><g class="st3"><circle class="st0" cx="140" cy="50" r="40"/><path class="st0" d="M100,0h40v40h-40z"/></g><path class="st1" d="M20,90c20-20,60-20,80,0"/></svg>',
  'Inkscape drawing':
    `<svg ${NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="64mm" height="64mm" viewBox="0 0 64 64" version="1.1" id="svg5" inkscape:version="1.2.2" sodipodi:docname="drawing.svg">` +
    '<sodipodi:namedview id="namedview7" pagecolor="#ffffff" inkscape:zoom="0.74"><inkscape:grid type="xygrid" id="grid1"/></sodipodi:namedview><metadata id="m"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></metadata>' +
    '<defs id="defs2"><linearGradient inkscape:collect="always" id="lg1"><stop style="stop-color:#3465a4;stop-opacity:1;" offset="0"/><stop style="stop-color:#3465a4;stop-opacity:0;" offset="1"/></linearGradient><radialGradient xlink:href="#lg1" id="rg1" cx="32" cy="32" r="30" gradientUnits="userSpaceOnUse"/></defs>' +
    '<g inkscape:label="Layer 1" inkscape:groupmode="layer" id="layer1" style="display:inline"><rect style="color:#000;display:inline;overflow:visible;fill:url(#rg1);fill-opacity:1;stroke:#204a87;stroke-width:2;stroke-dasharray:none;marker:none;enable-background:accumulate;-inkscape-stroke:none;paint-order:normal" id="rect1" width="56" height="56" x="4" y="4" ry="6"/>' +
    '<text xml:space="preserve" style="font-size:10px;line-height:1.25;font-family:sans-serif;letter-spacing:0px;word-spacing:0px;filter:none" x="8" y="36" id="t"><tspan sodipodi:role="line" id="ts" x="8" y="36">Lem</tspan></text></g></svg>',
  'Figma export':
    '<svg width="120" height="80" viewBox="0 0 120 80" fill="none" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_1_2)"><rect width="120" height="80" rx="12" fill="#6E56CF" style="fill:#6E56CF;fill:color(display-p3 0.4 0.34 0.8);fill-opacity:1;"/>' +
    '<mask id="mask0_1_2" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="20" y="10" width="60" height="60"><circle cx="50" cy="40" r="30" fill="#D9D9D9"/></mask><g mask="url(#mask0_1_2)"><path fill-rule="evenodd" clip-rule="evenodd" d="M20 10H80V40H20V10Z" fill="white"/></g></g>' +
    '<defs><clipPath id="clip0_1_2"><rect width="120" height="80" fill="white"/></clipPath></defs></svg>',
  'Graphviz graph':
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><!-- Generated by graphviz version 2.43.0 (0) -->' +
    `<svg width="99pt" height="116pt" viewBox="0.00 0.00 99.00 116.00" ${NS}><g id="graph0" class="graph" transform="scale(1 1) rotate(0) translate(4 112)"><title>G</title><polygon fill="white" stroke="transparent" points="-4,4 -4,-112 95,-112 95,4 -4,4"/>` +
    '<g id="node1" class="node"><title>a</title><g id="a_node1"><a xlink:href="https://example.com/" xlink:title="a"><ellipse fill="none" stroke="black" cx="27" cy="-90" rx="27" ry="18"/><text text-anchor="middle" x="27" y="-86.3" font-family="Times,serif" font-size="14.00">engine</text></a></g></g>' +
    '<g id="edge1" class="edge"><title>a&#45;&gt;b</title><path fill="none" stroke="black" stroke-dasharray="5,2" d="M27,-71.7C27,-63.98 27,-54.71 27,-46.11"/><polygon fill="black" stroke="black" points="30.5,-46.1 27,-36.1 23.5,-46.1 30.5,-46.1"/></g></g></svg>',
  'Matplotlib plot':
    '<?xml version="1.0" encoding="utf-8" standalone="no"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
    `<svg ${NS} width="460.8pt" height="345.6pt" viewBox="0 0 460.8 345.6" version="1.1"><defs><style type="text/css">*{stroke-linejoin: round; stroke-linecap: butt}</style></defs><g id="figure_1"><g id="patch_1"><path d="M 0 345.6 \nL 460.8 345.6 \nL 460.8 0 \nL 0 0 \nz\n" style="fill: #ffffff"/></g>` +
    '<defs><path id="m1" d="M 0 0 \nL 0 3.5 \n" style="stroke: #000000; stroke-width: 0.8"/><path id="DejaVuSans-30" d="M 2034 4250 \nQ 1547 4250 1301 3770 \nQ 1056 3291 1056 2328 \nQ 1056 1369 1301 889 \nQ 1547 409 2034 409 \nz" transform="scale(0.015625)"/></defs>' +
    each(9, (i) => `<g id="xtick_${i}"><use xlink:href="#m1" x="${60 + i * 40}" y="307.6" style="stroke: #000000; stroke-width: 0.8"/><g transform="translate(${56 + i * 40} 322.2) scale(0.1 -0.1)"><use xlink:href="#DejaVuSans-30"/><use xlink:href="#DejaVuSans-30" transform="translate(63.623047 0)"/></g></g>`) +
    `<path d="M 57 307 ${each(150, (i) => `\nL ${(57.6 + i * 2.38).toFixed(6)} ${(170 - 120 * Math.sin(i / 15)).toFixed(6)} `)}" clip-path="url(#p8f)" style="fill: none; stroke: #1f77b4; stroke-width: 1.5; stroke-linecap: square"/><path d="M 57 170 L 414 170" clip-path="url(#p8f)" style="fill: none; stroke-dasharray: 5.55,2.4; stroke-dashoffset: 0; stroke: #ff7f0e; stroke-width: 1.5"/></g><defs><clipPath id="p8f"><rect x="57.6" y="41.472" width="357.12" height="266.112"/></clipPath></defs></svg>`,
  'D3 chart':
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400" style="max-width: 100%; height: auto; font: 10px sans-serif;"><g fill="steelblue">' +
    each(26, (i) => `<rect x="${40 + i * 23}" y="${20 + (i * 37) % 300}" height="${350 - (i * 37) % 300}" width="20"/>`) +
    '</g><g transform="translate(0,370)" fill="none" font-size="10" font-family="sans-serif" text-anchor="middle"><path class="domain" stroke="currentColor" d="M40,0H630"/>' +
    each(26, (i) => `<g class="tick" opacity="1" transform="translate(${50 + i * 23},0)"><line stroke="currentColor" y2="6"/><text fill="currentColor" y="9" dy="0.71em">${String.fromCharCode(65 + i)}</text></g>`) +
    '</g></svg>',
  'PlantUML diagram':
    `<?xml version="1.0" encoding="us-ascii" standalone="no"?><svg ${NS} contentStyleType="text/css" height="120px" preserveAspectRatio="none" style="width:160px;height:120px;background:#FFFFFF;" version="1.1" viewBox="0 0 160 120" width="160px" zoomAndPan="magnify"><defs/><g>` +
    '<line style="stroke:#181818;stroke-width:0.5;stroke-dasharray:5.0,5.0;" x1="26" x2="26" y1="36" y2="85"/><rect fill="#E2E2F0" height="30" rx="2.5" ry="2.5" style="stroke:#181818;stroke-width:0.5;" width="43" x="5" y="5"/><text fill="#000000" font-family="sans-serif" font-size="14" lengthAdjust="spacing" textLength="29" x="12" y="25">Alice</text></g></svg>',
  'badge, no shadow':
    '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="20" role="img" aria-label="build: passing"><title>build: passing</title><g shape-rendering="crispEdges"><rect width="37" height="20" fill="#555"/><rect x="37" width="53" height="20" fill="#4c1"/></g>' +
    '<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110"><text x="195" y="140" transform="scale(.1)" textLength="270">build</text><text x="625" y="140" transform="scale(.1)" textLength="430">passing</text></g></svg>',
};

// Ordinary too, and shown as their source: what each needs is not among what is drawn.
export const REFUSED: Record<string, [svg: string, why: RegExp]> = {
  'badge with a blurred shadow': [wrap('<filter id="blur"><feGaussianBlur stdDeviation="16"/></filter><text y="20" filter="url(#blur)">build</text>'), /^<filter>$/],
  'Mermaid flowchart': [wrap('<style>#my-svg{font-family:sans-serif;font-size:16px;}#my-svg .node rect{fill:#ECECFF;}</style><marker id="arrow" refX="5"><path d="M0 0L10 5L0 10z"/></marker><g class="node"><rect width="80" height="40"/><foreignObject width="60" height="24"><div xmlns="http://www.w3.org/1999/xhtml">Start</div></foreignObject></g>'), /^selector /],
  'draw.io diagram': [wrap('<switch><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml">A</div></foreignObject><text>A</text></switch>'), /^<switch>$/],
  'arrows as markers': [wrap('<marker id="a" markerWidth="9" markerHeight="9"><path d="M0 0L9 4L0 9z"/></marker><path d="M0 0H90" stroke="#000" marker-end="url(#a)"/>'), /^<marker>$/],
  'Excalidraw drawing with its font': [wrap('<defs><style>@font-face { font-family: "Virgil"; src: url("data:font/woff2;base64,d09GMg"); }</style></defs><text font-family="Virgil">A</text>'), /^selector @font-face|^css$/],
  'a photograph inside': [wrap('<image width="1" height="1" href="data:image/png;base64,iVBORw0KGgo="/>'), /^<image>$/],
  'an animated spinner': [wrap('<circle r="9"><animate attributeName="r" values="9;1;9" dur="1s" repeatCount="indefinite"/></circle>'), /^<animate>$/],
  'a dark-mode icon': [wrap('<style>path{fill:#000}@media (prefers-color-scheme: dark){path{fill:#fff}}</style><path d="M0 0h9v9z"/>'), /^selector @media/],
  'a hatched pattern': [wrap('<pattern id="h" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 0l4 4" stroke="#000"/></pattern><rect width="99" height="99" fill="url(#h)"/>'), /^<pattern>$/],
  'a map of thousands of paths': [wrap(each(3000, (i) => `<path d="M${i % 90} 0h1v1z"/>`)), /^(?:size|length)$/],
  'an older Illustrator export': [`<!DOCTYPE svg [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg version="1.1" xmlns="&ns_svg;"><path d="M0 0h9v9z"/></svg>`, /^entities$/],
  'a colour from a variable': [wrap('<path fill="var(--accent, red)" d="M0 0h9v9z"/>'), /^var\(\)$/],
  'uses five deep': [wrap('<path id="a" d="M0 0h9v9z"/><use id="b" href="#a"/><use id="c" href="#b"/><use id="d" href="#c"/><use id="e" href="#d"/><use href="#e"/>'), /^links$/],
  'not well formed': ['<svg xmlns="http://www.w3.org/2000/svg"><g>', /^not well formed$/],
};

const g0 = '<g id="g0"><rect width="1" height="1"/></g>';
const uses = (ref: (i: number) => string) => g0 + each(8, (i) => `<g id="g${i + 1}">${`<use href="${ref(i)}"/>`.repeat(10)}</g>`);
const bomb = uses((i) => `#g${i}`);
const masks = (n: number, on: (i: number) => string) => each(n, (i) => `<mask id="m${i}">${`<rect width="700" height="500" fill="#fff" ${i === 0 ? '' : on(i - 1)}/>`.repeat(10)}</mask>`) + `<rect width="800" height="600" ${on(n - 1)}/>`;
const patterns = (n: number, on: (i: number) => string) => each(n, (i) => `<pattern id="p${i}" width="10" height="10" patternUnits="userSpaceOnUse">${`<rect width="7" height="7" ${i === 0 ? '' : on(i - 1)}/>`.repeat(10)}</pattern>`) + `<rect width="800" height="600" ${on(n - 1)}/>`;
const nested = wrap(bomb);
const disc = '<circle cx="400" cy="300" r="290"/>';

// Small files that are not small to draw, or to judge: each is shown as its source, at once.
export const ATTACKS: Record<string, string> = {
  'uses of uses': wrap(bomb),
  'a duplicate attribute once the handlers are renamed': wrap(bomb, ' xload="1" onload="1"'),
  'an id written as a handler': wrap(bomb.replaceAll('id="g', 'id="on1=g').replaceAll('href="#g', 'href="#on1&#61;g')),
  'percent-encoded ids': wrap(uses((i) => `#%67${i}`)),
  'an SVG in an image': wrap(`<image width="800" height="600" href="${inData(nested)}"/>`),
  'an SVG in an image, its address split by a new line': wrap(`<image width="800" height="600" href="${inData(nested).replace('d', 'd&#10;')}"/>`),
  'an SVG in an HTML image': wrap(`<foreignObject width="800" height="600"><img xmlns="http://www.w3.org/1999/xhtml" src="${inData(nested)}"/></foreignObject>`),
  'an SVG in a style': wrap(`<foreignObject width="800" height="600"><div xmlns="http://www.w3.org/1999/xhtml" style="height:500px;background:url(${inData(nested)})"/></foreignObject>`),
  'a marker at every vertex': wrap(`<marker id="k" markerWidth="9" markerHeight="9">${'<circle r="1"/>'.repeat(400)}</marker><path marker-mid="url(#k)" d="M0 0${'h1'.repeat(20000)}"/>`),
  'masks of masks set by class': wrap(`<style>${each(14, (i) => `.m${i}{mask:url(#m${i})}`)}</style>${masks(14, (i) => `class="m${i}"`)}`),
  'masks of masks, URL in capitals': wrap(masks(8, (i) => `mask="URL(#m${i})"`)),
  'patterns of patterns set by class': wrap(`<style>${each(14, (i) => `.p${i}{fill:url(#p${i})}`)}</style>${patterns(14, (i) => `class="p${i}"`)}`),
  'uses set by an animation': wrap(g0 + each(8, (i) => `<g id="g${i + 1}">${`<use><set attributeName="href" to="#g${i}"/></use>`.repeat(10)}</g>`)),
  'thousands of see-through circles': wrap('<circle r="300" opacity=".5"/>'.repeat(49000)),
  'as many as the length allows': wrap('<circle r="300" opacity=".5"/>'.repeat(1500)),
  'layers in layers': wrap('<g opacity=".9">'.repeat(60) + disc + '</g>'.repeat(60)),
  'layers by a percentage': wrap(`<g opacity="50%">${disc}</g>`.repeat(150)),
  'a mask each child inherits': wrap(`<mask id="m"><rect width="800" height="600" fill="#fff"/></mask><g mask="url(#m)">${'<rect width="800" height="600" mask="inherit"/>'.repeat(300)}</g>`),
  'a gradient each child is painted with': wrap(`<linearGradient id="l">${each(100, (i) => `<stop offset="${i}%"/>`)}</linearGradient><g fill="url(#l)">${'<rect width="800" height="600"/>'.repeat(200)}</g>`),
  'a clip of many shapes': wrap(`<clipPath id="c">${disc}${disc}</clipPath>${'<rect width="800" height="600" clip-path="url(#c)"/>'.repeat(100)}`),
  'dashes too short to see': wrap('<circle cx="400" cy="300" r="290" fill="none" stroke="#000" stroke-dasharray=".003"/>'.repeat(20)),
  'dashes by the length a path is said to have': wrap('<path d="M0 0L800 600" stroke="#000" stroke-dasharray="1" pathLength="900000"/>'.repeat(5)),
  'glyphs on one another': wrap(`<text y="600" font-size="900" textLength="1">${'M'.repeat(5000)}</text>`),
  'glyphs on one another by their spacing': wrap(`<style>text{letter-spacing:-.86em}</style><text y="600" font-size="900">${'M'.repeat(5000)}</text>`),
  'marks on one letter': wrap(`<text y="600" font-size="900">M${'\u20dd'.repeat(5000)}</text>`),
  'an address the browser ends elsewhere': wrap(`<g id="a;stroke:red">${'<rect width="1" height="1"/>'.repeat(200)}</g><rect style="fill:url(#a;stroke:red)" width="9" height="9"/>`),
  'variables of variables': wrap(`<style>g{${each(30, (i) => `--v${i + 1}:var(--v${i})var(--v${i});`)}}</style><g/>`),
  'entities of entities': `<!DOCTYPE svg [<!ENTITY a0 "aaaaaaaaaa">${each(9, (i) => `<!ENTITY a${i + 1} "${`&a${i};`.repeat(10)}">`)}]>${wrap('<text>&a9;</text>')}`,
  'attributes given by the document type': `<!DOCTYPE svg [<!ATTLIST g class CDATA "${'a '.repeat(10000)}">]>${wrap('<g/>'.repeat(4000))}`,
  'styles nested to the end': wrap(`<style>${'a{'.repeat(20000)}</style>`),
  'groups nested to the end': wrap('<g>'.repeat(6000) + '</g>'.repeat(6000)),
  'hundreds of thousands of attributes': wrap(`<g ${each(180000, (i) => `a${i}="" `)}/>`),
  'one endless path': wrap(`<path d="M0 0${each(45000, (i) => `L${(i * 7919) % 800} ${(i * 104729) % 600}`)}"/>`),
  'a filter that repeats': wrap(`<filter id="f">${'<feTurbulence baseFrequency=".9" numOctaves="200"/><feGaussianBlur stdDeviation="90"/>'.repeat(300)}</filter><rect width="800" height="600" filter="url(#f)"/>`),
  'letters with a stroke wider than the picture': wrap(`<text y="300" font-size="1" stroke="#000" stroke-width="900">${'l'.repeat(2000)}</text>`.repeat(20)),
  'dashes on a curve its numbers do not show': wrap(`<path d="M0 0Q900 300 0 0t${'0 0 '.repeat(1100)}" fill="none" stroke="#000" stroke-dasharray="1"/>`.repeat(6)),
  'a mask far larger than the picture': wrap(`<mask id="m" x="-9999" y="-9999" width="30000" height="30000" maskUnits="userSpaceOnUse"><rect x="-9999" y="-9999" width="30000" height="30000" fill="#fff"/></mask>${'<rect x="-9999" y="-9999" width="30000" height="30000" mask="url(#m)"/>'.repeat(35)}`),
};
