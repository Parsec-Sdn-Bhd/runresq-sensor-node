'use strict';

// A person's name stands in their home folder's: it becomes `-`, as the PHP sensor writes it, and the rest of the path stays. A path from the app's folder starts with none of these and is never changed: the hub groups by
// it. Held to the other sensors by `personal-data-cases/paths.json`. Pure: no I/O.

// Accounts a system or a host makes, which name no person: they stay, so that an app under one keeps its groups.
const SERVICE = new Set(['node', 'ubuntu', 'ec2-user', 'debian', 'centos', 'admin', 'app', 'deploy', 'deployer', 'forge', 'ploi', 'runcloud', 'envoyer', 'vapor', 'master', 'vagrant', 'nodejs', 'nextjs', 'bitnami', 'webapp', 'site', 'www', 'www-data', 'root', 'Administrator', 'Public', 'Default']);

// Up to the name: what stands before it, what the path starts at (a drive, a share, a system folder) and the folder that holds people.
const HOME = /(?<![\w.~\\/-])((?:file:\/{2,3}|\\\\\?\\)?(\/?[A-Za-z](?::|%3[Aa])|\\\\[^\\/\s]+|\/(?:var|export|data|srv|usr|nfs|volume\d+|mnt\/[a-z]|System\/Volumes\/Data))?[\\/]+(homes|home\d*|Users|USERS|users|Documents and Settings)[\\/]+)/gu;
const DRIVE = /^(?:\/?[A-Za-z](?::|%)|\/mnt\/)/;
// A name with more of the path after it. Windows names hold spaces, commas and brackets, so there it runs to the next separator.
const WINDOWS_NAME = /[^\\/\n"<>|?*:]{1,128}(?=[\\/])/y;
const NAME = /[^\\/\n":,()]{1,64}(?=[\\/])/y;
// Words that join the parts of a name, in any letter case: they count for no word of it, and a name goes on past them.
const PARTICLES = '[Bb][Ii][Nn]|[Bb][Ii][Nn][Tt][Ii]|[Bb][Tt][Ee]|[Bb][Tt]|[Aa][Nn][Aa][Kk]|[Ii][Bb][Nn][Ii]|[Dd][Ee]|[Dd][Ee][Ll]|[Dd][Aa]|[Dd][Oo][Ss]|[Ll][Aa]|[Ll][Ee]|[Vv][Aa][Nn]|[Dd][Ee][Rr]|[Dd][Ee][Nn]|[Vv][Oo][Nn]|[Aa][Ll]|[Ee][Ll]|[Ee]|[Yy]';
const PARTICLE = new RegExp(`^(?:${PARTICLES})$`);
// A name the text ends at: one word, and the capitalised words, the particles or the bracket after it (`John Smith (Acme)`, `Smith, John`, `Nur binti Ali`).
const LAST_NAME = new RegExp(`(?:[^\\\\/\\s"'\`:,()<>|?*;]|'(?=\\p{L}))+(?:,? (?:\\([^\\\\/\\n()]{0,64}\\)|(?:${PARTICLES})(?![\\p{L}\\p{N}_.'-])|\\p{Lu}(?:[\\p{L}.-]|'(?=\\p{L}))*)){0,12}`, 'uy');
// A hidden folder or file directly under the name, or more of a path ending in a file's name.
const FILE_AFTER = /[\\/]+\.[A-Za-z0-9_-]|[\\/]+(?:[^\\/\s"'`:,()]+[\\/]+){0,32}?[^\\/\s"'`:,()]*\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9_\\/-]|\.[A-Za-z0-9])/y;

const at = (pattern, text, from) => {
    pattern.lastIndex = from;

    return pattern.exec(text)?.[0];
};

// In a message a name with more words than this is the text after it: `C:\Users\john was not found, check app/config`.
const MAX_NAME_WORDS = 4;

/**
 * `text` without the name of the home folder the app runs in, wherever it stands: `/home/<name>` with no more of a name after it. Nothing of the path has to follow, and it may hold spaces.
 */
function ownHome(text, root) {
    const found = root.matchAll(HOME).next().value;
    if (found === undefined || found.index !== 0) {
        return text;
    }
    const [all, , base, folder] = found;
    const name = root.slice(all.length).split(/[\\/]/, 1)[0];
    const drive = base !== undefined && DRIVE.test(base);
    if (name === '' || SERVICE.has(name) || (folder === 'users' && !drive)) {
        return text;
    }
    const literal = (part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = all.split(/[\\/]+/).map(literal).join('[\\\\/]+');
    // A path that starts with a separator is read from the first of a run of them only.
    const start = /^[\\/]/.test(all) ? '(?<![\\\\/])' : '';

    return text.replace(new RegExp(`${start}(${parts})${literal(name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, drive ? 'giu' : 'gu'), '$1-');
}

/**
 * `text` without the names of home folders. `path` says that it is a file's path, as a frame gives it. In a message `/home/…` may as well be a route of the app's (`/home/dashboard`): there it counts only where it is
 * clearly a file's.
 */
function nameless(text, path = false) {
    let out = '';
    let from = 0;
    for (const found of text.matchAll(HOME)) {
        const [all, prefix, base, folder] = found;
        const start = found.index + all.length;
        const drive = base !== undefined && DRIVE.test(base);
        if (found.index < from || (folder === 'users' && !drive)) {
            continue;
        }
        let name = at(drive || prefix.includes('\\') ? WINDOWS_NAME : NAME, text, start);
        if (!path && (name === undefined || name.trim().split(/\s+/).filter((word) => !PARTICLE.test(word)).length > MAX_NAME_WORDS)) {
            name = at(LAST_NAME, text, start);
        }
        if (name === undefined || SERVICE.has(name) || SERVICE.has(name.split(/[ ,]/, 1)[0])) {
            continue;
        }
        // A lone `\` starts a class's name as readily as a path.
        const clear = path || base !== undefined || prefix.startsWith('file:') || (!prefix.includes('\\') && !folder.startsWith('home'));
        // An account's name holds no space: with one, what was read is the text after a route.
        if (!clear && (/\s/.test(name) || at(FILE_AFTER, text, start + name.length) === undefined)) {
            continue;
        }
        out += text.slice(from, start) + '-';
        from = start + name.length;
    }

    return out + text.slice(from);
}

module.exports = { nameless, ownHome };
