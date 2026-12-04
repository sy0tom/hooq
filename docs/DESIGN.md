# hooq 設計

[REQUIREMENTS.md](REQUIREMENTS.md) を実現する設計。
API の正式な仕様は [openapi.yaml](openapi.yaml) とし、本書と食い違う場合は
openapi.yaml を正とする。

## 概要

hooq は、localhost で待ち受ける汎用の遅延コマンド実行サーバーである。
HTTP で受け付けたコマンドを `queueId` ごとの Queue に積み、
同一 Queue 内は FIFO で直列に、異なる Queue 間は並列に実行する。
各メッセージは取り出し後に `waitMs` だけ待ってから `/bin/sh -c` で実行する。

状態はすべてメモリに持つ。再起動すると未処理のメッセージと履歴は失われる。

## 構成

```text
src/
  index.ts       # 起動、シグナル処理、シャットダウン
  app.ts         # Hono のルーティング、Host 検証、認証、入力検証
  config.ts      # 設定ファイルと環境変数の読み込み、検証
  allowlist.ts   # 許可リストの正規表現の検証と照合
  queue.ts       # Queue の管理(FIFO、直列実行、上限、履歴)
  executor.ts    # Bun.spawn、タイムアウト、出力の保持
  logger.ts      # JSON Lines のログ
tests/
  unit/          # allowlist、queue、config、executor
  e2e/           # 実プロセスを起動して HTTP で叩くブラックボックステスト
docs/
  REQUIREMENTS.md
  DESIGN.md
  openapi.yaml
```

依存の向きは `index` → `app` → `queue` → `executor` とする。
`app` と `queue` は `config` と `allowlist` を参照する。
`queue` は実行関数を引数で受け取り、unit テストでは偽の実行関数に差し替える。

## API

エンドポイントは次の 4 つ。詳細は [openapi.yaml](openapi.yaml) を参照する。

| メソッド | パス              | 認証 | 内容                        |
| -------- | ----------------- | ---- | --------------------------- |
| `POST`   | `/queue`          | 必須 | メッセージを登録する        |
| `GET`    | `/queue`          | 必須 | すべての Queue の状態を返す |
| `GET`    | `/queue/:queueId` | 必須 | 指定した Queue の状態を返す |
| `GET`    | `/health`         | 不要 | ヘルスチェック              |

キャンセル API と、メッセージ単位の状態を問い合わせる API は作らない。

### メッセージ

| 項目        | 型      | 必須 | 制約                                          |
| ----------- | ------- | ---- | --------------------------------------------- |
| `queueId`   | string  | 必須 | `^[A-Za-z0-9._:-]{1,128}$`                    |
| `command`   | string  | 必須 | 1 バイト以上、UTF-8 で `maxCommandBytes` 以下 |
| `waitMs`    | integer | 任意 | 0 以上 `maxWaitMs` 以下。省略時は 0           |
| `timeoutMs` | integer | 任意 | 1 以上 `maxTimeoutMs` 以下。省略時は既定値    |

未知の項目を含むリクエストは 400 で拒否する。
`command` に NUL 文字を含むリクエストも 400 で拒否する。

### 登録のレスポンス

登録が完了した時点で 202 を返す。コマンドの実行完了は待たない。

```json
{ "messageId": "0b6f...", "queueId": "queue-1", "position": 2 }
```

`position` は、待機中のメッセージの中での 1 始まりの順番である。
実行中(待機時間中を含む)のメッセージは数えない。

### 検証の順序とエラー

リクエストは次の順に検証し、最初に失敗した検証のエラーを返す。

| 順  | 検証                                 | ステータス | `code`                |
| --- | ------------------------------------ | ---------- | --------------------- |
| 1   | `Host` ヘッダー                      | 403        | `FORBIDDEN_HOST`      |
| 2   | Bearer トークン(`/health` 以外)      | 401        | `UNAUTHORIZED`        |
| 3   | シャットダウン中でないか(登録のみ)   | 503        | `SHUTTING_DOWN`       |
| 4   | ボディのサイズ                       | 413        | `PAYLOAD_TOO_LARGE`   |
| 5   | `Content-Type`、JSON、項目の型と範囲 | 400        | `INVALID_REQUEST`     |
| 6   | 許可リスト                           | 403        | `COMMAND_NOT_ALLOWED` |
| 7   | Queue の件数と Queue 数の上限        | 429        | `QUEUE_FULL`          |

エラーのボディは次の形にする。

```json
{ "error": { "code": "COMMAND_NOT_ALLOWED", "message": "..." } }
```

