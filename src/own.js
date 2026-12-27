'use strict';

// Taken before the app runs: an app may later replace String, RegExp or JSON methods, `fs` functions or `process.on`, by a polyfill, a monitoring tool or a test stub. The cleaner and the crash path are
// loaded into a JavaScript context of their own, whose built-ins the app cannot reach, and get the few functions of Node they need as they were at the start. A plain object of the app's is not "plain"
// in there, so only strings are handed to the cleaner.
const cluster = require('node:cluster');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const url = require('node:url');
const util = require('node:util');
const { isMainThread, Worker } = require('node:worker_threads');
const { spawnSync } = require('node:child_process');
const requests = require('./requests');
const errors = require('./errors');
const processEvents = require('./process-events');
const { fromGit } = require('./commit');
const isServing = require('./serving');
const queues = require('./queues');
const { version: VERSION } = require('../package.json');
const startSender = require('./spawn');

const { readFileSync } = fs;
const { join, basename } = path;
// Every host object the context can reach: `process.hrtime.bigint` (`performance.now` calls `process.hrtime` as it stands then, on Node 20.6), `createContext` and `Script` (and, through it, `runInContext`, whose answer is never used). Nothing of `Buffer`.
const context = vm.createContext({ clock: process.hrtime.bigint });
vm.runInContext('globalThis.performance = { now: () => Number(clock()) / 1e6 }', context);
// Taken at load: an app can replace what stands on the prototypes later.
const apply = Reflect.apply;
const { createHash } = crypto;
const { update, digest } = Object.getPrototypeOf(createHash('sha256'));

/** V8's own readers of a call site, for an app whose `prepareStackTrace` keeps the sites instead of a text. Each refuses anything that is not a call site, so none runs app code. */
function callSiteMethods() {
    const was = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    try {
        Error.prepareStackTrace = (error, sites) => sites;
        const methods = Object.getPrototypeOf(new Error().stack[0]);

        return { file: methods.getFileName, line: methods.getLineNumber, name: methods.getFunctionName, column: methods.getColumnNumber };
    } catch {
        return null;
    } finally {
        if (was) {
            Object.defineProperty(Error, 'prepareStackTrace', was);
        } else {
            delete Error.prepareStackTrace;
        }
    }
}

const { listenerCount, hasUncaughtExceptionCaptureCallback } = process;

const pick = (module, names) => Object.fromEntries(names.map((name) => [name, module[name]]));
const provided = {
    'node:vm': pick(vm, ['createContext', 'Script']),
    'node:fs': pick(fs, ['mkdirSync', 'lstatSync', 'statSync', 'readdirSync', 'readFileSync', 'openSync', 'writeSync', 'closeSync', 'renameSync', 'unlinkSync']),
    'node:path': pick(path, ['sep', 'isAbsolute']),
    'node:crypto': pick(crypto, ['randomBytes', 'randomUUID']),
    'node:os': pick(os, ['tmpdir']),
    'node:url': pick(url, ['fileURLToPath']),
    'node:util': pick(util.types, ['isProxy', 'isNativeError']),
    // `env` is read when it is needed: an app often fills it itself, after we loaded.
    host: {
        env: process.env,
        cwd: process.cwd(),
        // When this process started: a script changed since may not be the one it runs.
        started: Date.now() - process.uptime() * 1000,
        pid: process.pid,
        main: isMainThread,
        uid: process.getuid?.(),
        hostname: os.hostname(),
        alive: (pid) => {
            try {
                return kill(pid, 0) || true;
            } catch (error) {
                return error.code === 'EPERM';
            }
        },
        // Whether the app catches its own errors, and so goes on after we heard of one.
        handled: () => apply(listenerCount, process, ['uncaughtException']) > 0 || apply(hasUncaughtExceptionCaptureCallback, process, []),
        atExit: processEvents.atExit,
        soon: (work) => later(work, 1000).unref(),
        sha256: (value) => apply(digest, apply(update, createHash('sha256'), [value]), ['hex']),
        callSite: callSiteMethods(),
        // The only getters the crash path may run: V8's own of `stack` (Node 22 and later) and Node's of a `DOMException`.
        stackGetter: Object.getOwnPropertyDescriptor(new Error(), 'stack').get,
        domGetters: Object.fromEntries(['name', 'message'].map((name) => [name, Object.getOwnPropertyDescriptor(DOMException.prototype, name).get])),
    },
};
const kill = process.kill.bind(process);
// A timer, not `setImmediate`: an unref'd immediate waits for something else to wake the loop.
const later = setTimeout;
const every = setInterval;
const LOOK_EVERY_MS = 10000;
const env = process.env;
const node = process.execPath;
const { writeSync, writeFileSync, unlinkSync, lstatSync } = fs;
const LAST = join(__dirname, 'last.js');
const LAST_MS = 2000;
const SETTINGS_MS = 60000;
const FROM_PM2 = /[\\/](?:pm2[\\/](?:lib[\\/]ProcessContainer|modules[\\/]pm2-io-bpm[\\/])|@pm2[\\/]io[\\/])/;

