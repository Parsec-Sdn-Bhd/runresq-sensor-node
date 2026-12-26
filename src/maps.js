'use strict';

// Where a line of built code came from, by the app's own source map: the original file and line, never the map or anything in it. Read on the client's server, only from inside the app's folder, within
// limits, and only where there is memory to spare. The reading is done by a process of its own (this file, run), which gives the memory back by ending and which the system stops first if it runs out.
// Whatever is missing, too big, changed or odd leaves the frame as it was built.
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { fileURLToPath } = require('node:url');
const { SourceMap } = require('node:module');
const { Worker } = require('node:worker_threads');

const MB = 1024 * 1024;
// Of a map, and of a script, which may hold its map inline.
const MAX_BYTES = 4 * MB;
// For one process: the time spent, and the bytes read in all, since what was let go is not freed at once (twenty 4 MB maps one after another raised a process by 400 MB).
const BUDGET_MS = 1000;
const BUDGET_BYTES = 8 * MB;
// Measured: reading a map took 25 MB and up to 32 MB more for each MB of it, and the process that reads takes about 40 MB by itself. Both are asked for three times over.
const PROCESS_BYTES = 40 * MB;
const peak = (bytes) => 24 * MB + 32 * bytes;
const SPARE = 3;
const CHILD_MS = 5000;
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;

function text(path) {
    try {
        return fs.readFileSync(path, 'utf8');
    } catch {
        return '';
    }
}

/** What is left under each memory limit this process stands under (cgroup v2, then v1), from its own group to the top. File pages the system can drop are not counted as used. */
function underLimits(root) {
    const lines = text(`${root}/proc/self/cgroup`).split('\n');
    const found = [];
    for (const [match, base, limit, used, spare] of [
        [/^0::(.*)$/, `${root}/sys/fs/cgroup`, 'memory.max', 'memory.current', 'inactive_file'],
        [/^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(.*)$/, `${root}/sys/fs/cgroup/memory`, 'memory.limit_in_bytes', 'memory.usage_in_bytes', 'total_inactive_file'],
    ]) {
        const own = lines.map((line) => match.exec(line)).find(Boolean);
        for (let dir = own ? join(base, own[1]) : ''; dir.startsWith(base); dir = dirname(dir)) {
            const most = Number.parseInt(text(`${dir}/${limit}`), 10);
            const now = Number.parseInt(text(`${dir}/${used}`), 10);
            if (Number.isFinite(most) && Number.isFinite(now)) {
                found.push(most - now + Number(new RegExp(`^${spare} (\\d+)`, 'm').exec(text(`${dir}/memory.stat`))?.[1] ?? 0));
            }
        }
    }

    return found;
}

/**
 * The bytes really free to this process: on Linux the least of what every limit leaves and what the system has (`process.availableMemory` is not there on Node 20.6). macOS counts as free only memory no
 * one has touched, a small part of what it would give, so a quarter of all of it is taken there: it is where apps are written, not served.
 */
function available(root = '', platform = process.platform) {
    if (platform === 'linux') {
        const system = /^MemAvailable:\s+(\d+) kB/m.exec(text(`${root}/proc/meminfo`));
        const found = [...underLimits(root), ...(system ? [system[1] * 1024] : [])];

        return found.length === 0 ? 0 : Math.min(...found);
    }

    return platform === 'darwin' ? os.totalmem() / 4 : (process.availableMemory?.() ?? os.freemem());
}

/** `path` as a path inside `root`, or null. */
function inside(root, path) {
    const found = relative(root, path);

    return found === '' || found === '..' || found.startsWith(`..${sep}`) || isAbsolute(found) ? null : found.split(sep).join('/');
}

