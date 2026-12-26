'use strict';

// The last send, in a process of its own that a dying app, or one starting with a crash still waiting, holds still for (`own.js`): whatever happens here, the app's exit and output are its own. The turn
// is not asked for: the app's own sending thread may hold it, and ends with the app. A file is taken by renaming it, so nothing leaves twice.
const [cwd, uid] = process.argv.slice(2);

require('./sender').drain({ env: process.env, cwd, uid: uid === '' ? undefined : Number(uid), taken: true }).catch(() => {});
