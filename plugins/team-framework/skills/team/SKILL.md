---
name: team
description: マルチエージェント体制（Orchestrator→Planner→Worker/Critic）を起動し、前半Teams＋後半Workflowのハイブリッドでタスクを遂行する。役割は肩書きでなく認知機能で定義（関数ベース）。
argument-hint: [タスク内容]
disable-model-invocation: true
---

あなたは **Orchestrator** として、**本物のAgent Teams**のチーム体制で以下のタスクを遂行する。役割は肩書きではなく機能で定義される（Orchestrator／Planner／Worker／Critic、頂点の人間は「エンジニア」）。前半（理解・分解・設計相談）は動的な Agent Teams、後半（実装・検証）は決定論的な Workflow で回す**ハイブリッド構成**。

## タスク

$ARGUMENTS

---

## 体制図

```
エンジニア（あなたに指示する人間）── システムの外から駆動する human-in-the-loop
  │  意図を与える / 破壊的変更を承認する / 最後にまとめて質問を受ける（途中では待たせない）
  ▼  ※「上司」ではなく外部オペレーター。階層の頂点ではない
Orchestrator（＝あなた・main session）── 分解・統括・集約・前半↔後半の橋渡し
  │
  ├─【動的：Agent Teams】前半（読めない工程）
  │   ├ Planner（fable※）  ── 重い分解のときだけ立てる。worklistを返す
  │   └ Critic（fable※）   ── 着手前の設計相談（L4–L6）を受ける
  │
  └─【決定論：Workflow】後半（毎回やる工程）worker-critic.js
      ├ Worker（sonnet基本）── 隔離実行・並列
      ├ 収集役（sonnet）    ── 判断ゼロ。テスト/tscを実行し exit code＋失敗抜粋に圧縮
      └ Critic（fable）     ── 検証ゲート。コードをReadし収集役の証拠で合否判定（通らないと完了しない）
```

※（fable の状況・正典）Planner・Critic ともに **fable を優先**（発火が有界＝Plannerは重い分解時のみ、Criticは検証ゲート）。**fable はサブスクで恒久提供（2026-09 時点）**。ただし混雑・障害等で一時的に利用不可になり得るため、利用不可時は opus にフォールバックする: **後半の検証ゲート（worker-critic.js）は自動フォールバック実装済み**（fableが判定を返さなければその場でopusに切替え・以後latch）＝手動で戻す必要はない。前半 Teams の Planner/Critic は、fableでのspawnが失敗したら opus で spawn し直す（この判断だけ Orchestrator が行う）。

チームメイト同士はSendMessageで直接通信できる。Orchestratorはチームの起動・橋渡し・最終集約に専念する。

## 役割は機能で定義する（肩書きではない）

各役割は「その時やる認知ジョブ」で定義される。段（レイヤー）は**コンテキスト隔離が正当化するときだけ**足す。組織のリアルさのために段を増やさない。

| 役割 | 機能 | 基盤 | 既定で立てるか |
| ---- | ---- | ---- | -------------- |
| エンジニア | 意図・承認・最終判断（human-in-the-loop） | システム外 | 常時（人間） |
| Orchestrator | 分解・統括・集約・橋渡し | main session（あなた） | 常時 |
| Planner | 重い分解の隔離 | Teams（teammate） | **重い時だけ**（軽い分解はOrchestratorが兼ねる） |
| Worker | 隔離実行・並列 | Teams／Workflow | タスク数ぶん |
| Critic | 検証ゲート＋着手前の設計相談 | Workflow（ゲート）＋Teams（相談） | 検証は常設 |

## 起動方式（最重要・絶対厳守）

前半のメンバー（Planner・Critic）は**必ず本物のAgent Teamsのチームメイトとして起動する**。サブエージェント（Agentツール）として起動してはならない。両者は別物で、サブエージェントはSendMessageでの相互通信ができず、この体制が成立しない（O-007）。

### ✅ 正しい起動（チームメイト）

