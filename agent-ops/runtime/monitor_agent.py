# -*- coding: utf-8 -*-
"""统一监控程序进程：可独立监控并调度任意 agent-ops/agents/<id>/ 下的全部 7 个操作进程。"""
import argparse
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common_ops import cdp_ready, list_pids, load_config


def run_monitored_step(agent_dir, cfg, step_name, script_name, sargs, timeout_sec, log_file):
    adapter_entry = os.path.join(agent_dir, "adapter.py")
    if os.path.exists(adapter_entry):
        op_name = "03_select_model" if step_name == "03_swap_model" else (
            "07_close" if step_name == "07_close_cleanup" else script_name[:-3] if script_name.endswith(".py") else script_name
        )
        cmd = [sys.executable, adapter_entry, op_name] + sargs
    else:
        cmd = [sys.executable, os.path.join(agent_dir, script_name)] + sargs
    t0 = time.time()
    proc = subprocess.Popen(
        cmd,
        cwd=agent_dir,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    hbs = 0
    timed_out = False
    port = int(cfg.get("cdp_port") or 0)
    pname = cfg.get("gui_process", "")
    while proc.poll() is None:
        hbs += 1
        elapsed = time.time() - t0
        hb = {
            "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
            "ev": "heartbeat",
            "step": step_name,
            "child_pid": proc.pid,
            "t": round(elapsed, 2),
            "target_pids": len(list_pids(pname)) if pname else 0,
            "cdp_up": cdp_ready(port, timeout=0.3) if port > 0 else False,
        }
        with open(log_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(hb, ensure_ascii=False) + "\n")
        if elapsed > timeout_sec:
            timed_out = True
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
            break
        time.sleep(0.5)

    stdout, stderr = proc.communicate(timeout=10)
    elapsed = round(time.time() - t0, 2)
    exit_code = -9 if timed_out else proc.returncode
    parsed = None
    for line in reversed((stdout or "").splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                parsed = json.loads(s)
                break
            except Exception:
                pass
    ok = (not timed_out) and exit_code == 0 and bool(parsed and parsed.get("ok"))
    rec = {
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        "ev": "step_end",
        "step": step_name,
        "script": script_name,
        "child_pid": proc.pid,
        "exit_code": exit_code,
        "ok": ok,
        "elapsed_sec": elapsed,
        "heartbeats": hbs,
        "result": parsed,
        "stderr": (stderr or "").strip()[:240],
    }
    with open(log_file, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(f"[{'✓' if ok else '✗'}] {cfg['id']}/{step_name} pid={proc.pid} exit={exit_code} {elapsed}s hb={hbs}", flush=True)
    return rec


def run_monitor(agent_dir):
    cfg = load_config(agent_dir)
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--model-first", default="")
    ap.add_argument("--model-swap", default="")
    ap.add_argument("--prompt", default="请回复：测试收到，不要调用任何工具。")
    ap.add_argument("--run-wait", type=float, default=0.5)
    ap.add_argument("--no-close", action="store_true")
    args = ap.parse_args()

    models = cfg.get("models") or []
    m1 = args.model_first or (models[0] if models else "")
    m2 = args.model_swap or (models[1] if len(models) > 1 else m1)

    log_file = os.path.join(agent_dir, "run-log.jsonl")
    report_file = os.path.join(agent_dir, "report.md")
    if os.path.exists(log_file):
        os.remove(log_file)

    send_args = ["--dry-run"] if args.dry_run else ["--wait-running", "6"]
    plan = [
        ("01_start", "01_start.py", ["--timeout", "40"], 55),
        ("02_new_task", "02_new_task.py", ["--mode", "task"], 30),
        ("03_select_model", "03_select_model.py", ["--model", m1], 25),
        ("03_swap_model", "03_select_model.py", ["--model", m2], 25),
        ("04_input_prompt", "04_input_prompt.py", ["--text", args.prompt], 25),
        ("05_send_run", "05_send_run.py", send_args, 25),
        ("06_stop_run", "06_stop_run.py", ["--wait-stop", "6"], 25),
    ]
    if not args.no_close:
        plan.append(("07_close", "07_close.py", ["--grace", "4"], 25))

    t0 = time.time()
    records = []
    failed = False
    for step_name, script_name, sargs, tmo in plan:
        rec = run_monitored_step(agent_dir, cfg, step_name, script_name, sargs, tmo, log_file)
        records.append(rec)
        if not rec["ok"]:
            failed = True
            if not args.no_close and step_name != "07_close":
                records.append(run_monitored_step(agent_dir, cfg, "07_close_cleanup", "07_close.py", ["--grace", "3"], 20, log_file))
            break
        if step_name == "05_send_run" and not args.dry_run and args.run_wait > 0:
            time.sleep(args.run_wait)

    total = round(time.time() - t0, 2)
    passed = sum(1 for r in records if r["ok"])
    lines = [
        f"# {cfg['name']} ({cfg['id']}) 监控执行报告",
        "",
        f"- 驱动类型：`{cfg.get('optimal')}`（降级链：{' → '.join(cfg.get('strategies', []))}）",
        f"- 结果：`{passed}/{len(records)}` 通过，总耗时 `{total}s`",
        "",
        "| 步骤 | PID | 退出码 | 耗时(s) | 心跳 | 结果 |",
        "|---|---:|---:|---:|---:|---|",
    ]
    for r in records:
        lines.append(f"| {r['step']} | `{r['child_pid']}` | `{r['exit_code']}` | `{r['elapsed_sec']}` | `{r['heartbeats']}` | {'✓' if r['ok'] else '✗'} |")
    with open(report_file, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    sys.exit(0 if not failed else 1)
