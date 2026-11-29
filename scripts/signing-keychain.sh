#!/bin/bash
# The keychain the release workflow's signing jobs sign from (K38): a new
# keychain in the runner's temporary folder holding the Developer ID
# certificate and its key from MACOS_SIGNING_CERT (a base64 PKCS #12 file)
# and MACOS_SIGNING_CERT_PASSWORD, unlocked, its key usable by codesign
# without a prompt, and first in the user's keychain search list.
#
# The identity the steps after it sign with is the one MACOS_SIGNING_IDENTITY
# names, by name or by its SHA-1 hash, which the keychain must then hold as a
# valid code-signing identity. Without MACOS_SIGNING_IDENTITY it is the one
# valid Developer ID Application identity the certificate holds, by its hash;
# it stops when the certificate holds none or more than one. It writes the
# keychain's path to GITHUB_ENV as URX_SIGNING_KEYCHAIN and the identity as
# URX_SIGNING_IDENTITY, which scripts/sign-macos.mjs reads. The certificate
# file is removed whatever happens; the runner, and with it the keychain, is
# discarded with the job.
#
# Usage: bash scripts/signing-keychain.sh   (on a GitHub-hosted macOS runner)
set -euo pipefail

for name in MACOS_SIGNING_CERT MACOS_SIGNING_CERT_PASSWORD RUNNER_TEMP GITHUB_ENV; do
  if [[ -z "${!name:-}" ]]; then
    echo "signing-keychain: ${name} is not set" >&2
    exit 1
  fi
done
named="${MACOS_SIGNING_IDENTITY:-}"
# One identity on one line: what is matched below and written to GITHUB_ENV, a file of lines.
case "${named}" in
  *$'\n'* | *$'\r'*)
    echo "signing-keychain: MACOS_SIGNING_IDENTITY holds a line break; it names one identity" >&2
    exit 1
    ;;
esac

keychain="${RUNNER_TEMP}/urx-signing.keychain-db"
certificate="${RUNNER_TEMP}/urx-signing.p12"
trap 'rm -f "${certificate}"' EXIT
password=$(uuidgen)

printf '%s' "${MACOS_SIGNING_CERT}" | base64 --decode > "${certificate}"
security create-keychain -p "${password}" "${keychain}"
security set-keychain-settings -lut 21600 "${keychain}"
security unlock-keychain -p "${password}" "${keychain}"
security import "${certificate}" -k "${keychain}" -f pkcs12 -P "${MACOS_SIGNING_CERT_PASSWORD}" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${password}" "${keychain}" > /dev/null

# This keychain first, then the user's own, which hold the system's intermediates.
searched=("${keychain}")
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line#\"}"
  searched+=("${line%\"}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "${searched[@]}"

# Each valid identity on a line of its own: `  1) <SHA-1 hash in capitals> "<name>"`.
identities=$(security find-identity -v -p codesigning "${keychain}")
if [[ -n "${named}" ]]; then
  # A certificate's SHA-1 hash, in either case, is matched with the hash the list
  # shows in capitals, as codesign takes it in either case; a name, exactly.
  if [[ "${named}" =~ ^[0-9A-Fa-f]{40}$ ]]; then
    wanted=") $(tr '[:lower:]' '[:upper:]' <<< "${named}") \""
  else
    wanted="\"${named}\""
  fi
  if ! grep -Fq -e "${wanted}" <<< "${identities}"; then
    echo "signing-keychain: the certificate holds no valid code-signing identity named by MACOS_SIGNING_IDENTITY" >&2
    exit 1
  fi
  identity="${named}"
else
  hashes=$(sed -n -E 's/^[[:space:]]*[0-9]+\) ([0-9A-F]{40}) "Developer ID Application: .*"$/\1/p' <<< "${identities}")
  count=0
  if [[ -n "${hashes}" ]]; then count=$(printf '%s\n' "${hashes}" | wc -l | tr -d '[:space:]'); fi
  if [[ "${count}" != 1 ]]; then
    echo "signing-keychain: the certificate holds ${count} valid Developer ID Application identities, not one; set MACOS_SIGNING_IDENTITY to the one to sign with" >&2
    exit 1
  fi
  identity="${hashes}"
fi
{
  echo "URX_SIGNING_KEYCHAIN=${keychain}"
  echo "URX_SIGNING_IDENTITY=${identity}"
} >> "${GITHUB_ENV}"
