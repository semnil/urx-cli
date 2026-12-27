# urx-cli

[![CI](https://github.com/semnil/urx-cli/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/semnil/urx-cli/actions/workflows/ci.yml)
[![Test coverage](https://codecov.io/gh/semnil/urx-cli/branch/main/graph/badge.svg)](https://codecov.io/gh/semnil/urx-cli)

[日本語](README.ja.md)

The `urx` command: operate a connected YAMAHA URX22, URX44 or URX44V and inspect its current state from a terminal or a script. Device definitions and the Device Center transport come from [urx-device](https://github.com/semnil/urx-device), pinned as a Git submodule at `vendor/urx-device`.

Every command and argument is described in the [command reference](https://urx-cli-doc.semnil.com/), and by `urx <command> --help`.

**Status:** initial development, released as `0.x` versions.

The command displays help and version information and lists online devices (`urx device list`). It reads and writes one setting at a time (`get` and `set`). Use `set` with `--dry-run` to preview a write. Use `watch` to see the current value and every change until you press Ctrl+C. These operations cover the supported settings for the physical inputs, the input source gains, the channel settings, the sends, the buses, the effects, the outputs, the oscillator, the device settings, the knob assignments, the scene and the recorder. It also watches the device's meters (`meter level watch`, `meter reduction watch`).

- `urx settings apply <file>` applies the CURRENT settings of a settings file (`.urxf`) to the connected device, checking the whole file and planning every write before the first, with `--dry-run` to preview them.

- `urx run <file>` runs a command file of `get`, `set` and `settings apply` lines over one connection, checking the whole file first, with `--dry-run` to preview its writes.

- `urx self-test` writes each setting of the connected device to another value and back and reports what it read, with `--dry-run` to read and plan without writing. It never writes +48V, the oscillator, the sample rate, Follow USB or Auto Power OFF, and a successful readback proves only that the address retains the value. It does not verify the physical effect.

- `urx console` opens an interactive session on one device: the same commands, one at a time over one connection, with `device current`, `device use --id <id>` to switch devices and `exit`, the session's command history (Up and Down) and Tab completion of command words, argument names and fixed choices. It needs a terminal for its input and for standard error.

## Layout

| Path | Contents |
| --- | --- |
| `src` | The `urx` command: arguments, terminal and JSON output, exit codes and process lifecycle |
| `native` | The Node-API addon over the urx-device transport (Rust, napi-rs) |
| `launcher` | The installed `urx` program (Rust): it checks the installation and starts the bundled Node with the command |
| `maintenance` | The macOS installer `urx-install` and removal tool `urx-uninstall` (Rust) |
| `installer` | The Windows installer (Inno Setup) |
| `tools/output` | `urx-output` (Rust) makes the build output visible only when all files are ready. If the destination exists, the tool leaves it untouched. |
| `vendor/urx-device` | The shared device library, pinned to a specific commit as a Git submodule |
| `scripts` | Repository tooling: `build-inputs.mjs` checks the build inputs, `build-info.mjs` embeds the versions and commits into the build, `build-native.mjs` builds the addon, `version.mjs` keeps the copies of the CLI version in step |
| `test` | The integration tests, through the built command and the addon, against a local Device Center peer |
| `site` | The command reference's Japanese text, styles, sidebar, filters, icon and pictures for shared links; `scripts/build-site.mjs` makes the pages |
| `notices` | License texts recorded for third-party crates whose packages hold none |
| `build-inputs.json` | The exact Node, pnpm, Rust and Inno Setup versions and the Node archive and Inno Setup installer hashes a build uses |

## Building and testing

Requirements: Node.js 26 (`.node-version`), pnpm (`packageManager` in `package.json`) and rustup, which installs the Rust toolchain pinned in `rust-toolchain.toml`. Clone with the submodule:

```sh
git clone --recurse-submodules https://github.com/semnil/urx-cli.git
cd urx-cli
pnpm install --frozen-lockfile
pnpm build-inputs:check
pnpm version:check
pnpm typecheck
pnpm build
pnpm build:native
pnpm test
```

`pnpm test` loads the addon that `pnpm build:native` built into `dist/native`. `pnpm build:release` builds both from the committed sources instead of the working tree, into `dist-release`, with the licenses of the third-party Rust crates in its programs in `dist-release/notices/rust-crates.txt`; the bundle carries them in `notices/`. `pnpm build:bundle --node-archive <path>` then assembles the installed bundle from `dist-release` and the official Node archive, into `dist-bundle`; it checks the archive against the hash in `build-inputs.json` and downloads nothing. On Windows, `node scripts/build-windows-installer.mjs --iscc <path to ISCC.exe>` compiles the installer from `dist-bundle` into `dist-installer`, with the Inno Setup version that `build-inputs.json` records. On macOS, `node scripts/build-macos-installer.mjs` writes the installer tree to `dist-installer`: `urx-install`, built from the committed sources for the release manifest of `dist-bundle`, beside a copy of the bundle in `urx-cli`, with the record `installer.json` of `urx-install` and that release manifest. `node scripts/build-macos-distribution.mjs` then makes the release's macOS files from that tree, checked against its record, into `dist-macos`: the read-only disk image `urx-cli-<version>-macos-arm64.dmg`, holding the installer tree, and the recovery ZIP `urx-cli-<version>-macos-arm64-recovery.zip`, holding the removal tool `urx-uninstall` with the notices, for removing an installation whose own copy is gone. Neither is signed by this build. `node scripts/sign-macos.mjs` signs between the builds, each step checking what it signs against the record of the build that made it: `programs dist-release` signs the launcher, the addon and the removal tool before `pnpm build:bundle`, so the release manifest lists the signed programs; `installer dist-installer` signs `urx-install` before the distribution build; `image dist-macos dist-installer` checks that the disk image holds exactly that signed installer tree and the recovery ZIP its removal tool and notices, then signs the image and notarizes and staples it. `URX_SIGNING_IDENTITY` names the Developer ID Application identity to sign with, or `-` for an ad-hoc signature, which is never notarized; the image is notarized with a `notarytool` keychain profile named by `URX_NOTARY_PROFILE`, or with `URX_NOTARY_APPLE_ID`, `URX_NOTARY_PASSWORD` and `URX_NOTARY_TEAM_ID`. No build removes or replaces a previous output, an empty folder included: remove `dist-release`, `dist-bundle`, `dist-installer` or `dist-macos` before building it again. A build that fails leaves nothing there; its files stay in a `dist-release.work-…`, `dist-bundle.work-…`, `dist-installer.work-…` or `dist-macos.work-…` folder beside it, which you remove.

`pnpm build:site` makes the command reference from `dist` and `site` into `dist-site`, in English and in Japanese. It writes nothing when a help text has no Japanese in `site/ja.json`, and it too stops when anything is at its output.

## Versioning

The root `package.json` `version` is the CLI's version. It is independent of the urx-device version. `pnpm version:write` regenerates the addon crate's version and its `Cargo.lock` entry from it, and `pnpm version:check` fails when they differ.

A release is the tag `v<version>` on a commit whose `package.json` names that version. Merging a pull request that changes the version makes it: once CI passes on `main`, `.github/workflows/tag-release.yml` tags the merge commit and starts `.github/workflows/release.yml` on the tag, which builds the Windows setup and the macOS disk image and recovery ZIP, signs the macOS files with the repository's Developer ID identity and notarizes the image, and attaches the three files to a draft GitHub Release, published once reviewed.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go through [SECURITY.md](SECURITY.md).

## Disclaimer

This tool talks to the hardware using a control protocol determined by independent analysis, not from official documentation. Sending data to hardware always carries some risk. The software is provided "as is", without warranty of any kind, and the authors are not liable for any damage to hardware, loss of settings, or other loss arising from its use.

## License

[MIT](LICENSE).
