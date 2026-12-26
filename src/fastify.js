'use strict';

// The declared pattern of the route Fastify matched. Fastify says when an instance is made; one `onRequest` hook, added then and so before the app's, notes the pattern on the request. It answers at once
// and changes nothing. An instance made before the sensor loaded is not told of.
const { subscribe } = require('node:diagnostics_channel');
const { convert } = require('./express');

const ROUTE = Symbol('runresq.route');

function note(request, reply, done) {
    try {
        // Fastify 4.10 and later: the path as declared, with its prefix. There is none for a 404.
        request.raw[ROUTE] = request.routeOptions?.url;
    } catch {
        // Not told.
    }
    done();
}

/** `failed(request, error)` hears each error an instance takes. */
function watch(failed) {
    subscribe('fastify.initialization', ({ fastify }) => {
        try {
            fastify.addHook('onRequest', note);
            fastify.addHook('onError', (request, reply, error, done) => {
                try {
                    failed?.(request.raw, error);
                } catch {
                    // Not told.
                }
                done();
            });
        } catch {
            // Its routes are not told.
        }
    });
}

/** The pattern of the route that answered the request `raw`, in the hub's form, or null. */
const routeOf = (raw) => (typeof raw[ROUTE] === 'string' ? convert(raw[ROUTE]) : null);

module.exports = { watch, routeOf };