/** The text of a file that is inside the app once every link is followed, no bigger than the limit, within what is left to read and what memory allows, and when it was written; else null. */
function read(root, path, left) {
    const real = fs.realpathSync(path);
    if (inside(root, real) === null) {
        return null;
    }
    const found = fs.statSync(real);
    if (!found.isFile() || found.size > Math.min(MAX_BYTES, left.bytes) || left.memory() < SPARE * peak(found.size)) {
        return null;
    }
    left.bytes -= found.size;

    return { text: fs.readFileSync(real, 'utf8'), written: found.mtimeMs };
}

/** The map a script names on its last comment line, inline or beside it, or the `.map` beside it: its text and the folder its sources are told from. */
function mapOf(root, script, { text: code, written }, left) {
    const at = code.lastIndexOf('//# sourceMappingURL=');
    const named = at < 0 ? null : /^(\S+)\s*$/.exec(code.slice(at + 21))?.[1];
    if (named?.startsWith('data:')) {
        const data = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.*)$/.exec(named);

        return data === null ? null : { json: Buffer.from(data[1], 'base64').toString('utf8'), from: dirname(script), written };
    }
    if (named !== undefined && named !== null && /^[a-z][a-z0-9+.-]+:|^\/\//i.test(named)) {
        return null; // an address: nothing is fetched
    }
    const path = named ? resolve(dirname(script), decodeURIComponent(named)) : `${script}.map`;
    const beside = read(root, path, left);

    return beside === null ? null : { json: beside.text, from: dirname(path), written: beside.written };
}

/** The map with its `sourceRoot` put before each source, as the format says: Node's `SourceMap` leaves it out. */
function rooted(map) {
    if (Array.isArray(map.sections)) {
        map.sections.forEach((section) => rooted(section.map));
    } else if (map.sourceRoot) {
        const before = String(map.sourceRoot).replace(/\/$/, '');
        map.sources = map.sources.map((source) => `${before}/${source}`);
        delete map.sourceRoot;
    }

    return map;
}

/**
 * A source as a map names it, as a path inside the app, or null. `webpack://<name>/./<path>` is webpack's way to say a path from the app's folder; any other webpack address can hold the build machine's
 * own folders, and is not told. A whole path is told only where it starts with the app's folder here.
 */
function original(root, from, source) {
    let path;
    if (source.startsWith('webpack:')) {
        const rest = /^webpack:\/\/[^/]*\/\.\/(.*)$/.exec(source)?.[1];
        if (rest === undefined || /^\/|^[a-z]:|\\/i.test(rest)) {
            return null;
        }
        path = resolve(root, rest);
    } else if (source.startsWith('file://')) {
        path = fileURLToPath(source);
    } else if (source.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(source)) {
        return null;
    } else {
        path = resolve(from, source);
        // Turbopack writes a name percent-encoded: `%5Bid%5D` for `[id]`. A file really named so stays as it is. What comes out is held to the app's folder like any other.
        if (source.includes('%') && !fs.existsSync(path)) {
            path = resolve(from, source.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
                try {
                    return decodeURIComponent(encoded);
                } catch {
                    return encoded;
                }
            }));
        }
    }
    const found = inside(root, path);

    // A `:` left in it is an address or a drive that was joined to a folder.
    return found !== null && SOURCE.test(found) && !/[?!:\0]/.test(found) ? found : null;
}

/**
 * `(file, line, at, crashed)` of a built frame to `{ file, line }` of its source, or null. One map is held at a time; past the time, the bytes or the memory, what is left stays as built.
 */
