// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The server side of RFC 6455, text frames only, for the fake control plane.
// No dependencies: the harness installs nothing into the fake CP's image.

import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Completes the upgrade; returns { send(text), close(code?, reason?), onmessage, onclose }. */
export function accept(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
        socket.destroy();
        return null;
    }
    const acceptKey = createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
    const conn = { onmessage: () => {}, onclose: () => {}, open: true };
    let buf = Buffer.alloc(0);
    let parts = [];
    const frame = (op, payload) => {
        const len = payload.length;
        let head;
        if (len < 126) head = Buffer.from([0x80 | op, len]);
        else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
        else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
        return Buffer.concat([head, payload]);
    };
    conn.send = (text) => { if (conn.open) socket.write(frame(1, Buffer.from(text, 'utf8'))); };
    conn.close = (code, reason = '') => {
        if (!conn.open) return;
        conn.open = false;
        let payload = Buffer.alloc(0);
        if (code !== undefined) {
            payload = Buffer.concat([Buffer.alloc(2), Buffer.from(reason, 'utf8')]);
            payload.writeUInt16BE(code, 0);
        }
        try { socket.write(frame(8, payload)); } catch { /* gone */ }
        socket.end();
    };
    socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
            if (buf.length < 2) return;
            const fin = (buf[0] & 0x80) !== 0;
            const op = buf[0] & 0x0f;
            const masked = (buf[1] & 0x80) !== 0;
            let len = buf[1] & 0x7f;
            let off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
            const maskLen = masked ? 4 : 0;
            if (buf.length < off + maskLen + len) return;
            const mask = masked ? buf.subarray(off, off + 4) : null;
            const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
            if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            buf = buf.subarray(off + maskLen + len);
            if (op === 8) { conn.close(); return; }
            if (op === 9) { socket.write(frame(10, payload)); continue; }
            if (op === 10) continue;
            parts.push(payload);
            if (fin) {
                const text = Buffer.concat(parts).toString('utf8');
                parts = [];
                if (op === 1 || op === 0) conn.onmessage(text);
            }
        }
    });
    const end = () => { if (conn.open || !conn.ended) { conn.open = false; conn.ended = true; conn.onclose(); } };
    socket.on('close', end);
    socket.on('error', end);
    return conn;
}
