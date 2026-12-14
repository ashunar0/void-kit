#!/bin/sh
# wrangler のローカル D1 で、drizzle の形のマイグレーション（foreign_keys=OFF）を流す
set -u
cd "$(dirname "$0")"
W="pnpm exec wrangler"
reset() { rm -rf .wrangler; }

echo "== d1 migrations apply --local =="
reset
$W d1 migrations apply DB --local 2>&1 | grep -E "✅|❌|✘|ERROR|FOREIGN|status|0002|0001" | head -20

echo "== d1 execute --local --file（ベースを入れたあと、作り直しのファイルを流す）=="
reset
$W d1 execute DB --local --file sql/0001_base.sql >/dev/null 2>&1
$W d1 execute DB --local --file sql/0002_rebuild_foreign_keys_off.sql 2>&1 | grep -E "✘|ERROR|FOREIGN|success|commands executed" | head -5
$W d1 execute DB --local --command "SELECT count(*) AS child FROM child; PRAGMA foreign_keys;" --json 2>/dev/null | tr -d '\n ' ; echo

echo "== d1 execute --local --command 'PRAGMA foreign_keys=OFF; PRAGMA foreign_keys;' =="
$W d1 execute DB --local --command "PRAGMA foreign_keys=OFF; PRAGMA foreign_keys;" --json 2>/dev/null | tr -d '\n '; echo
reset
