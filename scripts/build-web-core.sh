#!/bin/sh
# The Rust core for the browser app: core/crates/vchat-web -> app/ui/web-core/.
# Needs the wasm32-unknown-unknown target, clang (for SQLite), and
# wasm-bindgen-cli in the version core/Cargo.lock has.
set -eu
cd "$(dirname "$0")/../core"
cargo build --locked --profile web -p vchat-web --target wasm32-unknown-unknown
want=$(grep -A1 '^name = "wasm-bindgen"$' Cargo.lock | sed -n 's/^version = "\(.*\)"$/\1/p')
have=$(wasm-bindgen --version 2>/dev/null | cut -d' ' -f2 || true)
if [ "$have" != "$want" ]; then
  echo "wasm-bindgen $want is needed (have: ${have:-none}):" >&2
  echo "  cargo install wasm-bindgen-cli --version $want --locked" >&2
  exit 1
fi
wasm-bindgen --target web --out-dir ../app/ui/web-core \
  "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/web/vchat_web.wasm"
