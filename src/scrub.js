'use strict';

// Personal data is removed inside the app, with the rules of the PHP sensor: change one, change both. Shared cases
// run against each. Over-redaction is recoverable and under-redaction is not, so every rule errs toward redacting. Pure: no I/O.
const vm = require('node:vm');
const { expression } = require('./rule');

const REDACTED = '[REDACTED]';

const BUDGET_MS = 25;
const FILE_BUDGET_MS = 5000;
const MAX_VALUE_BYTES = 1024;
const MAX_MESSAGE_BYTES = 8192;
const CUT_MARGIN = 320; // read past what is kept, so that a secret lying across the cut is seen whole
const MAX_FILE_BYTES = 1048576;
const MAX_ENTRIES = 100;
const MAX_DEPTH = 6;
const MAX_KEY = 256; // a longer key is not read: its value goes
const MAX_RULES = 50;
const MAX_PATTERN_BYTES = 200;
const MIN_FIELD_NAME = 3;

const SENSITIVE_KEY = /password|passwd|passphrase|token|secret|apikey|privatekey|accesskey/;
const SENSITIVE_WORDS = /(?<= )(?:pwd\S*|\S*pwd|\S*(?:cvv|cvc)2?|(?:(?:credit|debit) ?)?cards? ?(?:numbers?|num|no)\d*|cc ?(?:number|num|no))(?= )/;
const WHOLE_CARD = /(?<= )(?:credit|debit) ?cards? $/;
const SENSITIVE_HEADER = /^(?:redirect|http)*(authorization|proxyauthorization|cookie|setcookie|phpauthuser)$/;
const AUTH_SECRET = /^(?=.*auth)(?=.*(?:pw|pass|digest))/;
const CREDENTIAL_HEADER = /authorization|auth(?:pw|pass|user|digest)|auth$|cookie|token|secret|passw(?:or)?d|passphrase|pwd|key$|credential|assertion|jwt|oidcdata|session|clientcert|clientprincipal|originverify|signature|hmac/;

