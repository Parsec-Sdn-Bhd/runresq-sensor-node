'use strict';

// Sends what waits in the app's folder. It runs in a worker thread that nothing waits for (`own.js`), so an app never stays open, or starts later, for the hub: a pending name lookup or connection would
// hold the process otherwise, `unref` or not. Its rules are the PHP sensor's (`Buffer\Flusher`): nothing leaves before the client's own privacy rules are known, everything is cleaned again with them,
// a hub that refuses or is away keeps the files and is asked again later, and only an event the hub will never take is dropped, and counted.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { Resolver } = require('node:dns');
const { isIP } = require('node:net');
const { randomUUID, createHash } = require('node:crypto');
const { isMainThread, workerData } = require('node:worker_threads');
const { hostname } = require('node:os');
const { createScrubber, databaseClass, whole } = require('./scrub');
const { ahead, MAX_DROPPED, appFolder, drop, append, size, told, factsDue, checkInDue, MAX_FILES, MAX_FOLDER_BYTES, isOff, timed } = require('./spool');
const { boot, startOf, group, memoryKills } = require('./proc');
const { takeTurn } = require('./turn');
const { readApart } = require('./maps');
const { document } = require('./facts');
const { SHA } = require('./commit');
const { absorb } = require('./marker');
const { route: isRoute } = require('./routes');
const { nameless, ownHome } = require('./paths');
const { version: VERSION } = require('../package.json');

const BATCH = 100; // the hub's cap
const TIMEOUT_MS = 5000;
const RULES_FRESH_MS = 300 * 1000;
const LEFT_OVER_MS = 60 * 1000; // a `.tmp` or `.sending` older than this is no longer anyone's
const START_SECONDS = 60;
const CAP_SECONDS = 600;
const WAIT_MAX_MS = CAP_SECONDS * 1.2 * 1000; // the longest backoff, and its spread
const WINDOW_SECONDS = 300; // the longest an announced maintenance window holds the sender, as with the PHP sensor
const MAX_ANSWER_BYTES = 1024 * 1024; // a client's list of privacy rules can be long: cut short, it is not read and nothing is sent
const MAJORS = [4, 3];
const MAX_COUNT = 2147483647;
const MAX_ENTRIES = 200; // the hub's cap for one batch of request timings
const EVENTS_KEPT_MS = 48 * 3600 * 1000; // as the PHP sensor
const ASIDE_MIN_MS = 60 * 1000;
const ASIDE_MAX_MS = 3600 * 1000;
const MAX_ASIDE = 20;
const REQUESTS_KEPT_MS = 2 * 3600 * 1000; // as the PHP sensor: older timings are of no use
const REFUSED_MS = 3600 * 1000;
const CHECK_IN_MS = 55 * 1000; // the app asks each minute

function readJson(path) {
    try {
        return JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

function writeJson(path, value) {
    append(`${path}.${process.pid}.tmp`, JSON.stringify(value), 'w');
    fs.renameSync(`${path}.${process.pid}.tmp`, path);
}

/** A count that cannot be written, on a full disk for one, must not stop what is still to be sent. */
function lose(app, count, kind) {
    try {
        drop(app, count, kind);
    } catch {
        // Not counted.
    }
}

const remove = (path) => {
    try {
        fs.unlinkSync(path);
    } catch {
        // Gone already.
    }
};

/** The key and the events go only over https, as with the PHP sensor; a loopback address may be http, since nothing leaves the machine. */
function hub(env) {
    let url;
    try {
        url = new URL(env.RUNRESQ_ENDPOINT);
    } catch {
        return null;
    }
    const secure = url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));

    return secure && env.RUNRESQ_API_KEY ? { base: url.href.replace(/\/+$/, ''), key: env.RUNRESQ_API_KEY } : null;
}

/** Looks a name up without the thread pool, which a process waits for as it ends: `/etc/hosts`, then DNS. */
function lookup(hostname, options, callback) {
    const answer = (addresses) => {
        const found = addresses.map((address) => ({ address, family: isIP(address) }));
        options.all ? callback(null, found) : callback(null, found[0].address, found[0].family);
    };
    let hosts = '';
    try {
        hosts = fs.readFileSync('/etc/hosts', 'utf8');
    } catch {
        // No such file.
    }
    const listed = hosts.split('\n').map((line) => line.split('#')[0].trim().split(/\s+/)).filter(([address, ...names]) => isIP(address ?? '') && names.includes(hostname)).map(([address]) => address);
    if (listed.length > 0 || hostname === 'localhost') {
        answer(listed.length > 0 ? listed : ['127.0.0.1']);

        return;
    }
    const resolver = new Resolver({ timeout: TIMEOUT_MS, tries: 1 });
    resolver.resolve4(hostname, (error, four) => {
        if (!error && four.length > 0) {
            answer(four);

            return;
        }
        resolver.resolve6(hostname, (failed, six) => (failed || six.length === 0 ? callback(error ?? failed) : answer(six)));
    });
}

