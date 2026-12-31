# -*- coding: utf-8 -*-
"""
inject-gui.py —— 把接管话术自动注入桌面智能体软件的输入框（Windows，零第三方依赖外的 pywinauto）

分工（接力台 v3.5 起生效）：
  orchestrator 负责备料（takeover-<位置>.txt）；
  本脚本负责「没开才拉起 exe → 等目标窗口 → 找输入框 → 剪贴板粘贴 → 回车」；
  输入框有歧义时**拒绝动手**并列出候选清单，让人 / 操作进程用 --index 指定——绝不硬猜，
  猜错的代价是把话术写进语义不对的框（uia.ps1 时代实测踩过：字符映射表「复制字符(A)」）。
  检索做法借自本机 agent-auto-signin（pywinauto Desktop(backend="uia")，已长期实测可用）。

用法：
  python inject-gui.py --exe "D:\\...\\App.exe" --process App.exe --text-file relay\\takeover-r02.txt
        [--title 窗口标题正则] [--index N] [--send enter|ctrl-enter|none] [--button 按钮 names 正则]
        [--timeout 60] [--dry-run] [--json]

退出码：0 成功（含 dry-run）/ 2 拒绝（歧义 / 没找到输入框）/ 3 没等到窗口 / 1 其他错误
输出：stdout 最后一行是 JSON（--json 时唯一输出），人读的进度走 stderr。
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def emit(obj):
    print(json.dumps(obj, ensure_ascii=True), flush=True)


def efail(code, obj):
    obj['ok'] = False
    obj['exit'] = code
    emit(obj)
    sys.exit(code)


def pids_of(image):
    pids = set()
    for nm in ([image] if image.lower().endswith('.exe') else [image, image + '.exe']):
        try:
            r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq ' + nm, '/FO', 'CSV', '/NH'],
                               capture_output=True, timeout=20)
            out = r.stdout.decode('gbk', 'ignore')
            for m in re.finditer(r'"[^"]+","(\d+)"', out):
                pids.add(int(m.group(1)))
        except Exception:
            pass
    return pids


def find_candidates(win):
    """返回 [(score, area, meta, wrapper)]，按 分数降序、面积降序。"""
    NAME_HINT = ['输入', '消息', '提问', '对话', '聊天', '发送', '搜索',
                 'search', 'input', 'message', 'chat', 'prompt', 'query', 'text']
    RICH_CLASS = re.compile(r'prosemirror|tiptap|editor|contenteditable|textarea|rich-text|monaco', re.I)
    cands = []
    for c in win.descendants():
        try:
            ei = c.element_info
            ct = (ei.control_type or '')
            name = ei.name or ''
            low = (name or '').lower()
            cls = getattr(ei, 'class_name', '') or ''
            rich = False
            if ct in ('Group', 'Pane'):
                # Electron 富文本输入框（MiniMax Code 的 tiptap/ProseMirror 等）在 UIA 里是 Group：
                # 只认「名字带输入语义 + 能聚焦 + 类名像编辑器」的，不硬猜
                rich = (any(k in low for k in NAME_HINT) and bool(RICH_CLASS.search(cls)))
                try:
                    rich = rich and c.is_keyboard_focusable()
                except Exception:
                    rich = False
                if not rich:
                    continue
            elif ct not in ('Edit', 'Document'):
                continue
            if not c.is_visible() or not c.is_enabled():
                continue
            r = c.rectangle()
            if r.width() < 30 or r.height() < 12:
                continue
            try:
                editable = c.is_editable()
            except Exception:
                # is_editable() 读不出来（Win11 记事本的 RichEditD2DPT 实测抛错）：
                # Edit/Document 且 enabled 就先当可编辑，由后面的回读验证兑底。
                editable = True
            if not editable and not rich:
                continue
            score = 1
            if rich:
                score += 4
            score += sum(2 for k in NAME_HINT if k in low)
            score += 1 if ct == 'Edit' else -1          # 输入框优先于整个文档（Electron 反例）
            score += min(3, r.width() // 200)
            try:
                if c.is_keyboard_focusable():
                    score += 1
            except Exception:
                pass
            cands.append((score, r.width() * r.height(), {
                'index': 0, 'name': name, 'type': ct, 'class': cls[:60],
                'auto_id': getattr(ei, 'automation_id', '') or '',
                'rect': [r.left, r.top, r.width(), r.height()], 'score': score,
            }, c))
        except Exception:
            continue
    cands.sort(key=lambda x: (-x[0], -x[1]))
    return cands


def control_text(ctl):
    """把控件及其后代的文字拼起来（富文本输入框自身 texts() 常为空）。"""
    parts = []
    try:
        ts = ctl.texts()
        parts += [t for t in ts if t]
    except Exception:
        pass
    try:
        parts.append(ctl.window_text() or '')
    except Exception:
        pass
    try:
        for d in ctl.descendants():
            try:
                t = d.element_info.name
                if t:
                    parts.append(t)
            except Exception:
                continue
    except Exception:
        pass
    return ' '.join(parts)


# ---- v3.9 投递前危险状态检查（借鉴 Orca delivery-hold）：粘之前先确认「现在发出去安不安全」 ----
HOLD_TITLE_RE = re.compile(r'登录|登陆|更新|升级|欢迎|引导|login|sign[\s-]?in|welcome|update|onboarding', re.I)
HOLD_PLACEHOLDER_RE = re.compile(
    r'(输入消息|输入你的问题|输入指令|输入内容|输入你的任务|输入 /|ask anything|type a message|send a message|'
    r'write a message|enter a message|有什么可以帮)[^。；;.!?\n]{0,24}', re.I)


def draft_text(ctl):
    """输入框里已有的实质内容（草稿检测用）：剔除控件自身名字与占位符短语。"""
    own = ''
    try:
        own = ctl.element_info.name or ''
    except Exception:
        pass
    parts = []
    try:
        for t in (ctl.texts() or []):
            if t and t != own:
                parts.append(t)
    except Exception:
        pass
    try:
        for d in ctl.descendants():
            try:
                t = d.element_info.name
                if t and t != own:
                    parts.append(t)
            except Exception:
                continue
    except Exception:
        pass
    s = ' '.join(parts)
    s = HOLD_PLACEHOLDER_RE.sub('', s)
    return re.sub(r'\s+', '', s)


def detect_hold_early(win):
    """（找输入框之前）prompt 类标题 / overlay 弹窗盖着。返回 (hold, detail)。"""
    try:
        t = win.window_text() or ''
        if HOLD_TITLE_RE.search(t):
            return 'prompt', '窗口标题「%s」像登录/更新/欢迎界面，粘进去也轮不到任务输入' % t
    except Exception:
        pass
    # 同进程还有别的可见窗口（对话框/菜单）盖着
    try:
        from pywinauto import Desktop
        pid = win.process_id()
        main_handle = getattr(win.element_info, 'handle', None)
        for w in Desktop(backend="uia").windows():
            try:
                if w.process_id() != pid or not w.is_visible():
                    continue
                if getattr(w.element_info, 'handle', None) == main_handle:
                    continue
                r = w.rectangle()
                if r.width() > 80 and r.height() > 40:
                    return 'overlay', '有别的窗口盖着（%s），先处理它再注入' % (w.window_text() or '对话框')
            except Exception:
                continue
    except Exception:
        pass
    # 窗口内有弹出菜单开着（MenuBar 不算，那是常驻菜单栏）
    try:
        for d in win.descendants():
            try:
                ei = d.element_info
                if ei.control_type == 'Menu' and d.is_visible():
                    r = d.rectangle()
                    if r.width() > 40 and r.height() > 20:
                        return 'overlay', '有弹出菜单开着（%s），先关掉再注入' % (ei.name or 'Menu')
            except Exception:
                continue
    except Exception:
        pass
    return '', ''


def detect_hold_late(win, pick, args):
    """（粘之前）draft 草稿 / unsettled 发送按钮灰着。返回 (hold, detail)。"""
    if pick is not None:
        try:
            cur = draft_text(pick)
            if cur:
                return 'draft', '输入框里已有内容（约 %d 字）——可能是没发的草稿，^a^v 会覆盖掉；--force 可强行覆盖' % len(cur)
        except Exception:
            pass
    spec = args.button or args.send_button
    if spec:
        _, tree_idx = parse_tree_index(spec)
        if tree_idx > 0:
            el = find_tree_element(win, tree_idx, require_enabled=False)
            try:
                if el is not None and not el.is_enabled():
                    return 'unsettled', '发送按钮「#%d %s」是灰的（disabled），现在发不出去' % (tree_idx, el.window_text() or '')
            except Exception:
                pass
            return '', ''
        by_class = spec.startswith('class:')
        rx = re.compile(spec[6:] if by_class else spec, re.I)
        try:
            for b in win.descendants():
                try:
                    ei = b.element_info
                    if ei.control_type != 'Button' or not b.is_visible():
                        continue
                    hit = rx.search(getattr(ei, 'class_name', '') or '') if by_class else rx.fullmatch(b.window_text() or '')
                    if hit and not b.is_enabled():
                        return 'unsettled', '发送按钮「%s」是灰的（disabled），现在发不出去' % (b.window_text() or spec)
                except Exception:
                    continue
        except Exception:
            pass
    return '', ''


def load_recipe(recipe_path, agent_name, proc):
    """按 --recipe 路径 → gui-recipes/<agent>.json → gui-recipes/<proc>.json 依次找配方。返回 (recipe_dict, path)。"""
    base_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gui-recipes')
    cands = []
    if recipe_path:
        cands.append(recipe_path)
    if agent_name:
        safe = re.sub(r'[\\/:*?"<>|]+', '_', agent_name).strip()
        cands.append(os.path.join(base_dir, safe + '.json'))
    if proc:
        stem = re.sub(r'\.exe$', '', os.path.basename(proc), flags=re.I)
        cands.append(os.path.join(base_dir, stem + '.json'))
    for p in cands:
        try:
            if p and os.path.exists(p):
                with open(p, 'r', encoding='utf-8-sig') as f:
                    return json.load(f), p
        except Exception:
            pass
    default_save = cands[0] if cands else ''
    return {}, default_save


def find_by_recipe(win, recipe, role_key):
    """按配方里的 selectors[role_key] 依次尝试定位 UIA 控件。返回 (ctl, used_idx)。"""
    sels = (recipe.get('selectors') or {}).get(role_key) or []
    for idx, sel in enumerate(sels):
        if sel.get('kind', 'uia') != 'uia':
            continue
        tp = sel.get('type') or ''
        aid = sel.get('auto_id') or ''
        cls_re = sel.get('class_re') or ''
        nm_re = sel.get('name_re') or ''
        for d in win.descendants():
            try:
                ei = d.element_info
                if not d.is_visible() or not d.is_enabled():
                    continue
                if tp and (ei.control_type or '') != tp:
                    continue
                if aid and (getattr(ei, 'automation_id', '') or '') != aid:
                    continue
                if cls_re and not re.search(cls_re, getattr(ei, 'class_name', '') or '', re.I):
                    continue
                if nm_re and not re.search(nm_re, (ei.name or ''), re.I):
                    continue
                return d, idx
            except Exception:
                continue
    return None, -1


def heal_recipe(recipe, recipe_path, role_key, ctl, agent_name='', proc='', save_new=False):
    """选择器自愈：当兜底策略找到控件时，把新特征写回配方顶部，下次直接命中。"""
    if not recipe_path or (not os.path.exists(recipe_path) and not save_new):
        return
    try:
        ei = ctl.element_info
        entry = {'kind': 'uia', 'type': ei.control_type or ''}
        aid = getattr(ei, 'automation_id', '') or ''
        cls = getattr(ei, 'class_name', '') or ''
        nm = (ei.name or '').strip()
        if aid:
            entry['auto_id'] = aid
        if cls:
            entry['class_re'] = re.escape(cls[:40])
        if nm:
            entry['name_re'] = re.escape(nm[:40])
        if not recipe:
            recipe = {'version': '3.10', 'agent': agent_name or '', 'process': proc or '', 'selectors': {}}
        sels = recipe.setdefault('selectors', {})
        arr = sels.setdefault(role_key, [])
        # 避免重复插入相同特征
        if not any(x.get('type') == entry.get('type') and x.get('auto_id') == entry.get('auto_id') and x.get('name_re') == entry.get('name_re') and x.get('class_re') == entry.get('class_re') for x in arr):
            arr.insert(0, entry)
            recipe['healed_at'] = time.strftime('%Y-%m-%dT%H:%M:%S')
            os.makedirs(os.path.dirname(recipe_path), exist_ok=True)
            with open(recipe_path, 'w', encoding='utf-8') as f:
                json.dump(recipe, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def walk_tree_elements(win, max_elements=0):
    """按深度优先遍历可见控件，返回 (rows, truncated)，rows 含 depth/el/idx(1-based)。"""
    rows = []

    def walk(parent, depth):
        try:
            kids = parent.children()
        except Exception:
            return
        for c in kids:
            try:
                if not c.is_visible():
                    continue
                rows.append({'depth': depth, 'el': c})
                if depth < 30:
                    walk(c, depth + 1)
            except Exception:
                continue

    walk(win, 0)
    cap = max_elements if max_elements > 0 else 400
    truncated = len(rows) > cap
    rows = rows[:cap]
    for i, r in enumerate(rows, 1):
        r['idx'] = i
    return rows, truncated


def parse_tree_index(spec):
    """解析 '#123' 或 '123'，返回 (explicit_hash, int_val)；不是序号返回 (False, 0)。"""
    s = str(spec or '').strip()
    m = re.fullmatch(r'(#?)(\d+)', s)
    if not m:
        return False, 0
    return bool(m.group(1)), int(m.group(2))


def find_tree_element(win, idx_int, require_enabled=True):
    """按 --dump-tree 给出的 #序号 直接取回控件。"""
    if idx_int <= 0:
        return None
    rows, _ = walk_tree_elements(win, max_elements=max(400, idx_int + 20))
    if idx_int > len(rows):
        return None
    el = rows[idx_int - 1]['el']
    try:
        if not el.is_visible():
            return None
        if require_enabled and not el.is_enabled():
            return None
    except Exception:
        pass
    return el


