'use strict';

// `verify`, by the steps and in the words of the PHP sensor's: the connection, a test event and the client's privacy rules, then what would stop errors arriving. It runs before the app has ever been
// started, makes no folder (made by the wrong user it would shut the app out), and prints neither the key nor the address.
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { dirname, isAbsolute, join } = require('node:path');
const { Worker } = require('node:worker_threads');
const startSender = require('./spawn');
const { send, hub } = require('./sender');
const { appPath, baseFolder, isOwn, isOff } = require('./spool');
const { unreadable, whole } = require('./scrub');
const { readCommit } = require('./commit');
const { version: VERSION } = require('../package.json');

const SETTINGS = ['RUNRESQ_ENDPOINT', 'RUNRESQ_API_KEY'];
const NOT_THE_HUB = 'The answer is not from RunRESQ: check RUNRESQ_ENDPOINT, and whether a proxy or a sign-in page is in the way.';
// Plug'n'Play resolves a preloaded ES module too early: only `--require` works there.
const START = process.versions.pnp ? 'yarn node --require @runresq/sensor/register' : 'node --import @runresq/sensor/register';
const REGISTER = /@runresq[\\/]sensor[\\/]register|sensor-node[\\/]register/;
const STARTS = ['Dockerfile', 'Procfile', 'ecosystem.config.js', 'ecosystem.config.cjs', 'ecosystem.config.json', 'docker-compose.yml', 'compose.yaml'];

function read(path) {
    try {
        const found = fs.statSync(path);

        return found.isFile() && found.size <= 1024 * 1024 ? fs.readFileSync(path, 'utf8') : null;
    } catch {
        return null;
    }
}

/** The sensor's `register.js` as this app has it installed, or null. */
function installedRegister(cwd) {
    for (let at = cwd; ; at = dirname(at)) {
        const found = join(at, 'node_modules', '@runresq', 'sensor', 'register.js');
        if (fs.existsSync(found)) {
            return found;
        }
        if (dirname(at) === at) {
            return null;
        }
    }
}

/** The installed version of a package as the app would load it, or ''. */
function installed(cwd, name) {
    for (let at = cwd; ; at = dirname(at)) {
        try {
            return String(JSON.parse(read(join(at, 'node_modules', name, 'package.json'))).version);
        } catch {
            if (dirname(at) === at) {
                return '';
            }
        }
    }
}

/** Which of the app's frameworks have errors the sensor hears (`errors.js`), by what `package.json` asks for. */
function frameworks(cwd) {
    let asked = {};
    try {
        asked = { ...JSON.parse(read(join(cwd, 'package.json'))).dependencies };
    } catch {
        // No such file.
    }
    const named = (names) => Object.entries(names).filter(([name]) => Object.hasOwn(asked, name)).map(([, label]) => label);
    const unheard = named({ koa: 'Koa', '@hapi/hapi': 'Hapi' });
    const report = 'Report others with report(error) from @runresq/sensor.';
    const lines = [];
    // A ✓ only for a version the sensor is tested with on the real package: what another does inside is not known.
    const heard = [];
    const unknown = [];
    for (const [name, [label, ...tested]] of Object.entries({ '@nestjs/core': ['NestJS', 10, 11, 12], express: ['Express', 4, 5], fastify: ['Fastify', 4, 5] })) {
        if (!Object.hasOwn(asked, name)) {
            continue;
        }
        const version = installed(cwd, name);
        const major = Number.parseInt(version, 10);
        // Fastify 4 is heard from 4.10 on.
        const old = name === 'fastify' && major === 4 && !(Number(version.split('.')[1]) >= 10);
        if (tested.includes(major) && !old) {
            heard.push(`${label} ${major}`);
        } else {
            unknown.push(Number.isNaN(major)
                ? `! ${label}: version not found, so not checked. An error it answers itself may not be reported. One that crashes the app is.`
                : `! ${label} ${old ? version.split('.').slice(0, 2).join('.') : major} is not a version the sensor is tested with, so an error it answers may not be reported. One that crashes the app is.`);
        }
    }
    if (heard.length > 0) {
        lines.push(`✓ ${heard.join(' and ')} ${heard.length > 1 ? 'are' : 'is'} in package.json: errors ${heard.length > 1 ? 'they answer' : 'it answers'} with status 500 or above are reported.`);
    }
    lines.push(...unknown);
    const uses = Object.hasOwn(asked, 'next');
    if (uses) {
        const major = Number.parseInt(installed(cwd, 'next'), 10);
        lines.push(major === 15 || major === 16
            ? `✓ Next.js ${major} is in package.json: errors on your own server (next start) are reported.`
            : Number.isNaN(major)
                ? '! Next.js: version not found, so not checked. Errors on your own server are reported with 15 and 16.'
                : `! Next.js ${major}: server errors it answers itself are reported for Next.js 15 and 16 only.`);
    }
    if (unheard.length > 0) {
        lines.push(`! ${unheard.join(' and ')}: an error it catches and answers itself is not heard, only one that crashes the app. ${report}`);
    } else if (heard.length === 0 && unknown.length === 0 && !uses) {
        lines.push(`! No Express, Fastify or NestJS in package.json: only errors that crash the app are heard. ${report}`);
    }

    return lines;
}

