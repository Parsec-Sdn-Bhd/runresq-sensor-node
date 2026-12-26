'use strict';

// `NODE_OPTIONS` reaches every Node process an app's start command goes through. The sensor stays off in the tools themselves: npm, Yarn, pnpm, Corepack, tsx, nodemon and PM2's command and daemon.
// The app they start is another process, and PM2's `ProcessContainer` is the app. Off too in our own `verify`.
var realpathSync = require('fs').realpathSync;

var TOOL = /[\\/](?:node_modules|nodejs)[\\/](?:(?:npm|yarn|pnpm|corepack|tsx|nodemon)[\\/]|pm2[\\/](?:bin[\\/]|lib[\\/]Daemon\.js))|[\\/](?:corepack[\\/]v1|\.yarn[\\/]releases|yarn-v[\d.]+[\\/]bin)[\\/]|[\\/]bin[\\/]runresq-sensor\.js$/;

/** `script` is the file Node was started with. None (`node -e`, the prompt) is not an app. */
function isToolProcess(script) {
    if (!script) {
        return true;
    }
    try {
        return TOOL.test(realpathSync(script));
    } catch (ignored) {
        return TOOL.test(script);
    }
}

module.exports = { isToolProcess: isToolProcess };
