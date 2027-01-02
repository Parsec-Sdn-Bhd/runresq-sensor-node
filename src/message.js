'use strict';

// What may leave of an error's message. Database and validation packages write the query and the values it was run with into theirs, in words no rule can tell from a sentence: for an error known to be one of
// theirs nothing of the text is used, and a message is made of the parts that name code and database objects. Every other message goes through `packageText`. `scrub.js` cleans what is left of either.
// Loaded into the cleaner's own context.
const { isProxy } = require('node:util');
const host = require('host');
const { REDACTED, ESCAPED_JSON, ESCAPED_SPAN } = require('./scrub');

const KEPT = 8192; // what an event holds of a message
const MARGIN = 320; // read past it, cleaned, and taken off again: what lies across the cut goes whole
const MAX_ITEMS = 20;
const NONE = 'Its message is not sent.';

const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
const CODE = /^\w{1,40}$/;

const ident = (value) => (typeof value === 'string' && IDENTIFIER.test(value) ? value : null);
const code = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' && CODE.test(value) ? value : null);
/** A validator's name for its rule: `isEmail`, `string.email`, `user defined`. */
const rule = (value) => (typeof value === 'string' && value.length <= 60 && value.replaceAll(' ', '_').split('.').every(ident) ? value.replaceAll(' ', '_') : 'invalid');
const object = (value) => value !== null && typeof value === 'object' && !isProxy(value);
const keys = (value) => (object(value) ? Object.keys(value).slice(0, MAX_ITEMS) : []);
const said = (word, value) => (value === null ? null : `${word} ${value}`);

/** A list's entries, by plain reads: no getter and no iterator of the app's runs. */
function items(list, read, most = MAX_ITEMS) {
    const found = [];
    if (!isProxy(list) && Array.isArray(list)) {
        for (let i = 0; i < list.length && i < most; i++) {
            found.push(read(list, String(i)));
        }
    }

    return found;
}

/** A field's path, from a dotted text or a list: a part that is no identifier (it may be a value used as a key) is hidden. */
function field(path, read) {
    const parts = typeof path === 'string' ? path.slice(0, 700).split('.') : items(path, read, 10);

    return parts.length === 0 ? null : parts.slice(0, 10).map((part) => (typeof part === 'number' || /^\d{1,6}$/.test(part) ? part : ident(part) ?? REDACTED)).join('.');
}

/** `rule at path` for each entry of a validator's list. */
const ruled = (list, ruleKey, pathKey, read) => items(list, read).map((entry) => {
    const at = field(read(entry, pathKey), read);

    return `${rule(read(entry, ruleKey))}${at === null ? '' : ` at ${at}`}`;
});

// A name in a database's structure, with its schema or table: what a developer needs, and all that is taken from the text.
const PLAIN = /^[A-Za-z_][\w$]*(\.[A-Za-z_][\w$]*){0,2}$/;
const plain = (name) => (typeof name === 'string' && name.length <= 63 && PLAIN.test(name) ? name : null);
const last = (name) => name.slice(name.lastIndexOf('.') + 1);
const words = (word, name) => (name === null ? word : `${word}: ${name}`);

// For these codes alone, said in words of our own; a name only where the whole of the database's line is its one sentence for it, and a value cannot stand in the name's place. PostgreSQL's, MySQL's
// and MariaDB's, and SQL Server's numbers. A column's name is told only from PostgreSQL's two sentences that name a table with it: a value put into a query badly is read as a column's name.
const MISSING = new Map([
    ['42P01', ['table does not exist', /^relation "([^"\n]*)" does not exist$/]],
    ['42703', ['column does not exist', /^column (?:"([^"\n]*)" of relation "[^"\n]*"|([A-Za-z_][\w$]*\.[A-Za-z_][\w$]*)) does not exist$/]],
    // Never the name: a value followed by a bracket is read as a function's.
    ['42883', ['function or operator does not exist']],
    ['3F000', ['schema does not exist', /^schema "([^"\n]*)" does not exist$/]],
    // A MySQL database is often named for a client: the table's own name alone.
    ['1146', ['table does not exist', /^Table '([^'\n]*)' doesn't exist$/, last]],
    ['1054', ['column does not exist']],
    ['208', ['object does not exist', /^Invalid object name '([^'\n]*)'\.$/]],
    ['207', ['column does not exist']],
]);

