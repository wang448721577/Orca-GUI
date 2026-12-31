# -*- coding: utf-8 -*-
"""调试：dump MiniMax 模型卡 DOM 实况（紧凑版，只看模型卡根子树）。"""
import sys, time, json
sys.path.insert(0, 'agent-ops/runtime')
import cdp_ops
from playwright.sync_api import sync_playwright

DUMP_JS = """() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const brief = e => (e.tagName + '#' + (e.getAttribute('data-testid') || '-') + '.' + ((e.className && e.className.baseVal !== undefined ? e.className.baseVal : (e.className || '')) + '').split(' ').slice(0, 4).join('.') + ' «' + ((e.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 32)) + '»').slice(0, 170);
  const out = [];
  for (const sel of ["[data-testid='model-menu-card']", "[data-testid='model-menu-card-header']", "[data-testid='model-menu-card-models']", ".mavis-model-effort-slider", "[class*='model-menu']", "[class*='mavis-menu']"]) {
    const roots = Array.from(document.querySelectorAll(sel)).filter(vis);
    out.push('ROOT ' + sel + ' x' + roots.length);
    for (const root of roots) {
      out.push('  > ' + brief(root));
      for (const e of Array.from(root.querySelectorAll('*'))) {
        if (vis(e)) out.push('    ' + brief(e));
      }
    }
  }
  return out;
}"""

cfg = {"id": "minimax", "name": "MiniMax Code", "cdp_port": 9229,
       "selectors": {"model_button": [{"kind": "cdp", "css": "[data-testid='model-selector-trigger']"}]}}

with sync_playwright() as pw:
    browser, page = cdp_ops.wait_for_cdp_page(pw, 9229, timeout=15, hint='MiniMax Code')
    print('page=', page.url[:70])
    try:
        page.keyboard.press('Escape'); time.sleep(0.5)
        page.keyboard.press('Escape'); time.sleep(0.5)
    except Exception:
        pass
    trg = cdp_ops._pick_model_trigger(page, cfg)
    print('trg text=', (trg.inner_text() or '').strip().replace('\n', ' / ')[:60] if trg else None)
    print('--- before open ---')
    for line in page.evaluate(DUMP_JS):
        print(line)
    if trg:
        try:
            trg.click(timeout=3500)
        except Exception as e:
            print('open err', str(e)[:100])
        time.sleep(1.0)
        print('--- after open (state A) ---')
        for line in page.evaluate(DUMP_JS):
            print(line)
        for sel in ["[data-testid='model-menu-card-header']", "[data-testid='model-menu-card-header'] button"]:
            loc = page.locator(sel)
            if loc.count() > 0 and loc.first.is_visible():
                print('clicking', sel)
                try:
                    loc.first.click(timeout=3000)
                except Exception as e:
                    print('  click err', str(e)[:100])
                time.sleep(1.0)
                break
        print('--- after header click (state B) ---')
        for line in page.evaluate(DUMP_JS):
            print(line)
    browser.close()
