'use strict';

// What Linux says about processes. Each answer is null where there is none to be had (another system, an old kernel), and then nothing is concluded from it.
const host = require('host');
const { read, field, boot, startOf, group, memoryKills } = require('./proc');

const MAX_PROCS = 64;

const parent = (pid) => {
    const found = field(pid, 4);

    return found === null ? null : Number(found);
};

/** Every process of the group, or null where they cannot be told, or are too many to look at. */
function procs() {
    const path = group();
    const listed = path === null ? null : read(`/sys/fs/cgroup${path === '/' ? '' : path}/cgroup.procs`);
    const pids = listed === null ? [] : listed.split('\n').filter((line) => line !== '').map(Number);

    return pids.length === 0 || pids.length > MAX_PROCS ? null : pids;
}

module.exports = { pid: host.pid, hostname: host.hostname, alive: host.alive, boot, startOf, group, memoryKills, procs, parent };
