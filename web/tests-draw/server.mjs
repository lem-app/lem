// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A static server for the test and bench pages. Pages carry the terminal
// frame's policy (internal/control/web/term.html): the tests run under it
// with 'unsafe-inline' taken out of style-src, to show that the renderer
// needs no inline style; the bench pages add connect-src 'self', for the
// harness's own fetches of its recordings, not the renderer's.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const ROOTS = {
    '/web/': '/lem/internal/control/web/',
    '/www/': '/d/src/www/',
    '/rec/': '/d/rec/',
    '/corpus/': '/d/corpus/',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const PRODUCT = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'";
export const POLICIES = {
    strict: PRODUCT.replace(" 'unsafe-inline'", ''),
    bench: `${PRODUCT}; connect-src 'self'`,
};

export function serve(port = 8080) {
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://x');
        const root = Object.keys(ROOTS).find((r) => u.pathname.startsWith(r));
        if (!root) return void res.writeHead(404).end();
        const rel = normalize(u.pathname.slice(root.length));
        if (rel.startsWith('..')) return void res.writeHead(403).end();
        const file = join(ROOTS[root], rel);
        try {
            const s = await stat(file);
            if (!s.isFile()) throw new Error('not a file');
            const h = {
                'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
                'Cache-Control': 'no-store',
                // measureUserAgentSpecificMemory needs a cross-origin isolated page.
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
                'Cross-Origin-Resource-Policy': 'same-origin',
            };
            if (extname(file) === '.html') h['Content-Security-Policy'] = POLICIES[u.searchParams.get('csp') ?? 'strict'];
            res.writeHead(200, h).end(await readFile(file));
        } catch {
            res.writeHead(404).end();
        }
    });
    return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}
