'use strict';

// `node --import @runresq/sensor/register app.js` (or `--require`): loaded before the app. Whatever happens here, the app runs as without it. Written so an older Node.js can read it and get as far as
// saying why the sensor did not start.
var state = { started: false };
module.exports = state;

try {
    var threads = require('worker_threads');
    var shared = threads.getEnvironmentData;
    // A worker thread has no script name when this runs: it goes by what its process was found to be. A thread of our own starts no sensor in itself.
    var off = threads.isMainThread
        ? require('./src/tool-process').isToolProcess(process.argv[1])
        : Boolean(threads.workerData && threads.workerData.runresq) || Boolean(shared && shared('runresq:tool'));
    if (off && threads.isMainThread && threads.setEnvironmentData) {
        threads.setEnvironmentData('runresq:tool', true);
    }
    // Switched off before the app starts: nothing at all is installed. Switched off by the app itself later, nothing is recorded or sent.
    if (!off && !/^(false|\(false\)|0|off|no)$/i.test(process.env.RUNRESQ_SENSOR_ENABLED || '')) {
        var version = process.versions.node.split('.').map(Number);
        if (version[0] > 20 || (version[0] === 20 && version[1] >= 6)) {
            var own = require('./src/own');
            own.watch();
            own.start();
            state.started = true;
        } else {
            require('fs').writeSync(2, 'RunRESQ sensor: not started. It needs Node.js 20.6 or newer.\n');
        }
    }
} catch (ignored) {
    // A fault of ours is never the app's.
}
