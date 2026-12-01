/*******************************************************************************

    uBlock Origin - a comprehensive, efficient content blocker
    Copyright (C) 2014-present Raymond Hill

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see {http://www.gnu.org/licenses/}.

    Home: https://github.com/gorhill/uBlock
*/

// Translate uBO's DNR output into native WebKit content-blocker rule lists.
//
// Safari has no blocking webRequest API: no extension code can sit in the
// request path. The fastest possible blocking on Safari is WebKit's own
// content-blocker engine, which compiles rule lists into bytecode (DFA) and
// evaluates it in-process with zero IPC and zero JavaScript. uBO keeps doing
// what it does best -- parsing and compiling filter lists, keeping them
// up to date -- and this module turns the result into the format WebKit
// compiles natively.
//
// This module is pure: no browser APIs, no globals. It runs unmodified in
// the extension background page and in Node.js (for tests and benchmarks).
//
// Reference for the target format:
// https://developer.apple.com/documentation/safariservices/creating-a-content-blocker

/******************************************************************************/

// Hard limit enforced by Safari per content-blocker extension.
export const WEBKIT_MAX_RULES_PER_LIST = 150000;

// Headroom below the hard limit: very large lists near the limit have been
// reported to fail compilation for memory reasons.
export const DEFAULT_SHARD_CAPACITY = 140000;

// Number of content-blocker extensions bundled in the native app. Must match
// `UBO_SHARD_COUNT` in platform/safari/xcode/project.yml.
export const DEFAULT_SHARD_COUNT = 4;

// A shard target should be filled well below capacity, so that list updates
// rarely force a re-balancing of all shards.
const SHARD_FILL_RATIO = 0.6;

// Safari requires at least one rule in a list.
export const PLACEHOLDER_RULE = Object.freeze({
    trigger: { 'url-filter': '^ubo-placeholder:' },
    action: { type: 'block' },
});

/******************************************************************************/

const DNR_TO_WEBKIT_TYPES = {
    main_frame: [ 'top-document' ],
    sub_frame: [ 'child-document' ],
    stylesheet: [ 'style-sheet' ],
    script: [ 'script' ],
    image: [ 'image' ],
    font: [ 'font' ],
    object: [ 'other' ],
    xmlhttprequest: [ 'fetch' ],
    ping: [ 'ping' ],
    csp_report: [ 'ping' ],
    media: [ 'media' ],
    websocket: [ 'websocket' ],
    webtransport: [ 'other' ],
    webbundle: [ 'other' ],
    other: [ 'other', 'svg-document' ],
    // Not a DNR type: uBO emits it for `$popup` filters. WebKit supports it
    // natively.
    popup: [ 'popup' ],
};

const ALL_DNR_TYPES = Object.keys(DNR_TO_WEBKIT_TYPES).filter(a => a !== 'popup');

// DNR: when no resource types are specified, a rule matches every type
// except `main_frame`.
const DEFAULT_DNR_TYPES = ALL_DNR_TYPES.filter(a => a !== 'main_frame');

const webkitTypesFromDnr = dnrTypes => {
    const out = new Set();
    for ( const type of dnrTypes ) {
        const wktypes = DNR_TO_WEBKIT_TYPES[type];
        if ( wktypes === undefined ) { continue; }
        for ( const t of wktypes ) { out.add(t); }
    }
    return Array.from(out).sort();
};

const DEFAULT_WEBKIT_TYPES = webkitTypesFromDnr(DEFAULT_DNR_TYPES);

/******************************************************************************/

// URL separator as per ABP/uBO syntax: anything but a letter, a digit, or
// one of `_-.%`. WebKit's regex dialect has no alternation, so the
// "or end of URL" half of the separator semantic is handled by emitting an
// extra `$`-anchored variant where it matters.
const SEPARATOR = '[^a-zA-Z0-9_.%-]';

const HOSTNAME_ANCHOR = '^[^:]+://([^/:]+\\.)?';

const reRegexSpecial = /[.+?^${}()|[\]\\]/g;
const reNonAscii = /[^\x20-\x7e]/;

const escapeRegex = s => s.replace(reRegexSpecial, '\\$&');

const hostnameRegex = hn => `${HOSTNAME_ANCHOR}${escapeRegex(hn)}[:/]`;

