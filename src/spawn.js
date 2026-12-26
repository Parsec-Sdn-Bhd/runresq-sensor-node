'use strict';

// The sending thread, started the same way by a running app (`own.js`) and by `verify`, so that what the check sees is what a crash would do.
const { join } = require('node:path');

/** `Thread` is the caller's own `Worker`: `own.js` took its before the app could replace it. Nothing the app was started with is loaded into the thread, this sensor's own `register` included. */
module.exports = (Thread, env, workerData) => new Thread(join(__dirname, 'sender.js'), { execArgv: [], env: { ...env, NODE_OPTIONS: '', NODE_TLS_REJECT_UNAUTHORIZED: '1' }, workerData });