/** The hub's own refusal of what was sent: its problem document, naming the status. A proxy, a firewall or a wrong address answers 4xx too, without it, and then what was sent is kept. */
const hubWorded = (status, body) => status >= 400 && status < 500 && body?.status === status && String(body.type).startsWith('urn:runresq:ingest:');
const refusal = (status, body) => ![401, 403, 408, 413, 426, 429].includes(status) && hubWorded(status, body);
/** A 4xx that is not the hub's and may be about what was sent: a web firewall refuses a request whose text reads like SQL or a script. A key, a wait and a size have their own rules. */
const stranger = (answer) => answer.status >= 400 && answer.status < 500 && !answer.hub && ![401, 408, 413, 426, 429].includes(answer.status);

/** One call. `status` 0 means no answer. */
function call(target, major, method, route, body) {
    return new Promise((done) => {
        const json = body === undefined ? null : JSON.stringify(body);
        const url = new URL(`${target.base}/ingest/v${major}/${route}`);
        const headers = { Authorization: `Bearer ${target.key}`, Accept: 'application/json', ...(json === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) }) };
        let timer = null;
        const end = (answer) => {
            clearTimeout(timer);
            done(answer);
        };
        const request = (url.protocol === 'https:' ? https : http).request(url, { method, headers, lookup, agent: false, rejectUnauthorized: true }, (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                if (text.length < MAX_ANSWER_BYTES) {
                    text += chunk;
                }
            });
            response.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(text);
                } catch {
                    // Not JSON.
                }
                end({ status: response.statusCode, retryAfter: Number(response.headers['retry-after']) || 0, data: parsed?.data ?? null, refused: refusal(response.statusCode, parsed), hub: hubWorded(response.statusCode, parsed) });
            });
            response.on('error', () => end({ status: 0 }));
        });
        timer = setTimeout(() => request.destroy(new Error('timeout')), TIMEOUT_MS);
        request.on('error', () => end({ status: 0 }));
        request.end(json ?? undefined);
    });
}

/** The call on the newest contract the hub takes: a 426 steps down one, as the PHP sensor does. */
async function send(target, method, route, body) {
    let answer;
    for (const major of MAJORS) {
        answer = await call(target, major, method, route, body);
        if (answer.status !== 426) {
            break;
        }
    }

    return answer;
}

/** A minute, doubled each time up to ten, with up to a fifth more so that servers do not come back together. */
function backOff(app, retryAfter, state = 'sender') {
    const attempt = (readJson(`${app}/${state}.json`)?.attempt ?? 0) + 1;
    const base = Math.min(START_SECONDS * 2 ** Math.min(attempt - 1, 16), CAP_SECONDS);
    const seconds = Math.max(base * (1 + 0.2 * Math.random()), Math.min(retryAfter ?? 0, CAP_SECONDS));
    writeJson(`${app}/${state}.json`, { attempt, next: Date.now() + seconds * 1000 });
}

/** A hub in an announced maintenance window says until when: the next call is then, or after the backoff's cap, as with the PHP sensor. */
function later(app, until) {
    const at = typeof until === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(until) ? Date.parse(until) : NaN;
    if (!(at > Date.now())) {
        return false;
    }
    writeJson(`${app}/sender.json`, { attempt: 0, next: Math.min(at, Date.now() + WINDOW_SECONDS * 1000) });

    return true;
}

/** The client's own privacy rules: fetched when the copy on disk is old, else that copy. Null when neither is to be had: then nothing is sent. */
async function privacyRules(app, target) {
    const path = `${app}/rules.json`;
    const held = readJson(path);
    const known = Array.isArray(held?.rules) ? held.rules : null;
    if (known !== null && Date.now() - held.at < RULES_FRESH_MS && held.at <= Date.now()) {
        return known;
    }
    const answer = await send(target, 'GET', 'config');
    if (answer.status === 200 && Array.isArray(answer.data?.pii_rules)) {
        try {
            writeJson(path, { at: Date.now(), rules: answer.data.pii_rules });
        } catch {
            // Asked again the next time.
        }

        return answer.data.pii_rules;
    }
    if (known === null) {
        backOff(app, answer.retryAfter);
    }

    return known;
}

