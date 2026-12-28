// =============================================================================
// 後半パイプライン: Worker → 機械収集 → Critic ゲート（決定論レイヤー）
//
// 役割（機能ベース）:
//   Worker   … 隔離コンテキストで各タスクを並列実装（subagent）
//   収集役   … 判断ゼロ。テスト/tsc を実行し「証拠」を機械的に集めて圧縮する（sonnet固定）
//   Critic   … 各成果物を敵対的に検証。通らないと完了にならない関門（fable）
//   不合格なら、指摘を渡して Worker→収集→Critic をもう一度回す（最大 MAX_FIX 回。worktree 時は回さない）
//
// この後半は前半（Agent Teams = Orchestrator/Planner/Critic相談）の成果物 "worklist" を入力に取る。
// 動的に分解した worklist を、ここで決定論的に流す ＝「動的にスカウト→決定論パイプライン」。
//
// 【設計方針・なぜ収集役を挟むか】
//   トークン爆発の主因は「コード」ではなく「テスト/tsc の生出力」であることが多い（失敗ビルドの
//   連鎖エラー・verboseログ・スタックトレースは容易にコードの5〜10倍になる）。生出力は fable の
//   判断を要さないので、判断ゼロの収集役（sonnet）が exit code＋失敗抜粋に圧縮してから Critic に渡す。
//   コード自体は「全部読まないと検証できない下限」なので Critic が自分で Read する（新規開発中心では
//   diff ≒ 全文＝節約余地がないため、diff方式は採らずコードは素直に Read させる）。
//
// 実行方法（あなたが明示的に依頼したときだけ起動）:
//   プラグイン同梱の workflow として名前で起動する（拡張子は .js 必須。.mjs は認識されない＝2.1.308 で確認）:
//     Workflow({ name: "team-framework:worker-critic", args: <worklist> })
//
// worklist の形（前半が満たすべき契約）:
//   {
//     final: false,                // 依頼全体の最後の実行だけ true。全タスク合格後に全件テストを1回流す（省略時は流さず regression.status='deferred'）
//     preDirty: ["src/x.ts"],      // 起動直前に変更済みだったファイル（`git -c core.quotepath=false status --porcelain -uall` の行のままでよい）。タスクの変更と区別する
//     worktree: false,             // true かつ git管理下なら Worker を worktree 隔離で実行（スコープ外汚染・並列競合を防ぐ）
//     tasks: [                     // 空配列＋final:true なら、全件テストだけを流す（worktree の取り込み後など）
//       {
//         id:    "t1",                 // 一意ID
//         scope: "○○を実装する",       // やること（スコープ）
//         files: ["src/a.ts"],         // 触るファイル（※tasks間で重複させない＝競合回避）
//         model: "sonnet" | "opus",    // 既定sonnet。複雑実装のみopus
//         criticModel: "fable",        // 任意。検証モデルの明示上書き（省略時は fable）。※per-task階層化の予約フィールド
//         testCommand: "uv run pytest tests/test_a.py", // 任意。このタスクに関係するテストのコマンド（省略時は収集役が変更ファイルから選ぶ）
//         gate:  "normal",             // 任意。検証ゲートの強度。値は "normal"(既定=Critic1回) / "strict"(高stakes=多視点独立検証3レンズ・fail-closed集約) のみ。※実装は runGate()。
//                                      //   ★ "none" は持たない: ゲートを飛ばせる=「検証は非オプション（後半に入った物は誰の判断でも検証を免れない）」という後半の核心的保証を壊すため。
//                                      //   ★ 深度でコストを下げない。省く判断は"入口"（SKILL.md 入場基準＝何をWorkflowに入れるか）で行う。strict は検証を"足す"だけ(床=normalは不変)なので不変条件と両立する。乱発しない（既定は normal）。
//                                      //   ★ deps（依存）は未対応。全タスクは同時に走る。依存があるなら起動を分ける（指定するとエラーで返す）。
//       }
//     ]
//   }
// 【設計メモ・コスト】将来 微小タスクの大量流入で fable コストが線形に積む場合、解は gate:none（検証省略）ではなく
//   「小粒 diff のバッチ審査（1回の fable 呼びで独立した小 diff を複数まとめて審査）」。これは非オプション性と両立する。
//   コスト削減は"検証を省く"でなく "①入口で絞る(SKILL.md入場基準) ②収集役(sonnet)でログ圧縮 ③fable→opusフォールバック ④(将来)バッチ審査" で取る。
// =============================================================================

export const meta = {
  name: 'worker-critic',
  description: 'Worker→機械収集→Critic判定の決定論パイプライン（後半）',
  phases: [
    { title: 'Worker', detail: 'Workerが各タスクをスコープ内で並列実装' },
    { title: 'Collect', detail: '収集役がテスト/tscを実行し証拠を機械的に圧縮（判断ゼロ）', model: 'sonnet' },
    { title: 'Critic', detail: 'Criticが各成果物を敵対的に検証（合格まで通さない関門）', model: 'fable→opus' },
    { title: 'Regression', detail: '依頼全体の最後（final:true）だけ、全件テストを1回実行', model: 'sonnet' },
  ],
}

// 【モデル方針】Criticゲートは最も判断が重い関門のため、Claude Fable（エイリアス fable＝常に最新版）を優先する。
// fable はサブスクで恒久提供（2026-09 時点）。ただし混雑・障害等で一時的に利用不可になり得る。**利用不可でも自動でフォールバックする**（下記 criticAgent）ので、手動で戻す必要はない
// ＝「fable停止時に CRITIC_MODEL を戻し忘れて全item落ち」の footgun は解消済み。
//   - fable が判定を返さなかった item は、その場で opus に切替えて再判定する。
//   - 一度 fable が落ちたら以後の item は opus 直行にラッチする（停止中の無駄な fable 再試行を避ける）。
// per-task の criticModel 明示上書きは尊重する（fable以外を指定した場合はフォールバック対象外）。
const CRITIC_MODEL = 'fable' // 優先モデル
const CRITIC_FALLBACK = 'opus' // fable利用不可時のフォールバック先
let fableUnavailable = false // 一度fableが判定を返さなかったら以後はopus直行にラッチ

