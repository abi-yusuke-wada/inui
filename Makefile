# 開発で使うコマンドの入口。ビルド・実行・テスト等のコマンドはここにターゲットとして追加する。
# devShell（direnvまたは `nix develop`）に入った状態で実行する。

.DEFAULT_GOAL := help
.PHONY: app-setup app-setup-offline app-lock app-lock-update app-build app-check app-ui-check app-replay-check app-model-check app-probe app-diagnose app-web-diagnose app-dev app-smoke core-check app-run app-reset db-serve db-backup db-restore lint lint-workflows ci

# worktreeでも本体のチェックアウトと同じpnpmストア・メタデータキャッシュを使う。
# node_modulesへはストアからハードリンクで配置されるため、パッケージの実体は1つで済む。
INUI_SHARED_ROOT := $(patsubst %/.git,%,$(shell git rev-parse --path-format=absolute --git-common-dir 2>/dev/null))
ifeq ($(INUI_SHARED_ROOT),)
INUI_SHARED_ROOT := $(CURDIR)
endif
INUI_SHARED_POC := $(INUI_SHARED_ROOT)/.local-poc
# 普段使いのデータを保存するlibSQLのサーバー（sqld、ADR-0013）。本体のチェックアウトだけがサーバーを使い、
# worktreeはそのチェックアウトのSQLiteファイルを使う（INUI_DB_URLを設定した場合だけ、起動済みのサーバーに接続する）。
INUI_DB_PORT := 8767
# サーバーは認証を求める（別のサイトのページからSQLを受け付けないため）。鍵は本体の .local-poc/sqld-auth に置く（db-auth.ts）。
INUI_DB_KEY_DIR := $(INUI_SHARED_POC)/sqld-auth
ifeq ($(INUI_SHARED_ROOT),$(CURDIR))
INUI_DB_URL ?= http://127.0.0.1:$(INUI_DB_PORT)
INUI_DB_DIR := $(INUI_SHARED_POC)/sqld
endif
# 公開npmパッケージだけを取得し、利用者の認証設定は参照しない。
INUI_PNPM := env -i PATH="$(PATH)" XDG_CONFIG_HOME="$(CURDIR)/.local-poc/config" XDG_CACHE_HOME="$(INUI_SHARED_POC)/cache" XDG_STATE_HOME="$(CURDIR)/.local-poc/state" pnpm --config.userconfig=/dev/null --config.globalconfig=/dev/null --config.store-dir="$(INUI_SHARED_POC)/pnpm-store" --config.verify-deps-before-run=error
BIOME_FLAGS ?= --error-on-warnings

app-setup: ## ローカルPoCの公開npm依存を取得する（ネットワーク使用・インストールscript無効）
	@mkdir -p .local-poc/config .local-poc/state "$(INUI_SHARED_POC)/cache" "$(INUI_SHARED_POC)/pnpm-store"
	@chmod 700 .local-poc "$(INUI_SHARED_POC)"
	@$(INUI_PNPM) install --frozen-lockfile --ignore-scripts --fetch-retries=0 --fetch-timeout=10000

app-setup-offline: ## 取得済み依存だけでworkspaceのリンクを更新する（通信なし）
	@$(INUI_PNPM) install --offline --frozen-lockfile --ignore-scripts

app-lock: ## 変更した依存定義を取得済みキャッシュからlockへ反映する（通信なし）
	@$(INUI_PNPM) install --offline --lockfile-only --ignore-scripts

app-lock-update: ## 変更した依存定義をnpmレジストリで解決しlockへ反映する（ネットワーク使用・インストールscript無効）
	@mkdir -p .local-poc/config .local-poc/state "$(INUI_SHARED_POC)/cache" "$(INUI_SHARED_POC)/pnpm-store"
	@chmod 700 .local-poc "$(INUI_SHARED_POC)"
	@$(INUI_PNPM) install --lockfile-only --ignore-scripts --fetch-retries=0 --fetch-timeout=10000

