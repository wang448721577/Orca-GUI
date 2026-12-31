# -*- coding: utf-8 -*-
"""Electron/Chromium 桌面软件与 IDE 统一 7 步驱动引擎（CDP DOM 优先 + UIA/快捷键自动降级）。"""
import argparse
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common_ops import (
    cdp_ready, electron_launch_args, emit, find_uia_window, graceful_close_uia,
    kill_image, launch_detached, list_pids, load_config, load_state,
    probe_desktop_access, save_state, wait_for_cdp_page,
)

DEFAULT_EDITOR_CSS = ".ProseMirror, textarea, [contenteditable='true'], [role='textbox']"
NEW_TASK_RE = r"^(新建任务|新任务|新对话|新建对话|开始新对话|开启新对话|新建智能体任务|New Chat|New Task|New Thread)$"
SEND_RE = r"^(发送|发送消息|Send|Submit)$"
STOP_RE = r"停止|Stop|Cancel|中止|终止"


def _recipe_css(cfg, key):
    sels = ((cfg.get("selectors") or {}).get(key) or [])
    return [s["css"] for s in sels if s.get("kind") == "cdp" and s.get("css")]


def _clean_model_name(s):
    """去掉模型项后面的价格/折扣标注：'GLM-5.4 订阅优先 0.69x' → 'GLM-5.4'。
    2026-12-31 补：Qoder 计价用乘号「0.1×」、徽标「上新」；AutoClaw 消耗标 低/中/高 + 「限时半价」。"""
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    for _ in range(4):
        s = re.sub(r"(?:\s+(?:订阅优先|夜间折扣|闲时折扣|限时半价|限时免费|限时|免费|半价|折扣|专属补贴|补贴|新增|新品|上新|新|NEW|升级|官方推荐|限免|支持图片|支持视觉|Free|Paid|低|中|高))+\s*$", "", s, flags=re.I)
        s = re.sub(r"\s+[0-9]+(?:\.[0-9]+)?[x×]\s*$", "", s, flags=re.I)
        s = s.strip()
    return s


# 纯强度词不是模型名（2026-12-31 MiniMax 把强度滑条卡的「Max」当模型读进来；AStudio 强度档位 None/High/Max）
INTENSITY_ONLY = {"low", "medium", "high", "xhigh", "highextra", "max", "ultra", "none",
                  "minimal", "instant", "persistent", "off",
                  "低", "中", "高", "较高", "极致", "极高", "最高", "经济"}
# 菜单里的功能入口不是模型（点了会弹管理页/设置页）：Qoder「模型管理」、AutoClaw「添加自定义模型」等
NON_MODEL_RE = re.compile(r"(管理|折扣说明|供应商)$|^(添加|自定义|新建|管理|切换供)|^(Older models?|旧模型|更多模型)$", re.I)


def _close_blocking_modal(page):
    """点到锁定/不可用模型会弹挡屏弹窗 → 收掉它，返回 True = 确实有弹窗被收掉。

    覆盖两类（2026-12-31 实测）：
    ① MiniMax「选择套餐」定价窗（pricing-modal）
    ② Capy 区域限制弹窗（base-ui portal dialog，「Free version isn't available in your region」）
    不收掉的话后续 04_input_prompt 会被挡住退 UIA。
    """
    modal_sel = ("[data-testid='pricing-modal'], [class*='pricing-opaque'], "
                 "[data-base-ui-portal] [role='dialog'], [data-base-ui-portal] [data-slot='dialog-overlay']")
    try:
        modal = page.locator(modal_sel).first
        if modal.count() == 0 or not modal.is_visible():
            return False
    except Exception:
        return False
    # 先点关闭按钮（Esc 对 Capy base-ui dialog 无效）：dialog-close / 文案 Close/关闭/知道了/取消
    try:
        btn = page.locator(
            "[data-slot='dialog-close'], [data-testid='pricing-modal'] button, "
            "[role='dialog'] button:has-text('Close'), [role='dialog'] button:has-text('关闭'), "
            "[role='dialog'] button:has-text('知道了'), [role='dialog'] button:has-text('取消'), "
            "[aria-label='关闭'], [aria-label='Close']").first
        if btn.count() > 0 and btn.is_visible():
            btn.click(timeout=2000)
            time.sleep(0.35)
    except Exception:
        pass
    try:
        modal2 = page.locator(modal_sel).first
        if modal2.count() > 0 and modal2.is_visible():
            page.keyboard.press("Escape")
            time.sleep(0.35)
    except Exception:
        pass
    try:
        modal3 = page.locator(modal_sel).first
        return modal3.count() == 0 or not modal3.is_visible()
    except Exception:
        return True


def _safe_click(page, target, rotate=0):
    """点按三策略轮换，返回是否发出了有效点击动作。
    ① press：延迟 down/up（80ms 按压时长）——LinkAI 菜单触发器只认真按压，
       Playwright 瞬时 click 会被它的开关竞态当二次点击又关掉
    ② click：元素 click（带 actionability 检查，普通按钮最稳）
    ③ enter：聚焦 + Enter——AutoClaw 模型菜单鼠标点不开、只有键盘能开
    rotate 决定从哪个策略起试（菜单开合循环按轮次换策略，避免一种无效策略吃满重试）。"""
    order = ["press", "click", "enter"]
    start = int(rotate or 0) % len(order)
    for strat in order[start:] + order[:start]:
        try:
            if strat == "press":
                target.scroll_into_view_if_needed(timeout=1500)
                box = target.bounding_box()
                if not box:
                    continue
                cx = box["x"] + box["width"] / 2
                cy = box["y"] + box["height"] / 2
                page.mouse.move(cx, cy)
                time.sleep(0.12)
                page.mouse.down()
                time.sleep(0.08)
                page.mouse.up()
                return True
            if strat == "click":
                target.click(timeout=3500)
                return True
            if strat == "enter":
                target.focus(timeout=1500)
                page.keyboard.press("Enter")
                return True
        except Exception:
            continue
    return False


def _postprocess_models(models, cfg):
    """清洗模型名 + 去重 + 去强度词/排除词。

    必须在判「有模型可选」之前滤掉强度词：MiniMax 点开模型按钮默认是强度滑条卡，
    此时容器选择器会命中强度标签按钮（文案「Max」）。若把「Max」当模型提前 break，
    就永远不会点二级入口（model-menu-card-header）切换到模型列表态 → 可选模型恒为空。
    """
    excl = {str(x).strip().lower() for x in (cfg.get("model_exclude") or []) if str(x).strip()}
    seen, out = set(), []
    for m in models or []:
        name = _clean_model_name(m.get("name") or "")
        key = name.strip().lower()
        if not key or key in seen or key in excl or key in INTENSITY_ONLY or NON_MODEL_RE.search(key):
            continue
        seen.add(key)
        out.append({"idx": m.get("idx"), "name": name, "locked": bool(m.get("locked"))})
    return out


def _model_trigger_css(cfg):
    # 优先点真正的触发按钮；只点外层容器（如 div.cr-model-selector）不会展开菜单
    return _recipe_css(cfg, "model_button") + [
        "button.cr-model-selector__trigger",
        "button.core-model-select-trigger",
        "button[aria-label^='选择模型']",
        "button[aria-label^='模型'], button[aria-label^='Model:'], button[aria-label^='Select model']",
        "[class*='model-selector__trigger']",
        "[class*='model-selector'] button",
        ".mavis-model-selector-trigger",
        "[data-testid*='model-selector']",
        "[class*='model-selector']",
        "[class*='modelSelector']",
        "[class*='model-trigger']",
        "[class*='modelTrigger']",
        "[class*='composer-model']",
    ]


