# urx-cli

[![CI](https://github.com/semnil/urx-cli/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/semnil/urx-cli/actions/workflows/ci.yml)
[![テストのカバレッジ](https://codecov.io/gh/semnil/urx-cli/branch/main/graph/badge.svg)](https://codecov.io/gh/semnil/urx-cli)

[English](README.md)

`urx` コマンド。つないだ YAMAHA URX22・URX44・URX44V を、端末やスクリプトから操作し、今の状態を調べる。機器の定義と Device Center との通信は [urx-device](https://github.com/semnil/urx-device) のものを使い、`vendor/urx-device` に固定した Git サブモジュール (別のリポジトリの特定のコミットを取り込む仕組み) として取り込む。

全てのコマンドと引数の説明は、[コマンドリファレンス](https://urx-cli-doc.semnil.com/ja/)と `urx <command> --help` (英語) にある。

**状態:** 初期の開発中で、`0.x` の版として出している。

コマンドはヘルプと版を表示し、オンラインの機器を一覧にする (`urx device list`)。対応する物理入力・入力元のゲイン・チャンネル・センド・バス・エフェクト・出力・オシレーター・機器全体・ノブの割り当て・シーン・録音の設定は、1 件ずつ読み書きでき (`get` と、`--dry-run` も使える `set`)、1 件ずつ監視できる (`watch`。今の値を表示し、そのあと変わるたびに表示する。Ctrl+C で終わる)。機器のメーターも監視できる (`meter level watch`・`meter reduction watch`)。

- `urx settings apply <ファイル>` は、設定ファイル (`.urxf`) の CURRENT の設定を、接続した機器に書き込む。ファイル全体を確かめ、全ての書き込みの計画を立ててから、最初の書き込みを送る (`--dry-run` で書き込みを送らずに確かめられる)。

- `urx run <ファイル>` は、`get`・`set`・`settings apply` の行を並べたコマンドファイルを、ファイル全体を先に確かめてから、1 つの接続で上から順に実行する (`--dry-run` で書き込みを送らずに確かめられる)。

- `urx self-test` は、接続した機器の各設定を別の値に書いてから元の値に書き戻し、読み取った値を報告する (`--dry-run` で書き込まずに読み取りと計画だけを行う)。+48V・オシレーター・サンプリングレート・Follow USB・Auto Power OFF は書かない。書いた値が読み戻せても、そのアドレスが値を保てることを示すだけで、設定が機器の上で何をするかは示さない。

- `urx console` は 1 台の機器との対話セッションを開く。同じコマンドを 1 つの接続で 1 つずつ実行でき、`device current`・機器を切り替える `device use --id <ID>`・`exit` も使える。入力と標準エラー出力に端末が要る。そのセッションの間のコマンドの履歴 (上下の矢印キー) と、コマンドの語・引数の名前・決まった選択肢の Tab での補完が使える。

## 配置

| パス | 中身 |
| --- | --- |
| `src` | `urx` コマンド: 引数・端末と JSON の出力・終了コード・プロセスの始まりと終わり |
| `native` | urx-device の通信の上に作る Node-API のアドオン (Rust、napi-rs) |
| `launcher` | インストールされる `urx` のプログラム (Rust)。インストールを確かめてから、同梱の Node でコマンドを動かす |
| `maintenance` | macOS のインストーラー `urx-install` と削除の道具 `urx-uninstall` (Rust) |
| `installer` | Windows のインストーラー (Inno Setup) |
| `tools/output` | `urx-output` (Rust) は、すべてのファイルがそろってからビルド結果を出力先に置く。出力先がすでに存在する場合は変更しない |
| `vendor/urx-device` | Git のサブモジュールとして特定のコミットに固定した、機器を扱う共通ライブラリー |
| `scripts` | リポジトリの道具: `build-inputs.mjs` はビルドの入力を確かめ、`build-info.mjs` は版とコミットをビルドに埋め込み、`build-native.mjs` はアドオンを組み立て、`version.mjs` は CLI の版の写しをそろえる |
| `test` | 結合テスト。組み立てたコマンドとアドオンを通し、手元で応答する Device Center の代わりを相手にする |
| `site` | コマンドリファレンスの日本語の文・見た目・サイドバー・絞り込み・アイコン・共有したときの絵。ページは `scripts/build-site.mjs` が作る |
| `notices` | パッケージにライセンスの文が無い第三者のクレートのために、このリポジトリが記録したライセンスの文 |
| `build-inputs.json` | ビルドに使う Node・pnpm・Rust・Inno Setup の正確な版と、Node のアーカイブと Inno Setup のインストーラーのハッシュ |

## ビルドとテスト

必要なもの: Node.js 26 (`.node-version`)、pnpm (`package.json` の `packageManager`)、rustup (`rust-toolchain.toml` に固定した Rust のツールチェーンを入れる)。サブモジュールごと取得する:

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

`pnpm test` は、`pnpm build:native` が `dist/native` に組み立てたアドオンを読み込む。`pnpm build:release` は、作業ツリーではなくコミット済みのソースから両方を `dist-release` に組み立てる。このとき、プログラムに入る他者の Rust の部品のライセンスを `dist-release/notices/rust-crates.txt` に書き、インストールする一式はそれを `notices/` に収める。`pnpm build:bundle --node-archive <path>` は、その `dist-release` と Node の公式アーカイブから、インストールする一式を `dist-bundle` に組み立てる。アーカイブは `build-inputs.json` のハッシュと照らし、何もダウンロードしない。Windows では、`node scripts/build-windows-installer.mjs --iscc <ISCC.exe のパス>` が、`build-inputs.json` に記録した版の Inno Setup で、`dist-bundle` からインストーラーを `dist-installer` に組み立てる。macOS では、`node scripts/build-macos-installer.mjs` が、インストーラー一式を `dist-installer` に書く。中身は、コミット済みのソースから `dist-bundle` のリリースマニフェスト向けに組み立てた `urx-install` と、その隣の `urx-cli` に置いた一式の写しと、`urx-install` とそのリリースマニフェストを記録した `installer.json` である。続けて `node scripts/build-macos-distribution.mjs` が、その一式を記録と照らしてから、リリースの macOS 向けのファイルを `dist-macos` に作る。インストーラー一式を収めた読み取り専用のディスクイメージ `urx-cli-<version>-macos-arm64.dmg` と、削除ツール `urx-uninstall` をライセンス表記と一緒に収めた復旧用の ZIP `urx-cli-<version>-macos-arm64-recovery.zip` である。復旧用の ZIP は、インストールした側の削除ツールが無くなったときに、インストールを削除するためのものである。このビルドはどちらにも署名しない。署名は、ビルドとビルドの間で `node scripts/sign-macos.mjs` が行う。どの段も、署名するものを、それを作ったビルドの記録と照らしてから署名する。`programs dist-release` は `pnpm build:bundle` の前に launcher・アドオン・削除ツールに署名し、リリースマニフェストが署名済みのプログラムを載せるようにする。`installer dist-installer` は配布物のビルドの前に `urx-install` に署名する。`image dist-macos dist-installer` は、ディスクイメージが署名済みのインストーラー一式とまったく同じ中身であることと、復旧用の ZIP がその削除ツールとライセンス表記だけを収めていることを確かめてから、ディスクイメージに署名し、公証 (Apple がファイルを検査して発行する証明) を受けて、その証明 (ticket) をイメージに付ける。`URX_SIGNING_IDENTITY` には署名に使う Developer ID Application の証明書の名前を入れる。`-` を入れると ad-hoc 署名 (証明書を使わない署名) になり、公証は受けない。公証には、`URX_NOTARY_PROFILE` が名前を指す `notarytool` のキーチェーンのプロファイルか、`URX_NOTARY_APPLE_ID`・`URX_NOTARY_PASSWORD`・`URX_NOTARY_TEAM_ID` を使う。どのビルドも前の出力を消さず、置き換えもしない (空のフォルダーも同じ)。もう一度組み立てる前に、`dist-release`・`dist-bundle`・`dist-installer`・`dist-macos` を自分で消す。失敗したビルドは出力の場所に何も残さず、書いたファイルを隣の `dist-release.work-…`・`dist-bundle.work-…`・`dist-installer.work-…`・`dist-macos.work-…` のフォルダーに残すので、それを自分で消す。

`pnpm build:site` は、`dist` と `site` からコマンドリファレンスを英語と日本語で作り、`dist-site` に置く。`site/ja.json` に日本語の無いヘルプの文があるときは、何も書かない。出力の場所に何かあるときは、これも止まる。

## 版

ルートの `package.json` の `version` が CLI の版。urx-device の版とは別に決める。`pnpm version:write` がアドオンのクレートの版と `Cargo.lock` のその項目をここから作り直し、`pnpm version:check` はどれかが違うと失敗する。

リリースは、`package.json` がその版を書いたコミットに付けるタグ `v<version>` である。版を変える PR をマージすると、このタグが付く。`main` の CI が通った後、`.github/workflows/tag-release.yml` がマージコミットにタグを付け、そのタグで `.github/workflows/release.yml` を起動する。`release.yml` は、Windows の Setup と macOS のディスクイメージと復旧用の ZIP を組み立て、macOS のファイルにリポジトリの Developer ID の証明書で署名してイメージの公証を受け、3 つのファイルを GitHub Release の下書きに付ける。下書きは、確かめてから公開する。

## 協力

[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md) を参照。セキュリティ上の問題は [SECURITY.ja.md](SECURITY.ja.md) の手順で報告する。

## 免責

このツールは、公式の資料ではなく独自の解析で割り出した制御プロトコルで機器と通信する。機器へデータを送ることには常に危険が伴う。ソフトウェアは「現状のまま」提供され、いかなる保証も無い。作者は、使用によって生じた機器の損傷・設定の消失・その他の損害について責任を負わない。

## ライセンス

[MIT](LICENSE)。
