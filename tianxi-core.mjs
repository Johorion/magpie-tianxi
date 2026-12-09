// tianxi-core.mjs — 天禧AI（联想天禧个人智能体）反代核心
// 登录态：本机 Chrome/Edge 浏览器 localStorage（ai_access_token / access_token）或粘贴 token。
// API：https://laa.lenovomm.com/api/m/*（能量/签到/任务）、ai.lenovomm.com/cloud-ai-supermode（超能模式）。
// 风控：请求串行 + 随机间隔（与官方桌面端同节奏），夜间静默放大间隔。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';

export const PROVIDER = 'tianxi';
export const ORIGIN = 'https://laa.lenovomm.com';
// 生产环境 xtbaseURL = https://laa.lenovomm.com/xiaotian/（前端 env.production 实测）
// 之前漏了 /xiaotian 前缀，导致打到一个返回 204 的空路由，看起来像"接口不收"。
export const API_ROOT = `${ORIGIN}/xiaotian/api/m`;
export const SUPERMODE_BASE = 'https://ai.lenovomm.com/cloud-ai-supermode';
export const CLOUD_REST = 'https://cloud-rest.lenovomm.com';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 AIAgent/4.6.0.11275 tianxi_pc/4.6.0.11275';

// 模型（天禧 AI 网关实际模型 id 需按账号返回，此表兜底）
export const MODELS_FALLBACK = [
  { id: 'auto', provider: 'Auto', name: '自动（天禧调度）' },
  { id: 'tianxi-pro', provider: 'Tianxi', name: '天禧专业版' },
  { id: 'tianxi-fast', provider: 'Tianxi', name: '天禧极速版' },
];

// ---------- 日志 ----------
const LOG_LIMIT = 100;
const logBuf = [];
export function log(msg) {
  try {
    logBuf.push(`[${new Date().toISOString()}] ${msg}`);
    if (logBuf.length > LOG_LIMIT) logBuf.shift();
  } catch {}
}
export function recentLog(n = 10) { return logBuf.slice(-n); }
export function logoutHint() { cachedToken = null; cachedTokenAt = 0; }

// ---------- 风控心跳：串行 + 随机间隔 ----------
const lastRequestAt = new Map(); // accountId -> ms
const queues = new Map(); // accountId -> Promise
const RATE = { min: 1200, max: 2800, nightMin: 3600, nightMax: 8000 };

function isNight() {
  const h = new Date().getHours();
  return h >= 0 && h < 6;
}
function rand(min, max) { return min + Math.floor(Math.random() * (max - min)); }

export function pace(accountId, kind = 'default') {
  const id = String(accountId || 'default');
  const prev = queues.get(id) || Promise.resolve();
  const next = prev.then(async () => {
    const last = lastRequestAt.get(id) || 0;
    const wait = isNight()
      ? rand(RATE.nightMin, RATE.nightMax)
      : rand(RATE.min, RATE.max);
    const delay = Math.max(0, last + wait - Date.now());
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    lastRequestAt.set(id, Date.now());
    log(`pace ${kind} ${id} +${delay}ms`);
  });
  queues.set(id, next.catch(() => {}));
  return next;
}

// ---------- JWT / token 扫描 ----------
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g;
// 天禧网页端把 OAuth 结果放在 localStorage 的 access_token（RS256 JWT，aud=cloud-ai-core）
const TOKEN_KEYS = ['access_token', 'ai_access_token', 'accessToken'];

