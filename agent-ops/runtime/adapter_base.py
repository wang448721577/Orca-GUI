# -*- coding: utf-8 -*-
"""统一智能体软件适配器接口契约（agent-adapter/v1）。

所有桌面 / CLI / IDE 智能体软件适配器都必须继承 BaseAgentAdapter 并实现标准方法：
  生命周期与执行（7 步）：
    - start(args)            -> 01_start
    - new_task(args)         -> 02_new_task（默认新建任务，不指定文件夹）
    - select_model(args)     -> 03_select_model
    - set_permission(args)   -> 03b_set_permission（选/换模型后、注入前：权限设为完全访问/全自动；
                                有默认实现，无权限控件的驱动优雅跳过，不算缺方法）
    - input_prompt(args)     -> 04_input_prompt
    - send_run(args)         -> 05_send_run
    - stop_run(args)         -> 06_stop_run
    - close(args)            -> 07_close
  自省与探活（3 项）：
    - health(args)           -> health
    - list_models(args)      -> list_models
    - capabilities()         -> capabilities

输出契约：
  所有操作统一输出单行 JSON，包含：
    schema, ok, op, step, agent, driver, action, elapsed_sec, error, data
    verified, verify_detail, strict   （核验字段，见下）
  同时把 data 中的常用字段平铺到顶层，确保向后兼容原有脚本调用方。

核验语义（2026-12-19 新增，用于消除「操作没真做却返回 ok=true」的假成功）：
  - verified: bool —— 本次操作是否经过**独立验证**（读回控件 / 读 DOM / 读状态文件 / 探进程），
    而不是「点了就算」「按了快捷键就算」。
  - verify_detail: str | dict —— 验证依据（如 {"stop_button_visible": true}、
    {"model_before": "A", "model_after": "B"}、{"fallback": "uia", "cdp_ready": false}、
    {"reason": "dry-run"}）。
  - verify_error: str —— 未通过验证时的机器可读原因码（如 stop_button_not_found），
    默认模式下仅作信息，--strict 模式下升级为 error 字段并把 ok 置 false。
  - strict: bool —— 本次调用是否带 --strict。

  默认（不带 --strict）：ok 保持原有语义，**不因验证失败而变 false**，但 verified/verify_detail 如实填写。
  --strict：只要 ok=true 且 verified=false（且不是显式 dry-run），就强制 ok=false + error=<verify_error>，
            让上层编排器能立刻中断而不是误判成功。
"""
from abc import ABC, abstractmethod
import argparse
import io
import json
import os
import re
import subprocess
import sys
import time
from types import SimpleNamespace

ADAPTER_SCHEMA = "agent-adapter/v1"
INTERFACE_VERSION = "1.0"

STANDARD_OPS = (
    "01_start",
    "02_new_task",
    "03_select_model",
    "03b_set_permission",
    "04_input_prompt",
    "05_send_run",
    "06_stop_run",
    "07_close",
)

INTROSPECTION_OPS = (
    "health",
    "list_models",
    "capabilities",
    "info",
)

ALL_OPS = STANDARD_OPS + INTROSPECTION_OPS

REQUIRED_METHODS = (
    "start",
    "new_task",
    "select_model",
    "input_prompt",
    "send_run",
    "stop_run",
    "close",
    "health",
    "list_models",
    "capabilities",
)

OP_ALIASES = {
    "start": "01_start",
    "01_start": "01_start",
    "new_task": "02_new_task",
    "new-task": "02_new_task",
    "02_new_task": "02_new_task",
    "select_model": "03_select_model",
    "select-model": "03_select_model",
    "03_select_model": "03_select_model",
    "03b_set_permission": "03b_set_permission",
    "set_permission": "03b_set_permission",
    "set-permission": "03b_set_permission",
    "permission": "03b_set_permission",
    "input_prompt": "04_input_prompt",
    "input-prompt": "04_input_prompt",
    "04_input_prompt": "04_input_prompt",
    "send_run": "05_send_run",
    "send-run": "05_send_run",
    "05_send_run": "05_send_run",
    "stop_run": "06_stop_run",
    "stop-run": "06_stop_run",
    "06_stop_run": "06_stop_run",
    "close": "07_close",
    "07_close": "07_close",
    "health": "health",
    "status": "health",
    "list_models": "list_models",
    "list-models": "list_models",
    "models": "list_models",
    "capabilities": "capabilities",
    "caps": "capabilities",
    "info": "info",
}