存在しないパスは 404(`NOT_FOUND`)、許可しないメソッドは 405
(`METHOD_NOT_ALLOWED`)を同じ形で返す。
想定外の例外は 500(`INTERNAL_ERROR`)を返す。

### 状態確認

`GET /queue` は次の形を返す。

```json
{
  "queues": [
    {
      "queueId": "queue-1",
      "pendingCount": 2,
      "current": {
        "messageId": "...",
        "command": "echo hello",
        "phase": "running",
        "enqueuedAt": "2026-12-04T00:00:00.000Z",
        "startedAt": "2026-12-04T00:00:02.000Z"
      }
    }
  ],
  "history": []
}
```

- `current.phase` は、待機時間中なら `waiting`、コマンドの実行中なら `running`
  とする。`waiting` のとき `startedAt` は `null` とする。
- `history` は直近の実行結果を新しい順に並べる。形は「履歴」の節を参照する。
- `GET /queue/:queueId` は、指定した Queue の分だけを同じ形で返す。
  Queue が存在しない場合も 200 を返し、`queues` は空配列とする。

## Queue

### データ構造

```ts
type QueueState = {
  pending: Message[]; // 待機中のメッセージ。先頭から取り出す
  current: Running | null; // 待機時間中または実行中のメッセージ
};

const queues = new Map<string, QueueState>();
```

### 処理の流れ

Queue ごとに 1 つの非同期ループを動かす。

1. 登録時に Queue がなければ作成し、`pending` に追加する。
   ループが動いていなければ開始する。
2. ループは `pending` の先頭を取り出し、`current` に設定する
   (`phase: "waiting"`)。
3. `waitMs` だけ待つ。直前の実行の有無にかかわらず、毎回待つ。
4. `phase: "running"` にしてコマンドを実行し、終了を待つ。
5. 結果を履歴に追加し、`current` を `null` に戻す。
6. `pending` が残っていれば 2 に戻る。
   空なら Queue を `queues` から削除して、ループを終える。

実行の失敗、タイムアウト、spawn の例外はすべて手順 5 で結果として記録し、
ループは止めない。
各 Queue は独立したループで動くため、ある Queue の待機や実行が
ほかの Queue をブロックすることはない。
Queue をまたいだ同時実行数の上限は設けない。

### 上限

| 上限               | 既定値 | 超えたとき       |
| ------------------ | ------ | ---------------- |
| 1 Queue の待機件数 | 100    | 429 `QUEUE_FULL` |
| Queue 数           | 1000   | 429 `QUEUE_FULL` |

待機件数には `current` を含めない。
Queue 数は、`current` または `pending` を持つ Queue の数とする。

### 履歴

履歴は全 Queue で共有するリングバッファとし、直近 `historySize` 件を残す。

| 項目              | 内容                                              |
| ----------------- | ------------------------------------------------- |
| `messageId`       | メッセージの ID                                   |
| `queueId`         | Queue の ID                                       |
| `command`         | 実行したコマンド                                  |
| `status`          | `succeeded`、`failed`、`timed_out`、`spawn_error` |
| `exitCode`        | 終了コード。シグナルで終了した場合は `null`       |
| `signal`          | 終了させたシグナル名。なければ `null`             |
| `enqueuedAt`      | 登録時刻                                          |
| `startedAt`       | 実行開始時刻(待機時間の後)                        |
| `finishedAt`      | 終了時刻                                          |
| `durationMs`      | 実行時間。待機時間は含めない                      |
| `stdout`          | 標準出力の末尾 `outputTailBytes` バイト           |
| `stderr`          | 標準エラー出力の末尾 `outputTailBytes` バイト     |
| `stdoutTruncated` | 標準出力を切り詰めたか                            |
| `stderrTruncated` | 標準エラー出力を切り詰めたか                      |

`status` は次の基準で決める。

- `succeeded`: 終了コードが 0。
- `failed`: 終了コードが 0 以外、またはタイムアウト以外の理由でシグナル終了した。
- `timed_out`: タイムアウトで止めた。
- `spawn_error`: プロセスを起動できなかった。

## 実行

### 起動

```ts
Bun.spawn(["/bin/sh", "-c", command], {
  cwd: config.cwd,
  env: envWithoutToken,
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
  detached: true,
});
```

- シェルは `/bin/sh` に固定する。ユーザーの `$SHELL` とログインシェルは使わない。
- cwd は設定値に固定する。メッセージごとには指定できない。
- 環境変数はサーバーのものを引き継ぐ。ただし `COMMAND_QUEUE_TOKEN` は除く。
  メッセージごとには指定できない。
