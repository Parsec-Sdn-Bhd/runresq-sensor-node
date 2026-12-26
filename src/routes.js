'use strict';

// The hub's form of a request's key, as the PHP sensor's `RequestKeys` and `RequestBuckets` have it; one list of shared cases holds both to it. A route is a declared pattern (`/orders/{id}`),
// never an address.
const ROUTE_MAX = 160;
const BOUNDS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]; // version 1; one more bucket than bounds
const KEY = /^(?:\/(?:[A-Za-z0-9_.~-]{1,64}|\{[a-z_]{1,32}\}))+$/;
const ID = /^(?:[0-9]+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,})$/;

/** A router uri as a key: a leading slash, and each `{param}` in lower snake case, without an optional mark or a digit. */
function template(uri) {
    return `/${uri.replace(/^\/+/, '')}`.replace(/\{([^}]*)\}/g, (all, found) => {
        const name = found.replace(/\?+$/, '').replace(/([a-z0-9])(?=[A-Z])/g, '$1_').replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replace(/[^a-z_]+/g, '_').replace(/^_+|_+$/g, '');

        return `{${(name === '' ? 'param' : name).slice(0, 32)}}`;
    });
}

/** Whether the hub takes it: nothing that looks like an id. */
function route(key) {
    return typeof key === 'string' && key.length <= ROUTE_MAX && (key === '/' || (KEY.test(key) && !key.slice(1).split('/').some((segment) => ID.test(segment))));
}

/** `2xx` to `5xx`, or null. */
const classOf = (status) => (status >= 200 && status <= 599 ? `${Math.floor(status / 100)}xx` : null);

function bucketOf(ms) {
    let i = 0;
    while (i < BOUNDS_MS.length && ms > BOUNDS_MS[i]) {
        i++;
    }

    return i;
}

module.exports = { BOUNDS_MS, template, route, classOf, bucketOf };