// Criticゲート1item分の呼び出し。fable優先・失敗時はopusへ自動フォールバック。
async function criticAgent(promptStr, task, label) {
  const base = { label, phase: 'Critic', schema: VERDICT }
  const preferred = task.criticModel || CRITIC_MODEL
  // 明示上書きが fable 以外なら、その指定を素直に使う（フォールバックは fable のときだけ働く）。
  if (preferred !== 'fable') return agent(promptStr, { ...base, model: preferred })
  // 既に fable が落ちていると分かっていれば opus に直行。
  if (fableUnavailable) return agent(promptStr, { ...base, model: CRITIC_FALLBACK })
  const v = await agent(promptStr, { ...base, model: 'fable' })
  if (v) return v
  // fable が判定を返さなかった（利用不可/終端エラー等）→ 以後 opus 直行にラッチし、この item も opus で再判定。
  fableUnavailable = true
  log('⚠ Criticゲート: fable が判定を返さず。opus にフォールバックして続行（以後の item も opus）。')
  return agent(promptStr, { ...base, model: CRITIC_FALLBACK })
}

// strict ゲート用の多視点レンズ（perspective-diverse verify）。各レンズは自分の観点だけで独立に不合格を出せる。
// 単なる同一Critic×Nでなく視点を分けるのは、冗長より「違う失敗モードを別々に見張る」ため。
const STRICT_LENSES = [
  { key: 'A-仕様適合', focus: '【仕様適合・正しさ】仕様の受け入れ例・境界・丸め・順序・日付/TZ・エラー経路をコードが厳密に満たすか。機能的正しさだけに集中する。' },
  { key: 'B-安全性', focus: '【安全性・障害耐性】秘密情報のハードコード/注入、破壊的操作の安全性、未処理エラー・例外経路、リソースリーク、未定義動作、並行/競合。「正しく動くか」より「壊れ方・危険」に集中する。' },
  { key: 'C-独立再導出', focus: '【独立再導出（脱相関）】Workerの申告も他レビュアの結論も信用せず、タスクと仕様から**あなた自身が要求リストを独立に再導出**し、そのリストにコードを照合する。共有された誤読を捕まえるのが役目。' },
]

// 検証ゲート1item分。gate!=="strict" は従来どおり Critic 1回。gate==="strict" は多視点3レンズを並列に回し、
// 保守的に集約する（fail-closed: 全レンズが判定を返し全員okのときだけ合格。1レンズでも根拠ある不合格／判定未完なら不合格）。
// strict は検証を"足す"だけで「検証は非オプション」の不変条件を壊さない（床=normalは動かさず上に積む）。高stakesタスク用。
async function runGate(criticPrompt, task, label) {
  if (task.gate !== 'strict') return criticAgent(criticPrompt, task, label)
  const verdicts = await parallel(
    STRICT_LENSES.map((lens) => () =>
      criticAgent(
        `${criticPrompt}\n\n【strictゲート・多視点検証】あなたの担当レンズ=${lens.focus}\nこの1レンズの観点だけで独立に判定する。自分のレンズで根拠ある欠陥（file:line/実測挙動）を見つけたら遠慮なく ok=false。根拠のない直感では落とさない。`,
        task,
        `${label}:${lens.key}`,
      ),
    ),
  )
  const confRank = { 高: 3, 中: 2, 低: 1 }
  const rankConf = { 3: '高', 2: '中', 1: '低' }
  const got = verdicts.map((v, i) => ({ lens: STRICT_LENSES[i].key, v }))
  const missing = got.filter((g) => !g.v)
  const present = got.filter((g) => g.v)
  const failing = present.filter((g) => g.v.ok === false)
  const ok = missing.length === 0 && failing.length === 0 // 全レンズが判定を返し全員okのときだけ合格
  const needsRedesign = present.some((g) => g.v.needsRedesign)
  const repoSpecific = present.some((g) => g.v.repoSpecific) // GOTCHA-001: いずれかのレンズが固有理由なら立てる
  const fixableInScope = failing.length > 0 && failing.every((g) => g.v.fixableInScope !== false)
  const minRank = present.length ? Math.min(...present.map((g) => confRank[g.v.confidence] || 2)) : 1
  const confidence = ok ? rankConf[minRank] : rankConf[Math.min(minRank, 2)] // 不合格/未完で「高」は名乗らせない
  const issues = [
    ...missing.map((g) => `[${g.lens}] 検証未完（判定を返さず＝fail-closedで不合格側に算入）`),
    ...present.flatMap((g) => (g.v.issues || []).map((s) => `[${g.lens}] ${s}`)),
  ]
  const summary =
    `strict多視点検証: ${present.length - failing.length}/${STRICT_LENSES.length} レンズ合格` +
    (missing.length ? `・${missing.length}レンズ未完` : '') +
    (failing.length ? `・不合格レンズ: ${failing.map((g) => g.lens).join(',')}` : '') +
    '（fail-closed: 全レンズ合格時のみpass）'
  return { ok, needsRedesign, repoSpecific, fixableInScope, confidence, summary, issues }
}

// 収集役は判断ゼロのシェル作業なので最も安いモデル・低effortで固定する（判定はしない）。
const COLLECTOR_MODEL = 'sonnet'

// 粒度ガードレール（②）— 2段構え。「行数」はレビューのしやすさ(コスト)の proxy であって、
// コード品質のシグナルではない。凝集した単位を数字合わせで割るとむしろ設計が歪むため、
// ハードブロックは「1回のfableパスで物理的に読み切れない容量」だけに限定し、それ以外は助言に留める。
//   - SOFT_REVIEW_LINES: 助言のしきい値。超えても差し戻さない。レビューは通常どおり回し、
//     「大きめ。自然な継ぎ目があれば次回分割を検討」というnoteを添えるだけ（分割は seam で判断、数字では判断しない）。
//     コードレビュー研究の適正レンジ(200〜400行)に合わせた値。
//   - HARD_MAX_LINES: 安全弁。ここを超えたら fable を呼ぶ前に差し戻す。設計判断ではなく容量の話
//     （1パスでは読み切れない/枠を飛ばす）。Checkstyle FileLength(2000)級を目安に高めに置く。
// 【測定範囲・v0.3.1】totalNewLines は「そのタスクの担当ファイル(task.files)ぶん」だけを測る
//   （作業ツリー全体の未コミットdiffで測ると既存の塊を毎タスク巻き込み、分割しても縮まず空転＝v0.3.0で実発生）。
//   運用面でも完了スライスはコミットして作業ツリーを綺麗に保つと増分が素直に測れる。
const SOFT_REVIEW_LINES = 400
const HARD_MAX_LINES = 1800

// 失敗ログ抜粋の上限（収集役の圧縮が暴走してもコード側で防御的に切る）。
const MAX_FAILURE_EXCERPT = 2000 // 1コマンドあたりの文字数
const MAX_EVIDENCE_CHARS = 8000 // 全テスト証拠の合計文字数の目安

