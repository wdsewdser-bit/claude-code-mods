# AGY 交互模式续跑分叉排查报告 (2026-11-23)

## 1. 结论摘要

**根本原因并非 keepalive 的数据库备份/恢复导致状态不一致，而是 `agy` CLI 在 `--conversation <id>` 与 `-i <prompt>` 同时传入时存在启动竞态（startup race condition）**：

1. `agy` 启动时会在后台 goroutine 中异步执行 `Streaming conversation <id>`（随后调用 `GetConversationDetail` 和 `Starting conversation update stream for <id>` 来初始化当前激活会话）。
2. 同时 `-i <prompt>` 会在启动后立即触发 `HandleUserInput`。
3. 当 `HandleUserInput` 抢在 `Starting conversation update stream for <id>` 完成之前执行（日志中仅差 5–12 ms）时，`agy` 认为当前没有激活会话，于是直接调用 `Starting new conversation (agent=true)` / `Creating new cascade trajectory`，从 step 0 分叉出一个全新会话。
4. 之所以历史现象看似“只发生在跑过 keepalive 的会话上”，是因为 keepalive 每几分钟就调用一次 `interactiveArgsOf`（带 `-i`）续跑，命中该启动竞态的概率远高于人工单次测试。

## 2. Keepalive 备份/恢复机制分析

- **备份范围**（`scripts/keepalive-lib.mjs` `backupAgyDb` / `restoreAgyDb`）：仅备份和恢复 `~/.gemini/antigravity-cli/conversations/<id>.db`、`.db-wal`、`.db-shm` 三个 SQLite 文件。
- **未恢复的文件**：`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`（以及 `transcript.jsonl`、`chunks/`）、`~/.gemini/antigravity-cli/conversation_summaries.db`。
- **影响**：`restoreAgyDb` 回滚 `.db` 后，下一轮从旧 `step_index` 重新追加写入 `transcript_full.jsonl`，导致 `transcript_full.jsonl` 中出现重复的 `step_index`（如 `2bbed942` 中的 step 68–70）。`run-agy.mjs` 和 `keepalive.mjs` 均已按行号 `startLine` 切片，不受重复 `step_index` 影响；实测回滚后无论是 print 模式还是修复后的交互模式均可正常续跑并保留完整上下文，不会引发分叉。

## 3. 受控对照实验矩阵

实验使用新建的临时只读会话 `a107869f-9e13-4df5-b9ef-f0cca70cc37d`（短回复节省额度）：

| 实验项 | 模式与条件 | 轮次 | 是否创建新 brain 目录 | 原会话步数变化 | 结果 |
| --- | --- | --- | --- | --- | --- |
| ① 无保活连续续跑 | 交互模式 `--conversation <id> -i`（修复前） | 5 轮 (R1–R5) | R2 出现新目录 `29a8ed5c`（含本轮 prompt） | R1: 2→5；R2: 5→5（未增长）；R3–R5: 5→14 | **复现分叉**（R2 `HandleUserInput` 早于 `Starting conversation update stream` 12ms） |
| ② 保活备份/恢复后 | `backupAgyDb` → print 保活 → `restoreAgyDb` → print 续跑 | 1+1 轮 | 否 (`[]`) | 14→17（保活后恢复），17→20 | 正常续跑，未分叉 |
| ②b 保活备份/恢复后（修复后交互） | `backupAgyDb` → 延迟输入交互保活 → `restoreAgyDb` → 延迟输入交互续跑 | 1+1 轮 | 否 (`[]`) | 53→56，56→59 | 正常续跑，准确回忆暗号 `BLUE42`，未分叉 |
| ③ Print 模式连续续跑 | `--print` + `--conversation <id>` | 3 轮 | 否 (`[]`) | 20→23→26→29 | 全部命中原 `conversation_id`，未分叉 |
| ④ 并发打开同一会话（Print） | 2 个 `agy --print --conversation <id>` 并发 | 2 进程 | 否 (`[]`) | 29→35 | 均返回原 `conversation_id`，未分叉 |
| ④b 并发打开同一会话（修复后交互） | 2 个交互 `agy`（延迟输入）并发 | 2 进程 | 否 (`[]`) | 59→64 | 均完成且未分叉 |
| ⑤ 修复方案验证 | 交互模式去掉 `-i`，等日志就绪后经 `agy-pty.py` 发送（含多行 bracketed paste） | 5+1 轮 | 否 (`[]`) | 35→50，50→53 | 6/6 全部正常续跑，无一分叉 |

## 4. 修复方案与代码改动

1. **消除启动竞态（根因修复）**：
   - `scripts/run-agy.mjs` (`interactiveArgsOf`)：当 `conversation` 非空（续跑）时不再传入 `-i <prompt>`。
   - `scripts/agy-pty.py`：为 `{"type": "input"}` 增加可选 `paste: true` 支持，使用 bracketed paste（`\x1b[200~...\x1b[201~`）安全投递多行 prompt。
   - `scripts/run-agy.mjs` (`runInteractiveTurn`) 与 `scripts/keepalive.mjs` (`runAgyInteractiveKeepalive`)：续跑时轮询 `--log-file`，等待 `isAgyResumeReady`（同时出现 `Starting conversation update stream for <convId>` 与 `Full redraw completed`，或 5 秒兜底超时）后再通过 ConPTY stdin 发送 prompt。
2. **分叉检测（及时失败，不再死等）**：
   - `scripts/run-agy.mjs` 新增 `detectResumeFork` 与 `resumeForkErrorOf`：
     - **交互模式**：始终记录启动前 `knownDirs`；续跑期间若检测到新 brain 目录且首条 `USER_INPUT` 包含本轮 prompt，立即终止子进程并报错 `resume failed: agy started a new conversation <id>; the original context was not carried over`（`keepalive.mjs` 交互保活同样接入该检测）。
     - **Print 模式**：收到 `init` 事件时校验 `o.conversation_id === conversation`，不一致立即终止子进程并报同一明确错误。
3. **测试**：
   - `tests/run-agy.test.mjs` 更新 `interactiveArgsOf` 断言，并新增 `detectResumeFork`（print 与交互模式）和 `isAgyResumeReady` 单元测试。
   - 运行 `node --test tests/*.test.mjs`：81 项全部通过（0 失败）。

## 5. 是否可以安全重新启用交互模式与 AGY 保活

- **交互模式**：**可以安全重新启用**。去掉 `-i` 并等待 `Starting conversation update stream` + `Full redraw completed` 后再投递输入，已彻底消除启动竞态；同时具备分叉即时报错兜底。
- **AGY 保活**：**可以安全重新启用**。`keepalive.mjs` 交互保活已同步应用相同的延迟输入修复与分叉检测，且 `restoreAgyDb` 的行为经验证不会引发分叉。
- 注：本次排查未修改 `~/.claude/delegate/keepalive/config.json`（仍为 `agyEnabled: false`）和 `~/.claude/delegate/agy.json`（仍为 `print`），如需启用可手动调整配置。
