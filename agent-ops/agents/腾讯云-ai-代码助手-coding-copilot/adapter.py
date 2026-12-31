# -*- coding: utf-8 -*-
"""腾讯云 AI 代码助手 (Coding Copilot) — 统一适配器入口（agent-adapter/v1，最优通道：cdp）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import dispatch_adapter
from builtin_adapters import CdpAgentAdapter


class Adapter(CdpAgentAdapter):
    pass


if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR))
