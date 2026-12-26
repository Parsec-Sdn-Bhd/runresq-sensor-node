'use strict';

// The declared pattern of the route Express matched, such as `/orgs/{org}/users/{id}`. Express keeps a mounted router's path only as a regular expression, and `req.baseUrl` is the address itself, which may
// hold a person's name: so the one thing changed in Express is `use`, which the app calls as it starts, to remember the path it was given. Nothing on a request's way is touched, and what leaves is put
// together from declared strings only. Where it cannot be told for certain, null.
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { template, route } = require('./routes');

const TAG = Symbol('runresq.mount');
const MAX_DEPTH = 16;
const MAX_CANDIDATES = 16;
const patched = new WeakSet();
const found = new WeakMap(); // route object to what was found of it
let mounts = 0; // every `use` may change what a route is reached by

const isPath = (value) => typeof value === 'string';

/** What `use` was given, as Express reads it: the path, `/` when there is none, and the functions. */
function read(args) {
    let first = args[0];
    while (Array.isArray(first) && first.length > 0) {
        first = first[0];
    }
    const pathed = typeof args[0] !== 'function' && typeof first !== 'function';

    return { path: pathed ? args[0] : '/', functions: args.slice(pathed ? 1 : 0).flat(Infinity) };
}

/** Notes on the layers `use` has just added what it was given. `sub` is the app mounted by this one, which its layer hides. */
function note(stack, args, application) {
    const { path, functions } = read(args);
    mounts++;
    if (!Array.isArray(stack) || functions.length === 0 || functions.length > stack.length) {
        return;
    }
    const from = stack.length - functions.length;
    functions.forEach((handler, i) => {
        const layer = stack[from + i];
        if (application) {
            if (typeof handler?.handle === 'function' && typeof handler.set === 'function') {
                layer[TAG] = { path: isPath(path) ? path : null, sub: handler };
            }
        } else {
            layer[TAG] = { path: isPath(path) ? path : null };
        }
    });
}

/** `this`, the arguments, what is returned or thrown, `length` and `name` stay `use`'s own. */
function wrap(holder, application) {
    const original = holder?.use;
    if (typeof original !== 'function' || patched.has(original)) {
        return;
    }
    const wrapped = new Proxy(original, {
        apply(target, self, args) {
            const result = Reflect.apply(target, self, args);
            try {
                note(application ? stackOf(self) : self.stack, args, application);
            } catch {
                // This mount is unknown: its routes are not told.
            }

            return result;
        },
    });
    patched.add(wrapped);
    holder.use = wrapped;
}

/** Calls `then` with a module's exports once it has run. No loader function of Node's is wrapped, so no stack the app prints gains a frame. */
function loaded(file, then) {
    const cache = Module._cache;
    const tell = (module) => {
        try {
            then(module.exports, module);
        } catch {
            // No routes are told.
        }
    };
    if (cache[file] !== undefined) {
        tell(cache[file]);

        return;
    }
    const plain = (object, name, value) => Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
    // Node puts the module in its cache before running it, and marks it `loaded` after: both are waited for once.
    Object.defineProperty(cache, file, {
        configurable: true,
        enumerable: false,
        get: () => undefined,
        set(module) {
            plain(cache, file, module);
            Object.defineProperty(module, 'loaded', {
                configurable: true,
                enumerable: true,
                get: () => false,
                set(value) {
                    plain(module, 'loaded', value);
                    tell(module);
                },
            });
        },
    });
}

/**
 * Watches the Express the app will load, loaded by `require` or `import`. It is looked for from the app's main file and from the working folder, without running any of it: a second copy installed
 * elsewhere is not seen, and its routes are not told.
 */
