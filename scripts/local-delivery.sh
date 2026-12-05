#!/usr/bin/env sh

set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "local-delivery.sh supports macOS only (it builds and signs .app bundles)" >&2
  exit 1
fi

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cargo_driver="$repo_root/scripts/cargo-vip.sh"
mode=${1:-verify}
rust_target=$(rustc -vV | sed -n 's/^host: //p')

if [ -z "$rust_target" ]; then
  echo "could not determine the Rust host target" >&2
  exit 1
fi

if [ "${2:-}" = "--offline" ] || [ "${1:-}" = "--offline" ]; then
  export CARGO_NET_OFFLINE=true
  [ "$mode" = "--offline" ] && mode=verify
fi

usage="usage: scripts/local-delivery.sh [verify|quick|stable|stable-hybrid|experimental|experimental-inspector] [--offline]"

case "$mode" in
  verify | quick | stable | stable-hybrid | experimental | experimental-inspector) ;;
  -h | --help)
    echo "$usage"
    exit 0
    ;;
  *)
    echo "unknown mode: $mode" >&2
    echo "$usage" >&2
    exit 2
    ;;
esac

run_tauri() {
  tauri_bin=""
  if command -v cargo-tauri >/dev/null 2>&1; then
    tauri_bin=$(command -v cargo-tauri)
  elif [ -n "${CARGO_HOME:-}" ] && [ -x "$CARGO_HOME/bin/cargo-tauri" ]; then
    tauri_bin="$CARGO_HOME/bin/cargo-tauri"
  elif [ -x "$HOME/.cargo/bin/cargo-tauri" ]; then
    tauri_bin="$HOME/.cargo/bin/cargo-tauri"
  else
    echo "cargo-tauri is not installed; run: cargo install tauri-cli --version '^2.11'" >&2
    exit 1
  fi

  VIP_INDEX_DEFAULT="sparse+https://crates.vip/crates-vip-57489e0cc84854db/"
  export CARGO_REGISTRIES_VIP_INDEX="${CARGO_REGISTRIES_VIP_INDEX:-$VIP_INDEX_DEFAULT}"
  export RUSTC_BOOTSTRAP="${RUSTC_BOOTSTRAP:-arc_swap}"

  if [ "${CARGO_NET_OFFLINE:-false}" != "true" ] && command -v cargo-vip >/dev/null 2>&1 && {
    [ -n "${CARGO_VIP_TOKEN:-}" ] || [ -n "${CARGO_VIP_KEY_ID:-}" ] || { [ -n "${HOME:-}" ] && [ -f "$HOME/.config/cargo-vip/credentials.toml" ]; }
  }; then
    vip_env_file=$(mktemp "${TMPDIR:-/tmp}/az-vip-env.XXXXXX")
    vip_pid=""
    cleanup_vip() {
      [ -n "$vip_pid" ] && kill "$vip_pid" 2>/dev/null || true
      rm -f "$vip_env_file"
    }
    trap cleanup_vip EXIT INT TERM
    cargo-vip --serve env >"$vip_env_file" &
    vip_pid=$!
    vip_try=0
    while [ "$vip_try" -lt 100 ] && [ ! -s "$vip_env_file" ]; do
      if ! kill -0 "$vip_pid" 2>/dev/null; then
        break
      fi
      sleep 0.1
      vip_try=$((vip_try + 1))
    done
    if [ ! -s "$vip_env_file" ]; then
      cleanup_vip
      trap - EXIT INT TERM
      echo "cargo-vip --serve env failed to start loopback registry proxy" >&2
      exit 1
    fi
    # shellcheck disable=SC1090
    . "$vip_env_file"
    "$tauri_bin" "$@"
    rc=$?
    cleanup_vip
    trap - EXIT INT TERM
    return "$rc"
  fi

  "$tauri_bin" "$@"
}

