'use strict';

// Next.js server errors. Next's route code hands every one of them, of a page, a route handler, an API route or a server action, to `instrumentationOnRequestError`, with or without an
// `instrumentation` file in the app. Its export is put behind one that tells the sensor and then calls Next's own, so the app's own `onRequestError` runs as before and no file of the app changes.
// Middleware (`proxy`) errors do not come this way. A fault of ours is swallowed.
const path = require('node:path');
const { createRequire } = require('node:module');
const express = require('./express');

const FILE = 'next/dist/server/lib/router-utils/instrumentation-globals.external.js';
// Thrown by Next to steer itself (`redirect()`, `notFound()`, a page found to be dynamic): not errors.
const SIGNAL = /^(NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_TO_)/;

/** Next's `routePath` (`/docs/[[...slug]]`) in the hub's form, or null. */
function routeOf(context, method) {
    let declared = context.routePath;
    if (typeof declared !== 'string' || !declared.startsWith('/')) {
        return null;
    }
    // A server action is told with the page's file on the end. Only that one segment: `page` and `route` may be folders' names too, and a route handler is told without its file.
    if (context.routerKind === 'App Router' && context.routeType === 'render' && method !== 'GET' && method !== 'HEAD') {
        declared = declared.replace(/\/page$/, '') || '/';
    }
    declared = declared.split('/').filter((part) => !part.startsWith('@') && !/^\(.*\)$/.test(part)).join('/') || '/';

    return express.convert(declared.replace(/\[\[?(?:\.\.\.)?([A-Za-z_]\w*)\]\]?/g, ':$1'));
}

function tell(report, error, request, context) {
    // `next build` renders pages too, and `next dev` is where the app is being written.
    if (process.env.NEXT_PHASE === 'phase-production-build' || process.env.NODE_ENV === 'development') {
        return;
    }
    const digest = error !== null && typeof error === 'object' ? error.digest : undefined;
    if (typeof digest === 'string' && SIGNAL.test(digest)) {
        return;
    }
    // The visitor dropped the connection while the app was still reading what they sent: Node's server ends the request with this. The same words from a call the app makes come from Node's client.
    if (error?.code === 'ECONNRESET' && error.message === 'aborted' && /\(node:(_http_server|internal\/http\/server):/.test(String(error.stack))) {
        return;
    }
    const method = String(request?.method);
    let route = null;
    try {
        route = routeOf(context, method);
    } catch {
        // Told without it.
    }
    // No status: a page that failed while streaming has answered 200 already.
    report(error, { route, method });
}

/** Waits for the Next the app will load, found as Express is: without running any of it. */
function watch(report, bases = [process.argv[1], `${process.cwd()}/-`]) {
    const seen = new Set();
    for (const base of bases.filter(Boolean)) {
        try {
            const file = createRequire(path.resolve(base)).resolve(FILE);
            if (seen.has(file)) {
                continue;
            }
            seen.add(file);
            express.loaded(file, (exports, module) => {
                // Next's exports cannot be redefined: the module hands out a copy with this one changed.
                const descriptors = Object.getOwnPropertyDescriptors(exports);
                const original = exports.instrumentationOnRequestError;
                if (typeof original !== 'function') {
                    return;
                }
                const wrapped = new Proxy(original, {
                    apply(target, self, args) {
                        try {
                            tell(report, args[2], args[3], args[4]);
                        } catch {
                            // Not told.
                        }

                        return Reflect.apply(target, self, args);
                    },
                });
                descriptors.instrumentationOnRequestError = { enumerable: true, get: () => wrapped };
                module.exports = Object.defineProperties({}, descriptors);
            });
        } catch {
            // No Next from here.
        }
    }
}

module.exports = { watch, routeOf };