def dump_tree(win, query='', max_elements=0):
    """带元素序号的控件树（借鉴 Orca computer get-app-state，2026-12-14）：
    每行「#序号 [类型] 名字 {类名} (x,y,w,h) 状态」，缩进表层级。
    序号是本次快照的操作凭据（--index #N / --new-task #N 等）；界面一变就作废，操作前要重读。
    query 只列名字/类名/automation_id 含该文本的元素及其祖先（序号保持全树一致）。
    返回 (tree_text, items, truncated, hints)。"""
    rows, truncated = walk_tree_elements(win, max_elements)
    # 父指针（按 depth 回溯上一行）
    parent_pos = [None] * len(rows)
    for i in range(len(rows)):
        d = rows[i]['depth']
        for j in range(i - 1, -1, -1):
            if rows[j]['depth'] == d - 1:
                parent_pos[i] = j
                break
            if rows[j]['depth'] < d - 1:
                break

    def line(r):
        try:
            ei = r['el'].element_info
            ct = ei.control_type or '?'
            name = (ei.name or '').replace('\n', ' ').replace('|', '/')[:80]
            cls = (getattr(ei, 'class_name', '') or '')[:40]
            rect = r['el'].rectangle()
            flags = []
            try:
                if not r['el'].is_enabled():
                    flags.append('disabled')
            except Exception:
                pass
            try:
                if not r['el'].is_keyboard_focusable():
                    flags.append('nofocus')
            except Exception:
                pass
            s = '#%d [%s] %s {%s} (%d,%d,%d,%d)' % (
                r['idx'], ct, name or '(无名)', cls,
                rect.left, rect.top, rect.width(), rect.height())
            if flags:
                s += ' ' + ' '.join(flags)
            return s
        except Exception:
            return '#%d [?] (读取失败)' % r['idx']

    q = (query or '').strip().lower()
    keep = set()
    if q:
        for i, r in enumerate(rows):
            try:
                ei = r['el'].element_info
                hay = ((ei.name or '') + ' ' + (getattr(ei, 'class_name', '') or '') + ' '
                       + (getattr(ei, 'automation_id', '') or '')).lower()
                if q in hay:
                    j = i
                    while j is not None:
                        keep.add(j)
                        j = parent_pos[j]
            except Exception:
                continue
    else:
        keep = set(range(len(rows)))
    tree_text = '\n'.join(('  ' * rows[i]['depth']) + line(rows[i]) for i in range(len(rows)) if i in keep)
    items = []
    for i, r in enumerate(rows):
        try:
            ei = r['el'].element_info
            rect = r['el'].rectangle()
            items.append({
                'index': r['idx'],
                'parent': rows[parent_pos[i]]['idx'] if parent_pos[i] is not None else 0,
                'type': ei.control_type or '?', 'name': ei.name or '',
                'class': getattr(ei, 'class_name', '') or '',
                'auto_id': getattr(ei, 'automation_id', '') or '',
                'rect': [rect.left, rect.top, rect.width(), rect.height()],
                'enabled': bool(r['el'].is_enabled()),
            })
        except Exception:
            continue
    hints = {'inputs': [], 'new_task': [], 'models': [], 'send': []}
    for it in items:
        if not it.get('enabled'):
            continue
        nm = (it.get('name') or '').strip()
        cls = (it.get('class') or '').strip()
        tp = it.get('type') or ''
        low = (nm + ' ' + cls).lower()
        tag = '#%d [%s] %s%s' % (it['index'], tp, nm or '(无名)', (' {' + cls + '}') if cls else '')
        if tp in ('Edit', 'Document') or (tp in ('Group', 'Pane') and re.search(r'prosemirror|tiptap|editor|contenteditable|textarea|rich-text|monaco', cls, re.I)):
            if it['rect'][2] >= 30 and it['rect'][3] >= 12 and len(hints['inputs']) < 6:
                hints['inputs'].append(tag)
        if tp in ('Button', 'MenuItem'):
            if re.search(r'新建|new\s*(chat|task|session)|新对话|开启新', nm, re.I) and len(hints['new_task']) < 5:
                hints['new_task'].append(tag)
            if (re.search(r'model|模型|deepseek|claude|gpt|gemini|m4|m3|hunyuan|qwen|glm|doubao', low, re.I)) and len(hints['models']) < 5:
                hints['models'].append(tag)
            if re.search(r'发送|提交|send|submit', nm, re.I) and len(hints['send']) < 5:
                hints['send'].append(tag)
    hint_lines = []
    if any(hints.values()):
        hint_lines.append('')
        hint_lines.append('=== 智能推荐候选（可直接填 #序号 或按钮名进配置） ===')
        if hints['inputs']:
            hint_lines.append('输入框 (gui_index): ' + ' | '.join(hints['inputs']))
        if hints['new_task']:
            hint_lines.append('新建任务 (gui_new_task): ' + ' | '.join(hints['new_task']))
        if hints['models']:
            hint_lines.append('模型选择 (gui_model_button): ' + ' | '.join(hints['models']))
        if hints['send']:
            hint_lines.append('发送按钮 (gui_send_button): ' + ' | '.join(hints['send']))
        tree_text = (tree_text + '\n' + '\n'.join(hint_lines)).strip()
    return tree_text, items, truncated, hints


