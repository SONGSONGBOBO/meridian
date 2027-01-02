#!/bin/bash
# Manual installation closes the TV app before the usual installation checks.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
case "${1:---install}" in
  --check) action=check ;;
  --build) action=build ;;
  --install) action=update ;;
  *) echo "Usage: $0 [--check|--build|--install]" >&2; exit 2 ;;
esac
args=("$action" --project "$PWD" --television)
if [[ "$action" == update ]]; then
    args+=(--close-tv-app)
fi
if [[ -n "${MERIDIAN_TV_ID:-}" ]]; then
    args+=(--target "$MERIDIAN_TV_ID")
fi
exec /usr/bin/python3 -IB apps/apple/Signing/MeridianSigning.py "${args[@]}"
