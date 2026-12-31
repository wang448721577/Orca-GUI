# -*- coding: utf-8 -*-
"""原生桌面软件统一 7 步驱动引擎（Windows UIA 控件树 + 快捷键 + 剪贴板粘贴 + OCR 兜底）。"""
import argparse
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common_ops import (
    activate_window_native, collect_dialog_texts, emit,
    find_chrome_render_child, find_uia_window, graceful_close_uia,
    kill_image, launch_detached, list_pids, load_config,
    probe_desktop_access, save_state,
)


def _require_desktop_access(step_name, cfg):
    acc = probe_desktop_access()
    if acc.get("blocks"):
        emit({
            "ok": False,
            "step": step_name,
            "driver": "uia",
            "agent": cfg["id"],
            "error_kind": "desktop_locked",
            "desktop_access": acc,
            "error": acc.get("message") or "交互桌面不可用（锁屏或断开）",
        })
        sys.exit(6)
    return acc


def _focus_win(win):
    # 窗口位置记忆坏了会跑到屏幕外（Pi Agent 实测 x=-1648）→ 归位再聚焦，
    # 否则 click_input 打到屏幕外坐标，UIA 通道全线失败
    try:
        import ctypes
        r = win.rectangle()
        u = ctypes.windll.user32
        vs_x, vs_y = u.GetSystemMetrics(76), u.GetSystemMetrics(77)      # SM_X/YVIRTUALSCREEN
        vs_w, vs_h = u.GetSystemMetrics(78), u.GetSystemMetrics(79)      # SM_CX/CYVIRTUALSCREEN
        if r.right < vs_x or r.left > vs_x + vs_w or r.bottom < vs_y or r.top > vs_y + vs_h:
            w, h = max(200, r.width()), max(150, r.height())
            win.move_window(vs_x + 50, vs_y + 50, w, h)
    except Exception:
        pass
    try:
        activate_window_native(win.handle)
    except Exception:
        pass
    try:
        win.set_focus()
    except Exception:
        pass


def _uia_scope(win):
    """Qt/Chromium 壳（如 Qoder）顶层 UIA 树常为空，优先下钻到 Chrome_RenderWidgetHostHWND。"""
    try:
        child_hwnd = find_chrome_render_child(win.handle)
        if child_hwnd:
            from pywinauto.controls.uiawrapper import UIAWrapper
            from pywinauto.uia_element_info import UIAElementInfo
            return UIAWrapper(UIAElementInfo(handle_or_elem=child_hwnd))
    except Exception:
        pass
    return win

NEW_TASK_RE = re.compile(r"新建任务|新对话|新建对话|New Chat|New Task|New Thread", re.I)
MODEL_RE = re.compile(r"模型|Model", re.I)
SEND_RE = re.compile(r"^(发送|发送消息|Send|Submit)$", re.I)
STOP_RE = re.compile(r"停止|Stop|Cancel|中止", re.I)
INPUT_HINT_RE = re.compile(r"输入|消息|提问|对话|聊天|prompt|message|chat|input", re.I)


def _find_button(win, rx):
    for c in win.descendants(control_type="Button"):
        try:
            if not c.is_visible() or not c.is_enabled():
                continue
            nm = (c.element_info.name or "").strip()
            if nm and rx.search(nm):
                return c
        except Exception:
            continue
    return None


def _find_input(win):
    cands = []
    for c in win.descendants():
        try:
            ei = c.element_info
            ct = ei.control_type or ""
            if ct not in ("Edit", "Document"):
                continue
            if not c.is_visible() or not c.is_enabled():
                continue
            r = c.rectangle()
            if r.width() < 40 or r.height() < 14:
                continue
            nm = ei.name or ""
            sc = r.width() * r.height() + (50000 if INPUT_HINT_RE.search(nm) else 0) + (20000 if ct == "Edit" else 0)
            cands.append((sc, c, ct, nm))
        except Exception:
            continue
    if not cands:
        return None, "", ""
    cands.sort(key=lambda x: x[0], reverse=True)
    _, ctl, ct, nm = cands[0]
    return ctl, ct, nm


def _paste_text(text):
    import win32clipboard
    from pywinauto.keyboard import send_keys
    win32clipboard.OpenClipboard()
    try:
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardText(text, win32clipboard.CF_UNICODETEXT)
    finally:
        win32clipboard.CloseClipboard()
    send_keys("^a^v", pause=0.05)


