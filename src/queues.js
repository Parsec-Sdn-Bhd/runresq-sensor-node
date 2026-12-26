'use strict';

// BullMQ queues: the hub's three queue readings, taken once a minute through the `Queue` objects the app itself made. No connection is opened and no setting or password is read: without a `Queue` of
// the app's in this process, nothing is read. Of a job only the times of the oldest waiting one are read, never its name or data. Nothing of ours reaches the app, and a fault of ours is swallowed.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { loaded } = require('./express');

const MAX_QUEUES = 20; // as the PHP sensor reads at most
const NAME = /^[A-Za-z0-9._:/-]{1,64}$/; // the hub's form of a reading's subject
const WAIT_MS = 5000;

const queues = []; // weak references: a queue the app drops is dropped here too
const busy = new WeakSet();
const patched = new WeakSet();
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(\.\d{1,3}){3}|0\.0\.0\.0)$/i;
const MAX_LEFT = 50;

/**
 * Whether the client's Redis is this server's own: reached by loopback, by a unix socket, or with no host named. Its queues are then this server's alone, and are reported as such; any other is shared by
 * the servers that name it. Read from the client's own options. The address itself goes nowhere.
 */
function ownServer(client) {
    const options = client?.options;
    if (client?.isCluster || !options || options.sentinels) {
        return false;
    }
    const socket = options.socket ?? options;
    if (typeof socket.path === 'string' && socket.path !== '') {
        return true;
    }
    let host = socket.host;
    if (host === undefined && typeof options.url === 'string') {
        try {
            host = new URL(options.url).hostname;
        } catch {
            return false;
        }
    }

    return !host || LOOPBACK.test(host);
}

/** Hears of every `Queue` the app makes: its constructor asks `waitUntilReady`, in BullMQ 5 and 6 alike. */
function hook(Queue) {
    const prototype = Queue?.prototype;
    const original = prototype?.waitUntilReady;
    if (typeof original !== 'function' || patched.has(prototype)) {
        return;
    }
    patched.add(prototype);
    const heard = new WeakSet();
    const wrapped = new Proxy(original, {
        apply(target, self, args) {
            try {
                if (!heard.has(self)) {
                    heard.add(self);
                    queues.push(new WeakRef(self));
                }
            } catch {
                // This queue is not read.
            }

            return Reflect.apply(target, self, args);
        },
    });
    Object.defineProperty(prototype, 'waitUntilReady', { value: wrapped, writable: true, configurable: true });
}

/** Watches the BullMQ the app will load. Node takes its CommonJS build for `require` and `import` alike. Where the app has none, nothing is loaded. */
function watch(bases = [process.argv[1], `${process.cwd()}/-`]) {
    const seen = new Set();
    // With pnpm a NestJS app may reach BullMQ only through its module.
    for (const [base, through] of bases.flatMap((found) => [[found, null], [found, '@nestjs/bullmq']])) {
        try {
            let from = createRequire(path.resolve(base));
            if (through !== null) {
                from = createRequire(from.resolve(through));
            }
            const main = from.resolve('bullmq');
            if (!seen.has(main)) {
                seen.add(main);
                loaded(path.join(path.dirname(main), 'classes', 'queue.js'), (exports) => hook(exports.Queue));
            }
        } catch {
            // No BullMQ from here.
        }
    }
}

let inContainer = null;
function scope() {
    if (inContainer === null) {
        let groups = '';
        try {
            groups = fs.readFileSync('/proc/1/cgroup', 'utf8');
        } catch {
            // Not Linux.
        }
        inContainer = fs.existsSync('/.dockerenv') || Boolean(process.env.KUBERNETES_SERVICE_HOST) || /docker|kubepods|containerd/.test(groups);
    }

    return inContainer ? 'container' : 'host';
}

