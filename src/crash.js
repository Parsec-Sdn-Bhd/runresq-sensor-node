'use strict';

// An app is dying, or one of its errors was never caught: clean what is known of it and write one file, to be sent at the next start. Loaded into the cleaner's own context (`own.js`), so nothing the app
// changed in String, Array, Object or JSON reaches here, and never sends anything. An error is the app's own object: a value is read only where it is a plain property, so no getter and no Proxy trap of the
// app's is run, and only strings are handed on, never the object.
const fs = require('node:fs');
const { sep, isAbsolute } = require('node:path');
const { randomBytes } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { isProxy, isNativeError } = require('node:util');
const host = require('host');
const { createScrubber, databaseClass, byteLength, whole } = require('./scrub');
const { known, packageText, isValidationList } = require('./message');
const { privateTmp } = require('./proc');
const { isOff, appFolder, baseFolder, isOwn, append, drop, room, size, MAX_FILES, MAX_FOLDER_BYTES } = require('./spool');

const VERSION = '0.1.4'; // package.json's, held together by a test
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_FRAMES = 100;
const MAX_TEXT = 8192;
const MAX_STACK = 65536;
const MAX_CAUSES = 4; // links of a `cause` chain
const MAX_INNER = 3; // errors of one AggregateError
const MAX_ERRORS = 8; // altogether
const BUDGET_MS = 200; // for the whole of it
const CRASH_FILES = 20; // of the folder's places, kept for errors that end the process
const CRASH_BYTES = 400 * 1024; // and of its bytes
const MAX_HELD = 10; // errors whose stack is still to be read
const MAX_EARLY = 20; // errors held in memory until this start has its key
const SAME_ERROR_MS = 5000; // how soon a worker thread's error reaches the main thread
const LEFT_OVER_MS = 60 * 1000; // a `.tmp` older than this is nobody's any more
const echoed = new Set(); // files of worker threads that have stood for an error of the main thread

/** The property `name` of `value`, up its prototypes, without a Proxy trap of the app's running: null when a Proxy is in the way. */
function find(value, name) {
    try {
        for (let at = value, depth = 0; at !== null && (typeof at === 'object' || typeof at === 'function') && depth < 10; at = Object.getPrototypeOf(at), depth++) {
            if (isProxy(at)) {
                return null;
            }
            const property = Object.getOwnPropertyDescriptor(at, name);
            if (property !== undefined) {
                return property;
            }
        }
    } catch {
        return null;
    }

    return undefined;
}

/** A property's value where it is plain: a getter is never run, save Node's own of a `DOMException`. */
function read(value, name) {
    const property = find(value, name);
    try {
        if (property && property.get !== undefined && property.get === host.domGetters[name]) {
            return Reflect.apply(property.get, value, []);
        }
    } catch {
        return undefined;
    }

    return property?.value;
}

/**
 * From Node 22 an error of another realm (`vm`, as Jest and some frameworks run code) has V8's getter of that realm, not the one taken at load. It is told by what only a built-in pair looks like on a real
 * error: both nameless and native. (An app could disguise bound functions so; it would be handed nothing but its own error.)
 */
function builtInStack(thrown, property) {
    if (!isNativeError(thrown) || Object.getOwnPropertyDescriptor(thrown, 'stack')?.get !== property.get) {
        return false;
    }

    return [property.get, property.set].every((accessor, parameters) => typeof accessor === 'function' && !isProxy(accessor)
        && Object.getOwnPropertyDescriptor(accessor, 'name')?.value === '' && accessor.length === parameters
        && Function.prototype.toString.call(accessor) === 'function () { [native code] }');
}

/** V8 makes `stack` when it is first read, from `name` and `message`: it is read only where that runs no getter of the app's. */
function stackText(thrown) {
    const quiet = ['name', 'message'].every((name) => {
        const property = find(thrown, name);

        return property === undefined || (property !== null && (property.get === undefined || property.get === host.domGetters[name]));
    });
    const property = quiet ? find(thrown, 'stack') : null;
    try {
        if (property?.get !== undefined) {
            return property.get === host.stackGetter || builtInStack(thrown, property) ? Reflect.apply(property.get, thrown, []) : undefined;
        }
    } catch {
        return undefined;
    }

    return property?.value;
}

