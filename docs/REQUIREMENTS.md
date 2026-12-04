# 遅延コマンド実行Queue

## 背景・目的

複数のコマンド実行要求が短時間に発生した場合に、実行タイミングが競合することを防止する。

Claude Codeやcmuxに依存しない、汎用的な遅延コマンド実行サービスを構築する。

## 技術スタック

- Bun
- TypeScript
- Hono

将来的にパフォーマンス上の問題が発生した場合は、Rustへの移行を検討する。

## 要求事項

- HTTP API経由でコマンド実行要求を受け付ける。
- メッセージは以下の項目を持つ。
  - `queueId`：Queueの識別子
  - `command`：実行するシェルコマンド（文字列）
  - `waitMs`：実行前の待機時間（ミリ秒）
- メッセージはインメモリQueueで管理する。
- Queueへの登録完了時点でHTTP 202を返却する。
- 同一Queue内のメッセージはFIFOで直列実行する。
- 異なるQueue間では並列実行する。
- メッセージ取得後、指定された時間だけ待機してからコマンドを実行する。
- コマンドの実行終了後、次のメッセージの処理を開始する。
- コマンドの実行には `Bun.spawn()` とシェルを使用する。
- コマンドの実行に失敗しても後続の処理を継続する。
- コマンド実行にタイムアウトを設ける。
- Queueの状態確認およびヘルスチェックができる。
- localhostからのみアクセス可能とし、認証およびコマンドの実行許可範囲を設定する。
- 組織のポリシーで手動承認が必須となっている操作の自動承認には使用しない。

## API利用例

### メッセージ登録

```bash
curl -fsS \
  --max-time 2 \
  -X POST http://127.0.0.1:8765/queue \
  -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{
    "queueId": "queue-1",
    "command": "echo hello",
    "waitMs": 2000
  }'
```

### 環境変数を使用したメッセージ登録

```bash
curl -fsS \
  --max-time 2 \
  -X POST http://127.0.0.1:8765/queue \
  -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n \
    --arg queueId "$CMUX_SURFACE_ID" \
    --arg command "$COMMAND" \
    --argjson waitMs 2000 \
    '{
      queueId: $queueId,
      command: $command,
      waitMs: $waitMs
    }'
  )"
```

### Queueの状態確認

```bash
curl -fsS \
  -H "Authorization: Bearer ${COMMAND_QUEUE_TOKEN}" \
  http://127.0.0.1:8765/queue
```

### ヘルスチェック

```bash
curl -fsS http://127.0.0.1:8765/health
```

※ ポート番号、エンドポイント、タイムアウトは仮の値とし、設計フェーズで確定する。

## 完了条件

- curlでメッセージを登録できる。
- コマンドの実行完了を待たずに登録結果が返却される。
- 同一Queueに複数のメッセージを同時に登録しても、指定された待機時間を挟んで順番に実行される。
- 異なるQueueの処理が互いにブロックされない。
- コマンドの実行失敗やタイムアウトによってQueueの処理が停止しない。
- Queueの待機件数・実行状態を確認できる。
- 不正なリクエストや許可されていないコマンドが拒否される。

## スコープ外

- Queueの永続化
- コマンドの自動リトライ
- スケジュール実行
- 管理画面
- Rustへの移行

## 設計方針

- 初期実装ではシンプルさを優先する。
- プロセス再起動時に未処理メッセージが失われることは許容する。
- APIの詳細仕様、タイムアウトの初期値、パッケージ構成は設計フェーズで決定する。
- 将来的にRustへ移行する場合も、クライアント側の変更が不要となるようにする。
