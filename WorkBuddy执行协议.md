# 跨智能体接力台 · 执行协议（进程监控版）

**版本 v3.13 · 2026-12-31**
**适用对象**：接手操作接力台的调度智能体、自动化脚本与人工操作者。

本协议只描述当前版本的运行方式：**接力链（严格串行）+ 后台进程监控（`--watch`）**。
所有监控、续跑、换模型、桌面软件操作都由进程监控承担，不再有独立的外部监控角色。

---

## 一、角色与边界

| 角色 | 由谁承担 | 职责 |
|---|---|---|
| 接力位 r01、r02… | 配置里的智能体软件 | 干活、写产物、写回执与交接 |
| 进程监控（`--watch`） | 执行器自带的后台进程（零 token） | 轮询进度、判额度/卡死/回执、自动续跑；需要操作桌面软件时调用该软件的操作进程 |
| 操作进程（`agent-ops`） | 每个软件目录下的一组脚本 | 执行打开、新建任务、换模型、注入指令、运行、停止、关闭、体检 |
| 人工 / 操作者 | 用户或调度者 | 处理 `hands-required.md`、回答提问、最终验收 |

**硬边界**
1. 执行器/调度者不得自己替代接力位把活干完；只负责配置、派发、监控与验收。
2. 进程监控不占位置、不消耗模型额度；不要给它安排接力任务。
3. 只有接力链一条链，严格串行；前一位停下才启动下一位。
4. 监控行为只由 `relay-config.json` 与 `relay\monitor-rules.json` 决定，不靠临场口头约定。

---

## 二、启动顺序（每次任务必须照做）

1. **确认配置**：项目目录下 `relay-config.json` 已生成，接力链至少有一位有效位置，总目标与验收写清楚。
2. **快速测试**：正式开跑前自动跑（或手动 `node smoke-test.js --config <配置>`）；不通过先修，修到全过再开跑；确认无误可加 `--skip-smoke`。
3. **开跑**：任选其一
   - 界面点「🚀 一键开跑」（等价于后台执行 `--yes --non-interactive`，执行器自动拉起 `--watch`）；
   - 双击 `relay\一键开跑.bat`；
   - 命令行 `node orchestrator.js --config <配置> --yes`。
4. **只启动监控**（不立即开跑）：点「▶ 开始监控」或双击 `relay\启动程序监控.bat`，或 `node orchestrator.js --config <配置> --watch`。
5. **不要先把桌面软件全部打开**：轮到界面位时，由执行器/进程监控调操作进程 `01_start` 打开并复用窗口。

---

## 三、执行器铁律

1. **严格串行**：按 r01 → r02 → … 接力；一位停下才起下一位。
2. **接棒接没做完的部分**：任务书写明上一棒是谁、干到哪、结束状态；下一棒开工前必须读 `handoff-<位号>.md`、`output-<位号>.log` 并扫产出目录。做好的不推翻，没做完的接手，有明显错误直接改对并说明依据。
3. **界面位注入成功 ≠ 完成**：注入成功后记 `host_pending` 并暂停整条链；由进程监控按回执 / 额度上限 / 读屏判停放行。`--yes` 只表示不等人敲回车。
4. **额度耗尽或总任务完成才交棒**：没耗尽且总任务未完成 → 同一位续跑（默认最多 5 次）；回执 `task_complete: true` → 整条链收工；额度耗尽 → 交下一位。
5. **失败先换模型，再换软件**：这一位配了 `swap_models` 就先按顺序换模型重跑同一位；候选全试过还不行才交下一位。
6. **交棒后不自动关闭接力软件**：保留窗口与对话上下文。
7. **子智能体与技能纪律**：每位开工至少建 `min_subagents` 个子智能体（默认 3，至少 1 个校验型），至少用 `min_skills` 个技能（默认 1）；回执必填四项：`quota_exhausted`、`task_complete`、`skills_used`、`subagents`。
8. **模型使用强度随模型一起设（v3.13）**：位置上配了 `model_intensity`（Low/Medium/High/XHigh/HighExtra/Max，中文 低/中/高/较高/极致/极高/最高 同义，较高/极高=XHigh、极致=Max）时，**每次选模型 / 换模型后**都要通过该软件的操作进程把软件内的「模型使用强度 / 推理强度」设成对应档（`03_select_model --intensity <档位>`，界面软件带 `--intensity-button`）；该软件菜单没有这一档就**就近降档**（如 XHigh → High）；不支持强度设置的软件优雅跳过，不挡接力。没配档位就不碰软件的强度设置（用它默认）。