function missing(number, message) {
    const found = MISSING.get(String(number));
    if (found === undefined) {
        return null;
    }
    const [word, sentence, part = (name) => name] = found;
    // Knex writes the query in front.
    const match = sentence !== undefined && typeof message === 'string' ? sentence.exec(message.slice(0, KEPT).replace(QUERY_FIRST, '')) : null;
    const name = match?.[1] ?? match?.[2];

    return words(word, name === undefined ? null : plain(part(name)));
}

/** SQLite has no number for these: its two sentences are all there is. A column's name is never told: a value put into a query badly is read as one. */
function sqliteMissing(message) {
    const found = typeof message === 'string' ? /^(?:SQLITE_ERROR: )?no such (?:table: (\S*)$|column: )/.exec(message.slice(0, KEPT).replace(QUERY_FIRST, '')) : null;
    if (found === null) {
        return null;
    }

    return found[1] === undefined ? 'column does not exist' : words('table does not exist', plain(found[1]));
}

const PRISMA_START = new Map([
    ['P1000', 'the database refused the login'],
    ['P1001', 'the database server cannot be reached'],
    ['P1002', 'the database server did not answer in time'],
    ['P1003', 'the database does not exist'],
    ['P1008', 'the database did not finish in time'],
    ['P1010', 'the database user is denied access'],
    ['P1011', 'the secure connection to the database failed'],
    ['P1012', 'the Prisma schema is not valid'],
    ['P1013', 'the database address is not valid'],
    ['P1017', 'the database server closed the connection'],
]);
// Without a code, the openings that say the same.
const PRISMA_OPENINGS = [
    [/^Can't reach database server/m, PRISMA_START.get('P1001')],
    [/^Authentication failed against database server/m, PRISMA_START.get('P1000')],
    [/^Timed out fetching a new connection/m, 'no database connection came free in time'],
    [/^error: Environment variable not found/m, 'a setting of the Prisma schema is not set'],
    [/^(?:Prisma Client could not locate|Unable to require)\b.*Query Engine/m, 'Prisma\'s engine for this system is not installed'],
    [/^@prisma\/client did not initialize yet/m, 'the Prisma client has not been generated'],
];
// The last of each is whether the name is told: one the schema does not have may be a key of what a user sent (`where: req.body`).
const PRISMA_KINDS = [
    [/^Unknown argument `([^`\n]*)`/, 'unknown argument', false],
    [/^Argument `([^`\n]*)` is missing\.$/, 'missing argument', true],
    [/^Argument `([^`\n]*)`: Invalid value provided\. Expected /, 'wrong type for argument', true],
    [/^Unknown field `([^`\n]*)` for (?:select|include) statement/, 'unknown field', false],
    [/^Argument `([^`\n]*)` of type \w+ needs at least one of /, 'no unique field in argument', true],
];

/**
 * Prisma's errors that have no code of their own, or none that says enough. Its messages hold the call with every value in it: only the model and method of the first line, what kind of mistake the
 * last of its own sentences names, and a database's own code are taken.
 */
function prisma(name, thrown, read) {
    const message = read(thrown, 'message');
    const whole = typeof message === 'string' ? message.slice(-65536) : '';
    if (name === 'PrismaClientInitializationError') {
        const number = code(read(thrown, 'errorCode'));
        const word = PRISMA_START.get(number) ?? (number === null ? PRISMA_OPENINGS.find(([opening]) => opening.test(whole))?.[1] : null);

        return [number, word ?? null];
    }
    if (name === 'PrismaClientValidationError') {
        const call = typeof message === 'string' ? /^\s*Invalid `(?:[\w$]+\.)*?([A-Za-z_]\w{0,62})\.([A-Za-z]{1,30})\(\)` invocation/.exec(message.slice(0, 500)) : null;
        // A line of the printed call is indented: the sentences of Prisma's own start at the margin.
        const lines = whole.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            for (const [sentence, kind, named] of PRISMA_KINDS) {
                const found = sentence.exec(lines[i]);
                if (found !== null) {
                    return [call === null ? null : `${call[1]}.${call[2]}`, words(kind, named ? ident(found[1]) : null)];
                }
            }
        }

        return [call === null ? null : `${call[1]}.${call[2]}`];
    }
    // The engine writes the database's answer as text: its code, and its line for the codes above.
    const postgres = /PostgresError \{ code: "([0-9A-Z]{5})", message: "((?:[^"\\]|\\.){0,300})"/.exec(whole);
    if (postgres !== null) {
        return [postgres[1], missing(postgres[1], postgres[2].replaceAll('\\"', '"'))];
    }
    const mysql = /MySqlError \{ code: (\d{1,5}), message: "((?:[^"\\]|\\.){0,300})"/.exec(whole);

    return mysql === null ? [] : [said('errno', mysql[1]), missing(mysql[1], mysql[2].replaceAll('\\\'', '\'').replaceAll('\\"', '"'))];
}

/** What a database driver says of a refused statement, in its own fields. */
const database = (error, read) => [
    code(read(error, 'code')), said('errno', code(read(error, 'errno'))), said('state', code(read(error, 'sqlState'))), said('schema', ident(read(error, 'schema'))), said('table', ident(read(error, 'table'))),
    said('column', ident(read(error, 'column'))), said('constraint', ident(read(error, 'constraint'))), said('type', ident(read(error, 'dataType'))),
    said('number', code(read(error, 'number'))), missing(read(error, 'errno') ?? read(error, 'number') ?? read(error, 'code'), read(error, 'sqlMessage') ?? read(error, 'message')),
];

/** class-validator throws a plain list of its errors. */
const isValidationList = (thrown, read) => !isProxy(thrown) && Array.isArray(thrown) && thrown.length > 0 && ident(read(read(thrown, '0'), 'property')) !== null
    && (read(read(thrown, '0'), 'constraints') !== undefined || read(read(thrown, '0'), 'children') !== undefined);

function invalid(list, read, above = [], depth = 0) {
    return items(list, read).flatMap((entry) => {
        const path = [...above, ident(read(entry, 'property')) ?? REDACTED];
        const rules = keys(read(entry, 'constraints')).filter(ident);

        return [...(rules.length > 0 ? [`${rules.join(' ')} at ${path.join('.')}`] : []), ...(depth < 3 ? invalid(read(entry, 'children'), read, path, depth + 1) : [])];
    });
}

/** A file's path as it may be told: from the app's folder where it is inside; only its extension where it is in a person's home or an upload folder, or has spaces (a name may be in it). */
function filePath(path) {
    let told = path.slice(0, 1024).replaceAll('\\', '/');
    const base = `${host.cwd.replaceAll('\\', '/')}/`;
    if (told.startsWith(base)) {
        told = told.slice(base.length);
    }
    const folders = told.split('/').slice(0, -1);
    const personal = /^(?:[A-Za-z]:)?\/(?:home|Users|root)\//.test(told) || folders.some((folder) => /upload|attachment/i.test(folder)) || told.includes(' ');

    return personal ? `*${/\.[A-Za-z0-9]{1,8}$/.exec(told)?.[0] ?? ''}` : told;
}

function parts(name, thrown, read) {
    if (name.startsWith('PrismaClient') && read(thrown, 'clientVersion') !== undefined) {
        if (['PrismaClientInitializationError', 'PrismaClientValidationError', 'PrismaClientUnknownRequestError'].includes(name)) {
            return prisma(name, thrown, read);
        }
        const meta = read(thrown, 'meta');
        const target = read(meta, 'target');

        const number = code(read(thrown, 'code') ?? read(thrown, 'errorCode'));

        return [number, { P2021: 'table does not exist', P2022: 'column does not exist' }[number] ?? null, said('model', ident(read(meta, 'modelName'))), said('table', plain(read(meta, 'table'))),
            said('column', plain(read(meta, 'column') ?? read(meta, 'column_name'))), said('constraint', ident(read(meta, 'constraint'))), said('field', ident(read(meta, 'field_name'))), said('database code', code(read(meta, 'code'))),
            missing(read(meta, 'code'), read(meta, 'message')) ?? sqliteMissing(read(meta, 'message')), said('fields', items(target, read).map(ident).filter(Boolean).join(' ') || ident(target))];
    }
    if (name.startsWith('Sequelize') && ['original', 'parent', 'errors'].some((key) => read(thrown, key) !== undefined)) {
        return [...database(read(thrown, 'original') ?? read(thrown, 'parent'), read), said('table', ident(read(thrown, 'table'))), said('index', ident(read(thrown, 'index'))), ...ruled(read(thrown, 'errors'), 'validatorKey', 'path', read)];
    }
    if (name === 'ZodError') {
        return ruled(read(thrown, 'issues'), 'code', 'path', read);
    }
    if (read(thrown, 'isJoi') === true) {
        return ruled(read(thrown, 'details'), 'type', 'path', read);
    }
    const errors = read(thrown, 'errors');
    // Mongoose: one entry for each field, under its path.
    if (name === 'ValidationError' && object(errors) && !Array.isArray(errors) && keys(errors).some((key) => read(read(errors, key), 'kind') !== undefined)) {
        return keys(errors).map((key) => `${rule(read(read(errors, key), 'kind'))} at ${field(key, read)}`);
    }
    if (['CastError', 'StrictModeError', 'StrictPopulateError'].includes(name) && typeof read(thrown, 'path') === 'string') {
        return [said('cast to', ident(read(thrown, 'kind'))), said('at', field(read(thrown, 'path'), read))];
    }
    if (name.startsWith('Mongo') && read(thrown, 'code') !== undefined) {
        return [code(read(thrown, 'code')), ident(read(thrown, 'codeName')), said('index', keys(read(thrown, 'keyPattern')).map((key) => field(key, read)).join(' ') || null)];
    }
    if (name === 'QueryFailedError') {
        return database(read(thrown, 'driverError') ?? thrown, read);
    }
    // pg, and Knex with it, by `severity`; mysql2 by `errno` with `sqlState`.
    if ((typeof read(thrown, 'severity') === 'string' && code(read(thrown, 'code')) !== null) || (typeof read(thrown, 'errno') === 'number' && typeof read(thrown, 'sqlState') === 'string')) {
        return database(thrown, read);
    }
    if (name === 'SqliteError' || ['ERR_SQLITE_ERROR', 'SQLITE_ERROR'].includes(read(thrown, 'code'))) {
        return [code(read(thrown, 'code')), said('result', code(read(thrown, 'errcode'))), sqliteMissing(read(thrown, 'message'))];
    }
    if (name === 'RequestError' && typeof read(thrown, 'number') === 'number') {
        return [code(read(thrown, 'code')), said('number', code(read(thrown, 'number'))), said('state', code(read(thrown, 'state'))), missing(read(thrown, 'number'), read(thrown, 'message'))];
    }
    const path = read(thrown, 'path');
    const dest = read(thrown, 'dest');
    if (typeof read(thrown, 'syscall') === 'string' && typeof path === 'string') {
        return [`${code(read(thrown, 'code')) ?? 'failed'}: ${ident(read(thrown, 'syscall')) ?? 'call'} ${filePath(path)}${typeof dest === 'string' ? ` -> ${filePath(dest)}` : ''}`];
    }

    return null;
}

/** The message made of allowed parts, or null where the error is none we know. */
function known(name, thrown, read) {
    const found = isValidationList(thrown, read) ? invalid(thrown, read) : parts(name, thrown, read);

    return found === null ? null : found.filter(Boolean).join('; ') || NONE;
}

// Phrasings whose value the quote rule would leave a part of, in an error that only carries a package's text.
const PHRASES = [
    [/\nRequire stack:\n[\s\S]*$/, ''], // Node's list of absolute paths
    [/(\bfor value )[\s\S]{0,400}?(?= \(type [^)\n]{1,40}\) at path\b| at path ")/g, '$1' + REDACTED], // Mongoose: the value may run over lines
    [/(\bdup key: )\{[\s\S]*$/, '$1' + REDACTED], // MongoDB
    [/(\bis invalid )\([\s\S]{0,400}?\)(?=\.(?:,|$))/g, `$1(${REDACTED})`], // Mongoose's `match`
    [/(\bDuplicate entry )'(?:[\s\S]{0,400}'(?= for key\b)|[\s\S]*)/, '$1' + REDACTED], // MySQL
    [/( matching: )\{[\s\S]*$/, '$1' + REDACTED], // TypeORM's `findOneByOrFail`
    [/(\bno such column: )[^\s`'"]+/g, '$1' + REDACTED], // SQLite's, unquoted
];

