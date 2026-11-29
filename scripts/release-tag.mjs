// What a release tag is: `v` followed by the CLI's version, as the root
// package.json of the tagged commit names it (V5: MAJOR.MINOR.PATCH, with no
// prerelease form). The release workflow's check-tag runs this at the tag;
// its `on.push.tags` glob, which cannot run a script, admits a superset.
//
// Usage: node scripts/release-tag.mjs <tag>
//   accepted      prints the version, without the `v`, on stdout and exits 0
//   declined      prints why on stderr and exits 1
//   called wrong  exits 2: no argument, more than one, or an empty one

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalVersion } from "./version.mjs";

/** Why `tag` is not the release tag of `version`, or null when it is. */
export function releaseTagProblem(tag, version) {
  if (tag === `v${version}`) return null;
  return `${tag} is not a release tag of this commit: its release tag is v${version}, from the root package.json`;
}

function main(argv) {
  if (argv.length !== 1 || argv[0] === "") {
    process.stderr.write("usage: node scripts/release-tag.mjs <tag>\n");
    return 2;
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const version = canonicalVersion(readFileSync(join(root, "package.json"), "utf8"));
  const problem = releaseTagProblem(argv[0], version);
  if (problem !== null) {
    process.stderr.write(`${problem}\n`);
    return 1;
  }
  process.stdout.write(`${version}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