pin_diagnostics_env() {
  # Inspector control is owned by the AgencyZero Settings toggle. A QA or
  # rescue launch may override it with `--blitz-control`; no descriptor
  # environment variable is injected into a bundle.
  #
  # LSEnvironment is read by launchd from the bundle itself, so it holds for
  # every way the app can start. Applied here rather than in tauri.conf.json
  # because this belongs to a local diagnostics build and must never ship.
  #
  # BLITZ_FRAME_STATS turns on the once-per-second `[blitz-frame]` line, which
  # carries the per-scene layer counts. Those are the one renderer figure the
  # MCP surface does not expose, so the file is the only way to read them, and
  # a Finder-launched bundle has nowhere to send stderr. It appends, so delete
  # target/blitz-frame.log before a run you intend to read.
  bundle=$1
  plist="$bundle/Contents/Info.plist"
  plutil -remove LSEnvironment "$plist" >/dev/null 2>&1 || true
  plutil -insert LSEnvironment -xml \
    "<dict>
       <key>BLITZ_INCREMENTAL</key><string>1</string>
       <key>BLITZ_FRAME_STATS</key><string>1</string>
       <key>BLITZ_FRAME_STATS_FILE</key><string>$repo_root/target/blitz-frame.log</string>
     </dict>" "$plist"
  # Editing Info.plist after bundling invalidates the signature, and macOS then
  # refuses to launch the app at all: `open` fails with -54 and nothing starts.
  # The bundle is ad-hoc signed to begin with, so re-signing ad-hoc restores it
  # without needing an identity.
  codesign --force --sign - --options runtime "$bundle" >/dev/null 2>&1
  codesign --verify --strict "$bundle" || {
    echo "bundle signature is invalid after pinning diagnostics env" >&2
    exit 1
  }
  echo "==> pinned diagnostics env in $(basename "$bundle")"
}

# Ask a running copy of the bundle to quit, and wait for it to go.
#
# Replacing a bundle under a live process deletes the executable and signature
# pages it is still mapped to, and macOS then SIGKILLs it for an invalid
# signature. That arrives with no shutdown, so the single-writer store is cut
# off mid-write, and it looks from the outside exactly like the app crashed.
#
# So the running copy is asked to quit first, and only ever asked. TERM lets the
# app run its own shutdown; it is never escalated to KILL, because a hard kill
# is the very failure this exists to prevent. If it will not go, the build stops
# and says so rather than pulling the bundle out from under it.
quit_running_bundle() {
  bundle=$1
  executable="$bundle/Contents/MacOS/az-gui"
  [ -x "$executable" ] || return 0

  pids=$(pgrep -f "$executable" 2>/dev/null || true)
  [ -n "$pids" ] || return 0

  echo "==> asking $(basename "$bundle") to quit"
  # shellcheck disable=SC2086 # word splitting is how the pid list is passed
  kill -TERM $pids 2>/dev/null || true

  # Ten seconds is a graceful shutdown that has finished draining, not a
  # deadline the app is racing: it flushes and exits well inside that.
  quit_attempt=0
  while [ "$quit_attempt" -lt 100 ]; do
    pids=$(pgrep -f "$executable" 2>/dev/null || true)
    if [ -z "$pids" ]; then
      echo "==> it quit"
      return 0
    fi
    sleep 0.1
    quit_attempt=$((quit_attempt + 1))
  done

  echo "$(basename "$bundle") did not quit after SIGTERM." >&2
  echo "It is deliberately not killed: replacing the bundle under a live" >&2
  echo "process corrupts the store. Quit it and run this again." >&2
  exit 1
}

publish_bundle() {
  built_bundle=$1
  published_bundle=$2

  # The installed Tauri CLI is x86_64 while this Rust host and its sidecar are
  # ARM, so `--target` is required. Cargo stages that bundle below the target
  # triple; publish it to the canonical local-launch path only after bundling
  # succeeds, moving rather than copying so no duplicate app remains.
  if [ "$built_bundle" != "$published_bundle" ]; then
    # Before the `rm -rf`, never after: that is the call that pulls the mapped
    # executable out from under a running copy.
    quit_running_bundle "$published_bundle"
    rm -rf "$published_bundle"
    mkdir -p "$(dirname "$published_bundle")"
    mv "$built_bundle" "$published_bundle"
  fi

  assert_frontend_is_embedded "$published_bundle"
}

# Refuse to hand over a bundle whose frontend predates the built assets.
#
# Tauri compiles `dist` into the executable, so a bundle built before the last
# frontend build carries the *previous* CSS and JavaScript with no sign of it:
# the app launches, behaves, and silently lacks the change it was built for.
# That shipped three times in one session, each time reported as "nothing seems
# changed", and each round trip cost a rebuild to disprove.
#
# Timestamps rather than contents, because the assets are compressed into the
# binary and cannot be grepped.
assert_frontend_is_embedded() {
  bundle=$1
  binary="$bundle/Contents/MacOS/az-gui"
  dist="$repo_root/apps/gui/dist"

  [ -x "$binary" ] || return 0
  [ -d "$dist" ] || return 0

  newest=$(find "$dist" -type f -newer "$binary" -print -quit 2>/dev/null)
  if [ -n "$newest" ]; then
    echo "==> the bundle predates the frontend: $newest is newer than the binary" >&2
    echo "    rebuild without --config '{\"build\":{\"beforeBuildCommand\":\"\"}}', or" >&2
    echo "    run the frontend build first so the assets are embedded" >&2
    exit 1
  fi
}

