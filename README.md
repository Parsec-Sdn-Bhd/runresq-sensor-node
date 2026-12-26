# RunRESQ sensor for Node.js

Catches the errors of a Node.js app, cleans them of personal data **on your server**, keeps them on disk and sends them to RunRESQ, for your support team. For Express, Fastify, NestJS and Next.js 15 or 16 on your own server. It needs Node.js 20.6 or later and has no dependencies.

## Install

1. In the app's main folder:

   ```bash
   npm install @runresq/sensor
   ```

2. In the settings the app starts with (your support team gives you the address and the key):

   ```dotenv
   RUNRESQ_ENDPOINT=https://your-agency.runresq.example
   RUNRESQ_API_KEY=...
   RUNRESQ_ENVIRONMENT=production
   ```

3. Start the app with the sensor:

   ```bash
   node --import @runresq/sensor/register app.js
   ```

   Or, when a tool starts the app: `NODE_OPTIONS="--require @runresq/sensor/register" next start`.

4. Check it:

   ```bash
   npx @runresq/sensor verify
   ```

If the app does not start, remove what you added in step 3.

## Starting the app

`--import` and `--require` both work. **Yarn with Plug'n'Play** (tried with Yarn 4, without `nodeLinker: node-modules`): start the app with `yarn node --require @runresq/sensor/register app.js`; `--import` does not work there (`ERR_MODULE_NOT_FOUND`). The package asks Yarn to keep it as files (`preferUnplugged`); where it is kept in its zip file nothing can be sent, `verify` says so, and `yarn unplug @runresq/sensor` puts it right. `@runresq/sensor/register` is looked up from the folder Node was started in: started from another folder, the app does not start (`ERR_MODULE_NOT_FOUND`). Where systemd (`WorkingDirectory`), PM2 (`cwd`, `node_args`) or Docker (`WORKDIR`) may start it elsewhere, give the full path, `node --require /path/to/app/node_modules/@runresq/sensor/register.js app.js`; `verify` prints it for your app. PM2 in cluster mode needs it even with `cwd` set: the short form in `node_args` stops the app from starting there (tried with PM2 7 on Node 22; in fork mode both forms work). The sensor reads the app's `package.json`, `.git` and source maps from the folder it is started in, so starting there is still best. If the app does not start, take the added part out first. It starts in the app, not in npm, Yarn, pnpm, tsx, nodemon or PM2's own processes.

## Errors

An error the app does not catch, or a promise it leaves failed, is cleaned and written to disk as the app dies. Where the app catches it in its own handler, the stack is read after the handler (at exit, or a second later), so the app sees the stack it would without the sensor; a handler that ends the process by throwing leaves the error without its stack.

### Errors the framework answers

With Express 4 and 5, Fastify 4.10 and 5 and NestJS 10, 11 and 12, an error your framework or your own error handler ends with status 500 or above is one event: its class, message, stack, route pattern, method and status. Never the address, body, query, headers, cookies or user. Nothing is told for a status below 500, for an error you answer with 200, for a `500` you send without an error, or where the answer had already started when it failed. A thrown value that is not an `Error` is told without its contents.

## What is sent of an error's message

An error of Prisma, Mongoose, MongoDB, Sequelize, TypeORM, Knex, `pg`, `mysql2`, `better-sqlite3`, `mssql`, Zod, Joi or class-validator is not sent as its text: the sensor writes its own from the error code and the names of the table, column, constraint, field and rule. A missing table or schema is named; a column's name is left out where it could be a value (PostgreSQL's own sentences with the table in them keep it), as is a function's, and a key Prisma does not know. A Prisma validation error says the model, method, kind of mistake and, where the schema has it, the argument. A file Node could not open is told by the code, the call and the path; in a home or upload folder, or where the path has a space, only its extension. From every other message the sensor removes texts in quotes (constraints, modules and, in whole sentences of the database or of Node, tables and names in the code stay), the values Node writes into its own sentences (`Cannot convert x to a BigInt`), the query written in front of a database's answer, and, of a message longer than three lines, all but the first line; after that email addresses, identity and phone numbers and your privacy rules. **A value written without quotes in an ordinary error's text is sent as it is**: the sensor cannot tell it from the words around it, so do not put people's data in your own error texts.

### Many errors at once

