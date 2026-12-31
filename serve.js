/**
 * serve.js —— 跨智能体接力台 · 本地微型服务
 *
 * 为什么需要它：
 *   浏览器页面（file:// 或 http 页面）**没有权限把文件写到任意目录**。
 *   要"点一下就自动存进任务项目目录"，就得有一个本地进程替它落盘。
 *
 * 它做三件事：
 *   1. 静态托管本目录（这样界面可以用 http://127.0.0.1:8777 打开，也算安全上下文，
 *      万一浏览器支持 File System Access API 就能直写）；
 *   2. POST /__save   —— 把界面生成的配置/指令/手册写进指定项目目录（文件名白名单）；
 *   3. POST /__driver —— 顺手跑一次 `orchestrator.js --driver`，
 *      让 board.md / next-step.md / checkpoint.json / monitor-rules.json 也落到同一个项目目录里。
 *
 * 安全边界：
 *   - 只绑 127.0.0.1，外网/局域网访问不到；
 *   - 只写白名单里的文件名，且不允许路径穿越（拒绝 ..）；
 *   - 只执行一条写死的命令（--driver，预生成看板与监控规则），不接受任意命令；
 *   - 请求体上限 8 MB。
 *
 * 零依赖，只用 Node 内置模块。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const HOST = '127.0.0.1';
const PORT = Number(process.env.RELAY_PORT) || 8777;
const ROOT = __dirname;
const BOOT_AT = new Date().toISOString();   // 服务每次启动的标识：页面据此判断“工具重启过”，清掉配置已生成状态
const MAX_BODY = 8 * 1024 * 1024;
/* 由 launch.ps1 以隐藏窗口方式拉起时，浏览器由它来开，这里不要抢着开第二遍 */
const NO_OPEN = process.env.RELAY_NO_OPEN === '1' || process.argv.includes('--no-open');
/* 关页即退：页面在 pagehide/beforeunload 时用 sendBeacon 发 /__bye，
   这里给一个短暂宽限期（刷新页面会立刻重新请求，宽限期内到达就撤销退出）。 */
const BYE_GRACE_MS = Number(process.env.RELAY_BYE_GRACE_MS) || 25 * 1000;   // 可用环境变量缩短，便于自测
/* 兜底：页面崩了、浏览器被强杀时收不到 /__bye，靠"一个请求都没有"判定。
   页面每 20 秒探活一次；后台标签页浏览器会限流到约 1 次/分钟，所以留 10 分钟很宽松。 */
const IDLE_MS = Number(process.env.RELAY_IDLE_MS) || 10 * 60 * 1000;
let idleTimer = null;
let byeAt = 0;
let byeTimer = null;
function clearBye() {
  byeAt = 0;
  if (byeTimer) { clearTimeout(byeTimer); byeTimer = null; }
}
function touchIdle() {
  clearBye();                        // 有任何一个请求进来，说明人还在，撤销待退出
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    console.log(`\n  ${Math.round(IDLE_MS / 60000)} 分钟没有任何请求，页面应该早关了，服务自动退出（双击快捷方式可重新起来）。\n`);
    process.exit(0);
  }, IDLE_MS);
  idleTimer.unref?.();
}
function scheduleBye() {
  if (byeAt) return;
  byeAt = Date.now();
  byeTimer = setTimeout(() => {
    console.log('\n  页面已关闭，服务跟着退出（双击快捷方式可重新起来）。\n');
    process.exit(0);
  }, BYE_GRACE_MS);
  byeTimer.unref?.();
}

/* 允许写进项目目录的文件名（防止被当成任意文件写入器） */
const ALLOW = new Set([
  'relay-config.json', 'relay-config.planned.json',
  'board.md', 'plan.json', 'skills-index.md',
  'WorkBuddy执行协议.md', '使用说明.md',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.bat': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
};

function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return true;
  return h === HOST || h === `${HOST}:${PORT}` || h === 'localhost' || h === `localhost:${PORT}` || h === '[::1]' || h === `[::1]:${PORT}`;
}
function cors(res, req) {
  const origin = req && req.headers ? String(req.headers.origin || '') : '';
  const allowedOrigin = !origin || origin === `http://${HOST}:${PORT}` || origin === `http://localhost:${PORT}` || origin === 'null';
  if (allowedOrigin && origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}
function json(res, code, obj, req) {
  cors(res, req);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function cleanChildEnv() {
  const deny = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']);
  const out = {};
  for (const k of Object.keys(process.env)) {
    if (!deny.has(String(k).toUpperCase())) out[k] = process.env[k];
  }
  return out;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const buf = [];
    req.on('data', c => {
      n += c.length;
      if (n > MAX_BODY) { reject(new Error('请求体过大（>8MB）')); req.destroy(); return; }
      buf.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(buf).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/* 目录校验：绝对路径、不含 .. 、不存在就建 */
function safeDir(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('没给项目目录');
  const d = p.trim().replace(/[\\/]+$/, '');
  if (d.includes('..')) throw new Error('目录里不能有 ..');
  if (!/^[A-Za-z]:[\\/]/.test(d) && !/^\\\\/.test(d)) throw new Error('必须是绝对路径，例如 D:\\任务\\xxx');
  fs.mkdirSync(d, { recursive: true });
  if (!fs.statSync(d).isDirectory()) throw new Error('目标不是目录');
  return d;
}

function runOrch(args) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(ROOT, 'orchestrator.js')].concat(args),
      { cwd: ROOT, windowsHide: true, env: cleanChildEnv() });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { err += d.toString('utf8'); });
    p.on('close', code => resolve({ ok: code === 0, code, out, err }));
    p.on('error', e => resolve({ ok: false, code: -1, out: '', err: e.message }));
  });
}

