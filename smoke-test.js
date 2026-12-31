#!/usr/bin/env node
/* ==================== 接力链快速测试（smoke test） ====================
   用途：每次设定完接力链组合后、正式执行任务前，先跑一遍「不动真格」的体检。
   只测操作链路，不让软件执行任务指令：

     01_start          打开软件（已开则复用）
     02_new_task       新建任务
     03_select_model   读取模型列表；按配置的模型顺序（使用模型 → 候选1 → 候选2 …）
     03b_set_permission 每换一个模型后、注入前，权限设为「完全访问 / 全自动」（没权限控件就跳过）
     04_input_prompt   每换一个模型都重新注入「你好」
     05_send_run       点击运行
     06_stop_run       停止
     03_select_model   全部测完换回原模型
     01_start          接力软件同样要能启动（每一位都测）

   全部通过 → 退出码 0，可以正式执行；有任何一步不过 → 退出码 1，列出失败步骤与原因，
   修完重跑，直到全绿。

   用法：
     node smoke-test.js --config <relay-config.json> [--slot N] [--json] [--no-swap]
*/
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const argv = process.argv.slice(2);
function argVal(name) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : '';
}
const flag = n => argv.indexOf('--' + n) >= 0;

const CONFIG = path.resolve(argVal('config') || '');
const ONLY_SLOT = Number(argVal('slot') || 0);
const JSON_OUT = flag('json');
const NO_SWAP = flag('no-swap');