/** Where the app uses BullMQ: which process reads a queue, and the queues the running app noted as not read (`queues.js`). */
function bullmq(env, cwd, uid) {
    let asked = {};
    try {
        asked = { ...JSON.parse(read(join(cwd, 'package.json'))).dependencies };
    } catch {
        // No such file.
    }
    if (!['bullmq', '@nestjs/bullmq'].some((name) => Object.hasOwn(asked, name))) {
        return [];
    }
    const lines = ['! BullMQ: a queue is reported only by a process that creates a Queue object for it, usually the one that adds jobs. A process that only runs a Worker reports none.'];
    try {
        const app = appPath({ env, cwd, uid });
        if (isOwn(fs.lstatSync(app), uid)) {
            const names = JSON.parse(read(`${app}/queues-left.json`)).map((name) => whole(String(name), 90).replace(/[\x00-\x1f\x7f-\x9f]/g, '?'));
            if (names.length > 0) {
                lines.push(`! BullMQ: not reported (at most 20 queues, one of each name): ${names.join(', ')}`);
            }
        }
    } catch {
        // The app has not noted any.
    }

    return lines;
}

/** The app's folder as the person went in: with `current` linked to the newest release, the real path would be gone when that release is cleaned up. */
function enteredAs(cwd, entered) {
    try {
        return isAbsolute(entered ?? '') && fs.realpathSync(entered) === fs.realpathSync(cwd) ? entered : cwd;
    } catch {
        return cwd;
    }
}