/** What the source maps say of every noted frame of a batch: the frame to `{ file, line }` of its source. */
async function sourcesOf(app, batch, cwd) {
    const frames = [];
    const asks = [];
    for (const { event } of batch) {
        for (const [i, frame] of (Array.isArray(event.stack_frames) ? event.stack_frames : []).entries()) {
            if (Array.isArray(event.built_at?.[i])) {
                frames.push(frame);
                asks.push([frame.file, frame.line, event.built_at[i], Date.parse(event.occurred_at)]);
            }
        }
    }
    // What may be read is limited (`maps.js`): the app's own files are asked first, so a library's big maps do not leave them as built.
    const library = (frame) => Number(/(^|\/)node_modules\//.test(frame.file));
    const order = frames.map((frame, i) => i).sort((a, b) => library(frames[a]) - library(frames[b]));
    // Counted before the reader starts: if the system kills it, that one kill is not one of the app's (`marker.js`).
    const before = memoryKills();
    // A map that cannot be read leaves the frame as built.
    const answers = await readApart(cwd, order.map((i) => asks[i]), undefined, () => absorb(app, before, { boot, group, memoryKills })).catch(() => []);

    return new Map(order.map((i, at) => [frames[i], answers[at] ?? null]));
}

/** A frame of built code as its source map tells it, with where it stood when built beside it: the hub groups by that, so an error is one group whether or not the map could be read. */
function mapped(built, source, scrubber) {
    // A path the client's own rules would change is not told at all, like a route's pattern.
    if (source === null || scrubber.scrubText(source.file) !== source.file) {
        return built;
    }

    return { ...built, ...source, built_file: built.file, ...(built.function === undefined ? {} : { built_function: built.function }) };
}

/** An event written with the built-in rules only, cleaned with the client's as they are now. */
function cleaned(event, scrubber, sources, cwd) {
    event.message = scrubber.scrubText(nameless(ownHome(String(event.message ?? ''), cwd)), undefined, databaseClass(String(event.exception_class)));
    event.exception_class = whole(scrubber.scrubText(String(event.exception_class), 1024), 255);
    if (Array.isArray(event.stack_frames)) {
        event.stack_frames = event.stack_frames.map((frame) => mapped(frame, sources.get(frame) ?? null, scrubber));
    }
    delete event.built_at;
    // A pattern the client's own rules would change is not told, as with the request timings.
    if (event.route !== undefined && scrubber.scrubText(String(event.route), 1024) !== event.route) {
        delete event.route;
    }
    for (const frame of event.stack_frames ?? []) {
        for (const [name, most] of [['file', 1024], ['function', 255], ['built_file', 1024], ['built_function', 255]]) {
            if (typeof frame[name] === 'string') {
                // Cut again: what a rule puts in can be longer than what it hid, and the hub refuses the whole event.
                frame[name] = whole(scrubber.scrubStructural(nameless(frame[name], true)), most);
            }
        }
    }

    return event;
}

/** Removes half-written files, which would fill the folder's places for good, and frees what a sender that was stopped had taken. */
function tidy(folder) {
    for (const name of fs.readdirSync(folder)) {
        const written = name.endsWith('.tmp') ? Number(name.split('-')[0]) : null;
        const taken = /^(.+\.json)\.(\d+)\.sending$/.exec(name);
        if (written !== null && !(Math.abs(Date.now() - written) < LEFT_OVER_MS)) {
            remove(`${folder}/${name}`);
        } else if (taken !== null && Math.abs(Date.now() - Number(taken[2])) >= LEFT_OVER_MS) {
            try {
                fs.renameSync(`${folder}/${name}`, `${folder}/${taken[1]}`);
            } catch {
                // Another sender freed it.
            }
        }
    }
}

/**
 * Many processes dying at once may pass the folder's limit: what is past it goes, the newest first, and is counted. So does what has waited too long to be sent. What something on the way refused has twenty
 * places of its own, the oldest going first, and only the bytes the others leave: a new error always wins over it.
 */
function trim(app, folder) {
    const names = fs.readdirSync(folder).sort();
    const waiting = names.filter((name) => name.endsWith('.json'));
    const aside = names.filter((name) => name.endsWith('.aside')).reverse();
    let bytes = 0;
    let lost = 0;
    for (const [list, most] of [[waiting, MAX_FILES], [aside, MAX_ASIDE]]) {
        list.forEach((name, position) => {
            try {
                const { size: held, mtimeMs } = fs.lstatSync(`${folder}/${name}`);
                bytes += held;
                if (position >= most || bytes > MAX_FOLDER_BYTES || Date.now() - mtimeMs > EVENTS_KEPT_MS) {
                    fs.unlinkSync(`${folder}/${name}`);
                    lost++;
                }
            } catch {
                // Taken meanwhile.
            }
        });
    }
    if (lost > 0) {
        lose(app, lost);
    }
}

/** Takes up to a batch, oldest first, each by a rename that only one process wins. */
function claim(app, folder) {
    const claimed = [];
    for (const name of fs.readdirSync(folder).filter((found) => found.endsWith('.json')).sort()) {
        const path = `${folder}/${name}.${Date.now()}.sending`;
        try {
            fs.renameSync(`${folder}/${name}`, path);
        } catch {
            continue;
        }
        const event = readJson(path);
        if (event === null || typeof event !== 'object') {
            remove(path);
            lose(app, 1, 'rejected');
        } else if (claimed.push({ path, name, event }) === BATCH) {
            break;
        }
    }

    return claimed;
}

const post = (target, batch) => send(target, 'POST', 'events', { sensor_version: batch[0].event.sensor_version, events: batch.map((entry) => entry.event) });
// Only the hub's own answer counts as taken: a proxy or a sign-in page also says 200.
const accepted = (answer) => answer.status >= 200 && answer.status < 300 && typeof answer.data?.accepted === 'number';
// The hub will never take this, or it is too large for something on the way.
const never = (answer) => (answer.refused && [400, 422].includes(answer.status)) || answer.status === 413;

/** The hub took them. False when it asks to be left alone for a while. */
function taken(app, batch, answer) {
    batch.forEach((entry) => remove(entry.path));
    const refused = Array.isArray(answer.data?.errors) ? answer.data.errors.length : 0;
    if (refused > 0) {
        lose(app, refused, 'rejected');
    }
    remove(`${app}/sender.json`);

    return !later(app, answer.data?.buffer_until);
}

/** Sends one batch. False when the hub cannot take anything now: the files stay. */
async function deliver(app, folder, target, batch) {
    const answer = await post(target, batch);
    if (accepted(answer)) {
        return taken(app, batch, answer);
    }
    // One at a time, so that only the event at fault goes.
    if (never(answer)) {
        if (batch.length === 1) {
            remove(batch[0].path);
            lose(app, 1, 'rejected');

            return true;
        }
        for (let i = 0; i < batch.length; i++) {
            if (!(await deliver(app, folder, target, [batch[i]]))) {
                release(folder, batch.slice(i + 1));

                return false;
            }
        }

        return true;
    }
    if (stranger(answer)) {
        return isolate(app, folder, target, batch, answer);
    }
    // A refused key, 429, 5xx, a stranger's answer or none: kept and asked again later.
    release(folder, batch);
    backOff(app, answer.retryAfter);

    return false;
}

/**
 * A stranger refused a batch. The oldest and the newest go alone first: when both are refused it is the connection, and the rest are not asked; else every other one goes alone, and only the refused are set
 * aside. So one event a firewall dislikes holds no other back, and a firewall that refuses everything costs three requests a round.
 */
async function isolate(app, folder, target, batch, refusedBatch) {
    if (batch.length === 1) {
        setAside(folder, batch[0]);
        backOff(app, refusedBatch.retryAfter);

        return false;
    }
    const ordered = [batch[0], batch.at(-1), ...batch.slice(1, -1)];
    let passed = false;
    for (let i = 0; i < ordered.length; i++) {
        if (!passed && i === 2) {
            release(folder, ordered.slice(i));
            break;
        }
        const went = await alone(app, folder, target, ordered[i]);
        if (went === null) {
            release(folder, ordered.slice(i + 1));

            return false;
        }
        passed ||= went;
    }
    if (!passed) {
        backOff(app, refusedBatch.retryAfter);
    }

    return passed;
}

/** One event sent alone: true when the hub answered for it, false when a stranger refused it (it is set aside), null when nothing more can be sent now. */
async function alone(app, folder, target, entry) {
    const answer = await post(target, [entry]);
    if (accepted(answer)) {
        return taken(app, [entry], answer) ? true : null;
    }
    if (never(answer)) {
        remove(entry.path);
        lose(app, 1, 'rejected');

        return true;
    }
    if (stranger(answer)) {
        setAside(folder, entry);

        return false;
    }
    release(folder, [entry]);
    backOff(app, answer.retryAfter);

    return null;
}

/** Keeps the event out of the batches, to be tried alone once its pause is over: longer the older it is, from a minute to an hour. */
function setAside(folder, { path, name }) {
    try {
        const age = Date.now() - fs.lstatSync(path).mtimeMs;
        fs.renameSync(path, `${folder}/${name}.${Math.round(Date.now() + Math.min(Math.max(age, ASIDE_MIN_MS), ASIDE_MAX_MS))}.aside`);
    } catch {
        // Taken meanwhile.
    }
}

/** Sends again, each alone, what was set aside and whose pause is over, until one is refused again. False when nothing more can be sent now. */
async function retry(app, folder, target, scrubber, cwd) {
    for (const found of fs.readdirSync(folder).sort()) {
        const aside = /^(.+\.json)\.(\d+)\.aside$/.exec(found);
        if (aside === null || ahead(Number(aside[2]), ASIDE_MAX_MS)) {
            continue;
        }
        const path = `${folder}/${aside[1]}.${Date.now()}.sending`;
        try {
            fs.renameSync(`${folder}/${found}`, path);
        } catch {
            continue;
        }
        const entry = { path, name: aside[1], event: readJson(path) };
        try {
            cleaned(entry.event, scrubber, await sourcesOf(app, [entry], cwd), cwd);
        } catch {
            remove(path);
            lose(app, 1, 'rejected');
            continue;
        }
        const went = await alone(app, folder, target, entry);
        if (went !== true) {
            return went === false;
        }
    }

    return true;
}

function release(folder, batch) {
    for (const { path, name } of batch) {
        try {
            fs.renameSync(path, `${folder}/${name}`);
        } catch {
            // Freed already.
        }
    }
}

/** The `release` of a metrics batch, as the PHP sensor tells it: the commit alone is enough, since the hub sees a deploy by it. */
function releaseOf(env, scrubber, commit) {
    const version = String(env.RUNRESQ_RELEASE ?? '').trim();

    return version === '' && commit === null ? {} : { release: { version: whole(scrubber.scrubStructural(version), 120) || 'unknown', commit } };
}

/** Puts the windows kept on disk into batches. A batch is built once: sent again, the hub knows it by its id and counts it once. */
function batchRequests(folder, scrubber, env) {
    let entries = [];
    let environment = null;
    let commit = null;
    let taken = [];
    const build = () => {
        if (entries.length > 0) {
            const id = randomUUID();
            writeJson(`${folder}/batch-${id}.json`, {
                sensor_version: VERSION,
                contract_version: MAJORS[0],
                payload_type: 'metrics',
                batch_id: id,
                sampled_at: seconds(Date.now()),
                samples: [],
                requests: entries,
                environment: scrubber.scrubStructural(environment),
                ...releaseOf(env, scrubber, commit),
                ...server(env),
            });
        }
        taken.forEach(remove);
        entries = [];
        taken = [];
    };
    for (const name of fs.readdirSync(folder).sort()) {
        const path = `${folder}/${name}`;
        const written = Number(name.split('-')[0]);
        if (name.startsWith('batch-')) {
            continue;
        }
        if (!(Date.now() - written < REQUESTS_KEPT_MS)) {
            remove(path);
            continue;
        }
        const kept = name.endsWith('.json') ? readJson(path) : null;
        if (!Array.isArray(kept?.entries)) {
            continue;
        }
        // The commit that ran when these were measured (`timings.js`): a deploy may have come since.
        const ran = SHA.test(kept.commit ?? '') ? kept.commit : null;
        if (entries.length + kept.entries.length > MAX_ENTRIES || (environment !== null && (environment !== kept.environment || commit !== ran))) {
            build();
        }
        environment = String(kept.environment);
        commit = ran;
        for (const entry of kept.entries.slice(0, MAX_ENTRIES)) {
            // A pattern the client's own rules would change is not told.
            const route = String(entry.route);
            entries.push({ ...entry, route: isRoute(route) && scrubber.scrubText(route, 1024) === route ? route : '/unmatched' });
        }
        taken.push(path);
    }
    build();
}

/** Sends the request timings. False when the hub cannot take anything now: they stay, for two hours at most. */
async function sendRequests(app, target, scrubber, env, serving) {
    const folder = `${app}/requests`;
    if (!fs.existsSync(folder)) {
        return true;
    }
    // Switched off, or refused by the hub within the hour: what is kept goes, unsent.
    if (!timed(env) || ahead((readJson(`${app}/requests-refused.json`)?.at ?? 0) + REFUSED_MS, REFUSED_MS)) {
        fs.readdirSync(folder).forEach((name) => remove(`${folder}/${name}`));

        return true;
    }
    batchRequests(folder, scrubber, env);

    return sendBatches(app, folder, target, {
        prepare: (batch) => (serving ? { ...batch, scheduled: true } : batch),
        taken: () => {
            if (serving) {
                // The timings were this minute's check-in.
                writeJson(`${app}/check-in.json`, { next: Date.now() + CHECK_IN_MS });
            }
        },
        refused: () => {
            writeJson(`${app}/requests-refused.json`, { at: Date.now() });

            return true;
        },
    });
}

/** Sends the queue readings (`queues.js`). False when the hub cannot take anything now: they stay, for two hours at most. */
async function sendQueues(app, target, scrubber, env) {
    const folder = `${app}/queues`;
    if (!fs.existsSync(folder)) {
        return true;
    }
    if (isOff(env.RUNRESQ_METRICS_ENABLED)) {
        fs.readdirSync(folder).forEach((name) => remove(`${folder}/${name}`));

        return true;
    }
    // A shared Redis's queue is named by the host and never by the instance, so that each server's reading of it is a reading of the same queue. A server's own is that server's: by `RUNRESQ_INSTANCE`,
    // or where there is none with the host's name before the queue's, since a batch naming the host as its instance would count as another server.
    const { hostname: named } = server({});
    const { instance } = server(env);
    const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 12);
    const here = () => {
        const name = String(hostname());

        return /^[A-Za-z0-9._:-]{1,64}$/.test(name) && scrubber.scrubText(name, 1024) === name ? name : digest(name);
    };
    const ofThisServer = (subject) => {
        const full = `${here()}/${subject}`;

        return full.length <= 64 ? full : `${full.slice(0, 51)}.${digest(full)}`;
    };

    return sendBatches(app, folder, target, {
        prepare: (batch) => {
            const samples = (Array.isArray(batch.samples) ? batch.samples : []).filter((sample) => scrubber.scrubText(String(sample.subject), 1024) === sample.subject);

            if (samples.length === 0) {
                return null;
            }
            const { own, ...kept } = batch;
            const sent = { ...kept, samples, environment: scrubber.scrubStructural(String(batch.environment)) };
            if (own && instance !== undefined) {
                return { ...sent, instance };
            }

            return { ...sent, ...(named === undefined ? {} : { hostname: named }), ...(own ? { samples: samples.map((sample) => ({ ...sample, subject: ofThisServer(sample.subject) })) } : {}) };
        },
    });
}

