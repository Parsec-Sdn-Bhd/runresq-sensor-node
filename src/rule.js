'use strict';

// A client's rule is written for PHP's regular expressions (PCRE2, with the `u` flag), where \w \d \s \b are Unicode-aware, `.` stops only at \n and `$` also matches before a last \n. The same text means
// something else in JavaScript, so a rule is read token by token and what PHP means is written out. Whatever is not surely the same here returns null: the sensor then hides every text.

// What the classes hold in PHP, checked against it code point by code point. U+1171E and U+295 were reclassified by a newer Unicode than PHP's.
const WORD = '\\p{L}\\p{N}\\p{Mn}\\p{Pc}\\u{1171E}';
const DIGIT = '\\p{Nd}';
const SPACE = '\\t-\\r\\u{85}\\u{180E}\\p{Z}';
const BLANK = '\\t\\p{Zs}\\u{180E}';
const LINE = '\\n-\\r\\u{85}\\u{2028}\\u{2029}';
const SHORTHAND = { d: DIGIT, w: WORD, s: SPACE, h: BLANK, v: LINE };
const POSIX = {
    alpha: '\\p{L}',
    alnum: '\\p{L}\\p{N}',
    upper: '\\p{Lu}',
    lower: '\\p{Ll}\\u{295}',
    digit: DIGIT,
    space: SPACE,
    blank: BLANK,
    punct: '\\p{P}$+<=>^`|~',
    word: WORD,
    xdigit: '0-9A-Fa-f\\u{FF10}-\\u{FF19}\\u{FF21}-\\u{FF26}\\u{FF41}-\\u{FF46}',
    cntrl: '\\p{Cc}',
    ascii: '\\0-\\x7F',
};
const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const NOT_BOUNDARY = `(?:(?<=[${WORD}])(?=[${WORD}])|(?<![${WORD}])(?![${WORD}]))`;
const CATEGORY = /^(?:L[ultmo]?|M[nce]?|N[dlo]?|P[cdseifo]?|S[mcko]?|Z[slp]?)$/;
const CASED = /^L[ult]$/;
const CONTROL = { t: 9, n: 10, f: 12, r: 13 };

const UNREADABLE = Symbol('unreadable');
const fail = () => {
    throw UNREADABLE;
};
const code = (char) => `\\u{${char.codePointAt(0).toString(16)}}`;
const literal = (char) => (/^[A-Za-z0-9]$/.test(char) ? char : code(char));

/** One character out of `positive`, or out of none of `negated`'s members: what `[...]` and a shorthand such as `\W` become. */
function characterClass(positive, negated, inverted) {
    if (!inverted) {
        const any = [...(positive ? [`[${positive}]`] : []), ...negated.map((set) => `[^${set}]`)];

        return any.length === 1 ? any[0] : `(?:${any.join('|')})`;
    }
    if (negated.length === 0) {
        return `[^${positive}]`;
    }
    const all = negated.map((set) => `[${set}]`);
    const last = all.pop();

    return `(?:${positive ? `(?![${positive}])` : ''}${all.map((set) => `(?=${set})`).join('')}${last})`;
}

/** The escape at `source[at]` (the character after the backslash): `{ char }` for one character, `{ set, negated }` for a class, or unreadable. */
function escape(source, at, caseless) {
    const letter = source[at] ?? fail();
    if (!/^[A-Za-z0-9]$/.test(letter)) {
        const char = String.fromCodePoint(source.codePointAt(at));

        return { char, end: at + char.length };
    }
    if (letter in CONTROL) {
        return { char: String.fromCharCode(CONTROL[letter]), end: at + 1 };
    }
    const lower = letter.toLowerCase();
    if (Object.hasOwn(SHORTHAND, lower)) {
        return { set: SHORTHAND[lower], negated: letter !== lower, end: at + 1 };
    }
    const rest = source.slice(at + 1);
    if (letter === 'x') {
        const hex = /^(?:\{([0-9A-Fa-f]{1,6})\}|([0-9A-Fa-f]{2}))/.exec(rest) ?? fail();
        const point = parseInt(hex[1] ?? hex[2], 16);
        if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
            fail();
        }

        return { char: String.fromCodePoint(point), end: at + 1 + hex[0].length };
    }
    if (lower === 'p') {
        const found = /^(?:\{([A-Za-z]{1,2})\}|([LMNPSZ]))/.exec(rest) ?? fail();
        const name = found[1] ?? found[2];
        if (!CATEGORY.test(name) || (caseless && CASED.test(name))) {
            fail();
        }

        return { set: `\\p{${name}}`, negated: letter === 'P', end: at + 1 + found[0].length };
    }

    return fail();
}

