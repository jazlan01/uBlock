# Safari platform (full uBlock Origin, native content blocking)

> [!WARNING]
> **This port was written by an AI agent with no human supervision.** No
> human has reviewed the code, and it has not been run in Safari yet. Its
> Swift code has only been compiled in CI. See [Status](#status).

This is a port of **full uBlock Origin** (not uBO Lite) to Safari on macOS.
It keeps uBO's filter engine, filter-list management, automatic list updates,
dashboard, popup panel, element picker, cosmetic filtering and scriptlet
injection. Network blocking is done **natively by WebKit**.

## Why native content blocking

Safari has no blocking `webRequest` API, so no extension code can sit in the
network request path. This port treats that as an advantage:

- uBO compiles its filter lists into **WebKit content-blocker rule lists**.
- Safari compiles those into bytecode and evaluates every request in its
  own network layer.
- No JavaScript, IPC or extension process is involved per request, so the
  per-request cost is the lowest any Safari blocker can reach.
- The extension's background page doesn't observe sub-resource requests
  at all. It observes only top-level and frame navigations, which it needs
  for per-tab state.

### Why not adblock-rs (or any other engine) in the request path?

adblock-rs (Brave's engine) is excellent. But on Safari, *no* extension
engine can make blocking decisions, because the API to do so doesn't
exist. Compiled to WebAssembly in the background page, it could only
*observe* requests. Only WebKit's content-blocker engine can block them,
and it is faster than any out-of-process matcher because it runs in the
network layer itself.

adblock-rs could still serve as the *compiler* from filter syntax to WebKit
rules (Brave's iOS browser uses it that way). This port uses uBO's own
compiler instead:

- it understands every uBO filter-syntax extension, and its behavior
  matches uBO on other platforms;
- it already runs inside the extension, on the exact list content uBO
  just downloaded, so there is no second parser to keep in sync;
- it needs no Rust or WebAssembly toolchain in the build.

## Architecture

```
uBO background page (persistent, macOS)
  uBO asset updater ── automatic filter list updates (unchanged uBO behavior)
        │  'staticFilteringDataChanged' / 'filteringBehaviorChanged'
        ▼
  native-sync.js
    1. raw lists ─► uBO DNR compiler (src/js/static-dnr-filtering.js)
    2. DNR ─► WebKit rules, sharded (webkit-blocker.js)
    3. only changed shards ─► browser.runtime.sendNativeMessage
    4. redirect / removeparam ─► Safari declarativeNetRequest (also native)
        │
        ▼
SafariWebExtensionHandler.swift (app extension)
  verifies SHA-256, writes shard into the shared app group container,
  SFContentBlockerManager.reloadContentBlocker(...) for changed shards only,
  rolls back a shard Safari refuses to compile
        │
        ▼
uBOBlocker0…3 (content-blocker extensions, 150k rules each max)
  hand their shard file to Safari, which compiles it to bytecode
```

The behavior of the rest of uBO is unchanged: cosmetic filtering, scriptlets,
procedural filters, the element picker/zapper, per-site switches, the
dashboard and the popup panel all run in the web extension, as on other
platforms.

### Translation semantics (`webkit-blocker.js`)

| DNR (uBO output) | WebKit content blocker |
| --- | --- |
| `block` | `block` |
| `allow` | `ignore-previous-rules`, replicated into every shard (it is list-scoped) |
| `allowAllRequests` | `ignore-previous-rules` + `if-domain` |
| `upgradeScheme` | `make-https` |
| `redirect` (resources, `removeparam`) | Safari DNR dynamic rules, plus a scoped `ignore-previous-rules` so that the content blocker steps aside |
| `priority` | rule order: ascending priority; exceptions after blocks of the same priority |
| `urlFilter` | regex: `\|\|` hostname anchor, `^` separator (with `$`-anchored variant), `*`, `\|` anchors |
| `regexFilter` | translated to WebKit's regex subset: alternations and counted repetitions expanded, `\d`/`\w` expanded, lookarounds and backreferences rejected |
| `requestDomains` | one hostname-anchored rule per domain |
| `initiatorDomains` / `excluded…` | `if-domain` / `unless-domain` (top-level document domain), combined case expressed as a self-contained block + exception pair |
| `resourceTypes` | `top-document`, `child-document`, `script`, `style-sheet`, `image`, `font`, `media`, `fetch`, `websocket`, `ping`, `popup`, `other`, `svg-document` |
| `domainType` | `load-type` |

User state is appended to every shard, after static rules, which mirrors uBO's
precedence:

- dynamic filtering rules (hostname rules and the `*`, `3p`, `image`,
  `1p-script`, `3p-script` and `3p-frame` types; `noop` against global rules);
- trusted sites, as `ignore-previous-rules`.

### Performance decisions

- **Zero per-request work in JavaScript.** Sub-resource `webRequest`
  listeners are not registered on Safari (`src/js/traffic.js`).
- **Work only on change.** Compilation runs when lists are reloaded,
  including every automatic update, or when trusted sites or dynamic rules
  change. It is debounced.
- **Free startup.** Inputs (list contents, user state, converter version)
  are fingerprinted. If nothing changed and the native side still holds the
  same shard hashes, compilation is skipped entirely.
- **Incremental native updates.** Shards are content-hashed. Only changed
  shards are sent and recompiled by Safari.
- **Stable sharding.** Rules are assigned to shards by a hash of their
  trigger, so one added filter changes exactly one shard (this is tested).
- **Smaller rule lists.** Identical rules are deduplicated, and rules that
  differ only by domain are merged into one `if-domain` list.

Measured on Linux/Node 22 with uBO filters, uBO privacy, badware, unbreak,
quick fixes, EasyList and EasyPrivacy (about 120k lines):

| Step | Result |
| --- | --- |
| uBO DNR compile | ~0.4 s, 17,967 DNR rules |
| DNR → WebKit conversion | ~0.3 s, ~80k native rules, 671 redirects via DNR |
| Not expressible natively | ~730 DNR rules (see limitations) |

## Status

Done and tested in this repository:

- The DNR → WebKit translator, with end-to-end tests (filter text → uBO
  compiler → WebKit rules → reference evaluator of WebKit semantics),
  sharding and stability tests, and WebKit-syntax validation of real
  filter lists.
- The web extension build (`make safari`).

Written but **not yet run on a Mac**:

- The Swift sources and the Xcode project. The `Safari port` GitHub
  Actions workflow compiles them, unsigned, on macOS.
- The end-to-end behavior in Safari itself.

## Limitations

These come from Safari's APIs, not from this port's design:

- Features that require modifying network requests or responses in
  JavaScript don't work: `$csp`, the "no scripting" switch, `$removeheader`,
  response-header filtering, `$urlskip`, `$ipaddress`, HTML filtering and
  CNAME uncloaking.
- Strict blocking shows Safari's own "blocked" page instead of uBO's
  interstitial, so there is no "proceed" button.
- `$domain=` is matched against the **top-level** document's domain, the
  only context WebKit exposes, rather than the frame's domain.
- Blocking filters restricted to a request method (`$method=`) are dropped.
  Exceptions keep applying, without the method restriction.
- The logger and the popup panel's blocked-request counts don't include
  sub-resources, because Safari doesn't report what content blockers block.
- URL-level dynamic rules (the "URL rules" in the logger) aren't synced.
  Trusted-site directives are synced only when they are plain hostnames.
- Scriptlets are injected the same way as in uBO's Chromium build, through
  an inline script. Pages with a strict Content-Security-Policy may block
  them in Safari.
- Only macOS is supported. iOS requires a non-persistent background page.

## Building

On Linux or macOS:

```bash
make safari          # dist/build/uBlock0.safari
```

```bash
make safari-test     # translator tests
```

On macOS, with Xcode 16+ and XcodeGen (`brew install xcodegen`):

```bash
make safari-xcode UBO_BUNDLE_ID_PREFIX=com.yourdomain.ubo UBO_DEVELOPMENT_TEAM=ABCDE12345
```

```bash
open platform/safari/xcode/uBlockOriginSafari.xcodeproj
```

Run the `uBlockOrigin` target, then in Safari → Settings → Extensions, enable
**uBlock Origin** and **uBlock Origin Network 1–4**. To run an unsigned
build, enable "Allow unsigned extensions" in Safari's Develop menu.