/**
 * Posts the metrics batches kept in `folder`, built once and sent again under the same id. `refused` is told of the hub's own refusal, and says whether to stop. False when the hub cannot take
 * anything now.
 */
async function sendBatches(app, folder, target, { prepare, taken = () => {}, refused = () => false }) {
    // Something on the way refused them a moment ago: they wait, and nothing else does.
    if (ahead(readJson(`${app}/requests-wait.json`)?.next, WAIT_MAX_MS)) {
        return true;
    }
    for (const name of fs.readdirSync(folder).filter((found) => found.startsWith('batch-') && found.endsWith('.json')).sort()) {
        const path = `${folder}/${name}`;
        const kept = readJson(path);
        const batch = kept === null || !(Date.now() - Date.parse(kept.sampled_at) < REQUESTS_KEPT_MS) ? null : prepare(kept);
        if (batch === null) {
            remove(path);
            continue;
        }
        // Metrics exist only in the newest contract: there is no stepping down.
        const answer = await call(target, MAJORS[0], 'POST', 'events', batch);
        if (answer.status >= 200 && answer.status < 300 && typeof answer.data?.accepted === 'number') {
            remove(path);
            remove(`${app}/sender.json`);
            remove(`${app}/requests-wait.json`);
            taken();
        } else if (answer.refused) {
            remove(path);
            if (refused()) {
                return true;
            }
        } else if (answer.status === 413) {
            // It can never be sent as it is.
            remove(path);
        } else if (stranger(answer)) {
            backOff(app, answer.retryAfter, 'requests-wait');

            return true;
        } else {
            backOff(app, answer.retryAfter);

            return false;
        }
    }

    return true;
}