// Remove redundant leading/trailing `.*`: WebKit url-filter is a search, not
// a full match, and redundant wildcards inflate the compiled DFA.
const trimWildcards = re => {
    let out = re;
    while ( out.startsWith('.*') ) { out = out.slice(2); }
    while ( out.endsWith('.*') && out.endsWith('\\.*') === false ) {
        out = out.slice(0, -2);
    }
    return out === '' ? '.*' : out;
};

// Returns an array of WebKit url-filter regexes, or undefined if the
// pattern can't be expressed.
export function urlFilterToRegexes(urlFilter) {
    if ( typeof urlFilter !== 'string' || urlFilter === '' ) {
        return [ '.*' ];
    }
    if ( reNonAscii.test(urlFilter) ) { return; }
    let s = urlFilter;
    let prefix = '';
    if ( s.startsWith('||') ) {
        prefix = HOSTNAME_ANCHOR;
        s = s.slice(2);
    } else if ( s.startsWith('|') ) {
        prefix = '^';
        s = s.slice(1);
    }
    let endAnchor = false;
    if ( s.endsWith('|') ) {
        endAnchor = true;
        s = s.slice(0, -1);
    }
    let body = '';
    for ( const c of s ) {
        if ( c === '*' ) {
            body += '.*';
        } else if ( c === '^' ) {
            body += SEPARATOR;
        } else {
            body += escapeRegex(c);
        }
    }
    const out = [];
    const main = prefix + body + (endAnchor ? '$' : '');
    out.push(prefix === '' ? trimWildcards(main) : main.replace(/(?:\.\*)+$/, ''));
    // Trailing `^` also matches end-of-URL. Not needed when it immediately
    // follows a plain hostname: a URL always has a `/` after its hostname.
    if ( endAnchor === false && s.endsWith('^') ) {
        const isPlainHostname = prefix === HOSTNAME_ANCHOR &&
            /^[a-z0-9.-]+\^$/i.test(s);
        if ( isPlainHostname === false ) {
            out.push(prefix + body.slice(0, -SEPARATOR.length) + '$');
        }
    }
    return out;
}

/******************************************************************************/

// Translate a JS/RE2 regex into WebKit's restricted dialect: no
// alternation, no counted repetition, no shorthand classes, no
// lookaround, no backreferences. Alternations and counted repetitions are
// expanded when the expansion stays small. Returns an array of regexes, or
// undefined when the regex can't be expressed.

const MAX_REGEX_EXPANSION = 16;
const MAX_OPTIONAL_REPEAT = 32;
const MAX_REPEAT = 256;

const CLASS_SHORTHANDS = {
    d: '0-9',
    w: 'a-zA-Z0-9_',
};

