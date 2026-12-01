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

// End-to-end tests: filter text -> uBO's DNR compiler -> WebKit rules ->
// reference evaluator implementing WebKit content-blocker semantics.
//
// Run with: make safari-test   (or: node --test platform/safari/tests/*.test.mjs)
//
// Optional: UBO_SAFARI_LISTS_DIR=/path/to/lists runs an extra validation
// pass over real filter lists.

import '../../../src/lib/regexanalyzer/regex.js';

import {
    PLACEHOLDER_RULE,
    regexFilterToRegexes,
    safariDynamicRulesFromDnr,
    tailRulesFromUserState,
    urlFilterToRegexes,
    webkitShardsFromDnr,
} from '../webkit-blocker.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dnrRulesetFromRawLists } from '../../../src/js/static-dnr-filtering.js';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/******************************************************************************/

// Reference implementation of WebKit content-blocker evaluation:
// rules evaluated in order; `ignore-previous-rules` discards every action
// triggered by rules before it; all lists apply, a request is blocked if any
// list blocks it.

const domainMatches = (entries, hostname) => entries.some(entry => {
    if ( entry.startsWith('*') ) {
        const d = entry.slice(1);
        return hostname === d || hostname.endsWith(`.${d}`);
    }
    return hostname === entry;
});

function triggerMatches(trigger, request) {
    const flags = trigger['url-filter-is-case-sensitive'] ? '' : 'i';
    if ( new RegExp(trigger['url-filter'], flags).test(request.url) === false ) {
        return false;
    }
    const types = trigger['resource-type'];
    if ( types !== undefined && types.includes(request.type) === false ) {
        return false;
    }
    const loadType = trigger['load-type'];
    if ( loadType !== undefined ) {
        const actual = request.thirdParty ? 'third-party' : 'first-party';
        if ( loadType.includes(actual) === false ) { return false; }
    }
    if ( trigger['if-domain'] && domainMatches(trigger['if-domain'], request.top) === false ) {
        return false;
    }
    if ( trigger['unless-domain'] && domainMatches(trigger['unless-domain'], request.top) ) {
        return false;
    }
    return true;
}

function evaluateList(rules, request) {
    let blocked = false;
    for ( const rule of rules ) {
        if ( triggerMatches(rule.trigger, request) === false ) { continue; }
        switch ( rule.action.type ) {
        case 'block': blocked = true; break;
        case 'ignore-previous-rules': blocked = false; break;
        default: break;
        }
    }
    return blocked;
}

const evaluate = (shards, request) => shards.some(rules => evaluateList(rules, request));

const hostnameOf = url => new URL(url).hostname;
const etld1 = hn => hn.split('.').slice(-2).join('.');

function req(url, type, top) {
    return {
        url,
        type,
        top,
        thirdParty: etld1(hostnameOf(url)) !== etld1(top),
    };
}

async function compile(text, options = {}) {
    const result = await dnrRulesetFromRawLists(
        [ { name: 'test', text, trustedSource: true } ],
        {
            env: [],
            extensionPaths: [
                [ 'google-analytics_ga.js', '/web_accessible_resources/google-analytics_ga.js' ],
                [ 'noop.js', '/web_accessible_resources/noop.js' ],
            ],
        }
    );
    return webkitShardsFromDnr(result.network.ruleset, options);
}

/******************************************************************************/

// Syntax accepted by WebKit's URL filter parser
// https://webkit.org/blog/3476/content-blockers-first-look/
function assertWebKitRegex(re) {
    assert.equal(typeof re, 'string');
    assert.doesNotThrow(( ) => new RegExp(re), re);
    assert.equal(/[^\x20-\x7e]/.test(re), false, `non-ASCII: ${re}`);
    // Strip escaped chars and character classes before structural checks
    const stripped = re.replace(/\\./g, 'X').replace(/\[[^\]]*\]/g, 'C');
    assert.equal(stripped.includes('|'), false, `alternation: ${re}`);
    assert.equal(stripped.includes('{'), false, `counted repetition: ${re}`);
    assert.equal(stripped.includes('(?'), false, `special group: ${re}`);
    assert.equal(stripped.slice(1).includes('^'), false, `mid-pattern ^: ${re}`);
    assert.equal(stripped.slice(0, -1).includes('$'), false, `mid-pattern $: ${re}`);
    assert.equal(/\\[dDwWsSbB0-9]/.test(re.replace(/\\\\/g, '')), false, `shorthand: ${re}`);
}

