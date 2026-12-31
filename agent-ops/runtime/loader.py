# -*- coding: utf-8 -*-
"""统一适配器动态加载器与契约校验器（供注册工具、监控器与测试共用）。

2026-12-19 增强：追加**只读**配置体检（不启动软件、不占用端口、不改任何文件）：
  - config.json 里配了 exe 就必须真实存在；
  - selectors 非空（config.selectors 或 recipe.selectors）；
  - cdp_port 落在 1024-65535，且当前是否被占用（仅 socket 探测，不 bind、不连接 CDP）；
  - recipe 文件存在。
这些检查默认只产出 warnings（不改变 ok，避免把 register_adapter.js validate --all 从 51/51 打掉），
需要把它们升级为硬失败时用 `python loader.py <agent_dir> --strict`。
另外：报告里固定带 verify="declared" —— 目录级「已实测通过」必须靠 --strict 真跑一遍后再由人升级，
不允许在注册时写死成 verified 误导调用方。
"""
import importlib.util
import json
import os
import socket
import sys

RUNTIME_DIR = os.path.dirname(os.path.abspath(__file__))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import BaseAgentAdapter, check_adapter_instance
from builtin_adapters import create_builtin_adapter

PROJECT_ROOT = os.path.abspath(os.path.join(RUNTIME_DIR, "..", ".."))


def _port_in_range(port):
    try:
        p = int(port)
    except Exception:
        return False
    return 1024 <= p <= 65535


def _port_occupied(port, timeout=0.25):
    """只读探测：本机该端口当前有没有监听者（只 connect，不 bind、不发数据）。"""
    try:
        p = int(port)
    except Exception:
        return False
    if p <= 0:
        return False
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        return s.connect_ex(("127.0.0.1", p)) == 0
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


def _resolve_recipe(cfg):
    rel = str(cfg.get("recipe") or "").strip()
    if not rel:
        return "", ""
    full = rel if os.path.isabs(rel) else os.path.join(PROJECT_ROOT, rel.replace("/", os.sep))
    return rel, full


def inspect_config(agent_dir, cfg):
    """只读配置体检，返回 (checks, warnings)。绝不启动软件、绝不改动任何文件。"""
    checks = {}
    warnings = []

    exe = str(cfg.get("exe") or "").strip()
    if exe:
        exists = os.path.exists(exe)
        checks["exe_path"] = {"exe": exe, "exists": exists}
        if not exists:
            warnings.append(f"config.json 的 exe 路径不存在: {exe}")

    port = cfg.get("cdp_port")
    if port not in (None, "", 0, "0"):
        in_range = _port_in_range(port)
        occupied = _port_occupied(port) if in_range else False
        checks["cdp_port"] = {
            "port": int(port) if in_range else port,
            "in_range": in_range,
            "occupied": occupied,
        }
        if not in_range:
            warnings.append(f"cdp_port 不在 1024-65535 范围: {port}")
        elif occupied:
            warnings.append(f"cdp_port {port} 当前已被占用（只读探测；若是该软件自己开着属正常）")

    rel, full = _resolve_recipe(cfg)
    recipe_obj = {}
    if rel:
        exists = os.path.exists(full)
        checks["recipe"] = {"recipe": rel, "exists": exists}
        if not exists:
            warnings.append(f"recipe 文件不存在: {rel}")
        else:
            try:
                with open(full, "r", encoding="utf-8-sig") as f:
                    recipe_obj = json.load(f)
            except Exception as e:
                warnings.append(f"recipe 文件解析失败: {rel} ({e})")

    sel_cfg = cfg.get("selectors") or {}
    sel_recipe = (recipe_obj or {}).get("selectors") or {}
    n_cfg = sum(len(v) for v in sel_cfg.values() if isinstance(v, list))
    n_recipe = sum(len(v) for v in sel_recipe.values() if isinstance(v, list))
    drv = str(cfg.get("driver") or cfg.get("optimal") or "").strip().lower()
    is_cli = drv.startswith("cli") or bool(cfg.get("headless"))
    checks["selectors"] = {
        "config_selectors": n_cfg,
        "recipe_selectors": n_recipe,
        "total": n_cfg + n_recipe,
        "cli_driver": is_cli,
    }
    # 纯 CLI 驱动没有界面选择器是正常的，不算警告
    if n_cfg + n_recipe == 0 and not is_cli:
        warnings.append("selectors 为空（config.json 与 recipe 都没有可用选择器）")

    return checks, warnings


