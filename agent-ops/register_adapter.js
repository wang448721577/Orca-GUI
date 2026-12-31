'use strict';
/**
 * 统一适配器注册与管理工具（agent-adapter-registry/v1）
 *
 * 用法：
 *   node agent-ops/register_adapter.js list
 *   node agent-ops/register_adapter.js sync
 *   node agent-ops/register_adapter.js validate <id|--all>
 *   node agent-ops/register_adapter.js new --id <id> --name "<名称>" --driver <cdp|uia|cli|custom>
 *        [--exe "..."] [--launch "..."] [--process "..."] [--port auto|9270]
 *        [--models m1,m2] [--vendor "..."] [--kind desktop|cli|ide|ide-plugin]
 *   node agent-ops/register_adapter.js register <id> [--skip-catalog]
 *   node agent-ops/register_adapter.js unregister <id> [--delete-dir]
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const OPS_ROOT = __dirname;
const ROOT = path.resolve(OPS_ROOT, '..');
const AGENTS_DIR = path.join(OPS_ROOT, 'agents');
const RUNTIME_DIR = path.join(OPS_ROOT, 'runtime');
const TEMPLATE_DIR = path.join(OPS_ROOT, 'adapter-template');
const REGISTRY_PATH = path.join(OPS_ROOT, 'registry.json');
const PROFILES_PATH = path.join(ROOT, 'agent-control-profiles.json');
const CATALOG_PATH = path.join(ROOT, '_scan', 'agents_catalog.js');
const RECIPES_DIR = path.join(ROOT, 'gui-recipes');

const OPS = [
  '01_start',
  '02_new_task',
  '03_select_model',
  '04_input_prompt',
  '05_send_run',
  '06_stop_run',
  '07_close',
];

function findPython() {
  const cands = [
    process.env.RELAY_PYTHON || '',
    'C:\\Users\\YourName\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe',
    'python',
    'python3',
  ].filter(Boolean);
  for (const p of cands) {
    if (path.isAbsolute(p) && !fs.existsSync(p)) continue;
    const r = spawnSync(p, ['-c', 'import sys; print(sys.executable)'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (r.status === 0) return p;
  }
  return 'python';
}

const PYTHON_BIN = findPython();

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opts[k] = true;
      else {
        opts[k] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0] || 'list', target: pos[1] || '', pos, opts };
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function loadCatalogParts() {
  const raw = fs.readFileSync(CATALOG_PATH, 'utf8');
  const startMark = 'window.AGENT_CATALOG = ';
  const skillMark = 'window.SKILL_CATALOG = ';
  const si = raw.indexOf(startMark);
  const ki = raw.indexOf(skillMark);
  if (si < 0 || ki < 0 || ki <= si) {
    throw new Error('agents_catalog.js 格式不符合预期，无法安全更新 window.AGENT_CATALOG');
  }
  const header = raw.slice(0, si);
  const tail = raw.slice(ki);
  const ctx = { window: {} };
  new Function('window', raw.slice(si, ki))(ctx.window);
  return { header, tail, catalog: ctx.window.AGENT_CATALOG };
}

function saveCatalog(header, tail, catalog) {
  catalog.stats = catalog.stats || {};
  catalog.stats.total = catalog.agents.length;
  catalog.stats.verified = catalog.agents.filter(a => a.verify === 'verified').length;
  catalog.stats.headless = catalog.agents.filter(a => a.headless).length;
  const lines = [
    'window.AGENT_CATALOG = {',
    `  scanned_at: ${JSON.stringify(catalog.scanned_at || new Date().toISOString())},`,
    `  scanner: ${JSON.stringify(catalog.scanner || '')},`,
    `  stats: ${JSON.stringify(catalog.stats)},`,
    '  agents: [',
  ];
  for (const a of catalog.agents) {
    lines.push('    ' + JSON.stringify(a) + ',');
  }
  lines.push('  ],');
  lines.push(`  pending: ${JSON.stringify(catalog.pending || [])}`);
  lines.push('};');
  lines.push('');
  lines.push('');
  fs.writeFileSync(CATALOG_PATH, header + lines.join('\n') + tail, 'utf8');
}

function nextFreeCdpPort() {
  const used = new Set();
  const prof = loadJson(PROFILES_PATH, { profiles: {} }).profiles || {};
  for (const p of Object.values(prof)) {
    if (Number(p.cdp_port) > 0) used.add(Number(p.cdp_port));
  }
  const reg = loadJson(REGISTRY_PATH, { adapters: {} }).adapters || {};
  for (const a of Object.values(reg)) {
    if (Number(a.cdp_port) > 0) used.add(Number(a.cdp_port));
  }
  let port = 9270;
  while (used.has(port)) port++;
  return port;
}

function validateAdapter(id) {
  const dir = path.join(AGENTS_DIR, id);
  if (!fs.existsSync(dir)) {
    return { ok: false, id, errors: [`适配器目录不存在: ${dir}`] };
  }
  const loader = path.join(RUNTIME_DIR, 'loader.py');
  const r = spawnSync(PYTHON_BIN, [loader, dir], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
  });
  let parsed = null;
  const lines = String(r.stdout || '').split(/\r?\n/).filter(x => x.trim().startsWith('{'));
  if (lines.length) {
    try {
      parsed = JSON.parse(lines[lines.length - 1]);
    } catch (e) {}
  }
  if (!parsed) {
    return {
      ok: false,
      id,
      errors: [`契约校验输出解析失败 (exit=${r.status}): ${String(r.stderr || r.stdout || '').slice(0, 240)}`],
    };
  }
  return parsed;
}

function makeRegistryEntry(id, cfg, info) {
  const relDir = `agent-ops/agents/${id}`;
  const caps = (info && info.capabilities) || {};
  return {
    id,
    name: cfg.name || id,
    vendor: cfg.vendor || '',
    kind: cfg.kind || (cfg.headless ? 'cli' : 'desktop'),
    schema: 'agent-adapter/v1',
    driver: cfg.driver || 'uia_ops',
    optimal: cfg.optimal || (cfg.headless ? 'cli' : 'uia'),
    strategies: Array.isArray(cfg.strategies) && cfg.strategies.length ? cfg.strategies : [cfg.optimal || 'manual'],
    headless: !!cfg.headless,
    ops_dir: relDir,
    adapter_entry: `${relDir}/adapter.py`,
    config_path: `${relDir}/config.json`,
    exe: cfg.exe || '',
    launch: cfg.launch || cfg.exe || '',
    gui_process: cfg.gui_process || '',
    cdp_port: Number(cfg.cdp_port || 0),
    models: Array.isArray(cfg.models) && cfg.models.length ? cfg.models : ['auto'],
    recipe: cfg.recipe || '',
    capabilities: caps,
    registered_at: new Date().toISOString(),
  };
}

function buildAdapterPy(clsName, agentName, optimal) {
  return `# -*- coding: utf-8 -*-
"""${agentName} — 统一适配器入口（agent-adapter/v1，最优通道：${optimal}）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import dispatch_adapter
from builtin_adapters import ${clsName}


class Adapter(${clsName}):
    pass


if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR))
`;
}

function buildOpStubPy(opName, agentName, optimal) {
  return `# -*- coding: utf-8 -*-
"""${agentName} — ${opName}（通过统一适配器 adapter.py 调用，最优通道：${optimal}）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

from adapter_base import dispatch_adapter
from adapter import Adapter

if __name__ == "__main__":
    dispatch_adapter(Adapter(AGENT_DIR), fixed_op="${opName}")
`;
}

function buildMonitorStubPy(agentName, optimal) {
  return `# -*- coding: utf-8 -*-
"""${agentName} — 独立监控程序进程（按序监控 01→07，最优通道：${optimal}）。"""
import os, sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
RUNTIME_DIR = os.path.abspath(os.path.join(AGENT_DIR, "..", "..", "runtime"))
if RUNTIME_DIR not in sys.path:
    sys.path.insert(0, RUNTIME_DIR)

import monitor_agent

if __name__ == "__main__":
    monitor_agent.run_monitor(AGENT_DIR)
`;
}

function cmdNew(opts) {
  const id = String(opts.id || '').trim();
  const name = String(opts.name || id).trim();
  if (!id || !/^[a-zA-Z0-9_\-\u4e00-\u9fa5]+$/.test(id)) {
    console.error('用法: register_adapter.js new --id <id> --name "<名称>" --driver <cdp|uia|cli|custom> [--exe ...] [--port auto] [--models m1,m2]');
    process.exit(2);
  }
  const dir = path.join(AGENTS_DIR, id);
  if (fs.existsSync(dir) && !opts.force) {
    console.error(`适配器目录已存在: ${dir}（如需覆盖请加 --force）`);
    process.exit(2);
  }
  fs.mkdirSync(dir, { recursive: true });

  const drvRaw = String(opts.driver || 'cdp').trim().toLowerCase();
  const exe = String(opts.exe || '').trim();
  const proc = String(opts.process || (exe && !drvRaw.startsWith('cli') ? path.basename(exe) : '')).trim();
  const models = opts.models ? String(opts.models).split(',').map(s => s.trim()).filter(Boolean) : ['auto'];
  const headless = drvRaw === 'cli' || drvRaw === 'cli_ops';
  const kind = String(opts.kind || (headless ? 'cli' : 'desktop')).trim();

  let optimal = 'cdp';
  let driverMod = 'cdp_ops';
  let strategies = ['cdp', 'uia', 'ocr', 'manual'];
  let clsName = 'CdpAgentAdapter';
  let cdpPort = 0;

  if (headless) {
    optimal = 'cli';
    driverMod = 'cli_ops';
    strategies = ['cli', 'manual'];
    clsName = 'CliAgentAdapter';
  } else if (drvRaw === 'uia' || drvRaw === 'uia_ops') {
    optimal = 'uia';
    driverMod = 'uia_ops';
    strategies = ['uia', 'ocr', 'manual'];
    clsName = 'UiaAgentAdapter';
  } else if (drvRaw === 'custom') {
    optimal = 'custom';
    driverMod = 'custom';
    strategies = ['custom', 'manual'];
    clsName = '';
  } else {
    cdpPort = opts.port === 'auto' || !opts.port ? nextFreeCdpPort() : Number(opts.port) || 0;
  }

  let recipeRel = '';
  if (!headless && opts.recipe !== false) {
    const safeName = name.replace(/[\\/:*?"<>|]/g, '_');
    recipeRel = `gui-recipes/${safeName}.json`;
    const recipeFull = path.join(ROOT, recipeRel);
    if (!fs.existsSync(recipeFull)) {
      saveJson(recipeFull, {
        agent: name,
        process: proc,
        cdp_port: cdpPort,
        selectors: {
          input: [{ kind: 'uia', type: 'Edit' }, { kind: 'uia', type: 'Document' }],
          new_task: [{ kind: 'uia', type: 'Button', name_re: '新建任务|新对话|New Chat|New Task' }],
          send_button: [{ kind: 'uia', type: 'Button', name_re: '发送|Send|Submit' }],
        },
      });
    }
  }

  const cfg = {
    schema: 'agent-adapter/v1',
    id,
    name,
    vendor: String(opts.vendor || ''),
    kind,
    optimal,
    driver: driverMod,
    strategies,
    headless,
    launch: String(opts.launch || (exe ? (exe.includes(' ') ? `"${exe}"` : exe) : '')),
    exe,
    gui_process: proc,
    cdp_port: cdpPort,
    host_app: String(opts['host-app'] || ''),
    models,
    recipe: recipeRel,
    selectors: {},
  };
  saveJson(path.join(dir, 'config.json'), cfg);

  if (drvRaw === 'custom') {
    fs.copyFileSync(path.join(TEMPLATE_DIR, 'adapter.py'), path.join(dir, 'adapter.py'));
  } else {
    fs.writeFileSync(path.join(dir, 'adapter.py'), buildAdapterPy(clsName, name, optimal), 'utf8');
  }
  for (const op of OPS) {
    fs.writeFileSync(path.join(dir, op + '.py'), buildOpStubPy(op, name, optimal), 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'monitor.py'), buildMonitorStubPy(name, optimal), 'utf8');

  console.log(JSON.stringify({
    ok: true,
    action: 'created',
    id,
    dir,
    driver: driverMod,
    optimal,
    cdp_port: cdpPort,
    next_step: `node agent-ops/register_adapter.js register ${id}`,
  }, null, 2));
}

function cmdRegister(id, opts) {
  if (!id) {
    console.error('用法: register_adapter.js register <id> [--skip-catalog]');
    process.exit(2);
  }
  const rep = validateAdapter(id);
  if (!rep.ok) {
    console.error(JSON.stringify({ ok: false, id, action: 'validate-failed', errors: rep.errors }, null, 2));
    process.exit(1);
  }
  const cfg = loadJson(path.join(AGENTS_DIR, id, 'config.json'), {});
  const entry = makeRegistryEntry(id, cfg, rep.info);

  // 1. Update agent-ops/registry.json
  const reg = loadJson(REGISTRY_PATH, {
    schema: 'agent-adapter-registry/v1',
    interface_version: '1.0',
    updated_at: '',
    total: 0,
    adapters: {},
  });
  reg.schema = 'agent-adapter-registry/v1';
  reg.interface_version = '1.0';
  reg.adapters = reg.adapters || {};
  reg.adapters[id] = entry;
  reg.total = Object.keys(reg.adapters).length;
  reg.updated_at = new Date().toISOString();
  saveJson(REGISTRY_PATH, reg);

  // 2. Update agent-control-profiles.json
  const profDoc = loadJson(PROFILES_PATH, { version: '3.10', priority_order: ['cli', 'acp', 'cdp', 'uia', 'ocr', 'manual'], total: 0, profiles: {} });
  profDoc.profiles = profDoc.profiles || {};
  const existingProf = profDoc.profiles[id] || {};
  profDoc.profiles[id] = Object.assign({}, existingProf, {
    id,
    name: entry.name,
    kind: entry.kind,
    headless: entry.headless,
    optimal: entry.optimal,
    strategies: entry.strategies,
    launch: entry.launch,
    exe: entry.exe,
    gui_process: entry.gui_process,
    cdp_port: entry.cdp_port,
    recipe: entry.recipe || existingProf.recipe || '',
    ops_dir: entry.ops_dir,
    driver: entry.driver,
    adapter_entry: entry.adapter_entry,
    schema: entry.schema,
  });
  profDoc.total = Object.keys(profDoc.profiles).length;
  saveJson(PROFILES_PATH, profDoc);

  // 3. Update _scan/agents_catalog.js (so UI console immediately lists the agent)
  let catalogUpdated = false;
  if (!opts['skip-catalog'] && fs.existsSync(CATALOG_PATH)) {
    const { header, tail, catalog } = loadCatalogParts();
    const idx = catalog.agents.findIndex(a => a.id === id);
    const base = idx >= 0 ? catalog.agents[idx] : {};
    const catItem = Object.assign({}, base, {
      id,
      name: entry.name,
      vendor: entry.vendor || base.vendor || '',
      kind: entry.kind,
      headless: entry.headless,
      exe: entry.exe || base.exe || '',
      launch: entry.launch || base.launch || '',
      models: entry.models,
      version: base.version || null,
      verify: 'verified',
      cli_ok: entry.headless ? true : !!base.cli_ok,
      cli_ver: base.cli_ver || null,
      cli_note: base.cli_note || '',
      launch_note: base.launch_note || '',
      evidence: base.evidence || `统一适配器注册 (${entry.adapter_entry})`,
      control_optimal: entry.optimal,
      control_strategies: entry.strategies,
      cdp_port: entry.cdp_port,
      adapter_entry: entry.adapter_entry,
      adapter_schema: entry.schema,
    });
    if (idx >= 0) catalog.agents[idx] = catItem;
    else catalog.agents.push(catItem);
    saveCatalog(header, tail, catalog);
    catalogUpdated = true;
  }

  console.log(JSON.stringify({
    ok: true,
    action: 'registered',
    id,
    name: entry.name,
    driver: entry.driver,
    optimal: entry.optimal,
    adapter_entry: entry.adapter_entry,
    registry_total: reg.total,
    catalog_updated: catalogUpdated,
  }, null, 2));
}

function cmdUnregister(id, opts) {
  if (!id) {
    console.error('用法: register_adapter.js unregister <id> [--delete-dir]');
    process.exit(2);
  }
  const reg = loadJson(REGISTRY_PATH, { schema: 'agent-adapter-registry/v1', interface_version: '1.0', adapters: {} });
  if (reg.adapters && reg.adapters[id]) {
    delete reg.adapters[id];
    reg.total = Object.keys(reg.adapters).length;
    reg.updated_at = new Date().toISOString();
    saveJson(REGISTRY_PATH, reg);
  }
  const profDoc = loadJson(PROFILES_PATH, { profiles: {} });
  if (profDoc.profiles && profDoc.profiles[id]) {
    delete profDoc.profiles[id];
    profDoc.total = Object.keys(profDoc.profiles).length;
    saveJson(PROFILES_PATH, profDoc);
  }
  if (fs.existsSync(CATALOG_PATH)) {
    const { header, tail, catalog } = loadCatalogParts();
    const before = catalog.agents.length;
    catalog.agents = catalog.agents.filter(a => a.id !== id);
    if (catalog.agents.length !== before) saveCatalog(header, tail, catalog);
  }
  if (opts['delete-dir']) {
    const dir = path.join(AGENTS_DIR, id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({
    ok: true,
    action: 'unregistered',
    id,
    deleted_dir: !!opts['delete-dir'],
    registry_total: reg.total || 0,
  }, null, 2));
}

function cmdSync() {
  const ids = fs.readdirSync(AGENTS_DIR).filter(d => {
    const full = path.join(AGENTS_DIR, d);
    return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'config.json'));
  }).sort();

  const reg = {
    schema: 'agent-adapter-registry/v1',
    interface_version: '1.0',
    updated_at: new Date().toISOString(),
    total: 0,
    adapters: {},
  };
  const profDoc = loadJson(PROFILES_PATH, { profiles: {} });
  let failed = [];

  for (const id of ids) {
    const cfg = loadJson(path.join(AGENTS_DIR, id, 'config.json'), {});
    const entry = makeRegistryEntry(id, cfg, null);
    reg.adapters[id] = entry;
    if (profDoc.profiles && profDoc.profiles[id]) {
      profDoc.profiles[id].ops_dir = entry.ops_dir;
      profDoc.profiles[id].adapter_entry = entry.adapter_entry;
      profDoc.profiles[id].schema = entry.schema;
    }
    if (!fs.existsSync(path.join(AGENTS_DIR, id, 'adapter.py'))) {
      failed.push(id + ':missing-adapter.py');
    }
  }
  reg.total = Object.keys(reg.adapters).length;
  saveJson(REGISTRY_PATH, reg);
  if (profDoc.profiles) {
    profDoc.total = Object.keys(profDoc.profiles).length;
    saveJson(PROFILES_PATH, profDoc);
  }
  console.log(JSON.stringify({ ok: failed.length === 0, total: reg.total, missing_adapter: failed }, null, 2));
  if (failed.length) process.exit(1);
}

function cmdValidate(target) {
  const ids = target === '--all' || !target
    ? fs.readdirSync(AGENTS_DIR).filter(d => fs.existsSync(path.join(AGENTS_DIR, d, 'config.json'))).sort()
    : [target];
  let okCount = 0;
  const fails = [];
  for (const id of ids) {
    const rep = validateAdapter(id);
    if (rep.ok) okCount++;
    else fails.push({ id, errors: rep.errors });
  }
  console.log(JSON.stringify({ ok: fails.length === 0, passed: okCount, total: ids.length, failed: fails }, null, 2));
  process.exit(fails.length === 0 ? 0 : 1);
}

function cmdList() {
  const reg = loadJson(REGISTRY_PATH, { adapters: {} });
  const list = Object.values(reg.adapters || {});
  console.log(`已注册适配器: ${list.length} 个（schema=${reg.schema || 'agent-adapter-registry/v1'}）`);
  for (const a of list) {
    console.log(`  - ${a.id.padEnd(26)} driver=${String(a.driver).padEnd(8)} optimal=${String(a.optimal).padEnd(6)} port=${String(a.cdp_port || 0).padEnd(4)} name=${a.name}`);
  }
}

const { cmd, target, opts } = parseArgs(process.argv.slice(2));
if (cmd === 'new') cmdNew(opts);
else if (cmd === 'register') cmdRegister(target || opts.id, opts);
else if (cmd === 'unregister') cmdUnregister(target || opts.id, opts);
else if (cmd === 'sync') cmdSync();
else if (cmd === 'validate') cmdValidate(target || (opts.all ? '--all' : ''));
else if (cmd === 'list') cmdList();
else {
  console.error(`未知命令: ${cmd}`);
  process.exit(2);
}