class RegexTranslator {
    constructor(source) {
        this.s = source;
        this.i = 0;
    }
    fail() {
        throw new Error('unsupported');
    }
    // Returns an array of alternatives
    parseAlternation(depth) {
        const alternatives = [];
        for (;;) {
            const seq = this.parseSequence(depth);
            for ( const alt of seq ) { alternatives.push(alt); }
            if ( alternatives.length > MAX_REGEX_EXPANSION ) { this.fail(); }
            if ( this.s[this.i] !== '|' ) { break; }
            this.i += 1;
        }
        return alternatives;
    }
    // Returns an array of alternatives for a concatenation
    parseSequence(depth) {
        let results = [ '' ];
        const s = this.s;
        while ( this.i < s.length ) {
            const c = s[this.i];
            if ( c === '|' ) { break; }
            if ( c === ')' ) {
                if ( depth === 0 ) { this.fail(); }
                break;
            }
            let atoms; // array of alternatives for this atom
            let groupable = false;
            if ( c === '(' ) {
                this.i += 1;
                if ( s[this.i] === '?' ) {
                    if ( s[this.i+1] !== ':' ) { this.fail(); } // lookaround
                    this.i += 2;
                }
                atoms = this.parseAlternation(depth + 1);
                if ( s[this.i] !== ')' ) { this.fail(); }
                this.i += 1;
                groupable = true;
            } else if ( c === '[' ) {
                atoms = [ this.parseClass() ];
            } else if ( c === '\\' ) {
                atoms = [ this.parseEscape() ];
            } else if ( c === '^' ) {
                if ( this.i !== 0 ) { this.fail(); }
                this.i += 1;
                atoms = [ '^' ];
            } else if ( c === '$' ) {
                if ( this.i !== s.length - 1 ) { this.fail(); }
                this.i += 1;
                atoms = [ '$' ];
            } else if ( c === '*' || c === '+' || c === '?' || c === '{' ) {
                this.fail();
            } else {
                if ( reNonAscii.test(c) ) { this.fail(); }
                this.i += 1;
                atoms = [ c === '.' ? '.' : escapeRegex(c) ];
            }
            atoms = this.applyQuantifier(atoms, groupable);
            const next = [];
            for ( const r of results ) {
                for ( const a of atoms ) {
                    next.push(r + a);
                    if ( next.length > MAX_REGEX_EXPANSION ) { this.fail(); }
                }
            }
            results = next;
        }
        return results;
    }
    applyQuantifier(atoms, groupable) {
        const s = this.s;
        const c = s[this.i];
        const wrap = a => groupable ? `(${a})` : a;
        if ( c === '*' || c === '+' || c === '?' ) {
            this.i += 1;
            if ( s[this.i] === '?' ) { this.i += 1; } // lazy: same match set
            if ( atoms.length === 1 ) { return [ wrap(atoms[0]) + c ]; }
            if ( c === '?' ) { return [ ...atoms, '' ]; }
            this.fail();
        }
        if ( c !== '{' ) { return atoms; }
        const match = /^\{(\d+)(,(\d*))?\}\??/.exec(s.slice(this.i));
        if ( match === null ) { this.fail(); }
        this.i += match[0].length;
        if ( atoms.length !== 1 ) { this.fail(); }
        const min = parseInt(match[1], 10);
        const max = match[2] === undefined
            ? min
            : match[3] === '' ? Infinity : parseInt(match[3], 10);
        if ( min > MAX_REPEAT || max < min ) { this.fail(); }
        if ( max !== Infinity && (max - min) > MAX_OPTIONAL_REPEAT ) { this.fail(); }
        const a = wrap(atoms[0]);
        let out = a.repeat(min);
        if ( max === Infinity ) {
            out = min === 0 ? `${a}*` : a.repeat(min - 1) + `${a}+`;
        } else {
            out += `${a}?`.repeat(max - min);
        }
        return [ out ];
    }
    parseEscape() {
        const s = this.s;
        const c = s[this.i+1];
        if ( c === undefined ) { this.fail(); }
        this.i += 2;
        // A trailing word boundary can only narrow the match set of what
        // precedes it: dropping it is a safe, minimal broadening.
        if ( c === 'b' && this.i === s.length ) { return ''; }
        if ( CLASS_SHORTHANDS[c] ) { return `[${CLASS_SHORTHANDS[c]}]`; }
        if ( c === 'D' || c === 'W' ) { return `[^${CLASS_SHORTHANDS[c.toLowerCase()]}]`; }
        if ( /[.+*?^${}()|[\]\\/-]/.test(c) ) {
            return c === '/' || c === '-' ? c : `\\${c}`;
        }
        // \b, \s, \n, \x.., \u...., backreferences, etc.
        this.fail();
    }
    parseClass() {
        const s = this.s;
        let out = '[';
        this.i += 1;
        if ( s[this.i] === '^' ) {
            out += '^';
            this.i += 1;
        }
        let first = true;
        while ( this.i < s.length ) {
            const c = s[this.i];
            if ( c === ']' && first === false ) {
                this.i += 1;
                return out + ']';
            }
            first = false;
            if ( c === '\\' ) {
                const d = s[this.i+1];
                this.i += 2;
                if ( CLASS_SHORTHANDS[d] ) {
                    out += CLASS_SHORTHANDS[d];
                } else if ( d === '/' ) {
                    out += '/';
                } else if ( d !== undefined && /[\]\\^.\-[]/.test(d) ) {
                    out += `\\${d}`;
                } else {
                    this.fail();
                }
                continue;
            }
            if ( reNonAscii.test(c) ) { this.fail(); }
            out += c;
            this.i += 1;
        }
        this.fail();
    }
}

