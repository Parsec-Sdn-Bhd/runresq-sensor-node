'use strict';

// Whether this process is a server, which is expected to run all the time: only such a one checks in. A script, a cron job or a queue worker ends or pauses by design, and must not be called dead for it.
// A cluster's worker holds no listening socket of its own (its primary does). The primary of a cluster leaves the check-in to its workers: it would go on checking in while they all hang.
const cluster = require('node:cluster');

// Taken at load: an app can replace what stands on `process` later.
const resources = process.getActiveResourcesInfo.bind(process);
const worker = cluster.isWorker;

const { workers } = cluster;

module.exports = () => worker || (Object.keys(workers ?? {}).length === 0 && (resources().includes('TCPServerWrap') || resources().includes('PipeServerWrap')));
