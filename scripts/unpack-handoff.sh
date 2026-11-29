#!/bin/bash
# Unpacks a tar file that a release job handed on as an artifact into a new
# folder outside the checkout, for a signing job, which holds the signing
# material: the job that made the file ran third-party build code, so the
# file may hold anything. It is listed first and refused unless every entry
# is the one top folder or under it, with no `..` in its path; extracted with
# the system's bsdtar, which refuses absolute paths, `..` and extracting
# through a link; and refused afterwards unless it holds only regular files,
# none with another link to it, and folders. On a refusal nothing of it is
# used: the job fails.
#
# Usage: bash scripts/unpack-handoff.sh <archive.tar> <top folder> <new destination>
set -euo pipefail

if [[ $# -ne 3 || -z "$1" || -z "$2" || -z "$3" ]]; then
  echo "usage: bash scripts/unpack-handoff.sh <archive.tar> <top folder> <new destination>" >&2
  exit 2
fi
archive=$1
top=$2
destination=$3
refuse() {
  echo "unpack-handoff: ${archive} $1" >&2
  exit 1
}
if [[ ! "${top}" =~ ^[a-z][a-z-]*$ ]]; then refuse "names ${top} as its top folder, not a plain folder name"; fi

listing=$(/usr/bin/tar -tf "${archive}")
while IFS= read -r entry; do
  case "${entry}" in
    "${top}" | "${top}/" | "${top}/"*) ;;
    *) refuse "holds an entry outside ${top}/: ${entry}" ;;
  esac
  case "/${entry}/" in
    */../*) refuse "holds an entry with .. in its path: ${entry}" ;;
  esac
done <<< "${listing}"

mkdir "${destination}"
/usr/bin/tar -xf "${archive}" -C "${destination}"
odd=$(find "${destination}" -mindepth 1 \( \( ! -type f ! -type d \) -o \( -type f -links +1 \) \) -print)
if [[ -n "${odd}" ]]; then refuse "holds entries that are not a regular file or a folder: ${odd//$'\n'/ }"; fi
if [[ "$(find "${destination}" -mindepth 1 -maxdepth 1)" != "${destination}/${top}" ]]; then refuse "holds no ${top}/"; fi
