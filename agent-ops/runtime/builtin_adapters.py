# -*- coding: utf-8 -*-
"""内置三类统一适配器实现（CLI / CDP+UIA降级 / UIA），均严格实现 BaseAgentAdapter。"""
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from adapter_base import (
    BaseAgentAdapter, STANDARD_OPS, _capture_legacy_op, default_args,
)
from common_ops import (
    cdp_ready, collect_dialog_texts, find_uia_window, list_pids,
    load_state, probe_desktop_access, resolve_cli_exe,
)
import cli_ops
import cdp_ops
import uia_ops


def _exe_present(path_or_cmd):
    if not path_or_cmd:
        return False
    if os.path.isabs(path_or_cmd):
        return os.path.exists(path_or_cmd)
    return shutil.which(path_or_cmd) is not None


class CliAgentAdapter(BaseAgentAdapter):
    """无头 CLI 智能体适配器（claude-code / codex-cli / opencode / hermes / cline / copilot 等）。"""

    driver_name = "cli"

    def _run_legacy(self, fn, args):
        return _capture_legacy_op(fn, self.agent_dir, self.cfg, args)

    def start(self, args):
        return self._run_legacy(cli_ops.op_start, args)

    def new_task(self, args):
        return self._run_legacy(cli_ops.op_new_task, args)

    def select_model(self, args):
        return self._run_legacy(cli_ops.op_select_model, args)

    def input_prompt(self, args):
        return self._run_legacy(cli_ops.op_input_prompt, args)

    def send_run(self, args):
        return self._run_legacy(cli_ops.op_send_run, args)

    def stop_run(self, args):
        return self._run_legacy(cli_ops.op_stop_run, args)

    def close(self, args):
        return self._run_legacy(cli_ops.op_close, args)

    def health(self, args):
        t0 = time.time()
        exe = resolve_cli_exe(self.cfg.get("launch", "")) or self.cfg.get("exe", "")
        exists = _exe_present(exe)
        st = load_state(self.agent_dir)
        active_pid = int(st.get("active_pid") or 0)
        return self._ok(
            "health",
            action="probed",
            elapsed_sec=time.time() - t0,
            exe=exe,
            exe_exists=exists,
            running=bool(active_pid),
            active_pid=active_pid,
            ready=exists,
        )

    def list_models(self, args):
        t0 = time.time()
        models = list(self.cfg.get("models") or ["auto"])
        st = load_state(self.agent_dir)
        return self._ok(
            "list_models",
            action="listed",
            elapsed_sec=time.time() - t0,
            current_model=st.get("model", ""),
            models=models,
        )

    def capabilities(self):
        return {
            "driver": "cli",
            "headless": True,
            "ops": list(STANDARD_OPS),
            "fallback_chain": list(self.cfg.get("strategies") or ["cli", "manual"]),
            "supports_new_task": True,
            "supports_model_swap": True,
            "supports_stop": True,
            "supports_permission": False,
            "supports_cdp": False,
            "supports_uia": False,
        }


class CdpAgentAdapter(BaseAgentAdapter):
    """Electron/Chromium 桌面软件与 IDE 统一适配器（CDP DOM 优先 + UIA 自动降级）。"""

    driver_name = "cdp"

    def _run_legacy(self, fn, args):
        return _capture_legacy_op(fn, self.agent_dir, self.cfg, args)

    def start(self, args):
        return self._run_legacy(cdp_ops.op_start, args)

    def new_task(self, args):
        return self._run_legacy(cdp_ops.op_new_task, args)

    def select_model(self, args):
        return self._run_legacy(cdp_ops.op_select_model, args)

    def set_permission(self, args):
        return self._run_legacy(cdp_ops.op_set_permission, args)

    def input_prompt(self, args):
        return self._run_legacy(cdp_ops.op_input_prompt, args)

    def send_run(self, args):
        return self._run_legacy(cdp_ops.op_send_run, args)

    def stop_run(self, args):
        return self._run_legacy(cdp_ops.op_stop_run, args)

    def close(self, args):
        return self._run_legacy(cdp_ops.op_close, args)

    def health(self, args):
        t0 = time.time()
        exe = self.cfg.get("exe", "")
        proc_name = self.cfg.get("gui_process", "") or os.path.basename(exe)
        port = int(self.cfg.get("cdp_port") or 0)
        pids = list_pids(proc_name) if proc_name else []
        cdp_up = cdp_ready(port, timeout=0.6) if port > 0 else False
        dacc = probe_desktop_access()
        return self._ok(
            "health",
            action="probed",
            elapsed_sec=time.time() - t0,
            exe=exe,
            exe_exists=_exe_present(exe),
            process=proc_name,
            pids=pids,
            running=bool(pids),
            cdp_port=port,
            cdp_ready=cdp_up,
            desktop_access=dacc,
            ready=(_exe_present(exe) or bool(pids) or cdp_up) and not dacc.get("blocks"),
        )

    def list_models(self, args):
        t0 = time.time()
        port = int(self.cfg.get("cdp_port") or 0)
        if port > 0 and cdp_ready(port, timeout=0.6):
            raw, code = self._run_legacy(cdp_ops.op_select_model, default_args(list=True, model=""))
            if code == 0 and raw.get("available_models"):
                models = list(raw.get("available_models"))
                return self._ok(
                    "list_models",
                    action="listed-live-cdp",
                    elapsed_sec=time.time() - t0,
                    current_model=raw.get("current_model", ""),
                    models=models,
                )
        st = load_state(self.agent_dir)
        models = list(st.get("live_models") or self.cfg.get("models") or ["auto"])
        return self._ok(
            "list_models",
            action="listed",
            elapsed_sec=time.time() - t0,
            current_model=st.get("last_model", st.get("model", "")),
            models=models,
        )

    def capabilities(self):
        return {
            "driver": "cdp",
            "headless": False,
            "ops": list(STANDARD_OPS),
            "fallback_chain": list(self.cfg.get("strategies") or ["cdp", "uia", "ocr", "manual"]),
            "supports_new_task": True,
            "supports_model_swap": True,
            "supports_stop": True,
            "supports_permission": True,
            "supports_cdp": int(self.cfg.get("cdp_port") or 0) > 0,
            "supports_uia": True,
        }


