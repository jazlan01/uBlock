#!/usr/bin/env bash
#
# Build uBlock Origin (full, not Lite) as a Safari Web Extension.
#
# Output:
#   dist/build/uBlock0.safari/        the web extension
#
# The native macOS app which hosts the web extension and the content
# blockers lives in platform/safari/xcode/ (see platform/safari/README.md).
#
# This script assumes a linux or macOS environment.

set -e

echo "*** uBlock0.safari: Creating extension"

DES=dist/build/uBlock0.safari
rm -rf $DES
mkdir -p $DES

echo "*** uBlock0.safari: Copying common files"
bash ./tools/copy-common-files.sh $DES

# assets.json lists `serverlist.txt` first, then `serverlist`, as local
# copies of Peter Lowe's list. Other browsers fail the first one silently;
# Safari reports it as an extension error. Ship both names.
SERVERLIST="$DES/assets/thirdparties/pgl.yoyo.org/as/serverlist"
if [ -f "$SERVERLIST" ] && [ ! -f "$SERVERLIST.txt" ]; then
    cp "$SERVERLIST" "$SERVERLIST.txt"
fi

echo "*** uBlock0.safari: Copying safari-specific files"
cp platform/safari/manifest.json $DES/
cp platform/safari/*.js          $DES/js/

echo "*** uBlock0.safari: Generating meta..."
python3 - "$DES" <<'PY'
import json, os, re, sys
build_dir = sys.argv[1]
with open('dist/version') as f:
    version = f.read().strip()
# Apple requires at most three numeric components: a.b.c[.d] -> a.b.(c*100+d)
m = re.match(r'^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$', version)
if m is None:
    raise SystemExit(f'Unexpected version format: {version}')
major, minor, patch, dev = m.groups()
safari_version = f'{major}.{minor}.{int(patch) * 100 + int(dev or 0)}'
path = os.path.join(build_dir, 'manifest.json')
with open(path) as f:
    manifest = json.load(f)
manifest['version'] = safari_version
manifest['version_name'] = version
if dev is not None:
    manifest['name'] += ' development build'
    manifest['short_name'] += ' dev build'
    manifest['browser_action']['default_title'] += ' dev build'
with open(path, 'w') as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False, sort_keys=True)
    f.write('\n')
# Consumed by the Xcode project for CFBundleShortVersionString
with open(os.path.join(build_dir, 'safari-version.txt'), 'w') as f:
    f.write(safari_version + '\n')
PY

# Apple rejects descriptions (extShortDesc) longer than 112 characters
node platform/mv3/safari/patch-extension.js packageDir="$DES" 2>/dev/null || :

if [ "$1" = all ] || [ -n "$1" ]; then
    echo "*** uBlock0.safari: Creating package..."
    NAME=uBlock0.safari.zip
    if [ "$1" != all ]; then NAME="uBlock0_$1.safari.zip"; fi
    pushd "$(dirname $DES)" > /dev/null
    rm -f "$NAME"
    zip "$NAME" -qr "$(basename $DES)"/*
    popd > /dev/null
fi

echo "*** uBlock0.safari: Extension ready at $DES"
