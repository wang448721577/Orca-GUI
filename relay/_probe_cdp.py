# -*- coding: utf-8 -*-
"""只读探测：Playwright connect_over_cdp 抓 Electron 页面 DOM 里的可交互元素摘要。
用法: python _probe_cdp.py <cdp端口> [关键词过滤，逗号分隔]"""
import json
import re
import sys

port = int(sys.argv[1])
kw = [k.strip() for k in sys.argv[2].split(',')] if len(sys.argv) > 2 else []

try:
    from playwright.sync_api import sync_playwright
except Exception as e:
    print(json.dumps({'ok': False, 'message': 'playwright 不可用：' + str(e)}, ensure_ascii=False))
    sys.exit(1)

JS = r"""
() => {
  const out = [];
  const els = document.querySelectorAll('button, input, textarea, select, [role=button], [role=menuitem], [role=option], [role=tab], [role=combobox], [data-testid], [aria-label], [placeholder]');
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    out.push({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      text: (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().slice(0, 80),
      ph: el.getAttribute('placeholder') || '',
      aria: el.getAttribute('aria-label') || '',
      cls: (el.className && el.className.toString ? el.className.toString() : '').slice(0, 60),
      tid: el.getAttribute('data-testid') || '',
      role: el.getAttribute('role') || '',
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      disabled: !!el.disabled,
    });
  }
  return out;
}
"""

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=8000)
    results = []
    for ctx in browser.contexts:
        for page in ctx.pages:
            try:
                items = page.evaluate(JS)
                results.append({'url': page.url, 'title': page.title(), 'count': len(items), 'items': items})
            except Exception as e:
                results.append({'url': page.url, 'error': str(e)})
    print(json.dumps({'ok': True, 'pages': results}, ensure_ascii=False))