function mapper(cwd, memory = available) {
    const left = { bytes: BUDGET_BYTES, memory };
    const told = new Map(); // a place asked again (the same crash, over and over) reads nothing again
    let spent = 0;
    let held = null; // the script last read, and its map or null

    function load(root, file) {
        const script = fs.realpathSync(resolve(root, file));
        const code = read(root, script, left);
        const found = code === null ? null : mapOf(root, script, code, left);

        return found === null ? null : { map: new SourceMap(rooted(JSON.parse(found.json))), from: found.from, written: found.written };
    }

    function find(root, file, line, column) {
        const place = `${file}:${line}:${column}`;
        if (!told.has(place)) {
            if (held?.file !== file) {
                if (spent > BUDGET_MS) {
                    return null;
                }
                held = null; // the one before is let go first
                held = { file, loaded: load(root, file) };
            }
            const entry = held.loaded?.map.findEntry(line - 1, column - 1);
            const source = typeof entry?.originalSource !== 'string' || entry.generatedLine !== line - 1 ? null : original(root, held.loaded.from, entry.originalSource);
            const from = source === null ? null : entry.originalLine + 1;
            // The hub refuses a whole event for one field out of its bounds.
            told.set(place, source === null || source.length > 1024 || !Number.isSafeInteger(from) || from < 1 ? null : { file: source, line: from, written: held.loaded.written });
        }

        return told.get(place);
    }

    return (file, line, at, crashed) => {
        const from = performance.now();
        try {
            const [column, size, time] = at;
            const root = fs.realpathSync(cwd);
            const now = fs.statSync(resolve(root, file));
            if (now.size !== size || now.mtimeMs !== time) {
                return null;
            }
            const found = find(root, file, line, column);

            // A map written after the crash may belong to another build.
            return found !== null && found.written <= crashed ? { file: found.file, line: found.line } : null;
        } catch {
            return null;
        } finally {
            spent += performance.now() - from;
        }
    };
}

/**
 * The answers for `asks` (each the arguments of `mapper`'s function), from a process that reads and ends; none where there is not the memory to start one, or it does not answer. `killed` is told where the
 * process was stopped from outside. Only a `node` is run again: an app packed into one program would start itself.
 */
function readApart(cwd, asks, memory = available, killed = () => {}) {
    return new Promise((done) => {
        try {
            const free = memory();
            if (asks.length === 0 || !/^node(js)?(\.exe)?$/i.test(basename(process.execPath)) || free < SPARE * (PROCESS_BYTES + peak(0))) {
                done([]);

                return;
            }
            // None of the app's settings or secrets, and nothing loaded into it.
            const env = { NODE_OPTIONS: '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
            // Its heap is kept to half of what is free, so that it stops of itself before the system has to choose whom to stop.
            const heap = `--max-old-space-size=${Math.min(256, Math.max(32, Math.floor(free / 2 / MB)))}`;
            const child = spawn(process.execPath, [heap, __filename], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
            stoppedFirst(child.pid);
            let out = '';
            let ours = false;
            const late = setTimeout(() => {
                ours = true;
                child.kill('SIGKILL');
            }, CHILD_MS);
            child.on('error', () => {
                clearTimeout(late);
                done([]);
            });
            child.stdin.on('error', () => {});
            child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
            child.on('close', (code, signal) => {
                clearTimeout(late);
                try {
                    if (signal === 'SIGKILL' && !ours) {
                        killed();
                    }
                    done(JSON.parse(out));
                } catch {
                    done([]); // it was stopped before it answered
                }
            });
            child.stdin.end(JSON.stringify({ cwd, asks }));
        } catch {
            done([]);
        }
    });
}

/** Makes `pid` the first the system stops if memory runs out. Said by the sender as soon as the reader exists: memory can run out while it is still starting. */
function stoppedFirst(pid) {
    try {
        fs.writeFileSync(`/proc/${pid}/oom_score_adj`, '1000');
    } catch {
        // Not Linux, or it has ended already.
    }
}

/** Ends this process after `ms`, from a thread of its own: a read that blocks or a loop that never ends stops the main thread's timers, and the app that would have stopped it may be gone. */
function endAfter(ms) {
    new Worker(`setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${Number(ms)})`, { eval: true }).unref();
}

/** The process that reads. */
function answer() {
    endAfter(CHILD_MS + 1000);
    const { cwd, asks } = JSON.parse(fs.readFileSync(0, 'utf8'));
    const map = mapper(cwd);
    process.stdout.write(JSON.stringify(asks.map((ask) => map(...ask))));
}

module.exports = { mapper, original, available, readApart, endAfter };
if (require.main === module) {
    answer();
}