Of one kind of error (the same class, throw line, route, method and status) at most 10 events are kept a minute, by the processes of one server together, and no more than 10 wait to be sent. Of the 100 errors that fit on disk, 20 are kept for errors that end the process, so caught errors never crowd out a crash. Above that they are repeats: counted in the sensor's folder, not sent, and not told to RunRESQ, so the number of times a ticket says an error happened is a low count in a storm. The PHP sensor differs: it keeps every error, up to 10,000 or 48 hours, the oldest going first. Errors that end the process are not limited this way. **In Koa, Hapi, plain `http` and anything else, an error you catch is not heard, only one that crashes the app.** Tell those yourself: `const { report } = require('@runresq/sensor'); report(error);`. A NestJS WebSocket gateway, GraphQL resolver or microservice handler is not an HTTP answer and is not heard either. Express is looked for from the script Node started and the folder it started in: a second copy installed elsewhere (in a sub-package's own `node_modules`) is not heard, so tell its errors with `report(error)` too.

## The check

Set `RUNRESQ_ENDPOINT` (https) and `RUNRESQ_API_KEY`, then run `npx @runresq/sensor verify` in the app's folder, as the app's user: it checks the connection, sends a test event, fetches your privacy rules and says what would stop errors arriving. It can run before the app has ever started. It exits 1 when a line starts with `✗`, and the last line says why. That includes a start command found in the folder that does not load the sensor. Where the folder does not say how the app is started (a systemd unit, say) it looks at what the app left behind: a run with the sensor in this folder in the last day is shown with its time, so for up to a day after the sensor is taken out of the start command the check still shows that earlier run. With neither, it exits 2: not known. A `!` line otherwise leaves it at 0, so 0 does not always mean that the app loads the sensor: the check gives `✓` for that only to the `start` script of `package.json` and to `NODE_OPTIONS`. A Dockerfile, a Procfile, a PM2 or Compose file, or another `start…` script that names the sensor is told with `!`, since the check cannot know that it is what starts the app; comments are not read.

## Packages

Once a day the running app also sends the names and versions of its installed packages (at most 1,000), read from `node_modules`; a version that is not a plain release is told as `dev`, and nothing else about a package is read or sent. `RUNRESQ_FACTS_PACKAGES=false` leaves the list out, `RUNRESQ_FACTS_ENABLED=false` sends nothing of this. Yarn's Plug'n'Play has no `node_modules`, so its packages are not listed. The commit is `RUNRESQ_RELEASE_COMMIT`, else what the app's own `.git` says.

## Sending

What waits on disk is sent by the running app, shortly after it starts and then each minute, from a worker thread that nothing waits for, one process of the app at a time. While RunRESQ cannot take the errors it waits longer each time, up to ten minutes. The certificate is always checked, whatever `NODE_TLS_REJECT_UNAUTHORIZED` says; a private authority goes in `NODE_EXTRA_CA_CERTS`. Nothing is sent before your privacy rules have been fetched from RunRESQ once; the errors stay on disk until then. A script that ends at once sends nothing: the next app that stays up does.

### An app that dies