/** A time as the hub takes it: to the second. */
const seconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** What was lost and not yet told, in the PHP sensor's names: no room is `dropped_count` with when, a refusal `rejected_count`. */
function unreported(app, reported) {
    const report = { report_id: randomUUID() };
    const upTo = { ...reported };
    for (const kind of ['dropped', 'rejected']) {
        const lost = size(`${app}/${kind}`);
        if (lost <= reported[kind]) {
            continue;
        }
        upTo[kind] = lost;
        report[`${kind}_count`] = Math.min(lost - reported[kind], MAX_COUNT);
        if (kind === 'dropped') {
            const last = fs.lstatSync(`${app}/dropped`).mtimeMs;
            let first = last;
            try {
                first = Math.min(Date.parse(fs.readFileSync(`${app}/dropped.since`, 'utf8')) || last, last);
            } catch {
                // Only the last is known.
            }
            Object.assign(report, { window_start: seconds(first), window_end: seconds(last) });
        }
        remove(`${app}/${kind}.since`);
    }

    return Object.keys(report).length === 1 ? null : { report, upTo };
}

/** A count that reached its limit and has been told starts again: `drop` stops at the limit, and nothing after it would be counted. */
function restart(app, reported) {
    let again = false;
    for (const kind of ['dropped', 'rejected']) {
        if (reported[kind] >= MAX_DROPPED) {
            remove(`${app}/${kind}`);
            // Where it cannot be removed it stays as told, so that it is not told twice.
            if (size(`${app}/${kind}`) === 0) {
                reported[kind] = 0;
                again = true;
            }
        }
    }
    if (again) {
        writeJson(`${app}/report.json`, { reported });
    }
}

