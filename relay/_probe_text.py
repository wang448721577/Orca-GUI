# -*- coding: utf-8 -*-
"""只读探测：抓 CDP 页面 body.innerText，按关键词过滤输出行。"""
import re
import sys

port = int(sys.argv[1])
pat = re.compile(sys.argv[2] if len(sys.argv) > 2 else r'Low|Medium|High|XHigh|HighExtra|Max|Extra|Thinking|Effort|Intensity|低|中|高|极|极致|较高|最高', re.I)

from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    b = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=8000)
    for page in b.contexts[0].pages:
        txt = page.evaluate('() => document.body.innerText')
        lines = [l.strip() for l in txt.splitlines() if l.strip()]
        print('PAGE', page.url, 'lines=', len(lines))
        for l in lines:
            if pat.search(l):
                print('HIT:', l[:120])
