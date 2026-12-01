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

/* global browser */

// Keeps Safari's native content blockers in sync with uBO's state.
//
// Pipeline, run whenever filter lists, trusted sites or dynamic rules
// change -- including after every automatic filter list update done by
// uBO's own asset updater:
//
//   raw filter lists (uBO's asset cache)
//     -> uBO's DNR compiler (static-dnr-filtering.js)
//     -> WebKit content-blocker rules, sharded (webkit-blocker.js)
//     -> native app extension (SafariWebExtensionHandler.swift), which
//        writes the shards to the shared app group container and asks
//        Safari to recompile only the shards which changed.
//
// Redirect and removeparam rules can't be expressed as content-blocker
// rules: those go to Safari's declarativeNetRequest engine (also native).
//
// Cost control:
// - nothing runs while browsing: the work happens only when inputs change;
// - inputs are fingerprinted: at launch, if nothing changed since the last
//   successful sync and the native side still holds the same shards, the
//   compilation is skipped entirely;
// - only shards whose content hash differs from what is on disk are sent
//   to the native side and recompiled by Safari.

import {
    DEFAULT_SHARD_COUNT,
    safariDynamicRulesFromDnr,
    tailRulesFromUserState,
    webkitShardsFromDnr,
} from './webkit-blocker.js';
import io from './assets.js';
import logger from './logger.js';
import { onBroadcast } from './broadcast.js';
import { redirectEngine } from './redirect-engine.js';
import { sessionFirewall } from './filtering-engines.js';
import { ubolog } from './console.js';
import µb from './background.js';

/******************************************************************************/

// Bump when the conversion logic changes, to force a full resync
const CONVERTER_VERSION = 1;

const STORAGE_KEY = 'safariNativeSync';
const NATIVE_APP_ID = 'application.id'; // Ignored by Safari
const CHUNK_SIZE = 2 * 1024 * 1024; // characters per native message

const STATIC_DEBOUNCE_MS = 3000;
const USER_STATE_DEBOUNCE_MS = 1000;

/******************************************************************************/

const state = {
    running: false,
    pending: false,
    pendingStatic: false,
    timer: undefined,
    // In-memory cache of the last compiled DNR ruleset: user state changes
    // (trusted sites, dynamic rules) don't require recompiling filter lists.
    dnrRuleset: undefined,
    listsFingerprint: '',
    lastStats: undefined,
    syncedFingerprint: '',
};

/******************************************************************************/

const log = text => {
    ubolog(`Safari native blocking: ${text}`);
    logger.writeOne({ realm: 'message', type: 'info', text: `Safari native blocking: ${text}` });
};

const logError = text => {
    ubolog(`Safari native blocking: ${text}`);
    logger.writeOne({ realm: 'message', type: 'error', text: `Safari native blocking: ${text}` });
};

