# -*- coding: utf-8 -*-
"""诊断：找某软件的模型选择触发器与菜单项选择器（只读+点按，输出到 stdout）。
用法: python relay/_probe_trigger.py <port> <name>
"""
import sys, time, json
sys.path.insert(0, 'agent-ops/runtime')
import cdp_ops
from playwright.sync_api import sync_playwright

port = int(sys.argv[1]); name = sys.argv[2] if len(sys.argv) > 2 else 'app'

TRIG_JS = """() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.width < 800 && r.height < 220; };
  const bad = /(发送|运行|停止|新建|设置|删除|保存|订阅|安装|详情|插件|3D|生成|关闭|最小化|最大化)/;
  const out = [];
  for (const e of Array.from(document.querySelectorAll('button,[role=button],[role=combobox],[aria-haspopup],[class*="trigger"],[class*="selector"],[class*="dropdown"],[class*="picker"],[class*="model"]'))) {
    if (!vis(e)) continue;
    const cls = ((e.className && e.className.baseVal !== undefined ? e.className.baseVal : (e.className || '')) + '');
    const named = ((e.getAttribute('aria-label')||'') + ' ' + (e.getAttribute('title')||'') + ' ' + (e.getAttribute('data-testid')||'')).trim();
    const txt = (e.innerText||'').trim().replace(/\\s+/g,' ');
    const hay = (cls + ' ' + named + ' ' + txt).toLowerCase();
    const modelish = /(model|模型|推理|智能体|agent)/i.test(cls + ' ' + named) || /(模型|model|切换|选择)/i.test(txt);
    if (!modelish) continue;
    if (bad.test(txt)) continue;
    out.push((e.tagName + '#' + (e.getAttribute('data-testid')||'-') + ' cls=' + cls.split(' ').slice(0,6).join('.') +
      ' aria=' + named.slice(0,50) + ' «' + txt.slice(0,40) + '»').slice(0, 210));
    if (out.length >= 25) break;
  }
  return out;
}"""

MENU_JS = """() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const out = [];
  for (const sel of ["[role='menu']", "[role='listbox']", "[role='dialog']", "[class*='menu']", "[class*='popover']", "[class*='dropdown']", "[class*='option']"]) {
    const els = Array.from(document.querySelectorAll(sel)).filter(vis);
    if (els.length) out.push('POPS ' + sel + ' x' + els.length);
    for (const root of els.slice(0, 2)) {
      const items = Array.from(root.querySelectorAll('button,[role=option],[role=menuitem],[role=menuitemradio],[class*="item"]')).filter(vis).slice(0, 8);
      for (const it of items) {
        out.push('  ITEM ' + it.tagName + '#' + (it.getAttribute('data-testid')||'-') + '.' + ((it.className && it.className.baseVal !== undefined ? it.className.baseVal : (it.className||''))+'').split(' ').slice(0,4).join('.') + ' «' + ((it.innerText||'').trim().replace(/\\s+/g,' ').slice(0,28)) + '»');
      }
    }
  }
  return out;
}"""

with sync_playwright() as pw:
    browser, page = cdp_ops.wait_for_cdp_page(pw, port, timeout=15, hint=name)
    print('== page', page.url[:70])
    print('-- trigger candidates --')
    for line in page.evaluate(TRIG_JS):
        print(line)
    # 尝试点第一颗带「选择模型/Select model/切换」语义的候选，看弹出什么
    clicked = page.evaluate("""() => {
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.width < 800 && r.height < 220; };
      const re = /(选择模型|切换模型|模型和推理|选择推理|模型使用强度|模型[:：]|Select model|Model|模型)/i;
      const bad = /(发送|运行|停止|新建|删除|保存|订阅|安装|详情|插件|3D|生成|3d|模型管理)/;
      const els = Array.from(document.querySelectorAll('button,[role=button],[role=combobox],[aria-haspopup]')).filter(e => {
        if (!vis(e)) return false;
        const named = ((e.getAttribute('aria-label')||'') + ' ' + (e.getAttribute('title')||'')).trim();
        const txt = (e.innerText||'').trim().replace(/\\s+/g,' ');
        const hitNamed = re.test(named) && !bad.test(named);
        const hitText = txt.length <= 45 && re.test(txt) && !bad.test(txt);
        return hitNamed || hitText;
      });
      if (!els.length) return false;
      els.sort((a,b)=>{
        const ba = (a.tagName === 'BUTTON') ? 0 : 1;
        const bb = (b.tagName === 'BUTTON') ? 0 : 1;
        return (ba - bb) || (((a.innerText||'').length) - ((b.innerText||'').length));
      });
      els[0].setAttribute('data-probe-trig','1');
      return (els[0].tagName + ' «' + (els[0].innerText||'').trim().slice(0,30) + '» aria=' + (els[0].getAttribute('aria-label')||''));
    }""")
    print('clicked trig:', clicked)
    if clicked:
        try:
            page.locator('[data-probe-trig]').first.click(timeout=3000)
        except Exception as e:
            print('click err', str(e)[:100])
        time.sleep(1.0)
        print('-- after click: menu items --')
        for line in page.evaluate(MENU_JS):
            print(line)
    browser.close()
