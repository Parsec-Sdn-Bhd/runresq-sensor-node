'use strict';

// The folder errors wait in, shared by all processes of one app: `<base>/<app>/events/`. One folder per app, named by its key so that no app sends another's errors. An event is written as `.tmp` and
// renamed to `.json`, so a reader never sees half of one; `<app>/dropped` holds one byte for each that found no room, `<app>/rejected` one for each the hub refused.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const { byteLength } = require('./scrub');

const MAX_FILES = 100; // the first ones are kept: a restart loop repeats itself
const MAX_FOLDER_BYTES = 2 * 1024 * 1024;
const MAX_DROPPED = 1024 * 1024;
const LEFT_OVER_MS = 60 * 1000; // a `.tmp` older than this is nobody's any more
const FACTS_MS = 24 * 3600 * 1000; // the longest wait `sender.js` writes for the facts
const CHECK_IN_WAIT_MS = 3600 * 1000; // and for a check-in

/** A folder of this user's that others cannot enter. Read from the mode's own bits: `isDirectory` is a method the app can replace. */
const isOwn = (found, uid) => (found.mode & 0o170000) === 0o040000 && (uid === undefined || (found.uid === uid && (found.mode & 0o077) === 0));

/** Makes `path` a folder only this user reads. False when it is not ours: in a shared place such as /tmp someone else may have made it first. */
function ownFolder(path, uid) {
    try {
        fs.mkdirSync(path, { mode: 0o700 });
    } catch {
        // There already, or it cannot be made: the check below tells.
    }

    return isOwn(fs.lstatSync(path), uid);
}

function baseFolder({ env, cwd, uid }) {
    const own = env.RUNRESQ_SPOOL_DIR;

    return !own ? `${tmpdir()}/runresq-${uid ?? 'user'}` : /^(?:[\\/]|[A-Za-z]:)/.test(own) ? own : `${cwd}/${own}`;
}

/** Where the app's folder is, whether or not it is there. */
function appPath(host) {
    const { env, cwd, sha256 = (value) => createHash('sha256').update(value).digest('hex') } = host;

    return `${baseFolder(host)}/${sha256(env.RUNRESQ_API_KEY || cwd).slice(0, 16)}`;
}

/** The app's folder, made if need be, or null. `host` is `{ env, cwd, uid }`, and in the app itself `sha256`, taken before the app could replace the hash's methods. */
function appFolder(host) {
    const { uid } = host;
    const base = baseFolder(host);
    const app = appPath(host);

    return ownFolder(base, uid) && ownFolder(app, uid) && ownFolder(`${app}/events`, uid) ? app : null;
}

/** Whether an error that ended the app, not one it answered, waits to be sent, whole or taken by a sender that did not finish. */
function crashed(app) {
    const names = fs.readdirSync(`${app}/events`);
    // By index: the list is Node's, whose iterator the app can replace.
    for (let i = 0; i < names.length; i++) {
        if (/^\d+-\d+-(w-)?[0-9a-f-]{36}\.json(\.\d+\.sending)?$/.test(names[i])) {
            return true;
        }
    }

    return false;
}

/** The bytes there is room for; 0 when there are files enough. Many processes dying at once may pass the limit by a few. `replaced` is a file about to make way. */
function room(app, replaced) {
    const names = fs.readdirSync(`${app}/events`);
    let left = MAX_FOLDER_BYTES;
    let count = 0;
    // By index: the list is Node's, whose iterator the app can replace.
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        // What something on the way refused (`sender.js`) takes no place from a new error: it has a limit of its own.
        if (`${app}/events/${name}` === replaced || name.endsWith('.aside')) {
            continue;
        }
        try {
            // A process killed as it wrote leaves its `.tmp`, which would take a place for ever.
            if (name.endsWith('.tmp') && !(Math.abs(Date.now() - Number(name.split('-')[0])) < LEFT_OVER_MS)) {
                fs.unlinkSync(`${app}/events/${name}`);
                continue;
            }
            count++;
            left -= fs.lstatSync(`${app}/events/${name}`).size;
        } catch {
            // Taken meanwhile.
        }
    }

    return count >= MAX_FILES ? 0 : left;
}