const VALID_TYPES = new Set([
    'top-document', 'child-document', 'document', 'image', 'style-sheet',
    'script', 'font', 'raw', 'svg-document', 'media', 'popup', 'ping',
    'fetch', 'websocket', 'other',
]);

function assertValidShards(shards, capacity = 150000) {
    for ( const rules of shards ) {
        assert.ok(rules.length > 0, 'empty list');
        assert.ok(rules.length <= capacity, 'over capacity');
        for ( const { trigger, action } of rules ) {
            assertWebKitRegex(trigger['url-filter']);
            assert.ok(
                [ 'block', 'ignore-previous-rules', 'make-https' ].includes(action.type),
                action.type
            );
            for ( const t of trigger['resource-type'] || [] ) {
                assert.ok(VALID_TYPES.has(t), t);
            }
            assert.ok(
                trigger['if-domain'] === undefined || trigger['unless-domain'] === undefined,
                'if-domain and unless-domain are mutually exclusive'
            );
            for ( const d of [ ...(trigger['if-domain'] || []), ...(trigger['unless-domain'] || []) ] ) {
                assert.match(d, /^\*?[a-z0-9.-]+$/, d);
            }
        }
    }
}

/******************************************************************************/

describe('url-filter translation', ( ) => {
    it('anchors hostnames', ( ) => {
        const [ re ] = urlFilterToRegexes('||ads.example^');
        assertWebKitRegex(re);
        const rx = new RegExp(re);
        assert.ok(rx.test('https://ads.example/x'));
        assert.ok(rx.test('https://a.b.ads.example:8080/x'));
        assert.ok(rx.test('https://ads.example/'));
        assert.equal(rx.test('https://ads.example.com/'), false);
        assert.equal(rx.test('https://notads.example/'), false);
        assert.equal(rx.test('https://x.com/?u=https://ads.example/'), false);
    });
    it('handles a trailing separator matching end of URL', ( ) => {
        const res = urlFilterToRegexes('||foo.com/ads^');
        assert.equal(res.length, 2);
        res.forEach(assertWebKitRegex);
        const test = url => res.some(re => new RegExp(re).test(url));
        assert.ok(test('https://foo.com/ads?x=1'));
        assert.ok(test('https://foo.com/ads'));
        assert.equal(test('https://foo.com/adsx'), false);
    });
    it('escapes regex metacharacters', ( ) => {
        const [ re ] = urlFilterToRegexes('/ad.js?v=(1)');
        assertWebKitRegex(re);
        assert.ok(new RegExp(re).test('https://x.com/ad.js?v=(1)'));
        assert.equal(new RegExp(re).test('https://x.com/adXjs?v=(1)'), false);
    });
    it('rejects non-ASCII', ( ) => {
        assert.equal(urlFilterToRegexes('/réclame/'), undefined);
    });
});

describe('regex translation', ( ) => {
    it('expands alternations and counted repetitions', ( ) => {
        const res = regexFilterToRegexes('^https?:\\/\\/(?:www\\.)?(foo|bar)\\.com\\/\\d{2,3}\\/');
        assert.ok(res.length === 2);
        res.forEach(assertWebKitRegex);
        const test = url => res.some(re => new RegExp(re).test(url));
        assert.ok(test('https://www.foo.com/12/'));
        assert.ok(test('http://bar.com/123/'));
        assert.equal(test('http://baz.com/123/'), false);
        assert.equal(test('http://bar.com/1/'), false);
    });
    it('expands open-ended repetitions', ( ) => {
        const [ re ] = regexFilterToRegexes('(https?:\\/\\/)104\\.154\\..{5,}');
        assertWebKitRegex(re);
        assert.ok(new RegExp(re).test('https://104.154.12345'));
        assert.equal(new RegExp(re).test('https://104.154.1234'), false);
    });
    it('refuses what WebKit cannot express', ( ) => {
        assert.equal(regexFilterToRegexes('^https://a\\.com/(?!x)'), undefined);
        assert.equal(regexFilterToRegexes('(a)\\1'), undefined);
        assert.equal(regexFilterToRegexes('\\bfoo\\b.com'), undefined);
    });
});

