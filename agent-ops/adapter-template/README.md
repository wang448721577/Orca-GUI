# 新增智能体软件适配器（3 步接入接力队列）

所有智能体软件适配器统一遵循 `agent-adapter/v1` 接口契约（`agent-ops/runtime/adapter_base.py`）。

## 统一接口清单（10 个方法）

| 操作名 | Python 方法 | 职责 |
|---|---|---|
| `01_start` | `start(args)` | 启动软件（已在运行则复用，不重复多开） |
| `02_new_task` | `new_task(args)` | 新建任务（默认不指定文件夹） |
| `03_select_model` | `select_model(args)` | 选择/切换模型（不新建任务，原对话续跑） |
| `04_input_prompt` | `input_prompt(args)` | 输入任务指令（支持 `--text` / `--text-file`） |
| `05_send_run` | `send_run(args)` | 发送并开始执行 |
| `06_stop_run` | `stop_run(args)` | 停止当前执行 |
| `07_close` | `close(args)` | 关闭软件并确认无残留 |
| `health` | `health(args)` | 只读探活（进程/端口/可执行文件） |
| `list_models` | `list_models(args)` | 列出可用模型 |
| `capabilities` | `capabilities()` | 返回能力声明 dict |

## 接入步骤

```powershell
# 1. 一键生成新适配器骨架（可选 driver: cdp / uia / cli / custom）
node agent-ops/register_adapter.js new --id my-agent --name "My Agent" --driver cdp --exe "C:\Path\To\MyAgent.exe" --port auto --models m1,m2

# 2. 按需在 agent-ops/agents/my-agent/adapter.py 或 config.json 中微调选择器/逻辑

# 3. 校验并注册到系统（自动同步 registry.json、agent-control-profiles.json、_scan/agents_catalog.js）
node agent-ops/register_adapter.js register my-agent
```

注册完成后，刷新接力台页面即可在接力链/监控链中选中该软件；也可直接命令行调用：

```powershell
python agent-ops/agents/my-agent/adapter.py info
python agent-ops/agents/my-agent/adapter.py health
node orchestrator.js --config "<relay-config.json>" --op r01:health
```

如需下线移除：

```powershell
node agent-ops/register_adapter.js unregister my-agent
```