export function regexFilterToRegexes(regex) {
    if ( typeof regex !== 'string' || regex === '' ) { return; }
    try {
        const translator = new RegexTranslator(regex);
        const out = translator.parseAlternation(0);
        if ( translator.i !== regex.length ) { return; }
        return Array.from(new Set(out.map(a => trimWildcards(a))));
    } catch {
    }
}

/******************************************************************************/

const toDomainList = domains => domains.map(a => `*${a.toLowerCase()}`);

// WebKit domain lists accept lowercase ASCII hostnames only (no IPv6
// literals, no wildcards other than the leading `*`).
const isValidDomain = hn => /^[a-z0-9.-]+$/i.test(hn);

// Rule entries have a sort key derived from DNR priority semantics:
//   higher priority wins; at equal priority, allow wins over block.
// WebKit semantic: rules are evaluated in order, `ignore-previous-rules`
// cancels the actions of rules *before* it.
// Hence: sort ascending by (priority, kind), where kind of allow-like
// rules ranks above block-like rules.
const KIND_BLOCK = 0;
const KIND_IGNORE = 1;

const sortKeyOf = (priority, kind) => (priority || 1) * 4 + kind;

/******************************************************************************/

// Convert a single DNR rule. Returns:
//   { entries: [ { sortKey, rules, replicated, front } ], dnr: rule|undefined }
// or { error: string }
//
// `replicated` entries are `ignore-previous-rules` entries which must be
// present in every shard: WebKit scopes `ignore-previous-rules` to the list
// it belongs to.
// `front` entries are self-contained block+exception pairs which are placed
// at the top of a shard so that their exception can't cancel unrelated
// rules.