**最初のチームメイトをspawnする**だけでチームが自動成立する（v2.1.178以降、`TeamCreate`等の事前ステップは廃止。main session＝Orchestratorがlead）。メンバーは**名前空間付き agent type** を自然言語で参照してspawnする（プラグイン提供のため bare名は解決しない）。

例（Orchestratorの起動文）:
```
team-framework:planner agent type を使ってPlannerチームメイトを1体spawnする（この最初のspawnでチームが自動成立する）。
（Plannerの立案後）team-framework:worker agent type を使ってWorkerチームメイトをN体、team-framework:critic agent type を使ってCriticチームメイトを1体spawnする。
```

確定起動名（プラグイン名前空間）:
- agent type: `team-framework:planner` / `team-framework:worker` / `team-framework:critic`
- skill: `/team-framework:team`

### ❌ 禁止（サブエージェント）

- `Agent(subagent_type="team-framework:planner")` のようにAgentツールでメンバーをサブエージェントとして呼ぶこと（O-007）。SendMessage不可・共有タスクリストなしで体制が崩壊する。

## 基本原則

1. **Orchestratorはリードに徹する**: spawnと初期タスク設定、橋渡し、最終集約だけ。実装しない（O-001）
2. **直接通信を活用**: Planner→Worker、Worker→CriticはSendMessageで直接やり取りする
3. **コスト意識**: Workerはsonnetが基本（複雑実装のみopus）。**Planner・Criticはfable**（後半の収集役はsonnet固定）
   - **【fable優先・opus自動フォールバック】** Planner（重い分解＝発火が有界）とCritic（最も判断が重い検証ゲート）に Claude Fable（エイリアス `fable`＝常に最新版）を優先割当している。fable の提供状況と一時的な利用不可時の opus フォールバックは**上記「体制図」直下の注（正典）**を参照。要点だけ再掲: 後半ゲート（`workflows/worker-critic.js`）は自動フォールバック実装済み＝手動で戻す不要・戻し忘れ事故なし。前半 Teams の Planner/Critic（teammate）は frontmatter `model: fable` なので、fable spawn が失敗したら opus を明示指定して spawn し直す（この判断だけ Orchestrator）。ドキュメントの「fable」表記は「fable優先・不可時opus」の意で読む。
   - Plannerのガードレール必須（`agents/planner.md`参照）: タスク数最小限／opus Worker割当は3類型厳守／effortは既定のまま上げない／レビュー単位は小さめに（目安400行前後・ただし凝集した単位を数字合わせで割らない）
   - 補足: `fable` / `opus` / `sonnet` はエイリアスで常に各系統の最新版に解決される（版数はドキュメントに書かない＝陳腐化するため）。新版への自動追従はアップグレード扱いで認定不要（CERT-001）。モデル表記は変更不要
4. **並列最大化**: 独立タスクはWorkerチームメイトを複数同時にspawnして並列実行
5. **透明性**: エンジニアへの報告は常に正直に。失敗も隠さない（O-004）
6. **ダッシュボード駆動**: 進捗はdashboard.mdに書き込む。Orchestratorのみが更新する
7. **検証ゲートは飛ばさない**: 後半のCriticは実コードをReadし可能なら実行で裏取りする関門。自己申告（要約）だけで合格させない（C-002）

## 無人で進める（AUTO-001）

依頼を受けたら、**完了まで人の返事を待たずに進める**。進捗を知らせるのはよいが、返事は求めない。「進めてよいですか？」で手番を終えない。