- `detached: true` により、子プロセスは `setsid()` で新しいプロセスグループの
  リーダーになる。タイムアウト時にグループごと止めるためである。

### タイムアウト

1. 実行開始から `timeoutMs` が経過したら、`process.kill(-pid, "SIGTERM")` で
   プロセスグループ全体に SIGTERM を送る。
2. `killGraceMs`(既定 2 秒)経っても終了しなければ、
   `process.kill(-pid, "SIGKILL")` を送る。
3. 結果の `status` を `timed_out` にする。

タイムアウトの計測は実行時間だけを対象にし、`waitMs` の待機時間は含めない。
`Bun.spawn` の `timeout` オプションは子プロセス本体にしかシグナルを送らないため
使わない。

### 出力

stdout と stderr はそれぞれ最後まで読み切る。
読まないとパイプが詰まり、子プロセスが止まるためである。
保持するのは末尾 `outputTailBytes` バイトだけとする。
UTF-8 の文字の途中で切れた場合は、置換文字(U+FFFD)にする。

`(sleep 60 &)` のように、バックグラウンドの子プロセスがパイプを開いたまま
シェルが終了することがある。
シェルの終了から 100ms で読み取りを打ち切り、次のメッセージに進む。
子プロセス自体は止めない。

## セキュリティ

hooq は任意のシェルコマンドを実行する。
主な防御は、待ち受けを localhost に限ることと、トークンによる認証である。
許可リストは誤操作を防ぐための補助であり、書き方によっては迂回される。

### 待ち受けと Host 検証

- `Bun.serve` の `hostname` を `127.0.0.1` に固定する。設定では変えられない。
- `Host` ヘッダーが `127.0.0.1:<port>` または `localhost:<port>` 以外の
  リクエストは 403 で拒否する。DNS rebinding への対策である。

### 認証

- トークンは環境変数 `COMMAND_QUEUE_TOKEN` だけから読む。設定ファイルには書かない。
- トークンが未設定、または 32 文字未満なら起動を拒否する。
- `/health` 以外はすべて `Authorization: Bearer <token>` を必須にする。
- 比較は、両者の SHA-256 を `crypto.timingSafeEqual` で比べる。
  長さの違いから情報が漏れないようにするためである。

### 許可リスト

- 設定の `allowlist` に正規表現を並べる。
  コマンド全体がどれかに一致したときだけ許可する。
- 各パターンは暗黙に `^(?:<pattern>)$` で囲み、`u` フラグを付けて
  コンパイルする。
- `allowlist` の既定値は空配列とし、すべて拒否する。
- `allowAll: true` を明示したときだけ、すべてのコマンドを許可する。
  このとき起動時に警告ログを出す。
- Rust の `regex` クレートでも同じ設定を使えるよう、パターンは両者の
  共通部分に限る。次を含むパターンは、起動時に設定エラーとする。
  - 先読み・後読み: `(?=`、`(?!`、`(?<=`、`(?<!`
  - 後方参照: `\1` から `\9`、`\k<`
- JS と Rust では `\d`、`\w`、`\b` の Unicode の扱いが異なる。
  README では、`[0-9]` のように明示的に書くよう案内する。

許可リストの例を示す。

```json
{
  "allowlist": [
    "echo [A-Za-z0-9 ]{1,100}",
    "cmux send --surface [A-Za-z0-9-]+ [A-Za-z0-9 ]+"
  ]
}
```

`.*` を含むパターンは `;` や `$(...)` での迂回を許すため、README で注意する。

### 秘密情報

`command` はマスクせず、ログと `GET /queue` にそのまま出す。
README では、秘密を command に直書きせず、サーバーから引き継ぐ環境変数を
経由して渡すよう案内する。

組織のポリシーで手動承認が必須となっている操作の自動承認には使わない。
README にもこの旨を書く。

## 設定

設定ファイルは JSON とする。
場所は環境変数 `HOOQ_CONFIG` で指定し、既定は `~/.config/hooq/config.json`
とする。

```json
{
  "port": 8765,
  "cwd": "/Users/me",
  "allowAll": false,
  "allowlist": [],
  "limits": {
    "maxPendingPerQueue": 100,
    "maxQueues": 1000,
    "maxWaitMs": 60000,
    "maxCommandBytes": 4096,
    "maxBodyBytes": 16384,
    "historySize": 50,
    "outputTailBytes": 4096
  },
  "timeouts": {
    "defaultTimeoutMs": 10000,
    "maxTimeoutMs": 300000,
    "killGraceMs": 2000,
    "shutdownGraceMs": 5000
  }
}
```