// Knex writes the query in front of what the database said, with mysql2 the values in it.
const QUERY_FIRST = /^(select(?=[\s\S]*\bfrom\b|\s+[\d*'"`$(])|insert(?=\s+(?:ignore\s+)?into\b)|update(?=\s+\S+\s+set\b)|delete(?=\s+from\b)|replace(?=\s+into\b)|with(?=\s+\S+\s+as\s*\()|do(?=\s+\$)|signal(?=\s+sqlstate\b)|call(?=\s+[\w.`"]+\()|(?:create|alter|drop)(?=\s+(?:table|index|view|database|schema)\b))[\s\S]* - /i;

const QUOTES = { "'": "'", '"': '"', '`': '`', '“': '”', '‘': '’' };
const WORD = /[\p{L}\p{N}_]/u;
// What stays in quotes: the name of a part of the code or of the database, told by the words before or after it. Only words no value is likely to follow: not a column's, an argument's or a path's,
// where what stands may be what a user sent. Node's own sentences are taken whole (`(reading 'x')`, `The "x" argument`), and `for key` only as MySQL's duplicate entry writes it.
const BEFORE = /(?:\((?:reading|setting) |\b(?:module|resolve|package|constraint|schema|entity of type) |\[REDACTED\] for key )$/i;
const AFTER = /^ (?:argument|property)\b/;
const AFTER_FIRST = /^ (?:must|length|is required)\b/; // Joi's field, at the start
const NAME = /^[\w.$/@:-]{1,200}$/;
const CALL = /^[\w$.]+\(\)$/;

// Node's and V8's own sentences that write a value, mostly without quotes: what stands between the two goes (no first: from the start; no second: to the end). Plain searches, so a long text costs
// no more than a short one.
const SENTENCES = [
    ["Cannot use 'in' operator to search for "], ['Cannot convert ', ' to a BigInt'], ['Invalid regular expression: ', ': '], ['Invalid time zone specified: '], ['Invalid currency code : '],
    ['Invalid language tag: '], ['Invalid key : '], ['Unknown encoding: '], ['Unknown signal: '], ['', ' is not a symbol'], ['', ' is not an int32 or BigInt64 typed array'],
    ['Symbol(', ') could not be cloned'], ['Object prototype may only be an Object or null: '], ['Value ', ' out of range for '], ['called on incompatible receiver '],
    ['Cannot redefine property: '], ['Cannot add property ', ', object is not extensible'], ['Cannot define property ', ', object is not extensible'], ['Cannot set property ', ' of '],
    ['Property description must be an object: '], ['Getter must be a function: '], ['Setter must be a function: '], ['Promise resolver ', ' is not a function'],
    ['Class extends value ', ' is not a constructor'], ['Iterator result ', ' is not an object'], ['Iterator value ', ' is not an entry object'], ['Unexpected token ', ' is not valid JSON'],
];

/** `cut`: the text was cut short, so a sentence's end may be missing from it, and all after its start goes. */
function sentences(text, cut) {
    for (const [head, tail] of SENTENCES) {
        const from = text.indexOf(head);
        if (from < 0) {
            continue;
        }
        const start = from + head.length;
        const to = tail === undefined ? text.length : text.lastIndexOf(tail);
        if (to > start) {
            text = text.slice(0, start) + REDACTED + text.slice(to);
        } else if (cut && head !== '') {
            text = text.slice(0, start) + REDACTED;
        }
    }

    return text;
}

// Kept in quotes only as the whole sentence that names it: after "table" or "relation" alone stands what a query was built with (`for table "x"`, `Unknown table 'x'`).
const WHOLE = [
    [/\brelation $/, /^ does not exist/], [/\bTable $/, /^ doesn't exist/], [/\bCannot access $/, /^ before initialization/], [/\bIdentifier $/, /^ has already been declared/],
    [/\ban export named $/, /^/], [/\bMissing script: $/, /^/], [/\bCannot use $/, /^ operator/],
];

/** Where each closing quote stands that is not an apostrophe inside a word, nor escaped. */
function closings(text) {
    const found = { "'": [], '"': [], '`': [], '”': [], '’': [] };
    for (let i = 0; i < text.length; i++) {
        const at = found[text[i]];
        if (at !== undefined && text[i - 1] !== '\\' && !(WORD.test(text[i - 1] ?? '') && WORD.test(text[i + 1] ?? ''))) {
            at.push(i);
        }
    }

    return found;
}

/** The index in the sorted `list` of the first entry past `value`. */
function past(list, value) {
    let low = 0;
    let high = list.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (list[middle] > value) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }

    return low;
}

/** Where the quote opened at `at` ends: past the text when nothing closes it. In doubt (a quote too many on the line) the last one of the line, so that too much is hidden, never half. */
function end(text, at, close, list, lineEnd) {
    const first = past(list, at);
    if (first === list.length) {
        return text.length;
    }
    if (list[first] > lineEnd) {
        return list[first];
    }
    const last = past(list, lineEnd) - 1;
    const doubt = close === text[at] ? (last - first) % 2 === 1 : text.slice(at + 1, list[first]).includes(text[at]);

    return list[doubt ? last : first];
}

/** A quoted text is hidden unless it names a part of the code. */
function unquoted(text) {
    const found = closings(text);
    let out = '';
    let from = 0;
    let lineEnd = -1;
    for (let i = 0; i < text.length; i++) {
        const close = QUOTES[text[i]];
        // A single quote after a letter is an apostrophe.
        if (close === undefined || text[i - 1] === '\\' || ((close === "'" || close === '’') && WORD.test(text[i - 1] ?? ''))) {
            continue;
        }
        if (lineEnd < i) {
            const at = text.indexOf('\n', i);
            lineEnd = at < 0 ? text.length : at;
        }
        const to = end(text, i, close, found[close], lineEnd);
        const inside = text.slice(i + 1, Math.min(to, i + 202));
        const before = text.slice(Math.max(0, i - 20), i);
        const after = text.slice(to + 1, to + 31);
        const named = to < text.length && (CALL.test(inside) || (NAME.test(inside) && (BEFORE.test(before) || (AFTER.test(after) && /\bThe $/.test(before)) || (i === 0 && text[i] === '"' && AFTER_FIRST.test(after)) || WHOLE.some(([first, then]) => first.test(before) && then.test(after)))));
        out += text.slice(from, i) + (named ? text[i] + (inside.startsWith('/') ? filePath(inside) : inside) + text[to] : REDACTED);
        from = to + 1;
        i = to;
    }

    return out + text.slice(from);
}

/** A message of a package or of the app, without the queries and the quoted values. Of a long one only the first line that says something: the rest is a query's data, a diff or a list. */
function packageText(message) {
    const cut = message.length > KEPT + MARGIN;
    let left = cut ? message.slice(0, KEPT + MARGIN) : message;
    for (const [pattern, to] of PHRASES) {
        left = left.replace(pattern, to);
    }
    left = unquoted(sentences(left.replace(QUERY_FIRST, '$1 (SQL left out) - '), cut).replace(ESCAPED_JSON, REDACTED).replace(ESCAPED_SPAN, REDACTED));
    if (cut) {
        // What the cut went through stands at the end: as much as was read ahead is taken off again, but never what stands before the last hidden value.
        const hidden = left.lastIndexOf(REDACTED);
        left = left.slice(0, Math.max(hidden < 0 ? 0 : hidden + REDACTED.length, left.length - MARGIN));
    }
    const lines = left.split('\n').filter((line) => line.trim() !== '');

    return lines.length > 3 ? (lines.find((line) => /\p{L}/u.test(line)) ?? '').trim() : left;
}

module.exports = { known, packageText, isValidationList, ESCAPED_JSON, ESCAPED_SPAN };
