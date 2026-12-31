# -*- coding: utf-8 -*-
"""调试：严格复演 adapter 路径（干净关闭态 → 开卡 → 点 header → 模型列表），逐点击 dump。"""
import sys, time, json
sys.path.insert(0, 'agent-ops/runtime')
import cdp_ops
from playwright.sync_api import sync_playwright

STATE_JS = """([menuSel, subSel]) => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const brief = e => (e.tagName + '#' + (e.getAttribute('data-testid') || '-') + ' «' + ((e.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 28)) + '»').slice(0, 120);
  const card = Array.from(document.querySelectorAll("[data-testid='model-menu-card']")).filter(vis).length;
  const modelsRoot = Array.from(document.querySelectorAll("[data-testid='model-menu-card-models']")).filter(vis);
  const header = Array.from(document.querySelectorAll(subSel)).filter(vis);
  const effort = Array.from(document.querySelectorAll('.mavis-model-effort-slider, [data-testid="model-effort-slider"]')).filter(vis).length;
  const items = Array.from(document.querySelectorAll(menuSel)).filter(vis);
  // 每条选择器分别命中几个（诊断假阳性）
  const perSel = {};
  for (const s of menuSel.split(', ')) {
    try { perSel[s] = Array.from(document.querySelectorAll(s)).filter(vis).length; } catch (e) {}
  }
  return {
    card, sub: header.length, effort,
    modelsRootItems: modelsRoot.reduce((n, r) => n + Array.from(r.querySelectorAll('button')).filter(vis).length, 0),
    raw: items.map(e => ((e.innerText || '').split(/\\n+/).map(s => s.trim()).filter(Boolean)[0] || '')).slice(0, 8),
    perSel,
    headerText: header.length ? (header[0].innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40) : ''
  };
}"""

menu_sel = ", ".join([
    "[data-testid='model-menu-card-models'] button",
    ".mavis-menu-item", ".cr-model-selector__item", ".core-model-select-model-item",
    ".agy-overlay-item[data-testid='model-selector-effort-group-row']", "[role='option']",
    "[role='menuitemradio']", "[data-model-base]", "[class*='model-item']", "[class*='modelItem']"])
sub_sel = "[data-testid='model-menu-card-header']"

cfg = {"id": "minimax", "name": "MiniMax Code", "cdp_port": 9229,
       "selectors": {"model_button": [{"kind": "cdp", "css": "[data-testid='model-selector-trigger']"}]}}

def dump(page, tag):
    st = page.evaluate(STATE_JS, [menu_sel, sub_sel])
    print('==', tag)
    print('  card=%s sub=%s effort=%s modelsRootBtns=%s raw=%s' % (
        st['card'], st['sub'], st['effort'], st['modelsRootItems'], json.dumps(st['raw'], ensure_ascii=False)))
    if st['headerText']:
        print('  headerText=', st['headerText'])
    nonzero = {k: v for k, v in st['perSel'].items() if v}
    print('  perSel nonzero=', json.dumps(nonzero, ensure_ascii=False))
    return st

with sync_playwright() as pw:
    browser, page = cdp_ops.wait_for_cdp_page(pw, 9229, timeout=15, hint='MiniMax Code')
    trg = cdp_ops._pick_model_trigger(page, cfg)
    st = dump(page, 'S0 起点')
    # ① 把残留卡收干净：卡开着就点触发器 toggle 关掉
    if st['card'] or st['sub'] or st['effort']:
        try:
            trg.click(timeout=3000); time.sleep(0.8)
        except Exception as e:
            print('close err', str(e)[:80])
        st = dump(page, 'S1 点触发器后（期望关闭）')
    # ② 点触发器开卡（应出强度卡）
    try:
        trg.click(timeout=3000); time.sleep(0.8)
    except Exception as e:
        print('open err', str(e)[:80])
    st = dump(page, 'S2 开卡（期望强度卡 sub=1 effort=1）')
    # ③ 点 header（期望切到模型列表）
    hloc = page.locator(sub_sel)
    if hloc.count() > 0 and hloc.first.is_visible():
        try:
            hloc.first.click(timeout=3000)
        except Exception as e:
            print('header click err', str(e)[:100])
        time.sleep(0.8)
    else:
        print('!! header 不可见，跳过')
    st = dump(page, 'S3 点 header 后（期望模型列表 M4/DeepSeek/M3.1）')
    # ④ 若还没列表，试点 header 内模型名 span
    if not st['raw']:
        for sel in ["[data-testid='model-menu-card-header'] span.flex.min-w-0.flex-1.text-left",
                    "[data-testid='model-menu-card-label']"]:
            loc = page.locator(sel)
            if loc.count() > 0 and loc.first.is_visible():
                print('trying', sel)
                try:
                    loc.first.click(timeout=3000)
                except Exception as e:
                    print('  err', str(e)[:80])
                time.sleep(0.8)
                st = dump(page, 'S4 点 ' + sel + ' 后')
                if st['raw']:
                    break
    browser.close()
