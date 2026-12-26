'use strict';

// Server errors the app's framework catches and answers itself, which no one else hears of: Express 4 and 5, Fastify and NestJS. Each framework is heard at the place it takes an error, after it was thrown,
// so no line of ours is in its stack; the error is only noted on the request. Once the answer is out, one answered as 500 or above is told, once. Nothing of ours reaches the app: what it does, answers and
// prints is what it would without us, and a fault of ours is swallowed.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const net = require('node:net');
const { pathToFileURL } = require('node:url');
const { subscribe } = require('node:diagnostics_channel');
const express = require('./express');
const fastify = require('./fastify');
const next = require('./next');

const noted = new WeakMap(); // request to the last error its framework took
const patched = new WeakSet();
const hooked = new Set(); // files already waited for

function note(request, error) {
    // 'route' and 'router' are Express's own words for "go on elsewhere".
    if (request !== null && typeof request === 'object' && error !== undefined && error !== null && error !== 'route' && error !== 'router') {
        noted.set(request, { error });
    }
}

/** `holder[name]` notes what `read(args)` finds; `this`, the arguments, what is returned or thrown, `length` and `name` stay its own. */
function listen(holder, name, read) {
    const original = holder?.[name];
    if (typeof original !== 'function' || patched.has(original)) {
        return;
    }
    const wrapped = new Proxy(original, {
        apply(target, self, args) {
            try {
                read(args);
            } catch {
                // Not told.
            }

            return Reflect.apply(target, self, args);
        },
    });
    patched.add(wrapped);
    holder[name] = wrapped;
}

/** Express's own end of a request that has an error and no one left to hand it to. */
function ending(module) {
    const original = module.exports;
    if (typeof original !== 'function' || patched.has(original)) {
        return;
    }
    const wrapped = new Proxy(original, {
        apply(target, self, args) {
            const done = Reflect.apply(target, self, args);
            const [request] = args;

            return new Proxy(done, {
                apply(last, its, given) {
                    try {
                        note(request, given[0]);
                    } catch {
                        // Not told.
                    }

                    return Reflect.apply(last, its, given);
                },
            });
        },
    });
    patched.add(wrapped);
    module.exports = wrapped;
}

function when(file, then) {
    if (!hooked.has(file)) {
        hooked.add(file);
        express.loaded(file, then);
    }
}

const esm = new Set(); // files of packages that are ES modules, heard once the app listens

/** Whether `file` belongs to a package that is ES modules: its parts import one another past Node's module cache, so waiting there hears nothing. */
function isModule(file) {
    for (let at = path.dirname(file); ; at = path.dirname(at)) {
        try {
            return JSON.parse(fs.readFileSync(path.join(at, 'package.json'), 'utf8')).type === 'module';
        } catch (error) {
            if (error.code !== 'ENOENT' || path.dirname(at) === at) {
                return false;
            }
        }
    }
}

/**
 * NestJS 12 and later. By the time its app listens it has loaded NestJS, and importing the same file gives the same module: nothing of it runs twice, and its class is changed as the others are. A
 * request cannot arrive before the import is done. A server of the app's own may listen before NestJS is loaded: a later one is waited for.
 */
function onListen() {
    let done = false;
    listen(net.Server.prototype, 'listen', () => {
        // NestJS needs reflect-metadata before any of it: imported without, it would fail, and stay failed for the app too.
        if (done || typeof Reflect.getOwnMetadata !== 'function') {
            return;
        }
        done = true;
        for (const file of esm) {
            import(pathToFileURL(file).href).then(handlers, () => {});
        }
    });
}

function handlers(exports) {
    listen(exports.ExceptionsHandler?.prototype, 'next', ([error, context]) => {
        const request = context.getArgByIndex(0);
        note(request?.raw ?? request, error);
    });
}

/** Waits for the parts of Express and NestJS the app will load, found as `express.install` finds them: without running any of it. */
function install(bases) {
    for (const base of bases) {
        const from = createRequire(path.resolve(base));
        for (const through of [null, '@nestjs/platform-express']) {
            try {
                const main = (through === null ? from : createRequire(from.resolve(through))).resolve('express');
                const own = createRequire(main);
                when(own.resolve('finalhandler'), (exports, module) => ending(module));
                // Express 4's layer is its own file, Express 5's in the router package.
                const four = path.join(path.dirname(main), 'lib', 'router', 'layer.js');
                const file = fs.existsSync(four) ? four : path.join(path.dirname(own.resolve('router')), 'lib', 'layer.js');
                when(file, (exports) => {
                    listen(exports.prototype, 'handle_error', ([error, request]) => note(request, error));
                    listen(exports.prototype, 'handleError', ([error, request]) => note(request, error));
                });
            } catch {
                // No Express from here.
            }
        }
        try {
            // NestJS answers what its controllers throw itself: Express and Fastify never see it.
            const file = path.join(path.dirname(from.resolve('@nestjs/core')), 'exceptions', 'exceptions-handler.js');
            if (isModule(file)) {
                esm.add(file);
            } else {
                when(file, handlers);
            }
        } catch {
            // No NestJS from here.
        }
    }
}

/** Starts listening; `report(error, { route, method, status })` keeps one. */
function watch(report) {
    express.install();
    next.watch(report);
    fastify.watch((request, error) => note(request, error));
    install([process.argv[1], `${process.cwd()}/-`].filter(Boolean));
    if (esm.size > 0) {
        onListen();
    }
    subscribe('http.server.response.finish', ({ request, response }) => {
        try {
            const found = noted.get(request);
            if (found === undefined) {
                return;
            }
            noted.delete(request);
            if (response.statusCode >= 500) {
                let route = null;
                try {
                    route = express.routeOf(request) ?? fastify.routeOf(request);
                } catch {
                    // Told without it.
                }
                report(found.error, { route, method: String(request.method), status: response.statusCode });
            }
        } catch {
            // Not told.
        }
    });
}

module.exports = { watch, note };
