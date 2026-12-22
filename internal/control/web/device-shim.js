// None of this is a security boundary: app script can undo any of it and gains nothing past its own
// origin.
// No frame message may open a URL.

(function() {
    if (window.parent === window) return;

    // An app opened for the first time is given the keys while this window is still empty, and has
    // them as its page comes; except in WebKit, which moves them for no call from outside. There the
    // page takes them itself, by its element's own focus(), and again for a while: a page only just
    // parsed may get nothing yet. Only keys the frame around holds: in an app opened and left
    // meanwhile they are elsewhere, and a page takes none by coming up. Never in Chromium (the one
    // with this policy): an element focused in Lem's frame has it put the keys back as that frame is
    // hidden. Not in a frame of the app's own, nor in a document that may not read its parent.
    function takeKeys(tries) {
        try {
            var around = window.parent, frame = window.frameElement;
            if (document.featurePolicy || around.location.pathname !== '/__bb/start'
                || !around.document.hasFocus() || around.document.activeElement === frame) return;
            frame.focus();
            if (around.document.activeElement !== frame && tries > 1) setTimeout(takeKeys, 50, tries - 1);
        } catch (e) {}
    }
    // Not in the event: a page busy until then has not been told yet of keys that went elsewhere
    // meanwhile, and would take them.
    document.addEventListener('DOMContentLoaded', function() { setTimeout(takeKeys, 0, 20); });

    // The worker's jar is the truth. document.cookie reads this mirror, never the browser's own,
    // which another
    // device's page could plant through a parent Domain (cookie tossing). A mirror write must never
    // go back to
    // the jar: forwarding them once stripped every cookie's expiry.

    var nativeCookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    var shadow = {};

    var overridden = false;

    function shadowSet(str) {
        var parts = String(str).split(';');
        var eq = parts[0].indexOf('=');
        if (eq < 0) return;
        var name = parts[0].slice(0, eq).trim();
        var value = parts[0].slice(eq + 1).trim();
        var path = '/', expires = null;
        for (var i = 1; i < parts.length; i++) {
            var a = parts[i].trim(), k = a.split('=')[0].toLowerCase(), v = a.slice(a.indexOf('=') + 1);
            if (k === 'path' && v) path = v;
            else if (k === 'max-age') expires = Date.now() + (parseInt(v, 10) || 0) * 1000;
            else if (k === 'expires' && expires === null) {
                var t = Date.parse(v);
                if (!isNaN(t)) expires = t;
            }
        }
        if (value === '' || (expires !== null && expires <= Date.now())) delete shadow[name];
        else shadow[name] = { value: value, path: path, expires: expires };
    }

    function shadowGet() {
        var now = Date.now(), here = location.pathname, out = [];
        for (var name in shadow) {
            var c = shadow[name];
            if (c.expires !== null && c.expires <= now) continue;
            if (here.indexOf(c.path) !== 0) continue;
            out.push(name + '=' + c.value);
        }
        return out.join('; ');
    }

    function mirrorCookie(str) {
        if (overridden) shadowSet(str);
        else document.cookie = str;
    }

    // A worker cannot put Set-Cookie on a response it builds, hence X-BB-Set-Cookie. Mirrored in
    // the same tick,
    // so app code reading document.cookie right after the response sees the new value.
    function applyCookieHeader(headerValue) {
        if (!headerValue) return;
        try {
            var list = JSON.parse(headerValue);
            for (var i = 0; i < list.length; i++) {
                mirrorCookie(list[i]);
            }
        } catch (e) {}
    }

    // Installed before anything fills the mirror, so mirrorCookie knows where to write.
    try {
        if (nativeCookie && nativeCookie.configurable) {
            Object.defineProperty(document, 'cookie', {
                get: function() { return shadowGet(); },
                set: function(value) {
                    shadowSet(value);
                    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
                    if (sw && window.__bbJarKey) {
                        sw.postMessage({ type: 'cookie_write', value: String(value) });
                    }
                },
                configurable: true,
            });
            overridden = true;
        }
    } catch (e) {}

    // Written with mirrorCookie, so none of it echoes back to the jar.
    var initial = window.__bbCookies;
    if (initial && initial.length) {
        for (var ci = 0; ci < initial.length; ci++) mirrorCookie(initial[ci]);
    }

    // A BroadcastChannel is per origin, so only this device's pages hear it.
    try {
        var cookieChannel = new BroadcastChannel('bitbang-cookies');
        cookieChannel.onmessage = function(event) {
            var d = event.data || {};
            if (d.jarKey !== window.__bbJarKey) return;
            // A worker from before mirrorStrings sends the jar's objects, and can still be running
            // for a moment after a deploy.
            var cookies = d.cookies || [];
            for (var i = 0; i < cookies.length; i++) {
                var c = cookies[i];
                if (typeof c === 'string') { mirrorCookie(c); continue; }
                var s = c.name + '=' + c.value + ';path=' + c.path;
                if (typeof c.expires === 'number') {
                    s += ';expires=' + new Date(c.expires).toUTCString();
                }
                mirrorCookie(s);
            }
        };
    } catch (e) {}

    // Listeners fire in registration order, so wrapping the constructor puts our readystatechange
    // first and the
    // cookie is fresh by the time the app's handler reads it.
    var OrigXHR = window.XMLHttpRequest;
    function WrappedXHR() {
        var xhr = new OrigXHR();
        xhr.addEventListener('readystatechange', function() {
            if (xhr.readyState === 4) {
                applyCookieHeader(xhr.getResponseHeader('X-BB-Set-Cookie'));
            }
        });
        return xhr;
    }
    WrappedXHR.prototype = OrigXHR.prototype;
    WrappedXHR.UNSENT = 0;
    WrappedXHR.OPENED = 1;
    WrappedXHR.HEADERS_RECEIVED = 2;
    WrappedXHR.LOADING = 3;
    WrappedXHR.DONE = 4;
    window.XMLHttpRequest = WrappedXHR;

    var origOpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function(method, url) {
        // A sync XHR bypasses the service worker, so it could never reach the device.
        if (arguments.length > 2 && arguments[2] === false) {
            arguments[2] = true;
        }
        return origOpen.apply(this, arguments);
    };

    var origFetch = window.fetch;
    if (origFetch) {
        window.fetch = function(input, init) {
            // Our .then runs before the caller's, so document.cookie is synced first.
            return origFetch.call(this, input, init).then(function(response) {
                applyCookieHeader(response.headers.get('X-BB-Set-Cookie'));
                return response;
            });
        };
    }

    // A label host serves no script but ours. A page's own registration is reported as success with
    // ours, and
    // unregistering ours is refused: without it nothing on this origin reaches the device.
    if (navigator.serviceWorker) {
        navigator.serviceWorker.register = function(scriptURL) {
            console.log('[BitBang] Ignored a service worker registration from the device page:', scriptURL);
            return Promise.resolve(navigator.serviceWorker.ready);
        };
    }
    var Registration = window.ServiceWorkerRegistration;
    if (Registration && Registration.prototype.unregister) {
        var origUnregister = Registration.prototype.unregister;
        Registration.prototype.unregister = function() {
            var w = this.active || this.waiting || this.installing;
            if (w && new URL(w.scriptURL).pathname === '/__bitbang__/label-sw.js') {
                console.log('[BitBang] Refused to unregister the BitBang worker');
                return Promise.resolve(true);
            }
            return origUnregister.apply(this, arguments);
        };
    }

    function samePath(href) {
        try {
            var u = new URL(href, document.baseURI);
            if (u.origin !== location.origin) return null;
            return u.pathname + u.search + u.hash;
        } catch (e) {
            return null;
        }
    }

    // Whether w or a frame below it answers to a name. A frame of another origin does not tell its
    // own, so the element that holds it is asked too.
    function holdsName(w, name) {
        try {
            if (w.name === name) return true;
            var els = w.document.querySelectorAll('iframe,frame,object');
            for (var i = 0; i < els.length; i++) if (els[i].name === name) return true;
        } catch (e) {}
        for (var j = 0; j < w.length; j++) if (holdsName(w[j], name)) return true;
        return false;
    }

    // Whether the browser would make a new window for a target. One named after no frame of the app
    // does, as _blank does.
    function opensWindow(target) {
        var t = (target || '').toLowerCase();
        if (t === '' || t === '_self' || t === '_parent' || t === '_top') return false;
        if (t === '_blank') return true;
        var top = window;
        try {
            while (top.parent !== top && top.parent.location.pathname !== '/__bb/start') top = top.parent;
        } catch (e) {}
        return !holdsName(top, target);
    }

    // A page of this app in a new window asks the network for its address, which is the control
    // plane, before any script runs: it opens here instead.
    var origWindowOpen = window.open;
    window.open = function(url, target, features) {
        var t = String(target || '_blank');
        if (!opensWindow(t)) return origWindowOpen.apply(window, arguments);
        var path = samePath(url === undefined || url === '' ? 'about:blank' : url);
        if (path === null) {
            if (t.charAt(0) !== '_') return origWindowOpen.apply(window, arguments);
            return origWindowOpen.call(window, url, '_blank', 'noopener,noreferrer');
        }
        location.assign(path);
        return null;
    };

    // By the event's path: from outside a shadow root its target is the root's host, not the link.
    function linkOf(event) {
        var path = event.composedPath();
        for (var i = 0; i < path.length; i++) {
            var name = path[i].localName;
            if ((name === 'a' || name === 'area') && hrefOf(path[i])) return path[i];
        }
        return null;
    }

    // An SVG link's href and target are objects that hold the string.
    function text(v) { return v && typeof v === 'object' ? v.baseVal : v || ''; }
    function hrefOf(a) { return text(a.href); }

    // Where an element says nothing, the page's first <base target> decides.
    function targetOf(own) {
        if (own) return own;
        var base = document.querySelector('base[target]');
        return base ? base.target : '';
    }

    function onLinkActivate(event) {
        if (event.defaultPrevented) return;
        var a = linkOf(event);
        if (!a || a.hasAttribute('download')) return;
        var path = samePath(hrefOf(a));
        if (path === null) {
            // Never into this frame, which frame-src 'self' would refuse.
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            return;
        }
        var newTab = event.type === 'auxclick'
            ? event.button === 1
            : (event.button === 0 && (event.ctrlKey || event.metaKey || event.shiftKey
                || opensWindow(targetOf(text(a.target)))));
        if (!newTab) return;
        event.preventDefault();
        location.assign(path);
    }

    // A form for a new window is sent in this one. By attributes: a field may be named "action" or
    // "target", and hides the form's own property.
    function onSubmit(event) {
        if (event.defaultPrevented) return;
        var form = event.composedPath()[0], by = event.submitter;
        var from = by && by.hasAttribute('formtarget') ? by : form;
        var name = from === form ? 'target' : 'formtarget';
        var action = by && by.getAttribute('formaction') || form.getAttribute('action') || location.href;
        if (samePath(action) === null || !opensWindow(targetOf(from.getAttribute(name)))) return;
        from.setAttribute(name, '_self');
    }

    // Bubble phase, on window: an app that handles the click itself is left alone.
    window.addEventListener('click', onLinkActivate);
    window.addEventListener('auxclick', onLinkActivate);
    window.addEventListener('submit', onSubmit);

    // An Enter or Space that opened this app in the dashboard, and is still held when the page gets
    // the keys, would press what has the focus here again and again. Its repeats are dropped; a key
    // that went down here repeats as ever. Added before the page's own listeners, so none sees them.
    var here = {};
    window.addEventListener('keydown', function(event) {
        if (!event.isTrusted || (event.key !== 'Enter' && event.key !== ' ')) return;
        if (!event.repeat) here[event.key] = true;
        else if (!here[event.key]) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, true);
    window.addEventListener('keyup', function(event) { delete here[event.key]; }, true);
    window.addEventListener('blur', function() { here = {}; });
})();
