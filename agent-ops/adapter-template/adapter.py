# -*- coding: utf-8 -*-
"""自定义桌面智能体适配器模板（遵循 agent-adapter/v1 统一接口契约）。

使用方式：
  1. 继承 BaseAgentAdapter（或直接继承 CdpAgentAdapter / UiaAgentAdapter / CliAgentAdapter 覆写差异步骤）
  2. 实现下面 10 个标准方法
  3. 运行 `node agent-ops/register_adapter.js register <id>` 校验并注册到系统
     注册后会自动写入 registry.json / agent-control-profiles.json / _scan/agents_catalog.js，
     立即出现在接力台并可加入接力队列与监控队列。
"""
import os
import sys
import time

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
sys.path.insert(0, RUNTIME_DIR)

from adapter_base import BaseAgentAdapter, STANDARD_OPS, dispatch_adapter


class Adapter(BaseAgentAdapter):
    driver_name = "custom"

    def start(self, args):
        """01_start: 启动软件；若已在运行则直接复用，避免重复多开。"""
        t0 = time.time()
        return self._ok("01_start", action="custom-start", elapsed_sec=time.time() - t0)

    def new_task(self, args):
        """02_new_task: 新建任务（默认不指定文件夹）。"""
        t0 = time.time()
        return self._ok("02_new_task", action="custom-new-task", elapsed_sec=time.time() - t0)

    def select_model(self, args):
        """03_select_model: 选择或切换模型（不新建任务）。"""
        t0 = time.time()
        want = (getattr(args, "model", "") or "").strip() or (self.cfg.get("models") or ["auto"])[0]
        return self._ok("03_select_model", action="custom-select-model",
                        elapsed_sec=time.time() - t0, after_model=want)

    def input_prompt(self, args):
        """04_input_prompt: 输入任务指令（支持 args.text 或 args.text_file）。"""
        t0 = time.time()
        text = getattr(args, "text", "") or ""
        tfile = getattr(args, "text_file", "") or ""
        if tfile and os.path.exists(tfile):
            with open(tfile, "r", encoding="utf-8-sig") as f:
                text = f.read()
        if not text.strip():
            return self._fail("04_input_prompt", "输入文本不能为空", elapsed_sec=time.time() - t0)
        return self._ok("04_input_prompt", action="custom-input",
                        elapsed_sec=time.time() - t0, length=len(text), verified=True)

    def send_run(self, args):
        """05_send_run: 发送并开始执行（args.dry_run=True 时仅模拟不真发）。"""
        t0 = time.time()
        mode = "dry-run" if getattr(args, "dry_run", False) else "live"
        return self._ok("05_send_run", action=f"custom-send-{mode}",
                        elapsed_sec=time.time() - t0, running_detected=True)

    def stop_run(self, args):
        """06_stop_run: 停止当前任务执行。"""
        t0 = time.time()
        return self._ok("06_stop_run", action="custom-stop",
                        elapsed_sec=time.time() - t0, stopped_verified=True)

    def close(self, args):
        """07_close: 关闭软件并确认无残留进程。"""
        t0 = time.time()
        return self._ok("07_close", action="custom-close",
                        elapsed_sec=time.time() - t0, remaining_pids=[])

    def health(self, args):
        """health: 只读探测软件是否已安装、是否在运行、控制通道是否就绪。"""
        t0 = time.time()
        exe = self.cfg.get("exe", "")
        return self._ok("health", action="probed", elapsed_sec=time.time() - t0,
                        exe=exe, exe_exists=bool(exe and os.path.exists(exe)),
                        running=False, ready=True)

    def list_models(self, args):
        """list_models: 返回可用模型清单。"""
        t0 = time.time()
        return self._ok("list_models", action="listed", elapsed_sec=time.time() - t0,
                        models=list(self.cfg.get("models") or ["auto"]))

    def capabilities(self):
        """capabilities: 声明本适配器支持的通道与能力。"""
        return {
            "driver": self.driver_name,
            "headless": bool(self.cfg.get("headless", False)),
            "ops": list(STANDARD_OPS),
            "fallback_chain": list(self.cfg.get("strategies") or ["custom", "manual"]),
            "supports_new_task": True,
            "supports_model_swap": True,
            "supports_stop": True,
            "supports_cdp": False,
            "supports_uia": False,
        }


if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR))