if [ "$mode" != "quick" ]; then
  echo "==> frontend"
  (
    cd "$repo_root/apps/gui/frontend"
    bun run lint
    bun run build
  )

  echo "==> rust"
  (
    cd "$repo_root"
    "$cargo_driver" fmt --all --check
    # Not `--all-features`. `blitz-runtime` and `webview-runtime` are mutually
    # exclusive, and `apps/gui/src/main.rs` makes enabling both a compile error,
    # so the flag that means "check everything" is the one flag this workspace
    # cannot take: it fails before any lint or test runs. Name the runtime that
    # ships, with the inspector `stable` builds against.
    "$cargo_driver" clippy --workspace --all-targets --features az-gui/blitz-inspector -- -D warnings
    # Store-backed tests open several files apiece. macOS's default descriptor
    # ceiling can make the parallel harness fail with `Too many open files`,
    # masking healthy assertions as a broken release. Serial execution adds less
    # than a second here and keeps the delivery gate deterministic.
    RUST_TEST_THREADS=${RUST_TEST_THREADS:-1} "$cargo_driver" test --workspace --features az-gui/blitz-inspector
  )
fi

if [ "$mode" != "verify" ]; then
  echo "==> WorkTable v2 migration reader"
  "$repo_root/scripts/stage-wt-v2-reader-sidecar.sh"
fi

