// magpie-tianxi — 将本机「天禧AI」的 AI 网关反代成 magpie 供应商（OpenCode 供应商插件）
// 认证：本机浏览器/客户端 localStorage token、粘贴 accessToken、干净浏览器登录。
// 请求：chat completions 转发 + 请求心跳节流（与官方桌面端同节奏）。
// 额度：总能量 / 订阅能量 / 永久能量 / 云主机 / 签到状态。签到、自动任务、超能模式领取。
import {
  ORIGIN,
  PROVIDER,
  MODELS_FALLBACK,
  scanLocalTokens,
  desktopSessionToken,
  authDiagnosis,
  resolveToken,
  validateToken,
  fetchEnergy,
  doCheckin,
  fetchTasks,
  doTaskAction,
  finishTask,
  claimSupermode,
  fetchCloudHosts,
  launchLoginBrowser,
  waitForLoginInProfile,
  cleanupLoginBrowser,
  loginProfilePath,
  readQuotaViaCdp,
  requestJson,
  pace,
  logoutHint,
  recentLog,
  log,
} from './tianxi-core.mjs';

function successOf(s, meta) {
  return {
    type: 'success',
    access: String(s.token || s.accountId),
    refresh: '',
    accountId: String(s.accountId || 'tianxi'),
    ...(s.uid ? { uid: String(s.uid) } : {}),
    metadata: meta || { source: 'login' },
  };
}

function buildModels(fromApi) {
  const out = {};
  const list = Array.isArray(fromApi) && fromApi.length ? fromApi : MODELS_FALLBACK;
  for (const m of list) {
    const id = String((m && m.id) || '').trim();
    if (!id) continue;
    out[id] = {
      name: m.name || id,
      limit: { context: 64000, output: 8000 },
      reasoning: false,
      tool_call: true,
      modalities: { input: ['text'] },
    };
  }
  return out;
}

function pickNumber(...vals) {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n) && n !== 0) return n;
  }
  return 0;
}

// 额度缓存：CDP 启动 headless 浏览器约 5–15s，60 秒内复用
let quotaCache = { at: 0, data: null };
async function quotaViaWeb(directory, ttl = 60000) {
  if (quotaCache.data && Date.now() - quotaCache.at < ttl) return quotaCache.data;
  const dir = loginProfilePath(directory);
  const q = await readQuotaViaCdp(dir, { timeoutMs: 18000 }).catch(() => null);
  if (q && q.total > 0) {
    quotaCache = { at: Date.now(), data: q };
    log('quota cached: ' + JSON.stringify(q));
    return q;
  }
  return null;
}