export function convertDnrRule(rule, options = {}) {
    if ( rule._error ) { return { error: rule._error.join('; ') }; }
    const { action = {}, condition = {} } = rule;
    const priority = rule.priority || 1;

    let kind;
    let wkaction;
    let viaDNR = false;
    switch ( action.type ) {
    case 'block':
        kind = KIND_BLOCK;
        wkaction = { type: 'block' };
        break;
    case 'upgradeScheme':
        kind = KIND_BLOCK;
        wkaction = { type: 'make-https' };
        break;
    case 'allow':
        kind = KIND_IGNORE;
        wkaction = { type: 'ignore-previous-rules' };
        break;
    case 'allowAllRequests':
        return convertAllowAllRequests(rule);
    case 'redirect': {
        const isTransform = action.redirect?.transform !== undefined;
        if ( options.redirectViaDNR ) {
            // The redirect is done natively by Safari's DNR engine: the
            // content blocker must step aside for the same requests.
            kind = KIND_IGNORE;
            wkaction = { type: 'ignore-previous-rules' };
            viaDNR = true;
            // A removeparam does not imply blocking: nothing to cancel
            if ( isTransform ) {
                return { entries: [], dnr: rule };
            }
            break;
        }
        // No native redirect available. uBO's DNR compiler normalizes
        // `redirect=` (block + redirect) into a redirect rule with the block
        // implied, so the closest native behavior is to block. A
        // `removeparam=` does not imply blocking.
        if ( isTransform ) {
            return { error: 'removeparam not supported without DNR' };
        }
        kind = KIND_BLOCK;
        wkaction = { type: 'block' };
        break;
    }
    default:
        return { error: `unsupported action: ${action.type}` };
    }

    // Conditions which can't be expressed
    const isAllowLike = kind === KIND_IGNORE;
    for ( const prop of [
        'requestMethods', 'excludedRequestMethods', 'tabIds', 'excludedTabIds',
        'responseHeaders', 'excludedResponseHeaders',
        'requestHeaders', 'excludedRequestHeaders',
        'topDomains', 'excludedTopDomains',
    ] ) {
        if ( condition[prop] === undefined ) { continue; }
        // Dropping a condition from an exception makes it broader, which
        // is preferable to page breakage; dropping it from a block rule
        // would make it overblock.
        if ( isAllowLike && /Methods$/.test(prop) ) { continue; }
        return { error: `unsupported condition: ${prop}` };
    }

    // url-filter(s)
    let regexes;
    const requestDomains = condition.requestDomains;
    let anchored = false;
    if ( condition.regexFilter !== undefined ) {
        regexes = regexFilterToRegexes(condition.regexFilter);
        // A regex anchored at the start of the URL already constrains the
        // hostname; uBO's `requestDomains` is then a narrowing hint.
        anchored = condition.regexFilter.startsWith('^');
    } else {
        regexes = urlFilterToRegexes(condition.urlFilter);
        anchored = typeof condition.urlFilter === 'string' &&
            condition.urlFilter.startsWith('|');
    }
    if ( regexes === undefined ) {
        return { error: 'pattern not expressible in WebKit regex dialect' };
    }
    if ( requestDomains !== undefined ) {
        const hostAnchored = anchored;
        if ( hostAnchored === false ) {
            const combined = [];
            for ( const hn of requestDomains ) {
                if ( isValidDomain(hn) === false ) { continue; }
                const hnre = hostnameRegex(hn);
                for ( const re of regexes ) {
                    combined.push(re === '.*' ? hnre : `${hnre}.*${re}`);
                }
            }
            regexes = combined;
        }
    }
    if ( regexes.length === 0 ) { return { error: 'no valid pattern' }; }

    // Trigger fields shared by all url-filters
    const base = {};
    if ( condition.isUrlFilterCaseSensitive ) {
        base['url-filter-is-case-sensitive'] = true;
    }
    let dnrTypes;
    if ( Array.isArray(condition.resourceTypes) ) {
        dnrTypes = condition.resourceTypes;
    } else if ( Array.isArray(condition.excludedResourceTypes) ) {
        const excluded = new Set(condition.excludedResourceTypes);
        dnrTypes = ALL_DNR_TYPES.filter(a => excluded.has(a) === false);
    } else {
        dnrTypes = DEFAULT_DNR_TYPES;
    }
    const wktypes = webkitTypesFromDnr(dnrTypes);
    if ( wktypes.length === 0 ) { return { error: 'no supported resource type' }; }
    // Always explicit: an absent resource-type in WebKit would also match
    // top-level documents, which DNR does not by default.
    base['resource-type'] = wktypes;
    if ( condition.domainType === 'firstParty' ) {
        base['load-type'] = [ 'first-party' ];
    } else if ( condition.domainType === 'thirdParty' ) {
        base['load-type'] = [ 'third-party' ];
    }

    const initiators = (condition.initiatorDomains || []).filter(isValidDomain);
    const excludedInitiators = (condition.excludedInitiatorDomains || []).filter(isValidDomain);
    if ( condition.initiatorDomains && initiators.length === 0 ) {
        return { error: 'no valid initiator domain' };
    }
    const excludedRequests = (condition.excludedRequestDomains || []).filter(isValidDomain);

    const mainRules = [];
    for ( const re of regexes ) {
        const trigger = Object.assign({ 'url-filter': re }, base);
        if ( initiators.length !== 0 ) {
            trigger['if-domain'] = toDomainList(initiators);
        } else if ( excludedInitiators.length !== 0 ) {
            trigger['unless-domain'] = toDomainList(excludedInitiators);
        }
        mainRules.push({ trigger, action: wkaction });
    }

    // Exceptions within the rule itself: these need `ignore-previous-rules`
    // scoped to the rule, emitted right after it.
    const scopedExceptions = [];
    if ( initiators.length !== 0 && excludedInitiators.length !== 0 ) {
        for ( const rule of mainRules ) {
            const trigger = Object.assign({}, rule.trigger);
            delete trigger['if-domain'];
            trigger['if-domain'] = toDomainList(excludedInitiators);
            scopedExceptions.push({ trigger, action: { type: 'ignore-previous-rules' } });
        }
    }
    for ( const hn of excludedRequests ) {
        const trigger = Object.assign({}, base, { 'url-filter': hostnameRegex(hn) });
        if ( initiators.length !== 0 ) {
            trigger['if-domain'] = toDomainList(initiators);
        }
        scopedExceptions.push({ trigger, action: { type: 'ignore-previous-rules' } });
    }

    const sortKey = sortKeyOf(priority, kind);
    const out = { entries: [] };
    if ( viaDNR ) { out.dnr = rule; }
    if ( scopedExceptions.length !== 0 ) {
        if ( kind === KIND_IGNORE ) {
            // An exception with its own exceptions: can't be expressed
            // without cancelling unrelated rules, keep the broader exception.
            out.entries.push({ sortKey, rules: mainRules, replicated: true });
        } else {
            out.entries.push({
                sortKey,
                rules: [ ...mainRules, ...scopedExceptions ],
                front: true,
            });
        }
        return out;
    }
    // One entry per rule: each one can then be placed independently, which
    // keeps shards balanced and assignment stable across list updates.
    for ( const rule of mainRules ) {
        out.entries.push({
            sortKey,
            rules: [ rule ],
            replicated: kind === KIND_IGNORE,
        });
    }
    return out;
}

