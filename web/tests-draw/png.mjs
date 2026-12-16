// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A PNG reader for the screenshots the tests take (8 bits a channel, RGB or
// RGBA, not interlaced), and a writer for the pictures kept as known.
import { deflateSync, inflateSync } from 'node:zlib';

export function decode(buf) {
    let o = 8, w = 0, h = 0, ch = 0;
    const idat = [];
    while (o < buf.length) {
        const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
        const d = buf.subarray(o + 8, o + 8 + len);
        if (type === 'IHDR') {
            w = d.readUInt32BE(0);
            h = d.readUInt32BE(4);
            if (d[8] !== 8 || d[12] !== 0) throw new Error('png: only 8-bit, not interlaced');
            ch = { 2: 3, 6: 4 }[d[9]];
            if (!ch) throw new Error(`png: colour type ${d[9]}`);
        } else if (type === 'IDAT') idat.push(d);
        o += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idat));
    const out = new Uint8Array(w * h * 4);
    const stride = w * ch;
    let prev = new Uint8Array(stride);
    for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)];
        const line = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
        for (let i = 0; i < stride; i++) {
            const a = i >= ch ? line[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
            let p = 0;
            if (f === 1) p = a;
            else if (f === 2) p = b;
            else if (f === 3) p = (a + b) >> 1;
            else if (f === 4) {
                const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
                p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            line[i] = (line[i] + p) & 255;
        }
        for (let x = 0; x < w; x++) {
            for (let k = 0; k < 3; k++) out[(y * w + x) * 4 + k] = line[x * ch + k];
            out[(y * w + x) * 4 + 3] = ch === 4 ? line[x * ch + 3] : 255;
        }
        prev = line;
    }
    return { width: w, height: h, data: out };
}

const CRC = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
});
const crc = (b) => {
    let c = -1;
    for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
};

export function encode({ width, height, data }) {
    const raw = Buffer.alloc(height * (width * 4 + 1));
    for (let y = 0; y < height; y++) Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
    const chunk = (type, d) => {
        const b = Buffer.alloc(12 + d.length);
        b.writeUInt32BE(d.length, 0);
        b.write(type, 4, 'ascii');
        d.copy(b, 8);
        b.writeUInt32BE(crc(b.subarray(4, 8 + d.length)), 8 + d.length);
        return b;
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