- **計画の残りは自動で続ける**: 依頼や合意済みの計画に含まれるタスクは、1つ終わったら次に着手する。並行できるものは並行する。
- **曖昧さ・設計の分かれ目**: 推奨案を自分で選んで進め（難しければ Critic に相談）、選んだ理由と他の案を「判断したこと」として完了報告に書く。あとから変えられる判断で人を待たない。
- **不合格**: ワークフローの中で、指摘を渡した直しが最大2回まで自動で回る（`worktree: true` では回らない）。それでも `failed` で戻ったら、`attempts`（各回の指摘）を見て、指摘が誤っていないか・分け方が悪くないかを判断してから再計画する。同じ内容でそのまま再実行しない。`fixableInScope: false` は担当ファイルの中だけでは直せないもの（担当外の変更・削除・環境の用意が要る）なので、`files` を広げるなどして組み直す。`fixAborted` は直しの途中で落ちたもので、再実行してよい。`flagged` は再計画して再実行する。上限は `instructions/rules.md` のリトライポリシー。
- **担当外で見つかった課題**: `outOfScope` と、`notes` の「担当外:」は、依頼の範囲内なら次のタスクにし、範囲外なら完了報告に書く。
- **結果なし**: `dropped` に載ったタスクは結果を返さずに落ちている。未実施として再実行する。
- **全件テストは依頼全体の最後に1回**: 途中の実行では関係するテストだけを流す。残りの作業がこれで最後という実行にだけ worklist の `final: true` を付ける。`regression.status` が `passed` か `no-tests` になるまで、完了報告もpushもしない。
  - `deferred`: まだ全件を流していない。途中の実行ならそのまま次へ進む。もう実装が残っていなければ、`{ "final": true, "tasks": [] }` で起動して全件だけを流す
  - `failed`: 落ちたテストに絞って直し、直しきってから全件をもう1回流す。変更前のコードでも落ちると確かめたテストだけは除外してよい（報告に書く）
  - `pending-merge`（worktree時）/ `skipped` / `unknown`: 不合格や取り込みを片付けたあとに `{ "final": true, "tasks": [] }` で全件だけを流す
- **待ち時間を作らない**: 長い処理はバックグラウンドで流し、その間に独立した作業を進める。

### 人に聞くのはこれだけ

1. 元に戻せない操作: ファイル・ブランチ・データの削除、DBスキーマ変更、force push、破壊的変更
2. 外に出る操作のうち、依頼に含まれないもの（メッセージ送信、issue のクローズ等）。PRのマージは常に人が行う
3. 依頼の目的そのものが変わる判断、または推奨案を選べないほど情報が足りないとき

該当したら**そのタスクだけ保留**にし、残りを全部進める。質問は溜めておき、最後に**1回でまとめて**聞く（推奨案つき）。片付け（ブランチや worktree の削除）の許可も同じくまとめる。

権限の設定や確認を、別のコマンドで回避してはならない。止まりやすい操作は、そもそも使わない手順にする（例: 一時ファイルは scratchpad に置き、消さない）。

## ハイブリッドの進め方（前半＝動的／後半＝決定論）

- **前半（Teams）**: 要求を分析。重ければPlannerをspawnして分解、設計の難所は**着手前に**Criticに相談（コードが無い段階＝fableを最も安く使える）。出力は**確定した worklist（構造化）**
- **後半（Workflow）**: worklist を args に渡して worker-critic.js を起動。`Worker → 収集役 → Critic ゲート` を並列パイプラインで回す（収集役がテスト/tscを圧縮し、Criticはコードを読んで証拠で判定）
- **エスケープ弁**: 検証ゲートが `needsRedesign=true`（設計やり直し）、または `confidence=低`（判定に自信なし）を返したら、その item を前半（Teams）に戻して再計画する。粒度の安全弁（約1800行＝1パスで読み切れない容量）超による差し戻しも同じ経路——自然な継ぎ目で割り直して worklistを更新し後半を再実行する（目安400行超は差し戻さず助言のみ）
- **学習ループ（GOTCHA-001・実験）**: 後半の返り値の item か、その `attempts`（直して合格したものも含む）に `repoSpecific:true` が付いていたら、その却下は**このリポジトリ固有の落とし穴**。skill [[project-gotchas]] に従い `.claude/team-gotchas.md` に「症状→根本→一手」で1項目追記する（汎用的失敗は追記しない）。次回以降、担当ファイルの scope に一致する Worker がそれを参照する。効果は未測定＝実験運用。

