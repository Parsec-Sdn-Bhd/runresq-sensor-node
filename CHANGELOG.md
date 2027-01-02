# Changelog

## 0.1.4 (2027-01-02)

A privacy release. No setting changes. `npm update @runresq/sensor` brings it to an app on 0.1.x.

- Text written between escaped quotes inside an error's message (`\"…\"`, `\'…\'`, `\u0022`, `%22`, `%27`, `&quot;`, `&#039;`, `&#34;`, `\u0027`, and JSON written so) is no longer sent.
- A person's name in a home folder (`/home/…`, `/Users/…`, `C:\Users\…`) is sent as `-`, in frame paths and messages. Paths from the app's folder in frames are unchanged. Accounts such as `forge`, `ploi`, `envoyer`, `vapor`, `runcloud`, `master`, `nodejs`, `nextjs`, `bitnami`, `webapp`, `site`, `ubuntu`, `ec2-user`, `debian`, `admin`, `deploy`, `deployer`, `www-data` or `node` name no person and stay.
- The name of the home folder your app runs in (`/home/<name>` or `C:\Users\<name>`) is removed wherever an error message names it, whatever follows.
- Some errors open one new ticket, once: one raised outside the app's folder in a person's home folder (also where the app is started from another folder, such as `/`), and one whose message held such a name or escaped quotes (on Windows also a path to the app's own files in a person's profile). Apps under service accounts, and in folders such as `/var/www`, keep their tickets. The old ticket gets no more events and can be closed.
- A server's clock set back no longer holds the sender, the check-in, the facts or waiting files for the length of the jump.
- The counts of lost events go on after they reach their limit, once RunRESQ has been told.
- An error whose message changes in this way opens one new ticket, once, where your tickets are grouped by the message.

## 0.1.3 (2026-12-27)

- The running commit is told once a minute, so the deploy of an app that nobody uses just then is seen too.

## 0.1.2 (2026-12-27)

- The running commit is told with the request timings even when `RUNRESQ_RELEASE` is not set, so RunRESQ sees by itself that a fix went live.

## 0.1.1 (2026-12-26)

- The package names its public repository, and new versions are published from there. The sensor itself is unchanged.

## 0.1.0 (2026-12-26)

- Errors the app does not catch, and request timings for Express, Fastify and NestJS.
- Server errors that Express, Fastify and NestJS answer themselves, and `report(error)` for any other.
- `verify`: checks a setup before the app is started.
- The installed packages (names and versions) once a day, and the running commit.
- Next.js 15 and 16 server errors, on a server you run yourself.
- Source maps: names written percent-encoded (Turbopack) are told as the files are named, and the app's own files are read before a library's.
- BullMQ queues: depth, age of the oldest waiting job and failed jobs, once a minute, through the app's own `Queue` objects.
- A running server checks in once a minute, so that RunRESQ can tell a quiet app from a dead one. RunRESQ first: an older one does not take it.
- Only RunRESQ's own refusal drops errors, request timings or the count of what was lost; errors waiting more than two days are dropped and counted.
- Built code: the original file and line, from the app's own source maps.
- Privacy: an error of a database or validation package is told by its code and the names of table, column, field and rule, never by its text; from other messages quoted texts and the query in front are removed. In a message that reads as a database's own, the values it quotes are removed too.
- Twenty of the hundred places on disk are kept for errors that end the app.
- An error that something on the way refuses, such as a web firewall, no longer holds the others back.
- Events a firewall or proxy refused have twenty places of their own and never keep a new error out; request timings it refuses wait without delaying errors.
- Yarn Plug'n'Play: the package is kept as files so that errors can be sent, and `verify` says when they cannot.
- A missing table, column, function or schema is named; Prisma's validation, start-up and unknown errors say what is wrong.
- An error that ends the app is sent before the process ends, within two seconds; settings the app loads itself are used.
- Errors from before an app had its key are held in memory only, so that they are never sent under another app's key.
- Under PM2 a promise the app leaves failed is told.
- Under systemd with `PrivateTmp=yes` and no `RUNRESQ_SPOOL_DIR` the app says at its start that waiting errors are lost at each stop, and what to add.
- NestJS 12; `verify` names the framework version it was tested with, fails where the start command found does not load the sensor, and exits 2 where it cannot see how the app starts.
- Upgrade RunRESQ before the sensor. The other way round, errors in built code are grouped again, once, when RunRESQ follows.
