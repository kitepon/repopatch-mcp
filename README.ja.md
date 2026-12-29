<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/repopatch-mcp/main/.github/og.png" width="100%" alt="RepoPatch — 巨大な石造りの本道には触れず、ランタンの明かりで脇のアーチに光る金色の石を一つだけ嵌め込むキツネの職人">
  <br>
  <sub><em>本道には一切触れず、変更箇所だけを正確に嵌め込んでレビューへ渡すブランチ分離型の修復を表しています。</em></sub>
</p>

# RepoPatch (`repopatch-mcp`)

[![CI](https://github.com/kitepon/repopatch-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/kitepon/repopatch-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Release](https://img.shields.io/github/v/release/kitepon/repopatch-mcp)](https://github.com/kitepon/repopatch-mcp/releases)
[![Glama](https://glama.ai/mcp/servers/kitepon/repopatch-mcp/badge)](https://glama.ai/mcp/servers/kitepon/repopatch-mcp)

[English](README.md) · **日本語**

[RepoPeek（読み取り用ペア）](https://github.com/kitepon/repopeek-mcp) · [ツール仕様](docs/tools.md) · [アーキテクチャ](docs/architecture.md) · [セキュリティ](SECURITY.md) · [コントリビュート](CONTRIBUTING.md) · [リリース](https://github.com/kitepon/repopatch-mcp/releases) · [MIT ライセンス](LICENSE)

**作業ブランチへの差分コミットと Draft PR 作成に特化した、最小権限・書き込み用 GitHub MCP サーバー（5ツール）。ファイル全文を送り直す必要はありません。**

[kitepon.dev](https://kitepon.dev/#systems)所属の[クオ](https://x.com/QLyun35332)が開発・運営しています。

> **[kitepon](https://kitepon.dev) GitHub MCP ペアの片翼です:**
> **[RepoPeek](https://github.com/kitepon/repopeek-mcp)**（読み取り専用・10ツール〔main〕）＋ **RepoPatch**（差分コミット・Draft PR 用・5ツール／本リポジトリ）。
> 読み取りと書き込みを小さな2つのサーバーへ分離し、普段の AI セッションには読み取りだけ、編集時だけ書き込みを接続できます。

---

## なぜ RepoPatch か

1. **大容量ファイルでも途切れない:** 公式 GitHub MCP の `push_files` や `create_or_update_file` は、1行直すだけでも LLM が**ファイル全文**を出力する必要があり、大きなファイルでは出力上限に当たって途切れたり、小分け push で承認回数が増えたりします。RepoPatch は `old_text -> new_text` の差分だけを受け取り、サーバー側で**一意一致（ちょうど1箇所）**を検証したうえで、複数ファイルの編集・新規作成・削除を GitHub Git Data API で**1コミットにまとめて push** します。
2. **影響範囲を狭く保つ安全設計:** `main` / `master` およびリポジトリの `default_branch` への直 push をハード拒否、`force: false` 固定、秘密パスの書き換え拒否、1コミットあたりのファイル数・サイズ上限、PR は既定で **Draft** 作成を標準装備しています。

### 公式 GitHub MCP との比較

| 項目 | 公式 GitHub MCP | RepoPeek + RepoPatch |
|---|---|---|
| ツール数 | 1サーバーに約50個以上 | **読み取り 10 個**（RepoPeek・main）＋ **書き込み 5 個**（RepoPatch） |
| 読み書きトークンの分離 | 共通トークン | **完全分離**（読み取り専用 PAT と書き込み用 PAT） |
| 大容量ファイルの編集 | 全文送信の `push_files` / `create_or_update_file`（出力上限で途切れやすい） | **サーバー側差分パッチ**（`old_text -> new_text`、1コミット原子 push） |
| デフォルトブランチ・強制 push 保護 | プロンプトや運用ルール頼み | **サーバー側でハード拒否**（`main`/`master`/`default_branch`、`force: false`、秘密パス拒否） |
| Web コネクタ互換性（Gemini 等） | `resource` と JSON が混在 | **プレーン `type: "text"`**（画像ブロックは RepoPeek の `read_image` のみ） |

### ペアの全体像

```mermaid
flowchart LR
  Client["AI クライアント（Gemini / Claude / Cursor / Codex）"]
  Peek["RepoPeek（読み取り 10 ツール）<br/>bare git · プレーンテキスト + read_image"]
  Patch["RepoPatch（書き込み 5 ツール）<br/>ブランチ · 原子差分 · Draft PR"]
  GH["GitHub（リポジトリ / Git Data API）"]

  Client -- "list / read / grep" --> Peek
  Peek -- "読み取り専用 PAT または公開 clone" --> GH
  Client -- "create_branch / patch_files / PR" --> Patch
  Patch -- "書き込み用 PAT（非デフォルトのみ）" --> GH
```

---

## 提供ツール（書き込み用・5個）

| ツール | 役割 |
|---|---|
| `list_repos` | `ALLOWED_REPOS` で許可されたリポジトリを一覧表示 |
| `create_branch` | 指定 ref（既定は `default_branch`）から新しい作業ブランチを作成 |
| `patch_files` | 複数ファイルの差分編集（`old_text -> new_text`、一意一致検証）・作成・削除を**1コミット**で原子 push（`force: false`） |
| `create_pull_request` | Pull Request を作成（既定で `draft: true`） |
| `update_pull_request` | 既存 PR のタイトル・本文・ベースブランチを更新 |

### 呼び出し例（`patch_files`）

```json
{
  "name": "patch_files",
  "arguments": {
    "repo": "myorg/myrepo",
    "branch": "feat/fix-timeout",
    "message": "Increase request timeout and add test",
    "changes": [
      {
        "path": "src/client.ts",
        "action": "edit",
        "edits": [
          {
            "old_text": "const TIMEOUT_MS = 5000;",
            "new_text": "const TIMEOUT_MS = 15000;"
          }
        ]
      },
      {
        "path": "src/client.test.ts",
        "action": "create",
        "content": "import assert from 'node:assert/strict';\nassert.ok(true);\n"
      }
    ]
  }
}
```

```text
Committed 2 files to myorg/myrepo@feat/fix-timeout
Commit: 4a106befc15fa50fbedb840ba6f3e179573a44a0
Message: Increase request timeout and add test
Changes:
- M src/client.ts (+1/-1 lines, 1 edit)
- A src/client.test.ts (+2 lines)
Compare: https://github.com/myorg/myrepo/compare/main...feat%2Ffix-timeout
```

詳細仕様: [ツール契約](docs/tools.md) · [アーキテクチャとデータフロー](docs/architecture.md)

---

## クイックスタート（Docker Compose）

```sh
git clone https://github.com/kitepon/repopatch-mcp.git && cd repopatch-mcp

TOKEN=$(openssl rand -base64 32)          # Bearer トークン（パスワード管理ツールに保管）
cat > docker-compose.override.yml <<EOF
services:
  repopatch-mcp:
    environment:
      - ALLOWED_REPOS=myorg/myrepo
      - GITHUB_TOKEN=github_pat_...       # 細粒度 PAT: Contents (R/W) + Pull requests (R/W)
      - REPOPATCH_TOKEN_SHA256=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
      - REPOPATCH_STORE_KEY=$(openssl rand -base64 32)
EOF

docker compose up -d --build
curl -s http://127.0.0.1:39231/health     # {"status":"ok","service":"repopatch-mcp"}
```

既定で `127.0.0.1:39231` で待ち受け、`REPOPATCH_TOKEN_SHA256` が未設定だと起動しません。全オプションは [docker-compose.override.yml.example](docker-compose.override.yml.example) を参照してください。

### Node.js で直接起動（Node.js 20+）

```sh
npm ci && npm run build
export ALLOWED_REPOS=myorg/myrepo
export GITHUB_TOKEN=github_pat_...
export REPOPATCH_TOKEN_SHA256=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
export REPOPATCH_STORE_KEY=$(openssl rand -base64 32)
npm start   # http://0.0.0.0:39231/mcp
```

---

## MCP クライアント接続

### 静的 Bearer ヘッダー（Cursor / Claude Code / Codex / Streamable HTTP クライアント）

```json
{
  "mcpServers": {
    "repopatch": {
      "url": "https://repopatch.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_TOKEN"
      }
    }
  }
}
```

### OAuth 2.1 対応 Web コネクタ（Gemini 等）

1. HTTPS の背後に配備し、`REPOPATCH_PUBLIC_URL=https://<your-host>` と、許可するクライアントの `REPOPATCH_OAUTH_ALLOWED_REDIRECT_URIS`（カンマ区切り、完全一致）を設定します。
2. カスタム MCP コネクタに `https://<your-host>/mcp` を登録します。
3. クライアントが DCR + PKCE S256 で自動登録し、`/authorize` を開きます（Cloudflare Access 設定時は Access 認証、未設定時は Bearer 入力画面）。
4. MCP の `instructions` と各ツール説明に、`ALLOWED_REPOS` では公式 GitHub MCP の `push_files` / `create_or_update_file` より `patch_files` を優先する案内を含めています。

---

## セキュリティ設計

- **デフォルトブランチ保護:** `main` / `master` とライブ取得した `default_branch` への `patch_files` をハード拒否し、ref 更新は `force: false` 固定です。
- **原子的バッチ検証:** すべてのファイルをメモリ上で取得・検証・パッチ適用してから書き込みます。1箇所でも一致失敗や違反があれば1件も書き込みません。
- **許可リスト制:** `ALLOWED_REPOS` が空なら全リポジトリを拒否します。
- **秘密パスの保護:** `.env`、`.env.*`、`*.pem`、`*.key`、`*secret*`、`id_rsa*`、`id_ed25519*`、`*.p12`、`*.pfx`、`credentials.json` および `REPOPATCH_SECRET_PATTERNS` への作成・編集・削除をすべて拒否します。
- **認証:** `/mcp` は Bearer 必須（サーバー側は SHA-256 のみ保持）、OAuth 2.1 トークンは AES-256-GCM で暗号化保存します。

脆弱性報告は [SECURITY.md](SECURITY.md) を参照してください。環境変数の一覧は [README.md（英語）](README.md#configuration) に記載しています。

## 開発・テスト

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```

PR 作成前に [CONTRIBUTING.md](CONTRIBUTING.md) を確認してください。

## 掲載ディレクトリ

- [Glama MCP Directory](https://glama.ai/mcp/servers/kitepon/repopatch-mcp)

## ライセンス

[MIT](LICENSE) — [kitepon.dev](https://kitepon.dev)