function browserRoots() {
  const lad = process.env.LOCALAPPDATA || '';
  return [
    path.join(lad, 'Google', 'Chrome', 'User Data'),
    path.join(lad, 'Microsoft', 'Edge', 'User Data'),
    path.join(lad, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    // 天禧客户端 CEF
    'C:\\ProgramData\\Lenovo\\AIAgent\\smallwindowcache',
  ];
}

function listLeveldbDirs(root) {
  const out = [];
  for (const rel of [
    ['Default', 'Local Storage', 'leveldb'],
    ['Default', 'Session Storage', 'leveldb'],
    ['Local Storage', 'leveldb'],
    ['Session Storage', 'leveldb'],
  ]) {
    const p = path.join(root, ...rel);
    try { if (fs.existsSync(p)) out.push(p); } catch {}
  }
  try {
    for (const d of fs.readdirSync(root)) {
      if (!d.startsWith('Profile')) continue;
      for (const sub of ['Local Storage', 'Session Storage']) {
        const p = path.join(root, d, sub, 'leveldb');
        try { if (fs.existsSync(p)) out.push(p); } catch {}
      }
    }
  } catch {}
  return out;
}

function scanJwts(dir) {
  const toks = new Set();
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  for (const f of files) {
    if (f === 'LOCK') continue;
    let buf;
    try { buf = fs.readFileSync(path.join(dir, f)); } catch { continue; }
    const s = buf.toString('latin1');
    // 只认天禧写入 localStorage 的 accessToken 键，避免误收别家 JWT
    for (const k of TOKEN_KEYS) {
      const re = new RegExp(`${k}["']?\\s*[:=]\\s*["']([A-Za-z0-9._~+/=-]{20,})`, 'g');
      let mm;
      while ((mm = re.exec(s))) toks.add(mm[1]);
    }
  }
  return [...toks];
}

function decodePayload(tok) {
  try {
    if (!tok.includes('.')) return null;
    return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
  } catch { return null; }
}

let cachedToken = null;
let cachedTokenAt = 0;
const TOKEN_TTL = 60 * 1000;

export function scanLocalTokens() {
  const cands = new Map();
  for (const root of browserRoots()) {
    for (const dir of listLeveldbDirs(root)) {
      for (const t of scanJwts(dir)) {
        if (t.length < 20 || t.length > 4096) continue;
        const p = decodePayload(t);
        if (p && p.exp && p.exp * 1000 < Date.now()) continue;
        const prev = cands.get(t);
        if (!prev) cands.set(t, { token: t, payload: p });
      }
    }
  }
  return [...cands.values()];
}

export async function resolveToken(auth) {
  if (auth) {
    if (auth.type === 'api' && auth.key) return String(auth.key);
    // 登录时把 token 存进 access（magpie 的凭据本体），后续 usage/checkin 直接复用
    const saved = String(auth.access || '');
    if (saved && saved.length > 16 && saved !== 'tianxi') return saved;
  }
  if (cachedToken && Date.now() - cachedTokenAt < TOKEN_TTL) return cachedToken;
  const cands = scanLocalTokens();
  if (cands.length) {
    cachedToken = cands[0].token;
    cachedTokenAt = Date.now();
    return cachedToken;
  }
  return null;
}

// ---------- 通用请求 ----------
function headers(token) {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': UA,
    origin: 'https://claw.tianxi.cn',
    referer: 'https://claw.tianxi.cn/',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

export async function requestJson(url, { token, method = 'POST', body, signal, accountId, kind } = {}) {
  if (accountId !== undefined) await pace(accountId, kind);
  const r = await fetch(url, {
    method,
    headers: headers(token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!r.ok) {
    const e = new Error(`${url} ${r.status}: ${(json && (json.message || json.error)) || text.slice(0, 200)}`);
    e.status = r.status;
    if (r.status === 401 || r.status === 403) e.signIn = 'expired';
    throw e;
  }
  if (!json) throw new Error(`${url} 返回非 JSON`);
  return json;
}

// ---------- 业务接口 ----------
export async function fetchEnergy(token, accountId) {
  const out = { checkin: null, energy: null, product: null };
  const tryOne = async (key, path, body, kind) => {
    try {
      const r = await requestJson(path, { token, body, accountId, kind });
      out[key] = r;
      log(`${key} ok: ` + JSON.stringify(r).slice(0, 200));
    } catch (e) {
      log(`${key} failed: ` + ((e && e.message) || e));
    }
  };
  await tryOne('checkin', `${API_ROOT}/energy/checkin/getInfo`, { bizName: 'checkin' }, 'energy');
  await tryOne('energy', `${API_ROOT}/energyuser`, { bizName: 'energy' }, 'energy');
  await tryOne('product', `${API_ROOT}/energyuserWithProductList`, { bizName: 'energy' }, 'energy');
  return out;
}

export async function doCheckin(token, accountId) {
  return requestJson(`${API_ROOT}/energy/checkin`, {
    token,
    body: { bizName: 'checkin' },
    accountId,
    kind: 'checkin',
  });
}

export async function fetchTasks(token, accountId) {
  return requestJson(`${API_ROOT}/energy/task/get`, {
    token,
    body: { bizName: 'checkin-task' },
    accountId,
    kind: 'task',
  });
}

export async function doTaskAction(token, accountId, task) {
  return requestJson(`${API_ROOT}/energy/task/action`, {
    token,
    body: { bizName: 'energy-task', ...task },
    accountId,
    kind: 'task',
  });
}

export async function finishTask(token, accountId, task) {
  return requestJson(`${API_ROOT}/energy/task/finish`, {
    token,
    body: { bizName: 'checkin-task', ...task },
    accountId,
    kind: 'task',
  });
}

export async function claimSupermode(token, accountId) {
  const status = await requestJson(`${SUPERMODE_BASE}/api/cycle-claim/status`, {
    token,
    body: { bizType: 'SUPER_MODE_CHECK_IN', deviceType: 'pc' },
    accountId,
    kind: 'supermode',
  });
  if (status && status.data && status.data.canClaim) {
    return requestJson(`${SUPERMODE_BASE}/api/cycle-claim/claim`, {
      token,
      body: { bizType: 'SUPER_MODE_CHECK_IN', requestId: String(Date.now()), deviceType: 'pc' },
      accountId,
      kind: 'supermode',
    });
  }
  return status;
}

export async function fetchCloudHosts(token, accountId) {
  try {
    return await requestJson(`${CLOUD_REST}/api/m/ai-space/v1/agent/list`, {
      token,
      body: { page: 1, pageSize: 20 },
      accountId,
      kind: 'cloud',
    });
  } catch (e) {
    log('cloud host list failed: ' + e.message);
    return null;
  }
}

// ---------- 干净浏览器登录（新开独立 profile + CDP 读 token） ----------
function browserExecutables() {
  const pf = process.env.ProgramFiles || '';
  const pf86 = process.env['ProgramFiles(x86)'] || '';
  const lad = process.env.LOCALAPPDATA || '';
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(lad, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(lad, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
}

export function findLoginBrowser() {
  for (const exe of browserExecutables()) {
    try { if (exe && fs.existsSync(exe)) return exe; } catch {}
  }
  return null;
}

export function launchLoginBrowser(targetUrl, profileDir) {
  const exe = findLoginBrowser();
  if (!exe) return null;
  const dir = profileDir || path.join(os.tmpdir(), 'tianxi-login-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--new-window',
    targetUrl,
  ];
  let proc = null;
  try {
    proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
    proc.unref();
  } catch (e) {
    log('launch browser failed: ' + ((e && e.message) || e));
    return null;
  }
  log(`login browser pid=${proc && proc.pid} dir=${dir}`);
  return { exe, dir, proc };
}

function cdpPortFromDir(profileDir) {
  for (const f of ['DevToolsActivePort', 'DevToolsActivePort.txt']) {
    try {
      const t = fs.readFileSync(path.join(profileDir, f), 'utf8');
      const port = String(t).split('\n')[0].trim();
      if (port) return port;
    } catch {}
  }
  return null;
}

function evalOnPage(wsUrl, expr) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      resolve(v);
    };
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    };
    ws.onmessage = (ev) => {
      try {
        const j = JSON.parse(ev.data);
        if (j.id === 1) done(j.result && j.result.result && j.result.result.value);
      } catch {}
    };
    ws.onerror = () => done(null);
    setTimeout(() => done(null), 4000);
  });
}

// 从页面返回的 JSON 里提取 token（AI_TOKEN 可能是空串，真 token 在 localStorage 的 zustand 持久化里）
function extractTokenFromRaw(raw) {
  if (!raw) return null;
  let j = null;
  try { j = JSON.parse(raw); } catch { return null; }
  const cands = [];
  if (j.aiToken && String(j.aiToken).length > 16) cands.push(String(j.aiToken));
  // localStorage 的值是嵌套 JSON 字符串，先还原转义再匹配
  const blob = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  // accessToken / access_token / aiToken / token / authorization 后面跟的长串
  const re = /"(?:accessToken|access_token|aiToken|ai_token|token|authorization|lsk)"\s*:\s*"([A-Za-z0-9._~+/=-]{16,})"/gi;
  let m;
  while ((m = re.exec(blob))) cands.push(m[1]);
  // cookie 里也可能是 token
  if (j.cookie) {
    for (const part of String(j.cookie).split(';')) {
      const kv = part.trim().split('=');
      if (kv.length === 2 && /token|lsk|session/i.test(kv[0]) && kv[1].length > 16) cands.push(decodeURIComponent(kv[1]));
    }
  }
  const uniq = [...new Set(cands)].filter((t) => t && !/^(undefined|null|none|empty|\{\}|\"\"|'')$/i.test(t));
  if (!uniq.length) return null;
  // 越长越可能是真 token
  uniq.sort((a, b) => b.length - a.length);
  return uniq[0];
}

// CDP 读页面 window.AI_TOKEN / localStorage / sessionStorage / cookie（天禧 token 在页面内存，不落 LevelDB）
export async function cdpReadToken(profileDir, timeoutMs = 5000) {
  const port = cdpPortFromDir(profileDir);
  if (!port) return null;
  const deadline = Date.now() + timeoutMs;
  const expr = "(()=>{const out={url:location.href,title:document.title,aiToken:'',ls:{},ss:{},cookie:''};try{out.aiToken=window.AI_TOKEN||''}catch(e){}try{for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);out.ls[k]=String(localStorage.getItem(k)).slice(0,1200)}}catch(e){}try{for(let i=0;i<sessionStorage.length;i++){const k=sessionStorage.key(i);out.ss[k]=String(sessionStorage.getItem(k)).slice(0,1200)}}catch(e){}try{out.cookie=document.cookie}catch(e){}return JSON.stringify(out)})()";
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      // 登录流程会先停在 passport.lenovo.com.cn，回调后才回到 clawchat 页面，所以要遍历所有 tab。
      for (const page of pages) {
        const raw = await evalOnPage(page.webSocketDebuggerUrl, expr).catch(() => null);
        const tok = extractTokenFromRaw(raw);
        if (tok) {
          log('cdp token found on ' + String(page.url || '').slice(0, 80));
          return tok;
        }
        try {
          const j = JSON.parse(raw);
          log(`cdp page ${String(j.url || '').slice(0, 80)} ls=[${Object.keys(j.ls || {}).join(',')}] ss=[${Object.keys(j.ss || {}).join(',')}]`);
        } catch {}
      }
      return null;
    } catch (e) {
      log('cdpReadToken failed: ' + ((e && e.message) || e));
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

export function scanProfileJwts(profileDir) {
  const dirs = [];
  try {
    for (const d of fs.readdirSync(profileDir)) {
      if (!(d === 'Default' || d.startsWith('Profile'))) continue;
      for (const sub of ['Local Storage', 'Session Storage']) {
        for (const lv of ['leveldb', 'leveldb-bak']) {
          const p = path.join(profileDir, d, sub, lv);
          try { if (fs.existsSync(p)) dirs.push(p); } catch {}
        }
      }
    }
  } catch {}
  const toks = new Set();
  for (const dir of dirs) for (const t of scanJwts(dir)) toks.add(t);
  return [...toks];
}

export async function waitForLoginInProfile(profileDir, { signal, timeoutMs = 10 * 60 * 1000, intervalMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return { ok: false, error: '登录已取消' };
    // 1) CDP 读页面内存（最准）。天禧 API 需要客户端 RSA 签名，validate 可能失败，
    //    所以这里读到 token 就保存；校验结果只进日志，不阻断登录。
    const cdpTok = await cdpReadToken(profileDir).catch(() => null);
    if (cdpTok) {
      const ok = await validateToken(cdpTok).catch(() => false);
      log(`cdp token captured (len=${cdpTok.length}, validate=${ok})`);
      cachedToken = cdpTok;
      cachedTokenAt = Date.now();
      return { ok: true, token: cdpTok, source: 'cdp', validated: ok };
    }
    // 2) LevelDB 兜底
    for (const t of scanProfileJwts(profileDir)) {
      if (t && t.length > 16) {
        cachedToken = t;
        cachedTokenAt = Date.now();
        return { ok: true, token: t, source: 'leveldb' };
      }
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, error: '超时未检测到天禧登录态' };
}

export function closeLoginBrowser(handle) {
  if (!handle || !handle.proc) return;
  const pid = handle.proc.pid;
  try {
    if (process.platform === 'win32' && pid) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      handle.proc.kill('SIGTERM');
    }
  } catch (e) {
    log('close browser failed: ' + ((e && e.message) || e));
  }
}

export function cleanupLoginBrowser(handle) {
  if (!handle) return;
  closeLoginBrowser(handle);
  if (handle.keepProfile) {
    log('login browser closed, profile kept: ' + handle.dir);
    return;
  }
  const dir = handle.dir;
  setTimeout(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) {
      log('profile cleanup failed: ' + ((e && e.message) || e));
    }
  }, 3000);
}

// ---------- 额度：走页面 DOM（网页端订阅管理直接暴露总能量，绕开 RSA 签名） ----------
export function loginProfilePath(stateDir) {
  return path.join(stateDir || os.tmpdir(), 'tianxi-profile');
}

const QUOTA_EXPR = "(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const txt=()=>document.body?document.body.innerText:'';if(!/总能量/.test(txt())){const els=[...document.querySelectorAll('button,a,div,span')];const hit=els.find(x=>x.textContent&&x.textContent.trim()==='订阅管理');if(hit){hit.click();await sleep(2500)}}const t=txt();const num=(re)=>{const m=t.match(re);return m?Number(m[1].replace(/,/g,'')):0};return JSON.stringify({total:num(/总能量[^0-9]{0,12}([0-9,]+)/),sub:num(/订阅能量[^0-9]{0,12}([0-9,]+)/),perm:num(/永久能量[^0-9]{0,12}([0-9,]+)/),plan:/免费试用/.test(t)?'免费试用':(/生效中/.test(t)?'生效中':''),valid:(t.match(/有效期[：:]\\s*([0-9.]+)/)||[])[1]||'',url:location.href}})()";

async function evalAsync(wsUrl, expr, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      resolve(v);
    };
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    };
    ws.onmessage = (ev) => {
      try {
        const j = JSON.parse(ev.data);
        if (j.id === 1) done(j.result && j.result.result && j.result.result.value);
      } catch {}
    };
    ws.onerror = () => done(null);
    setTimeout(() => done(null), timeoutMs);
  });
}

