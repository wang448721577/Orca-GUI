# -*- coding: utf-8 -*-
"""MiniMax 模型菜单：穷举点按路径，找到出模型列表的确定步骤（只读+点按）。"""
import json, time
from playwright.sync_api import sync_playwright

JS = r"""() => {
  const q = s => Array.from(document.querySelectorAll(s)).filter(e => { const r = e.getBoundingClientRect(); return r.width>0 && r.height>0; });
  return {
    trig: ((document.querySelector('[data-testid="model-selector-trigger"]')||{}).innerText||'').replace(/\n/g,'|'),
    open: q('[data-testid="model-selector-menu"]').length > 0,
    effort: q('.mavis-model-effort-slider').length,
    models: q("[data-testid='model-menu-card-models'] button").map(e => (e.innerText||'').trim().split(/\n+/)[0]).slice(0,6),
    hdr: q('[data-testid="model-menu-card-header"]').length,
    label: (document.querySelector('[data-testid="model-menu-card-label"]')||{}).innerText || '',
  };
}"""

def snap(pg, tag):
    print(tag, json.dumps(pg.evaluate(JS), ensure_ascii=False))

def click(pg, sel, note):
    loc = pg.locator(sel).first
    if loc.count() == 0:
        print('  [%s] 无此元素 %s' % (note, sel)); return False
    try:
        loc.click(timeout=3000)
        time.sleep(1.2)
        return True
    except Exception as e:
        print('  [%s] 点击失败 %s' % (note, e)); return False

with sync_playwright() as p:
    b = p.chromium.connect_over_cdp('http://127.0.0.1:9229', timeout=8000)
    pg = b.contexts[0].pages[0]
    snap(pg, 'start      ')
    # 若开着先关掉
    if pg.evaluate(JS)['open']:
        click(pg, '[data-testid="model-selector-trigger"]', 'toggle-close')
        snap(pg, 'after-close')
    # 路径 1：只点触发器
    click(pg, '[data-testid="model-selector-trigger"]', 'open')
    snap(pg, 'path1-open ')
    s = pg.evaluate(JS)
    if not s['models']:
        # 路径 2：点卡片头部
        if click(pg, '[data-testid="model-menu-card-header"]', 'header'):
            snap(pg, 'path2-hdr  ')
    s = pg.evaluate(JS)
    if not s['models'] and s['open']:
        # 路径 3：点 label
        if click(pg, '[data-testid="model-menu-card-label"]', 'label'):
            snap(pg, 'path3-label')
    s = pg.evaluate(JS)
    if not s['models']:
        # 路径 4：关掉再点触发器左半
        if s['open']:
            click(pg, '[data-testid="model-selector-trigger"]', 'toggle-close2')
        trg = pg.locator('[data-testid="model-selector-trigger"]').first
        box = trg.bounding_box()
        if box:
            pg.mouse.click(box['x'] + box['width'] * 0.25, box['y'] + box['height'] / 2)
            time.sleep(1.3)
            snap(pg, 'path4-left ')
    s = pg.evaluate(JS)
    if not s['models']:
        # 路径 5：再点触发器右半（强度区）
        if s['open']:
            click(pg, '[data-testid="model-selector-trigger"]', 'toggle-close3')
        trg = pg.locator('[data-testid="model-selector-trigger"]').first
        box = trg.bounding_box()
        if box:
            pg.mouse.click(box['x'] + box['width'] * 0.8, box['y'] + box['height'] / 2)
            time.sleep(1.3)
            snap(pg, 'path5-right')
    b.close()
