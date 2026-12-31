# -*- coding: utf-8 -*-
"""agent-ops 公共运行库：
- 环境变量白名单 launch_env_allowlist（防 ELECTRON_RUN_AS_NODE / NODE_OPTIONS 污染）
- 原生 Toolhelp32 进程快照 list_pids_native（防 tasklist 拒绝访问，自动回退 CSV）
- 桌面锁屏 / WTS 会话探测 probe_desktop_access（防夜间锁屏盲注按键）
- Win32 原生对话框与 Chromium 渲染子窗口穿透（find_chrome_render_child / owned_dialog_hwnds / fill_folder_dialog）
- SwitchToThisWindow 无前台锁激活、WMI 脱离启动、CDP 连通与主窗口挑选、状态读写
"""
import csv
import ctypes
from ctypes import wintypes
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

# Windows 控制台默认 GBK：适配器统一输出 UTF-8 JSON，避免中文/替换字符触发 UnicodeEncodeError
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# 环境变量白名单（借鉴 divvy-master/pkg/backends/env.go）
LAUNCH_ENV_KEEP = frozenset({
    # Windows shell basics
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PATH", "PATHEXT", "COMSPEC",
    # Per-user locations
    "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PUBLIC",
    "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN",
    # Program files
    "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
    # Machine facts
    "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
    "OS", "DRIVERDATA",
    # Locale / proxy / TLS certs
    "LANG", "LC_ALL", "TZ",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "SSL_CERT_FILE", "SSL_CERT_DIR",
})

# 无论如何都必须剥离的宿主变量（会让新拉起的 Electron 变 Node 进程直接退出）
LAUNCH_ENV_DENY = frozenset({
    "ELECTRON_RUN_AS_NODE",
    "NODE_OPTIONS",
    "NODE_PATH",
})

# Electron 后台渲染防节流参数
ELECTRON_ANTI_THROTTLE_ARGS = (
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
)


def launch_env_allowlist(base_env=None):
    """生成干净的启动环境变量字典，避免 IDE/Electron 终端变量污染新拉起的桌面软件。"""
    src = os.environ if base_env is None else base_env
    out = {}
    for k, v in src.items():
        up = str(k).upper()
        if up in LAUNCH_ENV_DENY or up not in LAUNCH_ENV_KEEP:
            continue
        out[k] = v
    return out


def electron_launch_args(cdp_port=0):
    """构建 Electron 启动参数（CDP 端口 + 后台防节流参数）。"""
    port = int(cdp_port or 0)
    if port <= 0:
        return []
    return [f"--remote-debugging-port={port}"] + list(ELECTRON_ANTI_THROTTLE_ARGS)


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def load_config(agent_dir):
    cfg_path = os.path.join(agent_dir, "config.json")
    with open(cfg_path, "r", encoding="utf-8-sig") as f:
        cfg = json.load(f)
    # gui-recipes/<name>.json 与 config.json 的 selectors 是两份常分叉的源
    # （minimax 的 model_sub_button 只在 recipe 里 → sub_sel 为空 → 模型菜单永远点不开二级列表；
    #   capy/freebuff/phanthywork 的 config.json selectors 全空，只有 recipe 有）。
    # 合并口径：config.json 优先保序，recipe 只补缺（缺 key 整条补、缺条目逐条补），
    # 这样「改配方即生效」，不用再手抄进 config.json。
    rel = str(cfg.get("recipe") or "").strip()
    if rel:
        _root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
        full = rel if os.path.isabs(rel) else os.path.join(_root, rel.replace("/", os.sep))
        try:
            with open(full, "r", encoding="utf-8-sig") as f:
                rec = json.load(f)
        except Exception:
            rec = {}
        sel_cfg = cfg.get("selectors") or {}
        sel_rec = (rec or {}).get("selectors") or {}
        if sel_rec:
            merged = {}
            for k in set(sel_cfg) | set(sel_rec):
                out, seen = [], set()
                for s in list(sel_cfg.get(k) or []) + list(sel_rec.get(k) or []):
                    fp = (str(s.get("kind") or ""), str(s.get("css") or ""), str(s.get("type") or ""),
                          str(s.get("name_re") or ""), str(s.get("class_re") or ""))
                    if fp in seen:
                        continue
                    seen.add(fp)
                    out.append(s)
                if out:
                    merged[k] = out
            cfg["selectors"] = merged
    return cfg


