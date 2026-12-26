'use strict';

// What an app may call. Loading this starts nothing: the sensor is started by `register`, and without it `report` does nothing.
function report(error) {
    try {
        globalThis[Symbol.for('runresq.report')]?.(error);
    } catch {
        // Never the app's.
    }
}

module.exports = { report };
