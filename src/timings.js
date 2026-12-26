'use strict';

// Puts what a window of requests held on disk, for the sender. Loaded into the cleaner's own context, as the crash path is.
const fs = require('node:fs');
const { randomBytes, randomUUID } = require('node:crypto');
const host = require('host');
const { environment } = require('./crash');
const { appFolder, ownFolder, append, timed, isOff } = require('./spool');

const MAX_FILES = 100;

/** Keeps the entries of one window, unless the app's settings say none, or nothing has taken the earlier ones. */
function keep(entries) {
    try {
        const name = environment();
        if (!timed(host.env) || name === null || !host.env.RUNRESQ_ENDPOINT || !host.env.RUNRESQ_API_KEY) {
            return;
        }
        const app = appFolder(host);
        const folder = `${app}/requests`;
        if (app === null || !ownFolder(folder, host.uid) || fs.readdirSync(folder).length >= MAX_FILES) {
            return;
        }
        const bytes = randomBytes(8);
        let id = '';
        for (let i = 0; i < 8; i++) {
            id += bytes[i].toString(16).padStart(2, '0');
        }
        const path = `${folder}/${Date.now()}-${host.pid}-${id}`;
        // As a crash names it: the setting, else what `.git` said when the sensor was loaded.
        const set = String(host.env.RUNRESQ_RELEASE_COMMIT ?? '');
        append(`${path}.tmp`, JSON.stringify({ environment: name, commit: /^[0-9a-f]{40}$/.test(set) ? set : host.commit, entries }), 'wx');
        fs.renameSync(`${path}.tmp`, `${path}.json`);
    } catch {
        // These requests are not counted.
    }
}

/** The app's folder where queue readings are wanted and can be kept, else null. */
function queueApp() {
    const { env } = host;

    return isOff(env.RUNRESQ_SENSOR_ENABLED) || isOff(env.RUNRESQ_METRICS_ENABLED) || environment() === null || !env.RUNRESQ_ENDPOINT || !env.RUNRESQ_API_KEY ? null : appFolder(host);
}

/** True for one process a minute: of all of an app's processes, the one that reads this queue now. */
function claimQueue(name) {
    try {
        const app = queueApp();
        if (app === null) {
            return false;
        }
        const minute = Math.floor(Date.now() / 60000);
        const of = host.sha256(name).slice(0, 16);
        append(`${app}/queue-${of}-${minute}`, '.', 'wx');
        const earlier = fs.readdirSync(app).filter((file) => file.startsWith(`queue-${of}-`) && file !== `queue-${of}-${minute}`);
        for (let i = 0; i < earlier.length; i++) {
            fs.unlinkSync(`${app}/${earlier[i]}`);
        }

        return true;
    } catch {
        return false; // Another process has it.
    }
}

/** Keeps one round of queue readings, as the batch that will be sent: sent again, the hub knows it by its id. No instance is named, so that all of an app's servers report one queue as one. */
function keepQueues(samples, version, own) {
    try {
        const app = queueApp();
        const folder = `${app}/queues`;
        if (app === null || samples.length === 0 || !ownFolder(folder, host.uid) || fs.readdirSync(folder).length >= MAX_FILES) {
            return;
        }
        const id = randomUUID();
        const batch = { sensor_version: version, contract_version: 4, payload_type: 'metrics', batch_id: id, sampled_at: samples[0].sampled_at, samples: samples.slice(0, 200), environment: environment(), ...(own ? { own: true } : {}) };
        append(`${folder}/batch-${id}.tmp`, JSON.stringify(batch), 'wx');
        fs.renameSync(`${folder}/batch-${id}.tmp`, `${folder}/batch-${id}.json`);
    } catch {
        // These readings are lost: the next minute's say what is there then.
    }
}

/** Keeps which queues are not read, for `verify` to name. Written on this server only, never sent. */
function leftQueues(names) {
    try {
        const app = queueApp();
        if (app === null) {
            return;
        }
        if (names.length === 0) {
            fs.unlinkSync(`${app}/queues-left.json`);

            return;
        }
        append(`${app}/queues-left.${host.pid}.tmp`, JSON.stringify(names), 'w');
        fs.renameSync(`${app}/queues-left.${host.pid}.tmp`, `${app}/queues-left.json`);
    } catch {
        // None to take away, or it cannot be written.
    }
}

module.exports = { keep, claimQueue, keepQueues, leftQueues };
