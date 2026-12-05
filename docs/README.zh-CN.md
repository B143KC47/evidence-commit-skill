<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="../assets/hero-light.svg">
  <img alt="Evidence Commit — 面向编程代理的无状态单步确定性提交验证器" src="../assets/hero-light.svg" width="100%">
</picture>

<p>
  <a href="https://github.com/B143KC47/evidence-commit-skill/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/B143KC47/evidence-commit-skill/actions/workflows/ci.yml/badge.svg"></a>
  <a href="../LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-C96442.svg"></a>
  <a href="#3-单命令快速上手"><img alt="Node.js >= 20.15" src="https://img.shields.io/badge/Node.js-%3E%3D20.15-157347.svg"></a>
  <a href="../skills/evidence-commit/scripts/proof_commit.mjs"><img alt="零运行时依赖" src="https://img.shields.io/badge/Dependencies-0-1D4ED8.svg"></a>
  <a href="#2-渐进式安装待机约-75-tokens"><img alt="待机元数据: ~75 Tokens" src="https://img.shields.io/badge/Idle_Metadata-~75_Tokens-57534E.svg"></a>
</p>

<p>
  <a href="../README.md">English</a> · <strong>简体中文</strong>
</p>

</div>

---

**Evidence Commit** 是遵循 **Agent Harness 苦涩教训（Thin on Orchestration, Thick on Verification）** 设计的**零依赖、无状态、单步确定性提交验证器**（[`proof_commit.mjs`](../skills/evidence-commit/scripts/proof_commit.mjs) + 38 行极简 [`SKILL.md`](../skills/evidence-commit/SKILL.md)）：

- **薄编排、零散文负债：** 直接使用原生 `git add` / `git add -p` 暂存；把意图写进自明的代码与测试命名里，不强制堆砌复述代码的 `--why` 小作文。
- **厚物理验证、无状态可重放：** 冻结 `P = HEAD` 与 `T = git write-tree`，在 `os.tmpdir()` 干净快照中执行真实命令，强制修复类改动证明 `Red -> Green`，并支持仅凭 Git Commit 对象在任何全新克隆与 CI 中逐提交无状态重放。

---

## 理念短片 — 为什么提交需要可执行证据

https://github.com/user-attachments/assets/eace25a5-b892-4e14-9f8f-736ac110578a

*1080p · BT.709 · 建议开启声音（VSCO 2 CE CC0、Freesound CC0、Luftrum CC BY 3.0）。*

---

## 1. 核心设计：做客观仪表（Meter），不做流程笼子（Cage）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/granularity-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="../assets/granularity-light.svg">
  <img alt="原子化粒度与单步确定性验证" src="../assets/granularity-light.svg" width="100%">
</picture>

| 典型失效模式 | 裸跑 `git commit` | `evidence-commit`（Code-Obvious v4） |
| :--- | :--- | :--- |
| **漏暂存脏树假绿** | 工作区测过了，但 `git commit` 写入的是漏文件的坏暂存树 `T`。 | 自动将 `T = git write-tree` 检出至 `os.tmpdir()` 隔离目录执行验证。 |
| **假回归测试（恒真断言）** | 新测试在未修 Bug 的 `HEAD` 上也能 `exit 0`。 | `--overlay <test>` 将测试挂载回 `HEAD`（`P`），强制验证修复前真红灯。 |
| **非结构化散文污染** | AI 长篇复述 diff 的解释无编译器校验，迅速腐烂并污染 `git log`。 | 零强制散文：一行标题 + 零哈希噪音的跨语言可重放 `Verified` 回执。 |
| **本地状态锁死** | 依赖 `.git/` 私有目录，换机器或 `git clone` 后即失效。 | `reverify` 与 `publish-pr` 100% 直接从 Git Commit 对象无状态工作。 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/pipeline-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="../assets/pipeline-light.svg">
  <img alt="无状态提交、CI 重放与 GitHub PR 流水线" src="../assets/pipeline-light.svg" width="100%">
</picture>

```text
fix(validator): reject negative order quantity

Verified (snapshot, linux):
  overlay: tests/validator.test.mjs
  before (exit 1): 'node' '--test' 'tests/validator.test.mjs'
    | ✖ rejects negative order quantity (1.8ms)
  after (exit 0): 'node' '--test' 'tests/validator.test.mjs'
    | ✔ rejects negative order quantity (1.1ms)
    | ℹ pass 4
```

---

## 2. 渐进式安装（待机约 75 Tokens）

```bash
npx skills add B143KC47/evidence-commit-skill
```

或将 `skills/evidence-commit` 拷贝至 `.agents/skills/`、`~/.codex/skills/` 或 `~/.claude/skills/`，并在 `AGENTS.md` / `CLAUDE.md` 中添加一行路由规则：

```markdown
- Before any `git commit`, load and follow the `evidence-commit` skill.
```

---

## 3. 单命令快速上手

```bash
# 1. 使用原生 git 精确暂存（天然支持 git add -p 按 hunk 拆分）
git add src/validator.mjs tests/validator.test.mjs

# 2. 一条命令完成 P -> T 红转绿快照验证并写入 Commit
node .agents/skills/evidence-commit/scripts/proof_commit.mjs commit \
  -m "fix(validator): reject negative order quantity" \
  --overlay tests/validator.test.mjs \
  -- node --test tests/validator.test.mjs

# 3. 仅凭 Git Commit 对象在干净快照中无状态逐提交重放（CI / 全新克隆）
node .agents/skills/evidence-commit/scripts/proof_commit.mjs reverify --base main --head HEAD

# 4. 无状态发布 GitHub PR 审阅看板（#diff 焦点跳转 + 横竖屏自适应 PNG/MP4 + 折叠回执）
git push -u origin fix/negative-quantity
node .agents/skills/evidence-commit/scripts/proof_commit.mjs publish-pr --base main
```

按需可选参数：`--red-green`、`--diff-output`、`--quote T:src/validator.mjs@rejectNegative`、`--ui-before b.mp4 --ui-after a.mp4`（H.264 `avc1` `<= 10 MB` 或 PNG/JPEG/WebP，自动从二进制文件头读取宽高视口）。Lean 4 `lake comparator` 形式化核验见伴生技能 [`skills/evidence-commit-lean`](../skills/evidence-commit-lean/SKILL.md)。

---

## 4. 测试套件与 Agent A/B 评测

```bash
node --test tests/*.test.mjs
node evals/run_ab_eval.mjs --help
```

---

## 开源许可

本项目基于 [MIT License](../LICENSE) 开源发布。
