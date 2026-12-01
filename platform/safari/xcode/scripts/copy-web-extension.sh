#!/usr/bin/env bash
#
# Xcode build phase of the web extension target: copy the uBO web extension
# built by `make safari` into the app extension's resources.

set -euo pipefail

SRC="${PROJECT_DIR}/../../../dist/build/uBlock0.safari"
DEST="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}"

if [ ! -f "$SRC/manifest.json" ]; then
    echo "error: uBO web extension not found at $SRC -- run 'make safari' first"
    exit 1
fi

mkdir -p "$DEST"
rsync -a --exclude 'safari-version.txt' "$SRC/" "$DEST/"
