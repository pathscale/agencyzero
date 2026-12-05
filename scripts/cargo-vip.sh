#!/usr/bin/env sh
set -eu

VIP_INDEX_DEFAULT="sparse+https://crates.vip/crates-vip-57489e0cc84854db/"
export CARGO_REGISTRIES_VIP_INDEX="${CARGO_REGISTRIES_VIP_INDEX:-$VIP_INDEX_DEFAULT}"
export RUSTC_BOOTSTRAP="${RUSTC_BOOTSTRAP:-arc_swap}"

if [ "${CARGO_NET_OFFLINE:-false}" = "true" ] || [ -n "${CARGO_VIP_ACTIVE:-}" ]; then
  exec cargo "$@"
fi

has_vip_credentials=0
if [ -n "${CARGO_VIP_TOKEN:-}" ] || [ -n "${CARGO_VIP_KEY_ID:-}" ]; then
  has_vip_credentials=1
elif [ -n "${HOME:-}" ] && [ -f "$HOME/.config/cargo-vip/credentials.toml" ]; then
  has_vip_credentials=1
fi

if command -v cargo-vip >/dev/null 2>&1 && [ "$has_vip_credentials" = 1 ]; then
  unset CARGO
  exec cargo-vip "$@"
fi

exec cargo "$@"