function install(bases = [process.argv[1], `${process.cwd()}/-`]) {
    const seen = new Set();
    // With pnpm a NestJS app cannot reach Express itself: its adapter can.
    for (const [base, through] of bases.flatMap((found) => [[found, null], [found, '@nestjs/platform-express']])) {
        try {
            let from = createRequire(path.resolve(base));
            if (through !== null) {
                from = createRequire(from.resolve(through));
            }
            const main = from.resolve('express');
            if (seen.has(main)) {
                continue;
            }
            seen.add(main);
            const lib = path.join(path.dirname(main), 'lib');
            loaded(path.join(lib, 'application.js'), (exports) => wrap(exports, true));
            // Express 4's router is an object with `use`, Express 5's a constructor in a package of its own.
            const own = path.join(lib, 'router', 'index.js');
            if (fs.existsSync(own)) {
                loaded(own, (exports) => wrap(exports, false));
            } else {
                loaded(createRequire(main).resolve('router'), (exports) => wrap(exports?.prototype, false));
            }
        } catch {
            // No Express from here.
        }
    }
}

const join = (prefix, path) => `${prefix.replace(/\/+$/, '')}${path === '/' && prefix.replace(/\/+$/, '') !== '' ? '' : path}`;

/** An app's layers. Express 4 has them in `_router`, made with the first route; reading its `router` throws. */
const stackOf = (app) => (app._router ? app._router.stack : typeof app.lazyrouter === 'function' ? undefined : app.router?.stack);

/** Every declared path by which `wanted` is reached; null for a way through a mount that is not known. */
function walk(stack, prefix, wanted, out, depth) {
    if (!Array.isArray(stack) || depth > MAX_DEPTH) {
        return;
    }
    for (const layer of stack) {
        if (out.length >= MAX_CANDIDATES) {
            return;
        }
        // A router that cannot be read keeps its own routes to itself, and no one else's.
        try {
            if (layer.route !== undefined) {
                if (layer.route === wanted) {
                    out.push(prefix !== null && isPath(wanted.path) ? join(prefix, wanted.path) : null);
                }
                continue;
            }
            const tag = layer[TAG];
            const inner = tag?.sub ? stackOf(tag.sub) : layer.handle?.stack;
            if (inner !== undefined) {
                walk(inner, prefix !== null && isPath(tag?.path) ? join(prefix, tag.path) : null, wanted, out, depth + 1);
            }
        } catch {
            // Skipped.
        }
    }
}

/** A declared Express path in the hub's form, or null for one with a wildcard, a regular expression, an optional part in braces or anything else the hub has no form for. */
function convert(declared) {
    if (/[*(){}[\]+!\\|^$"]/.test(declared)) {
        return null;
    }
    const named = declared.replace(/:([A-Za-z_]\w*)\??(?=\/|$)/g, '{$1}');
    if (named.includes(':') || named.includes('?')) {
        return null;
    }
    const key = template(named.length > 1 ? named.replace(/\/$/, '') : named);

    return route(key) ? key : null;
}

/** Whether an address could have been matched by the pattern. Used only to choose between the ways a router mounted twice is reached. */
function fits(pattern, address) {
    const want = pattern.split('/').filter((part) => part !== '');
    const have = address.split('?')[0].split('/').filter((part) => part !== '');

    return want.length === have.length && want.every((part, i) => part.startsWith(':') || part.toLowerCase() === have[i].toLowerCase());
}

/** The pattern of the route that answered `request`, or null. */
function routeOf(request) {
    const matched = request.route;
    let app = request.app;
    if (matched === null || typeof matched !== 'object' || typeof app !== 'function') {
        return null;
    }
    for (let depth = 0; app.parent && depth < MAX_DEPTH; depth++) {
        app = app.parent;
    }
    let known = found.get(matched);
    if (known === undefined || known.mounts !== mounts || known.app !== app) {
        const declared = [];
        walk(stackOf(app), '', matched, declared, 0);
        const distinct = [...new Set(declared)];
        known = { mounts, app, distinct, keys: distinct.map((path) => (path === null ? null : convert(path))) };
        found.set(matched, known);
    }
    const { distinct, keys } = known;
    if (distinct.length === 1) {
        return keys[0];
    }
    if (distinct.includes(null)) {
        return null;
    }
    const chosen = distinct.flatMap((path, i) => (fits(path, String(request.originalUrl)) ? [i] : []));

    return chosen.length === 1 ? keys[chosen[0]] : null;
}

module.exports = { install, routeOf, convert, note, loaded };
