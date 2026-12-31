# -*- coding: utf-8 -*-
"""只读探测：在 CDP 页面 DOM 源码里搜关键词（含隐藏元素/属性）并输出上下文。"""
import re
import sys

port = int(sys.argv[1])
pat = re.compile(sys.argv[2] if len(sys.argv) > 2 else r'HighExtra|XHigh|Low|ultrafast|thinking|effort|intensity', re.I)

from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    b = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=8000)
    for page in b.contexts[0].pages:
        html = page.evaluate('() => document.documentElement.outerHTML')
        print('PAGE', page.url, 'html_len=', len(html))
        seen = set()
        for m in pat.finditer(html):
            s = max(0, m.start() - 80)
            e = min(len(html), m.end() + 80)
            ctx = html[s:e].replace('\n', ' ')
            key = ctx[60:140]
            if key in seen:
                continue
            seen.add(key)
            print('---', ctx[:200])
