#!/bin/sh
# From harness. A temporary npm consumer with no workspace package imports.
set -eu
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
sdk="$consumer/node_modules/@openworkerai/harness-sdk"
mkdir -p "$sdk"
tarball=$(cd typescript-sdk && npm pack --silent --ignore-scripts --pack-destination "$consumer")
tar -xzf "$consumer/$tarball" -C "$sdk" --strip-components=1
cp tests/parity/consumer.mts "$consumer/"
typescript-sdk/node_modules/.bin/tsc --strict --typeRoots "$PWD/typescript-sdk/node_modules/@types" --types node --noUncheckedIndexedAccess --module nodenext --target ES2022 --noEmit "$consumer/consumer.mts"
(cd "$consumer" && node --input-type=module -e '
import {Harness,Service} from "@openworkerai/harness-sdk";
import assert from "node:assert/strict";
assert.equal(typeof Harness.connect,"function");
assert.equal(typeof Service.prototype.registerAgent,"function");
')