An error that ends the process is sent before it ends: the process is held while a short-lived `node` of the sensor's sends it, two seconds at most, and then exits as it would have, with the same code and output. An app that goes on after an error is never held. Where RunRESQ does not answer in that time the error stays on disk and the next minute's crashes are not held. What is still waiting is sent as the app starts again, before any of its code runs, with the same limit. One process of the app sends at a time: of many that die together one is held, and the others end at once and leave their errors for the next start. A process that exits with code 0, that is killed by a signal, that is not run by a plain `node` (Electron, an app packed into one program) or that may not start processes (Node's `--permission` without `--allow-child-process`) sends it from the next start that can. PM2 listens for failed promises itself and keeps the app running: where only PM2 listens, the sensor hears them too, and they are sent within a minute.

## Settings in `.env`

An app that loads its `.env` itself (dotenv) sets them after the sensor has started; they are read whenever they are needed. An error from before the key was there is held in memory only, never in a folder another app could read: it is sent if the same run of the app gets its key, and is gone if the run ends without one. If `RUNRESQ_ENDPOINT` or `RUNRESQ_API_KEY` is still missing after a minute, the app says so in one line.

## Processes killed for memory

A process that is killed runs no code. Each running process keeps a mark. Linux counts out-of-memory kills for a whole memory group (a container or a service), not for one process, so a kill is reported only where that group held nothing but this app: its processes, those that started it, and their children, looked at every 10 seconds. In practice that is one app with several processes (a cluster, or PM2 with one app) in its own container or service. A deploy, `docker stop`, a reload or a reboot reports nothing. Not told: a group shared with anything else (a second app under the same PM2, a shell session, cron), a process killed in its first 10 seconds, a container or service whose only process is killed (its group starts again from zero), a JavaScript heap that runs out, and a kill by hand. A job started by hand in the container (`docker exec`) and killed for memory less than 10 seconds before the app is stopped may be told as the app's. In trials in a 128 MB container, one kill in 12 went unreported for a reason not found: such a miss means a missing ticket, not a false one.

## Web firewalls

A web firewall in front of RunRESQ may refuse one error because its text looks like SQL or a script. When something other than RunRESQ refuses a batch, its errors are sent one by one, the refused ones are tried again alone (after a minute, up to an hour apart, for 48 hours) and the others go at once. Where everything is refused, at most three requests are made a round. Only RunRESQ's own 400, 413 or 422 drops an error; on every other answer it waits, for 48 hours at most. The refused ones have twenty places of their own and never keep a new error out.

## A quiet app

While the app is a server (it listens for connections, or is a cluster's or PM2's worker) it checks in once a minute. In a cluster the workers check in, not the primary, so workers that all hang fall silent. After some minutes of that RunRESQ knows its rhythm, and says so when it stops. A script, a cron job or a queue worker that listens to nothing never checks in, and is never called silent for stopping. Run one server per environment name you care about: a copy started by hand on a laptop with the same key and no `RUNRESQ_ENVIRONMENT` counts as production.

## Next.js

Server errors of Next.js 15 and 16 on a server you run yourself (`next start`, or the standalone `server.js`): a page or layout that fails while the server renders it, a route handler, an API route, `getServerSideProps` and a server action. Start the server with the sensor, as any Node app (`NODE_OPTIONS="--require @runresq/sensor/register" next start`). No file is added to your app, and your own `instrumentation` file runs as before. The server's error is told with its own message (cleaned as any other), also where the browser is shown only a digest.

Not reported:

- errors from Next.js versions other than 15 and 16 (14 and older send none of them; `verify` says so);
- a visitor dropping the connection while a route handler reads what they send, which is not your app's error;
- errors in the visitor's browser;
- errors in middleware (`proxy`);
- the edge runtime, serverless functions and Vercel;
- anything while `next build` runs or under `next dev`.

To name your own file and line, the build needs server source maps. Next.js 16 with Turbopack (its default) writes them. With webpack, the default of Next.js 15, set `experimental: { serverSourceMaps: true }`. A standalone build leaves the maps out: copy the `.map` files of `.next/server` into `.next/standalone/.next/server`. Without maps the error is still reported, under the built file's name, which changes when the code does.

## BullMQ queues

Where the app uses BullMQ, RunRESQ gets each queue's depth, the age of its oldest waiting job and the number of failed jobs, once a minute, under the queue's name. They are read through the app's own `Queue` objects: no connection is opened and no address or password is needed, and without BullMQ nothing is loaded. Only counts and one job's times are read, never a job's name or data.

- A queue is read only by a process that makes a `Queue` object for it, usually the one that adds the jobs. With workers in a process of their own, the web process reads the queues it adds to, from the moment it has made the `Queue`, and goes on reading when the workers have stopped. A process that only runs a `Worker` reads nothing, so keep the sensor on the process that adds jobs.
- A Redis reached by loopback, a unix socket or with no host named is this server's own: its queues are reported for this server, under `RUNRESQ_INSTANCE`, or with the host name before the queue's name. Set `RUNRESQ_INSTANCE` where the host name changes with each deploy. Any other Redis is shared: one queue, whichever server reads it. The address is not sent.
- Not told apart: every Redis that is not this server's own is taken for the same one. Separate Redis servers on other hosts (a compose file's `redis` on each of several servers, or one managed Redis per region) that hold queues of one name share a reading, and their figures mix. A tunnel or proxy on loopback is taken for this server's own.
- Where one Redis serves several servers and runs on one of them, connect to it by the same host name everywhere, on that server too. With `localhost` there, its queues are reported twice, and one stuck queue can alert twice.
- The age is of the oldest job waiting, paused or overdue. A queue of prioritized jobs, or one whose oldest job is being retried, sends no age; its depth and failures are still sent.
- A queue whose name is not 1 to 64 letters, numbers or `. _ : / -`, or that your privacy rules would change, is not reported. At most 20 queues, and one of each name: a second under another key prefix is left out. `npx @runresq/sensor verify` names the queues the running app left out.
- Redis only (BullMQ 5 and 6). `RUNRESQ_METRICS_ENABLED=false` switches it off.

## Request timings

