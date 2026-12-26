'use strict';

// The facts document (`POST /ingest/v4/facts`), by the rules of the PHP and Laravel sensors: the names and versions of the installed packages and nothing else about them. A version that is not a plain
// release is told as `dev` (a pre-release tag or a branch can hold any words), no file with a registry or a token in it is opened, and the list and the document are bounded.
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const { version: VERSION } = require('../package.json');

const MAX_PACKAGES = 1000;
const MAX_TOTAL = 100000;
const MAX_LOOKED = 5000;
const MAX_ASKED = 20000; // a name that is not installed costs a look in every folder above
const MAX_MANIFEST = 1024 * 1024;
const MAX_BYTES = 200000; // under the hub's 256 KiB
const NAME = /^(@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
const RELEASE = /^v?\d+(\.\d+){0,3}(-(alpha|beta|rc|p|patch)[.-]?\d*)?$/i;

function manifest(path) {
    try {
        const found = fs.statSync(path);

        return found.isFile() && found.size <= MAX_MANIFEST ? JSON.parse(fs.readFileSync(path, 'utf8')) : null;
    } catch {
        return null;
    }
}

/** The folder of the package `name` as a file in `from` would get it: the nearest `node_modules` above, links followed (pnpm). */
function find(from, name) {
    for (let at = from; ; at = dirname(at)) {
        const found = join(at, 'node_modules', name);
        if (fs.existsSync(join(found, 'package.json'))) {
            return fs.realpathSync(found);
        }
        if (dirname(at) === at) {
            return null;
        }
    }
}

const names = (...lists) => lists.flatMap((list) => Object.keys(list ?? {})).filter((name) => NAME.test(name));

/** Every installed package the app reaches, what it needs to run first; `dev: true` on those only its tools need. Null without a `package.json`. */
function installed(cwd) {
    const root = manifest(join(cwd, 'package.json'));
    if (root === null) {
        return null;
    }
    const found = new Map();
    const seen = new Set();
    const queue = [];
    let next = 0;
    // One by one: a list spread into `push` can be too long to hold.
    const ask = (from, list) => {
        for (let i = 0; i < list.length && queue.length < MAX_ASKED; i++) {
            queue.push([from, list[i]]);
        }
    };
    const walk = (dev) => {
        for (; next < queue.length && seen.size < MAX_LOOKED; next++) {
            const [from, asked] = queue[next];
            const dir = find(from, asked);
            if (dir === null || seen.has(dir)) {
                continue;
            }
            seen.add(dir);
            const own = manifest(join(dir, 'package.json'));
            const name = typeof own?.name === 'string' ? own.name : asked;
            if (!found.has(name) && name.length <= 214 && NAME.test(name)) {
                const version = typeof own?.version === 'string' && own.version.length <= 64 && RELEASE.test(own.version) ? own.version : 'dev';
                found.set(name, { name, version, ...(dev ? { dev: true } : {}) });
            }
            ask(dir, names(own?.dependencies, own?.optionalDependencies, own?.peerDependencies));
        }
    };
    const top = fs.realpathSync(cwd);
    ask(top, names(root.dependencies, root.optionalDependencies));
    walk(false);
    ask(top, names(root.devDependencies));
    walk(true);

    return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The document, or null where there is nothing to tell. */
function document(env, cwd, environment) {
    const packages = installed(cwd);
    if (packages === null) {
        return null;
    }
    const identifier = /^[A-Za-z0-9._:/-]{1,64}$/;
    const instance = [env.RUNRESQ_INSTANCE, os.hostname()].find((name) => identifier.test(name ?? ''));
    const release = String(env.RUNRESQ_RELEASE ?? '');
    const listed = !/^(false|\(false\)|0|off|no)$/i.test(env.RUNRESQ_FACTS_PACKAGES ?? '') && packages.length > 0;
    const made = {
        sensor_version: VERSION,
        contract_version: 4,
        payload_type: 'facts',
        document_id: randomUUID(),
        ...(instance === undefined ? {} : { instance }),
        observed_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        versions: /^[A-Za-z0-9._+~-]{1,64}$/.test(release) ? { app: release } : {},
        ...(listed ? { packages: packages.slice(0, MAX_PACKAGES), packages_total: Math.min(packages.length, MAX_TOTAL) } : {}),
        environment,
        scheduled_jobs: [],
        outside_services: [],
        slow_queries: [],
    };
    for (let over = Buffer.byteLength(JSON.stringify(made)) - MAX_BYTES; over > 0; ) {
        over -= Buffer.byteLength(JSON.stringify(made.packages.pop())) + 1;
    }

    return made;
}

module.exports = { document, installed };
