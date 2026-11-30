# ADR-0013: 普段使いのデータを、ローカルのlibSQLサーバー（sqld）に保存する

- 状態: 決定（2026-11-30、利用者の回答による）。サーバー・クライアント・共有の範囲を決めた。実装と動作の確認は [Issue #54](https://github.com/abi-yusuke-wada/inui/issues/54) で行う。
- 関連: [ADR-0001](0001-mvp-hosting-and-storage.md)、[ADR-0010](0010-shared-db-and-migrations.md)、[Issue #13](https://github.com/abi-yusuke-wada/inui/issues/13)、[実行手順](../poc-local.md)

## 背景

- 自分のタスクとホワイトボードは、ローカルのSQLiteファイル（`.local-poc/app.sqlite`）に保存している（ADR-0010）。保存先は起動したアプリのビルドから見た相対パスで決まるため、本体と `.worktrees/` の下のworktreeでは別のDBになる。バックアップの手順もない。
- 利用者は、自分が毎日使う版として区切るために、ローカルのDBサーバーで永続化したい（2026-11-30）。サーバーはlibSQLとする（利用者の選択）。部署向けの展開ではTurso Cloud（libSQL）を採用しており（ADR-0001）、DBの土台は接続口（`Database`）を非同期にして、Tursoへ差し替えられるようにしてある（ADR-0010）。
- 2026-11-30の時点で、本体の `app.sqlite` には自分のタスク・ボードとも0件で、表とマイグレーションの記録だけがある。ジャーナルモードはDELETE（WALではない）。

## 比較した案と費用

### サーバー（利用者の選択）

| 案 | 費用・作業負担 | 判断 |
| --- | --- | --- |
| `sqld`（libsql-server）を直接動かす | nixpkgsの `sqld` だけを開発環境に足す（nixos-26.05は0.24.32）。既定で `127.0.0.1` で待ち受け、データは指定したディレクトリに残る。認証なしでは別のOriginからのSQLも受け付けるため、JWTの認証を付ける（下の「決定」）。既存のSQLiteファイルを取り込む専用のオプションはない。新機能の開発はTurso側へ移っており、libSQLは保守のみ（[libsqlのREADME](https://github.com/tursodatabase/libsql/blob/main/README.md)）。Turso Cloudと同じプロトコル（HTTPのHrana）で接続できる | 採用 |
| `turso dev`（Turso CLI） | 中身は `sqld` を起動するだけで、`turso-cli` と `sqld` の両方が要る。`0.0.0.0` で待ち受け（LANから接続できる）、データは一時ディレクトリから指定のファイルへリンクを張り、終了時はsqldを即座に止める。既存のファイルはWALモードでないと失敗する（[turso-cli #582](https://github.com/tursodatabase/turso-cli/issues/582)、[dev.go](https://github.com/tursodatabase/turso-cli/blob/main/internal/cmd/dev.go)） | 不採用 |
| PostgreSQL・MySQLのローカルサーバー | SQLの方言が違い（STRICT表、`json_valid`）、表の定義・マイグレーション・保存処理の書き直しになる。Turso（ADR-0001）ともずれる | 不採用 |

### 接続クライアント（利用者の選択）

| 案 | 費用・作業負担 | 判断 |
| --- | --- | --- |
| `@libsql/client`（0.18.0）を、純粋なJSの入口 `@libsql/client/http` から使う | 公式文書にローカルのサーバー（`http://127.0.0.1:8080`）への接続例がある。`batch` は既定で1つのトランザクションで、途中で失敗すれば取り消す（ADR-0010の `batch` の約束と同じ）。`intMode: 'bigint'` で64ビットの整数を受け取れる。必須の依存としてネイティブのバイナリ（Linuxで約9.7MB）も入るが、`/http` の入口では実行時に読み込まない。間接依存は約13個（[docs](https://docs.turso.tech/sdk/ts/reference)） | 採用 |
| `@tursodatabase/serverless`（1.4.1） | 依存0個・約288KBで、Turso Cloudの推奨。ローカルのsqldへの接続は公式文書に記載がなく、確かめる必要がある。`batch` は既定でトランザクションにならず、整数は既定で精度が落ちるため、設定で補う必要がある | 不採用（接続口の中だけを差し替えれば、後から移れる） |

### 共有の範囲（利用者の選択）

| 案 | 判断 |
| --- | --- |
| 本体のチェックアウトの `make app-dev` だけが共有のsqldを使い、worktreeは従来どおりチェックアウトごとのファイルを使う（環境変数で共有のサーバーにも接続できる） | 採用。作業ブランチで表を変えるマイグレーションを、普段使いのデータに適用しない |
| 本体もworktreeも同じsqldを使う | 不採用。どこから起動しても同じデータになるが、作業ブランチのマイグレーションが普段使いのDBに適用される |

## 決定

- 普段使いのデータは、本体のチェックアウトで動かす `sqld` に保存する。待ち受けは `127.0.0.1:8767`（推論サーバーの8765、アプリの8766と重ならない番号）、データは本体の `.local-poc/sqld/`（Gitの管理対象外、所有者だけが開ける）に置く。
- `sqld` には認証を付ける（`--auth-jwt-key-file`）。当初は loopback だけで待ち受けるため認証を付けない方針だったが、`sqld` 0.24.32 は認証なしだと `Access-Control-Allow-Origin: *` を返し、`text/plain` のPOST（ブラウザが事前の確認なしで送れる形）でもSQLを受け付けるため、ブラウザで開いた別のサイトのページからタスクやボードを読み書きできた（PR #56 のレビューの指摘。実際の `sqld` で確かめた）。鍵の組（Ed25519）は本体の `.local-poc/sqld-auth/`（所有者だけが読める）に初回の起動で作り、`sqld` には公開鍵を、アプリ・`app-reset`・`db-backup`・`db-restore` には秘密鍵で作ったトークン（EdDSAのJWT、期限なし）を使わせる（`src/db-auth.ts`、環境変数 `INUI_DB_KEY_DIR`）。トークンはログ・応答に含めない。新しい依存は増えない（`node:crypto`）。起動スクリプトは、トークンのない問い合わせが拒否されることも確かめ、認証のない `sqld` は再利用しない。
- アプリは、環境変数 `INUI_DB_URL`（`http://127.0.0.1:<ポート>` か `http://localhost:<ポート>` だけを受け付ける）があればlibSQLのサーバーへ、なければ従来どおりローカルのSQLiteファイルへ接続する。接続先の値はログ・応答に含めない。
- `make app-dev`・`app-smoke` は、本体のチェックアウトで実行したときだけ、`sqld` を起動（起動済みなら再利用）し、アプリに `INUI_DB_URL` を渡す。worktreeでは起動せず、利用者が `INUI_DB_URL` を設定した場合だけ共有のサーバーに接続する。
- 接続口（`Database`）の実装を `@inui/feature-kit/db` に足す。業務機能の保存処理は変えない。1回に渡すSQLは1文だけ、トランザクションの区切りは `batch` だけという約束は、サーバーでも守る。トランザクションの区切りの文かどうかは、先頭の空白・コメントに加えて空の文（`;`）も読み飛ばして判定する（SQLiteもsqldも先頭の空の文を読み飛ばすため、`; COMMIT` で `batch` の途中で確定できた。ローカルの実装にもあった穴で、PR #56 のレビューで見つかり、両方を直した）。
- アプリの `/api/health` は、接続先の識別子（URLかファイルのパスから作るハッシュ。値そのものは返さない）も返す。起動スクリプトは、ビルドに加えてこの識別子も照合し、同じビルドでも別のDBに接続したアプリは再利用しない（PR #56 のレビューの指摘）。
- 本体の `app.sqlite` のデータは0件のため、自動では引き継がない（サーバーは空から始め、起動時のマイグレーションで表を作る）。旧題材の `applications`・`metadata` 表も持ち込まない。ファイルにデータがある場合は、DBサーバーの起動中に `make db-restore FILE=.local-poc/app.sqlite` で写せる（DBサーバーの内容は、ファイルの内容に置き換わる。PR #56 のレビューの指摘）。戻すときは、元のファイルを変えずに一時的な複製を作り、複製にマイグレーションを適用してから写す（看板の列がない以前の版のファイルでも、完了したタスクを完了のまま写すため。同じくレビューの指摘）。
- バックアップと戻し方は、接続口（`Database`）を通して業務データの表（`local_tasks`・`whiteboards`）の行を写す形にする。`make db-backup` は接続先の行を新しいSQLiteファイル（`.local-poc/backups/app-<日時>.sqlite`、表はマイグレーションで作る）へ書き出し、`make db-restore` はそのファイルの行で接続先の行を置き換える。置き換えは1つのトランザクションで行い、途中で失敗したら元のまま残す。サーバーを止めずに実行でき、sqldの内部のファイル形式に依存しない。
- サーバーへ同梱するクライアントの依存（`ws` 等のCommonJS）がNode標準のモジュールを読めるよう、ESMのビルドの先頭で `require` を用意する（`createRequire`）。用意しないと、DBの設定に関わらず、アプリが読み込みの時点で落ちた（2026-11-30に確認）。

## 影響と未決事項

- 開発環境に `sqld`、`@inui/feature-kit` に `@libsql/client` が加わる。依存の取得と開発環境の入り直しに通信が要る。
- 本体で `make app-dev` を使う限り、普段使いのデータはチェックアウトに関係なく1か所に残る。worktreeの `app.sqlite` は、従来どおりそのチェックアウトの検証用になる。
- worktreeで `INUI_DB_URL` を設定したまま `make app-reset`・`make db-restore` を実行すると、共有のDBサーバーの内容が置き換わる。実行手順に、実行前に設定を外すこと（共有のサーバーを空にする場合は先に `make db-backup`）を書いた。
- 部署向けの展開でTurso Cloudへ接続するときは、同じクライアントで、URL（`libsql://…`）とトークンを与える形になる見込み。トークンの扱いと、`INUI_DB_URL` で受け付けるURLの広げ方は、展開の形を決めるとき（#13・#14）に扱う。
- nixpkgs（nixos-26.05）の `sqld` 0.24.32 で、STRICT表の型・`json_valid` の制約・`UPDATE … RETURNING`、`batch` の途中で失敗したときの取り消し、1回に1文だけの約束（2文目以降は実行せず失敗する）、64ビットの整数とBLOBの読み取り、マイグレーションの適用を確かめた（`packages/features/kit/tests/db-remote.test.ts`）。ビルドしたアプリを起動し、保存したタスク・ボードが起動し直しても残ること、バックアップから戻せることも確かめた（`tests/scripts/poc-db-server.test.mjs` 等）。これらのテストは、sqldがない手元では飛ばし、CI（開発環境に入る）ではsqldがなければ失敗にする。
- `sqld` の新機能の開発は止まっている。Turso Cloud側の新しいエンジン（tursodb）へ移る場合は、クライアントとローカルのサーバーを改めて比べる。