def _dry_run_emit(step, cfg, action, t0, extra=None):
    """--dry-run 统一短路：只读探测，不点击 / 不按键 / 不启动 / 不关闭。"""
    payload = {
        "ok": True,
        "step": step,
        "driver": "uia",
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


def _read_text(ctl):
    """只读：读回 UIA 控件当前文本（Edit/Document/Text 通用），失败返回 None。"""
    if ctl is None:
        return None
    for getter in ("get_value", "window_text", "texts"):
        fn = getattr(ctl, getter, None)
        if not callable(fn):
            continue
        try:
            v = fn()
        except Exception:
            continue
        if isinstance(v, (list, tuple)):
            v = "".join(str(x) for x in v)
        if isinstance(v, str) and v.strip():
            return v
    try:
        v = ctl.element_info.name or ""
        return v if v.strip() else None
    except Exception:
        return None


def op_start(agent_dir, cfg, args):
    t0 = time.time()
    exe = cfg.get("exe", "")
    proc_name = cfg.get("gui_process", "") or os.path.basename(exe)
    if getattr(args, "dry_run", False):
        _dry_run_emit("01_start", cfg, "dry-run-probe", t0, {
            "exe": exe,
            "pids": list_pids(proc_name),
        })
        return
    pids = list_pids(proc_name)
    action = "already-running"
    launch_mode = ""
    if not pids:
        if not exe or not os.path.exists(exe):
            emit({"ok": False, "step": "01_start", "driver": "uia", "agent": cfg["id"], "error": f"找不到可执行文件: {exe}",
                  "verified": False, "verify_detail": {"reason": "exe_missing", "exe": exe},
                  "verify_error": "exe_not_found"})
            sys.exit(1)
        root_pid, launch_mode = launch_detached(exe, [])
        action = "launched"
        save_state(agent_dir, {"root_pid": root_pid})

    # 冷启动宽限至少 60s：Pi Agent（Electron）实测出主窗 >40s，25/35s 会先超时
    win = find_uia_window(proc_name, timeout=max(args.timeout, 60))
    pids_now = list_pids(proc_name)
    ok = bool(win or pids_now)
    save_state(agent_dir, {"pids": pids_now, "last_step": "01_start"})
    emit({
        "ok": ok,
        "step": "01_start",
        "driver": "uia",
        "agent": cfg["id"],
        "action": action,
        "launch_mode": launch_mode,
        "pids": pids_now,
        "window_title": win.window_text() if win else "",
        # 只有真的拿到了 UIA 主窗口才算通道就绪；仅有进程不算（进程可能在后台无窗口）
        "verified": bool(win),
        "verify_detail": {
            "channel": "uia",
            "window_found": bool(win),
            "window_title": win.window_text() if win else "",
            "pids": pids_now,
            "reason": "uia-main-window" if win else "process-only-no-window",
        },
        "verify_error": "" if win else "window_not_found",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if not ok:
        sys.exit(2)


def op_new_task(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    if getattr(args, "dry_run", False):
        _dry_run_emit("02_new_task", cfg, "dry-run-skip", t0, {"pids": list_pids(proc_name)})
        return
    _require_desktop_access("02_new_task", cfg)
    win = find_uia_window(proc_name, timeout=10)
    if not win:
        emit({"ok": False, "step": "02_new_task", "driver": "uia", "agent": cfg["id"], "error": "未找到目标窗口",
              "verified": False, "verify_detail": {"reason": "window_not_found"}, "verify_error": "window_not_found"})
        sys.exit(2)
    _focus_win(win)
    scope = _uia_scope(win)
    # 动作前快照（只读）：输入框残留文本 + 窗口标题
    ctl_b, _ct_b, _nm_b = _find_input(scope)
    if not ctl_b and scope is not win:
        ctl_b, _ct_b, _nm_b = _find_input(win)
    before_text = _read_text(ctl_b) or ""
    title_before = ""
    try:
        title_before = win.window_text() or ""
    except Exception:
        pass

    btn = _find_button(scope, NEW_TASK_RE) or (None if scope is win else _find_button(win, NEW_TASK_RE))
    if btn:
        btn.click_input()
        act = "clicked-button"
    else:
        from pywinauto.keyboard import send_keys
        send_keys("^n", pause=0.05)
        act = "hotkey-ctrl-n"
    time.sleep(0.6)

    # 动作后快照（只读）：输入框是否清空 / 标题是否变化
    ctl_a, _ct_a, _nm_a = _find_input(scope)
    if not ctl_a and scope is not win:
        ctl_a, _ct_a, _nm_a = _find_input(win)
    after_text = _read_text(ctl_a) or ""
    title_after = ""
    try:
        title_after = win.window_text() or ""
    except Exception:
        pass

    input_found = ctl_a is not None
    cleared = bool(input_found and not after_text.strip())
    title_changed = bool(title_before and title_after and title_before != title_after)
    # 盲按 Ctrl+N 只能算 verified=false（没有点中任何「新任务」控件）
    verified = bool(btn and input_found and (cleared or title_changed))
    save_state(agent_dir, {"last_step": "02_new_task"})
    emit({
        "ok": True,
        "step": "02_new_task",
        "driver": "uia",
        "agent": cfg["id"],
        "action": act,
        "verified": verified,
        "verify_detail": {
            "method": act,
            "input_found": input_found,
            "input_len_before": len(before_text.strip()),
            "input_len_after": len(after_text.strip()),
            "input_cleared": cleared,
            "title_before": title_before[:120],
            "title_after": title_after[:120],
            "title_changed": title_changed,
        },
        "verify_error": "" if verified else ("new_task_hotkey_only" if not btn else "new_task_not_confirmed"),
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_select_model(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    if getattr(args, "dry_run", False):
        _dry_run_emit("03_select_model", cfg, "dry-run-skip", t0, {
            "requested": (args.model or "").strip(),
            "pids": list_pids(proc_name),
        })
        return
    win = find_uia_window(proc_name, timeout=10)
    if not win:
        emit({"ok": False, "step": "03_select_model", "driver": "uia", "agent": cfg["id"], "error": "未找到目标窗口",
              "verified": False, "verify_detail": {"reason": "window_not_found"}, "verify_error": "window_not_found"})
        sys.exit(2)
    want = (args.model or "").strip()
    btn = _find_button(win, MODEL_RE)
    before_name = ""
    if btn:
        try:
            before_name = (btn.element_info.name or "").strip()
        except Exception:
            before_name = ""
    if not btn or not want:
        emit({
            "ok": True,
            "step": "03_select_model",
            "driver": "uia",
            "agent": cfg["id"],
            "action": "keep-default",
            "note": "未匹配到 UIA 模型切换按钮，保持软件默认模型",
            # 历史假成功点：没匹配到模型项也 ok=true。默认模式保留 ok，verified 如实置 false
            "verified": False,
            "verify_detail": {
                "model_before": before_name,
                "model_after": before_name,
                "changed": False,
                "selector_button_found": bool(btn),
                "requested": want,
                "reason": "model_selector_not_found" if not btn else "model_not_requested",
            },
            "verify_error": "model_not_changed",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return
    try:
        win.set_focus()
        btn.click_input()
        time.sleep(0.6)
        rx = re.compile(re.escape(want), re.I)
        hit = None
        for c in win.descendants():
            try:
                ct = c.element_info.control_type or ""
                if ct in ("MenuItem", "ListItem", "Button", "Text") and rx.search(c.element_info.name or ""):
                    hit = c
                    break
            except Exception:
                continue
        if hit:
            matched_name = (hit.element_info.name or "").strip()
            hit.click_input()
            time.sleep(0.4)
            # 只读复核：重新扫一遍模型按钮，看文本是否真的变了
            btn_after = _find_button(win, MODEL_RE)
            after_name = ""
            if btn_after:
                try:
                    after_name = (btn_after.element_info.name or "").strip()
                except Exception:
                    after_name = ""
            verified = bool(after_name and after_name != before_name)
            emit({
                "ok": True,
                "step": "03_select_model",
                "driver": "uia",
                "agent": cfg["id"],
                "requested": want,
                "matched": matched_name,
                "before_model": before_name,
                "after_model": after_name,
                "changed": before_name != after_name,
                "verified": verified,
                "verify_detail": {
                    "model_before": before_name,
                    "model_after": after_name,
                    "matched": matched_name,
                    "changed": before_name != after_name,
                    "readback_source": "uia-model-button-name",
                },
                "verify_error": "" if verified else "model_not_changed",
                "elapsed_sec": round(time.time() - t0, 2),
            })
            return
        from pywinauto.keyboard import send_keys
        send_keys("{ESC}")
    except Exception as e:
        emit({
            "ok": True,
            "step": "03_select_model",
            "driver": "uia",
            "agent": cfg["id"],
            "action": "keep-default-on-error",
            "note": str(e)[:120],
            # 连异常都是 ok=true —— 默认模式保留历史语义，verified 如实置 false
            "verified": False,
            "verify_detail": {
                "model_before": before_name,
                "model_after": before_name,
                "changed": False,
                "reason": "exception",
                "error": str(e)[:160],
            },
            "verify_error": "model_select_exception",
        })
        return
    emit({
        "ok": True,
        "step": "03_select_model",
        "driver": "uia",
        "agent": cfg["id"],
        "action": "keep-default-not-found",
        "requested": want,
        "verified": False,
        "verify_detail": {
            "model_before": before_name,
            "model_after": before_name,
            "changed": False,
            "reason": "model_item_not_found",
            "requested": want,
        },
        "verify_error": "model_not_found",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_input_prompt(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    if getattr(args, "dry_run", False):
        _dry_run_emit("04_input_prompt", cfg, "dry-run-skip", t0, {"pids": list_pids(proc_name)})
        return
    _require_desktop_access("04_input_prompt", cfg)
    text = args.text
    if args.text_file:
        with open(args.text_file, "r", encoding="utf-8-sig") as f:
            text = f.read()
    if not (text or "").strip():
        emit({"ok": False, "step": "04_input_prompt", "driver": "uia", "agent": cfg["id"], "error": "输入文本不能为空",
              "verified": False, "verify_detail": {"reason": "empty_text"}, "verify_error": "empty_text"})
        sys.exit(1)
    win = find_uia_window(proc_name, timeout=10)
    if not win:
        emit({"ok": False, "step": "04_input_prompt", "driver": "uia", "agent": cfg["id"], "error": "未找到目标窗口",
              "verified": False, "verify_detail": {"reason": "window_not_found"}, "verify_error": "window_not_found"})
        sys.exit(2)
    _focus_win(win)
    scope = _uia_scope(win)
    ctl, ct, nm = _find_input(scope)
    if not ctl and scope is not win:
        ctl, ct, nm = _find_input(win)
    if not ctl:
        emit({"ok": False, "step": "04_input_prompt", "driver": "uia", "agent": cfg["id"],
              "error": "UIA 未找到 Edit/Document 输入框（可转 OCR 兜底）",
              "verified": False, "verify_detail": {"reason": "input_control_not_found"},
              "verify_error": "input_control_not_found"})
        sys.exit(3)
    ctl.click_input()
    time.sleep(0.2)
    _paste_text(text)
    time.sleep(0.3)

    # 只读复核：把输入框内容读回来，确认文本真的进去了（仅写剪贴板不算）
    rb = _read_text(ctl)
    head = (text or "").strip()[:16]
    verified = bool(rb is not None and head and head in rb)
    save_state(agent_dir, {"last_step": "04_input_prompt", "last_prompt_len": len(text)})
    emit({
        "ok": True,
        "step": "04_input_prompt",
        "driver": "uia",
        "agent": cfg["id"],
        "control_type": ct,
        "control_name": nm,
        "length": len(text),
        "verified": verified,
        "verify_detail": {
            "readback_source": "uia-control-text",
            "control_type": ct,
            "control_name": nm[:80],
            "expected_head": head,
            "readback_len": len(rb or ""),
            "readback_head": (rb or "").strip()[:32],
            "match": verified,
            "reason": "" if verified else ("readback_empty" if not rb else "readback_mismatch"),
        },
        "verify_error": "" if verified else "prompt_not_in_input",
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_send_run(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    if getattr(args, "dry_run", False):
        _dry_run_emit("05_send_run", cfg, "dry-run-skip", t0, {"pids": list_pids(proc_name)})
        return
    _require_desktop_access("05_send_run", cfg)
    win = find_uia_window(proc_name, timeout=10)
    if not win:
        emit({"ok": False, "step": "05_send_run", "driver": "uia", "agent": cfg["id"], "error": "未找到目标窗口",
              "verified": False, "verify_detail": {"reason": "window_not_found"}, "verify_error": "window_not_found"})
        sys.exit(2)
    _focus_win(win)
    scope = _uia_scope(win)
    btn = _find_button(scope, SEND_RE) or (None if scope is win else _find_button(win, SEND_RE))
    if btn:
        btn.click_input()
        act = "clicked-send"
    else:
        from pywinauto.keyboard import send_keys
        send_keys("{ENTER}")
        act = "hotkey-enter"

    # 只读复核：轮询等待「停止」控件出现（= 真的发出去了并在跑）
    stop_seen = False
    send_gone = False
    dl = time.time() + float(getattr(args, "wait_running", 6.0) or 6.0)
    while time.time() < dl:
        if _find_button(scope, STOP_RE) or (scope is not win and _find_button(win, STOP_RE)):
            stop_seen = True
            break
        if btn is not None:
            still = _find_button(scope, SEND_RE) or (scope is not win and _find_button(win, SEND_RE))
            if not still:
                send_gone = True
                break
        time.sleep(0.3)
    # 判据：必须真的点到了发送键（只按 Enter 不算）+ 出现运行态证据
    verified = bool(btn and (stop_seen or send_gone))
    save_state(agent_dir, {"last_step": "05_send_run", "running": bool(stop_seen or send_gone)})
    emit({
        "ok": True,
        "step": "05_send_run",
        "driver": "uia",
        "agent": cfg["id"],
        "action": act,
        "running_detected": bool(stop_seen or send_gone),
        "verified": verified,
        "verify_detail": {
            "method": act,
            "stop_button_visible": stop_seen,
            "send_button_gone": send_gone,
            "readback_source": "uia-button-scan",
        },
        "verify_error": "" if verified else ("send_not_confirmed_enter_only" if not btn else "send_not_confirmed"),
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_stop_run(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    if getattr(args, "dry_run", False):
        _dry_run_emit("06_stop_run", cfg, "dry-run-skip", t0, {"pids": list_pids(proc_name)})
        return
    win = find_uia_window(proc_name, timeout=10)
    if not win:
        # 窗口都找不到了：必须连进程也确认没了才算「真停」
        pids_now = list_pids(proc_name)
        gone = not pids_now
        emit({
            "ok": True,
            "step": "06_stop_run",
            "driver": "uia",
            "agent": cfg["id"],
            "action": "window-closed",
            "stopped_verified": gone,
            "verified": gone,
            "verify_detail": {
                "window_found": False,
                "remaining_pids": pids_now,
                "reason": "window-and-process-gone" if gone else "window-missing-but-process-alive",
            },
            "verify_error": "" if gone else "process_still_running",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return
    btn = _find_button(win, STOP_RE)
    if btn:
        btn.click_input()
        act = "clicked-stop"
    else:
        act = "already-idle"

    # 只读复核：点了停止之后，停止键是否真的消失
    still_visible = False
    if btn:
        dl = time.time() + float(getattr(args, "wait_stop", 6.0) or 6.0)
        while time.time() < dl:
            if not _find_button(win, STOP_RE):
                still_visible = False
                break
            still_visible = True
            time.sleep(0.3)
    else:
        still_visible = False

    if btn:
        verified = not still_visible
        detail = {
            "stop_button_visible": still_visible,
            "clicked_stop": True,
            "stopped": not still_visible,
            "readback_source": "uia-button-scan",
        }
        verr = "" if verified else "stop_not_confirmed"
    else:
        # 历史假成功点：找不到停止键就报 already-idle + ok=true。默认模式保留 ok，verified 如实置 false
        verified = False
        detail = {
            "stop_button_visible": False,
            "clicked_stop": False,
            "reason": "stop_button_not_found",
        }
        verr = "stop_button_not_found"

    save_state(agent_dir, {"last_step": "06_stop_run", "running": False})
    emit({
        "ok": True,
        "step": "06_stop_run",
        "driver": "uia",
        "agent": cfg["id"],
        "action": act,
        "stopped_verified": verified,
        "verified": verified,
        "verify_detail": detail,
        "verify_error": verr,
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_close(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    before = list_pids(proc_name)
    if getattr(args, "dry_run", False):
        _dry_run_emit("07_close", cfg, "dry-run-skip", t0, {"before_pids": before})
        return
    if not before:
        save_state(agent_dir, {"last_step": "07_close", "pids": [], "running": False})
        emit({
            "ok": True,
            "step": "07_close",
            "driver": "uia",
            "agent": cfg["id"],
            "action": "already-closed",
            "remaining_pids": [],
            "verified": True,
            "verify_detail": {"reason": "no-process-before", "remaining_pids": [], "process": proc_name},
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return
    action = "graceful-close"
    graceful_close_uia(proc_name)
    dl = time.time() + args.grace
    while time.time() < dl:
        if not list_pids(proc_name):
            break
        time.sleep(0.4)
    remaining = list_pids(proc_name)
    if remaining:
        action = "graceful-then-taskkill"
        kill_image(proc_name)
        time.sleep(1.0)
        remaining = list_pids(proc_name)
    gone = len(remaining) == 0
    save_state(agent_dir, {"last_step": "07_close", "pids": remaining, "running": False})
    emit({
        "ok": gone,
        "step": "07_close",
        "driver": "uia",
        "agent": cfg["id"],
        "action": action,
        "before_pids": before,
        "remaining_pids": remaining,
        "verified": gone,
        "verify_detail": {
            "process": proc_name,
            "before_pids": before,
            "remaining_pids": remaining,
            "readback_source": "process-table",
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
    ap.add_argument("--grace", type=float, default=8.0)
    ap.add_argument("--restart-if-no-cdp", action="store_true")
    ap.add_argument("--check-draft", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--json", action="store_true")  # 兼容空开关：输出恒为单行 JSON
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--execute", action="store_true")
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
