#!/usr/bin/env bash
# Copyright The Linux Foundation and each contributor to LFX.
# SPDX-License-Identifier: MIT
set -euo pipefail
cd "$(dirname "$0")"
stage=$(mktemp -d)
cp review-operations.ts "$stage/agent.ts"
cp metadata.ts preflight.ts tsconfig.json package{,-lock}.json "$stage/"
cp README.md "$stage/"
cd "$stage"
node --input-type=module <<'JS'
import fs from "node:fs";
for (const path of ["package.json", "package-lock.json"]) {
  const pkg = JSON.parse(fs.readFileSync(path));
  const identity = {name:"@guildai/linux-foundation~lfx-review-operations", version:"0.1.0"};
  Object.assign(pkg, identity);
  if (pkg.packages) Object.assign(pkg.packages[""], identity);
  if (pkg.scripts) delete pkg.scripts.test;
  fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");
}
JS
echo "$stage"
