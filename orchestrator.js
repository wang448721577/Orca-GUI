#!/usr/bin/env node
/**
 * agent-relay orchestrator —— 接力链跨智能体执行器（零依赖）
 *
 * 定位：把「排队、启动、盯额度、写交接、跳过失败者」这些确定性动作交给代码，
 *       大模型只在「开工前判断」「收工后判读」时才介入。调度本身几乎不烧 LLM 额度。
 *
 * 执行逻辑（用户定的规矩，铁律）：
 *   1. 监控全部由进程监控（--watch）承担：后台轮询进度、额度、卡死与回执，零 token。
 *   2. 执行链严格串行：前一位**停止**（done / limit / fail）后才启动下一位，
 *      绝不一次性启动所有执行链软件。一个干不完的活下一个接着干，不用同时干。
 *   3. 人工位/界面位（host_pending / manual_open）→ 整条链暂停写 next-step，
 *      人工完成后跑 --continue 续跑。
 *   4. 没有协作链：平台只有「接力链」（lanes.cowork 已废弃，旧配置里的协作位会被忽略）。
 *   5. 每个执行位可自建多个子智能体（subagents / plan.json 规划），位内并行不影响接力串行。
 *
 * 消费 schema v2.1：
 *   lanes.relay  —— 接力链，严格串行，上一棒的交接喂给下一棒
 *   空位掠过：只跑「勾了参与且选了智能体」的位置
 *   失效接管：接力失败→下一棒接着干
 *
 * 用法：
 *   node orchestrator.js --config relay-config.json              # 真跑
 *   node orchestrator.js --config relay-config.json --dry-run    # 只打印计划，不动进程
 *   node orchestrator.js --config relay-config.json --yes        # 人工接棒环节不再询问
 *   node orchestrator.js --config relay-config.json --slot 3     # 接力链从第 3 位续跑
 *   node orchestrator.js --config relay-config.json --inject r02 # 把接管话术自动粘进界面软件的输入框
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');

/* ==================== 参数 ==================== */
const argv = process.argv.slice(2);
const flag = k => argv.includes('--' + k);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  if (v === undefined || String(v).startsWith('--')) return true;
  return v;
};
const CONFIG = arg('config', 'relay-config.json');
const DRY = flag('dry-run');
const YES = flag('yes');
const NO_WIN = flag('no-windows');   // 本次跑时别开实况窗口（自动化/无人值守时用）
const SKIP_SMOKE = flag('skip-smoke'); // 正式执行前默认先跑快速测试；--skip-smoke 显式跳过
const START_RELAY = Math.max(1, Number(arg('slot', 1)) || 1);
const HAS_SLOT = arg('slot', '') !== '';   // 显式 --slot N 点名：该位即使断点已完成也重跑
/* 自驱动相关（减少模型把活干完却不接力） */
const STEP = flag('step');          // 只跑下一位就退出，并写出"下一步命令"
const CONTINUE = flag('continue');  // 按 checkpoint 的断点续跑（不重跑已完成的位）
const SHOW_STATUS = flag('status'); // 只打印进度摘要
const VERIFY = flag('verify');      // 终局验收门禁：检查规划/外部执行/交接/汇总是否齐备
const MAKE_DRIVER = flag('driver'); // 只预生成看板 / 下一步 / 监控规则（不动任何智能体）
/* P0：非交互模式——桌面位不再 readline 阻塞，写任务书 + 尝试开窗后立刻返回 host_pending。
   用于脚本/自动化里跑（本次测试中首跑因此挂起 7 分钟）。 */
const NONINT = flag('non-interactive');
/* 双向问答：--answer r01="用方案A" —— 答复会注入该位的下一份任务书。
   用命令行一次性完成「谁问的 → 答什么」，不依赖常驻服务。 */
const ANSWER = arg('answer', '');
/* 换棒接管：--takeover r02 打印这一位的接管动作单 + 要整段粘进新软件的原文。
   为什么单列一个命令：界面软件那一步只能由人去做，它需要一个"照着念"的东西。 */
const TAKEOVER = arg('takeover', '');
/* 指令同源（2026-12-23）：--print-prompt r02 —— 只打印这一位**实际注入**的任务书原文（takeoverText）就退出。
   供「跨智能体接力台」的指令预览直接取用：控制台看到的就是执行器注入的，不再有两套生成。 */
const PRINT_PROMPT = arg('print-prompt', '');
if (PRINT_PROMPT) {
  /* 这个模式下 stdout 只能有任务书原文（serve/控制台整段取用）：所有 say/warn/dim 日志改走 stderr */
  console.log = function () { console.error.apply(console, arguments); };
}
/* 自动注入：--inject r02 —— 把 takeover-<位置>.txt 自动粘进该界面软件的输入框并回车。
   做不到（输入框有歧义）就拒绝并列出候选清单，不硬猜。 */
const INJECT = arg('inject', '');
/* 控件树（v3.9，借鉴 Orca computer get-app-state）：--gui-tree r02 [--query 关键词]
   只读输出带元素序号的控件树，供人把序号填进 gui_index / gui_new_task 等配置。 */
const GUI_TREE = arg('gui-tree', '');
/* 独立操作进程（v3.11，agent-ops/agents/<id>/）：--op r02:06_stop_run [--model M4] [--text "..."] [--text-file path] */
const OP_CMD = arg('op', '');
/* 守望：不让人盯着屏幕点继续，有新答复就自动续跑，跑完自己退出 */
const WATCH = flag('watch');

const pad2 = n => String(n).padStart(2, '0');

/* ==================== 配置装载 ==================== */
function loadConfig(p) {
  const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  const c = JSON.parse(raw);
  c.task = c.task || {};
  c.handoff = c.handoff || {};
  c.fault = c.fault || {};
  c.self = c.self || {};
  c.skills = c.skills || {};

  // v1 老配置兼容：chain → relay 车道
  if (!c.lanes && c.chain && c.schema !== 'orchestrator-relay') {
    c.lanes = { relay: (c.chain || []).slice() };
    c.chain = null;
    c.self.heartbeat_min = c.self.heartbeat_min || 10;
    c.__migrated = true;
  }
  // 模式判定：只保留模式 A（lanes.relay = 接力链）。模式 B（swarm 编排接力）已按需求删除。
  const wasSwarm = (c.mode === 'swarm' || c.schema === 'orchestrator-relay');
  c.mode = 'lanes';
  if (wasSwarm || (c.chain && !c.lanes)) {
    /* 老配置（模式 B 或 v1 老格式）迁移到模式 A：chain 里的位并进接力车道。
       模式 A 里每位智能体软件本身就能创建多个子智能体，功能不丢。
       注意：老配置可能「lanes 存在但 relay 是空的、chain 里有货」（模式 B 导出的就是这样），
       所以不能只看 lanes 存不存在——要判断 relay 车道到底有没有位。 */
    if (!c.lanes) c.lanes = { relay: [] };
    const relayHas = Array.isArray(c.lanes.relay) && c.lanes.relay.some(s => s && s.agentId);
    if (!relayHas && Array.isArray(c.chain) && c.chain.length) {
      c.lanes.relay = c.chain.slice();
    }
    c.chain = null;
    c.__migrated = true;
  }
  delete c.chain;
  delete c.swarm;
  if (!c.lanes) throw new Error('配置里既没有 lanes 也没有 chain，无法执行');
  if (!Array.isArray(c.lanes.relay)) c.lanes.relay = [];
  delete c.lanes.guard;
  delete c.lanes.cowork;
  delete c.primary_guard;
  delete c.guard_mode;
  if (c.watch) delete c.watch.escalation_wait_min;

  c.project_dir = (c.project_dir || '').trim();
  /* 指令目录：配置里填了就尊重（兼容旧配置=项目根）；没填就默认 project_dir\relay（v3.4 双目录）。
     不能再像旧版那样无条件覆盖成 project_dir —— 那会把 relay\ 里的东西又写回项目根。 */
  c.handoff.dir = (c.handoff.dir || '').trim()
    || (c.project_dir ? path.join(c.project_dir, 'relay') : path.join(path.dirname(path.resolve(p)), '_relay'));
  c.output_dir = (c.output_dir || '').trim() || (c.project_dir || '');   // 产出目录：缺省=项目根（旧配置行为）
  /* 界面显示（用户定的规矩）：所有用到的智能体软件都要打开界面显示给用户，默认开。
     命令行位进程被 stdio 管道接管没有窗口，执行器会替它开一个「实况窗口」滚动显示输出。 */
  c.show_windows = c.show_windows !== false;
  /* 同模型重试次数：默认 0。理由——同一个模型原样再跑一遍多半还是同样的结果，
     白烧额度；「换个模型再试」由用户填的 swap_models 候选负责，两者不要重复。 */
  c.handoff.retry = c.handoff.retry == null ? 0 : Math.max(0, Number(c.handoff.retry));
  c.handoff.max_consecutive_skip = Number(c.handoff.max_consecutive_skip || 3);
  c.handoff.limit_action = (c.handoff.limit_action === 'kill') ? 'kill' : 'graceful';

  /* ===== v3.8（用户 2026-12-14 定的规矩）=====
     ① 接力只认「额度耗尽」或「总任务完成」：一位没耗尽就停 → 执行器让**同一位**接着干，不交给下一位；
     ② 每位开工必须建子智能体（至少 1 个校验型）+ 必须用技能，回执里如实报，执行器核查；
     ③ 监控全部改成进程监控（零 token）：定时轮询进度、额度、卡死与回执。 */
  c.relay = c.relay || {};
  c.relay.until_exhausted = c.relay.until_exhausted !== false;
  c.relay.resume_max = c.relay.resume_max == null ? 5 : Math.max(0, Number(c.relay.resume_max) || 0);
  c.relay.min_subagents = c.relay.min_subagents == null ? 3 : Math.max(0, Number(c.relay.min_subagents) || 0);
  c.relay.min_skills = c.relay.min_skills == null ? 1 : Math.max(0, Number(c.relay.min_skills) || 0);
  c.watch = c.watch || {};
  c.watch.stall_min = c.watch.stall_min == null ? 30 : Math.max(0, Number(c.watch.stall_min) || 0);
  c.watch.receipt_wait_min = c.watch.receipt_wait_min == null ? 240 : Math.max(1, Number(c.watch.receipt_wait_min) || 240);
  c.watch.poll_sec = Math.max(1, Number(c.watch.poll_sec) || 5);
  c.watch.max_min = Math.max(1, Number(c.watch.max_min) || 480);
  /* ===== v3.11（2026-12-19）：监控进程（--watch）的「动手层」=====
     架构（用户定）：监控全部由 --watch 进程承担——打开软件 / 新建任务 / 换模型 /
     注入指令 / 点运行 / 点停止 / 关软件——直接调用各软件已经建好的
     专门操作进程（agent-ops/agents/<id>/01…07）完成；有限次重试仍不成写 hands-required.md。 */
  c.watch.ops_enabled = c.watch.ops_enabled !== false;                       // 关掉就退回「只写 hands-required 唤人」
  c.watch.ops_retry_max = c.watch.ops_retry_max == null ? 2 : Math.max(0, Number(c.watch.ops_retry_max) || 0);
  c.watch.ops_retry_gap_sec = Math.max(10, Number(c.watch.ops_retry_gap_sec) || 60);
  c.watch.model_swap_on_limit = c.watch.model_swap_on_limit !== false;       // 额度到顶且配了 swap_models → 先换模型重跑同一位
  c.watch.close_after_handoff = c.watch.close_after_handoff === true;          // 默认不关：关掉会丢原对话上下文，续跑时没法「原对话接着干」；要省内存再显式打开
  /* 操作进程「严格验证」：适配器返回 ok=true 但 verified=false（如只按了回车没真的发出去）时判失败。
     默认关闭——判据是启发式的，首次真机使用建议先观察 verify_detail 再打开。 */
  c.ops_strict = c.ops_strict === true;
  /* ===== 夜间无人值守（2026-12-18 定稿）=====
     ① 提问/要求人来定 → 执行器自动答复并让同一位继续（不再停下等人）；
     ② 界面位注不进去时写 hands-required.md，由人按 takeover 话术处理；
     ③ 不放防休眠功能（用户会自己设置电脑不休眠）。 */
  c.night = c.night || {};
  c.night.enabled = true;
  c.night.keep_awake = false;
  c.night.max_ask = c.night.max_ask == null ? 3 : Math.max(0, Number(c.night.max_ask) || 0);
  c.night.ask_answer = c.night.ask_answer || '夜间无人值守，现在没人能回答你。请按你的最佳判断，选一个最稳妥、可回退的方案继续做，不要再问；在交接摘要里写明你问了什么、你选了什么、理由是什么，留给早上的人复核。';
  c.night.escalation_answer = c.night.escalation_answer || '夜间无人值守，授权你自行决定：选最保守的方案（不删除、不覆盖别人的产物，可回退）继续做；在交接摘要和产出里写明你定了什么、依据是什么，留给早上的人复核。';
  if (!(Number(process.env.RELAY_WATCH_MAX_MIN) > 0)) c.watch.max_min = Math.max(c.watch.max_min, 720);

  c.fault.skip_empty = c.fault.skip_empty !== false;
  c.fault.empty_policy = c.fault.empty_policy || 'skip';
  c.fault.relay = c.fault.relay || 'next_slot';
  /* 协作链已废弃：旧配置里的 fault.relay='cowork_then_next' 退化为 next_slot（下一棒接着干） */
  if (c.fault.relay === 'cowork_then_next') c.fault.relay = 'next_slot';
  delete c.fault.cowork;
  delete c.fault.guard;
  c.fault.parallel = c.fault.parallel || 'parallel';
  c.fault.max_parallel = Math.max(1, Math.min(12, Number(c.fault.max_parallel) || 6));
  c.fault.repair = c.fault.repair || 'process';     // 启动失败：写修复请求交人工/操作进程处理
  c.fault.repair_wait_sec = Math.max(0, Number(c.fault.repair_wait_sec) || 0);

  c.self.budget = c.self.budget == null ? null : Number(c.self.budget);
  c.self.unit = c.self.unit || 'min';
  c.self.heartbeat_min = Math.max(1, Number(c.self.heartbeat_min) || 10);
  return c;
}
const cfg = loadConfig(CONFIG);
const NIGHT = !!(cfg.night && cfg.night.enabled);   // v3.8.1 夜间无人值守模式

/* 防休眠功能已移除（用户要求自行设置电脑不休眠），保留空函数兼容调用点。 */
function startKeepAwake() { }
function stopKeepAwake() { }
if (NO_WIN) cfg.show_windows = false;

const HOST = cfg.handoff.dir;
const WORKDIR = cfg.project_dir ? path.resolve(cfg.project_dir)
  : (cfg.workdir ? path.resolve(cfg.workdir) : path.dirname(path.resolve(CONFIG)));
try { fs.mkdirSync(WORKDIR, { recursive: true }); } catch (e) { }
fs.mkdirSync(HOST, { recursive: true });
/* 两个目录的分工（用户定的规矩，v3.4）：
   relay/（HOST）—— **指令与协调文件**：配置、任务书、交接、接管包、看板、回执、流水、日志……
   output/（OUT）—— **执行过程中产生的文件**：各位的产物、总报告。
   旧配置没有 output_dir 时 OUT=项目根（保持老行为，不悄悄搬家）。 */
const OUT = cfg.output_dir ? path.resolve(cfg.output_dir) : WORKDIR;
try { fs.mkdirSync(OUT, { recursive: true }); } catch (e) { }
const LOG = path.join(HOST, 'relay-log.jsonl');
const CP = path.join(HOST, 'checkpoint.json');
const ALERT = path.join(HOST, 'ALERT.md');
const BOARD = path.join(HOST, 'board.md');          // 任务看板：各位置交换信息的公共白板
const REPAIR = path.join(HOST, 'repair.json');      // 人工/操作进程写回的新启动方式
const NEXTSTEP = path.join(HOST, 'next-step.md');   // 下一步该跑什么（自驱动接力的锚点）
const PIDS_FILE = path.join(HOST, 'pids.json');     // 登记本轮所有子进程/监控进程/GUI 进程
const WATCH_DAEMON_FILE = path.join(HOST, 'watch-daemon.json'); // 后台程序监控（--watch）存活与心跳
const MAXP = cfg.fault.max_parallel;
const MODE = 'lanes';
const ACTIVE_CHILDREN = new Set();
let SHUTTING_DOWN = false;
let WATCH_DAEMON_PID = 0;

/* ==================== 日志 ==================== */
const t0 = Date.now();
let EXTERNAL_RUNS = 0;   // 真正被拉起来的外部智能体进程数（用来识别"自己把活干完了"）
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function log(ev, data) {
  const rec = { ts: new Date().toISOString(), ev, ...data };
  try { fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8'); } catch (e) { }
}
const say = m => console.log(`[${stamp()}] ${m}`);
const ok = m => console.log(`[${stamp()}] \x1b[32m✓\x1b[0m ${m}`);
const warn = m => console.log(`[${stamp()}] \x1b[33m!\x1b[0m ${m}`);
const bad = m => console.log(`[${stamp()}] \x1b[31m✗\x1b[0m ${m}`);
const dim = m => console.log(`[${stamp()}] \x1b[90m${m}\x1b[0m`);

/* ==================== 进程登记与后台程序监控 ==================== */
function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
function readPids() {
  try {
    const a = JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}
function writePids(arr) {
  try { fs.writeFileSync(PIDS_FILE, JSON.stringify(arr, null, 2), 'utf8'); } catch (e) { }
}
function registerPid(info) {
  const pid = Number(info && info.pid);
  if (!pid || pid <= 0) return;
  const list = readPids().filter(x => x && x.pid !== pid);
  list.push({
    pid,
    key: info.key || '',
    role: info.role || '',
    processName: info.processName || '',
    exe: info.exe || '',
    persistent: !!info.persistent,
    at: new Date().toISOString(),
  });
  writePids(list);
}
function killPidTree(pid) {
  const n = Number(pid);
  if (!n || n <= 0 || n === process.pid || n === process.ppid) return false;
  let killed = false;
  try {
    const r = spawnSync('taskkill', ['/F', '/T', '/PID', String(n)], { windowsHide: true, encoding: 'utf8', timeout: 8000 });
    if (r.status === 0) killed = true;
  } catch (e) { }
  try { process.kill(n, 'SIGKILL'); killed = true; } catch (e) { }
  return killed;
}
function readWatchDaemon() {
  try { return JSON.parse(fs.readFileSync(WATCH_DAEMON_FILE, 'utf8')); } catch (e) { return null; }
}
function writeWatchDaemon(patch) {
  const cur = readWatchDaemon() || {};
  const next = Object.assign(cur, patch || {});
  try { fs.writeFileSync(WATCH_DAEMON_FILE, JSON.stringify(next, null, 2), 'utf8'); } catch (e) { }
  return next;
}
function stopWatchDaemon() {
  // 被 --watch 拉起的子续跑（RELAY_WATCH_SPAWNED === '1'）或祖先进程禁止杀掉正在守望的父 --watch 进程，由 --watch 自己读到 finished 后优雅退出 0
  if (process.env.RELAY_WATCH_SPAWNED === '1') return;
  const d = readWatchDaemon();
  const pid = WATCH_DAEMON_PID || (d && d.pid) || 0;
  if (pid && pid !== process.pid && pid !== process.ppid && pidAlive(pid)) {
    killPidTree(pid);
    log('watch_daemon_stopped', { pid });
  }
  try { if (fs.existsSync(WATCH_DAEMON_FILE)) fs.unlinkSync(WATCH_DAEMON_FILE); } catch (e) { }
  WATCH_DAEMON_PID = 0;
}
async function ensureWatchDaemon() {
  if (DRY || WATCH || process.env.RELAY_WATCH_SPAWNED === '1' || process.env.RELAY_NO_DAEMON === '1') return 0;
  const cur = readWatchDaemon();
  if (cur && cur.pid && pidAlive(cur.pid)) {
    const hb = Date.parse(cur.heartbeat_at || cur.started_at || 0) || 0;
    if (Date.now() - hb < 60000) {
      WATCH_DAEMON_PID = cur.pid;
      return cur.pid;
    }
  }
  const child = spawn(process.execPath, [path.resolve(__filename), '--config', path.resolve(CONFIG), '--watch', '--non-interactive'], {
    cwd: WORKDIR,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: Object.assign({}, process.env, { RELAY_WATCH_SPAWNED: '1' }),
  });
  child.unref();
  WATCH_DAEMON_PID = child.pid || 0;
  if (WATCH_DAEMON_PID) {
    registerPid({ key: 'watch', role: 'watch', pid: WATCH_DAEMON_PID, processName: path.basename(process.execPath), persistent: true });
    writeWatchDaemon({ pid: WATCH_DAEMON_PID, owner_pid: process.pid, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), state: 'starting' });
  }
  for (let i = 0; i < 16; i++) {
    await new Promise(r => setTimeout(r, 150));
    const d = readWatchDaemon();
    if (d && d.state === 'running' && pidAlive(d.pid)) {
      ok(`后台程序监控（--watch）已启动并运行，PID ${d.pid}`);
      log('watch_daemon_ready', { pid: d.pid });
      return d.pid;
    }
  }
  if (WATCH_DAEMON_PID && pidAlive(WATCH_DAEMON_PID)) {
    ok(`后台程序监控（--watch）进程已存活，PID ${WATCH_DAEMON_PID}`);
    log('watch_daemon_ready', { pid: WATCH_DAEMON_PID });
  } else {
    warn('后台程序监控（--watch）拉起后未确认存活');
  }
  return WATCH_DAEMON_PID;
}

/* ==================== 额度记账 ==================== */
// 各 CLI 的 usage 输出格式不统一，这里只能启发式匹配；没命中就标「估算」
const TOKEN_PATTERNS = [
  /(?:total|prompt\+completion)[_\s-]?tokens?["':\s]+(\d{2,})/gi,
  /tokens?["':\s]+(\d{2,})/gi,
  /usage[^0-9]{0,20}(\d{2,})/gi,
];
function parseTokens(text) {
  let max = 0;
  for (const re of TOKEN_PATTERNS) {
    let m; re.lastIndex = 0;
    while ((m = re.exec(text))) { const v = Number(m[1]); if (v > max) max = v; }
  }
  return max;
}
const LIMIT_HINTS = /(quota|rate.?limit|insufficient|credit|balance|额度|余额不足|超出限制|out of tokens|exceeded)/i;

/* ==================== v3.9 额度语义精细化（借鉴 Orca acp-dialects） ====================
   「额度耗尽」不是一个 bool：要分 限流 rate_limit（会重置，可等）/ 计费拒绝 billing（欠费，等也没用），
   并尽量解析「多久后重置」。回执可写三个可选字段：quota_kind / quota_window / resets_at；

  B.push('');
  B.push('**接管现状三行（v3.9，第二棒起必须写进 done 回执——缺了收工报告标 ⚠）：**');
  B.push('');
  B.push('| 字段 | 写什么 |');
  B.push('|---|---|');
  B.push('| `prev_done` | 上一棒已完成什么（读完 handoff/输出后的一句话判断） |');
  B.push('| `prev_todo` | 上一棒未完成什么（真正落到你头上的那部分） |');
  B.push('| `next_do` | 我接着做什么（先干哪件、再干哪件） |');
   没写就按 quota-patterns.json 扫输出判定（项目 relay/quota-patterns.json 可覆盖）。 */
function loadQuotaPatterns() {
  const cands = [path.join(HOST, 'quota-patterns.json'), path.join(__dirname, 'quota-patterns.json')];
  for (const f of cands) {
    try { if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { }
  }
  return {};
}
const QUOTA_PATTERNS = loadQuotaPatterns();
/* 条目匹配：/正则/flags → 正则；其余按不区分大小写子串 */
function patTest(p, text) {
  if (typeof p !== 'string' || !p) return false;
  if (p.length > 2 && p[0] === '/') {
    const i = p.lastIndexOf('/');
    if (i > 0) {
      try { return new RegExp(p.slice(1, i), p.slice(i + 1) || 'i').test(text); } catch (e) { return false; }
    }
  }
  return text.toLowerCase().indexOf(p.toLowerCase()) >= 0;
}
function patAny(list, text) { return (list || []).some(p => patTest(p, text)); }
/* 重置等待时长（毫秒）：相对时间优先于绝对时间（和调度器同一个钟，没有时区误差）。
   认「Resets in 2h30m0s」「retry in 30m」「3 hours, and 5 minutes」「2小时30分钟后重置」。 */
function parseResetWaitMs(text) {
  const t = String(text || '');
  const UNIT = { ms: 1, millisecond: 1, s: 1000, sec: 1000, second: 1000, m: 60000, min: 60000, minute: 60000, h: 3600000, hr: 3600000, hour: 3600000, d: 86400000, day: 86400000 };
  const ZHUNIT = { '毫秒': 1, '秒': 1000, '分钟': 60000, '分': 60000, '小时': 3600000, '个小时': 3600000, '天': 86400000, '日': 86400000 };
  const LEAD = /(?:resets?\s*(?:in|after)|(?:retry|try again)\s*in)\s+~?\s*/gi;
  const PART = /^(\d{1,9}(?:\.\d{1,12})?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*(?:,)?\s*(?:and)?\s*/i;
  for (const lm of t.matchAll(LEAD)) {
    let rest = t.slice(lm.index + lm[0].length), total = 0, n = 0;
    for (let pm = PART.exec(rest); pm && n < 6; pm = PART.exec(rest)) {
      const u = pm[2].toLowerCase();
      const mult = UNIT[u] != null ? UNIT[u] : (UNIT[u[0]] != null ? UNIT[u[0]] : 0);
      if (!mult) break;
      total += Number(pm[1]) * mult; n++;
      rest = rest.slice(pm[0].length);
    }
    if (n > 0 && isFinite(total) && total > 0) return total;
  }
  const Z = /((?:\d+\s*(?:个小时|小时|分钟|分|秒|天|日)\s*(?:[,、]\s*)?){1,6})\s*后\s*(?:重置|恢复|再试|再来)/gi;
  for (const zm of t.matchAll(Z)) {
    let total = 0, n = 0;
    const inner = /(\d+)\s*(个小时|小时|分钟|分|秒|天|日)/g;
    for (let pm = inner.exec(zm[1]); pm; pm = inner.exec(zm[1])) {
      const mult = ZHUNIT[pm[2]] || 0;
      if (mult) { total += Number(pm[1]) * mult; n++; }
    }
    if (n > 0 && total > 0) return total;
  }
  return undefined;
}
/* 绝对重置时刻：「at 14:30 UTC」→ epoch ms（取今天/明天里更合理的一个） */
function parseResetAtUtc(text, now) {
  const m = /\bat\s+(\d{1,2}):(\d{2})\s*UTC\b/i.exec(String(text || ''));
  if (!m) return undefined;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (hh > 23 || mm > 59) return undefined;
  const day = new Date(now);
  let at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hh, mm) + 60000;
  if (at <= now) at += 86400000;
  return at;
}
/* 扫一段输出的额度语义：{ kind, window, resetsAt }；没有额度词返回 null。
   agentName 用来并入 quota-patterns.json 的 agent 专属词条。 */
function quotaScan(text, now, agentName) {
  now = now || Date.now();
  const t = String(text || '');
  if (!t) return null;
  const P = QUOTA_PATTERNS || {};
  const add = (P.agent && agentName && P.agent[agentName]) || {};
  const bill = patAny(P.billing, t) || patAny(add.billing, t);
  const limit = patAny(P.rate_limit, t) || patAny(add.rate_limit, t) || (!bill && LIMIT_HINTS.test(t));
  if (!bill && !limit) return null;
  let window = '';
  if (patAny(P.window_weekly, t) || patAny(add.window_weekly, t)) window = 'weekly';
  else if (patAny(P.window_credits, t) || patAny(add.window_credits, t)) window = 'credits';
  else if (patAny(P.window_session, t)) window = 'session';
  const wait = parseResetWaitMs(t);
  const resetsAt = wait != null ? (now + wait) : (parseResetAtUtc(t, now) || null);
  return { kind: bill ? 'billing' : 'rate_limit', window, resetsAt };
}
/* 一位停下的额度语义汇总：回执字段优先（quota_kind / quota_window / resets_at），输出扫描兜底 */
function quotaInfo(slot, r) {
  const rc = (r && r.receipt) || {};
  const now = Date.now();
  const q = quotaScan((r && r.tail) || '', now, slot && slot.agentName);
  const kind = String(rc.quota_kind || (q && q.kind) || '');
  const window = String(rc.quota_window || (q && q.window) || '');
  let resetsAt = (q && q.resetsAt) || 0;
  if (rc.resets_at) { const p = Date.parse(rc.resets_at); if (!isNaN(p)) resetsAt = p; }
  if (!kind && !window && !resetsAt) return null;
  return { kind, window, resetsAt, source: (rc.quota_kind || rc.resets_at) ? 'receipt' : 'output' };
}
function quotaLine(q) {
  if (!q) return '';
  const parts = [];
  if (q.kind === 'billing') parts.push('计费拒绝（欠费/套餐，不会自动重置——别等，换下一位）');
  else if (q.kind === 'rate_limit') parts.push('限流（会重置）');
  if (q.window) parts.push('窗口 ' + q.window);
  if (q.resetsAt) {
    const d = new Date(q.resetsAt);
    parts.push('预计 ' + d.toISOString().slice(5, 16).replace('T', ' ') + ' UTC 重置');
  }
  return parts.length ? '额度语义：' + parts.join('，') : '';
}

/* ==================== v3.9 agent-state-rules：声明式状态规则（治卡死判定太粗） ====================
   借鉴 Orca agent-state-rules：登录菜单 / 主题选择器 / 权限弹窗 / 更新提示这类「挡着输入」的状态，
   在输出里认得出来就立即结束并唤人动手，不干等 stall_min。项目 relay/agent-state-rules.json 可覆盖。 */
function loadStateRules() {
  const cands = [path.join(HOST, 'agent-state-rules.json'), path.join(__dirname, 'agent-state-rules.json')];
  for (const f of cands) {
    try { if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { }
  }
  return {};
}
const STATE_RULES = loadStateRules();
const START_GRACE_MS = Math.max(0, Number((STATE_RULES || {}).startup_grace_sec || 120)) * 1000;
/* 扫输出命中哪条规则（agent 专属规则优先）；只扫末尾 6000 字符，防长回显误报 */
function matchStateRules(text, agentName) {
  const t = String(text || '').slice(-6000);
  if (!t) return null;
  const R = STATE_RULES || {};
  const list = []
    .concat((R.agent && agentName && R.agent[agentName] && R.agent[agentName].rules) || [])
    .concat(R.rules || []);
  for (const r of list) {
    for (const m of (r.match || [])) {
      if (patTest(m, t)) return r;
    }
  }
  return null;
}

class Meter {
  constructor(budget, unit) { this.budget = budget; this.unit = unit || 'token'; this.used = 0; this.estimated = false; this.t0 = Date.now(); this.calls = 0; }
  addTokens(n) { this.calls++; if (n > 0) this.used += n; else this.estimated = true; }
  get elapsedMin() { return (Date.now() - this.t0) / 60000; }
  hit() {
    if (this.unit === 'none') return false;
    if (this.budget == null || this.budget <= 0) return false;
    if (this.unit === 'min') return this.elapsedMin >= this.budget;
    if (this.unit === 'call') return this.calls >= this.budget;
    return this.used >= this.budget;
  }
  get shown() {
    if (this.unit === 'none') return '不计额度（等软件自动停止）';
    const cap = this.budget == null || this.budget <= 0 ? '不限' : String(this.budget);
    if (this.unit === 'min') return `${this.elapsedMin.toFixed(1)} 分钟 / 上限 ${cap}`;
    if (this.unit === 'call') return `${this.calls} 轮 / 上限 ${cap}`;
    return `${this.used} token${this.estimated ? '(估算)' : ''} / 上限 ${cap}`;
  }
}

/* ==================== 并发控制 ==================== */
let RUNNING = 0;
const WAITQ = [];
function acquire() {
  return new Promise(res => {
    if (RUNNING < MAXP) { RUNNING++; res(); } else WAITQ.push(res);
  });
}

function release() {
  const next = WAITQ.shift();
  if (next) next(); else RUNNING--;
}
/* ==================== 车道规范化 ==================== */
const LANE_META = {
  relay: { label: '接力链', short: 'r' },
};
/* 协作链（cowork）与编排接力（swarm / 模式 B）已按用户要求废弃：只保留接力链。
   模式 A 里每位智能体软件本身就能创建多个子智能体，所以模式 B 的能力不缺失。 */
const LANES = ['relay'];

/* ==================== 控制方案总表 + 统一适配器注册表（v3.10/v3.12） ==================== */
function loadAdapterRegistry() {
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
function loadControlProfiles() {
  const cands = [path.join(HOST, 'agent-control-profiles.json'), path.join(__dirname, 'agent-control-profiles.json')];
  let profiles = {};
  for (const f of cands) {
    try {
      if (fs.existsSync(f)) {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (d && d.profiles) { profiles = Object.assign({}, d.profiles); break; }
      }
    } catch (e) { }
  }
  // 合并统一适配器注册表：新注册的适配器无需改动核心代码即可加入接力队列
  const reg = loadAdapterRegistry();
  for (const id of Object.keys(reg)) {
    const a = reg[id];
    profiles[id] = Object.assign({}, profiles[id] || {}, {
      id: a.id || id,
      name: a.name || (profiles[id] && profiles[id].name) || id,
      kind: a.kind || (profiles[id] && profiles[id].kind) || 'desktop',
      headless: a.headless !== undefined ? !!a.headless : !!(profiles[id] && profiles[id].headless),
      optimal: a.optimal || (profiles[id] && profiles[id].optimal) || 'uia',
      strategies: a.strategies || (profiles[id] && profiles[id].strategies) || ['uia', 'manual'],
      launch: a.launch || (profiles[id] && profiles[id].launch) || '',
      exe: a.exe || (profiles[id] && profiles[id].exe) || '',
      gui_process: a.gui_process || (profiles[id] && profiles[id].gui_process) || '',
      cdp_port: Number(a.cdp_port != null ? a.cdp_port : (profiles[id] && profiles[id].cdp_port) || 0),
      ops_dir: a.ops_dir || (profiles[id] && profiles[id].ops_dir) || ('agent-ops/agents/' + id),
      adapter_entry: a.adapter_entry || (profiles[id] && profiles[id].adapter_entry) || ('agent-ops/agents/' + id + '/adapter.py'),
      driver: a.driver || (profiles[id] && profiles[id].driver) || '',
      schema: a.schema || 'agent-adapter/v1',
    });
  }
  return profiles;
}
const ADAPTER_REGISTRY = loadAdapterRegistry();
const CONTROL_PROFILES = loadControlProfiles();
function findControlProfile(raw) {
  if (!raw) return null;
  const id = String(raw.agentId || '').trim();
  if (id && CONTROL_PROFILES[id]) return CONTROL_PROFILES[id];
  const nm = String(raw.agentName || '').trim().toLowerCase();
  if (nm) {
    for (const k of Object.keys(CONTROL_PROFILES)) {
      if (String(CONTROL_PROFILES[k].name || '').trim().toLowerCase() === nm) return CONTROL_PROFILES[k];
    }
  }
  return null;
}

/* v3.11 防残留（2026-12-19 实测事故）：换软件后没清干净的 gui_process / open_cmd 会让注入打到
   **别的软件**的窗口上（r02 选的是商汤小浣熊，配置里却还留着上一位软件的 Trae CN.exe，
   结果该位的 CDP 通道完全没用上、注入也找错了窗口）。
   判据：① 写的值恰好是**另一个软件**控制方案里的进程名/exe 名 → 判为残留，改用本软件方案；
        ② 写的值就是本软件自己的 exe 名（启动器），而方案里另有窗口进程名（Electron 常见）→ 用方案里的。
   用户真要覆盖（便携版/改名）时，写的值既不是别家的、也不是自家启动器，不会被改。 */
function deStaleControlField(agentId, ownValue, rawValue, ownExeBase) {
  const v = String(rawValue || '').trim();
  const own = String(ownValue || '').trim();
  if (!v || !own) return { value: v, fixed: '' };
  const base = path.basename(v.replace(/^"|"$/g, '')).toLowerCase();
  if (path.basename(own).toLowerCase() === base) return { value: v, fixed: '' };
  const id0 = String(agentId || '');
  for (const id of Object.keys(CONTROL_PROFILES)) {
    if (id === id0) continue;
    const p = CONTROL_PROFILES[id] || {};
    const cands = [p.gui_process, p.exe, p.launch].map(x => String(x || '').replace(/^"|"$/g, '')).filter(Boolean);
    if (cands.some(x => path.basename(x).toLowerCase() === base)) return { value: own, fixed: 'stale_from_' + id };
  }
  if (ownExeBase && ownExeBase === base) return { value: own, fixed: 'launcher_vs_window' };
  return { value: v, fixed: '' };
}

function normSlot(raw, lane, idx) {
  if (!raw || !raw.agentId) return null;
  const prof = findControlProfile(raw);
  const headless = raw.headless !== undefined ? !!raw.headless : !!(prof && prof.headless);
  const launch = raw.launch || (prof && prof.launch) || '';
  const exe = raw.exe || (prof && prof.exe) || '';
  const profGui = (!headless && prof && prof.gui_process) || '';
  const profExe = (!headless && prof && prof.exe) || '';
  const ownExeBase = path.basename(String(profExe || (prof && prof.launch) || '').replace(/^"|"$/g, '')).toLowerCase();
  const gpFix = deStaleControlField(raw.agentId, profGui, raw.gui_process, ownExeBase);
  const ocFix = deStaleControlField(raw.agentId, profExe, raw.open_cmd, ownExeBase);
  const guiProc = String(gpFix.value || profGui).trim();
  const openCmd = String(ocFix.value || profExe).trim();
  if (gpFix.fixed || ocFix.fixed) {
    log('control_field_destale', { key: LANE_META[lane].short + pad2(idx), agent: raw.agentId, gui_process: gpFix.fixed ? `${raw.gui_process} → ${guiProc}（${gpFix.fixed}）` : '', open_cmd: ocFix.fixed ? `${raw.open_cmd} → ${openCmd}（${ocFix.fixed}）` : '' });
    warn(`${raw.agentName || raw.agentId}：配置里的窗口进程/打开方式与该软件的控制方案不符（${gpFix.fixed || ocFix.fixed}），已改用方案值 —— 多半是换软件后没清干净的残留`);
  }
  const ownCdp = (!headless && prof && prof.cdp_port) || 0;
  let cdpPort = Math.max(0, Number(raw.gui_cdp_port != null && Number(raw.gui_cdp_port) > 0
    ? raw.gui_cdp_port : ownCdp));
  if (ownCdp > 0 && cdpPort !== ownCdp) {
    const otherOwner = Object.keys(CONTROL_PROFILES).find(k => k !== raw.agentId && Number((CONTROL_PROFILES[k] || {}).cdp_port) === cdpPort);
    if (otherOwner) {
      log('control_field_destale', { key: LANE_META[lane].short + pad2(idx), agent: raw.agentId, gui_cdp_port: `${cdpPort} → ${ownCdp}（stale_from_${otherOwner}）` });
      warn(`${raw.agentName || raw.agentId}：配置里的 CDP 端口 ${cdpPort} 是别的软件的（${otherOwner}），已改用本软件端口 ${ownCdp}`);
      cdpPort = ownCdp;
    }
  }
  return {
    lane,
    idx,                                          // 车道内 1 基序号
    key: LANE_META[lane].short + pad2(idx),       // r01
    agentId: String(raw.agentId),
    agentName: raw.agentName || (prof && prof.name) || String(raw.agentId),
    kind: raw.kind || (prof && prof.kind) || '',
    headless,
    host: !!raw.host || raw.agentId === 'workbuddy-self',
    exe,
    model: raw.model || '',
    launch,
    control_optimal: (prof && prof.optimal) || (headless ? 'cli' : (cdpPort > 0 ? 'cdp' : 'uia')),
    control_strategies: (prof && prof.strategies) || (headless ? ['cli', 'manual'] : (cdpPort > 0 ? ['cdp', 'uia', 'ocr', 'manual'] : ['uia', 'ocr', 'manual'])),
    /* 常驻会话：'interactive' 时进程不退出、任务书走 stdin，可以在同一次运行里连续对话。
       不写就还是一次性进程（老行为），避免旧配置被悄悄改变行为。 */
    session: raw.session === 'interactive' || raw.session === true ? 'interactive' : '',
    /* 只有界面没有命令行时，靠这个找到它的窗口：进程名（uia.ps1 list-apps 里那列）或 PID */
    gui_process: guiProc,
    /* 输入框的界面元素序号（支持候选序号 1..12 或 --dump-tree 给出的 #187）。自动挑不准时才填 */
    gui_index: (() => { const v = String(raw.gui_index == null ? '' : raw.gui_index).trim(); return (!v || v === '0') ? '' : v; })(),
    /* 可选：Electron/WebView --remote-debugging-port 端口（0=不启用，走 UIA） */
    gui_cdp_port: cdpPort,
    /* 同进程多窗口时用标题正则锁定窗口；inject_send: enter / ctrl-enter / none */
    gui_title: String(raw.gui_title || '').trim(),
    inject_send: String(raw.inject_send || '').trim(),
    /* v3.8.2 桌面软件三步自动动作（不填就用 GUI_PRESETS 里按软件名给的默认；填 '' 可关掉）：
       gui_new_task 新建任务按钮名 · gui_model_button 模型选择器（class:正则 或按钮名）
       gui_send_button 发送按钮名 · gui_permission 授权方式（夜间默认取预设） */
    gui_new_task: raw.gui_new_task === undefined ? undefined : String(raw.gui_new_task).trim(),
    gui_model_button: raw.gui_model_button === undefined ? undefined : String(raw.gui_model_button).trim(),
    gui_send_button: raw.gui_send_button === undefined ? undefined : String(raw.gui_send_button).trim(),
    gui_permission: raw.gui_permission === undefined ? undefined : String(raw.gui_permission).trim(),
    /* v3.13 模型使用强度（2026-12-31）：13 档任选其一，空=不设置。
       Low/Medium/High/XHigh/HighExtra/Max/低/中/高/较高/极致/极高/最高 */
    model_intensity: raw.model_intensity === undefined ? undefined : String(raw.model_intensity).trim(),
    /* 强度选择器按钮（不填用 GUI_PRESETS 的 intensity_button；填 '' 可关掉） */
    gui_intensity_button: raw.gui_intensity_button === undefined ? undefined : String(raw.gui_intensity_button).trim(),
    /* 界面软件怎么打开（exe 路径 / 快捷方式 / 命令行）。接管包里这一步要写死照着做 */
    open_cmd: openCmd,
    budget: (raw.budget === '' || raw.budget == null) ? null : Number(raw.budget),
    unit: raw.unit || 'token',
    subtask: String(raw.subtask || '').trim(),
    deliverable: String(raw.deliverable || '').trim(),
    instances: Math.max(1, Math.min(8, Number(raw.instances) || 1)),
    beat: Math.max(0.05, Number(raw.beat) || cfg.self.heartbeat_min || 10),
    watches: raw.watches || 'relay-chain',
    /* 这一位最多自建几个子智能体（模式 A 里每位智能体软件都能建子智能体），以及本轮负责的范围 */
    subagents: Math.max(1, Math.min(64, Number(raw.subagents) || 20)),
    scope: String(raw.scope || raw.subtask || '').trim(),
    /* 换模型候选（用户自己填的模型名，逗号分隔）：这一位失败/额度用尽时，
       执行器可以依次换这些模型重跑**同一位**；都试过还不行才交给下一位。
       不填 = 空数组 = 不换模型，直接交给下一位。 */
    swap_models: parseSwapModels(raw.swap_models),
    /* 用户在控制台手动编辑过的本棒专属指令（非空时直接注入给该接力软件） */
    custom_prompt: String(raw.custom_prompt || '').trim(),
  };
}
/* 解析换模型候选：兼容字符串（逗号/顿号/换行分隔）与数组两种写法，去空白去重去空。
   空 → []。名字不做格式校验（用户填什么都算数）。 */
function parseSwapModels(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v.slice();
  else if (typeof v === 'string') arr = v.split(/[,，、\n\r]+/);
  const out = [];
  arr.forEach(x => {
    const s = String(x == null ? '' : x).trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}
// 空位掠过：没选智能体的位置直接不进入执行序列（编号顺延，不留空洞）
function compactLane(lane) {
  const arr = (cfg.lanes[lane] || []);
  const kept = arr.filter(s => s && s.agentId);
  const dropped = arr.length - kept.length;
  return { slots: kept.map((s, i) => normSlot(s, lane, i + 1)), dropped };
}
const L = {};
const DROPPED = {};
LANES.forEach(l => { const r = compactLane(l); L[l] = r.slots; DROPPED[l] = r.dropped; });

/* 模式 B（智能体链 / swarm）已按需求删除：只保留接力链。 */
if (!L.relay.length) {
  throw new Error('接力链里一个被选中的智能体都没有，没活可干');
}
/* 旧配置的协作位：明确告知已废弃，不进入执行序列 */
if (cfg.lanes && Array.isArray(cfg.lanes.cowork)) {
  const legacyCowork = cfg.lanes.cowork.filter(s => s && s.agentId);
  if (legacyCowork.length) {
    warn(`协作链已按需求移除：忽略 ${legacyCowork.length} 个旧协作位（${legacyCowork.map(s => s.agentName || s.agentId).join('、')}）——平台只跑接力链`);
  }
}

/* ==================== plan.json：规划唯一来源（P0） ====================
   背景：原来 plan.json 只在 swarm 模式被读，lanes 模式下任务书只认
   relay-config.json 的 subtask，于是「写了规划、任务书说未限定子任务」。
   现在：plan.json 的 scope 回写 slot.subtask（配置为空时）；两边都空 ⇒ 拒绝开跑。 */
const PLAN_JSON = path.join(HOST, 'plan.json');
let PLAN_DOC = null;
function loadPlanDoc() {
  if (PLAN_DOC) return PLAN_DOC;
  try { PLAN_DOC = JSON.parse(fs.readFileSync(PLAN_JSON, 'utf8')); }
  catch (e) { PLAN_DOC = {}; }
  return PLAN_DOC;
}
/* 同时兼容 {"r01":{...}} 与 {"slots":{"r01":{...}}} 两种写法 */
function planEntry(key) {
  const p = loadPlanDoc();
  const e = (p.slots && p.slots[key]) || p[key];
  return (e && typeof e === 'object') ? e : null;
}
/* 规划残留清洗（2026-12-23 实测事故）：plan.json 是「人工或第一位」写的规划，
   换接力链后它可能还写着旧链的接管句式（如 r02 首句「接管智能体「MiniMax Code」的…任务未完成部分：」，
   而当前链 r01 是 WorkBuddy）——原样并进任务书就会张冠李戴。规则：
   ① 规划开头的接管句式一律剥掉（接管句式由 takeoverText 按当前链动态生成，谁上一棒就写谁）；
   ② 剥完还引用「智能体「X」」且 X 不在当前接力链 → 旧链残留规划，整条弃用并告警。 */
const PLAN_TAKEOVER_PREFIX_RE = /^接管智能体「[^」]+」的「[^」]*」任务(?:未完成部分)?[：:]\s*/;
function planScopeClean(raw) {
  return String(raw || '').replace(PLAN_TAKEOVER_PREFIX_RE, '').trim();
}
function planForeignAgents(text) {
  const chain = new Set([].concat(L.relay || []).map(s => String(s.agentName || '').trim()).filter(Boolean));
  const out = [];
  const re = /智能体「([^」]+)」/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const n = m[1].trim();
    if (n && !chain.has(n) && out.indexOf(n) < 0) out.push(n);
  }
  return out;
}
function applyPlan() {
  const all = [].concat(L.relay);
  const applied = [], empty = [];
  all.forEach(s => {
    const e = planEntry(s.key);
    let scope = e ? String(e.scope || '').trim() : '';
    let deliv = e ? String(e.deliverable || '').trim() : '';
    if (scope) {
      scope = planScopeClean(scope);
      const foreign = planForeignAgents(scope);
      if (foreign.length) {
        log('plan_stale', { key: s.key, agent: s.agentId, foreign });
        warn(`${s.key} 的 plan.json 规划还引用着不在当前接力链里的智能体「${foreign.join('、')}」→ 弃用这条旧规划（换链后没重新规划）；请更新 plan.json 或在接力台给该位填「子任务」`);
        scope = '';
      }
    }
    if (scope && !s.subtask) { s.subtask = scope; applied.push(s.key); }
    if (deliv && !s.deliverable) s.deliverable = deliv;
    if (!s.subtask) empty.push(s.key);
  });
  if (applied.length) dim(`plan.json 已生效（回写 subtask）：${applied.join(', ')}`);
  if (empty.length) {
    dim(`以下位置未填子任务且无 plan.json（${empty.join(', ')}）→ 默认直接按总目标自动接力执行（不强制要求手写 plan.json）`);
  }
}

/* 任务书里的「四段契约」：输入清单 / 边界 / 产物契约 / 验收自检 */
function contractBlock(slot) {
  const e = planEntry(slot.key) || {};
  const inputs = Array.isArray(e.inputs) ? e.inputs : [];
  const outs = Array.isArray(e.outputs) ? e.outputs : [];
  const dod = Array.isArray(e.dod) ? e.dod : [];
  const B = [];

  B.push('## 输入清单（先读这些；缺了就如实说明，别猜、别编）');
  if (inputs.length) {
    inputs.forEach(x => {
      const p = path.isAbsolute(String(x)) ? String(x) : path.join(HOST, String(x));
      let state;
      try {
        const st = fs.statSync(p);
        const head = fs.readFileSync(p, 'utf8').split(/\r?\n/).slice(0, 20).join('\n');
        state = `存在（${st.size} 字节）。前 20 行：\n\`\`\`\n${head}\n\`\`\``;
      } catch (err) {
        state = '**不存在** —— 属上游未产出，在交接里写清缺哪份，不要自行编造其内容';
      }
      B.push(`- \`${p}\`：${state}`);
    });
  } else {
    B.push('- （规划里没声明上游输入：视本棒为首棒，动手前先扫一遍项目目录已有产物）');
  }
  B.push('');

  B.push('## 可写 / 只读边界');
  B.push(`- **两个目录别搞混**：你的产物统一写 **${OUT}**（产出目录）；协调文件（交接 handoff、看板 board、回执 inbox）在 **${HOST}**，你只写自己的 handoff 与回执`);
  B.push(`- **可写**：文件名以 \`${slot.key}-\` 开头的文件；以及你自己的 \`handoff-${slot.key}.md\` 与 \`board.md\` 的「交接留言」段`);
  B.push('- **只读**：其余所有文件——别人的产物、别人的 handoff、`plan.json` / `relay-config.json` / `repair.json` / 本任务书');
  B.push('- 越界修改会污染下游判断；真的必须改，先在交接摘要里写"我改了哪个文件、为什么"');
  B.push('');

  B.push('## 产物契约');
  if (slot.deliverable) B.push(`- 主产物：\`${slot.deliverable}\`（放产出目录 ${OUT} 下，文件名带 \`${slot.key}-\` 前缀）`);
  if (outs.length) {
    outs.forEach(o => {
      if (typeof o === 'string') { B.push(`- \`${o}\``); return; }
      const sc = o.schema ? `：${o.schema}` : '';
      const mb = o.min_bytes ? `（≥ ${o.min_bytes} 字节）` : '';
      B.push(`- \`${o.path}\`${sc}${mb}`);
    });
  } else if (!slot.deliverable) {
    B.push('- 规划里没声明产物：至少产出一份下一位能直接使用的文件，并在交接里写绝对路径');
  }
  B.push('');

  B.push('## 验收自检（结束前逐条打勾，最后一行输出 `自检：x/y`）');
  const checks = dod.length ? dod : [
    '本棒范围内的事做完，且产物文件已落盘（不是"打算做"）',
    '交接摘要四栏齐全：已完成 / 未完成 / 下一步 / 踩过的坑',
    '接管现状三行齐全：上一棒已完成 / 上一棒未完成 / 我接着做什么（第一棒写开工现状三行）'
  ];
  checks.forEach(c => B.push(`- [ ] ${c}`));
  B.push('');
  return B;
}

/* 在 PATH 里找一个可执行文件（预检用） */
function whichBin(bin) {
  const exts = ['', '.exe', '.cmd', '.bat', '.sh'];
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    for (const e of exts) {
      try { const p = path.join(d, bin + e); if (fs.existsSync(p)) return p; } catch (_) { }
    }
  }
  return '';
}

/* ==================== 任务台账 ==================== */
const TASKS = new Map();     // key -> {key,lane,agent,subtask,status,started,ended,meter,handoff,note}
function taskRow(slot, patch) {
  const cur = TASKS.get(slot.key) || {
    key: slot.key, lane: slot.lane, agent: slot.agentName, subtask: slot.subtask,
    status: 'pending', started: null, ended: null, meter: '', handoff: '', note: '',
  };
  Object.assign(cur, patch);
  TASKS.set(slot.key, cur);
  return cur;
}

/* ==================== 交接文件与任务书 ==================== */
/* 技能索引：把"名字 → SKILL.md 绝对路径"落成项目目录里的一个文件。
   这样任何一位都能按需现查现用，不必把 7000 多个技能塞进每份任务书。 */
const SKILLS_INDEX = path.join(OUT === WORKDIR ? WORKDIR : HOST, 'skills-index.md');   // 技能索引是给智能体查的协调文件 → relay\（双目录后不再落项目根）
let SKILLS_INDEX_WRITTEN = false;
function writeSkillsIndex() {
  if (SKILLS_INDEX_WRITTEN) return SKILLS_INDEX;
  SKILLS_INDEX_WRITTEN = true;
  const root = (cfg.skills.root || '').replace(/[\\/]+$/, '');
  const res = cfg.skills.resolved_skills || [];
  const B = [];
  B.push('# 技能索引（换人也能用）');
  B.push('');
  B.push(`- 生成时间：${stamp()}`);
  B.push(`- 技能根目录：\`${root || '（未配置）'}\``);
  B.push(res.length
    ? `- 本轮可用：**${res.length}** 个（已跨类去重）`
    : `- 本轮：按分类自取（界面没限定到具体技能）→ ${(cfg.skills.selected_categories || []).join(', ') || '（一个分类都没选）'}`);
  B.push('');
  B.push('## 怎么用这个文件');
  B.push('');
  B.push('1. **先想需要什么能力**：规划/任务拆解、检索、写作、制图、表格、审稿校验、复盘总结……');
  B.push('2. **在里面搜关键词**，例如：');
  B.push('   ```');
  B.push('   findstr /i "规划 拆解 plan" "' + SKILLS_INDEX + '"');
  B.push('   ```');
  B.push('3. 拿到 `SKILL.md` 的**绝对路径**，打开它，按它写的流程做。');
  B.push('4. 用了哪些技能，写进交接摘要的「用到的技能」一栏（下一个接棒的人会看到）。');
  B.push('');
  if (res.length) {
    B.push('## 清单（技能名 · 来源分类 · SKILL.md 绝对路径）');
    B.push('');
    res.forEach(x => {
      const dir = x.dir || x.name;
      const p = root ? path.join(root, dir, 'SKILL.md') : path.join(dir, 'SKILL.md');
      const cats = (x.from || []).join(',');
      B.push(`- ${x.name}${cats ? '  ·  ' + cats : ''}  ·  \`${p}\``);
    });
  } else {
    B.push('## 清单');
    B.push('');
    B.push('界面里没有选定具体技能，按分类自取：');
    B.push('');
    B.push('- 允许的分类：' + ((cfg.skills.selected_categories || []).join(', ') || '（未选）'));
    B.push('- 限定到具体技能（若有）：' + JSON.stringify(cfg.skills.explicit_skills || {}));
    B.push('- 拿不准就自己在根目录里找：`dir /b "' + (root || '.') + '"`');
  }
  B.push('');
  try { fs.writeFileSync(SKILLS_INDEX, B.join('\n'), 'utf8'); } catch (e) { warn(`技能索引写入失败：${e.message}`); }
  return SKILLS_INDEX;
}

/* 所有位置给同样的取用提示 */
function skillsBlock() {
  const B = [];
  const root = (cfg.skills.root || '').replace(/[\\/]+$/, '');
  const res = cfg.skills.resolved_skills || [];
  const idx = writeSkillsIndex();
  B.push('## 技能池（所有位置都能按需调用）');
  B.push(`- 根目录：${root || '（未配置）'}`);
  B.push(`- **索引文件**：\`${idx}\` —— 每次都会重新生成，里面是「技能名 · 分类 · SKILL.md 绝对路径」。`);
  if (res.length) {
    B.push(`- 本轮可用 **${res.length}** 个（已跨类去重，同一个技能只算一个、只用一次）。`);
    B.push('- 常用的一部分（**完整清单在索引文件里，别只看这里**）：');
    res.slice(0, 40).forEach(x => B.push(`  - ${x.name}${x.dir && x.dir !== x.name ? '  (' + x.dir + ')' : ''}`));
    if (res.length > 40) B.push(`  - …另有 ${res.length - 40} 个，去索引文件搜`);
  } else {
    B.push(`- 允许分类：${(cfg.skills.selected_categories || []).join(', ') || '（未选）'}`);
    const ex = cfg.skills.explicit_skills || {};
    Object.keys(ex).forEach(k => B.push(`  - ${k}: ${ex[k].slice(0, 20).join(' / ')}${ex[k].length > 20 ? ` …共 ${ex[k].length} 个` : ''}`));
  }
  B.push('');
  B.push('**取用方式（先看下面自动匹配的结果，再按需现取，不预分配）**：');
  B.push('0. 任务书里的「本棒匹配到的技能」是执行器按总目标 + 本棒范围**自动匹配**出来的——**先打开这几个 SKILL.md 照做**；都不合适再自己搜。');
  B.push('1. 先判断这一步需要什么能力（规划/拆解、检索、写作、制图、表格、校验、复盘…）；');
  B.push(`2. 在索引文件里搜关键词拿到 SKILL.md 绝对路径（例：\`findstr /i "规划 plan" "${idx}"\`）；`);
  B.push('3. 打开那个 SKILL.md，按它写的流程做——**不要凭记忆假装用了技能**；');
  B.push(`4. 本棒至少用 ${cfg.relay.min_skills} 个技能；用了哪些，写进 done 回执的 \`skills_used\`，并写进交接摘要的「用到的技能」一栏。`);
  B.push('');
  return B;
}

/* ==================== v3.8：技能自动匹配 ====================
   以前只告诉接力位「技能索引在这，自己去搜」——实测有的智能体根本不搜、不用。
   现在执行器（零 token）按「总目标 + 本棒范围」在技能池里按关键词打分，
   把最相关的几条（技能名 + SKILL.md 绝对路径）直接写进任务书，开局就能用。
   中文词 → 英文技能名词是启发式对照；一条都没匹配上就如实写「没匹配到」，不编。 */
const SKILL_ZH = {
  '规划': 'plan planning', '拆解': 'plan decompose task', '调研': 'research', '检索': 'search retrieval', '搜索': 'search',
  '写作': 'writing write', '润色': 'polish humanize writing', '翻译': 'translate translation', '总结': 'summary',
  '表格': 'xlsx sheet excel table', '报表': 'xlsx sheet', '演示': 'ppt pptx slides presentation', '幻灯': 'ppt pptx slides',
  '文档': 'docx word', '论文': 'paper academic', '文献': 'literature citation', '审稿': 'review', '审核': 'review audit',
  '校验': 'verify validate review', '核对': 'verify validate check', '校对': 'proofread verify',
  '测试': 'test tdd unit-test', '代码': 'code coding', '脚本': 'script python', '编程': 'code programming',
  '图': 'diagram figure plot visual', '绘图': 'plot matplotlib figure', '流程图': 'diagram drawio', '思维导图': 'mindmap',
  '爬': 'crawl scrape spider', '数据': 'data analysis pandas', '分析': 'analysis', '统计': 'statistic stats',
  '海报': 'poster', '图标': 'icon logo', '网页': 'html web frontend', '前端': 'frontend html css',
  '头脑': 'brainstorm', '假设': 'hypothesis', '实验': 'experiment', '数学': 'math sympy', '仿真': 'simpy simulate mesa',
  '网络': 'network networkx graph', '推荐': 'recommend', '报告': 'report', '纪要': 'meeting', '会议': 'meeting',
};
function matchedSkills(slot, limit) {
  const root = (cfg.skills.root || '').replace(/[\\/]+$/, '');
  const res = cfg.skills.resolved_skills || [];
  if (!res.length) return [];
  const text = String(`${cfg.task.goal || ''} ${cfg.task.title || ''} ${slot.subtask || ''} ${slot.deliverable || ''}`).toLowerCase();
  const want = new Set();
  Object.keys(SKILL_ZH).forEach(zh => { if (text.indexOf(zh) >= 0) SKILL_ZH[zh].split(/\s+/).forEach(w => want.add(w)); });
  text.split(/[^a-z0-9]+/).forEach(w => { if (w.length >= 3) want.add(w); });
  const scored = res.map(x => {
    const toks = String(`${x.name} ${x.dir || ''}`).toLowerCase().split(/[-_\/ ]+/).filter(t => t.length >= 3);
    let sc = 0;
    toks.forEach(t => { if (want.has(t)) sc += 2; });
    if (sc) return { name: x.name, score: sc, file: root ? path.join(root, x.dir || x.name, 'SKILL.md') : path.join(x.dir || x.name, 'SKILL.md') };
    return null;
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  return scored.slice(0, limit || 6);
}

/* 统一生成「去哪找哪些 skill 来用」段落，供任务书（promptRelay）与接管/注入文本（takeoverText）共用 */
function skillLocatorLines(slot, opts) {
  opts = opts || {};
  const compact = Boolean(opts.compact);
  const limit = opts.limit || 6;
  const idx = writeSkillsIndex();
  const root = (cfg.skills.root || '').replace(/[\\/]+$/, '');
  const res = cfg.skills.resolved_skills || [];
  const cats = cfg.skills.selected_categories || [];
  const ex = cfg.skills.explicit_skills || {};
  const ms = matchedSkills(slot, limit);
  const B = [];
  if (compact) {
    B.push(`- 技能查找：索引 \`${idx}\` ｜ 技能目录 \`${root || '各自内置目录'}\`${cats.length ? ` ｜ 分类：${cats.join('、')}` : ''}`);
  } else {
    B.push(`- **去哪找技能**：打开技能索引文件 \`${idx}\`（或去技能根目录 \`${root || '（未配置）'}\` 查找，搜索命令：\`findstr /i "关键词" "${idx}"\`）${cats.length ? `；已选分类：${cats.join('、')}` : ''}。`);
  }
  if (ms.length) {
    if (compact) {
      B.push('- 优先选用 Skill：' + ms.slice(0, limit).map(x => `${x.name}(\`${x.file}\`)`).join('；'));
    } else {
      B.push('**本棒匹配到的技能**（执行器按总目标 + 本棒范围自动匹配，**先打开这几个 SKILL.md 照做**）：');
      ms.forEach(x => B.push(`  - ${x.name} → \`${x.file}\``));
    }
  } else if (res.length) {
    if (compact) {
      B.push('- 候选 Skill：' + res.slice(0, limit).map(x => {
        const p = root ? path.join(root, x.dir || x.name, 'SKILL.md') : path.join(x.dir || x.name, 'SKILL.md');
        return `${x.name}(\`${p}\`)`;
      }).join('；') + (res.length > limit ? `（全量 ${res.length} 个见 skills-index.md）` : ''));
    } else {
      B.push(`**本轮技能池候选**（共 ${res.length} 个，未按英文关键词自动命中时请直接从下面挑选，或去 \`${idx}\` 搜）：`);
      res.slice(0, limit).forEach(x => {
        const p = root ? path.join(root, x.dir || x.name, 'SKILL.md') : path.join(x.dir || x.name, 'SKILL.md');
        B.push(`  - ${x.name} → \`${p}\``);
      });
      if (res.length > limit) B.push(`  - …另有 ${res.length - limit} 个技能完整路径请查 \`${idx}\``);
    }
  } else if (Object.keys(ex).length) {
    B.push('- 可用 Skill（按类）：' + Object.keys(ex).slice(0, 4).map(k => `${k}:${(ex[k] || []).slice(0, 6).join(',')}`).join(' ｜ '));
  } else {
    B.push(compact
      ? `- 选 Skill 方式：查 \`${idx}\` 或 \`${root || '内置技能目录'}\` 打开最切题的 SKILL.md。`
      : `- 执行器未收到限定技能清单：请去 \`${idx}\` 或 \`${root || '软件内置技能目录'}\` 搜关键词，挑至少一个真正用上。`);
  }
  return B;
}

/* ==================== v3.8：干活规矩（写进每份接力任务书） ====================
   用户 2026-12-14 定的三条：
     ① 接力只在「额度耗尽」或「总任务完成」时发生——做完一小块不是停下的理由；
     ② 每位开工必须建多个子智能体协作，其中必须有校验型（校对核验）；
     ③ 必须用技能（执行器已自动匹配），回执里如实报。 */
function workRulesBlock(slot) {
  const minSub = cfg.relay.min_subagents, minSk = cfg.relay.min_skills;
  const B = [];
  B.push('## 干活规矩（用户定的，违反 = 这一棒不算数）');
  B.push('');
  B.push('### 规矩 1 · 只有两种情况可以停');
  B.push('- ① 你的额度 / 积分真的用光了（回执写 `"quota_exhausted": true`）；');
  B.push('- ② **总任务**全部做完并通过验收（回执写 `"task_complete": true`）。');
  B.push('- 「我分到的那一小块做完了」**不是**停下的理由——做完手头这块，立刻从总任务里挑下一件没做完的事接着做，直到 ① 或 ②。');
  B.push('- **接力 = 额度耗尽才交棒。** 你在额度没用完时停下，执行器不会换下一位，而是让你接着干。');
  B.push('');
  B.push(`### 规矩 2 · 开工第一件事：建子智能体（至少 ${minSub} 个，一起协作）`);
  B.push('- **至少 1 个「校验型」**：负责校对、核验、交叉复查，只出检查结论、不写正文；');
  B.push('- 其余是「执行型」，按分工各做一块（例：查资料 / 写主体 / 做图表 / 整理格式）；');
  B.push('- 你是这一位的主责：拆分、派发、汇总，并把校验型查出的问题改完再交付；');
  B.push('- 子智能体是你自己派的（位内并行），不影响接力链的串行；');
  B.push('- 实在建不了子智能体：回执里写 `"subagents": []` 和 `"subagents_unavailable": true`，**不要假装建过**。');
  B.push('');
  B.push(`### 规矩 3 · 必须用技能（本棒至少 ${minSk} 个）`);
  B.push(...skillLocatorLines(slot, { compact: false, limit: 6 }));
  B.push(`- 用了哪些技能，写进 done 回执的 \`skills_used\`（技能名数组）。用了 0 个 = 违规。`);
  B.push('');
  if (NIGHT) {
    B.push('### 规矩 4 · 夜间无人值守（现在没有人能回答你）');
    B.push('- **不要停下来等人**：遇到要人拿主意的事，自己选最稳妥、不删不覆盖别人产物、可回退的方案继续做，并把「问题 / 你的决定 / 理由」写进交接摘要，留给早上的人复核。');
    B.push('- 实在必须提问（写 `ask` / `escalation` 回执），协调者会自动答复「按你的最佳判断继续」，你收到答复后接着做，不要重复问同一个问题。');
    B.push('- 做不到的事（打不开的软件、没有的权限）如实写进交接，继续做你能做的部分，不要空等。');
    B.push('');
  }
  B.push('---');
  B.push('');
  return B;
}

function tailBlock(slot) {
  const B = [];
  B.push('## 必须汇报的四个数（会自动汇总进 usage-report.md）');
  B.push('');
  B.push('结束前在交接摘要里加一节「## 资源与产出」，**格式照抄，缺一项算没完成**：');
  B.push('```');
  B.push('- token: 本轮大约消耗多少 token（估算就行）');
  B.push('- 积分: 消耗的积分 / 请求次数（不知道就写「未提供」）');
  B.push('- 时长: 从你开始到结束的分钟数');
  B.push('- 完成: 逐条列你实际做完的事，每条带产物文件名');
  B.push('```');
  B.push('规矩：**不知道就写「未提供」，绝对不许编数字。** 这四个数会被汇总成 `usage-report.md`，再由最终报告写进总表交给人。');
  B.push('');
  B.push('## 收尾要求（很重要）');
  B.push(`1. 产出写进产出目录 \`${OUT}\`，文件名带位置前缀 \`${slot.key}\`。`);
  B.push('2. 结束前必须输出一节「## 交接摘要」：已完成 / 未完成 / 下一步怎么做 / 踩过的坑。');
  B.push('3. 判断额度快用完时，先把交接摘要写完再停。');
  B.push(`4. **先把 \`${BOARD}\` 扫一遍**（那是所有位置的公共任务看板），结束时再把你这一位的进展追加到它的「交接留言」一节——下一个接棒的人靠它了解全局，别让信息断在你这里。`);
  B.push(`5. 需要下一位立刻接手时，执行：\`${continueCmd()}\`（这条命令会自动拉起下一位，你自己不用去做别人的活）。`);
  return B;
}

/* 自驱动：一条能"把下一位拉起来"的命令，写进每份任务书 */
function continueCmd(extraSlot) {
  const exe = path.resolve(__filename);
  const c = path.resolve(CONFIG);
  const s = extraSlot ? ` --slot ${extraSlot}` : ' --step';
  return `node "${exe}" --config "${c}"${s}`;
}

/* ==================== 回执收件箱（worker 主动回报协议） ====================
   核心思路：不解析智能体的 stdout —— 对话型 agent 的输出是 ANSI 渲染的，grep 不可靠。
   改成让它主动往 inbox/<key>.jsonl 追加一行 JSON。追加写不冲突，多进程并行也安全。
   游标单独存一个文件，只前进不重写日志，避免和自己写回执的进程抢同一个文件。 */
const INBOX_DIR = path.join(HOST, 'inbox');
const INBOX_CURSOR = path.join(HOST, '.inbox-cursor.json');

function inboxFile(key) { return path.join(INBOX_DIR, key + '.jsonl'); }

function ensureInbox() {
  try { fs.mkdirSync(INBOX_DIR, { recursive: true }); } catch (e) { }
  const idx = path.join(INBOX_DIR, 'README.md');
  if (!fs.existsSync(idx)) {
    try {
      fs.writeFileSync(idx, [
        '# 回执收件箱',
        '',
        '每个位置一个 `<位置号>.jsonl`，一行一条 JSON，**只追加、不重写**。',
        '',
        '| type | 含义 | 谁处理 |',
        '| --- | --- | --- |',
        '| `done` | 我干完了（或我没干完，见 outcome） | 调度器结算这个位置 |',
        '| `ask` | 我卡住了，要你拿主意 | 调度器按规则自动答，答不了转人工 |',
        '| `escalation` | 必须人来定（不可逆/花钱/对外发布） | 停下等人 |',
        '',
        '坏的 JSON 行会被跳过并记进 `inbox/errors.log`，不会让整轮卡死。',
        ''
      ].join('\n'), 'utf8');
    } catch (e) { }
  }
}

function inboxCursorRead() {
  try { return JSON.parse(fs.readFileSync(INBOX_CURSOR, 'utf8')) || {}; } catch (e) { return {}; }
}

function inboxCursorWrite(map) {
  try { fs.writeFileSync(INBOX_CURSOR, JSON.stringify(map, null, 2), 'utf8'); } catch (e) { }
}

/* 读某位全部回执，带行号（行号就是游标单位，从 1 开始） */
function inboxReadAll(key) {
  const f = inboxFile(key);
  if (!fs.existsSync(f)) return [];
  let text = '';
  try { text = fs.readFileSync(f, 'utf8'); } catch (e) { return []; }
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    try {
      const o = JSON.parse(s);
      if (!o || typeof o !== 'object' || !o.type) throw new Error('缺 type');
      out.push(Object.assign({}, o, { _line: i + 1 }));
    } catch (e) {
      try {
        fs.appendFileSync(path.join(INBOX_DIR, 'errors.log'),
          `[${stamp()}] ${key}.jsonl 第 ${i + 1} 行解析失败：${e.message} | ${s.slice(0, 200)}\n`, 'utf8');
      } catch (e2) { }
    }
  });
  return out;
}

/* 只返回游标之后的新回执 */
function inboxPending(key) {
  const cur = inboxCursorRead();
  const from = Number(cur[key] || 0);
  return inboxReadAll(key).filter(m => m._line > from);
}

function inboxAck(key, line) {
  const cur = inboxCursorRead();
  if (Number(cur[key] || 0) < line) { cur[key] = line; inboxCursorWrite(cur); }
}

/* 取某位最新一条指定类型的回执 */
function inboxLatest(key, type) {
  const all = inboxReadAll(key).filter(m => m.type === type);
  return all.length ? all[all.length - 1] : null;
}

/* ---- 协议块：写进每份任务书最前面 ----
   三个要点：
   ① 协调者看不见你的终端 ② failed 只表示"没干完" ③ 完成后就停，别轮询 */
function protocolBlock(slot) {
  const f = inboxFile(slot.key);
  const rel = path.relative(HOST, f).replace(/\\/g, '/');
  const B = [];
  B.push('## 你是谁 · 必读（这一段决定本轮算不算完成）');
  B.push('');
  B.push(`- 你是 **${slot.key}**（${slot.agentName}），本轮由**执行器（后台程序监控 --watch）**统一调度。`);
  B.push('- **执行器看不见你的终端输出。** 你不主动回报，它那边就只有一个退出码，等于什么都没收到。');
  B.push(`- 所以本轮的成败**不看你的 stdout，看回执**：你有没有往 \`${rel}\` 追加一行。`);
  B.push('');
  B.push('### 回执怎么写');
  B.push('');
  B.push(`文件：\`${f}\``);
  B.push('');
  B.push('**一行一个 JSON，追加到文件末尾。不要重写整个文件，不要加注释。**');
  B.push('');
  B.push('**（1）做完了 —— 必须写，且只写一次**');
  B.push('```json');
  B.push('{"type":"done","outcome":"succeeded","summary":"干了什么。发现了什么。还剩什么。","files":["产出文件名.md"],"at":"' + stamp() + '"}');
  B.push('```');
  B.push('- `summary` 就三句话，对应：**干了什么 / 发现了什么 / 还剩什么**。');
  B.push('- `outcome` 只有两个值，选错会让协调者误判：');
  B.push('  - `succeeded` —— **你把活干完了**。哪怕结果不好（发现方案有硬伤、数据对不上、结论是"这条路走不通"），照样写 `succeeded`，把问题写进 `summary`。');
  B.push('  - `failed` —— **你没能干完**（没权限、环境坏了、文件读不到、被卡住了）。');
  B.push('- 这条规矩的理由：如果你因为"测出了问题"就写 `failed`，协调者会以为任务没跑完而重跑一遍，白烧一轮额度。');
  B.push('');
  B.push('**done 回执里还必须带这四个字段（执行器要逐项核查，缺了算这一棒不合规）：**');
  B.push('');
  B.push('| 字段 | 写什么 | 为什么 |');
  B.push('|---|---|---|');
  B.push('| `quota_exhausted` | `true` / `false` —— 你的额度或积分是不是真的用光了 | 接力只在额度耗尽时才交棒；没用光就停，执行器会让你接着干 |');
  B.push('| `task_complete` | `true` / `false` —— **总任务**（不是你分到的那一小块）是否全部完成并通过验收 | 总任务做完，整条链就此收工，后面的人不再接力 |');
  B.push('| `skills_used` | 数组：本棒真正打开并照做的技能名 | 不许凭记忆假装用过技能 |');
  B.push('| `subagents` | 数组：你建的子智能体，每项 `{"role":"执行型或校验型","task":"它负责什么"}` | 每位必须建多个子智能体协作，至少 1 个校验型 |');
  B.push('');
  B.push('**可选额度语义字段（v3.9，知道就写——能帮调度判断要不要等重置）：**');
  B.push('');
  B.push('- `quota_kind`：`"rate_limit"`（限流，会重置）或 `"billing"`（欠费/套餐过期，**不会**自动重置）；');
  B.push('- `quota_window`：`"rolling"` / `"weekly"` / `"credits"` —— 撞的是哪种额度；');
  B.push('- `resets_at`：额度重置时刻（ISO 时间，如 `"2026-12-15T02:00:00+08:00"`），厂商提示里说了就抄过来。');
  B.push('');
  B.push('完整示例：');
  B.push('');
  B.push('```json');
  B.push('{"type":"done","outcome":"succeeded","summary":"干了什么。发现了什么。还剩什么。","files":["产出文件名.md"],"quota_exhausted":false,"task_complete":false,"skills_used":["技能名"],"subagents":[{"role":"执行型","task":"写主体章节"},{"role":"校验型","task":"校对核验与交叉复查"}],"prev_done":"上一棒已完成X","prev_todo":"上一棒未完成Y","next_do":"我接着做Z","at":"' + stamp() + '"}');
  B.push('```');
  B.push('');
  B.push('**（2）卡住了，要执行器拿主意**');
  B.push('```json');
  B.push('{"type":"ask","question":"具体问什么（一句话说清）","options":["方案A","方案B"],"at":"' + stamp() + '"}');
  B.push('```');
  B.push('- 写完就**停下**，结束本轮。执行器看到会作答，然后用新指令把你重新拉起来。');
  B.push('- **能在项目目录里自己查到的别问**，只有"这两条路选哪条""这个口径算不算数"这种才问。');
  B.push('');
  B.push('**（3）必须人来定（不可逆 / 花钱 / 对外发布）**');
  B.push('```json');
  B.push('{"type":"escalation","reason":"为什么必须人来定","at":"' + stamp() + '"}');
  B.push('```');
  B.push('');
  B.push('### 追加这一行的具体做法（挑你能用的那条）');
  B.push('');
  B.push('```bat');
  B.push('REM Windows 命令行 —— 注意内容里的双引号要写成 \\" 或者改用单引号');
  B.push(`echo {"type":"done","outcome":"succeeded","summary":"做完X。发现Y。剩Z。","files":[]} >> "${f}"`);
  B.push('```');
  B.push('```bash');
  B.push(`printf '%s\\n' '{"type":"done","outcome":"succeeded","summary":"做完X。发现Y。剩Z。","files":[]}' >> "${f}"`);
  B.push('```');
  B.push('```js');
  B.push('// Node —— 最稳，不怕引号转义');
  B.push(`require('fs').appendFileSync(${JSON.stringify(f)}, JSON.stringify({type:'done',outcome:'succeeded',summary:'做完X。发现Y。剩Z。',files:[]})+'\\n');`);
  B.push('```');
  B.push('- **只能写文件、没有命令行的软件**：用你自己的文件写入能力，打开上面那个路径，在**末尾追加**这一行。');
  B.push('');
  B.push('### 写完就停');
  B.push('');
  B.push('- 不要开新活，不要顺手做别人的部分。');
  B.push('- **不要 sleep 轮询，不要反复去读 inbox**。协调者会来找你，不用你等。');
  B.push('');
  B.push('---');
  B.push('');
  return B;
}

/* ---- 结算：以回执为准，不以退出码为准 ----
   最反直觉的一条：worker 干了活但结果不好（测试发现 bug、方案有硬伤），
   退出码可能是 0 也可能不是 0，但它的意图是"succeeded + 把问题写进 summary"。
   如果按退出码判，就会把"有价值的负面结论"当成"任务失败"重跑一遍。 */
function briefText(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > (n || 90) ? t.slice(0, n || 90) + '…' : t;
}

function inboxMaxLine(key) {
  const all = inboxReadAll(key);
  return all.length ? all[all.length - 1]._line : 0;
}

function receiptSettle(slot, baseLine, procStatus, procReason) {
  const msgs = inboxReadAll(slot.key).filter(m => m._line > baseLine);
  const pick = t => msgs.filter(m => m.type === t).pop();
  const done = pick('done'), esc = pick('escalation'), ask = pick('ask');
  if (done) {
    const outc = String(done.outcome || '').toLowerCase();
    const st = outc === 'failed' ? 'fail' : 'done';
    return {
      status: st,
      reason: `回执 done/${outc || '未写outcome'}：${briefText(done.summary)}`,
      receipt: done, receiptKind: 'done'
    };
  }
  if (esc) {
    return {
      status: 'escalation',
      reason: `回执 escalation：${briefText(esc.reason || esc.body)}`,
      receipt: esc, receiptKind: 'escalation'
    };
  }
  if (ask) {
    return {
      status: 'ask',
      reason: `回执 ask：${briefText(ask.question || ask.body)}`,
      receipt: ask, receiptKind: 'ask'
    };
  }
  // 没写回执：退回原来的判断，但把"没回执"这件事记下来，别当成正常完成
  if (procStatus === 'done') {
    return { status: 'done', reason: (procReason || '正常退出') + '（但没写回执）', receipt: null, receiptKind: 'none' };
  }
  return { status: procStatus, reason: (procReason || '') + '（没写回执）', receipt: null, receiptKind: 'none' };
}

/* ---- 需要人拿主意的事，汇总到一个文件，别散落在各处的日志里 ---- */
const NEEDS_HUMAN = path.join(HOST, 'needs-human.md');
function writeNeedsHuman(slot, kind, msg) {
  const first = !fs.existsSync(NEEDS_HUMAN);
  const L = [];
  if (first) {
    L.push('# 需要人拿主意的事');
    L.push('');
    L.push('智能体写回执说「卡住了」或「必须人来定」，就会出现在这里。');
    L.push('回答后执行：`node orchestrator.js --config <配置> --answer <位置号>=<你的答复>`');
    L.push('下一位跑起来时会看到你的答复，并接着往下做。');
    L.push('');
    L.push('---');
    L.push('');
  }
  L.push(`## ${slot.key} · ${slot.agentName} · ${stamp()}`);
  L.push('');
  L.push(`- 类型：\`${kind}\``);
  if (kind === 'ask') {
    L.push(`- 问题：${msg.question || msg.body || '（没写问题）'}`);
    if (Array.isArray(msg.options) && msg.options.length) {
      L.push('- 它给出的候选：');
      msg.options.forEach((o, i) => L.push(`  ${i + 1}. ${o}`));
    }
  } else {
    L.push(`- 原因：${msg.reason || msg.body || '（没写原因）'}`);
  }
  L.push(`- 回执原文：\`${JSON.stringify(msg).slice(0, 400)}\``);
  L.push('');
  try { fs.appendFileSync(NEEDS_HUMAN, L.join('\n'), 'utf8'); } catch (e) { warn('needs-human 写入失败：' + e.message); }
  return NEEDS_HUMAN;
}

/* ---- 协调者的答复：写进 answers.json，下次生成任务书时注入 ---- */
const ANSWERS_FILE = path.join(HOST, 'answers.json');
function answersRead() {
  try { return JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function answersWrite(o) {
  try { fs.writeFileSync(ANSWERS_FILE, JSON.stringify(o, null, 2), 'utf8'); } catch (e) { }
}
/* 记录一条答复；consumed 为 false 表示还没被送达过 */
function answerAdd(key, text) {
  const a = answersRead();
  a[key] = a[key] || [];
  a[key].push({ a: String(text), at: stamp(), consumed: false });
  answersWrite(a);
}
/* 只看不取：生成任务书时用它，真正的"已送达"要等确实送出去才标记 */
function answerPeekAll(key) {
  const a = answersRead();
  return (a[key] || []).filter(x => !x.consumed);
}
/* 标记全部已送达（一次性模式：答复已经写进任务书里了） */
function answerConsumeAll(key) {
  const a = answersRead();
  let n = 0;
  (a[key] || []).forEach(x => { if (!x.consumed) { x.consumed = true; n++; } });
  if (n) answersWrite(a);
  return n;
}

function answerBlock(slot) {
  const list = answerPeekAll(slot.key);
  if (!list.length) return [];
  const B = [];
  B.push('## 协调者对上次提问的答复');
  B.push('');
  list.forEach((x, i) => B.push(`${list.length > 1 ? (i + 1) + '. ' : ''}（${x.at}）${x.a}`));
  B.push('');
  B.push('**按这个答复继续做，不要再问一遍。** 如果答复和你的判断冲突，先在产出里说明冲突，再照答复执行。');
  B.push('');
  B.push('---');
  B.push('');
  return B;
}

function isUiChannel(slot) {
  const ch = channelOf(slot);
  return ch === 'gui' || ch === 'manual';
}
function promptRelay(slot, ctx) {
  /* 界面位拿到的是「接管话术」而不是 15KB 任务书：
     它由人工或操作进程粘进去 —— 短话术更可靠（不会被界面截断/被理解跑偏）。 */
  if (isUiChannel(slot)) {
    const from = prevSlotOf(slot);
    /* v3.9：续跑（额度没用完就停）→ status resume；中断后重启（换模型重启/2 分钟内重启）→ status continue。
       两种都不新建任务，直接在原对话粘「接着干 / 继续执行」。 */
    const r = (ctx && ctx.resumeRound)
      ? { status: 'resume', reason: ctx.prevReason || '额度没用完就停了' }
      : (ctx && ctx.resumeMark)
        ? { status: 'continue', reason: ctx.prevReason || '任务中断后重启（不新建任务，接着原对话继续）' }
        : (ctx && ctx.prevStatus ? { status: ctx.prevStatus, reason: ctx.prevReason } : null);
    return takeoverText(slot, from, r);
  }
  if (slot && slot.custom_prompt) {
    writeSkillsIndex();
    const head = [];
    if (ctx && ctx.swapFrom) head.push(`> **换模型重跑（原对话续跑）**：上一个模型 \`${ctx.swapFrom}\` 停下，现换 \`${ctx.swapTo}\` 接着未完成部分继续执行。`);
    else if (ctx && ctx.resumeRound) head.push(`> **接着干（第 ${ctx.resumeRound} 次续跑）**：请接着未完成部分继续执行。`);
    else if (ctx && ctx.resumeMark) head.push('> **中断后重启（继续执行，不新建任务）**：请接着原进度继续完成。');
    return (head.length ? head.join('\n') + '\n\n' : '') + slot.custom_prompt;
  }
  const B = [];
  /* 换模型重跑时（用户授权）：任务书要写明「上一个模型已经干到哪、你接着干」 */
  if (ctx && ctx.swapFrom) {
    B.push(`> **换模型重跑**：上一个模型 \`${ctx.swapFrom}\` 停下（${(ctx.prevReason || '').replace(/^上一个模型 [^ ]+ 停下：/, '').replace(/（这是换模型重跑）$/, '') || '原因见交接'}），`);
    B.push(`> 现在换 \`${ctx.swapTo}\` **接着干同一件事**。${ctx.swapTo} 不是从零开始——上一轮已经干了一部分，`);
    B.push('> 下面的「你接管的活」对你同样有效：**先搞清它做到哪，再接着做没做完的**。');
    B.push('');
  }
  /* v3.8：这一位上一轮「额度没用完就停了」——同一位被重新拉起来接着干（不是换下一位）。 */
  if (ctx && ctx.resumeRound) {
    B.push(`> **接着干（第 ${ctx.resumeRound} 次续跑）**：你上一轮在额度 / 积分**没用完**的时候停下了（${ctx.prevReason || '原因见交接'}）。`);
    B.push('> 接力只在额度耗尽或总任务完成时才交棒，所以执行器没有换人，还是你。');
    B.push(`> 先读你上一轮的交接 \`${path.basename(ctx.prevSwapHandoff || ('handoff-' + slot.key + '.md'))}\`，接着没做完的继续做，直到额度用光或总任务全部完成。`);
    B.push('');
  }
  /* v3.9：中断后重启（换模型重启 / 被用户中断后 2 分钟内重启）——不新建任务，接着原进度继续。 */
  if (ctx && ctx.resumeMark && !ctx.resumeRound && !ctx.swapFrom) {
    B.push(`> **中断后重启（继续执行）**：你上一轮运行被中断（${ctx.prevReason || '原因见交接'}），现在接着干——**不是从零开始**。`);
    B.push(`> 先读你上一轮的交接 \`${path.basename(ctx.prevSwapHandoff || ('handoff-' + slot.key + '.md'))}\` 和产出目录里已有的文件，接着没做完的继续做。`);
    B.push('');
  }
  B.push(`# 接棒任务 · ${LANE_META.relay.label} 第 ${slot.idx} 位 · ${slot.agentName}`);
  B.push('');
  B.push(...protocolBlock(slot));
  B.push(...answerBlock(slot));
  B.push('## 项目目录');
  B.push(`产出目录：${OUT} —— **你的产物全写这里**，不要写到别处。
指令与协调目录：${HOST} —— 任务书、交接、看板、回执都在这；你只写自己的 handoff 与回执，别动别人的。产出目录里前几位留下的产物如果有明显错误，你要改对并完善（改动写进交接）。
两个目录里都可能已有前几位留下的文件，动手前先扫一遍再动手。`);
  B.push('');
  /* ===== 指令正文（2026-12-14 定稿）=====
     ① 第一棒：整体任务全文 —— 「整体任务发给接力的第一个智能体软件」。
     ② 第二棒起：接管指令 —— 「接管智能体『实名』的『任务名』任务」；
        **每次有新的接管，都要把总任务 / 目标与验收再复述一遍**（用户 2026-12-14 定稿），
        并要求它先摸清上一棒**全部执行过程记录和进度**，再接着做没做完的。
        认人只用软件名 + 任务名，不许只用代号（接力软件不认识 r01 是谁）。 */
  if (ctx && ctx.prevSlot) {
    const ps = ctx.prevSlot;
    B.push('## 总任务（每次接管都复述一遍）');
    B.push(...taskRecapLines());
    B.push('');
    B.push('## 你接管的活（谁做的、做到哪、你要接着做什么）');
    B.push('');
    B.push(`**你的指令就一句：${takeoverSentence(ps)}**`);
    B.push('');
    B.push(`${ps.agentName || '它'} 这一棒结束了：${ctx.prevStatus || '停止'}${ctx.prevReason ? '（' + ctx.prevReason + '）' : ''}${ctx.prevMeter ? '。额度记账 ' + ctx.prevMeter : ''}。它已经把活干了一部分——**先从零开始是错的，推翻它做对的部分也是错的**。`);
    B.push('');
    B.push(...takeoverReadingList(ps.key, ps.agentName));
    B.push('');
    B.push(...takeoverStatusRule());
    B.push('');
    B.push(...takeoverFixRule());
    B.push('');
    B.push('**然后接着它没做完的继续执行**：已完成的不要重做，做对的部分不要推翻；');
    B.push('真正没做完的那部分由你接手完成，并把「接管现状」三行写进你的交接摘要。');
    if (slot.subtask || slot.deliverable) {
      B.push('');
      B.push('## 本棒新增子任务（必须在接管上一棒的基础上合并完成）');
      if (slot.subtask) {
        B.push(`- **新增子任务**：${slot.subtask}`);
        B.push('- **执行要求**：既要把上一棒没做完的部分接着做完，又必须**在此基础上把以上新增子任务一并完成**（两者都要做，不许只顾其一）。');
      }
      if (slot.deliverable) B.push(`- **本轮应产出**：\`${slot.deliverable}\`（放在产出目录 ${OUT} 下）`);
    }
    B.push('');
    B.push('全链分工在 `relay-config.json`（只看，别改）；全链进度在 `board.md`。');
  } else {
    B.push('## 总任务');
    B.push(...taskRecapLines());
    B.push('');
    if (ctx && ctx.prevSwapHandoff) {
      /* 换模型重跑、且这一位是链上第一棒（没有上一位）：
         上一轮（上一个模型）自己的交接就是你的起点。 */
      const why = (ctx.prevReason || '').replace(/^上一个模型 [^ ]+ 停下：/, '').replace(/（这是换模型重跑）$/, '');
      B.push('## 你接管的活（上一轮的自己做到哪、你要接着做什么）');
      B.push(`- **上一轮是谁**：你自己这一位（\`${slot.key}\`）刚才用 \`${ctx.swapFrom || '别的模型'}\` 跑了一轮，它停在了：${why || '（原因见交接）'}`);
      B.push(`- **你要接的是什么任务**：${slot.subtask || cfg.task.goal || '把总目标往前推一步'}${slot.deliverable ? '，必须产出 ' + slot.deliverable : ''}`);
      B.push(`- **上一轮的交接文件**：\`${path.basename(ctx.prevSwapHandoff)}\`（上一个模型干到哪、卡在哪）`);
      B.push('');
      B.push(...takeoverReadingList(slot.key, '上一轮（换模型前）的自己'));
      B.push('');
      B.push(...takeoverStatusRule());
      B.push('');
      B.push(...takeoverFixRule());
      B.push('');
      B.push(`**另外必读**：\`${path.basename(ctx.prevSwapHandoff)}\`（上一个模型的交接）。`);
      B.push('**然后接着没做完的继续做**：做好的别推翻，没做完的接手。');
    } else {
      B.push('- **你是这条接力链的第一棒**，前面没有上一位——按下面的「你这一棒的范围」从零开始做。');
    B.push('');
    B.push(...takeoverReadingList('', ''));
    B.push('');
    B.push('**开工现状三行（第一棒也要写进交接摘要）**：我先做什么 / 预计还剩什么 / 风险在哪。');
    }
    B.push('');
    B.push('## 你这一棒的范围');
    if (slot.subtask) {
      B.push(`**从这一块入手**（做完别停——接着推进总任务里其余没做完的部分，直到额度用光或总任务完成）：`);
      B.push('');
      B.push(slot.subtask);
    } else {
      B.push('本轮未限定子任务：把总目标往前推进一步，直到额度用光或总任务全部完成。');
    }
    if (slot.deliverable) {
      B.push('');
      B.push(`本轮应产出：\`${slot.deliverable}\`（放在产出目录 ${OUT} 下）`);
    }
  }
  B.push('');
  if (ctx && ctx.prevHandoff) {
    B.push('## 上一棒留下的交接');
    B.push(ctx.prevHandoff);
    B.push('');
  } else if (slot.idx > 1) {
    B.push('## 上一棒');
    B.push('（上一棒没有留下文字交接，请自己从项目目录里读现状）');
    B.push('');
  }
  B.push(...workRulesBlock(slot));
  B.push(...contractBlock(slot));
  B.push(...skillsBlock());
  B.push(...tailBlock(slot));
  return B.join('\n');
}

function writeHandoff(slot, status, meter, tail, extra, receipt) {
  const f = path.join(HOST, `handoff-${slot.key}.md`);
  /* v3.9：先读智能体自写的交接（协议要求它写 handoff-<key>.md），别覆盖丢掉 */
  let agentBody = '', agentStat = '';
  try {
    const prev = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const mB = prev.match(/##\s*(?:交接摘要|智能体自写的交接摘要)[\s\S]*$/);
    if (mB) agentBody = mB[0].trim();
    const mS = prev.match(/##\s*接管现状[\s\S]*?(?=\n##\s|\n*$)/);
    if (mS) agentStat = mS[0].trim();
  } catch (e) { }
  const B = [];
  B.push(`# ${LANE_META[slot.lane].label} 第 ${slot.idx} 位交接 · ${slot.agentName}`);
  B.push('');
  B.push(`- 位置编号：\`${slot.key}\``);
  B.push(`- 结束状态：${status}`);
  B.push(`- 结束时间：${stamp()}`);
  B.push(`- 额度记账：${meter ? meter.shown : '—'}`);
  B.push(`- 模型：${slot.model || '默认'}`);
  if (String(slot.model_intensity || '').trim()) B.push(`- 模型使用强度：${String(slot.model_intensity).trim()}（在模型/强度选择器里设置；没有这一档就就近选偏低的一档并在回执里说明）`);
  if (slot.subtask) B.push(`- 本轮负责：${slot.subtask}`);
  if (slot.deliverable) {
    const p = path.join(OUT, slot.deliverable);
    B.push(`- 应产出：\`${slot.deliverable}\` → ${fs.existsSync(p) ? '已找到 ✓' : '**未找到（需下游补）**'}`);
  }
  B.push('');
  if (extra) { B.push('## 判定依据'); B.push(extra); B.push(''); }
  // 回执是比 stdout 更可靠的来源：GUI 型智能体没有可解析的输出，只有它自己写的这几行
  if (receipt) {
    B.push('## 它自己报的');
    B.push('');
    if (receipt.summary) B.push(`- 一句话总结：${receipt.summary}`);
    if (receipt.question) B.push(`- 它在问：${receipt.question}`);
    if (receipt.reason) B.push(`- 它要求人来定：${receipt.reason}`);
    if (Array.isArray(receipt.files) && receipt.files.length) B.push(`- 声称产出：${receipt.files.join(', ')}`);
    B.push(`- 回执类型：\`${receipt.type}\`${receipt.outcome ? ' / outcome=`' + receipt.outcome + '`' : ''}`);
    B.push('');
  }
  /* v3.9 接管现状：回执三字段优先，其次智能体自写段；第二棒起缺了要标出来 */
  B.push('## 接管现状（v3.9）');
  if (receipt && (receipt.prev_done || receipt.prev_todo || receipt.next_do)) {
    B.push(`- 上一棒已完成：${receipt.prev_done || '（未报）'}`);
    B.push(`- 上一棒未完成：${receipt.prev_todo || '（未报）'}`);
    B.push(`- 我接着做什么：${receipt.next_do || '（未报）'}`);
  } else if (agentStat) {
    B.push(agentStat.replace(/^##\s*接管现状[^\n]*\n?/, ''));
  } else if (slot.idx > 1) {
    B.push('（回执未报接管现状三行 —— 接管纪律缺项，报告会标 ⚠）');
  } else {
    B.push('（第一棒，无上一棒；应有开工现状三行）');
  }
  B.push('');
  if (agentBody) {
    B.push('## 智能体自写的交接摘要（原样保留）');
    B.push('');
    B.push(agentBody);
    B.push('');
  }
  B.push('## 末尾输出（原样截取）');
  B.push('```');
  B.push((tail || (receipt && receipt.summary ? '（无终端输出；以它自己写的回执为准，见上一节）' : '（无输出）')).slice(-4000));
  B.push('```');
  fs.writeFileSync(f, B.join('\n'), 'utf8');
  return f;
}
function appendAlert(text) {
  try { fs.appendFileSync(ALERT, `[${stamp()}] ${text}\n`, 'utf8'); } catch (e) { }
}

/* ==================== v3.8：需要「动手」的事 ====================
   程序监控（--watch）零 token，但它做不了界面操作：打开软件、新建任务、选模型、粘贴指令。
   这类事统一记进 hands-required.md（带时间戳），由人工或 --watch 操作进程照做；
   操作进程只在「需要动手」时才被调用，平时不消耗 token。 */
const HANDS = path.join(HOST, 'hands-required.md');
function writeHandsRequired(lines) {
  try { fs.mkdirSync(HOST, { recursive: true }); } catch (e) { }
  const B = [`## ${stamp()} · 需要动手`];
  (lines || []).forEach(l => B.push(`- ${l}`));
  B.push('');
  try { fs.appendFileSync(HANDS, B.join('\n') + '\n', 'utf8'); } catch (e) { warn('hands-required 写入失败：' + e.message); }
  return HANDS;
}
function handsMtime() {
  try { return fs.statSync(HANDS).mtimeMs; } catch (e) { return 0; }
}

/* ==================== 公共看板（信息互通） ==================== */
function initBoard() {
  if (fs.existsSync(BOARD)) return;
  const B = [];
  B.push('# 任务看板 board.md');
  B.push('');
  B.push('> 所有位置共用的白板：开工前先扫一遍，收工前把你的进展写进来。');
  B.push('> 执行器每次位置切换会自动重写上半部分（机器维护），下半部分的「交接留言」是给你们写的，只追加不覆盖。');
  B.push('');
  B.push('## 总任务');
  B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
  B.push(`- 目标：${cfg.task.goal || '（未填）'}`);
  B.push('');
  B.push('## 当前位置状态（自动维护）');
  B.push('');
  B.push('（尚无记录）');
  B.push('');
  B.push('## 交接留言（人工/智能体追加）');
  B.push('');
  try { fs.writeFileSync(BOARD, B.join('\n'), 'utf8'); } catch (e) { }
}
function boardNote(text) {
  try { fs.appendFileSync(BOARD, `- [${stamp()}] ${text}\n`, 'utf8'); } catch (e) { }
}
function updateBoard() {
  // 重写"机器维护"段，保留「交接留言」之后的所有内容
  let tail = '';
  try {
    const cur = fs.readFileSync(BOARD, 'utf8');
    const i = cur.indexOf('## 交接留言');
    if (i >= 0) tail = cur.slice(i);
  } catch (e) { }
  const rows = Array.from(TASKS.values());
  const B = [];
  B.push('# 任务看板 board.md');
  B.push('');
  B.push('> 所有位置共用的白板：开工前先扫一遍，收工前把你的进展写进来。');
  B.push('> 上半部分由执行器自动维护，「交接留言」是给你们写的，只追加不覆盖。');
  B.push('');
  B.push('## 总任务');
  B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
  B.push(`- 目标：${cfg.task.goal || '（未填）'}`);
  B.push(`- 模式：接力（执行链严格串行 · 进程监控 --watch）`);
  B.push('');
  B.push(`## 当前位置状态（自动维护 · ${stamp()}）`);
  B.push('');
  if (!rows.length) B.push('（尚无记录）');
  else {
    B.push('| 位置 | 智能体 | 状态 | 负责 | 交接文件 |');
    B.push('|---|---|---|---|---|');
    rows.forEach(r => B.push(`| \`${r.key}\` | ${r.agent} | ${r.status} | ${(r.subtask || '—').replace(/\|/g, '/').slice(0, 40)} | ${r.handoff ? '`' + path.basename(r.handoff) + '`' : '—'} |`));
  }
  B.push('');
  B.push(tail || '## 交接留言（人工/智能体追加）\n');
  try { fs.writeFileSync(BOARD, B.join('\n'), 'utf8'); } catch (e) { }
}

/* ==================== 下一步（自驱动接力的锚点） ==================== */
function writeNextStep(nextSlot, note) {
  const B = [];
  B.push('# 下一步');
  B.push('');
  if (note) { B.push('> ' + String(note).replace(/\n/g, '\n> ')); B.push(''); }
  if (!nextSlot) {
    B.push('**全部位置已跑完。**');
    B.push('');
    B.push(`- 报告：\`${path.join(OUT, 'final-report.md')}\``);
    B.push(`- 看板：\`${BOARD}\``);
  } else {
    B.push(`下一位：\`${nextSlot.key}\`（${LANE_META[nextSlot.lane].label} 第 ${nextSlot.idx} 位）· ${nextSlot.agentName}`);
    B.push('');
    B.push('**要启动它，只跑这一条命令**（不要自己去做它的活）：');
    B.push('');
    B.push('```bat');
    B.push(continueCmd().replace('--step', `--slot ${nextSlot.idx}`));
    B.push('```');
    B.push('');
    B.push('或者继续单步（脚本会自动找下一位未完成的）：');
    B.push('');
    B.push('```bat');
    B.push(continueCmd());
    B.push('```');
  }
  B.push('');
  try { fs.writeFileSync(NEXTSTEP, B.join('\n'), 'utf8'); } catch (e) { }
}

/* ==================== 启动修复（人工/操作进程临时规划） ==================== */
function readRepair() {
  try { return JSON.parse(fs.readFileSync(REPAIR, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return {}; }
}
function resolvedLaunch(slot) {
  const r = readRepair();
  const e = r && r[slot.key];
  if (e && typeof e.launch === 'string' && e.launch.trim()) {
    log('repair_applied', { key: slot.key, launch: e.launch });
    dim(`${slot.key} 用 repair.json 里的修复方案启动（${e.why || 'repair.json'}）`);
    return { launch: e.launch, manual: false, from: 'repair.json' };
  }
  if (e && e.manual) return { launch: slot.launch, manual: true, from: 'repair.json' };
  return { launch: slot.launch, manual: false, from: 'config' };
}

/* ==================== 拉起前预检（P0） ====================
   本次测试的三类事故都能在这一步拦住：
   ① launch 含空格未加引号 → 被切成分片，spawn "D:\Program" ENOENT（同一错误空转 26 次）
   ② 登记的 exe 根本不存在 → 必然 fail（Codex 的 WindowsApps 路径已失效）
   ③ launch 依赖 PATH 里没有的命令 → ENOENT（opencode 不在 PATH）
   返回 [{id,msg,fix}]；空数组 = 通过。 */
function preflightSlot(slot, launchTpl) {
  const fails = [];
  const tpl = String(launchTpl || '').trim();
  if (!tpl) {
    fails.push({ id: 'LAUNCH-0', msg: 'launch 是空串，拉起必失败', fix: '补 launch；或把该位改成 kind=self/host' });
    return fails;
  }
  const toks = splitArgs(tpl);
  const first = toks[0] || '';
  const firstOk = !!first && (fs.existsSync(first) || !!whichBin(first));
  if (!firstOk && toks.length >= 2) {
    const joined = first + ' ' + toks[1];
    if (fs.existsSync(joined)) {
      fails.push({ id: 'LAUNCH-1', msg: `含空格未加引号：会被切成 "${first}"（spawn ENOENT）`, fix: `改成 "${joined}" …（整段路径加双引号）` });
    }
  }
  if (!firstOk && !fails.length) {
    fails.push({ id: 'LAUNCH-2', msg: `launch 首个 token "${first}" 既不是已存在文件、也不在 PATH`, fix: '写全路径（CLI 常不在 PATH 里）' });
  }
  if (slot.exe && !fs.existsSync(slot.exe)) {
    fails.push({ id: 'EXE-0', msg: `登记的 exe 不存在：${slot.exe}`, fix: '改指真实路径，或换成同类已装软件的 CLI' });
  }
  return fails;
}
function swapFirst(tpl, newFirst) {
  const i = tpl.indexOf(' ');
  return i < 0 ? newFirst : newFirst + tpl.slice(i);
}
// 机械探测：不问模型、不烧额度，先试几种最常见的"打不开"原因
function probeLaunch(slot, launchTpl) {
  const attempts = [];
  const tpl = String(launchTpl || '');
  const first = (splitArgs(tpl)[0] || '');
  if (!first) return attempts;

  // 1) 忘了写 node 就跑 .js
  if (/\.(js|mjs|cjs)$/i.test(first)) {
    attempts.push({ how: '前面补 node（像是漏了解释器）', launch: swapFirst(tpl, 'node ' + first) });
  }
  // 2) 只写了文件名，靠 PATH 找
  const base = path.basename(first);
  const bare = base.replace(/\.(exe|cmd|bat)$/i, '');
  if (!path.isAbsolute(first) && base === first) {
    try {
      const w = spawnSync('where', [bare], { encoding: 'utf8', windowsHide: true });
      const hit = (w.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
      if (w.status === 0 && hit) attempts.push({ how: `PATH 里找到 ${hit}`, launch: swapFirst(tpl, `"${hit}"`) });
      const w2 = spawnSync('where', [bare + '.cmd'], { encoding: 'utf8', windowsHide: true });
      const hit2 = (w2.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
      if (w2.status === 0 && hit2) attempts.push({ how: `PATH 里找到 ${hit2}`, launch: swapFirst(tpl, `"${hit2}"`) });
    } catch (e) { }
  }
  // 3) 命令里根本没指向登记的程序（GUI 兜底由 tryOpenGui 负责，这里只在能带参数时替换）
  return attempts;
}

function writeRepairRequest(slot, reason, attempts) {
  const f = path.join(HOST, `repair-${slot.key}.md`);
  const B = [];
  B.push(`# 启动失败 · 请人工/操作进程临时规划 · \`${slot.key}\` ${slot.agentName}`);
  B.push('');
  B.push(`- 位置：${LANE_META[slot.lane].label} 第 ${slot.idx} 位`);
  B.push(`- 原启动命令：\`${slot.launch || '（空）'}\``);
  if (slot.exe) B.push(`- 登记程序：\`${slot.exe}\`（${fs.existsSync(slot.exe) ? '存在' : '**不存在**'}）`);
  B.push(`- 失败原因：${reason || '未知'}`);
  B.push(`- 时间：${stamp()}`);
  B.push('');
  B.push('## 执行器已经自动试过的（都失败了）');
  if (!attempts.length) B.push('（没有可自动尝试的方案：命令为空，或程序不在 PATH / 登记路径里）');
  else attempts.forEach((a, i) => B.push(`${i + 1}. ${a.how} → \`${a.launch}\``));
  B.push('');
  B.push('## 请你（人工/操作进程）做决定');
  B.push('1. 如果知道正确的启动方式，把结论写进同目录的 `repair.json`（键就是位置编号）：');
  B.push('```json');
  B.push('{');
  B.push(`  "${slot.key}": { "launch": "正确的命令 {prompt_file}" },`);
  B.push(`  "_说明_${slot.key}": "为什么这么改"`);
  B.push('}');
  B.push('```');
  B.push('   `{prompt_file}` 会被换成本位的任务书路径；如果你的 CLI 不吃文件参数，改用 `{prompt}`（超长会自动走文件）。');
  B.push('2. 如果它只能人工点开，就写：');
  B.push('```json');
  B.push(`{ "${slot.key}": { "launch": "", "manual": true } }`);
  B.push('```');
  B.push('   然后在 `board.md` 的「交接留言」里写清：要打开哪个程序、把哪份任务书贴进去。');
  B.push('3. 写完后执行下面这条，执行器会读 `repair.json` 并重试这一位：');
  B.push('');
  B.push('```bat');
  B.push(continueCmd(slot.idx));
  B.push('```');
  B.push('');
  B.push('> 铁律：你不要自己去做这一位的活。你的职责是让它能跑起来。');
  try { fs.writeFileSync(f, B.join('\n'), 'utf8'); } catch (e) { }
  appendAlert(`启动失败：${slot.key}（${slot.agentName}）—— ${reason || '未知'}。修复请求已写 ${path.basename(f)}`);
  return f;
}

/* ==================== 命令行拼装 ==================== */
function splitArgs(s) {
  const out = []; let cur = ''; let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) { q = null; } else if (ch === '\\' && s[i + 1] === q) { cur += q; i++; } else cur += ch; }
    else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ' ') { if (cur) { out.push(cur); cur = ''; } }
    else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
/* 模型覆盖：默认「不碰」——不选模型就完全按软件自己的默认模型跑（用户要的就是这个）。
   只有显式选了模型、且这一位是走命令行的（一次性 argv 或常驻 pty），才往启动命令里补一个 --model。
   界面位补不进去：那种软件的模型只能在界面里选，所以 takeover-<key>.txt 会把「选哪个模型」写成一句话，
   由执行它的人在开工前点一下。 */
const MODEL_FLAGS = { 'claude-code': '--model', 'codex': '--model', 'opencode': '--model', 'hermes': '--model' };
/* 子命令型 CLI：--model 必须挂在子命令后面（opencode run -m …、codex exec -m …）。
   插到顶层就是未知选项——实测 opencode-cli 顶层 --model 直接打 usage 退出。 */
const MODEL_AFTER = { 'opencode': 'run', 'codex': 'exec' };
/* 在原始字符串里找第 n 个 token 结束的位置（带引号的路径当整体算），返回插入下标；找不到=-1。
   为什么不用正则 ^\S+：exe 全路径带空格+引号时 \S+ 会碎掉。 */
function tokenEndIndex(s, n) {
  let i = 0, tok = 0, cur = false, q = null;
  while (i < s.length) {
    const ch = s[i];
    if (q) { if (ch === q) q = null; else if (ch === '\\' && s[i + 1] === q) i++; }
    else if (ch === '"' || ch === "'") { q = ch; cur = true; }
    else if (ch === ' ') { if (cur) { cur = false; tok++; if (tok === n) return i; } }
    else cur = true;
    i++;
  }
  if (cur) { tok++; if (tok === n) return i; }
  return -1;
}
function insertAfterToken(t, n, insertText) {
  const i = tokenEndIndex(t, n);
  return i < 0 ? t : t.slice(0, i) + insertText + t.slice(i);
}
function launchWithModel(slot, tpl) {
  const t = tpl || '';
  const cmdChannel = slot.headless || slot.session === 'interactive';   // 常驻会话同样是命令行，也该带模型
  if (!slot.model || !cmdChannel) return t;
  if (/(^|\s)(--model|-m)(\s|=)/.test(t)) return t;             // 模板自己已经指定了模型
  const flag = MODEL_FLAGS[slot.agentId] || '--model';
  const piece = ' ' + flag + ' "' + slot.model + '"';
  const toks = splitArgs(t);
  /* ① 子命令型：opencode run … / codex exec … → --model 插在子命令后面 */
  const after = MODEL_AFTER[slot.agentId];
  if (after && (toks[1] || '').toLowerCase() === after) return insertAfterToken(t, 2, piece);
  /* ② 解释器启动（node "x.js" … / python x.py …）→ --model 是**脚本**的参数，插在脚本路径后面。
     解释器判断要看「文件名」而不是整段路径：修复探测会把 node 换成绝对路径。 */
  const interpBase = String(toks[0] || '').split(/[\\/]/).pop().replace(/["']/g, '');
  if (/^(node|node\.exe|python3?|python\.exe|py|py\.exe)$/i.test(interpBase)) return insertAfterToken(t, 2, piece);
  /* ③ 普通程序（claude -p "..."）→ 插在程序名后面。
     不能插在 -p 后面：-p 本身就吃下一个参数，插在那会把 --model 当成 prompt 的值。 */
  return insertAfterToken(t, 1, piece);
}
function buildArgs(tpl, promptText, promptFile) {
  // 关键顺序：先按模板分词（占位符本身不含空格，安全），再把占位符替换成内容。
  // 若先替换后分词，含空格的 prompt 会被拆成几十个参数 —— 最容易踩的坑。
  const useFile = promptText.length > 5000 || tpl.includes('{prompt_file}');
  const payload = useFile ? promptFile : promptText.replace(/\r?\n/g, ' ').replace(/"/g, "'");
  let tokens = splitArgs(tpl);
  const hadPlaceholder = tokens.some(t => t.indexOf('{prompt') >= 0);
  tokens = tokens.map(t => t.split('{prompt_file}').join(promptFile).split('{prompt}').join(payload));
  if (!tokens.length) return { argv: [], stdin: null, useFile };
  if (!hadPlaceholder) return { argv: tokens, stdin: promptText, useFile };
  return { argv: tokens, stdin: null, useFile };
}

/* ==================== 可见窗口 ====================
   规矩（用户定的）：所有用到的智能体软件都要打开界面显示给用户。
   命令行位的进程被 stdio 管道接管，本身没有窗口 —— 不能让它悄悄在后台干活。
   做法：另开一个「实况窗口」（标题「接力 r01 · 名称」），用 PowerShell
   Get-Content -Wait 实时滚动它的输出日志；任务书注入 / 回执 / 答复照旧走管道，
   自动化一点不受影响。日志路径经环境变量传进去，躲开 cmd/PS 双层引号转义。
   界面位（gui/manual）本来就开真软件的窗口，不归这里管。 */
function openLiveWindow(slot) {
  if (!cfg.show_windows || DRY) return;
  try {
    const logFile = path.join(HOST, `output-${slot.key}.log`);
    const title = `接力 ${slot.key} · ${slot.agentName}`;
    /* 标题不加引号交给 node 自动加：手动写 "title" 会被 node 转义成 \" 破坏 start 的标题解析。
       日志路径经环境变量 RELAY_LIVE_LOG 传给 PowerShell，躲开 cmd/PS 双层引号转义。 */
    spawn(process.env.ComSpec || 'cmd.exe',
      ['/c', 'start', title, '/D', OUT,
        'powershell', '-NoProfile', '-Command',
        'Get-Content -LiteralPath $env:RELAY_LIVE_LOG -Wait'],
      { cwd: OUT, detached: true, stdio: 'ignore', windowsHide: false,
        env: Object.assign({}, process.env, { RELAY_LIVE_LOG: logFile }) }).unref();
    ok(`${slot.key} 已开实况窗口（标题「${title}」），实时显示它的输出——别关它`);
    log('live_window', { key: slot.key, title });
  } catch (e) {
    warn(`${slot.key} 实况窗口没开成（不影响执行）：${e.message}`);
  }
}

/* ==================== 单任务执行 ==================== */
function runSlot(slot, promptText, opts) {
  opts = opts || {};
  return new Promise(resolve => {
    // 记下开跑前的回执最大行号：只认本轮新写的，避免把上一轮的回执算到这一次头上
    const baseLine = inboxMaxLine(slot.key);
    const promptFile = path.join(HOST, `prompt-${slot.key}.md`);
    fs.writeFileSync(promptFile, promptText, 'utf8');
    // 答复已经写进任务书了，这时才算"送达"；不标记的话下一轮会重复注入
    answerConsumeAll(slot.key);
    const meter = new Meter(slot.budget, slot.unit);
    const outLog = path.join(HOST, `output-${slot.key}.log`);
    const appendLog = !!(opts.resume && fs.existsSync(outLog) && fs.statSync(outLog).size > 0);
    const ws = fs.createWriteStream(outLog, { flags: appendLog ? 'a' : 'w' });
    if (appendLog) {
      ws.write(`\n\n==================== 续跑/换模型新轮次 · ${stamp()} ====================\n\n`);
    }

    const { argv: av, stdin, useFile } = buildArgs(launchWithModel(slot, slot.launch || ''), promptText, promptFile);
    if (!av.length) {
      ws.end();
      resolve({ status: 'fail', reason: '启动命令为空', meter, tail: '' });
      return;
    }
    log('task_start', { key: slot.key, lane: slot.lane, agent: slot.agentName, argv: av, useFile, budget: slot.budget, unit: slot.unit });
    if (!DRY) EXTERNAL_RUNS++;
    say(`▸ ${slot.key} 启动：${slot.agentName}${slot.model ? ' / ' + slot.model : ''}${slot.budget ? ' / 上限 ' + slot.budget + ' ' + slot.unit : ''}`);

    if (DRY) {
      const shown = [av[0], ...av.slice(1).map(a => a.length > 60 ? a.slice(0, 57) + '…' : a)].join(' ');
      ok(`  [dry-run] ${slot.key} argv[${av.length}]：${shown}`);
      ws.end();
      resolve({ status: 'dry', meter, tail: '' });
      return;
    }
    openLiveWindow(slot);   // 所有用到的软件都要开界面显示给用户（命令行位=实况窗口）

    const isCmd = /\.(cmd|bat)$/i.test(av[0]);
    let child;
    try {
      child = isCmd
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/c', ...av], { cwd: OUT, windowsHide: true })
        : spawn(av[0], av.slice(1), { cwd: OUT, windowsHide: true });
      ACTIVE_CHILDREN.add(child);
      if (child.pid) registerPid({ key: slot.key, role: slot.lane, pid: child.pid, processName: path.basename(av[0]), exe: av[0] });
    } catch (e) {
      ws.end();
      resolve({ status: 'fail', reason: 'spawn 异常: ' + e.message, meter, tail: '' });
      return;
    }

    let tail = '';
    let killed = false;
    /* v3.8 监控规则 R5：进程活着但长时间没有任何输出 → 判卡死（stall_min 分钟，0 = 关闭）。
       v3.9 状态规则：命中 blocked（登录菜单/主题选择器/权限弹窗等）→ 立即结束并唤人，不干等 stall_min；
       启动宽限 START_GRACE_MS 内的无输出不算卡死。判卡死后按 fail 处理：有换模型候选就换模型重跑同一位，否则交给下一位。 */
    const stallMin = opts.stallMin != null ? opts.stallMin : cfg.watch.stall_min;
    const tStart = Date.now();
    let lastOut = Date.now();
    let stallKilled = false;
    let blockedHit = null;
    const stallTimer = setInterval(() => {
      if (killed || stallKilled || child.exitCode !== null) return;
      const hit = matchStateRules(tail, slot.agentName);
      if (hit && hit.state === 'blocked') {
        stallKilled = true;
        blockedHit = hit;
        warn(`${slot.key} 状态规则命中 blocked（${hit.id}）：${hit.reason}——结束该进程并唤人动手`);
        log('state_blocked', { key: slot.key, rule: hit.id, reason: hit.reason });
        writeHandsRequired([
          `${slot.key}（${slot.agentName}）被挡住了：${hit.reason}（状态规则 ${hit.id}）`,
          `动作：到 ${slot.agentName} 界面处理它（点掉弹窗 / 完成登录 / 关掉菜单），再重新拉起这一位（--slot ${slot.idx} 或 --continue）`,
        ]);
        appendAlert(`${slot.key}（${slot.agentName}）状态规则命中 ${hit.id}：${hit.reason}，已结束该进程并写入 hands-required.md`);
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
        return;
      }
      if (stallMin <= 0) return;
      if (Date.now() - tStart < START_GRACE_MS) return;
      if (Date.now() - lastOut < stallMin * 60000) return;
      stallKilled = true;
      warn(`${slot.key} 连续 ${stallMin} 分钟没有任何输出，判卡死，结束该进程`);
      log('stall_kill', { key: slot.key, stall_min: stallMin });
      try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, 20000);
    const hardTimer = opts.timeoutMin ? setTimeout(() => {
      if (child.exitCode !== null) return;
      killed = true;
      warn(`${slot.key} 超过 ${opts.timeoutMin} 分钟，强制结束`);
      try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, opts.timeoutMin * 60000) : null;

    let limitTriggered = false;
    let stopTaskPromise = null;
    const timer = setInterval(() => {
      if (killed) return;
      if (meter.hit()) {
        killed = true;
        limitTriggered = true;
        warn(`${slot.key} 达到设定额度上限（${meter.shown}）→ 调用停止智能体任务进程并强制接力（与当前任务进度无关）`);
        log('limit_hit', { key: slot.key, meter: meter.shown, action: cfg.handoff.limit_action });
        stopTaskPromise = stopSlotTaskProcess(slot, 'quota_limit:' + meter.shown).catch(() => null);
        if (cfg.handoff.limit_action === 'graceful') {
          try { child.stdin && child.stdin.end('已达到设定额度上限，请立即停止当前任务并交接。\n'); } catch (e) { }
          setTimeout(() => { if (child.exitCode === null) try { child.kill('SIGINT'); } catch (e) { } }, 15000);
        } else {
          try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
        }
      }
    }, 2000);

    const onData = buf => {
      const s = buf.toString('utf8');
      lastOut = Date.now();
      tail = (tail + s).slice(-20000);
      ws.write(s);
      const n = parseTokens(s);
      if (n) meter.addTokens(n);
    };
    child.stdout && child.stdout.on('data', onData);
    child.stderr && child.stderr.on('data', onData);

    const finish = (status, reason, forceLimit) => {
      clearInterval(timer);
      if (hardTimer) clearTimeout(hardTimer);
      ws.end();
      // 先看回执，再决定这次算成功还是失败 —— 但若已触达设定额度上限（forceLimit），一律按 limit 接力，与任务进度/质量无关
      const st = receiptSettle(slot, baseLine, status, reason);
      if (st.status !== status) {
        dim(`${slot.key} 结算按回执修正：进程 ${status} → ${st.status}`);
      }
      if (forceLimit) {
        st.status = 'limit';
        st.reason = reason || `达到设定额度上限（${meter.shown}），已停止智能体任务并强制接力`;
        if (st.receipt && typeof st.receipt === 'object') {
          st.receipt = Object.assign({}, st.receipt, {
            limit_hit: true,
            quota_exhausted: true,
            task_complete: false,
          });
        } else {
          st.receipt = {
            type: 'done',
            outcome: 'limit',
            limit_hit: true,
            quota_exhausted: true,
            task_complete: false,
          };
        }
      }
      /* v3.9 状态规则 failed（如 shell 报「命令没找到」）：正常退出但 agent 根本没起来 → 没回执就不算 done */
      if (!forceLimit && st.receiptKind === 'none' && st.status === 'done') {
        const hitF = matchStateRules(tail, slot.agentName);
        if (hitF && hitF.state === 'failed') {
          st.status = 'fail';
          st.reason = '状态规则：' + hitF.reason;
          dim(`${slot.key} 状态规则修正：done → fail（${hitF.id}）`);
        }
      }
      if (!forceLimit && (st.receiptKind === 'ask' || st.receiptKind === 'escalation')) {
        const f2 = writeNeedsHuman(slot, st.receiptKind, st.receipt);
        warn(`${slot.key} 要求协作者拿主意，已记入 ${path.basename(f2)}`);
      } else if (!forceLimit && st.receiptKind === 'none' && st.status === 'done') {
        warn(`${slot.key} 没写回执 —— 无法确认它是真做完还是中途退出，产物请人工核一眼`);
      }
      const q = quotaInfo(slot, { tail, receipt: st.receipt });   // v3.9 额度语义
      const qLine = quotaLine(q);
      const f = writeHandoff(slot, st.status, meter, tail,
        (st.reason || (st.status === 'done' ? '正常退出' : '')) + (qLine ? '\n' + qLine : ''), st.receipt);
      log('task_end', { key: slot.key, status: st.status, procStatus: status, receipt: st.receiptKind, meter: meter.shown, quota: q || undefined });
      resolve({
        status: st.status, meter, tail, handoff: f,
        reason: st.reason || '',
        receipt: st.receipt || null,
        receiptKind: st.receiptKind || 'none',
        quota: q || null
      });
    };

    child.on('error', e => { ACTIVE_CHILDREN.delete(child); finish('fail', '进程错误: ' + e.message, false); });

    child.on('close', async code => {
      ACTIVE_CHILDREN.delete(child);
      if (stallTimer) clearInterval(stallTimer);
      const isLimit = limitTriggered || killed || LIMIT_HINTS.test(tail);
      let status = code === 0 ? 'done' : (isLimit ? 'limit' : 'fail');
      if (killed) status = isLimit ? 'limit' : 'fail';
      if (stallKilled) status = 'fail';
      if (limitTriggered || (status === 'limit' && !stopTaskPromise)) {
        try {
          if (stopTaskPromise) await Promise.race([stopTaskPromise, new Promise(r => setTimeout(r, 8000))]);
          else await Promise.race([stopSlotTaskProcess(slot, 'quota_limit:' + meter.shown), new Promise(r => setTimeout(r, 8000))]);
        } catch (e) { }
      }
      const tag = stallKilled
        ? (blockedHit ? `状态规则命中 blocked（${blockedHit.id}）：${blockedHit.reason}` : `连续 ${stallMin} 分钟无输出，判卡死并结束`)
        : killed
          ? (status === 'limit' ? '触达额度上限' : '被强制结束')
          : (code !== 0 ? `退出码 ${code}` : '正常退出');
      ok(`${slot.key} 结束：${status}（${meter ? meter.shown : ''}）`);
      finish(status, tag, limitTriggered);
    });

    if (stdin) { try { child.stdin.write(stdin); child.stdin.end(); } catch (e) { } }
  });
}


/* ==================== 常驻会话（B 档） ====================
   一次性进程（claude -p / hermes -z）跑完就死，没法追问。
   常驻会话保持 stdin 开着：先投任务书，然后等它写回执；
   它写 ask 就当场把答复写回去，它写 done 才收工。
   判"它说完了"用「输出静默」而不是 sleep —— 有输出就说明还在干活。 */
const SESSION_QUIET_MS = Number(process.env.RELAY_QUIET_MS) || 20000;
const SESSION_MAX_MS = Number(process.env.RELAY_SESSION_MAX_MS) || 40 * 60 * 1000;
const SESSION_POLL_MS = Number(process.env.RELAY_POLL_MS) || 500;
/* 它提问后，先在原地等这么久看有没有人回答（另一个终端里 --answer）。
   流程：worker 结束 turn → 协调者回答 → 唤醒 worker，这里靠轮询 answers.json 实现。 */
const ANSWER_WAIT_MS = process.env.RELAY_ANSWER_WAIT_MS !== undefined
  ? Number(process.env.RELAY_ANSWER_WAIT_MS)
  : 60000;

function sleepMs(ms) { return new Promise(r => setTimeout(r, ms)); }

/* 取一条排队中的答复但不消费（会话里答完才标记已用） */
function answerPeekQueued(key) {
  const a = answersRead();
  const l = (a[key] || []).filter(x => !x.consumed);
  return l.length ? l[0] : null;
}
function answerConsumeOne(key) {
  const a = answersRead();
  const l = (a[key] || []).find(x => !x.consumed);
  if (!l) return null;
  l.consumed = true;
  answersWrite(a);
  return l.a;
}

/* 等回执：拿到 done/escalation/ask 就返回；进程死了返回 exited；
   长时间没输出返回 silent；总超时返回 timeout。 */
function waitForReceipt(slot, fromLine, sess) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      let msgs = [];
      try { msgs = inboxReadAll(slot.key).filter(m => m._line > fromLine); } catch (e) { }
      const done = msgs.filter(m => m.type === 'done').pop();
      const esc = msgs.filter(m => m.type === 'escalation').pop();
      const ask = msgs.filter(m => m.type === 'ask').pop();
      if (done) return resolve({ kind: 'done', msg: done });
      if (esc) return resolve({ kind: 'escalation', msg: esc });
      if (ask) return resolve({ kind: 'ask', msg: ask });
      if (sess.exited) return resolve({ kind: 'exited' });
      const now = Date.now();
      if (now - t0 > SESSION_MAX_MS) return resolve({ kind: 'timeout' });
      if (now - sess.lastOutputAt > SESSION_QUIET_MS) return resolve({ kind: 'silent' });
      setTimeout(tick, SESSION_POLL_MS);
    };
    tick();
  });
}


function runSlotSession(slot, promptText, opts) {
  opts = opts || {};
  return new Promise(resolve => {
    const promptFile = path.join(HOST, `prompt-${slot.key}.md`);
    fs.writeFileSync(promptFile, promptText, 'utf8');
    // 生成任务书时已排进去的答复算送达；会话运行期间新加的答复留给下面现场注入
    answerConsumeAll(slot.key);
    const baseLine = inboxMaxLine(slot.key);
    const meter = new Meter(slot.budget, slot.unit);
    const outLog = path.join(HOST, `output-${slot.key}.log`);
    const ws = fs.createWriteStream(outLog, { flags: 'a' });

    // 常驻模式下整份任务书走 stdin；{prompt_file} 是路径，保留（agent 可以自己再读一遍），{prompt} 内联文本去掉
    let tpl = launchWithModel(slot, slot.launch || '');
    if (/\{prompt\}/.test(tpl)) {
      dim(`${slot.key} 常驻模式：模板里的 {prompt} 不生效，任务书改为写入 stdin`);
    }
    tpl = tpl.split('{prompt_file}').join(promptFile).replace(/\{prompt\}/g, '').trim();
    const av = splitArgs(tpl);
    if (!av.length) {
      ws.end();
      resolve({ status: 'fail', reason: '常驻模式的启动命令为空', meter, tail: '', receiptKind: 'none' });
      return;
    }
    if (DRY) {
      ok(`  [dry-run] ${slot.key} 常驻会话：${av.join(' ')}（任务书写 stdin）`);
      ws.end();
      resolve({ status: 'dry', meter, tail: '', receiptKind: 'none' });
      return;
    }
    openLiveWindow(slot);   // 常驻会话同样要开界面显示给用户

    say(`▸ ${slot.key} 启动常驻会话：${slot.agentName}${slot.model ? ' / ' + slot.model : ''}`);
    if (!DRY) EXTERNAL_RUNS++;
    log('session_start', { key: slot.key, argv: av });

    let child;
    try {
      const isCmd = /\.(cmd|bat)$/i.test(av[0]);
      child = isCmd
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/c', ...av], { cwd: OUT, windowsHide: true })
        : spawn(av[0], av.slice(1), { cwd: OUT, windowsHide: true });
      ACTIVE_CHILDREN.add(child);
      if (child.pid) registerPid({ key: slot.key, role: slot.lane, pid: child.pid, processName: path.basename(av[0]), exe: av[0], persistent: true });
    } catch (e) {
      ws.end();
      resolve({ status: 'fail', reason: 'spawn 异常: ' + e.message, meter, tail: '', receiptKind: 'none' });
      return;
    }

    const sess = { lastOutputAt: Date.now(), exited: false };
    let tail = '';
    const onData = buf => {
      const s = buf.toString('utf8');
      tail = (tail + s).slice(-20000);
      sess.lastOutputAt = Date.now();
      ws.write(s);
      const n = parseTokens(s);
      if (n) meter.addTokens(n);
    };
    child.stdout && child.stdout.on('data', onData);
    child.stderr && child.stderr.on('data', onData);

    let finished = false;
    const done = (status, reason, receipt, kind) => {
      if (finished) return;
      finished = true;
      try { ws.end(); } catch (e) { }
      try { child.stdin && child.stdin.end(); } catch (e) { }
      setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGINT'); } catch (e) { } }, 1500);
      const f = writeHandoff(slot, status, meter, tail, reason, receipt);
      log('session_end', { key: slot.key, status, kind, meter: meter.shown });
      resolve({ status, meter, tail, handoff: f, reason: reason || '', receipt: receipt || null, receiptKind: kind || 'none' });
    };

    child.on('error', e => { ACTIVE_CHILDREN.delete(child); done('fail', '进程错误: ' + e.message, null, 'none'); });
    child.on('close', code => { ACTIVE_CHILDREN.delete(child); sess.exited = true; sess.exitCode = code; });

    // 先把任务书投进去
    try { child.stdin.write(promptText + '\n'); } catch (e) {
      done('fail', '写入任务书失败：' + e.message, null, 'none');
      return;
    }

    (async () => {
      let from = baseLine;
      let nudged = false;
      let rounds = 0;
      const MAX_ROUNDS = 12;
      while (!finished) {
        rounds++;
        if (rounds > MAX_ROUNDS) { done('fail', `会话来回超过 ${MAX_ROUNDS} 轮，止损`, null, 'none'); return; }
        const w = await waitForReceipt(slot, from, sess);

        if (w.kind === 'done') {
          const outc = String(w.msg.outcome || '').toLowerCase();
          done(outc === 'failed' ? 'fail' : 'done',
            `回执 done/${outc || '未写outcome'}：${briefText(w.msg.summary)}`, w.msg, 'done');
          return;
        }
        if (w.kind === 'escalation') {
          writeNeedsHuman(slot, 'escalation', w.msg);
          done('escalation', `回执 escalation：${briefText(w.msg.reason)}`, w.msg, 'escalation');
          return;
        }
        if (w.kind === 'ask') {
          from = w.msg._line;
          // 有人已经用 --answer 排了答复 → 当场写回去，接着干
          let queued = answerPeekQueued(slot.key);
          if (!queued && ANSWER_WAIT_MS > 0) {
            // 没人答就先留在原地等 —— 人可能在另一个终端里回
            warn(`${slot.key} 提问：「${briefText(w.msg.question, 60)}」`);
            say(`  等 ${Math.round(ANSWER_WAIT_MS / 1000)} 秒；要回答就另开一个终端执行：`);
            say(`  node orchestrator.js --config "${path.resolve(CONFIG)}" --answer ${slot.key}="你的答复"`);
            const until = Date.now() + ANSWER_WAIT_MS;
            while (Date.now() < until && !finished) {
              await sleepMs(1000);
              queued = answerPeekQueued(slot.key);
              if (queued) break;
            }
          }
          if (queued) {
            const a = answerConsumeOne(slot.key);
            ok(`${slot.key} 收到答复，写回会话继续`);
            try { child.stdin.write(String(a) + '\n'); } catch (e) {
              done('fail', '写回答复失败：' + e.message, w.msg, 'ask');
              return;
            }
            sess.lastOutputAt = Date.now();
            continue;
          }
          // 等不到人 → 停下来记录，别自己猜
          writeNeedsHuman(slot, 'ask', w.msg);
          done('ask', `回执 ask：${briefText(w.msg.question)}`, w.msg, 'ask');
          return;
        }
        if (w.kind === 'exited') {
          // 进程自己走了，再看一眼有没有刚落地的回执
          const late = inboxReadAll(slot.key).filter(m => m._line > from);
          const d = late.filter(m => m.type === 'done').pop();
          if (d) {
            const outc = String(d.outcome || '').toLowerCase();
            done(outc === 'failed' ? 'fail' : 'done', `回执 done/${outc}（进程随后退出，码 ${sess.exitCode}）`, d, 'done');
          } else {
            done(sess.exitCode === 0 ? 'done' : 'fail',
              `进程退出（码 ${sess.exitCode}），没写回执`, null, 'none');
          }
          return;
        }
        if (w.kind === 'silent') {
          if (!nudged) {
            nudged = true;
            warn(`${slot.key} 静默 ${Math.round(SESSION_QUIET_MS / 1000)} 秒没动静，催它写回执`);
            try { child.stdin.write('做完请按任务书最开头的要求，把回执追加到 inbox 里再结束；卡住就写 ask。\n'); } catch (e) { }
            sess.lastOutputAt = Date.now();
            continue;
          }
          done('fail', `静默超时（${Math.round(SESSION_QUIET_MS / 1000)} 秒无输出、无回执）`, null, 'none');
          return;
        }
        if (w.kind === 'timeout') {
          done('fail', `会话总时长超过 ${Math.round(SESSION_MAX_MS / 60000)} 分钟，强制收工`, null, 'none');
          return;
        }
      }
    })().catch(e => done('fail', '会话异常：' + (e && e.message), null, 'none'));
  });
}


/* ==================== 人工 / 本机位 ==================== */
function waitEnter(question) {
  if (YES) { dim('--yes：跳过人工确认'); return Promise.resolve('go'); }
  /* P0：非交互环境下 readline 会永久挂住整条链（本次测试首跑挂了 7 分钟）。
     --non-interactive 或 stdin 不是 TTY 时，一律不阻塞，返回 pending 由调用方记 host_pending。 */
  if (NONINT || !process.stdin.isTTY) {
    dim('非交互环境：不等待人工确认，该位置记 host_pending');
    return Promise.resolve('pending');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(res => rl.question(question, a => { rl.close(); res((a || 'go').trim().toLowerCase()); }));
}

async function runHost(slot, promptText) {
  const f = path.join(HOST, `task-${slot.key}.md`);
  fs.writeFileSync(f, promptText, 'utf8');
  console.log('\n' + '─'.repeat(70));
  warn(`${slot.key} 的智能体是 WorkBuddy 本机（调度者自己）—— 不另起进程，改由你把它交给 WorkBuddy 执行。`);
  say(`任务书：${f}`);
  say(`项目目录：${WORKDIR}`);
  console.log('─'.repeat(70) + '\n');
  if (DRY) { ok('  [dry-run] 这里会写出任务书并等你转交'); return { status: 'dry' }; }
  if (YES) {
    appendAlert(`${slot.key}（WorkBuddy 本机位）本次未执行：--yes 模式下无法转交，任务书见 ${f}`);
    warn(`${slot.key} 标记为 host_pending —— 报告里会列为待人工执行`);
    return { status: 'host_pending', handoff: writeHandoff(slot, 'host_pending', new Meter(slot.budget, slot.unit), '（本机位，未由脚本执行）', 'WorkBuddy 本机位，需人工转交') };
  }
  const a = await waitEnter(`[${slot.key}] 把它交给 WorkBuddy 跑完，然后回车；输入 skip 跳过：`);
  if (a === 'pending') {
    warn(`${slot.key} 非交互模式：任务书已就绪，标记 host_pending（不算失败、不占 skip 配额）`);
    return { status: 'host_pending', reason: '非交互模式未转交', handoff: writeHandoff(slot, 'host_pending', new Meter(slot.budget, slot.unit), '（本机位，供人工转交，非交互模式未执行）', `任务书：${path.basename(f)}`) };
  }
  if (a === 'skip') return { status: 'skip', handoff: writeHandoff(slot, 'skip', new Meter(slot.budget, slot.unit), '用户手动跳过', '人工跳过') };
  return { status: 'done', handoff: writeHandoff(slot, 'done', new Meter(slot.budget, slot.unit), '（人工转交，输出未捕获）', '人工确认完成') };
}

/* ==================== 自动注入（界面位） ====================
   pywinauto（uia）负责：没开就拉起 exe → 等窗口 → 找输入框 → 剪贴板粘贴 → 回车。
   找不到唯一输入框就拒绝并列出候选 —— 不硬猜，猜错会把话术写进语义不对的框（实测教训）。
   检索做法借自本机 agent-auto-signin（pywinauto Desktop(backend="uia") 已长期实测）。 */
const INJECT_GUI = path.join(__dirname, 'inject-gui.py');
let INJECT_PY_CACHE = '';
/* v3.8.2 桌面软件自动操作预设：按软件名给出「新建任务 / 模型选择器 / 发送按钮 / 授权方式」在界面里的名字。
   名字来自用界面自动化只读探测控件树的结果（2026-12-14 实测 MiniMax Code），不是猜的。
   软件改版后按钮名变了 → 在 relay-config.json 该位用 gui_new_task 等字段覆盖。 */
const GUI_PRESETS = {
  'MiniMax Code': {
    process: 'MiniMax Code.exe', cdp_port: 9229, new_task: '新建任务',
    model_button: 'class:mavis-model-selector-trigger', models: ['M4', 'DeepSeek-Flash', 'M3.1-Flash', 'M3'],
    send_button: '发送消息', permission: '始终授权',
  },
  /* v3.13（2026-12-31 实测）四款新软件。控件名来自 --dump-tree / CDP 只读探测。 */
  'PhanthyWork': {
    process: 'PhanthyWork.exe', new_task: '新建任务',
    /* 模型按钮名随当前模型变（如「Phai-A1 expand_more」）→ 用正则全匹配 expand_more 结尾 */
    model_button: '.*expand_more',
    models: ['Phai-A1', 'Phanthy-fast', 'Phanthy-pro', 'Phanthy-ultra', 'Phano-6.3a', 'Phano-6.2s', 'Phana-5.6s', 'kimi-k3', 'glm-5.4', 'deepseek-v4.1-flash-1214'],
    send_button: '运行', permission: '允许完全访问',
    /* 强度=设置里的「推理强度」四档；菜单项名按中文档匹配 */
    intensity_button: '.*expand_more',
    intensities: { low: '低', medium: '中', high: '高', xhigh: '高', max: '最大' },
  },
  'Capy': {
    process: 'Capy.exe', cdp_port: 9333, new_task: 'New thread',
    /* 模型按钮 aria="Model: <模型> <强度>"，名字随选中项变 → 正则 */
    model_button: 'Model:.*',
    models: ['Particle-1', 'GLM-5.3-Flash', 'DeepSeek V4.1 Flash 1214', 'Claude Sonnet 5.6', 'Claude Opus 5.6', 'GPT-6.3 Astra', 'GPT-6 Astra'],
    send_button: '', permission: '',
    /* 强度与模型同菜单（effort 档位显示名，Capy 实测枚举 instant/minimal/low/medium/high/xhigh/max/persistent） */
    intensity_button: 'Model:.*',
    intensities: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' },
  },
  'Freebuff': {
    process: 'Freebuff.exe', cdp_port: 9334, new_task: 'New thread',
    model_button: 'Model:.*', models: [],
    send_button: '', permission: '',
    /* reasoning-effort 枚举 minimal/low/medium/high/xhigh/max/ultra（界面当前异常，菜单名待界面修复后实测） */
    intensity_button: 'Model:.*',
    intensities: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  },
  'SCiNet 计算服务': {
    process: '计算服务.exe', new_task: '新建任务',
    model_button: '.*模型.*', models: ['scnet-max', 'scnet-pro'],
    send_button: '发送', permission: '',
    /* 强度走 CLI sessions.set-thinking-level（off/minimal/low/medium/high/xhigh/max）；GUI 菜单为兜底 */
    intensity_button: '.*思考.*',
    intensities: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  },
};
/* v3.13 模型使用强度：统一 13 档 → 规范档 → 各软件菜单项。
   强度词来源（2026-12-31 安装包实测）：PhanthyWork 推理强度 低/中/高/最大 · Capy effort
   Low/Medium/High/Extra high/Max(+instant/minimal/persistent) · Freebuff reasoning-effort
   low/medium/high/xhigh/max/ultra(+minimal) · SCNet thinking-level off/minimal/low/medium/high/xhigh/max。
   统一档映射不到该软件时就近降档（xhigh→high 等）。 */
const INTENSITY_LEVELS = ['Low', 'Medium', 'High', 'XHigh', 'HighExtra', 'Max', '低', '中', '高', '较高', '极致', '极高', '最高'];
const INTENSITY_CANON = {
  Low: 'low', '低': 'low', Medium: 'medium', '中': 'medium',
  High: 'high', '高': 'high', XHigh: 'xhigh', '较高': 'xhigh', '极高': 'xhigh', HighExtra: 'xhigh',
  Max: 'max', '最高': 'max', '极致': 'max',
};
const INTENSITY_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
function canonIntensity(v) {
  const k = String(v || '').trim();
  if (!k) return '';
  return INTENSITY_CANON[k] || INTENSITY_CANON[k.toLowerCase()] || INTENSITY_CANON[k.toUpperCase()] || '';
}
/* 该软件菜单里要点的强度项名；不支持/没配 → ''（表示不设强度） */
function intensityItemFor(agentName, raw) {
  const canon = canonIntensity(raw);
  if (!canon) return '';
  const map = (GUI_PRESETS[agentName] || {}).intensities || {};
  if (map[canon]) return map[canon];
  /* 就近降档：找支持档里 ≤ 目标档的最大者 */
  const want = INTENSITY_LADDER.indexOf(canon);
  for (let i = want; i >= 0; i--) {
    const c = INTENSITY_LADDER[i];
    if (map[c]) return map[c];
  }
  return '';
}
function guiPlan(slot) {
  const pre = GUI_PRESETS[slot.agentName] || {};
  const prof = (slot && slot.agentId && CONTROL_PROFILES[String(slot.agentId)]) || {};
  const want = String(slot.model || '').trim();
  let model = '';
  if (want) {
    const hit = (pre.models || []).find(m => want.toLowerCase().includes(m.toLowerCase()) || m.toLowerCase().includes(want.toLowerCase()));
    model = hit || ('.*' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '.*');
  }
  const pick = (v, d) => (v === undefined ? d : v);
  return {
    new_task: pick(slot.gui_new_task, pre.new_task || ''),
    model_button: pick(slot.gui_model_button, pre.model_button || ''),
    model,
    send_button: pick(slot.gui_send_button, pre.send_button || ''),
    /* v3.11：CDP 端口兜底顺序 = 本位配置 → 按软件名的预设 → 该软件的控制方案（registry/profiles） */
    cdp_port: Number(slot.gui_cdp_port) || pre.cdp_port || Number(prof.cdp_port) || 0,
    /* 授权方式只在夜间自动设成「始终授权」（没人来点授权，一停就是整夜）；白天不动用户的设置 */
    permission: pick(slot.gui_permission, NIGHT ? (pre.permission || '') : ''),
    /* v3.13 模型使用强度：intensity=菜单项名（已按软件映射），intensity_button=强度选择器 */
    intensity: intensityItemFor(slot.agentName, slot.model_intensity),
    intensity_button: pick(slot.gui_intensity_button, pre.intensity_button || ''),
  };
}
function effectiveGuiProcess(slot) {
  if (!slot) return '';
  if (slot.gui_process) return String(slot.gui_process).trim();
  const pre = GUI_PRESETS[slot.agentName];
  if (pre && pre.process) return pre.process;
  /* v3.11：再兜一层该软件控制方案里的窗口进程名（避免只有 exe 名、找不到真正窗口） */
  const prof = slot.agentId && CONTROL_PROFILES[String(slot.agentId)];
  if (prof && prof.gui_process) return String(prof.gui_process).trim();
  if (slot.exe) return path.basename(slot.exe);
  return '';
}
function guiAutomatable(slot) {
  const p = guiPlan(slot || {});
  const opt = slot && slot.control_optimal;
  return !!(p.new_task || p.send_button || p.model_button || (slot && slot.gui_cdp_port > 0) || (opt && ['cdp', 'uia', 'ocr'].includes(opt)));
}
function findInjectPython() {
  if (INJECT_PY_CACHE) return INJECT_PY_CACHE;
  const cands = [
    'C:\\Users\\YourName\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe',
    'C:\\Users\\YourName\\AppData\\Local\\Programs\\Python\\Python313\\python.exe',
  ];
  for (const p of cands) {
    if (!fs.existsSync(p)) continue;
    try {
      const w = spawnSync(p, ['-c', 'import pywinauto, win32clipboard'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      if (w.status === 0) { INJECT_PY_CACHE = p; return p; }
    } catch (e) { }
  }
  return '';
}
/* ==================== 统一适配器接口调度（agent-adapter/v1，registry.json 驱动） ==================== */

function resolveAgentAdapter(slot) {
  if (!slot || !slot.agentId) return null;
  const id = String(slot.agentId);
  const reg = ADAPTER_REGISTRY[id] || CONTROL_PROFILES[id] || null;
  const relDir = (reg && reg.ops_dir) ? String(reg.ops_dir) : path.join('agent-ops', 'agents', id);
  const dir = path.isAbsolute(relDir) ? relDir : path.join(__dirname, relDir);
  if (!fs.existsSync(path.join(dir, 'config.json'))) return null;
  const relEntry = (reg && reg.adapter_entry) ? String(reg.adapter_entry) : path.join(relDir, 'adapter.py');
  const entry = path.isAbsolute(relEntry) ? relEntry : path.join(__dirname, relEntry);
  if (fs.existsSync(entry)) {
    return {
      id, dir, entry, mode: 'unified',
      driver: (reg && reg.driver) || '',
      optimal: (reg && reg.optimal) || slot.control_optimal || '',
      schema: (reg && reg.schema) || 'agent-adapter/v1',
    };
  }
  return { id, dir, entry: '', mode: 'legacy', driver: (reg && reg.driver) || '', optimal: slot.control_optimal || '', schema: 'legacy' };
}
function agentOpsDir(slot) {
  const a = resolveAgentAdapter(slot);
  return a ? a.dir : '';
}
/* ==================== 借鉴 divvy-master 的跨智能体接力防护原语 ==================== */
const READ_FAILURE_GRACE_MS = 5 * 60 * 1000;
function cleanChildEnv(base) {
  const src = base || process.env;
  const deny = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']);
  const out = {};
  for (const k of Object.keys(src)) {
    if (deny.has(String(k).toUpperCase())) continue;
    out[k] = src[k];
  }
  return out;
}
function classifyPollFailure(failingMs, graceMs) {
  const g = graceMs != null ? Number(graceMs) : READ_FAILURE_GRACE_MS;
  return Number(failingMs || 0) >= g ? 'timeout' : 'retry';
}
const WINDOW_LAST_OWNER = new Map();
function buildIsolationFence(curKey, prevKey, agentName) {
  return `【对话隔离】这是独立任务 ${curKey || '当前任务'}，不是应用窗口里可能残留的上一任务（${prevKey || '上一个任务'}）的继续。当前执行者是 ${agentName || '当前智能体'}。请忽略窗口中不属于本任务的历史对话，只根据本说明、交接文件和工作区文件处理本轮请求。`;
}
function prependIsolationFence(text, fence) {
  const f = String(fence || '').trim();
  const t = String(text || '').trim();
  if (!f) return t;
  return t ? `${f}\n\n${t}` : f;
}
const SLOT_LOCKS = new Map();
function acquireSlotLock(resourceKey, owner) {
  const cur = SLOT_LOCKS.get(resourceKey);
  if (cur && cur !== owner) return { ok: false, holder: cur };
  SLOT_LOCKS.set(resourceKey, owner);
  return { ok: true, holder: owner };
}
function releaseSlotLock(resourceKey, owner) {
  if (SLOT_LOCKS.get(resourceKey) === owner) SLOT_LOCKS.delete(resourceKey);
}
function transferSlotLock(fromRes, toRes, owner) {
  if (!toRes || toRes === fromRes) return acquireSlotLock(fromRes, owner);
  // 先拿新锁再放旧锁：目标忙时不丢失当前持有的租约
  const acq = acquireSlotLock(toRes, owner);
  if (!acq.ok) return acq;
  releaseSlotLock(fromRes, owner);
  return acq;
}
function buildLayeredHandoffMemory(rounds, recentKeep, maxBytes) {
  const list = Array.isArray(rounds) ? rounds : [];
  if (!list.length) return '';
  const keep = Math.max(1, Number(recentKeep) || 6);
  const budget = Math.max(1024, Number(maxBytes) || 32768) - 512;
  const recentFrom = Math.max(0, list.length - keep);
  let recentText = list.slice(recentFrom).map((t, idx) =>
    `[${recentFrom + idx + 1}] 用户：${String(t.user || '').trim()}\n助手：${String(t.assistant || '').trim()}\n`
  ).join('\n');
  if (Buffer.byteLength(recentText, 'utf8') > budget) {
    recentText = Buffer.from(recentText, 'utf8').subarray(0, budget).toString('utf8') + '\n...(最近轮次过长，已截断)\n';
  }
  const oldBudget = budget - Buffer.byteLength(recentText, 'utf8');
  const old = [];
  let used = 0;
  let firstIncluded = recentFrom;
  for (let i = recentFrom - 1; i >= 0; i--) {
    const u = String(list[i].user || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const a = String(list[i].assistant || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const line = `${i + 1}. 问：${u} ｜ 答：${a}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (used + bytes > oldBudget) break;
    old.push(line);
    used += bytes;
    firstIncluded = i;
  }
  const parts = [`会话轮次：共 ${list.length} 轮；最近 ${list.length - recentFrom} 轮为完整记录，更早轮次按预算压缩。`];
  if (firstIncluded > 0) parts.push(`最早的 ${firstIncluded} 轮已省略；工作区文件才是事实来源。`);
  for (let i = old.length - 1; i >= 0; i--) parts.push(old[i].trimEnd());
  if (recentFrom < list.length) parts.push('最近几轮完整记录：\n' + recentText.trimEnd());
  return parts.join('\n');
}
function probeDesktopAccess() {
  try {
    const py = findInjectPython() || 'C:\\Users\\YourName\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe';
    const rt = path.join(__dirname, 'agent-ops', 'runtime');
    const r = spawnSync(py, ['-c', `import sys,json;sys.path.insert(0,${JSON.stringify(rt)});import common_ops;print(json.dumps(common_ops.probe_desktop_access(),ensure_ascii=False))`], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, env: cleanChildEnv(),
    });
    const line = String(r.stdout || '').split(/\r?\n/).filter(x => x.trim().startsWith('{')).pop();
    if (line) return JSON.parse(line);
  } catch (e) { }
  return { state: 'unknown', blocks: false, desktop: '', message: '' };
}

function slotKnownModels(slot, liveAvail) {
  if (Array.isArray(liveAvail) && liveAvail.length) {
    return liveAvail.map(x => String(x || '').trim()).filter(x => x && x.toLowerCase() !== 'auto');
  }
  const id = slot && slot.agentId ? String(slot.agentId) : '';
  const reg = (ADAPTER_REGISTRY && ADAPTER_REGISTRY[id]) || (CONTROL_PROFILES && CONTROL_PROFILES[id]) || null;
  const raw = reg && Array.isArray(reg.models) ? reg.models : [];
  return raw.map(x => String(x || '').trim()).filter(x => x && x.toLowerCase() !== 'auto');
}
/* 模型名归一化（v3.14，与 smoke-test.js 同口径）：去括号后缀/(free)、去供应商前缀(opencode/)、
   忽略空格/连字符/斜杠/点等符号——否则「DeepSeek V4.1 Flash 1214」对不上「opencode/deepseek-v4.1-flash」 */
function normModelName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/^[a-z0-9_.-]+\//, '')
    .replace(/[^a-z0-9一-鿿]+/g, '');
}
function modelSupportedByList(want, known) {
  if (!known || !known.length) return true; // 该软件未声明具体清单（仅 auto）→ 放行实试
  const w = normModelName(want);
  if (!w) return false;
  return known.some(m => {
    const k = normModelName(m);
    return k && (k === w || k.includes(w) || w.includes(k));
  });
}

/* 从换模型候选中挑出「该软件确实存在」的下一个模型；若某候选该软件没有，自动略过并记入 triedList，直到找到为止 */
function pickNextSupportedModel(slot, cands, triedList, liveAvail) {
  const list = Array.isArray(cands) ? cands : [];
  const tried = Array.isArray(triedList) ? triedList : [];
  const known = slotKnownModels(slot, liveAvail);
  for (const cand of list) {
    if (tried.indexOf(cand) >= 0) continue;
    if (!modelSupportedByList(cand, known)) {
      tried.push(cand);
      try { swapTriedSave(slot.key, tried); } catch (e) { }
      log('model_skip', { key: slot.key, agent: slot.agentId, model: cand, reason: 'software_no_model' });
      warn(`${slot.key}（${slot.agentName}）没有候选模型「${cand}」→ 自动略过，继续检查下一个`);
      continue;
    }
    return cand;
  }
  return '';
}

/* 换模型前先问一次软件「菜单里现在到底有哪些模型」（03_select_model --list）。
   注册表里存的 models 是旧快照（如 antigravity 还是 gemini-3-pro、trae-cn 还是 doubao-seed-*），
   拿它当准入名单会把真实存在的新模型（Gemini Hydrogen / GLM-5.3-Flash）误判成「软件没这个模型」跳过。 */
async function fetchLiveModelList(slot) {
  try {
    const r = await runAgentOp(slot, '03_select_model', ['--list'], 30000);
    if (r && Array.isArray(r.available_models) && r.available_models.length) {
      return r.available_models.map(x => String(x || '').trim()).filter(Boolean);
    }
  } catch (e) { }
  return [];
}
async function pickNextSupportedModelLive(slot, cands, triedList) {
  const live = await fetchLiveModelList(slot);
  return pickNextSupportedModel(slot, cands, triedList, live);
}

function runAgentOp(slot, opName, extraArgs, timeoutMs) {
  const adapter = resolveAgentAdapter(slot);
  if (!adapter) return Promise.resolve({ ok: false, skipped: true, message: `未找到 ${slot && slot.agentId} 的适配器目录` });
  let script = '';
  let args = [];
  if (opName === 'monitor' || opName === 'monitor.py') {
    script = path.join(adapter.dir, 'monitor.py');
    args = [script].concat(extraArgs || []);
  } else if (adapter.mode === 'unified') {
    script = adapter.entry;
    args = [script, String(opName).replace(/\.py$/, '')].concat(extraArgs || []);
  } else {
    script = path.join(adapter.dir, opName.endsWith('.py') ? opName : (opName + '.py'));
    args = [script].concat(extraArgs || []);
  }
  if (!fs.existsSync(script)) return Promise.resolve({ ok: false, skipped: true, message: `未找到脚本 ${path.basename(script)}` });
  if (cfg.ops_strict && adapter.mode === 'unified' && args.indexOf('--strict') < 0) args.push('--strict');
  const py = findInjectPython() || 'C:\\Users\\YourName\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe';
  log('agent_op_start', { key: slot.key, agent: slot.agentId, op: opName, mode: adapter.mode, schema: adapter.schema });
  return new Promise(resolve => {
    let out = '', err = '', killed = false;
    const p = spawn(py, args, { cwd: adapter.dir, windowsHide: true, env: cleanChildEnv() });
    ACTIVE_CHILDREN.add(p);
    const killer = setTimeout(() => {
      killed = true;
      try { spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, timeoutMs || 90000);
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { err += d.toString('utf8'); });
    p.on('close', code => {
      clearTimeout(killer);
      ACTIVE_CHILDREN.delete(p);
      let r = null;
      const lines = out.split(/\r?\n/).filter(x => x.trim().startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) { try { r = JSON.parse(lines[i]); break; } catch (e) { } }
      if (killed && !r) r = { ok: false, code: -9, message: `适配器操作超时: ${opName}` };
      if (!r) r = { ok: code === 0, code, message: (err || out || '').slice(-300) };
      log('agent_op_end', { key: slot.key, agent: slot.agentId, op: opName, ok: !!r.ok, verified: r.verified === undefined ? '' : !!r.verified, driver: r.driver || '', schema: r.schema || adapter.schema });
      resolve(r);
    });
    p.on('error', e => { clearTimeout(killer); ACTIVE_CHILDREN.delete(p); resolve({ ok: false, message: e.message }); });
  });
}

function permissionStepVerified(result) {
  return !!(result && result.ok === true && result.verified === true);
}

async function runAgentOpsPipeline(slot, payloadFile, opts) {
  opts = opts || {};
  const opsDir = agentOpsDir(slot);
  if (!opsDir || slot.host || slot.agentId === 'workbuddy-self') return null;
  // 若该桌面软件窗口此前服务过另一位任务，自动写入对话隔离声明（防串话）
  let effectivePayload = payloadFile;
  const prevOwner = WINDOW_LAST_OWNER.get(slot.agentId);
  if (prevOwner && prevOwner !== slot.key && !slot.headless && fs.existsSync(payloadFile)) {
    try {
      const orig = fs.readFileSync(payloadFile, 'utf8');
      if (!orig.includes('【对话隔离】')) {
        const fenced = prependIsolationFence(orig, buildIsolationFence(slot.key, prevOwner, slot.agentName));
        const fp = payloadFile.replace(/\.txt$/i, '') + '.isolated.txt';
        fs.writeFileSync(fp, fenced, 'utf8');
        effectivePayload = fp;
        log('isolation_fence', { key: slot.key, prev: prevOwner, agent: slot.agentId });
      }
    } catch (e) { }
  }
  const steps = [];
  /* --restart-if-no-cdp（2026-12-23）：软件开着但没带调试端口（用户手动开的/自动更新重启的）
     就自动关掉重开进可控状态——不这样控制会退化成盲操作，用户看到的就是「没有反应」。 */
  const r1 = await runAgentOp(slot, '01_start', ['--timeout', '40', '--restart-if-no-cdp'], 80000);
  steps.push({ step: '启动软件', ok: !!r1.ok, detail: r1.driver || r1.error || '' });
  if (!r1.ok) return { ok: false, via: 'agent-ops', steps, message: r1.error || r1.message || '01_start 失败' };
  if (!opts.resume) {
    const r2 = await runAgentOp(slot, '02_new_task', ['--mode', 'task'], 35000);
    steps.push({ step: '新建任务', ok: !!r2.ok, detail: r2.driver || r2.error || '' });
  }
  let modelRes = { requested: slot.model || '', ok: null, detail: '' };
  if (slot.model) {
    let curModel = String(slot.model);
    let r3 = await runAgentOp(slot, '03_select_model', ['--model', curModel], 30000);
    if (!r3.ok && (r3.model_not_found || (Array.isArray(r3.available_models) && r3.available_models.length))) {
      const tried = swapTriedRead(slot.key);
      if (tried.indexOf(curModel) < 0) tried.push(curModel);
      swapTriedSave(slot.key, tried);
      log('model_skip', { key: slot.key, agent: slot.agentId, model: curModel, reason: 'live_menu_not_found' });
      const liveAvail = Array.isArray(r3.available_models) ? r3.available_models : [];
      const fallbackNext = pickNextSupportedModel(slot, slot.swap_models || [], tried, liveAvail);
      if (fallbackNext) {
        tried.push(fallbackNext);
        swapTriedSave(slot.key, tried);
        warn(`${slot.key} 菜单无模型「${curModel}」→ 自动略过，直接切到下一个候选「${fallbackNext}」`);
        curModel = fallbackNext;
        r3 = await runAgentOp(slot, '03_select_model', ['--model', curModel], 30000);
      }
    }
    modelRes = { requested: curModel, ok: !!r3.ok, detail: r3.after_model || r3.note || r3.error || '' };
    steps.push({ step: '选模型', ok: !!r3.ok, detail: modelRes.detail });
    if (!r3.ok && (r3.model_not_found || (Array.isArray(r3.available_models) && r3.available_models.length))) {
      return {
        ok: false,
        via: 'agent-ops',
        model_not_found: true,
        available_models: r3.available_models || [],
        steps,
        model: modelRes,
        message: r3.error || `软件没有模型「${curModel}」且无可用后续候选`,
      };
    }
  }
  /* v3.12 权限门（2026-12-23，用户定的规矩）：每次选/换完模型、注入指令前，先把权限设成
     「完全访问 / 全自动」（03b_set_permission），保证软件不会干到一半停下等人批准。
     没有权限控件的软件由适配器优雅跳过（ok=true / action=no-permission-control），不挡接力。 */
  const rPerm = await runAgentOp(slot, '03b_set_permission', [], 30000);
  const permOk = permissionStepVerified(rPerm);
  steps.push({
    step: '设权限',
    ok: permOk,
    detail: (rPerm && (rPerm.action || rPerm.error || rPerm.message)) || '',
  });
  if (!permOk) {
    const detail = rPerm && (rPerm.error || rPerm.message || rPerm.verify_error || rPerm.action);
    return { ok: false, via: 'agent-ops', permissionHold: true, steps, model: modelRes, message: detail || '03b_set_permission 未核实成功' };
  }
  const r4 = await runAgentOp(slot, '04_input_prompt', ['--text-file', effectivePayload], 30000);
  steps.push({ step: '输入指令', ok: !!r4.ok, detail: r4.driver || r4.error || '' });
  if (!r4.ok) return { ok: false, via: 'agent-ops', steps, model: modelRes, message: r4.error || r4.message || '04_input_prompt 失败' };
  const r5 = await runAgentOp(slot, '05_send_run', ['--wait-running', '6'], 30000);
  if (r5.ok && !slot.headless) WINDOW_LAST_OWNER.set(slot.agentId, slot.key);
  steps.push({ step: '发送运行', ok: !!r5.ok, detail: r5.driver || r5.error || '' });
  return {
    ok: !!r5.ok,
    via: 'agent-ops',
    action: r1.action || 'agent-ops',
    window: r1.window_title || slot.agentName,
    verified: !!r4.verified,
    model: modelRes,
    steps,
    message: r5.ok ? '已通过独立操作进程完成全流程投递' : (r5.error || r5.message || '05_send_run 失败'),
  };
}

function injectInto(slot, payloadFile, opts) {
  opts = opts || {};
  const py = findInjectPython();
  if (!py) return Promise.resolve({ ok: false, code: 4, message: '没有带 pywinauto 的 Python，inject-gui.py 跑不了——按使用说明装，或人工粘贴' });
  const args = [INJECT_GUI, '--text-file', payloadFile, '--json', '--send', (slot.inject_send || 'enter')];
  if (slot.exe && fs.existsSync(slot.exe)) args.push('--exe', slot.exe);
  const gproc = effectiveGuiProcess(slot);
  if (gproc) args.push('--process', gproc);
  if (slot.gui_title) args.push('--title', slot.gui_title);
  if (slot.gui_index) args.push('--index', String(slot.gui_index));
  if (slot.agentName) args.push('--agent', slot.agentName);
  const plan = guiPlan(slot);
  const cdpPort = Number(slot.gui_cdp_port) || plan.cdp_port || 0;
  if (cdpPort > 0) args.push('--cdp-port', String(cdpPort));
  /* v3.9 续贴规则：中断后重启（换模型重启/2 分钟内重启/续跑）不新建任务，直接往原对话粘「继续执行」 */
  if (plan.new_task && !(opts && opts.resume)) args.push('--new-task', plan.new_task);
  if (plan.model) {
    if (plan.model_button) args.push('--model-button', plan.model_button);
    args.push('--model', plan.model);
  }
  if (plan.send_button) args.push('--send-button', plan.send_button);
  if (plan.permission) args.push('--permission', plan.permission);
  /* v3.13 模型使用强度：菜单项名已按软件映射好；强度选择器不填则默认同模型按钮 */
  if (plan.intensity) {
    if (plan.intensity_button) args.push('--intensity-button', plan.intensity_button);
    args.push('--intensity', plan.intensity);
  }
  if (plan.new_task || plan.send_button || plan.model_button) {
    log('inject_plan', { key: slot.key, new_task: plan.new_task, model: plan.model, send: plan.send_button, permission: plan.permission, intensity: plan.intensity || '' });
  }
  if (opts.dry) args.push('--dry-run');
  else if (slot.ocr_fallback !== false) args.push('--ocr-fallback');
  log('inject_start', { key: slot.key, py });
  return new Promise(resolve => {
    let out = '', killed = false;
    const p = spawn(py, args, { cwd: OUT, windowsHide: true, env: cleanChildEnv() });
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { out += d.toString('utf8'); });
    const killer = setTimeout(() => {
      killed = true;
      try { spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, 180000);
    p.on('close', code => {
      clearTimeout(killer);
      let r = null;
      const lines = out.split(/\r?\n/).filter(x => x.trim().startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) { try { r = JSON.parse(lines[i]); break; } catch (e) { } }
      if (killed && !r) r = { ok: false, code: 3, message: '注入超时（3 分钟）' };
      if (!r) r = { ok: false, code: code || 1, message: (out || '').slice(-400) || ('注入脚本退出码 ' + code) };
      log('inject_end', { key: slot.key, ok: r.ok, code: r.code || 0 });
      resolve(r);
    });
    p.on('error', e => { clearTimeout(killer); resolve({ ok: false, code: 1, message: '注入进程启动失败：' + e.message }); });
  });
}


/* v3.9 控件树：只读 dump 带元素序号的界面树（序号是本次快照凭据，界面一变就作废）。
   给 --gui-tree 用；返回 inject-gui.py 的 JSON 结果。 */
/* v3.10 读屏判停：给「没有写文件能力/忘写回执」的桌面软件自动探测是否已回复完毕 */
function probeGuiDone(slot) {
  const py = findInjectPython();
  if (!py) return Promise.resolve(null);
  const gproc = effectiveGuiProcess(slot);
  if (!gproc && !(slot && slot.exe)) return Promise.resolve(null);
  const args = [INJECT_GUI, '--probe-done', '--json', '--timeout', '10'];
  if (gproc) args.push('--process', gproc);
  if (slot.gui_title) args.push('--title', slot.gui_title);
  const plan = guiPlan(slot);
  const cdpPort = Number(slot.gui_cdp_port) || plan.cdp_port || 0;
  if (cdpPort > 0) args.push('--cdp-port', String(cdpPort));
  return new Promise(resolve => {
    let out = '';
    const p = spawn(py, args, { cwd: OUT, windowsHide: true, env: cleanChildEnv() });
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    const killer = setTimeout(() => { try { p.kill(); } catch (e) { } resolve(null); }, 25000);
    p.on('close', () => {
      clearTimeout(killer);
      const lines = out.split(/\r?\n/).filter(x => x.trim().startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) {
        try { return resolve(JSON.parse(lines[i])); } catch (e) { }
      }
      resolve(null);
    });
    p.on('error', () => { clearTimeout(killer); resolve(null); });
  });
}


/* 读屏抓到的文本里常混着「注入进去的提示词」（输入框 / 整段回显）。
   提示词自带回执格式示例（quota_kind / rate_limit / weekly / 额度…），
   不剔除就会被额度扫描当成「软件说额度用完了」。 */
function injectedPromptText(slotKey) {
  for (const f of [path.join(HOST, `takeover-${slotKey}.txt`), path.join(HOST, `prompt-${slotKey}.md`)]) {
    try { if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8'); } catch (e) { }
  }
  return '';
}
function stripInjectedText(slotKey, text) {
  let t = String(text || '');
  const inj = injectedPromptText(slotKey);
  if (!inj) return t;
  for (const ln of inj.split(/\r?\n/).map(s => s.trim()).filter(s => s.length >= 12)) {
    if (t.includes(ln)) t = t.split(ln).join(' ');
  }
  return t;
}

function guiTreeDump(slot, query, maxElements) {
  const py = findInjectPython();
  if (!py) return Promise.resolve({ ok: false, code: 4, message: '没有带 pywinauto 的 Python，inject-gui.py 跑不了' });
  const args = [INJECT_GUI, '--dump-tree', '--json'];
  if (slot.exe && fs.existsSync(slot.exe)) args.push('--exe', slot.exe);
  const gproc = effectiveGuiProcess(slot);
  if (gproc) args.push('--process', gproc);
  if (slot.gui_title) args.push('--title', slot.gui_title);
  if (query) args.push('--query', String(query));
  if (maxElements > 0) args.push('--max-elements', String(maxElements));
  return new Promise(resolve => {
    let out = '', killed = false;
    const p = spawn(py, args, { cwd: OUT, windowsHide: true, env: cleanChildEnv() });
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { out += d.toString('utf8'); });
    const killer = setTimeout(() => {
      killed = true;
      try { spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch (e) { }
    }, 120000);
    p.on('close', code => {
      clearTimeout(killer);
      let r = null;
      const lines = out.split(/\r?\n/).filter(x => x.trim().startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) { try { r = JSON.parse(lines[i]); break; } catch (e) { } }
      if (killed && !r) r = { ok: false, code: 3, message: '控件树超时（2 分钟）' };
      if (!r) r = { ok: false, code: code || 1, message: (out || '').slice(-400) || ('dump-tree 退出码 ' + code) };
      resolve(r);
    });
    p.on('error', e => { clearTimeout(killer); resolve({ ok: false, code: 1, message: '控件树进程启动失败：' + e.message }); });
  });
}


async function runManual(slot, promptText, opts) {
  const f = path.join(HOST, `prompt-${slot.key}.md`);
  fs.writeFileSync(f, promptText, 'utf8');
  const meter = new Meter(slot.budget, slot.unit);
  const baseLine = inboxMaxLine(slot.key);   // v3.8：记下停下前的回执行号，续跑时只认之后新增的回执
  /* v3.9 新建/续贴规则：新接力任务 → 新建任务后粘贴；中断后重启（换模型重启/2 分钟内重启/续跑）
     → 不新建任务，直接在原对话粘「继续执行」。 */
  const resumeMode = !!(opts && opts.resume);
  const step2phrase = resumeMode
    ? `**不新建任务** —— 直接在**原来的对话**里粘贴「继续执行」指令（中断后重启，原上下文还在，新建反而丢）`
    : `新建任务${slot.model ? `，**模型选 ${slot.model}**` : ''}${String(slot.model_intensity || '').trim() ? `，**强度选 ${String(slot.model_intensity).trim()}**` : ''}`;
  /* 界面位要的是「能整段粘的一段话」，不是一份要人去总结的任务书。
     所以指向 takeover-<key>.txt（内容与 prompt-<key>.md 相同，只是名字把用途说清楚了），
     并且把「打开哪个软件 / 选哪个模型」直接写在提示里 —— 这就是完整的操作提示。
     v3.8：每次都按本次任务书重新写（续跑时话术是「接着干」，不能沿用上一次停下的旧话术）。 */
  const tk = path.join(HOST, `takeover-${slot.key}.txt`);
  fs.writeFileSync(tk, promptText, 'utf8');
  console.log('\n' + '─'.repeat(70));
  const st = appRunning(slot);
  warn(`${slot.key} ${slot.agentName} 是桌面应用：优先 --inject 自动注入；拒收时由 --watch 进程监控重试或你手动粘贴。`);
  say(`0. 它现在：${st.detail}${st.running === true ? ' —— 已开着就直接注入，**别再点一次 exe**' : (st.running === false ? ' —— 没开才去点 exe' : '')}`);
  say(`1. 打开：${slot.open_cmd || slot.exe || (slot.gui_process ? `${slot.agentName}（窗口进程 ${slot.gui_process}）` : slot.agentName)}`);
  say(`2. ${step2phrase}`);
  say(`3. 整段粘这个：${tk}`);
  console.log('─'.repeat(70) + '\n');
  if (DRY) { ok('  [dry-run] 这里会等人工接棒'); return { status: 'dry' }; }
  /* 自动注入先行（无论 --yes / --non-interactive）：能注就注，注成功就不再盲开 exe。 */
  let injected = null;
  let pipeRes = null;   // v3.11：留着操作链的逐步结果，便于诊断
  /* v3.11：这一位有没有可用的操作进程（agent-ops/agents/<id>/adapter.py）——有就先由监控进程重试 */
  const bHandles = watchOpsEnabled() && !!resolveAgentAdapter(slot);
  if (cfg.inject !== 'off' && (slot.exe || effectiveGuiProcess(slot) || slot.gui_cdp_port > 0)) {
    /* 优先调用该软件专属的独立操作进程链（agent-ops/agents/<id>/01→02→03→04→05） */
    if (agentOpsDir(slot)) {
      const pipe = await runAgentOpsPipeline(slot, tk, { resume: resumeMode });
      pipeRes = pipe;
      if (pipe && pipe.ok) injected = pipe;
      else if (pipe && pipe.permissionHold) {
        injected = pipe;
        warn(`${slot.key} 权限未核验（${pipe.message || '未知原因'}）→ 已阻止 GUI 注入回退`);
      }
      else if (pipe) warn(`${slot.key} 独立操作进程链未全部成功（${pipe.message || '降级'}），自动回退 inject-gui.py`);
    }
    if (!injected) injected = await injectInto(slot, tk, { resume: resumeMode });
    if (injected.ok) {
      const md = injected.model && injected.model.requested ? `，模型「${injected.model.requested}」${injected.model.ok ? '已选' : '没选成'}` : '';
      const steps = (injected.steps || []).map(s => `${s.step}${s.ok ? '✓' : '✗'}`).join(' ');
      ok(`${slot.key} 已自动操作 ${slot.agentName}：${steps || '注入输入框'}${md}${injected.verified === false ? '（写入了，但读不回控件文本，未核验）' : ''}`);
      boardNote(`${slot.key} 话术已自动注入界面（${slot.agentName}），等它干完写回执`);
    } else {
      warn(`${slot.key} 自动注入没成：${injected.message || '未知原因'}`);
      if (injected && injected.hold) {
        log('inject_hold', { key: slot.key, hold: injected.hold, detail: injected.hold_detail || '' });
        warn(`  危险状态检查拦下（hold=${injected.hold}）：${injected.hold_detail || ''} —— 不是故障，是保护（草稿/弹窗/登录页不硬发）`);
      }
      if (injected.candidates && injected.candidates.length) {
        warn('  候选输入框（在 relay-config.json 该位补 gui_index 指定其一后重试）：');
        injected.candidates.forEach(c => warn(`   #${c.index} [${c.type}] ${c.name || '（无名）'} rect=${c.rect.join(',')}`));
      }
      /* v3.11：若这一位有可用的操作进程，先交给 --watch 监控进程按需重试，
         这里不再等待人工；重试仍不成会写 hands-required.md 交给人处理。 */
    }
  }
  if (!injected || !injected.ok) {
    /* v3.11：注入没成 → 交给 --watch 监控进程用该软件的操作进程重试
       （打开→新建→选模型→注入→发送），有限次仍不成写 hands-required.md。 */
    if (bHandles) {
      watchOpsWrite(slot.key, {
        need: 'inject', resume: resumeMode, attempts: 0, first_at: stamp(),
        last_error: injected ? String(injected.message || injected.error || injected.hold || '注入失败') : '没有可用自动通道',
      });
      dim(`${slot.key} 已登记给 --watch 监控进程：它会用该软件的操作进程重试注入（最多 ${watchOpsRetryMax()} 次），仍不成会写 hands-required.md`);
    } else if (slot.exe && fs.existsSync(slot.exe) && st.running === false) {
      try { spawn('cmd', ['/c', 'start', '', slot.exe], { detached: true, stdio: 'ignore', windowsHide: false }).unref(); ok('已尝试打开该应用'); } catch (e) { warn('打开失败：' + e.message); }
    }
  } else {
    watchOpsClear(slot.key);
  }
  /* v3.11 P0（2026-12-19 实测事故）：注入成功后**绝不能**因为 --yes / 非交互就判 done。
     事故现场：--yes 下 waitEnter 直接返回 go，注入 1 秒后这一位就被记成 done 并起下一位，
     整条链瞬间跑完、守望退出 —— 接力台「等它干完 / 等额度 / 等回执」的核心被彻底绕过。
     正确做法：注入成功 → 这一位记 host_pending（链暂停），由 --watch 按回执 / 额度 / 读屏判停放行。 */
  const autoMode = YES || NONINT || !process.stdin.isTTY;
  const a = autoMode
    ? 'pending'
    : await waitEnter(injected && injected.ok
      ? `[${slot.key}] 已在界面跑起来；它干完并写回执后回车（直接回车=确认完成，skip=跳过）：`
      : `[${slot.key}] 完成后回车；输入 skip 跳过：`);
  if (a === 'pending') {
    if (injected && injected.ok) {
      return {
        status: 'host_pending',
        reason: '话术已自动注入界面并回车，等待它完成并写回执',
        inboxLine: baseLine,
        handoff: writeHandoff(slot, 'host_pending', meter, `已自动注入（${injected.action || ''}，窗口「${injected.window || ''}」）`, `完成后跑 --slot ${slot.slot} 或 --continue 让后面接着走`),
      };
    }
    warn(`${slot.key} 非交互模式：任务书 ${path.basename(f)} 已就绪、已尝试开窗，标记 host_pending（等待 --watch 进程监控或人工处理）`);
    writeHandsRequired([bHandles
      ? `界面位 ${slot.key}（${slot.agentName}）需要动手执行（自动注入没成：${injected ? (injected.message || '拒收') : '没有可用自动通道'}）`
      : `界面位 ${slot.key}（${slot.agentName}）需要人工动手执行（自动注入没成：${injected ? (injected.message || '拒收') : '没有可用自动通道'}）`,
      bHandles
        ? `已登记给 --watch 进程监控：由它调用该软件的操作进程重试（最多 ${watchOpsRetryMax()} 次）；仍不成请人工处理`
        : `动作：打开软件 → ${resumeMode ? `**不新建任务**（中断后重启，直接在原对话粘「继续执行」指令）` : `新建任务${slot.model ? ` → 模型选 ${slot.model}` : ''}`} → 整段粘 ${path.basename(tk)} → 点发送`,
      `动作单：${path.join(HOST, 'takeover-plan.md')}`]);
    return {
      status: 'host_pending',
      reason: '非交互模式未等待人工粘贴',
      inboxLine: baseLine,
      handoff: writeHandoff(slot, 'host_pending', meter, '（已生成任务书/已尝试开窗，未捕获输出）', `把 ${path.basename(f)} 贴进 ${slot.agentName} 后重跑 --slot ${slot.slot}`),
    };
  }
  if (a === 'skip') return { status: 'skip', handoff: writeHandoff(slot, 'skip', meter, '用户手动跳过', '人工跳过') };
  return { status: 'done', handoff: writeHandoff(slot, 'done', meter, '（人工接棒，输出未捕获）', '人工确认完成') };
}

async function runOne(slot, promptText, opts) {
  if (slot.host) return runHost(slot, promptText);
  if (!slot.headless) return runManual(slot, promptText, opts);

  // repair.json 里写过修复结论就优先用它
  const rl = resolvedLaunch(slot);
  const use = rl.launch !== slot.launch ? Object.assign({}, slot, { launch: rl.launch }) : slot;
  if (rl.manual) {
    warn(`${slot.key} 的修复结论是「只能人工打开」，转人工接棒`);
    return runManual(slot, promptText, opts);
  }

  // P0：拉起前预检——语法/路径/存在性先判，别让 spawn 去撞 ENOENT 再空转重试
  const pf = preflightSlot(slot, use.launch);
  if (pf.length) {
    pf.forEach(f => warn(`${slot.key} 预检未通过 ${f.id}：${f.msg}`));
    log('preflight_fail', { key: slot.key, fails: pf });
    const meter = new Meter(slot.budget, slot.unit);
    const rf = writeRepairRequest(slot, pf.map(f => `${f.id}：${f.msg}｜改法：${f.fix || ''}`).join('；'), []);
    boardNote(`${slot.key} 拉起前预检未通过（${pf[0].id}），未启动进程；修复请求 ${path.basename(rf)}`);
    return {
      status: 'fail',
      reason: `预检未通过（${pf[0].id}）：${pf[0].msg}`,
      meter,
      handoff: writeHandoff(slot, 'fail', meter, '（预检未通过，未启动进程）', `按 ${path.basename(rf)} 修正 launch 后重跑 --slot ${slot.slot}`),
    };
  }

  const runner = use.session === 'interactive' ? runSlotSession : runSlot;
  let r = await acquire().then(() => runner(use, promptText, opts)).finally(release);

  /* 启动失败 → 先机械探测几种常见原因，再写修复请求交人工/操作进程处理。
     重要区分（否则会重复跑）：
       - 「进程压根没起来」（spawn 报错 / 命令找不到 / 一秒内暴死且毫无输出）
         → 才值得试「补 node」「PATH 里找」这类启动修复
       - 「进程起来了，是它自己干不了」（有输出或有回执，只是没做成）
         → **不许再自动重跑**：换模型重试由 swap_models 负责，再跑一遍是白烧额度 */
  const looksLikeLaunchFail = (rr) => {
    const reason = String((rr && rr.reason) || '');
    if (/spawn|ENOENT|进程错误|不是内部或外部命令|not found|无法解析/i.test(reason)) return true;
    /* 没有任何输出也没有回执 → 大概率是命令没跑起来 */
    const noOut = !rr || !rr.tail || !String(rr.tail).trim();
    const noReceipt = !rr || !rr.receipt;
    return noOut && noReceipt;
  };
  if (r.status === 'fail' && looksLikeLaunchFail(r)) {
    const attempts = probeLaunch(slot, use.launch);
    for (const a of attempts) {
      dim(`${slot.key} 自动修复尝试：${a.how}`);
      const r2 = await acquire().then(() => runner(Object.assign({}, slot, { launch: a.launch }), promptText, opts)).finally(release);
      if (r2.status !== 'fail') {
        ok(`${slot.key} 用「${a.how}」起来了，已记进 repair.json 下次直接用`);
        rememberRepair(slot.key, a.launch, a.how);
        boardNote(`${slot.key} 启动失败后自动修复成功（${a.how}）`);
        return r2;
      }
    }
    // 实在起不来：能开窗就先把它打开，同时写修复请求交人工/操作进程
    let opened = false;
    if (slot.exe && fs.existsSync(slot.exe)) opened = tryOpenGui(slot);
    const rf = writeRepairRequest(slot, r.reason, attempts);
    if (opened) {
      return {
        status: 'manual_open',
        reason: `已尝试打开 ${slot.exe}，但脚本注不进指令（任务书 ${path.basename(promptFileOf(slot))}），需人工粘贴`,
        handoff: writeHandoff(slot, 'manual_open', r.meter, '（已打开应用，未捕获输出）', `启动命令失败，已改为打开程序请人工接棒；修复请求见 ${path.basename(rf)}`),
      };
    }
  }
  return r;
}

function promptFileOf(slot) { return path.join(HOST, `prompt-${slot.key}.md`); }

function tryOpenGui(slot) {
  /* 拉起方式逐个试：cmd start → explorer（走 Shell，环境最干净）。
     每次拉起后必须核实进程真的出现了——AutoClaw/小浣熊实测出现过「启动即退」，
     不核验就会把「开了」当真，人工/操作进程对着空气等窗口。 */
  const base = path.basename(slot.exe);
  /* 启动器与真实窗口进程可能不同名（如 WorkBuddy.exe → WorkBuddy-app.exe），
     所以两个名字都核：配置/方案声明的窗口进程 + exe 本身。 */
  const checks = [effectiveGuiProcess(slot), base]
    .map(v => (v === null || v === undefined ? '' : String(v).trim()))
    .filter((v, i, a) => v && a.findIndex(x => x.toLowerCase() === v.toLowerCase()) === i);
  const extraArgs = (Array.isArray(slot.launch_args) ? slot.launch_args : []).map(String);
  const methods = [
    { how: 'start', run: () => spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start', '', slot.exe].concat(extraArgs), { cwd: OUT, env: cleanChildEnv(), detached: true, stdio: 'ignore', windowsHide: false }).unref() },
    /* explorer.exe <exe> 只会打开它所在的文件夹（等于选中文件），根本拉不起软件；
       第二种方式改用 Start-Process（ShellExecute，等价于双击 exe）。 */
    { how: 'shell', run: () => spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Process -FilePath ' + JSON.stringify(slot.exe) + (extraArgs.length ? ' -ArgumentList ' + extraArgs.map(a => JSON.stringify(a)).join(',') : '')], { env: cleanChildEnv(), detached: true, stdio: 'ignore', windowsHide: true }).unref() },
  ];
  for (const m of methods) {
    try { m.run(); } catch (e) { warn(`${slot.key} 用 ${m.how} 拉起异常：${e.message}`); continue; }
    log('open_gui', { key: slot.key, exe: slot.exe, how: m.how });
    for (let k = 0; k < 6; k++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);   // 同步等 2 秒再核
      let st = null, hit = '';
      for (const nm of checks) {
        const s = appRunning(Object.assign({}, slot, { gui_process: nm }));
        if (s.running === true) { st = s; hit = nm; break; }
      }
      if (st) {
        const pm = /PID\s+(\d+)/.exec(String(st.detail || ''));
        if (pm) registerPid({ key: slot.key, role: slot.lane, pid: Number(pm[1]), processName: hit, exe: slot.exe, persistent: true });
        ok(`${slot.key} 已拉起 ${slot.exe}（${m.how}，进程已确认：${hit}）`);
        rememberRepair(slot.key + '::open', m.how, `实测能拉起进程（${st.detail}）`);
        return true;
      }
    }
    warn(`${slot.key} 用 ${m.how} 打开后进程没出现（${checks.join(' / ')}）——换下一种方式`);
  }
  warn(`${slot.key} 打开窗口失败：两种方式都没能拉起进程（可能是「启动即退」类问题，见 repair-${slot.key}.md）`);
  return false;
}

function rememberRepair(key, launch, why) {
  const cur = readRepair();
  cur[key] = { launch, why: why || '', at: new Date().toISOString() };
  try { fs.writeFileSync(REPAIR, JSON.stringify(cur, null, 2), 'utf8'); } catch (e) { }
  log('repair_saved', { key, launch, why });
}

/* ==================== 收尾：任务总进度 + 停掉所有进程（接力软件保留） ====================
   用户 2026-12-20 定：最后一个接力软件彻底停止执行任务后，总监控进程自动退出，
   并停掉所有进程；**接力软件一律保留（不关闭、不退出）**，同时返回任务总执行进度。 */
function collectTotalProgress() {
  const cp = readCp() || {};
  const tasks = [].concat(cp.tasks || []);
  let logLines = [];
  try {
    logLines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { logLines = []; }
  /* 换模型只算**本次任务**的：relay-log.jsonl 是全生命周期流水（含上一轮任务的换模型记录），
     不按时间窗过滤就会把旧任务的「换模型：A → B → C」串进本次报告。本次起点记在 run-state 的 _session_start_at。 */
  let sessionStart = 0;
  try { sessionStart = Number((runStateRead() || {})._session_start_at) || 0; } catch (e) { }
  const rows = tasks.map(t => {
    let last = null;
    try { last = inboxLatest(t.key, 'done'); } catch (e) { last = null; }
    const swapped = logLines
      .filter(r => (r.ev === 'watch_ops_swap' || r.ev === 'model_swap') && r.key === t.key && r.ok !== false
        && (!sessionStart || (Date.parse(r.ts || '') || 0) >= sessionStart - 60000))
      .map(r => r.model || r.to || '').filter(Boolean);
    return {
      key: t.key,
      agent: t.agent || '',
      status: t.status || '',
      started_ms: t.started_ms || 0,
      meter: t.meter || '',
      handoff: t.handoff || '',
      swapped,
      receipt: last ? {
        outcome: String(last.outcome || ''),
        summary: briefText(String(last.summary || ''), 200),
        quota_exhausted: last.quota_exhausted,
        task_complete: last.task_complete,
      } : null,
    };
  });
  let files = [];
  try { files = fs.readdirSync(OUT).sort(); } catch (e) { files = []; }
  return { cp, rows, files };
}

function writeTotalProgress() {
  const { cp, rows, files } = collectTotalProgress();
  const lane = (cp.lanes && cp.lanes.relay) || {};
  const B = [];
  B.push('# 任务总执行进度（总监控进程收尾时生成）', '');
  B.push(`- 生成时间：${stamp()}`);
  B.push(`- 任务：${(cp.task && cp.task.title) || cfg.task.title || '（未命名）'}`);
  B.push(`- 链状态：${cp.phase || ''} / ${cp.status || ''}`);
  B.push(`- 接力位完成：${lane.done != null ? lane.done : '?'}/${lane.total != null ? lane.total : rows.length}（跳过 ${lane.skipped || 0}）`);
  B.push('');
  rows.forEach(r => {
    B.push(`## ${r.key} · ${r.agent}`, '');
    B.push(`- 结束状态：${r.status || '（未知）'}`);
    if (r.started_ms) B.push(`- 开始时间：${new Date(Number(r.started_ms)).toLocaleString('zh-CN')}`);
    if (r.meter) B.push(`- 额度记账：${r.meter}`);
    B.push(`- 换模型：${r.swapped.length ? r.swapped.join(' → ') : '无'}`);
    if (r.receipt) {
      B.push(`- 回执：${r.receipt.outcome || '（没写 outcome）'}｜额度耗尽=${r.receipt.quota_exhausted}｜总任务完成=${r.receipt.task_complete}`);
      B.push(`  - 摘要：${r.receipt.summary || '（空）'}`);
    } else {
      B.push('- 回执：（没读到 done 回执）');
    }
    if (r.handoff) B.push(`- 交接：${r.handoff}`);
    B.push('');
  });
  B.push('## 产出目录文件', '', `目录：${OUT}`, '');
  if (files.length) files.forEach(f => B.push(`- ${f}`));
  else B.push('（产出目录为空或读不到）');
  B.push('', '## 说明', '');
  B.push('- 接力软件窗口与进程**保持打开**（未调 07_close、未 taskkill），要接着看或手动关闭都行。');
  B.push('- 监控进程与后台子进程已全部停止。');
  const f = path.join(HOST, 'total-progress.md');
  try { fs.writeFileSync(f, B.join('\n'), 'utf8'); } catch (e) { }
  return { file: f, rows, cp, files };
}

function printTotalProgress(info) {
  say('──────────── 任务总执行进度 ────────────');
  (info.rows || []).forEach(r => {
    const swap = r.swapped.length ? `｜换模型 ${r.swapped.join(' → ')}` : '';
    const rc = r.receipt ? `｜${r.receipt.outcome || ''} ${r.receipt.summary || ''}` : '';
    say(`${r.key} ${r.agent}：${r.status || '?'}${swap}${rc}`);
  });
  say(`总进度文件：${info.file}`);
}

function stopAllButRelay(reason) {
  const killed = { pids: [], images: [] };
  /* 1. 当前进程直接拉起的子进程（适配器操作进程、续跑子进程） */
  for (const ch of Array.from(ACTIVE_CHILDREN)) {
    if (ch && ch.pid && ch.exitCode === null) {
      if (killPidTree(ch.pid)) killed.pids.push(ch.pid);
    }
  }
  /* 2. pids.json / watch-daemon.json 登记的后台与守望进程（不含自己与父进程） */
  const tracked = readPids();
  const d = readWatchDaemon();
  if (d && d.pid) tracked.push({ pid: d.pid, role: 'watch', key: 'watch' });
  if (d && d.owner_pid) tracked.push({ pid: d.owner_pid, role: 'background', key: 'orchestrator', force: true });
  const seen = new Set();
  for (const item of tracked) {
    const pid = Number(item && item.pid);
    if (!pid || seen.has(pid) || pid === process.pid) continue;
    if (!item.force && pid === process.ppid) continue;
    seen.add(pid);
    if (pidAlive(pid) && killPidTree(pid)) killed.pids.push(pid);
  }
  try { if (fs.existsSync(WATCH_DAEMON_FILE)) fs.unlinkSync(WATCH_DAEMON_FILE); } catch (e) { }
  log('watch_final_shutdown', { reason: reason || '', killed_pids: killed.pids, killed_images: killed.images, relay_kept: true });
  return killed;
}

/* 最后一个接力软件彻底停止执行任务 → 返回任务总进度 + 停掉所有进程 + 总监控进程自己退出（接力软件保留） */
function finishWatchChain(reason) {
  ok('最后一个接力软件已彻底停止执行任务 → 总监控进程收尾退出');
  let info = null;
  try { info = writeTotalProgress(); } catch (e) { warn('写任务总进度失败：' + (e && e.message)); }
  if (info) { try { printTotalProgress(info); } catch (e) { } }
  let killed = { pids: [], images: [] };
  try { killed = stopAllButRelay(reason || 'chain_finished'); } catch (e) { warn('停进程时出错：' + (e && e.message)); }
  ok(`已停止所有监控与后台进程（${killed.pids.length} 个进程${killed.images.length ? '、' + killed.images.join('、') : ''}）；接力软件保持打开，不关闭不退出`);
  process.exit(0);
}

// 脚本级兜底：程序监控定期机械检测 checkpoint 是否长时间未更新（不消耗任何额度）
function startStaleWatchdog() {
  const limitMin = Math.max(5, cfg.self.heartbeat_min * 3);
  let fired = false;
  setInterval(() => {
    try {
      if (!fs.existsSync(CP)) return;
      const cp = JSON.parse(fs.readFileSync(CP, 'utf8'));
      /* 链停在人工位 / 已收工 / 已崩溃上报 → 不算卡死，别乱报（守望进程常年在线，尤其要这个判断） */
      const quiet = ['paused', 'finished', 'crashed', 'driver'].includes(String(cp.phase || ''))
        || ['paused', 'finished', 'crashed'].includes(String(cp.status || ''));
      const age = (Date.now() - new Date(cp.updated_at).getTime()) / 60000;
      if (quiet) { fired = false; return; }
      if (age <= limitMin) { fired = false; return; }
      if (!fired) {
        fired = true;
        appendAlert(`checkpoint ${age.toFixed(0)} 分钟未更新（阈值 ${limitMin}），调度者可能卡死。`);
        warn(`checkpoint 已 ${age.toFixed(0)} 分钟没更新，已写 ALERT.md`);
      }
    } catch (e) { }
  }, 60000);
}

/* 检查点周期（self.heartbeat_min 分钟，2026-12-23 补上周期写入）：每隔一个周期把 checkpoint.json
   的 updated_at 刷成现在，表示「调度者还活着」。在这之前 writeCheckpoint 只在阶段/接力位切换时
   落盘，长时间跑同一位时 checkpoint 会「假过期」——「检查点周期」这个设置形同虚设。
   只动时间戳，不改任何进度/状态字段，也不覆盖 paused/finished 的上报。 */
function checkpointHeartbeat() {
  try {
    if (!fs.existsSync(CP)) return;
    const cp = JSON.parse(fs.readFileSync(CP, 'utf8'));
    cp.updated_at = new Date().toISOString();
    fs.writeFileSync(CP, JSON.stringify(cp, null, 2), 'utf8');
  } catch (e) { }
}
function startCheckpointHeartbeat() {
  const min = Math.max(1, Number(cfg.self.heartbeat_min) || 10);
  setInterval(checkpointHeartbeat, min * 60000);
}

/* ==================== 进度快照 ==================== */
const STATS = { relay: { total: (L.relay.length), done: 0, skipped: 0, current: '', swapped: 0 } };

function writeCheckpoint(patch) {
  patch = patch || {};
  // 与上一次的 tasks 合并：单步/续跑时多次调用不能把别人的记录冲掉
  const merged = new Map();
  const activeSlotKeys = new Set((L.relay || []).map(s => s && s.key).filter(Boolean));
  if (patch.phase === 'driver') {
    // --driver 按当前最新配置全量重建初始检查点：丢弃上一轮残留的软件名、状态与额度记录
    (L.relay || []).forEach(s => {
      if (!s || !s.key) return;
      merged.set(s.key, {
        key: s.key,
        lane: s.lane,
        agent: s.agentName,
        status: 'pending',
        subtask: s.subtask || '',
        meter: '',
        handoff: '',
        note: '',
      });
    });
  } else {
    try {
      const old = JSON.parse(fs.readFileSync(CP, 'utf8'));
      if (old && (!old.config_file || path.resolve(old.config_file) === path.resolve(CONFIG))) {
        (old.tasks || []).forEach(t => {
          if (!t || !t.key) return;
          if (!activeSlotKeys.has(t.key)) return;
          merged.set(t.key, t);
        });
      }
    } catch (e) { }
  }
  const rows = Array.from(TASKS.values()).map(t => ({
    key: t.key, lane: t.lane, agent: t.agent,
    status: t.status, subtask: t.subtask, meter: t.meter, handoff: t.handoff, note: t.note,
    inboxLine: t.inboxLine, resumes: t.resumes, started_ms: t.started_ms,
  }));
  rows.forEach(r => merged.set(r.key, r));
  const payload = {
    updated_at: new Date().toISOString(),
    elapsed_min: +((Date.now() - t0) / 60000).toFixed(1),
    phase: patch.phase || 'running',
    status: patch.status || 'running',
    mode: MODE,
    config_file: path.resolve(CONFIG),
    project_dir: WORKDIR,
    task: { title: cfg.task.title || '', goal: (cfg.task.goal || '').slice(0, 300) },
    lanes: {
      relay: { total: STATS.relay.total || L.relay.length, done: STATS.relay.done, skipped: STATS.relay.skipped, current: STATS.relay.current },
    },
    self: { agentId: cfg.self.agentId || 'workbuddy-self', budget: cfg.self.budget, unit: cfg.self.unit, heartbeat_min: cfg.self.heartbeat_min },
    tasks: Array.from(merged.values()),
    skipped: patch.skipped || [],
    alert: fs.existsSync(ALERT),
    note: 'WorkBuddy/脚本自报进度；进程监控据此判读是否卡死/超额；别把 updated_at 写成未来时间',
  };
  try { fs.writeFileSync(CP, JSON.stringify(payload, null, 2), 'utf8'); } catch (e) { }
}

/* ==================== 接力链 ==================== */
let ABORT = false;
/* 停下来是因为"在等人回答"，不是"干完了"。守望模式靠它区分，别把等人当成完工。 */
let NEEDS_ANSWER = false;
/* 链停在人工位/界面位（host_pending / manual_open）：按「前一位停下才起下一位」的规矩，
   这时不是失败，是等人工把这一棒干完；--continue 才会放下一位开跑。 */
let PAUSE_HOST = false;
/* v3.8：总任务已完成（某位回执 task_complete:true）→ 链收工 */
let TASK_COMPLETE = false;
const EXIT_NEEDS_ANSWER = 3;

function failReason(r) {
  if (!r) return '未知原因';
  return r.reason || r.status || '未知';
}

async function runRelaySlot(slot, ctx) {
  /* v3.9 续贴判定：换模型重启 / 同一位续跑 / 中断后 2 分钟内重启 → 不新建任务，直接粘「继续执行」 */
  const resumeNow = isResumeRun(slot, ctx);
  if (resumeNow) ctx = Object.assign({}, ctx, { resumeMark: true });
  const p = promptRelay(slot, ctx);
  taskRow(slot, { status: 'running', started: stamp(), started_ms: Date.now() });
  let r = null;
  if (slot.host || !slot.headless) {
    r = await runOne(slot, p, { resume: resumeNow });
  } else {
    /* handoff.retry = 同一模型重试次数。默认 0：重试该由「换模型候选」来管，
       同一个模型原样再跑一遍多半还是同样的结果，只会白烧额度。
       用户显式在配置里写了 retry > 0 才启用。 */
    for (let attempt = 0; attempt <= cfg.handoff.retry; attempt++) {
      r = await runOne(slot, p, { resume: resumeNow });
      if (r.status === 'fail' && attempt < cfg.handoff.retry) {
        warn(`${slot.key} 失败，重试 ${attempt + 1}/${cfg.handoff.retry}`);
      } else break;
      if (ABORT) break;
    }
  }
  runStateMark(slot.key, r && r.status);   // v3.9：记下这一轮何时结束，下次 2 分钟内重启算续贴
  taskRow(slot, {
    status: r.status, ended: stamp(),
    meter: r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '', handoff: r.handoff || '',
    note: (r.status === 'fail' || r.status === 'skip') ? failReason(r) : '',
  });
  if (r.inboxLine != null) taskRow(slot, { inboxLine: r.inboxLine });   // v3.8：界面位停下时的回执行号，续跑时据此读它的回执
  if (r.receipt) taskRow(slot, { receipt: r.receipt });                 // v3.8：报告里逐位核查技能 / 子智能体 / 是否耗尽
  return r;
}

/* ==================== v3.8：接力只认「额度耗尽」或「总任务完成」 ====================
   用户 2026-12-14：「接力就是要等积分或者额度耗尽后才进行接力。」
   实测 MiniMax 做了一部分就停——不是额度用光，而是任务书只给了它一小块，做完就以为可以交棒。
   现在按回执 + 执行器记账判定这一棒为什么停：
     exhausted = true   额度耗尽（回执 quota_exhausted:true / 状态 limit / 输出里有额度关键词）→ 交给下一位
     exhausted = false  没耗尽就停（回执明说 false，或执行器记账显示用量不到上限一半）→ **同一位接着干**
     exhausted = null   判断不了（回执没写、也没有额度上限可对照）→ 按老规矩交给下一位，但提醒它下次写清
     complete  = true   总任务全部完成 → 整条链收工 */
function stopVerdict(slot, r) {
  const rc = (r && r.receipt) || {};
  const q = quotaInfo(slot, r);
  const limitHit = Boolean((r && r.status === 'limit') || rc.limit_hit === true);
  const hintHit = Boolean(r && r.tail && LIMIT_HINTS.test(r.tail));
  const quotaStopped = Boolean(
    limitHit || rc.quota_exhausted === true || hintHit ||
    (q && (q.kind === 'billing' || q.kind === 'rate_limit'))
  );
  // 额度耗尽优先级最高：不管设没设额度，只要达到设定上限或软件自身额度用光，就必须立即接力，与任务进度/质量无关
  const complete = quotaStopped ? false : (rc.task_complete === true);
  let exhausted = null;
  if (quotaStopped) exhausted = true;
  else if (rc.quota_exhausted === false) exhausted = false;
  else if (r && r.meter && r.meter.unit !== 'none' && r.meter.budget > 0 && !isUiChannel(slot)) {
    const m = r.meter;
    const ratio = m.unit === 'min' ? (m.elapsedMin / m.budget)
      : m.unit === 'call' ? (m.calls / m.budget) : (m.used / m.budget);
    if (isFinite(ratio) && ratio < 0.5) exhausted = false;
  }
  return { complete, exhausted, unknown: exhausted === null && !complete, quota: q };
}

/* 界面位停下（host_pending / manual_open）后自己写的回执：读「停下之后」新增的那些行 */
function receiptsAfterPause(t) {
  const line = Number((t && t.inboxLine) || 0);
  try { return inboxReadAll(t.key).filter(m => m._line > line); } catch (e) { return []; }
}

/* ==================== v3.9 新建/续贴规则 ====================
   用户定的规矩（2026-12-14）：
     · 新接力的任务 = 新建任务后粘贴指令（不要在旧任务里接着聊）；
     · 任务中断后重启 = **换模型重启**，或**被用户中断后 2 分钟内重启**，或同一位续跑——
       这时候**不新建任务**，直接在对话框粘「继续执行任务」的指令（原上下文还在，新建反而丢）。
   判据：同一位置距上一次运行结束 ≤ RESUME_GAP_MS 就算「中断后重启」；换模型/续跑由 ctx 显式标记。 */
const RESUME_GAP_MS = 120000;   // 被用户中断后 2 分钟内重启 = 续贴
const RUN_STATE = path.join(HOST, '.run-state.json');
function runStateRead() { try { return JSON.parse(fs.readFileSync(RUN_STATE, 'utf8')) || {}; } catch (e) { return {}; } }
function runStateMark(key, status) {
  const s = runStateRead();
  s[key] = { endedAt: Date.now(), status: String(status || '') };
  try { fs.writeFileSync(RUN_STATE, JSON.stringify(s), 'utf8'); } catch (e) { }
}
function swapTriedRead(key) {
  const s = runStateRead();
  const arr = s._swapTried && s._swapTried[key];
  return Array.isArray(arr) ? arr.slice() : [];
}
function swapTriedSave(key, arr) {
  const s = runStateRead();
  s._swapTried = s._swapTried || {};
  s._swapTried[key] = Array.isArray(arr) ? arr.slice() : [];
  try { fs.writeFileSync(RUN_STATE, JSON.stringify(s), 'utf8'); } catch (e) { }
}
function swapTriedReset(key) {
  const s = runStateRead();
  if (!s._swapTried || !s._swapTried[key]) return;
  delete s._swapTried[key];
  try { fs.writeFileSync(RUN_STATE, JSON.stringify(s), 'utf8'); } catch (e) { }
}
function swapTriedResetAll() {
  const s = runStateRead();
  if (!s._swapTried) return;
  s._swapTried = {};
  try { fs.writeFileSync(RUN_STATE, JSON.stringify(s), 'utf8'); } catch (e) { }
}
function runEndedAgoMs(key) {
  const s = runStateRead()[key];
  return s && s.endedAt ? (Date.now() - s.endedAt) : null;
}
function isResumeRun(slot, ctx) {
  if (ctx && (ctx.resumeRound || ctx.swapFrom)) return true;   // 同一位续跑 / 换模型重启
  const ago = runEndedAgoMs(slot.key);
  return ago != null && ago <= RESUME_GAP_MS;                  // 中断后 2 分钟内重启
}

/* ==================== 换棒接管：一段话就够 ====================
   这套工具的主场景不是「很多命令行 agent 排队」，而是：
   **一个软件额度用光 → 换下一个软件 → 让它接着把上一棒没做完的干完。**
   界面软件读不了也粘不了 15KB 任务书，所以换棒的注入内容必须短：

     takeover-<key>.txt  ≈ 400 字，整段粘进新软件就能开工
     takeover-<key>.md   同一件事 + 判定证据（结束原因、额度记账、上一棒的交接）
     takeover-plan.md    操作动作单：打开哪个软件、选哪个模型、粘什么

    界面操作由人工或 --watch 进程监控的操作进程执行——开窗口、填字；
    接力台只负责「备料到能一键粘」。这跟 uia.ps1 盲填控件的分工完全不同：
   **谁有能力谁执行，别让脚本去猜别人家的控件。** */
function goalBrief(n) {
  const g = String(cfg.task.goal || '').replace(/\s+/g, ' ').trim();
  if (!g) return '（配置里没填目标：先去问用户一句话目标，别自己编）';
  return g.length > n ? g.slice(0, n) + '…' : g;
}
/* 任务名（接管句式用）：「接管智能体**的任务」里的** = 软件名 + 任务名。
   认人只用真名（软件名 + 任务名），不许只用 r01/g02 这类代号——接力软件不认识代号。
   任务名取这一位的 subtask（超 40 字截断）→ 没有就整体任务标题 → 再没有「总任务」。 */
function taskNameOf(slot) {
  /* 任务名绝不带旧接管句式（「接管智能体「X」的…」是上一棒的句子，不是名字）——清洗后仍为空就用总任务标题 */
  const s = planScopeClean(String((slot && slot.subtask) || '').replace(/\s+/g, ' ').trim());
  if (s) return s.length > 40 ? s.slice(0, 40) + '…' : s;
  return String(cfg.task.title || '').replace(/\s+/g, ' ').trim() || '总任务';
}
/* 接管句式（发给接力软件的指令核心，逐字）：接管智能体「软件名」的「任务名」任务 */
function takeoverSentence(from) {
  return `接管智能体「${(from && from.agentName) || '（未命名软件）'}」的「${taskNameOf(from)}」任务。`;
}
/* 总任务复述（用户 2026-12-14 定稿）：每次有新的接管，都要把总任务 / 目标与验收再复述一遍。
   接管指令里带上这一段，接力位不用翻别的文件就知道总目标是什么。 */
function taskRecapLines() {
  return [
    `- 标题：${cfg.task.title || '（未命名）'}`,
    ...(cfg.task.due ? [`- 时间盒：${cfg.task.due}`] : []),
    `- 目标与验收：${cfg.task.goal || '（未填写，请先向用户确认）'}`,
  ];
}
/* ===== v3.9 接管规范（用户 2026-12-14）：任务初始全部指令唯一源头 + 接管必读清单 + 接管现状三行 ===== */
const TASK_SOURCE = () => path.join(HOST, 'task-source.md');
function writeTaskSource() {
  const B = [];
  B.push('# 任务初始全部指令（task-source.md）· 唯一源头');
  B.push('');
  B.push('> 本文件由执行器按 relay-config.json 的 task 段生成，是「任务最初是怎么说的」的**唯一依据**。');
  B.push('> 接管者 / 续跑者与任何口头摘要、旧交接冲突时，**以本文件为准**。不要改本文件（改了等于改任务）。');
  B.push('');
  B.push('## 原始目标与验收（全文，不截断）');
  B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
  if (cfg.task.due) B.push(`- 时间盒：${cfg.task.due}`);
  B.push(`- 目标与验收：${cfg.task.goal || '（未填写，请先向用户确认）'}`);
  if (cfg.task.instructions) {
    B.push('');
    B.push('## 任务初始全部指令（原文）');
    B.push('');
    B.push(String(cfg.task.instructions));
  }
  B.push('');
  B.push('## 全链分工（谁在哪一棒）');
  B.push('');
  B.push('| 位置 | 智能体 | 任务名 | 本轮负责 | 应产出 |');
  B.push('|---|---|---|---|---|');
  L.relay.forEach(s => {
    B.push(`| \`${s.key}\` | ${s.agentName} | ${taskNameOf(s)} | ${String(s.subtask || '—').replace(/\|/g, '/')} | ${s.deliverable ? '\`' + s.deliverable + '\`' : '—'} |`);
  });
  B.push('');
  B.push('## 产出与协调目录');
  B.push(`- 产物写这里（产出目录）：${OUT}`);
  B.push(`- 任务书 / 交接 / 看板 / 回执（指令目录）：${HOST}`);
  B.push('');
  try { fs.mkdirSync(HOST, { recursive: true }); } catch (e) { }
  try { fs.writeFileSync(TASK_SOURCE(), B.join('\n'), 'utf8'); } catch (e) { warn('task-source.md 写入失败：' + e.message); }
  return TASK_SOURCE();
}
/* 接管必读清单（v3.9）：开工前按顺序读完这些文件，才能完美接管。fromKey 空 = 第一棒/自查清单。 */
function takeoverReadingList(fromKey, fromName) {
  const who = fromName || '上一棒';
  const R = [];
  R.push('**开工前必读清单（按顺序读完再动手，不许跳过、不许只看摘要）**');
  R.push(`- 指令与协调目录（绝对路径）：\`${HOST}\``);
  R.push(`- 产出目录（绝对路径）：\`${OUT}\``);
  R.push(`1. \`${path.join(HOST, 'task-source.md')}\` —— **任务初始全部指令的唯一源头**（总目标 / 验收 / 全链分工，全文无截断）；`);
  if (fromKey) {
    R.push(`2. \`${path.join(HOST, 'handoff-' + fromKey + '.md')}\` —— ${who}的交接：已做完什么、还差什么、卡在哪；`);
    R.push(`3. \`${path.join(HOST, 'output-' + fromKey + '.log')}\` —— ${who}的**全部执行过程记录**（从头到尾的原始输出，不只末尾）；`);
    R.push(`4. 产出目录 \`${OUT}\` 里它已写下的文件 —— **别重写它写好的部分**；发现明显错误（事实/数据/推导/引用/格式硬伤）就改对并完善，改动写进交接；`);
    R.push(`5. \`${path.join(HOST, 'board.md')}\` —— 全链进度白板，谁做到哪了；`);
    R.push(`6. \`${path.join(HOST, 'relay-config.json')}\` —— 任务目标与分工（只看，别改）。`);
  } else {
    R.push(`2. 产出目录 \`${OUT}\` 里已有的文件 —— 先扫一遍再动手；`);
    R.push(`3. \`${path.join(HOST, 'board.md')}\` —— 全链进度白板；`);
    R.push(`4. \`${path.join(HOST, 'relay-config.json')}\` —— 任务目标与分工（只看，别改）。`);
  }
  return R;
}
/* 接管现状三行纪律（v3.9）：开工前必写进交接摘要 / 回执，收工报告逐位核查。 */
function takeoverStatusRule() {
  return [
    '**接管现状三行（必写进交接摘要与回执，缺一行 = 接管不合格，收工报告会标 ⚠）**：',
    '- 上一棒已完成：…（读完 handoff 与输出后的判断，一句话）',
    '- 上一棒未完成：…（真正落到你头上要接着做的那部分）',
    '- 我接着做什么：…（你这一棒先干哪件、再干哪件）',
  ];
}
/* 接手他人产物的两条硬规矩（用户 2026-12-20 定）：不重做已完成部分；有明显错误要改对并完善。 */
function takeoverFixRule() {
  return [
    '**接手他人产物的两条硬规矩（用户定的，违反 = 这一棒不算数）**：',
    '- **不重做**：上一棒已经做完的部分不要再做一遍，也不要推翻重写——先读它的 handoff 与产出，确认哪些已完成，只接着没做完的干。',
    '- **有错必改**：上一棒产物里若有明显错误（事实 / 数据 / 推导 / 引用 / 格式硬伤，结论与证据对不上），要直接改对并补全完善；改完在交接与回执里写明「改了哪一处、原来错在哪、依据是什么」。不是明显错误的地方不要乱改，风格差异不算错误。',
  ];
}
function laneOf(slot) {
  return (L[slot.lane] || []);
}
function prevSlotOf(slot) {
  const arr = laneOf(slot);
  const i = arr.findIndex(s => s && s.key === slot.key);
  return i > 0 ? arr[i - 1] : null;
}
/* 模型怎么落地：命令行能带 --model 就带上（不靠人）；界面只能"让人或操作进程在界面里选"。
   这一行会同时出现在注入话术与动作单里，界面上选模型这件事就不会被忘掉。 */
/* 界面软件是否已经在跑：查 tasklist（gui_process 可以是进程名或 PID）。
   为什么要查：不看就点 exe，会把已经开着的软件再开一个实例——
   多开既浪费内存，还可能两个窗口抢同一个会话。检测结果直接写进接管动作单。 */
function appRunning(slot) {
  const gp = effectiveGuiProcess(slot);
  try {
    if (/^\d+$/.test(gp)) {
      const r = spawnSync('tasklist', ['/FI', 'PID eq ' + gp, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
      const out = String(r.stdout || '');
      const m = out.match(/"([^"]+)","(\d+)"/);
      return m ? { running: true, detail: '已在运行（进程 ' + m[1] + '，PID ' + m[2] + '）' }
               : { running: false, detail: '没在运行（没找到 PID ' + gp + '）' };
    }
    if (!gp) return { running: null, detail: '没填「界面进程名」，执行器检测不了——请人工看一眼任务栏' };
    const names = [gp, /\.exe$/i.test(gp) ? gp : gp + '.exe'];
    for (const nm of names) {
      const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + nm, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
      const out = String(r.stdout || '');
      if (/INFO:|没有运行的任务/i.test(out)) continue;
      const m = out.match(/"([^"]+)","(\d+)"/);
      if (m) return { running: true, detail: '已在运行（进程 ' + m[1] + '，PID ' + m[2] + '）' };
    }
    return { running: false, detail: '没在运行（没找到进程 ' + gp + '）' };
  } catch (e) { return { running: null, detail: '检测出错（' + e.message + '），请人工看一眼任务栏' }; }
}
/* 动作单的四步：先判开没开（已开直接注入/没开才点 exe）→ 新建任务 → 选模型 → 粘话术点运行 */
function takeoverSteps(slot, fTxt, resumeMode) {
  const st = appRunning(slot);
  const open = slot.open_cmd || slot.exe;
  const B = [];
  B.push('1. **先看它开没开着** —— 执行器检测：' + st.detail);
  if (st.running === true) {
    B.push('   → **已经开着：跳过打开，直接用现有窗口注入**（绝不要照着 exe 再点一次，那会多开一个实例）。');
  } else if (st.running === false) {
    B.push('   → **没在运行：用 ' + (open ? ('`' + open + '`') : '它的快捷方式 / 开始菜单') + ' 打开**' + (open ? '' : (' ' + openHint(slot))));
  }
  if (resumeMode) {
    B.push('2. **不新建任务**（更换模型 / 中断续跑：原对话上下文还在，新建会丢失上下文；直接在刚才那个对话里继续）。');
  } else {
    B.push('2. **新建一个任务**（第一次启用该软件必须先新建任务再粘贴指令；不要在旧任务里接着聊，旧上下文已经乱了）。' +
      '**换模型/续跑例外**：若是在同一软件上更换模型重跑，则**不新建任务**，直接在原对话切模型并继续执行刚才的任务。');
  }
  B.push('3. ' + takeoverModelLine(slot));
  B.push('4. 把 `' + path.basename(fTxt) + '` **整段粘进输入框，点发送 / 运行**（别改、别总结）');
  B.push('   粘的这段里已含「开工前必读清单」（task-source.md / handoff / output / board）与「接管现状三行」要求——**别删**。');
  return { steps: B, running: st };
}
function takeoverModelLine(slot) {
  const intensity = String(slot.model_intensity || '').trim();
  const iPart = intensity ? `；**模型使用强度选「${intensity}」**（模型/强度选择器里设置，没有这一档就就近选偏低的一档并在回执里说明）` : '';
  if (!slot.model) return '模型：用这个软件自己的默认模型，不要改。' + iPart;
  const ch = channelOf(slot);
  if (ch === 'argv' || ch === 'pty') return `模型：启动命令里已经带了 ${slot.model}，不用你选。` + iPart;
  return `模型：**开工前先把模型选成 ${slot.model}**（界面上的模型下拉/设置里选）。没有这个选项就用默认，并在回执里写一句你实际用的是哪个。` + iPart;
}
function openHint(slot) {
  const o = slot.open_cmd || slot.exe || '';
  if (o) return `（打开方式：\`${o}\`）`;
  if (slot.gui_process) return `（窗口进程：\`${slot.gui_process}\`，用它的快捷方式/开始菜单打开）`;
  return '（打开方式没填：在界面上把这个软件「打开方式」补上，操作时照此打开即可）';
}
/* 注入原文：核心是「接管智能体『实名』的『任务名』任务」句式 + 总任务复述 + 接手指引。
   用户要求（2026-12-14）：每次有新的接管，都要把总任务 / 目标与验收再复述一遍，
   并让它先摸清上一棒**全部执行过程记录和进度**再接着干；
   认人只用软件名 + 任务名，不许只用代号（接力软件不知道 r01 是谁）。 */
function takeoverText(slot, from, r) {
  if (slot && slot.custom_prompt) {
    writeSkillsIndex();
    const prefix = (r && r.status === 'continue')
      ? '继续执行（原对话续跑，不要新建任务）：\n\n'
      : ((r && r.status === 'resume') ? '接着干（未耗尽继续执行）：\n\n' : '');
    return prefix + slot.custom_prompt;
  }
  const reason = r ? (r.reason || r.status || '上一棒没做完') : '上一棒没做完（额度用光或中途停下）';
  /* meter 有两种形态：runOne 回来的是 Meter 对象（有 .shown），relayLoop 里的 prevMeta 是现成的字符串。
     不归一就会打出「额度记账 undefined」。 */
  const meterShown = r && r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '';
  const meter = meterShown ? `（额度记账 ${meterShown}）` : '';
  const rcptPath = inboxFile(slot.key);
  const fullGoalNote = String(cfg.task.goal || '').length > 400 ? `（完整原文见 ${path.join(HOST, 'task-source.md')}）` : '';
  const B = [];
  B.push(`【你的身份】位置 \`${slot.key}\` · 智能体「${slot.agentName}」 · 当前任务名「${taskNameOf(slot)}」`);
  B.push(`【目录位置】产出目录：${OUT} ｜ 指令目录：${HOST}`);
  B.push(`【完成回执】完成后往 \`${rcptPath}\` 末尾追加一行 JSON：`);
  B.push(`{"type":"done","outcome":"succeeded","summary":"干了什么/发现了什么/还剩什么","files":[],"quota_exhausted":false,"task_complete":false,"skills_used":[],"subagents":[]}`);
  B.push('');
  if (r && r.status === 'continue') {
    /* v3.9：中断后重启（换模型重启 / 被中断后 2 分钟内重启）→ 不新建任务，直接在原对话粘这段 */
    B.push(`继续执行：你（${slot.agentName}）刚才的运行被中断了（${reason}），现在接着把没做完的做完。`);
    B.push('**不要新建任务**——这一段直接粘在原来那个对话里（原上下文都还在，新建反而丢）。');
    B.push('');
    B.push('总任务（每次都复述一遍）：');
    B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
    B.push(`- 目标与验收：${goalBrief(400)}${fullGoalNote}`);
    B.push('');
    B.push(...takeoverReadingList(slot.key, '你上一轮'));
    B.push('');
    B.push(...takeoverStatusRule());
    B.push('');
    B.push(...takeoverFixRule());
    B.push('');
    B.push('接着没做完的继续做；做好的别推翻。');
    if (slot.subtask || slot.deliverable) {
      B.push('');
      B.push('【本棒新增子任务（必须在原进度基础上合并完成）】');
      if (slot.subtask) B.push(`- 新增子任务：${slot.subtask}`);
      if (slot.deliverable) B.push(`- 本轮应产出：${slot.deliverable}`);
    }
    B.push('');
  } else if (r && r.status === 'resume') {
    /* v3.8：同一位额度没用完就停了 → 让它接着干（不是换下一位） */
    B.push(`接着干：你（${slot.agentName}）上一轮在额度 / 积分**没用完**的时候停下了（${reason}）。`);
    B.push('接力只在额度耗尽或总任务完成时才交棒，所以不换人，还是你。');
    B.push('');
    B.push('总任务（每次都复述一遍）：');
    B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
    B.push(`- 目标与验收：${goalBrief(400)}${fullGoalNote}`);
    B.push('');
    B.push(...takeoverReadingList(slot.key, '你上一轮'));
    B.push('');
    B.push(...takeoverStatusRule());
    B.push('');
    B.push(...takeoverFixRule());
    B.push('');
    B.push('接着没做完的继续做，做完手头一块就挑总任务里下一件没做完的事，直到额度用光或总任务全部完成。');
    if (slot.subtask || slot.deliverable) {
      B.push('');
      B.push('【本棒新增子任务（必须在原进度基础上合并完成）】');
      if (slot.subtask) B.push(`- 新增子任务：${slot.subtask}`);
      if (slot.deliverable) B.push(`- 本轮应产出：${slot.deliverable}`);
    }
    B.push('');
  } else if (from) {
    /* ===== 指令正文：接管句式 + 总任务复述（每次接管都重复）+ 执行过程全记录 ===== */
    B.push(takeoverSentence(from));
    B.push(`【来源】上一棒：\`${from.key}\`「${from.agentName || '未命名软件'}」（任务名：${taskNameOf(from)}，结束状态：${reason}${meter}）`);
    B.push('');
    B.push('总任务（每次接管都复述一遍）：');
    B.push(`- 标题：${cfg.task.title || '（未命名）'}`);
    B.push(`- 目标与验收：${goalBrief(400)}${fullGoalNote}`);
    B.push('');
    B.push(`${(from && from.agentName) || '它'} 这一棒结束了：${reason}${meter}。它已经把活干了一部分。**你要接着干：先从零开始是错的，推翻它已做完的部分也是错的。**`);
    B.push('');
    B.push(...takeoverReadingList(from.key, from.agentName));
    B.push('');
    B.push(...takeoverStatusRule());
    B.push('');
    B.push(...takeoverFixRule());
    B.push('');
    B.push('**然后接着它没做完的继续执行**：做好的别推翻，没做完的你接手。');
    if (slot.subtask || slot.deliverable) {
      B.push('');
      B.push('【本棒新增子任务（必须在接管上一棒的基础上合并完成）】');
      if (slot.subtask) B.push(`- 新增子任务：${slot.subtask}（既要完成上一棒未完工作，又要在此基础上把本项新增子任务一并做完）`);
      if (slot.deliverable) B.push(`- 本轮应产出：${slot.deliverable}`);
    }
    B.push('');
    B.push(`产物写到这里（产出目录）：${OUT}`);
  } else {
    B.push('你是这条接力链的第一棒，按下面的范围从零开始做。');
    B.push('');
    B.push(...takeoverReadingList('', ''));
    B.push('');
    B.push(`总任务：${cfg.task.title || '（未命名）'}`);
    B.push(`目标与验收：${goalBrief(400)}${fullGoalNote}`);
    B.push('');
    B.push(`你这一棒负责：${slot.subtask || '把总目标往前推进一步（先挑当前最卡的那一环）'}`);
    if (slot.deliverable) B.push(`必须产出：${slot.deliverable}`);
    B.push(`产物写到这里（产出目录）：${OUT}`);
    B.push('');
    B.push('**开工现状三行（第一棒也要写进交接摘要）**：我先做什么 / 预计还剩什么 / 风险在哪。');
  }
  B.push(takeoverModelLine(slot));
  if (slot.swap_models && slot.swap_models.length) {
    B.push(`换模型候选（用户填的）：${slot.swap_models.join('、')} —— 这一位做不下去时，程序监控可以依次换这些模型重跑同一位；都试过还不行才轮到下一位。`);
  }
  B.push('');
  B.push('三条干活规矩（用户定的，违反 = 这一棒不算数）：');
  B.push('1. **只有额度 / 积分用光，或总任务全部做完并通过验收，才可以停。** 做完手头这一块不是停下的理由——接着做总任务里下一件没做完的事。接力是额度耗尽才交棒。');
  B.push(`2. **开工先建子智能体**：至少 ${cfg.relay.min_subagents} 个一起干，其中**至少 1 个是「校验型」**（校对核验、交叉复查，只出检查结论不写正文），其余执行型分工；建不了就在回执里如实写，不要假装建过。`);
  B.push(`3. **必须用技能**：打开对应 SKILL.md 照做，本棒至少 ${cfg.relay.min_skills} 个，并在 \`skills_used\` 如实填写。`);
  B.push(...skillLocatorLines(slot, { compact: true, limit: 3 }));
  B.push('');
  B.push(`回执（追加一行 JSON 到 ${path.join('inbox', slot.key + '.jsonl')}）：`);
  B.push('{"type":"done","outcome":"succeeded","summary":"干了什么/发现了什么/还剩什么","files":["产物名.md"],');
  B.push(' "quota_exhausted":false,"task_complete":false,"skills_used":["技能名"],"subagents":[{"role":"执行型","task":"…"},{"role":"校验型","task":"核验"}]}');
  B.push('- `quota_exhausted`：额度是否耗尽；`task_complete`：**总任务**是否完成；`skills_used`/`subagents`：实际使用项；第二棒起必写 `"prev_done"/"prev_todo"/"next_do"`。');
  B.push('- 可选额度字段：`"quota_kind":"rate_limit|billing","quota_window":"rolling|weekly|credits","resets_at":"ISO时刻"`。');
  B.push('- 其它：失败写 `outcome:"failed"`；求助写 `{"type":"ask","reason":"…"}`；需人工定夺写 `{"type":"escalation","reason":"…"}`。');
  B.push('纪律：1) 遇到需人工确认或无法继续的卡点如实停下说明，不假装完成；2) 不重做上一棒已完成部分；上一棒产物有明显错误的要改对并完善（改动写进交接与回执），其余不动。');
  return B.join('\n');
}
/* 给人看的那一份：同一件事 + 判定证据 + 三步动作 */
function takeoverDoc(slot, from, r) {
  const fTxt = path.join(HOST, `takeover-${slot.key}.txt`);
  const B = [];
  B.push(`# ${slot.key} 接管包 · ${slot.agentName}`);
  B.push('');
  B.push(`- 什么时候用：${from ? `${from.key}（${from.agentName}）` : '上一棒'}` +
    (r ? `结束在 \`${r.status}\`` : '还没跑过 —— 这份是预先备好的料，等它真停了直接用'));
  B.push(`- 结束原因：${r ? (r.reason || '—') : '—'}`);
  B.push(`- 额度记账：${r && r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '—'}`);
  B.push(`- 它留下的交接：${from ? `\`handoff-${from.key}.md\`` : '—'}`);
  const st = appRunning(slot);
  B.push(`- 软件当前状态：${st.detail}`);
  B.push(`- 要注入的原文：\`${path.basename(fTxt)}\`（**整段粘，别改、别总结**）`);
  B.push('');
  B.push('## 接管要做的四步');
  const resumeMode = !!(r && (r.status === 'continue' || r.status === 'resume'));
  B.push(...takeoverSteps(slot, fTxt, resumeMode).steps);
  B.push('');
  B.push('> 界面注入先试自动通道：`node orchestrator.js --config <配置> --inject ' + slot.key + '`（开窗 + 粘贴 + 回车；控件歧义时拒绝并列出候选）。');
  B.push('> 自动通道拒收时再由人工手动粘贴 —— 谁有能力谁执行，绝不硬猜控件。');
  B.push('');
  B.push('## 注入原文（复制这一段即可）');
  B.push('');
  B.push('```text');
  B.push(fs.existsSync(fTxt) ? fs.readFileSync(fTxt, 'utf8') : takeoverText(slot, from, r));
  B.push('```');
  fs.writeFileSync(path.join(HOST, `takeover-${slot.key}.md`), B.join('\n'), 'utf8');
  return path.join(HOST, `takeover-${slot.key}.md`);
}
function writeTakeoverPackage(slot, from, r) {
  const fTxt = path.join(HOST, `takeover-${slot.key}.txt`);
  fs.writeFileSync(fTxt, takeoverText(slot, from, r), 'utf8');
  const fMd = takeoverDoc(slot, from, r);
  log('takeover_pack', { key: slot.key, from: from ? from.key : '', status: r ? r.status : '' });
  return { txt: fTxt, md: fMd };
}
/* 所有界面位的接管动作单（一份就能照着做完整条链） */
function takeoverPlanText() {
  const all = [].concat(L.relay).filter(Boolean);
  const ui = all.filter(s => { const ch = channelOf(s); return ch === 'gui' || ch === 'manual'; });
  const B = [];
  B.push('# 接管动作单 takeover-plan.md');
  B.push('');
  B.push('> 一个软件额度用光时，**谁来接着干、怎么把它拉起来、粘哪一段**——这份就是答案。');
  B.push('> 由人工或 --watch 进程监控的操作进程照做：开窗口、填字；接力台只把料备齐。');
  B.push('> **续跑例外（v3.9）**：任务中断后换模型重启、或被用户中断后 2 分钟内重启、同一位续跑时，');
  B.push('> **跳过「新建任务」一步**——直接在原对话里粘「继续执行任务」的指令（执行器自动注入时会自己跳过）。');
  B.push('');
  if (!ui.length) {
    B.push('本配置里所有位置都是命令行通道（`argv` / `pty`），换棒由执行器自动完成，**不需要人工接管**。');
    B.push('');
    B.push('如果某一位其实是"只有界面"的软件，在界面上把它的「界面进程名」或「打开方式」填上，再重新生成一次。');
    return B.join('\n');
  }
  B.push(`共 ${ui.length} 个界面位需要人工接管（或由 --watch 操作进程自动重试）：${ui.map(s => '`' + s.key + '` ' + s.agentName).join('、')}`);
  B.push('');
  B.push('| 位置 | 智能体 | 当前状态 | 打开方式 | 模型 | 注入原文 |');
  B.push('| --- | --- | --- | --- | --- | --- |');
  ui.forEach(s => {
    const st = appRunning(s);
    B.push(`| \`${s.key}\` | ${s.agentName} | ${st.detail} | ${s.open_cmd || s.exe || s.gui_process || '**未填**'} | ${s.model || '默认'} | \`takeover-${s.key}.txt\` |`);
  });
  B.push('');
  ui.forEach(s => {
    B.push(`## ${s.key} · ${s.agentName}`);
    B.push('');
    B.push(...takeoverSteps(s, path.join(HOST, 'takeover-' + s.key + '.txt')).steps);
    B.push(`5. 它干完后，回终端跑 \`node orchestrator.js --config <配置> --continue\` 让后面几棒接着走（或让 \`--watch\` 一直守着，它会自己发现）`);
    B.push('');
  });
  return B.join('\n');
}
function writeTakeoverPlan() {
  const f = path.join(HOST, 'takeover-plan.md');
  try { fs.writeFileSync(f, takeoverPlanText(), 'utf8'); } catch (e) { warn('写 takeover-plan.md 失败：' + e.message); }
  return f;
}

async function relayLoop() {
  let prev = null;
  let prevMeta = null;          // 上一棒的 {status, reason, meter}：接管包要用它讲"它为什么停了"
  let consecutiveFail = 0;
  const skipped = [];
  const SMOKE_SKIP = loadSmokeSkipKeys();   // v3.14：快速测试硬失败的位，正式执行略过
  if (SMOKE_SKIP.size) dim(`快速测试未通过的软件（本次正式执行略过）：${[...SMOKE_SKIP].join('、')}`);

  /* 换棒时统一处理：
     - 下一棒是界面位 → 写 takeover-<key>.txt/.md，把"粘这一整段"作为注入内容，并提醒人工或操作进程去开窗口；
     - 下一棒是命令行位 → 什么都不用做，长任务书 + 交接自己会带过去。 */
  const handover = (from, next, r) => {
    if (!next) return null;
    if (!isUiChannel(next)) return null;
    const pkg = writeTakeoverPackage(next, from, r);
    ok(`换棒：${from.key} → ${next.key}（界面位）· 接管话术 ${path.basename(pkg.txt)} · 动作单 takeover-plan.md`);
    appendAlert(`${from.key}（${from.agentName}）结束在 ${r.status}：下一棒 ${next.key}（${next.agentName}）是界面位。` +
      `\n  操作：先看它开没开着（已开就直接注入，别多开实例）→ 没开才点 exe 打开 → **新建一个任务**（不要在旧任务里接着聊）→ ${next.model ? '模型选 ' + next.model + ' → ' : ''}粘 ${path.basename(pkg.txt)} 全文并点发送` +
      `\n  动作单：${path.join(HOST, 'takeover-plan.md')}`);
    writeTakeoverPlan();
    return takeoverText(next, from, r);
  };

  /* ==================== 换模型重试（用户授权） ====================
     用户的要求：
       「一个智能体软件停止干活之后，由用户决定程序监控可以更换这个智能体软件的模型
         继续执行任务，可以更换的模型名称由用户在输入框内输入来决定，
         直到更换的模型都不能执行任务之后再让下一个智能体软件接管任务。」

     落地方式：
       - 用户在界面的接力位上填「换模型候选」（slot.swap_models，逗号分隔的模型名）
       - 这一位失败（fail）或额度用尽（limit）时，**不立刻交给下一位**，
         先拿候选里的下一个模型**重跑同一位**（还是同一个软件、同一个位置，
         只是换模型接着干未完成的活）
       - 候选按填写顺序依次试；**全部候选都试过还不行**，才交给下一位接管
       - 界面位（gui/manual）换不了模型（模型是人在软件里选的）→ 换模型重试只对命令行位生效；
         界面位照旧走「备料 + 人工接管」流程，候选模型写进接管话术供人工参考
     记录：每次换模型都写 relay-log.jsonl（model_swap），最终报告里能看到「谁换了几个模型」。 */
  const swapTried = new Map();   // key -> 已试过的模型（数组）

  /* 在某一位上跑一轮；若它停下且还有候选模型没试过 → 换模型重跑同一位。
     返回 { result, swapped }：swapped 是换模型次数，result 是最后一轮的结果。 */
  async function runWithModelSwap(slot, ctx) {
    const cands = (slot.swap_models || []);
    if (!cands.length) return { result: await runRelaySlot(slot, ctx), swapped: 0 };
    const tried = swapTried.get(slot.key) || swapTriedRead(slot.key);
    if (!swapTried.has(slot.key) && tried.length) swapTried.set(slot.key, tried);
    let cur = (ctx && ctx.swapTo) ? Object.assign({}, slot, { model: ctx.swapTo }) : slot;
    let result = null;
    let swapped = 0;
    let round = tried.length;
    while (true) {
      round++;
      result = await runRelaySlot(cur, ctx);
      const stopped = (result.status === 'fail' || result.status === 'limit');
      if (!stopped) break;
      /* 换模型对命令行位 + 已适配界面自动选模型的软件生效；纯人工选模型的界面位写进接管话术 */
      if (isUiChannel(slot) && !guiAutomatable(slot)) {
        if (cands.length) {
          dim(`${slot.key} 停下（${result.status}）——界面位的模型要人在软件里选，换模型重试不适用；候选模型已写进接管话术：${cands.join('、')}`);
        }
        break;
      }
      const next = await pickNextSupportedModelLive(slot, cands, tried);
      if (!next) {
        if (cands.length) bad(`${slot.key} 的候选模型已全部试过（${tried.join('、')}）仍不行 → 才轮到下一位接管`);
        break;
      }
      tried.push(next);
      swapTried.set(slot.key, tried);
      swapTriedSave(slot.key, tried);
      swapped++;
      const prevModel = cur.model || '(默认)';
      warn(`${slot.key} 用 ${prevModel} 停下（${result.status}）→ 按用户填的候选换模型 **${next}** 重试同一位（第 ${swapped}/${cands.length} 次换）`);
      appendAlert(`${slot.key}（${slot.agentName}）用 ${prevModel} 结束在 ${result.status}：按用户授权换模型 ${next} 重跑同一位（候选 ${cands.join('、')}）。`);
      log('model_swap', { key: slot.key, from: prevModel, to: next, reason: failReason(result), round });
      /* 换模型重跑时，任务书要告诉它「上一个模型已经干到哪了，接着干」。
         注意 prevSlot 保持链上的**真正上一棒**不变（换模型是同一位内部的事，
         不能把「上一个」说成自己）；换模型这件事用 swapFrom/swapTo 单独讲。
         交接文件按轮次备份：新一轮会覆盖 handoff-<key>.md，
         上一轮（上一个模型）的交接必须留一份，否���新模型读不到上轮干了啥。 */
      const prevHandoffFile = result.handoff;
      if (prevHandoffFile && fs.existsSync(prevHandoffFile)) {
        try {
          const bak = prevHandoffFile.replace(/\.md$/, `-swap${round - 1}.md`);
          fs.copyFileSync(prevHandoffFile, bak);
          ctx = Object.assign({}, ctx, { prevSwapHandoff: bak });
        } catch (e) { }
      }
      cur = Object.assign({}, slot, { model: next });
      ctx = Object.assign({}, ctx, {
        prevStatus: result.status,
        prevReason: `上一个模型 ${prevModel} 停下：${failReason(result)}（这是换模型重跑）`,
        prevHandoff: result.tail ? result.tail.slice(-3000)
          : (prevHandoffFile && fs.existsSync(prevHandoffFile) ? fs.readFileSync(prevHandoffFile, 'utf8').slice(-3000) : ctx.prevHandoff),
        prevMeter: result.meter ? (typeof result.meter === 'string' ? result.meter : result.meter.shown) : '',
        swapFrom: prevModel,
        swapTo: next,
      });
      if (ABORT) break;
    }
    return { result, swapped };
  }

  /* v3.8：一位跑完 → 判它为什么停。额度没用完、总任务也没完成 = 提前停工 → **同一位接着干**，
     直到它报额度耗尽（或总任务完成、或续跑次数用完）才轮到下一位。 */
  async function runUntilExhausted(slot, ctx) {
    let r = null, swapped = 0, resumes = 0;
    for (;;) {
      const x = await runWithModelSwap(slot, ctx);
      r = x.result; swapped += x.swapped;
      /* v3.8.1 夜间无人值守：它提问 / 要求人来定 → 执行器自动答复，让同一位带着答复继续（最多 night.max_ask 次） */
      if (NIGHT && (r.status === 'ask' || r.status === 'escalation')) {
        const n = (ASK_COUNTS.get(slot.key) || 0) + 1;
        ASK_COUNTS.set(slot.key, n);
        if (n <= cfg.night.max_ask) {
          const ans = r.status === 'ask' ? cfg.night.ask_answer : cfg.night.escalation_answer;
          answerAdd(slot.key, ans);
          warn(`${slot.key} ${r.status === 'ask' ? '在提问' : '要求人来定'} → 夜间无人值守，已自动答复（第 ${n}/${cfg.night.max_ask} 次），让它继续`);
          appendAlert(`${slot.key}（${slot.agentName}）${r.status === 'ask' ? '提问' : '要求人工定夺'}：${failReason(r)}\n  夜间已自动答复：「${ans.slice(0, 60)}…」——请早上复核它的处理。`);
          log('night_auto_answer', { key: slot.key, kind: r.status, round: n, reason: failReason(r) });
          taskRow(slot, { status: 'running', note: `夜间自动答复 ${n} 次` });
          ctx = Object.assign({}, ctx, {
            prevHandoff: r.tail ? r.tail.slice(-3000) : ctx.prevHandoff,
            prevStatus: 'done', prevReason: '（夜间自动答复后继续）',
          });
          if (ABORT) break;
          continue;
        }
        warn(`${slot.key} 已自动答复 ${cfg.night.max_ask} 次仍在提问 → 不再答复，按「需要人」记录后交给下一位`);
      }
      if (r.status !== 'done') break;
      const v = stopVerdict(slot, r);
      if (v.complete) break;
      if (v.exhausted !== false) {
        if (v.unknown && cfg.relay.until_exhausted) {
          warn(`${slot.key} 的回执没写 quota_exhausted / task_complete：判断不了它是不是提前停工 → 按原规矩交给下一位（任务书已要求它写清这两项）`);
        }
        break;
      }
      if (!cfg.relay.until_exhausted) break;
      if (resumes >= cfg.relay.resume_max) {
        warn(`${slot.key} 已续跑 ${resumes} 次仍未耗尽也未完成 → 不再续跑，交给下一位`);
        appendAlert(`${slot.key}（${slot.agentName}）续跑 ${resumes} 次仍未报额度耗尽 / 总任务完成，已按上限转交下一位。`);
        break;
      }
      resumes++;
      let bak = r.handoff;
      if (r.handoff && fs.existsSync(r.handoff)) {
        try { bak = r.handoff.replace(/\.md$/, `-resume${resumes}.md`); fs.copyFileSync(r.handoff, bak); } catch (e) { }
      }
      warn(`${slot.key} 额度没用完就停了（${failReason(r)}）→ 接力只在额度耗尽时交棒：让它接着干（第 ${resumes}/${cfg.relay.resume_max} 次续跑）`);
      appendAlert(`${slot.key}（${slot.agentName}）在额度未耗尽时停下：不换下一位，让它接着干（第 ${resumes} 次续跑）。`);
      log('early_stop_resume', { key: slot.key, round: resumes, reason: failReason(r) });
      taskRow(slot, { resumes });
      ctx = Object.assign({}, ctx, {
        resumeRound: resumes,
        prevStatus: 'done',
        prevReason: failReason(r),
        prevSwapHandoff: bak,
        prevHandoff: r.tail ? r.tail.slice(-3000) : ctx.prevHandoff,
      });
      if (ABORT) break;
    }
    return { result: r, swapped, resumes };
  }

  for (let i = 0; i < L.relay.length; i++) {
    const slot = L.relay[i];
    const next = L.relay[i + 1] || null;
    if (ABORT) break;
    /* 断点续跑：checkpoint 里已完成/已交人工的位不重跑；
       但用户显式 --slot N 点名的那一位永远重跑（想重来就点名）。 */
    if (RESUME_DONE.has(slot.key) && !(HAS_SLOT && slot.idx === START_RELAY)) {
      dim(`${slot.key} 断点里已完成（或已交人工处理），跳过`);
      STATS.relay.done++;
      continue;
    }
    if (slot.idx < START_RELAY) { dim(`${slot.key} 在 --slot ${START_RELAY} 之前，跳过`); STATS.relay.done++; continue; }
    /* v3.14（用户 2026-12-31）：快速测试里硬失败的软件 → 正式执行略过，直接交下一位。
       用户 --slot N 点名的那一位除外（点名就是要强制跑它）。 */
    if ((SMOKE_SKIP.has(slot.key) || SMOKE_SKIP.has(slot.agentId)) && !(HAS_SLOT && slot.idx === START_RELAY)) {
      warn(`${slot.key}（${slot.agentName}）快速测试未通过 → 按要求略过，直接交下一位`);
      taskRow(slot, { status: 'skipped', note: '快速测试未通过，正式执行略过' });
      skipped.push(slot.key);
      STATS.relay.skipped++;
      log('smoke_skip', { key: slot.key, agent: slot.agentId });
      continue;
    }
    /* v3.8：界面位回执说总任务已完成 → 链收工 */
    if (COMPLETE_KEYS.has(slot.key) && !(HAS_SLOT && slot.idx === START_RELAY)) {
      ok(`${slot.key} 回执报告「总任务已完成」→ 接力链收工，后面的位置不再启动`);
      for (let k = i; k < L.relay.length; k++) {
        if (k === i) { taskRow(slot, { status: 'done', note: '回执 task_complete：总任务已完成' }); STATS.relay.done++; }
        else taskRow(L.relay[k], { status: 'not_needed', note: '总任务已完成，无需接力' });
      }
      TASK_COMPLETE = true;
      writeCheckpoint();
      break;
    }

    /* 这一位如果是全新开跑（不是续跑/换模型重跑），清掉它历史上试过的候选模型，
       否则旧一轮的「已试过」会让本轮额度到顶时误以为候选都试过了，直接交棒下一位。 */
    if (!RESUME_KEYS.has(slot.key) && !SWAP_RESUME_KEYS.has(slot.key)) {
      swapTriedReset(slot.key);
      swapTried.delete(slot.key);
    }
    STATS.relay.current = `${slot.key} ${slot.agentName}`;
    writeCheckpoint();
    /* 界面位一上来就把料备齐：不管它这次跑不跑得起来，人工或操作进程手上都得有可粘的一段话 */
    if (isUiChannel(slot)) {
      const pkg = writeTakeoverPackage(slot, prevSlotOf(slot), prevMeta);
      dim(`${slot.key} 是界面位，接管话术已备好：${path.basename(pkg.txt)}（${pkg.txt}）`);
    }
    const ctx0 = {
      prevHandoff: prev,
      prevStatus: prevMeta ? prevMeta.status : '',
      prevReason: prevMeta ? prevMeta.reason : '',
      prevSlot: prevMeta ? prevMeta.slot : (prevSlotOf(slot) || null),
      prevMeter: prevMeta ? prevMeta.meter : '',
    };
    /* v3.8：--continue 时发现界面位「没耗尽就停」→ 同一位接着干（RESUME_KEYS 里记着续跑次数） */
    if (RESUME_KEYS.has(slot.key)) { ctx0.resumeRound = RESUME_KEYS.get(slot.key); taskRow(slot, { resumes: RESUME_KEYS.get(slot.key) }); }
    /* v3.10：--continue 时发现界面位失败/耗尽且配置了可自动换模型候选 → 换模型重跑同一位 */
    if (SWAP_RESUME_KEYS.has(slot.key)) {
      const sw = SWAP_RESUME_KEYS.get(slot.key);
      ctx0.swapFrom = sw.from;
      ctx0.swapTo = sw.to;
      ctx0.prevStatus = 'fail';
      ctx0.prevReason = `上一个模型 ${sw.from} 停下，自动换模型 ${sw.to} 重跑同一位`;
      log('model_swap', { key: slot.key, from: sw.from, to: sw.to, reason: ctx0.prevReason, round: sw.count });
      STATS.relay.swapped = (STATS.relay.swapped || 0) + 1;
      taskRow(slot, { swapped: sw.count });
    }
    const { result: r, swapped, resumes } = await runUntilExhausted(slot, ctx0);
    if (swapped) {
      STATS.relay.swapped = (STATS.relay.swapped || 0) + swapped;
      taskRow(slot, { swapped });
      log('relay_slot_done', { key: slot.key, status: r.status, swapped });
    }

    if (r.status === 'dry') { STATS.relay.done++; continue; }

    /* v3.8：总任务已完成 → 整条链收工，后面的位置不再启动 */
    const verdict = stopVerdict(slot, r);
    if (r.status === 'done' && verdict.complete) {
      ok(`${slot.key} 回执报告「总任务已完成」→ 接力链收工，后面 ${L.relay.length - i - 1} 个位置不再启动`);
      for (let k = i + 1; k < L.relay.length; k++) taskRow(L.relay[k], { status: 'not_needed', note: '总任务已完成，无需接力' });
      if (r.tail) prev = r.tail.slice(-3000);
      prevMeta = { status: r.status, reason: failReason(r), meter: r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '', slot };
      consecutiveFail = 0;
      STATS.relay.done++;
      TASK_COMPLETE = true;
      writeCheckpoint();
      break;
    }

    if (r.status === 'fail') {
      consecutiveFail++;
      bad(`${slot.key} 失败：${failReason(r)}`);
      skipped.push(slot.key);
      STATS.relay.skipped++;
      log('relay_fail', { key: slot.key, reason: failReason(r), policy: cfg.fault.relay });

      if (consecutiveFail >= cfg.handoff.max_consecutive_skip) {
        bad(`接力链连续失败 ${consecutiveFail} 位，超过上限，中止`);
        appendAlert(`接力链连续失败 ${consecutiveFail} 位，已中止。先修启动命令，再用 --slot 续跑。`);
        ABORT = true;
        break;
      }
      if (cfg.fault.relay === 'stop') {
        bad('策略 relay=stop：中止整条链');
        appendAlert(`策略 relay=stop：${slot.key} 失败即中止。`);
        ABORT = true;
        break;
      }
      // next_slot（默认）：不做额外动作，下一棒接着干（协作链已废弃，没有 cowork_then_next）
      const ho = handover(slot, next, r);
      prev = ho || [prev, `### 注意：${slot.key}（${slot.agentName}）这一棒失败（${failReason(r)}），它的活没人做完，需要你判断是补做还是跳过。`]
        .filter(Boolean).join('\n\n');
      prevMeta = { status: r.status, reason: failReason(r), meter: r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '', slot };
      continue;
    }

    // 它主动喊停：问问题 / 要求人来定。这两种不是"失败"，是"等你回话"。
    if (r.status === 'ask' || r.status === 'escalation') {
      const isAsk = r.status === 'ask';
      if (NIGHT) {
        /* v3.8.1：夜里多次自动答复后它还在问 → 不停链等人，记录后交给下一位 */
        bad(`${slot.key} ${isAsk ? '仍在提问' : '仍要求人来定'}（已自动答复 ${cfg.night.max_ask} 次）：${failReason(r)} → 夜间不停链，交给下一位`);
        appendAlert(`${slot.key}（${slot.agentName}）${isAsk ? '提问' : '要求人工定夺'}超过自动答复上限：${failReason(r)}\n  夜间已转交下一位，请早上复核。`);
        log('night_giveup_ask', { key: slot.key, kind: r.status, reason: failReason(r) });
        STATS.relay.skipped++;
        skipped.push(slot.key);
        const hoN = handover(slot, next, r);
        prev = hoN || [prev, `### 注意：${slot.key}（${slot.agentName}）夜间多次提问未继续（${failReason(r)}），它的活需要你补做或跳过。`].filter(Boolean).join('\n\n');
        prevMeta = { status: r.status, reason: failReason(r), meter: '', slot };
        continue;
      }
      bad(`${slot.key} ${isAsk ? '卡住了，在等你拿主意' : '要求人来定，不能自己往下走'}：${failReason(r)}`);
      appendAlert(`${slot.key}（${slot.agentName}）${isAsk ? '提出疑问' : '要求人工介入'}：${failReason(r)}` +
        `\n  回答：node orchestrator.js --config "${path.resolve(CONFIG)}" --answer ${slot.key}="你的答复"` +
        `\n  然后：node orchestrator.js --config "${path.resolve(CONFIG)}" --continue`);
      log('relay_ask', { key: slot.key, kind: r.status, reason: failReason(r) });
      STATS.relay.skipped++;
      skipped.push(slot.key);
      // 链上后面的人可能依赖这个答案，所以停在这里等人，而不是硬往下走
      ABORT = true;
      NEEDS_ANSWER = true;   // 守望模式据此判断"是在等人，不是干完了"
      break;
    }

    /* 人工位 / 界面位：它停在「等人工干这一棒」。按「前一位停止才起下一位」的规矩，
       整条链停在这里，绝不带着没干完的活去开下一位。 */
    if (r.status === 'host_pending' || r.status === 'manual_open') {
      warn(`${slot.key}（${slot.agentName}）${r.status === 'host_pending' ? '在等人工/操作进程执行' : '软件已打开、在等人工粘贴'}：${failReason(r)}`);
      appendAlert(`${slot.key}（${slot.agentName}）停在 ${r.status}：${failReason(r)}` +
        `\n  整条链已暂停（前一位停下才起下一位）。把它干完后跑：` +
        `\n  node orchestrator.js --config "${path.resolve(CONFIG)}" --continue` +
        `\n  下一位 ${next ? next.key + '（' + next.agentName + '）' : '（无，已是最后一位）'} 才会开始；没干完前别跑 --continue。`);
      PAUSE_HOST = true;
      writeNextStep(next, `**链暂停在 ${slot.key}（${slot.agentName}）**（${r.status}：${failReason(r)}）。\n` +
        `先把它干完（人工粘贴 / 转交执行 / 等它产出），确认完成后再跑 \`--continue\`，下一位才开始。\n` +
        `（规矩：执行链严格串行——前一位停止才起下一位，不是一次全开。）`);
      writeCheckpoint();
      break;
    }

    consecutiveFail = 0;
    if (['done', 'limit', 'dry'].indexOf(r.status) >= 0) STATS.relay.done++;


    if (r.tail) prev = r.tail.slice(-3000);
    else if (r.handoff && fs.existsSync(r.handoff)) prev = fs.readFileSync(r.handoff, 'utf8').slice(-3000);

    if (r.status === 'limit') {
      warn(`${slot.key} 额度用尽，未做完的部分交下一棒`);
      const ho = handover(slot, next, r);       // 额度用光 → 这才是主场景，接管包必须备好
      if (ho) prev = ho;
    }
    prevMeta = { status: r.status, reason: failReason(r), meter: r.meter ? (typeof r.meter === 'string' ? r.meter : r.meter.shown) : '', slot };
    if (r.status === 'skip') warn(`${slot.key} 被跳过`);
    writeCheckpoint();
  }

  return { prev, skipped };
}

/* ==================== 断点 / 单步 / 编排接力 ==================== */
const RESUME_DONE = new Set();
const RESUME_KEYS = new Map();     // v3.8：--continue 时要「同一位接着干」的位置 → 续跑次数
const SWAP_RESUME_KEYS = new Map(); // v3.10：--continue 时需要换模型重跑的界面位 → {from, to, count}
const COMPLETE_KEYS = new Set();   // v3.8：界面位回执 task_complete:true（总任务完成）
const ASK_COUNTS = new Map();      // v3.8.1：夜间自动答复次数（按位置）
(function loadResume() {
  if (!(CONTINUE || STEP)) return;
  try {
    const cp = JSON.parse(fs.readFileSync(CP, 'utf8'));
    if (cp.config_file && path.resolve(cp.config_file) !== path.resolve(CONFIG)) {
      warn('checkpoint 属于另一份配置，本次不沿用它的进度');
      return;
    }
    const slotByKey = new Map();
    (L.relay || []).forEach(s => { if (s && s.key) slotByKey.set(s.key, s); });
    (cp.tasks || []).forEach(t => {
      if (!t) return;
      const slotObj = slotByKey.get(t.key) || null;
      /* v3.8：界面位（host_pending / manual_open）停下后自己写了回执 → 先看它为什么停：
         - 回执 task_complete:true  → 总任务完成，它算完成，后面的位置不再接力
         - 回执 quota_exhausted:false → 它没耗尽就停了：不把它记成「已完成」，同一位重新拉起接着干
         - 回执 failed 或 quota_exhausted:true 且配了可自动换模型的 swap_models → 换下一个模型重跑同一位
         - 没写回执 / 判断不了       → 老行为：当成人工已干完，--continue 放下一位 */
      if (['host_pending', 'manual_open'].indexOf(t.status) >= 0 && !RESUME_KEYS.has(t.key)) {
        const msgs = receiptsAfterPause(t);
        const types = ['done', 'ask', 'escalation'].map(k => [k, msgs.filter(m => m.type === k).pop()]).filter(x => x[1]);
        const last = types.length ? types[types.length - 1] : null;
        if (last && last[0] === 'done') {
          const d = last[1];
          const outc = String(d.outcome || '').toLowerCase();
          const forceQuotaRelay = Boolean(d.limit_hit === true || outc === 'limit' || d.quota_exhausted === true);
          if (d.task_complete === true && !forceQuotaRelay) {
            COMPLETE_KEYS.add(t.key);
            const doneRec = Object.assign({}, t, { status: 'done', receipt: d });
            TASKS.set(t.key, doneRec);
          } else if (slotObj && (outc === 'failed' || forceQuotaRelay) && (slotObj.swap_models || []).length && (!isUiChannel(slotObj) || guiAutomatable(slotObj))) {
            const tried = swapTriedRead(t.key);
            const nextM = pickNextSupportedModel(slotObj, slotObj.swap_models, tried);
            if (nextM) {
              const prevM = tried.length ? tried[tried.length - 1] : (slotObj.model || '(默认)');
              tried.push(nextM);
              swapTriedSave(t.key, tried);
              SWAP_RESUME_KEYS.set(t.key, { from: prevM, to: nextM, count: tried.length });
              dim(`断点：${t.key} 停下后回执 ${outc || 'limit'} → 自动换模型「${nextM}」重跑同一位（第 ${tried.length}/${slotObj.swap_models.length} 次）`);
              return;
            }
          } else if (cfg.relay.until_exhausted && !forceQuotaRelay && d.quota_exhausted === false && outc !== 'failed') {
            const n = Number(t.resumes || 0) + 1;
            if (n <= cfg.relay.resume_max) {
              RESUME_KEYS.set(t.key, n);
              dim(`断点：${t.key} 停下后写了回执——额度没用完（quota_exhausted:false）、总任务也没完成 → 不交给下一位，让它接着干（第 ${n} 次续跑）`);
              return;
            }
            warn(`断点：${t.key} 续跑已达上限 ${cfg.relay.resume_max} 次，仍报未耗尽 → 按上限转交下一位`);
          } else if (cfg.relay.until_exhausted && !forceQuotaRelay) {
            dim(`断点：${t.key} 的回执没写 quota_exhausted / task_complete，判断不了是否提前停工 → 按人工已干完处理`);
          }
        } else if (last && last[0] === 'ask') {
          warn(`断点：${t.key} 停下后在提问（${briefText(last[1].question || last[1].body)}），先 --answer 再续跑`);
        }
      }
      // host_pending / manual_open = 人工位已交接（人干完了才会来 --continue），续跑时不再重开这一位
      if (['done', 'limit', 'dry', 'skip', 'host_pending', 'manual_open', 'not_needed'].indexOf(t.status) >= 0) {
        RESUME_DONE.add(t.key);
        /* v3.10：把断点前已完成位置恢复进 TASKS（附最新 done 回执），避免 --continue 出的 final-report / usage-report 丢掉前半程位置 */
        const lastDone = inboxLatest(t.key, 'done');
        const inferredStatus = (lastDone && (lastDone.limit_hit === true || String(lastDone.outcome || '').toLowerCase() === 'limit' || lastDone.quota_exhausted === true))
          ? 'limit' : t.status;
        TASKS.set(t.key, Object.assign({}, t, { status: inferredStatus }, lastDone ? { receipt: lastDone } : {}));
      }
    });
    if (RESUME_DONE.size) dim(`断点：已有 ${RESUME_DONE.size} 个位置完成过，本次跳过它们`);
  } catch (e) { }
})();

let PLAN_CACHE = null;
function plannedSubagents() {
  if (PLAN_CACHE) return PLAN_CACHE;
  const out = {};
  try {
    const p = JSON.parse(fs.readFileSync(path.join(HOST, 'plan.json'), 'utf8'));
    const s = p.slots || {};
    Object.keys(s).forEach(k => { if (s[k] && s[k].subagents) out[k] = Number(s[k].subagents); });
    if (Object.keys(out).length) dim(`读到规划文件 plan.json：${Object.keys(out).map(k => k + '=' + out[k]).join(', ')}`);
  } catch (e) { }
  PLAN_CACHE = out;
  return out;
}

function prevHandoffOf(slot, list) {
  const i = list.indexOf(slot);
  if (i <= 0) return null;
  const f = path.join(HOST, `handoff-${list[i - 1].key}.md`);
  try { return fs.readFileSync(f, 'utf8').slice(-3000); } catch (e) { return null; }
}

async function runStepOnce() {
  const list = L.relay;
  /* 显式 --slot N 点名就跑那一位（即使断点里它已完成——用户想重来）；
     否则找下一个没跑过的。 */
  const target = HAS_SLOT
    ? (list.find(s => s.idx === START_RELAY) || null)
    : list.find(s => !RESUME_DONE.has(s.key) && !TASKS.get(s.key));
  if (!target) {
    ok('没有待跑的位置了（全部完成或已中止）');
    writeNextStep(null);
    return { done: true, status: 'none' };
  }
  STATS.relay.current = `${target.key} ${target.agentName}`;
  writeCheckpoint(); updateBoard();
  if (!RESUME_KEYS.has(target.key) && !SWAP_RESUME_KEYS.has(target.key)) swapTriedReset(target.key);
  const ctx = { prevHandoff: prevHandoffOf(target, list) };
  if (RESUME_KEYS.has(target.key)) ctx.resumeRound = RESUME_KEYS.get(target.key);   // v3.8：同一位接着干
  let useTarget = target;
  if (SWAP_RESUME_KEYS.has(target.key)) {
    const sw = SWAP_RESUME_KEYS.get(target.key);
    ctx.swapFrom = sw.from;
    ctx.swapTo = sw.to;
    ctx.prevStatus = 'fail';
    ctx.prevReason = `上一个模型 ${sw.from} 停下，换模型 ${sw.to} 在原对话继续执行刚才的任务（不新建任务）`;
    useTarget = Object.assign({}, target, { model: sw.to });
    taskRow(target, { swapped: sw.count });
  }
  const r = await runRelaySlot(useTarget, ctx);
  if (r.written) { /* noop */ }
  if (['done', 'limit'].indexOf(r.status) >= 0) STATS.relay.done++;
  if (r.status === 'fail') { STATS.relay.skipped++; }
  writeCheckpoint(); updateBoard();
  const next = list.find(s => !RESUME_DONE.has(s.key) && !TASKS.get(s.key) && s !== target);
  const paused = (r.status === 'host_pending' || r.status === 'manual_open');
  if (paused) PAUSE_HOST = true;
  writeNextStep(next, paused
    ? `**链暂停在 ${target.key}（${target.agentName}）**（${r.status}：${failReason(r)}）。先把它干完（人工粘贴/转交/等产出），确认完成后再跑 \`--continue\`，下一位才开始。\n（规矩：执行链严格串行——前一位停止才起下一位。）`
    : null);
  return { done: !next, status: r.status, key: target.key };
}

function printStatus() {
  let cp = null;
  try { cp = JSON.parse(fs.readFileSync(CP, 'utf8')); } catch (e) { }
  console.log('');
  if (!cp) { warn('还没有 checkpoint.json，说明还没跑过'); return; }
  console.log(`模式：接力（进程监控 --watch，严格串行）　配置：${path.basename(CONFIG)}`);
  console.log(`界面显示：${cfg.show_windows ? '开（命令行位弹实况窗口，界面位开真软件）' : '关（--no-windows 可临时关）'}`);
  console.log(`进度：${cp.elapsed_min || 0} 分钟前开始，最后更新 ${cp.updated_at}`);
  console.log('');
  (cp.tasks || []).forEach(t => {
    const flag = { done: '✓', limit: '!', fail: '✗', watching: '👁', dead: '💀', host_pending: '⏸', manual_open: '🖐', skip: '→', not_needed: '—', running: '…' }[t.status] || '·';
    console.log(`  ${flag} ${t.key}  ${String(t.agent).padEnd(16)} ${String(t.status).padEnd(13)} ${t.meter || ''}  ${t.note || ''}`);
  });
  const pend = (cp.tasks || []).filter(t => ['pending', 'running'].indexOf(t.status) >= 0).length;
  console.log('');
  console.log(pend ? `还有 ${pend} 个位置没跑完。下一步：--step` : '没有未完成的位置。');
  console.log('');
}

/* ==================== 终局验收门禁（--verify） ==================== */
function verifyRun() {
  const fails = [];
  const warns = [];
  const passes = [];
  const ok = msg => passes.push(`✓ ${msg}`);
  const no = msg => fails.push(`✗ ${msg}`);
  const wn = msg => warns.push(`⚠ ${msg}`);

  /* 1. EXTERNAL_RUNS > 0（真正拉起过外部智能体进程） */
  let externalRuns = 0;
  if (fs.existsSync(LOG)) {
    const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const ln of lines) {
      try {
        const ev = JSON.parse(ln);
        if (ev && ev.ev === 'task_start') externalRuns++;
      } catch (e) { }
    }
  }
  if (externalRuns > 0) ok(`外部智能体拉起次数 EXTERNAL_RUNS = ${externalRuns}`);
  else no('EXTERNAL_RUNS = 0（未检测到 relay-log.jsonl 的 task_start，疑似未真正拉起外部智能体）');

  /* 2. plan.json 存在且有效 */
  let plan = null;
  if (fs.existsSync(PLAN_JSON)) {
    try { plan = JSON.parse(fs.readFileSync(PLAN_JSON, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { plan = null; }
  }
  if (plan && typeof plan === 'object' && Object.keys(plan).length > 0) {
    ok(`plan.json 已落盘（${Object.keys(plan).length} 个位置规划）`);
  } else {
    no(`缺少或无效的 plan.json（${PLAN_JSON}）`);
  }

  /* 3. checkpoint.json 与各已执行接力位 handoff-*.md */
  let cp = null;
  if (fs.existsSync(CP)) {
    try { cp = JSON.parse(fs.readFileSync(CP, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { cp = null; }
  }
  if (!cp || !Array.isArray(cp.tasks)) {
    no(`缺少或无效的 checkpoint.json（${CP}）`);
  } else {
    const pendingRelay = cp.tasks.filter(t => String(t.key || '').startsWith('r') &&
      ['pending', 'running', 'host_pending', 'manual_open'].includes(t.status));
    if (pendingRelay.length) {
      no(`仍有未完成接力位：${pendingRelay.map(t => `${t.key}(${t.status})`).join(', ')}`);
    } else {
      ok('接力链无未完成/挂起位置');
    }
    const executedRelay = cp.tasks.filter(t => String(t.key || '').startsWith('r') &&
      ['done', 'limit', 'fail'].includes(t.status));
    if (!executedRelay.length) {
      no('checkpoint.json 中没有任何已执行的接力位（done/limit/fail）');
    }
    for (const t of executedRelay) {
      const hf = path.join(HOST, `handoff-${t.key}.md`);
      if (!fs.existsSync(hf)) {
        no(`缺少交接文件 handoff-${t.key}.md`);
        continue;
      }
      const txt = fs.readFileSync(hf, 'utf8');
      const has3 = /已完成/.test(txt) && /未完成/.test(txt) && /下一步/.test(txt);
      if (has3) ok(`handoff-${t.key}.md 完整（含 已完成/未完成/下一步）`);
      else wn(`handoff-${t.key}.md 缺少「已完成/未完成/下一步」三段之一`);
    }
  }

  /* 4. usage-report.md 与 final-report.md */
  const usageFile = path.join(HOST, 'usage-report.md');
  if (fs.existsSync(usageFile) && fs.readFileSync(usageFile, 'utf8').trim()) ok('relay/usage-report.md 已生成');
  else no(`缺少 relay/usage-report.md（${usageFile}）`);

  const finalFile = path.join(OUT, 'final-report.md');
  if (fs.existsSync(finalFile) && fs.readFileSync(finalFile, 'utf8').trim()) ok('output/final-report.md 已生成');
  else no(`缺少 output/final-report.md（${finalFile}）`);

  /* 5. output/total-summary.md 存在且含 ## 用量与产出 */
  const totalFile = path.join(OUT, 'total-summary.md');
  if (!fs.existsSync(totalFile)) {
    no(`缺少 output/total-summary.md（${totalFile}）`);
  } else {
    const tt = fs.readFileSync(totalFile, 'utf8');
    if (/##\s*用量与产出/.test(tt)) ok('output/total-summary.md 已生成且含「## 用量与产出」');
    else no('output/total-summary.md 缺少「## 用量与产出」章节');
  }

  /* 6. 遗留人工告警提示 */
  for (const wf of ['needs-human.md', 'hands-required.md', 'ALERT.md']) {
    const p = path.join(HOST, wf);
    if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').trim()) {
      wn(`存在 ${wf}，请确认其中事项已处理`);
    }
  }

  console.log('\n===== 终局验收门禁（--verify） =====');
  passes.forEach(s => console.log('  ' + s));
  warns.forEach(s => console.log('  ' + s));
  fails.forEach(s => console.log('  ' + s));
  console.log('');
  if (fails.length) {
    bad(`验收未通过：还有 ${fails.length} 项未达标（请补齐后再报完成）`);
    return false;
  }
  say(`验收通过（${passes.length} 项全部达标${warns.length ? `，另有 ${warns.length} 条提醒` : ''}）`);
  return true;
}

/* ==================== 用量与产出总表 ==================== */
/* 从 handoff 里读该位自报的四个数；没有就留空，绝不替它编 */
function readSelfReport(key) {
  const o = { token: '', point: '', dur: '', done: '' };
  const f = path.join(HOST, `handoff-${key}.md`);
  if (!fs.existsSync(f)) return o;
  let t = '';
  try { t = fs.readFileSync(f, 'utf8'); } catch (e) { return o; }
  const pick = label => {
    const re = new RegExp('^[ \\t]*[-*][ \\t]*' + label + '[ \\t]*[:：][ \\t]*(.+)$', 'mi');
    const m = re.exec(t);
    return m ? m[1].trim() : '';
  };
  o.token = pick('token');
  o.point = pick('积分');
  o.dur = pick('时长');
  o.done = pick('完成');
  return o;
}
function numOf(s) {
  if (!s) return NaN;
  const m = /(\d+(?:\.\d+)?)/.exec(String(s).replace(/,/g, ''));
  return m ? Number(m[1]) : NaN;
}
/* 任务行里没存模型，按位置号回查一次；接管位的 key（xr01 之类）查不到就写默认 */
function slotModelOf(key) {
  const all = [].concat(L.relay || []);
  const hit = all.find(x => x.key === key);
  return (hit && hit.model) || '默认';
}
function writeUsageReport() {
  const rows = Array.from(TASKS.values()).sort((a, b) => (a.key > b.key ? 1 : -1));
  const f = path.join(HOST, 'usage-report.md');
  const B = [];
  const tEnd = Date.now();
  B.push('# 用量与产出总表（每个智能体消耗了多少、干了什么）');
  B.push('');
  B.push(`- 生成时间：${stamp()}`);
  B.push(`- 项目目录：\`${WORKDIR}\``);
  B.push(`- 总耗时：${((tEnd - t0) / 60000).toFixed(1)} 分钟`);
  B.push(`- 位置数：${rows.length}`);
  B.push('');
  B.push('> 说明：`token` / `积分` 两列**由各位置自报**（从 `handoff-*.md` 的「## 资源与产出」里读）。');
  B.push('> 智能体软件的余额没有本地查询接口，执行器的「额度记账」列是抓输出 usage 行 + 时间推算的**估算值**。');
  B.push('> 两列都给出来，是为了能互相印证；自报为空 = 那位没按要求写，不是 0。');
  B.push('');
  B.push('| 位置 | 智能体 | 模型 | 状态 | 开始 | 结束 | 时长(分) | 额度记账(估) | token(自报) | 积分(自报) | 完成的任务 |');
  B.push('|---|---|---|---|---|---|---|---|---|---|---|');
  let sumDur = 0, sumTok = 0.0, tokN = 0, sumPt = 0.0, ptN = 0;
  const selfMap = new Map();
  rows.forEach(r => {
    const self = readSelfReport(r.key);
    selfMap.set(r.key, self);
    let dur = '';
    if (r.started && r.ended) {
      const d = (new Date(r.ended) - new Date(r.started)) / 60000;
      if (isFinite(d)) { dur = d.toFixed(1); sumDur += d; }
    } else if (self.dur) {
      dur = self.dur;
      const n = numOf(self.dur); if (isFinite(n)) sumDur += n;
    }
    if (!dur) dur = '—';
    const tk = numOf(self.token); if (isFinite(tk)) { sumTok += tk; tokN++; }
    const pt = numOf(self.point); if (isFinite(pt)) { sumPt += pt; ptN++; }
    B.push('| `' + r.key + '` | ' + r.agent +
      ' | ' + slotModelOf(r.key) +
      ' | ' + r.status + (r.note ? '（' + String(r.note).replace(/\|/g, '/') + '）' : '') +
      ' | ' + (r.started ? String(r.started).slice(11, 19) : '—') +
      ' | ' + (r.ended ? String(r.ended).slice(11, 19) : '—') +
      ' | ' + dur +
      ' | ' + (r.meter || '—').replace(/\|/g, '/') +
      ' | ' + (self.token || '—').replace(/\|/g, '/') +
      ' | ' + (self.point || '—').replace(/\|/g, '/') +
      ' | ' + (self.done || '—').replace(/\|/g, '/').slice(0, 160) + ' |');
  });
  B.push('');
  B.push('**合计**：时长 ' + sumDur.toFixed(1) + ' 分钟 · token 自报合计：' +
    (tokN ? sumTok.toFixed(0) + '（' + tokN + ' 位报了数）' : '（没有人报数）') +
    ' · 积分自报合计：' + (ptN ? sumPt.toFixed(0) + '（' + ptN + ' 位报了数）' : '（没有人报数）'));
  B.push('');
  B.push('## 缺口');
  const miss = rows.filter(r => { const s2 = selfMap.get(r.key) || {}; return !s2.token; });
  if (!miss.length) B.push('所有位置都按要求报了 token。');
  else {
    B.push('下面这些位置没报 token，**别当成 0**，要么问它们，要么按「额度记账(估)」估算：');
    B.push('');
    miss.forEach(r => B.push('- `' + r.key + '` ' + r.agent + '（' + r.status + '）'));
  }
  B.push('');
  B.push('## 谁该做什么');
  B.push('');
  B.push('- **执行器 / 人工**：读这张表，把缺口补齐或标注，然后写进 `total-summary.md` 的「用量与产出」一节；');
  B.push('  自报与估算差得离谱的，在 `board.md` 里点出来。');
  B.push('- 人：只看 `total-summary.md` 的用量一节即可，这张表是明细。');
  try { fs.writeFileSync(f, B.join('\n'), 'utf8'); } catch (e) { warn('用量表写入失败：' + e.message); }
  return f;
}

/* ==================== 报告 ==================== */
function writeReport(relayState) {
  const rows = Array.from(TASKS.values());
  const byStatus = s => rows.filter(r => r.status === s).length;
  const laneLine = `接力链 ${STATS.relay.done}/${STATS.relay.total} 完成（严格串行）`;

  const B = [];
  B.push(`# 执行报告（接力）`);
  B.push('');
  B.push(`- 模式：接力（进程监控 --watch）`);
  B.push(`- 项目目录：\`${WORKDIR}\``);
  B.push(`- 起止：${new Date(t0).toISOString().replace('T', ' ').slice(0, 19)} → ${stamp()}（${((Date.now() - t0) / 60000).toFixed(1)} 分钟）`);
  B.push(`- ${laneLine}`);
  B.push(`- 并行上限：${MAXP}${cfg.fault.parallel === 'serial' ? '（同一智能体强制串行）' : '（同一智能体多任务真并行）'}`);
  B.push('- 流水：`relay-log.jsonl`　看板 `board.md`　任务书 `prompt-*.md`　交接 `handoff-*.md`　原始输出 `output-*.log`');
  if (fs.existsSync(ALERT)) B.push(`- **有告警**：见 \`ALERT.md\``);
  B.push('');
  B.push('## 各位置状态');
  B.push('');
  B.push('| 位置 | 车道 | 智能体 | 子任务 | 状态 | 额度记账 |');
  B.push('|---|---|---|---|---|---|');
  rows.sort((a, b) => (a.key > b.key ? 1 : -1)).forEach(r => {
    B.push(`| \`${r.key}\` | ${LANE_META[r.lane] ? LANE_META[r.lane].label : r.lane} | ${r.agent} | ${(r.subtask || '—').replace(/\|/g, '/').slice(0, 40)} | ${r.status}${r.note ? '（' + r.note.replace(/\|/g, '/') + '）' : ''} | ${r.meter || '—'} |`);
  });
  B.push('');
  const pending = rows.filter(r => ['fail', 'host_pending', 'skip', 'dead', 'limit'].indexOf(r.status) >= 0);
  B.push('## 需要人工处理');
  if (!pending.length) B.push('没有。全部位置正常结束。');
  else pending.forEach(r => B.push(`- \`${r.key}\` ${r.agent}：${r.status}${r.note ? ' —— ' + r.note : ''}${r.handoff ? `（交接：${path.basename(r.handoff)}）` : ''}`));
  B.push('');
  B.push('## 降级与接管记录');
  const deg = rows.filter(r => /接管|失效|降级/.test(r.note || ''));
  if (!deg.length) B.push('本次未触发降级。');
  else deg.forEach(r => B.push(`- \`${r.key}\`：${r.note}`));
  B.push('');
  /* 换模型记录：让用户看得见「谁换了模型、换成什么、最后行不行」 */
  const swapRows = [].concat(L.relay).filter(s => (s.swap_models || []).length);
  B.push('## 换模型接力');
  if (!swapRows.length) B.push('本次没有位置填「换模型候选」（没填就不换模型，执行结束或中断后直接启用下一个软件）。');
  else {
    B.push('| 位置 | 候选模型（用户填） | 本次换了几次 | 最终状态 |');
    B.push('|---|---|---|---|');
    swapRows.forEach(s => {
      const row = TASKS.get(s.key);
      const n = row && row.swapped != null ? row.swapped : 0;
      B.push(`| \`${s.key}\` ${s.agentName} | ${s.swap_models.join('、')} | ${n} | ${row ? row.status : '—'} |`);
    });
    B.push('');
    B.push(`本次共换模型 **${(STATS.relay.swapped || 0)}** 次。规则：候选按填写顺序依次试，**全试过还不行**才启用下一个软件；没填候选则直接启用下一个软件。`);
    B.push('明细在 `relay-log.jsonl` 的 `model_swap` 事件里。');
  }
  B.push('');
  /* v3.9 额度语义：从 relay-log 的 task_end 事件里取每次停下的额度判定 */
  const quotaRows = [];
  try {
    fs.readFileSync(LOG, 'utf8').split(/\r?\n/).forEach(line => {
      if (!line.trim()) return;
      try { const e = JSON.parse(line); if (e.ev === 'task_end' && e.quota) quotaRows.push(e); } catch (err) { }
    });
  } catch (e) { }
  B.push('## 额度语义（v3.9）');
  if (!quotaRows.length) B.push('本次没有识别到额度 / 限流事件。');
  else {
    B.push('| 位置 | 停下状态 | 类型 | 额度窗口 | 重置时间 | 判定来源 |');
    B.push('|---|---|---|---|---|---|');
    quotaRows.forEach(e => {
      const q = e.quota;
      B.push(`| \`${e.key}\` | ${e.status} | ${q.kind === 'billing' ? '计费拒绝（不会重置）' : q.kind === 'rate_limit' ? '限流（会重置）' : (q.kind || '—')} | ${q.window || '—'} | ${q.resetsAt ? new Date(q.resetsAt).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '未提供'} | ${q.source || '—'} |`);
    });
    B.push('');
    B.push('规则：`billing`（欠费/套餐）**不进「等重置」**，直接换下一位；`rate_limit` 的重置时间写进交接，供后续排期参考。');
  }
  B.push('');
  if (EXTERNAL_RUNS === 0) {
    B.push('## ⚠️ 一个外部智能体进程都没起来');
    B.push('');
    B.push('这份报告里 `EXTERNAL_RUNS = 0`，意味着**执行器没有成功拉起任何外部智能体**。');
    B.push('如果任务却"完成了"，说明是**调度者自己动手做的**——这正是要避免的：');
    B.push('下一位智能体的额度没被用上，接力/编排也就名存实亡。');
    B.push('');
    B.push('排查顺序：');
    B.push('1. 看 `ALERT.md` 与 `repair-*.md`，启动命令是不是根本没配对；');
    B.push('2. 跑一次 `node orchestrator.js --config <配置> --dry-run`，逐条核 argv；');
    B.push('3. 确认实际执行的是 `orchestrator.js`，而不是把生成的计划/任务书当成任务自己直接做完了。');
    B.push('');
  } else {
    B.push(`本次真正拉起的外部智能体进程：**${EXTERNAL_RUNS} 个**。`);
    B.push('');
  }
  /* v3.8：执行纪律核查——技能用了没、子智能体建了没（含校验型没）、是不是没耗尽就停了 */
  B.push('## 执行纪律核查（v3.8）');
  B.push('');
  B.push(`规矩：接力只在额度耗尽或总任务完成时发生（没耗尽就停 → 同一位接着干，最多 ${cfg.relay.resume_max} 次）；每位至少 ${cfg.relay.min_subagents} 个子智能体（含 1 个校验型）；至少 ${cfg.relay.min_skills} 个技能。`);
  B.push('');
  B.push('| 位置 | 智能体 | 技能 | 子智能体 | 额度耗尽 | 总任务完成 | 续跑次数 | 核查 |');
  B.push('|---|---|---|---|---|---|---|---|');
  const discRows = L.relay.map(s => TASKS.get(s.key)).filter(Boolean);
  const discBad = [];
  discRows.forEach(r => {
    const rc = r.receipt || {};
    const sk = Array.isArray(rc.skills_used) ? rc.skills_used : null;
    const sub = Array.isArray(rc.subagents) ? rc.subagents : null;
    const hasChk = sub ? sub.some(x => /校验|校对|核验|复核|review|verify|check/i.test(String((x && x.role) || '') + ' ' + String((x && x.task) || ''))) : false;
    const ran = ['done', 'limit', 'fail', 'host_pending', 'manual_open'].indexOf(r.status) >= 0;
    const issues = [];
    if (ran && sk && sk.length < cfg.relay.min_skills) issues.push('技能用少了');
    if (ran && sk === null) issues.push('回执未报技能');
    if (ran && rc.subagents_unavailable === true) issues.push('建不了子智能体（已声明）');
    else if (ran && sub && sub.length < cfg.relay.min_subagents) issues.push('子智能体少了');
    else if (ran && sub && !hasChk) issues.push('没有校验型');
    else if (ran && sub === null) issues.push('回执未报子智能体');
    /* v3.9 接管现状核查：第二棒起 handoff/回执必须有三行 */
    {
      const slotOfKey = L.relay.find(s => s.key === r.key);
      const idxN = slotOfKey ? slotOfKey.idx : (parseInt(String(r.key).replace(/\D/g, ''), 10) || 1);
      const hfPath = path.join(HOST, `handoff-${r.key}.md`);
      let hfText = '';
      try { hfText = fs.existsSync(hfPath) ? fs.readFileSync(hfPath, 'utf8') : ''; } catch (e) { }
      const hasStat = (/接管现状/.test(hfText) && !/回执未报接管现状/.test(hfText))
        || !!(rc.prev_done && rc.prev_todo && rc.next_do);
      if (ran && idxN > 1 && !hasStat) issues.push('缺接管现状');
    }
    if (issues.length) discBad.push(`\`${r.key}\` ${r.agent}：${issues.join('、')}`);
    B.push(`| \`${r.key}\` | ${r.agent} | ${sk ? sk.length + ' 个' : '—'} | ${sub ? sub.length + ' 个' + (hasChk ? '（含校验型）' : '（无校验型）') : rc.subagents_unavailable ? '建不了' : '—'} | ${rc.quota_exhausted === true ? '是' : rc.quota_exhausted === false ? '否' : '未报'} | ${rc.task_complete === true ? '是' : '否/未报'} | ${r.resumes || 0} | ${issues.length ? '⚠ ' + issues.join('、') : '合规'} |`);
  });
  B.push('');
  if (!discRows.length) B.push('（本次没有接力位跑过。）');
  else if (!discBad.length) B.push('核查结论：跑过的位置都按规矩报了技能、子智能体（含校验型）和停止原因。');
  else {
    B.push('核查结论：以下位置**没按规矩做**（任务书里已写明，属于执行方未遵守）：');
    discBad.forEach(x => B.push(`- ${x}`));
    B.push('');
    B.push('处置建议：这类位置交回的产物先让校验型子智能体复核一遍；也可以在配置里把 `min_subagents` / `min_skills` 调成 0 关掉核查。');
  }
  B.push('');
  /* v3.8.1 夜间无人值守记录 */
  if (NIGHT) {
    B.push('## 夜间无人值守记录');
    B.push('');
    const asks = Array.from(ASK_COUNTS.entries()).filter(x => x[1] > 0);
    const nightSkip = rows.filter(r => r.lane === 'relay' && /夜间/.test((r.note || '') + ' ' + (r.reason || '')));
    if (!asks.length && !nightSkip.length) B.push('本次没有触发自动答复，也没有位置因夜间无人操作被跳过。');
    if (asks.length) {
      B.push('**自动答复过的位置**（它提问时协调者按「最佳判断继续」代答，请复核它的处理）：');
      asks.forEach(x => B.push(`- \`${x[0]}\`：自动答复 ${x[1]} 次（上限 ${cfg.night.max_ask}）`));
      B.push('');
    }
    if (nightSkip.length) {
      B.push('**夜间被跳过 / 超时的位置**（界面位无法自动操作，早上可 `--slot N` 补做）：');
      nightSkip.forEach(r => B.push(`- \`${r.key}\` ${r.agent}：${r.status} —— ${r.note || r.reason || ''}`));
      B.push('');
    }
    B.push(`监控方式：进程监控 --watch（自动续跑、操作进程重试、卡死/额度判停、写 hands-required.md）；防休眠由用户自行设置。`);
    B.push('');
  }
  B.push('## 下一步');
  B.push(`1. 先看 \`ALERT.md\` 与上面「需要人工处理」。`);
  B.push(`2. 逐份读 \`handoff-*.md\` 的「交接摘要」，核对未完成项。`);
  B.push(`3. 看板 \`board.md\` 是各位置交换信息的汇总；可据此整合产出 \`total-summary.md\`。`);
  const retry = rows.filter(r => r.status === 'fail' && r.lane === 'relay').map(r => +r.key.slice(1)).filter(n => n > 0);
  B.push(retry.length ? `4. 修好失败位的启动命令后，用 \`--slot ${Math.min(...retry)}\` 续跑。` : '4. 要补跑就改配置后重跑；想从断点接着跑用 `--continue`。');
  B.push('');
  B.push(`> 额度记账说明：本脚本读不到厂商真实剩余积分，只能从 CLI 输出里正则抓 token 数并累计；抓不到就标「估算」。以它做上限判断是粗粒度的，别当成准确余额。`);

  const f = path.join(OUT, 'final-report.md');
  fs.writeFileSync(f, B.join('\n'), 'utf8');
  return f;
}

/* ==================== 守望模式（--watch） ====================
   不让人盯着屏幕点「继续」：有答复进来就自动续跑，跑完就退出。
   它不自己干活，只负责在最合适的时机把 `--continue` 拉起来（子进程，输出照样看得见）。 */
const WATCH_POLL_MS = Number(process.env.RELAY_WATCH_POLL_MS) || Math.max(1, Number(cfg.watch.poll_sec) || 3) * 1000;
const WATCH_MAX_MIN = Number(process.env.RELAY_WATCH_MAX_MIN) || Math.max(1, Number(cfg.watch.max_min) || 480);

function readCp() {
  try { return JSON.parse(fs.readFileSync(CP, 'utf8')) || {}; } catch (e) { return {}; }
}

/* v3.8：程序监控规则（零 token）。--watch 就是「自动生成的监控程序」，按这张表干活：
   R1 接力位没耗尽就停   → 执行器让同一位接着干（relayLoop 里实现，最多 resume_max 次）
   R2 界面位停下后写回执 → 守望进程发现新回执就自动续跑（不用人守着敲 --continue）
   R3 界面位长时间没回执 → 写 hands-required.md + ALERT，交给人去动手
   R4 有人回答了 ask     → 立即续跑（老规则）
   R5 进程卡死无输出     → runSlot 里按 stall_min 判卡死并结束（fail → 换模型或下一位）
   规则同时落成 monitor-rules.json 给人看。 */
function monitorRules() {
  return {
    version: '3.9',
    note: '程序监控（--watch）按这些规则自动处理，不消耗 token；需要动手的事写进 hands-required.md，由人或 --watch 操作进程处理',
    until_exhausted: cfg.relay.until_exhausted,
    resume_max: cfg.relay.resume_max,
    stall_min: cfg.watch.stall_min,
    receipt_wait_min: cfg.watch.receipt_wait_min,
    poll_sec: Math.round(WATCH_POLL_MS / 1000),
    max_min: WATCH_MAX_MIN,
    rules: [
      { id: 'R1', when: '接力位回执 done，且 quota_exhausted=false、task_complete=false', then: `同一位接着干（最多 ${cfg.relay.resume_max} 次）；仍报未耗尽才交给下一位` },
      { id: 'R2', when: '界面位（host_pending）停下后写了新回执', then: '自动续跑：执行器按回执判断——没耗尽→同一位接着干；耗尽→下一位；总任务完成→整条链收工' },
      { id: 'R3', when: `界面位停下后 ${cfg.watch.receipt_wait_min} 分钟没有回执`, then: '写 hands-required.md + ALERT.md，交由人工或 --watch 操作进程处理（新建任务、选模型、粘贴指令）' },
      { id: 'R4', when: '有人用 --answer 回答了某位的提问', then: '立即续跑，答复自动注入下一份任务书' },
      { id: 'R5', when: `接力位进程 ${cfg.watch.stall_min} 分钟没有任何输出（0 = 关闭）`, then: '判卡死并结束该进程 → 有换模型候选就换模型重跑同一位，否则交给下一位' },
      { id: 'R6', when: '接力位回执 task_complete=true', then: '总任务完成，整条链收工，后面的位置不再启动' },
      { id: 'R7', when: '输出命中 agent-state-rules.json 的 blocked 规则（登录菜单/主题选择器/权限弹窗/更新提示等）', then: '立即结束该进程并写 hands-required.md 等人动手，不干等 stall_min；启动宽限内的无输出不算卡死' },
    ].concat(NIGHT ? [
      { id: 'N1', when: '接力位提问（ask）/ 要求人来定（escalation）', then: `自动答复「按最佳判断继续」并让同一位接着做，最多 ${cfg.night.max_ask} 次；仍不继续 → 记录后交给下一位，不停链` },
      { id: 'N2', when: '界面位（桌面软件）无法自动注入指令', then: '写 hands-required.md，由 --watch 操作进程按需重试（打开软件 → 新建任务 → 选模型 → 粘贴话术 → 点发送）或人工处理' },
      { id: 'N3', when: `界面位注入成功后 ${cfg.watch.receipt_wait_min} 分钟没写回执`, then: '视为这一位超时，记录后交给下一位' },
    ] : []),
    night: NIGHT,
  };
}
function writeMonitorRules() {
  const f = path.join(HOST, 'monitor-rules.json');
  try { fs.writeFileSync(f, JSON.stringify(monitorRules(), null, 2), 'utf8'); } catch (e) { warn('monitor-rules.json 写入失败：' + e.message); }
  /* 一键启动程序监控：.bat 内容必须纯 ASCII（cmd 按 OEM 代码页读 .bat，中文会破坏语法），
     所以 .bat 只负责转调同目录的 watch.ps1（UTF-8 BOM，PowerShell 能正确读中文路径）。 */
  const bat = path.join(HOST, '启动程序监控.bat');
  const B = [
    '@echo off',
    'rem Program monitor (zero token): auto-resume on receipts/answers, stall watch, hands-required alerts.',
    'rem Rules: monitor-rules.json (same folder). Close this window to stop watching.',
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0watch.ps1"',
    'pause',
  ];
  const ps1 = path.join(HOST, 'watch.ps1');
  const PS = [
    '# 程序监控（零 token）：界面位写回执自动续跑、有人答复自动续跑、长时间没回执写 hands-required.md。',
    '# 规则见同目录 monitor-rules.json。关掉本窗口即停止守望。',
    `$ErrorActionPreference = 'Stop'`,
    `Set-Location -LiteralPath "${WORKDIR.replace(/"/g, '""')}"`,
    `& "${process.execPath.replace(/"/g, '""')}" "${path.resolve(__filename).replace(/"/g, '""')}" --config "${path.resolve(CONFIG).replace(/"/g, '""')}" --watch`,
    'exit $LASTEXITCODE',
  ];
  const runBat = path.join(HOST, '一键开跑.bat');
  const runPs1 = path.join(HOST, 'run.ps1');
  const RB = [
    '@echo off',
    'rem One-click run: starts orchestrator (--yes) with automatic model swap & relay handoff.',
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1"',
    'pause',
  ];
  const RPS = [
    '# 一键开跑：自动拉起后台程序监控与接力链（停了自动换候选模型，全试过自动换下一个软件）。',
    `$ErrorActionPreference = 'Stop'`,
    `Set-Location -LiteralPath "${WORKDIR.replace(/"/g, '""')}"`,
    `& "${process.execPath.replace(/"/g, '""')}" "${path.resolve(__filename).replace(/"/g, '""')}" --config "${path.resolve(CONFIG).replace(/"/g, '""')}" --yes`,
    'exit $LASTEXITCODE',
  ];
  try {
    fs.writeFileSync(bat, B.join('\r\n') + '\r\n', 'utf8');
    fs.writeFileSync(ps1, '\uFEFF' + PS.join('\r\n') + '\r\n', 'utf8');
    fs.writeFileSync(runBat, RB.join('\r\n') + '\r\n', 'utf8');
    fs.writeFileSync(runPs1, '\uFEFF' + RPS.join('\r\n') + '\r\n', 'utf8');
  } catch (e) { }
  return f;
}

function pendingAnswerKeys() {
  const a = answersRead();
  return Object.keys(a).filter(k => (a[k] || []).some(x => !x.consumed));
}

const SMOKE_STATE = { passed: false, ran: false };
const SMOKE_MARKER = path.join(HOST, '.smoke-passed.json');
function smokeConfigSig() {
  try {
    const st = fs.statSync(CONFIG);
    return `${path.resolve(CONFIG)}|${st.size}|${Math.round(st.mtimeMs)}`;
  } catch (e) { return `${path.resolve(CONFIG)}|0|0`; }
}
function smokeMarkerValid() {
  try {
    const d = JSON.parse(fs.readFileSync(SMOKE_MARKER, 'utf8')) || {};
    // v3.14：测过同配置就算数（无论当时是否全绿）——「测试结束立即正式执行」，一次任务只测一次
    return !!(d.sig === smokeConfigSig() && (d.ran || d.passed));
  } catch (e) { return false; }
}
function writeSmokeMarker(passed) {
  try { fs.writeFileSync(SMOKE_MARKER, JSON.stringify({ passed: passed !== false, ran: true, sig: smokeConfigSig(), at: stamp() }, null, 2), 'utf8'); } catch (e) { }
}
/* v3.14（用户 2026-12-31）：同配置在近期（60 分钟内）已测过 → 开新轮也不重测，测试完立即衔接正式执行。
   只有配置变了（sig 不匹配）或测得太久（新任务）才清掉重测。 */
function smokeMarkerRecent() {
  try {
    const d = JSON.parse(fs.readFileSync(SMOKE_MARKER, 'utf8')) || {};
    if (!(d.ran || d.passed)) return false;
    if (d.sig !== smokeConfigSig()) return false;
    const at = Date.parse(d.at || '') || 0;
    return (Date.now() - at) <= 60 * 60 * 1000;
  } catch (e) { return false; }
}
function clearSmokeMarker() {
  try { if (fs.existsSync(SMOKE_MARKER)) fs.unlinkSync(SMOKE_MARKER); } catch (e) { }
}
/* v3.14（用户 2026-12-31）：快速测试里硬失败（pass===false）的软件，正式执行时直接略过、交下一位。
   key（rNN）与 agentId 双记，relayLoop 任一命中即跳过。 */
function loadSmokeSkipKeys() {
  try {
    const p = path.join(HOST, 'smoke-report.json');
    if (!fs.existsSync(p)) return new Set();
    const d = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    const set = new Set();
    for (const s of (d.slots || [])) {
      if (!s || s.pass !== false) continue;
      if (s.key) set.add(String(s.key));
      if (s.agent) set.add(String(s.agent));
    }
    return set;
  } catch (e) { return new Set(); }
}
function runContinueChild() {
  return new Promise(resolve => {
    const exe = path.resolve(__filename);
    const cf = path.resolve(CONFIG);
    say(`▸ 续跑：node orchestrator.js --config "${cf}" --continue`);
    const c = spawn(process.execPath, [exe, '--config', cf, '--continue', '--yes', '--non-interactive'], {
      cwd: process.cwd(), stdio: 'inherit', windowsHide: true,
      env: Object.assign({}, process.env, { RELAY_WATCH_SPAWNED: '1', RELAY_SMOKE_PASSED: (SMOKE_STATE.ran || SMOKE_STATE.passed || smokeMarkerValid() || String(process.env.RELAY_SMOKE_PASSED || '') === '1') ? '1' : '' }),
    });
    ACTIVE_CHILDREN.add(c);
    if (c.pid) registerPid({ key: 'continue', role: 'background', pid: c.pid, processName: path.basename(process.execPath) });
    c.on('close', code => { ACTIVE_CHILDREN.delete(c); dim(`续跑结束，退出码 ${code}`); resolve(code); });
    c.on('error', e => { ACTIVE_CHILDREN.delete(c); warn('续跑启动失败：' + e.message); resolve(-1); });
  });
}

/* 正式执行前的快速测试（用户 2026-12-20 定，2026-12-31 改）：打开 → 新建任务 → 注入「你好」→ 运行 → 停止 → 换模型，
   每一位都过一遍。**测试跑完立即衔接正式执行**（用户 2026-12-31 明确要求），失败项只警告不拦停，
   正式执行到坏位时走既有故障处理（换模型/交下一位）。--skip-smoke 可显式跳过测试。 */
function runSmokeTest() {
  return new Promise(resolve => {
    if (SKIP_SMOKE) { dim('已指定 --skip-smoke：跳过快速测试'); SMOKE_STATE.ran = true; return resolve(true); }
    if (String(process.env.RELAY_SMOKE_PASSED || '') === '1') { dim('快速测试已由上级进程跑过，本次不重复'); SMOKE_STATE.ran = true; SMOKE_STATE.passed = true; return resolve(true); }
    if (smokeMarkerValid()) {
      SMOKE_STATE.ran = true;
      dim('本任务快速测试已跑过（整个任务只在开始时测一次），本次不重复');
      return resolve(true);
    }
    const exe = path.join(__dirname, 'smoke-test.js');
    if (!fs.existsSync(exe)) { warn('找不到 smoke-test.js → 跳过快速测试'); SMOKE_STATE.ran = true; return resolve(true); }
    say(`▸ 快速测试：node smoke-test.js --config "${path.resolve(CONFIG)}"`);
    const c = spawn(process.execPath, [exe, '--config', path.resolve(CONFIG)], {
      cwd: process.cwd(), stdio: 'inherit', windowsHide: true, env: cleanChildEnv(),
    });
    ACTIVE_CHILDREN.add(c);
    c.on('close', code => {
      ACTIVE_CHILDREN.delete(c);
      SMOKE_STATE.passed = code === 0;
      SMOKE_STATE.ran = true;
      writeSmokeMarker(code === 0);
      if (code !== 0) {
        warn('快速测试有未通过项（逐位报告见 smoke-report.md）→ 按「测试结束立即正式执行」继续开跑；失败位运行到时走故障处理');
      } else {
        ok('快速测试全部通过');
      }
      resolve(true);   // 测试跑完即放行，衔接正式执行
    });
    c.on('error', e => { ACTIVE_CHILDREN.delete(c); warn('快速测试启动失败：' + e.message); resolve(false); });
  });
}

/* 达到设定额度上限时显式调用该智能体的停止任务进程（06_stop_run） */
async function stopSlotTaskProcess(slot, reason) {
  if (!slot || slot.host || slot.agentId === 'workbuddy-self') {
    return { ok: false, skipped: true, message: '无需调用外部停止进程' };
  }
  const adapter = resolveAgentAdapter(slot);
  if (!adapter) {
    log('agent_stop_task', { key: slot.key, agent: slot.agentId, reason: reason || 'limit', ok: false, skipped: true });
    return { ok: false, skipped: true, message: '未找到适配器' };
  }
  const r = await runAgentOp(slot, '06_stop_run', ['--wait-stop', '6'], 30000);
  log('agent_stop_task', {
    key: slot.key, agent: slot.agentId, reason: reason || 'limit',
    ok: !!(r && r.ok), driver: (r && r.driver) || '', message: (r && r.message) || '',
  });
  if (r && r.ok) ok(`${slot.key}（${slot.agentName}）已调用停止智能体任务进程（06_stop_run）`);
  else dim(`${slot.key}（${slot.agentName}）停止任务进程返回：${(r && r.message) || '已跳过/无运行窗口'}`);
  return r || { ok: false };
}

/* ==================== v3.11：监控进程（--watch）的「动手层」====================
   用户定的架构（2026-12-19）：接力链上软件的日常操作——打开软件 / 新建任务 / 换模型 /
   注入指令 / 点运行 / 点停止——由本进程（--watch）直接调用各软件已经建好的专门操作进程
   （agent-ops/agents/<id>/01…07）完成；有限次重试仍不成写 hands-required.md 交人工处理。
   状态落 .watch-ops/<位置号>.json，可查可续。 */
const WATCH_OPS_DIR = path.join(HOST, '.watch-ops');
function watchOpsEnabled() {
  return !!(cfg.watch && cfg.watch.ops_enabled !== false);
}
function watchOpsRetryMax() {
  const v = cfg.watch && cfg.watch.ops_retry_max;
  return Math.max(0, Number(v == null ? 2 : v) || 0);
}
function watchOpsGapMs() {
  return Math.max(10, Number(cfg.watch && cfg.watch.ops_retry_gap_sec) || 60) * 1000;
}
function watchOpsRead(key) {
  try { return JSON.parse(fs.readFileSync(path.join(WATCH_OPS_DIR, key + '.json'), 'utf8')) || {}; } catch (e) { return {}; }
}
function watchOpsWrite(key, st) {
  try {
    fs.mkdirSync(WATCH_OPS_DIR, { recursive: true });
    fs.writeFileSync(path.join(WATCH_OPS_DIR, key + '.json'), JSON.stringify(Object.assign({ key }, st, { updated_at: stamp() }), null, 2), 'utf8');
  } catch (e) { }
}
function watchOpsClear(key) {
  try { fs.unlinkSync(path.join(WATCH_OPS_DIR, key + '.json')); } catch (e) { }
}
/* 守望进程改某个位置在 checkpoint 里的字段（例如换模型后重置额度计时） */
function cpPatchTask(key, patch) {
  try {
    const o = JSON.parse(fs.readFileSync(CP, 'utf8'));
    const t = (o.tasks || []).find(x => x && x.key === key);
    if (!t) return false;
    Object.assign(t, patch);
    o.updated_at = new Date().toISOString();
    fs.writeFileSync(CP, JSON.stringify(o, null, 2), 'utf8');
    return true;
  } catch (e) { return false; }
}

/* 动手 1：软件窗口没了 → 调 01_start 重新打开（不靠人工守着） */
async function watchOpsEnsureApp(slot) {
  const st = appRunning(slot);
  if (st.running !== false) return { ok: true, action: 'already_running', detail: st.detail };
  const r = await runAgentOp(slot, '01_start', ['--timeout', '40', '--restart-if-no-cdp'], 80000);
  log('watch_ops_start', { key: slot.key, agent: slot.agentId, ok: !!(r && r.ok), driver: (r && r.driver) || '', message: (r && (r.error || r.message)) || '' });
  if (r && r.ok) ok(`[守望动手] ${slot.key}（${slot.agentName}）窗口没了 → 已调 01_start 重新打开`);
  return { ok: !!(r && r.ok), action: '01_start', result: r, detail: st.detail };
}

/* b 动手 2：整条操作链（打开 → 新建/续贴 → 选模型 → 注入 → 发送），用执行器留下的 takeover 话术 */
async function watchOpsInject(slot, resume) {
  const tk = path.join(HOST, `takeover-${slot.key}.txt`);
  if (!fs.existsSync(tk)) return { ok: false, message: `缺少 ${path.basename(tk)}` };
  const pipe = await runAgentOpsPipeline(slot, tk, { resume: !!resume });
  const r = pipe || { ok: false, message: '该软件没有可用的操作进程' };
  log('watch_ops_inject', {
    key: slot.key, agent: slot.agentId, ok: !!r.ok, resume: !!resume,
    steps: (r.steps || []).map(s => `${s.step}${s.ok ? '✓' : '✗'}`).join(' '), message: r.message || '',
  });
  return r;
}

/* b 动手 3：额度到顶 → 先按用户配的 swap_models 换模型重跑**同一位**（都试过才交下一位） */
async function watchOpsSwapModel(slot) {
  if (cfg.watch && cfg.watch.model_swap_on_limit === false) return { ok: false, skipped: true, message: '已关闭「额度到顶先换模型」' };
  const cands = slot.swap_models || [];
  if (!cands.length) return { ok: false, skipped: true, message: '这一位没配 swap_models' };
  const tried = swapTriedRead(slot.key);
  const liveAvail0 = await fetchLiveModelList(slot);
  let next = pickNextSupportedModel(slot, cands, tried, liveAvail0);
  if (!next) return { ok: false, skipped: true, message: '候选模型都试过了' };
  let r3 = await runAgentOp(slot, '03_select_model', ['--model', next], 30000);
  /* 菜单里根本没有这个模型 → 按用户规矩略过它，试下一个候选；全都试过还不行就不换模型 */
  while (r3 && !r3.ok && (r3.model_not_found || (Array.isArray(r3.available_models) && r3.available_models.length))) {
    log('model_skip', { key: slot.key, agent: slot.agentId, model: next, reason: 'live_menu_not_found' });
    warn(`${slot.key} 菜单里没有候选模型「${next}」→ 略过，试下一个候选`);
    if (tried.indexOf(next) < 0) tried.push(next);
    swapTriedSave(slot.key, tried);
    const liveAvail = Array.isArray(r3.available_models) ? r3.available_models : [];
    next = pickNextSupportedModel(slot, cands, tried, liveAvail);
    if (!next) return { ok: false, skipped: true, message: '候选模型都不存在 → 不换模型' };
    r3 = await runAgentOp(slot, '03_select_model', ['--model', next], 30000);
  }
  if (!r3 || !r3.ok) {
    if (tried.indexOf(next) < 0) tried.push(next);
    swapTriedSave(slot.key, tried);
    log('watch_ops_swap', { key: slot.key, agent: slot.agentId, model: next, ok: false, stage: '03_select_model' });
    return { ok: false, model: next, message: (r3 && (r3.error || r3.message)) || '03_select_model 失败' };
  }
  if (tried.indexOf(next) < 0) tried.push(next);
  swapTriedSave(slot.key, tried);
  /* 换模型 = 中断后重启：不新建任务，直接在原对话粘「继续执行」 */
  let text = '';
  try { text = takeoverText(slot, prevSlotOf(slot), { status: 'continue', reason: `额度到上限，换模型「${next}」后在原对话继续执行` }); } catch (e) { text = ''; }
  if (!text) return { ok: false, model: next, message: '生成「继续执行」话术失败' };
  const f = path.join(HOST, `takeover-${slot.key}.swap.txt`);
  try { fs.writeFileSync(f, text, 'utf8'); } catch (e) { return { ok: false, model: next, message: '写换模型话术失败：' + e.message }; }
  /* 换完模型先设一次权限（完全访问/全自动），再注入、再运行（v3.12 权限门） */
  const rPerm = await runAgentOp(slot, '03b_set_permission', [], 30000);
  if (!permissionStepVerified(rPerm)) {
    log('watch_ops_swap', { key: slot.key, agent: slot.agentId, model: next, ok: false, stage: '03b_set_permission' });
    const detail = rPerm && (rPerm.error || rPerm.message || rPerm.verify_error || rPerm.action);
    return { ok: false, model: next, permissionHold: true, message: detail || '03b_set_permission 未核实成功' };
  }
  const r4 = await runAgentOp(slot, '04_input_prompt', ['--text-file', f], 30000);
  if (!r4 || !r4.ok) {
    log('watch_ops_swap', { key: slot.key, agent: slot.agentId, model: next, ok: false, stage: '04_input_prompt' });
    return { ok: false, model: next, message: (r4 && (r4.error || r4.message)) || '04_input_prompt 失败' };
  }
  const r5 = await runAgentOp(slot, '05_send_run', ['--wait-running', '6'], 30000);
  const okAll = !!(r5 && r5.ok);
  log('watch_ops_swap', { key: slot.key, agent: slot.agentId, model: next, ok: okAll, stage: '05_send_run' });
  return { ok: okAll, model: next, message: okAll ? '' : ((r5 && (r5.error || r5.message)) || '05_send_run 失败') };
}

/* 每拍巡检：哪些软件需要本进程亲自动手 */
async function watchOpsTick(cpNow) {
  if (!watchOpsEnabled()) return;
  const now = Date.now();
  const tasks = (cpNow && cpNow.tasks) || [];
  for (const sl of (L.relay || [])) {
    if (!sl || sl.host || sl.agentId === 'workbuddy-self') continue;
    if (!resolveAgentAdapter(sl)) continue;
    const t = tasks.find(x => x && x.key === sl.key);
    if (!t) continue;
    const st = watchOpsRead(sl.key);
    /* 这一位已经结束/交棒（done/limit/skip/...）→ 上一轮遗留的注入待办作废，别在后续任务里再注入一次 */
    if (st && st.need && ['done', 'limit', 'skip', 'not_needed', 'dry'].includes(t.status)) {
      watchOpsClear(sl.key);
      continue;
    }

    /* 1) 执行器注入失败留下的待办：本进程用操作进程重试；次数用完 → 写 hands-required.md 交人工 */
    if (st.need === 'inject') {
      if (now - Number(st.last_try_at || 0) < watchOpsGapMs()) continue;
      const attempts = Number(st.attempts || 0);
      if (attempts >= watchOpsRetryMax()) {
        if (!st.exhausted_notified) {
          const why = st.last_error || '未知原因';
          appendAlert(`${sl.key}（${sl.agentName}）已用操作进程重试 ${attempts} 次仍未注入成功：${why}`);
          writeHandsRequired([
            `[监控进程动手失败] ${sl.key}（${sl.agentName}）重试 ${attempts} 次仍未注入成功：${why}`,
            `动作：打开 ${sl.agentName} → 新建任务或原对话续贴 → 选模型 → 粘贴 relay\\takeover-${sl.key}.txt → 点发送`,
            `动作单：${path.join(HOST, 'takeover-plan.md')}`,
          ]);
          watchOpsWrite(sl.key, Object.assign({}, st, { exhausted_notified: true, exhausted_at: stamp() }));
          warn(`[守望动手] ${sl.key} 重试 ${attempts} 次仍未成 → 已写 hands-required.md 请人工处理`);
        }
        continue;
      }
      const r = await watchOpsInject(sl, st.resume);
      if (r.ok) {
        watchOpsClear(sl.key);
        ok(`[守望动手] ${sl.key}（${sl.agentName}）第 ${attempts + 1} 次重试成功：已打开软件、注入指令并点发送`);
        boardNote(`${sl.key} 由监控进程重试注入成功（${sl.agentName}），等它干完写回执`);
      } else {
        const next = Object.assign({}, st, {
          attempts: attempts + 1,
          last_try_at: now,
          last_error: String(r.message || r.error || ''),
          last_steps: (r.steps || []).map(s => ({ step: s.step, ok: !!s.ok, detail: String(s.detail || '').slice(0, 120) })),
        });
        watchOpsWrite(sl.key, next);
        warn(`[守望动手] ${sl.key} 第 ${attempts + 1} 次重试仍未成：${next.last_error}`);
      }
      continue;
    }

    /* 2) 这一位正在等回执/在跑，但窗口被关掉了 → 直接调 01_start 打开 */
    if (['running', 'watching', 'host_pending', 'manual_open'].includes(t.status)) {
      if (now - Number(st.last_start_at || 0) < watchOpsGapMs()) continue;
      const r0 = appRunning(sl);
      if (r0.running !== false) continue;
      const r = await watchOpsEnsureApp(sl);
      const wasNotified = !!st.reopen_fail_notified;
      watchOpsWrite(sl.key, Object.assign({}, st, {
        last_start_at: now,
        last_start_ok: !!r.ok,
        reopen_fail_notified: r.ok ? false : true,
      }));
      if (!r.ok && !wasNotified) {
        const why = (r.result && (r.result.error || r.result.message)) || '';
        appendAlert(`${sl.key}（${sl.agentName}）窗口已退出，操作进程 01_start 重新打开失败：${why}`);
        writeHandsRequired([
          `[监控进程动手失败] ${sl.key}（${sl.agentName}）窗口已退出（${r.detail || ''}），01_start 重新打开失败：${why}`,
          `动作：人工打开 ${sl.agentName} → 新建任务或原对话续贴 → 选模型 → 粘贴 relay\\takeover-${sl.key}.txt → 点发送`,
          `动作单：${path.join(HOST, 'takeover-plan.md')}`,
        ]);
        warn(`[守望动手] ${sl.key} 重新打开失败 → 已写 hands-required.md 请人工处理`);
      }
      continue;
    }

    /* 3) 这一位已交棒 → 接力软件一律保留（用户 2026-12-20 硬规则：不关闭、不退出，留着现场看结果） */
  }
}

async function watchSupervisor() {
  ensureInbox();
  const t0 = Date.now();
  writeMonitorRules();
  registerPid({ key: 'watch', role: 'watch', pid: process.pid, processName: path.basename(process.execPath), persistent: true });
  writeWatchDaemon({ pid: process.pid, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), state: 'running' });
  /* 监控进程也盯 checkpoint 心跳：执行器要是挂了/卡死了，checkpoint 不再刷新，
     这里按「检查点周期×3」写 ALERT.md 唤人（心跳由执行器写，本进程只读不写）。 */
  startStaleWatchdog();
  startKeepAwake();   // v3.8.1 夜间模式：防休眠由用户自设
  say(`守望（进程监控 --watch）启动：零 token，最长守 ${WATCH_MAX_MIN} 分钟（Ctrl+C 退出）。规则见 ${path.join(HOST, 'monitor-rules.json')}`);
  say(`  · 接力位没耗尽就停 → 同一位接着干（最多 ${cfg.relay.resume_max} 次）`);
  say(`  · 界面位停下后写回执 → 自动续跑；${cfg.watch.receipt_wait_min} 分钟没回执 → 写 hands-required.md 唤人动手`);
  say(`  · v3.11 动手层：注入没成 / 窗口被关 / 额度到顶换模型，都由本进程直接调该软件的操作进程（01…07）完成，${watchOpsRetryMax()} 次重试仍不成写 hands-required.md 交人工处理`);
  say(`答复入口：node orchestrator.js --config "${path.resolve(CONFIG)}" --answer <位置号>="你的答复"`);
  let lastSig = '';
  let started = false;
  let waitingForHuman = false;
  let pausedSince = 0;       // 界面位停下的时刻（用来判「等回执超时」）
  let waitAlerted = false;   // 超时提醒只发一次
  let lastProbeAt = 0;
  let lastOpsAt = 0;         // 动手层巡检节流（appRunning 要查 tasklist，别每拍都查）
  const probeDoneHits = new Map();
  while (true) {
    if (Date.now() - t0 > WATCH_MAX_MIN * 60000) { warn(`守望超过 ${WATCH_MAX_MIN} 分钟，退出`); return; }
    writeWatchDaemon({ pid: process.pid, heartbeat_at: new Date().toISOString(), state: 'running' });
    const cpNow = readCp();
    /* v3.11 动手层（20 秒一拍）：注入重试 / 窗口被关就重开 / 换模型续跑 */
    if (watchOpsEnabled() && Date.now() - lastOpsAt > 20000) {
      lastOpsAt = Date.now();
      try { await watchOpsTick(cpNow); } catch (e) { warn('守望动手层异常：' + (e && e.message)); }
    }

    /* R2 / R3：链停在界面位 → 盯它的回执收件箱，而不是干等人来敲 --continue */
    if (cpNow.status === 'paused' && cpNow.phase === 'paused') {
      if (!pausedSince) pausedSince = Date.now();
      const paused = (cpNow.tasks || []).filter(t => ['host_pending', 'manual_open'].indexOf(t.status) >= 0);
      const pausedAuto = paused;
      let got = null;
      paused.forEach(t => {
        const msgs = receiptsAfterPause(t);
        const d = ['done', 'ask', 'escalation'].map(k => msgs.filter(m => m.type === k).pop()).filter(Boolean).pop();
        if (d && !got) got = { key: t.key, type: d.type };
      });
      /* 设定额度强控（桌面 GUI 位同样生效）：达到设定的分钟上限时调用停止智能体任务进程（06_stop_run）并写 limit 回执立刻接力，与任务进度无关 */
      if (!got && pausedAuto.length) {
        for (const t of pausedAuto) {
          const sl = L.relay.find(s => s && s.key === t.key);
          if (!sl || sl.unit === 'none' || !(Number(sl.budget) > 0)) continue;
          if (sl.unit === 'min') {
            const startedMs = Number(t.started_ms) || pausedSince;
            const elapsedMs = Date.now() - startedMs;
            if (elapsedMs >= Number(sl.budget) * 60000) {
              warn(`界面位 ${t.key} 已达到设定时长额度上限（${sl.budget} 分钟）→ 调用停止智能体任务进程并强制接力（与任务进度无关）`);
              log('limit_hit', { key: t.key, meter: `${(elapsedMs / 60000).toFixed(1)} 分钟 / 上限 ${sl.budget}`, action: cfg.handoff.limit_action, source: 'watch_quota' });
              await stopSlotTaskProcess(sl, 'configured_quota_limit:' + sl.budget + 'min');
              /* v3.11：额度到顶先按用户配的 swap_models 换模型重跑**同一位**（b 直接调 03/04/05），
                 候选都试过或换不成，才按老规矩写 limit 回执交下一位。 */
              const sw = await watchOpsSwapModel(sl);
              if (sw && sw.ok) {
                ok(`[守望动手] ${t.key} 额度到顶 → 已换模型「${sw.model}」并在原对话续跑（不交棒，额度重新计时）`);
                cpPatchTask(t.key, { started_ms: Date.now() });
                probeDoneHits.delete(t.key);
                break;
              }
              if (sw && !sw.skipped) warn(`[守望动手] ${t.key} 换模型未成（${sw.message || ''}）→ 按额度到顶交棒给下一位`);
              const rec = {
                type: 'done',
                outcome: 'limit',
                limit_hit: true,
                quota_exhausted: true,
                task_complete: false,
                summary: `已达到设定额度上限 ${sl.budget} 分钟，已调用停止智能体任务进程并强制接力`,
                source: 'quota_enforcer',
                at: stamp(),
              };
              try { fs.appendFileSync(inboxFile(t.key), JSON.stringify(rec) + '\n', 'utf8'); } catch (e) { }
              got = { key: t.key, type: 'done' };
              probeDoneHits.delete(t.key);
              break;
            }
          }
        }
      }
      /* v3.10：纯界面软件忘写/不能写回执时，对支持自动化的窗口每 30 秒读屏判停；连续 10 次闲置则代写回执 */
      if (!got && pausedAuto.length && (Date.now() - pausedSince) > 30000 && (Date.now() - lastProbeAt) > 30000) {
        lastProbeAt = Date.now();
        for (const t of pausedAuto) {
          const sl = L.relay.find(s => s && s.key === t.key);
          if (!sl || (!guiAutomatable(sl) && !sl.gui_cdp_port && !sl.gui_send_button)) continue;
          /* 设了额度上限的位：到点由 limit_hit 强制接力，读屏判停不再代写回执——
             读屏会把注入的提示词当成软件回复，误判「额度耗尽」提前交棒。 */
          if (Number(sl.budget) > 0 && sl.unit !== 'none') continue;
          const pr = await probeGuiDone(sl);
          if (pr && pr.ok && pr.done && !pr.busy) {
            const tailTxt = stripInjectedText(t.key, String(pr.last_text || ''));
            if (!tailTxt.trim()) { probeDoneHits.set(t.key, 0); continue; }
            const cnt = (probeDoneHits.get(t.key) || 0) + 1;
            probeDoneHits.set(t.key, cnt);
            if (cnt >= 10) {
              const q = quotaScan(tailTxt, Date.now(), sl.agentName);
              const noBudgetLimit = (!sl.budget || Number(sl.budget) <= 0 || sl.unit === 'none');
              const limitMatched = Boolean((q && (q.kind === 'billing' || q.kind === 'rate_limit')) || LIMIT_HINTS.test(tailTxt));
              // 不限制额度时，只要软件自身额度用光/自动停止就视为耗尽并立即接力，与任务执行进度和质量无关
              const exhaustedNow = limitMatched || noBudgetLimit;
              const rec = {
                type: 'done',
                outcome: limitMatched ? 'limit' : 'succeeded',
                limit_hit: limitMatched,
                summary: (noBudgetLimit ? '（未限制额度：软件已自动停止，程序守望自动触发接力）' : '（程序守望读屏判停自动补回执）') + briefText(tailTxt, 200),
                quota_exhausted: exhaustedNow,
                task_complete: false,
                source: 'gui_probe',
                at: stamp(),
              };
              if (q) { rec.quota_kind = q.kind; if (q.window) rec.quota_window = q.window; if (q.resetsAt) rec.resets_at = new Date(q.resetsAt).toISOString(); }
              try { fs.appendFileSync(inboxFile(t.key), JSON.stringify(rec) + '\n', 'utf8'); } catch (e) { }
              ok(`界面位 ${t.key} 连续 10 次读屏判停（${pr.channel || 'gui'}）→ 已自动补回执并${exhaustedNow ? '触发接力' : '续跑'}`);
              got = { key: t.key, type: 'done' };
              probeDoneHits.delete(t.key);
              break;
            }
          } else {
            probeDoneHits.set(t.key, 0);
          }
        }
      }
      if (got) {
        ok(`界面位 ${got.key} 写了回执（${got.type}）→ 自动续跑（执行器按回执判断：没耗尽→同一位接着干 / 耗尽→下一位 / 总任务完成→收工）`);
        const code0 = await runContinueChild();
        waitingForHuman = code0 === EXIT_NEEDS_ANSWER;
        pausedSince = 0; waitAlerted = false;
        const cpAfter = readCp();
        if (!waitingForHuman && !pendingAnswerKeys().length && cpAfter && (cpAfter.phase === 'finished' || cpAfter.status === 'finished')) {
          finishWatchChain('chain_finished_after_receipt');
        }
        continue;
      }
      if (!waitAlerted && pausedAuto.length && (Date.now() - pausedSince) > cfg.watch.receipt_wait_min * 60000) {
        waitAlerted = true;
        const who = pausedAuto.map(t => `${t.key}（${t.agent}）`).join('、') || '（未知位置）';
        writeHandsRequired([
          `界面位 ${who} 停下已超过 ${cfg.watch.receipt_wait_min} 分钟，没有写回执——需要有人去看看它是不是没开工 / 卡住了`,
          `动作：打开该软件 → 看当前任务有没有在跑 → 没在跑就新建任务 → 选模型 → 整段粘 relay\\takeover-<位置号>.txt → 点发送`,
          `动作单：${path.join(HOST, 'takeover-plan.md')}`,
        ]);
        appendAlert(`界面位 ${who} 超过 ${cfg.watch.receipt_wait_min} 分钟没写回执，已记入 hands-required.md，需要动手处理。`);
        warn(`界面位 ${who} 超过 ${cfg.watch.receipt_wait_min} 分钟没回执 → 已写 hands-required.md / ALERT.md`);
        if (NIGHT) {
          /* v3.8.1 夜间：没人会去看 → 给这一位补一条「超时」回执，下一轮循环就会自动交给下一位 */
          pausedAuto.forEach(t => {
            try { fs.appendFileSync(inboxFile(t.key), JSON.stringify({ type: 'done', outcome: 'failed', summary: '夜间等待回执超时，按未完成转交下一位', quota_exhausted: false, task_complete: false, night_timeout: true, at: stamp() }) + '\n', 'utf8'); } catch (e) { }
          });
          bad(`夜间无人值守：${who} 超时未写回执 → 按未完成交给下一位（早上可 --slot 补做）`);
        }
      }
    } else {
      pausedSince = 0;
      waitAlerted = false;
    }

    /* R4：有人回答了 → 立即续跑 */
    const keys = pendingAnswerKeys();
    const sig = keys.sort().join(',');

    if (keys.length && sig !== lastSig) {
      ok(`发现 ${keys.length} 条待送达答复（${keys.join(', ')}）→ 立即续跑`);
      const code = await runContinueChild();
      lastSig = sig;
      waitingForHuman = code === EXIT_NEEDS_ANSWER;
      continue;
    }
    if (!keys.length) lastSig = '';

    if (!started) {
      started = true;
      const dMeta = readWatchDaemon();
      const ownerRunning = process.env.RELAY_WATCH_SPAWNED === '1' && dMeta && dMeta.owner_pid && pidAlive(dMeta.owner_pid);
      if (ownerRunning) {
        say(`守望已关联主执行器（PID ${dMeta.owner_pid}），并发守望中…`);
      } else if (cpNow && cpNow.status === 'paused') {
        /* 链本来就停在界面位：不能一上来就 --continue（那会把没干完的界面位当成已完成、直接起下一位）。
           按规则 R2/R3：等它写回执，守望会自动续跑；长时间没回执就写 hands-required 唤人。 */
        say('链停在界面位：等它写回执，守望会自动续跑（不会把没干完的界面位当成已完成）');
      } else if (!cpNow || (cpNow.phase !== 'finished' && cpNow.status !== 'finished')) {
        say('还没有跑完的进度，先完整跑一轮');
        /* v3.14（用户 2026-12-31 要求「测试结束立即正式执行」）：测试跑完就续跑，失败项不拦停 */
        if (!(await runSmokeTest())) {
          bad('快速测试未能启动（见上方日志）→ 无法自动开跑');
          try { if (fs.existsSync(WATCH_DAEMON_FILE)) fs.unlinkSync(WATCH_DAEMON_FILE); } catch (e) { }
          return;
        }
        const code = await runContinueChild();
        waitingForHuman = code === EXIT_NEEDS_ANSWER;
        continue;
      }
    } else if (!keys.length && !waitingForHuman) {
      if (cpNow && (cpNow.phase === 'finished' || cpNow.status === 'finished')) {
        finishWatchChain('chain_finished');
      }
    }
    if (waitingForHuman && !keys.length) {
      // 守着的这段时间里别一句话不说，让人知道它在等什么（等人回答 or 等人工干完某一位）
      if ((Date.now() - t0) % 60000 < WATCH_POLL_MS) {
        const cps = readCp().status || '';
        if (cps === 'paused') warn(`链停在界面位，等它写回执（守望会自动续跑）；长时间没动静看 hands-required.md（${Math.round((Date.now() - t0) / 1000)} 秒）`);
        else warn(`在等人回答，还没收到答复。回答入口见 needs-human.md（${Math.round((Date.now() - t0) / 1000)} 秒）`);
      }
    }
    await sleepMs(WATCH_POLL_MS);
  }
}

/* ==================== 统一下发：通道自动选择 ====================
   三档，能用上一档就不用下一档（取舍：命令行 > PTY > GUI）：
     argv —— 提示词随命令行传进去，最稳，一次性进程
     pty  —— 进程常驻，任务书写 stdin，可多轮
     gui  —— 只有界面，走 UI Automation 填字 + 点发送
   每次下发都记进 dispatch-log.md，写清用了哪档、成没成。 */
const UIA_PS1 = path.join(__dirname, 'uia.ps1');
const DISPATCH_LOG = path.join(HOST, 'dispatch-log.md');

/* 枚举限值必须**全程一致**：uia.ps1 的元素序号是"按这组限值枚举出来的第几个"，
   tree 用一套、set 用另一套，序号就会错位，字会填到别的控件上。
   默认值按 Electron 类应用（WorkBuddy 这种）实测定的：树约 600 节点，
   默认 MaxDepth=8 读不到深层输入框，MaxNodes=400 会被截断。 */
const UIA_DEPTH = Number(process.env.RELAY_UIA_DEPTH) || 20;
const UIA_NODES = Number(process.env.RELAY_UIA_NODES) || 800;
const UIA_LIMITS = ['-MaxDepth', String(UIA_DEPTH), '-MaxNodes', String(UIA_NODES)];
/* 600 节点实测约 26 秒（Electron 每节点约 44ms），30 秒会误判超时 */
const UIA_TIMEOUT = Number(process.env.RELAY_UIA_TIMEOUT_MS) || 90000;

function uia(args, timeoutMs) {
  if (!fs.existsSync(UIA_PS1)) {
    return { code: -1, out: '', err: 'uia.ps1 不存在' };
  }
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UIA_PS1].concat(args), {
    encoding: 'utf8', timeout: timeoutMs || 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024
  });
  return { code: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}

/* 解析 tree 输出：序号、控件类型、名字、支持哪些动作 */
function parseTree(text) {
  const rows = [];
  String(text || '').split(/\r?\n/).forEach(line => {
    const m = line.match(/^(\s*)(\d+)\s+(\S+)\s+"([^"]*)"\s*\[([^\]]*)\]/);
    if (!m) return;
    const caps = {};
    m[5].split(/\s+/).forEach(kv => {
      const p = kv.split('=');
      if (p.length === 2) caps[p[0]] = p[1] === 'true';
    });
    rows.push({ depth: Math.floor(m[1].length / 2), index: Number(m[2]), type: m[3], name: m[4], caps });
  });
  return rows;
}

/* 通道判定：先看配置，再按能力兜底 */
function channelOf(slot) {
  if (slot.session === 'interactive') return 'pty';
  // 显式指定了界面进程 → 就是要走界面通道，不再看 exe 填没填
  if (slot.gui_process) return 'gui';
  const l = String(slot.launch || '');
  if (/\{prompt_file\}|\{prompt\}/.test(l)) return 'argv';
  if (slot.exe && /\.exe$/i.test(slot.exe)) return 'gui';
  if (slot.headless) return 'argv';
  return 'manual';
}

function logDispatch(slot, channel, okFlag, detail) {
  const first = !fs.existsSync(DISPATCH_LOG);
  const L = [];
  if (first) {
    L.push('# 下发记录');
    L.push('');
    L.push('每次把任务交给一个智能体，这里记一笔：走的哪条通道、成没成、为什么。');
    L.push('');
    L.push('| 时间 | 位置 | 智能体 | 通道 | 结果 | 说明 |');
    L.push('| --- | --- | --- | --- | --- | --- |');
  }
  L.push(`| ${stamp()} | \`${slot.key}\` | ${slot.agentName} | ${channel} | ${okFlag ? '成功' : '**失败**'} | ${String(detail || '').replace(/\|/g, '\\|').slice(0, 160)} |`);
  try { fs.appendFileSync(DISPATCH_LOG, L.join('\n') + '\n', 'utf8'); } catch (e) { }
}

/* GUI 通道：找到输入框 → 填一句"去读这个任务书" → 点发送
   为什么不直接粘整份任务书：Windows 命令行有长度上限，几千字的任务书会被截断；
   而 GUI 型 agent 本来就能读文件，给它路径更可靠。

   ⚠️ 已知风险（实测踩到过）：元素序号只对"当前这一屏"有效。像记事本这种多标签的软件，
   切换标签后 Document 序号指向的缓冲区就变了 —— 2026-12-13 实测时它把文字写进了另一个标签。
   所以这里的三道防线缺一不可：
     ① 只认 Document/Edit 类型，不瞎猜"最后一个可写控件"
     ② 写完必须 wait 回读，读不回来就报失败，绝不报成功
     ③ 对多文档软件，先在那个位置配 gui_process 精确定位，必要时用 PID
   多标签编辑器这类软件，建议直接人工粘贴，别走这条路。 */
function guiDispatch(slot, promptFile) {
  const exeBase = slot.exe ? path.basename(slot.exe).replace(/\.exe$/i, '') : '';
  const want = String(slot.gui_process || exeBase || '').trim();
  if (!want) return { ok: false, why: '不知道该盯哪个进程：请给这个位置填 gui_process（进程名或 PID）或 exe' };

  const list = uia(['list-apps'], 20000);
  if (list.code !== 0) return { ok: false, why: `列不出窗口：${list.err || list.out || '未知错误'}` };
  let pid = '';
  if (/^\d+$/.test(want)) {
    // 直接给 PID：同一个软件开好几个窗口时，只有这样才能保证不会写错窗口
    const line = list.out.split(/\r?\n/).filter(l => l.trim().split(/\s+/)[0] === want)[0];
    if (!line) return { ok: false, why: `PID ${want} 没有可见窗口` };
    pid = want;
  } else {
    const hit = list.out.split(/\r?\n/).filter(l => l.toLowerCase().indexOf(want.toLowerCase()) >= 0)[0];
    if (!hit) return { ok: false, why: `没找到进程「${want}」的窗口，它可能没开着` };
    pid = (hit.trim().split(/\s+/)[0] || '').trim();
  }

  const tr = uia(['tree', '-Process', pid].concat(UIA_LIMITS), UIA_TIMEOUT);
  if (tr.code !== 0) return { ok: false, why: `读不到界面结构：${tr.err || tr.out}` };
  const rows = parseTree(tr.out);
  if (!rows.length) return { ok: false, why: '界面结构是空的（窗口最小化？或需要辅助功能权限）' };

  /* 选输入框：**Edit 优先于 Document**。
     Electron 应用里 Document 是整个网页容器（名字往往就是软件名），真正的输入框是深层的 Edit；
     传统 Win32 编辑器（记事本）反过来，编辑器就是 Document、没有 Edit。
     所以这个顺序两头都对：有 Edit 用 Edit，没有才退回 Document。 */
  const pick = (re) => rows.filter(r => r.caps.canSetValue && re.test(r.type));
  const edit = pick(/^(Edit|TextArea|RichEdit|TextBox)$/i);
  const doc = pick(/^Document$/i);
  const anyW = rows.filter(r => r.caps.canSetValue);
  const pool = edit.length ? edit : (doc.length ? doc : anyW);

  // 人工指定的序号优先（元素序号会随界面变化，所以仍然要回读验证）
  const pinned = Number(String(slot.gui_index || '').replace(/^#/, '')) || 0;
  const byIndex = pinned ? rows.filter(r => r.index === pinned)[0] : null;
  if (pinned && !byIndex) return { ok: false, why: `指定的元素序号 ${pinned} 这次不存在（界面变了），去掉 gui_index 让程序自己找` };

  /* 自动挑输入框的三条规矩，宁可不做也不写错地方：
     ① 名字像输入框的（输入/搜索/消息/提问/input/search/message/ask）→ 用它
     ② 整个界面只有一个可写控件 → 没有歧义，用它
     ③ 其它情况一律拒绝，让人自己指定序号
     实测依据：WorkBuddy 有 122 个可写控件、大多无名；字符映射表有 2 个（「复制字符」「搜索」），
     自动挑会挑到「复制字符」——那是个语义上完全不对的框。 */
  const named = pool.filter(r => /输入|搜索|消息|提问|发言|聊天|input|search|message|prompt|ask|reply/i.test(r.name));
  let box = byIndex;
  if (!box) {
    if (named.length === 1) box = named[0];
    else if (pool.length === 1) box = pool[0];
    else if (named.length > 1) box = named[named.length - 1];
  }
  if (!box) {
    const shown = pool.slice(0, 6).map(r => `#${r.index} ${r.type} "${r.name.slice(0, 16)}"`).join('、');
    return {
      ok: false,
      why: `有 ${pool.length} 个可能可写的控件、分不清哪个是输入框，已放弃操作（不冒险乱填）`
        + `。候选：${shown}${pool.length > 6 ? ' …' : ''}`
        + `。确实要自动化，就把序号填到这个位置的「输入框元素序号」里`
    };
  }

  const msg = `请读取并严格执行这个任务书：${promptFile}`;

  /* 选定之后就只写这一个框。不再"失败就换下一个"——
     那会在语义上写错地方（字符映射表那次就写进了「复制字符」而不是「搜索」）。
     树里没有 IsReadOnly，所以"报可写但其实只读"只能到这一步才发现，如实报错比乱试安全。 */
  const r = uia(['set', '-Process', pid, '-Index', String(box.index), '-Text', msg].concat(UIA_LIMITS), UIA_TIMEOUT);
  if (r.code !== 0) {
    const e = r.err || r.out || '';
    if (/value_not_settable|只读|IsReadOnly/i.test(e)) {
      return { ok: false, why: `元素 #${box.index} 报可写、实际是只读的：${e}（换个序号，或人工粘贴）` };
    }
    return { ok: false, why: `填字失败：${e}` };
  }
  const written = box;

  // set 本身不保证落进去，回读一次才算数（否则容易把"填了个寂寞"报成成功）
  const snippet = msg.slice(0, 12);
  const ver = uia(['wait', '-Process', pid, '-Text', snippet, '-Timeout', '10000'].concat(UIA_LIMITS), UIA_TIMEOUT);
  if (ver.code !== 0) {
    return { ok: false, why: `写进元素 ${written.index} 了，但回读不到「${snippet}」——可能没落进真正的输入框，请人工看一眼` };
  }

  /* 发送按钮：用同一棵树里找，不再重新枚举 —— 大窗口枚举一次要几十秒，
     多枚举一次就多几十秒。序号可能因 set 之后界面微变而失效，所以点失败就退回回车。 */
  const sendBtn = rows.filter(r => r.caps.canInvoke && /发送|send|提交|submit/i.test(r.name)).pop();
  if (sendBtn) {
    const c = uia(['click', '-Process', pid, '-Index', String(sendBtn.index)].concat(UIA_LIMITS), UIA_TIMEOUT);
    if (c.code === 0) return { ok: true, why: `已填入输入框（元素 ${written.index}，回读已验证）并点了「${sendBtn.name}」` };
    // 序号失效不奇怪：set 之后按钮可能才变成可点
    dim(`点「${sendBtn.name}」没成功（${c.err || c.out}），退回回车`);
  }
  const k = uia(['send-key', '-Process', pid, '-Key', 'Enter'], 30000);
  if (k.code === 0) return { ok: true, why: `已填入输入框（元素 ${written.index}，回读已验证）并发送回车` };
  return { ok: false, why: `填字已验证但发送失败（${k.err || k.out}）——任务书已填进去，手动按一下回车即可` };
}

/* 统一入口：把一份任务书交给某一位 */
async function dispatchTo(slot, promptText) {
  const ch = channelOf(slot);
  const promptFile = path.join(HOST, `prompt-${slot.key}.md`);
  fs.writeFileSync(promptFile, promptText, 'utf8');
  const t0 = Date.now();
  say(`▸ 下发给 ${slot.key}（${slot.agentName}），通道：${ch}`);

  if (ch === 'gui') {
    let r;
    try { r = guiDispatch(slot, promptFile); }
    catch (e) { r = { ok: false, why: 'GUI 通道异常：' + e.message }; }
    logDispatch(slot, 'gui', r.ok, r.why);
    if (r.ok) ok(`  ${r.why}`); else bad(`  ${r.why}`);
    return { channel: 'gui', ok: r.ok, why: r.why, handoff: null };
  }
  if (ch === 'manual') {
    let opened = false;
    if (slot.exe && fs.existsSync(slot.exe)) opened = tryOpenGui(slot);
    const why = opened
      ? `已打开 ${slot.exe}，任务书在 ${path.basename(promptFile)}，请人工粘贴`
      : `没有可用的自动通道，任务书在 ${path.basename(promptFile)}`;
    logDispatch(slot, 'manual', false, why);
    warn(`  ${why}`);
    return { channel: 'manual', ok: false, why, handoff: null };
  }

  const r = await runOne(slot, promptText);
  const ms = Math.round((Date.now() - t0) / 1000);
  logDispatch(slot, ch, r.status === 'done' || r.status === 'limit',
    `${r.status}｜${r.reason || ''}｜${r.receiptKind || 'none'}｜${ms} 秒`);
  return { channel: ch, ok: r.status === 'done', why: r.reason || r.status, run: r };
}

/* ==================== 主流程 ==================== */
(async () => {
  /* v3.9：任务初始全部指令唯一源头——开工就落盘，接管者必读 */
  try { writeTaskSource(); } catch (e) { }
  /* --- 只查询状态 --- */
  if (SHOW_STATUS) { printStatus(); process.exit(0); }
  /* --- 终局验收门禁 --- */
  if (VERIFY) { const passed = verifyRun(); process.exit(passed ? 0 : 2); }

  /* --- 单点下发：只把一份任务交给某一位，别的不动 --- */
  const TO = arg('to', '');
  if (TO) {
    const all = (L.relay || []);
    const slot = all.filter(s => s.key === TO)[0];
    if (!slot) {
      bad(`没有这个位置：${TO}。可用：${all.map(s => s.key).join(', ')}`);
      process.exit(2);
    }
    const tf = arg('task-file', '');
    const tt = arg('task', '');
    let text = '';
    if (tf && tf !== true) {
      try { text = fs.readFileSync(path.resolve(String(tf)), 'utf8'); }
      catch (e) { bad(`读不到任务书文件：${tf}（${e.message}）`); process.exit(2); }
    } else if (tt && tt !== true) {
      text = String(tt);
    }
    if (!text.trim()) {
      bad('用法：--to <位置号> （--task "任务" 或 --task-file <路径>）');
      process.exit(2);
    }
    initBoard();
    ensureInbox();
    if (!text.includes('协调者看不见你的终端')) text = protocolBlock(slot).join('\n') + '\n' + text;
    const res = await dispatchTo(slot, text);
    say(`下发记录：${DISPATCH_LOG}`);
    process.exit(res.ok ? 0 : 1);
  }


  /* --- 调用某位软件的独立操作进程（agent-ops/agents/<id>/<op>.py） --- */
  if (OP_CMD) {
    const raw = String(OP_CMD);
    const ci = raw.indexOf(':');
    const key = (ci > 0 ? raw.slice(0, ci) : '').trim();
    const opName = (ci > 0 ? raw.slice(ci + 1) : '').trim();
    const all = (L.relay || []);
    const slot = all.find(s => s.key === key);
    if (!slot || !opName) {
      bad('用法：--op <位置号>:<01_start|02_new_task|03_select_model|03b_set_permission|04_input_prompt|05_send_run|06_stop_run|07_close|health|list_models|capabilities|info|monitor>');
      process.exit(2);
    }
    const extra = [];
    const om = arg('model', ''); if (om) extra.push('--model', String(om));
    const ot = arg('text', ''); if (ot) extra.push('--text', String(ot));
    const otf = arg('text-file', ''); if (otf) extra.push('--text-file', String(otf));
    if (flag('dry-run')) extra.push('--dry-run');
    const r = await runAgentOp(slot, opName, extra, 180000);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r && r.ok ? 0 : 1);
  }

  /* --- 换棒接管：打印某一位的接管动作单 + 要粘的原文 --- */
  if (TAKEOVER) {
    const key = TAKEOVER === true ? '' : String(TAKEOVER).trim();
    const all = (L.relay || []);
    const slot = all.find(s => s.key === key);
    if (!slot) {
      bad(`用法：--takeover <位置号>　例：--takeover r02`);
      bad(`可用位置：${all.map(s => s.key + '(' + s.agentName + ')').join('  ') || '（配置里没有位置）'}`);
      process.exit(2);
    }
    ensureInbox();
    const from = prevSlotOf(slot);
    const pkg = writeTakeoverPackage(slot, from, null);
    const plan = writeTakeoverPlan();
    say(`接管说明：${pkg.md}`);
    say(`整段粘这个：${pkg.txt}`);
    say(`全部界面位动作单：${plan}`);
    console.log('\n===== 接管动作单（' + slot.key + ' · ' + slot.agentName + '） =====\n');
    console.log(fs.readFileSync(pkg.md, 'utf8'));
    console.log('\n===== 整段粘进新软件就这一段（' + path.basename(pkg.txt) + '） =====\n');
    console.log(fs.readFileSync(pkg.txt, 'utf8'));
    process.exit(0);
  }

  /* --- 指令同源：--print-prompt r02 —— 只打印这一位实际注入的任务书原文（stdout），不写任何文件 --- */
  if (PRINT_PROMPT) {
    const key = PRINT_PROMPT === true ? '' : String(PRINT_PROMPT).trim();
    const all = (L.relay || []);
    const slot = all.find(s => s.key === key || String(s.slot) === key.replace(/^r/, ''));
    if (!slot) {
      bad(`用法：--print-prompt <位置号>　例：--print-prompt r02（可用：${all.map(s => s.key).join(', ') || '（配置里没有位置）'}）`);
      process.exit(2);
    }
    applyPlan();   // 与正式派发同一套合并/清洗规则：控制台看到的就是执行器注入的
    process.stdout.write(takeoverText(slot, prevSlotOf(slot), null));
    process.exit(0);
  }

  /* --- 自动注入：把接管话术粘进界面软件的输入框（做不到就给候选清单） --- */
  if (INJECT) {
    const key = INJECT === true ? '' : String(INJECT).trim();
    const all = (L.relay || []);
    const slot = all.find(s => s.key === key);
    if (!slot) {
      bad(`用法：--inject <位置号>　例：--inject r02`);
      bad(`可用位置：${all.map(s => s.key + '(' + s.agentName + ')').join('  ') || '（配置里没有位置）'}`);
      process.exit(2);
    }
    if (slot.headless && !slot.gui_process) {
      bad(`${slot.key} 是命令行通道（直接 spawn），不需要界面注入`);
      process.exit(2);
    }
    ensureInbox();
    initBoard();
    const from = prevSlotOf(slot);
    const pkg = writeTakeoverPackage(slot, from, null);
    const r = await injectInto(slot, pkg.txt, {});
    if (r.ok) {
      ok(`${slot.key} 注入完成 → ${slot.agentName}（窗口「${r.window || ''}」）${r.verified === false ? '；写入了但无法读回核验' : ''}`);
      boardNote(`${slot.key} 话术已注入界面（--inject），等它干完写回执`);
      say(`完成后跑 --continue 推进下一棒；注入细节见 relay-log.jsonl`);
    } else {
      bad(`${slot.key} 注入没成：${r.message || '未知原因'}`);
      if (r.candidates && r.candidates.length) {
        warn('候选输入框（把 relay-config.json 该位的 gui_index 设成其中一个序号后重试）：');
        r.candidates.forEach(c => warn(`  #${c.index} [${c.type}] ${c.name || '（无名）'} rect=${c.rect.join(',')}`));
      }
    }
    process.exit(r.ok ? 0 : (r.code === 2 ? 2 : 1));
  }

  /* --- 控件树：只读输出带元素序号的界面树（v3.9，借鉴 Orca get-app-state） --- */
  if (GUI_TREE) {
    const key = GUI_TREE === true ? '' : String(GUI_TREE).trim();
    const all = (L.relay || []);
    const slot = all.find(s => s.key === key);
    if (!slot) {
      bad(`用法：--gui-tree <位置号> [--query 关键词] [--max-elements N]　例：--gui-tree r02 --query 发送`);
      bad(`可用位置：${all.map(s => s.key + '(' + s.agentName + ')').join('  ') || '（配置里没有位置）'}`);
      process.exit(2);
    }
    const q = arg('query', '');
    const mx = Math.max(0, Number(arg('max-elements', 0)) || 0);
    say(`读 ${slot.key}（${slot.agentName}）的控件树…（只读，不点不粘）`);
    const r = await guiTreeDump(slot, (q === true ? '' : q), mx);
    if (!r.ok) {
      bad(`控件树没读到：${r.message || '未知原因'}`);
      process.exit(r.code === 4 ? 2 : 1);
    }
    const treeFile = path.join(HOST, `gui-tree-${slot.key}.txt`);
    const header = `# ${slot.key} · ${slot.agentName} · ${r.window || ''}\n# ${r.message || ''}\n# 用法：把序号填进 relay-config.json 该位的 gui_index / gui_new_task / gui_model_button / gui_send_button\n# 注意：序号是本次快照的操作凭据，界面一变就作废，操作前重读\n`;
    fs.writeFileSync(treeFile, header + (r.tree_text || '') + '\n', 'utf8');
    console.log('\n' + (r.tree_text || '（空树）'));
    if (r.truncated) warn('已截断（元素太多）——用 --query 过滤，或加大 --max-elements');
    ok(`控件树已存：${treeFile}（${(r.tree || []).length} 个元素）`);
    say(`把 #序号 填进 relay-config.json 该位的 gui_index / gui_new_task / gui_model_button / gui_send_button，再用 --inject ${slot.key} 试投递`);
    process.exit(0);
  }

  /* --- 守望模式：有答复就自动续跑 --- */
  if (WATCH) {
    await watchSupervisor();
    process.exit(0);
  }

  /* --- 答复某位的提问 --- */
  if (ANSWER) {
    const raw = String(ANSWER);
    const eq = raw.indexOf('=');
    const key = (eq > 0 ? raw.slice(0, eq) : '').trim();
    const text = (eq > 0 ? raw.slice(eq + 1) : '').trim().replace(/^["']|["']$/g, '');
    if (!key || !text) {
      bad('用法：--answer <位置号>=<你的答复>   例：--answer r01="用方案A"');
      process.exit(2);
    }
    const known = (L.relay || []).some(s => s && s.key === key);
    if (!known) {
      bad(`没有这个位置：${key}。可用：${(L.relay || []).map(s => s.key).join(', ')}`);
      process.exit(2);
    }
    answerAdd(key, text);
    ok(`已记录对 ${key} 的答复，下一位跑起来时会看到`);
    say(`答复文件：${ANSWERS_FILE}`);
    if (fs.existsSync(NEEDS_HUMAN)) say(`待办清单：${NEEDS_HUMAN}（记得回填已处理的那条）`);
    process.exit(0);
  }

  /* --- 只预生成看板与监控规则（不动任何智能体） --- */
  if (MAKE_DRIVER) {
    // 清理旧位置材料、旧告警与旧控件树缓存，防止看板「实时执行看板与控件探测」显示上一轮残留内容
    try {
      const keepKeys = new Set((L.relay || []).map(s => s && s.key).filter(Boolean));
      for (const fn of fs.readdirSync(HOST)) {
        const m = fn.match(/^(?:prompt|takeover|handoff)-([^.]+)\.(?:md|txt)$/i);
        if (m && !keepKeys.has(m[1])) {
          try { fs.unlinkSync(path.join(HOST, fn)); } catch (e) { }
        }
        if (/^gui-tree-[^.]+\.txt$/i.test(fn)) {
          try { fs.unlinkSync(path.join(HOST, fn)); } catch (e) { }
        }
      }
      for (const staleDoc of ['hands-required.md', 'ALERT.md', 'needs-human.md', 'escalation-latest.md',
                              'driver.md', 'RUNBOOK.md', '发给主监控.md', 'escalations.jsonl']) {
        const p = path.join(HOST, staleDoc);
        if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch (e) { } }
      }
    } catch (e) { }
    initBoard();
    writeSkillsIndex();
    writeCheckpoint({ phase: 'driver' });
    const ns = (L.relay)[0] || null;
    writeNextStep(ns);
    ok(`监控规则：${writeMonitorRules()}（一键启动程序监控：${path.join(HOST, '启动程序监控.bat')}）`);
    ok(`看板：${BOARD}`);
    say(`下一步：${NEXTSTEP}`);
    process.exit(0);
  }

  console.log('');
  console.log('┌──────────────────────────────────────────────────────────────┐');
  console.log(`│  跨智能体执行器 v3 · 接力 + 进程监控`);
  console.log('├──────────────────────────────────────────────────────────────┤');
  console.log(`│  接力链 ${L.relay.length} 位（严格串行：一位停止才起下一位）· 进程监控（--watch）`);
  console.log(`│  项目目录：${WORKDIR}`);
  console.log(`│  交接目录：${HOST}
│  产出目录：${OUT}`);
  if (STEP) console.log('│  单步模式：只跑下一位，跑完写 next-step.md 就退出');
  if (CONTINUE) console.log('│  续跑模式：跳过 checkpoint 里已完成的位置');
  if (cfg.__migrated) console.log('│  （检测到 v1 老配置，已自动迁移为接力链）');
  console.log('└──────────────────────────────────────────────────────────────┘');
  console.log('');

  if (!cfg.task.goal) warn('总目标为空，接棒者可能跑偏');
  LANES.forEach(l => {
    if (DROPPED[l]) {
      const msg = `${LANE_META[l].label}：掠过 ${DROPPED[l]} 个空位`;
      cfg.fault.empty_policy === 'warn' ? warn(msg) : dim(msg);
    }
  });

  // 同一智能体占多个位置 → 明确告诉用户会并行几个任务
  {
    const byAgent = new Map();
    LANES.forEach(l => L[l].forEach(s => {
      const rec = byAgent.get(s.agentId) || { name: s.agentName, slots: [] };
      rec.slots.push(`${s.key}(${LANE_META[l].label})`);
      byAgent.set(s.agentId, rec);
    }));
    byAgent.forEach((rec) => {
      if (rec.slots.length > 1) {
        dim(`${rec.name} 同时占了 ${rec.slots.length} 个位置：${rec.slots.join(' + ')} → ${cfg.fault.parallel === 'serial' ? '按队列串行跑' : '并行跑'}`);
      }
    });
  }

  log('run_start', {
    schema: cfg.schema || 'v1', mode: MODE, dry: DRY, step: STEP, cont: CONTINUE,
    config: path.resolve(CONFIG),
    lanes: { relay: L.relay.length },
    max_parallel: MAXP, policy: { relay: cfg.fault.relay, parallel: cfg.fault.parallel, repair: cfg.fault.repair },
  });

  initBoard();
  ensureInbox();          // 回执收件箱：每位一个 jsonl，追加写，游标单独记
  writeMonitorRules();    // v3.8：程序监控规则落盘（monitor-rules.json + 启动程序监控.bat）
  if (!CONTINUE && !DRY) {
    writePids([]);
    swapTriedResetAll();   // 全新开跑：清空上一轮留下的「候选模型已试过」记录
    /* 全新开跑：清掉上一轮遗留的监控动手待办（.watch-ops/*.json，如 r03 的 need:inject），
       否则新任务刚开跑，--watch 会拿上一轮的待办抢先往软件里注入，打乱接力顺序。 */
    try { fs.rmSync(WATCH_OPS_DIR, { recursive: true, force: true }); } catch (e) { }
  }
  /* 本次任务的起点（--continue 沿用）：总进度报告只统计这之后的换模型记录，不串上一轮任务。 */
  if (!DRY) {
    const ss = runStateRead() || {};
    if (!CONTINUE || !ss._session_start_at) ss._session_start_at = Date.now();
    fs.writeFileSync(RUN_STATE, JSON.stringify(ss, null, 2));
  }
  if (!DRY) registerPid({ key: 'orchestrator', role: 'background', pid: process.pid, processName: path.basename(process.execPath), persistent: true });
  dim(`监控方式：进程监控（--watch）——零 token 轮询进度、额度、卡死与回执，异常按 monitor-rules.json 的规则动手 · 接力位没耗尽就停 → 同一位接着干（最多 ${cfg.relay.resume_max} 次）`);
  applyPlan();            // P0：plan.json 为规划唯一来源（回写 subtask；两边都空则拒绝开跑）
  writeCheckpoint({ phase: 'starting' });
  if (!DRY) startStaleWatchdog();
  /* 检查点周期：每隔 self.heartbeat_min 分钟把 checkpoint.json 刷一次心跳（updated_at），
     否则长时间跑同一位时 checkpoint「假过期」，检查点周期这个设置形同虚设。 */
  if (!DRY) startCheckpointHeartbeat();
  if (!DRY) startKeepAwake();
  /* 监控全部交给进程监控（--watch）：执行器启动时自动拉起后台监控进程（已在跑则复用），
     由它零 token 轮询并动手；执行链本身严格串行，不受影响。 */
  await ensureWatchDaemon();

  let relayState;

  if (STEP) {
    /* 单步：只跑下一位就退（监控由 --watch 进程承担，不占接力顺序） */
    const r = await runStepOnce();
    ok(`单步结束：${r.key || '（无）'} → ${r.status}`);
    say(`下一步：${NEXTSTEP}`);
    if (PAUSE_HOST) {
      warn('链停在人工位：把它干完再跑 --continue，下一位才开始（见 next-step.md）');
      log('step_end', r);
      process.exit(EXIT_NEEDS_ANSWER);
    }
    if (r.done) {
      ok(`接力链已跑完`);
      stopWatchDaemon();
    }
    log('step_end', r);
    process.exit(0);
  }

  if (!DRY && !STEP) {
    /* 新开一轮（非 --continue）只在「配置有变或测得太久」时才清掉“已测过”标记并重测；
       同配置 60 分钟内刚测过 → 不重测，直接衔接正式执行（用户 2026-12-31：测试结束立即正式执行）。
       --continue / --watch 续跑一律不重复测。 */
    if (!CONTINUE && !smokeMarkerRecent()) clearSmokeMarker();
    const smokeOk = await runSmokeTest();
    if (!smokeOk) {
      bad('快速测试未能启动（见上方日志）→ 中止开跑');
      try { stopWatchDaemon(); } catch (e) { }
      process.exit(EXIT_NEEDS_ANSWER);
    }
  }

  relayState = await relayLoop();   // 严格串行：一位停止才起下一位

  if (PAUSE_HOST) {
    writeCheckpoint({ phase: 'paused', status: 'paused', skipped: relayState ? relayState.skipped : [] });
    updateBoard();
    /* 不写 writeNextStep(null)：暂停说明（先干完哪一位再 --continue）已经写在 next-step.md */
  } else {
    writeCheckpoint({ phase: 'finished', status: 'finished', skipped: relayState ? relayState.skipped : [] });
    updateBoard();
    writeNextStep(null);
    stopWatchDaemon();
  }
  const reportFile = writeReport(relayState);
  const usageFile = writeUsageReport();

  console.log('');
  ok(`执行结束：接力 ${STATS.relay.done}/${STATS.relay.total}${PAUSE_HOST ? '（链暂停在人工位，未全部跑完）' : ''}`);
  say(`报告：${reportFile}`);
  say(`用量与产出总表：${usageFile}`);
  if (fs.existsSync(ALERT)) warn(`有告警未处理：${ALERT}`);
  log('run_end', { relay: STATS.relay, abort: ABORT, needs_answer: NEEDS_ANSWER, pause_host: PAUSE_HOST });
  if (PAUSE_HOST) {
    warn('本轮停在「人工位」：把它干完后跑 --continue，下一位才开始（见 next-step.md）');
    process.exit(EXIT_NEEDS_ANSWER);
  }
  if (NEEDS_ANSWER) {
    warn('本轮停在「等人回答」：用 --answer 答复后再 --continue（或直接用 --watch 守望）');
    process.exit(EXIT_NEEDS_ANSWER);
  }
  process.exit(0);
})().catch(e => {
  console.error('致命错误：', e && e.stack || e);
  try { appendAlert('执行器致命错误：' + (e && e.message)); writeCheckpoint({ status: 'crashed', phase: 'crashed' }); } catch (x) { }
  process.exit(1);
});
