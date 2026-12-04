# hooq

localhost で待ち受ける汎用の遅延コマンド実行サーバー。
HTTP で受け付けたコマンドを `queueId` ごとの Queue に積み、
同一 Queue 内は FIFO で直列に、異なる Queue 間は並列に実行する。
各コマンドは Queue から取り出した後、`waitMs` だけ待ってから実行する。

要件は [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)、
設計は [docs/DESIGN.md](docs/DESIGN.md)、
API の仕様は [docs/openapi.yaml](docs/openapi.yaml) を参照する。

## セットアップ

```bash
bun install
```

32 文字以上のトークンを用意する。

```bash
export COMMAND_QUEUE_TOKEN="$(openssl rand -hex 32)"
```

設定ファイルを `~/.config/hooq/config.json` に置く。
場所は環境変数 `HOOQ_CONFIG` で変えられる。
許可リストの既定値は空なので、設定ファイルがないとすべてのコマンドを拒否する。

```json
{
  "allowlist": ["echo [A-Za-z0-9 ]{1,100}", "say [A-Za-z ]{1,100}"]
}
```

設定できる項目と既定値は [docs/DESIGN.md の「設定」](docs/DESIGN.md#設定) を参照する。

## 起動

```bash
bun run start
```

`127.0.0.1:8765` で待ち受ける。SIGTERM または Ctrl+C で止まる。

## 使い方

メッセージを登録する。登録した時点で 202 が返り、実行の完了は待たない。

```bash
curl -fsS --max-time 2 \
  -X POST http://127.0.0.1:8765/queue \
  -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"queueId": "queue-1", "command": "echo hello", "waitMs": 2000}'
```

| 項目        | 必須 | 内容                                                |
| ----------- | ---- | --------------------------------------------------- |
| `queueId`   | 必須 | Queue の識別子。`[A-Za-z0-9._:-]` で 128 文字以内   |
| `command`   | 必須 | `/bin/sh -c` で実行するコマンド。4096 バイト以内    |
| `waitMs`    | 任意 | 実行前の待機時間。既定は 0、上限は 60000            |
| `timeoutMs` | 任意 | 実行時間のタイムアウト。既定は 10000、上限は 300000 |

Queue の状態と直近の実行結果を確認する。

```bash
curl -fsS -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  http://127.0.0.1:8765/queue
curl -fsS -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  http://127.0.0.1:8765/queue/queue-1
```

ヘルスチェックはトークンなしで呼べる。

```bash
curl -fsS http://127.0.0.1:8765/health
```

## セキュリティ

hooq は任意のシェルコマンドを実行する。
主な防御は、待ち受けを `127.0.0.1` に限ることと、トークンによる認証である。
許可リストは誤操作を防ぐための補助として使う。

- 組織のポリシーで手動承認が必須となっている操作の自動承認には使わない。
- 許可リストの各パターンは、コマンド全体と一致したときだけ許可する。
  `.*` を含むパターンは `;` や `$(...)` で別のコマンドをつなげられるため、
  使わない。使える文字を `[A-Za-z0-9 ]` のように限る。
- パターンは Rust の `regex` クレートと共通の書き方に限る。
  先読み・後読みと後方参照は使えない。
  `\d`、`\w`、`\b` は Unicode の扱いが異なるため、`[0-9]` のように書く。
- `command` はログと `GET /queue` にそのまま出る。
  秘密は `command` に直書きせず、サーバーから引き継ぐ環境変数を経由して渡す。
  `COMMAND_QUEUE_TOKEN` だけは子プロセスに渡さない。
- `allowAll: true` にするとすべてのコマンドを許可する。起動時に警告が出る。

## launchd で常駐させる

`~/Library/LaunchAgents/com.example.hooq.plist` の例を示す。
パスとトークンは環境に合わせて書き換える。
plist にトークンを書くため、ファイルの権限を `600` にする。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>com.example.hooq</string>
    <key>ProgramArguments</key>
    <array>
      <string>/Users/me/.bun/bin/bun</string>
      <string>/Users/me/repos/hooq/src/index.ts</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>COMMAND_QUEUE_TOKEN</key>
      <string>REPLACE_WITH_TOKEN</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/me/Library/Logs/hooq.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/me/Library/Logs/hooq.log</string>
  </dict>
</plist>
```

```bash
chmod 600 ~/Library/LaunchAgents/com.example.hooq.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.example.hooq.plist
```

## 開発

```bash
bun run typecheck
bun run test:unit
bun run test:e2e
bun fmt
```

e2e テストはサーバーを子プロセスで起動して HTTP で叩く。
`HOOQ_SERVER_CMD` で起動コマンドを差し替えると、別の実装でも同じテストを流せる。