def click_control(ctl):
    """按「调用 → 聚焦+回车 → 鼠标点控件中心」三法依次试，返回用的哪一法；都失败返回 ''。"""
    try:
        ctl.iface_invoke.Invoke()
        return 'invoke'
    except Exception:
        pass
    try:
        ctl.set_focus()
        time.sleep(0.15)
        from pywinauto.keyboard import send_keys
        send_keys('{ENTER}')
        return 'focus+enter'
    except Exception:
        pass
    try:
        ctl.click_input()
        return 'mouse'
    except Exception:
        return ''


def find_button(win, spec, exclude=None, control_types=('Button',)):
    """spec 支持：'#序号' / '序号'（--dump-tree 元素序号）、'class:正则'（按类名）、或按钮名正则全匹配。
    同名取面积最大的那个（主按钮）。exclude 用于只在「新出现的」控件里找。"""
    _, tree_idx = parse_tree_index(spec)
    if tree_idx > 0:
        return find_tree_element(win, tree_idx, require_enabled=True)
    by_class = spec.startswith('class:')
    rx = re.compile(spec[6:] if by_class else spec, re.I)
    hits = []
    for b in win.descendants():
        try:
            ei = b.element_info
            if ei.control_type not in control_types or not b.is_visible() or not b.is_enabled():
                continue
            if exclude is not None and ((ei.name or ''), b.rectangle().left, b.rectangle().top) in exclude:
                continue
            if by_class:
                if not rx.search(getattr(ei, 'class_name', '') or ''):
                    continue
            else:
                txt = (b.window_text() or '').strip()
                nm = (ei.name or '').strip()
                if not (rx.fullmatch(txt) or (nm and rx.fullmatch(nm))):
                    continue
            r = b.rectangle()
            hits.append((r.width() * r.height(), b))
        except Exception:
            continue
    if not hits:
        return None
    hits.sort(key=lambda x: -x[0])
    return hits[0][1]


