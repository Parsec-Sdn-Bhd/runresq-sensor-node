#!/usr/bin/env node
'use strict';

// `npx @runresq/sensor verify`. Written so an older Node.js gets as far as saying why it cannot run.
var version = process.versions.node.split('.').map(Number);

if (process.argv[2] !== 'verify') {
    process.stderr.write('Usage: runresq-sensor verify\n');
    process.exitCode = 1;
} else if (version[0] < 20 || (version[0] === 20 && version[1] < 6)) {
    process.stderr.write('✗ RunRESQ sensor needs Node.js 20.6 or newer.\n');
    process.exitCode = 1;
} else {
    require('../src/verify')
        .verify({ env: process.env, cwd: process.cwd(), uid: process.getuid && process.getuid(), say: function (line) { process.stdout.write(line + '\n'); } })
        // Null: everything works but whether the app is started with the sensor could not be seen.
        .then(function (ok) { process.exitCode = ok === null ? 2 : ok ? 0 : 1; })
        .catch(function () {
            // Never the error: it could hold an address or the key.
            process.stderr.write('✗ The check could not finish.\n');
            process.exitCode = 1;
        });
}
