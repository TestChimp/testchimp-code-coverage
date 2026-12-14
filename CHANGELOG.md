# Changelog

## 0.2.0

### Added

- Go support. The scanner finds functions, methods, `init()` functions and package-level `var X = func(...)` in `.go` files. Function ids use the Go import path as the package (module path of the nearest `go.mod` plus the folder), so multi-module repos and `go.work` layouts resolve to the right module. Generated files (`// Code generated ... DO NOT EDIT.`), `*_test.go`, `vendor/` and `testdata/` are skipped. Go parameter types are normalised without whitespace, except one space between two words: `chan int`, `<-chan int` and `chan<-int`.
- `go-cover` collector, live and deferred. Live mode talks to the `testchimp-go-cover` helper (reset and snapshot over loopback). Deferred mode reads the `covmeta.*` and `covcounters.*` files the server writes at exit. A server killed without a clean exit is reported as not collected, never as zero coverage.
- Component `language: "go"` and `framework` values `gin`, `chi`, `echo` and `fiber`.
- `tree-sitter-go` (MIT) WebAssembly grammar, listed in `NOTICE.md`.
- `examples/go-react`, an end-to-end example with a Go server and a React client.

### Notes

- `SCANNER_VERSION` stays `2`. Existing function ids and body hashes do not change.
- Live mode limitation: the reset zeroes every counter, including those of `init()` and startup code, so treat those as not evaluable in live mode.
- Needs `@testchimp/cli` 2.3.0 and `@testchimp/playwright` 0.6.0 for the `go-cover` collector.

## 0.1.0

- First release: scanner for TypeScript, JavaScript, Java, Python and C#, release change sets from git objects, and the Node inspector, JaCoCo, coverage.py and dotnet-coverage collectors.