/** Tells the hub how many events were lost, under one report id kept until it is taken. */
async function reportLost(app, target) {
    const path = `${app}/report.json`;
    const reported = told(app);
    let pending = readJson(path)?.pending;
    if (!pending) {
        restart(app, reported);
        pending = unreported(app, reported);
        if (pending === null) {
            return;
        }
        writeJson(path, { reported, pending });
    }
    const { status, data, refused } = await send(target, 'POST', 'buffer-report', pending.report);
    const taken = status >= 200 && status < 300 && typeof data?.reportId === 'string';
    // As the PHP sensor: a report the hub refuses for good is given up, anything else is tried again.
    if (taken || refused) {
        writeJson(path, { reported: pending.upTo });
        restart(app, { ...pending.upTo });
    }
}

/** This process, as `turn.js` asks for it. */
function self() {
    const alive = (pid) => {
        try {
            return process.kill(pid, 0) || true;
        } catch (error) {
            return error.code === 'EPERM';
        }
    };

    return { pid: process.pid, start: startOf(process.pid), boot: boot(), hostname: hostname(), alive, startOf };
}

/** `taken` says that the turn is already this process's: the app's thread takes it before it starts this one. `commit` is what a serving app started with: `.git` may name the next deploy's by now. */
async function drain({ env, cwd, uid, taken = false, serving = false, commit = null }) {
    const off = isOff(env.RUNRESQ_SENSOR_ENABLED);
    const target = off ? null : hub(env);
    const app = target === null ? null : appFolder({ env, cwd, uid });
    if (app === null) {
        return;
    }
    const release = taken ? () => {} : takeTurn(app, self());
    if (release === null) {
        return;
    }
    try {
        await sendAll(app, target, env, cwd, serving, commit);
    } finally {
        release();
    }
}