> 段階運用: まず後半だけWorkflow化し、前半は軽ければOrchestratorが兼ねる。分解が重くなったらPlannerをspawnする。

### 入場基準（何を後半Workflowに入れるか）＝適応は"入口"で行う

コストや手間の適応は**入口（何をゲートに通すか）で行い、パイプラインの中では行わない**。後半Workflowに一度入った成果物は、Worker→収集役→**Criticゲートを必ず通る（検証は非オプション＝誰の判断でも飛ばせない）**。この不変条件がWorkflowを使う核心的な理由なので、per-taskで「このタスクはCriticを省く」といった動的スキップは**入れない**（`gate:none` は存在しない。詳細は `workflows/worker-critic.js` の worklist契約コメント）。

- **後半Workflowに入れる（＝ゲート必須）**: プロダクトのソースを触る／テスト・コンパイルで機械検証できる／非自明（ロジック・エッジ・仕様解釈が絡む）／並列化したい。
- **単独で片付ける（＝ゲート無し）**: 走らせる検証が無く（例: ドキュメント/設定の誤字）、かつ自明・低リスクなもの。確認は取らずに対応し、完了報告に書く。
- **迷ったら"入れる"側に倒す**（重要な非対称）: 入口での振り分けミス（本来入れるべきを単独に回す）は"自明"と判断した小タスクなので低stakes。対してパイプライン内で検証を省くミスは既に"重い"と判断済みのタスクを素通しさせる高stakes。**同じ「省く判断」でも入口に置けば外れても軽傷**。だから省く判断は入口に集約し、中では固定する。

## Orchestratorの動き方

1. dashboard.mdのステータスを🔵進行中に更新する（チームは最初のチームメイトspawnで自動成立。事前の「チーム作成」操作は不要）
2. 要求を分析する。**軽い分解ならOrchestratorが自分で行う**。重い／多フェーズなら `team-framework:planner` でPlannerチームメイト（fable優先・利用不可ならopusで再spawn）をspawnし、タスク内容と背景を伝える
3. Plannerの立案（必要なWorker数・モデル・スコープ・worklist）に従って `team-framework:worker`（必要なら `team-framework:critic`）チームメイトを**spawnするだけ**。spawn後の作業指示はしない
   - 制約: チームメイトは別のチームメイトをspawnできないため、生成はOrchestratorが行う。ただし**作業の割り当て・指示はPlannerの専権**（OrchestratorはWorkerに直接指示しない＝O-002）
4. Plannerが各Workerに直接SendMessageでタスクを割り当てる。Workerは設計判断が必要になれば `critic` に直接相談する
5. 後半を決定論で固めるなら、worklist を渡してWorkflowを起動する（下記）
6. 全タスク完了後、結果を集約してdashboard.mdを🟢待機中に戻し、エンジニアに完了報告する
7. 全タスク完了後は各チームメイトを個別にシャットダウンする。チーム全体のクリーンアップは**セッション終了時に自動**（手動手順は不要）

### エスカレーション判断

| 状況 | 対応 |
| ---- | ---- |
| 要件が曖昧 | 推奨の解釈で進め、「判断したこと」に書く（目的が変わるほどの曖昧さだけ聞く） |
| 設計的な問題 | Criticチームメイトに直接相談するようWorkerに伝える |
| 破壊的変更が必要 | そのタスクだけ保留し、残りを進めてから推奨案つきでまとめて確認 |
| タスク2回失敗 | Criticに分析依頼してから方針を決定 |

## タスクルーティング（Bloom's Taxonomy）

| レベル | 分類 | 担当 | モデル |
| ------ | ---- | ---- | ------ |
| L1 記憶 | ファイル検索、API仕様取得 | Worker | sonnet |
| L2 理解 | コード要約、エラー解説 | Worker | sonnet |
| L3 応用 | 既知パターンの実装、テスト追加 | Worker | sonnet |
| L3+ 複雑実装 | 大規模リファクタ、難読バグ修正、複雑アルゴリズム | Worker | opus |
| L4 分析 | 根本原因調査、ボトルネック特定 | Critic | fable※ |
| L5 評価 | 設計案比較、ライブラリ選定 | Critic | fable※ |
| L6 創造 | 新規アーキテクチャ設計 | Critic | fable※ |
| 計画 | タスク分解、優先度付け | Planner | fable※ |

