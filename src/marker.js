'use strict';

// One marker for each running process of the app, removed when it ends normally. One left behind says only that no `exit` ran: a deploy, `docker stop`, a PM2 reload, SIGINT, a reboot and a kill all look
// alike, so it opens no ticket by itself. The system counts out-of-memory kills for a whole memory group, not for a process, so one is reported only where the group held nothing but this app's own
// processes each time the marked process looked: a kill there was one of them. Anything else in the group, or no look at all, and nothing is concluded.
const fs = require('node:fs');
const { append, ownFolder } = require('./spool');

const MAX_MARKERS = 200;
const MAX_DEPTH = 32;
const OTHER_MACHINE_MS = 7 * 24 * 3600 * 1000;

function readJson(path) {
    try {
        return JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

/** Whether every process of the group is this one, one above it, or one that descends from it or from another marked process of this app. */
function alone(folder, system) {
    const pids = system.procs();
    if (pids === null) {
        return false;
    }
    const marked = [system.pid];
    const names = fs.readdirSync(folder);
    for (let i = 0; i < Math.min(names.length, MAX_MARKERS); i++) {
        const marker = names[i].endsWith('.json') ? readJson(`${folder}/${names[i]}`) : null;
        if (marker !== null && marker.hostname === system.hostname) {
            marked[marked.length] = marker.pid;
        }
    }
    const above = [];
    for (let at = system.parent(system.pid), depth = 0; at > 0 && depth < MAX_DEPTH; at = system.parent(at), depth++) {
        above[above.length] = at;
    }

    return pids.every((pid) => {
        if (above.includes(pid)) {
            return true;
        }
        for (let at = pid, depth = 0; at > 0 && depth < MAX_DEPTH; at = system.parent(at), depth++) {
            if (marked.includes(at)) {
                return true;
            }
        }

        return false;
    });
}

/** Whether every process of this app marked here still runs. One whose mark is left may be what the system killed. */
function allRun(folder, system) {
    const names = fs.readdirSync(folder);
    for (let i = 0; i < Math.min(names.length, MAX_MARKERS); i++) {
        const marker = names[i].endsWith('.json') ? readJson(`${folder}/${names[i]}`) : null;
        if (marker !== null && marker.hostname === system.hostname && !(system.alive(marker.pid) && (marker.start === null || system.startOf(marker.pid) === marker.start))) {
            return false;
        }
    }

    return true;
}

/**
 * Judges the markers left in the app's folder, reports a memory kill through `report`, and marks this process. Returns `{ unmark, observe }`, or null: `observe` is to be called now and then while the process runs. `system` is `system.js`.
 */
function mark(app, uid, system, report) {
    const folder = `${app}/markers`;
    if (!ownFolder(folder, uid)) {
        return null;
    }
    const now = { boot: system.boot(), group: system.group(), kills: system.memoryKills() };
    const seenPath = `${app}/memory-kills.json`;
    const seen = readJson(seenPath);
    // A count is comparable only within one start of the machine and one memory group: a restarted container or service has a new group, counted from 0.
    const comparable = (other) => other !== null && now.kills !== null && other.boot === now.boot && other.group === now.group;
    let killed = false;
    const names = fs.readdirSync(folder);
    // By index: the list is Node's, whose methods the app can replace.
    for (let i = 0; i < Math.min(names.length, MAX_MARKERS); i++) {
        const name = names[i];
        const path = `${folder}/${name}`;
        if (name.endsWith('.tmp')) {
            continue;
        }
        const marker = readJson(path);
        if (marker !== null && marker.hostname !== system.hostname) {
            // Another machine or container on a shared folder: its processes cannot be seen from here.
            if (Date.now() - marker.at > OTHER_MACHINE_MS) {
                fs.unlinkSync(path);
            }
            continue;
        }
        if (marker !== null && marker.boot === now.boot && system.alive(marker.pid) && (marker.start === null || system.startOf(marker.pid) === marker.start)) {
            continue;
        }
        try {
            // Taken by one process only, when several start at once.
            fs.renameSync(path, `${path}.taken`);
            fs.unlinkSync(`${path}.taken`);
        } catch {
            continue;
        }
        killed ||= marker?.alone === true && comparable(marker) && now.kills > marker.kills && !(comparable(seen) && now.kills <= seen.kills);
    }
    if (now.kills !== null) {
        append(seenPath, JSON.stringify(now), 'w');
    }
    if (killed) {
        report();
    }
    const own = `${folder}/${system.pid}-${system.startOf(system.pid) ?? 'x'}.json`;
    const state = { ...now, pid: system.pid, start: system.startOf(system.pid), hostname: system.hostname, at: Date.now() };
    const write = () => {
        append(`${own}.tmp`, JSON.stringify(state), 'w');
        fs.renameSync(`${own}.tmp`, own);
    };
    write();

    return {
        unmark() {
            try {
                fs.unlinkSync(own);
            } catch {
                // Gone already.
            }
        },
        observe() {
            // Once in doubt, always: what was there may have been what was killed.
            const found = state.alone !== false && alone(folder, system);
            const kills = system.memoryKills();
            // The count rose and no process of this app is gone: another's was killed, such as a `docker exec` job between two looks.
            const another = kills !== null && kills > state.kills && allRun(folder, system);
            if (another) {
                state.kills = kills;
                // For the app too: `absorb` counts from here.
                append(seenPath, JSON.stringify({ boot: now.boot, group: now.group, kills }), 'w');
            }
            if (state.alone !== false && found !== state.alone) {
                state.alone = found;
                write();
            } else if (another) {
                write();
            }
        },
    };
}

/**
 * A reader of our own (`maps.js`), started when the count stood at `before`, was killed and not by us: where the count has risen, that one kill, and no other, is set aside. Where in doubt nothing is, since
 * a report too many is better than one lost.
 */
function absorb(app, before, system) {
    const path = `${app}/memory-kills.json`;
    const seen = readJson(path);
    const kills = system.memoryKills();
    if (seen !== null && before !== null && kills > before && seen.boot === system.boot() && seen.group === system.group()) {
        append(path, JSON.stringify({ ...seen, kills: seen.kills + 1 }), 'w');
    }
}

module.exports = { mark, absorb };
