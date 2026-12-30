#!/usr/bin/env bash
# Builds vChat in a browser from app/ui and core for both addresses and puts it in web_assets.mjs. Meant for the build
# machine (Debian, root): it installs Rust and clang.
set -euo pipefail
cd "$(dirname "$0")/../.."
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential clang curl >/dev/null
# Keep in step with core/rust-toolchain.toml.
curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain 1.99.1
. "$HOME/.cargo/env"
(cd core && rustup target add wasm32-unknown-unknown)
version=$(grep -A1 '^name = "wasm-bindgen"$' core/Cargo.lock | sed -n 's/^version = "\(.*\)"$/\1/p')
cargo install -q wasm-bindgen-cli --version "$version" --locked
scripts/build-web-core.sh
out=$(mktemp -d); cd app/ui
npm ci
npm run build:web
mv build-web "$out/old"
VCHAT_WEB=1 VITE_VCHAT_SERVER=https://chat-api.crowder.cloud npm run build:web
mv build-web "$out/new"
# The test's build talks to localhost; these mustn't.
! grep -rl 'localhost:80' "$out"
cd ../../worker && node dev/build_web.mjs "$out/old" "$out/new"
rm -rf "$out"