/** The `[...]` that starts at `source[at]`. */
function bracket(source, at, caseless) {
    let next = at + 1;
    const inverted = source[next] === '^';
    next += inverted ? 1 : 0;
    // PHP reads a first `]` as itself and refuses `[:digit:]` outside a class; JavaScript does neither.
    if (source[next] === ']' || /^\[:\^?[a-z]+:\]/.test(source.slice(at))) {
        fail();
    }
    const items = [];
    while (source[next] !== ']') {
        const char = source[next] === undefined ? fail() : String.fromCodePoint(source.codePointAt(next));
        if (char === '[' && ':.='.includes(source[next + 1] ?? ' ')) {
            const posix = /^\[:(\^?)([a-z]+):\]/.exec(source.slice(next)) ?? fail();
            const [whole, not, name] = posix;
            if (!Object.hasOwn(POSIX, name) || (caseless && (name === 'upper' || name === 'lower'))) {
                fail();
            }
            items.push({ set: POSIX[name], negated: not === '^' });
            next += whole.length;
        } else if (char === '\\') {
            const found = escape(source, next + 1, caseless);
            items.push(found);
            next = found.end;
        } else {
            items.push({ char, bare: true });
            next += char.length;
        }
    }

    let positive = '';
    const negated = [];
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const dash = items[i + 1];
        if (dash?.char === '-' && dash.bare && items[i + 2] !== undefined) {
            const to = items[i + 2];
            if (item.char === undefined || to.char === undefined) {
                fail();
            }
            positive += `${code(item.char)}-${code(to.char)}`;
            i += 2;
        } else if (item.char !== undefined) {
            positive += code(item.char);
        } else if (item.negated) {
            negated.push(item.set);
        } else {
            positive += item.set;
        }
    }

    return { text: characterClass(positive, negated, inverted), end: next + 1 };
}

/** PHP's pattern as JavaScript source. Throws `UNREADABLE`. */
function translate(source, caseless) {
    const flags = caseless ? 'iu' : 'u';
    const groups = [];
    let out = '';
    let at = 0;
    while (at < source.length) {
        const char = String.fromCodePoint(source.codePointAt(at));
        let closed = null;
        if (char === '\\' && (source[at + 1] === 'b' || source[at + 1] === 'B')) {
            out += source[at + 1] === 'b' ? BOUNDARY : NOT_BOUNDARY;
            at += 2;
        } else if (char === '\\') {
            const found = escape(source, at + 1, caseless);
            out += found.char !== undefined ? literal(found.char) : characterClass(found.negated ? '' : found.set, found.negated ? [found.set] : [], false);
            at = found.end;
        } else if (char === '[') {
            const found = bracket(source, at, caseless);
            out += found.text;
            at = found.end;
        } else if (char === '(') {
            // `(*VERB)`, inline flags, atomic groups and the rest are not read.
            const open = /^\((?:\?(?::|=|!|<=|<!|<[A-Za-z_]\w*>)|(?![?*]))/.exec(source.slice(at)) ?? fail();
            groups.push(out.length);
            out += open[0];
            at += open[0].length;
        } else if (char === ')') {
            closed = groups.pop() ?? fail();
            out += ')';
            at += 1;
        } else if ('*+?{'.includes(char)) {
            fail();
        } else {
            out += char === '.' ? '[^\\n]' : char === '$' ? '(?=\\n?$)' : char === '^' || char === '|' ? char : literal(char);
            at += char.length;
        }
        const quantifier = /^(?:[*+?]|\{\d+(?:,\d*)?\})\??/.exec(source.slice(at));
        if (quantifier) {
            // The two engines repeat a group that can match nothing differently.
            if (closed !== null && new RegExp(`^(?:${out.slice(closed)})$`, flags).test('')) {
                fail();
            }
            out += quantifier[0];
            at += quantifier[0].length;
        }
    }

    return out;
}

/** The rule as a global JavaScript expression that finds at least what PHP finds, or null when it cannot be read. */
function expression(pattern) {
    const caseless = pattern.startsWith('(?i)');
    try {
        return new RegExp(translate(caseless ? pattern.slice(4) : pattern, caseless), caseless ? 'giu' : 'gu');
    } catch {
        return null;
    }
}

module.exports = { expression };
