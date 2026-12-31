# Orca-Gui-Jue

**跨智能体软件的「有限额度接力」调度台** —— 把你电脑上所有 AI 智能体软件（无论 CLI 还是 GUI 桌面软件）的额度串成一条接力链：一位额度耗尽才交下一位，自动换模型、自动接管、夜间无人值守，直到总任务完成。

> 一句话定位：T3 Code / Orca / Paseo 管的是「并行跑多个**编码 agent**」；Orca-Gui-Jue 管的是「串行接力榨干**每一款智能体软件**的有限额度」——包括那些只有图形界面、没有 CLI、没有 API 的软件。

---

## 目录

- [为什么需要它](#为什么需要它)
- [核心特性](#核心特性)
- [与同类项目对比](#与同类项目对比t3-code-beta--orca--paseo)
- [它能解决而现有项目解决不了的问题](#它能解决而现有项目解决不了的问题)
- [架构](#架构)
- [目录结构](#目录结构)
- [安装](#安装)
- [快速开始](#快速开始)
- [核心概念与使用](#核心概念与使用)
- [Skill 池](#skill-池)
- [如何自己完善 Skill](#如何自己完善-skill)
- [支持的智能体软件](#支持的智能体软件)
- [配置参考](#配置参考)
- [开发与测试](#开发与测试)
- [Roadmap](#roadmap)
- [贡献](#贡献)
- [许可证](#许可证)
- [致谢](#致谢)

---

## 为什么需要它

一个典型用户的真实处境：

1. **手上有 10~20 款智能体软件**（WorkBuddy、MiniMax Code、智谱清言、豆包、Qoder、Claude Code、Cline……），每款都有免费额度/订阅额度，但**每款都有限**。
2. **额度是不互通的**。A 软件用完了，B 软件还闲着；长任务跑到一半撞墙，只能人肉盯着、人肉切换、人肉复制粘贴上下文。
3. **一半软件没有 CLI / API**，只有图形界面——现有的编码 agent 编排工具完全驱动不了它们。
4. **上下文不共享**。换一个软件接管，总任务是什么、干到哪了、接着干什么，全靠人重新交代。

Orca-Gui-Jue 把这件事自动化：

- 把所有软件排成**接力链**，严格串行：一位真正停了（额度耗尽/失败/报告完成）才起下一位；
- 干完的活以**文件交接协议**（任务书 + handoff + 接管现状）传给下一位，跨厂商、跨会话、人可读；
- 额度语义感知（限流会重置 / 欠费不重置）、换模型重跑同一位、夜间无人值守、进程监控零 token；
- 正式执行前先跑**链路体检**（逐软件实测「打开→新建任务→注入→运行→停止→换模型」），失败的软件自动略过。

## 核心特性

- **🔁 严格串行接力**：额度耗尽才交棒；没耗尽就停的同一位续跑（`runUntilExhausted`）；回执报告「总任务完成」即整链收工。
- **🖥️ GUI 桌面软件自动化**：内置 **52 套控件配方**（`gui-recipes/`）+ UIA/CDP/OCR/界面注入四通道，能自动「新建任务 → 选模型 → 设权限 → 粘贴指令 → 发送 → 停止」，覆盖模型菜单状态机、付费墙弹窗、权限面板等真实 UI 坑。
- **💸 额度语义感知**：`quota-patterns.json` 识别 billing / rate_limit 及重置窗口（「2小时30分钟后重置」等），额度顶格记账，billing 型欠费直接判定耗尽。
- **🔁 换模型接力**：每位可配「换模型候选」，停下后按候选顺序换模型重跑同一位，全部试过才交下一位。
- **🤝 接管规范**：每次交棒生成接管包（短话术 + 证据 + 四步动作单），**每次接管都复述总任务与验收标准**，并要求下一棒摸清上一棒全部执行记录再接着干。
- **🌙 夜间无人值守**：ask/升级弹窗自动答复（可配）、界面位注入失败自动跳过、卡死自动处理，整链免人工过夜跑。
- **📡 进程监控（`--watch`）**：零 token 轮询进度/额度/卡死/回执，异常按 `monitor-rules.json`（R1–R7、N1–N3）自动动手，不烧模型额度。
- **🩺 链路体检（smoke-test）**：正式执行前逐软件实测六步链路；**测试结束立即衔接正式执行**，测试失败的软件在执行中自动略过。
- **🧩 Skill 纪律**：每位至少调用 N 个技能 + 至少 1 个校验型子代理，写进任务书与回执，执行纪律逐位核查。
- **🖥️ 可视化配置台**：`agent-relay-console.html`（本地 127.0.0.1 服务）配置接力链/模型/额度/夜间模式，一键开跑、实时看板、控件探测。

## 与同类项目对比（T3 Code (Beta) / Orca / Paseo）

| 维度 | **T3 Code (Beta)** | **Orca** | **Paseo** | **Orca-Gui-Jue** |
|---|---|---|---|---|
| 一句话定位 | 编码 agent 的开源控制面（"one window for every coding agent"） | 多编码 agent 并行的桌面 IDE + Bots | 多 agent 编排 app（跨机器、插件生态） | **跨智能体软件的有限额度接力调度台** |
| 驱动对象 | CLI / ACP 编码 agent（Claude Code、Codex、Cursor…） | 30+ CLI 编码 agent | 自家 provider 生态的 agent | **任意智能体软件：CLI + GUI 桌面软件（含无 API 的纯界面软件）** |
| 多 agent 模式 | 并行；`delegate_task` 父子委派 | 并行 worktree，多 agent 同题竞跑择优 | 并行 worktree；跨机器 hand/brain | **严格串行接力**（一位额度耗尽才交下一位） |
| 额度管理 | 无（自带订阅，额度烧完为止） | 用量跟踪（tracking） | 无 | **额度语义感知**：billing/rate_limit、重置窗口、顶格记账、耗尽判停 |
| GUI 桌面软件 | ❌ 不支持（只走官方 harness/ACP） | ⚠️ 有通用 Computer Use（辅助树/截图，人机协同操作） | ❌ 不支持 | ✅ **52 套控件配方直接驱动**（模型菜单/付费墙/权限面板全自动化） |
| 上下文交接 | 同进程父子线程（delegate） | 无（并行对比，无接力语义） | `/paseo-handoff`（同生态内移交） | **跨厂商接管包**（任务书/交接三件套/接管现状，人可读可手动粘贴） |
| 无人值守 | 定时任务 | Bots（日程/Slack/Linear 触发） | 触发器（GitHub/Slack/Webhook） | **夜间模式 + 零 token 进程监控**（卡死/回执/额度/换模型自动处理） |
| 对额度的经济学 | 并行同时烧多份订阅 | 并行同时烧多份订阅 | 并行同时烧多份订阅 | **串行榨干每一份额度**：一份用完才动下一份 |
| 面向场景 | 软件工程（worktree/PR/diff） | 软件工程（并行竞跑、review） | 软件工程（跨机、自动化） | **任意长任务接力**（科研、写作、数据、办公、编码……） |
| 开源 | MIT | MIT | 开源 + 插件生态 | MIT |

> 注：对比信息取自各项目官网/文档（t3code.org、orca.dev、paseo.sh）2026-12 的公开描述；三者都是优秀的编排工具，只是**优化目标不同**——它们为「并行编码」而生，本项目为「额度接力」而生。

## 它能解决而现有项目解决不了的问题

| # | 问题 | 现有项目（T3 Code / Orca / Paseo） | Orca-Gui-Jue |
|---|---|---|---|
| 1 | **只有图形界面的智能体软件无法被编排**（WorkBuddy、MiniMax Code、智谱清言、豆包、LinkAI、Capy……无 CLI/无 API） | 只驱动 CLI/ACP agent；Orca 的 Computer Use 是通用屏幕操作，需人机协同，不解决「无人值守跑任务」 | UIA/CDP/OCR 注入四通道 + 控件配方，把 GUI 软件当一等公民驱动 |
| 2 | **多份有限额度无法联合使用**：一款额度用完，任务就断 | 并行模式反而加速烧额度；无「额度耗尽才交棒」语义 | 串行接力 + 额度语义 + 换模型重跑 + 同位续跑，把 10 份小额度拼成一份大额度 |
| 3 | **跨厂商接管时上下文断裂**：换一个软件，任务目标/进度/验收全丢 | delegate/handoff 都在自家生态内（同进程/同 provider） | 跨厂商接管包：每次复述总任务与验收、交接三件套、接管现状三行，任何人/任何软件可接 |
| 4 | **人必须守在电脑前**：权限弹窗、额度弹窗、卡死、界面位粘贴指令 | 需要人在场审批/粘贴 | 夜间模式自动答复 ask/升级弹窗、卡死自动处理、回执协议自动续跑/接力 |
| 5 | **换软件/换模型要人工重来** | 切模型是 UI 操作，无「换模型重跑同一位并保留交接」 | `swap_models` 候选序列自动换模型重跑，按轮次备份交接 |
| 6 | **跑链之前不知道哪一环是坏的** | 无逐软件链路体检 | smoke-test 逐位实测六步链路，坏位执行中自动略过，测完立即开跑 |

## 架构

```mermaid
flowchart TB
    subgraph L1["① 配置与观测层"]
        CONSOLE["agent-relay-console.html<br/>可视化配置台（接力链/模型/额度/夜间/看板）"]
        SERVE["serve.js<br/>本地服务 127.0.0.1:8777"]
        CONSOLE --- SERVE
    end

    subgraph L2["② 调度核心层"]
        ORCH["orchestrator.js<br/>接力调度 · 换模型重跑 · 接管包 · 断点续跑 · 报告"]
        SMOKE["smoke-test.js<br/>正式执行前链路体检（六步/位）"]
        WATCH["--watch 进程监控<br/>零 token 轮询 · 卡死/额度/回执 · monitor-rules R1-R7"]
    end

    subgraph L3["③ 动手层（agent-ops）"]
        ADAPTER["统一适配器 adapter.py<br/>01_start · 02_new_task · 03_select_model<br/>03b_set_permission · 04_input_prompt<br/>05_send_run · 06_stop_run · 07_close"]
        RT["runtime 通道<br/>cdp_ops · uia_ops · cli_ops · common_ops"]
        RECIPE["gui-recipes/ 控件配方 × 52<br/>模型菜单状态机 · 付费墙 · 权限面板"]
    end

    subgraph L4["④ 被驱动的智能体软件"]
        CLI_AG["CLI 型<br/>Claude Code · Codex · OpenCode · Hermes …"]
        GUI_AG["GUI 桌面型<br/>WorkBuddy · MiniMax · 智谱清言 · 豆包<br/>Qoder · LinkAI · Capy · AutoClaw …"]
    end

    subgraph L5["⑤ 文件协议（relay/ 与 output/）"]
        FILES["任务书 task-source.md · 接管包 takeover-*<br/>handoff-*.md · 回执 inbox/*.jsonl<br/>hands-required.md · checkpoint · 报告"]
    end

    CONSOLE --> ORCH
    SMOKE --> ORCH
    ORCH --> WATCH
    ORCH --> ADAPTER
    ADAPTER --> RT
    RT --> RECIPE
    RT --> CLI_AG
    RT --> GUI_AG
    ORCH <--> FILES
```

**分层说明**

| 层 | 职责 | 关键文件 |
|---|---|---|
| ① 配置与观测 | 生成/修改接力链配置、一键开跑、实时看板、控件探测 | `agent-relay-console.html`、`serve.js` |
| ② 调度核心 | 串行接力、换模型、续跑、接管包、checkpoint、监控规则、最终报告 | `orchestrator.js`、`smoke-test.js` |
| ③ 动手层 | 每个软件一套编号操作进程（01→07），统一从 `adapter.py` 进入；四通道自动选择 | `agent-ops/`、`gui-recipes/` |
| ④ 智能体软件 | 被驱动的对象，CLI 与 GUI 一视同仁 | `agent-ops/agents/<id>/` |
| ⑤ 文件协议 | 跨厂商、跨进程、人可读的一切状态与交接 | `relay/`（协调）、`output/`（产物） |

**一次完整接力的数据流**

```mermaid
sequenceDiagram
    participant U as 用户/配置台
    participant O as orchestrator
    participant S as smoke-test
    participant A as 适配器(01→07)
    participant G as 智能体软件
    participant F as relay/ 文件协议

    U->>O: 一键开跑(--yes)
    O->>S: 链路体检(逐位六步)
    S-->>O: 测试完立即衔接(失败位记入略过名单)
    loop 每一位(串行)
        O->>F: 写任务书+接管包(复述总任务)
        O->>A: 01_start / 02_new_task / 03_select_model
        A->>G: 控件自动化(新建任务/选模型/设权限)
        O->>A: 04_input_prompt(粘指令) / 05_send_run
        A->>G: 注入并运行
        G-->>F: 回执 inbox/*.jsonl(额度/完成/ask)
        O->>O: stopVerdict: 耗尽→下一位 / 未耗尽→续跑 / 完成→收工
        O->>A: 06_stop_run
        O->>F: 写 handoff(交接下一棒)
    end
    O->>F: final-report.md / usage-report.md
```

## 目录结构

```
Orca-Gui-Jue/
├── README.md                    # 本文件
├── LICENSE                      # MIT
├── agent-relay-console.html     # 可视化配置台（双击或经 serve.js 打开）
├── serve.js                     # 本地服务（落盘/一键开跑/看板/控件探测）
├── orchestrator.js              # ★ 调度核心：接力/换模型/接管/监控/报告
├── smoke-test.js                # ★ 正式执行前链路体检
├── relay-mcp.js                 # MCP 入口（可选）
├── inject-gui.py                # GUI 注入（界面自动化，Playwright/UIA）
├── uia.ps1 / launch.ps1         # UIA 探测 / 启动辅助
├── agent-control-profiles.json  # 55 个软件的控制方案（按本机路径修改）
├── agent-state-rules.json       # 软件状态判定规则（blocked/failed）
├── quota-patterns.json          # 额度语义识别（billing/rate_limit/重置窗口）
├── 打开接力台.bat / refresh-catalog.bat
├── 使用说明.md / 快速上手.md / WorkBuddy执行协议.md
├── agent-ops/
│   ├── runtime/                 # cdp_ops / uia_ops / cli_ops / common_ops / adapter_base
│   └── agents/<软件id>/          # 每软件：adapter.py + 01_start…07_close + config.json
├── gui-recipes/                 # 52 套控件配方（模型菜单/输入框/发送/权限…）
├── relay/                       # 探测与工具脚本（_probe_*.py 等）
└── skills/                      # ★ 技能池（本仓库带 5 个科研技能）
    ├── deep-research/           # 深度文献调研
    ├── research-paper-writing/  # 学术论文写作
    ├── paper2code/              # 论文复现为代码
    ├── academic-figure-skills/  # 学术图表绘制
    └── academic-citation-audit-skill/  # 引文审计
```

## 安装

**环境要求**：Windows 10/11（UIA 通道依赖 Windows）、Node.js ≥ 22、Python ≥ 3.11。

```powershell
# 1. 拿到项目
git clone https://github.com/wang448721577/Orca-Gui-Jue.git
cd Orca-Gui-Jue

# 2. Python 依赖（GUI 自动化）
pip install playwright pywinauto
python -m playwright install chromium

# 3. 按本机环境修改路径
#    - agent-control-profiles.json 里的 exe/launch 路径（示例值为 C:\Users\YourName\...，请改成你的实际路径）
#    - 各 agent-ops/agents/<id>/config.json 的 launch/exe 同理

# 4. 验证
node smoke-test.js --config <你的 relay-config.json> --slot 1
```

> 没有 Node/Python 也可先只读 `使用说明.md` 上手概念；CLI 型软件（Claude Code 等）只需 Node。

## 快速开始

```powershell
# 方式一：可视化（推荐）
双击 打开接力台.bat          # 打开配置台（本地服务）
# ① 填任务/智能体/额度 ② 点「生成配置」 ③ 点「🚀 一键开跑」

# 方式二：命令行
node orchestrator.js --config <relay-config.json> --yes --non-interactive
# 实时日志：<relay目录>\run-live.log
```

流程语义：**一键开跑 = 落盘 → 链路体检 → 测试结束立即正式执行**（测试失败的软件在执行中自动略过，`--slot N` 可点名强制跑某一位）。

## 核心概念与使用

| 概念 | 说明 |
|---|---|
| **接力链（relay chain）** | 把 N 个软件排成严格串行的一条链；前一位真正停下才起下一位 |
| **接力铁律** | ① 严格串行 ② 额度耗尽/总任务完成才交棒（未耗尽停下→同位续跑≤5 次）③ 监控由 `--watch` 程序做（零 token）④ 界面位/人工位暂停等回执 ⑤ 每位 ≥3 子代理（含 1 校验型）+ ≥1 技能 |
| **回执（receipt）** | `inbox/<位置>.jsonl`：软件主报 `quota_exhausted` / `task_complete` / `ask`，优先于退出码 |
| **接管包（takeover）** | 交棒时生成 `takeover-*.txt/.md` + `takeover-plan.md`（开软件→新建任务→选模型→粘话术）；每次接管复述总任务/目标与验收，并读上一棒全部记录 |
| **换模型接力** | `swap_models` 候选列表：停下→换模型重跑同一位→全试过才交下一位；交接按轮次备份 |
| **额度语义** | rate_limit（会重置）→ 可续跑；billing（欠费不重置）→ 判耗尽交棒 |
| **夜间模式** | `night.enabled`：ask/升级弹窗自动答复、界面位注入失败自动跳过、守护链免人工 |
| **链路体检** | 六步：打开→新建任务→注入「你好」→运行→停止→换模型；全绿与软警告均放行，硬失败位执行中略过 |

详见仓库内 [`使用说明.md`](使用说明.md)（完整操作手册）与 [`快速上手.md`](快速上手.md)。

## Skill 池

技能池是「接力链上每位智能体都能按需调用」的能力包：调度器把技能索引写进任务书，执行纪律要求**每位至少使用 `relay.min_skills` 个技能**，并把 `skills_used` 写进回执与交接摘要。

本仓库内置 **5 个科研相关技能**（`skills/`）：

| 技能 | 用途 | 覆盖环节 |
|---|---|---|
| `deep-research` | 深度文献调研：多源检索、证据链、综述素材 | 科研选题/调研 |
| `research-paper-writing` | 学术论文写作：结构、论证、学术语体 | 论文写作 |
| `academic-figure-skills` | 学术图表绘制：规范、脚本、出版级图 | 论文图表 |
| `academic-citation-audit-skill` | 引文审计：引用完整性、格式核查 | 引文质量 |
| `paper2code` | 论文复现：从论文到可运行代码的流水线 | 复现实验 |

> 只保留科研五件套是为了仓库精简；技能池机制本身是通用的，装上任何技能即可用于编码、办公、数据分析等场景。

## 如何自己完善 Skill

技能包就是一个**带 `SKILL.md` 的目录**。三步接入：

**1. 写技能包**（目录名即技能 id）：

```
skills/<你的技能名>/
├── SKILL.md        # 必需：技能说明（见下）
├── scripts/        # 可选：配套脚本
├── references/     # 可选：参考文档/规范
└── ...
```

`SKILL.md` 最小规范：

```markdown
---
name: my-skill
description: 一句话说清何时用它（调度器按此匹配任务）
---

# 技能名

## 何时使用
（触发场景）

## 操作步骤
（给智能体的可执行指引，越具体越好）

## 输出要求
（产物格式/验收标准）
```

**2. 放进技能池**：把目录复制到本仓库 `skills/` 下（或任意目录后在配置里指定 `skills.root`）。

**3. 在配置中启用**（配置台「技能池」卡或 `relay-config.json`）：

```json
{
  "skills": {
    "root": "D:\\Orca-Gui-Jue\\skills",
    "selected_categories": ["科研"],
    "explicit_skills": { "r01": ["paper2code"] }
  },
  "relay": { "min_skills": 1 }
}
```

- `selected_categories`：按分类自取；`explicit_skills`：点名到具体位置；
- 调度器会按「总目标 + 本棒范围」给技能池**评分匹配**，把最相关的前 6 个写进任务书；
- 用没用技能由**执行纪律核查**盯着：回执必须填 `skills_used`，报告逐位标 ⚠；
- 新技能欢迎提交 PR：附 `SKILL.md` + 一个真实用例（哪个任务、怎么用、产出了什么）。

## 支持的智能体软件

`agent-ops/agents/` 内置 **55 个软件适配器**（含通用占位选择器，核心链软件带实测控件定位）：

Antigravity · AStudio · AutoClaw · AWS Quick · Capy · ChatGLM（智谱清言）· ChatGPT VS Code 扩展 · Claude Code · Claude GUI · Cline · CodeBuddy · Codex CLI · Codex GUI · Copilot · Coze · Devin · 豆包 · DSH · DuMate · Evoflow · Freebuff · Genspark · Hermes · IMA · Inkstone · JetBrains AI Assistant · LinkAI · MarsCode · Marvis · MiniMax · MuseWork · Open Science · OpenBot · OpenCode · OpenCode Desktop · Orca · Perplexity · PhanthyWork · Pi Agent · Qoder · 通义千问工作台 · Raccoon · SCNet · StepCode · T3 Code · TeleAgent · TRAE CN · VS Code · WorkBuddy · WorkBuddy AI · 元宝 · ZCode · 腾讯云 AI 代码助手 · 豆包工作 · 通义灵码 …

> 「有适配器 ≠ 点得准」：通用占位选择器的软件建议先跑 `smoke-test --slot N` 校准；UI 控件变了用 `relay/_probe_*.py` 重新探测并更新 `gui-recipes/`。

## 配置参考

`relay-config.json`（由配置台生成）关键字段：

| 字段 | 说明 |
|---|---|
| `task` | 总任务与目标/验收（写进每次接管的复述） |
| `agents[]` | 接力链：`agentId` / `model` / `swap_models` / `subtask` / `kind` |
| `relay` | `resume_max`（同位续跑上限）、`min_subagents`、`min_skills`、`until_exhausted` |
| `night` | 夜间无人值守：`enabled`、`ask_answer`、`max_ask` |
| `watch` | 监控：`stall_min`（卡死阈值）、`max_min` |
| `skills` | 技能池：`root`、`selected_categories`、`explicit_skills` |
| `handoff.dir` | 交接目录（relay/）；产物目录 `output_dir` |

完整字段与语义见 [`使用说明.md`](使用说明.md)。

## 开发与测试

```powershell
# 回归测试（22 套，641 项基线）
node _test/serial-test.js      # 串行/暂停/启动顺序
node _test/swap-test.js        # 换模型接力
node _test/exhaust-test.js     # 额度耗尽/续跑/收工
node _test/takeover-test.js    # 接管链路（复述/必读/接管现状）
node _test/night-test.js       # 夜间无人值守
node _test/watch-test.js       # 进程监控
node _test/quotastate-test.js  # 额度语义/状态规则/控件树
node _test/ui-stub.js          # 界面 DOM 桩
# …（其余见 _test/）

# 实机链路体检
node smoke-test.js --config <relay-config.json> --slot N
```

改适配器的约定：**config.json 优先保序、gui-recipes 补缺**（按指纹去重）；实测坑见 `使用说明.md`「已知坑」两节（模型菜单状态机、付费墙、按压/键盘点击策略等）。

## Roadmap

- [ ] macOS / Linux UIA 通道替代（当前 GUI 自动化以 Windows 为主）
- [ ] 控件配方自动录制器（探测→生成 recipe）
- [ ] 技能池在线市场与一键安装
- [ ] 额度记账可视化面板
- [ ] 多任务并行接力链（多条链互不干扰）

## 贡献

欢迎 PR 与 Issue！

1. 新软件适配器：按 `agent-ops/agents/<id>/` 模板补 01–07 操作进程 + `gui-recipes/<名>.json`，跑通 `smoke-test --slot N` 再提交；
2. 新技能：见[如何自己完善 Skill](#如何自己完善-skill)；
3. 修 bug/加特性：先开 Issue 讨论；提交前跑完 `_test/` 回归。

## 许可证

[MIT](LICENSE) © 2026 Wang-Hongjue

## 致谢

- 感谢 **Orca**（stablyai/orca）开源社区：本项目的额度语义（billing/rate_limit）、delivery-hold、控件树快照与接管规范等机制借鉴了它的公开设计；
- 感谢 **T3 Code** 与 **Paseo**：它们把「多 agent 编排」的用户体验标准立在那里，本项目专注补上「额度接力 + GUI 驱动」这一块拼图；
- 感谢所有智能体软件厂商：适配器只是驱动你们已有的好产品。