class UiaAgentAdapter(BaseAgentAdapter):
    """原生桌面软件统一适配器（Windows UIA 控件树 + 快捷键 + 剪贴板粘贴）。"""

    driver_name = "uia"

    def _run_legacy(self, fn, args):
        return _capture_legacy_op(fn, self.agent_dir, self.cfg, args)

    def start(self, args):
        return self._run_legacy(uia_ops.op_start, args)

    def new_task(self, args):
        return self._run_legacy(uia_ops.op_new_task, args)

    def select_model(self, args):
        return self._run_legacy(uia_ops.op_select_model, args)

    def input_prompt(self, args):
        return self._run_legacy(uia_ops.op_input_prompt, args)

    def send_run(self, args):
        return self._run_legacy(uia_ops.op_send_run, args)

    def stop_run(self, args):
        return self._run_legacy(uia_ops.op_stop_run, args)

    def close(self, args):
        return self._run_legacy(uia_ops.op_close, args)

    def health(self, args):
        t0 = time.time()
        exe = self.cfg.get("exe", "")
        proc_name = self.cfg.get("gui_process", "") or os.path.basename(exe)
        pids = list_pids(proc_name) if proc_name else []
        win_title = ""
        dialog_text = ""
        if pids:
            try:
                w = find_uia_window(proc_name, timeout=1.5)
                if w:
                    win_title = w.window_text() or ""
                    dialog_text = collect_dialog_texts(w.handle, w.process_id())[:400]
            except Exception:
                win_title = ""
        dacc = probe_desktop_access()
        return self._ok(
            "health",
            action="probed",
            elapsed_sec=time.time() - t0,
            exe=exe,
            exe_exists=_exe_present(exe),
            process=proc_name,
            pids=pids,
            running=bool(pids),
            window_title=win_title,
            dialog_text=dialog_text,
            desktop_access=dacc,
            ready=(_exe_present(exe) or bool(pids)) and not dacc.get("blocks"),
        )

    def list_models(self, args):
        t0 = time.time()
        st = load_state(self.agent_dir)
        models = list(self.cfg.get("models") or ["auto"])
        return self._ok(
            "list_models",
            action="listed",
            elapsed_sec=time.time() - t0,
            current_model=st.get("model", ""),
            models=models,
        )

    def capabilities(self):
        return {
            "driver": "uia",
            "headless": False,
            "ops": list(STANDARD_OPS),
            "fallback_chain": list(self.cfg.get("strategies") or ["uia", "ocr", "manual"]),
            "supports_new_task": True,
            "supports_model_swap": True,
            "supports_stop": True,
            "supports_permission": False,
            "supports_cdp": False,
            "supports_uia": True,
        }


BUILTIN_ADAPTER_MAP = {
    "cli": CliAgentAdapter,
    "cli_ops": CliAgentAdapter,
    "cdp": CdpAgentAdapter,
    "cdp_ops": CdpAgentAdapter,
    "uia": UiaAgentAdapter,
    "uia_ops": UiaAgentAdapter,
}


def create_builtin_adapter(agent_dir, cfg=None):
    """根据 config.json 的 driver / optimal 自动实例化内置适配器。"""
    if cfg is None:
        from common_ops import load_config as _merged_load_config
        cfg = _merged_load_config(agent_dir)
    drv = str(cfg.get("driver") or cfg.get("optimal") or "uia").strip().lower()
    cls = BUILTIN_ADAPTER_MAP.get(drv, UiaAgentAdapter)
    return cls(agent_dir, cfg=cfg)
