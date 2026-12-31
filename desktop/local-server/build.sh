#!/bin/sh
# Test and build the local server without a Rust toolchain on this machine.
#   desktop/local-server/build.sh            cargo test + the ms-local binary (target/debug)
cd "$(dirname "$0")" || exit 2
exec docker run --rm --cpus 6 -u "$(id -u):$(id -g)" -e CARGO_HOME=/cargo -v "${MS_CARGO:-$HOME/.cache/ms-cargo}:/cargo" -v "$PWD:/w" -w /w rust:1-bookworm \
  sh -c "${1:-cargo test --quiet && cargo build --quiet}"