case "$mode" in
  verify)
    echo "==> verified"
    ;;
  quick)
    # Swap the binary inside the bundle that is already there.
    #
    # Bundling is the slow half of `stable`, and for a Rust-only change every
    # part of it is invariant: the frontend dist is already embedded, the
    # sidecar is untouched, and Info.plist keeps the pinned LSEnvironment. Only
    # `az-gui` differs, so build that alone and drop it in.
    #
    # No test gate either. This is the inner loop of a measure-fix-measure
    # cycle, so run `verify` or `stable` before anything leaves the machine.
    bundle="$repo_root/target/release/bundle/macos/AgencyZero.app"
    if [ ! -d "$bundle" ]; then
      echo "no bundle at $bundle; run 'stable' once first" >&2
      exit 1
    fi
    # The frontend dist is embedded into the binary at compile time, so a
    # Rust-only rebuild silently ships whatever `dist` happens to hold. Build
    # it, but without the test and lint gate: this is the inner loop.
    echo "==> frontend dist"
    (
      cd "$repo_root/apps/gui/frontend"
      bun run build
    )
    echo "==> az-gui (Blitz inspector)"
    (
      cd "$repo_root"
      "$cargo_driver" build --release --features blitz-inspector -p az-gui
    )
    # Overwriting the executable and re-signing below both hit a running copy:
    # macOS SIGKILLs it for the signature it no longer matches, which reads as a
    # crash and cuts off the store mid-write. Ask it to quit first.
    quit_running_bundle "$bundle"
    cp "$repo_root/target/release/az-gui" "$bundle/Contents/MacOS/az-gui"
    cp "$repo_root/apps/gui/binaries/agencyzero-wt-v2-reader-$rust_target" \
      "$bundle/Contents/MacOS/agencyzero-wt-v2-reader"
    # Carry the version across too.
    #
    # `Info.plist` is written by the bundler, which `quick` does not run, so the
    # plist keeps whatever version the last *full* build had. The Settings pane
    # reads `az_core::VERSION` and shows the truth, while Finder, `mdls` and
    # anything else reading the bundle show a version one or more bumps behind.
    # Two answers to "which build is this", disagreeing, is worse than one slow
    # build: same failure as the mtime below.
    version=$(awk -F'"' '/^version = "/ {print $2; exit}' "$repo_root/Cargo.toml")
    if [ -n "$version" ]; then
      plutil -replace CFBundleShortVersionString -string "$version" "$bundle/Contents/Info.plist" || true
      plutil -replace CFBundleVersion -string "$version" "$bundle/Contents/Info.plist" || true
      echo "==> version $version"
    fi
    # Replacing a binary invalidates the bundle signature, and macOS then
    # refuses to launch it at all. Ad-hoc again, as the bundle already was.
    codesign --force --sign - --options runtime "$bundle" >/dev/null 2>&1
    codesign --verify --strict "$bundle" || {
      echo "bundle signature is invalid after swapping the binary" >&2
      exit 1
    }
    # Date the bundle to match the binary inside it.
    #
    # Swapping `Contents/MacOS/az-gui` leaves the enclosing directory's mtime
    # untouched, so Finder, `ls` and every other date the eye lands on keep
    # showing the last *full* bundle build. A fresh binary then reads as a
    # build that silently did nothing, which is worse than a slow build.
    # Touching a directory changes no content, so the signature survives.
    touch "$bundle" "$bundle/Contents/Info.plist"
    codesign --verify --strict "$bundle" || {
      echo "bundle signature is invalid after restamping the date" >&2
      exit 1
    }
    echo "$bundle"
    ls -ld "$bundle" "$bundle/Contents/MacOS/az-gui"
    ;;
  stable)
    echo "==> AgencyZero.app (Blitz inspector)"
    (
      cd "$repo_root/apps/gui"
      run_tauri build \
        --target "$rust_target" \
        --features blitz-inspector \
        --config '{"bundle":{"createUpdaterArtifacts":false}}'
    )
    publish_bundle \
      "$repo_root/target/$rust_target/release/bundle/macos/AgencyZero.app" \
      "$repo_root/target/release/bundle/macos/AgencyZero.app"
    pin_diagnostics_env "$repo_root/target/release/bundle/macos/AgencyZero.app"
    echo "$repo_root/target/release/bundle/macos/AgencyZero.app"
    ;;
  stable-hybrid)
    # The same bundle as `stable`, rendered by the hybrid pipeline instead of
    # Vello, so the two can be measured against each other.
    #
    # This exists because the renderer, not the application, dominates this
    # app's memory. A stable instance measured 1673 MB of physical footprint, of
    # which 1033 MB was "Owned physical footprint (unmapped) (graphics)" plus
    # 105 MB of IOSurface and IOAccelerator, against 500 MB of heap. Comparing
    # the two pipelines is therefore the first measurement worth taking, and it
    # needs no code change at all.
    #
    # Published beside the Vello bundle rather than over it, because a
    # comparison needs both halves present at once.
    echo "==> AgencyZero Hybrid.app (Blitz inspector, hybrid renderer)"
    (
      cd "$repo_root/apps/gui"
      run_tauri build \
        --target "$rust_target" \
        --features blitz-hybrid \
        --config '{"bundle":{"createUpdaterArtifacts":false}}'
    )
    publish_bundle \
      "$repo_root/target/$rust_target/release/bundle/macos/AgencyZero.app" \
      "$repo_root/target/release/bundle/macos/AgencyZero Hybrid.app"
    pin_diagnostics_env "$repo_root/target/release/bundle/macos/AgencyZero Hybrid.app"
    echo "$repo_root/target/release/bundle/macos/AgencyZero Hybrid.app"
    ;;
  experimental)
    # Experimental is the field-debug channel. Keep its ordinary local build
    # identical to the release workflow: diagnostics must not depend on callers
    # remembering a second, similarly named mode.
    echo "==> AgencyZero Experimental.app (Blitz inspector)"
    (
      cd "$repo_root/apps/gui"
      run_tauri build \
        --target "$rust_target" \
        --features experimental,blitz-inspector \
        --config tauri.experimental.conf.json \
        --config '{"bundle":{"createUpdaterArtifacts":false}}'
    )
    publish_bundle \
      "$repo_root/target/$rust_target/release/bundle/macos/AgencyZero Experimental.app" \
      "$repo_root/target/release/bundle/macos/AgencyZero Experimental.app"
    pin_diagnostics_env "$repo_root/target/release/bundle/macos/AgencyZero Experimental.app"
    echo "$repo_root/target/release/bundle/macos/AgencyZero Experimental.app"
    ;;
  experimental-inspector)
    # Same bundle as `experimental`, plus the Blitz diagnostics surface, which
    # is what makes the renderer controllable and debuggable from outside.
    # `blitz-inspector` already implies `blitz-runtime`, so naming both would
    # be redundant rather than additive. It publishes over the same path, so
    # the build stamp in Settings is what tells the two apart once installed.
    echo "==> AgencyZero Experimental.app (Blitz inspector)"
    (
      cd "$repo_root/apps/gui"
      run_tauri build \
        --target "$rust_target" \
        --features experimental,blitz-inspector \
        --config tauri.experimental.conf.json \
        --config '{"bundle":{"createUpdaterArtifacts":false}}'
    )
    publish_bundle \
      "$repo_root/target/$rust_target/release/bundle/macos/AgencyZero Experimental.app" \
      "$repo_root/target/release/bundle/macos/AgencyZero Experimental.app"
    echo "$repo_root/target/release/bundle/macos/AgencyZero Experimental.app"
    ;;
esac
