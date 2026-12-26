'use strict';

// The commit the app runs, by the PHP sensor's rules: `RUNRESQ_RELEASE_COMMIT` when it is a full commit id, else the app's own `.git`, read as files (never the `git` program, never a parent folder).
const fs = require('node:fs');
const { isAbsolute, join } = require('node:path');

const SHA = /^[0-9a-f]{40}$/;
const SMALL_BYTES = 4096;
const PACKED_BYTES = 4 * 1024 * 1024;

/** The text of a regular file of at most `most` bytes, or null: a pipe or a device could block. */
function text(path, most = SMALL_BYTES) {
    try {
        const found = fs.statSync(path);

        return found.isFile() && found.size <= most ? fs.readFileSync(path, 'utf8') : null;
    } catch {
        return null;
    }
}

const line = (path) => text(path)?.split('\n')[0].trim() ?? null;
const from = (path, base) => (isAbsolute(path) ? path : join(base, path));

function fromGit(cwd) {
    let dir = join(cwd, '.git');
    const pointer = /^gitdir: (.+)$/.exec(line(dir) ?? '');
    if (pointer !== null) {
        dir = from(pointer[1], cwd); // a worktree or a submodule
    }
    const head = line(`${dir}/HEAD`);
    if (head === null || SHA.test(head)) {
        return head;
    }
    const ref = /^ref: (refs\/[A-Za-z0-9._/@+-]{1,250})$/.exec(head)?.[1];
    if (ref === undefined || ref.includes('..')) {
        return null;
    }
    const shared = line(`${dir}/commondir`);
    const common = shared ? from(shared, dir) : dir;
    for (const at of [dir, common]) {
        const loose = line(`${at}/${ref}`);
        if (loose !== null && SHA.test(loose)) {
            return loose;
        }
    }
    const packed = text(`${common}/packed-refs`, PACKED_BYTES) ?? '';
    for (const row of packed.split('\n')) {
        if (row.slice(41).trimEnd() === ref && SHA.test(row.slice(0, 40))) {
            return row.slice(0, 40);
        }
    }

    return null;
}

const readCommit = (env, cwd) => (SHA.test(env.RUNRESQ_RELEASE_COMMIT ?? '') ? env.RUNRESQ_RELEASE_COMMIT : fromGit(cwd));

module.exports = { fromGit, readCommit, SHA };
