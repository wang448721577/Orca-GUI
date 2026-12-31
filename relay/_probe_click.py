# -*- coding: utf-8 -*-
"""只读探测：CDP 点击指定元素后列出全部可交互元素（用于看下拉菜单内容）。
用法: python _probe_click.py <cdp端口> <aria-label 或 text 匹配> [等待秒]"""
import json
import sys

port = int(sys.argv[1])
want = sys.argv[2]
wait = float(sys.argv[3]) if len(sys.argv) > 3 else 1.5

from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    b = p.chromium.connect_over_cdp('http://127.0.0.1:%d' % port, timeout=8000)
    page = b.contexts[0].pages[0]
    # 优先 aria-label 精确匹配，退化为文本包含
    sel = '[aria-label="%s"]' % want
    try:
        page.click(sel, timeout=3000)
    except Exception:
        page.get_by_text(want, exact=False).first.click(timeout=3000)
    page.wait_for_timeout(int(wait * 1000))
    els = page.evaluate(
        """() => {
      const out = [];
      for (const el of document.querySelectorAll('button,[role=menuitem],[role=option],[role=menuitemradio],[role=tab],[data-radix-collection-item],[cmdk-item],input,textarea')) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        out.push({t: (el.innerText||el.value||'').trim().slice(0,70), a: el.getAttribute('aria-label')||'', x: Math.round(r.x), y: Math.round(r.y), tag: el.tagName.toLowerCase()});
      }
      return out;
    }"""
    )
    print(json.dumps({'ok': True, 'count': len(els), 'items': els}, ensure_ascii=False))