/** As `crash.js` names it: the setting, `NODE_ENV`, else `production`; null where RUNRESQ_REPORT_ENVIRONMENTS leaves it out. */
function environmentOf(env) {
    const name = whole(String(env.RUNRESQ_ENVIRONMENT || env.NODE_ENV || '').trim(), 40) || 'production';
    const list = String(env.RUNRESQ_REPORT_ENVIRONMENTS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '');

    return list.length === 0 || list.includes(name.toLowerCase()) ? name : null;
}

/** Once a day. Taken, or the document refused: tomorrow. Anything else: in an hour. Only the v4 contract has facts. */
async function sendFacts(app, target, env, cwd) {
    if (!factsDue(app, env)) {
        return;
    }
    const environment = environmentOf(env);
    let wait = 24;
    try {
        const facts = environment === null ? null : document(env, cwd, environment);
        if (facts !== null) {
            const { status, data, refused } = await call(target, MAJORS[0], 'POST', 'facts', facts);
            // Taken only on the hub's own answer (a sign-in page also says 200), or refused for good. Anything else may be right in an hour.
            wait = (status >= 200 && status < 300 && data?.accepted === true) || (refused && [400, 422].includes(status)) || [413, 426].includes(status) ? 24 : 1;
        }
    } catch {
        wait = 1;
    }
    writeJson(`${app}/facts.json`, { next: Date.now() + wait * 3600 * 1000 });
}