// PHP runs its built-in patterns without `u`: over the BYTES of the UTF-8 text, with ASCII classes. So they run here over the same bytes, one character each (`latin1`), and counts such as {0,400} count
// bytes as PHP's do. Two things JavaScript still reads differently are written out: its \s also takes the bytes 0x85 and 0xA0, which PHP's does not (`[\t-\r ]` is PHP's set), and its `$` and `.` stop
// at a carriage return, where PHP's stop only at a line feed. Each pattern stands beside its PHP original in the same order; `\K` is a kept group here.
const SQL_VALUES = [/(\bSQL:[^\n]*?[\t-\r ](?:values|set|where|having|in|like|between)\b)[^\n]*?(?=\)[\t-\r ]*(?![^\n])|(?![^\n]))/gi, '$1' + REDACTED];
// What a database says it was given.
const DATABASE_VALUES = [
    [/(\bDuplicate entry )'(?:[^\n]{0,400}'(?= for key\b)|[^\n]*)/g, '$1' + REDACTED],
    [/(\bIncorrect [a-z]{1,20} value: )'(?:[^\n]{0,400}'(?= for column\b)|[^\n]*)/g, '$1' + REDACTED],
    [/(\binvalid input (?:syntax for(?: type)?|value for enum)[A-Za-z0-9_ ]{0,40}: )"(?:[^"\n]|"(?=[A-Za-z]))*"/g, '$1' + REDACTED],
    [/(\bvalue )"[0-9.+\-]{1,64}"(?= is out of range\b)/g, '$1' + REDACTED],
];
const BEFORE_EMAIL = [
    SQL_VALUES,
    ...DATABASE_VALUES,
    [/(?<=:\/\/)[^\t-\r /@]+(?=@)/g, REDACTED],
    [/(\bKey \([^)\n]{0,200}\)=\()(?:[^\n]{0,400}?(?=\) (?:already exists|is (?:not present|still referenced)))|[^\n]*)/gi, '$1' + REDACTED],
    [/((?:password|passwd|pwd|secret|token|api[_-]?key|signature)\w*[\t-\r ]*[=:][\t-\r ]*)(?:"[^"\n]*"|'[^'\n]*'|[^\t-\r &;,)"']+)/gi, '$1' + REDACTED],
    [/(?<=[?&](?:key|sig|auth|code|ticket)=)[^\t-\r &;,)"']+/gi, REDACTED],
    [/\$(?:2[abxy]|argon2id?|argon2d|pbkdf2(?:-\w+)?|[156])\$[A-Za-z0-9./$=,+-]{8,}/g, REDACTED],
    [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED],
    [/\bBearer[\t-\r ]+[A-Za-z0-9._~+/=-]+/gi, REDACTED],
    [/\bBasic[\t-\r ]+[A-Za-z0-9+/]{8,}={0,2}/gi, REDACTED],
];
const AFTER_EMAIL = [
    [/(?<!\d)\d{6}-\d{2}-\d{4}(?!\d)/g, REDACTED],
    [/(?<!\d)\d{12}(?!\d)/g, REDACTED],
    [/(?<!\w)(?:\+?60|0)[\t-\r .-]?(?:1\d|[3-9])[\t-\r .-]?\d{3,4}[\t-\r .-]?\d{4}(?!\d)/g, REDACTED],
    [/(?<!\w)\(0(?:1\d|[3-9])\)[\t-\r .-]?\d{3,4}[\t-\r .-]?\d{4}(?!\d)/g, REDACTED],
];

// A database's own sentence, and the SQL Laravel-like wrappers add to it: the PHP sensor's `Scrubber::database()`, over the same bytes. `\s` is written `[\t-\r ]`, `[\s\S]` is `[^]`, and what PHP
// does with atomic groups and (*SKIP) is done here by reading one token at a time.
const SQL_TOKENS = (quoted) => {
    const part = `(?:${quoted}|[A-Za-z_][\\w$]*)`;
    const name = `${part}(?:\\.${part})*`;

    return [
        '[\\t-\\r ]+|[,().*;]',
        `into\\b[\\t-\\r ]*${name}(?:[\\t-\\r ]*\\((?:[\\t-\\r ]*${name}[\\t-\\r ]*,)*[\\t-\\r ]*${name}[\\t-\\r ]*\\))?`,
        `(?<!select[\\t-\\r ])(?<!distinct[\\t-\\r ])(?<!by[\\t-\\r ])(?<![,(][\\t-\\r ])(?<![,(])(?:from|join|as)\\b[\\t-\\r ]*${name}`,
        `(?:update|table)\\b[\\t-\\r ]*${name}`,
        `on\\b[\\t-\\r ]*${quoted}(?:\\.${quoted})*[\\t-\\r ]*=[\\t-\\r ]*${quoted}(?:\\.${quoted})*`,
        '(?:count|max|min|sum|avg)\\b(?=[\\t-\\r ]*\\()',
        '(?:limit|offset)\\b[\\t-\\r ]*\\d{1,9}\\b',
        'select\\b[\\t-\\r ]+1\\b(?!\\.)',
        '(?:select|distinct|insert|ignore|delete|from|left|right|inner|outer|cross|join|union|all|exists|alter|create|drop|truncate|table|column|add|index|unique|constraint|update|into|order|group|by|asc|desc|for|aggregate)\\b',
        `${quoted}(?:\\.(?:${quoted}|\\*))*`,
    ].join('|');
};
const SQL_KEYWORD = /(?:values|set|where|having|in|like|between)\b/iy;

/** Everything after the shape of the SQL, up to the clause's closing bracket. */
function sqlShape(text) {
    const known = /\bConnection: (?:pgsql|sqlite|sqlsrv)\b|SQLSTATE\[[0-9A-Z]{5}\]:[^\n]{0,80}?\bERROR: |General error: 1 (?:no such|near "|table )|\[Microsoft\]/.test(text);
    const from = text.search(/SQL:/i);
    const names = known && (from < 0 || text.indexOf('`', from) < 0);
    const token = new RegExp(SQL_TOKENS(`(?:\`[^\`]*\`|\\[[^\\]\\n]*\\]${names ? '|"[^"\\n]*"' : ''})`), 'iy');
    for (const start of text.matchAll(/\bSQL:/gi)) {
        let at = start.index + start[0].length;
        for (token.lastIndex = at; token.test(text); token.lastIndex = at) {
            at = token.lastIndex;
        }
        SQL_KEYWORD.lastIndex = at;
        if (SQL_KEYWORD.test(text)) {
            at = SQL_KEYWORD.lastIndex;
        }
        const rest = text.slice(at);
        const close = /\)[\t-\r ]*$/.exec(rest);
        if (rest !== '' && close?.index !== 0) {
            return text.slice(0, at) + REDACTED + (close === null ? '' : rest.slice(close.index));
        }
    }

    return text;
}

const SUFFIX = /^([^]*)([\t-\r ]\((?:Connection: [^)\n]{0,300}?(?:, SQL: [^]*|\)[\t-\r ]*$)|SQL: [^]*))$/;
// What the databases say they were given. Each keeps group 1 and hides what follows it.
const SENTENCES = [
    /(\bDuplicate entry )'(?:[^]*'(?= for key\b)|[^]*)/g,
    /(\bIncorrect [A-Za-z0-9_ ]{1,30} value: )'(?:[^]*'(?= for column\b)|[^]*)/g,
    /(\bTruncated incorrect [A-Za-z0-9_ ]{1,30} value: ')(?:[^]*(?='(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bsyntax to use near ')(?:[^]*(?=' at line \d)|[^]*)/g,
    /(\bUnknown column ')(?:[^]*(?=' in ')|[^]*)/g,
    /(\bIllegal [a-z]{1,20} ')(?:[^]*(?=' value found)|[^]*)/g,
    /(\bout of range in ')(?:[^]*(?='[\t-\r ]*$)|[^]*)/g,
    /(\bXPATH syntax error: ')(?:[^]*(?='[\t-\r ]*$)|[^]*)/g,
    /(\binvalid input (?:syntax for(?: type)?|value for enum)[\w ]{0,40}: )"(?:[^]*"(?=[\t-\r ]*(?:CONTEXT:|LINE \d|$))|[^]*)/g,
    /(\b(?:out of range|malformed (?:array|record|range) literal): ")(?:[^]*(?="(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bvalue )"[0-9.+\-]{1,64}"(?= is out of range\b)/g,
    /(\bvalue ")[^"\n]{0,400}(?=" is out of range\b)/g,
    /(\binvalid value ")(?:[^]*(?=" for ")|[^]*)/g,
    /(\binvalid value for parameter "\w{1,60}": ")(?:[^]*(?="(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\btime zone ")(?:[^]*(?=" not recognized)|[^]*)/g,
    /(\bunit ")(?:[^]*(?=" not recognized)|[^]*)/g,
    /(\bunterminated (?:quoted string|quoted identifier) at or near ")(?:[^]*(?="(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bparameter \$\d{1,5} = ')(?:[^]*(?='(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bKey \([^\n]{0,200}?\)=\()(?:[^]{0,400}(?=\) (?:already exists|is (?:not present|still referenced)))|[^]*)/gi,
    /(\bCONTEXT:[\t-\r ]*)(?!\[REDACTED\]$)[^]+/g,
    /(\bFailing row contains \()(?:[^]*(?=\)\.?[\t-\r ]*(?:CONTEXT:|$))|[^]*)/g,
    /(\bsyntax error at or near ")(?:[^]*(?="[\t-\r ]*(?:LINE \d|$))|[^]*)/g,
    /(\bLINE \d{1,9}: )[^]+/g,
    /(\bmissing FROM-clause entry for table ")(?:[^]*(?="(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /((?<!at or )\bnear ")(?:[^]*(?=": syntax error)|[^]*)/g,
    /(\bunrecognized token: ")(?:[^]*(?="(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\b(?:no such column:|has no column named) )[^]+/g,
    /(\bIncorrect syntax near ')(?:[^]*(?='(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bInvalid column name ')(?:[^]*(?='\.)|[^]*)/g,
    /(\bConversion failed when converting [\w ]{0,60}?value ')(?:[^]*(?=' to data type)|[^]*)/g,
    /(\bThe conversion of the [\w ]{0,30}?value ')(?:[^]*(?=' overflowed)|[^]*)/g,
    /(\bUnclosed quotation mark after the character string ')(?:[^]*(?='(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bThe duplicate key value is \()(?:[^]*(?=\)\.[\t-\r ]*$)|[^]*)/g,
    /(\bTruncated value: ')(?:[^]*(?='(?:\.|[\t-\r ]*(?:CONTEXT:|LINE \d|$)))|[^]*)/g,
    /(\bdup key: )\{[^]*/g,
    /(\bfailed for value )(?!\[REDACTED\])(?:[^]*(?= \(type \w{1,40}\) at path\b| at path ")|[^]*)/g,
    /(`)(?!\[REDACTED\])[^`]{0,400}(?=` is not a valid enum value)/g,
    /(\bunknown (?:top level )?operator: )[^]+/g,
    /(\bInvalid `[^`\n]{0,80}` invocation[^\n]*\n)(?=[^]*?\{)(?!\[REDACTED\]\n)[^]*(?=\n[^\n]*$)/g,
];
const IS_DATABASE = /SQLSTATE\[|You have an error in your SQL syntax|\bE11000 |\bnear "|\bSQL: |\b(?:ERROR|DETAIL|CONTEXT): |\bGeneral error: |^\d{4} |\[Microsoft\]|\b(?:XPATH syntax error|Unclosed quotation mark|The conversion of the|Conversion failed|Incorrect syntax near|Invalid column name|Truncated value|Truncated incorrect|Illegal \w+ |Incorrect [\w ]{0,40}value: )|\bKey \(|\bThe duplicate key value|\b(?:no such column|Unknown column|Duplicate entry|missing FROM-clause|Failing row contains|invalid input (?:syntax|value)|out of range(?:: "| in '| for type )|syntax error at or near)\b|\btime zone "|\bcolumn "/;
// The only quoted names that stay: whole sentences in which a value cannot stand, as the words before the quote and after it (`Scrubber::WHOLE`).
const WHOLE_SENTENCES = [
    [/\brelation $/, /^ (?:does not exist|already exists)/],
    [/\bcolumn $/, /^ of relation "/],
    [/["\]] of relation $/, /^/],
    [/\bnull value in column $/, /^ (?:of relation|violates) /],
    [/\bviolates (?:unique |foreign key |check |exclusion )?constraint $|\bfor key $|\bKEY constraint $|\bserver (?:at|on socket) $/, /^/],
    [/\b(?:insert or update|update or delete) on table $|\brow for relation $/, /^ violates /],
    [/\bis (?:not present in|still referenced from) table $/, /^/],
    [/\bat path $|\bfor model $/, /^/],
    [/\bfor parameter $/, /^: /],
    [/\bTable $/, /^ (?:doesn't exist|already exists)/],
    [/\bColumn $/, /^ cannot be null/],
    [/\bField $/, /^ doesn't have a default value/],
    [/\bfor column $/, /^ at row \d/],
    [/\bAccess denied for user (?:'[^'\n]*'@)?$/, /^/],
    [/\bwould be truncated in table (?:'[^'\n]*', column )?$|\bduplicate key in object $/, /^/],
];
const QUOTED_TEXT = /(?<![\w])(?<q>['"])(?<v>(?:(?!\k<q>(?!\w))[^])*)(?<c>\k<q>|$)/g;
const NO_COLUMN = /(\bcolumn ")((?:(?!" (?:does not exist|of relation)\b)[^])*)(" does not exist\b)?/g;
// Knex writes the query in front of what the database said: that front takes the SQL rule.
const QUERY_FIRST = /^(?=select\b[^]*?\bfrom\b|insert (?:ignore )?into\b|update[\t-\r ]+[^\t-\r ]+[\t-\r ]+set\b|delete[\t-\r ]+from\b|replace[\t-\r ]+into\b|with[\t-\r ]+[^\t-\r ]+[\t-\r ]+as[\t-\r ]*\()([^]*)( - [^]*)$/i;
// The classes of a database's errors, by name (`Scrubber::DATABASE_CLASS`).
const DATABASE_CLASS = /(?:^|\\)(?:PDOException|QueryException|UniqueConstraintViolationException|DeadlockException|mysqli_sql_exception)$|^Doctrine\\DBAL\\|^MongoDB\\Driver\\|^(?:MongoServerError|MongoBulkWriteError|MongoError|CastError|SqliteError|DatabaseError|RequestError|QueryFailedError)$|^Sequelize|^PrismaClient/;
const databaseClass = (name) => DATABASE_CLASS.test(name);

/** A database error's message without what it was given. */
function databaseValues(message, check, database) {
    check();
    let text = sqlShape(message);
    const knex = QUERY_FIRST.exec(text);
    if (knex !== null) {
        text = sqlShape(`SQL: ${knex[1]}`).slice(5) + knex[2];
    }
    const words = IS_DATABASE.test(text);
    const [, sentence, sql] = SUFFIX.exec(text) ?? [null, text, ''];
    text = sentence;
    for (const pattern of SENTENCES) {
        check();
        text = text.replace(pattern, `$1${REDACTED}`);
    }
    text = text.replace(NO_COLUMN, (found, lead, value, end) => (end === undefined ? found : lead + REDACTED + end));
    check();
    if (!database && !words) {
        return text + sql;
    }
    text = text.replace(QUOTED_TEXT, (found, q, v, c, at, subject) => {
        if (v === '' || v === REDACTED || /^(?:field list|where clause|order clause|on clause|having clause|group statement)$/.test(v)) {
            return found;
        }
        const before = subject.slice(Math.max(0, at - 160), at);
        const after = subject.slice(at + found.length, at + found.length + 40);

        return c !== '' && WHOLE_SENTENCES.some(([first, then]) => first.test(before) && then.test(after)) ? found : q + REDACTED + c;
    });

    return text + sql;
}

// Quotes written escaped, which the quote rule passes over: `\"`, `\'`, `\u0022`, `%22`, `&quot;`. Where they make JSON, all from where it begins goes (the .NET sensor's rule); every other text between two of them goes
// too, and one that nothing closes goes to the end. Held to the other sensors by `personal-data-cases/paths.json`.
const ESCAPED_JSON = /(?:[{\[]\s*(?:\\+(?:["']|u002[27])|%2[27]|&quot;|&#0?3[49];)|(?<!\\)(?:\\+(?:["']|u002[27])|%2[27]|&quot;|&#0?3[49];)(?:[^"\\\r\n%&]|%(?!2[27])|&(?!quot;|#0?3[49];)){0,100}?(?:\\+(?:["']|u002[27])|%2[27]|&quot;|&#0?3[49];)\s*:)[\s\S]*/;
// Each step of the inside reads something that cannot be read another way, so a long text is read once. An apostrophe between letters (`can\'t`) opens and closes nothing.
const ESCAPED_SPAN = /(?<!\\)(?:\\+(?:"|u0022)|%22|&quot;|&#0?34;)(?:[^\\%&]+|\\+(?!["\\]|u0022)|%(?!22)|&(?!quot;|#0?34;))*(?:\\+(?:"|u0022)|%22|&quot;|&#0?34;|$)|(?<![A-Za-z\\])(?:\\+(?:'|u0027)|%27|&#0?39;)(?:[^\\%&]+|\\+(?![\\']|u0027)|%(?!27)|&(?!#0?39;)|(?:\\+(?:'|u0027)|%27|&#0?39;)(?=[A-Za-z]))*(?:\\+(?:'|u0027)|%27|&#0?39;|$)/g;

/** A message without what stands in it between escaped quotes. */
const unescaped = (text) => text.replace(ESCAPED_JSON, REDACTED).replace(ESCAPED_SPAN, REDACTED);

// PHP has two email patterns. An event's starts wherever the search stands, so a second address joined to the first (`a@x.com%2Cb@y.com`) goes too; to read a long word once, a run of its characters is
// taken whole and kept when no address follows. A file's starts only where a run starts.
const EVENT_EMAIL = [/[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g, (run, address) => (address === undefined ? run : REDACTED)];
const FILE_EMAIL = [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED];

const PATTERNS = [...BEFORE_EMAIL, EVENT_EMAIL, ...AFTER_EMAIL];

// The values that only end at a closing mark (a quoted password, a URL's userinfo), when the text was cut before that mark.
const OPEN_ENDS = [
    [/((?:password|passwd|pwd|secret|token|api[_-]?key|signature)\w*[\t-\r ]*[=:][\t-\r ]*)(?:"[^"\n]*|'[^'\n]*)$/gi, '$1' + REDACTED],
    [/(:\/\/)[^\t-\r /@]+$/g, '$1' + REDACTED],
];

// A file also loses `"password": "…"` (JSON, the key and quotes stay) and `password=…`.
const FILE_PATTERNS = [
    ...BEFORE_EMAIL,
    FILE_EMAIL,
    ...AFTER_EMAIL,
    [/("[A-Za-z0-9_.\- ]{0,64}?(?:password|passwd|pwd|token|secret|api[_-]?key|authorization)[A-Za-z0-9_.\- ]{0,64}"[\t-\r ]*:[\t-\r ]*)"[^"\\]*(?:\\[^\n][^"\\]*)*"/gi, '$1"' + REDACTED + '"'],
    [/\b(password|passwd|pwd|token|secret|api[_-]?key)\b([\t-\r ]*[=:][\t-\r ]*)[^\t-\r ]+/gi, '$1$2' + REDACTED],
];

/** Lower-case, every non-alphanumeric removed: the form a key is compared in. */
const normalised = (key) => key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();

/** A key's words, lower-cased and each between spaces: `userPwd`, `user_pwd` and `user-pwd` are all ` user pwd `. */
const words = (key) => ` ${key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/[^A-Za-z0-9]+/g, ' ').trim().toLowerCase()} `;

const credentialHeader = (name) => CREDENTIAL_HEADER.test(normalised(name));

/** The client's own rules: they add to the built-in ones, never replace one. A pattern this sensor cannot read hides every text (`unreadable`), never nothing. */
function compileRules(entries) {
    const rules = { names: [], patterns: [], unreadable: false };
    let kept = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
        const { kind, pattern } = entry ?? {};
        if (kept >= MAX_RULES || typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0') || byteLength(pattern) > MAX_PATTERN_BYTES) {
            continue;
        }
        if (kind === 'field_name' && normalised(pattern).length >= MIN_FIELD_NAME) {
            rules.names.push(normalised(pattern));
            kept++;
        } else if (kind === 'value_pattern') {
            const found = expression(pattern);
            if (found === null) {
                rules.unreadable = true;
            } else if (!new RegExp(found.source, found.flags.replace('g', '')).test('')) {
                rules.patterns.push(found);
            }
            kept++;
        }
    }

    return rules;
}

// Text and bytes (one character each) are turned into each other here, with this context's own functions: an app can patch every method of `Buffer`, and would then see the text or choose the output.
const asBytes = (text) => text.toWellFormed().replace(/[^\0-\x7F]+/g, (run) => unescape(encodeURIComponent(run)));
const byteLength = (text) => asBytes(text).length;

// A whole character; else the start of one that is cut off, or a byte that starts none, each read as one U+FFFD, as Node reads them.
const SEQUENCE = /([\xC2-\xDF][\x80-\xBF]|\xE0[\xA0-\xBF][\x80-\xBF]|[\xE1-\xEC\xEE\xEF][\x80-\xBF]{2}|\xED[\x80-\x9F][\x80-\xBF]|\xF0[\x90-\xBF][\x80-\xBF]{2}|[\xF1-\xF3][\x80-\xBF]{3}|\xF4[\x80-\x8F][\x80-\xBF]{2})|\xE0[\xA0-\xBF]|[\xE1-\xEC\xEE\xEF][\x80-\xBF]|\xED[\x80-\x9F]|\xF0[\x90-\xBF][\x80-\xBF]?|[\xF1-\xF3][\x80-\xBF]{1,2}|\xF4[\x80-\x8F][\x80-\xBF]?|[\x80-\xFF]/g;
const asText = (bytes) => bytes.replace(/[\x80-\xFF]+/g, (run) => run.replace(SEQUENCE, (found, whole) => (whole === undefined ? '\uFFFD' : decodeURIComponent(escape(whole)))));

/** At most `maxBytes` of UTF-8, never half a character, as the bytes the built-in patterns read. */
function cut(text, maxBytes) {
    const bytes = asBytes(text.slice(0, maxBytes));
    let end = Math.min(bytes.length, maxBytes);
    while (end > 0 && end < bytes.length && (bytes.charCodeAt(end) & 0xc0) === 0x80) {
        end--;
    }

    return bytes.slice(0, end);
}

/** Luhn over 13 to 19 digits, spaces or dashes between them allowed: every card number passes it. */
function cardNumber(value) {
    // PHP's trim() also takes NUL.
    const digits = /^[\s\0]*(\d{13,19})[\s\0]*$/.exec(value.replace(/[ -]/g, ''))?.[1];
    if (digits === undefined) {
        return false;
    }
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
        const n = Number(digits[digits.length - 1 - i]) * (i % 2 === 1 ? 2 : 1);
        sum += n > 9 ? n - 9 : n;
    }

    return sum % 10 === 0;
}

const INTEGER_KEY = /^(?:0|-?[1-9]\d{0,18})$/;

/** The first entries' keys, without listing all of a huge list's or object's first. */
function firstKeys(value, list) {
    const keys = [];
    if (list) {
        for (let i = 0; i < Math.min(value.length, MAX_ENTRIES); i++) {
            if (Object.hasOwn(value, i)) {
                keys.push(String(i));
            }
        }

        return keys;
    }
    for (const key in value) {
        if (Object.hasOwn(value, key) && keys.push(key) === MAX_ENTRIES) {
            break;
        }
    }

    return keys;
}

// Made at load, before the app can replace anything.
const sandbox = { context: vm.createContext({}), script: new vm.Script('work()') };

/**
 * Runs `work` for at most `ms`: a regular expression cannot be interrupted any other way. Throws when the time is up. The answer is taken from our own closure, never from `runInContext`, which the app
 * can replace: what comes out was made by `work`, or nothing does.
 */
function guarded(work, ms) {
    let done = false;
    let out;
    sandbox.context.work = () => {
        out = work();
        done = true;
    };
    try {
        sandbox.script.runInContext(sandbox.context, { timeout: Math.max(1, Math.ceil(ms)) });
    } finally {
        sandbox.context.work = null;
    }
    if (!done) {
        throw new Error('the rules did not run');
    }

    return out;
}

function createScrubber({ budgetMs = BUDGET_MS, rules: entries = [] } = {}) {
    const rules = compileRules(entries);
    let deadline = 0;
    let redacted = 0;

    const start = (ms) => {
        deadline = performance.now() + ms;
    };
    const check = () => {
        if (performance.now() > deadline) {
            throw new Error('scrub budget exceeded');
        }
    };
    const apply = (text, patterns) => {
        for (const [pattern, replacement] of patterns) {
            check();
            text = text.replace(pattern, replacement);
        }

        return text;
    };
    const applyRules = (text) => {
        if (rules.unreadable) {
            throw new Error('a rule cannot be read');
        }
        if (rules.patterns.length === 0) {
            return text;
        }

        return guarded(() => rules.patterns.reduce((left, pattern) => left.replace(pattern, REDACTED), text), deadline - performance.now());
    };
    /** A value whose scrub fails is hidden whole and counted; the event is still delivered. `structural` is the built-in rules only, so no client rule changes a file or function name. */
    const redact = (text, maxBytes, structural, message = false, database = false) => {
        try {
            check();
            // Cleaned BEFORE it is cut: cut first, half a secret matches no pattern and stays. Where even the longer piece ends inside the text, its own end is uncertain in the same way: a value whose closing
            // mark lies further on is hidden to the end, and as much as was read ahead is taken off again, but never what stands before the last hidden value.
            const piece = cut(text, maxBytes + CUT_MARGIN);
            let clean = asText(apply(message ? unescaped(databaseValues(piece, check, database)) : piece, PATTERNS));
            clean = asBytes(structural ? clean : applyRules(clean));
            let keep = maxBytes;
            if (text.length > maxBytes + CUT_MARGIN || byteLength(text) > piece.length) {
                clean = apply(clean, OPEN_ENDS);
                const hidden = clean.lastIndexOf(REDACTED);
                keep = Math.min(maxBytes, Math.max(hidden < 0 ? 0 : hidden + REDACTED.length, clean.length - CUT_MARGIN));
            }

            return asText(cut(asText(clean), keep));
        } catch {
            redacted++;

            return REDACTED;
        }
    };

    const sensitive = (name) => {
        const key = normalised(name);

        return rules.names.some((fragment) => key.includes(fragment)) || SENSITIVE_KEY.test(key) || SENSITIVE_HEADER.test(key) || AUTH_SECRET.test(key) || SENSITIVE_WORDS.test(words(name));
    };
    const hides = (name, parent, value) => {
        const names = parent === null || parent === name ? [name] : [name, `${parent} ${name}`];

        return names.some((candidate) => {
            if (candidate.length > MAX_KEY) {
                return true;
            }
            const plain = typeof value === 'string' || Number.isInteger(value);

            // A number too large to hold its digits cannot be checked: under `card` it goes.
            const card = plain && words(candidate).endsWith(' card ') && ((typeof value === 'number' && !Number.isSafeInteger(value)) || cardNumber(String(value)));

            return sensitive(candidate) || ((value === null || typeof value !== 'object') && WHOLE_CARD.test(words(candidate))) || card;
        });
    };

    const walk = (value, depth, parent, structural) => {
        if (performance.now() > deadline) {
            redacted++;

            return REDACTED;
        }
        if (typeof value === 'string') {
            return redact(value, MAX_VALUE_BYTES, structural);
        }
        if (value === null || value === undefined || typeof value === 'boolean') {
            return value ?? null;
        }
        if (typeof value === 'number') {
            return Number.isFinite(value) ? value : null;
        }
        try {
            const list = Array.isArray(value);
            const prototype = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
            if ((!list && prototype !== Object.prototype && prototype !== null) || depth >= MAX_DEPTH) {
                return REDACTED;
            }
            const out = list ? [] : {};
            for (const key of firstKeys(value, list)) {
                const property = Object.getOwnPropertyDescriptor(value, key);
                // A list entry goes by the name of the list that holds it, and so does a key PHP would read as a list position ("0", "10").
                const name = list || INTEGER_KEY.test(key) ? parent : key;
                // A getter is the app's own code: it is never run.
                const item = 'value' in property ? property.value : undefined;
                const clean = !('value' in property) || (name !== null && hides(name, parent, item)) ? REDACTED : walk(item, depth + 1, name, structural);
                Object.defineProperty(out, key, { value: clean, enumerable: true, writable: true, configurable: true });
            }

            return out;
        } catch {
            redacted++;

            return REDACTED;
        }
    };

    const scrub = (value) => {
        start(budgetMs);

        return walk(value, 0, null, false);
    };

    return {
        scrub,
        /** A request's headers, name to value: a header that carries a credential loses its value whatever it looks like. */
        scrubHeaders(headers) {
            const clean = scrub(headers);
            if (clean === null || typeof clean !== 'object') {
                return {};
            }
            for (const name of Object.keys(clean)) {
                if (credentialHeader(name)) {
                    clean[name] = REDACTED;
                }
            }

            return clean;
        },
        /** One free text, such as an error's message. */
        scrubText(text, maxBytes = MAX_MESSAGE_BYTES, database = false) {
            start(budgetMs);
            // Anything but a string is not turned into one: that would run the app's own code.
            if (typeof text !== 'string') {
                redacted++;

                return REDACTED;
            }

            return redact(text, maxBytes, false, true, database);
        },
        /** A file, line, class or function name: the built-in rules only. */
        scrubStructural(value) {
            start(budgetMs);

            return walk(value, 0, null, true);
        },
        /** A whole text file, never cut. It is cleaned or it throws, and then the caller sends nothing. */
        scrubFile(text, fileBudgetMs = FILE_BUDGET_MS) {
            if (typeof text !== 'string' || text.includes('\0') || !text.isWellFormed() || text.length > MAX_FILE_BYTES || byteLength(text) > MAX_FILE_BYTES) {
                throw new Error('file is not text this sensor reads');
            }
            start(fileBudgetMs);

            return guarded(() => applyRules(asText(apply(asBytes(text), FILE_PATTERNS))), fileBudgetMs);
        },
        /** The values hidden whole because cleaning them failed, since the last call. */
        takeRedacted() {
            const count = redacted;
            redacted = 0;

            return count;
        },
    };
}

/** At most `most` of a text, cut between characters: the hub reads nothing of a body that holds half of one. */
const whole = (text, most) => text.slice(0, most).replace(/[\uD800-\uDBFF]$/, '').toWellFormed();

/** The client's patterns this sensor cannot read, for `verify` to name. */
const unreadable = (entries) => entries.map((entry) => entry ?? {}).filter(({ kind, pattern }) => kind === 'value_pattern' && typeof pattern === 'string' && pattern.trim() !== '' && expression(pattern) === null).map(({ pattern }) => pattern);

module.exports = { ESCAPED_JSON, ESCAPED_SPAN, databaseClass, unreadable, REDACTED, createScrubber, credentialHeader, normalised, asBytes, asText, byteLength, whole };
