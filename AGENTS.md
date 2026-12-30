# AGENTS.md — urx-cli

## Overview

The `urx` command line tool for the YAMAHA URX22 / URX44 / URX44V: one-shot reads and writes, watches, command files, an interactive console and settings-file import. It consumes the shared library [urx-device](https://github.com/semnil/urx-device) as a pinned Git submodule at `vendor/urx-device`: device definitions, semantic operations and the Device Center transport live there, not here.

## Development

```sh
git submodule update --init
pnpm install --frozen-lockfile
pnpm build-inputs:check   # build-inputs.json agrees with .node-version, package.json and rust-toolchain.toml, and names the published Inno Setup installer
pnpm version:check        # the addon crate's version and Cargo.lock entry match package.json
pnpm typecheck            # the control package, then the source and test configs
pnpm build                # tsc emit of src/ into dist/, then dist/build-info.js from the checkout
pnpm build:native         # the addon into dist/native/; pnpm test loads it
pnpm test                 # vitest: src/**/*.test.ts, test/**/*.test.ts and scripts/**/*.test.mjs
pnpm build:site           # the command reference into dist-site/, from dist/ and site/; remove a previous dist-site/ first
pnpm test:coverage        # dist/ rebuilt with source maps, then the same tests with v8 coverage of src/ into coverage/, src/ measured once, through dist/
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

A local verification names every one of these commands; a command left out is named as left out in the report.

## Boundaries

- **Device semantics belong to urx-device.** This repository owns command parsing, help, terminal and JSON output, exit codes and process lifecycle. A setting, value rule, composition order or request sequence is never re-implemented here, and there is no CLI-only setter. A missing or wrong operation is fixed in urx-device first and adopted here in its own pull request
- **Adoption is a pull request of its own.** It moves the `vendor/urx-device` gitlink to a released urx-device commit, with the adapter and lockfile changes it needs and this repository's checks. Nothing else pins the common commit, and no scheduled update moves it
- **No added device reads or writes.** A command performs the reads and writes its operations define: no equality checks, readback, status polling, retries, automatic reconnection, command replay or settings restoration. `urx self-test` is a separate operation whose contract is the round trip: it alone reads back what it writes and writes back what it read. Tests compare request traces with the defined reads and writes

## Documentation

- **Override of the language rule in the global rules' `rules-documents.md`**: English is the base language. This file is English only and has no Japanese counterpart. Every other document for readers has its English text at its own path and a Japanese counterpart beside it (`README.ja.md`, `CONTRIBUTING.ja.md`, `SECURITY.ja.md`, `CODE_OF_CONDUCT.ja.md`), kept section for section and cross-linked at the top
- **A help text and its Japanese change together.** The site build and `pnpm test build-site` fail on a help text with no Japanese in `site/ja.json` and on an entry no help text uses, so a pull request that changes a summary, a note or an argument's description, an adoption of urx-device included, carries the entries too. A new range, choice or model in a sentence a pattern covers needs none. The pattern list is in order, and the first that fits is taken: read the Japanese a new pattern gives, not only that it gives one
- **Documentation writes no control-protocol parameter number and no raw value.** It names an item the way the unit's screen, its user guide or the command's own help names it
- **This repository is public.** Raw device evidence, real device identifiers, private research notes and links to private material stay out of it — source, comments, documentation, commit messages and pull request bodies alike

## Versioning

- The root `package.json` `version` is the CLI's version and its only hand-edited copy: `pnpm version:write` regenerates the others, and CI fails on drift. A version change is a pull request that carries nothing else, and its merge starts the release: once CI passes on `main`, `.github/workflows/tag-release.yml` tags the merge commit and starts the release workflow on the tag (README.md, "Versioning"). A version already in `package.json` with no tag is released by pushing its tag by hand
- Build tools are pinned to exact versions. `build-inputs.json` is the one record of those of Node, pnpm, Rust and Inno Setup, with the hashes and the signer the builds and the signing require; `.node-version`, `packageManager` in `package.json` and `rust-toolchain.toml` repeat the versions of Node, pnpm and Rust for the tools that read them. The napi crates are pinned with `=` and the napi CLI exactly; napi and napi-derive move together (the `napi` group in `.github/dependabot.yml`). No step resolves a floating `latest`
- The addon and the JavaScript are two halves of one build: the CLI refuses device access unless the bridge revision and the urx-device version and commit the addon reports match its own. Both sides change the bridge revision together (`native/src/lib.rs`, `src/bridge.ts`) whenever an export, a method or a record shape of the addon changes, or what the JavaScript relies on the addon to do
- `pnpm build:release` builds from the recorded commits, never from the working tree, and `pnpm build:bundle --node-archive <path>` assembles the installed bundle from its output. Before you run or change a release, bundle or installer build or the signing, read README.md, "Building and testing", and the header comment of its script. None of these builds removes or replaces an output: remove a previous `dist-*` folder, and the `<output>.work-…` folder a failed build leaves, yourself
- `scripts/check-macos-installer.mjs` and `scripts/check-windows-installer.mjs` install and remove urx-cli, system-wide on macOS and for the user on Windows: run them only on a disposable machine
- When a Dependabot update of a Rust crate stops on a license text, read the header comments of `scripts/rust-notices.mjs` and `scripts/check-recorded-licenses.mjs`

## Repository checks

- The `required checks` ruleset requires the contexts listed in `.github/required-checks.json`, the only copy outside GitHub's settings. A workflow change keeps every pull-request workflow triggering unfiltered, keeps each gate an `if: always()` job that reads `needs.*.result`, and updates that file and the ruleset together
- Every job, and every step that fetches from outside GitHub, carries a `timeout-minutes`; third-party actions are pinned to a 40-character SHA with a version comment; nothing in CI writes to a pull request's branch
- What a workflow does and why is in its header comment and the comments on its jobs: read them before you change the workflow, change them with it, and run the test that holds it: `pnpm test release-workflow`, `tag-release`, `pages-workflow`, `ci-workflow` or `dependabot-auto-merge`
- In `.github/workflows/release.yml` the jobs that hold the signing material run no build code, and the one job that can write runs no repository code. It makes a draft GitHub Release, which a person publishes. No workflow moves a release tag
- Only a run on `main` deploys the command reference (`.github/workflows/pages.yml`)
- In `.github/workflows/ci.yml` each test file runs in one job of each platform
- A Dependabot pull request of patch and minor updates merges on its own once the required checks pass, with the exceptions the header of `.github/workflows/dependabot-auto-merge.yml` names. A major update, and any pull request that is not one verified Dependabot commit at the head, stays open for a person. The branch such a merge leaves behind is deleted by hand

## Conventions

- Commits and pull request titles follow Conventional Commits
- A pull request body follows `.github/PULL_REQUEST_TEMPLATE.md`; `gh pr create --body` replaces the template, so reproduce its sections
- Identifiers and comments in English. Comments describe behavior, not history
- Retain the MIT copyright and permission notice on code moved from urx-router

## Structure

README.md, "Layout", lists the folders. What a file does, step by step, is in its header comment and in the comments on its functions: read them before you change the file, and change them with the code.

- `src/main.ts` is the entry point. It loads a device command's module, and through it the addon, only when the command runs. `src/cli/commands.ts` is the command table that the parser, the help and the command reference read, and `src/cli/settings.ts` binds each setting command to its urx-device setting ID
- `urx device list` is `src/device-list.ts`; a setting's `get`, `set` and `watch` are `src/setting.ts`, with a watch's rows in `src/watch.ts`; the meter watches are `src/meter.ts`; `urx settings apply` is `src/apply.ts`; `urx run` is `src/run.ts`, with the file's lines in `src/command-file.ts`; `urx console` is `src/console/session.ts`; `urx self-test`, which runs in the shell and the console, never in a command file, is `src/self-test.ts`
- The device commands share `src/connect.ts` (the connection), `src/command-run.ts` (the stops and the end of a run), `src/values.ts` (values read and shown), `src/output.ts` (writes and their deadline), `src/result.ts` (the result record, the causes and the exit codes), `src/messages.ts` and `src/diagnostics.ts`
- `src/native/` is the JavaScript side of the addon in `native/`
- `launcher/` is the installed `urx`. It parses no command
- `maintenance/` holds the macOS `urx-install` and `urx-uninstall`. They change only what the installation owns, under its gate held exclusively. `installer/windows/urx-cli.iss` is the per-user Windows installer
- `tools/output/`: the release, bundle and installer builds publish their output through it, whole or not at all
- `vendor/urx-device/` is the shared library at the adopted commit. Never edited here