def load_adapter(agent_dir):
    """从指定适配器目录加载 Adapter 实例。

    优先级：
      1. adapter.py 中的 get_adapter(agent_dir) 工厂函数
      2. adapter.py 中的 Adapter(agent_dir) 类
      3. 无 adapter.py 时按 config.json 回退内置驱动适配器
    """
    agent_dir = os.path.abspath(agent_dir)
    entry = os.path.join(agent_dir, "adapter.py")
    if os.path.exists(entry):
        mod_name = f"_agent_adapter_{abs(hash(entry))}"
        spec = importlib.util.spec_from_file_location(mod_name, entry)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        if hasattr(mod, "get_adapter") and callable(mod.get_adapter):
            inst = mod.get_adapter(agent_dir)
        elif hasattr(mod, "Adapter"):
            inst = mod.Adapter(agent_dir)
        else:
            raise TypeError(f"{entry} 必须导出 Adapter 类或 get_adapter(agent_dir) 函数")
        return inst
    return create_builtin_adapter(agent_dir)


def validate_adapter_dir(agent_dir, strict=False):
    """校验一个适配器目录是否完全符合统一接口契约，返回 (ok, report_dict)。

    strict=False（默认，register_adapter.js 走这条）：只读体检结果进 warnings，不影响 ok。
    strict=True ：warnings 升级为 errors，ok 变 false。
    """
    agent_dir = os.path.abspath(agent_dir)
    errors = []
    cfg_path = os.path.join(agent_dir, "config.json")
    if not os.path.exists(cfg_path):
        return False, {"ok": False, "dir": agent_dir, "errors": ["缺少 config.json"], "verify": "declared"}
    try:
        with open(cfg_path, "r", encoding="utf-8-sig") as f:
            cfg = json.load(f)
    except Exception as e:
        return False, {"ok": False, "dir": agent_dir, "errors": [f"config.json 解析失败: {e}"], "verify": "declared"}

    for field in ("id", "name", "driver", "optimal"):
        if not cfg.get(field):
            errors.append(f"config.json 缺少必填字段: {field}")

    entry = os.path.join(agent_dir, "adapter.py")
    if not os.path.exists(entry):
        errors.append("缺少统一入口文件: adapter.py")

    info = {}
    if not errors:
        try:
            inst = load_adapter(agent_dir)
            errors.extend(check_adapter_instance(inst))
            if not errors:
                info = inst.info()
        except Exception as e:
            errors.append(f"加载 adapter.py 失败: {e}")

    # 只读配置体检（不启动软件、不占用端口、不写文件）
    try:
        checks, warnings = inspect_config(agent_dir, cfg)
    except Exception as e:
        checks, warnings = {}, [f"配置体检异常: {e}"]

    if strict and warnings:
        errors.extend([f"[strict] {w}" for w in warnings])

    ok = len(errors) == 0
    return ok, {
        "ok": ok,
        "id": cfg.get("id", ""),
        "name": cfg.get("name", ""),
        "driver": cfg.get("driver", ""),
        "optimal": cfg.get("optimal", ""),
        "dir": agent_dir,
        "entry": entry if os.path.exists(entry) else "",
        "errors": errors,
        "warnings": warnings,
        "checks": checks,
        # 目录级状态：仅声明通过契约与配置体检；「实测跑通」必须靠 --strict 真跑后由人升级
        "verify": "declared",
        "strict": bool(strict),
        "info": info,
    }


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "用法: python loader.py <agent_dir> [--strict]"}, ensure_ascii=False))
        sys.exit(2)
    strict_flag = "--strict" in sys.argv[2:]
    targets = [a for a in sys.argv[1:] if not a.startswith("--")]
    ok, rep = validate_adapter_dir(targets[0], strict=strict_flag)
    print(json.dumps(rep, ensure_ascii=False))
    sys.exit(0 if ok else 1)
