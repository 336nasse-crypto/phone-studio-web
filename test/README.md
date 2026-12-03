# Tests

## Unit tests (pure DSP / math modules)

    node --test test/unit-*.test.mjs

Zero dependencies (`node:test` + `node:assert`), synthetic signals only,
about 1-2 s on Node 22. Covers `wav.js`, `residual.js`, `calibrate.js`,
`tempo-detect.js`, `key-detect.js`, `retune.js` (with `tune-worklet.js`)
and `voice-ref.js`.

Note: on Node 22, `node --test test/` does NOT work (a directory argument
is treated as a module path), and a bare `node --test` also picks up
`test/selftest.js` and the Playwright-based `test/e2e-*` files. Use the
glob above for the unit suite.

## Other checks

- `node test/selftest.js` — the original 27-check self-test.
