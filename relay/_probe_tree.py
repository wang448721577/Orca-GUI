# -*- coding: utf-8 -*-
"""只读探测：列出某进程主窗口暴露的控件类型统计与前若干个可交互控件（不输入、不点击）。
用法: python _probe_tree.py <进程名.exe> [最多显示条数] [等待秒数]"""
import collections
import json
import subprocess
import sys
import time

from pywinauto import Desktop

proc = sys.argv[1]
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 60
wait = float(sys.argv[3]) if len(sys.argv) > 3 else 8
time.sleep(wait)

pids = set()
r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq ' + proc, '/FO', 'CSV', '/NH'], capture_output=True, timeout=20)
import re
for m in re.finditer(r'"[^"]+","(\d+)"', r.stdout.decode('gbk', 'ignore')):
    pids.add(int(m.group(1)))

wins = []
for w in Desktop(backend='uia').windows():
    try:
        if w.process_id() in pids and w.is_visible():
            rect = w.rectangle()
            wins.append((rect.width() * rect.height(), w.window_text(), w))
    except Exception:
        pass
wins.sort(key=lambda x: -x[0])
if not wins:
    print(json.dumps({'ok': False, 'message': 'no visible window', 'pids': list(pids)}))
    sys.exit(3)

_, title, win = wins[0]
types = collections.Counter()
items = []
n = 0
for d in win.descendants():
    n += 1
    try:
        ei = d.element_info
        ct = ei.control_type or '?'
        types[ct] += 1
        if ct in ('Edit', 'Document', 'Button', 'ComboBox', 'MenuItem', 'ListItem', 'TabItem', 'Hyperlink', 'CheckBox') and len(items) < limit:
            rc = d.rectangle()
            items.append('%s | name=%r | auto_id=%r | vis=%s | rect=%dx%d' % (
                ct, (ei.name or '')[:60], getattr(ei, 'automation_id', '') or '',
                d.is_visible(), rc.width(), rc.height()))
    except Exception:
        pass
print('window=%r pid=%s descendants=%d' % (title, win.process_id(), n))
print('types=' + json.dumps(dict(types), ensure_ascii=False))
for it in items:
    print(it)
