/**
 * BitBang runtime: what more than one of its pieces needs.
 *
 * Loaded by an app's connection frame (label-start.html, before
 * app-frame.js) and by the label worker (importScripts in label-sw.js). A
 * plain script, so it runs in the worker too: everything in it is a global,
 * and none of it touches the DOM.
 *
 * Lem: upstream's URL-fragment grammar (parseFragment, parseUrlFlags,
 * splitDeviceURL, targetPrefix) is gone with routing by LAN target, which a
 * frame message could poison (ADR-0001 defect 5); a resource origin is one
 * resource's, computed from IDs (ADR-0003 §3). extractDTLSFingerprint is gone
 * too: lem-protocol.js's strict grammar replaces it, and CandidateQueue moved
 * into lem-frame.js. See docs/fork/UPSTREAM.md.
 */

// -- Between the label worker and the connection frame -----------------------

// How much of a request body the worker may hand the connection frame beyond
// what the frame has sent on to the device. Both start with it; the frame
// raises the limit with upload_credit as it sends.
const UPLOAD_CREDIT = 1 << 20;