// ---- 入力（args が JSON文字列で届くケースにも対応）----
// 注: 公式docは「argsは構造化データで渡る＝parse不要」とするが、実機(2026-06)では
//     文字列で届くケースを確認済み（diagnostic log: args type=string）。両対応で安全側に倒す。
let worklist = args
if (typeof worklist === 'string') {
  try {
    worklist = JSON.parse(worklist)
  } catch {
    worklist = null
  }
}
worklist = worklist ?? {}
worklist.tasks = worklist.tasks ?? []
log(`入力: args type=${typeof args} / tasks=${worklist.tasks.length} / worktree=${!!worklist.worktree}`)

if (!Array.isArray(worklist.tasks)) {
  log('worklist.tasks が配列ではありません。')
  return { passed: [], flagged: [], failed: [], dropped: [], error: 'invalid-worklist' }
}
if (worklist.tasks.length === 0 && !worklist.final) {
  log('worklist が空です。前半(Teams)で分解してから args に渡してください。')
  return { passed: [], flagged: [], failed: [], dropped: [], error: 'empty-worklist' }
}

// files はファイルかディレクトリのパス。末尾の /** と /* 以外のグロブは、持ち主の判定ができないので起動前に止める。
const globbed = worklist.tasks.flatMap((t) => t.files || []).filter((f) => /\*/.test(String(f).replace(/(^|\/)\*\*?(\/\*)?$/, '')))
if (globbed.length) {
  log(`files にグロブは使えません: ${globbed.join(', ')}`)
  return { passed: [], flagged: [], failed: [], dropped: [], error: 'glob-in-files', hint: 'files には、リポジトリのルートからの相対パスで、ファイルかディレクトリを書く。' }
}

const absolute = worklist.tasks.flatMap((t) => t.files || []).filter((f) => String(f).startsWith('/'))
if (absolute.length) {
  log(`files に絶対パスは使えません: ${absolute.join(', ')}`)
  return { passed: [], flagged: [], failed: [], dropped: [], error: 'absolute-path-in-files', hint: 'files には、リポジトリのルートからの相対パスで、ファイルかディレクトリを書く。' }
}

// 依存は未対応。黙って同時に走らせると順序が壊れるので、エージェントを1体も起動する前に止める。
const withDeps = worklist.tasks.filter((t) => t.deps?.length).map((t) => t.id)
if (withDeps.length) {
  log(`deps は未対応: ${withDeps.join(', ')}。依存先を先の起動に分けてください。`)
  return {
    passed: [],
    flagged: [],
    failed: [],
    dropped: [],
    error: 'deps-unsupported',
    hint: `deps を指定したタスク: ${withDeps.join(', ')}。全タスクは同時に走るため順序を守れない。依存先だけの worklist を先に起動し、合格してから残りを起動する。`,
  }
}

// ---- Worker隔離オプション（git管理下で worktree:true のときだけ発火）----
// worktree隔離はgitリポジトリでのみ機能する。非git環境では付けない（呼び出し側が判断して worktree を渡す）。
// 【前提1：セッション開始時点でgit repoであること】ハーネスのworktree機構はgit判定をセッション開始時に固定する。
//   非gitディレクトリで起動したセッションは、途中で `git init` しても隔離worktreeを作れない
//   （`Cannot create agent worktree: not in a git repository`）。→ git管理下のプロジェクトでセッションを開始すること。
// 【前提2：最低1コミット（unborn HEAD不可）】worktreeはコミットから分岐するため、コミット0件だと
//   `Failed to resolve base branch "HEAD"` で失敗する。未コミットなら起動前に `git commit --allow-empty -m init`。
//   このスクリプトはサンドボックスでgitを実行できないため、両前提の確認は呼び出し側(Orchestrator/Planner)の責務（skill/planner参照）。
// 【基点：ローカルHEAD】Claude Code の worktree はデフォルトで origin/HEAD(リモート既定ブランチ)から分岐するため、
//   ローカルで進めた未pushコミットが隔離worktreeに反映されない。本プラグインは SessionStart フック
//   (hooks/set-worktree-baseref.sh)が settings.local.json に worktree.baseRef="head" を注入し、
//   「現在のローカルHEAD基点」に切り替える。→ 直前のコミットまでの状態でWorkerが作業できる。
//   ※未コミットの作業ツリー変更はgit worktreeの仕様上コピーされない。取り込みたい変更は起動前にコミットする。
// 【後片付け】変更のある隔離worktreeは自動削除されない。掃除は人の許可を取ってから `git worktree remove <path>`（戻り値 noteで案内）。
// 【落とし穴・実機確認済み】隔離worktreeは「git status上で変更があるとき」だけ保持される。成果物が .gitignore 対象
//   （例: tmp/）だと git は「変更なし」と見なして worktree ごと自動削除し、収集役/Criticが参照できず全て消える。
//   worktree:true で回すタスクの成果物は git 管理対象のパスに置くこと（gitignore配下に出すなら worktree:false）。
//
// 【重要・worktree時の証拠参照先】Worker は自分専用の隔離worktree内で変更する。後続の収集役・Critic は
//   隔離を付けず（＝別worktreeを新規作成しないよう isoOpt を渡さない）、Worker が申告した worktreeRoot を
//   作業ディレクトリとして `git -C <worktreeRoot> ...` で証拠を取り、その配下の絶対パスをReadする。
//   （旧実装は Critic に worktreeRoot を渡しておらず、本体ツリーの未変更ファイルを読んでいた＝v0.2.0のバグ）。
const isoOpt = worklist.worktree ? { isolation: 'worktree' } : {}
if (worklist.worktree) {
  log('worktree隔離ON: 前提=①セッション開始時点でgit repo（途中のgit initは無効）②最低1コミット（unborn HEAD不可）。収集役/Criticは worktreeRoot 配下で証拠取得。完了後は変更済みworktreeの手動削除が要る場合あり。')
}

// ---- 構造化スキーマ ----
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string' },
    changedFiles: { type: 'array', items: { type: 'string' } },
    worktreeRoot: { type: 'string', description: 'worktree隔離時に実際に作業した作業ツリーの絶対パス（`git rev-parse --show-toplevel`）。非隔離なら空文字でよい' },
    summary: { type: 'string', description: '実装内容の要約' },
    outOfScope: { type: 'array', items: { type: 'string' }, description: 'スコープ外で気づいた課題' },
  },
  required: ['taskId', 'summary', 'changedFiles'],
}