function runDriver(dir) {
  const cfg = path.join(dir, 'relay-config.json');
  if (!fs.existsSync(cfg)) return Promise.resolve({ ok: false, code: -1, out: '', err: 'relay-config.json 不在项目目录里' });
  return runOrch(['--config', cfg, '--driver']);
}

function readTailText(fp, maxChars) {
  try {
    if (!fs.existsSync(fp)) return '';
    const s = fs.readFileSync(fp, 'utf8');
    return s.length > (maxChars || 4000) ? s.slice(-(maxChars || 4000)) : s;
  } catch (e) { return ''; }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return false; }
}

function killPidTree(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try {
    const r = spawnSync('taskkill', ['/pid', String(n), '/T', '/F'], { windowsHide: true, timeout: 8000 });
    return r.status === 0;
  } catch (e) { return false; }
}

/* 核实一个 PID 到底是不是本工具的 orchestrator 进程。
   PID 会被系统回收复用，watch-daemon.json 里的旧 PID 可能已经指向别的程序，
   不核实就 taskkill 等于随机杀进程。
   镜像名用 tasklist 拿；命令行用 PowerShell 的 Get-CimInstance（wmic 在新版 Windows 已移除，留作兜底）。
   拿不到命令行 = 无法证明它是 orchestrator → 一律拒绝。 */
function describeProcess(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return null;
  let image = '';
  try {
    const r = spawnSync('tasklist', ['/FI', 'PID eq ' + n, '/FO', 'CSV', '/NH'], {
      windowsHide: true, encoding: 'buffer', timeout: 3000,
    });
    if (r && r.status === 0 && r.stdout) {
      const txt = decodeConsoleBuffer(r.stdout);
      const m = txt.match(/^"([^"]+)","(\d+)"/m);
      if (m && Number(m[2]) === n) image = m[1];
    }
  } catch (e) { }
  let cmdline = '';
  try {
    const r = spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${n}" | Select-Object -First 1).CommandLine`,
    ], { windowsHide: true, encoding: 'utf8', timeout: 6000 });
    if (r && r.status === 0 && r.stdout) cmdline = String(r.stdout).trim();
  } catch (e) { }
  if (!cmdline) {
    try {
      const r = spawnSync('wmic', ['process', 'where', 'ProcessId=' + n, 'get', 'CommandLine', '/value'], {
        windowsHide: true, encoding: 'utf8', timeout: 4000,
      });
      if (r && r.status === 0 && r.stdout) {
        const m = String(r.stdout).match(/CommandLine=(.*)/);
        if (m) cmdline = m[1].trim();
      }
    } catch (e) { }
  }
  if (!image && !cmdline) return null;
  return { pid: n, image, cmdline };
}

/* 路径比对用的「ASCII 骨架」：PowerShell 取回来的命令行里中文是乱码（实测），
   直接 includes(中文路径) 永远匹配不上；只留字母数字下划线点横线再比，中文乱码自然被滤掉。 */
function pathSkeleton(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '');
}

function isOrchestratorProcess(pid) {
  const info = describeProcess(pid);
  /* 拿不到命令行 = 无法证明它是 orchestrator → 拒绝 */
  if (!info || !info.cmdline) return { ok: false, reason: 'probe_failed', info };
  const img = String(info.image || '').toLowerCase();
  const cmd = String(info.cmdline).toLowerCase();
  const isNode = img ? img.includes('node') : cmd.includes('node');
  if (!isNode) return { ok: false, reason: 'not_orchestrator', info };
  if (!cmd.includes('orchestrator') && !cmd.includes('smoke-test')) return { ok: false, reason: 'not_orchestrator', info };
  return { ok: true, info };
}

/* 扫描本目录相关的所有 node 进程（orchestrator / --watch / --continue / smoke-test），
   防止有孤儿进程没登记在 pids.json 里而漏停。 */
function listNodeRelayProcesses(dir) {
  const out = [];
  const dirSkel = pathSkeleton(dir);
  try {
    const ps = [
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
      'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" |',
      'Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
    ].join(' ');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      windowsHide: true, encoding: 'utf8', timeout: 8000,
    });
    if (r && r.status === 0 && r.stdout) {
      const txt = String(r.stdout).trim();
      if (!txt) return out;
      let arr = JSON.parse(txt);
      if (!Array.isArray(arr)) arr = [arr];
      arr.forEach(it => {
        const pid = Number(it && it.ProcessId) || 0;
        const cmd = String((it && it.CommandLine) || '').toLowerCase();
        if (!pid || pid === process.pid) return;
        if (!cmd.includes('orchestrator') && !cmd.includes('smoke-test')) return;
        if (!pathSkeleton(cmd).includes(dirSkel)) return;
        out.push({ pid, cmdline: String((it && it.CommandLine) || '') });
      });
    }
  } catch (e) { }
  return out;
}

/* 停掉监控进程后，把 pids.json 里 role 为 watch / background 的登记一并清掉，
   否则看板上会一直挂着已经没了的「监控进程 / 主执行器进程」。 */
function prunePidsFile(dir) {
  const pf = path.join(dir, 'pids.json');
  try {
    if (!fs.existsSync(pf)) return 0;
    const arr = JSON.parse(fs.readFileSync(pf, 'utf8'));
    if (!Array.isArray(arr)) return 0;
    const kept = arr.filter(x => x && String(x.role || '') !== 'watch' && String(x.role || '') !== 'background');
    const dropped = arr.length - kept.length;
    if (dropped > 0) fs.writeFileSync(pf, JSON.stringify(kept, null, 2), 'utf8');
    return dropped;
  } catch (e) { return 0; }
}