- すべての項目を省略できる。省略した項目には上の既定値を使う。
  `cwd` の既定値はホームディレクトリとする。
- 既定の場所に設定ファイルが存在しない場合は、すべて既定値で起動し、
  警告ログを出す。既定の許可リストは空なので、すべてのコマンドを拒否する。
- `HOOQ_CONFIG` で明示した設定ファイルが存在しない場合は、起動を拒否する。
- `port` に 0 を指定すると、空いているポートを使う(テスト用)。
- 未知の項目、型の誤り、範囲外の値、不正な正規表現があれば起動を拒否する。
- 実行中の再読み込みはしない。設定を変えたら再起動する。

## ログ

ログは標準出力に JSON Lines で出す。各行に `time`、`level`、`event` を持たせる。

| `event`             | 内容                                    |
| ------------------- | --------------------------------------- |
| `server_started`    | 起動。ポート、`allowAll`、パターン数    |
| `config_error`      | 設定の誤りで起動を拒否した              |
| `config_not_found`  | 既定の設定ファイルがなく、既定値で起動  |
| `allow_all_enabled` | `allowAll` が有効                       |
| `listen_failed`     | ポートで待ち受けられなかった            |
| `message_enqueued`  | 登録。`messageId`、`queueId`、`command` |
| `message_rejected`  | 拒否。`status`、`code`、パス            |
| `command_started`   | 実行開始                                |
| `command_finished`  | 実行終了。履歴の項目と同じ内容          |
| `internal_error`    | 想定外の例外                            |
| `server_stopping`   | シャットダウン開始                      |
| `server_stopped`    | シャットダウン完了。破棄した件数        |

トークンと `Authorization` ヘッダーはログに出さない。

## 起動とシャットダウン

起動は手動で行う。

```bash
COMMAND_QUEUE_TOKEN=... bun run start
```

常駐させたい場合に備え、launchd の plist の例を README に載せる。

SIGTERM または SIGINT を受けたら、次の順にシャットダウンする。

1. 新規の登録を 503 `SHUTTING_DOWN` で拒否する。
2. 待機中のメッセージと、待機時間中のメッセージを破棄する。
3. 実行中のコマンドの終了を最大 `shutdownGraceMs`(既定 5 秒)待つ。
4. 残っているプロセスグループに SIGTERM を送り、`killGraceMs` 後に SIGKILL
   を送る。
5. サーバーを閉じて終了する。

サーバーが SIGKILL やクラッシュで落ちた場合、実行中だった子プロセスは
別のプロセスグループにいるため残る。これは許容する。

## テスト

| 種類 | 対象                                       | 方法                                      |
| ---- | ------------------------------------------ | ----------------------------------------- |
| unit | `allowlist`、`queue`、`config`、`executor` | `bun test`。`queue` は偽の実行関数を使う  |
| e2e  | HTTP API 全体                              | サーバーを子プロセスで起動し、HTTP で叩く |

e2e テストは実装言語に依存しない形にし、Rust 版でもそのまま使う。
サーバーの起動コマンドは環境変数 `HOOQ_SERVER_CMD` で差し替えられる
(既定は `bun src/index.ts`)。

```bash
HOOQ_SERVER_CMD=./target/release/hooq bun run test:e2e
```

完了条件と e2e テストの対応は次のとおり。

| 完了条件                                    | テストの内容                                        |
| ------------------------------------------- | --------------------------------------------------- |
| curl でメッセージを登録できる               | `POST /queue` が 202 と `messageId` を返す          |
| 実行完了を待たずに登録結果が返る            | `sleep 2` の登録が 2 秒未満で返る                   |
| 同一 Queue は待機時間を挟んで順に実行される | 同時に 3 件登録し、実行順と開始間隔を確認する       |
| 異なる Queue が互いにブロックされない       | 長いコマンドの Queue と並行して別 Queue が完了する  |
| 失敗やタイムアウトで Queue が止まらない     | `exit 1` と `sleep 30` の後のメッセージが実行される |
| 待機件数と実行状態を確認できる              | `GET /queue` の `pendingCount` と `current` を確認  |
| 不正なリクエストと許可外コマンドを拒否する  | 表「検証の順序とエラー」の各ケースを確認する        |

## Rust への移行

クライアントを変えずに移行できるよう、次の点を言語に依存しない契約とする。

- [openapi.yaml](openapi.yaml) の API 仕様
- 設定ファイルの形式と許可リストの正規表現の書き方
- 環境変数 `COMMAND_QUEUE_TOKEN` と `HOOQ_CONFIG`
- e2e テスト