// 启动（或复用）profile 浏览器，读订阅管理页额度；不删 profile
export async function readQuotaViaCdp(profileDir, { timeoutMs = 20000 } = {}) {
  const exe = findLoginBrowser();
  if (!exe) return null;
  try { if (!fs.existsSync(profileDir)) return null; } catch { return null; }

  let proc = null;
  try {
    proc = spawn(exe, [
      `--user-data-dir=${profileDir}`,
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      'https://claw.tianxi.cn/pages/clawchat/index',
    ], { detached: true, stdio: 'ignore' });
    proc.unref();
  } catch (e) {
    log('quota browser launch failed: ' + ((e && e.message) || e));
    return null;
  }

  const deadline = Date.now() + timeoutMs;
  let port = null;
  while (Date.now() < deadline) {
    port = cdpPortFromDir(profileDir);
    if (port) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  let quota = null;
  if (port) {
    while (Date.now() < deadline) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        for (const p of pages) {
          const raw = await evalAsync(p.webSocketDebuggerUrl, QUOTA_EXPR);
          if (!raw) continue;
          try {
            const j = JSON.parse(raw);
            if (j && j.total > 0) { quota = j; break; }
          } catch {}
        }
        if (quota) break;
      } catch (e) {
        log('quota cdp failed: ' + ((e && e.message) || e));
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  try {
    if (proc && proc.pid) execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {}
  try { fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true }); } catch {}
  if (quota) log('quota via cdp: ' + JSON.stringify(quota));
  return quota;
}

// ---------- 桌面版登录态（注册表） ----------
// 客户端（XLAUI.exe / LSF SDK）把登录信息写在 HKCU\Software\Lenovo\AIAgent：
//   loginuid / loginname / loginst（base64 会话串）/ token4_0（AES 加密 blob）/ expires4_0after
export function readDesktopLogin() {
  const out = {};
  try {
    const raw = execFileSync('reg', ['query', 'HKCU\\Software\\Lenovo\\AIAgent'], { encoding: 'utf8' });
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s+(\w+)\s+REG_\w+\s+(.*)$/);
      if (!m) continue;
      const [, k, v] = m;
      if (['loginuid', 'loginname', 'loginst', 'logintime', 'expires4_0after', 'expire4_0now'].includes(k)) {
        out[k] = v.trim();
      }
    }
  } catch (e) {
    log('readDesktopLogin failed: ' + ((e && e.message) || e));
  }
  return out;
}