def state_file(agent_dir):
    return os.path.join(agent_dir, "state.json")


def load_state(agent_dir):
    try:
        with open(state_file(agent_dir), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(agent_dir, patch):
    cur = load_state(agent_dir)
    cur.update(patch)
    cur["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    sf = state_file(agent_dir)
    tmp = f"{sf}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cur, f, ensure_ascii=False, indent=2)
    last_err = None
    for i in range(10):
        try:
            os.replace(tmp, sf)
            return cur
        except PermissionError as e:
            last_err = e
            time.sleep(0.05 * (i + 1))
    # Cleanup temp on persistent failure
    try:
        if os.path.exists(tmp):
            os.remove(tmp)
    except Exception:
        pass
    if last_err:
        with open(sf, "w", encoding="utf-8") as f:
            json.dump(cur, f, ensure_ascii=False, indent=2)
    return cur


# ---------------- 原生 Toolhelp32 进程快照 ----------------

TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


def list_processes_native():
    """通过 Win32 CreateToolhelp32Snapshot 枚举进程，零外部子进程开销，免疫 tasklist 权限拒绝。"""
    if sys.platform != "win32":
        return []
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    k32.Process32FirstW.restype = wintypes.BOOL
    k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    k32.Process32NextW.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL

    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        raise OSError(f"CreateToolhelp32Snapshot failed: {ctypes.get_last_error()}")
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        if not k32.Process32FirstW(snap, ctypes.byref(entry)):
            return []
        out = []
        while True:
            pid = int(entry.th32ProcessID)
            nm = (entry.szExeFile or "").strip()
            if pid > 0 and nm:
                out.append((pid, nm))
            if not k32.Process32NextW(snap, ctypes.byref(entry)):
                break
        return out
    finally:
        k32.CloseHandle(snap)


def list_pids(proc_name):
    if not proc_name:
        return []
    nm = proc_name if proc_name.lower().endswith(".exe") else proc_name + ".exe"
    target = nm.lower()
    # 主路径：原生 Toolhelp32 快照
    try:
        procs = list_processes_native()
        return sorted({pid for pid, exe in procs if exe.lower() == target})
    except Exception:
        pass
    # 兜底路径：CSV 方式解析 tasklist（避免正则误匹配 Console,1）
    pids = []
    try:
        r = subprocess.run(
            ["tasklist", "/FI", f"IMAGENAME eq {nm}", "/FO", "CSV", "/NH"],
            capture_output=True,
            timeout=15,
        )
        out = r.stdout.decode("gbk", "ignore")
        for row in csv.reader(io.StringIO(out)):
            if len(row) >= 2 and row[0].lower() == target and row[1].isdigit():
                pids.append(int(row[1]))
    except Exception:
        pass
    return sorted(set(pids))


def pid_alive(pid):
    try:
        n = int(pid)
        if n <= 0:
            return False
        try:
            procs = list_processes_native()
            return any(p == n for p, _ in procs)
        except Exception:
            pass
        r = subprocess.run(
            ["tasklist", "/FI", f"PID eq {n}", "/FO", "CSV", "/NH"],
            capture_output=True,
            timeout=10,
        )
        out = r.stdout.decode("gbk", "ignore")
        for row in csv.reader(io.StringIO(out)):
            if len(row) >= 2 and row[1].isdigit() and int(row[1]) == n:
                return True
        return False
    except Exception:
        return False


# ---------------- 桌面锁屏 / WTS 会话探测 ----------------

_DESKTOP_READOBJECTS = 0x0001
_UOI_NAME = 2
_WTS_CONNECT_STATE = 8
_WTS_CURRENT_SESSION = 0xFFFFFFFF
_WTS_ACTIVE_STATES = frozenset({0, 1, 5})  # Active, Connected, Idle
_WTS_DISCONNECTED_STATES = frozenset({4, 6, 7, 8, 9})  # Disconnected, Listen, Reset, Down, Init


def probe_desktop_access():
    """探测当前交互桌面是否可用（未锁屏、未断开），绝不尝试绕过会话保护。"""
    if sys.platform != "win32":
        return {"state": "active", "blocks": False, "desktop": "", "message": ""}

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenInputDesktop.restype = wintypes.HANDLE
    user32.CloseDesktop.argtypes = [wintypes.HANDLE]
    user32.CloseDesktop.restype = wintypes.BOOL
    user32.GetUserObjectInformationW.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)
    ]
    user32.GetUserObjectInformationW.restype = wintypes.BOOL

    h = user32.OpenInputDesktop(0, False, _DESKTOP_READOBJECTS)
    if not h:
        err = ctypes.get_last_error()
        return {
            "state": "locked",
            "blocks": True,
            "desktop": "",
            "message": f"无法打开当前输入桌面（err={err}），会话可能已锁定或未登录，已拒绝盲目注入按键。",
        }
    try:
        buf = ctypes.create_unicode_buffer(256)
        needed = wintypes.DWORD(0)
        ok = user32.GetUserObjectInformationW(h, _UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed))
        desktop_name = buf.value.strip() if ok else ""
        if ok and desktop_name and desktop_name.lower() != "default":
            return {
                "state": "locked",
                "blocks": True,
                "desktop": desktop_name,
                "message": f"当前输入桌面是 {desktop_name} 而非交互桌面 Default（可能已锁屏/在登录页），已拒绝盲目注入按键。",
            }
    finally:
        user32.CloseDesktop(h)

    try:
        wts = ctypes.WinDLL("wtsapi32", use_last_error=True)
        wts.WTSQuerySessionInformationW.argtypes = [
            wintypes.HANDLE, wintypes.DWORD, ctypes.c_int,
            ctypes.POINTER(ctypes.POINTER(wintypes.DWORD)), ctypes.POINTER(wintypes.DWORD),
        ]
        wts.WTSQuerySessionInformationW.restype = wintypes.BOOL
        wts.WTSFreeMemory.argtypes = [ctypes.c_void_p]
        wts.WTSFreeMemory.restype = None

        pbuf = ctypes.POINTER(wintypes.DWORD)()
        ret_bytes = wintypes.DWORD(0)
        if wts.WTSQuerySessionInformationW(None, _WTS_CURRENT_SESSION, _WTS_CONNECT_STATE,
                                           ctypes.byref(pbuf), ctypes.byref(ret_bytes)) and pbuf:
            try:
                state = int(pbuf.contents.value)
                if state in _WTS_DISCONNECTED_STATES:
                    return {
                        "state": "disconnected",
                        "blocks": True,
                        "desktop": desktop_name,
                        "wts_state": state,
                        "message": f"当前交互会话已断开或未登录（WTS state={state}），已拒绝操作窗口。",
                    }
            finally:
                wts.WTSFreeMemory(pbuf)
    except Exception:
        pass

    return {"state": "active", "blocks": False, "desktop": desktop_name, "message": ""}


