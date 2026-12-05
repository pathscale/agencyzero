# Native Ekojit integration requirements

This records the integration boundary represented by the current GUI and
preview changes. It is a source review, not runtime acceptance.

## Required wiring

- Resolve `ps-blitz-script-ekojit` alongside the matching Blitz and Izumo
  release line. Do not introduce duplicate renderer or script trait identities.
- Keep the application's `Document` adapter responsible for forwarding DOM
  access, UI events, polling, settling, visibility, lifecycle, and teardown to
  the native document.
- Preserve the host bridge for evaluation, JSON evaluation, IPC, current URL,
  and poll hooks. Keep callbacks attached to the document that owns their
  runtime state.
- Keep the deterministic preview's embedded asset fetcher and capture path
  independent from the application's production asset loading.
- Declare Ekojit as a non-optional preview dependency while preview source
  constructs its document unconditionally. The application may keep the
  dependency optional because its `blitz-runtime` feature gates the integration.

## Published dependency sources

`ps-blitz-script-ekojit` resolves from the private `vip` registry through
`cargo vip`. Set `CARGO_REGISTRIES_VIP_INDEX` to the PathScale sparse index and
provide cargo-vip credentials before resolving either application manifest.
Izumo, ps-blitz, and blitz-control-protocol resolve from crates.io. Neither
manifest relies on a repository-relative sibling path.

## Remaining integration work

- The GUI and preview diagnostic batches expose console and error entries
  without lost-entry accounting.
- Review error propagation from runtime setup and IPC registration. Current
  adapters intentionally discard some setup/evaluation results, so failures
  may not reach the caller.
- Validate the actual supported feature combinations and the native GUI and
  preview paths when runtime verification is authorized.

## Exclusions

Do not add statistical lexical identity, proxy learning, or benchmark-specific
behavior to this integration. Do not claim runtime acceptance from source
inspection alone.