/** The names a metrics batch gives its server, as the PHP sensor: the host name only where no name is set for it. */
function server(env) {
    const identifier = /^[A-Za-z0-9._:/-]{1,64}$/;
    const instance = String(env.RUNRESQ_INSTANCE ?? '');
    const identified = String(hostname());

    return identifier.test(instance) ? { instance } : identifier.test(identified) ? { hostname: identified } : {};
}

/** An empty metrics batch marked `scheduled`, from which the hub learns that a quiet app is alive, and after some of them that one which stops is not. Never kept: an old one says nothing. */
async function checkIn(app, target, scrubber, env, commit) {
    const environment = environmentOf(env);
    if (environment === null || !checkInDue(app, env)) {
        return;
    }
    // Written first: a hub that cannot be asked is not asked again at once.
    writeJson(`${app}/check-in.json`, { next: Date.now() + CHECK_IN_MS });
    const { status, refused } = await call(target, MAJORS[0], 'POST', 'events', {
        sensor_version: VERSION,
        contract_version: MAJORS[0],
        payload_type: 'metrics',
        batch_id: randomUUID(),
        sampled_at: seconds(Date.now()),
        samples: [],
        environment: scrubber.scrubStructural(environment),
        ...releaseOf(env, scrubber, SHA.test(env.RUNRESQ_RELEASE_COMMIT ?? '') ? env.RUNRESQ_RELEASE_COMMIT : commit),
        ...server(env),
        scheduled: true,
    });
    // A hub from before the check-in refuses an empty batch.
    if (refused && status === 422) {
        writeJson(`${app}/check-in.json`, { next: Date.now() + REFUSED_MS });
    }
}

async function sendAll(app, target, env, cwd, serving, commit) {
    // Errors first, and the facts whatever became of them: names and versions need none of the client's rules.
    try {
        await sendWaiting(app, target, env, cwd, serving, commit);
    } finally {
        // What this round set aside is held to its limit at once.
        trim(app, `${app}/events`);
        await sendFacts(app, target, env, cwd);
    }
}

async function sendWaiting(app, target, env, cwd, serving, commit) {
    const folder = `${app}/events`;
    tidy(folder);
    trim(app, folder);
    const rules = await privacyRules(app, target);
    if (rules === null) {
        return;
    }
    const scrubber = createScrubber({ budgetMs: 1000, rules });
    for (let batch = claim(app, folder); batch.length > 0; batch = claim(app, folder)) {
        const sources = await sourcesOf(app, batch, cwd);
        const clean = batch.filter((entry) => {
            try {
                return cleaned(entry.event, scrubber, sources, cwd);
            } catch {
                // What cannot be cleaned never leaves, and does not hold the others back.
                remove(entry.path);
                lose(app, 1, 'rejected');

                return false;
            }
        });
        if (clean.length > 0 && !(await deliver(app, folder, target, clean))) {
            return;
        }
    }
    if ((await retry(app, folder, target, scrubber, cwd)) && (await sendRequests(app, target, scrubber, env, serving)) && (await sendQueues(app, target, scrubber, env))) {
        await reportLost(app, target);
        if (serving) {
            await checkIn(app, target, scrubber, env, commit);
        }
    }
}

module.exports = { drain, send, hub, nameless };

if (!isMainThread && workerData?.runresq) {
    drain({ env: process.env, ...workerData.runresq }).catch(() => {});
}
