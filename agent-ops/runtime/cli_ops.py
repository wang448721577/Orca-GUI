# -*- coding: utf-8 -*-
"""CLI 无头智能体统一 7 步驱动引擎（claude-code / codex-cli / opencode / hermes / cline / copilot）。

05_send_run 的执行模式（重要，2026-12-19 明确）：
  - `--dry-run`            ：只预览命令行，不启动任何进程（安全默认，供编排器预演与回归测试使用）。
  - `--execute`            ：**显式**要求真实执行；即使同时给了 `--dry-run`，也以真实执行为准。
  - 两个都不给             ：真实执行（保持与 orchestrator.js 现有调用 `05_send_run --wait-running 6` 兼容，
                             否则 6 个 CLI 适配器会退回「永远不真跑」的假成功）。
  真实执行会：启动 CLI 子进程 → 把 current_prompt.txt 的指令喂进去 → stdout/stderr 落盘 current_run.log
  → 把 pid 写进 state.json（06_stop_run / 07_close 依据它真正 taskkill）。
  **注意**：真实执行等于真的把用户任务交给该 CLI 去跑，属于不可逆动作，调用方应自行确认。

核验字段：每个 op 都返回 verified / verify_detail / verify_error（详见 adapter_base.py）。
  --strict 模式下 verified=false 会把 ok 置 false（显式 dry-run 除外）。
"""
import argparse
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common_ops import (
    emit, kill_pid_tree, launch_env_allowlist, load_config, load_state,
    parse_launch_argv, pid_alive, resolve_cli_exe, save_state, strip_quotes,
)


def _dry_run_emit(step, cfg, action, t0, extra=None):
    """--dry-run 统一短路：只读，绝不启动 / kill 任何进程。"""
    payload = {
        "ok": True,
        "step": step,
        "driver": "cli",
        "agent": cfg["id"],
        "action": action,
        "verified": False,
        "verify_detail": {"reason": "dry-run"},
        "verify_error": "dry_run_not_executed",
        "elapsed_sec": round(time.time() - t0, 2),
    }
    if extra:
        payload.update(extra)
    emit(payload)


def _file_size(path):
    try:
        return os.path.getsize(path)
    except Exception:
        return 0


def _exe_exists(exe):
    if not exe:
        return False
    if os.path.isabs(exe):
        return os.path.exists(exe)
    return shutil.which(exe) is not None


def _resolve_abs(exe):
    if os.path.isabs(exe):
        return exe
    return shutil.which(exe) or exe


def _build_cmd(cfg, prompt_text, model):
    raw_argv = [strip_quotes(x) for x in parse_launch_argv(cfg.get("launch", ""))]
    cmd = []
    injected = False
    for tok in raw_argv:
        if "{prompt}" in tok:
            cmd.append(tok.replace("{prompt}", prompt_text))
            injected = True
        else:
            cmd.append(tok)
    if cmd:
        cmd[0] = _resolve_abs(cmd[0])
    if not injected:
        cmd.append(prompt_text)
    if model and model.lower() not in ("auto", "default", "默认"):
        aid = cfg.get("id", "")
        if aid == "opencode" and "run" in cmd:
            ri = cmd.index("run")
            cmd.insert(ri + 1, model)
            cmd.insert(ri + 1, "-m")
        elif aid in ("claude-code", "codex-cli", "hermes"):
            cmd.extend(["-m", model])
    return cmd


