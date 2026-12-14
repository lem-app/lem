// Sends no cookies and sets no Origin: the connection frame takes the cookies from the
// worker's jar and sets the upstream's own Origin, never a value from here.

(function() {
    const NativeWebSocket = window.WebSocket;
    const parent = window.parent;
    // Addressed to this origin, so a page framed anywhere else posts its sockets to no one.
    const ORIGIN = location.origin;

    const sockets = new Map();

    // Matched by a minted id, not by pathname: two sockets opened to one path before the
    // first assignment would both take it.
    const opening = new Map();
    let nextOpenId = 1;

    // Exactly the parent window, from exactly this origin.
    window.addEventListener('message', (event) => {
        if (event.source !== parent || event.origin !== ORIGIN) return;
        const { type, openId, streamId, data, code, reason, protocol } = event.data || {};

        if (type === 'ws_assign') {
            const ws = opening.get(openId);
            if (!ws) return;
            opening.delete(openId);
            log('ws_assign received, streamId=' + streamId);
            // Closed while it waited: the app already had its close event; only the stream goes
            // back.
            if (ws._readyState === NativeWebSocket.CLOSED) {
                parent.postMessage({ type: 'ws_close', streamId, code: 1000, reason: '' }, ORIGIN);
                return;
            }
            ws._streamId = streamId;
            sockets.set(streamId, ws);
            return;
        }

        const ws = sockets.get(streamId);
        if (!ws) return;

        if (type === 'ws_opened') {
            log('ws_opened, streamId=' + streamId);
            ws._protocol = typeof protocol === 'string' ? protocol : '';
            ws._readyState = NativeWebSocket.OPEN;
            fire(ws, new Event('open'));
        } else if (type === 'ws_message') {
            // A real WebSocket delivers binary as a Blob unless binaryType says otherwise.
            const msg = data instanceof ArrayBuffer && ws.binaryType !== 'arraybuffer'
                ? new Blob([data]) : data;
            fire(ws, new MessageEvent('message', { data: msg }));
        } else if (type === 'ws_closed') {
            log('ws_closed, streamId=' + streamId, 'code=' + code);
            sockets.delete(streamId);
            ws._readyState = NativeWebSocket.CLOSED;
            fire(ws, new CloseEvent('close', { code: code || 1000, reason: reason || '', wasClean: true }));
        }
    });

    function fire(ws, evt) {
        ws.dispatchEvent(evt);
        const handler = ws['on' + evt.type];
        if (handler) handler.call(ws, evt);
    }

    // Fired a tick later: close() never runs the app's handlers from inside itself.
    function failLater(ws) {
        ws._readyState = NativeWebSocket.CLOSED;
        setTimeout(() => {
            fire(ws, new Event('error'));
            fire(ws, new CloseEvent('close', { code: 1006, reason: '', wasClean: false }));
        }, 0);
    }

    function log(msg, ...args) {
        if (!window.__bbDebug) return;
        console.log('[ws-shim] ' + msg, ...args);
    }

    class BitBangWebSocket extends EventTarget {
        constructor(url, protocols) {
            super();
            log('constructed', url);

            this.onopen = null;
            this.onmessage = null;
            this.onclose = null;
            this.onerror = null;
            this.binaryType = 'blob';
            this._readyState = NativeWebSocket.CONNECTING;

            let pathname;
            try {
                const parsed = new URL(url, window.location.href);
                pathname = parsed.pathname + parsed.search;
            } catch (e) {
                pathname = url;
            }

            this.url = url;
            this._protocols = protocols === undefined ? [] : (Array.isArray(protocols) ? protocols.map(String) : [String(protocols)]);
            this._protocol = '';
            this._sending = Promise.resolve();

            const openId = nextOpenId++;
            opening.set(openId, this);
            log('ws_open posted', pathname);
            parent.postMessage({ type: 'ws_open', openId, pathname, protocols: this._protocols }, ORIGIN);
        }

        get readyState() { return this._readyState; }

        send(data) {
            if (this._readyState !== NativeWebSocket.OPEN) {
                throw new DOMException('WebSocket is not open', 'InvalidStateError');
            }
            const isText = typeof data === 'string';
            const streamId = this._streamId;
            // A Blob is read first; later sends stay in order behind it.
            this._sending = this._sending.then(async () => {
                const payload = data instanceof Blob ? await data.arrayBuffer() : data;
                parent.postMessage({ type: 'ws_send', streamId, data: payload, isText }, ORIGIN);
            });
        }

        close(code, reason) {
            if (this._readyState === NativeWebSocket.CLOSING ||
                this._readyState === NativeWebSocket.CLOSED) return;
            if (this._readyState === NativeWebSocket.CONNECTING) {
                // An unassigned stream is given back by ws_assign, which finds the socket CLOSED.
                if (this._streamId !== undefined) {
                    sockets.delete(this._streamId);
                    parent.postMessage({ type: 'ws_close', streamId: this._streamId,
                                         code: 1000, reason: '' }, ORIGIN);
                }
                failLater(this);
                return;
            }
            this._readyState = NativeWebSocket.CLOSING;
            parent.postMessage({
                type: 'ws_close',
                streamId: this._streamId,
                code: code || 1000,
                reason: reason || ''
            }, ORIGIN);
        }

        // Sends are posted, never queued here, so nothing is ever buffered.
        get bufferedAmount() { return 0; }
        get protocol() { return this._protocol; }
        get extensions() { return ''; }

        static get CONNECTING() { return 0; }
        static get OPEN() { return 1; }
        static get CLOSING() { return 2; }
        static get CLOSED() { return 3; }
    }

    // Real WebSockets have the constants on instances too (ws.readyState === ws.OPEN).
    for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
        Object.defineProperty(BitBangWebSocket.prototype, name,
            { value: BitBangWebSocket[name], enumerable: true });
    }

    window.WebSocket = BitBangWebSocket;
    window.NativeWebSocket = NativeWebSocket;
})();