# ---------------- Win32 窗口穿透 / 弹窗采集 / 原生激活 / 目录框直填 ----------------

def activate_window_native(hwnd):
    """通过 SwitchToThisWindow 绕过后台进程 SetForegroundWindow 静默失败限制。"""
    if sys.platform != "win32" or not hwnd:
        return False
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.IsIconic.argtypes = [wintypes.HWND]
        user32.IsIconic.restype = wintypes.BOOL
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.ShowWindow.restype = wintypes.BOOL
        user32.SwitchToThisWindow.argtypes = [wintypes.HWND, wintypes.BOOL]
        user32.SwitchToThisWindow.restype = None
        h = wintypes.HWND(int(hwnd))
        if user32.IsIconic(h):
            user32.ShowWindow(h, 9)  # SW_RESTORE
        user32.SwitchToThisWindow(h, True)
        return True
    except Exception:
        return False


def find_chrome_render_child(parent_hwnd):
    """查找 Qt/Chromium 壳内的 Chrome_RenderWidgetHostHWND 子窗口句柄（解决顶层 UIA 树为空）。"""
    if sys.platform != "win32" or not parent_hwnd:
        return 0
    try:
        import win32gui
        found = []

        def _cb(h, _):
            try:
                if win32gui.GetClassName(h) == "Chrome_RenderWidgetHostHWND":
                    found.append(h)
                    return False
            except Exception:
                pass
            return True

        try:
            win32gui.EnumChildWindows(int(parent_hwnd), _cb, None)
        except Exception:
            pass
        return int(found[0]) if found else 0
    except Exception:
        return 0