/** Writes all of `content`, or throws: a full disk may take only a part. */
function append(path, content, flags) {
    const fd = fs.openSync(path, flags, 0o600);
    try {
        if (fs.writeSync(fd, content) !== byteLength(content)) {
            throw new Error('cut short');
        }
    } finally {
        fs.closeSync(fd);
    }
}

/** Counts `count` lost events as `dropped` (no room) or `rejected` (refused). `<kind>.since` keeps when the first one not yet told was lost. */
function drop(app, count = 1, kind = 'dropped') {
    const path = `${app}/${kind}`;
    if (size(path) >= MAX_DROPPED) {
        return;
    }
    try {
        append(`${path}.since`, new Date().toISOString(), 'wx');
    } catch {
        // There already.
    }
    append(path, '.'.repeat(count), 'a');
}

function size(path) {
    try {
        return fs.lstatSync(path).size;
    } catch {
        return 0;
    }
}

/** How many of each kind the hub has been told of. */
function told(app) {
    let reported;
    try {
        reported = JSON.parse(fs.readFileSync(`${app}/report.json`, 'utf8')).reported;
    } catch {
        // Nothing yet.
    }

    const counts = { dropped: 0, rejected: 0, ...reported };
    for (const kind of ['dropped', 'rejected']) {
        // The count has started again since (`sender.js`).
        if (counts[kind] > size(`${app}/${kind}`)) {
            counts[kind] = 0;
        }
    }

    return counts;
}

/** Whether there is anything to send, so that no worker is started for nothing. */
function waiting(app) {
    const reported = told(app);

    const held = (folder) => {
        try {
            return fs.readdirSync(`${app}/${folder}`).length;
        } catch {
            return 0; // None were ever kept.
        }
    };

    return held('requests') > 0 || held('queues') > 0 || fs.readdirSync(`${app}/events`).length > 0 || size(`${app}/dropped`) > reported.dropped || size(`${app}/rejected`) > reported.rejected;
}

/** A switch the settings have turned off, in the words the PHP sensor takes. */
const isOff = (value) => /^(false|\(false\)|0|off|no)$/i.test(value ?? '');

/** Request timings are told only where neither the sensor, nor its metrics, nor they themselves are off. */
const timed = (env) => !isOff(env.RUNRESQ_SENSOR_ENABLED) && !isOff(env.RUNRESQ_METRICS_ENABLED) && !isOff(env.RUNRESQ_REQUESTS_ENABLED);

/** Whether `next` is still to come. Further ahead than the longest wait that is written, the clock was set back since, and it is not waited for. */
const ahead = (next, longest) => next > Date.now() && next - Date.now() <= longest;

/** Whether the facts document is to be sent: once a day, or an hour after the hub did not take it (`sender.js` writes when). */
function factsDue(app, env) {
    try {
        return !isOff(env.RUNRESQ_FACTS_ENABLED) && !ahead(JSON.parse(fs.readFileSync(`${app}/facts.json`, 'utf8')).next, FACTS_MS);
    } catch {
        return !isOff(env.RUNRESQ_FACTS_ENABLED);
    }
}

/** Whether the app's check-in is due: once a minute for all its processes (`sender.js` writes when). */
function checkInDue(app, env) {
    try {
        return !isOff(env.RUNRESQ_METRICS_ENABLED) && !ahead(JSON.parse(fs.readFileSync(`${app}/check-in.json`, 'utf8')).next, CHECK_IN_WAIT_MS);
    } catch {
        return !isOff(env.RUNRESQ_METRICS_ENABLED);
    }
}

module.exports = { ahead, MAX_DROPPED, crashed, appPath, checkInDue, factsDue, isOff, timed, MAX_FILES, MAX_FOLDER_BYTES, waiting, size, told, appFolder, baseFolder, isOwn, ownFolder, room, append, drop };