const FIRST_SEND_MS = 100;
const SEND_EVERY_MS = 60000;
const loaded = new Map();

function load(name) {
    if (!loaded.has(name)) {
        const filename = join(__dirname, `${name}.js`);
        const module = { exports: {} };
        const require = (id) => provided[id] ?? load(id.replace('./', ''));
        vm.compileFunction(readFileSync(filename, 'utf8'), ['module', 'exports', 'require'], { filename, parsingContext: context })(module, module.exports, require);
        loaded.set(name, module.exports);
    }

    return loaded.get(name);
}

const { createScrubber } = load('scrub');
const crash = load('crash');
// All of them before the app runs: loading later would go through what it may have replaced.
const spool = load('spool');
const system = load('system');
const marker = load('marker');
const turn = load('turn');
const timings = load('timings');

/**
 * Sends what waits while the app is held, for two seconds at most: for an error that ends it, and for one that did, as it starts again. Where the hub does not answer in that time, the next is not held.
 */
function sendNow() {
    let release = null;
    try {
        crash.keyed();
        // Only a `node` is run again: an app packed into one program, Electron for one, would start itself.
        if (!crash.enabled() || !env.RUNRESQ_ENDPOINT || !env.RUNRESQ_API_KEY || !/^node(js)?(\.exe)?$/i.test(basename(node))) {
            return;
        }
        const app = spool.appFolder(provided.host);
        if (app === null) {
            return;
        }
        // An app that dies as it starts has had no other moment to leave word that it ran.
        noteRun();
        // Says that a crash waits, for the next start: taken away once none does.
        writeFileSync(`${app}/crashed`, '', { mode: 0o600 });
        // One sender for the app at a time: of thirty processes dying together, one sends and the others end without waiting. Where this process has the turn, its own thread ends with it.
        if (turn.waitingForHub(app) || (!sending && (release = takeTurn(app)) === null)) {
            return;
        }
        const ran = spawnSync(node, [LAST, provided.host.cwd, String(provided.host.uid ?? '')], { env: { ...env, NODE_OPTIONS: '', NODE_TLS_REJECT_UNAUTHORIZED: '1' }, stdio: 'ignore', timeout: LAST_MS, killSignal: 'SIGKILL' });
        if (ran.error?.code === 'ETIMEDOUT') {
            writeFileSync(`${app}/sender.json`, `{"attempt":1,"next":${Date.now() + SEND_EVERY_MS}}`, { mode: 0o600 });
        }
        if (!spool.crashed(app)) {
            unlinkSync(`${app}/crashed`);
        }
    } catch {
        // Under Node's permissions no process may be started: the errors wait, as they did.
    } finally {
        try {
            release?.();
        } catch {
            // It is lost with this process.
        }
    }
}

const takeTurn = (app) => turn.takeTurn(app, { ...system, start: system.startOf(system.pid), boot: system.boot() });

/** The frame of whoever is adding a listener: the first that is neither Node's nor the sensor's. PM2 is further down every stack of an app it started, so only that one says whose the listener is. */
function addedBy() {
    const frames = String(new Error().stack).split('\n');
    for (let i = 1; i < frames.length; i++) {
        if (!frames[i].includes('node:') && !frames[i].includes(__dirname)) {
            return frames[i];
        }
    }

    return '';
}

/**
 * PM2 listens for failed promises itself, only to log them (`@pm2/io` in both its modes, its cluster container too), so Node never makes an error of one and the monitor hears nothing. Where every listener
 * is PM2's the app has none of its own: ours is added beside them and tells the error. Whose a listener is shows in the file that added it. Without PM2 nothing is done here.
 */
function watchPm2() {
    if (env.pm_id === undefined && env.pm2_env === undefined) {
        return;
    }
    const theirs = [];
    const ours = (reason) => {
        const others = process.listeners('unhandledRejection').filter((listener) => listener !== ours);
        if (others.length === 0) {
            // PM2's were taken away: ours must not be what keeps the process from ending.
            process.removeListener('unhandledRejection', ours);
            Promise.reject(reason);
        } else if (others.every((listener) => theirs.includes(listener))) {
            crash.handled(reason);
        }
    };
    process.on('newListener', (name, listener) => {
        if (name === 'unhandledRejection' && listener !== ours && FROM_PM2.test(addedBy())) {
            if (theirs.push(listener) === 1) {
                process.on('unhandledRejection', ours);
            }
        }
    });
}