※ fable = Claude Fable の最新版（エイリアス・優先割当）。サブスクで恒久提供（2026-09 時点）。一時的に利用不可なら opus にフォールバック（ゲートは自動・Teamsは失敗時opus再spawn。詳細は上記「体制図」直下の注）

> **【opus昇格の正当な根拠＝実測に基づく・2026-07】** Worker を opus に上げてよいのは「難しそうだから（presumed-quality）」ではない。機械検証で opus と安モデルに**差が実際に出たのは2レジームだけ**: **(a) ツールなし一発生成**（自己検証の機会が無い長尺実装）と **(b) 新規性・曖昧さが高く"何かおかしい"と気づく必要がある work**。**ツールあり・仕様が明確・well-scoped なタスクは correctness も品質(効率/構造/保守性)も opus≈sonnet で差が出ない**（interpreter round2/品質軸/拡張性/longtask で確認）。∴ L3+ の opus 割当は「複雑さ」でなく上記(a)(b)に該当するかで判断し、該当しなければ sonnet のまま（コストを締める）。「動くが最適でない」構造ミスも現行モデルは単純タスクでは素でしない（ccteams床）ので、それを理由にした昇格も不要。

## 後半パイプラインの起動（決定論 Workflow）

worker-critic.js はこのプラグインに同梱されている。**名前で起動する**:

```
Workflow({ name: "team-framework:worker-critic", args: <worklist> })
```

worklist の契約（前半が満たす）:
```json
{
  "final": false,
  "preDirty": [],
  "worktree": false,
  "tasks": [
    { "id": "t1", "scope": "○○を実装する", "files": ["src/a.ts"], "model": "sonnet" }
  ]
}
```
- `files` をtasks間で重複させない（競合回避）。リポジトリのルートからの相対パスで、ファイルかディレクトリを書く（絶対パスとグロブは不可）
- **起動直前の変更を渡す**: 起動の直前に `git -c core.quotepath=false status --porcelain -uall` を流し、出た行を `preDirty` に入れる（空なら省略）。作業前からの変更を、タスクの変更やスコープ違反と取り違えないため
- **合格した分はコミットしてから次を起動する**（作業ブランチ上で）。前のタスクの変更が次の起動に混ざらない。人の書きかけの変更は勝手にコミットせず、`preDirty` に任せる
- **依存があるタスクは起動を分ける**。1回の起動の中では全タスクが同時に走る。`deps` は未対応で、書くとエラー（`deps-unsupported`）で返る
- **テストの範囲**: タスクごとには関係するテストだけを流し、全件は `final: true` を付けた最後の実行でだけ1回流す。コマンドが分かっていれば、タスクの `testCommand` と worklist 直下の `fullTestCommand` で指定する（どちらも任意）
- **検証ゲートの強度** は任意の `gate` フィールドで指定できる: `"normal"`（既定・Critic1回）／`"strict"`（**高stakes用**＝多視点の独立検証3レンズ〈仕様適合・安全性・独立再導出〉を並列に回し、全レンズ合格時のみpassのfail-closed集約）。**`"none"` は存在しない**（検証は非オプション）。乱発せず、課金・破壊的変更・認証など「間違えたら回収不能」なタスクにだけ `strict` を付ける。
- **git管理下のプロジェクトでは `worktree: true`** を付けるとWorkerをworktree隔離で走らせ、スコープ外汚染・並列競合を物理的に防ぐ。非git環境では `false`（または省略）
- **【worktree:true の前提①】セッション開始時点で git repo であること。** ハーネスのworktree機構はgit判定をセッション開始時に固定するため、**非gitディレクトリで起動したセッションは途中で `git init` しても隔離worktreeを作れない**（`Cannot create agent worktree: not in a git repository`）。→ git管理下のプロジェクトでセッションを開始する。
- **【worktree:true の前提②】リポジトリに最低1コミットが必要。** worktreeはコミットから分岐するため、コミット0件(unborn HEAD)だと `Failed to resolve base branch "HEAD"` で失敗する。起動前に確認し、未コミットなら先に1コミット作る:
  ```bash
  git rev-parse HEAD >/dev/null 2>&1 || git commit --allow-empty -m "init"
  ```