function readMonitorState(dir) {
  const f = path.join(dir, 'watch-daemon.json');
  try {
    if (!fs.existsSync(f)) return { running: false, pid: 0 };
    const d = JSON.parse(fs.readFileSync(f, 'utf8')) || {};
    const pid = Number(d.pid) || 0;
    const alive = pid > 0 && isPidAlive(pid);
    return { running: alive, pid: alive ? pid : 0, meta: d };
  } catch (e) { return { running: false, pid: 0 }; }
}

/* Windows 控制台 tasklist 输出是 GBK；按 UTF-8 解会把中文进程名（如 商汤小浣熊.exe）解成乱码，
   导致停止所有进程匹配不到它。Node 22 自带 TextDecoder('gbk')，拿不到时退回 UTF-8。 */
function decodeConsoleBuffer(buf) {
  try { return new TextDecoder('gbk').decode(buf); } catch (e) { return Buffer.from(buf).toString('utf8'); }
}

function listRunningImages() {
  const map = new Map();
  try {
    const r = require('child_process').spawnSync('tasklist', ['/FO', 'CSV', '/NH'], {
      windowsHide: true, encoding: 'buffer', timeout: 4000,
    });
    if (r.status === 0 && r.stdout) {
      decodeConsoleBuffer(r.stdout).split(/\r?\n/).forEach(line => {
        const m = line.match(/^"([^"]+)","(\d+)"/);
        if (!m) return;
        const img = m[1].toLowerCase();
        const pid = Number(m[2]) || 0;
        if (!map.has(img)) map.set(img, []);
        if (pid) map.get(img).push(pid);
      });
    }
  } catch (e) { }
  return map;
}

/* 进程启动时间（UTC 毫秒）。拿不到就返回 0 —— 只用于「防 PID 被系统回收复用」的二次核对。 */
function processStartMs(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return 0;
  try {
    const r = spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${n}" | Select-Object -First 1; if ($p) { $p.CreationDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }`,
    ], { windowsHide: true, encoding: 'utf8', timeout: 6000 });
    if (r && r.status === 0 && r.stdout) {
      const t = Date.parse(String(r.stdout).trim());
      if (Number.isFinite(t) && t > 0) return t;
    }
  } catch (e) { }
  return 0;
}

function readJsonSafe(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return null; }
}

/* ==================== 停止所有进程（只管本项目目录） ====================
   规矩：先证明「这个 PID 确实是本项目的东西」，证明不了就写进 skipped，绝不 taskkill。
   · orchestrator 系（主执行器 / --watch 守望 / --continue 续跑）：镜像得是 node、命令行里得有
     orchestrator、而且命令行里的配置路径必须落在本目录下（否则那是别的项目的进程）。
   · pids.json 登记的软件子进程：镜像名必须与登记一致；能拿到启动时间时，还要求它不晚于登记时间
     （PID 被系统回收复用后，新进程一定晚于登记时间）。
   · 软件窗口：配置里非 headless 的接力位按镜像名关；node/cmd/powershell/explorer 等
     系统进程、本机宿主位、WorkBuddy 自己那位一律不碰。
   · 本服务（serve.js）永远不动。 */
const STOP_ALL_DENY_IMAGES = new Set([
  'node.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe', 'explorer.exe', 'svchost.exe',
  // 宿主 IDE / 编辑器：绝不能因为旧配置残留而误杀
  'trae cn.exe', 'code.exe', 'cursor.exe', 'windsurf.exe', 'idea64.exe', 'pycharm64.exe', 'devenv.exe',
]);
const STOP_ALL_ORCH_KEYS = new Set(['orchestrator', 'watch', 'continue']);

/* 接力位实际该关的软件进程名：以适配器 config.json 为准（registry 兜底），不信任界面/旧配置里
   可能残留的 gui_process（例如换软件后还留着 MiniMax Code.exe / Trae CN.exe）。 */
function resolveSlotGuiImage(slot) {
  return adapterGuiImage(slot) || String((slot && slot.gui_process) || '').trim()
    || (slot && slot.exe ? path.basename(String(slot.exe)) : '');
}

/* 适配器方案自己的进程名（正主）：和 resolveSlotGuiImage 同源，但不带旧配置兜底。
   用来区分「接力位自己方案里的软件」和「旧配置残留」——deny 名单只该拦后者。 */
function adapterGuiImage(slot) {
  const id = String((slot && slot.agentId) || '').toLowerCase();
  let adapterGui = '';
  try {
    const reg = readJsonSafe(path.join(ROOT, 'agent-ops', 'registry.json')) || {};
    const ent = (reg.adapters && reg.adapters[id]) || {};
    const relDir = ent.ops_dir ? String(ent.ops_dir) : path.join('agent-ops', 'agents', id);
    const cfgPath = ent.config_path ? path.resolve(ROOT, String(ent.config_path)) : path.resolve(ROOT, relDir, 'config.json');
    const acfg = readJsonSafe(cfgPath) || {};
    adapterGui = String(acfg.gui_process || '').trim() || String(ent.gui_process || '').trim();
  } catch (e) { }
  return adapterGui;
}

