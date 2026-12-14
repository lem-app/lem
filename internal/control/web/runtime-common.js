// A plain script, not a module, so the label worker can importScripts it: everything is a global
// and nothing touches the DOM.

// Both sides start from this; the frame raises it with upload_credit as it sends.
const UPLOAD_CREDIT = 1 << 20;