describe('end-to-end semantics', ( ) => {
    it('blocks, excepts, scopes to domains and types', async ( ) => {
        const { shards } = await compile([
            '||ads.example^',
            '@@||ads.example/ok.js',
            '||x.com^$script,domain=a.com|~b.a.com',
            '/banner/*',
            '||tracker.net^$third-party',
            '||cdn.net/lib.js$important',
            '@@||cdn.net^',
        ].join('\n'));
        assertValidShards(shards);
        const check = (url, type, top, expected) =>
            assert.equal(evaluate(shards, req(url, type, top)), expected, `${url} ${type} @${top}`);
        check('https://ads.example/a.js', 'script', 'news.com', true);
        check('https://ads.example/ok.js', 'script', 'news.com', false);
        check('https://x.com/s.js', 'script', 'a.com', true);
        check('https://x.com/s.js', 'script', 'www.a.com', true);
        check('https://x.com/s.js', 'script', 'b.a.com', false);
        check('https://x.com/s.js', 'script', 'c.com', false);
        check('https://x.com/i.png', 'image', 'a.com', false);
        check('https://site.com/banner/1.png', 'image', 'site.com', true);
        check('https://tracker.net/p.gif', 'image', 'news.com', true);
        check('https://tracker.net/p.gif', 'image', 'tracker.net', false);
        check('https://cdn.net/lib.js', 'script', 'news.com', true);
        check('https://cdn.net/other.js', 'script', 'news.com', false);
    });
    it('never blocks top-level navigations unless asked to', async ( ) => {
        const { shards } = await compile('||ads.example^\n||malware.example^$document');
        assertValidShards(shards);
        assert.equal(evaluate(shards, req('https://ads.example/', 'top-document', 'ads.example')), false);
        assert.equal(evaluate(shards, req('https://ads.example/', 'child-document', 'news.com')), true);
        assert.equal(evaluate(shards, req('https://malware.example/', 'top-document', 'malware.example')), true);
    });
    it('defers redirects to Safari DNR when available', async ( ) => {
        const text = '||cdn.example/ga.js$script,redirect=google-analytics_ga.js';
        const r = req('https://cdn.example/ga.js', 'script', 'news.com');
        const viaDNR = await compile(text, { redirectViaDNR: true });
        assert.equal(viaDNR.dnrRules.length, 1);
        assert.equal(evaluate(viaDNR.shards, r), false);
        const dynamic = safariDynamicRulesFromDnr(viaDNR.dnrRules);
        assert.equal(dynamic[0].action.type, 'redirect');
        assert.equal(dynamic[0].id, 1);
        assert.equal(Object.keys(dynamic[0]).some(k => k.startsWith('_')), false);
        const noDNR = await compile(text, { redirectViaDNR: false });
        assert.equal(noDNR.dnrRules.length, 0);
        assert.equal(evaluate(noDNR.shards, r), true);
    });
    it('supports popup filters natively', async ( ) => {
        const { shards } = await compile('||popads.example^$popup');
        assertValidShards(shards);
        assert.equal(evaluate(shards, req('https://popads.example/', 'popup', 'news.com')), true);
        assert.equal(evaluate(shards, req('https://popads.example/x.js', 'script', 'news.com')), false);
    });
});