For each route pattern and status class, how many requests fell in each latency bound, in windows of five minutes; a long one goes in the last bound, over 10 seconds, so no average is pulled up. A request given up before any answer counts as 4xx. The route is what the app declared (`/users/{user_id}`), never the address. With Express 4 and 5 the one thing changed is `use`, to remember the path each router is mounted at; nothing is added to a request's way, and an error that `use` itself throws shows one stack frame of ours. With Fastify 4.10 and 5 one `onRequest` hook is added as the instance is made. NestJS 10 and 11 are covered by these two, on either adapter (NestJS 11 on Fastify itself needs a newer Node than 20.6). `/unmatched` is what is told for no route, a wildcard, a regular expression, a list of paths, or a mount the sensor did not see (Express loaded before the sensor, or a second copy of it that the app's main file does not reach). A Fastify instance made before the sensor loaded is not seen either. What a process counted in its current window is lost if it is stopped by a signal. A websocket upgrade is not counted.

Switch them off with `RUNRESQ_REQUESTS_ENABLED=false` (also `RUNRESQ_METRICS_ENABLED=false`, or the whole sensor with `RUNRESQ_SENSOR_ENABLED=false`); `false`, `(false)`, `0`, `off` and `no` all count. `RUNRESQ_INSTANCE` names the server, as with the PHP sensor. There is no list of ignored routes and no limit to set (the PHP sensor has none either), no `RUNRESQ_METRICS_INTERVAL` (the sender runs once a minute) and no `RUNRESQ_CONTRACT`; the folder is `RUNRESQ_SPOOL_DIR`, where PHP has `RUNRESQ_BUFFER_PATH`.

### Limits

A pattern is sent as the app declared it: one the app builds from its own data (`/members/ahmad-ali/card`) goes with that name in it, as with the PHP sensor, unless it looks like an id or your privacy rules change it. A router that the app also calls by hand is told under where it is mounted. At most 10,000 requests open at once are counted. A request given up is noticed within a tenth of a second. Switched on, the sensor adds one `exit` listener and one `uncaughtExceptionMonitor` listener to `process`, so `process.listenerCount` shows one more of each, and it raises `process.setMaxListeners` by one, so the app is warned where it would be without the sensor unless the app sets its own limit after we load (an app that raises `EventEmitter.defaultMaxListeners` after the sensor loaded must also raise `process`'s own). With `RUNRESQ_SENSOR_ENABLED=false` set before the app starts, nothing is installed. No listener or limit of any other object is touched. An app that calls `process.removeAllListeners()` takes these two listeners with it: no error after that is heard, and the request counts of the current five minutes are lost. Errors already kept are still sent.

## Where errors wait

The errors wait in `RUNRESQ_SPOOL_DIR`, or in `runresq-<user id>` in the system's temporary folder, which a server may empty when it restarts and a new container does not have. A systemd unit with `PrivateTmp=yes` has a temporary folder of its own that is emptied each time the app stops: there, give the unit `StateDirectory=yourapp` and `Environment=RUNRESQ_SPOOL_DIR=/var/lib/yourapp/runresq` (the sensor makes the last folder). Without them the sensor says so in one line as the app starts, where it can tell: not for settings the app loads itself (dotenv), PM2's cluster mode or systemd's `PrivateTmp=disconnected`. About 100 errors and 2 MB are kept per app (processes that die at the same moment may pass it by a few), for up to two days. An error is given up only when RunRESQ itself refuses it, or when it is too large to be sent; after a proxy's or a sign-in page's answer it is kept and tried again. A folder that others can read, or that belongs to another user, is not used; the app says so in one line as it starts.

## Built code (TypeScript and bundlers)

If the built file has a source map, beside it or inside it, the original file and line are told, and where they stood in the built file, which is what errors are grouped by. Only a path inside the app is told (a webpack address must be the `webpack://<name>/./<path>` form); nothing else of the map is.

**Size limit:** a map, or a file with its map inside, over 4 MB is not read, nor more than 8 MB in one send: the built file and line are told instead. They are told too when the memory free to the app (its container's limit, else the system's) is under three times what reading would take (about 500 MB for a 4 MB map), when the file changed since the crash, and when a map was written after it, is outside the app's folder or at an address. The reading is done by a short-lived `node` of its own, with its heap held to half of what is free and marked as the first for the system to stop; on a server that is all but full, no setting can promise the app is spared, which is why nothing is read there. Where a minifier moved a function into its caller, an older tool's map (webpack's, before 5.114) can give the caller's line, as Node's `--enable-source-maps` would.

**Known limit:** in a very large minified bundle whose function names are three letters long, an error can open a new ticket after a rebuild; source maps do not change that.

## Code on the command line

Nothing is recorded from `node -e "code"` or `node -p "code"` with nothing after the code: with no start file there is no app. With an argument after the code, errors are recorded. A start file, code piped to `node -`, an ES module (also before its first `await`) and `tsx` are all recorded.

## Upgrading

RunRESQ first, then the sensor. The other way round, errors in built code are grouped by their source for a while and are grouped again, once, when RunRESQ follows.
