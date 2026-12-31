#!/usr/bin/env node
/**
 * relay-mcp.js —— 跨智能体接力台 · 标准 stdio MCP Server（零依赖）
 *
 * 让任何支持 MCP 的中央智能体（WorkBuddy / Antigravity / Claude Code / Codex 等）
 * 直接通过工具调用控制接力台，不必手拼命令行：
 *   - relay_status   查看 checkpoint / 告警 / 下一步
 *   - relay_driver   生成看板、下一步与监控规则（安全，不启动智能体）
 *   - relay_step     严格串行推进下一位
 *   - relay_continue 断点续跑
 *   - relay_answer   回答某位的 ask/escalation 提问
 *   - relay_gui_tree 只读探测桌面软件控件树与推荐 #序号
 *   - relay_inject   向桌面软件注入接管话术（CDP -> 配方 -> UIA）
 *
 * 用法：node relay-mcp.js
 * 打印 mcp.json 配置片段：node relay-mcp.js --print-mcp-config
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const ORCH = path.join(ROOT, 'orchestrator.js');

if (process.argv.includes('--print-mcp-config')) {
  const snippet = {
    'agent-relay': {
      command: process.execPath,
      args: [path.join(ROOT, 'relay-mcp.js')],
    },
  };
  console.log(JSON.stringify(snippet, null, 2));
  process.exit(0);
}

function cleanChildEnv() {
  const deny = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']);
  const out = {};
  for (const k of Object.keys(process.env)) {
    if (!deny.has(String(k).toUpperCase())) out[k] = process.env[k];
  }
  return out;
}

function runOrch(args, timeoutMs) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    const p = spawn(process.execPath, [ORCH].concat(args), { cwd: ROOT, windowsHide: true, env: cleanChildEnv() });
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      try { p.kill(); } catch (e) { }
      resolve({ ok: false, code: -1, out, err: err + '\n[timeout]' });
    }, timeoutMs || 120000);
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.stderr.on('data', d => { err += d.toString('utf8'); });
    p.on('close', code => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve({ ok: code === 0, code, out, err });
    });
    p.on('error', e => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve({ ok: false, code: -1, out, err: e.message });
    });
  });
}

function readSafe(fp, limit) {
  try {
    if (!fs.existsSync(fp)) return '';
    const s = fs.readFileSync(fp, 'utf8');
    return s.length > (limit || 8000) ? s.slice(-(limit || 8000)) : s;
  } catch (e) { return ''; }
}

const TOOLS = [
  {
    name: 'relay_status',
    description: '查看接力台当前进度（checkpoint.json、next-step.md、hands-required.md、ALERT.md、needs-human.md）',
    inputSchema: {
      type: 'object',
      properties: {
        config_path: { type: 'string', description: 'relay-config.json 绝对路径（与 relay_dir 二选一）' },
        relay_dir: { type: 'string', description: 'relay 目录绝对路径' },
      },
    },
  },
  {
    name: 'relay_driver',
    description: '生成看板 board.md、下一步 next-step.md、checkpoint.json 与监控规则 monitor-rules.json（不启动任何智能体）',
    inputSchema: {
      type: 'object',
      required: ['config_path'],
      properties: { config_path: { type: 'string', description: 'relay-config.json 绝对路径' } },
    },
  },
  {
    name: 'relay_step',
    description: '严格串行推进接力链的下一位（或指定 --slot N）',
    inputSchema: {
      type: 'object',
      required: ['config_path'],
      properties: {
        config_path: { type: 'string' },
        slot: { type: 'number', description: '可选：指定重跑第几位（1-based）' },
        yes: { type: 'boolean', description: '是否跳过人工确认（默认 false）' },
      },
    },
  },
  {
    name: 'relay_continue',
    description: '按 checkpoint 断点续跑（界面位写完回执或回答提问后调用）',
    inputSchema: {
      type: 'object',
      required: ['config_path'],
      properties: {
        config_path: { type: 'string' },
        yes: { type: 'boolean' },
      },
    },
  },
  {
    name: 'relay_answer',
    description: '回答某个位置的 ask / escalation 提问（--answer <key>=<text>）',
    inputSchema: {
      type: 'object',
      required: ['config_path', 'key', 'text'],
      properties: {
        config_path: { type: 'string' },
        key: { type: 'string', description: '位置号，如 r01' },
        text: { type: 'string', description: '答复内容' },
      },
    },
  },
  {
    name: 'relay_gui_tree',
    description: '只读探测指定桌面软件位置的 UIA 控件树与推荐 #序号（--gui-tree）',
    inputSchema: {
      type: 'object',
      required: ['config_path', 'key'],
      properties: {
        config_path: { type: 'string' },
        key: { type: 'string', description: '位置号，如 r02' },
        query: { type: 'string', description: '可选：按关键词过滤控件名/类名' },
      },
    },
  },
  {
    name: 'relay_inject',
    description: '向指定桌面软件位置自动注入接管话术（CDP -> 控件配方 -> UIA）',
    inputSchema: {
      type: 'object',
      required: ['config_path', 'key'],
      properties: {
        config_path: { type: 'string' },
        key: { type: 'string', description: '位置号，如 r02' },
      },
    },
  },
  {
    name: 'relay_verify',
    description: '终局验收门禁（--verify）：检查 EXTERNAL_RUNS>0、plan.json、handoff-*.md、final-report.md、usage-report.md 与 total-summary.md',
    inputSchema: {
      type: 'object',
      required: ['config_path'],
      properties: {
        config_path: { type: 'string', description: 'relay-config.json 绝对路径' },
      },
    },
  },
];

async function handleCall(name, args) {
  args = args || {};
  if (name === 'relay_status') {
    const cfgPath = args.config_path ? path.resolve(String(args.config_path)) : '';
    const relayDir = args.relay_dir ? path.resolve(String(args.relay_dir)) : (cfgPath ? path.dirname(cfgPath) : '');
    if (!relayDir) return { isError: true, content: [{ type: 'text', text: '需要提供 config_path 或 relay_dir' }] };
    const cp = readSafe(path.join(relayDir, 'checkpoint.json'), 16000);
    const ns = readSafe(path.join(relayDir, 'next-step.md'), 3000);
    const hr = readSafe(path.join(relayDir, 'hands-required.md'), 4000);
    const al = readSafe(path.join(relayDir, 'ALERT.md'), 3000);
    const nh = readSafe(path.join(relayDir, 'needs-human.md'), 3000);
    const txt = [
      `relay_dir: ${relayDir}`,
      cp ? `\n--- checkpoint.json ---\n${cp}` : '\n(无 checkpoint.json)',
      ns ? `\n--- next-step.md ---\n${ns}` : '',
      hr ? `\n--- hands-required.md ---\n${hr}` : '',
      nh ? `\n--- needs-human.md ---\n${nh}` : '',
      al ? `\n--- ALERT.md ---\n${al}` : '',
    ].filter(Boolean).join('\n');
    return { content: [{ type: 'text', text: txt }] };
  }
  const cfgPath = String(args.config_path || '').trim();
  if (!cfgPath) return { isError: true, content: [{ type: 'text', text: '缺少 config_path' }] };

  if (name === 'relay_driver') {
    const r = await runOrch(['--config', cfgPath, '--driver'], 30000);
    return { isError: !r.ok, content: [{ type: 'text', text: (r.out + '\n' + r.err).trim() }] };
  }
  if (name === 'relay_step') {
    const a = ['--config', cfgPath, '--step', '--non-interactive'];
    if (args.yes) a.push('--yes');
    if (args.slot) a.push('--slot', String(args.slot));
    const r = await runOrch(a, 180000);
    return { isError: r.code !== 0 && r.code !== 3, content: [{ type: 'text', text: `exit=${r.code}\n${r.out}\n${r.err}`.trim() }] };
  }
  if (name === 'relay_continue') {
    const a = ['--config', cfgPath, '--continue', '--non-interactive'];
    if (args.yes) a.push('--yes');
    const r = await runOrch(a, 180000);
    return { isError: r.code !== 0 && r.code !== 3, content: [{ type: 'text', text: `exit=${r.code}\n${r.out}\n${r.err}`.trim() }] };
  }
  if (name === 'relay_answer') {
    const key = String(args.key || '').trim();
    const text = String(args.text || '').trim();
    const r = await runOrch(['--config', cfgPath, '--answer', `${key}=${text}`], 30000);
    return { isError: !r.ok, content: [{ type: 'text', text: (r.out + '\n' + r.err).trim() }] };
  }
  if (name === 'relay_gui_tree') {
    const key = String(args.key || '').trim();
    const a = ['--config', cfgPath, '--gui-tree', key];
    if (args.query) a.push('--query', String(args.query));
    const r = await runOrch(a, 90000);
    const treeFile = path.join(path.dirname(cfgPath), `gui-tree-${key}.txt`);
    const treeTxt = readSafe(treeFile, 24000);
    return { isError: !r.ok, content: [{ type: 'text', text: treeTxt || (r.out + '\n' + r.err).trim() }] };
  }
  if (name === 'relay_inject') {
    const key = String(args.key || '').trim();
    const r = await runOrch(['--config', cfgPath, '--inject', key], 120000);
    return { isError: !r.ok, content: [{ type: 'text', text: `exit=${r.code}\n${r.out}\n${r.err}`.trim() }] };
  }
  if (name === 'relay_verify') {
    const r = await runOrch(['--config', cfgPath, '--verify'], 30000);
    return { isError: !r.ok, content: [{ type: 'text', text: `exit=${r.code}\n${r.out}\n${r.err}`.trim() }] };
  }
  return { isError: true, content: [{ type: 'text', text: `未知工具: ${name}` }] };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch (e) { continue; }
    (async () => {
      const id = req.id;
      if (req.method === 'initialize') {
        return send({
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-relay-mcp', version: '3.10.0' },
          },
        });
      }
      if (req.method === 'notifications/initialized') return;
      if (req.method === 'tools/list') {
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      }
      if (req.method === 'tools/call') {
        const res = await handleCall(req.params && req.params.name, req.params && req.params.arguments);
        return send({ jsonrpc: '2.0', id, result: res });
      }
      if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + req.method } });
      }
    })();
  }
});