function collectStopAllTargets(dir, includeSoftware) {
  const targets = [];
  const skipped = [];
  const seen = new Set();
  const runningImages = listRunningImages();
  const dirSkel = pathSkeleton(dir);

  const addPid = (key, role, pid, meta) => {
    const n = Number(pid) || 0;
    if (!n) return;
    if (n === process.pid) { skipped.push({ key, pid: n, reason: 'is_service' }); return; }
    if (seen.has(n)) return;
    seen.add(n);
    if (!isPidAlive(n)) { skipped.push({ key, pid: n, reason: 'not_alive' }); return; }

    const k = String(key || '').toLowerCase();
    const r = String(role || '').toLowerCase();
    const isOrch = STOP_ALL_ORCH_KEYS.has(k) || r === 'watch' || r === 'background';
    if (isOrch) {
      const chk = isOrchestratorProcess(n);
      if (!chk.ok) {
        skipped.push({
          key, pid: n,
          reason: chk.reason === 'probe_failed' ? 'verify_failed' : 'pid_not_orchestrator',
          detail: chk.info ? `${chk.info.image || ''} ${chk.info.cmdline || ''}`.trim().slice(0, 200) : '',
        });
        return;
      }
      const cmd = String(chk.info.cmdline || '').toLowerCase();
      if (!cmd.includes('relay-config') || !pathSkeleton(cmd).includes(dirSkel)) {
        skipped.push({ key, pid: n, reason: 'other_project', detail: String(chk.info.cmdline || '').slice(0, 200) });
        return;
      }
      targets.push({ kind: 'pid', key, role, pid: n, how: 'orchestrator', verified: 'cmdline+dir' });
      return;
    }

    const info = describeProcess(n);
    if (!info || !info.image) { skipped.push({ key, pid: n, reason: 'probe_failed' }); return; }
    const img = String(info.image).toLowerCase();
    const want = [meta && meta.processName, meta && meta.exe ? path.basename(String(meta.exe)) : '']
      .map(s => String(s || '').toLowerCase()).filter(Boolean);
    if (!want.length) { skipped.push({ key, pid: n, reason: 'no_identity', detail: img }); return; }
    if (!want.includes(img)) { skipped.push({ key, pid: n, reason: 'image_mismatch', detail: `${img} ≠ ${want.join(' / ')}` }); return; }
    const atMs = meta && meta.at ? Date.parse(String(meta.at)) : 0;
    const started = processStartMs(n);
    if (atMs && started && started > atMs + 10000) {
      skipped.push({
        key, pid: n, reason: 'pid_reused',
        detail: `${new Date(started).toISOString()} 晚于登记 ${String(meta.at)}`,
      });
      return;
    }
    targets.push({ kind: 'pid', key, role, pid: n, how: 'pid', verified: started ? 'image+start_time' : 'image' });
  };

  /* 1) 后台守望监控进程 + 拉起它的那个执行器 */
  const wd = readJsonSafe(path.join(dir, 'watch-daemon.json')) || {};
  if (wd.pid) addPid('watch', 'watch', wd.pid, { processName: 'node.exe' });
  if (wd.owner_pid) addPid('orchestrator', 'background', wd.owner_pid, { processName: 'node.exe' });

  /* 2) pids.json 里登记的全部进程 */
  const arr = readJsonSafe(path.join(dir, 'pids.json'));
  if (Array.isArray(arr)) {
    arr.forEach(it => {
      if (!it || !it.pid) return;
      addPid(String(it.key || ''), String(it.role || ''), it.pid, it);
    });
  }

  /* 2b) 兜底扫描：本目录所有 orchestrator / smoke-test 的 node 进程（含没登记的孤儿） */
  listNodeRelayProcesses(dir).forEach(it => {
    if (seen.has(it.pid)) return;
    targets.push({
      kind: 'pid', key: 'orchestrator', role: 'background', pid: it.pid,
      how: 'scan', verified: 'cmdline+dir',
    });
    seen.add(it.pid);
  });

  /* 3) 软件窗口：只按镜像名关「本项目配置里、当前确实开着」的那些 */
  if (includeSoftware) {
    const cfg = readJsonSafe(path.join(dir, 'relay-config.json'))
      || readJsonSafe(path.join(dir, 'relay-config.planned.json')) || {};
    const addSlots = (list, prefix) => (list || []).forEach((s, idx) => {
      if (!s || !s.agentId) return;
      if (s.host) return;                                            // 本机宿主位不动
      if (String(s.agentId).toLowerCase() === 'workbuddy-self') return;
      if (s.headless) return;                                        // CLI 位靠上面的 PID 核实，不按镜像乱杀
      let img = resolveSlotGuiImage(s);
      if (!img || /^\d+$/.test(img)) return;                         // 填的是 PID 的走 PID 核实那条路
      if (!/\.exe$/i.test(img)) img += '.exe';
      const low = img.toLowerCase();
      // deny 名单只拦「旧配置残留」（比如换软件后还留着 Trae CN.exe）；接力位自己方案里的
      // 正主（如接力链3 的 TRAE CN）本来就是要停的软件，不能拦（2026-12-23 修：用户实测
      // 点「停止所有进程」后 TRAE CN 不关，就是因为 Trae CN.exe 在 deny 名单里被无条件跳过）
      const own = String(adapterGuiImage(s) || '').toLowerCase();
      if ((STOP_ALL_DENY_IMAGES.has(low) && low !== own) || /\.(bat|cmd|ps1)$/i.test(low)) return;
      const pids = runningImages.get(low) || [];
      if (!pids.length) return;                                      // 没开着就不动
      targets.push({
        kind: 'image', image: img,
        slotKey: prefix + String(idx + 1).padStart(2, '0'),
        agentName: s.agentName || s.agentId,
        pids: pids.slice(),
      });
    });
    addSlots((cfg.lanes && cfg.lanes.relay) || [], 'r');
  }

  return { targets, skipped };
}

