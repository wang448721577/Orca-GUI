# -*- coding: utf-8 -*-
"""只读探测：用 UI 自动化「调用」某个按钮（不是模拟鼠标），列出随后新出现的菜单项，再按 Esc 关闭。
用法: python _probe_menu.py <进程名.exe> <按钮名精确或正则> [等待秒数]"""
import json
import re
import subprocess
import sys
import time

from pywinauto import Desktop

proc, pat = sys.argv[1], sys.argv[2]
wait = float(sys.argv[3]) if len(sys.argv) > 3 else 1.5
pids = set()
r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq ' + proc, '/FO', 'CSV', '/NH'], capture_output=True, timeout=20)
for m in re.finditer(r'"[^"]+","(\d+)"', r.stdout.decode('gbk', 'ignore')):
    pids.add(int(m.group(1)))
wins = []
for w in Desktop(backend='uia').windows():
    try:
        if w.process_id() in pids and w.is_visible():
            rc = w.rectangle()
            wins.append((rc.width() * rc.height(), w))
    except Exception:
        pass
wins.sort(key=lambda x: -x[0])
win = wins[0][1]


def snapshot():
    seen = set()
    for d in win.descendants():
        try:
            ei = d.element_info
            key = (ei.control_type, ei.name, d.rectangle().left, d.rectangle().top)
            seen.add(key)
        except Exception:
            pass
    return seen


before = snapshot()
btn = None
for d in win.descendants():
    try:
        ei = d.element_info
        cls = getattr(ei, 'class_name', '') or ''
        if (pat.startswith('class:') and re.search(pat[6:], cls)) or \
           (not pat.startswith('class:') and ei.control_type == 'Button' and re.fullmatch(pat, d.window_text() or '')):
            if d.is_visible():
                btn = d
                break
    except Exception:
        pass
if btn is None:
    print(json.dumps({'ok': False, 'message': 'button not found: ' + pat}, ensure_ascii=False))
    sys.exit(2)
print('button=%r rect=%s' % (btn.window_text(), btn.rectangle()))
how = ''
try:
    btn.iface_invoke.Invoke()
    how = 'invoke'
except Exception as e:
    print('invoke failed: %s' % e)
    try:
        btn.set_focus()
        time.sleep(0.2)
        from pywinauto.keyboard import send_keys
        send_keys('{ENTER}')
        how = 'focus+enter'
    except Exception as e2:
        print('focus+enter failed: %s' % e2)
        sys.exit(3)
print('how=' + how)
time.sleep(wait)
after = snapshot()
new = [k for k in after if k not in before]
for ct, nm, l, t in sorted(new, key=lambda k: (k[3], k[2])):
    print('NEW %s | %r | @%d,%d' % (ct, (nm or '')[:70], l, t))
try:
    from pywinauto.keyboard import send_keys
    send_keys('{ESC}')
except Exception:
    pass
