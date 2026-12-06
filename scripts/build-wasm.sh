#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT_DIR/packages/web-engine/assets"
WASM_SRC="$ROOT_DIR/target/wasm32-unknown-unknown/release/safeview_core.wasm"
WASM_DST="$OUT_DIR/safeview-core.wasm"

echo "Building safeview-core (wasm32-unknown-unknown --release)..."
RUSTFLAGS="--remap-path-prefix=${ROOT_DIR}=/safeview ${RUSTFLAGS:-}" \
cargo build \
  --manifest-path "$ROOT_DIR/Cargo.toml" \
  -p safeview-core \
  --target wasm32-unknown-unknown \
  --release

RAW_BYTES=$(wc -c < "$WASM_SRC" | tr -d ' ')
if (( RAW_BYTES >= 50000 )); then
  echo "safeview-core.wasm exceeds the raw size limit ($RAW_BYTES bytes, must be below 50000)" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
cp "$WASM_SRC" "$WASM_DST"
GZIP_BYTES=$(gzip -c "$WASM_DST" | wc -c | tr -d ' ')
echo "Wrote $WASM_DST (${RAW_BYTES} bytes raw, ${GZIP_BYTES} bytes gzipped)"