function collectProcesses(dir, mon, checkpoint) {
  const list = [];
  const seenKeys = new Set();
  const runningImages = listRunningImages();

  list.push({
    id: 'serve',
    name: '本地控制服务 (serve.js)',
    role: '控制服务',
    pid: process.pid,
    status: 'running',
    detail: `监听 http://${HOST}:${PORT}`,
  });

  const hb = mon && mon.meta && mon.meta.heartbeat_at ? String(mon.meta.heartbeat_at).slice(11, 19) : '';
  list.push({
    id: 'watch',
    name: '后台守望监控进程 (orchestrator --watch)',
    role: '监控进程',
    pid: mon.pid || 0,
    status: mon.running ? 'running' : 'stopped',
    detail: mon.running
      ? (`心跳 ${hb || '正常'} · 盯守回执/额度/卡死/接力`)
      : '未启动（点击底部「▶ 开始监控」启动）',
  });
  seenKeys.add('watch');

  // 1) 从 relay\pids.json 读取执行器与已登记子进程
  const pidMap = new Map();
  try {
    const pf = path.join(dir, 'pids.json');
    if (fs.existsSync(pf)) {
      const arr = JSON.parse(fs.readFileSync(pf, 'utf8'));
      if (Array.isArray(arr)) {
        arr.forEach(item => {
          if (!item || !item.key || item.key === 'watch') return;
          pidMap.set(String(item.key), item);
        });
      }
    }
  } catch (e) { }

  pidMap.forEach((item, key) => {
    const pid = Number(item.pid) || 0;
    const alive = pid > 0 && isPidAlive(pid);
    const roleMap = { background: '后台进程', relay: '接力进程', watch: '监控进程' };
    const nameLabel = key === 'orchestrator'
      ? '主执行器进程 (orchestrator.js)'
      : (key === 'continue' ? '自动续跑进程 (--continue)' : `${key} (${item.processName || '子进程'})`);
    list.push({
      id: key,
      name: nameLabel,
      role: roleMap[item.role] || '监控进程',
      pid: alive ? pid : 0,          // 已退出的进程不能还挂着旧 PID（会被系统回收复用）
      status: alive ? 'running' : 'stopped',
      detail: `${item.processName || ''}${alive ? ' · 运行中' : ' · 已退出'}`,
    });
    seenKeys.add(key);
  });

  // 2) 从 relay-config.json 读取配置的接力软件进程（含对应桌面软件与适配器通道）
  try {
    const cfgPath = path.join(dir, 'relay-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
      const cpTasks = new Map(((checkpoint && checkpoint.tasks) || []).map(t => [t.key, t]));
      const addSlots = (lane, arr, prefix) => {
        (arr || []).forEach((s, idx) => {
          if (!s || !s.agentId) return;
          const key = prefix + String(idx + 1).padStart(2, '0');
          if (seenKeys.has(key)) return;
          const cpT = cpTasks.get(key);
          let img = String(s.gui_process || '').trim();
          if (!img && s.exe) img = path.basename(String(s.exe));
          if (img && !/\.exe$/i.test(img) && !/^\d+$/.test(img)) img += '.exe';
          let pid = 0;
          let alive = false;
          if (/^\d+$/.test(img)) {
            pid = Number(img);
            alive = isPidAlive(pid);
          } else if (img) {
            const pids = runningImages.get(img.toLowerCase()) || [];
            if (pids.length) { pid = pids[0]; alive = true; }
          }
          const ch = s.headless ? 'CLI 进程' : (Number(s.gui_cdp_port) > 0 ? `CDP:${s.gui_cdp_port}` : (s.host ? '本机宿主' : 'GUI 适配器'));
          const cpStatus = cpT ? cpT.status : 'pending';
          list.push({
            id: key,
            name: `${key} · ${s.agentName || s.agentId}`,
            role: '接力软件',
            pid,
            status: alive ? 'running' : (['running', 'watching', 'host_pending', 'manual_open'].includes(cpStatus) ? 'waiting' : 'stopped'),
            detail: `${ch}${img ? ' · ' + img : ''} · 任务态:${cpStatus}`,
          });
        });
      };
      addSlots('relay', (cfg.lanes && cfg.lanes.relay) || [], 'r');
    }
  } catch (e) { }

  return list;
}