def _pick_model_trigger(page, cfg):
    for css in _model_trigger_css(cfg):
        try:
            loc = page.locator(css)
            for i in range(min(loc.count(), 10)):
                el = loc.nth(i)
                if el.is_visible():
                    return el
        except Exception:
            continue
    # 兜底（2026-12-31 实测 8 个软件类名全不匹配）：按可访问名/短文本找「模型」按钮。
    # 注意别被插件市场「生成 3D 模型」这类长文案误中（只认命名属性或 ≤40 字符的短按钮文本）。
    # 2026-12-31 修正：bad 排除词只否决纯文本命中——AStudio 触发器 aria-label 是
    # 「切换模型和推理设置」，含「设置」被误杀；命名属性含「切换模型/选择模型」是强语义，不许 bad 否决。
    try:
        found = page.evaluate("""() => {
          document.querySelectorAll('[data-relay-model-trigger]').forEach(e => e.removeAttribute('data-relay-model-trigger'));
          const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.width < 700 && r.height < 200; };
          const namedRe = /(选择模型|切换模型|模型和推理|模型与|选择推理|推理强度|模型使用强度|模型与推理|模型[:：]|Select model|Model select)/i;
          const textRe = /(选择模型|切换模型|推理强度|模型使用强度|模型[:：]|Select model)/i;
          const bad = /(发送|运行|停止|新建|删除|保存|订阅|安装|详情|插件|3D|生成)/;
          const els = Array.from(document.querySelectorAll('button,[role=button],[role=combobox],[aria-haspopup],[class*="trigger"],[class*="model-effort"],[class*="modelEffort"],[class*="model-trigger"],[class*="composer-model"]')).filter(e => {
            if (!vis(e) || e.closest('.menubar-menu-button, .codebuddy-menubar')) return false;
            const named = ((e.getAttribute('aria-label')||'') + ' ' + (e.getAttribute('title')||'')).trim();
            const txt = (e.innerText||'').trim().replace(/\\s+/g,' ');
            const hitNamed = named.length < 80 && namedRe.test(named) && !bad.test(named);
            const hitText = txt.length <= 40 && textRe.test(txt) && !bad.test(txt);
            // 类名带 model-effort / model-trigger（AStudio/Qoder 系）本身就是模型触发器
            const cls = ((e.className && e.className.baseVal !== undefined ? e.className.baseVal : (e.className || '')) + '');
            const hitCls = /model-effort|modelEffort|model-trigger|modelTrigger|composer-model|model-control|modelControl/i.test(cls) && !bad.test(txt);
            return hitNamed || hitText || hitCls;
          });
          if (!els.length) return false;
          // 真按钮优先于内部 span/svg，其次按文本短者
          els.sort((a,b)=>{
            const ba = (a.tagName === 'BUTTON' || a.getAttribute('role') === 'button') ? 0 : 1;
            const bb = (b.tagName === 'BUTTON' || b.getAttribute('role') === 'button') ? 0 : 1;
            return (ba - bb) || (((a.innerText||'').length) - ((b.innerText||'').length));
          });
          els[0].setAttribute('data-relay-model-trigger','1');
          return true;
        }""")
        if found:
            el = page.locator("[data-relay-model-trigger]").first
            try:
                if el.is_visible():
                    return el
            except Exception:
                pass
    except Exception:
        pass
    return None


def _current_model_text(page, cfg, wait_sec=0.0):
    css_list = _model_trigger_css(cfg)
    def _read_once():
        try:
            txt = page.evaluate("""(sels) => {
              for (const s of sels) {
                try {
                  const els = Array.from(document.querySelectorAll(s)).filter(e => {
                    const r = e.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  });
                  for (const e of els) {
                    let t = (e.innerText || '').trim().replace(/\\s+/g, ' ');
                    if (!t) {
                      // 按钮暂时只渲染图标/文本为空时，用 aria-label/title 兜底（如 "Select model: X"、"选择模型，当前：X"）
                      const attrs = [e.getAttribute('aria-label'), e.getAttribute('title')].concat(
                        Array.from(e.querySelectorAll('[aria-label],[title]')).map(x => x.getAttribute('aria-label') || x.getAttribute('title') || ''));
                      for (const a of attrs) {
                        if (!a) continue;
                        const mm = a.match(/(?:当前[:：]|Select model[:：]|模型[:：])\\s*(.+)$/i);
                        if (mm) { t = mm[1].trim(); break; }
                      }
                    }
                    if (t) return t;
                  }
                } catch (e) {}
              }
              return '';
            }""", css_list) or ""
            return _clean_model_name(txt)
        except Exception:
            return ""
    if wait_sec <= 0:
        return _read_once()
    dl = time.time() + wait_sec
    t = ''
    while time.time() < dl:
        t = _read_once()
        if t:
            return t
        time.sleep(0.3)
    return t


def _pick_editor_locator(page, cfg):
    css_list = _recipe_css(cfg, "input") + [DEFAULT_EDITOR_CSS]
    for css in css_list:
        try:
            loc = page.locator(css)
            cnt = loc.count()
            best = None
            best_sc = -1
            for i in range(min(cnt, 10)):
                el = loc.nth(i)
                if not el.is_visible():
                    continue
                box = el.bounding_box() or {"x": 0, "y": 0, "width": 0, "height": 0}
                if box["width"] < 40 or box["height"] < 14:
                    continue
                sc = box["width"] * box["height"] + box["y"] * 10
                if sc > best_sc:
                    best_sc = sc
                    best = el
            if best is not None:
                return best, css
        except Exception:
            continue
    return None, ""