lint: lint-workflows ## TypeScript・React・CSSとGitHub Actionsの定義を検査する
	biome --version
	biome lint $(BIOME_FLAGS) src tests packages/core/src packages/core/tests packages/features scripts

lint-workflows: ## GitHub Actionsの定義を検査する
	actionlint .github/workflows/ci.yml

ci: lint app-check jev-check ## lint・型検査・ビルド・全オフラインテストを実行する（実モデル不要）

core-check: ## 独立コアを外部通信なしで検証する
	node --test --test-isolation=none packages/core/tests/*.test.ts

app-build: ## 独立コアとローカルPoCをビルドする
	node_modules/.bin/tsc -p packages/core/tsconfig.build.json
	@# 機能パッケージ（packages/features）はサーバーへ同梱し、公開npm依存とコアは実行時に読み込む。
	@# 同梱するCommonJSの依存（libSQLのクライアントが使うws等）がNode標準のモジュールをrequireできるよう、ESMの出力にrequireを用意する（ADR-0013）。
	node_modules/.bin/esbuild src/server.ts --bundle --platform=node --external:hono --external:@hono/node-server --external:@inui/core --format=esm --target=node24 '--banner:js=import { createRequire as inuiCreateRequire } from "node:module"; const require = inuiCreateRequire(import.meta.url);' --outfile=dist/server.js
	@# 業務画面は遅延読み込みのチャンクとして assets/ へ分ける。古いチャンクは残さない。
	rm -rf dist/public/assets
	node_modules/.bin/esbuild src/web/main.tsx --bundle --format=esm --target=es2022 --jsx=automatic --minify --define:process.env.NODE_ENV='"production"' --splitting --outdir=dist/public --entry-names=app --chunk-names='assets/[name]-[hash]' --asset-names='assets/[name]-[hash]'
	cp src/web/index.html dist/public/index.html
	@# ホワイトボード（Excalidraw）のCSSとフォントは、画面を開いたときに /excalidraw/ から読む。外部のCDNを使わないよう同梱する。
	rm -rf dist/public/excalidraw
	mkdir -p dist/public/excalidraw
	cp -R packages/features/whiteboard/node_modules/@excalidraw/excalidraw/dist/prod/fonts dist/public/excalidraw/fonts
	cp packages/features/whiteboard/node_modules/@excalidraw/excalidraw/dist/prod/index.css dist/public/excalidraw/index.css

app-ui-check: app-build ## DOM上でタスク保存・Markdown表示・人名選択・従来UIの操作を検証する
	@# 機能パッケージと、その中だけで使う依存は同梱する。Mermaidは図の描画時だけ読むため外部のままにする。
	@# JSDOMではcanvasを描画できないため、Excalidrawは保存・読み込みのAPIだけを再現するスタブに置き換える。
	node_modules/.bin/esbuild tests/web/App.test.tsx --bundle --external:react --external:react-dom --external:jsdom --external:mermaid --alias:@excalidraw/excalidraw=./tests/web/excalidraw-stub.tsx --platform=node --format=esm --target=node24 --jsx=automatic --outfile=dist/ui-tests/App.test.js
	node --test --test-isolation=none dist/ui-tests/App.test.js
	node --test --test-isolation=none tests/scripts/poc-web.test.mjs

app-replay-check: ## 保存した20件の実NLI応答と現コアを再照合する（推論・通信なし）
	@mkdir -p -m 700 .local-poc
	@node scripts/poc-probe.mjs --replay docs/poc-nli-responses-2026-12-17.jsonl > .local-poc/replay-verification.json
	@node -p 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(".local-poc/replay-verification.json", "utf8")).summary)'

app-check: app-ui-check app-replay-check ## コア・API・永続化・UIのテストと型・差分を検証する
	node_modules/.bin/tsc -p packages/core/tsconfig.json
	node_modules/.bin/tsc -p tsconfig.json
	node --test --test-isolation=none packages/core/tests/*.test.ts packages/features/*/tests/*.test.ts tests/*.test.ts tests/web/*.test.ts tests/scripts/poc-probe.test.mjs tests/scripts/poc-local.test.mjs tests/scripts/poc-db-server.test.mjs tests/scripts/push-guard.test.mjs
	git diff --check

app-model-check: ## キャッシュ済み実NLIの6候補を20入力で検証する（外部通信なし。worktreeでも本体の.local-jevを使う）
	@mkdir -p -m 700 .local-poc
	@env -u TYPESAFE_API_KEY -u HF_TOKEN HF_HOME="$(INUI_SHARED_ROOT)/.local-jev/cache" LOCAL_JEV_MODELS="$(INUI_SHARED_ROOT)/.local-jev/models" HF_HUB_DISABLE_IMPLICIT_TOKEN=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=4 MKL_NUM_THREADS=4 OPENBLAS_NUM_THREADS=4 "$(INUI_SHARED_ROOT)/.local-jev/venv/bin/python" -u scripts/poc-model-check.py > .local-poc/model-responses.jsonl
	@node scripts/poc-probe.mjs --replay .local-poc/model-responses.jsonl > .local-poc/model-verification.json
	@node -p 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(".local-poc/model-verification.json", "utf8")).summary)'

app-probe: ## 起動中のPoCと実NLIを20入力でHTTP検証する（タスク・ボードの保存はしない）
	@mkdir -p -m 700 .local-poc
	@node scripts/poc-probe.mjs > .local-poc/http-verification.json
	@node -p 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(".local-poc/http-verification.json", "utf8")).summary)'

app-diagnose: ## アプリと推論サーバーの接続を個別に確認する（保存なし）
	@mkdir -p -m 700 .local-poc
	@node scripts/poc-probe.mjs --diagnose > .local-poc/connection-check.json

app-web-diagnose: ## HTML・JS・CSSの受信完了とビルドとの一致を確認する（推論なし）
	@mkdir -p -m 700 .local-poc
	@node scripts/poc-probe.mjs --web-diagnose > .local-poc/web-check.json

app-dev: app-build ## アプリと実NLI（本体ではDBサーバーも）をまとめて起動する
	INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_DIR="$(INUI_DB_DIR)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node scripts/poc-local.mjs --dev

app-smoke: app-build ## アプリと実NLI（本体ではDBサーバーも）を起動して20入力を検証する
	INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_DIR="$(INUI_DB_DIR)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node scripts/poc-local.mjs --smoke

app-run: app-build ## アプリだけを127.0.0.1:8766で起動する（実NLIと、本体ではDBサーバーも別途起動）
	@# 本体では、INUI_DB_URLを空にしてファイルのDBへ切り替えない（make app-dev と同じ。scripts/poc-local.mjs の dbOptions）。
	@test -z "$(INUI_DB_DIR)" || test -n "$(INUI_DB_URL)" || { echo "本体のチェックアウトでは、INUI_DB_URLを空にできません。アプリとapp-reset・db-backup・db-restoreが、同じDBサーバーのデータを使うようにするためです。ファイルのDBで試す場合は、worktreeで実行してください。"; exit 1; }
	INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node dist/server.js

app-reset: ## 自分のタスク・ボード・やり取りの履歴を空に戻す（本体ではDBサーバーの起動中に実行する）
	INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node src/reset.ts

db-serve: ## 普段使いのデータを保存するDBサーバー（sqld）を起動する（待ち受けはINUI_DB_URLのポート、既定は127.0.0.1:8767。本体のチェックアウトだけ）
	@test -n "$(INUI_DB_DIR)" || { echo "DBサーバーは本体のチェックアウトで起動してください。"; exit 1; }
	@mkdir -p -m 700 "$(INUI_DB_DIR)"
	@# 待ち受けのポートは、アプリ等が接続するINUI_DB_URLから取る（make app-dev がsqldを起動するときと同じ）。鍵の組がなければ作る。
	@listen="$$(INUI_DB_URL="$(INUI_DB_URL)" node scripts/db-serve.mjs "$(INUI_DB_KEY_DIR)")" \
		&& echo "DBサーバー（sqld）を $$listen で起動します。" \
		&& exec sqld --no-welcome --http-listen-addr "$$listen" -d "$(INUI_DB_DIR)" --auth-jwt-key-file "$(INUI_DB_KEY_DIR)/public.pem"

db-backup: ## 自分のタスク・ボード・やり取りの履歴を .local-poc/backups/ へ書き出す（本体ではDBサーバーの起動中に実行する）
	@INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node src/db-backup.ts --backup

db-restore: ## FILEに指定したバックアップで、自分のタスク・ボード・やり取りの履歴を置き換える（例: make db-restore FILE=.local-poc/backups/…）
	@test -n "$(FILE)" || { echo "make db-restore FILE=<バックアップのファイル> の形で指定してください。"; exit 1; }
	@INUI_DB_URL="$(INUI_DB_URL)" INUI_DB_KEY_DIR="$(INUI_DB_KEY_DIR)" node src/db-backup.ts --restore "$(FILE)"

.PHONY: app-redaction-preview-build app-redaction-preview

app-redaction-preview-build: ## 伏せ字の試作画面をビルドする
	node_modules/.bin/esbuild packages/features/redaction/src/preview.ts --bundle --format=esm --target=es2022 --outfile=dist/redaction-preview/preview.js
	cp packages/features/redaction/preview/index.html packages/features/redaction/src/preview.css dist/redaction-preview/

app-redaction-preview: app-redaction-preview-build ## 伏せ字の試作画面を127.0.0.1:8788で開けるようにする
	python3 -m http.server 8788 --bind 127.0.0.1 --directory dist/redaction-preview

.PHONY: help check sandbox-check jev-check jev-probe jev-probe-dry-run jev-probe-live jev-probe-local jev-prompt-study jev-local-setup jev-local-versions jev-local-pin-model jev-local-serve

LOCAL_JEV_REV := 64a0b31ff343dca32142496cf9edca5a0174a18d
LOCAL_JEV_ARCHIVE := https://github.com/amithgc/local-jev/archive/$(LOCAL_JEV_REV).tar.gz

help: ## ターゲット一覧を表示する
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-14s %s\n", $$1, $$2}'

check: ## 開発環境の定義と差分の空白を検証する
	nix flake check
	git diff --check HEAD

jev-check: ## JEV接続プローブを実APIなしで検証する
	@# 単一ファイルの各ケースを同一プロセスで実行し、子プロセス起動に依存しない。
	node --test --test-isolation=none tests/scripts/jev-probe.test.mjs
	git diff --check HEAD

jev-probe: ## APIキーありは公式Jev、なしはローカルNLIで13入力を検証する
	node scripts/jev-probe.mjs --auto

jev-probe-dry-run: ## MVPの13入力とJEVリクエストを表示する（通信なし）
	node scripts/jev-probe.mjs --dry-run

jev-probe-live: ## JEVへ最大13回接続する（APIキー・通信許可・利用料金の確認が必要）
	node scripts/jev-probe.mjs --live

jev-probe-local: ## ローカルNLIへ最大13回接続してIntentを検証する
	node scripts/jev-probe.mjs --local

jev-prompt-study: ## キャッシュ済みの既定NLIで候補説明を比較する（外部通信なし）
	@env -u TYPESAFE_API_KEY -u HF_TOKEN HF_HOME="$$(pwd)/.local-jev/cache" LOCAL_JEV_MODELS="$$(pwd)/.local-jev/models" HF_HUB_DISABLE_IMPLICIT_TOKEN=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=4 MKL_NUM_THREADS=4 OPENBLAS_NUM_THREADS=4 .local-jev/venv/bin/python -u scripts/jev-prompt-study.py

jev-local-setup: ## local-jevとCPU用Python依存を取得する（ネットワーク使用）
	@# 外部へのPython symlinkを作らず、既存のvenvは再作成しない。
	@test -x ".local-jev/venv/bin/python" || python3.12 -m venv --copies --without-pip ".local-jev/venv"
	uv --no-config --cache-dir ".local-jev/uv-cache" pip install --python ".local-jev/venv/bin/python" --index-url https://download.pytorch.org/whl/cpu 'torch>=2.4'
	uv --no-config --cache-dir ".local-jev/uv-cache" pip install --python ".local-jev/venv/bin/python" "$(LOCAL_JEV_ARCHIVE)"

jev-local-versions: ## 導入済みruntimeのバージョンを表示する（通信なし）
	@test -x ".local-jev/venv/bin/python" || { echo "先に make jev-local-setup を実行してください" >&2; exit 1; }
	@.local-jev/venv/bin/python -B -c 'import importlib.metadata as m, json; print(json.dumps({name: m.version(name) for name in ("local-jev", "torch", "transformers", "huggingface-hub")}))'

jev-local-pin-model: ## 実測revisionの重みとtokenizerを取得し、ローカルカードへ固定する（通信あり）
	@test -x ".local-jev/venv/bin/python" || { echo "先に make jev-local-setup を実行してください" >&2; exit 1; }
	@env -u TYPESAFE_API_KEY -u HF_TOKEN HF_HUB_DISABLE_IMPLICIT_TOKEN=1 .local-jev/venv/bin/python -B scripts/jev-local-pin-model.py

jev-local-serve: ## ローカルNLIを起動する（初回は選んだモデルを取得）
	@set -eu; \
	local_jev_model="$${LOCAL_JEV_MODEL:-nli-deberta-large}"; \
	case "$$local_jev_model" in \
		nli-deberta-large|nli-multilingual-minilm) ;; \
		*) echo "LOCAL_JEV_MODELは nli-deberta-large または nli-multilingual-minilm を指定してください" >&2; exit 1 ;; \
	esac; \
	test -x ".local-jev/venv/bin/local-jev" || { echo "先に make jev-local-setup を実行してください" >&2; exit 1; }; \
	mkdir -p ".local-jev/models/cards"; \
	cp "scripts/jev-local-multilingual.json" ".local-jev/models/cards/nli-multilingual-minilm.json"; \
	exec env -u TYPESAFE_API_KEY HF_HOME="$$(pwd)/.local-jev/cache" HF_HUB_DISABLE_IMPLICIT_TOKEN=1 LOCAL_JEV_MODELS="$$(pwd)/.local-jev/models" .local-jev/venv/bin/local-jev serve --model "$$local_jev_model" --host 127.0.0.1 --port 8765

sandbox-check: ## CLIのサンドボックスに必要なツールとユーザー名前空間を確認する
	command -v bwrap
	command -v socat
	@sysctl kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo "AppArmorによるユーザー名前空間の制限設定なし"
	bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all true
	@test -d .aws && test -d "$$HOME/.aws" || { echo ".aws または ~/.aws がありません。開発環境（direnvまたは nix develop）に入り直してください"; exit 1; }
	@# 作業領域外を指すシンボリックリンクは、リンク先の .env を拒否できないため検出する
	@# リンク名は改行を含み得るため、行で分割せず -exec で1件ずつ判定する
	@links=$$(find . \( -path ./.git -o -path ./.direnv -o -path '*/node_modules' \) -prune -o -type l \
		-exec sh -c 'r=$$(pwd -P); for l; do t=$$(readlink -f "$$l"); case "$$t" in "$$r"|"$$r"/*) ;; *) printf "  %s -> %s\n" "$$l" "$$t";; esac; done' sh {} +) || \
		{ echo "シンボリックリンクの走査に失敗しました"; exit 1; }; \
		if [ -n "$$links" ]; then echo "作業領域外を指すシンボリックリンクがあります:"; echo "$$links"; exit 1; fi
	@echo "サンドボックスの前提条件を満たしています"