def snapshot_keys(win):
    keys = set()
    for d in win.descendants():
        try:
            ei = d.element_info
            keys.add((ei.name or '', d.rectangle().left, d.rectangle().top))
        except Exception:
            continue
    return keys


def open_menu_and_pick(win, trigger_spec, item_spec, label):
    """点开一个下拉/弹出菜单，在「新出现的控件」里按名字全匹配点一项；找不到就 Esc 关掉。
    先找 Button，再退回 MenuItem/ListItem/TabItem/Custom，兼容更多桌面端弹出菜单。返回 (ok, detail)。"""
    from pywinauto.keyboard import send_keys
    trig = find_button(win, trigger_spec, control_types=('Button', 'MenuItem', 'Custom', 'Group'))
    if trig is None:
        return False, '找不到%s的按钮（%s）' % (label, trigger_spec)
    before = snapshot_keys(win)
    click_control(trig)
    time.sleep(1.2)
    menu_types = ('Button', 'MenuItem', 'ListItem', 'TabItem', 'Custom')
    item = find_button(win, item_spec, exclude=before, control_types=('Button',))
    if item is None:
        item = find_button(win, item_spec, exclude=before, control_types=menu_types)
    if item is None:
        # 有的菜单把已选项也放在「新出现」之外，退一步在全部控件里按名字找（排除触发器自身）
        item = find_button(win, item_spec, control_types=menu_types)
        try:
            if item is trig:
                item = None
        except Exception:
            pass
    if item is None:
        try:
            send_keys('{ESC}')
        except Exception:
            pass
        return False, '菜单里没有「%s」这一项' % item_spec
    how = click_control(item)
    time.sleep(0.6)
    return bool(how), ('已选' if how else '点了没反应') + '「%s」(%s)' % (item_spec, how)


def set_clipboard_text(text):
    import ctypes
    import win32clipboard
    import win32con
    for _ in range(10):
        try:
            win32clipboard.OpenClipboard()
            try:
                win32clipboard.EmptyClipboard()
                # win32clipboard 接受 str 并自行分配 GMEM 内存（实测可用）
                win32clipboard.SetClipboardData(win32con.CF_UNICODETEXT, text)
            finally:
                win32clipboard.CloseClipboard()
            return True
        except Exception:
            time.sleep(0.2)
    return False


def inject_via_cdp(port, text, args):
    """可选 Electron/WebView CDP 通道（v3.10）：当目标软件以 --remote-debugging-port=N 启动时，
    直接通过 Playwright connect_over_cdp 操作 DOM（绕开 UIA 无名控件与序号漂移）。
    返回 (handled: bool, ok: bool, out_patch: dict)。"""
    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        return False, False, {'message': 'playwright 不可用：' + str(e)}
    try:
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=6000)
            pages = [pg for ctx in browser.contexts for pg in ctx.pages]
            if not pages:
                return True, False, {'message': 'CDP 端口 %d 已连通，但没有可见页面' % port}
            page = pages[0]
            if args.title:
                rx = re.compile(args.title, re.I)
                for pg in pages:
                    try:
                        if rx.search(pg.title() or ''):
                            page = pg
                            break
                    except Exception:
                        pass
            steps = []
            if args.permission and not args.dry_run:
                try:
                    pbtn = page.get_by_role('button', name=re.compile(args.permission, re.I)).first
                    if pbtn.count() > 0:
                        pbtn.click(timeout=3000)
                        time.sleep(0.5)
                        pitem = page.locator('button, [role="menuitem"], [role="option"], li').filter(has_text=re.compile(args.permission, re.I)).last
                        if pitem.count() > 0:
                            pitem.click(timeout=3000)
                        steps.append({'step': '授权方式', 'ok': True, 'detail': 'CDP 已选「%s」' % args.permission})
                except Exception as e:
                    steps.append({'step': '授权方式', 'ok': False, 'detail': str(e)[:120]})
            if args.new_task and not args.dry_run:
                try:
                    btn = page.get_by_role('button', name=re.compile(args.new_task, re.I)).first
                    if btn.count() > 0:
                        btn.click(timeout=3000)
                        time.sleep(0.8)
                        steps.append({'step': '新建任务', 'ok': True, 'detail': 'CDP 点击「%s」' % args.new_task})
                except Exception as e:
                    steps.append({'step': '新建任务', 'ok': False, 'detail': str(e)[:120]})
            model_res = {'requested': args.model, 'ok': None, 'detail': ''}
            if args.model and args.model_button and not args.dry_run:
                try:
                    mb = args.model_button
                    if mb.startswith('class:'):
                        mbtn = page.locator('.' + mb[6:].strip().split()[0]).first
                    else:
                        mbtn = page.get_by_role('button', name=re.compile(mb, re.I)).first
                    mbtn.click(timeout=3000)
                    time.sleep(0.6)
                    mitem = page.locator('button:visible, [role="menuitem"]:visible, [role="option"]:visible, li:visible').filter(
                        has_text=re.compile('^\\s*' + args.model + '\\s*$', re.I)).first
                    if mitem.count() == 0:
                        mitem = page.locator('button:visible, [role="menuitem"]:visible, [role="option"]:visible').filter(
                            has_text=re.compile(args.model, re.I)).first
                    mitem.click(timeout=3000)
                    time.sleep(0.4)
                    model_res = {'requested': args.model, 'ok': True, 'detail': 'CDP 已选「%s」' % args.model}
                    steps.append({'step': '选模型', 'ok': True, 'detail': model_res['detail']})
                except Exception as e:
                    model_res = {'requested': args.model, 'ok': False, 'detail': str(e)[:120]}
                    steps.append({'step': '选模型', 'ok': False, 'detail': model_res['detail']})
            # 在所有页面与 iframe 里找可见输入框（新拉起 Electron 应用 React 挂载需 1~3 秒，短暂轮询）
            sel = 'textarea, [contenteditable="true"], .ProseMirror, [role="textbox"]'
            target = None
            target_page = page
            cands = []
            for attempt in range(8):
                for pg in pages:
                    if args.title and not re.search(args.title, pg.title() or '', re.I):
                        continue
                    frames = [pg] + list(getattr(pg, 'frames', []) or [])
                    for fr in frames:
                        try:
                            loc = fr.locator(sel)
                            cnt = loc.count()
                        except Exception:
                            continue
                        best_i, best_score = -1, -1
                        tmp_cands = []
                        for idx in range(min(cnt, 12)):
                            el = loc.nth(idx)
                            try:
                                if not el.is_visible():
                                    continue
                                box = el.bounding_box() or {'x': 0, 'y': 0, 'width': 0, 'height': 0}
                                if box['width'] < 40 or box['height'] < 16:
                                    continue
                                sc = box['width'] * box['height'] + box['y'] * 20
                                tmp_cands.append({'index': len(tmp_cands) + 1, 'type': 'DOM', 'name': (el.get_attribute('placeholder') or el.get_attribute('aria-label') or ''), 'rect': [int(box['x']), int(box['y']), int(box['width']), int(box['height'])]})
                                if sc > best_score:
                                    best_score = sc
                                    best_i = idx
                            except Exception:
                                continue
                        if best_i >= 0:
                            target = loc.nth(best_i)
                            target_page = pg
                            cands = tmp_cands
                            break
                    if target is not None:
                        break
                if target is not None:
                    break
                time.sleep(0.5)
            if target is None:
                return True, False, {'message': 'CDP 页面里没找到可见输入框', 'steps': steps}
            page = target_page
            if args.dry_run:
                return True, True, {'action': 'cdp+dry-run', 'window': page.title(), 'candidates': cands, 'steps': steps, 'message': 'CDP dry-run 就绪'}
            target.click()
            try:
                target.fill(text)
            except Exception:
                page.keyboard.press('Control+A')
                page.keyboard.insert_text(text)
            time.sleep(0.2)
            sent_msg = '已通过 CDP 写入输入框'
            if args.send_button or args.button:
                sp = args.send_button or args.button
                try:
                    sb = page.get_by_role('button', name=re.compile(sp, re.I)).first
                    sb.click(timeout=3000)
                    sent_msg = '已通过 CDP 写入并点击「%s」' % sp
                except Exception:
                    if args.send == 'enter':
                        target.press('Enter')
                        sent_msg = '已通过 CDP 写入并回车发送'
            elif args.send == 'enter':
                target.press('Enter')
                sent_msg = '已通过 CDP 写入并回车发送'
            elif args.send == 'ctrl-enter':
                target.press('Control+Enter')
                sent_msg = '已通过 CDP 写入并 Ctrl+回车发送'
            return True, True, {
                'action': 'cdp', 'window': page.title(), 'verified': True,
                'candidates': cands, 'steps': steps, 'model': model_res, 'message': sent_msg,
            }
    except Exception as e:
        return False, False, {'message': 'CDP 连接失败：' + str(e)[:160]}