const TianxiPlugin = async ({ client, magpie, directory } = {}) => {
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: '天禧AI',
        npm: '@ai-sdk/openai-compatible',
        api: `${ORIGIN}/api/m`,
        models: buildModels(null),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth',
          label: '本机浏览器/客户端登录态（自动读取 token）',
          async authorize() {
            return {
              url: '',
              method: 'auto',
              instructions: '自动扫描本机浏览器与天禧客户端的 Local Storage，找出 accessToken。',
              async callback() {
                // 先读桌面版（客户端）注册表登录态。注意：loginst 是联想 SSO 票据，
                // 天禧 AI 网关不认；只有超过 40 字符且不像 SSO 票据时才当作 AI token。
                const desk = desktopSessionToken();
                if (desk && authDiagnosis(desk.token).ok) {
                  const ok = await validateToken(desk.token).catch(() => false);
                  return successOf(
                    { accountId: desk.accountId, uid: desk.accountId, token: desk.token },
                    { source: 'desktop', validated: ok },
                  );
                }
                const tok = await scanLocalTokens();
                if (!tok.length) {
                  return {
                    type: 'failed',
                    error: desk
                      ? '桌面版只给了联想 SSO 票据（天禧 AI 网关不认）。请用方法 3「新开干净浏览器登录」换一次 AI accessToken。'
                      : '未检测到天禧AI登录态：请先在桌面客户端登录，或改用「粘贴 token」。',
                  };
                }
                const token = tok[0].token;
                const ok = await validateToken(token);
                if (!ok) return { type: 'failed', error: 'token 校验失败：可能已过期，请重新登录。' };
                const uid = (tok[0].payload && (tok[0].payload.userId || tok[0].payload.sub)) || 'tianxi';
                return successOf({ accountId: uid, uid, token: tok[0].token }, { source: 'local' });
              },
            };
          },
        },
        {
          type: 'oauth',
          label: '粘贴 accessToken（客户端 DevTools → Network → Authorization）',
          prompts: [
            { type: 'text', key: 'token', message: 'accessToken（Bearer 后的整段）', placeholder: 'eyJ... / 32-64 位串' },
          ],
          async authorize(inputs) {
            const raw = String((inputs && inputs.token) || '').trim();
            const token = (raw.match(/Bearer\s+([A-Za-z0-9._~+/=-]{16,})/i) || [])[1] || raw;
            if (!token || token.length < 16) return { type: 'failed', error: 'token 太短。' };
            const ok = await validateToken(token);
            if (!ok) return { type: 'failed', error: 'token 校验失败：接口拒绝，请确认复制的是完整 accessToken。' };
            return {
              url: '',
              method: 'auto',
              instructions: 'token 校验通过。',
              async callback() {
                return successOf({ accountId: 'tianxi', token }, { source: 'paste' });
              },
            };
          },
        },
        {
          type: 'oauth',
          label: '新开一个干净的浏览器登录（天禧网页端）',
          async authorize() {
            const profileDir = loginProfilePath(directory);
            const handle = launchLoginBrowser('https://claw.tianxi.cn/pages/clawchat/index', profileDir);
            if (!handle) {
              return {
                type: 'failed',
                error: '没找到 Chrome / Edge 可执行文件；请改用「粘贴 accessToken」。',
              };
            }
            handle.keepProfile = true;
            return {
              url: '',
              method: 'auto',
              instructions:
                '已新开一个独立的浏览器窗口（独立 profile）：https://claw.tianxi.cn/pages/clawchat/index\n' +
                '在窗口里登录天禧AI（联想账号/手机号）。登录成功后插件会自动从页面读取 accessToken，并关闭该窗口。',
              async callback(_code, ctx) {
                let r = { ok: false, error: '登录已取消' };
                try {
                  r = await waitForLoginInProfile(handle.dir, { signal: ctx && ctx.signal, timeoutMs: 5 * 60 * 1000 });
                } finally {
                  cleanupLoginBrowser(handle);
                }
                if (!r.ok) return { type: 'failed', error: r.error };
                return successOf({ accountId: 'tianxi', uid: 'tianxi', token: r.token }, { source: r.source || 'clean-browser' });
              },
            };
          },
        },
      ],

      async loader(getAuth) {
        let auth = {};
        try { auth = (await getAuth()) || {}; } catch {}
        const accountId = String(auth.accountId || 'tianxi');
        const token = await resolveToken(auth);
        return {
          baseURL: `${ORIGIN}/api/m`,
          apiKey: token || 'local',
          async fetch(input, init) {
            const url = String(input && input.url ? input.url : input);
            if (!/\/chat\/completions/.test(url)) return fetch(url, init);
            await pace(accountId, 'chat');
            return fetch(url, init);
          },
        };
      },

      async usage(getAuth) {
        let auth = {};
        try { auth = (await getAuth()) || {}; } catch {}
        const accountId = String(auth.accountId || 'tianxi');
        const token = await resolveToken(auth);

        // 1) 优先走 CDP 读网页端「订阅管理」DOM：网页端把总能量/订阅能量/永久能量直接渲染在页面上，
        //    不需要 RSA 签名（签名只有客户端原生 SDK 有）。这是目前唯一稳定的额度来源。
        try {
            const q = await quotaViaWeb(directory);
            if (q && q.total > 0) {
              return {
                plan: q.plan || '天禧AI',
                windows: [
                  { name: '总能量', unit: '能量', balance: q.total, display: `${q.total} 能量` },
                  { name: '订阅能量', unit: '能量', balance: q.sub, display: `${q.sub} 能量` },
                  { name: '永久能量', unit: '能量', balance: q.perm, display: `${q.perm} 能量` },
                  ...(q.valid ? [{ name: '有效期', unit: '', balance: 0, display: q.valid }] : []),
                ],
                ...(magpie && magpie.cardActions
                  ? { actions: [{ id: 'checkin', label: '立即签到' }, { id: 'topup', label: '打开订阅管理' }] }
                  : {}),
              };
            }
          } catch (e) {
            log('quota via web failed: ' + ((e && e.message) || e));
          }

        const diag = authDiagnosis(token);
        if (!diag.ok) {
          return {
            plan: '天禧AI',
            windows: [
              { name: '登录态', unit: '', balance: 0, display: diag.kind === 'sso-ticket' ? '桌面版 SSO 票据不可用，请用方法 3 登录' : '未检测到可用 token' },
            ],
          };
        }
        const withTimeout = (p, ms, tag) =>
          Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(tag + ' timeout')), ms))]);
        try {
          const energy = await withTimeout(fetchEnergy(token, accountId), 5000, 'energy');
          const c = (energy.checkin && (energy.checkin.data || energy.checkin)) || {};
          const e = (energy.energy && (energy.energy.data || energy.energy)) || {};
          const total = pickNumber(e.totalEnergy, e.total, c.totalEnergy);
          const subscribe = pickNumber(e.subscribeEnergy, e.subscriptionEnergy, c.subscribeEnergy);
          const permanent = pickNumber(e.permanentEnergy, e.freeEnergy, c.permanentEnergy);
          const windows = [];
          if (total) windows.push({ name: '总能量', unit: '能量', balance: total, display: `${total} 能量` });
          if (subscribe) windows.push({ name: '订阅能量', unit: '能量', balance: subscribe, display: `${subscribe} 能量` });
          if (permanent) windows.push({ name: '永久能量', unit: '能量', balance: permanent, display: `${permanent} 能量` });
          if (!windows.length) {
            windows.push({ name: '能量', unit: '能量', balance: 0, display: '接口未返回能量字段（可能 token 权限不足）' });
          }
          let cloud = null;
          try { cloud = await withTimeout(fetchCloudHosts(token, accountId), 3000, 'cloud'); } catch {}
          const hosts = (cloud && (cloud.data || cloud)) || null;
          const hlist = Array.isArray(hosts) ? hosts : (hosts && hosts.data) || [];
          if (Array.isArray(hlist) && hlist.length) {
            windows.push({ name: '云主机', unit: '台', balance: hlist.length, display: `${hlist.length} 台` });
          }
          const checkedIn = c.checkedInToday || e.checkedInToday;
          windows.push({ name: '今日签到', unit: '', balance: checkedIn ? 1 : 0, display: checkedIn ? '已签到' : '未签到' });
          return {
            plan: '天禧AI',
            windows,
            ...(magpie && magpie.cardActions
              ? { actions: [{ id: 'checkin', label: '立即签到' }, { id: 'supermode', label: '超能模式领取' }, { id: 'topup', label: '打开资产页' }] }
              : {}),
          };
        } catch (err) {
          return {
            plan: '天禧AI',
            windows: [{ name: '能量', unit: '能量', balance: 0, display: '暂时取不到（' + ((err && err.message) || err) + '）' }],
          };
        }
      },

      async checkin(getAuth) {
        let auth = {};
        try { auth = (await getAuth()) || {}; } catch {}
        const accountId = String(auth.accountId || 'tianxi');
        const token = await resolveToken(auth);
        if (!token) return { outcome: 'failed', message: '没有可用登录态' };
        const diag = authDiagnosis(token);
        if (!diag.ok) return { outcome: 'failed', message: diag.hint };
        try {
          const r = await doCheckin(token, accountId);
          const d = (r && (r.data || r)) || {};
          if (d.checkedInToday || d.alreadyCheckedIn) return { outcome: 'done', message: '今天已经签过了', credit: 0 };
          const credit = pickNumber(d.credit, d.points, d.energy);
          return { outcome: 'claimed', credit, message: credit ? `签到成功，+${credit} 能量` : '签到成功' };
        } catch (e) {
          const msg = (e && e.message) || String(e);
          if (/404|not found/i.test(msg)) return { outcome: 'inactive' };
          return { outcome: 'failed', message: msg };
        }
      },

      async action(getAuth, provider, { id }) {
        let auth = {};
        try { auth = (await getAuth()) || {}; } catch {}
        const accountId = String(auth.accountId || 'tianxi');
        const token = await resolveToken(auth);
        if (!token) return { message: '没有可用登录态' };
        if (id === 'topup') return { url: 'https://claw.tianxi.cn/pages/clawchat/index' };
        if (id === 'checkin') {
          if (!token) return { message: '没有可用登录态：请用方法 3 登录一次' };
          try {
            const r = await doCheckin(token, accountId);
            const d = (r && (r.data || r)) || {};
            if (d.checkedInToday || d.alreadyCheckedIn) return { message: '今天已经签过了' };
            return { message: '签到成功' };
          } catch (e) {
            return { message: '签到接口要 RSA 签名（客户端原生 SDK 才有）；请在桌面版点「签到」，或等签名桥接好。' };
          }
        }
        if (id === 'supermode') {
          const r = await claimSupermode(token, accountId);
          const d = (r && (r.data || r)) || {};
          return { message: d.canClaim ? '超能模式已领取' : '超能模式暂不可领' };
        }
        return { message: '未知操作' };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider) {
        return provider.models;
      },
    },

    tools: {
      tianxi_probe: {
        description: '检查天禧AI插件的登录态、能量额度、签到与任务状态',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          const out = { ok: true, provider: PROVIDER, origin: ORIGIN };
          const tok = await scanLocalTokens();
          out.login = !!tok.length;
          if (tok.length) {
            const token = tok[0].token;
            out.valid = await validateToken(token);
            try { out.energy = await fetchEnergy(token, 'probe'); } catch (e) { out.energy = String(e.message || e); }
            try { out.tasks = await fetchTasks(token, 'probe'); } catch (e) { out.tasks = String(e.message || e); }
            try { out.cloud = await fetchCloudHosts(token, 'probe'); } catch (e) { out.cloud = String(e.message || e); }
          }
          out.log = recentLog(15);
          return out;
        },
      },
    },

    dispose() {
      try { logoutHint(); } catch {}
    },
  };
};

export default { id: PROVIDER, server: TianxiPlugin };