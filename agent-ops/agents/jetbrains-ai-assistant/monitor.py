# -*- coding: utf-8 -*-
"""JetBrains AI Assistant — 独立监控程序进程（按序监控 01→07，最优通道：uia）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

import monitor_agent

if __name__ == "__main__":
    monitor_agent.run_monitor(AGENT_DIR)