const server = http.createServer(async (req, res) => {
  if (!isLoopbackHost(req.headers.host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden host');
  }
  const origin = String(req.headers.origin || '');
  if (origin && origin !== `http://${HOST}:${PORT}` && origin !== `http://localhost:${PORT}` && origin !== 'null') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden origin');
  }
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT);
  let pn = '/';
  try { pn = decodeURIComponent(url.pathname); }
  catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('bad path'); }
  touchIdle();

  if (req.method === 'OPTIONS') { cors(res, req); res.writeHead(204); return res.end(); }

  /* --- 界面上的「停止服务」按钮：没有窗口，就得留一个体面的关法 --- */
  if (pn === '/__quit') {
    json(res, 200, { ok: true, bye: true });
    console.log('\n  界面点了「停止服务」，正在退出…\n');
    setTimeout(() => process.exit(0), 200);
    return;
  }

  /* --- 页面关掉了：给 25 秒宽限，期间没有新请求就退出（刷新页面会立刻撤销） --- */
  if (pn === '/__bye') {
    json(res, 200, { ok: true, bye: true, grace_ms: BYE_GRACE_MS });
    scheduleBye();
    return;
  }

  /* --- 探活：界面用它在 1 秒内判断"能不能自动保存" --- */
  if (pn === '/__ping') {
    return json(res, 200, { ok: true, app: 'agent-relay-console', version: 5, has_run: true, has_stop_all: true, root: ROOT, boot_at: BOOT_AT });
  }

  /* --- 落盘：把界面生成的材料写进项目目录 --- */
  if (pn === '/__save' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const files = Array.isArray(body.files) ? body.files : [];
      if (!files.length) throw new Error('没有要写的文件');
      const written = [];
      for (const f of files) {
        const name = String(f && f.name || '');
        if (!ALLOW.has(name)) throw new Error('不允许写这个文件名：' + name);
        if (name.includes('/') || name.includes('\\')) throw new Error('文件名不能带路径');
        const full = path.join(dir, name);
        fs.writeFileSync(full, String(f.content == null ? '' : f.content), 'utf8');
        written.push({ name, bytes: Buffer.byteLength(String(f.content || ''), 'utf8'), path: full });
      }
      return json(res, 200, { ok: true, dir, written });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 顺手预生成看板与监控规则：board.md / next-step.md / checkpoint.json / monitor-rules.json --- */
  if (pn === '/__driver' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const r = await runDriver(dir);
      return json(res, r.ok ? 200 : 500, Object.assign({ dir }, r));
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 指令同源：取某一位**实际注入**的任务书原文（orchestrator --print-prompt），
         让接力台「发给X的指令」预览 = 执行器真会注入的文本，不再有两套生成 --- */
  if (pn === '/__prompt' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const key = String(body.key || '').trim();
      if (!/^r\d{1,2}$/.test(key)) throw new Error('key 要形如 r02');
      let cfgPath = '';
      if (body.cfg && typeof body.cfg === 'object') {
        // 界面还没落盘的草稿配置：写临时文件让执行器照它生成（/tmp，不进项目目录）
        const tmp = path.join(os.tmpdir(), 'relay-prompt-' + Date.now().toString(36) + '-' + key + '.json');
        fs.writeFileSync(tmp, JSON.stringify(body.cfg, null, 2), 'utf8');
        cfgPath = tmp;
        setTimeout(() => { try { fs.unlinkSync(tmp); } catch (e) { } }, 60000);
      } else {
        const dir = safeDir(body.dir);
        cfgPath = path.join(dir, 'relay-config.json');
        if (!fs.existsSync(cfgPath)) throw new Error('relay-config.json 不在目录里，请先刷新生成文件');
      }
      const r = await runOrch(['--config', cfgPath, '--print-prompt', key]);
      if (!r.ok) return json(res, 500, { ok: false, error: (r.err || r.out || '生成失败').split('\n').filter(Boolean).slice(-4).join(' / ') });
      return json(res, 200, { ok: true, key, text: r.out });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 一键开始监控：后台拉起 orchestrator.js --watch 监控所有软件 --- */
  if (pn === '/__start_monitor' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const cfg = path.join(dir, 'relay-config.json');
      if (!fs.existsSync(cfg)) throw new Error('relay-config.json 不在目录里，请先刷新生成文件');
      const cur = readMonitorState(dir);
      if (cur.running) {
        return json(res, 200, { ok: true, alreadyRunning: true, pid: cur.pid, dir });
      }
      const logFile = path.join(dir, 'watch-live.log');
      const outFd = fs.openSync(logFile, 'a');
      let child = null;
      try {
        child = spawn(process.execPath, [path.join(ROOT, 'orchestrator.js'), '--config', cfg, '--watch', '--yes', '--non-interactive'], {
          cwd: ROOT,
          detached: true,
          stdio: ['ignore', outFd, outFd],
          windowsHide: true,
          env: cleanChildEnv(),      // 与 runOrch() 一致：别把 NODE_OPTIONS / ELECTRON_RUN_AS_NODE 传给监控进程
        });
        child.unref();
      } finally {
        try { fs.closeSync(outFd); } catch (e) { }
      }
      const pid = (child && child.pid) || 0;
      for (let i = 0; i < 12; i++) {
        await new Promise(r => setTimeout(r, 150));
        const st = readMonitorState(dir);
        if (st.running) {
          return json(res, 200, { ok: true, pid: st.pid, logFile, dir });
        }
      }
      if (pid && isPidAlive(pid)) {
        return json(res, 200, { ok: true, pid, logFile, dir });
      }
      return json(res, 500, { ok: false, error: '监控进程未能保持运行，请查看 watch-live.log', logTail: readTailText(logFile, 1200) });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 停止监控进程 --- */
  if (pn === '/__stop_monitor' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const cur = readMonitorState(dir);
      const wf = path.join(dir, 'watch-daemon.json');
      if (!cur.running || !cur.pid) {
        /* 本来就没在跑：别再回 ok:true，界面会误报「已停止」 */
        try { if (fs.existsSync(wf)) fs.unlinkSync(wf); } catch (e) { }
        return json(res, 200, { ok: false, error: 'not_running', stoppedPid: 0, dir });
      }
      const chk = isOrchestratorProcess(cur.pid);
      if (!chk.ok) {
        /* 查不到命令行 / 这个 PID 现在不是 orchestrator：宁可不动，也不能误杀别的程序 */
        return json(res, 200, {
          ok: false,
          error: chk.reason === 'probe_failed' ? 'verify_failed' : 'pid_not_orchestrator',
          pid: cur.pid,
          detail: chk.info ? `${chk.info.image || ''} ${chk.info.cmdline || ''}`.trim() : '',
          dir,
        });
      }
      const killed = killPidTree(cur.pid);
      try { if (fs.existsSync(wf)) fs.unlinkSync(wf); } catch (e) { }
      const pruned = prunePidsFile(dir);
      return json(res, 200, { ok: true, stoppedPid: cur.pid, killed, prunedPids: pruned, dir });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 停止所有进程：只停本项目目录里能证明是本项目的东西（含软件窗口） ---
     dry_run:true 只列清单不杀，界面用它来弹确认框。 */
  if (pn === '/__stop_all' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const includeSoftware = body.include_software !== false;
      const dryRun = !!body.dry_run;
      const plan = collectStopAllTargets(dir, includeSoftware);
      const stopped = [];
      const images = [];

      if (!dryRun) {
        for (const t of plan.targets) {
          if (t.kind !== 'pid') continue;
          const killed = killPidTree(t.pid);
          stopped.push({
            key: t.key, role: t.role, pid: t.pid, how: t.how, verified: t.verified,
            killed, alive: isPidAlive(t.pid),
          });
        }
        for (const t of plan.targets) {
          if (t.kind !== 'image') continue;
          const low = String(t.image || '').toLowerCase();
          /* 按 PID 逐个杀整棵进程树：不受中文镜像名编码影响，也不依赖 taskkill /IM 的匹配 */
          let left = (listRunningImages().get(low) || []).slice();
          for (let round = 0; round < 3 && left.length; round++) {
            left.forEach(pid => { try { killPidTree(pid); } catch (e) { } });
            left = (listRunningImages().get(low) || []).slice();
          }
          images.push({ image: t.image, slotKey: t.slotKey, agentName: t.agentName, pids: t.pids, killed: left.length === 0, leftPids: left });
        }
        /* 守望文件必须清掉，否则看板和「停止监控」会一直以为它还活着 */
        try { const wf = path.join(dir, 'watch-daemon.json'); if (fs.existsSync(wf)) fs.unlinkSync(wf); } catch (e) { }
      }

      /* pids.json：杀掉的不留、已经没了的也顺手清掉（免得看板挂着会被系统复用的死 PID）；
         还活着但我们没动的（比如无法核实身份的）原样保留 */
      let pidsDropped = 0, pidsKept = 0;
      const pf = path.join(dir, 'pids.json');
      const arr = readJsonSafe(pf);
      if (Array.isArray(arr)) {
        const killedSet = new Set(stopped.map(s => s.pid));
        const kept = arr.filter(it => {
          const n = Number(it && it.pid) || 0;
          if (!n || n === process.pid || killedSet.has(n)) return false;
          return isPidAlive(n);
        });
        pidsDropped = arr.length - kept.length;
        pidsKept = kept.length;
        if (!dryRun) { try { fs.writeFileSync(pf, JSON.stringify(kept, null, 2), 'utf8'); } catch (e) { } }
      }

      if (!dryRun) {
        try {
          fs.appendFileSync(path.join(dir, 'relay-log.jsonl'), JSON.stringify({
            ts: new Date().toISOString(), ev: 'stop_all', by: 'console',
            stopped: stopped.map(s => ({ key: s.key, pid: s.pid, killed: s.killed })),
            images: images.map(i => ({ image: i.image, slotKey: i.slotKey, killed: i.killed })),
            skipped: plan.skipped.map(s => ({ key: s.key, pid: s.pid, reason: s.reason })),
          }) + '\n', 'utf8');
        } catch (e) { }
      }

      return json(res, 200, {
        ok: true, dir, dry_run: dryRun, include_software: includeSoftware,
        targets: plan.targets, stopped, images, skipped: plan.skipped,
        pidsDropped, pidsKept, servicePid: process.pid,
      });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 一键开跑：等价于双击 relay\一键开跑.bat（orchestrator.js --config <cfg> --yes） ---
     执行器自己会顺带拉起后台监控进程（--watch），所以不用再单独点「开始监控」。 */
  if (pn === '/__start_run' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const cfg = path.join(dir, 'relay-config.json');
      if (!fs.existsSync(cfg)) throw new Error('relay-config.json 不在目录里，请先点「生成配置」');

      /* 已经有主执行器在跑就别再开第二轮：必须能证明它就是本目录的那一个，宁可放行也不误拦 */
      let running = 0;
      try {
        const pf = path.join(dir, 'pids.json');
        if (fs.existsSync(pf)) {
          const arr = JSON.parse(fs.readFileSync(pf, 'utf8'));
          if (Array.isArray(arr)) {
            for (const it of arr) {
              if (!it || String(it.key) !== 'orchestrator') continue;
              const pid = Number(it.pid) || 0;
              if (!pid || pid === process.pid || !isPidAlive(pid)) continue;
              const chk = isOrchestratorProcess(pid);
              if (!chk.ok) continue;
              const cmd = String((chk.info && chk.info.cmdline) || '').toLowerCase();
              if (cmd.includes('relay-config.json') && pathSkeleton(cmd).includes(pathSkeleton(dir))) { running = pid; break; }
            }
          }
        }
      } catch (e) { }
      if (running) return json(res, 200, { ok: true, alreadyRunning: true, pid: running, dir });

      const logFile = path.join(dir, 'run-live.log');
      const outFd = fs.openSync(logFile, 'a');
      let child = null;
      try {
        child = spawn(process.execPath, [path.join(ROOT, 'orchestrator.js'), '--config', cfg, '--yes', '--non-interactive'], {
          cwd: ROOT,
          detached: true,
          stdio: ['ignore', outFd, outFd],
          windowsHide: true,
          env: cleanChildEnv(),      // 与 runOrch() 一致：别把 NODE_OPTIONS / ELECTRON_RUN_AS_NODE 传给执行器
        });
        child.unref();
      } finally {
        try { fs.closeSync(outFd); } catch (e) { }
      }
      const pid = (child && child.pid) || 0;
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 150));
        if (pid && isPidAlive(pid)) break;
      }
      if (pid && isPidAlive(pid)) return json(res, 200, { ok: true, pid, logFile, dir });
      /* 进程秒退不算接口坏了：链可能一上来就停在界面位（退出码 3），日志里写得清清楚楚 */
      return json(res, 200, {
        ok: false,
        error: '执行器没能保持运行（可能已秒退或链直接停在界面位），请看 run-live.log',
        pid, logFile, logTail: readTailText(logFile, 1500), dir,
      });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 实时状态看板：只读 checkpoint / hands-required / ALERT / next-step / relay-log --- */
  if (pn === '/__status' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      let checkpoint = null;
      try {
        const cpPath = path.join(dir, 'checkpoint.json');
        if (fs.existsSync(cpPath)) checkpoint = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
      } catch (e) { }
      const events = [];
      try {
        const logPath = path.join(dir, 'relay-log.jsonl');
        if (fs.existsSync(logPath)) {
          fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-25).forEach(line => {
            try { events.push(JSON.parse(line)); } catch (e) { }
          });
        }
      } catch (e) { }
      const outDir = (checkpoint && checkpoint.project_dir) ? path.join(checkpoint.project_dir, 'output') : path.join(path.dirname(dir), 'output');
      const mon = readMonitorState(dir);
      const processes = collectProcesses(dir, mon, checkpoint);
      return json(res, 200, {
        ok: true,
        dir,
        checkpoint,
        monitorRunning: mon.running,
        monitorPid: mon.pid,
        processes,
        monitorLog: readTailText(path.join(dir, 'watch-live.log'), 2000),
        nextStep: readTailText(path.join(dir, 'next-step.md'), 2500),
        handsRequired: readTailText(path.join(dir, 'hands-required.md'), 3500),
        alert: readTailText(path.join(dir, 'ALERT.md'), 3000),
        needsHuman: readTailText(path.join(dir, 'needs-human.md'), 3000),
        board: readTailText(path.join(dir, 'board.md'), 4000),
        events,
        hasUsageReport: fs.existsSync(path.join(dir, 'usage-report.md')),
        hasFinalReport: fs.existsSync(path.join(outDir, 'final-report.md')),
      });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 界面直接答复 ask/escalation（--answer） --- */
  if (pn === '/__answer' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const key = String(body.key || '').trim();
      const text = String(body.text || '').trim();
      if (!/^[rg]\d{2}$/.test(key)) throw new Error('位置号格式不对（例：r01）');
      if (!text) throw new Error('答复内容不能为空');
      const cfg = path.join(dir, 'relay-config.json');
      if (!fs.existsSync(cfg)) throw new Error('relay-config.json 不在目录里，先点「📝 生成配置」');
      const r = await runOrch(['--config', cfg, '--answer', `${key}=${text}`]);
      return json(res, r.ok ? 200 : 500, Object.assign({ dir, key }, r));
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 界面探测某位桌面软件的 UIA 控件树（--gui-tree，只读） --- */
  if (pn === '/__gui_tree' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dir = safeDir(body.dir);
      const key = String(body.key || '').trim();
      const query = String(body.query || '').trim();
      if (!/^[rg]\d{2}$/.test(key)) throw new Error('位置号格式不对（例：r02）');
      const cfg = path.join(dir, 'relay-config.json');
      if (!fs.existsSync(cfg)) throw new Error('relay-config.json 不在目录里，先点「📝 生成配置」');
      const args = ['--config', cfg, '--gui-tree', key];
      if (query) args.push('--query', query);
      const r = await runOrch(args);
      const treeFile = path.join(dir, `gui-tree-${key}.txt`);
      const treeText = readTailText(treeFile, 32000);
      return json(res, r.ok ? 200 : 500, Object.assign({ dir, key, treeFile, treeText }, r));
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }

  /* --- 静态文件 --- */
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' });
  let rel = pn === '/' ? '/agent-relay-console.html' : pn;
  const full = path.resolve(ROOT, '.' + (rel.startsWith('/') ? rel : '/' + rel));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) { cors(res, req); res.writeHead(403); return res.end('forbidden'); }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) { cors(res, req); res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 ' + rel); }
    cors(res, req);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  });
});