if (!CONFIG || !fs.existsSync(CONFIG)) {
  console.error('用法：node smoke-test.js --config <relay-config.json> [--slot N] [--json] [--no-swap]');
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const HOST = (cfg.handoff && cfg.handoff.dir) || path.dirname(CONFIG);
const LANE = [].concat((cfg.lanes && cfg.lanes.relay) || []).filter(s => s && s.agentId);

/* ---------- 适配器解析（与 orchestrator 一致：registry.json 驱动） ---------- */
function loadRegistry() {
  const cands = [path.join(HOST, 'agent-ops', 'registry.json'), path.join(__dirname, 'agent-ops', 'registry.json')];
  for (const f of cands) {
    try {
      if (fs.existsSync(f)) {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (d && d.adapters) return d.adapters;
      }
    } catch (e) { }
  }
  return {};
}
const REG = loadRegistry();

function resolveAdapter(slot) {
  const id = String(slot.agentId);
  const reg = REG[id] || null;
  const relDir = (reg && reg.ops_dir) ? String(reg.ops_dir) : path.join('agent-ops', 'agents', id);
  const dir = path.isAbsolute(relDir) ? relDir : path.join(__dirname, relDir);
  if (!fs.existsSync(path.join(dir, 'config.json'))) return null;
  const relEntry = (reg && reg.adapter_entry) ? String(reg.adapter_entry) : path.join(relDir, 'adapter.py');
  const entry = path.isAbsolute(relEntry) ? relEntry : path.join(__dirname, relEntry);
  if (fs.existsSync(entry)) return { id, dir, entry, mode: 'unified' };
  return { id, dir, entry: '', mode: 'legacy' };
}

/* ---------- python 解释器（要带 pywinauto / playwright 的那个） ---------- */
let PY_CACHE = '';
function findPython() {
  if (PY_CACHE) return PY_CACHE;
  const cands = [
    process.env.RELAY_PYTHON || '',
    'C:\\Users\\YourName\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe',
    'C:\\Users\\YourName\\AppData\\Local\\Programs\\Python\\Python313\\python.exe',
  ].filter(Boolean);
  for (const p of cands) {
    if (!fs.existsSync(p)) continue;
    try {
      const w = spawnSync(p, ['-c', 'import pywinauto, win32clipboard'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      if (w.status === 0) { PY_CACHE = p; return p; }
    } catch (e) { }
  }
  return '';
}

function cleanChildEnv(base) {
  const src = base || process.env;
  const deny = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']);
  const out = {};
  for (const k of Object.keys(src)) {
    if (!deny.has(String(k).toUpperCase())) out[k] = src[k];
  }
  return out;
}

/* ---------- 调一次操作进程 ---------- */
function runOp(slot, op, extraArgs, timeoutMs) {
  const adapter = resolveAdapter(slot);
  if (!adapter) return Promise.resolve({ ok: false, skipped: true, message: `未找到 ${slot.agentId} 的适配器目录` });
  let script = '';
  let args = [];
  if (adapter.mode === 'unified') {
    script = adapter.entry;
    args = [script, String(op).replace(/\.py$/, '')].concat(extraArgs || []);
  } else {
    script = path.join(adapter.dir, op + '.py');
    args = [script].concat(extraArgs || []);
  }
  if (!fs.existsSync(script)) return Promise.resolve({ ok: false, skipped: true, message: `未找到脚本 ${path.basename(script)}` });
  const py = findPython();
  if (!py) return Promise.resolve({ ok: false, message: '找不到带 pywinauto 的 python 解释器' });
  return new Promise(resolve => {
    let out = '', err = '', killed = false;
    const p = spawn(py, args, { cwd: adapter.dir, windowsHide: true, env: cleanChildEnv() });
    const killer = setTimeout(() => {
      killed = true;
      try { spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, timeoutMs || 60000);
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { err += d.toString('utf8'); });
    p.on('close', code => {
      clearTimeout(killer);
      let r = null;
      const lines = out.split(/\r?\n/).filter(x => x.trim().startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) { try { r = JSON.parse(lines[i]); break; } catch (e) { } }
      if (killed && !r) r = { ok: false, code: -9, message: `操作超时: ${op}` };
      if (!r) r = { ok: code === 0, code, message: (err || out || '').slice(-300) };
      resolve(r);
    });
    p.on('error', e => { clearTimeout(killer); resolve({ ok: false, message: e.message }); });
  });
}

/* ---------- 模型名匹配（v3.14 归一化）----------
   实测失配教训：opencode 清单是 slug（opencode/deepseek-v4.1-flash）、zcode 用连字符、
   配置里常带空格/1214 后缀/(free)——只做空白归一匹配不上。统一清洗后再比。 */
function normModel(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '')          // 去括号后缀 (free)
    .replace(/^[a-z0-9_.-]+\//, '')   // 去供应商前缀 opencode/
    .replace(/[^a-z0-9一-鿿]+/g, ''); // 只留字母/数字/中文（空格连字符斜杠点全忽略）
}
function findModel(want, avail) {
  const w = normModel(want);
  if (!w) return '';
  const list = avail || [];
  let hit = list.find(a => normModel(a) && normModel(a) === w);
  if (hit) return hit;
  hit = list.find(a => { const n = normModel(a); return n && (n.includes(w) || w.includes(n)); });
  return hit || '';
}

const say = s => { if (!JSON_OUT) console.log(s); };
const okMark = b => (b ? '✔' : '✘');

async function testSlot(slot, key) {
  const steps = [];
  const add = (name, pass, detail, extra) => {
    steps.push(Object.assign({ step: name, pass: !!pass, detail: detail || '' }, extra || {}));
    say(`  ${okMark(pass)} ${name}${detail ? ' —— ' + detail : ''}`);
  };

  // --restart-if-no-cdp：软件开着但没带调试端口（手动开的/自动更新重启的）→ 关掉重开进可控状态
  const r1 = await runOp(slot, '01_start', ['--timeout', '40', '--restart-if-no-cdp'], 80000);
  add('打开软件 01_start', r1 && r1.ok, (r1 && (r1.message || r1.error || r1.driver)) || '', { raw: r1 });
  if (!(r1 && r1.ok)) return { key, agent: slot.agentId, steps, pass: false };

  const r2 = await runOp(slot, '02_new_task', ['--mode', 'task'], 35000);
  add('新建任务 02_new_task', r2 && r2.ok, (r2 && (r2.message || r2.error)) || (r2 && r2.verified === false ? '（未确认新建，但流程继续）' : ''), { raw: r2 });

  /* 先列模型清单，再按界面里配置的模型顺序逐个测试；每个模型都重新发送一次「你好」 */
  const r7 = await runOp(slot, '03_select_model', ['--list'], 30000);
  const avail = (r7 && (r7.available_models || (r7.data && r7.data.available_models))) || [];
  const cur = (r7 && (r7.current_model || (r7.data && r7.data.current_model))) || '';
  const noSelector = r7 && (r7.action === 'keep-default-no-selector' || (r7.data && r7.data.action === 'keep-default-no-selector'));

  /* 合并后的模型顺序：第 1 个是使用模型，后面依次是候选模型 */
  const order = [];
  if (!NO_SWAP) {
    [slot.model].concat(slot.swap_models || []).forEach(m => {
      const s = String(m == null ? '' : m).trim();
      if (s && s !== 'auto' && order.indexOf(s) < 0) order.push(s);
    });
  }

  if (noSelector && order.length) {
    add('模型下拉 03_select_model --list', false, '找不到模型下拉按钮 → 换模型待修；链路照常用当前模型测', { raw: r7, soft: true });
  } else if (noSelector) {
    add('模型下拉 03_select_model --list', true, '没有模型下拉（这一位也没配模型 → 用默认模型）', { raw: r7 });
  } else {
    add('模型下拉 03_select_model --list', !!(r7 && r7.ok),
      `当前「${cur || '?'}」· 可选 ${avail.length} 项 · 待测模型 ${order.length || 1} 个`, { raw: r7, soft: true });
  }

  const origName = findModel(String(cur), avail) || findModel(String(cur).split(/\s+/)[0], avail) || '';
  let curName = origName;
  let didSwitch = false;
  let testedAny = false;

  const runHello = async (label) => {
    /* 权限门（v3.12）：每换一个模型、注入前都设一次权限（完全访问/全自动）；失败只警告不拦链路 */
    const r3b = await runOp(slot, '03b_set_permission', [], 30000);
    const permAct = (r3b && (r3b.action || (r3b.data && r3b.data.action))) || '';
    const permOk = !!(r3b && (r3b.ok || r3b.skipped));
    add(`${label} · 设权限 03b_set_permission`, permOk,
      permOk
        ? (permAct === 'no-permission-control' ? '该软件没有权限控件，已跳过' : (permAct || ''))
        : ((r3b && (r3b.message || r3b.error)) || ''),
      { raw: r3b, soft: true });

    const r4 = await runOp(slot, '04_input_prompt', ['--text', '你好'], 30000);
    add(`${label} · 注入「你好」 04_input_prompt`, r4 && r4.ok, (r4 && (r4.message || r4.error)) || '', { raw: r4 });

    const r5 = await runOp(slot, '05_send_run', ['--wait-running', '6'], 30000);
    add(`${label} · 点击运行 05_send_run`, r5 && r5.ok, (r5 && (r5.message || r5.error)) || '', { raw: r5 });

    const r6 = await runOp(slot, '06_stop_run', ['--wait-stop', '6'], 30000);
    const stopAct = (r6 && (r6.action || (r6.data && r6.data.action))) || '';
    const stopUnverified = r6 && r6.ok && (r6.verified === false || stopAct === 'already-idle');
    // 05 已经确认「确实跑起来了（停止按钮出现过）」，06 点到时它已自行跑完 → 无需再停，算通过
    const r5v = (r5 && r5.verify_detail) || {};
    const r5d = (r5 && r5.data) || {};
    const ranConfirmed = !!(r5 && r5.ok && (r5.verified === true || r5v.stop_button_visible === true || r5d.running_detected === true));
    const finishedEarly = stopAct === 'already-idle' && r6 && r6.ok && r6.verified === false && ranConfirmed;
    add(`${label} · 停止 06_stop_run`, r6 && r6.ok && (!stopUnverified || finishedEarly),
      finishedEarly ? '运行已自行结束（停止前已空闲，无需再点停止）'
        : (stopUnverified ? '没找到停止按钮 / 未确认已停（正式跑到点会停不住）' : ((r6 && (r6.message || r6.error)) || '')),
      { raw: r6 });
  };

  if (!order.length) {
    if (noSelector) add('模型测试', true, '未配模型 → 使用软件默认模型', { soft: true });
    await runHello('默认模型');
    say('  · 这一位没配模型 → 用软件默认模型，不换模型');
  } else {
    for (const want of order) {
      const real = findModel(want, avail);
      if (!real) {
        add(`模型「${want}」`, false, '可选列表里没找到（名称不一致或菜单没读到）→ 换模型待修', { raw: r7, soft: true });
        continue;
      }
      let okModel = true;
      if (noSelector) {
        if (curName && normModel(real) === normModel(curName)) {
          add(`模型「${real}」`, true, '已是当前模型，无需切换', { soft: true });
        } else {
          add(`模型「${real}」`, false, '找不到模型下拉按钮，无法切换', { soft: true });
          okModel = false;
        }
      } else if (curName && normModel(real) === normModel(curName)) {
        add(`模型「${real}」`, true, '已是当前模型，无需切换', { soft: true });
      } else {
        const rs = await runOp(slot, '03_select_model', ['--model', real], 30000);
        const okSwap = !!(rs && rs.ok && rs.verified !== false);
        add(`切换到模型「${real}」`, okSwap, (rs && (rs.message || rs.error)) || '', { raw: rs, soft: true });
        if (okSwap) {
          didSwitch = true;
          curName = real;
        } else {
          okModel = false;
        }
      }
      if (!okModel) continue;
      testedAny = true;
      await runHello(`模型「${real}」`);
    }

    if (!testedAny) {
      /* 换模型没测成不等于链路不能测：降级用当前/默认模型把「注入你好→运行→停止」走一遍，
         否则用户在软件里看不到任何测试动作（2026-12-31 实测反馈） */
      add('模型测试', false, '配置的模型一个都没切换成 → 已降级用当前/默认模型测链路', { soft: true });
      await runHello('当前模型（换模型待修）');
    }
    if (didSwitch && !(origName && curName && normModel(curName) === normModel(origName))) {
      if (origName) {
        const rb = await runOp(slot, '03_select_model', ['--model', origName], 30000);
        const okBack = !!(rb && rb.ok && rb.verified !== false);
        add(`换回原模型「${origName}」`, okBack, okBack ? '' : '换不回去，正式跑会用错模型 → 手动恢复后重测', { raw: rb, soft: true });
      } else {
        add('换回原模型', false, '读不到原模型名，无法自动换回 → 手动恢复后重测', { soft: true });
      }
    }
  }

  /* 判定（v3.14）：链路硬指标 = 打开/新建/注入/运行/停止；模型与权限 = 警告项不拦开跑 */
  const hard = steps.filter(s => !s.soft);
  const softSteps = steps.filter(s => s.soft);
  const pass = hard.every(s => s.pass);
  const modelOk = softSteps.every(s => s.pass);
  return {
    key, agent: slot.agentId, name: slot.agentName || '', steps, pass, model_ok: modelOk,
    warnings: softSteps.filter(s => !s.pass).map(s => s.step + (s.detail ? '：' + s.detail : '')),
    current_model: cur, available_models: avail
  };
}

(async () => {
  const startedAt = new Date().toISOString();
  say('┌──────────────────────────────────────────────────────────────┐');
  say('│  接力链快速测试：打开 → 新建任务 → 按模型顺序逐个「你好」→ 运行 → 停止');
  say('└──────────────────────────────────────────────────────────────┘');
  const results = [];
  for (let i = 0; i < LANE.length; i++) {
    const slot = LANE[i];
    const key = 'r' + String(i + 1).padStart(2, '0');
    if (ONLY_SLOT && slot.slot !== ONLY_SLOT && (i + 1) !== ONLY_SLOT) continue;
    say(`\n■ ${key} · ${slot.agentName || slot.agentId}（${slot.agentId}）`);
    try {
      results.push(await testSlot(slot, key));
    } catch (e) {
      results.push({ key, agent: slot.agentId, steps: [{ step: '异常', pass: false, detail: String(e && e.message || e) }], pass: false });
      say(`  ✘ 异常：${e && e.message}`);
    }
  }
  const allPass = results.length > 0 && results.every(r => r.pass);
  const allModelOk = results.every(r => r.model_ok !== false);
  const warnCount = results.reduce((n, r) => n + ((r.warnings && r.warnings.length) || 0), 0);
  const verdict = allPass ? (allModelOk ? '全部通过，可以正式执行' : '链路通过，可正式执行（有 ' + warnCount + ' 项模型/权限警告，换模型候选可能失效，见下）') : '有链路步骤未通过，先修复再重测';
  const report = {
    schema: 'relay-smoke/v1',
    config: CONFIG,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    pass: allPass,
    model_ok: allModelOk,
    warnings: warnCount,
    slots: results,
  };
  try {
    fs.writeFileSync(path.join(HOST, 'smoke-report.json'), JSON.stringify(report, null, 2), 'utf8');
    const md = [];
    md.push('# 接力链快速测试报告', '');
    md.push(`- 时间：${startedAt} → ${report.finished_at}`);
    md.push(`- 结论：${verdict}`);
    md.push('');
    results.forEach(r => {
      md.push(`## ${r.key} · ${r.name || r.agent}（${r.agent}） — ${r.pass ? (r.model_ok === false ? '通过（换模型待修）' : '通过') : '未通过'}`, '');
      r.steps.forEach(s => md.push(`- ${s.pass ? '✔' : (s.soft ? '⚠' : '✘')} ${s.step}${s.detail ? '：' + s.detail : ''}`));
      if (r.warnings && r.warnings.length) md.push(`- 警告汇总：${r.warnings.join('；')}`);
      md.push('');
    });
    fs.writeFileSync(path.join(HOST, 'smoke-report.md'), md.join('\n'), 'utf8');
  } catch (e) { }

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    say('\n──────────── 结论 ────────────');
    results.forEach(r => say(`${r.pass ? (r.model_ok === false ? '⚠' : '✔') : '✘'} ${r.key} ${r.name || r.agent}${r.pass && r.model_ok === false ? '（换模型待修）' : ''}`));
    say(verdict);
  }
  process.exit(allPass ? 0 : 1);
})();
