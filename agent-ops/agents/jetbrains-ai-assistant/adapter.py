# -*- coding: utf-8 -*-
"""JetBrains AI Assistant — 统一适配器入口（agent-adapter/v1，最优通道：uia）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import dispatch_adapter
from builtin_adapters import UiaAgentAdapter


class Adapter(UiaAgentAdapter):
    pass


if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR))