def owned_dialog_hwnds(owner_hwnd, pid):
    """枚举同一 PID 拥有的对话框及可见 #32770 原生弹窗句柄（用于捕获原生额度弹窗）。"""
    if sys.platform != "win32" or not pid:
        return []
    try:
        import win32gui
        import win32process
        out = []
        owner = int(owner_hwnd or 0)
        target_pid = int(pid)

        def _cb(h, _):
            try:
                if h == owner or not win32gui.IsWindowVisible(h):
                    return True
                _, wpid = win32process.GetWindowThreadProcessId(h)
                if wpid != target_pid:
                    return True
                own = win32gui.GetWindow(h, 4)  # GW_OWNER
                cls = win32gui.GetClassName(h)
                if own == owner or cls == "#32770":
                    out.append(int(h))
            except Exception:
                pass
            return True

        win32gui.EnumWindows(_cb, None)
        return out
    except Exception:
        return []


def collect_dialog_texts(owner_hwnd, pid):
    """采集同 PID 原生弹窗的标题与按钮/静态文案，合并进额度判断 chrome。"""
    if sys.platform != "win32":
        return ""
    try:
        import win32gui
        chunks = []
        for dh in owned_dialog_hwnds(owner_hwnd, pid):
            t = (win32gui.GetWindowText(dh) or "").strip()
            if t:
                chunks.append(t)

            def _cb(ch, _):
                try:
                    if win32gui.IsWindowVisible(ch):
                        ct = (win32gui.GetWindowText(ch) or "").strip()
                        if ct:
                            chunks.append(ct)
                except Exception:
                    pass
                return True

            try:
                win32gui.EnumChildWindows(dh, _cb, None)
            except Exception:
                pass
        return "\n".join(chunks)
    except Exception:
        return ""