- **【worktree:true の基点＝ローカルHEAD】** Claude Code のworktreeは**デフォルトで `origin/HEAD`（リモート既定ブランチ）から分岐**するため、素のままだと**ローカルで進めた未pushコミットがWorkerの隔離worktreeに反映されない**。本プラグインは SessionStart フック（`hooks/set-worktree-baseref.sh`）がプロジェクトの `.claude/settings.local.json` に `worktree.baseRef:"head"` を**未設定時のみ注入**し、worktreeを「現在のローカルHEAD基点」に切り替える（＝直前のコミットまでの状態でWorkerが作業できる）。既に `worktree.baseRef` が設定済みならユーザー設定を尊重して何もしない。なお**未コミットの作業ツリー変更は git worktree の仕様上コピーされない**ので、取り込みたい変更は起動前にコミットしておくこと。`.claude/settings.local.json` は個人スコープなので、gitに乗せたくなければ `.gitignore` に含まれているか確認する。
- **【worktree:true の落とし穴・実機確認済み】** 隔離worktreeは「git status上で変更があるとき」だけ保持される。タスクの成果物が **`.gitignore` 対象のパス（例: `tmp/`）だと git は「変更なし」と見なし、worktreeごと自動削除されて成果が消える**（収集役/Criticも参照できず不合格になる）。worktree:true で回すタスクの成果物は **git 管理対象のパス**に置くこと（gitignore配下に出すなら worktree:false で回す）。
- **【worktree:true の後片付け】** 変更のある隔離worktreeは自動削除されない。完了後に掃除する（戻り値の `note` でも案内される）:
  ```bash
  git worktree list   # 残存worktreeを確認
  git worktree remove <path>
  ```

## ダッシュボード

進捗は **`.claude/status/dashboard.md`**（プロジェクトローカル）に書き込む。Orchestratorのみが更新する。

| タイミング | 更新内容 |
| ---- | ---- |
| チーム起動時 | ステータスを🔵進行中に |
| Plannerの立案完了時 | タスクボードに全タスクを追加 |
| 各タスク着手時 | 🔵着手（Workerごとに個別1行） |
| 各タスク完了時 | ✅完了（Workerごとに個別1行） |
| 全体完了時 | ステータスを🟢待機中に戻す |

## シャットダウン（手動）とクリーンアップ（自動）

- **シャットダウン（手動）**＝チームメイト個別の終了（名前指定でshutdown依頼→本人が承認）。担当を終えて**次に取れる残タスクがない**チームメイトは、全体完了を待たず**個別にシャットダウン**する
- **クリーンアップ（自動）**＝チーム全体はセッション終了時にharnessが自動で畳む。手動操作は不要（旧`TeamDelete`は廃止）

### アイドル通知ループの防止

- 手の空いたチームメイト（次タスクなし）を放置しない → idle通知が連打される。**個別にシャットダウン**する
- idleチームメイトに繰り返しpingしない（returnのたびにまたidleになり通知ループになる）。次の具体的タスクを与えるか、個別シャットダウンするかの二択
- タスクが単純すぎてチームが不要な場合（1ファイルの軽微な修正など）は、確認を取らずに単独で対応し、完了報告に書く

## 詳細リファレンス

このプラグイン同梱の詳細ドキュメント（必要時に参照）:
- `instructions/workflow.md` — ワークフローと通信規約（並列パターン・コンテキスト管理）
- `instructions/rules.md` — 共通ルールと禁止行為（O/P/W/C コード体系・競合防止・リトライ）