describe('sharding', ( ) => {
    it('replicates exceptions and preserves semantics across shards', async ( ) => {
        const lines = [];
        for ( let i = 0; i < 300; i++ ) { lines.push(`||ad${i}.example^`); }
        for ( let i = 0; i < 300; i++ ) { lines.push(`/path${i}/ad.js`); }
        lines.push('@@||ad7.example/ok^', '@@/path42/ad.js$domain=good.com');
        const text = lines.join('\n');
        const single = await compile(text, { shardCount: 1, shardCapacity: 100000 });
        const sharded = await compile(text, { shardCount: 8, shardCapacity: 120 });
        assertValidShards(sharded.shards, 120);
        assert.equal(sharded.stats.droppedForCapacity, 0);
        const nonEmpty = sharded.shards.filter(s => s[0] !== PLACEHOLDER_RULE);
        assert.ok(nonEmpty.length > 4, `${nonEmpty.length} shards used`);
        for ( const shard of nonEmpty ) {
            assert.ok(shard.some(r => r.action.type === 'ignore-previous-rules'));
        }
        const requests = [
            req('https://ad7.example/x', 'script', 'n.com'),
            req('https://ad7.example/ok/', 'script', 'n.com'),
            req('https://ad299.example/x', 'image', 'n.com'),
            req('https://site.com/path42/ad.js', 'script', 'good.com'),
            req('https://site.com/path42/ad.js', 'script', 'bad.com'),
            req('https://site.com/path299/ad.js', 'script', 'bad.com'),
            req('https://site.com/clean.js', 'script', 'bad.com'),
        ];
        for ( const r of requests ) {
            assert.equal(evaluate(sharded.shards, r), evaluate(single.shards, r), r.url);
        }
        assert.deepEqual(
            requests.map(r => evaluate(sharded.shards, r)),
            [ true, false, true, false, true, true, false ]
        );
    });
    it('is stable: a small list change touches few shards', async ( ) => {
        const lines = [];
        for ( let i = 0; i < 2000; i++ ) { lines.push(`/ad-${i}-banner.`); }
        const before = await compile(lines.join('\n'), { shardCapacity: 1000 });
        lines.push('/brand-new-filter.');
        const after = await compile(lines.join('\n'), { shardCapacity: 1000 });
        const changed = before.shards.filter((s, i) =>
            JSON.stringify(s) !== JSON.stringify(after.shards[i])
        ).length;
        assert.equal(changed, 1);
    });
});

describe('user state', ( ) => {
    it('trusted sites override everything', async ( ) => {
        const tailRules = tailRulesFromUserState({
            trustedSiteDirectives: [ 'chrome-extension-scheme', 'example.org', '# comment' ],
        });
        const { shards } = await compile('||ads.example^$important', { tailRules });
        assertValidShards(shards);
        assert.equal(evaluate(shards, req('https://ads.example/x', 'script', 'www.example.org')), false);
        assert.equal(evaluate(shards, req('https://ads.example/x', 'script', 'example.com')), true);
    });
    it('dynamic filtering rules have uBO precedence', async ( ) => {
        const tailRules = tailRulesFromUserState({
            dynamicRules: [
                '* tracker.io * block',
                '* * 3p-script block',
                'site.com * 3p-script noop',
                'friend.com cdn.io * allow',
            ],
        });
        const { shards } = await compile('@@||tracker.io^\n||cdn.io^', { tailRules });
        assertValidShards(shards);
        const check = (url, type, top, expected) =>
            assert.equal(evaluate(shards, req(url, type, top)), expected, `${url} ${type} @${top}`);
        // dynamic block overrides static exception
        check('https://tracker.io/t.gif', 'image', 'news.com', true);
        // 3p scripts blocked, except where noop'ed
        check('https://lib.org/a.js', 'script', 'news.com', true);
        check('https://lib.org/a.js', 'script', 'site.com', false);
        check('https://news.com/a.js', 'script', 'news.com', false);
        // dynamic allow overrides static block
        check('https://cdn.io/x.png', 'image', 'news.com', true);
        check('https://cdn.io/x.png', 'image', 'friend.com', false);
    });
});

/******************************************************************************/

const listsDir = process.env.UBO_SAFARI_LISTS_DIR;

describe('real filter lists', { skip: listsDir === undefined }, ( ) => {
    it('produces valid WebKit rule lists', async ( ) => {
        const lists = fs.readdirSync(listsDir).map(name => ({
            name,
            text: fs.readFileSync(path.join(listsDir, name), 'utf8'),
            trustedSource: name.startsWith('easy') === false,
        }));
        const result = await dnrRulesetFromRawLists(lists, { env: [] });
        const t0 = performance.now();
        const { shards, stats } = webkitShardsFromDnr(result.network.ruleset, {
            redirectViaDNR: true,
        });
        const ms = Math.round(performance.now() - t0);
        assertValidShards(shards);
        console.log(`converted ${stats.dnrRuleCount} DNR rules into ${stats.webkitRuleCount} WebKit rules in ${ms} ms`);
    });
});
