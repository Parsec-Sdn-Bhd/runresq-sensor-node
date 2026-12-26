'use strict';

// One process per folder sends at a time: otherwise each would tell the same loss, and each pay for a thread. A turn is a file `turn.<n>`; the highest number is the current one, and it is taken by making
// the next, which only one process can. An owner that is gone, or has not finished within ten minutes, loses it. `self` is `{ pid, start, boot, hostname, alive, startOf }`.
const fs = require('node:fs');
const { append } = require('./spool');

const SILENT_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 600 * 1000 * 1.2; // the longest backoff, and its spread

function readJson(path) {
    try {
        return JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

function latest(app) {
    const names = fs.readdirSync(app);
    let highest = 0;
    // By index: in the app the list is Node's, whose iterator the app can replace.
    for (let i = 0; i < names.length; i++) {
        const found = /^turn\.(\d+)$/.exec(names[i]);
        highest = found && Number(found[1]) > highest ? Number(found[1]) : highest;
    }

    return highest;
}

function held(path, self) {
    let age;
    try {
        age = Date.now() - fs.lstatSync(path).mtimeMs;
    } catch {
        return false;
    }
    const owner = readJson(path);
    // Also one stamped far ahead: the clock was set back, and an owner of another container could not be told to be gone.
    if (owner?.free === true || Math.abs(age) > SILENT_MS) {
        return false;
    }
    // Half written, or another machine's or container's: it cannot be judged from here.
    if (owner === null || owner.hostname !== self.hostname) {
        return true;
    }

    return owner.boot === self.boot && self.alive(owner.pid) && (owner.start === null || self.startOf(owner.pid) === owner.start);
}

/** Whether the hub is being waited for. Never longer than the longest wait ahead, whatever a clock that was set back says. */
function waitingForHub(app) {
    const wait = readJson(`${app}/sender.json`)?.next;

    return wait > Date.now() && wait - Date.now() <= MAX_WAIT_MS;
}

/** Takes the turn. Returns what gives it back, or null where the hub is being waited for or the turn is another's. */
function takeTurn(app, self) {
    const highest = latest(app);
    if (waitingForHub(app) || (highest > 0 && held(`${app}/turn.${highest}`, self))) {
        return null;
    }
    const mine = `${app}/turn.${highest + 1}`;
    try {
        append(mine, JSON.stringify({ pid: self.pid, start: self.start, boot: self.boot, hostname: self.hostname }), 'wx');
    } catch {
        return null;
    }
    // Someone who looked earlier may have gone further meanwhile.
    if (latest(app) !== highest + 1) {
        fs.unlinkSync(mine);

        return null;
    }
    try {
        fs.unlinkSync(`${app}/turn.${highest}`);
    } catch {
        // There was none.
    }
    const release = () => {
        // The number stays, so that the next one is higher still.
        append(`${mine}.${self.pid}.tmp`, '{"free":true}', 'w');
        fs.renameSync(`${mine}.${self.pid}.tmp`, mine);
    };
    // The one before may have found the hub away just before it gave the turn up.
    if (waitingForHub(app)) {
        release();

        return null;
    }

    return release;
}

module.exports = { takeTurn, waitingForHub };
