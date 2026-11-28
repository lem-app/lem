/**
 * BitBang WebSocket Shim
 *
 * Replaces the browser's WebSocket with an implementation that tunnels
 * over the BitBang SWSP data channel. Loaded into the device iframe
 * before the app's own scripts.
 *
 * Communication with the parent -- the connection frame, same origin as this
 * page -- uses postMessage. The whole vocabulary, with connection.js's
 * SocketBridge as the other end:
 *
 *   iframe -> parent  ws_open    { openId, pathname, protocols }
 *                     ws_send    { streamId, data, isText }
 *                     ws_close   { streamId, code, reason }
 *   parent -> iframe  ws_assign  { openId, streamId }
 *                     ws_opened  { streamId, protocol }
 *                     ws_message { streamId, data }
 *                     ws_closed  { streamId, code, reason }
 *
 * Lem: the shim no longer sends cookies; the connection frame takes them
 * from the worker's jar itself and sets the WebSocket's Origin to the
 * upstream's own, never a value from here (ADR-0003 App. B). It forwards
 * the requested subprotocols and reports the selected one. Its listener
 * checks the origin as well as the source (ADR-0003 App. B).
 */

(function() {
    const NativeWebSocket = window.WebSocket;
    const parent = window.parent;
    // The connection frame is this page's own origin. Addressed to it, so a
    // page framed anywhere else posts its sockets to no one.
    const ORIGIN = location.origin;

    // Sockets the bootstrap has given a stream, by streamId.
    const sockets = new Map();

    // Sockets waiting for their stream, by an id this file mints. ws_open
    // carries the id and ws_assign echoes it, so each assignment finds the
    // socket that asked for it. They used to be matched on pathname, and two
    // sockets opened to one path before the first assignment both took it.
    const opening = new Map();
    let nextOpenId = 1;

    // The cookie mirror that used to be here -- a BroadcastChannel listener
    // writing jar updates into document.cookie -- is in device-shim.js now,
    // with the rest of the mirror. See the note there for why it had to move:
    // from here its writes went through the setter that forwards to the jar,
    // and came back without their expiry.

    // Listen for messages from the connection frame: exactly the parent
    // window, from exactly this origin.
    window.addEventListener('message', (event) => {
        if (event.source !== parent || event.origin !== ORIGIN) return;
        const { type, openId, streamId, data, code, reason, protocol } = event.data || {};

        if (type === 'ws_assign') {
            const ws = opening.get(openId);
            if (!ws) return;
            opening.delete(openId);
            log('ws_assign received, streamId=' + streamId);
            // Closed while it waited: the app has already had its close
            // event, so all that's left is to give the stream back.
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
            // Binary comes from the bootstrap as an ArrayBuffer. A real
            // WebSocket hands it over as a Blob unless binaryType says
            // otherwise.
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

    // A socket closed before it opened fails, as a real one does: error,
    // then close with 1006. Fired a tick later, since close() never runs
    // the app's handlers from inside itself.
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

            // The device path. This origin is the device's, so a page's
            // ws://<here>/path is just /path; the connection frame adds a
            // proxied app's target.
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

            // Ask the connection frame for a stream; ws_assign answers with
            // its id.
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
            // A Blob is read first; sends stay in order behind it.
            this._sending = this._sending.then(async () => {
                const payload = data instanceof Blob ? await data.arrayBuffer() : data;
                parent.postMessage({ type: 'ws_send', streamId, data: payload, isText }, ORIGIN);
            });
        }

        close(code, reason) {
            if (this._readyState === NativeWebSocket.CLOSING ||
                this._readyState === NativeWebSocket.CLOSED) return;
            if (this._readyState === NativeWebSocket.CONNECTING) {
                // A stream already assigned is given back now. One not yet
                // assigned is given back by ws_assign, which finds the
                // socket CLOSED.
                if (this._streamId !== undefined) {
                    sockets.delete(this._streamId);
                    parent.postMessage({ type: 'ws_close', streamId: this._streamId,
                                         code: 1000, reason: '' }, ORIGIN);
                }
                failLater(this);
                return;
            }
            // Open: the bootstrap answers with ws_closed, and that fires close.
            this._readyState = NativeWebSocket.CLOSING;
            parent.postMessage({
                type: 'ws_close',
                streamId: this._streamId,
                code: code || 1000,
                reason: reason || ''
            }, ORIGIN);
        }

        // Sends are posted to the connection frame, not queued here, so
        // nothing is ever buffered. The subprotocol is the one the upstream
        // selected; no extension is negotiated.
        get bufferedAmount() { return 0; }
        get protocol() { return this._protocol; }
        get extensions() { return ''; }

        // Standard WebSocket constants
        static get CONNECTING() { return 0; }
        static get OPEN() { return 1; }
        static get CLOSING() { return 2; }
        static get CLOSED() { return 3; }
    }

    // A real WebSocket has the constants on instances too, and
    // `ws.readyState === ws.OPEN` is how a lot of code checks.
    for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
        Object.defineProperty(BitBangWebSocket.prototype, name,
            { value: BitBangWebSocket[name], enumerable: true });
    }

    // Replace the global WebSocket
    window.WebSocket = BitBangWebSocket;
    // Keep native available in case someone needs it
    window.NativeWebSocket = NativeWebSocket;
})();
