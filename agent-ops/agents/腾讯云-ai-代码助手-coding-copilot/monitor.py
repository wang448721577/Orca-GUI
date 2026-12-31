# -*- coding: utf-8 -*-
"""腾讯云 AI 代码助手 (Coding Copilot) — 独立监控程序进程（按序监控 01→07，最优通道：cdp）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

import monitor_agent

if __name__ == "__main__":
    monitor_agent.run_monitor(AGENT_DIR)