RESERVED_KEYS = frozenset({
    "schema", "ok", "op", "step", "agent", "driver", "action",
    "elapsed_sec", "error", "data",
    # 核验字段由 normalize_result 统一生成，不允许被 data 副本覆盖
    "verified", "verify_detail", "strict",
})

# 只读自省操作：其 ok 本身就是探测结果，不存在「点完没生效」的假成功，默认 verified=true
INTROSPECTION_VERIFIED = frozenset(INTROSPECTION_OPS)

DRY_RUN_REASON = "dry-run"


def canonical_op(op_name):
    raw = str(op_name or "").strip().lower()
    if raw not in OP_ALIASES:
        raise ValueError(f"不支持的适配器操作: {op_name}（可选: {', '.join(ALL_OPS)}）")
    return OP_ALIASES[raw]


def _pick_first(containers, key):
    """从若干候选容器里取第一个非空 key（兼容 op 把字段放在顶层或 data 里）。"""
    for c in containers:
        if isinstance(c, dict):
            v = c.get(key)
            if v not in (None, ""):
                return v
    return None


def extract_verification(src, data, op_name):
    """提取 (verified, verify_detail)。

    规则：
      1. op 自己声明了 verified（bool）就采信；
      2. 没声明时：只读自省 op（health/capabilities/info/list_models）视为已核验；
         其余一律 verified=false —— 「没有任何独立证据」绝不能算已验证。
    """
    verified = None
    for c in (src, data):
        if isinstance(c, dict) and isinstance(c.get("verified"), bool):
            verified = c["verified"]
            break

    detail = _pick_first((src, data), "verify_detail")
    if detail is not None and not isinstance(detail, (str, dict, list)):
        detail = {"reason": str(detail)}

    if verified is None:
        if op_name in INTROSPECTION_VERIFIED:
            verified = True
            if detail is None:
                detail = {"reason": "read-only-introspection"}
        else:
            verified = False
            if detail is None:
                detail = {"reason": "no-independent-verification"}
    if detail is None:
        detail = {"reason": "unspecified"}
    return bool(verified), detail


def normalize_result(raw, op_name, agent_id, driver, elapsed_sec=0.0, exit_code=0):
    """把任意操作返回的 dict 规整为统一的 agent-adapter/v1 响应包。"""
    src = dict(raw) if isinstance(raw, dict) else {}
    ok = bool(src.get("ok", exit_code == 0))
    step = str(src.get("step") or op_name)
    drv = str(src.get("driver") or driver or "")
    action = str(src.get("action") or "")
    err = str(src.get("error") or src.get("message") or ("操作失败" if not ok and exit_code != 0 else ""))
    el = src.get("elapsed_sec")
    if not isinstance(el, (int, float)):
        el = round(float(elapsed_sec), 2)

    data = {}
    if isinstance(src.get("data"), dict):
        data.update(src["data"])
    for k, v in src.items():
        if k not in RESERVED_KEYS:
            data[k] = v

    verified, verify_detail = extract_verification(src, data, op_name)
    # 核验字段统一由顶层承载，避免 data 里出现同名字段造成歧义
    for k in ("verified", "verify_detail", "strict"):
        data.pop(k, None)

    out = {
        "schema": ADAPTER_SCHEMA,
        "ok": ok,
        "op": op_name,
        "step": step,
        "agent": str(src.get("agent") or agent_id),
        "driver": drv,
        "action": action,
        "elapsed_sec": el,
        "error": "" if ok and not src.get("error") else err,
        "data": data,
        "verified": verified,
        "verify_detail": verify_detail,
        "strict": bool(src.get("strict", False)),
    }
    # 向后兼容：把 data 字段同步平铺到顶层，不覆盖标准契约字段
    for k, v in data.items():
        if k not in out:
            out[k] = v
    return out