---

## 四、进程监控（`--watch`）做什么

进程监控每 20 秒巡检一次，状态写入 `relay\.watch-ops\<位置号>.json`，日志写入 `relay\relay-log.jsonl`。

| 规则 | 触发 | 动作 |
|---|---|---|
| R1 | 接力位没耗尽就停 | 同一位接着干 |
| R2 | 界面位停下后写了新回执 | 自动续跑 |
| R3 | 界面位停下后超时无回执（默认 240 分钟） | 写 `hands-required.md` + `ALERT.md` |
| R4 | 有人用 `--answer` 回答 | 立即续跑 |
| R5 | 接力位进程无输出超时（默认 30 分钟） | 判卡死并结束 → 有换模型候选就换模型重跑，否则交下一位 |
| R6 | 回执 `task_complete: true` | 整条链收工 |
| R7 | 输出命中 `agent-state-rules.json` 的 blocked 规则 | 立即结束进程并写 `hands-required.md` |

**动手层**（`watch.ops_enabled` 默认开）：
- 注入失败 → 调该软件操作进程重试（默认最多 2 次、间隔 60 秒）；耗尽写 `hands-required.md` + `ALERT.md`。
- 窗口被关 → 调 `01_start` 重开；失败写 `hands-required.md` + `ALERT.md`。
- 界面位额度到顶 → 先 `06_stop_run`，再按 `swap_models` 换模型在原对话续跑（`03_select_model` → 注入「继续执行」→ `05_send_run`）；换不成写 limit 回执交下一位。
- 重试/换模型状态、失败原因、每一步结果全部记在 `.watch-ops\<位置号>.json`，不要靠猜。

**夜间无人值守**（强制开启，无开关）：
- 智能体 `ask` / `escalation` → 自动答复「夜间没人，按最佳判断选最稳妥可回退的方案继续」，同一位置最多 3 次；超过则记 `ALERT.md` 并交下一位。
- 桌面位注入失败 → 先由动手层重试；仍不成写 `hands-required.md` 并交下一位。
- 注入成功但 4 小时无回执 → 记超时并交下一位。
- 不控制电脑休眠；睡前自行设置电源计划。

**收尾**：链状态 `finished` 且无待答问题 → 写 `total-progress.md` → 停掉后台与监控进程 → 进程监控退出（退出码 0）→ 接力软件保持打开。

---

## 五、人工 / 操作者要处理的事

| 看到 | 做什么 |
|---|---|
| `relay\hands-required.md` 有新条目 | 按里面写的动作处理（打开软件 → 新建任务或原对话续贴 → 选模型 → 粘 `takeover-<位号>.txt` → 点发送），完成后执行 `--continue` |
| `relay\needs-human.md` 有新问题 | `node orchestrator.js --config <配置> --answer <位号>="答复"`，再 `--continue` |
| `relay\ALERT.md` 有新告警 | 查看并判断是否继续；通常不阻塞接力链 |
| 链停住 | 先看 `relay\.watch-ops\<位置号>.json`（`attempts` / `last_error` / `last_steps` / `exhausted_notified`），再看 `hands-required.md`，最后翻 `relay-log.jsonl` |
| 要整体收掉 | 界面点「⏹ 停止所有进程」；它只停当前项目目录的执行器/监控/自动续跑与非命令行接力位窗口 |

---

## 六、文件约定（全部在项目目录下）

```
项目目录\
  relay\    指令、配置、监控与协调文件
  output\   智能体产物与最终报告
```

**必须认识的 relay 文件**