// 収集役の証拠。判断（合否）は一切含めない。テスト/tsc の生出力を exit code＋失敗抜粋に圧縮する。
const EVIDENCE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string' },
    actualChangedFiles: { type: 'array', items: { type: 'string' }, description: 'git status 由来の実際に変更/追加されたファイル' },
    totalNewLines: { type: 'integer', description: 'このタスクの担当ファイル(task.files)に限定した追加/新規行の合計（新規ファイルは全行）。作業ツリー全体ではなくタスクのレビュー単位を測る。粒度背圧に使う' },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer', description: '生値。0=成功。圧縮で歪めないこと' },
          failureExcerpt: { type: 'string', description: '失敗時のみ。関連する失敗箇所の抜粋（成功時は空）' },
        },
        required: ['command', 'exitCode'],
      },
      description: '実行したテスト/型検査/ビルドの結果。生出力は流さず圧縮する',
    },
  },
  required: ['taskId', 'actualChangedFiles', 'totalNewLines', 'tests'],
}

// 全件テスト（最後に1回だけ）の証拠。tests の形は EVIDENCE と同じ。
const REGRESSION = {
  type: 'object',
  additionalProperties: false,
  properties: { tests: EVIDENCE.properties.tests },
  required: ['tests'],
}

const VERDICT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: '合格ならtrue' },
    needsRedesign: { type: 'boolean', description: '設計レベルで作り直しが要るならtrue（前半へ差し戻し）' },
    confidence: { type: 'string', enum: ['高', '中', '低'] },
    summary: { type: 'string' },
    issues: { type: 'array', items: { type: 'string' }, description: '問題点と改善案' },
    fixableInScope: { type: 'boolean', description: '不合格のとき必須。担当ファイルの変更だけで全部直せるならtrue。担当外の変更・ファイルの削除・環境の用意が要るならfalse（自動の直しに回さない）' },
    repoSpecific: { type: 'boolean', description: '却下理由がこのリポジトリ固有（汎用バグでなく「このプロジェクトでは X が Y を壊す」型）ならtrue。GOTCHA-001の学習ループ用——Orchestratorが .claude/team-gotchas.md に追記する手がかり。汎用的な失敗ならfalse。' },
  },
  required: ['ok', 'needsRedesign', 'confidence', 'summary'],
}

// worktreeRoot 配下で作業させる共通指示（非隔離なら現在のリポジトリで作業）。
const rootHint = (root) =>
  root
    ? `作業ディレクトリ: ${root}（隔離worktree）。git は \`git -C ${root} ...\` で実行し、ファイルReadもこの配下の絶対パスで行うこと。`
    : '作業ディレクトリ: 現在のリポジトリ（隔離なし）。'

// 無人実行の共通指示（AUTO-001）。確認待ちになる操作を1つ混ぜるだけで、人が戻るまで全体が止まる
// （実測: `rm` を含むコマンドが3時間43分停止）。削除を別の手段で行わせない点も重要＝確認の回避ではなく、削除自体をしない。
const UNATTENDED =
  '【無人実行】人は見ていない前提で、質問や確認待ちをせず最後まで進める。ファイルは削除しない（`rm` も、`find -delete` 等の別手段も使わない）。一時ファイルはリポジトリ内に作らず、セッションの scratchpad（無ければ `mktemp -d`）に置いて残してよい。リポジトリ内のファイル削除がタスクに必要なら、実行せず対象と理由を報告する。操作が拒否されたら別の手段で回避せず、残りを進めて報告する。'

// 長いテストの流し方。前景の上限（10分）で打ち切られて最初からやり直す無駄を防ぐ。
const LONG_TEST =
  'テストの流し方: プロジェクトに並列実行の設定があれば使う（依存の追加はしない）。10分を超えそうならバックグラウンドで1回だけ起動し、終わるまで待って結果を読む。実行中に同じテストを重ねて起動しない。exit code はパイプ（`| tail` 等）で失わないように取る。'

