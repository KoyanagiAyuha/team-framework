# team-framework

**マルチエージェント開発フレームワーク**を Claude Code プラグインとして配布するリポジトリ。

エージェントの役割を**認知機能で定義**（誰が何を考えるか）し、前半は動的な **Agent Teams** で理解・分解・設計相談、後半は決定論的な **Workflow** で実装・検証を回す**ハイブリッド構成**。実装の成果は Critic が実コード・実挙動で裏取りする**検証ゲート**を必ず通す（自己申告では完了にしない）のが肝。

## 役割

| 役割 | 機能 | 実体 |
|---|---|---|
| Engineer | 指示と判断を出す外部オペレーター（human-in-the-loop） | 人間（あなた） |
| Orchestrator | 全体統括・軽い分解・進捗管理 | main session |
| Planner | 重い分解・実行計画（軽い分解なら立てない） | teammate `team-framework:planner` |
| Worker | 隔離コンテキストで並列実装 | Workflow（実装）／ Agent ツール `team-framework:worker`（調査） |
| Critic | 成果物を敵対的に検証する関門（自己申告を信じない） | Workflow（検証）／ Agent ツール `team-framework:critic`（設計相談） |

```
Engineer → Orchestrator ┬─【動的: Agent Teams】前半（理解・分解・設計相談）
                        └─【決定論: Workflow】後半（実装・検証）= worker-critic.js
```

## インストール

このリポジトリは marketplace 同居構成（root `.claude-plugin/marketplace.json` に `team-framework` を収録）。

```bash
# 1. marketplace を追加（public なので認証不要）
/plugin marketplace add KoyanagiAyuha/team-framework

# 2. プラグインを install（user scope = 全プロジェクトで有効）
/plugin install team-framework@koyanagi-plugins
```

install すると名前空間付きで使える:
- agent type: `team-framework:planner` / `:worker` / `:critic`
- skill: `/team-framework:team`
- workflow: `team-framework:worker-critic`（後半パイプライン）

> 前提: `~/.claude/settings.json` に `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`（env）が必要。詳細なセットアップ（3層仕分け）は [docs/setup.md](docs/setup.md)。

## 使い方

```
/team-framework:team
```
を**ユーザー自身が入力**して起動（skillはモデルからは起動できない設計）。続けてタスクを伝えると、Orchestrator が分解 → 必要なら Planner → 後半は worker-critic パイプラインで Worker→Critic を回す。

後半パイプラインの起動（Workflowはユーザー明示依頼でのみ走る）:
```
Workflow({ name: "team-framework:worker-critic", args: <worklist> })
```

worklist の形:
```json
{
  "final": true,
  "worktree": false,
  "tasks": [
    { "id": "t1", "scope": "○○を実装", "files": ["src/a.ts"], "model": "sonnet" }
  ]
}
```
- `files` をtasks間で重複させない（並列競合を防ぐ）
- 依存があるタスクは起動を分ける（1回の起動の中では全タスクが同時に走る）
- `final: true` は依頼全体の最後の起動にだけ付ける（全件テストが1回流れる）
- 不合格のタスクは、指摘を渡して最大2回まで自動で直す（`worktree: true` では回らない）
- `worktree: true` は、`files` をタスク間で分けられないときだけ使う（Worker を worktree に隔離）
  - **前提①** セッション開始時点でgit repoであること（途中の `git init` は無効）
  - **前提②** リポジトリに最低1コミット（unborn HEAD不可。未コミットなら `git commit --allow-empty -m init`）

## リポジトリ構成

```
team-framework/
├── .claude-plugin/marketplace.json   ← marketplace 定義（koyanagi-plugins）
├── plugins/team-framework/           ← プラグイン本体
│   ├── .claude-plugin/plugin.json
│   ├── agents/                       planner / worker / critic
│   ├── skills/                       team / tool-recover
│   ├── instructions/                 workflow.md（通信・並列規約）/ rules.md（共通ルール・禁止行為）
│   ├── workflows/                    worker-critic.js（後半パイプライン）
│   └── hooks/                        hooks.json（worktree の分岐元をローカルHEADにする設定）
├── docs/                             setup.md（consumer手順）/ handoff.md（設計・経緯）/ TEST*.md（検証記録）
└── README.md
```

## 開発（ローカル）

編集を即反映したいときは `--plugin-dir` でプラグインサブディレクトリを直接読み込む:
```bash
CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 claude --plugin-dir /path/to/team-framework/plugins/team-framework
```

## 設計の詳細

- 設計判断・確定事実・経緯: [docs/handoff.md](docs/handoff.md)
- セットアップ（グローバル/プラグイン/プロジェクトの3層仕分け）: [docs/setup.md](docs/setup.md)
