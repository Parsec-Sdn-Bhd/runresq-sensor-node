'use strict';

// How long the app's web requests take: for each route pattern and status class, a count per latency bound in windows of five minutes, as the PHP sensor's `requests` metrics. Kept in memory, written to
// disk when the window is over or the process ends, sent by the sender. Listens to Node's own notice of a new request: no middleware of the app's is added or moved. A websocket upgrade is not a request.
const { subscribe } = require('node:diagnostics_channel');
const { classOf, bucketOf, BOUNDS_MS } = require('./routes');
const express = require('./express');
const fastify = require('./fastify');

const UNMATCHED = '/unmatched';
const WINDOW_MS = 300 * 1000;
const MAX_KEYS = 200; // of one window
const MAX_PENDING = 10000; // open at once; what is past it is not counted
const LOOK_MS = 100; // how often open requests are looked at, and so how much longer a given up one can seem

const now = performance.now.bind(performance);
const clock = Date.now.bind(Date);
const every = setInterval;
const stop = clearInterval;

let counts = new Map(); // route TAB class to counts
let window = 0;
let keep = null;

/** Hands the window's counts to `keep`, when it is over or `all` says so. */
function flush(all = false) {
    if (counts.size === 0 || (!all && clock() < window + WINDOW_MS)) {
        return;
    }
    const entries = [];
    for (const [key, buckets] of counts) {
        const [route, status] = key.split('\t');
        entries.push({ route, status_class: status, window_start: new Date(window).toISOString().replace('.000Z', 'Z'), bucket_version: 1, counts: buckets });
    }
    counts = new Map();
    keep(entries);
}

function record(route, status, ms) {
    const current = Math.floor(clock() / WINDOW_MS) * WINDOW_MS;
    if (current !== window) {
        flush(true);
        window = current;
    }
    let key = `${route}\t${status}`;
    if (!counts.has(key) && counts.size >= MAX_KEYS) {
        key = `${UNMATCHED}\t${status}`;
    }
    let buckets = counts.get(key);
    if (buckets === undefined) {
        counts.set(key, (buckets = new Array(BOUNDS_MS.length + 1).fill(0)));
    }
    buckets[bucketOf(ms)]++;
}

/** The request is over: answered, or given up by the one who asked. */
function done(request, response, from) {
    let route = null;
    try {
        route = express.routeOf(request) ?? fastify.routeOf(request);
    } catch {
        // Told as unmatched.
    }
    // Given up before any answer: what a web server logs as 499.
    const status = classOf(response.headersSent ? response.statusCode : 499);
    if (status !== null) {
        record(route ?? UNMATCHED, status, Math.round(now() - from));
    }
}

const pending = new Map(); // response to what is known of its request
let looking = null;

function settle(response) {
    const asked = pending.get(response);
    if (asked === undefined) {
        return;
    }
    pending.delete(response);
    done(asked.request, response, asked.from);
}

/** A request given up is told by no channel: what is still open is looked at, by two flags that are only read. The look stops itself once nothing is open: not at each answer, which would cost a timer a request. */
function givenUp() {
    if (pending.size === 0 && looking !== null) {
        stop(looking);
        looking = null;
    }
    for (const [response, { request }] of pending) {
        try {
            if (response.destroyed || request.socket?.destroyed) {
                settle(response);
            }
        } catch {
            pending.delete(response);
        }
    }
}

/** Starts counting; `sink(entries)` keeps what a window held. No listener is added to the request, the response or their socket. */
function watch(sink) {
    keep = sink;
    subscribe('http.server.request.start', ({ request, response }) => {
        try {
            if (pending.size < MAX_PENDING) {
                pending.set(response, { request, from: now() });
                looking ??= every(givenUp, LOOK_MS).unref();
            }
        } catch {
            // Not counted.
        }
    });
    subscribe('http.server.response.finish', ({ response }) => {
        try {
            settle(response);
        } catch {
            // Not counted.
        }
    });
}

/** The process is ending: what was given up just before is looked at once more, and the window goes to disk. */
function close() {
    givenUp();
    flush(true);
}

module.exports = { watch, flush, close };
