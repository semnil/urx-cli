#!/bin/bash
# The keychain the release workflow's signing jobs sign from (K38): a new
# keychain in the runner's temporary folder holding the Developer ID
# certificate and its key from MACOS_SIGNING_CERT (a base64 PKCS #12 file)
# and MACOS_SIGNING_CERT_PASSWORD, unlocked, its key usable by codesign
# without a prompt, and first in the user's keychain search list. It stops
# unless the keychain then holds a valid code-signing identity named
# MACOS_SIGNING_IDENTITY (by name or by its SHA-1 hash), and writes the
# keychain's path to GITHUB_ENV as URX_SIGNING_KEYCHAIN for the steps after
# it. The certificate file is removed whatever happens; the runner, and with
# it the keychain, is discarded with the job.
#
# Usage: bash scripts/signing-keychain.sh   (on a GitHub-hosted macOS runner)
set -euo pipefail

for name in MACOS_SIGNING_CERT MACOS_SIGNING_CERT_PASSWORD MACOS_SIGNING_IDENTITY RUNNER_TEMP GITHUB_ENV; do
  if [[ -z "${!name:-}" ]]; then
    echo "signing-keychain: ${name} is not set" >&2
    exit 1
  fi
done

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

identities=$(security find-identity -v -p codesigning "${keychain}")
# A certificate's SHA-1 hash, in either case, is matched with the hash the list
# shows in capitals, as codesign takes it in either case; a name, exactly.
if [[ "${MACOS_SIGNING_IDENTITY}" =~ ^[0-9A-Fa-f]{40}$ ]]; then
  wanted=") $(tr '[:lower:]' '[:upper:]' <<< "${MACOS_SIGNING_IDENTITY}") \""
else
  wanted="\"${MACOS_SIGNING_IDENTITY}\""
fi
if ! grep -Fq -e "${wanted}" <<< "${identities}"; then
  echo "signing-keychain: the certificate holds no valid code-signing identity named by MACOS_SIGNING_IDENTITY" >&2
  exit 1
fi
echo "URX_SIGNING_KEYCHAIN=${keychain}" >> "${GITHUB_ENV}"
