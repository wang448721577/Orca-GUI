# -*- coding: utf-8 -*-
"""只读探测：列出主窗口全部后代控件（类型/名称/automation_id/类名/可聚焦/矩形），不输入不点击。
用法: python _probe_all.py <进程名.exe> [过滤子串，空=全部] [等待秒数]"""
import json
import re
import subprocess
import sys
import time

from pywinauto import Desktop

proc = sys.argv[1]
flt = sys.argv[2] if len(sys.argv) > 2 else ''
wait = float(sys.argv[3]) if len(sys.argv) > 3 else 3
time.sleep(wait)

pids = set()
r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq ' + proc, '/FO', 'CSV', '/NH'], capture_output=True, timeout=20)
for m in re.finditer(r'"[^"]+","(\d+)"', r.stdout.decode('gbk', 'ignore')):
    pids.add(int(m.group(1)))

wins = []
for w in Desktop(backend='uia').windows():
    try:
        if w.process_id() in pids and w.is_visible():
            rect = w.rectangle()
            wins.append((rect.width() * rect.height(), w))
    except Exception:
        pass
wins.sort(key=lambda x: -x[0])
if not wins:
    print(json.dumps({'ok': False, 'message': 'no visible window', 'pids': list(pids)}))
    sys.exit(3)
win = wins[0][1]
rows = []
for d in win.descendants():
    try:
        ei = d.element_info
        ct = ei.control_type or '?'
        nm = (ei.name or '')
        aid = getattr(ei, 'automation_id', '') or ''
        cls = getattr(ei, 'class_name', '') or ''
        try:
            foc = d.is_keyboard_focusable()
        except Exception:
            foc = None
        rc = d.rectangle()
        row = '%s | name=%r | id=%r | class=%r | focus=%s | vis=%s | %dx%d @%d,%d' % (
            ct, nm[:50], aid[:40], cls[:40], foc, d.is_visible(), rc.width(), rc.height(), rc.left, rc.top)
        if flt and flt.lower() not in row.lower():
            continue
        rows.append(row)
    except Exception:
        pass
print('total_rows=%d' % len(rows))
for row in rows:
    print(row)