server.on('error', e => {
  const url = `http://${HOST}:${PORT}/agent-relay-console.html`;
  if (e.code === 'EADDRINUSE') {
    /* 端口被占：多半是已经在跑。确认是自己的服务就把浏览器带过去，别让用户以为坏了 */
    http.get(`http://${HOST}:${PORT}/__ping`, r => {
      let b = '';
      r.on('data', d => { b += d; });
      r.on('end', () => {
        let mine = false;
        try { mine = JSON.parse(b).app === 'agent-relay-console'; } catch (_) { }
        if (mine) {
          console.log(`\n  接力台服务已经在跑（端口 ${PORT} 被自己占着）。`);
          console.log(`  直接把浏览器带过去：${url}\n`);
          if (!NO_OPEN)
            spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          setTimeout(() => process.exit(0), 300);
        } else {
          console.error(`\n  端口 ${PORT} 被别的程序占了，换个端口再试：set RELAY_PORT=8778 && node serve.js\n`);
          process.exit(1);
        }
      });
    }).on('error', () => {
      console.error(`\n  端口 ${PORT} 已被占用，且不像是本服务。换个端口：set RELAY_PORT=8778 && node serve.js\n`);
      process.exit(1);
    });
    return;
  }
  console.error('服务启动失败：', e.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/agent-relay-console.html`;
  touchIdle();
  console.log('');
  console.log('  ┌────────────────────────────────────────────────────┐');
  console.log('  │  跨智能体接力台 · 本地服务已启动                   │');
  console.log('  └────────────────────────────────────────────────────┘');
  console.log('  地址：' + url);
  console.log('  工具目录：' + ROOT);
  console.log('');
  console.log('  界面里生成配置/指令/手册时会自动写进你的任务项目目录。');
  console.log('  停止服务：关掉页面/浏览器后约 ' + Math.round(BYE_GRACE_MS / 1000) + ' 秒自动退出；');
  console.log('            想立刻停就点界面左下角「停止服务」（刷新页面不会误退）。');
  console.log('');
  /* 自动开浏览器（用系统默认浏览器）；RELAY_NO_OPEN=1 或 --no-open 可跳过（隐藏启动时由 launch.ps1 来开） */
  if (NO_OPEN) return;
  spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
});