def op_start(agent_dir, cfg, args):
    t0 = time.time()
    exe = resolve_cli_exe(cfg.get("launch", ""))
    if not _exe_exists(exe):
        emit({"ok": False, "step": "01_start", "agent": cfg["id"], "error": f"CLI 入口不存在: {exe}",
              "verified": False, "verify_detail": {"reason": "exe_missing", "exe": exe},
              "verify_error": "cli_exe_not_found"})
        sys.exit(1)
    probe_flag = cfg.get("probe_flag") or ("--help" if cfg["id"] == "copilot" else "--version")
    abs_exe = _resolve_abs(exe)
    returncode = -1
    try:
        r = subprocess.run(
            [abs_exe, probe_flag],
            capture_output=True,
            timeout=args.timeout,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=launch_env_allowlist(),
        )
        ver_line = ((r.stdout or r.stderr or "").strip().splitlines() or [""])[0][:120]
        ok = r.returncode == 0
        returncode = r.returncode
        # 探针旗标不被支持但程序真的活着（2026-12-31 scnet 实测：`--version` 报 unknown option
        # 但 CLI 入口完全正常）→ 换 --help 再探；只要能打印任何帮助/报错文本就认它是活的。
        out_text = ((r.stdout or "") + (r.stderr or "")).strip()
        if (not ok) and re.search(r"unknown option|unrecognized|not recognized|no such option|invalid option", out_text, re.I):
            try:
                r2 = subprocess.run(
                    [abs_exe, "--help"],
                    capture_output=True,
                    timeout=args.timeout,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    env=launch_env_allowlist(),
                )
                out2 = ((r2.stdout or "") + (r2.stderr or "")).strip()
                if out2:
                    ok = True
                    returncode = r2.returncode
                    ver_line = out2.splitlines()[0][:120]
            except Exception:
                pass
    except Exception as e:
        emit({"ok": False, "step": "01_start", "agent": cfg["id"], "error": str(e),
              "verified": False, "verify_detail": {"reason": "probe_exception", "exe": abs_exe, "probe": probe_flag},
              "verify_error": "cli_probe_failed"})
        sys.exit(2)
    # 判据：可执行文件真的被拉起来并返回了版本/帮助文本
    verified = bool(ok and ver_line)
    save_state(agent_dir, {"ready": ok, "driver": "cli", "exe": abs_exe, "version_line": ver_line})
    emit({
        "ok": ok,
        "step": "01_start",
        "driver": "cli",
        "agent": cfg["id"],
        "exe": abs_exe,
        "probe": probe_flag,
        "version": ver_line,
        "verified": verified,
        "verify_detail": {
            "channel": "cli",
            "exe": abs_exe,
            "probe": probe_flag,
            "returncode": returncode,
            "version_line": ver_line,
        },
        "verify_error": "" if verified else "cli_not_ready",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if not ok:
        sys.exit(3)


def op_new_task(agent_dir, cfg, args):
    t0 = time.time()
    sid = f"{cfg['id']}-{int(time.time())}-{uuid.uuid4().hex[:6]}"
    pfile = os.path.join(agent_dir, "current_prompt.txt")
    lfile = os.path.join(agent_dir, "current_run.log")
    if getattr(args, "dry_run", False):
        _dry_run_emit("02_new_task", cfg, "dry-run-skip", t0, {"session_id": sid})
        return
    if os.path.exists(pfile):
        os.remove(pfile)
    if os.path.exists(lfile):
        try:
            os.remove(lfile)
        except Exception:
            pass
    save_state(agent_dir, {"session_id": sid, "prompt_file": pfile, "log_file": lfile, "active_pid": 0, "running": False})
    # 只读复核：state.json 里确实是新会话号，且旧 prompt/log 已清掉
    st_back = load_state(agent_dir)
    prompt_removed = not os.path.exists(pfile)
    verified = bool(st_back.get("session_id") == sid and prompt_removed)
    emit({
        "ok": True,
        "step": "02_new_task",
        "driver": "cli",
        "agent": cfg["id"],
        "session_id": sid,
        "note": "已初始化全新 CLI 会话上下文（无残留）",
        "verified": verified,
        "verify_detail": {
            "scope": "local-state-only",
            "session_id": sid,
            "state_readback": st_back.get("session_id") == sid,
            "prompt_file_removed": prompt_removed,
            "note": "CLI 无界面可读，02 只能核验本地会话状态；真正的「新会话」由 05_send_run 新进程保证",
        },
        "verify_error": "" if verified else "session_state_not_persisted",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_select_model(agent_dir, cfg, args):
    t0 = time.time()
    st = load_state(agent_dir)
    before = st.get("model", "")
    want = (args.model or "").strip()
    if getattr(args, "dry_run", False):
        _dry_run_emit("03_select_model", cfg, "dry-run-skip", t0, {"requested": want, "current_model": before})
        return
    if args.list:
        emit({"ok": True, "step": "03_select_model", "driver": "cli", "agent": cfg["id"],
              "current_model": before, "available_models": cfg.get("models", []),
              "verified": True, "verify_detail": {"reason": "list-only", "current_model": before}})
        return
    if not want:
        want = (cfg.get("models") or ["auto"])[0]
    save_state(agent_dir, {"model": want, "previous_model": before})
    st_back = load_state(agent_dir)
    after = st_back.get("model", "")
    # 判据：state.json 读回的模型确实变成了目标值（CLI 真正生效要等 05_send_run 带上 -m）
    verified = bool(after == want and after != before) if before else bool(after == want)
    emit({
        "ok": True,
        "step": "03_select_model",
        "driver": "cli",
        "agent": cfg["id"],
        "before_model": before,
        "after_model": after,
        "changed": before != after,
        "available_models": cfg.get("models", []),
        "verified": verified,
        "verify_detail": {
            "model_before": before,
            "model_after": after,
            "changed": before != after,
            "readback_source": "state.json",
            "applies_at": "05_send_run（命令行 -m 参数）",
        },
        "verify_error": "" if verified else "model_not_changed",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_input_prompt(agent_dir, cfg, args):
    t0 = time.time()
    text = args.text
    if args.text_file:
        with open(args.text_file, "r", encoding="utf-8-sig") as f:
            text = f.read()
    if not (text or "").strip():
        emit({"ok": False, "step": "04_input_prompt", "agent": cfg["id"], "error": "输入文本不能为空",
              "verified": False, "verify_detail": {"reason": "empty_text"}, "verify_error": "empty_text"})
        sys.exit(1)
    if getattr(args, "dry_run", False):
        _dry_run_emit("04_input_prompt", cfg, "dry-run-skip", t0, {"length": len(text)})
        return
    pfile = os.path.join(agent_dir, "current_prompt.txt")
    with open(pfile, "w", encoding="utf-8") as f:
        f.write(text)
    with open(pfile, "r", encoding="utf-8") as f:
        rb = f.read()
    ok = rb == text
    save_state(agent_dir, {"prompt_file": pfile, "prompt_len": len(text)})
    emit({
        "ok": ok,
        "step": "04_input_prompt",
        "driver": "cli",
        "agent": cfg["id"],
        "length": len(text),
        "prompt_file": pfile,
        "verified": ok,
        "verify_detail": {
            "readback_source": "current_prompt.txt",
            "expected_len": len(text),
            "readback_len": len(rb),
            "readback_head": rb.strip()[:32],
            "match": ok,
        },
        "verify_error": "" if ok else "prompt_not_written",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_send_run(agent_dir, cfg, args):
    """05_send_run：把 current_prompt.txt 交给 CLI 真跑（或 --dry-run 预览）。

    --dry-run  ：只预览命令行，不启动进程。
    --execute  ：显式真实执行（可覆盖 --dry-run）。
    都不给      ：真实执行（与 orchestrator.js 现有调用保持兼容）。
    """
    t0 = time.time()
    st = load_state(agent_dir)
    pfile = st.get("prompt_file") or os.path.join(agent_dir, "current_prompt.txt")
    if not os.path.exists(pfile):
        emit({"ok": False, "step": "05_send_run", "agent": cfg["id"],
              "error": "缺少 current_prompt.txt，请先执行 04_input_prompt",
              "verified": False, "verify_detail": {"reason": "prompt_file_missing", "prompt_file": pfile},
              "verify_error": "prompt_file_missing"})
        sys.exit(1)
    with open(pfile, "r", encoding="utf-8") as f:
        prompt_text = f.read()
    model = st.get("model", "")
    cmd = _build_cmd(cfg, prompt_text, model)

    force_execute = bool(getattr(args, "execute", False))
    if args.dry_run and not force_execute:
        save_state(agent_dir, {"active_pid": 0, "running": False, "last_cmd": cmd, "dry_run": True})
        emit({
            "ok": True,
            "step": "05_send_run",
            "driver": "cli",
            "agent": cfg["id"],
            "mode": "dry-run",
            "cmd_preview": [c[:80] for c in cmd],
            "model": model,
            "running_detected": True,
            # dry-run 什么都没跑：verified=false，verify_detail.reason="dry-run"
            "verified": False,
            "verify_detail": {"reason": "dry-run", "cmd_preview": [c[:80] for c in cmd]},
            "verify_error": "dry_run_not_executed",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return

    lfile = os.path.join(agent_dir, "current_run.log")
    lf = open(lfile, "w", encoding="utf-8", errors="replace")
    # 以截断后的日志为基线（上面用 "w" 打开已清空），避免拿上一轮残留大小当基准
    size_before = 0
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=lf,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=agent_dir,
            env=launch_env_allowlist(),
        )
    except Exception as e:
        lf.close()
        emit({
            "ok": False,
            "step": "05_send_run",
            "driver": "cli",
            "agent": cfg["id"],
            "mode": "live",
            "error": str(e),
            "verified": False,
            "verify_detail": {"reason": "spawn_failed", "cmd": [c[:80] for c in cmd]},
            "verify_error": "cli_spawn_failed",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        sys.exit(4)
    time.sleep(0.5)
    alive = proc.poll() is None

    # 只读复核：进程还活着，或者日志已经有输出增长 —— 两者都证明「真的跑起来了」
    wait_budget = float(getattr(args, "wait_running", 6.0) or 6.0)
    dl = time.time() + wait_budget
    size_after = _file_size(lfile)
    while time.time() < dl:
        size_after = _file_size(lfile)
        alive = proc.poll() is None
        if size_after > size_before or (alive and size_after > 0):
            break
        time.sleep(0.25)
    size_after = _file_size(lfile)
    exit_early = proc.poll()
    log_grew = size_after > size_before
    verified = bool(alive or log_grew)

    save_state(agent_dir, {
        "active_pid": proc.pid,
        "running": alive,
        "log_file": lfile,
        "dry_run": False,
        "last_cmd": [c[:80] for c in cmd],
    })
    emit({
        "ok": True,
        "step": "05_send_run",
        "driver": "cli",
        "agent": cfg["id"],
        "mode": "live",
        "active_pid": proc.pid,
        "running_detected": alive,
        "exit_code_early": exit_early,
        "log_file": lfile,
        "verified": verified,
        "verify_detail": {
            "channel": "cli-process",
            "pid": proc.pid,
            "process_alive": alive,
            "log_file": lfile,
            "log_bytes_before": size_before,
            "log_bytes_after": size_after,
            "log_grew": log_grew,
            "readback_source": "pid-liveness+log-size",
        },
        "verify_error": "" if verified else "cli_run_not_started",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_stop_run(agent_dir, cfg, args):
    t0 = time.time()
    st = load_state(agent_dir)
    pid = int(st.get("active_pid") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("06_stop_run", cfg, "dry-run-skip", t0, {
            "recorded_pid": pid,
            "pid_alive": bool(pid and pid_alive(pid)),
        })
        return
    if not pid or not pid_alive(pid):
        save_state(agent_dir, {"active_pid": 0, "running": False})
        emit({
            "ok": True,
            "step": "06_stop_run",
            "driver": "cli",
            "agent": cfg["id"],
            "action": "already-idle",
            # 历史假成功点：没有可停的 pid 也报成功。默认模式保留 ok=true，verified 如实置 false
            "stopped_verified": False,
            "verified": False,
            "verify_detail": {
                "recorded_pid": pid,
                "pid_alive": False,
                "reason": "no_active_pid" if not pid else "pid_not_alive",
            },
            "verify_error": "stop_no_active_pid",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return
    kill_pid_tree(pid)
    time.sleep(0.5)
    stopped = not pid_alive(pid)
    save_state(agent_dir, {"active_pid": 0, "running": not stopped})
    emit({
        "ok": stopped,
        "step": "06_stop_run",
        "driver": "cli",
        "agent": cfg["id"],
        "action": "killed-pid-tree",
        "killed_pid": pid,
        "stopped_verified": stopped,
        "verified": bool(stopped),
        "verify_detail": {
            "killed_pid": pid,
            "pid_alive_after": not stopped,
            "readback_source": "process-table",
        },
        "verify_error": "" if stopped else "process_still_running",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if not stopped:
        sys.exit(2)


def op_close(agent_dir, cfg, args):
    t0 = time.time()
    st = load_state(agent_dir)
    pid = int(st.get("active_pid") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("07_close", cfg, "dry-run-skip", t0, {
            "recorded_pid": pid,
            "pid_alive": bool(pid and pid_alive(pid)),
        })
        return
    remaining = []
    if pid and pid_alive(pid):
        kill_pid_tree(pid)
        time.sleep(0.5)
        if pid_alive(pid):
            remaining.append(pid)
    save_state(agent_dir, {"active_pid": 0, "running": False, "ready": False})
    gone = len(remaining) == 0
    emit({
        "ok": gone,
        "step": "07_close",
        "driver": "cli",
        "agent": cfg["id"],
        "remaining_pids": remaining,
        "verified": gone,
        "verify_detail": {
            "recorded_pid": pid,
            "remaining_pids": remaining,
            "readback_source": "process-table",
            "note": "CLI 无窗口，只核验记录在 state.json 的 pid 是否真的消失",
        },
        "verify_error": "" if gone else "process_still_running",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if remaining:
        sys.exit(2)


def run_op(op_name, agent_dir):
    cfg = load_config(agent_dir)
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeout", type=int, default=30)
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
    ap.add_argument("--grace", type=float, default=3.0)
    ap.add_argument("--restart-if-no-cdp", action="store_true")
    ap.add_argument("--json", action="store_true")  # 兼容空开关：输出恒为单行 JSON
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--execute", action="store_true",
                    help="05_send_run 显式真实执行（可覆盖 --dry-run）")
    args = ap.parse_args()
    handlers = {
        "01_start": op_start,
        "02_new_task": op_new_task,
        "03_select_model": op_select_model,
        "04_input_prompt": op_input_prompt,
        "05_send_run": op_send_run,
        "06_stop_run": op_stop_run,
        "07_close": op_close,
    }
    handlers[op_name](agent_dir, cfg, args)