def probe_done_cdp(port, args):
    """CDP 读屏判停：检查是否有「停止生成」按钮，并抓取末段回复文本。"""
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        return None
    try:
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=4000)
            pages = [pg for ctx in browser.contexts for pg in ctx.pages]
            if not pages:
                return None
            page = pages[0]
            if args.title:
                for pg in pages:
                    try:
                        if re.search(args.title, pg.title() or '', re.I):
                            page = pg
                            break
                    except Exception:
                        pass
            stop_rx = re.compile(r'停止|暂停生成|stop\s*generat|cancel', re.I)
            stop_btn = page.locator('button:visible, [role="button"]:visible').filter(has_text=stop_rx)
            if stop_btn.count() > 0:
                return {'ok': True, 'channel': 'cdp', 'busy': True, 'done': False, 'last_text': '', 'reason': '检测到停止生成按钮'}
            txt = ''
            try:
                txt = (page.inner_text('main, [role="main"], .chat-list, body') or '')[-1500:]
            except Exception:
                pass
            return {'ok': True, 'channel': 'cdp', 'busy': False, 'done': True, 'last_text': txt.strip(), 'reason': '未检测到生成中状态'}
    except Exception:
        return None


def probe_done_uia(win, args):
    """UIA 读屏判停：检查是否有「停止生成」按钮，以及抓取文本末尾。"""
    stop_rx = re.compile(r'^(停止|停止生成|暂停|stop|stop generating|cancel)$', re.I)
    for b in win.descendants():
        try:
            ei = b.element_info
            if ei.control_type != 'Button' or not b.is_visible() or not b.is_enabled():
                continue
            nm = (b.window_text() or ei.name or '').strip()
            if stop_rx.search(nm):
                return {'ok': True, 'channel': 'uia', 'busy': True, 'done': False, 'last_text': '', 'reason': '按钮「%s」仍在生成中' % nm}
        except Exception:
            continue
    texts = []
    for d in win.descendants():
        try:
            ei = d.element_info
            if ei.control_type in ('Document', 'Text') and d.is_visible():
                t = (ei.name or d.window_text() or '').strip()
                if len(t) > 10:
                    texts.append(t)
        except Exception:
            continue
    tail = '\n'.join(texts[-8:])[-1500:]
    return {'ok': True, 'channel': 'uia', 'busy': False, 'done': True, 'last_text': tail, 'reason': '未检测到停止生成按钮'}