/** The `RUNRESQ_` lines of the app's `.env`; no other line is kept. */
function dotEnv(cwd) {
    const found = {};
    for (const line of (read(join(cwd, '.env')) ?? '').split('\n')) {
        const [, name, value] = /^\s*(?:export\s+)?(RUNRESQ_[A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
        if (name !== undefined) {
            const quoted = /^(["'])(.*?)\1/.exec(value);
            found[name] = quoted ? quoted[2] : value.replace(/\s+#.*$/, '');
        }
    }

    return found;
}

/** The folder of built code that has no source map at all, or null. The first built file found speaks for the rest. */
function unmapped(cwd) {
    for (const folder of ['dist', 'build']) {
        const queue = [join(cwd, folder)];
        for (let looked = 0; queue.length > 0 && looked < 200; looked++) {
            const dir = queue.shift();
            let entries = [];
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            const built = entries.find((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name));
            if (built !== undefined) {
                const path = join(dir, built.name);

                return fs.existsSync(`${path}.map`) || /\/\/# sourceMappingURL=/.test(read(path) ?? '') ? null : folder;
            }
            queue.push(...entries.filter((entry) => entry.isDirectory() && entry.name !== 'node_modules').map((entry) => join(dir, entry.name)));
        }
    }

    return null;
}

/** A file without its comments: what is commented out starts nothing. */
function uncommented(file, text) {
    if (file.endsWith('js')) {
        return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
    }

    return text.replace(/(^|\s)#.*$/gm, '');
}

/**
 * Whether the thread that sends can run here at all: it is started as a crash starts it, with nothing to send, and ends at once. One that does not answer is ended, so that the check ends too.
 * `denied` where Node does not allow threads.
 */
function canSend(env) {
    return new Promise((done) => {
        let worker = null;
        const timer = setTimeout(() => {
            worker?.unref();
            worker?.terminate();
            done(false);
        }, 10000);
        const end = (ran) => {
            clearTimeout(timer);
            done(ran);
        };
        try {
            worker = startSender(Worker, env, {});
            worker.on('error', () => end(false));
            worker.on('exit', (code) => end(code === 0));
        } catch (error) {
            end(error?.code === 'ERR_ACCESS_DENIED' ? 'denied' : false);
        }
    });
}

const NOT_LOADED = '! No start command in this folder loads the sensor';
const RAN_LATELY_MS = 24 * 3600 * 1000;

/** The script and time a run of this app with the sensor last noted here (`own.js`), within a day; else null. */
function lastRun(env, cwd, uid) {
    try {
        const sha = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
        const found = JSON.parse(read(join(appPath({ env, cwd, uid }), `ran-${sha(fs.realpathSync(cwd))}.json`)));

        return Date.now() - found.at < RAN_LATELY_MS ? { at: new Date(found.at).toISOString().slice(0, 16).replace('T', ' '), script: whole(String(found.script), 100).replace(/[\x00-\x1f\x7f-\x9f]/g, '?') } : null;
    } catch {
        return null;
    }
}

/** Whether this folder says how the app is started. */
function startCommand(cwd) {
    try {
        if (Object.keys(JSON.parse(read(join(cwd, 'package.json'))).scripts).some((name) => name.startsWith('start'))) {
            return true;
        }
    } catch {
        // No such file, or no scripts.
    }

    return STARTS.some((name) => uncommented(name, read(join(cwd, name)) ?? '').trim() !== '');
}

/** What can be said of the sensor being loaded at the start. A ✓ only for what was seen to load it; a file or a script that may or may not be what starts the app is named, no more. */
function loading(env, cwd) {
    if (REGISTER.test(env.NODE_OPTIONS ?? '')) {
        return '✓ NODE_OPTIONS loads the sensor into Node.js programs started from here.';
    }
    let scripts = [];
    try {
        scripts = Object.entries(JSON.parse(read(join(cwd, 'package.json'))).scripts)
            .filter(([name, command]) => name.startsWith('start') && REGISTER.test(uncommented('script', String(command))))
            .map(([name]) => name);
    } catch {
        // No such file, or no scripts.
    }
    if (scripts.includes('start')) {
        return '✓ The start script in package.json loads the sensor.';
    }
    const file = STARTS.find((name) => REGISTER.test(uncommented(name, read(join(cwd, name)) ?? '')));
    if (file !== undefined) {
        return `! The sensor is named in ${file}; check that this is the command that starts your app in production.`;
    }
    if (scripts.length > 0) {
        return `! The sensor is loaded in the "${whole(scripts[0], 50).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')}" script of package.json only; check the command that starts your app in production.`;
    }

    return `${NOT_LOADED}, and without it no error is reported. Start the app from its own folder with ${START}, or check the start command where you keep it.`;
}

function reason(step, status) {
    return (
        {
            0: `RunRESQ could not be reached for the ${step} (check RUNRESQ_ENDPOINT and the network).`,
            401: `RunRESQ did not accept the API key for the ${step} (check RUNRESQ_API_KEY).`,
            403: `RunRESQ did not accept the API key for the ${step} (check RUNRESQ_API_KEY).`,
            404: 'RunRESQ has no such address: check that RUNRESQ_ENDPOINT is your own address.',
            422: `RunRESQ refused the ${step}; update the sensor.`,
            426: 'RunRESQ no longer takes this sensor version; update the sensor.',
            429: `RunRESQ is limiting the ${step}; try again shortly.`,
        }[status] ?? (status >= 200 && status < 300 ? NOT_THE_HUB : `The ${step} got an unexpected status (${status}).`)
    );
}

/** True when the connection stands and errors can be kept. */
async function verify({ env: own, cwd, uid, say }) {
    const file = dotEnv(cwd);
    const env = { ...file, ...own };
    const fail = (line) => (say(`✗ ${line}`), false);
    if (isOff(env.RUNRESQ_SENSOR_ENABLED) || SETTINGS.some((name) => !env[name])) {
        return fail("RUNRESQ_ENDPOINT and RUNRESQ_API_KEY must both be set, in the environment or the app's .env file, and the sensor must not be switched off.");
    }
    // A key is one word of plain signs. One pasted over two lines could not even be put in a request.
    if (/[^\x21-\x7e]|["']/.test(env.RUNRESQ_API_KEY)) {
        return fail('RUNRESQ_API_KEY looks cut, or has a line break or a space in it: copy the whole key again, on one line.');
    }
    const target = hub(env);
    if (target === null) {
        return fail('RUNRESQ_ENDPOINT must be an https address.');
    }
    say('✓ Settings found.');
    if (SETTINGS.some((name) => !own[name])) {
        say('! These settings are only in .env. The app must load that file itself (dotenv, or node --env-file=.env).');
    }

    let ok = true;
    let at = baseFolder({ env, cwd, uid });
    let there = null;
    for (;;) {
        try {
            there = fs.lstatSync(at);
            break;
        } catch {
            if (dirname(at) === at) {
                break;
            }
            at = dirname(at);
        }
    }
    try {
        if (at === baseFolder({ env, cwd, uid }) && !isOwn(there, uid)) {
            throw new Error('not ours');
        }
        fs.accessSync(at, fs.constants.W_OK | fs.constants.X_OK);
        say('✓ This user can use the folder for waiting errors.');
    } catch {
        ok = fail('Errors are not kept. The folder in RUNRESQ_SPOOL_DIR must belong to this user and be closed to others (chmod 700).');
    }

    // Under Yarn's Plug'n'Play a package kept in its zip file runs, and keeps errors, and can send none of them.
    const sends = await canSend(own);
    if (sends === 'denied') {
        ok = fail('Errors are kept on this server but cannot be sent: Node.js does not let this app start worker threads. Add --allow-worker next to --permission, then run this check again.');
    } else if (!sends) {
        ok = fail("Errors are kept on this server but cannot be sent: the sensor's sending thread did not start. With Yarn Plug'n'Play, run yarn unplug @runresq/sensor, then run this check again.");
    }

    bullmq(env, cwd, uid).forEach(say);

    const environment = whole(String(env.RUNRESQ_ENVIRONMENT || env.NODE_ENV || '').trim(), 40) || 'production';
    const commit = readCommit(env, cwd);

    let answer = await send(target, 'POST', 'handshake', { sensor_version: VERSION });
    if (answer.status !== 200 || typeof answer.data?.sensorInstallationId !== 'string') {
        return fail(reason('connection check', answer.status));
    }
    say('✓ RunRESQ accepted the connection.');

    answer = await send(target, 'POST', 'events', {
        sensor_version: VERSION,
        events: [{
            is_test: true,
            exception_class: 'RunResqVerifyTestEvent',
            environment_name: environment,
            release_version: whole(String(env.RUNRESQ_RELEASE || ''), 120) || 'unknown',
            ...(commit === null ? {} : { release_commit: commit }),
            occurred_at: new Date().toISOString(),
            sensor_event_id: randomUUID(),
            message: 'RunRESQ sensor verification test event',
        }],
    });
    if (answer.status < 200 || answer.status >= 300 || typeof answer.data?.accepted !== 'number') {
        return fail(reason('test event', answer.status));
    }
    if (answer.data.accepted !== 1) {
        return fail('RunRESQ rejected the test event.');
    }
    say('✓ RunRESQ accepted the test event.');

    answer = await send(target, 'GET', 'config');
    if (answer.status !== 200 || !Array.isArray(answer.data?.pii_rules)) {
        return fail(`The privacy rules could not be fetched (status ${answer.status}). No error is sent until they have been fetched once.`);
    }
    say('✓ The privacy rules can be fetched.');
    for (const pattern of unreadable(answer.data.pii_rules)) {
        say(`! A privacy rule cannot be read by the Node.js sensor, so every text is hidden: ${whole(pattern, 100).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')}`);
    }

    let started = loading(own, cwd);
    const run = lastRun(env, cwd, uid);
    // What the app left behind says more than any file does: it did run with the sensor.
    if (run !== null && !started.startsWith('✓')) {
        started = `✓ ${run.script} ran with the sensor in this folder, last seen ${run.at} UTC.`;
    }
    say(started);
    if (process.versions.pnp) {
        say("! Yarn Plug'n'Play: start the app with yarn node --require @runresq/sensor/register server.js (server.js stands for your own file). The --import form does not work there.");
    }
    frameworks(cwd).forEach(say);
    // The short form is looked up from the folder Node was started in: from another one, the app does not start at all.
    const register = installedRegister(enteredAs(cwd, env.PWD));
    if (register !== null) {
        say(`  Works whatever folder the app is started from: node --require "${register}" server.js (server.js stands for your own file). If the app does not start with it, take it out again.`);
        if (/[\\/]releases[\\/]/.test(register)) {
            say('! That path is inside one release. Use the folder that always points to the newest release instead, often named current. Otherwise the app stops starting once this release is cleaned up.');
        }
    }
    const built = unmapped(cwd);
    if (built !== null) {
        say(`! The built code in ${built} has no source maps, so errors point at built lines. Build with source maps (TypeScript: "sourceMap": true).`);
    }
    if (uid === 0) {
        say("! This ran as root. Run it as the app's own user, which has its own folder for waiting errors.");
    }
    const reported = String(env.RUNRESQ_REPORT_ENVIRONMENTS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '');
    if (reported.length > 0 && !reported.includes(environment.toLowerCase())) {
        say(`! Errors are not reported from the environment ${environment}: it is not in RUNRESQ_REPORT_ENVIRONMENTS.`);
    }
    if (!env.RUNRESQ_SPOOL_DIR) {
        say("! Waiting errors are kept in the system's temporary folder, which a restart may empty. Set RUNRESQ_SPOOL_DIR to a folder that stays.");
    }
    if (commit === null) {
        say('! No commit is known for this app. Set RUNRESQ_RELEASE_COMMIT from your deploy.');
    }
    // Last, so that it is what is read: the connection works, and no error would use it.
    if (started.startsWith(NOT_LOADED)) {
        if (startCommand(cwd)) {
            return fail('The start command found here does not load the sensor, so an app started that way reports no error. If systemd or another tool starts the app with its own command, or sets NODE_OPTIONS, check there instead.');
        }
        if (ok) {
            say("! Not checked: this folder does not say how the app is started. Start it with the sensor (under systemd, in the unit's ExecStart or NODE_OPTIONS), then run this check again within a day, as the app's user and with its RUNRESQ_SPOOL_DIR.");

            return null;
        }
    }

    return ok;
}

module.exports = { verify };