def fill_folder_dialog(folder_path, timeout=8.0):
    """使用 Win32 WM_SETTEXT + BM_CLICK 直接操作 #32770 目录选择框（免疫中文输入法与剪贴板冲突）。"""
    if sys.platform != "win32":
        return {"ok": False, "error": "仅支持 Windows"}
    import win32con
    import win32gui

    deadline = time.time() + float(timeout)
    dialog = 0
    while time.time() < deadline:
        found = []

        def _enum(h, _):
            try:
                if win32gui.IsWindowVisible(h) and win32gui.GetClassName(h) == "#32770":
                    found.append(h)
            except Exception:
                pass
            return True

        win32gui.EnumWindows(_enum, None)
        if found:
            dialog = found[-1]
            break
        time.sleep(0.12)

    if not dialog:
        return {"ok": False, "error": "NO_DIALOG"}

    time.sleep(0.3)
    children = []

    def _ch(h, _):
        try:
            if win32gui.IsWindowVisible(h):
                children.append(h)
        except Exception:
            pass
        return True

    win32gui.EnumChildWindows(dialog, _ch, None)

    edit = 0
    max_w = 0
    for h in children:
        if win32gui.GetClassName(h) == "Edit":
            if win32gui.GetDlgCtrlID(h) == 1152:
                edit = h
                break
            l, t, r, b = win32gui.GetWindowRect(h)
            if (r - l) > max_w:
                max_w = r - l
                edit = h
    if not edit:
        return {"ok": False, "error": "NO_EDIT"}

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPCWSTR]
    user32.SendMessageW.restype = ctypes.c_ssize_t
    user32.SendMessageW(edit, win32con.WM_SETTEXT, 0, str(folder_path))

    btn = 0
    for h in children:
        if win32gui.GetClassName(h) == "Button" and win32gui.GetDlgCtrlID(h) == 1:
            btn = h
            break
    if not btn:
        for h in children:
            if win32gui.GetClassName(h) == "Button":
                txt = win32gui.GetWindowText(h) or ""
                if any(k in txt for k in ("选择", "Select", "确定", "OK")):
                    btn = h
                    break
    if not btn:
        return {"ok": False, "error": "NO_CONFIRM_BUTTON"}

    win32gui.SendMessage(btn, 0x00F5, 0, 0)  # BM_CLICK
    close_dl = time.time() + 3.0
    while time.time() < close_dl:
        if not win32gui.IsWindow(dialog) or not win32gui.IsWindowVisible(dialog):
            return {"ok": True, "dialog": int(dialog), "path": str(folder_path)}
        time.sleep(0.1)
    return {"ok": False, "error": "DIALOG_STILL_OPEN", "dialog": int(dialog)}


# ---------------- 进程清理 / WMI 独立启动 ----------------

def kill_pid_tree(pid):
    try:
        n = int(pid)
        if n <= 0:
            return False
        r = subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(n)],
            capture_output=True,
            timeout=15,
        )
        return r.returncode == 0
    except Exception:
        return False