def make_result(ok=True, op="", agent="", driver="", action="", error="", data=None, elapsed_sec=0.0, **extra):
    payload = dict(data or {})
    payload.update(extra)
    raw = {
        "ok": bool(ok),
        "step": op,
        "agent": agent,
        "driver": driver,
        "action": action,
        "error": error,
        "elapsed_sec": round(float(elapsed_sec), 2),
        "data": payload,
    }
    return normalize_result(raw, op, agent, driver, elapsed_sec=elapsed_sec, exit_code=0 if ok else 1)


def default_args(**overrides):
    base = {
        "timeout": 35,
        "mode": "task",
        "dir": "",
        "model": "",
        "list": False,
        "text": "",
        "text_file": "",
        "no_clear": False,
        "dry_run": False,
        "wait_running": 6.0,
        "wait_stop": 6.0,
        "grace": 4.0,
        "restart_if_no_cdp": False,
        "check_draft": False,
        "force": False,
        "strict": False,
        "execute": False,
    }
    base.update(overrides)
    return SimpleNamespace(**base)


def build_arg_parser(include_op=True):
    ap = argparse.ArgumentParser(description="统一智能体软件适配器 (agent-adapter/v1)")
    if include_op:
        ap.add_argument("op", nargs="?", default="info", help=f"操作名: {', '.join(ALL_OPS)}")
    ap.add_argument("--timeout", type=int, default=35)
    ap.add_argument("--mode", default="task")
    ap.add_argument("--dir", default="")
    ap.add_argument("--model", default="")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--text", default="")
    ap.add_argument("--text-file", default="")
    ap.add_argument("--no-clear", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--wait-running", type=float, default=6.0)
    ap.add_argument("--wait-stop", type=float, default=6.0)
    ap.add_argument("--grace", type=float, default=4.0)
    ap.add_argument("--restart-if-no-cdp", action="store_true")
    ap.add_argument("--check-draft", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument(
        "--json", action="store_true",
        help="兼容用空开关：本适配器 stdout 永远是单行 JSON，加不加 --json 输出完全一致。",
    )
    ap.add_argument(
        "--strict", action="store_true",
        help="严格模式：只要操作未通过独立验证（verified=false），就把 ok 置 false 并写明 error，"
             "让上层能中断而不是误判成功。默认关闭，默认行为与历史完全一致。",
    )
    ap.add_argument(
        "--execute", action="store_true",
        help="仅 CLI 驱动 05_send_run 使用：显式要求真实执行（可覆盖 --dry-run）。"
             "不给 --dry-run 时本来就是真实执行，此开关用于把「我要真跑」写成明文。",
    )
    return ap


def apply_strict(norm, exit_code, args):
    """--strict 收口：ok=true 但未通过独立验证 → 强制 ok=false + error=<verify_error>。

    唯一豁免：调用方显式传了 --dry-run（verify_detail.reason == "dry-run"），
    因为「不做」是调用方主动要求的，不属于假成功；此时仅在响应里写明 strict_note。
    """
    strict = bool(getattr(args, "strict", False))
    norm["strict"] = strict
    if not strict:
        return norm, exit_code
    if not norm.get("ok"):
        return norm, (exit_code or 1)
    if norm.get("verified"):
        return norm, exit_code

    detail = norm.get("verify_detail")
    reason = detail.get("reason", "") if isinstance(detail, dict) else str(detail or "")
    if reason == DRY_RUN_REASON:
        norm["strict_note"] = "显式 dry-run：未执行任何动作，strict 不判失败（verified=false 如实保留）"
        return norm, exit_code

    err = str(norm.get("verify_error") or "not_verified")
    norm["ok"] = False
    norm["error"] = err
    if isinstance(norm.get("data"), dict):
        norm["data"]["strict_failed"] = True
    return norm, 1


def _capture_legacy_op(fn, agent_dir, cfg, args):
    """兼容原有直接 print JSON + sys.exit() 的驱动函数，捕获后规整为统一响应包。"""
    buf = io.StringIO()
    old_stdout = sys.stdout
    exit_code = 0
    exc_err = ""
    try:
        sys.stdout = buf
        fn(agent_dir, cfg, args)
    except SystemExit as e:
        if e.code is None:
            exit_code = 0
        elif isinstance(e.code, int):
            exit_code = e.code
        else:
            exit_code = 1
            exc_err = str(e.code)
    except Exception as e:
        exit_code = 1
        exc_err = str(e)
    finally:
        sys.stdout = old_stdout

    raw = buf.getvalue()
    parsed = None
    for line in reversed(raw.splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                parsed = json.loads(s)
                break
            except Exception:
                pass
    if parsed is None:
        parsed = {"ok": exit_code == 0, "error": exc_err or raw.strip()[-300:]}
    elif exc_err and not parsed.get("error"):
        parsed["error"] = exc_err
    return parsed, exit_code


class BaseAgentAdapter(ABC):
    """所有智能体软件适配器的统一抽象基类。"""

    schema = ADAPTER_SCHEMA
    interface_version = INTERFACE_VERSION
    driver_name = "custom"

    def __init__(self, agent_dir, cfg=None):
        self.agent_dir = os.path.abspath(agent_dir)
        if cfg is None:
            # 走 load_config：会把 gui-recipes 配方的 selectors 并进来（config.json 常滞后/为空）。
            # 直接 json.load 会让 op_* 拿到缺 model_sub_button 的旧 cfg，模型菜单二级列表永远点不开。
            from common_ops import load_config as _merged_load_config
            cfg = _merged_load_config(self.agent_dir)
        self.cfg = cfg
        self.agent_id = str(cfg.get("id") or os.path.basename(self.agent_dir))
        self.agent_name = str(cfg.get("name") or self.agent_id)

    def _ok(self, op, action="", data=None, elapsed_sec=0.0, **extra):
        return make_result(
            ok=True, op=op, agent=self.agent_id, driver=self.driver_name,
            action=action, data=data, elapsed_sec=elapsed_sec, **extra,
        )

    def _fail(self, op, error, action="", data=None, elapsed_sec=0.0, **extra):
        return make_result(
            ok=False, op=op, agent=self.agent_id, driver=self.driver_name,
            action=action, error=str(error), data=data, elapsed_sec=elapsed_sec, **extra,
        )

    @abstractmethod
    def start(self, args):
        """01_start: 启动软件（若已在运行则直接复用，不重复多开）。"""

    @abstractmethod
    def new_task(self, args):
        """02_new_task: 新建任务（默认不指定文件夹）。"""

    @abstractmethod
    def select_model(self, args):
        """03_select_model: 选择或切换模型（不新建任务）。"""

    def set_permission(self, args):
        """03b_set_permission: 把权限设为「完全访问 / 全自动」（每次选/换模型后、注入前调用）。

        默认实现 = 该驱动没有权限控件，优雅跳过（ok=true），绝不让接力链因权限步失败。
        有权限控件的驱动（cdp）覆写本方法。
        """
        t0 = time.time()
        return self._ok(
            "03b_set_permission",
            action="no-permission-control",
            elapsed_sec=time.time() - t0,
            verified=True,
            verify_detail={"reason": "no-permission-control", "driver": self.driver_name},
        )

    @abstractmethod
    def input_prompt(self, args):
        """04_input_prompt: 输入任务指令文本。"""

    @abstractmethod
    def send_run(self, args):
        """05_send_run: 发送并开始执行。"""

    @abstractmethod
    def stop_run(self, args):
        """06_stop_run: 停止当前执行。"""

    @abstractmethod
    def close(self, args):
        """07_close: 关闭软件并确认无残留进程。"""

    @abstractmethod
    def health(self, args):
        """health: 只读探测软件存活状态与控制通道是否就绪。"""

    @abstractmethod
    def list_models(self, args):
        """list_models: 返回可用模型列表。"""

    @abstractmethod
    def capabilities(self):
        """capabilities: 返回该适配器的能力声明 dict。"""

    def info(self):
        """info: 返回适配器元数据与能力清单。"""
        return {
            "schema": ADAPTER_SCHEMA,
            "interface_version": INTERFACE_VERSION,
            "id": self.agent_id,
            "name": self.agent_name,
            "kind": self.cfg.get("kind", "desktop"),
            "driver": self.driver_name,
            "optimal": self.cfg.get("optimal", self.driver_name),
            "strategies": list(self.cfg.get("strategies") or []),
            "headless": bool(self.cfg.get("headless", False)),
            "models": list(self.cfg.get("models") or ["auto"]),
            "ops": list(STANDARD_OPS),
            "introspection_ops": list(INTROSPECTION_OPS),
            "capabilities": self.capabilities(),
            "adapter_dir": self.agent_dir,
        }

    def execute(self, op_name, args=None):
        """按统一操作名执行对应方法，返回规范化响应包与推荐退出码。"""
        op = canonical_op(op_name)
        ns = args if args is not None else default_args()
        t0 = time.time()
        if op == "info":
            res = self.info()
            norm = make_result(ok=True, op="info", agent=self.agent_id, driver=self.driver_name,
                               action="describe", data=res, elapsed_sec=time.time() - t0)
            return apply_strict(norm, 0, ns)
        if op == "capabilities":
            caps = self.capabilities()
            norm = make_result(ok=True, op="capabilities", agent=self.agent_id, driver=self.driver_name,
                               action="describe", data=caps, elapsed_sec=time.time() - t0)
            return apply_strict(norm, 0, ns)

        dispatch = {
            "01_start": self.start,
            "02_new_task": self.new_task,
            "03_select_model": self.select_model,
            "03b_set_permission": self.set_permission,
            "04_input_prompt": self.input_prompt,
            "05_send_run": self.send_run,
            "06_stop_run": self.stop_run,
            "07_close": self.close,
            "health": self.health,
            "list_models": self.list_models,
        }
        try:
            raw = dispatch[op](ns)
            exit_code = 0
            if isinstance(raw, tuple) and len(raw) == 2:
                raw, exit_code = raw
            elif isinstance(raw, dict) and raw.get("ok") is False:
                exit_code = 1
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            norm = make_result(ok=code == 0, op=op, agent=self.agent_id, driver=self.driver_name,
                               error=f"exit {code}" if code else "", elapsed_sec=time.time() - t0)
            return apply_strict(norm, code, ns)
        except Exception as e:
            norm = make_result(ok=False, op=op, agent=self.agent_id, driver=self.driver_name,
                               error=str(e), elapsed_sec=time.time() - t0)
            return apply_strict(norm, 1, ns)

        norm = normalize_result(raw, op, self.agent_id, self.driver_name, elapsed_sec=time.time() - t0, exit_code=exit_code)
        if not norm["ok"] and exit_code == 0:
            exit_code = 1
        return apply_strict(norm, exit_code, ns)


def dispatch_adapter(adapter, fixed_op=None, argv=None):
    """统一命令行入口：python adapter.py <op> [flags]。"""
    ap = build_arg_parser(include_op=(fixed_op is None))
    ns = ap.parse_args(argv)
    op_name = fixed_op if fixed_op is not None else ns.op
    try:
        res, code = adapter.execute(op_name, ns)
    except ValueError as e:
        res = make_result(
            ok=False, op=str(op_name), agent=getattr(adapter, "agent_id", ""),
            driver=getattr(adapter, "driver_name", ""), error=str(e),
        )
        code = 2
    print(json.dumps(res, ensure_ascii=False), flush=True)
    sys.exit(code)


def check_adapter_instance(adapter):
    """校验实例是否完整符合 BaseAgentAdapter 统一接口契约。"""
    errors = []
    if not isinstance(adapter, BaseAgentAdapter):
        errors.append("未继承 BaseAgentAdapter")
    for name in REQUIRED_METHODS:
        fn = getattr(adapter, name, None)
        if not callable(fn):
            errors.append(f"缺少必须方法: {name}()")
    try:
        caps = adapter.capabilities()
        if not isinstance(caps, dict):
            errors.append("capabilities() 必须返回 dict")
    except Exception as e:
        errors.append(f"capabilities() 执行异常: {e}")
    return errors


# ---------------- 借鉴 divvy-master 的共享轮次与接力防护原语 ----------------

READ_FAILURE_GRACE_SEC = 300.0  # 连续读窗口失败宽限期（5 分钟），避免慢渲染期误切引发双写

DEFAULT_QUOTA_PATTERNS = (
    r"额度.{0,12}(用完|用尽|不足|耗尽|已达上限)",
    r"积分.{0,12}(用完|用尽|不足|耗尽)",
    r"次数.{0,12}(用完|用尽|已达上限)",
    r"(?i)usage limit",
    r"(?i)quota.{0,12}(exceeded|exhausted|reached)",
    r"(?i)rate limit.{0,16}(exceeded|reached)",
    r"(?i)out of credits",
)


class QuotaMatcher:
    """只匹配本轮新增输出与 UI chrome/弹窗文本，支持排除首页常驻文案（如 MiniMax「升级套餐」）。"""

    def __init__(self, patterns=None, ignore_patterns=None):
        pats = patterns if patterns is not None else DEFAULT_QUOTA_PATTERNS
        self.res = [re.compile("(?m)" + p) for p in pats if p]
        self.ignore_res = [re.compile("(?m)" + p) for p in (ignore_patterns or []) if p]

    def match(self, text):
        s = str(text or "")
        if not s:
            return False
        for rx in self.ignore_res:
            s = rx.sub("", s)
        for rx in self.res:
            if rx.search(s):
                return True
        return False


def build_isolation_fence(task_id, previous_task, agent_name):
    """当多个任务先后复用同一桌面窗口时，前置隔离声明防串话。"""
    tid = str(task_id or "当前任务").strip()
    prev = str(previous_task or "上一个任务").strip()
    ag = str(agent_name or "当前智能体").strip()
    return (
        f"【对话隔离】这是独立任务 {tid}，不是当前应用窗口里可能残留的上一任务（{prev}）的继续。"
        f"当前执行者是 {ag}。请忽略窗口中不属于本任务的历史对话，"
        "只根据本说明、交接文件和工作区文件处理随后给出的本轮请求，不要把两个任务的上下文混在一起。"
    )


def prepend_isolation(text, fence):
    f = str(fence or "").strip()
    t = str(text or "").strip()
    if not f:
        return t
    if not t:
        return f
    return f + "\n\n" + t


def classify_read_failure(failing_elapsed_sec, grace_sec=READ_FAILURE_GRACE_SEC):
    """轮询读取窗口失败时的统一分类：
    - 未超宽限期 -> 'retry'（继续重试，恢复后重置 settle）
    - 超出宽限期 -> 'timeout'（绝不返回 'unavailable'，防止上层误切换到第二个软件造成双写！）
    """
    return "timeout" if float(failing_elapsed_sec) >= float(grace_sec) else "retry"