/** The seconds the oldest job that is due and waiting has been due, as the PHP sensor counts it: 0 when nothing waits, null when it cannot be told. */
async function age(queue, client, counts) {
    if (typeof client?.lindex !== 'function') {
        return null; // BullMQ's PostgreSQL store, or a client without these commands
    }
    const now = Date.now();
    // A job with a priority waits apart, in no order of age.
    let waiting = counts.prioritized > 0 ? null : 0;
    const id = (await client.lindex(queue.toKey('wait'), -1)) ?? (await client.lindex(queue.toKey('paused'), -1));
    if (id !== null && id !== undefined) {
        const [at, delay, tried, earlier] = await client.hmget(queue.toKey(id), 'timestamp', 'delay', 'atm', 'attemptsMade');
        // A job tried before was made long before it was last put back.
        waiting = Number(at) > 0 && !(Number(tried ?? earlier) > 0) ? Math.max(0, Math.floor((now - Number(at) - (Number(delay) || 0)) / 1000)) : null;
    }
    // A delayed job whose time has come and that no worker has moved yet. Its score holds the time, times 4096.
    const [, score] = await client.zrange(queue.toKey('delayed'), 0, 0, 'WITHSCORES');
    const due = Number(score) / 4096;

    return due > 0 && due <= now ? Math.max(waiting ?? 0, Math.floor((now - due) / 1000)) : waiting;
}

async function read(queue, subject) {
    // BullMQ 5 has the client on the queue, 6 on its backend; the promise is the app's own connection's.
    const client = await (queue.client ?? queue.backend?.client);
    // While the connection is down a command would wait in the app's own queue of commands: none is sent.
    if (client?.status !== undefined && client.status !== 'ready') {
        return null;
    }
    const counts = await queue.getJobCounts('wait', 'paused', 'prioritized', 'delayed', 'active', 'failed');
    const oldest = await age(queue, client, counts).catch(() => null);
    const sampled = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sample = (metric, value) => ({ metric, subject, scope: scope(), value, sampled_at: sampled });
    const depth = ['wait', 'paused', 'prioritized', 'delayed', 'active'].reduce((sum, type) => sum + (counts[type] ?? 0), 0);

    const samples = [sample('queue.depth', depth), sample('queue.failed_jobs', counts.failed ?? 0), ...(oldest === null ? [] : [sample('queue.oldest_job_age_seconds', oldest)])];

    return { own: ownServer(client), samples };
}

/**
 * One round. `claim(name)` says whether this process reads that queue this minute. What was read goes to `keep(samples, own)`, a server's own Redis apart from a shared one, and the queues that are not
 * read, past the limit or a second of one name, to `left(names)`.
 */
function round(claim, keep, left) {
    const reads = [];
    const names = new Map(); // name to the key prefix read under it
    const out = new Set();
    for (let i = 0; i < queues.length; i++) {
        try {
            const queue = queues[i].deref();
            if (queue === undefined) {
                queues.splice(i--, 1);
                continue;
            }
            const name = queue.name;
            if (queue.closing || typeof name !== 'string' || !NAME.test(name)) {
                continue;
            }
            const prefix = String(queue.toKey(''));
            if (names.has(name)) {
                if (names.get(name) !== prefix) {
                    out.add(`${name} (another prefix)`);
                }
                continue;
            }
            if (names.size >= MAX_QUEUES) {
                out.add(name);
                continue;
            }
            names.set(name, prefix);
            if (busy.has(queue) || !claim(name)) {
                continue;
            }
            busy.add(queue);
            const reading = read(queue, name).catch(() => null).finally(() => busy.delete(queue));
            // A queue that does not answer holds no other back.
            reads.push(Promise.race([reading, new Promise((done) => setTimeout(done, WAIT_MS, null).unref())]));
        } catch {
            // This queue only.
        }
    }
    // A process with no queue of its own has nothing to say of another's.
    if (names.size > 0) {
        left(Array.from(out).slice(0, MAX_LEFT));
    }
    if (reads.length > 0) {
        Promise.all(reads).then((found) => {
            for (const own of [false, true]) {
                keep(found.flatMap((reading) => (reading?.own === own ? reading.samples : [])), own);
            }
        }).catch(() => {});
    }
}

module.exports = { watch, round };