function convertAllowAllRequests(rule) {
    const { condition = {} } = rule;
    const hostnames = [];
    if ( Array.isArray(condition.requestDomains) ) {
        hostnames.push(...condition.requestDomains);
    } else {
        const match = /^\|\|([a-z0-9.-]+)[\^/]?$/i.exec(condition.urlFilter || '');
        if ( match === null ) {
            return { error: 'allowAllRequests: unsupported pattern' };
        }
        hostnames.push(match[1]);
    }
    const domains = hostnames.filter(isValidDomain);
    if ( domains.length === 0 ) { return { error: 'allowAllRequests: no domain' }; }
    return {
        entries: [ {
            sortKey: sortKeyOf(rule.priority, KIND_IGNORE),
            rules: [ {
                trigger: { 'url-filter': '.*', 'if-domain': toDomainList(domains) },
                action: { type: 'ignore-previous-rules' },
            } ],
            replicated: true,
        } ],
    };
}

/******************************************************************************/

// Merge rules which differ only by their `if-domain` list: fewer rules,
// smaller compiled bytecode, faster compilation.

function mergeEntries(entries) {
    const out = [];
    const mergeable = new Map();
    for ( const entry of entries ) {
        if ( entry.front || entry.rules.length !== 1 ) {
            out.push(entry);
            continue;
        }
        const rule = entry.rules[0];
        const domains = rule.trigger['if-domain'];
        if ( domains === undefined ) {
            out.push(entry);
            continue;
        }
        const trigger = Object.assign({}, rule.trigger);
        delete trigger['if-domain'];
        const key = `${entry.sortKey}\n${entry.replicated ? 1 : 0}\n` +
            `${JSON.stringify(trigger)}\n${JSON.stringify(rule.action)}`;
        const existing = mergeable.get(key);
        if ( existing === undefined ) {
            const copy = {
                sortKey: entry.sortKey,
                replicated: entry.replicated,
                rules: [ { trigger: rule.trigger, action: rule.action } ],
            };
            copy.rules[0].trigger = Object.assign({}, rule.trigger, {
                'if-domain': domains.slice(),
            });
            mergeable.set(key, copy);
            out.push(copy);
            continue;
        }
        const target = existing.rules[0].trigger['if-domain'];
        for ( const d of domains ) {
            if ( target.includes(d) === false ) { target.push(d); }
        }
    }
    return out;
}

function dedupEntries(entries) {
    const seen = new Set();
    const out = [];
    for ( const entry of entries ) {
        const key = `${entry.sortKey}\n${entry.replicated ? 1 : 0}\n` +
            `${entry.front ? 1 : 0}\n${JSON.stringify(entry.rules)}`;
        if ( seen.has(key) ) { continue; }
        seen.add(key);
        out.push(entry);
    }
    return out;
}

/******************************************************************************/