| 文件 | 用途 |
|---|---|
| `relay-config.json` | 唯一配置源（接力链、模型、额度、换模型候选、watch 段等） |
| `monitor-rules.json` | 进程监控规则（R1–R7 + 夜间 N1–N3） |
| `board.md` | 公共看板；交接留言只追加 |
| `next-step.md` | 下一步命令 |
| `checkpoint.json` | 各位置状态、额度估算、已用时间 |
| `inbox\<位号>.jsonl` | 各位置回执（一行一个 JSON） |
| `handoff-<位号>.md` | 交接摘要 |
| `takeover-<位号>.txt` / `.md` / `takeover-plan.md` | 接管话术与动作单 |
| `hands-required.md` | 需要人工动手的清单 |
| `needs-human.md` / `answers.json` | 提问与答复 |
| `ALERT.md` | 告警 |
| `.watch-ops\<位置号>.json` | 进程监控动手状态 |
| `monitor-rules.json` / `watch-daemon.json` / `total-progress.md` | 监控规则、监控心跳、收尾总进度 |
| `usage-report.md` / `output\final-report.md` | 用量与产出总表、最终报告 |
| `output\total-summary.md` | 收尾整合结论（含「## 用量与产出」），`--verify` 要求存在 |
| `plan.json` | 子代理与分工规划，`--verify` 要求存在且有效 |

**回执格式**（写进 `relay\inbox\<位号>.jsonl`，一行一条）

```json
{"type":"done","outcome":"succeeded","summary":"干了什么、还剩什么","files":["产物.md"],"quota_exhausted":false,"task_complete":false,"skills_used":["..."],"subagents":3}
{"type":"ask","question":"口径按哪一年算？","options":["2024","2025"]}
{"type":"escalation","reason":"需要人确认"}
```

---

## 七、命令速查

```bat
node orchestrator.js --config <配置.json> --driver         只预生成看板 / 下一步 / 监控规则，不启动软件
node orchestrator.js --config <配置.json> --dry-run        只打印计划
node orchestrator.js --config <配置.json> --yes            跑一整轮（自动拉起进程监控）
node orchestrator.js --config <配置.json> --watch          只启动后台进程监控
node orchestrator.js --config <配置.json> --status         看进度
node orchestrator.js --config <配置.json> --continue       续跑
node orchestrator.js --config <配置.json> --step           只跑下一位
node orchestrator.js --config <配置.json> --slot N         指定跑第 N 位
node orchestrator.js --config <配置.json> --verify         终局验收
node orchestrator.js --config <配置.json> --answer r01="…" 回答提问
node orchestrator.js --config <配置.json> --to r01 --task "…"  单独给某位下指令
node orchestrator.js --config <配置.json> --takeover r02   打印接管动作单
node orchestrator.js --config <配置.json> --inject r02     自动注入接管话术
node orchestrator.js --config <配置.json> --op r02:01_start 单独调一个操作进程
node smoke-test.js --config <配置.json>                    正式执行前快速测试
```

**退出码**：`0` 正常 · `1` 配置/致命错误 · `2` 参数错误或验收不通过 · `3` 停在人工位或等人回答（正常暂停）。

---

## 八、验收清单（收尾前逐项核对）

1. `checkpoint.json` 中所有接力位均为终态（完成/跳过/不需要），无遗留 `pending`。
2. `relay-log.jsonl` 中 `task_start` 次数与真实拉起的外部进程数一致；`output\final-report.md` 已写明。
3. `plan.json` 有效且非空；`usage-report.md` 每个上过场的位置都有一行。
4. `output\final-report.md` 存在；`output\total-summary.md` 存在且含「## 用量与产出」。
5. `hands-required.md`、`needs-human.md`、`ALERT.md` 中的未结事项已处理或在报告中说明。
6. 运行 `node orchestrator.js --config <配置> --verify` 通过。

---

## 九、禁止事项

- 禁止让调度者自己替代接力位完成业务工作，或用口头描述代替真实启动的进程。
- 禁止跳过快测直接开跑（除非显式 `--skip-smoke` 并自担风险）。
- 禁止手工修改 `checkpoint.json` 伪造进度；需要重跑用 `--slot N`。
- 禁止在未确认时批量杀进程；停进程只用界面「⏹ 停止所有进程」或指定 PID。
- 禁止把旧版本的过时配置字段当作有效设置；以 `relay-config.json` 与 `monitor-rules.json` 为准。