/** Errors the app does not catch, and promises it leaves failed. The monitor changes nothing in how the app dies; an `unhandledRejection` listener would. */
function watch() {
    // Read now, not while an error is handled: a deploy may have moved on by then.
    provided.host.commit = fromGit(provided.host.cwd);
    let ending = false;
    processEvents.onUncaught((thrown) => {
        crash.record(thrown);
        // Only an error that ends the process: an app that goes on sends it from its own thread.
        if (isMainThread && !ending) {
            ending = true;
            processEvents.atExit((code) => {
                if (code !== 0) {
                    sendNow();
                }
            });
        }
    });
    errors.watch(crash.handled);
    if (isMainThread) {
        watchPm2();
    }
    // For `index.js`'s `report`, which may be loaded from the app's own code at any time.
    Object.defineProperty(globalThis, Symbol.for('runresq.report'), { value: (error) => crash.handled(error), configurable: true });
    processEvents.atExit(() => {});
    if (isMainThread) {
        crash.sayUnsafeFolder();
        // Once for the app: its cluster's workers have the same folder.
        if (!cluster.isWorker) {
            crash.sayEmptiedFolder();
        }
        if (!spool.isOff(env.RUNRESQ_METRICS_ENABLED)) {
            queues.watch();
        }
        if (spool.timed(env)) {
            requests.watch(timings.keep);
            processEvents.atExit(requests.close);
        }
    }
}

let sending = false;
const started = process.argv[1];

/** Leaves in the app's folder that it runs with the sensor, and when: what `verify` shows where it cannot see how the app is started. Kept apart by the folder the app runs in. */
function noteRun() {
    try {
        const app = crash.enabled() && env.RUNRESQ_API_KEY ? spool.appFolder(provided.host) : null;
        if (app !== null) {
            const file = `${app}/ran-${provided.host.sha256(provided.host.cwd).slice(0, 16)}.json`;
            writeFileSync(file, JSON.stringify({ at: Date.now(), script: basename(String(started ?? '')) }), { mode: 0o600 });
        }
    } catch {
        // Not noted.
    }
}

/** Sends what waits, in a worker thread of its own that is not waited for. */
function send(timed) {
    try {
        // A check-in comes from the minute's timer only: a script that ends soon never makes one.
        const serving = timed === true && isServing();
        requests.flush();
        crash.keyed();
        noteRun();
        const app = sending || !crash.enabled() || !env.RUNRESQ_ENDPOINT || !env.RUNRESQ_API_KEY ? null : spool.appFolder(provided.host);
        // A thread costs memory: the turn is taken first, so that of all the app's processes one alone starts one, and none while the hub is being waited for.
        if (app === null || !(spool.waiting(app) || spool.factsDue(app, env) || (serving && spool.checkInDue(app, env)))) {
            return;
        }
        const release = takeTurn(app);
        if (release === null) {
            return;
        }
        const given = () => {
            sending = false;
            try {
                release();
            } catch {
                // It is lost with this process, or after ten minutes.
            }
        };
        let worker;
        try {
            worker = startSender(Worker, env, { runresq: { cwd: provided.host.cwd, uid: provided.host.uid, taken: true, serving, commit: provided.host.commit } });
        } catch (error) {
            given();
            throw error;
        }
        sending = true;
        worker.on('error', () => {});
        worker.on('exit', given);
        worker.unref();
    } catch {
        // Nothing is sent this time.
    }
}

/**
 * Once the app's first code has run, and so filled its settings: marks this process as running (see `marker.js`) and sends what waits, now and then every minute. A script that ends at once ends at once,
 * and needs no mark. A worker thread is part of its process and does neither.
 */
function start() {
    if (!isMainThread) {
        return;
    }
    // A crash still waiting leaves before the app can crash again.
    try {
        const app = crash.enabled() && env.RUNRESQ_ENDPOINT && env.RUNRESQ_API_KEY ? spool.appFolder(provided.host) : null;
        if (app !== null) {
            lstatSync(`${app}/crashed`);
            sendNow();
        }
    } catch {
        // No crash waits, or it is sent later.
    }
    // Settings an app loads itself are read whenever they are needed; one that never has them is told once.
    later(() => {
        try {
            if (crash.enabled() && !(env.RUNRESQ_ENDPOINT && env.RUNRESQ_API_KEY)) {
                writeSync(2, 'RunRESQ sensor: RUNRESQ_ENDPOINT and RUNRESQ_API_KEY are not set, so nothing is sent.\n');
            }
        } catch {
            // Not said.
        }
    }, SETTINGS_MS).unref();
    later(() => {
        // Not at load: a listener of ours there would change how Node keeps the ones the app adds.
        try {
            // Only with the key: a folder without one is shared by whatever runs here, and one app would report another's kill.
            const app = crash.enabled() && env.RUNRESQ_API_KEY ? spool.appFolder(provided.host) : null;
            noteRun();
            const marked = app === null ? null : marker.mark(app, provided.host.uid, system, crash.killedForMemory);
            if (marked !== null) {
                processEvents.atExit(marked.unmark);
                every(() => {
                    try {
                        marked.observe();
                    } catch {
                        // Looked at again next time.
                    }
                }, LOOK_EVERY_MS).unref();
            }
        } catch {
            // No mark, and nothing reported.
        }
        later(send, FIRST_SEND_MS).unref();
        every(() => {
            // What is read now goes with the next minute's send.
            queues.round(timings.claimQueue, (samples, mine) => timings.keepQueues(samples, VERSION, mine), timings.leftQueues);
            send(true);
        }, SEND_EVERY_MS).unref();
    }, 1).unref();
}

module.exports = { createScrubber, watch, start };