def visual_ocr_locate(win, query_text):
    """第四层视觉 OCR 兜底（Windows 10/11 内置 WinRT OcrEngine，零第三方依赖）：
    截取目标窗口矩形，调用 PowerShell OCR 识别文字并返回匹配词的屏幕中心坐标 (cx, cy)。"""
    if not query_text:
        return None
    try:
        r = win.rectangle()
        if r.width() < 50 or r.height() < 50:
            return None
        import tempfile
        png = os.path.join(tempfile.gettempdir(), 'relay_ocr_%d.png' % os.getpid())
        ps = (
            "Add-Type -AssemblyName System.Drawing; "
            "$b = New-Object System.Drawing.Bitmap(%d, %d); "
            "$g = [System.Drawing.Graphics]::FromImage($b); "
            "$g.CopyFromScreen(%d, %d, 0, 0, $b.Size); "
            "$b.Save('%s', [System.Drawing.Imaging.ImageFormat]::Png); "
            "$g.Dispose(); $b.Dispose(); "
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
            "$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]; "
            "$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]; "
            "$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]; "
            "function Await($op, $t){ $m=[System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod}|Select-Object -First 1; $task=$m.MakeGenericMethod($t).Invoke($null,@($op)); $task.Wait(); return $task.Result }; "
            "$sf = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('%s')) ([Windows.Storage.StorageFile]); "
            "$st = Await ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]); "
            "$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($st)) ([Windows.Graphics.Imaging.BitmapDecoder]); "
            "$sb = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]); "
            "$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); "
            "$res = Await ($eng.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult]); "
            "foreach($ln in $res.Lines){ foreach($w in $ln.Words){ Write-Output ($w.Text + '|' + [int]$w.BoundingRect.X + '|' + [int]$w.BoundingRect.Y + '|' + [int]$w.BoundingRect.Width + '|' + [int]$w.BoundingRect.Height) } }"
        ) % (r.width(), r.height(), r.left, r.top, png.replace("'", "''"), png.replace("'", "''"))
        res = subprocess.run(['powershell', '-NoProfile', '-Command', ps], capture_output=True, text=True, timeout=20)
        try:
            os.remove(png)
        except Exception:
            pass
        q = query_text.lower()
        for line in (res.stdout or '').splitlines():
            parts = line.split('|')
            if len(parts) == 5 and q in parts[0].lower():
                x, y, w, h = int(parts[1]), int(parts[2]), int(parts[3]), int(parts[4])
                return (r.left + x + w // 2, r.top + y + h // 2)
    except Exception:
        pass
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--exe', default='')
    ap.add_argument('--process', default='')
    ap.add_argument('--title', default='')
    ap.add_argument('--text-file', default='', help='注入文本文件（--dump-tree 模式不需要）')
    ap.add_argument('--index', default='', help='输入框序号（候选 #1..#12，或 --dump-tree 给出的 #序号 如 #187）')
    ap.add_argument('--send', default='enter', choices=['enter', 'ctrl-enter', 'none'])
    ap.add_argument('--button', default='')
    ap.add_argument('--timeout', type=int, default=60)
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--json', action='store_true')
    # —— 桌面智能体软件的三步动作（v3.8.2）：新建任务 → 选模型/授权方式 → 粘 → 点发送 ——
    ap.add_argument('--new-task', default='', help='粘贴前先点的按钮名（正则全匹配或 #序号），如「新建任务」或 #12')
    ap.add_argument('--model-button', default='', help='模型选择器按钮：class:正则、按钮名正则或 #序号')
    ap.add_argument('--model', default='', help='菜单里要选的模型名（正则全匹配）')
    ap.add_argument('--permission', default='', help='授权方式，如「始终授权」；按钮名与菜单项同名或 #序号')
    ap.add_argument('--send-button', default='', help='用点按钮代替回车发送，如「发送消息」或 #序号')
    # —— v3.13 模型使用强度（2026-12-31）——
    ap.add_argument('--intensity', default='', help='模型使用强度菜单项名（低/中/高/最大/Low/Medium/High/Extra high/Max 等，已按软件映射）')
    ap.add_argument('--intensity-button', default='', help='强度选择器按钮（class:正则/按钮名正则/#序号）；不填则默认同 --model-button')
    ap.add_argument('--force', action='store_true', help='忽略投递前危险状态检查（草稿/弹窗/登录页）强行注入')
    # —— v3.10 可选 Electron CDP 通道 & 控件配方自愈 ——
    ap.add_argument('--cdp-port', type=int, default=0, help='可选：目标 Electron 软件开启了 --remote-debugging-port 时走 CDP 直连 DOM')
    ap.add_argument('--agent', default='', help='智能体软件名（用于匹配 gui-recipes/<软件名>.json 配方）')
    ap.add_argument('--recipe', default='', help='显式指定控件配方 JSON 路径')
    ap.add_argument('--save-recipe', action='store_true', help='成功定位控件后自动写入/新建配方文件')
    # —— v3.10 只读判停模式（供 --watch 自动检测纯界面软件是否已完成回复）——
    ap.add_argument('--probe-done', action='store_true', help='只读检测目标窗口是否已停止生成并抓取末尾文本')
    ap.add_argument('--ocr-fallback', action='store_true', help='UIA 找不到控件时启用 Windows OCR 视觉定位兜底')
    ap.add_argument('--dump-tree', action='store_true', help='只读：输出带元素序号的控件树，不做任何操作')
    ap.add_argument('--query', default='', help='配合 --dump-tree：只列名字/类名含该文本的元素及其祖先')
    ap.add_argument('--max-elements', type=int, default=0, help='--dump-tree 最多列多少个元素（0=默认 400）')
    args = ap.parse_args()

    if not args.dump_tree and not args.probe_done and not args.text_file:
        efail(1, {'ok': False, 'exit': 1, 'message': '必须给 --text-file（或用 --dump-tree / --probe-done）'})

    out = {'ok': False, 'action': '', 'pid': 0, 'window': '', 'control': None,
           'verified': None, 'candidates': [], 'message': '', 'steps': [], 'hold': '', 'hold_detail': '',
           'model': {'requested': args.model, 'ok': None, 'detail': ''},
           'intensity': {'requested': args.intensity, 'ok': None, 'detail': ''}}

    try:
        from pywinauto import Desktop
    except Exception as e:
        efail(1, dict(out, message='缺少 pywinauto（pip install pywinauto）：' + str(e)))

    text = ''
    if not args.dump_tree and not args.probe_done:
        try:
            with open(args.text_file, 'r', encoding='utf-8-sig') as f:
                text = f.read()
        except Exception as e:
            efail(1, dict(out, message='读不到注入文本：' + str(e)))
        if not text.strip():
            efail(1, dict(out, message='注入文本是空的'))

    proc = (args.process or (os.path.basename(args.exe) if args.exe else '')).strip()
    if not proc:
        efail(1, dict(out, message='必须给 --process 或 --exe'))

    recipe, recipe_path = load_recipe(args.recipe, args.agent, proc)
    if not args.cdp_port and recipe.get('cdp_port'):
        args.cdp_port = int(recipe['cdp_port'])

    pids = pids_of(proc)

    # 1) 没在跑就拉起（带 --cdp-port 时用 Popen 传 --remote-debugging-port，否则 os.startfile 走资源管理器）
    if not pids and args.exe and os.path.exists(args.exe):
        try:
            if args.cdp_port and args.cdp_port > 0:
                DETACHED = getattr(subprocess, 'DETACHED_PROCESS', 0x00000008)
                NEW_PG = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x00000200)
                subprocess.Popen(
                    [args.exe, '--remote-debugging-port=%d' % args.cdp_port],
                    cwd=os.path.dirname(args.exe) or None,
                    creationflags=DETACHED | NEW_PG,
                    close_fds=True,
                )
                out['action'] = 'launched-cdp'
                log('已带 CDP 端口(%d)拉起 %s，等窗口出现…' % (args.cdp_port, args.exe))
            else:
                os.startfile(args.exe)  # noqa
                out['action'] = 'launched'
                log('已拉起 ' + args.exe + '，等窗口出现…')
        except Exception as e:
            efail(3, dict(out, message='拉起失败：' + str(e)))
    elif pids:
        out['action'] = 'already-running'

    # 2) 等目标窗口（同进程多窗口时选面积最大的可见窗口；--title 可进一步锁定）
    deadline = time.time() + max(10, args.timeout)
    win = None
    while time.time() < deadline:
        if not pids:
            pids = pids_of(proc)
        if pids:
            wins = []
            for w in Desktop(backend="uia").windows():
                try:
                    if w.process_id() not in pids or not w.is_visible():
                        continue
                    r = w.rectangle()
                    if r.width() < 250 or r.height() < 150:
                        continue
                    t = w.window_text() or ''
                    if args.title and not re.search(args.title, t):
                        continue
                    wins.append((r.width() * r.height(), t, w))
                except Exception:
                    continue
            if not wins:
                # 兜底（2026-12-18）：部分 Chromium 窗口（实测 Marvis）未注册 UIA 无障碍树，
                # Desktop(backend='uia').windows() 枚举不到 —— 改用 win32 EnumWindows 发现窗口。
                # 跳过 ShadowCompanion / GDI+ 伴生窗，只认真实 UI 窗口。
                try:
                    import win32gui as _w32g
                    import win32process as _w32p
                    from pywinauto.controls.hwndwrapper import HwndWrapper as _HW
                    def _cb(hwnd, acc):
                        try:
                            if not _w32g.IsWindowVisible(hwnd):
                                return True
                            _, pid = _w32p.GetWindowThreadProcessId(hwnd)
                            if pid not in pids:
                                return True
                            if _w32g.IsIconic(hwnd):
                                _w32g.ShowWindow(hwnd, 9)  # SW_RESTORE：最小化的窗口还原后再量尺寸
                            rr = _w32g.GetWindowRect(hwnd)
                            ww, hh = rr[2] - rr[0], rr[3] - rr[1]
                            if ww < 250 or hh < 150:
                                return True
                            t = _w32g.GetWindowText(hwnd) or ''
                            if re.search(r'shadow|companion|gdi\+', t, re.I):
                                return True
                            if args.title and not re.search(args.title, t):
                                return True
                            acc.append((ww * hh, t, hwnd))
                        except Exception:
                            pass
                        return True
                    acc32 = []
                    _w32g.EnumWindows(_cb, acc32)
                    if acc32:
                        acc32.sort(key=lambda x: -x[0])
                        wins.append((acc32[0][0], acc32[0][1], _HW(acc32[0][2])))
                except Exception:
                    pass
            if wins:
                wins.sort(key=lambda x: -x[0])
                win = wins[0][2]
                out['window'] = wins[0][1]
                break
        time.sleep(1.0)
    if win is None:
        hint = ('，标题含 ' + args.title) if args.title else ''
        efail(3, dict(out, message='等不到目标窗口（进程 ' + proc + hint + '）——超时 ' + str(args.timeout) + ' 秒'))
    try:
        out['pid'] = win.process_id()
    except Exception:
        pass
    log('目标窗口：' + (out['window'] or '(无标题)'))

    # 2.3) 只读判停模式（--probe-done）
    if args.probe_done:
        res = None
        if args.cdp_port and args.cdp_port > 0:
            res = probe_done_cdp(args.cdp_port, args)
        if res is None:
            res = probe_done_uia(win, args)
        out.update(res)
        emit(out)
        return

    # 2.4) 只读模式：带元素序号的控件树（借鉴 Orca computer get-app-state）——给人/操作进程定位控件用
    if args.dump_tree:
        tree_text, items, truncated, hints = dump_tree(win, args.query, args.max_elements)
        out['ok'] = True
        out['action'] = (out['action'] or '') + '+dump-tree'
        out['tree_text'] = tree_text
        out['tree'] = items
        out['hints'] = hints
        out['truncated'] = truncated
        out['message'] = '控件树 %d 个元素%s；序号是本次快照的操作凭据（--index #N / --new-task #N 等），界面一变就作废、操作前重读' % (
            len(items), '（已截断）' if truncated else '')
        if not args.json:
            for ln in tree_text.splitlines():
                log(ln)
        emit(out)
        return

    # 2.45) 可选 CDP 通道（v3.10）：若指定了 --cdp-port，优先尝试直连 DOM，失败则自动退回 UIA
    if args.cdp_port and args.cdp_port > 0:
        handled, cdp_ok, patch = inject_via_cdp(args.cdp_port, text, args)
        if cdp_ok:
            out.update(patch)
            out['ok'] = True
            emit(out)
            return
        log('CDP 通道未成功（%s），自动退回 UIA 控件树…' % (patch.get('message') or '未知原因'))

    # 2.6) 投递前危险状态检查（借鉴 Orca delivery-hold）：登录/更新标题、弹窗盖着 → 拒发
    hold, hdet = detect_hold_early(win)
    if hold:
        out['hold'] = hold
        out['hold_detail'] = hdet
        if args.dry_run:
            log('dry-run：检出危险状态 %s（%s）——真跑会拒发' % (hold, hdet))
        elif not args.force:
            efail(2, dict(out, message='投递暂缓（hold=%s）：%s' % (hold, hdet)))
        else:
            log('危险状态但 --force 忽略：' + hdet)

    # 2.5) 粘之前的三步动作：授权方式 → 新建任务 → 选模型（dry-run 时只报「能找到按钮」，不点）
    def step(name, ok, detail):
        out['steps'].append({'step': name, 'ok': ok, 'detail': detail})
        log('%s %s：%s' % ('✓' if ok else '✗', name, detail))

    if args.permission:
        if args.dry_run:
            trig = find_button(win, args.permission)
            step('授权方式', trig is not None, '触发按钮「%s」%s' % (args.permission, '找到' if trig is not None else '没找到'))
        else:
            okp, det = open_menu_and_pick(win, args.permission, args.permission, '授权方式')
            step('授权方式', okp, det)
    if args.new_task:
        trig = find_button(win, args.new_task)
        if trig is None:
            step('新建任务', False, '找不到按钮「%s」' % args.new_task)
        elif args.dry_run:
            step('新建任务', True, '按钮「%s」找到（dry-run 不点）' % args.new_task)
        else:
            how = click_control(trig)
            time.sleep(1.5)
            step('新建任务', bool(how), '已点「%s」(%s)' % (args.new_task, how or '没反应'))
            if not how:
                # 新建不了任务就不往旧对话里灌指令（旧上下文已经乱了）
                efail(2, dict(out, message='没能新建任务（按钮「%s」点了没反应），放弃注入' % args.new_task))
    if args.model and args.model_button:
        if args.dry_run:
            trig = find_button(win, args.model_button)
            step('选模型', trig is not None, '选择器%s（dry-run 不点）' % ('找到' if trig is not None else '没找到'))
        else:
            okm, det = open_menu_and_pick(win, args.model_button, args.model, '模型')
            out['model']['ok'] = okm
            out['model']['detail'] = det
            step('选模型', okm, det)
    elif args.model:
        out['model']['detail'] = '没给 --model-button，无法自动选模型'
        step('选模型', False, out['model']['detail'])
    if args.intensity:
        # v3.13 模型使用强度：强度选择器不填默认同模型选择器（多数软件模型与强度同菜单）
        ib = args.intensity_button or args.model_button
        if not ib:
            out['intensity']['detail'] = '没给 --intensity-button（也没有 --model-button 可兜底），无法设强度'
            step('模型使用强度', False, out['intensity']['detail'])
        elif args.dry_run:
            trig = find_button(win, ib)
            step('模型使用强度', trig is not None, '强度选择器「%s」%s（dry-run 不点）→ 目标档「%s」' % (ib, '找到' if trig is not None else '没找到', args.intensity))
        else:
            oki, det = open_menu_and_pick(win, ib, args.intensity, '模型使用强度')
            out['intensity']['ok'] = oki
            out['intensity']['detail'] = det
            step('模型使用强度', oki, det)

    # 3) 找输入框（优先显式 --index → 配方自愈 → 启发式候选）
    try:
        cands = find_candidates(win)
    except Exception as e:
        efail(2, dict(out, message='读窗口控件树失败：' + str(e)))
    all_meta = []
    for i, c in enumerate(cands[:12]):
        c[2]['index'] = i + 1
        all_meta.append(c[2])
    out['candidates'] = all_meta

    def pick_by(cond):
        for s, a, meta, c in cands:
            if cond(meta):
                return c, meta
        return None, None

    pick, meta = None, None
    explicit_hash, idx_num = parse_tree_index(args.index)
    if idx_num > 0:
        if not explicit_hash:
            pick, meta = pick_by(lambda m: m['index'] == idx_num)
        if pick is None:
            el = find_tree_element(win, idx_num, require_enabled=True)
            if el is not None:
                pick = el
                try:
                    ei = el.element_info
                    r = el.rectangle()
                    meta = {
                        'index': idx_num, 'tree_index': idx_num, 'name': ei.name or '',
                        'type': ei.control_type or '', 'class': (getattr(ei, 'class_name', '') or '')[:60],
                        'auto_id': getattr(ei, 'automation_id', '') or '',
                        'rect': [r.left, r.top, r.width(), r.height()], 'score': 99,
                    }
                except Exception:
                    meta = {'index': idx_num, 'tree_index': idx_num, 'name': '', 'type': '?', 'rect': [0, 0, 0, 0]}
        if pick is None:
            out['message'] = '--index %s 既不在候选清单（%d 个）里，也不在控件树有效序号内' % (args.index, len(all_meta))
            efail(2, out)
    else:
        # 3a) 先试配方
        r_ctl, r_idx = find_by_recipe(win, recipe, 'input')
        if r_ctl is not None:
            pick = r_ctl
            try:
                ei = r_ctl.element_info
                r = r_ctl.rectangle()
                meta = {'index': 0, 'recipe_idx': r_idx, 'name': ei.name or '', 'type': ei.control_type or '',
                        'class': (getattr(ei, 'class_name', '') or '')[:60], 'rect': [r.left, r.top, r.width(), r.height()]}
            except Exception:
                meta = {'index': 0, 'recipe_idx': r_idx, 'name': '', 'type': '?'}
        elif len(cands) == 1:
            pick, meta = cands[0][3], cands[0][2]
        else:
            named = [c for c in cands
                     if any(k in (c[2]['name'] or '').lower() for k in ['输入', '消息', '提问', '对话', '聊天', 'message', 'chat', 'input'])]
            if len(named) == 1:
                pick, meta = named[0][3], named[0][2]
            else:
                if args.ocr_fallback:
                    pt = visual_ocr_locate(win, '输入') or visual_ocr_locate(win, '消息') or visual_ocr_locate(win, 'message')
                    if pt:
                        from pywinauto.mouse import click as mouse_click
                        mouse_click(coords=pt)
                        time.sleep(0.2)
                        if set_clipboard_text(text):
                            from pywinauto.keyboard import send_keys
                            send_keys('^a^v')
                            time.sleep(0.2)
                            if args.send == 'enter':
                                send_keys('{ENTER}')
                            out['ok'] = True
                            out['action'] = (out['action'] or '') + '+ocr-fallback'
                            out['message'] = 'UIA 未找到，已通过 OCR 视觉定位点击 (%d,%d) 并粘贴' % pt
                            emit(out)
                            return
                out['message'] = ('输入框有歧义（%d 个候选，只敢认名字带输入语义且唯一的）——'
                                  '在 relay-config.json 该位补 gui_index 指定，或补 gui_title 缩小窗口' % len(cands))
                efail(2, out)
        if pick is not None and r_ctl is None and not args.dry_run:
            heal_recipe(recipe, recipe_path, 'input', pick, args.agent, proc, args.save_recipe)
    out['control'] = meta
    log('输入框：#%d [%s] %s' % (meta['index'], meta['type'], meta['name'] or '(无名)'))

    # 3.5) 投递前危险状态检查（下半场）：草稿没发 / 发送按钮灰着 → 拒发
    hold, hdet = detect_hold_late(win, pick, args)
    if hold:
        out['hold'] = hold
        out['hold_detail'] = hdet
        if args.dry_run:
            log('dry-run：检出危险状态 %s（%s）——真跑会拒发' % (hold, hdet))
        elif not args.force:
            efail(2, dict(out, message='投递暂缓（hold=%s）：%s' % (hold, hdet)))
        else:
            log('危险状态但 --force 忽略：' + hdet)

    if args.dry_run:
        out['ok'] = True
        out['action'] = (out['action'] or '') + '+dry-run'
        emit(out)
        return

    # 4) 粘贴（剪贴板 + ^a^v 全选替换，重复注入不会越叠越长）
    if not set_clipboard_text(text):
        efail(1, dict(out, message='剪贴板写入失败（可能被别的程序占用）'))
    try:
        win.set_focus()
    except Exception:
        pass
    time.sleep(0.4)
    try:
        pick.set_focus()
    except Exception:
        pass
    time.sleep(0.2)
    pick.type_keys('^a^v', with_spaces=True)
    time.sleep(0.3)

    # 5) 读回核验（读不回不代表没写进去——Electron 不少控件不暴露文本，标记未核验即可）
    got = control_text(pick)
    tail = re.sub(r'\s+', '', text)[-24:]
    out['verified'] = bool(tail) and (tail in re.sub(r'\s+', '', got or ''))

    # 6) 发送：按钮优先（给了 --button / --send-button），否则回车 / Ctrl+回车 / 不发
    btn = None
    if args.button or args.send_button:
        spec = args.button or args.send_button
        btn = find_button(win, spec)
        if btn:
            how = click_control(btn)
            out['message'] = '已点发送按钮「%s」(%s)' % (spec, how or '没反应')
            step('发送', bool(how), out['message'])
        else:
            out['message'] = '没找到发送按钮「%s」——文本已粘贴但未发送' % spec
            step('发送', False, out['message'])
    elif args.send == 'enter':
        pick.type_keys('{ENTER}')
        out['message'] = '已回车发送'
    elif args.send == 'ctrl-enter':
        pick.type_keys('^({ENTER})')
        out['message'] = '已 Ctrl+回车发送'
    else:
        out['message'] = '已粘贴，未发送（--send none）'

    out['ok'] = True
    emit(out)


if __name__ == '__main__':
    main()
