# -*- coding: utf-8 -*-
"""JetBrains AI Assistant — 04_input_prompt（通过统一适配器 adapter.py 调用，最优通道：uia）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import dispatch_adapter
from adapter import Adapter

if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR), fixed_op="04_input_prompt")