// FNV-1a: stable assignment of rules to shards, so that a small change in
// filter lists results in a small number of shards to recompile.
function fnv1a(s) {
    let h = 0x811c9dc5;
    for ( let i = 0; i < s.length; i++ ) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

/******************************************************************************/

// Rules derived from user state: trusted sites and dynamic filtering rules.
// These are appended to every shard, after the static rules, which matches
// uBO's precedence: dynamic filtering overrides static filtering, and
// trusted sites override everything.

const DYNAMIC_TYPE_MAP = {
    '*': { types: DEFAULT_WEBKIT_TYPES },
    '3p': { types: DEFAULT_WEBKIT_TYPES, loadType: 'third-party' },
    'image': { types: [ 'image' ] },
    '1p-script': { types: [ 'script' ], loadType: 'first-party' },
    '3p-script': { types: [ 'script' ], loadType: 'third-party' },
    '3p-frame': { types: [ 'child-document' ], loadType: 'third-party' },
};

export function tailRulesFromUserState(details = {}) {
    const { trustedSiteDirectives = [], dynamicRules = [] } = details;
    const out = [];

    // Dynamic filtering: "src des type action"
    const parsed = [];
    for ( const line of dynamicRules ) {
        const fields = line.trim().split(/\s+/);
        if ( fields.length !== 4 ) { continue; }
        const [ src, des, type, action ] = fields;
        if ( DYNAMIC_TYPE_MAP[type] === undefined ) { continue; }
        if ( des !== '*' && type !== '*' ) { continue; }
        if ( src !== '*' && isValidDomain(src) === false ) { continue; }
        if ( des !== '*' && isValidDomain(des) === false ) { continue; }
        if ( /^(block|allow|noop)$/.test(action) === false ) { continue; }
        parsed.push({ src, des, type, action });
    }
    // uBO precedence: site+host > host > site+type > type. Emit least
    // specific first, since later rules win in WebKit.
    const specificity = r => (r.des !== '*' ? 2 : 0) + (r.src !== '*' ? 1 : 0);
    parsed.sort((a, b) => specificity(a) - specificity(b));
    // `noop` defers to static filtering: express it as an exclusion of the
    // less specific global dynamic `block` rule it overrides.
    const exclusions = new Map();
    for ( const r of parsed ) {
        if ( r.action === 'block' || r.src === '*' ) { continue; }
        const key = `${r.des} ${r.type}`;
        const list = exclusions.get(key) ?? [];
        list.push(r.src);
        exclusions.set(key, list);
    }
    for ( const r of parsed ) {
        if ( r.action === 'noop' ) { continue; }
        const { types, loadType } = DYNAMIC_TYPE_MAP[r.type];
        const trigger = {
            'url-filter': r.des === '*' ? '.*' : hostnameRegex(r.des),
            'resource-type': types,
        };
        if ( loadType ) { trigger['load-type'] = [ loadType ]; }
        if ( r.src !== '*' ) {
            trigger['if-domain'] = [ `*${r.src}` ];
        } else if ( r.action === 'block' ) {
            const excluded = exclusions.get(`${r.des} ${r.type}`);
            if ( excluded ) {
                trigger['unless-domain'] = excluded.map(a => `*${a}`);
            }
        }
        out.push({
            trigger,
            action: { type: r.action === 'block' ? 'block' : 'ignore-previous-rules' },
        });
    }

    // Trusted sites: hostname-based directives only
    const trusted = new Set();
    for ( const directive of trustedSiteDirectives ) {
        const hn = directive.trim().toLowerCase();
        if ( hn === '' || hn.startsWith('#') ) { continue; }
        if ( /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hn) === false ) { continue; }
        trusted.add(`*${hn}`);
    }
    if ( trusted.size !== 0 ) {
        out.push({
            trigger: { 'url-filter': '.*', 'if-domain': Array.from(trusted).sort() },
            action: { type: 'ignore-previous-rules' },
        });
    }
    return out;
}

/******************************************************************************/

// Main entry point.
//
// Input: DNR ruleset as produced by uBO's `dnrRulesetFromRawLists()`.
// Output:
//   shards: array of `shardCount` arrays of WebKit rules
//   dnrRules: rules to be enforced by Safari's DNR engine (redirects)
//   stats