// ---- 変更ファイルの仕分け（JSで決定的に行う）----
// git status は作業ツリー全体を返すので、起動前からの変更や並列の他タスクの変更が混ざる（実測: 1タスクの起動でも
// 17〜19件が「スコープ違反」と誤警告された）。収集役には一覧だけを出させ、仕分けはここで行う。
const cleanPath = (s) =>
  String(s)
    .replace(/^[ MADRCUT?!]{1,2} +/, '') // porcelain の状態（先頭の空白が落ちた形も許す）
    .replace(/^.* -> /, '') // 改名は新しい側
    .replace(/^"|"$/g, '')
    .replace(/(^|\/)\*\*?(\/\*)?$/, '') // 末尾の /** や /* はディレクトリ指定とみなす
    .replace(/^\.\//, '')
    .replace(/(.)\/+$/, '$1') || '.'
const under = (entry, path) => entry === '.' || path === entry || path.startsWith(`${entry}/`)
// 表記ゆれの吸収: `repo名/src/a.ts` や絶対パスと、git が返すルート相対の `src/a.ts` を同じとみなす。
// 同名ファイルの取り違えを避けるため、ちょうど一致する持ち主が居ないときの最後の手段としてだけ使い、2階層以上の一致を求める。
const looselyUnder = (entry, path) => {
  if (entry.includes('/') && path.endsWith(`/${entry}`)) return true
  const seg = entry.split('/')
  return seg.some((_, i) => i > 0 && i < seg.length - 1 && under(seg.slice(i).join('/'), path))
}
if (!worklist.preDirty) log('preDirty の指定なし。起動前からの変更があると、持ち主不明の変更として表示される。')
// 空の要素は捨てる（git の出力を改行で分けると末尾に入りやすく、「全体」を指す `.` と取り違えるため）。
const cleanList = (xs) => [...new Set((xs || []).filter((x) => String(x).trim()).map(cleanPath))]
const preDirty = cleanList(worklist.preDirty)
const filesOf = (t) => cleanList(t.files)
// files が無いタスクが1つでもあれば、持ち主の居ない変更が誰のものか決められない。
const allHaveFiles = worklist.tasks.every((t) => filesOf(t).length)

// 変更ファイルの持ち主。ちょうど一致するタスク → 起動前からの変更 → 表記ゆれで一致するタスク、の順に見る。
function ownersOf(path) {
  const exact = worklist.tasks.filter((t) => filesOf(t).some((f) => under(f, path)))
  if (exact.length) return exact
  if (preDirty.some((d) => under(d, path))) return 'preDirty'
  return worklist.tasks.filter((t) => filesOf(t).some((f) => looselyUnder(f, path)))
}

function classifyChanges(task, impl, evidence) {
  const actual = cleanList(evidence?.actualChangedFiles)
  const claimed = cleanList(impl?.changedFiles)
  const own = []
  const orphans = []
  for (const p of actual) {
    const owners = ownersOf(p)
    if (owners === 'preDirty') continue
    if (owners.includes(task)) own.push(p)
    else if (!owners.length) orphans.push(p)
  }
  const same = (a, b) => a === b || looselyUnder(a, b) || looselyUnder(b, a)
  // 並列時の違反は、このタスクの Worker が変更を申告したものだけ（誰も申告していない変更を全タスクに付けない）。
  // タスクが1つで起動前の状態も分かっているなら、残りはこの Worker の変更なので、申告が無くても違反にする。
  const alone = worklist.tasks.length === 1 && !!worklist.preDirty
  // `repo名/README.md` と `README.md` のように、担当ファイルの表記ゆれかもしれないものは違反と決めつけない。
  const maybeMine = (p) => filesOf(task).some((f) => f.endsWith(`/${p}`))
  const violations = allHaveFiles ? orphans.filter((p) => !maybeMine(p) && (alone || claimed.some((c) => same(c, p)))) : []
  const unowned = allHaveFiles ? orphans.filter((p) => !violations.includes(p)) : []
  if (!filesOf(task).length) own.push(...orphans)
  // 申告にしか無いファイル（git に見えない）も Critic に見せる＝虚偽申告か git 外成果物のどちらか。
  const seen = [...own, ...violations]
  return {
    violations,
    unowned,
    targets: [...seen, ...claimed.filter((c) => !seen.some((p) => same(c, p)))],
    mixed: filesOf(task).filter((f) => preDirty.some((d) => under(f, d) || under(d, f))),
  }
}

// ---- 1タスク分の「Worker→収集→Critic」----
// prior: 直しの回だけ渡る { impl, issues }。round は 1 始まり（1=初回）。
const tag = (name, task, round) => `${name}:${task.id}${round > 1 ? `#${round}` : ''}`

// ステージ1: Worker（実装）
const runWorker = (task, prior, round) =>
  agent(
    [
      'あなたは Worker。指示されたスコープ内で最高品質の実装を行い、変更点を返せ。',
      `タスクID: ${task.id}`,
      `スコープ: ${task.scope}`,
      `対象ファイル: ${(task.files || []).join(', ') || '(指定なし)'}`,
      ...(prior
        ? [
            '【直しの回】前回の実装は作業ツリーに残っている。作り直さず、`git diff` で今の状態を見てから、次の不合格の指摘を直す。',
            ...prior.issues.map((s, i) => `指摘${i + 1}: ${s}`),
            '指摘は例示と見なす。同じ型の箇所を自分で grep して担当ファイル内は全部直し、検索語と件数を summary に書く。担当外にあれば触らず outOfScope に書く。指摘が誤りだと思う、または直せない場合は、その指摘だけ変えずに根拠を summary に書く。「担当外:」と付いた指摘は直さない。自分が担当外の既存ファイルを書き換えていた場合だけは、その変更を編集で元に戻す。',
          ]
        : []),
      '制約: スコープ外のファイルは作らない・触らない。設計判断が割れる箇所は勝手に決めず outOfScope に記す。',
      '着手前（GOTCHA-001・任意）: リポジトリに `.claude/team-gotchas.md` があれば Read し、**担当ファイルの scope に一致する項目だけ**目を通す（このコードベース固有の落とし穴カタログ）。無ければ何もしない・カタログ全体を前提にしない。',
      '自己検証（完了前に必ず／`worker-self-verification` skill の要領）: (i) 依頼者の受け入れ例は逐語でテスト化したか、(ii) 「必ず/最小/N未満では起きない」等、実際に走査していない範囲を断言していないか（断言するなら確かめた範囲に閉じる）。green は Class A（仕様の例）で立っているか Class B（自作テスト）だけかを一度問うこと。',
      UNATTENDED,
      'テストは担当の変更に関係するものだけを流す。全件テストは依頼全体の最後に1回だけ別途流すので、ここでは流さない。落ちたら直し、そのテストだけを流し直す。',
      LONG_TEST,
      worklist.worktree
        ? '完了後 `git rev-parse --show-toplevel` を実行し、その絶対パスを worktreeRoot に必ず入れること（後続の検証がこのツリーを読む）。'
        : 'worktreeRoot は空文字でよい。',
    ].join('\n'),
    { label: tag('Worker', task, round), phase: 'Worker', model: task.model || 'sonnet', schema: OUTPUT, ...isoOpt },
  )

// ステージ2: 機械収集（判断ゼロ・sonnet固定）。テスト/tsc を実行し圧縮して証拠化する。
const runCollect = (impl, task, round) => {
  const root = impl.worktreeRoot || ''
  return agent(
    [
      'あなたは収集役。合否判定は一切しない。指示されたコマンドを実行し、結果を機械的に圧縮して返すだけ。',
      rootHint(root),
      UNATTENDED,
      `タスクID: ${task.id}`,
      `Workerが変更したと申告したファイル: ${(impl.changedFiles || []).join(', ') || '(なし)'}`,
      `スコープとして許可されたファイル: ${(task.files || []).join(', ') || '(指定なし)'}`,
      '',
      'やること（判断せず機械的に）:',
      '1. `git -c core.quotepath=false status --porcelain -uall` で実際に変更/追加されたファイルを列挙し actualChangedFiles に入れる（どのタスクの変更かは判断しない。全部入れる）。',
      '   ※ status がクリーンなのに Worker が変更を報告している場合は、Worker がコミットしてしまった可能性。`git log --oneline -5` を見て base からのコミットがあれば、その差分（`git diff <base>..HEAD --numstat` 等）で actualChangedFiles / totalNewLines を拾うこと。',
      '2. totalNewLines には「このタスクの担当ファイル（上記の"許可されたファイル"）」の追加/新規行だけを数える。**作業ツリー全体の未コミットdiffで測ってはいけない**——他タスク由来や既存の未コミットの塊を巻き込むと、分割しても数値が縮まず粒度ゲートが空転する。task.files のパスに限定して数える（例: `git diff --numstat -- <許可されたファイルのパス...>` の追加行合計＋未追跡の新規ファイルは `wc -l` で全行を数える）。※ index を汚さないため `git add -N` は使わない（未追跡ファイルは wc -l で足りる）。task.files が未指定のときだけ actualChangedFiles を対象にする。',
      task.testCommand
        ? `3. プロジェクトの型検査（あれば）と、このタスクのテスト \`${task.testCommand}\` を実行する。`
        : '3. プロジェクトの型検査（あれば）と、**変更に関係するテストだけ**を実行する。関係するテスト＝変更されたテストファイル＋変更されたモジュールを参照しているテスト＋変更された関数の呼び出し元のテスト（grep で探す）。1つも見つからないときだけ全件を流す。テストが無ければ実行不要。',
      `   ${LONG_TEST}`,
      '4. 各コマンドについて command と exitCode（生値。0=成功）を記録する。失敗（exit≠0）のときだけ failureExcerpt に「関連する失敗箇所」を抜粋する。',
      '',
      `圧縮ルール: 生出力を丸ごと入れるな。failureExcerpt は1コマンド ${MAX_FAILURE_EXCERPT} 文字以内、失敗の核心（エラー行・失敗アサーション）に絞る。成功したコマンドの出力は入れない（exitCode=0だけで十分）。`,
      'exitCode は絶対に生値を通すこと（要約で歪めない）。',
    ].join('\n'),
    { label: tag('Collect', task, round), phase: 'Collect', model: COLLECTOR_MODEL, effort: 'low', schema: EVIDENCE },
  )
}

// ステージ3: Critic ゲート
const runReview = (impl, evidence, task, prior, round) => {
  const lines = typeof evidence?.totalNewLines === 'number' ? evidence.totalNewLines : null

  // 粒度背圧（②）— ハード安全弁のみブロック。HARD_MAX_LINES超は「1パスで読み切れない容量」なので
  // fable を呼ぶ前に差し戻す（設計判断ではなく容量の話。トークンも節約）。行数を数字合わせで割るのでなく
  // 自然な継ぎ目で分割するよう促す。
  if (lines !== null && lines > HARD_MAX_LINES) {
    const verdict = {
      ok: false,
      needsRedesign: true,
      confidence: '高',
      summary: `検証対象が ${lines} 行で安全弁 ${HARD_MAX_LINES} 行を超過。1回のfableパスでは読み切れない容量のため、自然な継ぎ目でタスクを分割して再計画すること。`,
      issues: [`totalNewLines=${lines} > HARD_MAX_LINES=${HARD_MAX_LINES}（容量オーバー）。凝集した単位を数字合わせで割らず、自然な継ぎ目で分割する。`],
    }
    return { task, impl, evidence, verdict }
  }

  // 助言のしきい値（SOFT_REVIEW_LINES）超は差し戻さない。レビューは通常どおり回し、noteを添えるだけ。
  // 合否はあくまでコードの中身で判断させる（サイズを理由に落とさない）。
  const overSoft = lines !== null && lines > SOFT_REVIEW_LINES
  // Criticプロンプト向け（指示文）: サイズを理由に落とさせない。
  const sizeNoteForCritic = overSoft
    ? `参考: レビュー単位が大きめ（${lines}行 > 目安 ${SOFT_REVIEW_LINES}行）。ただし合否はコードの中身で判断すること——サイズだけを理由に不合格やneedsRedesignにしない。自然な継ぎ目があるなら issues で「次スライスで分割を検討」と助言してよい（凝集した単位を数字合わせで割らない）。`
    : ''
  // Orchestrator向け（戻り値に載る短い事実文。指示文は混ぜない）。
  const sizeNote = overSoft
    ? `レビュー単位が大きめ（${lines}行 > 目安 ${SOFT_REVIEW_LINES}行）。自然な継ぎ目があれば次スライスで分割を検討。`
    : ''

  // 証拠のテスト結果を Critic 向けに整形（生出力は既に収集役が圧縮済み。ここでも合計上限で防御的に切る）。
  let evidenceText = (evidence?.tests || [])
    .map((t) => `- \`${t.command}\` → exit ${t.exitCode}${t.exitCode !== 0 && t.failureExcerpt ? `\n  失敗抜粋:\n${t.failureExcerpt}` : ''}`)
    .join('\n')
  if (evidenceText.length > MAX_EVIDENCE_CHARS) evidenceText = evidenceText.slice(0, MAX_EVIDENCE_CHARS) + '\n…(証拠が長いため切り捨て)'
  const { violations, unowned, targets: readTargets, mixed } = classifyChanges(task, impl, evidence)
  const scopeNote = [
    violations.length
      ? `⚠ スコープ違反の疑い（担当外なのに、このタスクの Worker が変更したと見られるファイル）: ${violations.join(', ')}`
      : '',
    mixed.length ? `参考: 次のファイルには起動前からの変更が含まれる。このタスクの変更と区別して見ること: ${mixed.join(', ')}` : '',
    unowned.length ? `参考: 誰の変更か分からないファイル（どのタスクの担当でもなく、誰も申告していない。合否に入れない）: ${unowned.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  // 収集役が落ちた（evidence=null）ケースと、収集役は動いたがテストが無いケースを区別する。
  // 前者を「テスト実行なし」と誤認すると、未検証のまま合格を出しかねない。
  const evidenceBlock = !evidence
    ? '⚠ 収集役の証拠が取得できなかった（収集役が失敗した可能性）。テスト/型検査の結果は不明。的を絞った確認を自分で最小限実行し、確証が持てなければ confidence を下げること。'
    : evidenceText || '(テスト/型検査の実行なし＝該当コマンドが見つからなかった)'

  // Critic の Read 対象は「収集役が git status で機械的に取った実変更リスト(actualChangedFiles)」と
  // 「Worker 申告(changedFiles)」の**和集合**とする。前者は申告漏れを拾い、後者にしか無いファイルは
  // 「Workerが作ったと言うのに git に見えない」＝虚偽申告か git 外成果物のどちらかで、いずれも Critic が
  // 見るべき情報。C-002 の趣旨は「申告を無視する」でなく「申告を裏取りする」なので union が原則に忠実。
  // 起動前からの変更と、並列の他タスクの変更は classifyChanges で除いてある。
  const readSourceNote = '（git status 由来の実変更リストと Worker 申告の和集合。申告にのみあるファイルは git に見えない＝虚偽申告か git 外成果物の可能性があるので特に注意して確認すること）'

  const criticPrompt = [
      'あなたは Critic。実装が仕様を満たすか合否判定せよ。判定は厳しめをデフォルトとし、指摘には改善案を添える。',
      rootHint(impl.worktreeRoot || ''),
      '【最重要】Workerの自己申告（要約）を鵜呑みにするな。下記の検証対象ファイルを必ず Read し、コードを根拠に裏取りして判定すること。',
      '【テストは再実行しない】テスト/型検査は収集役が実行済み（下記の証拠を使う）。フルスイートの再実行はするな。文脈上どうしても要る場合のみ、的を絞ったコマンドを `| tail -40` 等のフィルタ付きで最小限実行してよい。',
      'テストの証拠は、このタスクに関係する範囲のもの。全件テストは依頼全体の最後に別途1回流すので、全件を流していないことを不合格の理由にしない。ただし関係するテストが明らかに漏れていれば issues で指摘する。',
      UNATTENDED,
      '【合否の範囲】合否は、このタスクの変更だけで決める。担当外のファイルや起動前からあった変更に元からある欠陥は、合否に入れず、issues に「担当外:」と付けて書く。不合格の理由にした指摘には「担当外:」を付けない。このタスクの変更が原因で担当外が壊れた場合と、担当外の既存ファイルを書き換えた場合は、不合格の理由にする。担当外に新しいファイルを作っただけなら「担当外:」として書く。',
      '観点: 機能性 / 既存パターンとの一貫性 / 秘密情報ハードコード等の安全性 / テスト / 型安全性(any禁止) / 過剰設計でないか。',
      '',
      `タスク: ${task.scope}`,
      `検証対象ファイル${readSourceNote}（必ず Read して中身を確認）: ${readTargets.join(', ') || '(なし＝実装失敗の可能性)'}`,
      `Workerの自己申告（参考。鵜呑みにしない）: ${impl?.summary ?? '(取得不可)'}`,
      scopeNote,
      sizeNoteForCritic,
      '',
      '収集役が集めた証拠（テスト/型検査。exitCodeは生値）:',
      evidenceBlock,
      ...(prior
        ? [
            '',
            '【再判定】前回の不合格を直した版。前回の指摘が直ったかだけでなく、**初回と同じ全面レビュー**をすること（直しで新しく壊れた所、前回見落とした所も見る）。Worker が指摘を誤りとして残した場合は、根拠をコードで確かめて判断する。前回の指摘:',
            ...prior.issues.map((s, i) => `${i + 1}. ${s}`),
          ]
        : []),
      '',
      '仕様違反・未処理エッジケース・申告との食い違い・このタスクの変更が原因のテスト失敗(exit≠0)があれば ok=false（起動前から落ちているもの、並列の他タスクの書きかけが原因のものは「担当外:」として書く）。不合格のときは fixableInScope（担当ファイルの変更だけで直せるか。自分が書き換えた担当外の既存ファイルを元に戻すことは true に含める）を必ず入れる。設計を作り直すべきなら needsRedesign=true（前半の再計画へ）。issues に具体的根拠（行・実測挙動）を書く。',
      '欠陥を見つけたら、同じ型の箇所を grep で探し、使った検索語と見つかった箇所も issues に書く（「少なくともこれら」と書き、網羅は断言しない）。1か所ずつ見つけて何度も往復するのを防ぐため。同じ型が担当外のファイルにある場合は「担当外:」と付け、合否に入れない。',
      '却下理由が**このリポジトリ固有**（汎用バグでなく「このコードベースでは X が Y を壊す」型＝この設定/歴史的経緯/隠れ依存ゆえ）なら repoSpecific=true（GOTCHA-001学習ループ用）。どのリポジトリでも成り立つ汎用的失敗なら false。',
    ]
      .filter(Boolean)
      .join('\n')
  return runGate(criticPrompt, task, tag('Critic', task, round)).then((verdict) => ({ task, impl, evidence, verdict, sizeNote }))
}

async function runOnce(task, prior, round) {
  const impl = await runWorker(task, prior, round)
  if (!impl) return null // Worker が結果を返さなかった
  // 直しの回の申告は直した分だけになりがちなので、前回までの申告も引き継ぐ。
  if (prior) impl.changedFiles = [...new Set([...(prior.impl.changedFiles || []), ...(impl.changedFiles || [])])]
  const evidence = await runCollect(impl, task, round)
  return runReview(impl, evidence, task, prior, round)
}

// ---- 不合格の直しループ ----
// 直しは最大2回（実測: 追えた9系列すべてが2回以内に合格、うち4系列は2回必要だった）。
// ループを抜けて Orchestrator に戻すのは、合格 / 設計のやり直し / 判定に自信なし / 担当内で直せない / 指摘なし / 上限到達。
// worktree 時は回さない: 隔離 worktree は起動ごとに新しく作られ、前回の変更が無いため。
const MAX_FIX = 2
const canFix = (r) =>
  !worklist.worktree && r.verdict && !r.verdict.ok && !r.verdict.needsRedesign && r.verdict.confidence !== '低' && r.verdict.fixableInScope !== false && r.verdict.issues?.length > 0

async function runTask(task) {
  let current = await runOnce(task, null, 1)
  const attempts = [] // 直しに回した各回の指摘。誤った指摘や、このリポジトリ固有の落とし穴に後から気づけるように残す
  while (current && canFix(current) && attempts.length < MAX_FIX) {
    const { issues, repoSpecific } = current.verdict
    attempts.push({ issues, ...(repoSpecific ? { repoSpecific: true } : {}) })
    log(`${task.id}: 不合格。指摘${issues.length}件を渡して直す（${attempts.length}/${MAX_FIX}）`)
    let next = null
    try {
      next = await runOnce(task, { impl: current.impl, issues }, attempts.length + 1)
    } catch (e) {
      log(`${task.id}: 直しの途中で失敗（${e?.message ?? e}）`)
    }
    // 直しが結果を返さなければ、直前の不合格の結果を残して抜ける（タスクごと消さない）。
    if (!next?.verdict) {
      current = { ...current, fixAborted: true }
      break
    }
    current = next
  }
  return current && { ...current, attempts }
}

// ---- パイプライン: タスクごとに独立して流す（タスク間で待ち合わせない）----
const results = await pipeline(worklist.tasks, runTask)

// ---- 集約（fan-in）----
const valid = results.filter(Boolean) // 途中で落ちたitemは null になるため除外
// 落ちた item を黙って消さない（Worker が結果を返さなかった等）。
const dropped = worklist.tasks.filter((_, i) => !results[i]).map((t) => t.id)
// 排他分類（needsRedesign を最優先で拾い、passed/flagged/failed が重複しないようにする）
const flagged = valid.filter((r) => r.verdict?.needsRedesign) // ← 前半へエスケープ
const passed = valid.filter((r) => r.verdict?.ok && !r.verdict?.needsRedesign)
const failed = valid.filter((r) => !r.verdict?.ok && !r.verdict?.needsRedesign)

log(`合格 ${passed.length} / 要再計画 ${flagged.length} / 不合格 ${failed.length} / 結果なし ${dropped.length}`)

// worktree:true で全itemが落ちた（valid=0）なら、worktree生成失敗の可能性が高い（unborn HEAD等）。
const droppedAll = !!worklist.worktree && valid.length === 0 && worklist.tasks.length > 0
if (droppedAll) {
  log('⚠ 全タスクが落ちた。worktree隔離の生成失敗の可能性大（リポジトリにコミットが無い=unborn HEAD等）。最低1コミットを作ってから再実行を。')
}

// ---- 全件テスト（最後に1回だけ）----
// タスクごとに全件を流すと、同じ長いテストが Worker・収集役ぶん重複する（実測: 22分×複数回）。タスク単位は関係する
// テストだけにし、全体への影響は依頼全体の最後に1回確かめる。
// 直しを何回かに分けて回すと実行ごとに全件が流れてしまうので、final:true の実行で、かつ全タスク合格時だけ流す。
// worktree 時は変更が別々のツリーにあり、取り込む前に流しても意味がないので Orchestrator に任せる。
// status: passed / failed / no-tests / unknown(収集役が落ちた) / skipped(不合格あり) / deferred(最後の実行ではない) / pending-merge(worktree)
async function runRegression() {
  if (passed.length !== worklist.tasks.length) return { status: 'skipped' }
  if (!worklist.final) return { status: 'deferred' }
  if (worklist.worktree && worklist.tasks.length) return { status: 'pending-merge' }
  const r = await agent(
    [
      'あなたは収集役。合否判定は一切しない。指示されたコマンドを実行し、結果を機械的に圧縮して返すだけ。',
      rootHint(''),
      UNATTENDED,
      worklist.fullTestCommand
        ? `プロジェクトの全件テスト \`${worklist.fullTestCommand}\` を1回だけ実行する。`
        : `プロジェクトの全件テストを1回だけ実行する（package.json や pyproject.toml 等から判断）。変更が一部のアプリに閉じているなら、そのアプリの全件でよい。変更ファイル: ${[...new Set(passed.flatMap((p) => [...(p.evidence?.actualChangedFiles || []), ...(p.impl?.changedFiles || [])]))].join(', ') || '（一覧なし。git の作業ツリーと直近のコミットから判断）'}`,
      LONG_TEST,
      `各コマンドの command と exitCode（生値）を記録する。失敗したときだけ failureExcerpt に、失敗したテスト名の一覧と核心を ${MAX_FAILURE_EXCERPT} 文字以内で入れる。テストが無ければ tests は空配列。`,
    ].join('\n'),
    { label: 'Regression', phase: 'Regression', model: COLLECTOR_MODEL, effort: 'low', schema: REGRESSION },
  )
  if (!r) return { status: 'unknown' }
  if (r.tests.length === 0) return { status: 'no-tests' }
  return { status: r.tests.every((t) => t.exitCode === 0) ? 'passed' : 'failed', tests: r.tests }
}
const regression = await runRegression()
log(`全件テスト: ${regression.status}`)