def kill_image(proc_name):
    if not proc_name:
        return False
    nm = proc_name if proc_name.lower().endswith(".exe") else proc_name + ".exe"
    if nm.lower() in ("explorer.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "node.exe", "python.exe"):
        return False
    try:
        r = subprocess.run(
            ["taskkill", "/F", "/T", "/IM", nm],
            capture_output=True,
            timeout=15,
        )
        return r.returncode == 0
    except Exception:
        return False


def launch_detached(exe_path, extra_args=None):
    """通过 WMI Win32_Process.Create 脱离父终端 Job Object 启动；回退 Popen 时使用干净白名单环境变量。"""
    args = list(extra_args or [])
    arg_str = " ".join(f'"{a}"' if (" " in a and not a.startswith('"')) else a for a in args)
    cmd_line = f'"{exe_path}"' + (f" {arg_str}" if arg_str else "")
    cwd = os.path.dirname(exe_path) or None
    clean_env = launch_env_allowlist()
    try:
        c_esc = cmd_line.replace("'", "''")
        d_esc = (cwd or "").replace("'", "''")
        ps = (
            f"$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create "
            f"-Arguments @{{ CommandLine = '{c_esc}'; CurrentDirectory = '{d_esc}' }}; "
            f"if ($r.ReturnValue -eq 0) {{ Write-Output $r.ProcessId }}"
        )
        wr = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps],
            capture_output=True,
            timeout=15,
            env=clean_env,
        )
        out = wr.stdout.decode("utf-8", "ignore").strip()
        if out.isdigit():
            return int(out), "wmi"
    except Exception:
        pass
    flags = getattr(subprocess, "DETACHED_PROCESS", 0x00000008) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
    try:
        p = subprocess.Popen(
            [exe_path] + args,
            cwd=cwd,
            env=clean_env,
            creationflags=flags | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        return p.pid, "popen-breakaway"
    except OSError:
        p = subprocess.Popen(
            [exe_path] + args,
            cwd=cwd,
            env=clean_env,
            creationflags=flags,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        return p.pid, "popen-detached"


def cdp_ready(port, timeout=1.5):
    if not port or int(port) <= 0:
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{int(port)}/json/version", timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            return bool(data.get("webSocketDebuggerUrl"))
    except Exception:
        return False


def pick_main_page(browser, preferred_hint=""):
    pages = []
    for ctx in browser.contexts:
        for pg in ctx.pages:
            try:
                url = (pg.url or "").lower()
                if url.startswith(("devtools://", "chrome-extension://", "chrome://")):
                    continue
                if "react-screenshots" in url or "splash" in url:
                    continue
                pages.append(pg)
            except Exception:
                continue
    if not pages:
        return None
    best = pages[0]
    best_sc = -10.0
    hint = (preferred_hint or "").lower()
    for pg in pages:
        sc = 0.0
        try:
            url = (pg.url or "").lower()
            title = (pg.title() or "").lower()
            if hint and (hint in url or hint in title):
                sc += 10
            if pg.locator(".ProseMirror, [contenteditable='true'], textarea, [role='textbox']").count() > 0:
                sc += 20
            vp = pg.evaluate("() => ({w: window.innerWidth || 0, h: window.innerHeight || 0})")
            sc += (vp.get("w", 0) * vp.get("h", 0)) / 100000.0
        except Exception:
            pass
        if sc > best_sc:
            best_sc = sc
            best = pg
    return best


def wait_for_cdp_page(pw, port, timeout=25, hint=""):
    url = f"http://127.0.0.1:{int(port)}"
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        if cdp_ready(port, timeout=1.2):
            try:
                browser = pw.chromium.connect_over_cdp(url)
                pg = pick_main_page(browser, hint)
                if pg:
                    return browser, pg
                browser.close()
            except Exception as e:
                last_err = str(e)
        time.sleep(0.5)
    raise RuntimeError(f"等待 CDP 端口 {port} 页面超时（{timeout}s）：{last_err}")


def find_uia_window(proc_name, title_re="", timeout=15):
    from pywinauto import Desktop
    deadline = time.time() + timeout
    rx = re.compile(title_re, re.I) if title_re else None
    while time.time() < deadline:
        pids = set(list_pids(proc_name))
        if pids:
            best = None
            best_area = 0
            for w in Desktop(backend="uia").windows():
                try:
                    if w.process_id() not in pids:
                        continue
                    if not w.is_visible():
                        continue
                    if rx and not rx.search(w.window_text() or ""):
                        continue
                    r = w.rectangle()
                    area = max(0, r.width()) * max(0, r.height())
                    if area > best_area and r.width() >= 200 and r.height() >= 150:
                        best = w
                        best_area = area
                except Exception:
                    continue
            if best:
                return best
        time.sleep(0.4)
    return None


def graceful_close_uia(proc_name):
    closed = 0
    try:
        from pywinauto import Desktop
        pids = set(list_pids(proc_name))
        for w in Desktop(backend="uia").windows():
            try:
                if w.process_id() in pids:
                    w.close()
                    closed += 1
            except Exception:
                continue
    except Exception:
        pass
    return closed


def resolve_cli_exe(launch_str):
    s = (launch_str or "").strip()
    if s.startswith('"'):
        end = s.find('"', 1)
        if end > 1:
            return s[1:end]
    return s.split()[0] if s else ""


def parse_launch_argv(launch_str):
    import shlex
    try:
        return shlex.split(launch_str, posix=False)
    except Exception:
        return [launch_str]


def strip_quotes(s):
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    return s