export function desktopSessionToken() {
  const d = readDesktopLogin();
  if (!d.loginst) return null;
  return { token: d.loginst, accountId: d.loginuid || d.loginname || 'tianxi', raw: d };
}

// 桌面版注册表里的 loginst 是联想 SSO 票据（base64，以 ZAg 开头），不是天禧 AI 的 accessToken。
// AI accessToken 由客户端原生 SDK 的 RSA 签名换取（前端 a.Hs → jsbridge），纯 HTTP 拿不到。
export function isSsoTicket(token) {
  const t = String(token || '');
  if (!t) return false;
  if (t.startsWith('ZAg')) return true;
  try {
    const s = Buffer.from(t, 'base64').toString('latin1');
    return /lenovoid|wauthen|realm|username=/.test(s);
  } catch {
    return false;
  }
}

export function authDiagnosis(token) {
  if (!token) return { ok: false, kind: 'none', hint: '没有登录态：请用「新开干净浏览器登录」走网页 OAuth。' };
  if (isSsoTicket(token)) {
    return {
      ok: false,
      kind: 'sso-ticket',
      hint: '这是桌面版注册表里的联想 SSO 票据，天禧 API 不收；AI accessToken 要网页 OAuth 换取，请用方法 3 登录一次。',
    };
  }
  if (token.length < 40) {
    return { ok: false, kind: 'too-short', hint: 'token 太短，不像 AI accessToken。' };
  }
  return { ok: true, kind: 'ai-token', hint: '' };
}
export async function validateToken(token) {
  const diag = authDiagnosis(token);
  if (!diag.ok) return false;
  try {
    const r = await requestJson(`${API_ROOT}/energy/checkin/getInfo`, { token, body: { bizName: 'checkin' }, accountId: 'probe' });
    return !!(r && (r.code === 0 || r.data !== undefined || r.success));
  } catch { return false; }
}