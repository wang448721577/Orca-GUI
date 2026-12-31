# -*- coding: utf-8 -*-
"""只读探测（两跳）：先点开按钮A，再点菜单里的按钮B，列出B展开的新元素，最后按 Esc 两次关闭。
用法: python _probe_submenu.py <进程名.exe> <按钮A名正则或class:正则> <按钮B名正则> [等待秒数]"""
import json
import re
import subprocess
import sys
import time

from pywinauto import Desktop

proc, pat_a, pat_b = sys.argv[1], sys.argv[2], sys.argv[3]
wait = float(sys.argv[4]) if len(sys.argv) > 4 else 1.5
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
if not wins:
    print(json.dumps({'ok': False, 'message': 'window not found: ' + proc}, ensure_ascii=False))
    sys.exit(2)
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


def find_btn(pat, want_type='Button'):
    for d in win.descendants():
        try:
            ei = d.element_info
            cls = getattr(ei, 'class_name', '') or ''
            nm = d.window_text() or ''
            if pat.startswith('class:'):
                hit = re.search(pat[6:], cls)
            else:
                hit = ei.control_type == want_type and re.fullmatch(pat, nm)
            if hit and d.is_visible():
                return d
        except Exception:
            pass
    return None


def click(btn, tag):
    try:
        btn.iface_invoke.Invoke()
        return 'invoke'
    except Exception:
        try:
            btn.set_focus()
            time.sleep(0.2)
            from pywinauto.keyboard import send_keys
            send_keys('{ENTER}')
            return 'focus+enter'
        except Exception as e:
            print('click failed %s: %s' % (tag, e))
            return ''


before = snapshot()
btn_a = find_btn(pat_a)
if btn_a is None:
    print(json.dumps({'ok': False, 'message': 'button A not found: ' + pat_a}, ensure_ascii=False))
    sys.exit(2)
print('A=%r how=%s' % (btn_a.window_text(), click(btn_a, 'A')))
time.sleep(wait)
mid = snapshot()
btn_b = find_btn(pat_b)
if btn_b is None:
    new_mid = [k for k in mid if k not in before]
    print('B not found: %s; elements after opening A:' % pat_b)
    for ct, nm, l, t in sorted(new_mid, key=lambda k: (k[3], k[2]))[:60]:
        print('  A-NEW %s | %r | @%d,%d' % (ct, (nm or '')[:70], l, t))
    from pywinauto.keyboard import send_keys
    send_keys('{ESC}')
    sys.exit(3)
print('B=%r how=%s' % (btn_b.window_text(), click(btn_b, 'B')))
time.sleep(wait)
after = snapshot()
new = [k for k in after if k not in mid]
for ct, nm, l, t in sorted(new, key=lambda k: (k[3], k[2])):
    print('B-NEW %s | %r | @%d,%d' % (ct, (nm or '')[:70], l, t))
from pywinauto.keyboard import send_keys
send_keys('{ESC}')
time.sleep(0.3)
send_keys('{ESC}')
print('done')
