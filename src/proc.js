'use strict';

// What Linux says about a process, for telling one from a later one of the same number. Each answer is null where there is none to be had (another system).
const fs = require('node:fs');

function read(path) {
    try {
        return fs.readFileSync(path, 'utf8');
    } catch {
        return null;
    }
}

/** A field of `/proc/<pid>/stat`, counted as proc(5) counts from 3 on. The name before it is in brackets and may hold spaces. */
function field(pid, number) {
    const stat = read(`/proc/${pid}/stat`);

    return stat === null ? null : (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[number - 3] ?? null);
}

/** A new one at each start of the machine. */
const boot = () => read('/proc/sys/kernel/random/boot_id')?.trim() ?? null;

/** When the process `pid` started, in the kernel's ticks since boot. */
const startOf = (pid) => field(pid, 22);

/** The group whose memory is counted together: the container's, the service's or the login session's. */
const group = () => /^0::(.*)$/m.exec(read('/proc/self/cgroup') ?? '')?.[1] ?? null;

/** How many processes the system has killed in that group for want of memory. */
function memoryKills() {
    const path = group();
    const found = path === null ? null : /^oom_kill (\d+)$/m.exec(read(`/sys/fs/cgroup${path === '/' ? '' : path}/memory.events`) ?? '');

    return found === null ? null : Number(found[1]);
}

/** Whether systemd gave this service a temporary folder of its own (`PrivateTmp`), which it empties each time the service stops. `mounts` is `/proc/self/mountinfo`; `folder` is where our files go. */
const privateTmp = (folder, mounts = read('/proc/self/mountinfo') ?? '') => ['/tmp', '/var/tmp'].some((at) => folder.startsWith(`${at}/`) && new RegExp(`/systemd-private-\\S+/tmp ${at} `).test(mounts));

module.exports = { read, field, boot, startOf, group, memoryKills, privateTmp };
