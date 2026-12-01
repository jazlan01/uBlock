/*******************************************************************************

    uBlock Origin - a comprehensive, efficient content blocker
    Copyright (C) 2017-present Raymond Hill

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

import './vapi-network.js';
import * as frameManager from './vapi-contexts.js';

/******************************************************************************/

// Safari: no blocking webRequest API exists. Network requests are blocked
// natively by WebKit content blockers, compiled from uBO's filter lists
// (see native-sync.js). The background page never sits in the request
// path, which is both the only option and the fastest one.
//
// What remains here is observation of top-level and sub-frame navigations,
// which uBO needs to keep its per-tab/per-frame state (popup panel, cosmetic
// filtering, scriptlet injection, logger). Sub-resource requests are not
// observed at all: doing so would only add IPC overhead to every request.

vAPI.webextFlavor.soup.add('safari');

vAPI.Net = class extends vAPI.Net {
    // Tells the rest of uBO that blocking is done natively
    get nativeBlocking() {
        return true;
    }

    start() {
        const onBeforeRequest = browser.webRequest?.onBeforeRequest;
        if ( onBeforeRequest === undefined ) { return; }
        try {
            onBeforeRequest.addListener(
                details => {
                    if ( details.tabId !== frameManager.TAB_ID_NONE ) {
                        frameManager.addFrame(details);
                    }
                    this.normalizeDetails(details);
                    // Outcome is ignored by Safari: bookkeeping only
                    this.onBeforeRequest(details);
                },
                {
                    urls: [ 'http://*/*', 'https://*/*' ],
                    types: [ 'main_frame', 'sub_frame' ],
                }
            );
        } catch {
        }
    }

    normalizeDetails(details) {
        details.tabUrl = frameManager.getTopURL(details.tabId);
        if ( details.initiator && details.initiator !== 'null' ) {
            details.documentUrl = details.initiator;
        }
        if ( details.type === 'imageset' ) {
            details.type = 'image';
        }
    }

    // There is no way to hold requests while uBO is starting: native
    // content blockers are active before uBO's background page anyway.
    suspendOneRequest() {
    }

    unsuspendManyRequests() {
    }

    // Header-based features (CSP injection, HTML filtering, response header
    // filtering) require blocking webRequest, unavailable on Safari.
    addListener() {
    }

    removeListener() {
    }

    handlerBehaviorChanged() {
    }
};

vAPI.net = new vAPI.Net();
vAPI.net.start();

/******************************************************************************/

vAPI.prefetching = (( ) => {
    return ( ) => { };
})();

/******************************************************************************/

// Native content blocker synchronization. Loaded asynchronously: it depends
// on uBO's core modules, which are evaluated after this one.

self.setTimeout(( ) => {
    import('./native-sync.js').then(module => {
        module.start();
    }).catch(reason => {
        console.error('uBO/Safari: native sync failed to start', reason);
    });
}, 0);

/******************************************************************************/
