# Contributing to SafeView

Thanks for helping improve SafeView.

## Development Setup

1. Install Node.js 20+ and Rust (`rustup target add wasm32-unknown-unknown`).
2. Install JS workspace dependencies:
   ```sh
   npm install
   ```
3. Build the WASM core, shared engine, studio app, and browser extension:
   ```sh
   npm run build
   ```
4. Run all tests before opening a pull request:
   ```sh
   npm test
   cargo run -p safeview-cli -- --benchmark
   ```

## Guidelines

- **Keep `safeview-core` zero-dependency and `no_std`-compatible on `wasm32`** so the compiled `.wasm` stays tiny and portable.
- **No false claims:** Never describe SafeView as a certified medical device or clinical conformance pass.
- **Add ground-truth fixtures for detector changes:** Any change to flash thresholds, color math, or spatial pooling must keep all true-positive, anti-false-positive, and closed-loop tests passing in `crates/safeview-core/tests/ground_truth.rs`.
- **Keep VRAM and privacy clean:** Always `.close()` evicted `VideoFrame` handles and never send user video frames or telemetry to external servers.