// Never cut here: a cut through an address leaves half of it, which no rule knows. The cleaner does the limit.
const text = (value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

/** The hub refuses a NUL. */
const printable = (value) => value.replaceAll('\0', '');

/** The class of a thrown thing, without reading its message: a repeat costs nothing of it. */
function named(thrown) {
    if (thrown === null || (typeof thrown !== 'object' && typeof thrown !== 'function')) {
        return 'Error';
    }
    let name = text(read(thrown, 'name'));
    // `class PaymentError extends Error {}` keeps the name "Error"; its class says more.
    if (name === '' || name === 'Error') {
        name = isValidationList(thrown, read) ? 'ValidationError' : text(read(read(thrown, 'constructor'), 'name')) || 'Error';
    }

    return name === 'Object' ? 'Error' : name;
}

/** What is known of one thrown thing: its class and what may be told of its message. */
function describe(thrown) {
    if (thrown === null || (typeof thrown !== 'object' && typeof thrown !== 'function')) {
        return { name: 'Error', message: typeof thrown === 'string' ? packageText(thrown) : String(typeof thrown === 'symbol' ? 'symbol' : thrown) };
    }
    const name = named(thrown);
    const built = known(name, thrown, read);
    if (built !== null) {
        return { name, message: built };
    }
    const code = text(read(thrown, 'code'));
    const message = packageText(text(read(thrown, 'message')));

    return { name, message: code === '' || message.includes(code) ? message : `${message} [${code}]` };
}

/** The message with what caused it, and the errors an AggregateError holds, one line each. */
function chain(thrown) {
    let message = describe(thrown).message;
    const seen = new Set([thrown]);
    let left = MAX_ERRORS - 1;
    const add = (error, depth, how) => {
        if (left <= 0 || depth > MAX_CAUSES || error === undefined || seen.has(error)) {
            return;
        }
        seen.add(error);
        left--;
        const found = describe(error);
        message += `\n${how}: ${found.name}: ${found.message}`;
        inside(error, depth);
    };
    const inside = (error, depth) => {
        if (error === null || typeof error !== 'object') {
            return;
        }
        // Sequelize's `errors` are no errors of their own: what may be told of them is in its message already.
        const errors = named(error).startsWith('Sequelize') ? undefined : read(error, 'errors');
        if (!isProxy(errors) && Array.isArray(errors)) {
            for (let i = 0; i < MAX_INNER; i++) {
                add(read(errors, String(i)), depth + 1, 'One of them');
            }
        }
        add(read(error, 'cause'), depth + 1, 'Caused by');
    };
    inside(thrown, 0);

    return message;
}

/** A file under the app's folder is written from it. */
function frame(file, line, name, column) {
    let path = file;
    try {
        path = file.startsWith('file://') ? fileURLToPath(file) : file;
    } catch {
        // Left as it is.
    }
    const base = host.cwd + sep;

    return { file: path.startsWith(base) ? path.slice(base.length) : path, line, ...(name ? { function: name.replace(/^async /, '') } : {}), column };
}

/** One line of V8's stack text, or null. */
function parsed(line) {
    const at = line.length <= 2048 && /^ {4}at (.+)$/.exec(line);
    if (!at) {
        return null;
    }
    const open = at[1].endsWith(')') ? at[1].indexOf(' (') : -1;
    const place = open < 0 ? at[1] : at[1].slice(open + 2, -1);
    const position = /^(.*):(\d+):(\d+)$/.exec(place.replace(/^async /, ''));

    return position === null ? null : frame(position[1], Number(position[2]), open < 0 ? '' : at[1].slice(0, open), Number(position[3]));
}

/** One call site, read with V8's own methods, or null for anything else. */
function site(value) {
    if (isProxy(value) || host.callSite === null) {
        return null;
    }
    try {
        const file = Reflect.apply(host.callSite.file, value, []);
        const line = Reflect.apply(host.callSite.line, value, []);
        const name = Reflect.apply(host.callSite.name, value, []);
        const column = Reflect.apply(host.callSite.column, value, []);

        return typeof file === 'string' && typeof line === 'number' ? frame(file, line, typeof name === 'string' ? name : '', column) : null;
    } catch {
        return null;
    }
}

/**
 * The lines of V8's stack text that stand after the message, which may itself look like frames, or be huge. The stack keeps the message it was made with: the one there is now, or the one it had when we
 * heard of the error. Where it is neither, only the last unbroken run of `at` lines is taken.
 */
function afterMessage(stack, now, before) {
    for (const message of [now, before]) {
        const at = typeof message === 'string' && message !== '' ? stack.indexOf(message) : -1;
        if (at >= 0) {
            return stack.slice(at + message.length, at + message.length + MAX_STACK).split('\n');
        }
    }
    const lines = stack.slice(0, MAX_STACK).split('\n');
    if ((now ?? '') === '' && (before ?? '') === '') {
        return lines;
    }
    let from = lines.length;
    while (from > 0 && lines[from - 1].startsWith('    at ')) {
        from--;
    }

    return lines.slice(from);
}

/** The frames, the throw first. A `prepareStackTrace` of the app's may give a list instead of V8's text: its lines and call sites are read, nothing else is run or turned into a text. */
function frames(thrown, before) {
    let stack = stackText(thrown);
    let entries;
    if (typeof stack === 'string') {
        entries = afterMessage(stack, read(thrown, 'message'), before);
    } else if (stack !== null && typeof stack === 'object' && !isProxy(stack) && Array.isArray(stack)) {
        entries = [];
        for (let i = 0; i < Math.min(stack.length, MAX_FRAMES); i++) {
            entries.push(read(stack, String(i)));
        }
    } else {
        return [];
    }
    const found = [];
    for (const entry of entries) {
        const one = typeof entry === 'string' ? parsed(entry) : entry !== null && typeof entry === 'object' ? site(entry) : null;
        if (one !== null && found.push(one) === MAX_FRAMES) {
            break;
        }
    }

    return found;
}

const enabled = () => !isOff(host.env.RUNRESQ_SENSOR_ENABLED);

/** One line at the start where nothing could be kept, since a crash has no time to say so. A folder not yet there is fine: it is made then. */
function sayUnsafeFolder() {
    try {
        if (enabled() && !isOwn(fs.lstatSync(baseFolder(host)), host.uid)) {
            fs.writeSync(2, 'RunRESQ sensor: errors are not kept. The folder in RUNRESQ_SPOOL_DIR must belong to this user and be closed to others (chmod 700).\n');
        }
    } catch {
        // Not there yet.
    }
}

/** One line at the start where systemd empties the folder at every stop: an error not sent by then is lost. Not said where the app is still to load its settings (dotenv). */
function sayEmptiedFolder() {
    try {
        const { env } = host;
        if (enabled() && env.RUNRESQ_API_KEY && !env.RUNRESQ_SPOOL_DIR && privateTmp(baseFolder(host))) {
            fs.writeSync(2, "RunRESQ sensor: systemd empties this app's temporary folder at every stop, and errors still waiting there are lost. In the app's unit, add StateDirectory=yourapp and Environment=RUNRESQ_SPOOL_DIR=/var/lib/yourapp/runresq.\n");
        }
    } catch {
        // The app starts all the same.
    }
}

/** The commit that runs: the setting, else what `.git` said when the sensor was loaded (`host.commit`). */
function commitOf(env) {
    const set = String(env.RUNRESQ_RELEASE_COMMIT ?? '');
    const commit = /^[0-9a-f]{40}$/.test(set) ? set : host.commit;

    return commit ? { release_commit: commit } : {};
}

/** RUNRESQ_REPORT_ENVIRONMENTS as the PHP sensor reads it: unset or empty, every environment reports. */
function reports(environment) {
    const list = String(host.env.RUNRESQ_REPORT_ENVIRONMENTS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '');

    return list.length === 0 || list.includes(environment.toLowerCase());
}

/** The name of the app's environment, or null where its settings say that one does not report. */
function environment() {
    const name = whole(printable(host.env.RUNRESQ_ENVIRONMENT || host.env.NODE_ENV || '').trim(), 40) || 'production';

    return reports(name) ? name : null;
}

/** The bytes there is room for a handled error: the folder less what is kept back for crashes. */
function handledRoom(app) {
    const held = fs.readdirSync(`${app}/events`).filter((name) => name.includes('-k') && !name.endsWith('.aside')).length;

    return held >= MAX_FILES - CRASH_FILES ? 0 : room(app) - CRASH_BYTES;
}

const eventPath = (app, id, tag) => `${app}/events/${Date.now()}-${host.pid}-${host.main ? '' : 'w-'}${id}${tag}`;

// Errors of this start from before it had its key. Held in this process only, so that nothing else can ever send them: written under the key this start turns out to have, else gone with it.
const early = [];
let lost = 0;
let waits = false;

function holdEarly(event, tag) {
    early.push({ event, tag });
    if (!waits) {
        waits = true;
        host.atExit(keyed);
        // Where the key never came: counted, in the folder that has no key, which nothing sends.
        host.atExit(() => {
            const app = early.length + lost > 0 && !host.env.RUNRESQ_API_KEY ? appFolder(host) : null;
            if (app !== null) {
                drop(app, early.length + lost);
            }
        });
    }
}

/** Writes what was held, once this start has its key. It never throws. */
function keyed() {
    try {
        if ((early.length === 0 && lost === 0) || !host.env.RUNRESQ_API_KEY) {
            return;
        }
        flush();
        const app = appFolder(host);
        if (app === null) {
            return;
        }
        while (early.length > 0) {
            const { event, tag } = early.shift();
            const name = eventPath(app, event.sensor_event_id, tag);
            store(app, name, `${name}.json`, event, tag === '' ? room(app) : handledRoom(app));
        }
        if (lost > 0) {
            drop(app, lost);
            lost = 0;
        }
    } catch {
        // Nothing more can be kept.
    }
}

/**
 * Keeps one event, unless the app's settings say none or there is no room. `build` is called only when it will be kept, and gives its class and message; the frames are those of `thrown`.
 */
function keep(build, thrown, now = false, tag = '') {
    const until = performance.now() + BUDGET_MS;
    const env = host.env;
    const running = environment();
    if (!enabled() || running === null) {
        return;
    }
    // Before this start has its key (an app that loads its settings itself) nothing is put on disk: a folder without a key is one any app in this folder could take from, and send as its own.
    const app = host.env.RUNRESQ_API_KEY ? appFolder(host) : null;
    if (app === null && host.env.RUNRESQ_API_KEY) {
        return;
    }
    // A handled error never takes the places kept for errors that end the process.
    const left = app === null ? (early.length < MAX_EARLY ? MAX_EVENT_BYTES : 0) : tag === '' ? room(app) : handledRoom(app);
    if (left <= 0) {
        if (app === null) {
            lost++;
            return;
        }
        drop(app);

        return;
    }
    const scrubber = createScrubber({ budgetMs: BUDGET_MS / 2 });
    const id = eventId();
    const event = {
        sensor_version: VERSION,
        sensor_event_id: id,
        environment_name: running,
        release_version: whole(printable(env.RUNRESQ_RELEASE || ''), 120) || 'unknown',
        ...commitOf(env),
        occurred_at: new Date().toISOString(),
        ...build(scrubber),
        stack_frames: [],
    };
    const object = thrown !== null && (typeof thrown === 'object' || typeof thrown === 'function');
    // Reading `stack` fixes its text. An app that catches the error may still change the message and print the stack, so then it is read afterwards.
    // `now`: the app has had its say on the error already.
    const later = !now && object && host.handled();
    if (!later || held.length >= MAX_HELD) {
        // Past what can be held, such an error is kept without frames: reading the stack now would change what the app prints.
        if (!later) {
            addFrames(event, thrown, undefined, scrubber, until);
        }
        if (app === null) {
            holdEarly(event, tag);
        } else if (!writtenByWorker(`${app}/events`, event)) {
            const name = eventPath(app, id, tag);
            store(app, name, `${name}.json`, event, left);
        }

        return;
    }
    const message = read(thrown, 'message');
    if (app === null) {
        holdEarly(event, tag);
        hold(() => addFrames(event, thrown, message, createScrubber({ budgetMs: BUDGET_MS / 2 }), performance.now() + BUDGET_MS));

        return;
    }
    const name = eventPath(app, id, tag);
    // Written at once, under the name a sender takes back after a minute: an app whose handler throws ends without another word.
    const kept = `${name}.json.${Date.now()}.sending`;
    if (store(app, name, kept, event, left)) {
        hold(() => finish(app, name, kept, event, thrown, message));
    }
}

/** A database's error by its name or code, itself or what caused it: a wrapper often repeats its text. A system's codes (`EPIPE`) hold no digit, a SQLSTATE does. */
function databaseError(thrown, depth = 0) {
    if (thrown === null || typeof thrown !== 'object' || depth > MAX_CAUSES) {
        return false;
    }
    const code = text(read(thrown, 'code'));

    return databaseClass(named(thrown)) || databaseClass(text(read(read(thrown, 'constructor'), 'name'))) || /^(?:ER_\w+|SQLITE_\w+|P20\d\d|(?=[A-Z]*\d)[0-9A-Z]{5})$/.test(code)
        || read(thrown, 'sqlState') !== undefined || databaseError(read(thrown, 'cause'), depth + 1);
}

/** The class and message of a thrown thing, cleaned. */
const described = (thrown, scrubber) => ({
    // A name is free text of the app's: the client's own rules apply to it as to the message.
    exception_class: whole(printable(scrubber.scrubText(describe(thrown).name, 1024)), 255),
    message: whole(printable(scrubber.scrubText(chain(thrown), undefined, databaseError(thrown))), MAX_TEXT),
});

/**
 * An error no one catches in a worker thread ends it and comes to the main thread, which hears it a second time. The worker's file says it already, where the first line of the message and every frame are the
 * same; with no frames to compare, both are kept. A file says so for one error only: a second of the same text is the main thread's own.
 */
function writtenByWorker(events, event) {
    if (!host.main || event.stack_frames.length === 0) {
        return false;
    }
    const told = (other) => JSON.stringify([other.message.split('\n')[0], other.stack_frames]);
    const names = fs.readdirSync(events);
    for (let i = 0; i < names.length; i++) {
        const found = /^(\d+)-(\d+)-w-[^.]+\.json$/.exec(names[i]);
        if (found && !echoed.has(names[i]) && Number(found[2]) === host.pid && Date.now() - Number(found[1]) < SAME_ERROR_MS) {
            try {
                if (told(JSON.parse(fs.readFileSync(`${events}/${names[i]}`, 'utf8'))) === told(event)) {
                    echoed.add(names[i]);

                    return true;
                }
            } catch {
                // Taken meanwhile.
            }
        }
    }

    return false;
}

/**
 * What the sender needs to read a built script's source map later, and to know the script is still the one that ran: the column, its size and its time. Nothing for a file outside the app, and nothing for
 * one changed since this process started, which may not be the code in its memory.
 */
function noted(frame) {
    if (typeof frame.column !== 'number' || isAbsolute(frame.file) || !/\.[cm]?js$/.test(frame.file)) {
        return null;
    }
    try {
        const found = fs.statSync(host.cwd + sep + frame.file);

        return found.mtimeMs < host.started ? [frame.column, found.size, found.mtimeMs] : null;
    } catch {
        return null;
    }
}

function addFrames(event, thrown, before, scrubber, until) {
    const clean = (value, max) => whole(printable(scrubber.scrubStructural(value)), max);
    let size = byteLength(JSON.stringify(event));
    for (const frame of frames(thrown, before)) {
        if (performance.now() > until) {
            break;
        }
        const file = clean(frame.file, 1024);
        const at = file === frame.file ? noted(frame) : null;
        const kept = { file, line: frame.line, ...(frame.function === undefined ? {} : { function: clean(frame.function, 255) }) };
        size += byteLength(JSON.stringify(kept)) + byteLength(JSON.stringify(at)) + 2;
        if (size > MAX_EVENT_BYTES) {
            break;
        }
        if (at !== null) {
            // Beside the frames, for the sender only: it takes this off before anything is sent.
            (event.built_at ??= [])[event.stack_frames.length] = at;
        }
        event.stack_frames.push(kept);
    }
}

/** Puts the event at `target` whole or not at all. False when there is no room for it. */
function store(app, name, target, event, left) {
    const json = JSON.stringify(event);
    if (byteLength(json) > left) {
        drop(app);

        return false;
    }
    // No fsync: the file is in the system's memory once written, which outlives the process. Only a power cut loses it.
    try {
        append(`${name}.tmp`, json, 'wx');
        fs.renameSync(`${name}.tmp`, target);
    } catch (error) {
        fs.unlinkSync(`${name}.tmp`);
        throw error;
    }

    return true;
}

/** The frames of an error the app has had its say on. */
function finish(app, name, kept, event, thrown, message) {
    // Throws, and so does nothing, where a sender has taken it meanwhile.
    fs.lstatSync(kept);
    addFrames(event, thrown, message, createScrubber({ budgetMs: BUDGET_MS / 2 }), performance.now() + BUDGET_MS);
    if (writtenByWorker(`${app}/events`, event)) {
        fs.unlinkSync(kept);

        return;
    }
    // Where the frames do not fit, the event stays as it was written.
    if (byteLength(JSON.stringify(event)) > room(app, kept)) {
        fs.renameSync(kept, `${name}.json`);
    } else if (store(app, name, `${name}.json`, event, MAX_FOLDER_BYTES)) {
        fs.unlinkSync(kept);
    }
}

const held = [];
let listening = false;

function flush() {
    while (held.length > 0) {
        try {
            held.shift()();
        } catch {
            // What is on disk stays.
        }
    }
}

/** `work` runs after the app's handler: when the process exits, or in a second if it goes on. */
function hold(work) {
    held.push(work);
    if (!listening) {
        listening = true;
        host.atExit(flush);
    }
    host.soon(flush);
}

/** An out-of-memory kill, which no code of the app's saw: a fact, with nothing of the app's in it. */
function killedForMemory() {
    keep(() => ({ exception_class: 'OutOfMemory', message: 'The system stopped a process of this app for using too much memory.' }));
}

function eventId() {
    const bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    // Digit by digit: `Buffer`'s `toString` is the app's to replace.
    let hex = '';
    for (let i = 0; i < 16; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let writing = false;

// One error is one event: what a request was answered with is not told again should it end the process too, nor the other way round.
const crashed = new WeakMap();
const answered = new WeakMap();
const isObject = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');
const remember = (map, thrown) => isObject(thrown) && map.set(thrown, Date.now());
const heard = (map, thrown) => isObject(thrown) && Date.now() - map.get(thrown) < REPEAT_MS;

// An error on every request: of each kind 10 are kept a minute, and no more than 10 wait to be sent, so that a noisy kind never takes a rare one's place. What the processes of one server have kept is told
// by the folder they share. The others are counted on this server as repeats: they are not lost errors, and the hub is not told of them.
const REPEAT_MS = 60000;
const KIND_LIMIT = 10;
const MAX_KINDS = 200;
const full = new Map(); // a kind with no place left, to the minute we found it so: a storm then costs no reading
let repeats = 0;
let counting = false;

function countRepeats() {
    const count = repeats;
    repeats = 0;
    const app = count > 0 ? appFolder(host) : null;
    if (app !== null) {
        drop(app, count, 'repeated');
    }
}

function repeated() {
    if (repeats++ === 0) {
        if (!counting) {
            counting = true;
            host.atExit(countRepeats);
        }
        host.soon(countRepeats);
    }
}

/** Takes one of the kind's places of this minute, or says there is none. Processes asking at once may pass the limit by a few. */
function admit(kind) {
    const minute = Math.floor(Date.now() / REPEAT_MS);
    if (full.get(kind) === minute) {
        return false;
    }
    // Without the key there is no folder of this app's own to count in: what is held in memory has a limit of its own.
    const app = host.env.RUNRESQ_API_KEY ? appFolder(host) : null;
    if (app === null) {
        return true;
    }
    const taken = `${app}/rate-${minute}-${kind}`;
    const used = size(taken);
    const waiting = fs.readdirSync(`${app}/events`).filter((name) => name.includes(`-k${kind}.`) && !name.endsWith('.aside')).length;
    if (used >= KIND_LIMIT || waiting >= KIND_LIMIT) {
        if (full.size >= MAX_KINDS) {
            full.clear();
        }
        full.set(kind, minute);

        return false;
    }
    if (used === 0) {
        for (const name of fs.readdirSync(app)) {
            if (name.startsWith('rate-') && !name.startsWith(`rate-${minute}-`)) {
                fs.unlinkSync(`${app}/${name}`);
            }
        }
    }
    append(taken, '.', 'a');

    return true;
}

/**
 * A server error the app's framework answered (`errors.js`), or one the app reports itself, with no `where`. It never throws.
 */
function handled(thrown, where) {
    try {
        // Told already: by the app's own `report` before it threw the error on, or as the error ended the process.
        if (!enabled() || environment() === null || heard(crashed, thrown) || heard(answered, thrown)) {
            return;
        }
        remember(answered, thrown);
        // A thrown string or object may hold anything a request held: only that it was thrown is told.
        const error = isObject(thrown) && !isProxy(thrown) && (isNativeError(thrown) || isValidationList(thrown, read));
        const type = thrown === null ? 'null' : typeof thrown;
        const stack = error ? stackText(thrown) : undefined;
        const top = typeof stack === 'string' ? (/^ {4}at .+$/m.exec(stack.slice(0, MAX_STACK))?.[0] ?? '') : '';
        const route = where?.route ?? '';
        const method = /^[A-Z]{1,16}$/.test(where?.method) ? where.method : null;
        const key = [error ? named(thrown) : type, top, route, method, where?.status].join('\n');
        const kind = host.sha256(key).slice(0, 16);
        if (!admit(kind)) {
            repeated();

            return;
        }
        keep((scrubber) => ({
            ...(error ? described(thrown, scrubber) : { exception_class: 'Error', message: `A value that is not an error was thrown (${type}). Its contents are not sent.` }),
            ...(route === '' ? {} : { route }),
            ...(where?.status === undefined ? {} : { status: where.status }),
            ...(method === null ? {} : { request_context: { http_method: method } }),
        }), error ? thrown : null, true, `-k${kind}`);
    } catch {
        // Nothing is written.
    }
}
/** The listener of `uncaughtExceptionMonitor`. It never throws: a fault of ours is never the app's. */
function record(thrown) {
    if (writing) {
        return;
    }
    writing = true;
    try {
        if (heard(answered, thrown)) {
            return;
        }
        remember(crashed, thrown);
        keep((scrubber) => described(thrown, scrubber), thrown);
    } catch {
        // Nothing is written.
    } finally {
        writing = false;
    }
}

module.exports = { VERSION, record, handled, keyed, killedForMemory, sayUnsafeFolder, sayEmptiedFolder, enabled, environment };
