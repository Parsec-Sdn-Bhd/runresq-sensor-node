'use strict';

// What the sensor hears of its process: one plain listener for its end and one that watches errors no one has caught, however many pieces of work there are. `process`'s own limit of listeners is raised by
// the one that each of the two events gains, so the app is warned where it would be without us. No other object's listeners or limit is touched. The list of work is walked by index: the app can replace
// the methods of a list.
const works = [];
let exiting = false;
let raised = false;

function makeRoom() {
    const limit = process.getMaxListeners();
    // 0 and Infinity mean no limit.
    if (!raised && limit > 0 && Number.isFinite(limit)) {
        process.setMaxListeners(limit + 1);
    }
    raised = true;
}

function end(code) {
    for (let i = 0; i < works.length; i++) {
        try {
            works[i](code);
        } catch {
            // The next is still done.
        }
    }
}

/** `work(code)` runs as the process ends by itself or by `process.exit`. */
function atExit(work) {
    works[works.length] = work;
    if (!exiting) {
        exiting = true;
        makeRoom();
        process.on('exit', end);
    }
}

/** `listener` hears every error no one has caught. */
function onUncaught(listener) {
    makeRoom();
    process.on('uncaughtExceptionMonitor', listener);
}

module.exports = { atExit, onUncaught };