// worktree:true 時、合格itemの成果コードは隔離worktree内にしか無い。Orchestratorが「どのツリーから
// 変更を取り込む／掃除する」かを判断できるよう、item に worktreeRoot を含める（非worktree時は付けない）。
const wt = (r) => (worklist.worktree ? { worktreeRoot: r.impl?.worktreeRoot } : {})
// 直しの履歴と、担当外で見つかった課題（あるときだけ載せる）。
const extra = (r) => ({
  ...(r.attempts.length ? { attempts: r.attempts } : {}),
  ...(r.fixAborted ? { fixAborted: true } : {}),
  ...(!r.verdict?.ok && r.verdict?.fixableInScope === false ? { fixableInScope: false } : {}),
  ...(r.impl?.outOfScope?.length ? { outOfScope: r.impl.outOfScope } : {}),
})

return {
  // confidence を全itemに露出する（SKILL.mdのエスケープ弁「confidence=低なら前半へ戻す」を実装可能にする）。
  // sizeNote は「合格したが大きめ＝次スライスで分割検討」の助言（あるときだけ載る。強制ではない）。
  passed: passed.map((r) => ({ id: r.task.id, summary: r.impl?.summary, files: r.impl?.changedFiles, confidence: r.verdict?.confidence, ...(r.verdict?.issues?.length ? { notes: r.verdict.issues } : {}), ...(r.sizeNote ? { sizeNote: r.sizeNote } : {}), ...extra(r), ...wt(r) })),
  flagged: flagged.map((r) => ({ id: r.task.id, why: r.verdict?.summary, issues: r.verdict?.issues, confidence: r.verdict?.confidence, ...(r.verdict?.repoSpecific ? { repoSpecific: true } : {}), ...(r.sizeNote ? { sizeNote: r.sizeNote } : {}), ...extra(r), ...wt(r) })),
  failed: failed.map((r) => ({ id: r.task.id, issues: r.verdict?.issues, summary: r.verdict?.summary, confidence: r.verdict?.confidence, ...(r.verdict?.repoSpecific ? { repoSpecific: true } : {}), ...(r.sizeNote ? { sizeNote: r.sizeNote } : {}), ...extra(r), ...wt(r) })),
  // 結果を返さずに落ちたタスクのID。未実施として扱い、再実行する。
  dropped,
  // 全件テストの結果。passed / no-tests 以外なら、まだ完了ではない（SKILL.md「無人で進める」参照）。
  regression,
  // worktree使用時の後片付け案内
  ...(worklist.worktree
    ? { note: '隔離worktreeは変更があると自動削除されない。各itemの worktreeRoot から変更を回収すること。掃除（`git worktree remove`）は未コミットの変更を失うので、取り込みを確かめ、最後にまとめて人に許可を取ってから行う。' }
    : {}),
  // worktree生成失敗が疑われる場合のヒント
  ...(droppedAll
    ? {
        error: 'worktree-setup-failed?',
        hint: 'worktree隔離の前提を確認: ①セッション開始時点でgit repoであること（非gitで起動したセッションは途中の `git init` を拾わない→git管理下で起動し直す）②最低1コミット（unborn HEADなら `git commit --allow-empty -m init` 後に再実行）。',
      }
    : {}),
}