async function sha256(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

async function sendNative(message) {
    const response = await browser.runtime.sendNativeMessage(NATIVE_APP_ID, message);
    if ( response instanceof Object === false || response.ok !== true ) {
        throw new Error(response?.error ?? 'no response from native host');
    }
    return response;
}

const hasNativeDNR = ( ) =>
    typeof browser.declarativeNetRequest?.updateDynamicRules === 'function';

/******************************************************************************/

async function loadSelectedLists() {
    const keys = new Set(µb.selectedFilterLists);
    keys.add(µb.userFiltersPath);
    const lists = await Promise.all(Array.from(keys).sort().map(assetKey =>
        io.get(assetKey, { dontCache: true }).then(details => ({
            name: assetKey,
            text: details.content || '',
            trustedSource: µb.isTrustedList(assetKey),
        }))
    ));
    return lists.filter(a => a.text !== '');
}

function compileOptions() {
    const extensionPaths = redirectEngine.getResourceDetails().filter(e =>
        typeof e[1].extensionPath === 'string' && e[1].extensionPath !== ''
    ).map(e =>
        [ e[0], e[1].extensionPath ]
    );
    return { extensionPaths, env: vAPI.webextFlavor.env };
}

// Network-related user state. Per-site switches (no-cosmetic-filtering,
// etc.) are enforced by uBO's own content scripts and need no syncing.
function userState() {
    return {
        dynamicRules: sessionFirewall.toArray(),
        trustedSiteDirectives: µb.trustedSites.toLines(),
    };
}

/******************************************************************************/

async function sync() {
    const t0 = Date.now();
    const redirectViaDNR = hasNativeDNR();
    const user = userState();

    // Fingerprint all inputs: when unchanged, skip compilation
    let lists;
    const staticNeeded = state.dnrRuleset === undefined || state.pendingStatic;
    if ( staticNeeded ) {
        lists = await loadSelectedLists();
        const listHashes = await Promise.all(lists.map(a => sha256(a.text)));
        state.listsFingerprint = await sha256(JSON.stringify([
            CONVERTER_VERSION,
            vAPI.webextFlavor.env,
            lists.map((a, i) => [ a.name, a.trustedSource, listHashes[i] ]),
        ]));
    }
    const fingerprint = await sha256(JSON.stringify([
        state.listsFingerprint, user, redirectViaDNR,
    ]));

    // Most `filteringBehaviorChanged` events are not network-related
    // (cosmetic filtering toggles, etc.): nothing to do, not even a round
    // trip to the native side.
    if ( staticNeeded === false && fingerprint === state.syncedFingerprint ) {
        return;
    }

    // Native side state: also tells whether the native host is reachable
    let nativeStatus;
    try {
        nativeStatus = await sendNative({ what: 'status' });
    } catch (reason) {
        logError(`native host unavailable (${reason}). Is the uBlock Origin app installed?`);
        return;
    }
    const shardCount = Math.min(
        nativeStatus.shardCount || DEFAULT_SHARD_COUNT,
        DEFAULT_SHARD_COUNT
    );

    const stored = (await vAPI.storage.get(STORAGE_KEY))?.[STORAGE_KEY] ?? {};
    const nativeHashes = (nativeStatus.shards || []).map(a => a.sha256 || '');
    if (
        fingerprint === stored.fingerprint &&
        Array.isArray(stored.shardHashes) &&
        stored.shardHashes.length === shardCount &&
        stored.shardHashes.every((h, i) => h === nativeHashes[i])
    ) {
        state.pendingStatic = false;
        state.syncedFingerprint = fingerprint;
        ubolog(`Safari native blocking: up to date (${Date.now() - t0} ms)`);
        return;
    }

    // Compile filter lists to DNR, unless cached
    if ( lists !== undefined ) {
        const { dnrRulesetFromRawLists } = await import('./static-dnr-filtering.js');
        const result = await dnrRulesetFromRawLists(lists, compileOptions());
        state.dnrRuleset = result.network.ruleset;
        state.pendingStatic = false;
        lists = undefined;
    }
    const t1 = Date.now();

    // DNR -> WebKit
    const tailRules = tailRulesFromUserState(user);
    const { shards, dnrRules, stats } = webkitShardsFromDnr(state.dnrRuleset, {
        shardCount,
        redirectViaDNR,
        tailRules,
    });
    const shardTexts = shards.map(rules => JSON.stringify(rules));
    const shardHashes = await Promise.all(shardTexts.map(sha256));
    const t2 = Date.now();

    // Send changed shards only
    const changed = [];
    for ( let i = 0; i < shardCount; i++ ) {
        if ( shardHashes[i] !== nativeHashes[i] ) { changed.push(i); }
    }
    let committed = true;
    if ( changed.length !== 0 ) {
        committed = await sendShards(changed, shardTexts, shardHashes, shards);
    }
    const t3 = Date.now();

    // Redirects & removeparam through Safari's native DNR engine
    let dnrHash = stored.dnrHash;
    if ( redirectViaDNR ) {
        const allowRules = state.dnrRuleset.filter(a =>
            a.action?.type === 'allow' && a._error === undefined
        );
        const dynamicRules = safariDynamicRulesFromDnr(dnrRules, allowRules);
        const hash = await sha256(JSON.stringify(dynamicRules));
        if ( hash !== stored.dnrHash ) {
            try {
                await updateDynamicRules(dynamicRules);
                dnrHash = hash;
            } catch (reason) {
                logError(`declarativeNetRequest update failed: ${reason}`);
            }
        }
    }

    state.lastStats = stats;
    if ( committed ) {
        state.syncedFingerprint = fingerprint;
        await vAPI.storage.set({
            [STORAGE_KEY]: {
                fingerprint,
                shardHashes,
                dnrHash,
                stats,
                time: Date.now(),
            },
        });
    }

    log([
        `${stats.webkitRuleCount} native rules`,
        `${changed.length}/${shardCount} shards updated`,
        `${stats.dnrRedirectCount} redirect rules`,
        `${stats.rejected} filters not expressible natively`,
        `compile ${t1 - t0} ms, convert ${t2 - t1} ms, native ${t3 - t2} ms`,
    ].join(', '));
}

async function sendShards(indices, texts, hashes, shards) {
    const txid = self.crypto.randomUUID();
    try {
        await sendNative({ what: 'begin', txid });
        const manifest = [];
        for ( const index of indices ) {
            // Shards are pure ASCII (webkit-blocker.js rejects anything
            // else), so splitting by characters never splits a UTF-8
            // sequence: the native side's hash of the concatenated chunks
            // matches the hash computed here.
            const text = texts[index];
            let seq = 0;
            for ( let pos = 0; pos < text.length; pos += CHUNK_SIZE ) {
                await sendNative({
                    what: 'chunk',
                    txid,
                    shard: index,
                    seq,
                    data: text.slice(pos, pos + CHUNK_SIZE),
                });
                seq += 1;
            }
            manifest.push({
                index,
                sha256: hashes[index],
                ruleCount: shards[index].length,
                chunkCount: seq,
            });
        }
        const response = await sendNative({ what: 'commit', txid, shards: manifest });
        let ok = true;
        for ( const result of response.results || [] ) {
            if ( result.ok ) { continue; }
            ok = false;
            logError(`shard ${result.index}: ${result.error}`);
        }
        return ok;
    } catch (reason) {
        logError(`failed to update native content blockers: ${reason}`);
        sendNative({ what: 'abort', txid }).catch(( ) => { });
        return false;
    }
}

async function updateDynamicRules(addRules) {
    const dnr = browser.declarativeNetRequest;
    const existing = await dnr.getDynamicRules();
    const removeRuleIds = existing.map(a => a.id);
    if ( removeRuleIds.length !== 0 ) {
        await dnr.updateDynamicRules({ removeRuleIds });
    }
    if ( addRules.length !== 0 ) {
        await dnr.updateDynamicRules({ addRules });
    }
}

/******************************************************************************/

async function run() {
    if ( state.running ) {
        state.pending = true;
        return;
    }
    state.running = true;
    try {
        await sync();
    } catch (reason) {
        logError(`sync failed: ${reason}`);
    }
    state.running = false;
    if ( state.pending ) {
        state.pending = false;
        schedule(USER_STATE_DEBOUNCE_MS);
    }
}

function schedule(delay, isStatic = false) {
    if ( isStatic ) { state.pendingStatic = true; }
    if ( state.timer !== undefined ) {
        self.clearTimeout(state.timer);
    }
    state.timer = self.setTimeout(( ) => {
        state.timer = undefined;
        run();
    }, delay);
}

/******************************************************************************/

export function start() {
    onBroadcast(msg => {
        switch ( msg.what ) {
        // All filter lists were (re)loaded: this includes every automatic
        // update performed by uBO's asset updater.
        case 'staticFilteringDataChanged':
            schedule(STATIC_DEBOUNCE_MS, true);
            break;
        // Trusted sites, dynamic rules, etc.
        case 'filteringBehaviorChanged':
            schedule(USER_STATE_DEBOUNCE_MS);
            break;
        default:
            break;
        }
    });
    // Initial sync, once uBO is ready
    const waitForReady = ( ) => {
        if ( µb.readyToFilter !== true ) {
            self.setTimeout(waitForReady, 250);
            return;
        }
        schedule(STATIC_DEBOUNCE_MS, true);
    };
    waitForReady();
}

export function getLastStats() {
    return state.lastStats;
}