def _dry_run_emit(step, cfg, driver, action, t0, extra=None):
    """--dry-run 统一短路：只读探测当前状态，绝不点击 / 启动 / 关闭任何东西。"""
    payload = {
        "ok": True,
        "step": step,
        "driver": driver,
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


def _stop_visible(page, cfg):
    """只读：当前页面是否存在「停止」控件。返回 (visible, selector)。"""
    sels = _recipe_css(cfg, "stop_button") + [
        "[data-testid*='stop-button']",
        "[aria-label*='停止生成']",
        "[aria-label*='停止']",
        "[aria-label*='Stop']",
    ]
    for sc in sels:
        try:
            if page.locator(sc).count() > 0:
                return True, sc
        except Exception:
            continue
    return False, ""


def _send_visible(page, cfg):
    """只读：当前页面是否存在「发送」控件。返回 (visible, selector)。"""
    for sc in _recipe_css(cfg, "send_button"):
        try:
            if page.locator(sc).first.count() > 0:
                return True, sc
        except Exception:
            continue
    try:
        btn = page.get_by_role("button", name=re.compile(SEND_RE, re.I)).first
        if btn.count() > 0:
            return True, "role=button[name~send]"
    except Exception:
        pass
    return False, ""


def _editor_text(page, cfg):
    """只读：读回输入框当前内容。返回 (text, selector)。"""
    ed, css = _pick_editor_locator(page, cfg)
    if ed is None:
        return "", ""
    try:
        return (ed.inner_text() or ed.input_value() or ""), css
    except Exception:
        return "", css


def op_start(agent_dir, cfg, args):
    t0 = time.time()
    exe = cfg.get("exe", "")
    proc_name = cfg.get("gui_process", "") or os.path.basename(exe)
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        pids_now = list_pids(proc_name)
        _dry_run_emit("01_start", cfg, "cdp", "dry-run-probe", t0, {
            "exe": exe,
            "cdp_port": port,
            "pids": pids_now,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if not exe or not os.path.exists(exe):
        emit({"ok": False, "step": "01_start", "driver": "cdp", "agent": cfg["id"], "error": f"找不到可执行文件: {exe}",
              "verified": False, "verify_detail": {"reason": "exe_missing", "exe": exe},
              "verify_error": "exe_not_found"})
        sys.exit(1)

    pids = list_pids(proc_name)
    action = "already-running-cdp" if (pids and cdp_ready(port)) else "launched-with-cdp"
    launch_mode = ""
    if pids and not cdp_ready(port):
        if args.restart_if_no_cdp:
            graceful_close_uia(proc_name)
            time.sleep(1.5)
            if list_pids(proc_name):
                kill_image(proc_name)
                time.sleep(1.5)
            pids = list_pids(proc_name)
            action = "restarted-with-cdp"
        else:
            # Soft degrade to UIA readiness check if user wants to keep running app
            win = find_uia_window(proc_name, timeout=6)
            save_state(agent_dir, {"pids": pids, "cdp_active": False, "last_step": "01_start"})
            emit({
                "ok": bool(win),
                "step": "01_start",
                "driver": "cdp->uia",
                "agent": cfg["id"],
                "action": "already-running-no-cdp-uia-fallback",
                "cdp_port": port,
                "cdp_active": False,
                "pids": pids,
                "window_title": win.window_text() if win else "",
                # 降级到 UIA：CDP 通道并未就绪，后续 02~06 只能靠 UIA/快捷键盲操作 → 不算已核验
                "verified": False,
                "verify_detail": {
                    "fallback": "uia",
                    "cdp_ready": False,
                    "window_found": bool(win),
                    "reason": "cdp_not_ready_fallback_uia",
                },
                "verify_error": "cdp_not_ready_fallback_uia",
                "elapsed_sec": round(time.time() - t0, 2),
            })
            if not win:
                sys.exit(2)
            return

    if not pids:
        extra = electron_launch_args(port) if port > 0 else []
        extra = extra + [str(a) for a in (cfg.get("launch_args") or [])]
        root_pid, launch_mode = launch_detached(exe, extra)
        save_state(agent_dir, {"root_pid": root_pid, "cdp_port": port})

    # Wait for CDP (if blocked by Electron/MSIX, automatically fall back to UIA window check!)
    cdp_ok = False
    title = ""
    url = ""
    cur_model = ""
    ui_ready = False
    err_cdp = ""
    cdp_wait = min(args.timeout, 18) if port > 0 else 0
    if port > 0:
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=cdp_wait, hint=cfg.get("name", ""))
                dl = time.time() + max(6, args.timeout - (time.time() - t0))
                while time.time() < dl:
                    ed, _ = _pick_editor_locator(page, cfg)
                    cur_model = _current_model_text(page, cfg)
                    if ed and (not cur_model or cur_model != "选择模型" or (time.time() - t0 > 12)):
                        ui_ready = True
                        break
                    if page.locator("button").count() >= 4 and (time.time() - t0 > 10):
                        ui_ready = True
                        break
                    time.sleep(0.5)
                try:
                    title = page.title()
                    url = page.url
                except Exception:
                    pass
                cdp_ok = True
                browser.close()
        except Exception as e:
            err_cdp = str(e)

    pids_now = list_pids(proc_name)
    if not cdp_ok:
        win = find_uia_window(proc_name, timeout=10)
        if not win and not pids_now:
            emit({
                "ok": False,
                "step": "01_start",
                "driver": "cdp->uia",
                "agent": cfg["id"],
                "error": f"CDP 未开启({err_cdp[:120]})且未检测到窗口",
                "pids": pids_now,
                "verified": False,
                "verify_detail": {"fallback": "uia", "cdp_ready": False, "window_found": False, "cdp_note": err_cdp[:120]},
                "verify_error": "cdp_not_ready_no_window",
                "elapsed_sec": round(time.time() - t0, 2),
            })
            sys.exit(3)
        save_state(agent_dir, {"pids": pids_now, "cdp_active": False, "last_step": "01_start"})
        emit({
            "ok": True,
            "step": "01_start",
            "driver": "cdp->uia",
            "agent": cfg["id"],
            "action": action + "-uia-fallback",
            "launch_mode": launch_mode,
            "cdp_port": port,
            "cdp_active": False,
            "cdp_note": err_cdp[:120],
            "pids": pids_now,
            "window_title": win.window_text() if win else "",
            # 这里正是历史假成功点：CDP 起不来却 ok=true。默认模式保留 ok，verified 如实置 false
            "verified": False,
            "verify_detail": {
                "fallback": "uia",
                "cdp_ready": False,
                "window_found": bool(win),
                "cdp_note": err_cdp[:120],
                "reason": "cdp_not_ready_fallback_uia",
            },
            "verify_error": "cdp_not_ready_fallback_uia",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return

    save_state(agent_dir, {"pids": pids_now, "cdp_port": port, "cdp_active": True, "last_step": "01_start", "last_model": cur_model})
    emit({
        "ok": True,
        "step": "01_start",
        "driver": "cdp",
        "agent": cfg["id"],
        "action": action,
        "launch_mode": launch_mode,
        "cdp_port": port,
        "cdp_active": True,
        "pids": pids_now,
        "window_title": title,
        "url": url,
        "ui_ready": ui_ready,
        "current_model": cur_model,
        # CDP 真连上并读到页面 = 通道就绪的独立证据
        "verified": True,
        "verify_detail": {
            "channel": "cdp",
            "cdp_ready": True,
            "port": port,
            "page_title": title,
            "url": url,
            "ui_ready": ui_ready,
        },
        "elapsed_sec": round(time.time() - t0, 2),
    })


def op_new_task(agent_dir, cfg, args):
    t0 = time.time()
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("02_new_task", cfg, "cdp", "dry-run-skip", t0, {
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if port > 0 and cdp_ready(port):
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))
                # 动作前快照（只读）：URL / 标题 / 输入框残留文本
                try:
                    url_before = page.url or ""
                except Exception:
                    url_before = ""
                try:
                    title_before = page.title() or ""
                except Exception:
                    title_before = ""
                draft_before, _css_b = _editor_text(page, cfg)

                clicked = False
                for css in _recipe_css(cfg, "new_task"):
                    loc = page.locator(css).first
                    if loc.count() > 0:
                        try:
                            loc.click(timeout=3500)
                            clicked = True
                            break
                        except Exception:
                            pass
                if not clicked:
                    btn = page.get_by_role("button", name=re.compile(NEW_TASK_RE, re.I)).first
                    if btn.count() > 0:
                        btn.click(timeout=3500)
                        clicked = True
                if not clicked:
                    page.keyboard.press("Control+n")
                time.sleep(0.7)
                ed, _ = _pick_editor_locator(page, cfg)

                # 动作后快照（只读）：确认确实进入了「新任务」态
                try:
                    url_after = page.url or ""
                except Exception:
                    url_after = ""
                try:
                    title_after = page.title() or ""
                except Exception:
                    title_after = ""
                draft_after, _css_a = _editor_text(page, cfg)
                browser.close()

                url_changed = bool(url_before and url_after and url_before != url_after)
                title_changed = bool(title_before and title_after and title_before != title_after)
                editor_cleared = (not draft_after.strip()) and (len(draft_before.strip()) > 0 or not draft_before.strip())
                # 判据：必须真的点到了按钮（盲按 Ctrl+N 不算），且出现新任务态的独立证据
                verified = bool(clicked and ed is not None and (url_changed or title_changed or not draft_after.strip()))
                save_state(agent_dir, {"last_step": "02_new_task"})
                emit({
                    "ok": True,
                    "step": "02_new_task",
                    "driver": "cdp",
                    "agent": cfg["id"],
                    "clicked_button": clicked,
                    "editor_ready": ed is not None,
                    "note": "已新建任务（不指定文件夹）",
                    "verified": verified,
                    "verify_detail": {
                        "method": "button-click" if clicked else "hotkey-ctrl-n",
                        "url_before": url_before[:200],
                        "url_after": url_after[:200],
                        "title_before": title_before[:120],
                        "title_after": title_after[:120],
                        "url_changed": url_changed,
                        "title_changed": title_changed,
                        "editor_len_before": len(draft_before.strip()),
                        "editor_len_after": len(draft_after.strip()),
                        "editor_cleared": editor_cleared,
                    },
                    "verify_error": "" if verified else ("new_task_hotkey_only" if not clicked else "new_task_not_confirmed"),
                    "elapsed_sec": round(time.time() - t0, 2),
                })
                return
        except Exception as e:
            pass
    # UIA fallback
    import uia_ops
    return uia_ops.op_new_task(agent_dir, cfg, args)


def op_select_model(agent_dir, cfg, args):
    t0 = time.time()
    port = int(cfg.get("cdp_port") or 0)
    want = (args.model or "").strip()
    if getattr(args, "dry_run", False):
        _dry_run_emit("03_select_model", cfg, "cdp", "dry-run-skip", t0, {
            "requested": want,
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if port > 0 and cdp_ready(port):
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))
                # 上一步残留的「选择套餐」弹窗会挡住一切点击 → 先收掉
                _close_blocking_modal(page)
                # 停止生成/新消息后界面可能短暂重渲染，模型按钮文本偶发读空 → 短等重试，避免 before/after 都读成空串误报失败
                before = _current_model_text(page, cfg, 2.0)
                # 目标就是当前模型（如当前 "Gemini Helium Medium" 对目标 "Gemini Helium"）：
                # 直接返回、不展开模型菜单——展开后若不点选，菜单会一直浮着挡住输入框，
                # 导致正式执行时紧接着的 04_input_prompt 点击输入框超时、退到 UIA 注入失败。
                if before and want and want.lower() in before.lower():
                    browser.close()
                    save_state(agent_dir, {"last_step": "03_select_model", "last_model": before, "previous_model": before})
                    emit({
                        "ok": True,
                        "step": "03_select_model",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "action": "already-current",
                        "requested": want,
                        "before_model": before,
                        "after_model": before,
                        "changed": False,
                        "verified": True,
                        "verify_detail": {
                            "model_before": before,
                            "model_after": before,
                            "changed": False,
                            "reason": "already_current_no_menu_open",
                        },
                        "verify_error": "",
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    return
                # 新建任务/页面切换后按钮可能晚几百毫秒才挂上，短等重试避免误判「找不到模型下拉」
                trg = None
                dl_trg = time.time() + 6
                while time.time() < dl_trg:
                    trg = _pick_model_trigger(page, cfg)
                    if trg is not None:
                        break
                    time.sleep(0.4)
                if trg is None:
                    browser.close()
                    emit({
                        "ok": True,
                        "step": "03_select_model",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "action": "keep-default-no-selector",
                        "before_model": before,
                        "after_model": before,
                        "note": "未检测到通用模型下拉按钮，保持软件默认模型",
                        # 没有任何「模型真的换了」的证据 → 默认模式保留 ok=true，verified 如实置 false
                        "verified": False,
                        "verify_detail": {
                            "model_before": before,
                            "model_after": before,
                            "changed": False,
                            "reason": "model_selector_not_found",
                        },
                        "verify_error": "model_not_changed",
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    return
                menu_sel = ", ".join(_recipe_css(cfg, "model_item") + [
                    "[data-testid='model-menu-card-models'] button",
                    ".mavis-menu-item", ".cr-model-selector__item", ".core-model-select-model-item",
                    ".agy-overlay-item[data-testid='model-selector-effort-group-row']", "[role='option']",
                    # 变体视图兜底（2026-12-23）：TRAE CN 的 SOLO/新视图里模型项类名会变，
                    # 只认老类名会读出「可选 0 项」→ 正式执行被快速测试闸门拦住，用户看到「没有反应」
                    "[role='menuitemradio']", "[data-model-base]", "[class*='model-item']", "[class*='modelItem']"])
                sub_css = _recipe_css(cfg, "model_sub_button")
                sub_sel = ", ".join(sub_css)
                sub_vis_sel = ", ".join(s + ":visible" for s in sub_css) if sub_css else ""
                _menu_js = """([sel, subSel]) => {
                      const vis = e => {
                        if (e.closest('.codebuddy-menubar, .menubar-menu-button, .menubar-menu-title')) return false;
                        const r = e.getBoundingClientRect();
                        return r.width > 0 && r.height > 0;
                      };
                      document.querySelectorAll('[data-relay-model-idx]').forEach(e => e.removeAttribute('data-relay-model-idx'));
                      const items = Array.from(document.querySelectorAll(sel)).filter(vis);
                      items.forEach((e, idx) => e.setAttribute('data-relay-model-idx', String(idx)));
                      return {
                        sub: subSel ? Array.from(document.querySelectorAll(subSel)).filter(vis).length : 0,
                        effort: !!Array.from(document.querySelectorAll('.mavis-model-effort-slider, [data-testid="model-effort-slider"]')).filter(vis).length,
                        models: items.map((e, idx) => {
                          // 首选结构化模型名：Antigravity 的 data-model-base、WorkBuddy/TRAE 的 item-name 子节点
                          let name = (e.getAttribute('data-model-base') || '').trim();
                          if (!name) {
                            const nm = e.querySelector('.cr-model-selector__item-name, .core-model-select-model-item-name');
                            if (nm) name = (nm.innerText || '').trim();
                          }
                          if (!name) {
                            const lines = (e.innerText || '').split(/\\n+/).map(s => s.trim()).filter(Boolean);
                            name = lines[0] || '';
                          }
                          // 「升级」标签 = 付费锁定模型（点它会弹「选择套餐」）
                          const locked = !!(e.querySelector("[data-testid*='access-tag'], [class*='access-tag'], [class*='model-access-tag']"));
                          return { idx, name, locked };
                        }).filter(x => x.name)
                      };
                    }"""
                # 下拉是 toggle：菜单可能已被上一步展开，这时再点一次反而会把它关掉 → 先探测、没展开才点。
                # 有的软件要点两级（模型按钮 → 二级面板里的模型入口）才出列表 → 看到二级入口就先点它。
                # 判「有模型」前先滤强度词：MiniMax 强度滑条卡里的「Max」不是模型（见 _postprocess_models）。
                st = page.evaluate(_menu_js, [menu_sel, sub_sel])
                models = _postprocess_models(st["models"], cfg)
                for _attempt in range(5):
                    if models:
                        break
                    st = page.evaluate(_menu_js, [menu_sel, sub_sel])
                    models = _postprocess_models(st["models"], cfg)
                    if models:
                        break
                    # .first 必须限 visible：DOM 里更早的隐藏 menubar menuitem 会把点击吞掉（3.5s 超时 × 5 轮）
                    tgt = page.locator(sub_vis_sel).first if (st["sub"] > 0 and sub_vis_sel) else trg
                    clicked = False
                    try:
                        # MiniMax 类「强度滑条卡」模式：点整颗按钮只会开滑条；
                        # 点触发器左半（模型名区）才出模型列表 → 空列表且看到滑条就按左半重试
                        if st.get("effort") and not st["sub"]:
                            box = tgt.bounding_box()
                            if box:
                                tgt.click(timeout=3500, position={"x": max(6.0, box.get("width", 40) * 0.18), "y": box.get("height", 30) / 2})
                                clicked = True
                    except Exception:
                        clicked = False
                    if not clicked:
                        # 元素点击卡 stability（AutoClaw 等持续重渲染）→ _safe_click 三级降级；
                        # rotate=_attempt 按轮次换起始策略：press 对 AutoClaw 会假成功吃满重试，下一轮换 click/enter
                        clicked = _safe_click(page, tgt, rotate=_attempt)
                    if not clicked:
                        time.sleep(0.6)
                        continue
                    for _ in range(6):
                        time.sleep(0.5)
                        st = page.evaluate(_menu_js, [menu_sel, sub_sel])
                        models = _postprocess_models(st["models"], cfg)
                        if models:
                            break
                if models:
                    avail_names = [m["name"] for m in models]
                    save_state(agent_dir, {"live_models": avail_names})
                if args.list:
                    page.keyboard.press("Escape")
                    browser.close()
                    emit({
                        "ok": True,
                        "step": "03_select_model",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "action": "list",
                        "current_model": before,
                        "available_models": [m["name"] for m in models],
                        "locked_models": [m["name"] for m in models if m.get("locked")],
                        "verified": True,
                        "verify_detail": {"reason": "list-only", "current_model": before, "menu_items": len(models)},
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    return
                hit = None
                if want:
                    for m in models:
                        if m["name"].lower() == want.lower():
                            hit = m
                            break
                    if not hit:
                        for m in models:
                            if want.lower() in m["name"].lower() or m["name"].lower() in want.lower():
                                hit = m
                                break
                if not hit:
                    page.keyboard.press("Escape")
                    browser.close()
                    emit({
                        "ok": False,
                        "step": "03_select_model",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "model_not_found": True,
                        "requested": want,
                        "error": f"菜单中未找到匹配「{want}」的模型",
                        "available_models": [m["name"] for m in models],
                        "verified": False,
                        "verify_detail": {"model_before": before, "model_after": before, "changed": False,
                                          "reason": "model_item_not_found", "available_models": [m["name"] for m in models][:20]},
                        "verify_error": "model_not_found",
                    })
                    sys.exit(3)
                el = page.locator('[data-relay-model-idx="%d"]' % int(hit["idx"])).first
                b_in = el.locator("button").first
                target = b_in if b_in.count() > 0 else el
                already = hit["name"].lower() in (before or "").lower()
                if already:
                    # 目标模型就是当前模型 → 不点（点了元素会抖到超时），读回即算到位
                    after = before
                    ok, verified = True, True
                    try:
                        page.keyboard.press("Escape")
                        time.sleep(0.15)
                    except Exception:
                        pass
                else:
                    # 模型项点击 click 优先（rotate=1）：Capy 等自绘行不认 press 的 down/up（假成功不选中）；
                    # click 是 Playwright 原生事件序列，失败再降级 enter/press
                    if not _safe_click(page, target, rotate=1):
                        raise RuntimeError(f"点击模型项失败: {hit['name']}")
                    time.sleep(0.4)
                    # 「升级」锁定模型点开会弹「选择套餐」定价窗 → 收掉并如实报 model_locked，
                    # 不能把弹窗留在屏幕上（会挡住后续 04_input_prompt 的输入框点击）
                    locked_opened = _close_blocking_modal(page)
                    after = _current_model_text(page, cfg)
                    dl_after = time.time() + 2.6
                    while time.time() < dl_after:
                        if after and (not before or after != before):
                            break
                        time.sleep(0.3)
                        after = _current_model_text(page, cfg)
                    ok = bool(after) and (hit["name"].lower() in after.lower() or want.lower() in after.lower())
                    # 只有「读回的当前模型文本确实变了」才算核验通过；before 没读到时只要 after 命中目标即算成功
                    verified = bool(ok and ((not before) or before != after))
                    if locked_opened and not ok:
                        ok, verified = False, False
                # 保险：选完若菜单还浮着（某些分组行点选只高亮不收菜单）→ Esc 收掉，避免挡住下一次注入
                try:
                    menu_open = page.evaluate("""(sel) => Array.from(document.querySelectorAll(sel)).some(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })""", menu_sel)
                    if menu_open:
                        page.keyboard.press("Escape")
                        time.sleep(0.2)
                except Exception:
                    pass
                browser.close()
                save_state(agent_dir, {"last_step": "03_select_model", "last_model": after, "previous_model": before})
                model_locked = bool(locals().get("locked_opened") and not ok)
                emit({
                    "ok": ok,
                    "step": "03_select_model",
                    "driver": "cdp",
                    "agent": cfg["id"],
                    "requested": want,
                    "matched": hit["name"],
                    "before_model": before,
                    "after_model": after,
                    "changed": before != after,
                    "verified": verified,
                    "model_locked": model_locked,
                    "error": (f"模型「{hit['name']}」不可用（付费锁定或区域限制，点击弹出提示窗），已收掉弹窗并保持原模型"
                              if model_locked else ""),
                    "verify_detail": {
                        "model_before": before,
                        "model_after": after,
                        "matched": hit["name"],
                        "changed": before != after,
                        "model_locked": model_locked,
                        "item_locked_tag": bool(hit.get("locked")),
                        "readback_source": "model-selector-innerText",
                    },
                    "verify_error": "" if verified else ("model_locked" if model_locked else "model_not_changed"),
                    "elapsed_sec": round(time.time() - t0, 2),
                })
                if not ok:
                    sys.exit(4)
                return
        except Exception as e:
            pass
    import uia_ops
    return uia_ops.op_select_model(agent_dir, cfg, args)


# ---- 03b 权限门（2026-12-23，用户定的规矩）：每次选/换完模型、注入指令前，把权限设成「完全访问 / 全自动」 ----
# 各软件叫法不同：WorkBuddy「允许完全访问」(开关) · 商汤小浣熊「完整权限」(标准/扩展/完整 三选一)
#   · TRAE CN「完全访问」(手动审批→自动审批→完全访问) · Antigravity「全自动」(请求审阅→智能判断→全自动)
PERM_FULL_RE = re.compile(r"(?:允许)?完全访问|完整权限|全自动|full\s*access|full\s*control|fully\s*autonomous", re.I)
PERM_TRIGGER_FALLBACK = [
    "button.cr-permission-setting",
    "button[aria-label='选择权限']",
    "button[aria-label^='智能体权限预设']",
    "button[class*='permissionModeTrigger']",
    "[class*='permission-setting'] button",
    "[class*='permissionModeRoot'] button",
]
PERM_ITEM_FALLBACK = [
    "[role='menuitemradio']",
    "[role='menuitem']",
    "[role='menuitemcheckbox']",
    "[role='option']",
    "[class*='permissionModeItem']",
    "[class*='cr-permission-panel__row']",
    "input[role='switch']",
    "button",
]

_PERM_PROBE_JS = """([trigSels, itemSels]) => {
  const vis = e => {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  document.querySelectorAll('[data-relay-perm]').forEach(e => e.removeAttribute('data-relay-perm'));
  const FULL = /(?:允许)?完全访问|完整权限|全自动|full\\s*access|full\\s*control|fully\\s*autonomous/i;
  const out = { trigger_found: false, trigger_text: '', item_count: 0, popup_count: 0, chosen_text: '', chosen_selected: false, chosen_is_switch: false };
  let trig = null;
  let trigRoot = null;
  for (const s of trigSels) {
    try {
      for (const e of Array.from(document.querySelectorAll(s))) { if (vis(e)) { trig = e; break; } }
    } catch (e) {}
    if (trig) break;
  }
  if (trig) {
    out.trigger_found = true;
    // 排除范围取「触发行整体」而不只是按钮：trae-cn 的档位名标签（permissionModeTriggerLabel 等）
    // 是按钮的兄弟节点，只排除按钮会把「完全访问」标签误当成可点的选项
    const trigRoot2 = trig.closest("[class*='permissionModeRoot'], [class*='permission-setting'], [class*='permission-trigger']") || trig;
    trigRoot = trigRoot2;
    trig.setAttribute('data-relay-perm', 'trigger');
    out.trigger_text = (((trig.innerText || '') + ' ' + (trig.getAttribute('aria-label') || '') + ' ' + (trig.getAttribute('title') || '')) || '').trim().replace(/\\s+/g, ' ');
  }
  // 菜单/面板是否浮着（与具体文案无关）：用来判断「要不要再点一次触发器」。
  // 注意排除常驻菜单栏（trae-cn/workbuddy 顶部 menubar 的 role=menuitem 永远可见，会误判成「弹层已开」）
  for (const s of ["[role='menu']", "[role='listbox']", "[role='dialog']", "[role='menuitemradio']", "[role='menuitem']", "[class*='permissionModePopover']", "[class*='cr-permission-panel']", "[class*='modal']", "[class*='Modal']", "[class*='ialog']", "[class*='onfirm']"]) {
    try {
      // 只认浮层（fixed/absolute）：页面常驻的 dialog/菜单类容器会误判成「弹层已开」
      out.popup_count += Array.from(document.querySelectorAll(s)).filter(e => {
        if (!vis(e) || e.closest('[class*="menubar"]')) return false;
        const pos = getComputedStyle(e).position;
        return pos === 'fixed' || pos === 'absolute';
      }).length;
    } catch (e) {}
  }
  const cands = [];
  const seen = new Set();
  const clsOf = e => (e.className && e.className.baseVal !== undefined ? e.className.baseVal : (e.className || '')).toString();
  // 确认弹窗里的元素优先（workbuddy 开完全访问、raccoon 选完整权限都会弹确认框）。
  // 不能用 role=dialog 判断——权限浮层自己就挂在 wb-popover[dialog] 下面，全都会中；
  // 用类名子串判断（raccoon 的弹窗是 rt-BaseDialogContent 这种驼峰命名，按词切分匹配不到）
  const inModal = e => {
    for (let p = e; p && p !== document.body; p = p.parentElement) {
      if (/modal|dialog|confirm/i.test(clsOf(p))) return true;
    }
    return false;
  };
  const isBtn = e => e.tagName === 'BUTTON' || e.getAttribute('role') === 'button'
    || /(^|[\\s\\-_])button([\\s\\-_]|$)/i.test(clsOf(e));
  for (const s of itemSels) {
    let els = [];
    try { els = Array.from(document.querySelectorAll(s)); } catch (e) { continue; }
    for (const e of els) {
      if (seen.has(e)) continue;
      seen.add(e);
      if (trigRoot && (e === trigRoot || trigRoot.contains(e) || e.contains(trigRoot))) continue;
      if (!vis(e)) continue;
      // 只认「短文案」上的档位名（innerText ≤60 字 或 aria ≤40 字）：
      // 防止误抓整段提问/描述文本里恰好带「全自动/完全访问」字样的按钮（trae-cn 导航点按钮实测踩过）
      const inner = (e.innerText || '').trim().replace(/\\s+/g, ' ');
      const aria = (e.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
      const basis = (inner && inner.length <= 60) ? inner : ((aria && aria.length <= 40) ? aria : '');
      if (!basis || !FULL.test(basis)) continue;
      const r = e.getBoundingClientRect();
      cands.push({ el: e, area: r.width * r.height, basis, mod: inModal(e) ? 0 : 1, btn: isBtn(e) ? 0 : 1 });
    }
  }
  out.item_count = cands.length;
  if (cands.length) {
    // 排序：确认弹窗内 > 按钮形态 > 面积最小（弹窗确认键 > 档位选项/开关）
    cands.sort((a, b) => (a.mod - b.mod) || (a.btn - b.btn) || (a.area - b.area));
    const e = cands[0].el;
    e.setAttribute('data-relay-perm', 'item');
    out.chosen_text = cands[0].basis;
    const isSwitch = e.tagName === 'INPUT' && (e.getAttribute('role') === 'switch' || e.type === 'checkbox' || e.type === 'radio');
    out.chosen_is_switch = isSwitch;
    let selected = false;
    if (isSwitch) selected = (e.checked === true || e.getAttribute('aria-checked') === 'true');
    if (e.getAttribute('aria-checked') === 'true' || e.getAttribute('data-state') === 'checked') selected = true;
    for (let p = e; p && p !== document.body; p = p.parentElement) {
      if (!p.getAttribute) continue;
      if (p.getAttribute('aria-checked') === 'true' || p.getAttribute('data-state') === 'checked') { selected = true; break; }
      const pc = (p.className && p.className.baseVal !== undefined ? p.className.baseVal : (p.className || '')).toString();
      if (/(^|[\\s\\-_])(on|active|selected|checked)([\\s\\-_]|$)/i.test(pc)) { selected = true; break; }
    }
    out.chosen_selected = selected;
  }
  // 确认弹窗里「我已知晓风险」类勾选项：workbuddy/raccoon 实测不勾的话确认键按不动 → 单独标记出来先勾
  out.modal_unchecked = 0;
  for (const e of Array.from(document.querySelectorAll("input, [role='checkbox']"))) {
    if (!vis(e)) continue;
    if (!inModal(e)) continue;
    const isBox = e.getAttribute('role') === 'checkbox' || e.type === 'checkbox'
      || /heckbox/i.test(clsOf(e)) || (e.tagName === 'INPUT' && (e.getBoundingClientRect().width * e.getBoundingClientRect().height) < 500);
    if (!isBox) continue;
    const checked = e.checked === true || e.getAttribute('aria-checked') === 'true' || e.getAttribute('data-state') === 'checked';
    if (!checked) {
      out.modal_unchecked += 1;
      if (!document.querySelector("[data-relay-perm='check']")) e.setAttribute('data-relay-perm', 'check');
    }
  }
  // 确认弹窗的「肯定键」（如 trae-cn 的「启用」）：键名常常不含档位名，档位名匹配抓不到 → 单独标记。
  // 只认「所属小范围文案里带档位名」的肯定键，避免误按别的弹窗的确定键。
  out.modal_confirm = false;
  for (const b of Array.from(document.querySelectorAll("button")).filter(vis)) {
    // 触发行不算（workbuddy 的触发按钮文案就是「允许完全访问」，会被误认成确认键）
    if (trigRoot && (b === trigRoot || trigRoot.contains(b))) continue;
    const t = (b.innerText || '').trim().replace(/\\s+/g, ' ');
    if (!t || t.length > 12) continue;
    if (/(取消|关闭|Cancel|^No$)/i.test(t)) continue;
    if (!/(启用|确认|同意|继续|允许|开启|确定|^OK$|^Yes$)/i.test(t)) continue;
    let matched = false;
    for (let p = b.parentElement, i = 0; p && p !== document.body && i < 8; p = p.parentElement, i++) {
      const s = (p.innerText || '').trim().replace(/\\s+/g, ' ');
      if (s.length > 600) break;
      if (FULL.test(s)) { matched = true; break; }
    }
    if (!matched) continue;
    b.setAttribute('data-relay-perm', 'confirm');
    out.modal_confirm = true;
    break;
  }
  return out;
}"""


def _click_perm(page, marker, prefer="dom"):
    """点 [data-relay-perm=marker] 元素：dom/真实点击双路兜底，force 最后一手。

    顺序按 marker 区分（都是实测踩出来的）：
      - trigger（触发按钮）：raccoon 的下拉挂在指针事件上，DOM click 开不了 → 真实点击优先；
      - item/check（档位选项、勾选框）：antigravity 的菜单项会「element is not stable」拒点真实点击，
        trae-cn 的选项真实点击还容易点空把浮层关掉 → DOM click 优先；
      - force 点击会点到抖动元素的框外（把菜单关掉），只配当最后一手。"""
    sel = "[data-relay-perm='%s']" % marker

    def _mouse():
        # 真实鼠标事件（isTrusted）点元素中心：trae-cn 的档位项会忽略合成点击（浮层收起但不选中），
        # 而 playwright 普通点击又会被「元素不稳定」卡住；坐标点击两头都不怕
        box = page.locator(sel).first.bounding_box()
        if not box:
            raise RuntimeError("no bounding box")
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        return True

    def _real():
        page.locator(sel).first.click(timeout=2500)
        return True

    def _dom():
        page.eval_on_selector(sel, "e => e.click()")
        return True

    def _force():
        page.locator(sel).first.click(timeout=2500, force=True)
        return True

    rest = [_real, _dom] if prefer == "pointer" else [_dom, _real]
    for fn in [_mouse] + rest + [_force]:
        try:
            return fn()
        except Exception:
            continue
    return False


def op_set_permission(agent_dir, cfg, args):
    """03b_set_permission：把软件权限设为「完全访问 / 全自动」（每次选/换模型后、注入指令前调用）。

    找不到权限控件 / CDP 未就绪 → 优雅跳过（ok=true），绝不让接力链因权限步失败。
    """
    t0 = time.time()
    step = "03b_set_permission"
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit(step, cfg, "cdp", "dry-run-probe", t0, {
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if not (port > 0 and cdp_ready(port)):
        save_state(agent_dir, {"last_step": step})
        emit({
            "ok": True, "step": step, "driver": "cdp->skip", "agent": cfg["id"],
            "action": "skipped-cdp-not-ready",
            "verified": False,
            "verify_detail": {"reason": "cdp_not_ready", "cdp_port": port},
            "verify_error": "cdp_not_ready",
            "elapsed_sec": round(time.time() - t0, 2),
        })
        return

    trig_sels = _recipe_css(cfg, "permission_button") + PERM_TRIGGER_FALLBACK
    item_sels = _recipe_css(cfg, "permission_item") + PERM_ITEM_FALLBACK

    def _full_state(p):
        """以面板里的真实状态为准（开关 checked / 选项 selected）；没有面板时退回触发器自报的档位名。"""
        if p.get("chosen_is_switch"):
            return bool(p.get("chosen_selected"))
        if p.get("item_count"):
            return bool(p.get("chosen_selected")) or bool(PERM_FULL_RE.search(p.get("trigger_text") or ""))
        return bool(PERM_FULL_RE.search(p.get("trigger_text") or ""))

    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))

        def probe():
            return page.evaluate(_PERM_PROBE_JS, [trig_sels, item_sels])

        p0 = probe()
        # 刚做完别的操作（换模型/关菜单）时输入区可能短暂重渲染，等一下再找一次
        if not p0.get("trigger_found"):
            time.sleep(1.2)
            p0 = probe()
        if not p0.get("trigger_found"):
            browser.close()
            save_state(agent_dir, {"last_step": step})
            emit({
                "ok": True, "step": step, "driver": "cdp", "agent": cfg["id"],
                "action": "no-permission-control",
                "verified": True,
                "verify_detail": {"reason": "permission_trigger_not_found"},
                "verify_error": "",
                "elapsed_sec": round(time.time() - t0, 2),
            })
            return

        # 菜单/面板已经浮着 → 不再点触发器（触发器多是 toggle，再点反而把它收掉）；
        # 没浮着就点开，慢动画/慢渲染给两次机会（antigravity 的权限菜单实测要 ~1 秒才挂上）
        p1 = p0
        for _attempt in range(3):
            if p1.get("item_count") or p1.get("popup_count"):
                break
            _click_perm(page, "trigger", prefer="pointer")
            time.sleep(0.9)
            p1 = probe()

        action = ""
        ok = True
        verified = False
        detail = {}
        # 有档位选项，或前面的点击已经把确认弹窗唤出来了（如 trae-cn「启用完全访问？」）→ 走设置流程；
        # 完全没有可点的放开选项 → 优雅跳过（有的软件只有受限档）
        if p1.get("item_count") or p1.get("modal_confirm") or p1.get("modal_unchecked"):
            if _full_state(p1):
                action = "already-full-permission"
                verified = True
                detail = {
                    "reason": "panel_state_already_full",
                    "trigger_text": p1.get("trigger_text"),
                    "chosen": p1.get("chosen_text"),
                    "chosen_selected": p1.get("chosen_selected"),
                }
            else:
                p = p1
                clicked_any = False
                rounds = []
                for _round in range(4):
                    if _full_state(p):
                        break
                    # 确认弹窗里的「我已知晓风险」勾选项先勾上（workbuddy/raccoon 实测：不勾确认键按不动）
                    while p.get("modal_unchecked"):
                        _click_perm(page, "check")
                        time.sleep(0.4)
                        p = probe()
                    if _full_state(p):
                        break
                    # 确认弹窗的肯定键（trae-cn「启用」/ workbuddy「允许完全访问」）→ 按完回顶部再判
                    if p.get("modal_confirm"):
                        rounds.append({"clicked": _click_perm(page, "confirm"), "chosen": "confirm-button"})
                        time.sleep(0.9)
                        p = probe()
                        continue
                    # 上一轮点击把浮层点关了（trae-cn 合成点击会这样）→ 重新打开再试
                    if not p.get("item_count") and not p.get("popup_count"):
                        _click_perm(page, "trigger", prefer="pointer")
                        time.sleep(0.9)
                        p = probe()
                    clicked = _click_perm(page, "item")
                    clicked_any = clicked_any or clicked
                    rounds.append({"clicked": clicked, "chosen": p.get("chosen_text")})
                    # 生效等一等：开关/选项通常 <1 秒；有的软件点「完整权限」还会弹确认框（raccoon 实测）
                    p_new = None
                    dl = time.time() + 2.2
                    while time.time() < dl:
                        time.sleep(0.5)
                        p_new = probe()
                        if _full_state(p_new) or p_new.get("modal_unchecked") or p_new.get("modal_confirm") \
                                or (p_new.get("item_count") and p_new.get("chosen_text") != p.get("chosen_text")):
                            break
                    p = p_new or probe()
                ok = bool(clicked_any and _full_state(p))
                verified = ok
                action = "set-permission" if ok else "set-permission-not-confirmed"
                detail = {
                    "reason": "clicked_and_readback",
                    "rounds": rounds,
                    "trigger_before": p1.get("trigger_text"),
                    "trigger_after": p.get("trigger_text"),
                    "chosen": p.get("chosen_text"),
                    "chosen_selected": p.get("chosen_selected"),
                }
        else:
            # 没有面板/选项：可能是直接切换按钮 —— 以触发器自报的档位名兜底判断
            if PERM_FULL_RE.search(p1.get("trigger_text") or ""):
                action = "already-full-permission"
                verified = True
                detail = {"reason": "trigger_label_full", "trigger_text": p1.get("trigger_text")}
            else:
                # 权限控件在、档位却不是放开档、又找不到可点的放开选项 → 显式失败让监控重试/唤人，
                # 不能装作「没有权限控件」放过去（那会让接力在受限权限下干跑）
                action = "set-permission-not-confirmed"
                ok = False
                verified = False
                detail = {"reason": "no_permission_options_found", "trigger_text": p1.get("trigger_text")}

        try:
            page.keyboard.press("Escape")
            time.sleep(0.15)
        except Exception:
            pass
        browser.close()

    save_state(agent_dir, {"last_step": step, "permission_full": bool(verified and ok)})
    emit({
        "ok": ok,
        "step": step,
        "driver": "cdp",
        "agent": cfg["id"],
        "action": action,
        "permission_full": bool(verified and ok),
        "verified": verified,
        "verify_detail": detail,
        "verify_error": "" if verified else "permission_not_set",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if not ok:
        sys.exit(4)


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
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("04_input_prompt", cfg, "cdp", "dry-run-skip", t0, {
            "length": len(text),
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if port > 0 and cdp_ready(port):
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))
                ed, used_css = _pick_editor_locator(page, cfg)
                if ed is None:
                    browser.close()
                    raise RuntimeError("CDP 页面未找到可见输入框")
                # 草稿保护（借鉴 divvy RunTurn.Draft）：避免把新旧两段未发送内容拼在一起
                try:
                    existing_draft = (ed.inner_text() or ed.input_value() or "").strip()
                except Exception:
                    existing_draft = ""
                if existing_draft and getattr(args, "check_draft", False) and not getattr(args, "force", False):
                    browser.close()
                    emit({
                        "ok": False,
                        "step": "04_input_prompt",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "hold": "draft",
                        "draft_len": len(existing_draft),
                        "error": f"输入框已有未发送草稿（{len(existing_draft)} 字符），已拒绝覆盖",
                        "verified": False,
                        "verify_detail": {"reason": "draft-hold", "draft_len": len(existing_draft)},
                        "verify_error": "draft_hold",
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    sys.exit(5)
                try:
                    ed.click(timeout=3500)
                except Exception:
                    # 点不上多半有浮层（模型菜单/弹窗）盖着输入框 → Esc 收掉再试一次，再不行才回退 UIA
                    try:
                        page.keyboard.press("Escape")
                        time.sleep(0.35)
                    except Exception:
                        pass
                    ed2 = _pick_editor_locator(page, cfg)
                    ed = (ed2 and ed2[0]) or ed
                    ed.click(timeout=3500)
                time.sleep(0.2)
                if not args.no_clear:
                    page.keyboard.press("Control+a")
                    page.keyboard.press("Backspace")
                    time.sleep(0.15)
                page.keyboard.insert_text(text)
                time.sleep(0.4)
                try:
                    rb = ed.inner_text() or ed.input_value() or ""
                except Exception:
                    rb = ""
                verified = text.strip()[:16] in rb
                browser.close()
                save_state(agent_dir, {"last_step": "04_input_prompt", "last_prompt_len": len(text)})
                emit({
                    "ok": verified,
                    "step": "04_input_prompt",
                    "driver": "cdp",
                    "agent": cfg["id"],
                    "selector": used_css,
                    "length": len(text),
                    "verified": verified,
                    "verify_detail": {
                        "readback_source": "editor-innerText/input_value",
                        "selector": used_css,
                        "expected_head": text.strip()[:16],
                        "readback_len": len(rb),
                        "readback_head": rb.strip()[:32],
                        "match": verified,
                    },
                    "verify_error": "" if verified else "prompt_not_in_input",
                    "elapsed_sec": round(time.time() - t0, 2),
                })
                if not verified:
                    sys.exit(3)
                return
        except Exception:
            pass
    import uia_ops
    return uia_ops.op_input_prompt(agent_dir, cfg, args)


def op_send_run(agent_dir, cfg, args):
    t0 = time.time()
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("05_send_run", cfg, "cdp", "dry-run-skip", t0, {
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if port > 0 and cdp_ready(port):
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))
                send_before, send_sel = _send_visible(page, cfg)
                clicked = False
                # 发送按钮重试（借鉴 divvy RunTurn Submit 20×250ms 重试）：按钮渲染滞后时避免直接误按 Enter
                for _attempt in range(20):
                    for css in _recipe_css(cfg, "send_button"):
                        loc = page.locator(css).first
                        if loc.count() > 0:
                            try:
                                if loc.is_enabled():
                                    loc.click(timeout=2000)
                                    clicked = True
                                    break
                            except Exception:
                                pass
                    if clicked:
                        break
                    try:
                        btn = page.get_by_role("button", name=re.compile(SEND_RE, re.I)).first
                        if btn.count() > 0 and btn.is_enabled():
                            btn.click(timeout=2000)
                            clicked = True
                            break
                    except Exception:
                        pass
                    if _attempt >= 3:
                        break
                    time.sleep(0.25)
                if not clicked:
                    page.keyboard.press("Enter")
                running_seen = False
                stop_sel = ""
                send_after, _ = _send_visible(page, cfg)
                stop_css = _recipe_css(cfg, "stop_button") + ["[data-testid*='stop-button']"]
                dl = time.time() + args.wait_running
                while time.time() < dl:
                    vis, sel = _stop_visible(page, cfg)
                    if vis:
                        running_seen = True
                        stop_sel = sel
                        break
                    if not running_seen and page.locator("[aria-label*='停止'], [aria-label*='Stop']").count() > 0:
                        running_seen = True
                        stop_sel = "[aria-label*=Stop]"
                    if running_seen:
                        break
                    time.sleep(0.25)
                send_gone = bool(send_before and not send_after)
                # 判据：必须真的点到了发送键（只按 Enter 不算）+ 出现运行态独立证据（停止键出现 / 发送键消失）
                verified = bool(clicked and (running_seen or send_gone))
                browser.close()
                save_state(agent_dir, {"last_step": "05_send_run", "running": running_seen})
                emit({
                    "ok": True,
                    "step": "05_send_run",
                    "driver": "cdp",
                    "agent": cfg["id"],
                    "clicked_send": clicked,
                    "running_detected": running_seen,
                    "verified": verified,
                    "verify_detail": {
                        "method": "button-click" if clicked else "hotkey-enter",
                        "send_button_before": send_before,
                        "send_button_after": send_after,
                        "send_button_gone": send_gone,
                        "stop_button_visible": running_seen,
                        "stop_selector": stop_sel,
                        "send_selector": send_sel,
                    },
                    "verify_error": "" if verified else ("send_not_confirmed_enter_only" if not clicked else "send_not_confirmed"),
                    "elapsed_sec": round(time.time() - t0, 2),
                })
                return
        except Exception:
            pass
    import uia_ops
    return uia_ops.op_send_run(agent_dir, cfg, args)


def op_stop_run(agent_dir, cfg, args):
    t0 = time.time()
    port = int(cfg.get("cdp_port") or 0)
    if getattr(args, "dry_run", False):
        _dry_run_emit("06_stop_run", cfg, "cdp", "dry-run-skip", t0, {
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if port > 0 and cdp_ready(port):
        from playwright.sync_api import sync_playwright
        try:
            with sync_playwright() as pw:
                browser, page = wait_for_cdp_page(pw, port, timeout=15, hint=cfg.get("name", ""))
                stop_css = _recipe_css(cfg, "stop_button") + ["[data-testid*='stop-button']", "[aria-label*='停止']", "[aria-label*='Stop']"]
                stop_loc = None
                for sc in stop_css:
                    loc = page.locator(sc).first
                    if loc.count() > 0:
                        stop_loc = loc
                        break
                if stop_loc is None:
                    browser.close()
                    save_state(agent_dir, {"last_step": "06_stop_run", "running": False})
                    emit({
                        "ok": True,
                        "step": "06_stop_run",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "action": "already-idle",
                        "stopped_verified": False,
                        # 找不到停止键 ≠ 任务已停：默认模式保留历史 ok=true，verified 如实置 false
                        "verified": False,
                        "verify_detail": {
                            "stop_button_visible": False,
                            "reason": "stop_button_not_found",
                            "cdp_ready": True,
                        },
                        "verify_error": "stop_button_not_found",
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    return
                try:
                    stop_loc.click(timeout=3500)
                except Exception:
                    # 点击瞬间回答刚好自行跑完 → 停止按钮已消失/元素脱离，按 already-idle 返回，别掉到 UIA 误判成窗口丢失
                    still_there = False
                    for sc in stop_css:
                        try:
                            loc2 = page.locator(sc).first
                            if loc2.count() > 0 and loc2.is_visible():
                                still_there = True
                                break
                        except Exception:
                            pass
                    if still_there:
                        raise
                    browser.close()
                    save_state(agent_dir, {"last_step": "06_stop_run", "running": False})
                    emit({
                        "ok": True,
                        "step": "06_stop_run",
                        "driver": "cdp",
                        "agent": cfg["id"],
                        "action": "already-idle",
                        "stopped_verified": False,
                        "verified": False,
                        "verify_detail": {
                            "stop_button_visible": False,
                            "reason": "stop_button_vanished_before_click",
                            "clicked_stop": False,
                            "cdp_ready": True,
                        },
                        "verify_error": "stop_button_not_found",
                        "elapsed_sec": round(time.time() - t0, 2),
                    })
                    return
                stopped = False
                dl = time.time() + args.wait_stop
                while time.time() < dl:
                    still = False
                    for sc in stop_css:
                        if page.locator(sc).count() > 0:
                            still = True
                            break
                    if not still:
                        stopped = True
                        break
                    time.sleep(0.25)
                # 停完之后再用更宽的选择器复核一次「停止控件确实消失」（只读）
                still_visible, still_sel = _stop_visible(page, cfg)
                if still_visible:
                    # 广义停止控件还在 → 不能算真停（宁可 verified=false 也不谎报）
                    stopped = False
                browser.close()
                save_state(agent_dir, {"last_step": "06_stop_run", "running": not stopped})
                emit({
                    "ok": stopped,
                    "step": "06_stop_run",
                    "driver": "cdp",
                    "agent": cfg["id"],
                    "action": "clicked-stop",
                    "stopped_verified": stopped,
                    "verified": bool(stopped),
                    "verify_detail": {
                        "stop_button_visible": bool(still_visible),
                        "stop_selector": still_sel,
                        "stopped": bool(stopped),
                        "readback_source": "stop-button-presence",
                    },
                    "verify_error": "" if stopped else "stop_not_confirmed",
                    "elapsed_sec": round(time.time() - t0, 2),
                })
                if not stopped:
                    sys.exit(3)
                return
        except Exception:
            pass
    import uia_ops
    return uia_ops.op_stop_run(agent_dir, cfg, args)


def op_close(agent_dir, cfg, args):
    t0 = time.time()
    proc_name = cfg.get("gui_process", "") or os.path.basename(cfg.get("exe", ""))
    port = int(cfg.get("cdp_port") or 0)
    before = list_pids(proc_name)
    if getattr(args, "dry_run", False):
        _dry_run_emit("07_close", cfg, "cdp", "dry-run-skip", t0, {
            "before_pids": before,
            "cdp_port": port,
            "cdp_active": bool(port > 0 and cdp_ready(port, timeout=0.6)),
        })
        return
    if not before:
        save_state(agent_dir, {"last_step": "07_close", "pids": [], "running": False, "cdp_active": False})
        emit({
            "ok": True,
            "step": "07_close",
            "driver": "cdp",
            "agent": cfg["id"],
            "action": "already-closed",
            "before_pids": [],
            "remaining_pids": [],
            "cdp_port_closed": not cdp_ready(port, timeout=0.5),
            # 进程表里确实没有该软件了 = 独立证据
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
    port_closed = not cdp_ready(port, timeout=0.6)
    ok = len(remaining) == 0 and port_closed
    save_state(agent_dir, {"last_step": "07_close", "pids": remaining, "running": False, "cdp_active": False})
    emit({
        "ok": ok,
        "step": "07_close",
        "driver": "cdp",
        "agent": cfg["id"],
        "action": action,
        "before_pids": before,
        "remaining_pids": remaining,
        "cdp_port_closed": port_closed,
        "verified": bool(ok),
        "verify_detail": {
            "process": proc_name,
            "before_pids": before,
            "remaining_pids": remaining,
            "cdp_port_closed": port_closed,
            "readback_source": "process-table+cdp-port",
        },
        "verify_error": "" if ok else "process_still_running",
        "elapsed_sec": round(time.time() - t0, 2),
    })
    if not ok:
        sys.exit(2)


def run_op(op_name, agent_dir):
    cfg = load_config(agent_dir)
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeout", type=int, default=35)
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
        "03b_set_permission": op_set_permission,
        "04_input_prompt": op_input_prompt,
        "05_send_run": op_send_run,
        "06_stop_run": op_stop_run,
        "07_close": op_close,
    }
    handlers[op_name](agent_dir, cfg, args)