export function webkitShardsFromDnr(dnrRuleset, options = {}) {
    const {
        shardCount = DEFAULT_SHARD_COUNT,
        shardCapacity = DEFAULT_SHARD_CAPACITY,
        redirectViaDNR = false,
        tailRules = [],
    } = options;

    const stats = {
        dnrRuleCount: 0,
        rejected: 0,
        rejectedReasons: {},
        webkitRuleCount: 0,
        replicatedRuleCount: 0,
        droppedForCapacity: 0,
        dnrRedirectCount: 0,
    };

    let entries = [];
    const dnrRules = [];
    for ( const rule of dnrRuleset ) {
        stats.dnrRuleCount += 1;
        const result = convertDnrRule(rule, { redirectViaDNR });
        if ( result.error ) {
            stats.rejected += 1;
            const reason = result.error.replace(/:.*$/, '');
            stats.rejectedReasons[reason] = (stats.rejectedReasons[reason] || 0) + 1;
            continue;
        }
        if ( result.dnr ) { dnrRules.push(result.dnr); }
        for ( const entry of result.entries ) { entries.push(entry); }
    }
    stats.dnrRedirectCount = dnrRules.length;

    entries = dedupEntries(mergeEntries(entries));

    const front = [];
    const ordered = [];
    for ( const entry of entries ) {
        (entry.front ? front : ordered).push(entry);
    }
    // Stable sort
    ordered.sort((a, b) => a.sortKey - b.sortKey);

    let replicatedCount = tailRules.length;
    let distributedCount = 0;
    for ( const entry of entries ) {
        if ( entry.replicated ) {
            replicatedCount += entry.rules.length;
        } else {
            distributedCount += entry.rules.length;
        }
    }
    stats.replicatedRuleCount = replicatedCount;

    const capacity = Math.max(0, shardCapacity - replicatedCount);
    if ( capacity === 0 ) {
        throw new Error('Exception rules alone exceed shard capacity');
    }
    const activeShardCount = Math.min(
        shardCount,
        Math.max(1, Math.ceil(distributedCount / (capacity * SHARD_FILL_RATIO)))
    );

    // Assign non-replicated entries to shards
    const shardSizes = new Array(shardCount).fill(0);
    const assign = entry => {
        const n = entry.rules.length;
        const preferred = fnv1a(JSON.stringify(entry.rules[0].trigger)) % activeShardCount;
        for ( let i = 0; i < shardCount; i++ ) {
            const shard = (preferred + i) % shardCount;
            if ( shardSizes[shard] + n > capacity ) { continue; }
            shardSizes[shard] += n;
            entry.shard = shard;
            return;
        }
        entry.shard = -1;
        stats.droppedForCapacity += n;
    };
    for ( const entry of front ) { assign(entry); }
    for ( const entry of ordered ) {
        if ( entry.replicated ) { continue; }
        assign(entry);
    }

    const shards = [];
    for ( let i = 0; i < shardCount; i++ ) {
        const rules = [];
        if ( shardSizes[i] !== 0 ) {
            for ( const entry of front ) {
                if ( entry.shard === i ) { rules.push(...entry.rules); }
            }
            for ( const entry of ordered ) {
                if ( entry.replicated || entry.shard === i ) {
                    rules.push(...entry.rules);
                }
            }
            rules.push(...tailRules);
        } else if ( tailRules.some(a => a.action.type !== 'ignore-previous-rules') ) {
            // Dynamic block rules must be enforced by at least one shard
            if ( i === 0 ) { rules.push(...tailRules); }
        }
        if ( rules.length === 0 ) { rules.push(PLACEHOLDER_RULE); }
        stats.webkitRuleCount += rules.length;
        shards.push(rules);
    }

    return { shards, dnrRules, stats };
}

/******************************************************************************/

// Prepare DNR rules for Safari's declarativeNetRequest dynamic rules.

export const SAFARI_MAX_DYNAMIC_RULES = 30000;

export function safariDynamicRulesFromDnr(dnrRules, allowRules = []) {
    const out = [];
    let id = 1;
    const push = rule => {
        if ( out.length >= SAFARI_MAX_DYNAMIC_RULES ) { return; }
        const copy = {
            id: id++,
            priority: rule.priority || 1,
            action: structuredClone(rule.action),
            condition: structuredClone(rule.condition),
        };
        // https://github.com/uBlockOrigin/uBOL-home/issues/476
        //   WebKit doesn't support removeparam on main_frame/image
        const qt = copy.action.redirect?.transform?.queryTransform;
        if ( qt?.removeParams ) {
            const types = (copy.condition.resourceTypes || DEFAULT_DNR_TYPES)
                .filter(a => a !== 'main_frame' && a !== 'image');
            if ( types.length === 0 ) { id -= 1; return; }
            copy.condition.resourceTypes = types;
        }
        out.push(copy);
    };
    // Redirects first: they are the reason this set exists
    for ( const rule of dnrRules ) { push(rule); }
    // Exceptions so that `@@` filters also apply to redirects
    for ( const rule of allowRules ) {
        if ( rule.action?.type !== 'allow' ) { continue; }
        push(rule);
    }
    return out;
}
