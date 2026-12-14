'use strict';
/*
 * AIStream · AI — 后端服务 (零依赖 Node 原生 http)
 * 功能：登录门禁 / TMDB 首页剧照 / 采集站搜索+解析聚合 / SSE 广播推送 /
 *       后台配置(解析地址·采集地址·用户·公告·全功能开关) / JSON 持久化
 * 端口 8890 · host 模式 · 持久化目录 /data
 */
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { URL } = require('url');
const { execFileSync } = require('child_process');
/* 注意：本网络 IPv6（CloudFront）可达而 IPv4 国际出口被墙，实测容器内 fetch 默认顺序
   （AAAA 优先）访问 TMDB 正常、ipv4first 反而 Connect Timeout——不要加 ipv4first！ */

const DATA_DIR = process.env.DATA_DIR || '/data';
const PORT = parseInt(process.env.PORT || '8890', 10);
const HOST = process.env.HOST || '0.0.0.0';

/* ---------- 版本 & 新版本检测 ----------
   当前版本从镜像内的 VERSION 文件读；最新版本从 GitHub 仓库的 VERSION 文件读（仓库与镜像同源）。
   GitHub api 在容器里可达，registry/hub 在部分网络被墙，所以不用 docker registry 做检测。 */
const APP_VERSION = (() => {
  try { return String(fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8')).trim() || '0'; }
  catch (e) { return '0'; }
})();
const VERSION_REPO = 'xiaolurenya/AIStream';
let _verMemo = { t: 0, latest: '' };
function semverGt(a, b) {
  const pa = String(a || '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}
async function checkLatestVersion(force) {
  if (!force && _verMemo.latest && Date.now() - _verMemo.t < 6 * 3600e3) return _verMemo.latest;
  try {
    const r = await fetch('https://api.github.com/repos/' + VERSION_REPO + '/contents/VERSION', {
      headers: { 'User-Agent': 'aistream/' + APP_VERSION, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(6000)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const txt = Buffer.from(String(j.content || ''), 'base64').toString('utf8').trim();
    if (/^\d+(\.\d+)*$/.test(txt)) { _verMemo = { t: Date.now(), latest: txt }; return txt; }
  } catch (e) { /* 网络不通就静默，不打扰用户 */ }
  return _verMemo.latest || '';
}
/* TMDB 凭据不内置。站长自己在容器环境变量 / .env 里填 TMDB_TOKEN 即可（可选）：
   不填则 TMDB 榜单类栏目不可用，采集站功能完全不受影响。
   申请：themoviedb.org 免费注册 → Settings → API → API Read Access Token (v4 auth) */
function tmdbToken() { return String(process.env.TMDB_TOKEN || ((config && config.tmdb && config.tmdb.token) || '')); }
/* v1.5.48：TMDB 反代地址可配置。站长可在「后台 → 首页设置 → TMDB 反代」填
   自建反代的完整基址（如 https://tmdb.example.com/3），或设环境变量
   TMDB_API_BASE / TMDB_PROXY。留空则用官方 api.themoviedb.org/3。
   图片域同理支持 TMDB_IMG_BASE / config.tmdbImgBase。 */
const TMDB_API_FALLBACK = 'https://api.themoviedb.org/3';
const IMG_FALLBACK = 'https://image.tmdb.org/t/p';
function tmdbApiBase() {
  const v = String((config && config.tmdbApiBase) || process.env.TMDB_API_BASE || process.env.TMDB_PROXY || '').trim();
  return (v.replace(/\/+$/, '') || TMDB_API_FALLBACK);
}
function tmdbImgBase() {
  const v = String((config && config.tmdbImgBase) || process.env.TMDB_IMG_BASE || '').trim();
  return (v.replace(/\/+$/, '') || IMG_FALLBACK);
}
const PE = process.env.PEPPER || 'aistream_pepper_2026';
const PUBLIC_DIR = path.join(__dirname, 'public');

/* 二级目录/子路径部署支持：反代把站点挂到 /aistream/ 这类前缀下时设置 AISTREAM_BASE_PATH=aistream。
   变量名特意避开本机自带 BASE_PATH（Git Bash 的 Windows 路径），并加 ^[\w\-]+$ 校验，非法值当未配置。
   配置后：请求先剥前缀再路由/静态分发；HTML 在 <head> 注入 <base href> 让相对地址解析到该前缀下（详见 serveStatic）。 */
let _bp = (process.env.AISTREAM_BASE_PATH || process.env.BASE_PATH || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
const BASE_PATH = /^[\w\-]+$/.test(_bp) ? _bp : '';
/* 飞牛 fnOS 统一网关：把应用挂到系统 HTTPS 域名下（如 /app/aistream），桌面 iframe 不再内嵌
   http://:8890（混合内容会被浏览器拦截→白屏），改走同源网关；GATEWAY_SOCKET 设置后额外监听
   Unix socket 供网关转发（与 TCP :8890 并存，移动端/电视端直连 IP:8890 不受影响）。 */
const GATEWAY_PREFIX = (process.env.GATEWAY_PREFIX || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
const GATEWAY_SOCKET = (process.env.GATEWAY_SOCKET || '').trim();

fs.mkdirSync(DATA_DIR, { recursive: true });
/* 图片代理磁盘缓存：海报/剧照等第三方图床 CDN 直链首次拉取后落盘，重复请求直接读盘返回，
   避免每次都打上游（海报在详情/feed/历史多处重复出现，缓存后秒回且省上行） */
const DIMGCACHE = path.join(DATA_DIR, 'dimg-cache');
try { fs.mkdirSync(DIMGCACHE, { recursive: true }); } catch (e) {}
const _dimgMem = new Map();   // md5 -> { t, cty }

/* ---------- 持久化 ---------- */
function jp(n) { return path.join(DATA_DIR, n); }
function load(n, d) { try { return JSON.parse(fs.readFileSync(jp(n), 'utf8')); } catch (e) { return d; } }
function save(n, o) {
  try {
    /* v73c：先写临时文件再 rename（同目录原子替换）。直接 writeFileSync 的后果实测见过：
       进程在写入中途崩溃 → config.json 截断 → 下次启动 load 失败回落默认配置
       → 站长在后台配的解析线/采集站/全部设置被默认值静默覆盖（18897 实丢 5 条解析线） */
    const tmp = jp(n + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
    fs.renameSync(tmp, jp(n));
  } catch (e) {}
}

let config = load('config.json', null);
if (!config) {
  config = {
    siteName: 'AIStream 影视',
    home: {
      tip: '本站为影视聚合程序演示，内容由站长自行接入的采集站提供。',
      /* 分发版：新装实例首页栏目留空。后台加了采集站后，buildHome 会自动把每个采集站
         当成一条栏目（见 buildHome 里 colsCfg 的兜底），不用先去配栏目就能看到内容 */
      columns: []
    },
    toggles: {
      antiScam: true,
      antiScamText: '⚠️ 防上当提示：本站全部免费，绝不要求充值 / 付费 / 加微信。凡以此为由索要钱财均为诈骗。',
      /* TV 端 IPTV 直播「自动下一集/连播」总开关（默认开；TV 端仍保留本地手动开关覆盖） */
      autoNext: true
    },
    announcement: { enabled: false, title: '', content: '' },
    lastBroadcast: null,
    parseList: [],
    collectList: [],
  };
  save('config.json', config);
}
/* 旧配置(首页栏目为字符串数组)向前兼容 → 统一成对象模型（在 COLS 定义后调用） */
function normalizeConfig() {
  if (config.home && Array.isArray(config.home.columns)) {
    config.home.columns = config.home.columns.map(c => {
      if (typeof c === 'string') return { type: 'tmdb', key: c, label: (COLS[c] && COLS[c].label) || c };
      if (c && typeof c === 'object') return { type: c.type || 'tmdb', key: c.key, stationId: c.stationId, label: c.label || '' };
      return null;
    }).filter(Boolean);
  } else if (config.home) { config.home.columns = []; }
}
function saveConfig() { save('config.json', config); }

/* ================= v63：授权系统（GitHub 分发版用） =================
   设计目标：仓库里放的是「脱敏空壳 + 授权体系」，别人 clone 下来必须拿到授权码才能用。
   采用 RSA-2048 非对称签发——公钥随代码分发，私钥只保存在站长自己的 config.json 里
   （绝不进仓库）。所以拿到源码的人只能「验证」授权码，无法自己「签发」授权码。
   一个实例一个码：授权码里绑定了本机机器码，换机器/重装数据目录后需重新签发。 */
const LIC_PUB = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAynPbny3Ws7oINr6u+p0R
HF13r1O+4xhREhMYSMMwq84UItghBKaRAxVmTlvKPaw+Wnwz1WgAaey/CggJPdoU
yB66+LSKl86TKnkdaIgP7uONO1cObsEvb4Bh3QbgCfWcdXHiHLprBlQpV1BNWfpD
HOcPJVkx9Q2JSloPNIWcSGVMu3ToHc1YbcUCxP2DW7zzBcD3GoHdKSuhyJxq0aDc
38rIr+Io/ThmvwoyNVXsxm0DLd25dEuk9QSwBScwl8B51xthbd8qMUbpx9SCBzgc
EWTdb5epkKDAnWNTDItUg5MAkrZiTYDWltKWV5WYIq//H5Erti8S+E6/GsACVBYd
HwIDAQAB
-----END PUBLIC KEY-----`;
const LIC_PREFIX = 'AIST';
/* GitHub 分发前把这里改成你自己的联系方式 —— 它随代码走，别人装好的空壳激活页会显示它。
   自己在后台「授权管理 → ⑤ 前台联系方式」填的内容会覆盖这里。 */
const LIC_CONTACT = '进官方 TG 群 https://t.me/AIStream1 领取授权码（发机器码即可，永久码免费）。';
function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64uDec(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
/* 机器码：由本机 MAC + 主机名 + 平台生成（确定性，同一台机器/同一个数据卷永远一致），
   首次运行写入 config.license.mid 后不再变化 */
function machineId() {
  const L = (config.license = config.license || {});
  if (L.mid && /^[0-9A-F]{16}$/.test(L.mid)) return L.mid;
  let mac = '';
  try {
    const ifs = os.networkInterfaces();
    for (const k of Object.keys(ifs)) {
      for (const it of (ifs[k] || [])) {
        if (it && !it.internal && it.mac && it.mac !== '00:00:00:00:00:00') { mac = it.mac; break; }
      }
      if (mac) break;
    }
  } catch (e) {}
  const raw = [mac || 'nomac', os.hostname(), os.platform(), os.arch(), os.cpus()[0] ? os.cpus()[0].model : ''].join('|');
  L.mid = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16).toUpperCase();
  saveConfig();
  return L.mid;
}
function fmtMid(m) { return String(m || '').replace(/(.{4})(?=.)/g, '$1-'); }
/* 解析授权码：只验格式/签名/停用/过期，【不比对机器码】。
   两个用途：① licVerify 在其上加本机 mid 比对；② 签发方收到激活回执时验码（回执来自别的机器）。
   返回 {ok, exp, mid, c, u, reason}：c=码里携带的联系方式，u=码里携带的激活回执上报地址 */
function licParseCode(code) {
  const s = String(code || '').trim().replace(/\s+/g, '');
  /* 分隔符用「.」：base64url 里可能有 - 和 _，用 - 分隔会被载荷/签名内部的 - 骗掉（贪婪匹配吃到签名里） */
  const m = s.match(/^AIST-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!m) return { ok: false, reason: '授权码格式不对' };
  let pl;
  try { pl = JSON.parse(b64uDec(m[1]).toString('utf8')); } catch (e) { return { ok: false, reason: '授权码无法解析' }; }
  if (!pl || pl.v !== 1 || !pl.m) return { ok: false, reason: '授权码内容不完整' };
  const pub = ((config.license || {}).publicKey) || LIC_PUB;
  let ok = false;
  try {
    const v = crypto.createVerify('RSA-SHA256');
    v.update(m[1]); v.end();
    ok = v.verify(pub, b64uDec(m[2]));
  } catch (e) { ok = false; }
  if (!ok) return { ok: false, reason: '授权码签名校验失败（不是本签发的）' };
  /* v63d：签发方可以停用某个码（对方只能在本机激活时感知；已激活的实例无法远程关停，属预期） */
  const rec = licFind(s);
  if (rec && rec.locked) return { ok: false, reason: '该授权码已被签发方停用，请联系签发方' };
  if (rec && rec.replacedBy) return { ok: false, reason: '该授权码已被换发新码，请使用新授权码' };
  const exp = Number(pl.e) || 0;
  if (exp && Date.now() > exp) return { ok: false, reason: '授权码已过期', exp };
  return { ok: true, exp, mid: String(pl.m), c: String(pl.c || ''), u: String(pl.u || '') };
}
/* 验证授权码：返回 {ok, exp, mid, c, u, reason}。exp=0 表示永久 */
function licVerify(code) {
  const v = licParseCode(code);
  if (!v.ok) return v;
  /* 一机一码：码里绑定的机器码必须等于本机 */
  if (v.mid !== machineId()) return { ok: false, reason: '授权码与本机机器码不符（一机一码）' };
  return v;
}
/* 签发授权码（需要私钥，只有站长这份 config 里有）。
   v73f：payload 可携带 c=签发方联系方式、u=签发方站点地址（激活回执上报用），
   都随签名走、改不了 —— 激活方拿到码就知道找谁联系、向哪上报「我激活了」 */
function licSign(mid, days, privPem, extra) {
  const pl = { v: 1, m: String(mid || '').toUpperCase().replace(/-/g, ''), e: days ? Date.now() + Math.max(1, Number(days)) * 86400000 : 0, n: crypto.randomBytes(6).toString('hex') };
  const x = extra || {};
  if (x.c) pl.c = String(x.c).slice(0, 300);
  if (x.u) pl.u = String(x.u).slice(0, 200);
  const body = b64u(Buffer.from(JSON.stringify(pl), 'utf8'));
  const s = crypto.createSign('RSA-SHA256');
  s.update(body); s.end();
  return { code: LIC_PREFIX + '-' + body + '.' + b64u(s.sign(privPem)), exp: pl.e };
}
/* v73f：激活回执 —— 激活方激活成功后向签发方站点上报（fire-and-forget，失败静默）。
   签发方据此在台账里记「该码已被激活 / 对方机器码」，不用再靠对方口头汇报 */
function licReport(siteUrl, code) {
  try {
    const u = new URL('/api/license/report', String(siteUrl));
    const mod = u.protocol === 'https:' ? https : http;
    const body = JSON.stringify({ code: String(code), mid: machineId(), at: Date.now() });
    const rq = mod.request(u, {
      method: 'POST', timeout: 8000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, () => {});
    rq.on('timeout', () => rq.destroy());
    rq.on('error', () => {});
    rq.end(body);
    log('info', 'license', '激活回执已上报: ' + u.origin);
  } catch (e) { /* 上报地址无效等情况静默 */ }
}
/* v63d：授权码台账（只有签发方这台机器有）—— 记录签出去的每一个码，可锁定 / 改时长 / 删除 */
function licLedger() {
  const L = (config.license = config.license || {});
  if (!Array.isArray(L.issued)) L.issued = [];
  return L.issued;
}
function licFind(code) { const s = String(code || '').trim(); return licLedger().find(r => r && r.code === s) || null; }
/* v11-01：合并 CF KV 共享台账（Supabase / aistream-lic 发的码也进 8890 后台）。
   凭据从环境变量读取（不硬编码）：CF_KV_TOKEN 必填，CF_ACCOUNT_ID / CF_KV_NS 有默认值。
   只在 token 存在时启用；拉取失败静默降级，不影响本地台账。 */
async function cfKvLedger() {
  const tok = process.env.CF_KV_TOKEN;
  if (!tok) return [];
  const acct = process.env.CF_ACCOUNT_ID || '57b41b7ddf3e05e5d93c1fd7fd818823';
  const ns = process.env.CF_KV_NS || '9a6b221d56d84f62aa03b3032ebd3d27';
  const to = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(15000) : undefined;
  const auth = { Authorization: 'Bearer ' + tok };
  try {
    const out = [];
    let cursor;
    do {
      const q = 'prefix=ledger%3A&limit=1000' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/storage/kv/namespaces/${ns}/keys?${q}`, { headers: auth, signal: to });
      if (!r.ok) { log('warn', 'license', 'CF KV list 失败 HTTP ' + r.status); break; }
      const j = await r.json().catch(() => ({ result: [] }));
      const keys = ((j && j.result) || []).map(k => k.name);
      for (const k of keys) {
        try {
          const vr = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/storage/kv/namespaces/${ns}/values/${encodeURIComponent(k)}`, { headers: auth, signal: to });
          if (!vr.ok) continue;
          const rec = await vr.json().catch(() => null);
          if (!rec || !rec.mid) continue;
          const mid = String(rec.mid || '').toUpperCase();
          out.push({
            id: 'cf-' + (rec.id || k),
            mid, midFmt: fmtMid(mid),
            exp: Number(rec.exp || 0), expText: !rec.exp ? '永久' : licStamp(rec.exp).slice(0, 10),
            createdAt: Number(rec.createdAt || 0), createdText: licStamp(Number(rec.createdAt || 0)),
            activatedAt: Number(rec.activatedAt || 0), activatedText: licStamp(Number(rec.activatedAt || 0)),
            lastMid: '', lastMidFmt: '',
            note: String(rec.note || ''), replacedBy: String(rec.replacedBy || ''),
            state: licRecState(rec),
            isCurrent: false,
            code: (!rec.activatedAt && !rec.locked && !rec.replacedBy) ? String(rec.code || '') : '',
            source: String(rec.from || 'cf'),
            readonly: true,
          });
        } catch (e) { /* 单条失败跳过，不影响其余 */ }
      }
      cursor = j && j.result_info && j.result_info.cursor;
    } while (cursor);
    return out;
  } catch (e) { log('warn', 'license', 'CF KV 台账拉取异常: ' + (e && e.message)); return []; }
}
/* v11-01：8890 手动签发的码 / 激活回执，经 CF worker（aistream-lic）代写 CF KV 共享台账。
   8890 不持有 CF API token；只调 worker 的 /admin/api/ledgerPush（用 ADMIN_KEY 鉴权），
   token 只在 worker 端。CF_LEDGER_URL / CF_LEDGER_KEY 缺省则静默跳过，不影响本地业务。 */
async function cfLedgerProxy(action, payload) {
  const url = process.env.CF_LEDGER_URL;
  const key = process.env.CF_LEDGER_KEY;
  if (!url || !key) return null;
  const to = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(12000) : void 0;
  try {
    const r = await fetch(`${String(url).replace(/\/+$/, '')}/admin/api/ledgerPush`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': String(key) },
      body: JSON.stringify(Object.assign({ action }, payload)),
      signal: to
    });
    return await r.json().catch(() => null);
  } catch (e) { log('warn', 'license', 'CF ledger 代理调用异常: ' + (e && e.message)); return null; }
}
/* v1.5.45：激活页「怎么拿到授权码」文案的云端兜底。
   文案存在 CF 授权后台的 KV（cfg.siteContact），由站长在 CF 后台随时改；
   新装实例 / NAS 重装后本地 config 为空时，激活页也能从云端拉到最新联系方式。
   公开只读接口，无需密钥；10 分钟内存缓存，超时/失败静默回落到内置 LIC_CONTACT，不影响激活。
   ⚠️ workers.dev 国内直连不通：先试直连，失败再走 HTTP 代理（CONNECT 隧道，零第三方依赖）。
      代理取 OUT_PROXY / HTTPS_PROXY / https_proxy，缺省自动试 127.0.0.1:20171（host 网络下即 NAS 本机代理）。 */
const SITE_CONTACT_URL_DEFAULT = 'https://aistream-lic.435675554-57b.workers.dev/api/site/contact';
let _siteContactCache = { t: 0, v: '' };

/* 经 HTTP 代理的 HTTPS GET（CONNECT 隧道 + TLS），返回响应体字符串；失败抛错。 */
function httpsViaProxy(proxy, targetUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const http = require('http'), tls = require('tls');
    const u = new URL(targetUrl);
    const pu = new URL(/^https?:\/\//i.test(proxy) ? proxy : 'http://' + proxy);
    const done = (err, body) => { if (settled) return; settled = true; err ? reject(err) : resolve(body); };
    let settled = false;
    const timer = setTimeout(() => done(new Error('proxy timeout')), timeoutMs || 8000);
    const req = http.request({
      host: pu.hostname, port: pu.port || 80, method: 'CONNECT',
      path: u.hostname + ':' + (u.port || 443),
      headers: { Host: u.hostname + ':' + (u.port || 443), 'User-Agent': 'aistream' }
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); clearTimeout(timer); return done(new Error('CONNECT ' + res.statusCode)); }
      const t = tls.connect({ socket, servername: u.hostname }, () => {
        t.write('GET ' + u.pathname + u.search + ' HTTP/1.1\r\nHost: ' + u.hostname + '\r\nAccept: application/json\r\nUser-Agent: aistream\r\nConnection: close\r\n\r\n');
      });
      let buf = '';
      t.on('data', c => { buf += c.toString('utf8'); });
      t.on('end', () => { clearTimeout(timer); const i = buf.indexOf('\r\n\r\n'); done(null, i >= 0 ? buf.slice(i + 4) : ''); });
      t.on('error', e => { clearTimeout(timer); done(e); });
    });
    req.on('error', e => { clearTimeout(timer); done(e); });
    req.setTimeout(timeoutMs || 8000, () => { req.destroy(); clearTimeout(timer); done(new Error('proxy connect timeout')); });
    req.end();
  });
}
function proxyCandidates() {
  const out = [];
  for (const k of ['OUT_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const v = String(process.env[k] || '').trim();
    if (v) out.push(v);
  }
  out.push('127.0.0.1:20171');   // host 网络下 NAS 本机代理（实测 workers.dev 走它 1.9s 可达）
  return out.filter((v, i, a) => a.indexOf(v) === i);
}
async function cfSiteContact() {
  if (Date.now() - _siteContactCache.t < 10 * 60 * 1000) return _siteContactCache.v;
  const base = String(process.env.CF_LEDGER_URL || SITE_CONTACT_URL_DEFAULT).replace(/\/+$/, '')
    .replace(/\/admin\/api\/ledgerPush$/i, '').replace(/\/admin\/api$/i, '');
  const url = base.replace(/\/+$/, '') + '/api/site/contact';
  const parse = raw => {
    try { return String((JSON.parse(raw) || {}).contact || '').trim().slice(0, 300); } catch (e) { return ''; }
  };
  let v = '';
  try {
    const r = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (r.ok) v = parse(await r.text());
  } catch (e) { /* 直连不通 → 走代理 */ }
  if (!v) {
    for (const px of proxyCandidates()) {
      try { v = parse(await httpsViaProxy(px, url, 8000)); } catch (e) {}
      if (v) break;
    }
  }
  _siteContactCache = { t: Date.now(), v };
  return v;
}
/* v11-01：手动发卡后把记录写入 CF KV（经 worker 代写） */
async function cfKvLedgerPut(rec) {
  if (!rec || !rec.id || !rec.mid) return;
  cfLedgerProxy('put', { rec }).catch(() => {});
}
/* v11-01：激活回执后把「已激活」同步回 CF KV（经 worker 代写，按 code 定位，避免与机器人发的记录 key 不一致） */
async function cfKvLedgerActivateByCode(code, at, mid) {
  code = String(code || '').trim();
  if (!code) return;
  cfLedgerProxy('activate', { code, at, mid }).catch(() => {});
}
/* 老版本 / 自签自用的码是直接写进 config.license.code 的，台账里没有 —— 补一条，
   否则「当前正在用的码」在台账里查不到、也没法停用和改时长。
   注意别在 licLedger() 里调用本函数：licVerify→licFind→licLedger 会递归。 */
let _licSelfDone = false;
function licEnsureSelf() {
  if (_licSelfDone) return;
  _licSelfDone = true;
  const L = (config.license = config.license || {});
  if (!L.code) return;
  if (!Array.isArray(L.issued)) L.issued = [];
  if (L.issued.some(r => r && r.code === L.code)) return;
  const v = licVerify(L.code);
  L.issued.unshift({
    id: (crypto.randomUUID() || '').slice(0, 8), mid: v.mid || machineId(), code: L.code,
    exp: v.exp || 0, createdAt: L.at || Date.now(), note: '本机当前使用',
    locked: false, activatedAt: L.at || 0, replacedBy: ''
  });
  saveConfig();
}
function licRecord(rec) {
  const L = (config.license = config.license || {});
  const arr = licLedger();
  arr.unshift(rec);
  L.issued = arr.slice(0, 500);   /* 上限 500 条，防止无限膨胀 */
  saveConfig();
}
function licStamp(t) { return t ? new Date(t + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : ''; }
function licRecState(r) {
  if (r.locked) return { k: 'locked', txt: '已停用' };
  if (r.replacedBy) return { k: 'replaced', txt: '已换发' };
  if (r.activatedAt) return { k: 'used', txt: '已激活' };
  if (r.exp && Date.now() > r.exp) return { k: 'expired', txt: '已过期' };
  return { k: 'new', txt: '未使用' };
}
let _licMemo = { t: 0, ok: null };
/* 授权门禁没有开关、没有旁路：未激活就是 402，唯一的通行证是一张有效授权码。
   （曾经有过一个 LICENSE_OFF=1 的排障开关，后来意识到它等于给所有使用者留了个公开后门，
   加一个环境变量就架空整个授权体系——已彻底移除。本地测试请走正规流程：造密钥对 → 签码 → 激活。） */
function licActive() {
  const now = Date.now();
  if (_licMemo.ok !== null && now - _licMemo.t < 10000) return _licMemo.ok;
  const L = config.license || {};
  const ok = L.code ? licVerify(L.code).ok : false;
  _licMemo = { t: now, ok };
  return ok;
}
function licInfo() {
  const L = config.license || {};
  const v = L.code ? licVerify(L.code) : { ok: false, exp: 0, reason: '未激活' };
  return {
    active: !!v.ok,
    machineId: machineId(),
    machineIdFmt: fmtMid(machineId()),
    exp: v.exp || 0,
    expText: !v.exp ? '永久有效' : new Date(v.exp + 8 * 3600e3).toISOString().slice(0, 10),
    reason: v.ok ? '' : (v.reason || '未激活'),
    at: L.at || 0,
    hasPrivKey: !!(L.privateKey),
    /* 前台激活页展示的「怎么拿到授权码」：后台填的优先，否则用随代码分发的 LIC_CONTACT */
    contact: String(L.contact || LIC_CONTACT || ''),
    /* v73f：签发方站点地址 —— 嵌进签出的码里，对方激活成功后向这里上报回执（台账才看得到激活时间） */
    siteUrl: String(L.siteUrl || '')
  };
}

let users = load('users.json', []);
function saveUsers() { save('users.json', users); }

/* ---------- 观看历史 / 收藏 / 新片预约（per user，落盘） ---------- */
let hist = load('history.json', {});
let favs = load('fav.json', {});
let reserves = load('reserve.json', {});
function saveHist() { save('history.json', hist); }
function saveFavs() { save('fav.json', favs); }
function saveReserves() { save('reserve.json', reserves); }
/* v73g：导入备份后免重启重载内存数据。把磁盘上的核心 JSON 重新读进模块级全局变量，
   导入「配置 / 用户 / 历史 / 收藏 / 预约 / 日志」后前端刷新页面即可生效，无需重建容器。 */
function reloadData() {
  config = load('config.json', config);
  users = load('users.json', []);
  hist = load('history.json', {});
  favs = load('fav.json', {});
  reserves = load('reserve.json', {});
  try { LOGS = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'logs.json'), 'utf8')); } catch (e) { LOGS = []; }
  try { normalizeConfig(); } catch (e) {}
  _licMemo = { t: 0, ok: null };
  /* 广播开关若因导入被改，重启定时器使新配置立即生效 */
  if (config && config.broadcast && config.broadcast.enabled) { try { startBcTimer(); } catch (e) {} }
}

const sessions = {}; // token -> {userId, createdAt}
const sseClients = new Set();
const SESSION_TTL = 7 * 24 * 3600 * 1000;   // 会话 7 天过期
const loginFails = new Map();               // ip -> {n, until}，防暴力破解
setInterval(() => {
  const now = Date.now();
  for (const t in sessions) if (now - (sessions[t].createdAt || 0) > SESSION_TTL) delete sessions[t];
  for (const k of loginFails.keys()) { const v = loginFails.get(k); if (v.until && v.until < now - 60000) loginFails.delete(k); }
}, 3600 * 1000);

/* ---------- 系统日志（内存环形 + 磁盘持久） ---------- */
const LOG_MAX = 1200;
let LOGS = [];
try { LOGS = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'logs.json'), 'utf8')); } catch (e) {}
let logSaveTimer = null;
function log(level, tag, msg, extra) {
  try {
    const e = { t: Date.now(), l: level, g: tag, m: String(msg).slice(0, 400) };
    if (extra != null && extra !== '') e.x = String(extra).slice(0, 300);
    LOGS.push(e);
    if (LOGS.length > LOG_MAX) LOGS = LOGS.slice(-LOG_MAX);
    if (!logSaveTimer) logSaveTimer = setTimeout(() => {
      logSaveTimer = null;
      try { fs.writeFileSync(path.join(DATA_DIR, 'logs.json'), JSON.stringify(LOGS)); } catch (e) {}
    }, 2000);
  } catch (e) {}
}

/* ---------- 工具 ---------- */
function sha(p) { return crypto.createHash('sha256').update(p + PE).digest('hex'); }

/* ---------- v1.5.12 密码哈希升级 ----------
   旧方案 sha256(密码 + PE) 有两个硬伤：① PE 的默认值写死在源码里（仓库公开 → 等于没加盐）；
   ② 单轮 sha256，GPU 可每秒试数十亿次。一旦 users.json 外泄，弱密码基本等于明文。
   新方案：scrypt（N=16384 r=8 p=1，约 16MB 内存、抗 ASIC/GPU）+ 每用户 16 字节随机盐。
   旧库平滑迁移：登录时若发现是旧格式（64 位 hex），用旧算法校验，通过即刻改写为新格式存回，用户无感知。 */
const PW_PREFIX = 'scrypt';
const PW_N = 16384, PW_R = 8, PW_P = 1, PW_KEYLEN = 32, PW_MAXMEM = 64 * 1024 * 1024;
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(String(pw), salt, PW_KEYLEN, { N: PW_N, r: PW_R, p: PW_P, maxmem: PW_MAXMEM });
  return [PW_PREFIX, PW_N, PW_R, PW_P, salt.toString('base64'), dk.toString('base64')].join('$');
}
/* 默认管理员在首次启动（无 users.json）时创建。必须放在 hashPw / PW_* 常量定义之后，
   否则模块加载阶段调用 hashPw 会因 const 暂时性死区(TDZ)抛 ReferenceError，全新部署直接起不来。
   （v1.5.12 引入 scrypt 时把这俩顺序写反了，只在已有 users.json 的旧实例上没暴露。） */
if (users.length === 0) {
  users.push({
    id: crypto.randomUUID(),
    username: 'admin',
    passwordHash: hashPw('admin123'),   /* v1.5.12：默认管理员也用 scrypt + 随机盐 */
    role: 'admin',
    createdAt: Date.now()
  });
  saveUsers();
  console.log('[init] 默认管理员已创建 -> admin / admin123  请尽快修改密码');
}
function verifyPwNew(pw, stored) {
  try {
    const a = String(stored || '').split('$');
    if (a.length !== 6 || a[0] !== PW_PREFIX) return false;
    const N = parseInt(a[1], 10), r = parseInt(a[2], 10), p = parseInt(a[3], 10);
    if (!(N > 1 && r > 0 && p > 0)) return false;
    const salt = Buffer.from(a[4], 'base64'), dk = Buffer.from(a[5], 'base64');
    if (!salt.length || !dk.length) return false;
    const calc = crypto.scryptSync(String(pw), salt, dk.length, { N: N, r: r, p: p, maxmem: PW_MAXMEM });
    return calc.length === dk.length && crypto.timingSafeEqual(calc, dk);
  } catch (e) { return false; }
}
/* 旧格式 = 64 位 hex（sha256）。新格式统一带 scrypt$ 前缀，一眼可分 */
function isLegacyPwHash(h) { return /^[0-9a-f]{64}$/i.test(String(h || '').trim()); }
/* 统一校验入口：返回 {ok, legacy} —— legacy=true 表示用的是旧哈希，调用方应改写为新格式 */
function verifyPw(pw, stored) {
  const s = String(stored || '');
  if (s.indexOf(PW_PREFIX + '$') === 0) return { ok: verifyPwNew(pw, s), legacy: false };
  return { ok: isLegacyPwHash(s) && s === sha(pw), legacy: true };
}
function uid() { return crypto.randomUUID(); }
function getUser(id) { return users.find(u => u.id === id); }
function sendJSON(res, code, obj) {
  /* 接口响应一律不缓存：否则浏览器拿旧 /api/admin/config，重登后台看到的还是上次的配置（表现为「保存后又复原」） */
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
  try {
    const rq = res.req;
    if (rq) {
      const pp = (rq.url || '').split('?')[0];
      if (pp.startsWith('/api/') && pp !== '/api/dimg' && pp !== '/api/public') {
        const ms = Date.now() - (rq._t0 || Date.now());
        const lv = code >= 500 ? 'error' : code >= 400 ? 'warn' : 'info';
        if (lv !== 'info' || !pp.startsWith('/api/history')) {
          log(lv, 'api', rq.method + ' ' + rq.url + ' -> ' + code + ' (' + ms + 'ms)', (obj && obj.error) || '');
        }
      } else if (code >= 400) {
        log('warn', 'http', rq.method + ' ' + (rq.url || '') + ' -> ' + code);
      }
    }
  } catch (e) {}
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', c => d += c);
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
/* 读取原始二进制请求体（用于配置导入的压缩包上传）。带上限防止内存打爆。 */
function readRaw(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0; const cap = maxBytes || 200 * 1024 * 1024;
    req.on('data', c => { n += c.length; if (n > cap) { reject(new Error('上传过大')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function authUser(req, u) {
  const h = req.headers['authorization'] || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) { const s = sessions[m[1]]; if (s && Date.now() - (s.createdAt || 0) < SESSION_TTL) return getUser(s.userId) || null; }
  /* EventSource 不支持自定义头 → SSE 用 ?token= 兜底 */
  if (u) { const t = u.searchParams.get('token'); if (t) { const s = sessions[t]; if (s) return getUser(s.userId) || null; } }
  /* v1.5.52：电视端设备码 —— 5 位短码直接当 token 用，遥控器不用输长串 */
  if (u) { const t = u.searchParams.get('token'); if (t) { const d = tvDeviceUser(t); if (d) return d; } }
  return null;
}
function isAdmin(u) { return u && u.role === 'admin'; }
/* 取当前请求的会话 token（img/video 标签带不了 Authorization 头，需要拼进 URL） */
function reqToken(req, u) {
  const m = (req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
  if (m) return m[1];
  return (u && u.searchParams && u.searchParams.get('token')) || '';
}
/* 读取请求 Cookie（用于页面级登录门禁：未登录时不下发完整 app.js） */
function getCookie(req, name) {
  const c = req.headers.cookie || '';
  const m = c.match(new RegExp('(?:^|; )' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}
/* 登录/注册成功下发 HttpOnly 会话 Cookie；页面门禁据此切换极简登录页，JS 不直接读它（防 XSS 泄露） */
const SID_NAME = 'aistream_sid';
function sidCookie(token, expire) {
  return SID_NAME + '=' + token + '; Path=/; Max-Age=' + (expire ? 0 : 7 * 24 * 3600) + '; HttpOnly; SameSite=Lax';
}
function sseSend(res, obj) { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) {} }
const detailCache = new Map();   // 上游详情兜底缓存：id -> {t, d, e}
function broadcast(obj) { for (const c of sseClients) sseSend(c, obj); }
/* 定向推送（预约影片上线通知） */
function sseToUser(uid, obj) { for (const c of sseClients) { if (c && c._uid === uid) sseSend(c, obj); } }
/* 广播连推定时器（v41.2）：管理员启用广播后按 count×interval(秒/分/时) 周期性 SSE 推送，
   即便用户刷新也由服务端持续推，达到"连续推送"效果；count 用尽或关闭即停。 */
let BC_TIMER = null;
function stopBcTimer() { if (BC_TIMER) { clearInterval(BC_TIMER); BC_TIMER = null; } }
function startBcTimer() {
  stopBcTimer();
  const b = config.broadcast;
  if (!b || !b.enabled || !b.count || b.count < 1) return;
  const unitMs = { s: 1000, m: 60000, h: 3600000 }[b.intervalUnit] || 3600000;
  const iv = Math.max(1000, (Number(b.interval) || 1) * unitMs);
  let n = 0;
  const tick = () => {
    if (!config.broadcast || !config.broadcast.enabled) { stopBcTimer(); return; }
    const b2 = config.broadcast;
    const msg = { title: b2.title || '系统通知', content: b2.content || '', level: 'info', time: Date.now() };
    config.lastBroadcast = msg; saveConfig();
    broadcast({ type: 'broadcast', data: msg });
    if (++n >= b2.count) stopBcTimer();
  };
  tick();                                   // 立即首推
  BC_TIMER = setInterval(tick, iv);
}

/* ---------- 上游资源库核心（自建签名 API，地址/密钥由站长自行填写） ---------- */
/* ---------- IPTV 直播配置（后台开关/地址；EPG 仅存储前台不显示） ---------- */
if (!config.iptv) {
  config.iptv = {
    enabled: false,
    m3uUrl: '',
    epgUrl: '',
    epgEnabled: true
  };
  saveConfig();
}
/* v44：多直播源。老配置只有单个 m3uUrl → 迁移为 sources[0] */
if (!Array.isArray(config.iptv.sources)) {
  config.iptv.sources = (config.iptv.m3uUrl ? [{ id: 's1', name: '默认源', url: config.iptv.m3uUrl, enabled: true }] : []);
  saveConfig();
}
/* v1.5.23：直连模式（「中转改直连」开关）。tri-state：
   'auto'（默认）= 每个线路播放时服务端探测，可达且有 CORS 的就 302 直连，否则走服务端中转；
   'force'（中转改直连）= 尽量 302 直连（仅本机/内网/混合内容仍走中转），最大化省 NAS 上行带宽；
   'off'（强制中转）= 全部走服务端代拉，不 302（兼容老行为，个别源直连会失败时回退用）。
   旧配置里 iptvDirect === false 等价于 'off'，undefined / true 等价于 'auto'。 */
{
  let _id = config.iptv.iptvDirect;
  let _set = false;
  if (_id === false) { _id = 'off'; _set = true; }
  else if (_id === true || _id === undefined) { _id = 'auto'; _set = true; }
  if (!['auto', 'force', 'off'].includes(_id)) { _id = 'auto'; _set = true; }
  if (_set) { config.iptv.iptvDirect = _id; saveConfig(); }
}
/* v46：清理 v45 废弃的 sourcePerm（源级权限与会员等级重复，已由分组权限 groupPerm 取代） */
if (config.iptv.sourcePerm) { delete config.iptv.sourcePerm; saveConfig(); }
/* v45b：分组权限 groupPerm = { users:{用户:{分组:bool}}, levels:{等级:{分组:bool}} }，显式 true/false。
   等级未设置 = 默认允许；用户未设置 = 继承所属会员等级；以后新增的分组默认可看 */
if (!config.iptv.groupPerm || typeof config.iptv.groupPerm !== 'object' || Array.isArray(config.iptv.groupPerm)) { config.iptv.groupPerm = { users: {}, levels: {} }; saveConfig(); }
if (!config.iptv.groupPerm.users) config.iptv.groupPerm.users = {};
if (!config.iptv.groupPerm.levels) config.iptv.groupPerm.levels = {};
/* 某用户是否可看某个频道分组：管理员恒开；用户显式设置 > 继承会员等级 > 默认允许 */
function iptvGroupAllowed(user, group) {
  if (!user || user.role === 'admin') return true;
  const gp = (config.iptv || {}).groupPerm || {};
  const g = String(group || '');
  const urow = (gp.users || {})[user.username];
  if (urow && urow[g] !== undefined) return urow[g] === true;
  const lv = vipLevelObj(user);
  const lrow = lv ? (gp.levels || {})[String(lv.level)] : null;
  if (lrow && lrow[g] !== undefined) return lrow[g] === true;
  return true;
}
/* v46：清理孤儿权限——viewPerm/groupPerm 里已不存在用户的残留（删除用户时也会同步清理） */
(function pruneOrphans() {
  const names = new Set(users.map(x => x.username));
  let touched = false;
  const vp = (config.viewPerm = config.viewPerm || { users: {} }).users || {};
  for (const k of Object.keys(vp)) if (!names.has(k)) { delete vp[k]; touched = true; }
  const gp = (config.iptv || {}).groupPerm || {};
  for (const k of Object.keys(gp.users || {})) if (!names.has(k)) { delete gp.users[k]; touched = true; }
  if (touched) saveConfig();
})();
/* IPTV 访问控制（v30）：统一走栏目权限 viewPerm（后台用户级 IPTV 开关列已移除，避免两套开关打架） */
function iptvAllowed(user) {
  const conf = config.iptv || {};
  if (!conf.enabled) return false;
  if (!user) return false;
  if (user.role === 'admin') return true;
  /* 会员等级特权：该等级勾了 IPTV 即放行（无需再逐用户勾栏目权限） */
  if ((config.vip || {}).enabled !== false && vipLevelObj(user).iptv) return true;
  return viewAllowed(user, 'iptv');
}

/* ---------- 体育直播配置（后台开关/地址/标题；iframe 嵌入第三方直播页，URL 可改、标题可改名） ---------- */
if (!config.sportsLive) {
  config.sportsLive = {
    enabled: false,                         // 总开关：false 时前台侧边栏不显示入口
    url: 'https://www.sujijwp.com/live',    // 默认体育直播地址（斗球直播：进直播间自动播放、可切换频道），站长可改
    title: '体育直播'                        // 侧边栏/前台标题，可改名（如「游戏竞技直播」）以适应不同客户
  };
  saveConfig();
}

/* ---------- 注册开关 + 新用户默认权限 + 栏目级权限（v29） ---------- */
/* 新用户默认权限模板：跳过片头/片尾属会员特权，普通新用户默认关闭（可由会员等级或积分兑换解锁） */
const REG_DEF_PERM = { rec: true, movie: true, series: true, anime: true, variety: true, short: true, iptv: false, history: true, fav: true, skipIntro: false, skipOutro: false };
/* v1.5.23：新装实例（config.json 不存在 / 无 reg 字段）默认「关闭注册」，避免镜像首次拉起就被公开注册。
   站长在后台「用户管理 → 开放注册」里手动打开即可；已有配置（reg 已存在）不受影响。 */
if (!config.reg) { config.reg = { enabled: false, defaultPerm: REG_DEF_PERM }; saveConfig(); }
else if (!config.reg.defaultPerm) { config.reg.defaultPerm = REG_DEF_PERM; saveConfig(); }
/* 「跳过片头/片尾」是后加的会员特权：老的默认权限模板里没这两个键 → 补成 false（特权默认关闭，靠会员等级/兑换解锁） */
if (config.reg.defaultPerm) {
  let _c = false;
  if (config.reg.defaultPerm.skipIntro === undefined) { config.reg.defaultPerm.skipIntro = false; _c = true; }
  if (config.reg.defaultPerm.skipOutro === undefined) { config.reg.defaultPerm.skipOutro = false; _c = true; }
  if (_c) saveConfig();
}
if (!config.viewPerm) { config.viewPerm = { users: {} }; saveConfig(); }
if (typeof config.stationOff !== 'object' || Array.isArray(config.stationOff)) config.stationOff = {};
if (!config.home || typeof config.home !== 'object') config.home = {};
/* v1.5.28：旧的 config.home.colOff「全局停用」已删除（站长：会员和用户权限已能控制栏目显隐）。
   历史配置里残留的字段不再初始化、不再参与任何判定，后台保存时也一并清掉。 */
const VIEW_KEYS = ['rec', 'movie', 'series', 'anime', 'variety', 'short', 'iptv', 'history', 'fav', 'reserve', 'skipIntro', 'skipOutro'];
const VIEW_LABELS = { rec: '推荐', movie: '电影', series: '剧集', anime: '动漫', variety: '综艺', short: '短剧', iptv: 'IPTV', history: '历史记录', fav: '我的收藏', skipIntro: '跳过片头', skipOutro: '跳过片尾' };
/* v46：注册权限模板 → 单个用户的 viewPerm 行（特权键缺省=关，其余缺省=开）。
   注册、后台添加用户、一键应用模板三处共用同一套语义，避免各写各的 */
function regPermRow() {
  const dperm = (config.reg || {}).defaultPerm || {};
  const row = {};
  VIEW_KEYS.forEach(k => { row[k] = (k === 'skipIntro' || k === 'skipOutro') ? (dperm[k] === true) : (dperm[k] !== false); });
  return row;
}
/* 栏目权限：config.viewPerm.users[username][key]，未配置=全部允许；管理员恒开 */
function viewAllowed(user, key) {
  if (!user) return true;
  if (user.role === 'admin') return true;
  /* 积分兑换获得的限时权限优先放行 */
  if (grantActive(user, key)) return true;
  /* 会员等级访问权限：该等级勾选了此栏目即直接放行（会员特权，无视用户单独设置）
     v47 重要修正：只对「真会员等级」（Lv>=1）生效。Lv0 = 普通用户，不是会员，
     它的 perm 只是缺省模板，绝不能反过来覆盖管理员的单独设置——
     否则只要 Lv0 勾了某项（历史遗留配置里 Lv0 就被勾上了 rec/movie/series/anime/variety/fav），
     所有普通用户都会被强行放行，管理员在「注册默认权限 / 用户单独权限」里怎么取消勾选都没用，
     表现为「取消勾选保存后又全勾上」「新账号权限是满的」。 */
  const lv = ((config.vip || {}).enabled !== false) ? (vipLevelObj(user) || {}) : {};
  const lp = lv.perm;
  if (lp && Number(lv.level) > 0 && lp[key] === true) return true;
  const m = (config.viewPerm && config.viewPerm.users || {})[user.username];
  if (!m) return (lp && lp[key] === false) ? false : true;
  return m[key] !== false;
}

/* v1.5.27e：采集站权限 —— 按「人 > 等级」独立控制，废掉跨用户的全局停用。
   键值语义（用户管理、会员等级两处完全一致）：
     perm['station:'+id] === true  → 使用（放行）
     perm['station:'+id] === false → 停用（拦截：首页 / 搜索 / 播放都不出）
     没有这个键                   → 不干预，按下一层 / 默认允许（兼容老配置）
   存储：用户管理 → viewPerm.users[username]；会员等级 → vip.levels[].perm。
   优先级：限时权限 > 用户单独(使用/停用) > 会员等级显式(使用/停用) > 默认允许。
   ⚠️ v1.5.27d 把等级放在用户之前，导致「等级能访问全部站 → 想单独屏蔽某个人」做不到：
      等级显式 true 会直接 return true，用户名下勾的停用永远吃不到。本版把用户层提到等级之前。
      典型场景：A 等级全开，站长到某个用户名下停用采集站 X → 该用户首页/搜索/播放都不出 X；
      反过来等级停用了 X，也可以单独给某个人勾「使用」放行。
   ⚠️ 更早两处历史 BUG：① 用户管理里的「停用」写进了全局 config.stationOff，改一个人等于改所有人；
      ② 管理员恒放行 + 首页出口对 admin 直接 return，站长自己前台永远看得到，
         一直误判成「会员等级设置了没生效」。都已去掉，管理员同样按这套规则过滤。
   config.stationOff 仅保留字段兼容（后台保存权限时会清空），不再参与判定。 */
function stationEnabled(id) { return !(config.stationOff && config.stationOff[String(id)] === true); }
function stationAllowed(user, id) {
  if (!user) return true;                  /* 未登录：前台首页本身要登录，按默认允许 */
  const key = 'station:' + id;
  const vipOn = (config.vip || {}).enabled !== false;
  if (vipOn && grantActive(user, key)) return true;   /* 限时权限：显式授予，最高优先级 */
  /* ① 用户单独设置优先于会员等级：这个人自己勾了使用/停用就一锤定音，不再往下看等级 */
  const up = (config.viewPerm && config.viewPerm.users || {})[user.username];
  if (up && up[key] === false) return false;   /* 单独停用：等级全开也拦得住 */
  if (up && up[key] === true) return true;     /* 单独使用：等级停用也能放行 */
  /* ② 这个人没配这个站，才回落到会员等级。按「真实等级」精确匹配，
       不用 vipLevelObj() 的 levels[0] 兜底，否则 Lv0 会误吃 Lv1 的设置；
       过期会员按 Lv0；Lv0 自己这一等级配置的采集站权限同样生效。 */
  if (vipOn) {
    let realLv = (user.vip && Number(user.vip.level)) || 0;
    if (user.vip && user.vip.expire && Number(user.vip.expire) < Date.now()) realLv = 0;
    const levels = (config.vip && config.vip.levels) || [];
    const lv = levels.find(x => Number(x.level) === realLv);
    if (lv && lv.perm) {
      const v = lv.perm[key];
      if (v === false) return false;       /* 等级「停用」：该等级会员前台不显示此站 */
      if (v === true) return true;         /* 等级「使用」：会员专属站 */
    }
  }
  return true;
}
/* 首页栏目 id 稳定规则（后台栏目管理用来标识一行，与权限无关） */
function colId(c) {
  if (!c) return '';
  if (c.stationId) return 's' + c.stationId;
  return (c.type || 'x') + ':' + (c.key || '');
}

/* v1.5.28：采集站「栏目目录」权限 —— 与采集站权限同一套语义，键 cat:<stationId>:<catId>。
   目录清单由服务端自动获取（refreshStationCats 缓存 + 后台分类刷新），
   以后新增采集站、站方新增分类目录都会自动出现在权限设置里，不需要手工登记。
   优先级：限时权限 > 用户单独(使用/停用) > 会员等级(使用/停用) > 采集站权限 > 默认允许。
   ⚠️ 旧的 'col:' 首页栏目权限机制与 config.home.colOff「全局停用」已按站长要求删除：
      栏目的显隐一律交给「用户 / 会员等级」权限控制，不再有跨用户的全局开关。 */
function catAllowed(user, stationId, catId) {
  if (!user) return true;                  /* 未登录：首页需登录，默认允许 */
  /* /api/home/cat 的 t 参数会做 [^\w-] 清洗，这里用同一套规则，键才对得上 */
  const cid = String(catId || '').replace(/[^\w-]/g, '').slice(0, 20);
  const key = 'cat:' + String(stationId) + ':' + cid;
  const vipOn = (config.vip || {}).enabled !== false;
  if (vipOn && grantActive(user, key)) return true;   /* 限时权限最高优先级 */
  const up = (config.viewPerm && config.viewPerm.users || {})[user.username];
  if (up && up[key] === false) return false;   /* 单独停用：等级全开也拦得住 */
  if (up && up[key] === true) return true;     /* 单独使用：等级停用也能放行 */
  if (vipOn) {
    let realLv = (user.vip && Number(user.vip.level)) || 0;
    if (user.vip && user.vip.expire && Number(user.vip.expire) < Date.now()) realLv = 0;
    const lv = ((config.vip && config.vip.levels) || []).find(x => Number(x.level) === realLv);
    if (lv && lv.perm) {
      const v = lv.perm[key];
      if (v === false) return false;       /* 等级「停用」 */
      if (v === true) return true;         /* 等级「使用」 */
    }
  }
  /* 没单独配这个目录 → 跟随所属采集站的权限（整站停用则目录一并隐藏） */
  return stationAllowed(user, stationId);
}

/* v1.5.28：后台权限设置用的「采集站栏目目录」清单。每次请求实时按
   config.collectList / officialList + 已缓存的全量目录生成：
   新增采集站、站方新增目录、后台点过「刷新分类」后都自动出现，无需手工登记。 */
function catPermList() {
  const out = [];
  const stations = [].concat(
    (config.collectList || []).map(s => ({ id: s.id, name: s.name || s.api || '采集站', official: false })),
    (config.officialList || []).map(s => ({ id: s.id, name: s.name || s.api || '官方视频', official: true }))
  );
  for (const st of stations) {
    const sid = String(st.id || '');
    if (!sid) continue;
    /* catsCached 只认当前版本；旧版本缓存（或刚升级还没刷完）也先在权限清单里列出来，
       避免站长打开权限设置时一片空白 —— 后台刷新完分类缓存会自动换成全量目录。 */
    const h = catsCached(sid) || (config.collectCats || {})[sid] || {};
    const cats = (h.allCats && h.allCats.length) ? h.allCats : (h.cats || []);
    for (const c of cats) {
      if (!c || c.id == null || !c.name) continue;
      out.push({
        key: 'cat:' + sid + ':' + String(c.id).replace(/[^\w-]/g, '').slice(0, 20),
        stationId: sid, station: String(st.name), name: String(c.name), official: !!st.official
      });
    }
  }
  return out;
}

/* 首页是全局缓存，不能按用户写死在缓存里 → 在响应出口按当前用户过滤。
   只过滤带 station 字段的条目（采集站/官方栏目），豆瓣/TMDB 栏目是通用推荐，播放时再按站过滤。
   ⚠️ 管理员也必须走过滤，否则站长在前台永远看不到自己设置的采集站权限效果。 */
function filterHomeForUser(cols, user) {
  if (!user) return cols;
  const out = [];
  for (const c of (cols || [])) {
    const src = c.items || [];
    const items = src.filter(it => !it.station || stationAllowed(user, it.station));
    /* 只丢掉「本来有内容、被权限过滤空」的栏目；原本就空的栏目保持原样，避免改动其它空态表现 */
    if (src.length && !items.length) continue;
    /* v1.5.28：站点标题后的分类目录标签也按权限过滤（清单自动随采集站/目录变化） */
    const sid = String(c.station || '');
    const rawCats = c.cats || [];
    const cats = sid ? rawCats.filter(x => x && catAllowed(user, sid, x.id)) : rawCats;
    const sameCats = cats.length === rawCats.length;
    out.push(items.length === src.length && sameCats ? c : Object.assign({}, c, { items, cats }));
  }
  return out;
}

/* ---------- 广告联盟 / 积分 / 会员 / 邀请注册（request E） ---------- */
function featureDefaults() {
  return {
    ads: {
      enabled: false,
      network: 'custom',                 // custom=自定义图片广告 | code=粘贴联盟代码(HTML/JS)
      items: [],                         // {id,title,img,link,slots:['sidebar'|'pause'],weight,enabled}
      code: { sidebar: '', pause: '' },
      pause: { enabled: false, delay: 800, closeable: true, autoClose: 0 },
      sidebar: { enabled: false, position: 'belowDetail', width: '100%', height: 'auto', max: 2 }
    },
    points: {
      enabled: true,
      checkin: { base: 10, streakBonus: 5, streakMax: 7 },
      invite: { perInvite: 50, dailyCap: 200, requireRegister: false },
      watch: { pointsPerMin: 1, dailyCapMin: 120 },
      vipMul: { '0': 1, '1': 1.5, '2': 2 }
    },
    vip: {
      enabled: true,
      /* perm = 该等级「额外解锁」的栏目：勾选的栏目直接放行（无视用户单独设置），未勾选=仍按用户单独设置。
         Lv0 默认空（普通用户完全按单独设置，避免等级白名单覆盖用户限制） */
      levels: [
        { level: 0, name: '普通用户', noAds: false, pointMul: 1, iptv: false, points: 0, perm: {} },
        /* 会员等级默认解锁「跳过片头/片尾」特权（普通用户 Lv0 不给），后台可自行取消勾选 */
        { level: 1, name: 'VIP会员', noAds: false, pointMul: 1.5, iptv: false, points: 500, perm: { skipIntro: true, skipOutro: true } },
        { level: 2, name: 'SVIP会员', noAds: true, pointMul: 2, iptv: true, points: 2000, perm: { iptv: true, skipIntro: true, skipOutro: true } }
      ]
    },
    /* 积分兑换：items[] = {id,title,desc,kind:'vip'|'perm',level,permKey,days,cost,stock(-1无限),enabled} */
    redeem: { enabled: true, items: [] }
  };
}
/* 老 config.json 缺字段时补齐（只加不覆盖，改完才落盘） */
function ensureFeatureDefaults() {
  let changed = false;
  const d = featureDefaults();
  const merge = (dst, src) => {
    for (const k in src) {
      if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k])) {
        if (!dst[k] || typeof dst[k] !== 'object' || Array.isArray(dst[k])) { dst[k] = src[k]; changed = true; }
        else merge(dst[k], src[k]);
      } else if (dst[k] === undefined) { dst[k] = src[k]; changed = true; }
    }
  };
  for (const k of ['ads', 'points', 'vip']) {
    if (!config[k]) { config[k] = d[k]; changed = true; }
    else merge(config[k], d[k]);
  }
  if (!config.redeem) { config.redeem = d.redeem; changed = true; }
  /* 老等级数据补「积分门槛」字段（成长进度条用；数组不做深 merge，这里显式补） */
  const PT_DEF = { 0: 0, 1: 500, 2: 2000 };
  ((config.vip || {}).levels || []).forEach(l => {
    if (l.points === undefined) { l.points = PT_DEF[l.level] != null ? PT_DEF[l.level] : 0; changed = true; }
    /* 老等级补「访问权限」字段：默认只保留 IPTV 特权（与该等级 iptv 标志一致），其余空白=按用户单独设置 */
    if (!l.perm || typeof l.perm !== 'object') {
      l.perm = l.iptv ? { iptv: true } : {};
      changed = true;
    }
    /* 新增「跳过片头/片尾」会员特权：会员等级(Lv>=1)默认解锁；只补未定义的键，不覆盖管理员已改的勾选 */
    if (Number(l.level) >= 1) {
      if (l.perm.skipIntro === undefined) { l.perm.skipIntro = true; changed = true; }
      if (l.perm.skipOutro === undefined) { l.perm.skipOutro = true; changed = true; }
    }
  });
  if (changed) saveConfig();
}
ensureFeatureDefaults();

/* v1.5.23c：一次性补齐老站点的首页栏目。
   背景：早期「加采集站」只写 collectList，不写 home.columns；后来加了 colsAuto（保存过首页配置
   就不再运行时自动补），结果历史站点缺的那条栏目永远补不回来 → 后台列表没有、前台也不显示。
   这里在启动时把「已存在但不在 home.columns 的站点」补一条栏目，只跑一次（colsMigrated 落盘标记），
   补完站长仍可自由排序/删除，删除后不会被再次补回。 */
function migrateStationCols() {
  try {
    const home = (config.home = config.home || {});
    if (home.colsMigrated) return;
    const cols = home.columns = home.columns || [];
    let added = 0;
    (config.collectList || []).forEach(s => {
      if (!s || !s.id) return;
      if (cols.some(c => c && c.stationId === s.id)) return;
      cols.push({ type: 'collect', key: 'collect', stationId: s.id, label: s.name || '' });
      added++;
    });
    (config.officialList || []).forEach(s => {
      if (!s || !s.id) return;
      if (cols.some(c => c && c.stationId === s.id)) return;
      cols.push({ type: 'official', key: 'official', stationId: s.id, label: s.name || '' });
      added++;
    });
    home.colsMigrated = true;
    saveConfig();
    if (added) log('info', 'sys', '首页栏目迁移：已补 ' + added + ' 个站点栏目');
  } catch (e) {}
}
migrateStationCols();
/* 当天键（本地时区 YYYY-MM-DD） */
function dayKey(d) { const x = d || new Date(); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); }
/* 用户当日计数器（跨天自动重置）：观看分钟/秒累计、邀请奖励、签到次数 */
function userDaily(usr) { const k = dayKey(); if (!usr.daily || usr.daily.date !== k) usr.daily = { date: k, watchMin: 0, watchSec: 0, invitePts: 0, checkins: 0 }; return usr.daily; }
/* 会员等级对象（过期自动回落 0） */
function vipLevelObj(usr) {
  const v = config.vip || { levels: [] };
  let lv = (usr.vip && Number(usr.vip.level)) || 0;
  if (usr.vip && usr.vip.expire && Number(usr.vip.expire) < Date.now()) lv = 0;
  const hit = (v.levels || []).find(x => Number(x.level) === lv);
  return hit || (v.levels || [])[0] || { level: 0, name: '普通用户', noAds: false, pointMul: 1 };
}
function vipMulOf(usr) { const m = Number(vipLevelObj(usr).pointMul); return m > 0 ? m : 1; }
function vipNoAds(usr) { return !!vipLevelObj(usr).noAds; }
function vipInfo(usr) {
  const o = vipLevelObj(usr);
  const exp = (usr.vip && Number(usr.vip.expire)) || 0;
  return { level: o.level, name: o.name, noAds: !!o.noAds, pointMul: Number(o.pointMul) || 1, expire: exp, days: exp ? Math.max(0, Math.ceil((exp - Date.now()) / 86400000)) : 0 };
}
/* 成长进度：当前等级 + 下一级积分门槛 + 还差多少分（供首页左下用户卡展示，兑换即升级） */
function growthInfo(usr) {
  const v = config.vip || { levels: [] };
  const cur = vipLevelObj(usr);
  const pts = usr.points || 0;
  const cands = (v.levels || []).filter(x => Number(x.level) > Number(cur.level) && (Number(x.points) || 0) > 0)
    .sort((a, b) => (Number(a.points) - Number(b.points)) || (Number(a.level) - Number(b.level)));
  const next = cands[0] || null;
  const perInv = Math.max(1, Number(((config.points || {}).invite || {}).perInvite)) || 1;
  if (!next) return { level: cur.level, name: cur.name, points: pts, progress: 100, need: 0, inviteNeed: 0, next: null };
  const from = Number(cur.points) || 0, to = Number(next.points) || 0;
  const need = Math.max(0, to - pts);
  const progress = to > from ? Math.max(0, Math.min(100, Math.round((pts - from) / (to - from) * 100))) : 0;
  return { level: cur.level, name: cur.name, points: pts, progress, need, inviteNeed: Math.ceil(need / perInv), next: { level: next.level, name: next.name, points: to } };
}
/* 积分兑换获得的限时权限是否有效 */
function grantActive(usr, key) {
  if (!usr.grants || !usr.grants.length) return false;
  const g = usr.grants.find(x => x.key === key);
  return !!(g && (!g.expire || Number(g.expire) > Date.now()));
}
/* 加积分（按会员倍率），返回实际到账分 */
function addPoints(usr, raw, reason) {
  if (!(raw > 0)) return 0;
  const mul = vipMulOf(usr);
  const gain = Math.max(1, Math.round(raw * mul));
  usr.points = (usr.points || 0) + gain;
  log('info', 'points', '积分 ' + usr.username + ' +' + gain + '（' + reason + ' x' + mul + '）');
  return gain;
}
/* 邀请码（懒生成，8 位大写十六进制，全局唯一） */
function ensureInviteCode(usr) {
  if (usr.inviteCode) return usr.inviteCode;
  let c = '';
  do { c = crypto.randomBytes(4).toString('hex').toUpperCase(); } while (users.some(x => x.inviteCode === c));
  usr.inviteCode = c; saveUsers();
  return c;
}
/* 观看累计积分：只累计正常播放推进（<=30s 增量，防拖动/切集跳变），满 60s 计 1 分钟，受每日上限约束 */
function accWatchPoints(usr, id, pos) {
  const pc = config.points || {};
  if (!pc.enabled || !(pc.watch && Number(pc.watch.pointsPerMin) > 0)) return 0;
  const d = userDaily(usr), w = pc.watch;
  const cap = Number(w.dailyCapMin) > 0 ? Number(w.dailyCapMin) : 9999;
  if (d.watchMin >= cap) return 0;
  if (!usr.watchAcc || usr.watchAcc.id !== id) { usr.watchAcc = { id: id, pos: Number(pos) || 0, acc: 0 }; return 0; }
  const delta = (Number(pos) || 0) - usr.watchAcc.pos;
  usr.watchAcc.pos = Number(pos) || 0;
  /* 只累计正常播放推进：单次增量封顶 30s（防拖动进度条/切集跳变刷分，但暂停续播等大跳变仍按 30s 计，不丢分） */
  if (delta > 0) usr.watchAcc.acc += Math.min(delta, 30);
  let gained = 0;
  while (usr.watchAcc.acc >= 60 && d.watchMin < cap) { usr.watchAcc.acc -= 60; d.watchMin += 1; gained += Number(w.pointsPerMin); }
  if (gained) { addPoints(usr, gained, '观看奖励'); saveUsers(); }
  return gained;
}

/* m3u 频道解析缓存 + 白名单（流代理只放行来自已解析清单的地址，防开放代理） */
const IPTV_CACHE = new Map();   // m3uUrl -> { t, channels }
const IPTV_ALLOW = new Set();   // 允许代理的流地址
const IPTV_LOGO = new Set();    // 允许代理的台标地址（同样只认当前清单，防开放代理）
const LOGO_CACHE = new Map();   // logoUrl -> { t, ct, buf }（台标基本不变，缓存 1h）
const IPTV_CID = new Map();     // v31 防窥：不透明频道 id -> 真实流地址（F12 只见 ?ch=xxx）
const IPTV_LOGO_CID = new Map(); // 不透明台标 id -> logo 地址
function cidOf(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16); }
function parseM3U(text) {
  const out = [];
  let cur = null;
  for (const line0 of String(text).split(/\r?\n/)) {
    const line = line0.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      for (const m of (line.match(/[a-zA-Z0-9\-_]+="[^"]*"/g) || [])) {
        const i = m.indexOf('=');
        attrs[m.slice(0, i)] = m.slice(i + 1).replace(/"/g, '');
      }
      const nm = line.split(',').slice(1).join(',').trim();
      cur = { name: nm || attrs['tvg-name'] || '未命名频道', logo: attrs['tvg-logo'] || '', group: attrs['group-title'] || '未分组', tid: attrs['tvg-id'] || '', url: '' };
    } else if (line[0] !== '#') {
      if (cur) { cur.url = line; out.push(cur); cur = null; }
      else {
        /* v1.5.24：txt 宽松格式支持 —— 纯 url 行，或「名称,url」/「url,名称」行（很多 txt 清单不是标准 M3U） */
        let nm = '', u = line;
        const c = line.indexOf(',');
        if (c >= 0) {
          const a = line.slice(0, c).trim(), b = line.slice(c + 1).trim();
          if (/^https?:\/\//i.test(b)) { nm = a; u = b; }
          else if (/^https?:\/\//i.test(a)) { u = a; }
        }
        if (/^https?:\/\//i.test(u)) out.push({ name: nm || ('频道' + (out.length + 1)), logo: '', group: '', tid: '', url: u });
      }
    }
  }
  return out.filter(c => c.url);
}
/* 指向本机自己的域名（NAT 回环）在容器内不通，自动改写 127.0.0.1。
   v57：本机局域网 IP 同样回环不通——容器访问宿主机 LAN IP 会被宿主机挡掉，
   而 127.0.0.1 能直达（docker 发布的端口也监听在 127.0.0.1）。所以一并把本机 IP 改写成 127.0.0.1。 */
let LOCAL_IPS = [];
try {
  const os = require('os');
  const nets = os.networkInterfaces() || {};
  for (const k in nets) for (const it of (nets[k] || [])) {
    if (it && it.family === 'IPv4' && !it.internal) LOCAL_IPS.push(it.address);
  }
} catch (e) { LOCAL_IPS = []; }
function isLocalUrl(u) {
  const s = String(u || '');
  return LOCAL_IPS.some(ip => s.indexOf('//' + ip + ':') >= 0 || s.indexOf('//' + ip + '/') >= 0);
}
function iptvFix(u) {
  let s = String(u || '');
  for (const ip of LOCAL_IPS) {
    s = s.split('//' + ip + ':').join('//127.0.0.1:').split('//' + ip + '/').join('//127.0.0.1/');
  }
  return s;
}
async function fetchIptv(url, timeoutMs) {
  timeoutMs = timeoutMs || 20000;
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const MAX = 64 * 1024 * 1024; // 64MB 上限：防 RTP/媒体流等「永不结束」的响应把内存/请求拖死
  /* v1.5.26：超时信号必须覆盖【整个响应体读取】，不能只在连接阶段生效。
     旧实现在 fetch() 拿到响应头后就 clearTimeout，导致 r.text() 对「持续推流」类地址（如 rtp over http 单频道流）
     永久阻塞 —— 表现为前台 IPTV 一直「正在拉取播放清单」、后台「获取/刷新分组」卡死。
     改为流式读取，受同一 AbortController 约束，并加体积上限；直接返回文本。 */
  const readBody = async (r) => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (!r.body) return await r.text();
    let total = 0; const chunks = [];
    const reader = r.body.getReader(); const dec = new TextDecoder('utf-8');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX) { try { await reader.cancel(); } catch (_) {} throw new Error('清单体积超过 ' + (MAX >> 20) + 'MB，已中止读取'); }
      chunks.push(dec.decode(value, { stream: true }));
    }
    chunks.push(dec.decode());
    return chunks.join('');
  };
  const doFetch = async (u) => readBody(await fetch(u, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }));
  try {
    const target = isLocalUrl(url) ? iptvFix(url) : url;
    try { return await doFetch(target); }
    catch (e) {
      const alt = iptvFix(url);
      if (alt !== url) { try { return await doFetch(alt); } catch (_) { throw e; } }
      throw e;
    }
  } finally { clearTimeout(timer); }
}
/* ---------- EPG 节目单（xmltv）：频道当前/下一档节目，30min 缓存 ---------- */
const EPG_CACHE = new Map();   // epgUrl -> { t, now:{urlKey:{t,next}}, chName:{norm:progKey} }
function normCh(s) { return String(s || '').toLowerCase().replace(/[\s\-_/|（）()]/g, ''); }
async function epgNow(epgUrl) {
  if (!epgUrl) return {};
  const hit = EPG_CACHE.get(epgUrl);
  if (hit && Date.now() - hit.t < 1800000) return hit.now;
  let text = '';
  try {
    /* v1.5.44 修复：这里原来写成 `const text = ...`，在 try 块内重新声明了一个局部变量，
       遮蔽了外层的 `let text`，导致后面所有解析永远基于空字符串 → now={} → 前台每个频道都
       「暂无节目单信息」，而后台「测试节目单」是另一套实现，所以后台显示正常、前台全空。 */
    /* v1.5.50：EPG 聚合后可达 38MB，原 25s 超时余量仅 3s，网络抖动即偶发「EPG 全空」；放宽到 60s */
    text = await fetchIptv(epgUrl, 60000);
  } catch (e) { log('warn', 'iptv', 'EPG 拉取失败: ' + (e.message || e)); return hit ? hit.now : {}; }
  /* 部分源的「EPG 地址」实际返回的是 M3U 频道清单（如 playback.xml），并非 xmltv 节目单 → 跳过 */
  if (/^\s*#EXTM3U/.test(text)) {
    log('warn', 'iptv', 'EPG 地址返回的是 M3U 清单而非 xmltv 节目单，EPG 匹配跳过（不影响频道播放）');
    EPG_CACHE.set(epgUrl, { t: Date.now(), now: {}, chName: {} });
    return {};
  }
  /* xmltv: <channel id=".."><display-name>名</display-name>..  <programme start=".." stop=".." channel=".."><title>节目</title>
     v31 修复：① display-name 带 lang 属性；② 本源 <programme> 的 channel 属性在 start/stop 之前 ——
     旧正则按「start→stop→channel」固定顺序匹配导致 0 命中，改为通用属性解析 */
  const chName = {};
  const chRe = /<channel[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/g;
  let m;
  while ((m = chRe.exec(text))) {
    const dn = (m[2].match(/<display-name[^>]*>([^<]*)<\/display-name>/) || [])[1] || '';
    if (dn) { chName[m[1]] = dn; chName[normCh(dn)] = m[1]; }
  }
  const nowTs = Date.now();
  const prog = {};   // channelId -> [{s,st,t}]
  const prRe = /<programme\s+([^>]*?)>([\s\S]*?)<\/programme>/g;
  const ts = x => { const s = String(x); const d = new Date(s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) + 'T' + (s.slice(8, 10) || '00') + ':' + (s.slice(10, 12) || '00') + ':' + (s.slice(12, 14) || '00') + '+08:00'); return isNaN(d) ? 0 : d.getTime(); };
  while ((m = prRe.exec(text))) {
    const A = m[1];
    const chA = (A.match(/channel="([^"]*)"/) || [])[1] || '';
    const st0 = ts((A.match(/start="([^"]*)"/) || [])[1]);
    const st1 = ts((A.match(/stop="([^"]*)"/) || [])[1]);
    if (!chA || !st0 || !st1 || st1 < nowTs - 6 * 3600e3 || st0 > nowTs + 6 * 3600e3) continue;
    const title = ((m[2].match(/<title[^>]*>([^<]*)<\/title>/) || [])[1] || '').trim();
    if (!title) continue;
    (prog[chA] = prog[chA] || []).push({ s: st0, st: st1, t: title });
  }
  const now = {};
  for (const cid of Object.keys(prog)) {
    const list = prog[cid].sort((a, b) => a.s - b.s);
    const cur = list.find(x => x.s <= nowTs && x.st > nowTs);
    if (!cur) continue;
    const nx = list.find(x => x.s >= cur.st);
    /* v32：ce=本档结束时间戳，ns=下档开始时间戳（前台显示「20:00 接下来」）；
       v74：cs=本档开始时间戳（APP 选台列表按 (now-cs)/(ce-cs) 画播放进度条） */
    now[cid] = { t: cur.t, cs: cur.s, ce: cur.st, next: nx ? nx.t : '', ns: nx ? nx.s : 0 };
  }
  EPG_CACHE.set(epgUrl, { t: Date.now(), now, chName });
  return now;
}

async function iptvChannels(src) {
  const url = typeof src === 'string' ? src : (src && src.url);
  const srcName = typeof src === 'string' ? '' : ((src && src.name) || '');
  const forcedGroup = typeof src === 'string' ? '' : ((src && src.group) || '');
  if (!url) throw new Error('直播源地址为空');
  const hit = IPTV_CACHE.get(url);
  if (hit && Date.now() - hit.t < 600000) return hit.channels;
  /* 单频道流地址（如 rtp over http 中继）打开后「响应头正常、响应体永不结束」，不是 M3U 清单。
     这里边读边判定：前 1KB 内若出现 #EXT 标记 → 当成 M3U 读完整份；否则判定为直链流 →
     立即取消读取并返回【单个频道】（名称取源名称、归入源指定分组）。
     效果：既不卡死、不慢，也让「单频道流地址」正常出现在 IPTV 列表里、测试不再报 AbortError。 */
  const target = isLocalUrl(url) ? iptvFix(url) : url;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  const MAX = 64 * 1024 * 1024;
  let res;
  try {
    res = await fetch(target, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
  } catch (e) {
    clearTimeout(timer);
    if (typeof src === 'object' && src.single) return singleIptvChannel(src, url, srcName, forcedGroup);
    throw new Error('直播源不可达：' + (e.message || e));
  }
  if (!res.ok) {
    clearTimeout(timer);
    if (typeof src === 'object' && src.single) return singleIptvChannel(src, url, srcName, forcedGroup);
    throw new Error('HTTP ' + res.status);
  }
  if (!res.body) { clearTimeout(timer); return singleIptvChannel(src, url, srcName, forcedGroup); }
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let total = 0, buf = '';
  let isM3U = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      buf += dec.decode(value, { stream: true });
      if (isM3U === null && buf.length > 0) {
        const t = buf.replace(/^\s*/, '');
        if (/^#EXTM3U|^#EXTINF|^#EXT-X-STREAM-INF|^#EXT-X-MEDIA|^#EXT-X-VERSION/.test(t)) isM3U = true;
        else if (buf.length >= 1024) isM3U = false; // 1KB 内无 M3U 标记 → 判定为直链流，不必等满 20s
      }
      if (isM3U === true) {
        if (total > MAX) { try { await reader.cancel(); } catch (_) {} clearTimeout(timer); throw new Error('清单体积超过 64MB，已中止'); }
        // 继续读完整清单
      } else if (isM3U === false) {
        try { await reader.cancel(); } catch (_) {}
        break; // 直链流，不再读取
      }
    }
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') {
      if (isM3U === false) return singleIptvChannel(src, url, srcName, forcedGroup);
      throw new Error('直播源拉取超时（20s）');
    }
    throw e;
  }
  clearTimeout(timer);
  if (isM3U === false) return singleIptvChannel(src, url, srcName, forcedGroup);
  const text = buf + dec.decode();
  const ch = parseM3U(text);
  if (!ch.length) {
    if (typeof src === 'object' && src.single) return singleIptvChannel(src, url, srcName, forcedGroup);
    throw new Error('清单解析为空（不是有效的 M3U？）');
  }
  for (const c of ch) c.cid = cidOf(c.url);
  IPTV_CACHE.set(url, { t: Date.now(), channels: ch });
  return ch;
}
function singleIptvChannel(src, url, srcName, forcedGroup) {
  const ch = [{ name: (srcName || '频道').slice(0, 60), logo: '', group: forcedGroup || '未分组', tid: '', url, cid: cidOf(url) }];
  IPTV_CACHE.set(url, { t: Date.now(), channels: ch });
  return ch;
}
/* v44：合并全部启用的直播源（多源聚合）。每个频道带上 src/srcName；
   同时重建流代理白名单/频道映射/台标映射，并记录 cid->源 供按源权限校验 */
const IPTV_CGROUP = new Map(); // v45b：频道cid -> 分组名（按分组权限校验流代理）
const IPTV_CID_DIRECT = new Map(); // v1.5.32：频道cid -> 源上单独设的 direct 覆盖（force/off），覆盖全局 iptvDirect
async function iptvAllChannels() {
  const conf = config.iptv || {};
  let srcs = (conf.sources || []).filter(s => s && s.enabled !== false && (s.url || s.inline));
  if (!srcs.length && conf.m3uUrl) srcs = [{ id: 's1', name: '默认源', url: conf.m3uUrl, enabled: true }];
  const merged = [];
  const seen = new Set();
  for (const s of srcs) {
    let ch = [];
    try {
      if (s.url) ch = await iptvChannels(s);
      else if (s.inline) { ch = parseM3U(s.inline); for (const c of ch) c.cid = cidOf(c.url); if (!ch.length) throw new Error('清单解析为空'); }
    }
    catch (e) { log('warn', 'iptv', '直播源解析失败「' + (s.name || s.id) + '」: ' + (e.message || e)); continue; }
    /* v57：源上手动指定了分组 → 该源全部频道统一归到这个分组（覆盖清单自带的 group-title） */
    const forced = String((s && s.group) || '').trim();
    for (const c of ch) {
      if (seen.has(c.url)) continue;   /* 多源同地址去重，先到先得 */
      seen.add(c.url);
      const one = Object.assign({}, c, { src: s.id, srcName: s.name || s.id });
      if (forced) one.group = forced;
      if (s.direct) one.direct = s.direct;   /* v1.5.32：源上单独设的直连/中转覆盖，带到流代理判定 */
      merged.push(one);
    }
  }
  IPTV_ALLOW.clear(); IPTV_CID.clear(); IPTV_LOGO_CID.clear(); IPTV_CGROUP.clear(); IPTV_CID_DIRECT.clear();
  for (const c of merged) {
    IPTV_ALLOW.add(c.url); IPTV_CID.set(c.cid, c.url); IPTV_CGROUP.set(c.cid, c.group || '');
    IPTV_CID_DIRECT.set(c.cid, c.direct || '');   /* v1.5.32：源级直连覆盖 */
    if (c.logo) { const lc = cidOf(c.logo); c.lcid = lc; IPTV_LOGO_CID.set(lc, c.logo); }
  }
  return merged;
}

function upCfg() { return Object.assign({ base: '', key: '', cookie: '', mirrors: [] }, config.upstream || {}); }
function upCandidates() {
  const c = upCfg();
  const list = [c.base].concat(Array.isArray(c.mirrors) ? c.mirrors : []).map(x => String(x || '').replace(/\/+$/, '')).filter(Boolean);
  return list;
}
function upSign(method, full, ts, nonce) {
  return crypto.createHmac('sha256', String(upCfg().key || ''))
    .update(method + '\n' + full + '\n' + ts + '\n' + nonce, 'utf8').digest('hex');
}
/* v60：上游连通自检。传入独立 cfg（支持「先测后存」，不用先写进 config 就能验证新地址/新密钥）。
   逐个候选（主地址 + 镜像）打 /v1/feed/home，返回每个候选的真实状态码与耗时，第一个成功即停。 */
async function probeUpstream(cfg) {
  const key = String((cfg && cfg.key) || '');
  const cands = [cfg.base].concat(Array.isArray(cfg.mirrors) ? cfg.mirrors : [])
    .map(x => String(x || '').replace(/\/+$/, '')).filter(Boolean);
  const out = [];
  for (const base of cands) {
    const t0 = Date.now();
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(16).toString('hex');
    const path = '/v1/feed/home';
    const sig = crypto.createHmac('sha256', key).update('GET\n' + path + '\n' + ts + '\n' + nonce, 'utf8').digest('hex');
    const headers = {
      'Accept': 'application/json',
      'x-ai-movie-timestamp': ts,
      'x-ai-movie-nonce': nonce,
      'x-ai-movie-signature': sig
    };
    if (cfg.cookie) headers['Cookie'] = cfg.cookie;
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 12000);
    try {
      const r = await fetch(base + path, { headers, signal: ac.signal });
      clearTimeout(to);
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch (e) {}
      let secs = 0, cards = 0;
      if (j && Array.isArray(j.sections)) {
        secs = j.sections.length;
        for (const s of j.sections) { const cs = s.cards || s.items || []; if (cs.length) cards += cs.length; }
      }
      const ok = r.status >= 200 && r.status < 300 && !!j;
      let msg = '';
      if (!ok) {
        if (r.status === 401 || r.status === 403) msg = 'HTTP ' + r.status + ' 签名被拒（API 密钥不对）';
        else if (r.status === 404) msg = 'HTTP 404 地址上没有 /v1 接口（API 地址填错）';
        else msg = 'HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' ');
      }
      out.push({ base, status: r.status, ms: Date.now() - t0, ok, secs, cards, msg });
      if (ok) break;
    } catch (e) {
      clearTimeout(to);
      out.push({ base, status: 0, ms: Date.now() - t0, ok: false, secs: 0, cards: 0, msg: e.name === 'AbortError' ? '连接超时（12 秒无响应）' : String(e.message || e) });
    }
  }
  return out;
}
/* v60：把一个播放/资源域名展开成苹果CMS API 候选地址 */
function collectCandidatesFromUrl(u) {
  if (!/^https?:\/\//i.test(String(u || ''))) return [];
  let host = '';
  try { host = new URL(u).hostname; } catch (e) { return []; }
  const p = host.split('.');
  const root = p.length <= 2 ? host : p.slice(-2).join('.');
  return [...new Set([host, root, 'www.' + root, 'api.' + root, 'caiji.' + root])]
    .map(c => 'https://' + c + '/api.php/provide/vod');
}
/* v60：后台在「采集站」页手动删掉的上游采集档线路（记名字，同步上游时跳过，防止删了又回来） */
function isColBlocked(label) {
  const b = config.colBlockedLines;
  return Array.isArray(b) && b.indexOf(String(label || '')) >= 0;
}
function setColBlocked(label, on) {
  if (!Array.isArray(config.colBlockedLines)) config.colBlockedLines = [];
  const s = String(label || '');
  if (on) { if (s && config.colBlockedLines.indexOf(s) < 0) config.colBlockedLines.push(s); }
  else config.colBlockedLines = config.colBlockedLines.filter(x => x !== s);
}
/* v60：真实连通测试一个采集站 API（必须是标准苹果CMS videolist 返回且有 list 数组） */
async function probeCollectApi(api, timeoutMs) {
  const url = api.replace(/\/+$/, '') + '/?ac=videolist&pg=1';
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), timeoutMs || 6000);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    clearTimeout(to);
    if (r.status !== 200) return { ok: false, why: 'HTTP ' + r.status };
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch (e) { return { ok: false, why: '返回的不是 JSON' }; }
    if (!j || !Array.isArray(j.list)) return { ok: false, why: '返回无 list 字段（不是采集 API）' };
    return { ok: true, total: Number(j.total) || 0, n: j.list.length };
  } catch (e) {
    clearTimeout(to);
    return { ok: false, why: e.name === 'AbortError' ? '超时' : (String(e.message || e).slice(0, 40)) };
  }
}
/* 并发跑一批（限并发，防一次性几百个请求打死本机网络） */
async function probeMany(jobs, timeoutMs, conc) {
  const res = new Array(jobs.length);
  let i = 0;
  const W = conc || 12;
  while (i < jobs.length) {
    const idxs = [];
    for (let k = i; k < Math.min(i + W, jobs.length); k++) idxs.push(k);
    const rs = await Promise.all(idxs.map(k => probeCollectApi(jobs[k], timeoutMs)));
    idxs.forEach((k, n) => { res[k] = rs[n]; });
    i += W;
  }
  return res;
}
const UP_FAILS = new Map();
function isUpDown(d) { const f = UP_FAILS.get(d); return f && f.until > Date.now(); }
function markUpFail(d) { const f = UP_FAILS.get(d) || { fails: 0, until: 0 }; f.fails++; f.until = Date.now() + Math.min(60000 * f.fails, 300000); UP_FAILS.set(d, f); }
function markUpOk(d) { UP_FAILS.delete(d); }
async function upstream(method, urlPath, rawQuery, bodyObj) {
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  let qobj = {};
  if (rawQuery) {
    const qs = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
    for (const part of qs.split('&')) {
      if (!part) continue;
      const i = part.indexOf('=');
      const k = i < 0 ? part : part.slice(0, i);
      const v = i < 0 ? '' : part.slice(i + 1);
      qobj[decodeURIComponent(k)] = decodeURIComponent(v);
    }
  }
  const encodedQuery = Object.entries(qobj).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const full = urlPath + (encodedQuery ? '?' + encodedQuery : '');
  const headers = {
    'Accept': 'application/json',
    'x-ai-movie-timestamp': ts,
    'x-ai-movie-nonce': nonce,
    'x-ai-movie-signature': upSign(method, full, ts, nonce)
  };
  const c = upCfg();
  if (c.cookie) headers['Cookie'] = c.cookie;
  let reqBody = null;
  if (bodyObj) { headers['Content-Type'] = 'application/json'; reqBody = JSON.stringify(bodyObj); }
  const cands = upCandidates();
  const per = cands.length > 1 ? 9000 : 15000;
  let lastErr = null;
  for (let i = 0; i < cands.length; i++) {
    const base = cands[i];
    if (i > 0 && isUpDown(base)) continue;
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), per);
    try {
      const r = await fetch(base + full, { method, headers, body: reqBody, signal: ac.signal });
      clearTimeout(to);
      if (r.status >= 500) { markUpFail(base); if (i < cands.length - 1) continue; return r; }
      markUpOk(base);
      return r;
    } catch (e) { clearTimeout(to); markUpFail(base); lastErr = e; if (i < cands.length - 1) continue; throw e; }
  }
  if (lastErr) throw lastErr;
  throw new Error('no upstream available');
}
/* 上游内存缓存 */
const upCache = new Map();
async function upJson(path, q, ttl, method, bodyObj) {
  const key = path + '?' + (q || '') + (method === 'POST' ? '|POST|' + crypto.createHash('md5').update(JSON.stringify(bodyObj || {})).digest('hex') : '');
  const hit = upCache.get(key);
  if (hit && Date.now() - hit.t < (hit.ttl != null ? hit.ttl : (ttl || 300000))) return hit.j;
  const r = await upstream(method || 'GET', path, q, bodyObj);
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  if (r.status >= 200 && r.status < 300 && j) {
    /* v53：空结果（上游抖动/限流返回的 items:[]）只缓存 30s。
       以前空结果也按调用方 TTL 缓存，一次抖动就让「搜索无结果」挂 10 分钟（线上已中招） */
    let useTtl = ttl || 300000;
    try {
      const arr = j.items || j.cards || j.line_options || j.lines || j.episodes;
      if (Array.isArray(arr) && arr.length === 0) useTtl = Math.min(useTtl, 30000);
    } catch (e) {}
    upCache.set(key, { t: Date.now(), j, ttl: useTtl });
    return j;
  }
  if (hit) { log('warn', 'upstream', path + ' -> ' + r.status + '，回退旧缓存'); return hit.j; }
  log('error', 'upstream', path + ' -> ' + r.status + ' ' + t.slice(0, 120));
  const err = new Error('upstream ' + r.status); err.status = r.status; throw err;
}

/* ---------- v34：上游官方线路同步（手动按钮 + 定时自动） ----------
   ticket 会被上游轮换，这里把原来的 sync-upstream 路由逻辑抽成函数复用。
   注意：同步结果为空时不动现有线路（避免上游抖动把好线路清空）。 */
let upSyncing = false;
async function syncUpstreamLines() {
  if (upSyncing) return { ok: false, error: '同步进行中，请稍候' };
  upSyncing = true;
  try {
    const feed = await upJson('/v1/feed/home', '', 60000);
    const secs = feed.sections || [];
    let sampleId = '';
    for (const sec of secs) { const cards = sec.cards || sec.items || []; if (cards.length) { sampleId = cards[0].id; break; } }
    if (!sampleId) return { ok: false, error: '上游暂无内容' };
    const det = await upJson('/v1/catalog/' + encodeURIComponent(sampleId), '', 120000);
    const ej = await upJson('/v1/catalog/' + encodeURIComponent(sampleId) + '/episodes', '', 120000).catch(() => null);
    const eps = (ej && (ej.episodes || ej.items || ej.list)) || (det && det.episodes) || [];
    const lines = []; const seen = {};
    const collect = []; const seenC = {};   /* v53：普通线路（上游采集档）单独存一份，后台可查 */
    for (const ep of (eps || []).slice(0, 2)) {
      const tk = ep.token || ep.playback_token || '';
      if (!tk) continue;
      const rj = await upJson('/v1/playback/resolve/' + encodeURIComponent(tk), '', 300000).catch(() => null);
      if (!rj) continue;
      const opts = (rj && (rj.line_options || rj.lines)) || [];
      for (const o of opts) {
        const label = o.display_label || o.label || o.provider_name || '官方';
        const uo = String((o && o.url) || '');
        const isOff = upIsOfficial(o);
        if (isOff) {
          if (seen[label]) continue; seen[label] = 1;
          if (uo && !uo.startsWith('resolve://')) lines.push({ label, url: uo });
          else { const t2 = uo.replace('resolve://', ''); if (t2) lines.push({ label, ticket: t2 }); }
        } else {
          /* 普通线路 = 上游返回的采集资源档（红牛/ikun/1080zyk…），播放时是换源面板里的「普通线路」
             v60：后台删掉的线路记在 config.colBlockedLines，这里必须跳过，否则一同步就又回来了 */
          if (isColBlocked(label)) continue;
          if (seenC[label]) continue; seenC[label] = 1;
          const w = Number(o && o.preference_weight);
          const entry = { label, weight: isNaN(w) ? -1 : w };
          if (uo && !uo.startsWith('resolve://')) entry.url = uo;
          else { const t2 = uo.replace('resolve://', ''); if (t2) entry.ticket = t2; }
          collect.push(entry);
        }
      }
    }
    if (!lines.length) return { ok: false, error: '上游未返回任何线路（保留现有配置不变）' };
    /* v1.5.27c：同步只更新线路内容，不把站长 ↑↓ 排好的顺序冲掉。
       已有的 label 按旧顺序排，上游新出现的线路追加到末尾。 */
    const oldLines = Array.isArray(config.upstreamLines) ? config.upstreamLines : [];
    if (oldLines.length) {
      const rank = {};
      oldLines.forEach((x, i) => { rank[String((x && x.label) || '')] = i; });
      lines.sort((a, b) => {
        const ra = rank[String((a && a.label) || '')], rb = rank[String((b && b.label) || '')];
        if (ra === undefined && rb === undefined) return 0;
        if (ra === undefined) return 1;
        if (rb === undefined) return -1;
        return ra - rb;
      });
    }
    config.upstreamLines = lines;
    config.upstreamCollectLines = collect;
    saveConfig();
    return { ok: true, list: lines, collect };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally { upSyncing = false; }
}
/* ---------- v36：DLNA 投屏（局域网 SSDP 发现 + SOAP 控制，零依赖） ---------- */
function dlnaSoap(controlUrl, action, body) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(controlUrl); } catch (e) { return reject(new Error('控制地址无效')); }
    const xml = '<?xml version="1.0" encoding="utf-8"?>'
      + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
      + '<s:Body><u:' + action + ' xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">' + body + '</u:' + action + '></s:Body></s:Envelope>';
    const buf = Buffer.from(xml, 'utf8');
    const req = (u.protocol === 'https:' ? https : http).request({
      host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + (u.search || ''), method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'SOAPACTION': '"urn:schemas-upnp-org:service:AVTransport:1#' + action + '"',
        'Content-Length': buf.length
      }
    }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    req.on('error', reject);
    req.setTimeout(9000, () => { try { req.destroy(new Error('投屏设备响应超时')); } catch (e) {} });
    req.write(buf); req.end();
  });
}
function dlnaEsc(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
/* 解析设备描述 XML：取 friendlyName 与 AVTransport 控制地址 */
function dlnaParseDesc(xml, base) {
  const name = (xml.match(/<friendlyName>([^<]*)<\/friendlyName>/i) || [])[1] || '未知设备';
  let ctrl = '';
  const svc = xml.match(/<service>[\s\S]*?<\/service>/gi) || [];
  for (const s of svc) {
    if (!/urn:schemas-upnp-org:service:AVTransport:1/i.test(s)) continue;
    ctrl = (s.match(/<controlURL>([^<]*)<\/controlURL>/i) || [])[1] || '';
    break;
  }
  if (!ctrl) return null;
  try { ctrl = new URL(ctrl, base).href; } catch (e) { ctrl = base.replace(/\/[^/]*$/, '/') + ctrl.replace(/^\//, ''); }
  return { name: name.trim(), controlUrl: ctrl };
}
/* SSDP M-SEARCH：多播发现局域网内的投屏设备（MediaRenderer / AVTransport） */
function dlnaScan(ms) {
  return new Promise(resolve => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const locs = {};
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      try { sock.close(); } catch (e) {}
      resolve(Object.keys(locs));
    };
    sock.on('message', msg => {
      const t = msg.toString('utf8');
      const loc = (t.match(/^LOCATION:\s*(\S+)/im) || [])[1] || (t.match(/^location:\s*(\S+)/im) || [])[1];
      if (loc) locs[loc] = 1;
    });
    sock.on('error', () => { try { sock.close(); } catch (e) {} if (!done) { done = true; resolve(Object.keys(locs)); } });
    sock.bind(0, () => {
      try { sock.setBroadcast(true); sock.setMulticastTTL(2); } catch (e) {}
      const mk = st => ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: ' + st, '', ''].join('\r\n');
      [mk('urn:schemas-upnp-org:device:MediaRenderer:1'), mk('ssdp:all')].forEach(m => {
        try { sock.send(Buffer.from(m, 'utf8'), 1900, '239.255.255.250'); } catch (e) {}
      });
      setTimeout(finish, ms || 2600);
    });
    setTimeout(() => { if (!done) finish(); }, (ms || 2600) + 1500);
  });
}
async function dlnaDevices() {
  const locs = await dlnaScan(2600);
  const out = [];
  await Promise.all(locs.map(async loc => {
    try {
      const r = await fetch(loc, { headers: { 'User-Agent': 'aistream/1.0' } });
      const xml = await r.text();
      const d = dlnaParseDesc(xml, loc);
      if (d) out.push(Object.assign({ location: loc }, d));
    } catch (e) {}
  }));
  return out;
}

/* 自动同步状态（持久化在 config.upAutoSync，后台可开关/调间隔） */
function upAutoSyncState() {
  if (!config.upAutoSync || typeof config.upAutoSync !== 'object') config.upAutoSync = { enabled: false, intervalMin: 60, lastRun: 0, lastOk: null, lastMsg: '' };
  return config.upAutoSync;
}
async function upAutoSyncTick(reason) {
  const st = upAutoSyncState();
  const r = await syncUpstreamLines();
  st.lastRun = Date.now();
  st.lastOk = !!r.ok;
  st.lastMsg = r.ok ? ('已更新 ' + ((r.list || []).length) + ' 条线路') : (r.error || '失败');
  saveConfig();
  if (r.ok) log('info', 'sys', '上游线路自动同步(' + reason + ')：' + st.lastMsg);
  else log('warn', 'sys', '上游线路自动同步(' + reason + ')失败：' + st.lastMsg);
  return r;
}
/* 每分钟巡检一次是否到期（间隔下限 5 分钟，防误配打爆上游） */
setInterval(() => {
  try {
    const st = upAutoSyncState();
    if (!st.enabled) return;
    const iv = Math.max(5, parseInt(st.intervalMin, 10) || 60) * 60000;
    if (st.lastRun && Date.now() - st.lastRun < iv) return;
    upAutoSyncTick('定时');
  } catch (e) {}
}, 60000);

/* ---------- v1.5.23：IPTV 分组自动刷新（后台开关 + 自定义间隔，到点自动获取分组并保存 groupStats） ---------- */
function iptvGroupAutoState() {
  if (!config.iptv) config.iptv = {};
  if (!config.iptv.groupAuto || typeof config.iptv.groupAuto !== 'object') config.iptv.groupAuto = { enabled: false, intervalMin: 60, lastRun: 0, lastOk: null, lastMsg: '' };
  const g = config.iptv.groupAuto;
  if (typeof g.enabled !== 'boolean') g.enabled = false;
  if (!Number.isFinite(g.intervalMin) || g.intervalMin <= 0) g.intervalMin = 60;
  return g;
}
function iptvManualGroupsServer() {
  const out = [];
  (config.iptv.sources || []).forEach(s => { const g = String((s && s.group) || '').trim(); if (g && out.indexOf(g) < 0) out.push(g); });
  return out;
}
async function iptvGroupAutoTick(reason) {
  const st = iptvGroupAutoState();
  const conf = config.iptv || {};
  let srcs = (conf.sources || []).filter(s => s.enabled !== false && (s.url || s.inline))
    .map((s, i) => ({ id: (s && s.id) || ('s' + (i + 1)), name: (s && s.name) || ('源' + (i + 1)), url: String((s && s.url) || '').trim(), inline: (s && s.inline) || '', group: String((s && s.group) || '').trim() }));
  if (!srcs.length && conf.m3uUrl) srcs = [{ id: 's1', name: '默认源', url: conf.m3uUrl }];
  const groups = new Map();
  let total = 0, okAny = false;
  for (const s of srcs) {
    try {
      const ch = s.url ? await iptvChannels(s) : parseM3U(s.inline);
      if (!ch.length) continue;
      okAny = true; total += ch.length;
      if (s.group) groups.set(s.group, (groups.get(s.group) || 0) + ch.length);
      else for (const c of ch) groups.set(c.group, (groups.get(c.group) || 0) + 1);
    } catch (e) {}
  }
  const gs = Array.from(groups.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  iptvManualGroupsServer().forEach(n => { if (!gs.some(g => g.name === n)) gs.push({ name: n, count: 0 }); });
  config.iptv.groupStats = gs.slice(0, 100);
  st.lastRun = Date.now();
  st.lastOk = okAny;
  st.lastMsg = okAny ? ('已更新 ' + gs.length + ' 个分组 / ' + total + ' 频道') : '无可用源';
  saveConfig();
  if (okAny) log('info', 'sys', 'IPTV 分组自动刷新(' + reason + ')：' + st.lastMsg);
  else log('warn', 'sys', 'IPTV 分组自动刷新(' + reason + ')失败：' + st.lastMsg);
  return { ok: okAny, groups: gs, total };
}
iptvGroupAutoState();   /* 启动时确保结构存在 */
/* 每分钟巡检是否到期（间隔下限 5 分钟，防误配打爆上游） */
setInterval(() => {
  try {
    const st = iptvGroupAutoState();
    if (!st.enabled) return;
    const iv = Math.max(5, parseInt(st.intervalMin, 10) || 60) * 60000;
    if (st.lastRun && Date.now() - st.lastRun < iv) return;
    iptvGroupAutoTick('定时');
  } catch (e) {}
}, 60000);

/* ---------- v60：采集站自动获取（每天一次，持久化在 config.collectAuto） ---------- */
function collectAutoState() {
  if (!config.collectAuto || typeof config.collectAuto !== 'object') config.collectAuto = { enabled: false, lastRun: 0, lastMsg: '' };
  return config.collectAuto;
}
let collectAutoRunning = false;
async function collectAutoTick() {
  if (collectAutoRunning) return;
  collectAutoRunning = true;
  try {
    let ups = (config.upstreamCollectLines || []).slice();
    if (!ups.length) { const s = await syncUpstreamLines(); if (!s || !s.ok) return; ups = (config.upstreamCollectLines || []).slice(); }
    const seen = {}, cands = [];
    for (const e of ups) for (const api of collectCandidatesFromUrl(e.url || '')) {
      if (seen[api]) continue; seen[api] = 1;
      cands.push({ name: String(e.label || '').replace(/资源$/, '') || '未命名', api });
    }
    const have = {};
    (config.collectList || []).forEach(c => { have[String(c.api || '').replace(/\/+$/, '').toLowerCase()] = 1; });
    const todo = cands.filter(c => !have[c.api.toLowerCase()]);
    if (!todo.length) return;
    const rs = await probeMany(todo.map(c => c.api), 5000, 12);
    const byName = {}, added = [];
    todo.forEach((c, i) => { const r = rs[i]; if (r && r.ok && !byName[c.name]) { byName[c.name] = 1; added.push(c); } });
    const st = collectAutoState();
    st.lastRun = Date.now();
    if (added.length) {
      config.collectList = config.collectList || [];
      added.forEach(a => { const ns = { id: uid(), name: a.name, api: a.api }; config.collectList.push(ns); autoColAppend(ns, false); });
      st.lastMsg = '新增 ' + added.length + ' 个';
      log('info', 'sys', '采集站自动获取(定时)：探测 ' + todo.length + ' 个候选，' + st.lastMsg);
    } else { st.lastMsg = '探测 ' + todo.length + ' 个，0 通过'; }
    saveConfig();
  } catch (e) {
    try { log('warn', 'sys', '采集站自动获取(定时)异常：' + (e.message || e)); } catch (x) {}
  } finally { collectAutoRunning = false; }
}
/* 每 30 分钟检查一次，距上次超过 24 小时才真正跑（避开夜间上游抖动集中打爆） */
setInterval(() => {
  try {
    const st = collectAutoState();
    if (!st.enabled) return;
    if (st.lastRun && Date.now() - st.lastRun < 86400000) return;
    collectAutoTick();
  } catch (e) {}
}, 1800000);

/* resolve-line 凭证转正：按 ticket 缓存 10 分钟 + 失败重试一次（上游易限流/抖动，成功返回 201） */
const rlCache = new Map();
const rlNeg = new Map();   /* v55：失败负缓存——上游 404（ticket 过期/资源没了）60s 内不再重打，
                              否则 debug=1 的预热每次都把 8 条过期 ticket 重打一遍，面板打开被拖慢 5s+ */
async function upResolveLine(ticket) {
  const hit = rlCache.get(ticket);
  if (hit && Date.now() - hit.t < 600000) return hit.j;
  const neg = rlNeg.get(ticket);
  if (neg && Date.now() - neg.t < 60000) { const e = new Error('resolve-line 404(cached)'); e.status = neg.status; throw e; }
  let lastErr = null;
  for (let a = 0; a < 2; a++) {
    try { const j = await upJson('/v1/playback/resolve-line', 'view=compact', 1, 'POST', { ticket }); rlCache.set(ticket, { t: Date.now(), j }); rlNeg.delete(ticket); return j; }
    catch (e) {
      lastErr = e;
      /* 404/410（ticket 过期/资源下架）重试没意义，直接负缓存 */
      if (e.status === 404 || e.status === 410) { rlNeg.set(ticket, { t: Date.now(), status: e.status }); break; }
    }
    await new Promise(r => setTimeout(r, 450));
  }
  throw lastErr || new Error('resolve-line failed');
}

/* ---------- 线路体检：直链探测 Content-Type，非视频自动顺延 ---------- */
const ctCache = new Map();
async function lineIsPlayable(url) {
  const u0 = String(url || '');
  if (!u0) return false;
  if (/\.m3u8(\?|$)/i.test(u0) || u0.indexOf('/hls') >= 0) return true;   /* m3u8 直接放行 */
  /* v53：上游明确标记 mp4 的直链免探测（mime_type=video_mp4）。
     以前对 mp4 也发 Range 探测，冷链路白等 0.3~0.5s；image/jpeg 假链接都出现在 m3u8 线，mp4 不受影响 */
  if (/mime_type=video_mp4/i.test(u0) || /\.(mp4|m4v|mov)(\?|$)/i.test(u0)) return true;
  const key = u0.slice(0, 220);
  if (ctCache.has(key)) return ctCache.get(key);
  let ok = true;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, 6000);
    const r = await fetch(u0, {
      method: 'GET', signal: ac.signal,
      headers: { 'Range': 'bytes=0-1', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': '*/*' }
    });
    clearTimeout(timer);
    try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
    const ct = String((r.headers && r.headers.get) ? (r.headers.get('content-type') || '') : '').toLowerCase();
    ok = r.status < 400 && (ct === '' || /^(video|audio)\//.test(ct) || /mpegurl/.test(ct)
         || /octet-stream/.test(ct) || /\/mp4|\/webm|\/mpeg|\/x-flv/.test(ct));
    if (!ok) log('warn', 'play', '线路体检不合格(' + (ct || 'no-ct') + ' status=' + r.status + ') → ' + u0.slice(0, 110));
  } catch (e) { ok = true; }   /* 探测本身失败不阻断，交给播放器尝试 */
  if (ctCache.size > 400) ctCache.clear();
  ctCache.set(key, ok);
  return ok;
}

/* ---------- TMDB ---------- */
const cache = new Map(); // key -> {t, data}
/* 磁盘持久缓存：重启容器/首次部署后依然秒开 */
try {
  const persisted = JSON.parse(fs.readFileSync(jp('tmdb-cache.json'), 'utf8'));
  for (const k in persisted) cache.set(k, persisted[k]);
  console.log('[cache] 已载入 TMDB 缓存 ' + Object.keys(persisted).length + ' 条');
} catch (e) {}
let _cacheSaveTimer = null;
function cachePersist() {
  clearTimeout(_cacheSaveTimer);
  _cacheSaveTimer = setTimeout(() => {
    const o = {};
    for (const [k, v] of cache) o[k] = v;
    save('tmdb-cache.json', o);
  }, 800);
}
/* TMDB 直连兜底：本网络 IPv6 到 CloudFront 可达而 IPv4 国际受限，Node fetch 默认顺序
   在并发下容易挑中挂起的地址（undici connectTimeout 恰好 10s）。这里用 node:https 强制 family=6，
   作为 global fetch 失败后的确定性通道。 */
const TMDB_NEG = new Map();
/* v1.5.48：后台改 TMDB 反代地址后清缓存，让新基址立刻生效 */
function TMDB_CACHE_CLEAR() { try { cache.clear(); TMDB_NEG.clear(); } catch (e) {} }
/* 出网代理候选（本机/局域网代理端口）。config.outProxy 可在后台覆盖，格式 host:port */
function proxyList() {
  const out = [];

  const pick = x => {
    const m = String(x || '').match(/^([a-zA-Z0-9.\-]+):(\d{2,5})$/);
    if (m && !out.some(o => o.host === m[1] && o.port === +m[2])) out.push({ host: m[1], port: +m[2] });
  };
  pick(config.outProxy);
  pick(process.env.OUT_PROXY);
  return out;
}
/* 经代理的 HTTPS CONNECT 隧道：直连抖动/被墙时的备选通道。
   没配代理（config.outProxy / 环境变量 OUT_PROXY 都为空）就直接失败，由调用方回落直连 */
function tmdbViaProxy(uStr, attempt, hdrs) {
  const cands = proxyList();
  if (!cands.length) return Promise.reject(new Error('no proxy configured'));
  const use = cands[((2 - attempt) % cands.length + cands.length) % cands.length];   // 第一次用首个候选
  return new Promise((resolve, reject) => {
    const u = new URL(uStr);
    const rq0 = http.request({ host: use.host, port: use.port, method: 'CONNECT', path: u.hostname + ':443', timeout: 8000 });
    rq0.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return reject(new Error('proxy connect ' + res.statusCode)); }
      const rq = https.request(u, {
        method: 'GET',
        createConnection: () => require('tls').connect({ socket, servername: u.hostname }),
        headers: hdrs || { 'Authorization': 'Bearer ' + tmdbToken(), 'accept': 'application/json' },
        timeout: 12000
      }, rs => {
        let b = '';
        rs.on('data', c => { b += c; });
        rs.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
      });
      rq.on('timeout', () => rq.destroy(new Error('proxy tls timeout')));
      rq.on('error', reject);
      rq.end();
    });
    rq0.on('timeout', () => rq0.destroy(new Error('proxy connect timeout')));
    rq0.on('error', reject);
    rq0.end();
  }).catch(e => { if (attempt > 0) return tmdbViaProxy(uStr, attempt - 1, hdrs); throw e; });
}
function tmdbDirect6(uStr, hdrs) {
  return new Promise((resolve, reject) => {
    const u = new URL(uStr);
    const mod = u.protocol === 'http:' ? require('http') : require('https');
    const rq = mod.request(u, {
      method: 'GET', family: 6, timeout: 12000,
      headers: hdrs || { 'Authorization': 'Bearer ' + tmdbToken(), 'accept': 'application/json' }
    }, rs => {
      let b = '';
      rs.on('data', c => { b += c; });
      rs.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    rq.on('timeout', () => rq.destroy(new Error('direct6 timeout')));
    rq.on('error', reject);
    rq.end();
  });
}
async function tmdbFetch(p, params, ttl) {
  params = Object.assign({ language: 'zh-CN' }, params || {});
  if (config.tmdbRegion) params.region = config.tmdbRegion;   // 内容地区（默认 CN）
  /* 关键：TMDB 的 region 只对 movie 类请求生效，/discover/tv 会忽略 → TV 内容国内化必须用
     with_original_language=zh（追剧日历/热门剧集等）。已显式指定语言（如日语动画 ja）的请求不覆盖 */
  if (p.indexOf('/discover/tv') === 0 && !params.with_original_language) params.with_original_language = 'zh';
  const key = p + '|' + JSON.stringify(params);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < (ttl || 1800000)) return hit.data;
  const neg = TMDB_NEG.get(key);
  if (neg && Date.now() - neg < 60000) { if (hit) return hit.data; throw new Error('tmdb 负缓存中'); }
  const u = new URL(tmdbApiBase() + p);
  for (const k in params) u.searchParams.set(k, params[k]);
  const uStr = u.toString();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  let data = null;
  try {
    const r = await fetch(uStr, {
      headers: { 'Authorization': 'Bearer ' + tmdbToken(), 'accept': 'application/json' },
      signal: ctrl.signal
    });
    data = await r.json();
    /* success===false 是 TMDB 的错误响应体（401 无效 key / 404 等）——绝不能当有效数据写进缓存，
       否则错误体会顶掉原本的好缓存，榜单整列消失 */
    if (!data || data.success === false || (!data.results && !data.total_results && !data.id)) throw new Error('tmdb 异常响应');
  } catch (e1) {
    /* 兜底链：mihomo 隧道 → 强制 IPv6 直连 → fetch 重试 */
    try { data = await tmdbViaProxy(uStr, 2); }   // 依次尝试代理候选
    catch (e2) {
      try { data = await tmdbDirect6(uStr); }
      catch (e3) {
        try { data = await fetch(uStr, { headers: { 'Authorization': 'Bearer ' + tmdbToken(), 'accept': 'application/json' }, signal: AbortSignal.timeout(12000) }).then(r => r.json()); }
        catch (e4) { data = null; }
      }
    }
  } finally { clearTimeout(t); }
  if (data) {
    cache.set(key, { t: Date.now(), data });
    cachePersist();
    return data;
  }
  TMDB_NEG.set(key, Date.now());
  console.error('[tmdb] 拉取失败', p);
  /* 拉取失败时回退旧缓存（哪怕过期），首页不至于空白 */
  if (hit) return hit.data;
  throw new Error('tmdb 拉取失败');
}

/* ---------- 新片预告（豆瓣「即将上映/待播」+ 真实预告片 mp4；池内每 20 分钟自动换一组 2 部；支持预约）
   为什么用豆瓣：TMDB 只给 YouTube key（国内打不开），上游 feed 没有预告片字段，
   豆瓣 rexxar 的 movie/{id}/trailers 直接给可播 mp4（video_url，播放时实时解析）。 ---------- */
let _previewMemo = { t: 0, data: null };
/* 后台「新片预告」配置：轮换间隔（分钟）+ 自定义视频源（默认关闭，开启后用站长自己填的 MP4/M3U8） */
function pvCfg() {
  const p = config.preview || {};
  return Object.assign({ rotMin: 20, custom: { enabled: false, items: [] } }, p);
}
/* 候选池：一次建好最多 6 部「有可播预告片」的，1 小时重建；buildPreview 每次按时间片从池里轮换取 2 部，
   这样不会永远固定同一部（自动轮换数据）。 */
let _previewPool = { t: 0, items: [] };
async function previewPool() {
  if (_previewPool.items.length && Date.now() - _previewPool.t < 3600e3) return _previewPool.items;
  const [mvj, tvj] = await Promise.all([
    doubanJson('movie/coming_soon?start=0&count=20', 3600e3).catch(() => null),
    doubanJson('tv/coming_soon?start=0&count=20', 3600e3).catch(() => null)
  ]);
  const pack = (d, kind) => (((d && d.subjects) || [])).filter(x => x && x.id).map(x => ({ x, kind }));
  const mv = pack(mvj, 'movie'), tv = pack(tvj, 'tv');
  /* 电影/剧集交错取候选（最多 10 部），trailers 查询**并行**——串行时首屏要等好几轮豆瓣 */
  const cand = [];
  for (let i = 0; i < Math.max(mv.length, tv.length) && cand.length < 10; i++) {
    if (mv[i]) cand.push(mv[i]);
    if (tv[i]) cand.push(tv[i]);
  }
  const trs = await Promise.all(cand.map(c => doubanJson('movie/' + String(c.x.id) + '/trailers', 3600e3).catch(() => null)));
  const items = [];
  for (let i = 0; i < cand.length && items.length < 6; i++) {
    const c = cand[i], sid = String(c.x.id);
    const list = ((trs[i] && trs[i].trailers) || []).filter(t => t && t.video_url);
    if (!list.length) continue;
    /* 优先正片预告，其次片段/特辑 */
    const pick = list.find(t => /预告/.test(String(t.title || ''))) || list[0];
    const pic = c.x.pic || {};
    items.push({
      id: 'db_' + sid, kind: c.kind, doubanId: sid,
      title: c.x.title || '',
      year: String(c.x.year || (/^\d{4}/.test(String(c.x.card_subtitle || '')) ? String(c.x.card_subtitle).slice(0, 4) : '')),
      release: String(c.x.release_date || ''),
      poster: pic.large || pic.normal || '',
      backdrop: pick.cover_url || '',
      trailerId: String(pick.id || ''),
      runtime: String(pick.runtime || ''),
      trailerTitle: String(pick.title || ''),
      subtitle: String(c.x.card_subtitle || ''),
      intro: String(c.x.intro || '').slice(0, 160)
    });
  }
  _previewPool = { t: Date.now(), items };
  return items;
}
/* 每次按「后台轮换间隔」时间片从池里取相邻 2 部 → 同一时段稳定、跨时段自动换片，不会永远固定一部；
   后台开了「自定义视频源」时直接用站长填的 MP4/M3U8（默认关闭）。 */
async function buildPreview() {
  const cfg = pvCfg();
  const rotMs = Math.max(5, Number(cfg.rotMin) || 20) * 60e3;
  const slot = Math.floor(Date.now() / rotMs);
  const cus = (cfg.custom && cfg.custom.enabled && Array.isArray(cfg.custom.items)) ? cfg.custom.items.filter(x => x && x.url) : [];
  let items = [];
  if (cus.length) {
    const n = cus.length, start = slot % n;
    const pick = n >= 2 ? [cus[start], cus[(start + 1) % n]] : [cus[0]];
    items = pick.map((x, i) => ({
      id: 'custom_' + (x.id || i), custom: true, kind: 'movie',
      title: String(x.title || '自定义预告'), year: String(x.year || ''),
      poster: String(x.poster || ''), backdrop: '', url: String(x.url || ''),
      runtime: '', subtitle: String(x.subtitle || ''), intro: ''
    }));
  } else {
    const pool = await previewPool().catch(() => []);
    if (!pool.length) return { items: [] };
    const n = pool.length, start = slot % n;
    items = n >= 2 ? [pool[start], pool[(start + 1) % n]] : [pool[0]];
  }
  /* 预约人数（全部用户合计，仅展示用） */
  const allR = Object.keys(reserves).map(k => reserves[k] || []);
  items.forEach(it => { it.reserved = allR.reduce((s, arr) => s + (arr.some(r => r && r.id === it.id) ? 1 : 0), 0); });
  return { items, customOn: !!cus.length };
}
/* ---------- 预约到片检测：定时把「已预约」的片名拿去采集站搜，搜到可播资源就标记 ready 并定向推送 ---------- */
let _reserveBusy = false;
async function reserveCheckTick() {
  if (_reserveBusy) return;
  _reserveBusy = true;
  try {
    const now = Date.now();
    const jobs = [];
    for (const uid in reserves) {
      const arr = reserves[uid] || [];
      for (const r of arr) {
        if (!r || r.ready || !r.title) continue;
        if (r.checkedAt && now - r.checkedAt < 3 * 3600e3) continue;   // 同一部 3h 内不重复查，别打爆采集站
        jobs.push({ uid, r });
      }
    }
    if (!jobs.length) return;
    for (const job of jobs.slice(0, 10)) {                            // 单轮最多 10 部
      const { uid, r } = job;
      r.checkedAt = now;
      try {
        const hits = await aggregatePlay(r.title).catch(() => []);
        const usable = (hits || []).filter(x => x && (x.sources || []).length);
        if (usable.length) {
          r.ready = { at: now, station: usable[0].station || '', name: usable[0].name || r.title };
          log('info', 'reserve', '预约影片已可播：' + r.title + ' ← ' + (usable[0].station || '?'));
          sseToUser(uid, { type: 'reserveReady', data: { id: r.id, title: r.title, year: r.year, poster: r.poster, kind: r.kind } });
        }
      } catch (e) {}
    }
    saveReserves();
  } finally { _reserveBusy = false; }
}
function startReserveTimer() {
  setTimeout(() => { reserveCheckTick().catch(() => {}); }, 90e3);
  setInterval(() => { reserveCheckTick().catch(() => {}); }, 30 * 60e3);
}

async function previewMemo() {
  /* 短缓存（2 分钟）：池已缓存 1h，这里只负责让轮换间隔/自定义开关尽快生效 */
  if (_previewMemo.data && Date.now() - _previewMemo.t < 2 * 60e3) return _previewMemo.data;
  try { _previewMemo.data = await buildPreview(); _previewMemo.t = Date.now(); }
  catch (e) { if (!_previewMemo.data) _previewMemo.data = { items: [] }; }
  return _previewMemo.data;
}

/* v41.4：RECENT_FLOOR/RECENT_CEIL 把栏目锁在 [今年-2年, 明年末] 区间 ——
   既剔除 2018/2023 等老剧，也挡掉 TMDB 里「100 Years 2099 / 2040」这类离谱未来日期（否则按日期降序会浮到最顶）；
   各 discover 栏目统一按 首播/上映日期 降序 排到最前（用户要求：所有页面按最新年份日期排序） */
const RECENT_FLOOR = (new Date().getFullYear() - 2) + '-01-01';
const RECENT_CEIL = (new Date().getFullYear()) + '-12-31';
const COLS = {
  /* v41.2：原 trending 全球榜不支持 region，改为「国内热门」discover/tv（tmdbFetch 自动注入 region=CN）。
     旧首页配置里的 trending 栏目键名不变，自动变国内热门，无需改后台栏目配置 */
  /* v41.3：/tv/* 列表端点（popular/top_rated/on_the_air）不支持任何内容过滤参数，全是全球榜 →
     改为 /discover/tv（tmdbFetch 自动注入 with_original_language=zh），热门/高分/新上线全部国内化 */
  /* v41.4：全部改为按 首播/上映日期降序 + 最近 2 年地板 + 明年末上界，最新内容排到最前且无离谱未来片 */
  trending: { path: '/discover/tv', params: { sort_by: 'first_air_date.desc', 'first_air_date.gte': RECENT_FLOOR, 'first_air_date.lte': RECENT_CEIL }, label: '国内热门', media: () => 'tv' },
  movie_popular: { path: '/discover/movie', params: { sort_by: 'primary_release_date.desc', 'primary_release_date.gte': RECENT_FLOOR, 'primary_release_date.lte': RECENT_CEIL }, label: '热门电影', media: () => 'movie' },
  tv_popular: { path: '/discover/tv', params: { sort_by: 'first_air_date.desc', 'vote_count.gte': 5, 'first_air_date.gte': RECENT_FLOOR, 'first_air_date.lte': RECENT_CEIL }, label: '热门剧集', media: () => 'tv' },
  movie_top: { path: '/discover/movie', params: { sort_by: 'vote_average.desc', 'vote_count.gte': 100, 'primary_release_date.gte': RECENT_FLOOR, 'primary_release_date.lte': RECENT_CEIL }, label: '高分电影', media: () => 'movie' },
  tv_top: { path: '/discover/tv', params: { sort_by: 'vote_average.desc', 'vote_count.gte': 100, 'first_air_date.gte': RECENT_FLOOR, 'first_air_date.lte': RECENT_CEIL }, label: '高分剧集', media: () => 'tv' },
  movie_now: { path: '/movie/now_playing', label: '正在热映', media: () => 'movie' },
  tv_air: { path: '/discover/tv', params: { sort_by: 'first_air_date.desc', 'vote_count.gte': 5, 'first_air_date.lte': RECENT_CEIL }, label: '即将上线', media: () => 'tv' },
  zh_tv_hot: { path: '/discover/tv', params: { with_original_language: 'zh', sort_by: 'first_air_date.desc', 'vote_count.gte': 20, 'first_air_date.gte': RECENT_FLOOR, 'first_air_date.lte': RECENT_CEIL }, label: '华语热播剧', media: () => 'tv' },
  zh_movie_hot: { path: '/discover/movie', params: { with_original_language: 'zh', sort_by: 'primary_release_date.desc', 'vote_count.gte': 20, 'primary_release_date.gte': RECENT_FLOOR, 'primary_release_date.lte': RECENT_CEIL }, label: '华语热门电影', media: () => 'movie' }
};
normalizeConfig(); /* COLS 已定义，此处安全调用 */
/* v73：启动时把历史遗留的采集站地址规范化一遍。
   之前没有校验，有人把「光秃秃的域名」存进去了（如 https://<某资源站域名>），
   列表请求打到域名根 → 返回 HTML 而不是 JSON → 解析失败 → 首页空、点进去「暂无分集」。
   这里只做「能修的修」，修不了的（m3u8 直链等）原样保留，由保存时拦下，不静默删用户数据。 */
(function normalizeCollectList() {
  const list = config.collectList;
  if (!Array.isArray(list) || !list.length) return;
  let dirty = false;
  for (const c of list) {
    if (!c || !c.api) continue;
    if (c.strm) continue;
    const na = normalizeCollectApi(c.api);
    if (na.error || !na.api || na.api === c.api) continue;
    log('info', 'sys', '采集站地址自动修正: ' + c.name + '  ' + c.api + ' → ' + na.api);
    c.api = na.api;
    dirty = true;
  }
  if (dirty) saveConfig();
})();
/* v2：首页栏目升级为国内外混合（只迁移一次） */
if (config.cfgVer !== 2) {
  config.cfgVer = 2;
  const curCols = (config.home && config.home.columns) || [];
  const hasZh = curCols.some(c => c.key === 'zh_tv_hot' || c.key === 'zh_movie_hot');
  /* 分发版：新装实例（columns 为空）不注入任何 TMDB 栏目 —— 那时还没人配 TMDB 凭据，
     塞一堆必然拉不动的栏目只会让首页空白。空着，等站长自己加采集站/加栏目 */
  if (!hasZh && curCols.length) {
    config.home.columns = [
      { type: 'tmdb', key: 'trending', label: '本周热门' },
      { type: 'tmdb', key: 'zh_tv_hot', label: '华语热播剧' },
      { type: 'tmdb', key: 'zh_movie_hot', label: '华语热门电影' },
      { type: 'tmdb', key: 'tv_popular', label: '热门剧集' },
      { type: 'tmdb', key: 'movie_popular', label: '热门电影' },
      { type: 'tmdb', key: 'movie_now', label: '正在热映' }
    ];
  }
  saveConfig();
  console.log('[migrate] 首页栏目已升级 v2（含华语内容）');
}
/* v3：上游资源库配置字段补齐（仅补结构，绝不填值） */
if (config.cfgVer < 3) {
  config.cfgVer = 3;
  /* 脱敏：绝不往配置里塞任何上游地址/密钥/Cookie。留空 = 拿到的是空壳，
     必须站长自己在后台「上游接入」页填（一实例一号，禁止共用） */
  if (!config.upstream) config.upstream = { base: '', key: '', cookie: '', mirrors: [] };
  saveConfig();
  console.log('[migrate] 上游资源库字段已补齐 v3（地址/密钥留空，需站长自行填写）');
}



/* ---------- v1.5.41：Emby / Jellyfin 媒体库客户端（dian115 生成的 strm 库入口） ----------
   背景：用户的网盘影视（115/夸克/百度）由 dian115 / SmartStrm 等工具生成 .strm 文件
   （内容即网盘直链 URL），飞牛 Emby 扫描这些 strm 文件夹建库。播放器连接 Emby 地址 +
   API Key 即可看到影视信息，播放时 Emby 返回 strm 内的直链，播放器直连网盘秒播。
   AIStream 在这里当「Emby 客户端」：拉媒体库/海报/搜索，播放时拿直链直连，不做代拉网关。 */
if (!config.emby || typeof config.emby !== 'object') config.emby = {};
{
  const e = config.emby;
  e.enabled = !!e.enabled;
  e.url = String(e.url || 'http://192.168.2.225:8096').trim().replace(/\/+$/, '');
  e.apiKey = String(e.apiKey || '').trim();
  e.name = String(e.name || '').trim() || 'Emby 媒体库';
  if (!Array.isArray(e.libraries)) e.libraries = [];
}


/* ---------- 广告过滤配置默认值 ---------- */
if (!config.adFilter || typeof config.adFilter !== 'object') config.adFilter = {};
config.adFilter.enabled = config.adFilter.enabled !== false;   // 默认开启
config.adFilter.tsProxy = !!config.adFilter.tsProxy;            // 切片代理回退（占上行），默认关
if (!Array.isArray(config.adFilter.blacklist)) config.adFilter.blacklist = [];
/* 公告兜底：mode=maintenance 为强制维护公告（前台无法关闭、刷新也弹）；「当天不再弹」由前台 localStorage 控制，后台不存储 */
if (!config.announcement || typeof config.announcement !== 'object') config.announcement = {};
config.announcement = Object.assign({ enabled: false, title: '', content: '', mode: 'normal' }, config.announcement);
/* 广播兜底：enabled 独立开关；count 连续推送次数；intervalUnit/h interval 间隔（秒/分/时） */
if (!config.broadcast || typeof config.broadcast !== 'object') config.broadcast = {};
config.broadcast = Object.assign({ enabled: false, title: '', content: '', count: 1, intervalUnit: 'h', interval: 1 }, config.broadcast);
config.broadcast.count = Math.max(1, Math.min(50, parseInt(config.broadcast.count, 10) || 1));
config.broadcast.interval = Math.max(1, Math.min(1440, parseInt(config.broadcast.interval, 10) || 1));
if (!['s', 'm', 'h'].includes(config.broadcast.intervalUnit)) config.broadcast.intervalUnit = 'h';
/* 内容地区：默认 CN，注入到所有 TMDB 请求（popular/now_playing/airing_today/discover 支持 region；trending 忽略该参数无碍） */
if (!config.tmdbRegion || typeof config.tmdbRegion !== 'string') config.tmdbRegion = 'CN';
saveConfig();

/* ================= m3u8 广告过滤 =================
   设计：代理只改写 m3u8 清单、删除插播广告切片；切片 URL 保持采集站绝对直链，
   浏览器直连源站（不占家庭上行）。算法以「跨域/可疑后缀」为主、组内时长异常为辅，
   并带熔断，避免误删正片。 */
const AD_CACHE = new Map();                 // 指纹|url|token -> {t, text}
const AD_CACHE_TTL = 90000;   /* v52: 30s→90s，换线切回来时清单直接命中缓存（VOD 清单短时不变） */
const SUSPECT_TLDS = ['vip','bet','top','xyz','cc','icu','fun','shop','live','link','click','monster','rest','pro','work','lol','wang','ren','club','date','racing','stream','info','biz'];
/* v1.5.13：内置广告域名黑名单（段级生效，不依赖 #EXT-X-DISCONTINUITY）。
   针对 dytt 等 ppvod 系把博彩/赌博广告直接拼进「无断点」清单的情况——整份被并成一组，
   组级规则全部失效，广告原样放行。这里把已知广告域名（如 澳門新葡京 449955.com）直接删段。
   用户还可在 /api/config 的 adFilter.blacklist 里追加，二者合并生效。 */
const BUILTIN_AD_HOSTS = ['449955.com'];

function regDomain(host) {
  if (!host) return '';
  host = String(host).toLowerCase();
  const p = host.split('.');
  if (p.length <= 2) return host;
  const multi = ['com.cn','net.cn','org.cn','gov.cn','edu.cn','co.uk','org.uk','com.au','co.jp','com.hk','com.tw','or.jp'];
  if (multi.includes(p.slice(-3).join('.'))) return p.slice(-3).join('.');
  return p.slice(-2).join('.');
}
function isPrivateHost(host) {
  if (!host) return true;
  host = String(host).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  /* v1.5.12：修掉重复捕获组导致的段错位（详见 isSafeFetchHost 的注释）——
     旧写法下 192.168.x.x / 172.16-31.x.x 全部被误判为「非私有」，等于没拦。 */
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = [+m[1], +m[2], +m[3], +m[4]];
    if (a.some(x => !(x >= 0 && x <= 255))) return true;   // 非法 IPv4 文本，保守按私有处理
    if (a[0] === 127 || a[0] === 0) return true;
    if (a[0] === 10) return true;
    if (a[0] === 169 && a[1] === 254) return true;
    if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return true;
    if (a[0] === 192 && a[1] === 168) return true;
    if (a[0] >= 224) return true;   /* 组播 / 保留段 */
  }
  return false;
}
function absUrl(u, base) {
  if (/^https?:\/\//i.test(u)) return u;
  try { return new URL(u, base).href; } catch (e) { return u; }
}
/* ---------- v1.5.12 安全加固：外链抓取白名单 ----------
   本站多个接口会按用户给的 URL 去外网取内容（图片代理 / m3u8 过滤 / 切片代理），
   这类接口天然是 SSRF 面。统一收口到这一处判定，别再各写各的零散正则
   （/api/dimg 旧正则就漏了 169.254 —— 云元数据地址，实测免登录接口能真的打过去）。
   覆盖：非 http(s)、localhost、127/8、0/8、10/8、169.254/16（云元数据）、
   172.16-31、192.168/16、IPv6 环回 ::1 / [::1]、以及 169.254 之外的链路本地段。 */
function isSafeFetchHost(host) {
  if (!host) return false;
  let h = String(host).toLowerCase().trim();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);   // IPv6 字面量去方括号
  if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:1') return false;   // IPv6 环回
  if (h.endsWith('.localhost') || h === 'localhost') return false;
  if (/^::ffff:(\d+\.\d+\.\d+\.\d+)$/.test(h)) h = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)[1];  // IPv4 映射地址
  /* ⚠️ 必须写四段独立捕获组：写成 (\d{1,3})(?:\.(\d{1,3})){3} 时，重复组只保留最后一次匹配，
     第二段以后全错位（192.168.1.1 会被解析成 192.1.NaN.NaN）→ 内网判定形同虚设。
     本站原 isPrivateHost 就是这个 bug：192.168 段与 172.16-31 段从来没被拦住过。 */
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = [+m[1], +m[2], +m[3], +m[4]];
    if (a.some(x => !(x >= 0 && x <= 255))) return false;   // 非法段（如 999）一律拒
    if (a[0] === 0 || a[0] === 127 || a[0] === 10) return false;
    if (a[0] === 169 && a[1] === 254) return false;               // 云元数据（AWS/GCP/阿里云…）
    if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return false;
    if (a[0] === 192 && a[1] === 168) return false;
    if (a[0] >= 224) return false;                                 // 组播 / 保留
  }
  return true;
}
function isSafeFetchUrl(u) {
  if (!/^https?:\/\//i.test(String(u || ''))) return false;
  try { return isSafeFetchHost(new URL(u).hostname); } catch (e) { return false; }
}
/* 手跟重定向（最多 3 跳，每跳都重新过一遍白名单）。
   Node fetch 默认 redirect:'follow' —— 直接用的话，攻击者拿一个外网地址 302 到
   127.0.0.1 / 169.254.169.254 就能绕过所有主机黑名单，所以必须自己逐跳校验。 */
async function fetchGuarded(url, opts, hops) {
  if ((hops || 0) > 3) throw new Error('重定向次数过多');
  if (!isSafeFetchUrl(url)) throw new Error('目标地址不在允许范围内');
  const r = await fetch(url, Object.assign({}, opts || {}, { redirect: 'manual' }));
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get('location');
    if (!loc) return r;
    return fetchGuarded(new URL(loc, url).href, opts, (hops || 0) + 1);
  }
  return r;
}
async function fetchText(url, timeout = 12000, depth = 0) {
  if (depth > 6) throw new Error('too many redirects');
  if (!/^https?:\/\//i.test(url) || isPrivateHost(new URL(url).host)) throw new Error('blocked url');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Referer': url } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) return await fetchText(new URL(r.headers.get('location'), url).href, timeout, depth + 1);
    if (!r.ok) throw new Error('upstream ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}
function parseSegs(lines, base) {
  const segs = []; let disc = false, discLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (ln.startsWith('#EXT-X-DISCONTINUITY')) { disc = true; discLine = i; continue; }
    if (ln.startsWith('#EXTINF:')) {
      const m = ln.match(/#EXTINF:([\d.]+)/);
      const dur = m ? parseFloat(m[1]) : 0;
      let u = '';
      for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim().startsWith('#')) { u = lines[j].trim(); break; } }
      if (u) segs.push({ dur, url: absUrl(u, base), disc, discLine, li: i });
      disc = false; discLine = -1;
    }
  }
  return segs;
}
/* 广告分析报告写入日志（同源节流，避免刷屏；便于事后总结广告特征/改进规则） */
const AD_LOG_THROTTLE = new Map();
function logAdAnalyze(rawHost, a) {
  try {
    const host = regDomain(rawHost);
    const now = Date.now();
    const last = AD_LOG_THROTTLE.get(host) || 0;
    if (now - last < 15 * 60 * 1000) return;   // 同源每 15 分钟最多记一次
    AD_LOG_THROTTLE.set(host, now);
    const discPct = (a.discRatio * 100).toFixed(1);
    const summary = `切片${a.total} 断点${a.discMarkers}(${discPct}%) 主域=${a.mainRD} 中位时长=${a.med}s 时长极差=${a.minDur}~${a.maxDur}s 有差异=${a.variety}`
      + ` 拦截=${a.blocked}(跨域${a.reasons.crossDomain}/长异常${a.reasons.durLong}/短异常${a.reasons.durShort}/断点插播${a.reasons.discAd}/CUE${a.reasons.cue}/黑名单${a.reasons.blacklist}) 熔断=${a.tripped} CUE广告段=${a.cueAd}`;
    log('info', 'ad-analyze', `[${rawHost}] ${summary}`, JSON.stringify(a));
  } catch (e) {}
}
/* 纯分析（不改写清单）：返回插播广告统计 + 各插播块的时间点，供选线标注 / 后台预览 / 播放日志复用。
   断点插播识别 = 该组以 #EXT-X-DISCONTINUITY 起头 + 整块时长 < 最长正片段的 15% + 绝对 <90s + ≤30 片。 */
function analyzeMedia(text, base, cfg) {
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
  const segs = parseSegs(lines, base);
  const reasons = { crossDomain: 0, durLong: 0, durShort: 0, cue: 0, blacklist: 0, discAd: 0 };
  if (segs.length < 8) return { unchanged: true, lines, segs, reasons, blocked: 0, adBlocks: [], adLine: new Set(), discMarkers: 0, tripped: false, total: segs.length };
  /* 主域：优先用切片注册域的众数（正片通常占多数），比照抄清单自身域名更鲁棒
     —— 有些源清单在 A 域而切片全在 B 域，此时拿清单域当主域会把正片全判成跨域。
     众数不够显著（<30%）说明切片域名很分散（多 CDN），回落到清单域名。 */
  const rdCount = new Map();
  for (const s of segs) { const rd = regDomain(new URL(s.url).host); if (rd) rdCount.set(rd, (rdCount.get(rd) || 0) + 1); }
  let mainRD = regDomain(new URL(base).host), topN = 0;
  for (const [rd, n] of rdCount) { if (n > topN) { topN = n; mainRD = rd; } }
  if (topN < segs.length * 0.3) mainRD = regDomain(new URL(base).host);
  const durs = segs.map(s => s.dur).filter(d => d > 0).sort((a, b) => a - b);
  const med = durs[Math.floor(durs.length / 2)] || 0;
  const minDur = durs.length ? durs[0] : 0, maxDur = durs.length ? durs[durs.length - 1] : 0;
  /* 时长有显著差异（极差>1.8倍）才启用「短时广告块」判定：
     否则整源都是 2s 这种同质拼接源（如哆啦A梦），短时块会和正片无法区分 → 不误杀，留给整线拉黑 */
  const variety = med > 0 && maxDur > minDur * 1.8;
  /* EXT-X-CUE-OUT / CUE-IN 精确广告段标记（上游显式标了广告区间） */
  const cueAd = new Set(); let inAd = false;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (/^#EXT-X-CUE-OUT/i.test(ln)) inAd = true;
    else if (/^#EXT-X-CUE-IN/i.test(ln)) inAd = false;
    else if (ln.startsWith('#EXTINF:')) {
      if (inAd) { for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim().startsWith('#')) { cueAd.add(j); break; } } }
    }
  }
  /* 累计起始秒，用于插播块定位（供后台预览/播放日志标注广告出现的时间点） */
  let acc = 0;
  for (const s of segs) { s.startSec = acc; acc += s.dur; }
  const groups = []; let g = [];
  for (const s of segs) { if (s.disc && g.length) { groups.push(g); g = []; } g.push(s); }
  if (g.length) groups.push(g);
  const bl = (cfg.blacklist || []).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const adLine = new Set(); let blocked = 0;
  const mark = (grp) => { for (const s of grp) { if (!adLine.has(s.li)) { adLine.add(s.li); blocked++; } if (s.discLine >= 0) adLine.add(s.discLine); } };
  /* 断点插播广告的时长上限基准：旧版用「最长组 × 15%」，但 dytt 等源把每条切片都打上
     #EXT-X-DISCONTINUITY（逐块边界，非广告边界），整份被切成 ~20s 的等长组——最长组 ×15%
     会把所有正常块都判成「短广告」，误删 90% 内容触发熔断、整份原样放行（真广告反而没拦）。
     改用以「组时长中位数」为基准（代表典型内容块大小），广告块明显短于中位数才判广告，
     既不会误伤正常块、也不会触发熔断。 */
  const groupDurs = groups.map(gp => gp.reduce((a, b) => a + b.dur, 0));
  const maxGroupDur = groupDurs.length ? Math.max(0, ...groupDurs) : 0;
  const medianGroupDur = groupDurs.length ? groupDurs.slice().sort((a, b) => a - b)[Math.floor(groupDurs.length / 2)] : 0;
  const adBlocks = [];
  for (const grp of groups) {
    const rds = [...new Set(grp.map(s => regDomain(new URL(s.url).host)))];
    const suspect = rds.some(rd => rd && rd !== mainRD && SUSPECT_TLDS.includes(rd.split('.').pop()));
    const gt = grp.reduce((a, b) => a + b.dur, 0);
    const gavg = gt / grp.length;
    /* 长异常：单组总时长远超正片中位（典型整段长广告） */
    const durLong = med > 0 && gavg > med * 3 && gt >= 8 && gt <= 180 && grp.length < 10;
    /* 短异常：同源、时长明显短于正片、且夹在断点之间的小段（典型 2s 填充广告），
       仅在「源有时长差异」时启用，避免同质源误杀 */
    const durShort = variety && gavg < med * 0.6 && grp.length >= 2 && grp.length <= 14;
    const hasCue = grp.some(s => cueAd.has(s.li));
    const blHit = grp.some(s => bl.some(b => { const h = new URL(s.url).host.toLowerCase(); return h === b || h.endsWith('.' + b) || regDomain(h) === b; }));
    /* ★ 断点插播广告（ts 片段级，HLS 通用信号）：必以 #EXT-X-DISCONTINUITY 起头（广告边界），
       且整块时长明显短于典型内容块（< 组时长中位数的 80%）、绝对 <90s、≤30 片。
       实测 dytt「富闺可期」：4:57 处插播块约 14s+5s 两段（组时长中位数约 20s，远小于正常块），
       旧版 maxGroupDur×15% 阈值会误伤全部正常块触发熔断；改中位数基准后精准命中这两段。 */
    const discAd = !!grp.length && grp[0].disc && gt > 0 && gt < 90 && grp.length <= 30 && gt < medianGroupDur * 0.8;
    if (blHit) { mark(grp); reasons.blacklist += grp.length; }
    else if (suspect) { mark(grp); reasons.crossDomain += grp.length; }
    else if (durLong) { mark(grp); reasons.durLong += grp.length; }
    else if (durShort) { mark(grp); reasons.durShort += grp.length; }
    else if (hasCue) { mark(grp); reasons.cue += grp.length; }
    else if (discAd) { mark(grp); reasons.discAd += grp.length; adBlocks.push({ startSec: Math.round(grp[0].startSec), segs: grp.length, dur: Math.round(gt), type: 'discAd' }); }
  }
  /* ===== 段级广告补刀（v1.5.13）：针对「无 #EXT-X-DISCONTINUITY 拼接广告」=====
     dytt 等 ppvod 系把广告直接拼进无断点清单，整份被并成一组，上面的组级规则
     （discAd/crossDomain/durLong/durShort/cue）全部失效 → 广告原样放行。
     这里逐段判断，只删确定的广告段（每段独立标记 + 保守阈值 + 下方统一熔断），绝不误删正片。
     命中的段把其 #EXTINF 行号（segs[i].li）并入 adLine，复用现有删除/相邻断点清理逻辑。 */
  const segBlk = new Map();          // segIndex -> reasonKey（blacklist / crossDomain / durLong）
  const hostOf = (s) => { try { return new URL(s.url).host.toLowerCase(); } catch (e) { return ''; } };
  const rdOf = (s) => regDomain(hostOf(s));
  const adHosts = (cfg.blacklist || []).map(x => String(x).trim().toLowerCase()).filter(Boolean).concat(BUILTIN_AD_HOSTS);
  // ① 段级黑名单：该段 host 命中黑名单（含内置 449955.com 等）→ 高置信删（不要求断点）
  for (let i = 0; i < segs.length; i++) {
    const h = hostOf(segs[i]);
    if (h && adHosts.some(b => h === b || h.endsWith('.' + b) || rdOf(segs[i]) === b)) segBlk.set(i, 'blacklist');
  }
  // ② 跨域插播（段级）：连续若干段同属「非主域 + TLD 在 SUSPECT_TLDS」的可疑域，
  //    且被主域段夹在中间（插播而非整源换源），整段时长落在广告区间 → 删这串。
  //    仅对可疑 TLD 生效，正常多 CDN（.com/.cn/.net…）不动，避免误杀正片。
  {
    const isSuspect = (s) => { const rd = rdOf(s); if (!rd || rd === mainRD) return false; return SUSPECT_TLDS.includes(rd.split('.').pop()); };
    let i = 0;
    while (i < segs.length) {
      if (isSuspect(segs[i])) {
        let j = i; while (j < segs.length && isSuspect(segs[j])) j++;
        const runDur = segs.slice(i, j).reduce((a, b) => a + b.dur, 0);
        const beforeMain = i > 0 && rdOf(segs[i - 1]) === mainRD;
        const afterMain = j < segs.length && rdOf(segs[j]) === mainRD;
        if (beforeMain && afterMain && runDur >= 8 && runDur <= 120 && (j - i) <= 30) {
          for (let k = i; k < j; k++) if (!segBlk.has(k)) segBlk.set(k, 'crossDomain');
        }
        i = j;
      } else i++;
    }
  }
  // ③ 单段时长离群（段级，同域也抓）：内容段时长整齐（variety 弱）→ 突兀长段是广告；
  //    时长有差异的源（variety 强）用更严阈值（10×中位且>30s）避免误删正常长段。
  //    仅当该段插在片中（不在片头/片尾 30s 内）才删，片头片尾的 legit 长段（如预告/字幕）保留。
  if (med > 0) {
    const total = segs.reduce((a, b) => a + b.dur, 0);
    const thMul = variety ? 10 : 6, thMin = variety ? 30 : 20;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const outlier = s.dur > med * thMul && s.dur > thMin;
      const inMid = s.startSec > 30 && s.startSec < (total - 30);
      if (outlier && inMid && !segBlk.has(i)) segBlk.set(i, 'durLong');
    }
  }
  for (const [i, rk] of segBlk) {
    const s = segs[i];
    if (!adLine.has(s.li)) { adLine.add(s.li); blocked++; reasons[rk] = (reasons[rk] || 0) + 1; }
    if (s.discLine >= 0 && !adLine.has(s.discLine)) adLine.add(s.discLine);
  }
  /* ★ 删除插播块必须连带其两侧的 #EXT-X-DISCONTINUITY 一起删。
     实测拼接广告源（ppvod 系）广告自带独立 PTS 时间轴、正片 PTS 跨插播点严格连续
     （功夫2004 00074→00075 首帧差 = EXTINF 4.1708s）。mark() 只删广告组自己的起始断点，
     广告结束处的断点若残留，清单会声明一个实际不存在的"时间轴断点"——
     hls.js 在该点重置时间轴映射，部分场景直接卡死转圈（实测）。
     这里对每段连续删除的组区间，把区间之后那组的起始断点一并标记删除，让正片无缝衔接。 */
  for (let gi = 0; gi < groups.length; gi++) {
    if (!adLine.has(groups[gi][0].li)) continue;
    let gj = gi;
    while (gj + 1 < groups.length && adLine.has(groups[gj + 1][0].li)) gj++;
    const after = groups[gj + 1];
    if (after && after.length && after[0].discLine >= 0 && !adLine.has(after[0].discLine)) adLine.add(after[0].discLine);
    gi = gj;
  }
  /* 熔断：宁可放过广告，也绝不误删正片。删除占比 >20% 或删完剩 <5 片 → 整份原样放行 */
  const tripped = blocked > segs.length * 0.2 || (segs.length - blocked) < 5;
  const discMarkers = lines.filter(l => l.trim().startsWith('#EXT-X-DISCONTINUITY')).length;
  return { unchanged: false, lines, segs, reasons, blocked, adBlocks, adLine, discMarkers, tripped, total: segs.length, mainRD, med, minDur, maxDur, variety, cueAd };
}
/* 把媒体清单里的相对切片地址 / URI="..."（key/map）改写为绝对地址。
   清单经 /api/m3u8filter 代理后由站点域名提供服务，若切片是相对地址会被解析到站点源 → 404 黑屏。
   ad 过滤的 unchanged/tripped 短路分支与 adFilter 关闭分支也必须先过这道绝对化，否则相对地址源（如西瓜资源）播放失败。 */
function absolutizeMediaText(text, base) {
  const lines = text.split('\n');
  const out = []; let lastSeg = false;
  for (const raw of lines) {
    const ln = raw.trim();
    if (ln.startsWith('#EXTINF:')) { out.push(raw); lastSeg = true; continue; }
    if (lastSeg && !ln.startsWith('#')) { lastSeg = false; out.push(absUrl(ln, base)); continue; }
    if (/URI="/.test(ln)) { out.push(ln.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + absUrl(u, base) + '"')); continue; }
    out.push(raw);
  }
  return out.join('\n');
}
function filterMedia(text, base, cfg, token) {
  const a = analyzeMedia(text, base, cfg);
  if (a.unchanged) return { text: absolutizeMediaText(text, base), blocked: 0 };
  if (a.tripped) {
    logAdAnalyze(new URL(base).host, {
      host: regDomain(new URL(base).host), rawHost: new URL(base).host, total: a.total,
      discMarkers: a.discMarkers, discRatio: a.discMarkers / a.total, mainRD: a.mainRD, med: a.med, minDur: a.minDur, maxDur: a.maxDur, variety: a.variety,
      blocked: 0, reasons: a.reasons, tripped: true, cueAd: a.cueAd.size
    });
    return { text: absolutizeMediaText(text, base), blocked: 0 };
  }
  const lines = a.lines, adLine = a.adLine;
  const out = []; let skipUrl = false, lastSeg = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]; const ln = raw.trim();
    if (adLine.has(i)) { if (ln.startsWith('#EXTINF:')) skipUrl = true; continue; }
    if (ln.startsWith('#EXTINF:')) { out.push(raw); lastSeg = true; continue; }
    if (skipUrl && !ln.startsWith('#')) { skipUrl = false; continue; }
    if (lastSeg && !ln.startsWith('#')) { lastSeg = false; out.push(cfg.tsProxy ? ('/api/m3u8slice?url=' + encodeURIComponent(absUrl(ln, base)) + (token ? ('&token=' + encodeURIComponent(token)) : '')) : absUrl(ln, base)); continue; }
    if (/^#EXT-X-(CUE|DATERANGE|SCTE-35)/i.test(ln)) continue;          // 删广告信令
    if (/URI="/.test(ln)) { out.push(ln.replace(/URI="([^"]+)"/g, (mm, uu) => 'URI="' + absUrl(uu, base) + '"')); continue; }
    out.push(raw);
  }
  const body = out.join('\n').replace(/^#EXTM3U[^\n]*\n?/, '');
  logAdAnalyze(new URL(base).host, {
    host: regDomain(new URL(base).host), rawHost: new URL(base).host, total: a.total,
    discMarkers: a.discMarkers, discRatio: a.discMarkers / a.total, mainRD: a.mainRD, med: a.med, minDur: a.minDur, maxDur: a.maxDur, variety: a.variety,
    blocked: a.blocked, reasons: a.reasons, tripped: false, cueAd: a.cueAd.size
  });
  return { text: '#EXTM3U\n# X-AD-BLOCKED: ' + a.blocked + '\n' + body, blocked: a.blocked, adBlocks: a.adBlocks };
}
/* 给定一条播放地址（直链 m3u8 / resolve:// 凭证 / 主清单），返回插播广告分析结论。
   主清单自动取首个变体分析；非 m3u8（如 mp4 直链）返回 notm3u。 */
async function analyzeM3u8(target, cfg, token) {
  try {
    const raw = await fetchText(target, 15000);
    if (!/#EXTM3U/i.test(raw)) return { blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], total: 0, tripped: false, verdict: 'notm3u' };
    if (!/#EXT-X-STREAM-INF/i.test(raw)) {
      const a = analyzeMedia(raw, target, cfg);
      if (a.unchanged) return { blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], total: 0, tripped: false, verdict: 'clean' };
      const verdict = a.reasons.discAd > 0 ? 'ad' : (a.blocked > 0 ? 'ad' : 'clean');
      return { blocked: a.blocked, discAd: a.reasons.discAd, discMarkers: a.discMarkers, adBlocks: a.adBlocks, total: a.total, tripped: a.tripped, verdict };
    }
    const lines = raw.split('\n').map(l => l.replace(/\r$/, ''));
    let vurl = '';
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim().startsWith('#EXT-X-STREAM-INF') && lines[i].trim().indexOf('I-FRAME') === -1) {
        let u2 = ''; for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim().startsWith('#')) { u2 = lines[j].trim(); break; } }
        if (u2) { vurl = absUrl(u2, target); break; }
      }
    }
    if (!vurl) return { blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], total: 0, tripped: false, verdict: 'clean' };
    const vraw = await fetchText(vurl, 20000);
    const a = analyzeMedia(vraw, vurl, cfg);
    if (a.unchanged) return { blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], total: 0, tripped: false, verdict: 'clean' };
    const verdict = a.reasons.discAd > 0 ? 'ad' : (a.blocked > 0 ? 'ad' : 'clean');
    return { blocked: a.blocked, discAd: a.reasons.discAd, discMarkers: a.discMarkers, adBlocks: a.adBlocks, total: a.total, tripped: a.tripped, verdict };
  } catch (e) { return { blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], total: 0, error: String(e.message || e), verdict: 'error' }; }
}
/* 解析并落 'play-ad' 日志（Task C）：分析一条线路 m3u8 的插播广告情况，记录线路名/主域/切片数/
   断点数/断点插播拦截数/插播块时间点，供事后总结插播广告原理。供 schedulePlayAd 与 scanAllLines 共用。 */
async function analyzeAndLogPlayAd(label, url, token) {
  if (!url) return null;
  try {
    const r = await analyzeM3u8(url, config.adFilter, token || '');
    if (r.verdict === 'notm3u' || r.verdict === 'error') return r;
    let host = '';
    try { host = regDomain(new URL(url).host); } catch (e) {}
    const blocks = (r.adBlocks || []).map(b => b.startSec + 's/' + b.dur + 's×' + b.segs).join(', ');
    log('info', 'play-ad', `线路=${label} 主域=${host} 切片${r.total} 断点${r.discMarkers} 插播拦截=${r.discAd} 块数=${(r.adBlocks || []).length} 块=[${blocks}] 过滤${config.adFilter.enabled ? '开' : '关'}${(r.tripped ? ' 熔断' : '')}`, JSON.stringify(r));
    return r;
  } catch (e) { return null; }
}
/* 播放日志增强（Task C）：实际选定某条线后，fire-and-forget 跑一次插播广告分析并落 'play-ad' 日志 */
function schedulePlayAd(label, url) {
  if (!url) return;
  setTimeout(() => { analyzeAndLogPlayAd(label, url, '').catch(() => {}); }, 20);
}
/* ---------- v52：官方/采集线路判定（对齐上游分组） ----------
   实测上游「官方线路」档：专享Y(w=1000) / 官方Z~R(998~994) / 腾讯视频，weight 全部 ≥990；
   采集资源档（红牛/西瓜/ikun…）weight 从 920 起步，中间是明确分界。
   旧逻辑只认名字里有没有「官方」二字 → 专享Y、腾讯视频被错划进采集。 */
function upIsOfficial(o) {
  const lb = String((o && (o.display_label || o.label || o.provider_name)) || '');
  if (/官方|专享|腾讯/.test(lb)) return true;
  const w = Number(o && o.preference_weight);
  return !isNaN(w) && w >= 990;
}
/* 自动识别所有线路插播广告（用户需求：不要每次手动看片发现漏网，播放器应自动识别全部线路）。
   进入影片/剧集时后台调用一次：解析全部可用线路 → 逐条分析 m3u8 → 落 'play-ad' 日志，
   返回每条线路的 verdict/插播情况，供换源面板即时标注。 */
const SCAN_CACHE = new Map();   /* v55：token -> {t, out}，warm 预扫描与播放页扫描共用 */
async function scanAllLines(tk) {
  /* v55：扫描结果缓存 5 分钟——warm 预热时触发的扫描结果留给播放页的
     /api/ad-scan-all 秒取（换源面板打开即有标注，不再「分析中…」转圈） */
  const scHit = SCAN_CACHE.get(tk);
  if (scHit && Date.now() - scHit.t < 300000) return scHit.out;
  const out = [];
  try {
    const rj = await upJson('/v1/playback/resolve/' + encodeURIComponent(tk), '', 300000);
    const rawOpts = (rj && (rj.line_options || rj.lines)) || [];
    const BL = config.blockedLines || [];
    const isBlockedLine = o => BL.some(b => {
      const lb = String((o && (o.display_label || o.label || o.provider_name)) || '');
      const uo = String((o && o.url) || '');
      return (lb && lb.indexOf(b) >= 0) || (uo && uo.indexOf(b) >= 0);
    });
    const isOfficial = upIsOfficial;
    const pickLine = j => (j && ((j.line && j.line.url) || (j.urls && j.urls[0] && j.urls[0].url) || j.resolved_url || j.url)) || '';
    /* v53b：4 路并发扫描（原来串行 26 条要 70s+，把事件循环占满，同用户正在起的播放全被拖慢）。
       并发 4 平衡速度与上游压力；每条分析内部已有超时/缓存 */
    const scanOne = async (o) => {
      if (isBlockedLine(o)) return null;
      const lb = (o && (o.display_label || o.label || o.provider_name)) || '官方';
      let uo = String((o && o.url) || '');
      let lu = '';
      if (uo && !uo.startsWith('resolve://')) lu = uo;
      else {
        const ticket = uo.replace('resolve://', '');
        if (!ticket) return null;
        try { const lj = await upResolveLine(ticket); lu = pickLine(lj); } catch (e) {}
      }
      if (!lu) return null;
      await new Promise(r => setTimeout(r, 120));
      const r = await analyzeAndLogPlayAd(lb, lu, tk);
      /* v55：必须带 url——前端 ALL_LINE_AD 按 url 建索引，缺了它扫描结果全作废（面板永远「分析中」） */
      return { url: lu, label: lb, official: isOfficial(o), verdict: r ? r.verdict : 'error', discAd: r ? r.discAd : 0, blocks: (r && r.adBlocks) || [], clean: r ? r.verdict === 'clean' : false };
    };
    const CH = 4;
    for (let i = 0; i < rawOpts.length; i += CH) {
      const rs = await Promise.all(rawOpts.slice(i, i + CH).map(o => scanOne(o).catch(() => null)));
      rs.forEach(x => { if (x) out.push(x); });
    }
  } catch (e) { log('error', 'ad-scan', '全线路扫描异常: ' + (e.message || e)); }
  if (out.length) {
    SCAN_CACHE.set(tk, { t: Date.now(), out });
    if (SCAN_CACHE.size > 50) { let del = SCAN_CACHE.size - 50; for (const k of SCAN_CACHE.keys()) { if (del-- <= 0) break; SCAN_CACHE.delete(k); } }
  }
  return out;
}
async function filterPlaylist(text, base, cfg, token, depth = 0) {
  if (depth > 4) return { text, blocked: 0 };
  if (!/#EXT-X-STREAM-INF/i.test(text)) return filterMedia(text, base, cfg, token);
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (ln.startsWith('#EXT-X-STREAM-INF') && ln.indexOf('I-FRAME') === -1) {
      let u = ''; for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim().startsWith('#')) { u = lines[j].trim(); break; } }
      if (u) variants.push({ line: i, url: absUrl(u, base), rewritten: null });
    }
  }
  let total = 0;
  for (const v of variants) {
    try {
      const vt = await fetchText(v.url, 20000);   // 变体清单动辄数千切片，超时给宽一点，失败则回退原始地址
      const sub = await filterPlaylist(vt, v.url, cfg, token, depth + 1);
      total += sub.blocked;
      v.rewritten = '/api/m3u8filter?url=' + encodeURIComponent(v.url) + (token ? ('&token=' + encodeURIComponent(token)) : '');
    } catch (e) { v.rewritten = v.url; }
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]; const ln = raw.trim();
    if (ln.startsWith('#EXT-X-STREAM-INF') && ln.indexOf('I-FRAME') === -1) {
      out.push(raw);
      let k = i + 1; while (k < lines.length && lines[k].trim().startsWith('#')) k++;
      if (k < lines.length) { const v = variants.find(x => x.line === i); out.push(v && v.rewritten ? v.rewritten : lines[k].trim()); i = k; }
      continue;
    }
    out.push(raw);
  }
  const body = out.join('\n').replace(/^#EXTM3U[^\n]*\n?/, '');
  return { text: '#EXTM3U\n# X-AD-BLOCKED: ' + total + '\n' + body, blocked: total };
}
function sendFiltered(res, text) {
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'max-age=20', 'Access-Control-Allow-Origin': '*' });
  res.end(text);
}
/* 过滤清单（带 30s 缓存，指纹含 enabled/tsProxy/blacklist/token 防串号）。
   被 /api/m3u8filter 路由与 resolve 内联合并共用。返回过滤后清单文本；非 m3u8 / 失败返回 null。
   主清单走 rewriteMasterM3u8 轻量改写各码率变体地址；媒体清单走 filterPlaylist 内联过滤。 */
function rewriteMasterM3u8(raw, masterUrl, token) {
  const lines = raw.split('\n').map(l => l.replace(/\r$/, ''));
  const tokQ = token ? '&token=' + encodeURIComponent(token) : '';
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (ln.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
      out.push(lines[i].replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + proxyMasterUrl(u, masterUrl, tokQ) + '"'));
      continue;
    }
    if (ln.startsWith('#EXT-X-STREAM-INF') && ln.indexOf('I-FRAME') === -1) {
      out.push(lines[i]);
      let k = i + 1; while (k < lines.length && lines[k].trim().startsWith('#')) k++;
      if (k < lines.length) { out.push(proxyMasterUrl(lines[k].trim(), masterUrl, tokQ)); i = k; }
      continue;
    }
    out.push(lines[i]);
  }
  const body = out.join('\n').replace(/^#EXTM3U[^\n]*\n?/, '');
  return '#EXTM3U\n# X-AD-BLOCKED: 0 (master)\n' + body;
}
function proxyMasterUrl(u, masterUrl, tokQ) {
  return '/api/m3u8filter?url=' + encodeURIComponent(absUrl(u, masterUrl)) + tokQ;
}
const AD_INFLIGHT = new Map();   /* v41.1：同键并发去重——resolve 后台预热与前端 m3u8filter 请求共用一次上游拉取 */
async function filterManifestCached(target, token) {
  if (!target) return null;
  const fp = (config.adFilter.enabled ? 1 : 0) + ':' + (config.adFilter.tsProxy ? 1 : 0)
    + ':' + (config.adFilter.blacklist || []).join(',');
  const cacheKey = fp + '|' + target + '|' + (token || '');
  const hit = AD_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.t < AD_CACHE_TTL) return hit.text;
  const inflight = AD_INFLIGHT.get(cacheKey);
  if (inflight) return inflight;
  const p = (async () => {
    const _t0 = Date.now();
    const raw = await fetchText(target);
    if (!/#EXTM3U/i.test(raw)) return null;                       // 非 m3u8（如 mp4 二进制）不内联
    if (/#EXT-X-STREAM-INF/i.test(raw)) {                         // 主清单：轻量改写各码率变体地址走代理（按需拉取+过滤，不递归拉全码率，避免拖慢 resolve/预热）
      const txt = rewriteMasterM3u8(raw, target, token);
      AD_CACHE.set(cacheKey, { t: Date.now(), text: txt });
      if (AD_CACHE.size > 300) { let del = AD_CACHE.size - 300; for (const k of AD_CACHE.keys()) { if (del-- <= 0) break; AD_CACHE.delete(k); } }
      log('info', 'perf', 'm3u8 主清单 ' + (Date.now() - _t0) + 'ms 大小=' + txt.length + 'B ' + target.slice(0, 90));
      return txt;
    }
    const result = config.adFilter.enabled
      ? await filterPlaylist(raw, target, config.adFilter, token)
      : { text: absolutizeMediaText(raw, target), blocked: 0 };
    AD_CACHE.set(cacheKey, { t: Date.now(), text: result.text });
    if (AD_CACHE.size > 300) { let del = AD_CACHE.size - 300; for (const k of AD_CACHE.keys()) { if (del-- <= 0) break; AD_CACHE.delete(k); } }
    log('info', 'perf', 'm3u8 媒体清单 ' + (Date.now() - _t0) + 'ms 大小=' + result.text.length + 'B 拦截=' + (result.blocked || 0) + ' ' + target.slice(0, 90));
    return result.text;
  })().catch(e => { console.warn('[m3u8filter]', e.message); return null; }).finally(() => AD_INFLIGHT.delete(cacheKey));
  AD_INFLIGHT.set(cacheKey, p);
  return p;
}
/* 方案C 内联合并：对 m3u8 线路把过滤清单随 resolve 一并返回（前端 blob 直喂 HLS，省一次浏览器→服务端往返）。
   仅内联媒体清单、跳过 mp4/主清单/取失败（回落到原 m3u8filter 路径）。 */
async function resolveInlineManifest(lu, tk) {
  if (!lu) return null;
  if (/\.(mp4|m4v|mov|webm|flv|mkv|ts|key)(\?|$)/i.test(lu)) return null;  // 直连 mp4 等，不走清单
  try { return await filterManifestCached(lu, tk); } catch (e) { return null; }
}

function mapItem(x, mediaFn) {
  const media = mediaFn(x);
  return {
    id: x.id,
    title: x.title || x.name || '',
    media,
    /* v1.5.4：TMDB poster w500 → w780，高清海报（电视端 hero 大图与网页海报墙共用，更锐利、体积可控）。 */
    poster: x.poster_path ? tmdbImgBase() + '/' + 'w780' + x.poster_path : '',
    /* v1.5.4：补 TMDB 横版剧照 backdrop（w1280），电视端 hero 铺满用。 */
    backdrop: x.backdrop_path ? tmdbImgBase() + '/' + 'w1280' + x.backdrop_path : '',
    year: (x.release_date || x.first_air_date || '').slice(0, 4),
    score: x.vote_average || 0
  };
}

/* v74：首页栏目配置收成独立函数 —— 栏目「显示更多」翻页（/api/home/more）要用同一套
   栏目配置，抽出来避免两处各写一份以后改不同步 */
function homeColsCfg() {
  /* v72：后台加了采集站却没去「首页栏目管理」里配栏目 → 首页一片空白，
     看着像采集站没生效。这里把「还没配置成栏目」的采集站自动补成栏目，
     加了站就能直接在首页看到内容（要改顺序/改名再去栏目管理里调）。
     v1.5.23b：站长在后台点过「保存首页配置」后（config.home.colsAuto=true），
     栏目完全以保存为准、不再自动补 —— 否则删掉的默认栏目保存后又被补回，永远删不掉。 */
  let colsCfg = (config.home && config.home.columns) || [];
  const autoDone = !!((config.home || {}).colsAuto);
  /* v1.5.28：站长反馈「测试通的采集站，首页推荐拉到底也不显示；首页栏目管理好像最多只能显示 12 个」。
     根因：colsAuto=true（后台点过「保存首页配置」）后，这里原来完全停止自动补站，
     之后新加的采集站只能靠「添加站点」那一刻的 autoColAppend 才进列表 —— 换导入方式、
     或老配置升级后补站时机错过，栏目就永久缺席，看起来像有数量上限（实际没有 12 的硬截断）。
     现改为：无论是否保存过配置，都把「已存在但不在栏目列表里的采集站/官方接口」补进来；
     站长手动删掉的条目记在 config.home.colsRemoved 里，不再被补回（保留删除自由）。 */
  const removed = {};
  ((config.home || {}).colsRemoved || []).forEach(id => { removed[String(id)] = 1; });
  /* v73：空壳没有任何栏目配置时，注入内置豆瓣栏目（数据来自豆瓣公开榜单，无需密钥），
     首页开箱就有内容；站长一旦在后台配过栏目，就以配置为准，不再注入 */
  if (!colsCfg.length && !autoDone) {
    colsCfg = [
      { type: 'douban', key: 'db_series', label: '热门剧集', kind: 'series' },
      { type: 'douban', key: 'db_movie', label: '热门电影', kind: 'movie' },
      { type: 'douban', key: 'db_variety', label: '热门综艺', kind: 'variety' },
      { type: 'douban', key: 'db_anime', label: '热门动漫', kind: 'anime' }
    ];
  }
  /* v1.5.39：上游(TMDB)未配置时，TMDB 栏目拉不到任何内容，留着只会让首页一堆
     「该栏目暂时没有内容，稍后刷新看看」。运行时直接过滤掉 TMDB 栏目，让出位置给
     采集站 / 豆瓣栏目；站长只要加了采集站，下面这段会自动把它补成栏目 → 首页立刻有内容。
     配了上游后再自然恢复 TMDB 栏目（filter 每次请求实时判断，无需重存配置）。 */
  if (!upCfg().base) {
    colsCfg = colsCfg.filter(c => c.type !== 'tmdb');
  }
  if ((config.collectList || []).length) {
    const used = {};
    colsCfg.forEach(c => { if (c && (c.type === 'collect' || c.type === 'official') && c.stationId) used[c.stationId] = 1; });
    const miss = (config.collectList || []).filter(s => !used[s.id] && !removed[s.id]);
    if (miss.length) {
      colsCfg = colsCfg.concat(miss.map(s => ({ type: 'collect', key: 'collect', stationId: s.id, label: s.name })));
    }
  }
  /* v1.5.23b：官方视频接口自动补成首页栏目，且用独立的 type='official'（前台可单独显示官方频道）。
     老配置里官方栏目曾混用 type='collect'，这里顺手升级成 official，避免同一接口出现两条栏目 */
  if ((config.officialList || []).length) {
    const used = {};
    colsCfg.forEach(c => {
      if (c && c.stationId && (config.officialList || []).some(s => s.id === c.stationId)) {
        c.type = 'official'; c.key = 'official'; used[c.stationId] = 1;
      }
    });
    const miss = (config.officialList || []).filter(s => !used[s.id] && !removed[s.id]);
    if (miss.length) {
      colsCfg = colsCfg.concat(miss.map(s => ({ type: 'official', key: 'official', stationId: s.id, label: s.name || '官方视频' })));
    }
  }
  /* v1.5.41：Emby 媒体库（虚拟站，不在 collectList）启用后自动补成首页栏目 —— 与采集站/官方接口一致，
     后台勾了「启用」首页立刻能看到；用户手动删掉记进 colsRemoved 不再补回。 */
  {
    const em = embyStation();
    if (em) {
      const inCols = colsCfg.some(c => c && c.stationId === EMBY_SID);
      if (!inCols && !removed[EMBY_SID]) {
        colsCfg = colsCfg.concat([{ type: 'emby', key: 'emby', stationId: EMBY_SID, label: em.name || 'Emby 媒体库' }]);
      }
    }
  }
  return colsCfg;
}

/* v1.5.23c：添加采集站/官方接口成功后，自动把它加进首页栏目配置 —— 加站即在「首页配置」
   列表出现（可单个 ↑↓ 排序、可删除），不用再手动添加。colsAuto=true 后渲染期不再自动补，
   「添加站点动作本身写进配置」就是唯一的自动通道，删除后保存不会被补回。 */
function autoColAppend(st, isOfficial) {
  try {
    if (!st || !st.id) return;
    const home = (config.home = config.home || {});
    const cols = home.columns = home.columns || [];
    /* v1.5.28：这个站点（可能是删掉后重新添加的）明确要出现，撤销「不再自动补回」标记 */
    if (Array.isArray(home.colsRemoved)) home.colsRemoved = home.colsRemoved.filter(x => String(x) !== String(st.id));
    if (cols.some(c => c && c.stationId === st.id)) return;
    cols.push({ type: isOfficial ? 'official' : 'collect', key: isOfficial ? 'official' : 'collect', stationId: st.id, label: st.name || '' });
    homeInvalidate();   /* 栏目变了 → 首页缓存立刻失效，前台几秒内就能看到新站点 */
  } catch (e) {}
}

/* v1.5.23c：删除站点时同步摘掉它在首页配置里的栏目，避免留下一条指向已删站点的空栏目 */
function autoColRemove(id) {
  try {
    if (!id) return;
    const home = (config.home = config.home || {});
    if (!Array.isArray(home.columns)) return;
    const n0 = home.columns.length;
    home.columns = home.columns.filter(c => !c || c.stationId !== id);
    if (home.columns.length !== n0) homeInvalidate();
  } catch (e) {}
}
/* v1.5.27c：采集站排序后，把首页配置里已有的采集栏目按新顺序重排（非采集栏目位置不动）。
   未保存过首页配置时 home.columns 为空/不完整，homeColsCfg() 自动补栏目本身就按 collectList 顺序，天然生效。 */
function reorderHomeCollectCols(list) {
  try {
    const cols = (config.home && config.home.columns) || [];
    const order = {};
    (list || []).forEach((s, i) => { order[s.id] = i; });
    const slots = [];
    cols.forEach((c, i) => { if (c && c.type === 'collect' && order[c.stationId] !== undefined) slots.push(i); });
    if (slots.length < 2) return;
    const picked = slots.map(i => cols[i]).sort((a, b) => order[a.stationId] - order[b.stationId]);
    slots.forEach((pos, k) => { cols[pos] = picked[k]; });
  } catch (e) {}
}

/* v74：单栏条数 20 → 28 —— PC 一行 7 张，20 张最后一行缺 1 个（用户点名「右下角还缺一个」）；
   28 = 7 的 4 倍也恰好是手机 2 列的整倍数，两种网格都能排满。仍不够的由「显示更多」翻页补。 */
const HOME_PAGE_SIZE = 28;

/* 单个栏目取一页数据（page 从 1 起），buildHome 和 /api/home/more 共用 */
async function homeColItems(col, page) {
  try {
    if (col.type === 'collect' || col.type === 'official') {
      const st = findCatalogStation(col.stationId);
      if (!st) return [];
      /* v1.5.27c：停用站不再整栏砍掉 —— 条目已带 station，交给 /api/home 出口按用户过滤。
         否则即使会员等级显式放行了该站，首页缓存里也永远没内容可显示，表现为「勾了却没用」。 */
      /* 第 1、2 页并行拉取（原来串行等两页，首页白等一倍时间），合并后凑满 28 张一屏 */
      const [l1, l2] = await Promise.all([
        collectList(st, page === 1 ? 1 : page),
        page === 1 ? collectList(st, 2).catch(() => []) : Promise.resolve([])
      ]);
      let items = l1.concat(l2).slice(0, HOME_PAGE_SIZE);
      /* v1.5.39：默认「最新」列表为空（部分站只开放分类接口，ac=videolist&pg= 返回 0 条）时，
         自动改用该站第一个分类拉数据，保证「添加采集站后首页立刻有内容」。 */
      if (page === 1 && items.length === 0) {
        try {
          const cats = await ensureStationCats(st);
          if (cats && cats.length) {
            const j = await collectApiJson(st, 'ac=videolist&t=' + encodeURIComponent(cats[0].id) + '&pg=1', 6000).catch(() => null);
            const alt = (j && j.list || []).map(v => ({ id: v.vod_id, name: v.vod_name, year: v.vod_year || '', poster: v.vod_pic || '', remark: v.vod_remarks || '' }));
            if (alt.length) items = alt;
          }
        } catch (e) {}
      }
      return items.map(v => ({
        id: v.id, title: v.name, media: 'collect', poster: v.poster || '', year: v.year, score: 0, station: st.id
      }));
    }
    if (col.type === 'douban') {
      /* v73：内置豆瓣栏目 —— 前端 homeCard 点击后按片名去采集站聚合播放 */
      const list = await doubanList(col.kind || 'series', page, HOME_PAGE_SIZE);
      const out = list.map(x => ({
        id: x.id, title: x.title, media: col.kind === 'movie' ? 'movie' : 'tv',
        poster: x.poster_url, year: x.year, score: x.score
      }));
      /* v1.4.23：首页第一页给前几张卡补横版剧照（TV hero 整幅铺满用，卡片区不消费也无害）。
         并发补取，每部走 24h 缓存；单部失败空串，不影响整栏返回。 */
      if (page === 1) {
        await Promise.all(out.slice(0, 8).map(async it => {
          it.backdrop = await doubanBackdrop(it.id);
        }));
      }
      return out;
    }
    if (col.type === 'emby') {
      /* v1.5.41：Emby 媒体库虚拟站 —— 走苹果CMS 兼容层 embyCms 拉库，复用首页卡片渲染 */
      const em = embyStation();
      if (!em) return [];
      const j = await embyCms('ac=videolist&pg=' + (page || 1));
      const list = (j && j.list) || [];
      return list.slice(0, HOME_PAGE_SIZE).map(v => ({
        id: v.vod_id, title: v.vod_name,
        media: v.vod_remarks === '电影' ? 'movie' : 'tv',
        poster: v.vod_pic || '', year: v.vod_year || '', score: 0, station: EMBY_SID
      }));
    }
    const def = COLS[col.key];
    if (!def) return null;
    /* 栏目缓存 2h；失败自动重试 3 次（TMDB 偶发限流/超时自愈） */
    let d = null, lastErr = null;
    for (let i = 0; i < 3 && !d; i++) {
      try { d = await tmdbFetch(def.path, Object.assign({ page: page || 1 }, def.params || {}), 7200000); }
      catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 250 * (i + 1))); }
    }
    if (!d) { console.error('[home] 栏目拉取失败', col.key, lastErr && lastErr.message); return []; }
    return (d.results || []).slice(0, HOME_PAGE_SIZE).map(x => mapItem(x, def.media));
  } catch (e) { return []; }
}

async function buildHome() {
  /* 并发拉取全部栏目（多栏目自由组合：TMDB 榜单 + 采集站最新 + 内置豆瓣） */
  const colsCfg = homeColsCfg();
  const cols = (await Promise.all(colsCfg.map(async (col, ci) => {
    const items = await homeColItems(col, 1);
    if (items === null) return null;
    let label = col.label;
    if (!label) {
      if (col.type === 'collect') { const st = (config.collectList || []).find(s => s.id === col.stationId); label = (st && st.name) || '采集'; }
      else if (col.type === 'official') { const st = (config.officialList || []).find(s => s.id === col.stationId); label = (st && st.name) || '官方视频'; }
      else if (col.type === 'emby') { const em = embyStation(); label = (em && em.name) || 'Emby 媒体库'; }
      else if (col.type === 'douban') label = '热门推荐';
      else { const def = COLS[col.key]; label = (def && def.label) || '栏目'; }
    }
    /* v1.5.27c：采集站栏目附带自动获取的栏目分类，前台在站点标题后横向展示 */
    let cats = [];
    if (col.type === 'collect' || col.type === 'official') {
      const st = findCatalogStation(col.stationId);
      if (st) {
        cats = await ensureStationCats(st);
        /* 点过之后确认「实际没内容」的分类不再出现在前台横向标签里 */
        cats = (cats || []).filter(c => !catBadHas(st.id, c.id));
      }
    }
    /* idx = 栏目在配置里的序号：前端「显示更多」按它翻页。
       下面 filter(Boolean) 会丢列导致循环下标移位，所以必须随数据带下去 */
    return { idx: ci, label, items, station: col.stationId || '', cats };
  }))).filter(Boolean);
  return cols;
}

/* ---------- 首页整体缓存（加载速度） ----------
   60s 内直接返回；60s~15min 返回旧数据 + 后台刷新（用户秒开，不再等满一轮 TMDB/采集站）；
   启动后预热一次，第一个访客也不用白等。 */
let _homeMemo = { t: 0, data: null };
let _homeBusy = null;
let _homeDirty = false;   /* v1.5.23d：后台改过栏目配置 → 下一个 /api/home 请求等新数据，不再秒回旧的 */
function homeRefreshBg() {
  if (_homeBusy) return _homeBusy;
  _homeBusy = buildHome()
    .then(d => { _homeMemo = { t: Date.now(), data: d }; _homeBusy = null; return d; })
    .catch(e => { _homeBusy = null; log('warn', 'home', '栏目刷新失败: ' + (e && e.message || e)); return null; });
  return _homeBusy;
}
async function buildHomeServed() {
  /* 只要有过一份数据就立刻返回（多旧都返回），超过 30s 就在后台刷新 —— 首页不再被上游拖住。
     v1.5.27d：60s → 30s（用户反馈「后台设置保存后前台缓存过长」）；权限变更不走这里，
     因为权限过滤在响应出口实时做，改权限后下一次请求立刻生效，无需重拉上游。
     例外：后台刚改过栏目（_homeDirty）时等刷新完成再回，加站几秒内前台就能看到。 */
  if (_homeMemo.data) {
    if (_homeDirty || Date.now() - _homeMemo.t > 30e3) {
      const p = homeRefreshBg();
      if (_homeDirty) {
        const d = await p;
        _homeDirty = false;
        if (d) return d;
      }
    }
    return _homeMemo.data;
  }
  if (_homeBusy) { const d = await _homeBusy; if (d) return d; }
  const d = await homeRefreshBg();
  return d || _homeMemo.data || [];
}

/* v1.5.23d：后台改了栏目相关配置（保存首页配置 / 增删采集站 / 官方接口）后立刻失效首页缓存，
   不然新加的站点要等 60s 缓存过期（甚至更久）才在前台冒出来 —— 就是「后台有了、前台不显示」的根因。
   只把时间戳归零并后台预刷新：正在进行的老请求仍秒回旧数据，几秒后新数据就位。 */
function homeInvalidate() {
  try {
    _homeDirty = true;
    if (_homeMemo.data) _homeMemo.t = 0;
    homeRefreshBg();
  } catch (e) {}
}

/* ---------- v1.5.27d：后台保存 → 前台立刻感知 ----------
   ① CONFIG_REV：每次后台写配置递增，/api/home 与 /api/config/rev 都会带上。
      前台开着的页面轮询 rev，变了就重新拉首页，不用等缓存自然过期。
   ② 权限类变更（vip / viewPerm）只清聚合搜索缓存 —— 首页权限过滤是在响应出口实时做的，
      不需要重拉上游，也不会让前台卡在「等首页重建」。
   ③ 内容类变更（采集站/栏目/解析/分类）才真正 homeInvalidate() + 清分类页缓存。 */
let CONFIG_REV = 1;
function bumpConfigRev() {
  CONFIG_REV++;
  try { AGG_CACHE.clear(); } catch (e) {}
}
function invalidateHomeAndCaches(sid) {
  bumpConfigRev();
  try { if (sid) catPageInvalidate(sid); else catPageClearAll(); } catch (e) {}
  try { homeInvalidate(); } catch (e) {}
}

/* v1.5.23d：解析地址包官源播放页（与 player.js wrapParse 同一套规则，服务端算好免得前端重复实现） */
function wrapParseUrl(p, v) {
  const s = String(p || '');
  if (s.includes('{url}')) return s.replace(/\{url\}/g, encodeURIComponent(v));
  if (/(\?|&)url=$/.test(s) || /=$/.test(s)) return s + encodeURIComponent(v);
  return s + (s.includes('?') ? '&' : '?') + 'url=' + encodeURIComponent(v);
}

/* v1.5.23d：从网页里抽视频直链（/api/resolve-page 的核心逻辑抽成函数，
   官源元信息接口要并行探测多条解析线路，各自复用） */
async function resolvePageDirect(target, timeoutMs) {
  const cu = new URL(target);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || 12000);
  try {
    const r = await fetch(target, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36', 'Referer': cu.origin + '/' } });
    const html = await r.text();
    const abs = (rel) => {
      if (/^https?:\/\//i.test(rel)) return rel;
      if (rel.startsWith('//')) return cu.protocol + rel;
      if (rel.startsWith('/')) return cu.origin + rel;
      return cu.origin + '/' + rel.replace(/^\//, '');
    };
    /* dytt 分享页：const url = "/20261016/.../index.m3u8?sign=..." */
    const m1 = html.match(/const\s+url\s*=\s*["']([^"']*\.m3u8[^"']*)["']/i) || html.match(/var\s+url\s*=\s*["']([^"']*\.m3u8[^"']*)["']/i);
    if (m1) return abs(m1[1]);
    /* 页面里任何位置的 .m3u8 直链 */
    const m2 = html.match(/https?:\/\/[^\s"'\\<>]+?\.m3u8[^\s"'\\<>]*/i);
    if (m2) return m2[0];
    /* <source src> / <video src> */
    const m3 = html.match(/<(?:source|video)[^>]+src=["']([^"']+\.(?:m3u8|mp4|mkv|webm|ts|flv))["']/i);
    if (m3) return abs(m3[1]);
    /* file: "....m3u8" */
    const m4 = html.match(/file\s*:\s*["']([^"']+\.(?:m3u8|mp4|mkv|webm|ts|flv))["']/i);
    if (m4) return abs(m4[1]);
    return null;
  } finally { clearTimeout(t); }
}

/* ---------- 采集站 (AppleCMS v10 标准) ---------- */
/* v73：采集站地址规范化。
   用户常把「播放页地址 / m3u8 直链 / 光秃秃的域名」当成 API 地址填进来，
   存进去以后每次列表请求都打到一个不存在的路径，表现为首页空、点进去「暂无分集」。
   这里在保存时统一：
     - 非法/非 http(s)      → 直接报错拦下
     - 播放地址/m3u8 直链   → 直接报错并提示要填 API 根地址
     - 只填了域名           → 自动补 /api.php/provide/vod（fixed:true，前端提示「已自动补全」）
     - 带了 ?ac=videolist   → 去掉查询串，只留 API 根
   只做语法层处理，不做网络探测（连通性由 /api/admin/collect/test 负责）。 */
function normalizeCollectApi(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { error: 'API 地址不能为空' };
  if (!/^https?:\/\//i.test(s)) {
    return { error: 'API 地址需以 http:// 或 https:// 开头（如 https://api.example.com/api.php/provide/vod）' };
  }
  /* 播放地址 / 视频直链 —— 一眼就能看出来的填错 */
  if (/\.(m3u8|mp4|mkv|ts|flv)(\?|#|$)/i.test(s) || /\/index\.m3u8/i.test(s)) {
    return { error: '填的是视频直链，不是采集 API。苹果CMS 采集地址形如 https://域名/api.php/provide/vod ' };
  }
  if (/\/(vod|video|play|detail|index\.php\/vod)/i.test(s) && !/api\.php/i.test(s)) {
    /* 例如 https://xxx/voddetail/123.html —— 是播放页不是 API 根 */
    if (/\/vod(type|detail|play)?\/[\d_-]+\.html/i.test(s)) {
      return { error: '填的是播放页地址，不是采集 API。请填 https://域名/api.php/provide/vod ' };
    }
  }
  let u;
  try { u = new URL(s); } catch (e) { return { error: 'API 地址格式无法解析' }; }
  if (!u.hostname) return { error: 'API 地址缺少域名' };
  const before = u.toString().replace(/\/+$/, '');
  /* 去掉 ?ac=videolist&... 之类的查询串与 hash */
  u.search = '';
  u.hash = '';
  let path = u.pathname.replace(/\/+$/, '');
  let fixed = false;
  if (!/api\.php/i.test(path)) {
    /* 只填了域名根（或任意非 API 路径）→ 直接挂到标准 API 根 */
    path = (path && path !== '/' ? path : '') + '/api.php/provide/vod';
    fixed = true;
  } else {
    /* 已含 api.php：保留到 api.php 层，后面多余路径（如 /provide/vod/from/xxx）由 collectRaw 处理 */
    const m = path.match(/^(.*?\/api\.php(?:\/provide\/vod)?)(\/.*)?$/i);
    if (m) path = m[1];
  }
  u.pathname = path;
  let api = u.toString().replace(/\/+$/, '');
  if (before !== api) fixed = true;
  if (!/api\.php\/provide\/vod$/i.test(api)) {
    /* 兜底：保证结尾是标准 API 根，collectRaw 依赖这个特征 */
    if (!/api\.php$/i.test(api)) api = api + '/api.php/provide/vod';
  }
  return { api: api, fixed: fixed };
}

/* ---------- v1.5.51：TVBox 配置源(json) 导入 ---------- */
function isHttpUrlStr(s) { return /^https?:\/\//i.test(String(s || '').trim()); }
function stripJsoncComments(s) {
  return String(s || '').replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}
async function fetchTvboxJson(text) {
  let raw = String(text || '').trim();
  if (isHttpUrlStr(raw)) {
    const r = await fetch(localFetchUrl(raw), { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('拉取配置源失败 HTTP ' + r.status);
    raw = await r.text();
  }
  return JSON.parse(stripJsoncComments(raw));
}
function tvboxSitesFrom(j) {
  const s = j && j.sites;
  if (Array.isArray(s)) return s.filter(x => x && typeof x === 'object');
  if (s && typeof s === 'object') {
    return Object.keys(s).map(k => {
      const v = s[k];
      return (v && typeof v === 'object') ? Object.assign({ key: k }, v) : null;
    }).filter(Boolean);
  }
  return [];
}
async function tvboxCollectCandidates(j, depth) {
  const out = [], seen = new Set();
  const push = s => {
    const api = String((s && s.api) || '').trim();
    if (!isHttpUrlStr(api)) return;   // 跳过 csp_xxx / jar / py 等非 MacCMS 直链源
    const key = api.replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: String((s && s.name) || (s && s.key) || '').trim() || '未命名', api });
  };
  tvboxSitesFrom(j).forEach(push);
  if (depth > 0 && Array.isArray(j.urls)) {
    for (const u of j.urls) {
      const url = (u && (u.url || u)) || '';
      if (!isHttpUrlStr(url)) continue;
      try { tvboxSitesFrom(await fetchTvboxJson(url)).forEach(push); } catch (e) {}
    }
  }
  return out;
}
/* ---------- v1.5.52：TV 端（TVBox 壳）接入 ----------
   电视遥控器输不了长令牌，所以给每个用户一个 5 位设备码 + 可选的固定 IP 绑定。
   所有数据仍由本服务提供，权限每次请求实时算（改后台立即生效）。 */
if (!Array.isArray(config.pySources)) {
  config.pySources = [
    { name: '金牌影视', file: 'jinpai.py' },
    { name: '黄果短剧', file: 'huangguo.py' }
  ];
  saveConfig();
}
if (!config.tvDevices || typeof config.tvDevices !== 'object') config.tvDevices = { users: {} };
if (!config.tvDevices.users || typeof config.tvDevices.users !== 'object') config.tvDevices.users = {};
const TV_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function tvCode() { let s = ''; for (let i = 0; i < 5; i++) s += TV_CHARS[Math.floor(Math.random() * TV_CHARS.length)]; return s; }
function tvRec(name) { const r = config.tvDevices.users[name]; return (r && typeof r === 'object') ? r : null; }
function tvUserByName(name) { return users.find(x => x.username === name) || null; }
function tvDeviceUser(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c || c.length > 12) return null;
  const m = config.tvDevices.users;
  for (const n of Object.keys(m)) { const r = m[n]; if (r && String(r.code || '').toUpperCase() === c) return tvUserByName(n); }
  return null;
}
function tvIpOf(req) {
  let ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
  ip = ip.replace(/^::ffff:/, '');
  return ip === '::1' ? '127.0.0.1' : ip;
}
function tvIpUser(req) {
  const ip = tvIpOf(req); if (!ip) return null;
  const m = config.tvDevices.users;
  for (const n of Object.keys(m)) { const r = m[n]; if (r && Array.isArray(r.ips) && r.ips.indexOf(ip) >= 0) return tvUserByName(n); }
  return null;
}
/* 给某用户生成 TVBox 配置：能用的采集站(type0) + IPTV 直播清单 */
async function tvboxConfigFor(user, origin) {
  const out = { sites: [], lives: [] };
  /* v1.5.55：统一走本服务的 maccms 适配层（单个站点）。
     直接甩上游地址会被「ac=class 返回影片列表」这类站坑成空白页，而且绕过了权限。 */
  const r0 = tvRec(user.username) || {};
  /* v1.5.58：带上 spider（壳自带的 JS 引擎靠它加载），站点用 type 3 + 远程 JS 规则；
     部分壳只认 type 3、不认 type 0 苹果CMS，这条路才通。 */
  /* v1.5.59：用我们自己的 spider jar（内含 csp_AiStream 类），壳只认 csp_ 类名 */
  /* 带版本号，壳重新拉配置时会重新下载 jar（否则一直用缓存里的旧 jar） */
  /* v1.5.72：带版本号的文件名（不用 ?v=）。
     部分壳把带查询串的地址拼成缓存文件名时会失败，表现就是「采集站全都没了」 */
  out.spider = origin + '/spider-' + String(APP_VERSION).replace(/[^0-9.]/g, '') + '.jar';
  const _sts = tvboxStations(user);
  /* 顶部横幅：壳会读 config.logo / config.wallpaper */
  out.logo = origin + '/aistream-logo.svg';
  if (_sts.length) {
    try {
      const _j0 = await collectApiJson(_sts[0], 'ac=videolist&pg=1', 6000);
      const _p0 = ((_j0 && _j0.list) || [])[0];
      const _pic0 = _p0 && (_p0.vod_pic || _p0.vod_pic_slide);
      if (_pic0) out.wallpaper = origin + '/api/dimg/u/' + encodeURIComponent(_pic0) + '.jpg';
    } catch (e) {}
  }
  /* v1.5.77：壳自带 Python 运行时 → 直接把 .py 爬虫交给它执行，
     播放由设备直连源站（不经 NAS，不占上带宽），也不再需要桥接容器。 */
  /* v1.5.83：py 源也要走采集站权限 —— 后台把某站对某用户设为「停用」时，
     壳配置里不能再露出同名的 py 源（之前 pySources 无条件输出，等于绕过权限）。 */
  const _visStNames = new Set(_sts.map(s => String(s.name || '')));
  const _allStNames = new Set((config.collectList || []).map(s => String(s.name || '')));
  (config.pySources || []).forEach((p, i) => {
    if (!p || !p.file) return;
    if (_allStNames.has(String(p.name || '')) && !_visStNames.has(String(p.name || ''))) return;
    out.sites.push({
      key: 'py' + i,
      name: p.name || p.file,
      type: 3,
      /* file 可以是本地文件名，也可以是完整 URL（爬虫放到别的服务器时） */
      api: /^https?:\/\//i.test(String(p.file)) ? String(p.file) : (origin + '/py/' + encodeURIComponent(p.file)),
      searchable: 1, quickSearch: 1, filterable: 1
    });
  });
  /* v1.5.81：同名站点去重 —— 同一个来源既配了 pySources 又配了采集站时，
     壳里会看到两个同名站点（金牌影视 ×2）。py 直连更省带宽，优先保留它。 */
  const _pyNames = new Set((config.pySources || []).map(p => String((p && p.name) || '')));
  const _sts2 = _sts.filter(st => !_pyNames.has(String(st.name || '')));
  /* v1.5.64：每个采集站单独一个站点 —— 壳里直接显示你后台加的那些站名 */
  _sts2.forEach((st, i) => {
    out.sites.push({
      key: 'as' + i,
      name: st.name || ('资源' + (i + 1)),
      type: 3,
      api: 'csp_AiStream',
      ext: origin + '/api/tvbox/' + encodeURIComponent(r0.code || '') + '/' + tvStKey(st),
      searchable: 1, quickSearch: 1, filterable: 1
    });
  });
  /* v1.5.82：后台可自定义注入额外的壳站点 / 直播源（第三方 秒播 源、IPTV 等），
     原样写进配置，不影响 web 端采集逻辑。 */
  (config.tvSites || []).forEach(s => { if (s && s.api) out.sites.push(s); });
  /* v1.5.84：自定义直播源也要按「该用户是否开放 IPTV」过滤，
     否则后台把用户的 IPTV 权限取消后，壳里照样能拿到直播清单。 */
  /* IPTV 总开关关闭时，任何用户（含管理员）都不下发直播源 —— 与后台显示「IPTV 未开放」保持一致 */
  if (iptvAllowed(user)) (config.tvLives || []).forEach(l => { if (l && l.url) out.lives.push(l); });
  if (config.iptv && config.iptv.enabled && iptvAllowed(user)) {
    const r = tvRec(user.username);
    out.lives.push({ name: 'IPTV', type: 0, url: origin + '/api/tvbox/' + encodeURIComponent((r && r.code) || '') + '/live.m3u' });
  }
  return out;
}
function reqOrigin(req) {
  const https = !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return (https ? 'https' : 'http') + '://' + (req.headers.host || 'localhost');
}

/* ---------- v1.5.55：TV 端 maccms 适配层 ----------
   TVBox 壳对 type0 站会先要 ac=class 拿分类数组；厂长这类站 ac=class 直接返回影片列表
   （没有 class 数组）→ 壳认为没分类 → 页面一片空白。这里由本服务统一转成标准 maccms，
   顺便把权限（采集站/栏目）在每次请求里实时过滤。 */
const TVBOX_CATS = new Map();
const TVBOX_RESP = new Map();
function tvStKey(st) { return String(st.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8); }
/* v1.5.57：分类 id 必须是纯数字（部分 TVBox 壳会把 type_id 强转 Int，带下划线直接丢分类）。
   这里给「站+分类」分配一个稳定数字，存 config.tvCats 里，重启后不变。 */
if (!config.tvCats || typeof config.tvCats !== 'object') config.tvCats = {};
let _tvCatNext = 0;
function tvCatNum(stk, catId) {
  const k = stk + '|' + catId;
  const m = config.tvCats;
  if (m[k]) return m[k];
  if (!_tvCatNext) { let mx = 0; for (const v of Object.values(m)) if (Number(v) > mx) mx = Number(v); _tvCatNext = mx; }
  _tvCatNext += 1; m[k] = _tvCatNext;
  return _tvCatNext;
}
function tvCatFind(num) {
  const m = config.tvCats || {};
  for (const k of Object.keys(m)) if (String(m[k]) === String(num)) { const i = k.indexOf('|'); return { stk: k.slice(0, i), cat: k.slice(i + 1) }; }
  return null;
}
async function tvboxCats(st) {
  const hit = TVBOX_CATS.get(st.id);
  if (hit && Date.now() - hit.t < 1800e3) return hit.cats;
  let cats = [];
  try {
    const j = await collectApiJson(st, 'ac=class', 8000);
    if (j && Array.isArray(j.class)) {
      cats = j.class.map(c => ({ id: String(c.type_id == null ? c.id : c.type_id), name: String(c.type_name || c.name || '') })).filter(c => c.id && c.name);
    } else if (j && Array.isArray(j.list)) {
      const m = new Map();
      j.list.forEach(v => { const id = v.type_id != null ? v.type_id : v.type_id_1; if (id != null && v.type_name) m.set(String(id), String(v.type_name)); });
      cats = [...m].map(([id, name]) => ({ id, name }));
    }
  } catch (e) {}
  if (!cats.length) {
    const ent = catsCached(st.id) || {};
    cats = (ent.cats || []).map(c => ({ id: String(c.id), name: String(c.name || '') })).filter(c => c.id);
  }
  TVBOX_CATS.set(st.id, { t: Date.now(), cats });
  return cats;
}
function tvboxFixItem(v, origin) {
  const o = Object.assign({}, v);
  /* 依次尝试多个图片字段，任何一个有值就用（不同站给的不一样，避免某站没 vod_pic 就全空白） */
  const pic = String(o.vod_pic || o.vod_pic_slide || o.vod_pic_screenshot || o.vod_pic_thumb || '').trim();
  /* v1.5.69：用 base64url 替代 URL 编码 —— 壳若对 % 再编码一次会拼出错误地址，
     base64url 只有字母数字和 -_ ，不会被二次转义 */
  o.vod_pic = pic ? (origin + '/api/dimg/b/' + Buffer.from(pic, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.jpg') : '';
  o.vod_pic_slide = o.vod_pic;
  o.vod_pic_thumb = o.vod_pic;
  if (o.vod_play_url) {
    o.vod_play_url = String(o.vod_play_url).split('$$$').map(block =>
      block.split('#').map(seg => {
        const i = seg.indexOf('$');
        if (i < 0) return seg;
        const name = seg.slice(0, i);
        let u = seg.slice(i + 1).trim();
        /* 上游有 /share/<id>/<ep> 这种网页地址，换成同源的 /play/.../index.m3u8 才能播 */
        if (/\/share\//.test(u)) u = u.replace(/\/share\/(\d+)\/([^\/?#]+).*$/, '/play/$1/$2/index.m3u8');
        return name + '$' + u;
      }).join('#')
    ).join('$$$');
  }
  return o;
}
/* v1.5.66：列表返回时后台预热海报 —— 壳切站/翻页时图片已在缓存里，不会一片空白 */
function tvboxPrewarm(list) {
  try {
    const encs = [];
    for (const v of (list || []).slice(0, 12)) {
      const m = /\/api\/dimg\/u\/([^?#]+)/.exec(String(v && v.vod_pic || ''));
      if (m) encs.push(m[1]);
    }
    if (!encs.length) return;
    let i = 0;
    const run = async () => {
      while (i < encs.length) {
        const e = encs[i++];
        try { await fetch('http://127.0.0.1:' + PORT + '/api/dimg/u/' + e, { signal: AbortSignal.timeout(8000) }); } catch (x) {}
      }
    };
    for (let k = 0; k < 4; k++) run();
  } catch (e) {}
}
function tvboxStations(user) {
  const pool = (config.collectList || []).concat(config.officialList || []);
  const out = [], seen = {};
  for (const s of pool) {
    if (!s || s.emby || !s.api) continue;
    const api = String(s.api).replace(/\/+$/, '').toLowerCase();
    if (!/api\.php/.test(api) || seen[api]) continue;
    if (!stationEnabled(s.id) || !stationAllowed(user, s.id)) continue;
    seen[api] = 1; out.push(s);
  }
  return out;
}
/* v1.5.23：官方视频接口 —— 与采集站同套苹果CMS 采集通道，区别在于来源被标记为 official（前端/播放页可据此打「官方」标签），
   内容检索与播放完全一致（播放最终都走「解析地址」?url= 解析）。两者合并进统一检索，前台无需区分来源。 */
if (!Array.isArray(config.officialList)) config.officialList = [];
/* 合并采集站 + 官方接口为统一检索源（各自带 official 标记） */
function allCatalogStations() {
  const out = [
    ...(config.collectList || []).map(s => Object.assign({}, s, { official: false })),
    ...(config.officialList || []).map(s => Object.assign({}, s, { official: true }))
  ];
  const em = embyStation();
  if (em) out.push(em);   /* v1.5.41：Emby 客户端虚拟站 */
  return out;
}
/* 按 id 找采集站或官方接口（id 全局唯一：官方接口统一 of_ 前缀） */
function findCatalogStation(id) {
  const hit = (config.collectList || []).concat(config.officialList || []).find(s => s.id === id);
  if (hit) return hit;
  if (id === EMBY_SID) return embyStation();
  return null;
}

/* v1.5.40-web：host 网络容器访问「宿主机自身 LAN IP」的坑。
   8890 用 network_mode: host，与宿主机同一网络栈；容器内 fetch 192.168.2.225:6580
   实测 TIMEOUT / ECONNRESET（8s AbortError），而 127.0.0.1:6580 12ms 就 200。
   浏览器/局域网设备从外部访问 LAN IP 完全正常，所以只有「服务端自己发请求」这一侧要改写。
   这里把命中本机任一网卡地址的 URL，在服务端请求时改写成回环（端口/路径/查询原样保留）；
   下发到浏览器的播放地址仍保持原始 LAN IP，不受影响。外网域名一律不动。 */
let LOCAL_HOSTS = null;
function localHosts() {
  if (LOCAL_HOSTS) return LOCAL_HOSTS;
  const s = new Set(['localhost', '127.0.0.1', '::1']);
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const it of (list || [])) if (it && it.address) s.add(it.address);
    }
  } catch (e) {}
  LOCAL_HOSTS = s;
  return s;
}
function localFetchUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    if (!localHosts().has(u.hostname)) return raw;   /* 外网域名原样，不改 */
    u.hostname = '127.0.0.1';
    return u.toString();
  } catch (e) { return raw; }
}
async function collectRaw(station, qs) {
  /* v1.5.41：Emby 客户端虚拟站（通过 Emby REST API 拉库，返回苹果CMS 格式） */
  if (station && station.emby) return embyCms('ac=videolist&' + qs);
  const cb = station.api.replace(/\/$/, '');
  const url = cb.includes('/api.php/provide/vod') ? `${cb}/?ac=videolist&${qs}` : `${cb}/api.php/provide/vod/?ac=videolist&${qs}`;
  log('info', 'collect', '请求 ' + url.slice(0, 160));
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(localFetchUrl(url), { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    return await r.json();
  } finally { clearTimeout(t); }
}

/* ---------- v1.5.27c：采集站栏目分类（自动获取 / 缓存 / 持久化） ----------
   苹果CMS 常见三种形态：?ac=class 或 ?ac=list 直接返回分类数组（顶层 class / list），
   只开放列表接口的站则在 ?ac=videolist&pg=1 的影片条目里带 type_id / type_name。
   三路并发探测后按 id 去重合并；结果缓存 6 小时并写入 config.collectCats，重启不丢。
   /api/home 给每个采集栏目带 cats，前台在站点标题后横向渲染。 */
const STATION_CATS = new Map();       // stationId -> {t, cats:[{id,name}]}
/* v1.5.27d：点击某分类后站方不给专属内容（fallback 到站内最新列表）→ 视为「实际没内容」，
   首页不再展示这个标签。只存内存（重启自动复位），避免一次网络抖动把分类永久隐藏；
   若该站所有分类都被标记，说明是站方整体不开放筛选，全部保留并如实提示。 */
const CAT_BAD = new Map();            // stationId -> Set(tid)
function catBadHas(sid, tid) { const s = CAT_BAD.get(String(sid)); return !!(s && s.has(String(tid))); }
function catBadClear(sid) { if (sid) CAT_BAD.delete(String(sid)); else CAT_BAD.clear(); }
function catBadMark(sid, tid) {
  const k = String(sid);
  let s = CAT_BAD.get(k);
  if (!s) { s = new Set(); CAT_BAD.set(k, s); }
  s.add(String(tid));
  const ent = STATION_CATS.get(k) || (config.collectCats || {})[k] || {};
  const total = (ent.cats || []).length;
  if (total && s.size >= total) {
    CAT_BAD.delete(k);
    log('info', 'home', '分类：站点 ' + k + ' 整体不开放分类筛选，保留全部标签');
  } else {
    log('info', 'home', '分类：' + k + '/' + tid + ' 无专属内容，已从首页标签隐藏');
  }
}
const _catsPending = {};              // 防同一站并发重复拉
const CATS_TTL = 6 * 3600 * 1000;
let _catsSaveTimer = null;

/* ---------- v1.5.27d：分类内容页缓存（修「点击分类切换卡顿」） ----------
   原本每次点击都要并发拉最多 6 个子分类（每个 9s 超时），前台得等最慢的那个回来。
   现在「站点|分类|页」结果缓存 10 分钟，并在自动获取分类的探测阶段就把第 1 页预存好，
   首次点击就命中缓存，来回切换也不再打上游。 */
const CAT_PAGE_CACHE = new Map();     // 'sid|tid|pg' -> {t, items, fallback}
const CAT_PAGE_TTL = 10 * 60 * 1000;
const catPageKey = (sid, tid, pg) => String(sid) + '|' + String(tid) + '|' + Number(pg || 1);
function catPageGet(sid, tid, pg) {
  const k = catPageKey(sid, tid, pg), e = CAT_PAGE_CACHE.get(k);
  if (e && Date.now() - e.t < CAT_PAGE_TTL) return e;
  if (e) CAT_PAGE_CACHE.delete(k);
  return null;
}
function catPagePut(sid, tid, pg, items, fallback) {
  CAT_PAGE_CACHE.set(catPageKey(sid, tid, pg), { t: Date.now(), items: items || [], fallback: !!fallback });
  if (CAT_PAGE_CACHE.size > 1200) {
    const arr = Array.from(CAT_PAGE_CACHE.entries()).sort((a, b) => a[1].t - b[1].t);
    arr.slice(0, 300).forEach(x => CAT_PAGE_CACHE.delete(x[0]));
  }
}
function catPageInvalidate(sid) {
  const pre = String(sid) + '|';
  for (const k of CAT_PAGE_CACHE.keys()) if (k.startsWith(pre)) CAT_PAGE_CACHE.delete(k);
}
function catPageClearAll() { CAT_PAGE_CACHE.clear(); }
function homeItemsFromRaw(list, sid) {
  return (list || []).slice(0, HOME_PAGE_SIZE).map(v => ({
    id: v.vod_id, title: v.vod_name, media: 'collect', poster: v.vod_pic || '',
    year: v.vod_year || '', score: 0, station: sid
  }));
}
/* 探测单个分类是否真有内容：有子分类时用子分类 id（实测一级 id 多数站返回 0 条），
   第一个命中就停，最多 2 次请求；返回合并后的原始条目，顺带当第 1 页缓存用。 */
async function probeCatItems(station, catId, children) {
  const kids = (children && children[catId] || []).slice(0, 3);
  const ids = kids.length ? kids : [String(catId)];
  const seen = {}, list = [];
  for (const k of ids) {
    const qs = 'ac=videolist&t=' + encodeURIComponent(k) + '&pg=1';
    let j = await collectApiJson(station, qs, 3500).catch(() => null);
    /* 偶发超时/空响应重试一次：否则一个抖动就会把真实有内容的分类误删（实测「厂长-电影片」踩过） */
    if (!(j && j.list && j.list.length)) j = await collectApiJson(station, qs, 2500).catch(() => null);
    const arr = (j && j.list) || [];
    if (!arr.length) continue;
    for (const v of arr) {
      if (!v || v.vod_id == null) continue;
      const key = String(v.vod_id);
      if (seen[key]) continue;
      seen[key] = 1; list.push(v);
    }
    break;
  }
  return list;
}
async function collectApiJson(station, qs, timeoutMs) {
  /* v1.5.41：Emby 客户端虚拟站（通过 Emby REST API 拉库，返回苹果CMS 格式） */
  if (station && station.emby) return embyCms(qs);
  const cb = String(station.api || '').replace(/\/+$/, '');
  const base = cb.includes('/api.php/provide/vod') ? cb + '/' : cb + '/api.php/provide/vod/';
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || 4000);
  try {
    const r = await fetch(localFetchUrl(base + '?' + qs), { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    const txt = await r.text();
    return JSON.parse(String(txt).replace(/^\uFEFF/, '').trim());
  } finally { clearTimeout(t); }
}
function catsCollectFrom(j, acc) {
  if (!j || typeof j !== 'object') return;
  const seen = {};
  acc.cats.forEach(c => { seen[c.id] = 1; });
  const add = (id, name, pid) => {
    id = String(id == null ? '' : id).trim();
    name = String(name == null ? '' : name).trim();
    if (!id || !name || id.length > 20 || name.length > 16 || seen[id]) return;
    seen[id] = 1; acc.cats.push({ id, name, pid: String(pid == null ? '' : pid) });
  };
  const sample = v => {
    const t = v && (v.type_id != null ? v.type_id : v.vod_cid);
    if (t != null) {
      const s = String(t).trim();
      if (s) {
        if (acc.sampleTids.length < 8 && acc.sampleTids.indexOf(s) < 0) acc.sampleTids.push(s);
        /* v1.5.27d：完整统计「影片库里真实出现过的 type_id」，作为分类是否有内容的旁证。
           探测请求偶发超时时靠它兜底，站方忽略 t= 时靠它剔掉确实没内容的分类。 */
        acc.contentTids = acc.contentTids || {};
        acc.contentTids[s] = (acc.contentTids[s] || 0) + 1;
      }
    }
    const nm = v && (v.type_name != null ? v.type_name : v.vod_class);
    if (nm != null) {
      const s2 = String(nm).trim();
      if (s2) { acc.contentNames = acc.contentNames || {}; acc.contentNames[s2] = 1; }
    }
  };
  /* 影片列表只用来采样「确实有内容的 type_id」，绝不把片名 / vod_id 当分类 */
  const movies = Array.isArray(j.list) ? j.list : [];
  movies.forEach(v => { if (v && typeof v === 'object' && (v.vod_id != null || v.vod_name != null)) sample(v); });
  /* 苹果CMS 标准：ac=class 顶层 class 数组，元素形如 {type_id,type_pid,type_name}，
     type_pid=0 是一级分类（电影/连续剧/综艺），非 0 是子分类（动作片/国产剧…）。
     实测多数采集站 t=<一级id> 返回空，t=<子分类id> 才有内容，所以必须记住父子关系。 */
  let found = false;
  ['class', 'types', 'type', 'category', 'categories'].forEach(k => {
    const arr = j[k]; if (!Array.isArray(arr)) return;
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      if (it.vod_id != null || it.vod_name != null) { sample(it); continue; }
      const id = it.type_id != null ? it.type_id : (it.tid != null ? it.tid : (it.id != null ? it.id : it.cat_id));
      const nm = it.type_name != null ? it.type_name : (it.tname != null ? it.tname : (it.name != null ? it.name : it.cat_name));
      const pid = it.type_pid != null ? it.type_pid : (it.parent_id != null ? it.parent_id : it.pid);
      if (id != null && nm != null) { add(id, nm, pid); found = true; }
    }
  });
  /* 站方没有分类数组时，才从影片条目里的 type_id/type_name 兜底。
     必须限制「只兜底一次」：rs 里有多页 videolist，否则每一页都会把影片条目再当分类加一遍。 */
  if (!found && !acc.cats.length) {
    for (const v of movies) {
      if (!v || typeof v !== 'object') continue;
      add(v.type_id != null ? v.type_id : v.vod_cid,
          v.type_name != null ? v.type_name : v.vod_class, '');
    }
  }
}
function catsPersist(id, val) {
  try {
    config.collectCats = config.collectCats || {};
    /* 必须存完整结构：之前只存 {t,cats}，children / sampleTids / 版本号全丢，
       重启后缓存被判过期且父子关系丢失，分类筛选又退回「一级 id 拉不到内容」。 */
    config.collectCats[id] = {
      v: val.v, t: val.t, cats: val.cats,
      /* v1.5.28：全量目录（含子目录、未经前台展示过滤）单独落盘，
         权限设置用它列清单 —— 站方以后新增的分类目录会自动出现在权限设置里。 */
      allCats: val.allCats || val.cats,
      children: val.children || {}, sampleTids: val.sampleTids || []
    };
    if (_catsSaveTimer) return;      /* 多站并发刷新合并成一次写盘 */
    _catsSaveTimer = setTimeout(() => { _catsSaveTimer = null; try { saveConfig(); } catch (e) {} }, 900);
  } catch (e) {}
}
/* 旧格式（只有 cats）一律视为过期，强制重拉，否则上一版写进 config.collectCats 的
   扁平分类会一直沿用，新逻辑不生效。
   v3：分类经过「实际有内容」探测过滤；
   v4：探测改带超时重试 + 影片库 type_id 旁证，旧 v3 缓存强制重拉一次；
   v5：取消前 12 个截断 + 新增 allCats 全量目录（供权限设置自动列出）。
       旧 v4 缓存没有 allCats，必须重拉一次，否则后台权限清单会缺目录。 */
const CATS_VER = 5;
function catsCached(id) {
  const h = STATION_CATS.get(id) || (config.collectCats || {})[id] || null;
  return (h && h.v === CATS_VER) ? h : null;
}
async function refreshStationCats(station, force) {
  const id = String((station && station.id) || '');
  if (!id) return [];
  const hit = catsCached(id);
  if (!force && hit && (hit.cats || []).length && Date.now() - (hit.t || 0) < CATS_TTL) return hit.cats;
  /* 多取 2 页影片：用于统计「影片库里真实出现过的 type_id」，让空分类判定更稳、
     也让站方忽略 t= 参数时仍然能剔掉确实没内容的分类。5 个请求并发，不拖慢探测。 */
  const rs = await Promise.all(['ac=class', 'ac=list', 'ac=videolist&pg=1', 'ac=videolist&pg=2', 'ac=videolist&pg=3']
    .map(q => collectApiJson(station, q, 4000).catch(() => null)));
  const acc = { cats: [], sampleTids: [], contentTids: {}, contentNames: {} };
  rs.forEach(j => catsCollectFrom(j, acc));
  /* 父子映射：children[一级id] = [子分类id…] */
  const children = {};
  let hasPid = false;
  acc.cats.forEach(c => {
    if (c.pid && c.pid !== '0' && c.pid !== 'undefined' && c.pid !== 'null') {
      (children[c.pid] = children[c.pid] || []).push(c.id);
      hasPid = true;
    }
  });
  /* v1.5.28：取消「扁平目录只取前 12 个」的截断 —— 用户点名「首页栏目管理最多只能显示 12 个」，
     站方分类多的时候后面的目录既不在前台标签里、也不会出现在权限设置里。
     现在：有父子结构 → 前台横向只展示一级（保持清爽），但全量目录另存 allCats；
           扁平结构 → 全部目录都展示（横向标签栏可滑动）。
     两个上限都从 12/24 提到 60，安全兜底仍保留，避免异常站点几百个分类打爆请求。 */
  let cats = hasPid ? acc.cats.filter(c => !c.pid || c.pid === '0') : acc.cats.slice();
  cats.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0) || String(a.id).localeCompare(String(b.id)));
  /* 全量目录（含子目录）用于权限设置：以后新增的目录自动出现在权限清单里 */
  const allCats = acc.cats.slice()
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0) || String(a.id).localeCompare(String(b.id)))
    .slice(0, 60).map(c => ({ id: String(c.id), name: c.name }));
  cats = cats.slice(0, 60).map(c => ({ id: String(c.id), name: c.name }));
  /* v1.5.27d：过滤「实际没有内容」的空分类（用户点名要求）。
     分批 4 个并发探测，避免一次对上游打出几十个请求；探测结果顺手预存成该分类第 1 页，
     前台首次点击直接命中缓存，不再等一轮上游请求。 */
  catPageInvalidate(id);
  catBadClear(id);        /* 重新探测过，之前「无内容」的判断全部复位 */
  const hits = [];
  for (let i = 0; i < cats.length; i += 4) {
    const batch = cats.slice(i, i + 4);
    const rs = await Promise.all(batch.map(c => probeCatItems(station, c.id, children).catch(() => [])));
    rs.forEach((list, k) => hits.push({ cat: batch[k], list: list || [] }));
  }
  const anyContent = hits.some(h => h.list.length);
  /* 有些采集站直接忽略 t= 参数，任何分类都返回同一份「最新列表」。
     用每条命中的首个 vod_id 做指纹：全部相同 = 站方没开放分类筛选，探测结果不可信。 */
  const fps = hits.filter(h => h.list.length).map(h => String(h.list[0] && h.list[0].vod_id));
  const noFilter = fps.length > 1 && fps.every(x => x === fps[0]);
  /* 影片库旁证：分类自己 / 它的子分类 id 在前 3 页影片里真实出现过，或分类名出现过。
     ① 探测偶发超时时不误删；② t= 失效时仍能剔掉确实没内容的分类。 */
  const tids = acc.contentTids || {}, cnames = acc.contentNames || {};
  const hasEvidence = Object.keys(tids).length > 0;
  const evidence = c => {
    const ids = [String(c.id)].concat((children[c.id] || []).map(String));
    return ids.some(k => tids[k] > 0) || !!cnames[c.name];
  };
  let kept = cats;
  if (noFilter && hasEvidence) kept = cats.filter(evidence);
  else if (anyContent) kept = hits.filter(h => h.list.length || (hasEvidence && evidence(h.cat))).map(h => h.cat);
  else if (hasEvidence) kept = cats.filter(evidence);   /* 站方整体探测不通 */
  if (kept.length || !hasEvidence) cats = kept;          /* 证据体系对不上时保留原样，绝不删光 */
  if (!noFilter) hits.forEach(h => {
    if (!h.list.length) return;
    try { collectRawPut(id, h.list); } catch (e) {}
    catPagePut(id, h.cat.id, 1, homeItemsFromRaw(h.list, id), false);
  });
  const val = { v: CATS_VER, t: Date.now(), cats, allCats, children, sampleTids: acc.sampleTids.slice(0, 8) };
  STATION_CATS.set(id, val);
  catsPersist(id, val);
  return val.cats;
}
async function ensureStationCats(station) {
  const id = String((station && station.id) || '');
  if (!id) return [];
  const hit = catsCached(id);
  const ttl = (hit && (hit.cats || []).length) ? CATS_TTL : 5 * 60 * 1000;   /* 拉不到时 5 分钟后再试 */
  if (hit && Date.now() - (hit.t || 0) < ttl) {
    if (!STATION_CATS.has(id)) STATION_CATS.set(id, hit);
    return hit.cats || [];
  }
  if (_catsPending[id]) return _catsPending[id];
  const job = refreshStationCats(station, true)
    .then(c => { delete _catsPending[id]; if (c && c.length) { try { homeInvalidate(); } catch (e) {} } return c; })
    .catch(() => { delete _catsPending[id]; return []; });
  _catsPending[id] = job;
  /* 首页不能被分类探测拖住：最多等 2.6s，后台继续拉完写缓存，下一次 /api/home 就能带上 */
  return await Promise.race([job, new Promise(r => setTimeout(() => r([]), 2600))]);
}
function autoFetchCats(st) {
  try { refreshStationCats(st, true).then(() => { try { homeInvalidate(); } catch (e) {} }).catch(() => {}); } catch (e) {}
}

/* ========== v1.5.41：Emby / Jellyfin 客户端（虚拟采集站，复用首页/搜索/播放链路） ==========
   大哥的真实媒体库在飞牛 Emby（emby-server 8096 / embyek-server-2 8097），里面扫的是
   dian115 生成的 .strm（内容即网盘直链 URL）。AIStream 连 Emby 拉库，播放时由 Emby 的
   PlaybackInfo 拿到 strm 内直链，播放器直连网盘播放（302 / 直链，不占本上行）。
   本模块把 Emby 响应转成苹果CMS 格式，喂给 collectRaw / collectApiJson 短路分支，
   从而首页栏目 / 搜索 / 详情 / 播放全部走既有链路，无需改前台。 */
const EMBY_SID = 'emby';

/* 虚拟采集站：仅当后台启用且填了地址+Key 才注入 */
function embyStation() {
  const e = config.emby;
  if (!e || !e.enabled || !e.url || !e.apiKey) return null;
  return { id: EMBY_SID, name: e.name || 'Emby 媒体库', api: e.url + '/emby', emby: true, official: false };
}

/* Emby REST 调用：带 API Key（X-Emby-Token），host 网络容器改写 LAN IP 为回环 */
async function embyReq(path, params, method, body) {
  const e = config.emby;
  let url = e.url + path;
  if (params) {
    const qs = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
    url += (path.indexOf('?') >= 0 ? '&' : '?') + qs;
  }
  const headers = { 'Accept': 'application/json', 'X-Emby-Token': e.apiKey, 'User-Agent': 'AIStream/1.5.42' };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(localFetchUrl(url), {
      method: method || 'GET', headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    if (!r.ok) throw new Error('Emby ' + path + ' -> ' + r.status);
    const txt = await r.text();
    return txt ? JSON.parse(txt) : null;
  } finally { clearTimeout(t); }
}

/* 把 Emby Item 转成苹果CMS 单条（列表用；播放地址占位，详情才取直链） */
function embyItemToList(it) {
  const tag = it.ImageTags && it.ImageTags.Primary;
  return {
    vod_id: it.Id,
    vod_name: it.Name || '未命名',
    vod_year: it.ProductionYear || '',
    vod_remarks: it.Type === 'Series' ? '剧集' : (it.Type === 'Movie' ? '电影' : (it.Type || '')),
    vod_content: (it.Overview || '').slice(0, 200),
    vod_pic: it.Id ? (`/api/emby-img/` + it.Id + (tag ? ('?tag=' + encodeURIComponent(tag)) : '')) : '',
    type_id: '1', type_name: 'Emby',
    vod_play_from: 'emby',
    vod_play_url: 'emby$' + it.Id   /* 占位，详情阶段才解析成真实直链 */
  };
}

/* 取播放直链：Emby PlaybackInfo 返回的 MediaSources[].Path / DirectStreamUrl。
   对 strm 文件，Emby 会把 strm 内部的网盘直链作为源返回（直接 302/直链给播放器）。
   若返回的是 Emby 自身 stream 地址（/Videos/{id}/stream），则补 Key 让它可访问。 */
async function embyPlayUrl(itemId) {
  try {
    const pb = await embyReq('/Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', {
      UserId: '', StartIndex: 0, EnableImages: false, EnableUserData: false
    }, 'POST', { UserId: '', DeviceProfile: { MaxStreamingBitrate: 120000000, MaxStaticBitrate: 120000000,
      ContainerProfiles: [], TranscodingProfiles: [], DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }],
      CodecProfiles: [], SubtitleProfiles: [] }, MediaSourceId: '', LiveStreamId: '' });
    const srcs = (pb && pb.MediaSources) || [];
    let fallbackHttp = null;
    for (const ms of srcs) {
      let u = ms.DirectStreamUrl || ms.Path || '';
      if (!u) continue;
      /* strm 直链：http(s) 外链直接给播放器 */
      if (/^https?:\/\//i.test(u)) return { url: u, d302: false };
      /* 某些情况下直链落在 Path 上，记一笔作兜底 */
      if (ms.Path && /^https?:\/\//i.test(ms.Path)) fallbackHttp = ms.Path;
      /* Emby 自身 /Videos/{id}/stream 路径：补 Key 让播放器可访问（本地网络） */
      if (/^\/Videos\//i.test(u) || /\/Videos\//i.test(u)) {
        const sep = u.indexOf('?') >= 0 ? '&' : '?';
        return { url: config.emby.url + u + sep + 'api_key=' + encodeURIComponent(config.emby.apiKey), d302: false };
      }
      return { url: config.emby.url + u, d302: false };
    }
    /* PlaybackInfo 没拿到直链时，回退到 Item 本身的 Path / MediaSources（strm 文件常为网盘直链） */
    if (fallbackHttp) return { url: fallbackHttp, d302: false };
    try {
      const it = await embyReq('/Items/' + encodeURIComponent(itemId), { Fields: 'Path,MediaSources' });
      const p = it && (it.Path || (it.MediaSources && it.MediaSources[0] && (it.MediaSources[0].Path || it.MediaSources[0].DirectStreamUrl)));
      if (p && /^https?:\/\//i.test(p)) return { url: p, d302: false };
    } catch (e2) {}
    return null;
  } catch (e) { log('error', 'emby', 'PlaybackInfo ' + itemId + ' 失败: ' + (e.message || e)); return null; }
}

/* 详情：把 Emby Item 转苹果CMS detail，并补真实播放直链；剧集则拉分集平铺 */
async function embyItemToDetail(it) {
  const base = embyItemToList(it);
  const out = {
    vod_id: it.Id, vod_name: it.Name || '未命名', vod_year: it.ProductionYear || '',
    vod_content: (it.Overview || '').slice(0, 600),
    vod_actor: (it.People || []).filter(p => /演员|Actor/i.test(p.Type || '')).map(p => p.Name).join(','),
    vod_director: (it.People || []).filter(p => /导演|Director/i.test(p.Type || '')).map(p => p.Name).join(','),
    vod_area: (it.Studios || []).map(s => s.Name).join(','),
    vod_class: (it.Genres || []).join(','),
    vod_pic: base.vod_pic,
    type_id: '1', type_name: 'Emby'
  };
  try {
    if (it.Type === 'Series') {
      /* 剧集：拉所有季的分集，平铺成 线路$集名$url#... */
      const eps = await embyReq('/Shows/' + encodeURIComponent(it.Id) + '/Episodes', {
        UserId: '', Fields: 'Name,IndexNumber,ParentIndexNumber,Id,Path', Recursive: true, SortBy: 'ParentIndexNumber,IndexNumber'
      });
      const groups = {};
      for (const ep of (eps && eps.Items) || []) {
        const season = ep.ParentIndexNumber || 1;
        if (!groups[season]) groups[season] = [];
        groups[season].push(ep);
      }
      const urls = [];
      for (const season of Object.keys(groups)) {
        const label = '第' + season + '季';
        const seg = [];
        for (const ep of groups[season].sort((a, b) => (a.IndexNumber || 0) - (b.IndexNumber || 0))) {
          const pu = await embyPlayUrl(ep.Id);
          if (pu && pu.url) seg.push((ep.IndexNumber || 1) + ' ' + (ep.Name || '') + '$' + pu.url);
        }
        if (seg.length) urls.push(label + '$' + seg.join('#'));
      }
      out.vod_play_from = urls.map(u => u.split('$')[0]).join('$$$');
      out.vod_play_url = urls.map(u => u.split('$').slice(1).join('$')).join('$$$');
    } else {
      const pu = await embyPlayUrl(it.Id);
      if (pu && pu.url) {
        out.vod_play_from = '直链';
        out.vod_play_url = '正片$' + pu.url;
      }
    }
  } catch (e) { log('error', 'emby', 'detail ' + it.Id + ' 失败: ' + (e.message || e)); }
  return out;
}

/* 苹果CMS 兼容层：qs 是既有采集链路使用的参数（ac=videolist&pg=N / ac=detail&ids=X / wd=搜索） */
async function embyCms(qs) {
  const q = new URLSearchParams(qs || '');
  const ac = q.get('ac') || '';
  const e = config.emby;
  const fields = 'Name,Id,ProductionYear,Overview,ImageTags,Path,Type';
  if (ac === 'detail' || ac === 'videolist_detail') {
    const ids = (q.get('ids') || '').split(',').filter(Boolean);
    if (!ids.length) return null;
    const it = await embyReq('/Items/' + encodeURIComponent(ids[0]), { Fields: fields });
    if (!it) return null;
    const detail = await embyItemToDetail(it);
    return detail;
  }
  if (ac === 'class' || ac === 'list') {
    return { code: 1, msg: '分类', page: 1, pagecount: 1, limit: '20', total: '1',
      class: [{ type_id: '1', type_name: e.name || 'Emby', type_count: '1' }], list: [] };
  }
  const wd = (q.get('wd') || '').trim();
  const pg = Math.max(1, parseInt(q.get('pg') || '1', 10) || 1);
  const limit = 20;
  const params = {
    IncludeItemTypes: 'Movie,Series', Recursive: true, StartIndex: (pg - 1) * limit, Limit: limit,
    SortBy: 'SortName', SortOrder: 'Ascending', Fields: fields, ImageTypeLimit: 1, EnableImageTypes: 'Primary'
  };
  if (wd) params.SearchTerm = wd;
  const j = await embyReq('/Items', params);
  const total = (j && j.TotalRecordCount) || 0;
  const list = ((j && j.Items) || []).map(embyItemToList);
  return {
    code: 1, msg: '数据列表', page: pg, pagecount: Math.max(1, Math.ceil(total / limit)),
    limit: String(limit), total: String(total), list
  };
}

/* Emby 海报代理（带 Key，服务端拉取后回传；避免把 Key 暴露给前端 / 走 dimg 白名单） */
async function embyImg(req, res, itemId) {
  const e = config.emby;
  if (!e || !e.enabled || !e.apiKey) { res.writeHead(404); return res.end(); }
  const tag = req.query.tag || '';
  let url = e.url + '/Items/' + itemId + '/Images/Primary';
  if (tag) url += '?tag=' + encodeURIComponent(tag);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(localFetchUrl(url), { headers: { 'X-Emby-Token': e.apiKey, 'User-Agent': 'AIStream/1.5.42' }, signal: ctrl.signal });
    if (!r.ok) { res.writeHead(r.status); return res.end(); }
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = String(r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400', 'X-Emby-Img': '1' });
    return res.end(buf);
  } catch (e2) { res.writeHead(502); res.end(); }
  finally { clearTimeout(t); }
}

function parsePlay(v) {
  const froms = (v.vod_play_from || '').split('$$$');
  const blocks = (v.vod_play_url || '').split('$$$');
  const sources = [];
  for (let i = 0; i < froms.length; i++) {
    const eps = (blocks[i] || '').split('#').map(e => {
      const idx = e.lastIndexOf('$');
      const raw = e.slice(idx + 1);
      let f = null;
      let on = false;
      return { name: e.slice(0, idx), url: f ? f.url : raw,
        d302: on,
        strmDirect: on ? f.directUrl : '', strmRelay: on ? f.relayUrl : '',
        strmMode: on ? f.mode : '' };
    }).filter(e => e.url);
    if (eps.length) sources.push({ from: froms[i] || ('线路' + (i + 1)), episodes: eps });
  }
  return sources;
}


/* v72：采集站原始条目缓存。
   很多采集站（典型：360zy）只开放「列表」接口，wd 搜索 / ids 精确取都是关的，
   于是首页看着有卡片，点进去却报「暂无片源」。这里把每次列表拉取的原始条目按 vod_id 存一份，
   播放时直接用 id 从缓存里取原始条目解析播放地址，不再依赖站方开不开搜索。 */
const COLLECT_RAW = new Map();   // stationId -> {t, map:{vod_id: raw}}，60 分钟 TTL
/* v1.5.27e：一条原始条目是否真的带「可播放线路」。
   列表 / 分类接口常返回精简条目（没有 vod_play_from / vod_play_url），
   老版 collectById 命中缓存就 return，缓存越热越容易解析出空线路 → 偶发「暂无片源」。 */
function rawPlayable(v) {
  if (!v) return false;
  try { return parsePlay(v).length > 0; } catch (e) { return false; }
}
function collectRawPut(sid, list) {
  let e = COLLECT_RAW.get(sid);
  if (!e || Date.now() - e.t > 3600000) { e = { t: Date.now(), map: {} }; COLLECT_RAW.set(sid, e); }
  for (const v of (list || [])) {
    if (!v || v.vod_id == null) continue;
    const k = String(v.vod_id);
    const old = e.map[k];
    /* 精简条目绝不覆盖缓存里已经拿到的完整条目（否则一次分类刷新会把线路抹掉） */
    if (old && rawPlayable(old) && !rawPlayable(v)) continue;
    e.map[k] = v;
  }
  if (COLLECT_RAW.size > 40) { let del = COLLECT_RAW.size - 40; for (const k of COLLECT_RAW.keys()) { if (del-- <= 0) break; COLLECT_RAW.delete(k); } }
  return e;
}
function collectRawGet(sid, vid) {
  const e = COLLECT_RAW.get(sid);
  if (!e || Date.now() - e.t > 3600000) return null;
  return e.map[String(vid)] || null;
}
/* v1.5.10：片名归一化（去空白/标点/季尾缀），供缓存按名兜底 */
function normCollectName(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s：:·，,。.\-—_（()）\[\]【】'""]+/g, '')
    .replace(/第[一二三四五六七八九十0-9]+季|season\s*\d+/gi, '');
}
/* v1.5.10：从首页列表缓存里按片名精确找条目。
   无水印这类站把 wd 搜索关了（返回纯文本「暂不支持搜索」），按名搜索必然扑空，
   这些站在聚合里永远缺席 → 换源面板就少了它们的线路。首页栏目拉列表时原始条目已进
   COLLECT_RAW 缓存，这里按名兜底把线路找回来。 */
function collectRawByName(station, name) {
  const e = COLLECT_RAW.get(station.id);
  if (!e || Date.now() - e.t > 3600000) return [];
  const n = normCollectName(name);
  if (!n) return [];
  return Object.values(e.map).filter(v => v && normCollectName(v.vod_name) === n);
}
const BYID_INFLIGHT = new Map();   // stationId|vid -> Promise：预热与播放页并发时只打一次上游
/* v1.5.27e 按 id 精确取：
   ① 缓存命中也必须「带线路」才算命中（精简条目不算）；
   ② 不带线路时并行向站方要 ids= 详情 + wd= 同名搜索（原来串行只试 ids，站方关了就直接空手）；
   ③ 上游都不给线路，再从同站列表缓存里按片名捞带线路的完整条目；
   ④ fresh=1 绕开缓存重拉，供播放页判「暂无片源」前做最后一次确认。 */
async function collectById(station, vid, fresh) {
  const ikey = station.id + '|' + vid + (fresh ? '|f' : '');
  const running = BYID_INFLIGHT.get(ikey);
  if (running) return running;
  const task = (async () => {
    const hit = fresh ? null : collectRawGet(station.id, vid);
    if (rawPlayable(hit)) return hit;
    const nm0 = (hit && hit.vod_name) || '';
    const jobs = [collectRaw(station, 'ids=' + encodeURIComponent(vid)).catch(() => null)];
    if (nm0) jobs.push(collectRaw(station, 'wd=' + encodeURIComponent(nm0)).catch(() => null));
    let jIds = null, jWd = null;
    try { [jIds, jWd] = await Promise.all(jobs); } catch (e) {}
    let detail = null;
    for (const pair of [[jIds, true], [jWd, false]]) {
      const j = pair[0], exact = pair[1];
      const list = (j && j.list) || [];
      if (!list.length) continue;
      collectRawPut(station.id, list);
      const n = normCollectName(nm0);
      const cand = list.filter(rawPlayable).find(v => exact
        ? String(v && v.vod_id) === String(vid)
        : (!n || normCollectName(v && v.vod_name) === n));
      if (cand) return cand;
      if (!detail) detail = list.find(v => String(v && v.vod_id) === String(vid)) || list[0];
    }
    const name = nm0 || (detail && detail.vod_name) || '';
    if (name) {
      const alt = collectRawByName(station, name).find(rawPlayable);
      if (alt) return alt;
    }
    /* 没线路也把条目交回去：上层还要靠它拿片名 / 简介 / 海报，并由 /api/play 继续兜底 */
    return detail || hit || null;
  })();
  BYID_INFLIGHT.set(ikey, task);
  try { return await task; } finally { BYID_INFLIGHT.delete(ikey); }
}
function collectDetail(v) {
  if (!v) return null;
  /* 有的站只填 vod_blurb（短简介）不填 vod_content，取的时候两个都看；
     还有的站简介里塞了 HTML 实体，直接显示会露出 &nbsp; 这类脏字符 */
  const raw = String(v.vod_content || v.vod_blurb || '');
  const plot = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim().slice(0, 600);
  return {
    plot,
    actors: String(v.vod_actor || '').trim(),
    director: String(v.vod_director || '').trim(),
    type: String(v.type_name || v.vod_class || '').trim(),
    area: String(v.vod_area || '').trim(),
    lang: String(v.vod_lang || '').trim(),
    remark: String(v.vod_remarks || '').trim()
  };
}
/* 直接用「采集站/官方接口 id + 站内 vod_id」取可播结果（不依赖站方搜索接口） */
async function playByVid(sid, vid, user, fresh) {
  if (!stationAllowed(user, sid)) return null;
  const st = findCatalogStation(sid);
  if (!st) return null;
  const raw = await collectById(st, vid, fresh);
  if (!raw) return null;
  return {
    station: st.name, stationId: st.id, id: raw.vod_id, name: raw.vod_name,
    year: raw.vod_year || '', sources: parsePlay(raw),
    detail: collectDetail(raw),
    poster: raw.vod_pic || '',
    official: !!st.official
  };
}
async function collectList(station, pg) {
  try {
    const j = await collectRaw(station, 'pg=' + (pg || 1));
    if (!j || !j.list) return [];
    collectRawPut(station.id, j.list);   /* v72：顺手把原始条目存进缓存，供播放时按 id 取 */
    return j.list.map(v => ({
      id: v.vod_id, name: v.vod_name, year: v.vod_year || '',
      poster: v.vod_pic || '', remark: v.vod_remarks || ''
    }));
  } catch (e) { return []; }
}
async function collectSearch(station, name) {
  try {
    const j = await collectRaw(station, 'wd=' + encodeURIComponent(name));
    if (!j || !j.list) { log('warn', 'collect', station.name + ' 搜「' + name + '」无结果/返回异常'); return []; }
    /* v73c：搜索路径也要带 detail + poster。以前只有按 id 精确取（playByVid）才带，
       从豆瓣卡/分类页降级进来的播放页按片名搜索 → 拿不到简介/演员/海报，
       播放页只能摆「该资源来自采集站」占位文案，「播放历史」里也没图 */
    const r = j.list.map(v => ({
      id: v.vod_id, name: v.vod_name, year: v.vod_year || '',
      poster: v.vod_pic || '', remark: v.vod_remarks || '',
      sources: parsePlay(v), detail: collectDetail(v)
    }));
    log('info', 'collect', station.name + ' 搜「' + name + '」→ ' + r.length + ' 条');
    return r;
  } catch (e) { log('error', 'collect', station.name + ' 搜索失败: ' + (e.message || e)); return []; }
}

const AGG_CACHE = new Map();   // 搜索名 -> {t, out}，5 分钟 TTL：重复搜索直接命中
/* ---------- v1.5.11 采集线路显示名（后台可自定义） ----------
   站长在后台把「厂长 · changzhangm3u8」这类又长又难看的线路名改成好记的短名。
   匹配规则：先精确键「站名|线路原名」，再宽松键「线路原名」；都没配返回 ''（前端用默认拼名）。
   注入点在 /api/play 出口而不是 aggregatePlay 缓存里 —— 改后台设置立即生效，不用等缓存过期。 */
function lineAliasOf(station, from) {
  const la = config && config.lineAlias;
  if (!la || typeof la !== 'object') return '';
  const st = String(station || '').trim(), fr = String(from || '').trim();
  if (st && fr) { const v = la[st + '|' + fr]; if (v) return String(v); }
  if (fr) { const v = la[fr]; if (v) return String(v); }
  return '';
}
function applyLineAliases(results) {
  (results || []).forEach(st => (st.sources || []).forEach(src => { src.alias = lineAliasOf(st.station, src.from); }));
  return results;
}
const AGG_INFLIGHT = new Map();   // ckey -> Promise：起播预热 / 播放页 / 换源并发时只跑一次
async function aggregatePlay(name, user, fresh) {
  const key = String(name || '').trim().toLowerCase();
  const uk = user && user.username ? user.username : 'anon';
  const ckey = key + '|' + uk;
  if (!fresh) {
    const hit = AGG_CACHE.get(ckey);
    if (hit && Date.now() - hit.t < 300000) return hit.out;
  }
  const ikey = ckey + (fresh ? '|f' : '');
  const running = AGG_INFLIGHT.get(ikey);
  if (running) return running;
  const task = (async () => {
    let stations = allCatalogStations();
    /* v1.5.27e：按「当前用户单独设置 > 会员等级设置」过滤采集站，管理员同样生效。
       无 user 时（预约后台巡检 / 未登录）按默认允许，不再有跨用户的全局停用概念。 */
    stations = stations.filter(st => stationAllowed(user, st.id));
    /* 并行搜所有采集站 + 官方接口（原来串行，两站最坏 18s），单站自带 9s 超时。
       v1.5.10：搜索为空的站用 COLLECT_RAW 缓存按名兜底（无水印这类关 wd 搜索的站）。
       v1.5.27e：搜索虽返回条目但全是「精简条目（无线路）」时，同样要补缓存里的完整条目，
       否则换源面板全是空线路、播放页据此误判「暂无片源」。 */
    const rs = await Promise.all(stations.map(st => collectSearch(st, name).catch(() => []).then(arr => {
      const tag = a => a.map(v => Object.assign(v, { station: st.name, stationId: st.id, official: st.official }));
      const fromCache = () => collectRawByName(st, name).filter(rawPlayable).map(v => ({
        id: v.vod_id, name: v.vod_name, year: v.vod_year || '',
        poster: v.vod_pic || '', remark: v.vod_remarks || '',
        sources: parsePlay(v), detail: collectDetail(v),
        station: st.name, stationId: st.id, official: st.official
      }));
      if (arr.length && arr.some(v => (v.sources || []).length)) return tag(arr);
      const cached = fromCache();
      return tag(arr).concat(cached);
    })));
    const out = [];
    for (const r of rs) for (const v of r) out.push({ station: v.station, stationId: v.stationId, id: v.id, name: v.name, year: v.year, poster: v.poster || '', remark: v.remark || '', sources: v.sources, detail: v.detail || null, official: !!v.official });
    /* 带线路的结果排前面：播放器取 results[0].name 做换源聚合，别拿到空壳条目 */
    out.sort((a, b) => ((b.sources || []).length ? 1 : 0) - ((a.sources || []).length ? 1 : 0));
    AGG_CACHE.set(ckey, { t: Date.now(), out });
    if (AGG_CACHE.size > 200) { let del = AGG_CACHE.size - 200; for (const k of AGG_CACHE.keys()) { if (del-- <= 0) break; AGG_CACHE.delete(k); } }
    return out;
  })();
  AGG_INFLIGHT.set(ikey, task);
  try { return await task; } finally { AGG_INFLIGHT.delete(ikey); }
}

/* ---------- 本周追剧周历（TMDB discover 按日聚合，服务端缓存 6h） ---------- */
function weekMonday(base) {
  const bj = new Date(Date.now() + 8 * 3600e3);          // 北京时间
  if (base) { const d = new Date(base + 'T00:00:00Z'); bj.setUTCFullYear(d.getUTCFullYear()); bj.setUTCMonth(d.getUTCMonth()); bj.setUTCDate(d.getUTCDate()); }
  const dow = (bj.getUTCDay() + 6) % 7;                   // 周一=0
  bj.setUTCDate(bj.getUTCDate() - dow);
  return bj.toISOString().slice(0, 10);
}
const WD_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
function bjToday() { return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); }

/* v41.4：追剧日历主源切到上游的追剧日历接口（/v1/watch-calendar，自建签名体系）。
   该源返回「本周各平台热播更新」的中文剧集/动漫/综艺/电影，按热度排序，天然无 2018/2023 老剧。
   off=周偏移 / date=任意日期（取其所在周）；上游不可用时回退到原 TMDB 按日聚合逻辑（weeklyBuildTmdb）。 */

/* v73：内置豆瓣数据源 —— 公开接口，无需任何密钥。
   空壳实例既没有 TMDB 凭据也没有上游资源库，首页栏目/分类页/追剧日历不该是一片空白。
   用豆瓣的公开榜单垫底：片名/海报/年份/评分齐全，播放线路仍由站长接入的采集站提供
   （点击卡片 → 按片名去采集站聚合搜索，这条链路 v72 已经打通）。
   主站 m.douban.com 偶发风控，cmliussss 公共 CDN 是圈内通用备用，三主机轮换。 */
const DOUBAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';
const DOUBAN_HOSTS = ['https://m.douban.com', 'https://m.douban.cmliussss.net', 'https://m.douban.cmliussss.com'];
async function doubanJson(pathQs, ttlMs) {
  const ckey = 'db|' + pathQs;
  const hit = cache.get(ckey);
  if (hit && Date.now() - hit.t < (ttlMs || 6 * 3600e3)) return hit.data;
  let lastErr = null;
  for (const host of DOUBAN_HOSTS) {
    try {
      const r = await fetch(host + '/rexxar/api/v2/' + pathQs, {
        headers: { 'User-Agent': DOUBAN_UA, 'Referer': 'https://movie.douban.com/', 'Accept': 'application/json' },
        signal: AbortSignal.timeout(9000)
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      cache.set(ckey, { t: Date.now(), data: j });
      return j;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('douban 全部主机失败');
}
/* 豆瓣榜单 → 上游卡片结构（poster_url/title/year/content_kind/id），前端 upCard 直接渲染。
   id 统一加 db_ 前缀：既不会和上游 av_ id 撞车，也不会被当成真上游 id 去打 /api/up/detail。 */
const DOUBAN_KINDS = {
  movie: 'subject/recent_hot/movie',
  series: 'subject/recent_hot/tv',
  anime: 'subject/recent_hot/tv?category=tv&type=tv_animation',
  variety: 'subject/recent_hot/tv?category=show'
};
async function doubanList(kind, page, limit) {
  const path = DOUBAN_KINDS[kind];
  if (!path) return [];
  const start = (Math.max(1, page | 0) - 1) * (limit | 0);
  const j = await doubanJson(path + (path.includes('?') ? '&' : '?') + 'start=' + start + '&limit=' + (limit | 0));
  return (j && j.items || []).filter(x => x && x.title && x.pic).map(x => ({
    id: 'db_' + x.id,
    title: x.title,
    /* v1.4.20：poster_url 取 large 原图优先 —— normal 小缩略图全屏放大会发糊，
       large 为豆瓣原图，TV/手机/网页海报清晰度统一根治。 */
    poster_url: (x.pic && (x.pic.large || x.pic.normal)) || '',
    year: (/^\d{4}/.test(x.card_subtitle || '') ? x.card_subtitle.slice(0, 4) : ''),
    score: (x.rating && x.rating.value) || 0,
    content_kind: kind
  }));
}
/* v1.4.23：豆瓣横版剧照（TV hero 整幅铺满用）。
   海报是竖版 2:3，宽幅 hero 里 fitCenter 只能占一条；横版剧照天生 16:9 上下，
   整幅铺满大而清晰不裁人。
   rexxar photos（type 参数实测不区分内容，一次 count=20 全拉）里混着横竖版：
   image 是各尺寸对象（large/normal/small，带宽高），按 large 的宽>高筛横版，
   取 large.url（1600px 级，全幅不糊）。全竖版（部分剧都是竖版宣传图）返回空串，
   客户端自动退回海报方案。每部缓存 24h（走 doubanJson 统一缓存），失败也空串。 */
async function doubanBackdrop(dbId) {
  try {
    const sid = String(dbId || '').replace(/^db_/, '');
    if (!sid || /^av_/.test(sid)) return '';
    const j = await doubanJson('movie/' + sid + '/photos?start=0&count=20', 24 * 3600e3);
    const ps = (j && j.photos || []).map(p => {
      const im = p && p.image;
      const lg = (im && typeof im === 'object' && im.large) || {};
      return (lg.width | 0) > (lg.height | 0) ? (lg.url || '') : '';
    }).filter(Boolean);
    return ps[0] || '';
  } catch (e) { return ''; }
}
/* 追剧日历豆瓣回退：weeklyBuildTmdb（TMDB discover）没有凭据时是全 0 天，照样返回。
   这里拉 4 个热门池（剧集/动漫/综艺/电影各 50 条）按天切片填 7 天——豆瓣没有公开的
   「周几更新」数据，切片不能当真实播出表，但开箱有内容、有海报、能点能搜。 */
async function weeklyBuildDouban(off, date) {
  let mon = weekMonday(date);
  if (!date && off) { const d = new Date(mon + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + off * 7); mon = d.toISOString().slice(0, 10); }
  const today = bjToday();
  const mk = (kind) => doubanList(kind, 1, 50).catch(() => []);
  const [series, anime, variety, movie] = await Promise.all([mk('series'), mk('anime'), mk('variety'), mk('movie')]);
  const card = x => ({ id: x.id, title: x.title, poster: x.poster_url || '', year: x.year || '', score: x.score || 0, media: x.content_kind === 'movie' ? 'movie' : 'tv' });
  const days = WD_LABEL.map((wd, i) => {
    const d = new Date(mon + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
    const ds = d.toISOString().slice(0, 10);
    const cut = (arr) => { const s = arr.slice(i * 6, i * 6 + 6); return (s.length ? s : arr.slice(0, 4)).map(card); };
    const tv = cut(series), an = cut(anime), va = cut(variety), mv = cut(movie);
    return { date: ds, wd, day: Number(ds.slice(8, 10)), isToday: ds === today,
      counts: { tv: tv.length, anime: an.length, variety: va.length, movie: mv.length },
      tv, anime: an, variety: va, movie: mv };
  });
  return { weekStart: mon, today, days };
}

async function weeklyBuild(off, date) {
  let mon = weekMonday(date);
  if (!date && off) { const d = new Date(mon + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + off * 7); mon = d.toISOString().slice(0, 10); }
  const curMon = weekMonday();
  const q = (mon && mon !== curMon) ? ('week=' + mon) : '';
  try {
    const j = await upJson('/v1/watch-calendar', q, 6 * 3600e3);
    if (j && j.object === 'aimovie.watch_calendar' && Array.isArray(j.days) && j.days.length) {
      return aimovieToWeek(j);
    }
  } catch (e) { log('warn', 'weekly', 'aimovie 上游失败，回退 TMDB: ' + (e.message || e)); }
  /* v73：TMDB 无凭据时 discover 全是 0 天，视为无数据 → 豆瓣回退，周历开箱有内容 */
  try {
    const tm = await weeklyBuildTmdb(off, date);
    const hasData = (tm.days || []).some(d => (d.tv || []).length || (d.anime || []).length || (d.variety || []).length || (d.movie || []).length);
    if (hasData) return tm;
  } catch (e) { log('warn', 'weekly', 'TMDB 回退失败，走豆瓣: ' + (e.message || e)); }
  return weeklyBuildDouban(off, date);
}

/* 把上游追剧日历响应映射成前端追剧周历所需结构（groups: series/anime/variety/movie） */
function aimovieToWeek(j) {
  const today = bjToday();
  const days = (j.days || []).map(d => {
    const g = d.groups || {};
    const grp = (key, media, cap) => {
      const gr = g[key] || {};
      const arr = (gr.preview || []).slice(0, cap).map(it => ({
        id: it.id || it.variant_id || '',
        title: it.title || '',
        poster: it.poster_url || '',
        year: String(it.year || ''),
        score: it.heat_score != null ? Math.round(it.heat_score) : 0,
        media,
        ep: it.latest_episode_label || ''
      }));
      return { items: arr, total: gr.total || arr.length };
    };
    const tv = grp('series', 'tv', 18);
    const anime = grp('anime', 'anime', 18);
    const variety = grp('variety', 'variety', 18);
    const movie = grp('movie', 'movie', 12);
    return {
      date: d.date, wd: d.weekday_label || '', day: Number((d.date || '').slice(8, 10)) || 0, isToday: d.date === today,
      counts: { tv: tv.total, anime: anime.total, variety: variety.total, movie: movie.total },
      tv: tv.items, anime: anime.items, variety: variety.items, movie: movie.items
    };
  });
  return {
    weekStart: (j.snapshot && j.snapshot.week_start_date) || (days[0] && days[0].date) || '',
    today, days
  };
}

async function weeklyBuildTmdb(off, date) {
  let mon = weekMonday(date);
  if (!date && off) { const d = new Date(mon + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + off * 7); mon = d.toISOString().slice(0, 10); }
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const mkDay = async (i) => {
    const d = new Date(mon + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
    const ds = d.toISOString().slice(0, 10);
    const tvq = { 'air_date.gte': ds, 'air_date.lte': ds, sort_by: 'popularity.desc', 'vote_count.gte': 2, include_adult: 'false', page: 1 };
    const mvq = { 'primary_release_date.gte': ds, 'primary_release_date.lte': ds, sort_by: 'popularity.desc', include_adult: 'false', page: 1 };
    const mp = r => (r && r.results || []).filter(x => x.poster_path).slice(0, 12).map(x => ({
      id: 'tmdb_' + x.id, title: x.name || x.title || '',
      poster: x.poster_path || '', year: (x.first_air_date || x.release_date || '').slice(0, 4),
      score: Math.round((x.vote_average || 0) * 10) / 10, media: x.title ? 'movie' : 'tv'
    }));
    const [tv, anime, variety, movie] = await Promise.all([
      tmdbFetch('/discover/tv', tvq, 6 * 3600e3).catch(() => null),
      tmdbFetch('/discover/tv', Object.assign({}, tvq, { with_genres: 16, with_original_language: 'ja' }), 6 * 3600e3).catch(() => null),
      tmdbFetch('/discover/tv', Object.assign({}, tvq, { with_genres: '10764|10767' }), 6 * 3600e3).catch(() => null),
      tmdbFetch('/discover/movie', mvq, 6 * 3600e3).catch(() => null)
    ]);
    const cnt = r => (r && Number(r.total_results)) || 0;
    return {
      date: ds, wd: WD_LABEL[i], day: Number(ds.slice(8, 10)), isToday: ds === today,
      counts: { tv: cnt(tv), anime: cnt(anime), variety: cnt(variety), movie: cnt(movie) },
      tv: mp(tv), anime: mp(anime), variety: mp(variety), movie: mp(movie)
    };
  };
  /* 并发限流（v31：一次 4 天 = 16 个 TMDB 请求，首次翻周更快） */
  const pool = async (n, fn) => {
    const out = new Array(7);
    let cur = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (cur < 7) { const idx = cur++; out[idx] = await fn(idx); }
    }));
    return out;
  };
  const days = await pool(4, mkDay);
  return { weekStart: mon, today, days };
}

/* ---------- 静态文件 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
/* HTML 模板占位符：按后台配置在服务端渲染，避免页面上出现 {{XXX}} 原文 */
function tplVars() {
  const siteName = config.siteName || 'AIStream';
  const hero = config.hero || {};
  return {
    'SITE_NAME': siteName,
    'PAGE_TITLE': hero.pageTitle || (siteName + ' · AI 影视'),
    'GATE_SUB': hero.gateSub || 'AI 智能影视聚合 · 请登录后观看'
  };
}
function renderTpl(str) {
  if (!str || str.indexOf('{{') < 0) return str;
  const v = tplVars();
  return str.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(v, k) ? v[k] : ''));
}

/* 飞牛统一网关（GATEWAY_PREFIX 已配置）时，把页面/脚本里残留的「根相对」URL
   （/api/…、/player.html、/style.css、/vendor/… 等）改写成带网关前缀的绝对路径
   （/app/aistream/api/…）。原因：<base href> 对「根相对」URL（以 / 开头）不起作用，
   浏览器会按源站根解析成 https://nas/api/…，落在网关前缀 /app/aistream 之外 → 404。
   网关转发时会把 /app/aistream/xxx 原样送到本 socket，server 再剥掉前缀路由，
   所以无论桌面网关还是直连 :8890，改成前缀绝对路径都能正确命中。
   仅在 GATEWAY_PREFIX 配置时启用；直连部署（未配网关）不受影响。 */
/* 两类：① 路径会继续延伸的目录（api/ vendor/ images/ public/），后面跟什么都是路径的一部分，不设边界；
   ② 完整文件名（style.css / index.html / admin 等），后面必须是边界（引号/问号/井号/斜杠/结尾）才算 URL。 */
const _GW_RE_PATH = new RegExp('(["\'])\\/(api\\/|vendor\\/|images\\/|public\\/)', 'g');
const _GW_RE_FILE = new RegExp('(["\'])\\/(favicon\\.ico|style\\.css|mobile\\.js|player\\.js|admin\\.js|index\\.html|player\\.html|gate\\.html|admin\\.html|activate\\.html|admin)(?=[\\/"\\\'?#]|$)', 'g');
function rewriteGatewayUrls(s, prefix) {
  if (!prefix) return s;
  s = s.replace(_GW_RE_PATH, '$1' + prefix + '/$2');
  s = s.replace(_GW_RE_FILE, '$1' + prefix + '/$2');
  return s;
}

/* 静态文件 mtime（5 秒缓存，避免每个请求都 stat 一次磁盘） */
const STAT_MTIME = new Map();
function fileMtime(fp) {
  const now = Date.now();
  const hit = STAT_MTIME.get(fp);
  if (hit && now - hit.t < 5000) return hit.ms;
  let ms = 0;
  try { ms = fs.statSync(fp).mtimeMs || 0; } catch (e) { ms = 0; }
  STAT_MTIME.set(fp, { t: now, ms });
  return ms;
}

function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0]);
  if (p === '/admin' || p === '/admin/') p = '/admin.html';
  /* 页面级登录门禁：未带有效会话 Cookie 时，/ 与 /index.html 改发极简登录页 gate.html，
     避免把完整 app.js / player.js 提前下发给未登录访客（F12 不再暴露一整包应用代码） */
  /* v63c：未激活的空壳站一律改发激活页 —— 后台 admin.html 也同样改发。
     之前后台放行、让人用管理员账号登进去激活，实际是多余的门槛（激活码校验在服务端，
     本来就不需要登录），别人还得知道 admin 密码才能激活，白绕一圈。 */
  if ((p === '/' || p === '/index.html' || p === '/player.html' || p === '/admin' || p === '/admin.html') && !licActive()) p = '/activate.html';
  if (p === '/' || p === '/index.html') {
    const sid = getCookie(req, SID_NAME);
    const s = sid ? sessions[sid] : null;
    let authed = s && Date.now() - (s.createdAt || 0) < SESSION_TTL;
    /* v1.5.53：反代/端口映射不吃 Cookie 时（Set-Cookie 被吞），页面门禁会把已登录用户
       反复打回登录页 → 表现为「点了登录就一直刷新」。这里支持 ?t=<会话token> 兜底：
       校验通过就补发 Cookie 并 302 回干净地址（地址栏不留 token）。 */
    if (!authed) {
      let qt = '';
      try { qt = (new URL(req.url || '/', 'http://x').searchParams.get('t') || '').trim(); } catch (e) {}
      const qs = qt ? sessions[qt] : null;
      if (qs && Date.now() - (qs.createdAt || 0) < SESSION_TTL) {
        res.writeHead(302, { 'Set-Cookie': sidCookie(qt), 'Location': '/', 'Cache-Control': 'no-store' });
        return res.end();
      }
      p = '/gate.html';
    }
  }
  if (p === '/' ) p = '/index.html';
  const fp = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(fp, (err, buf) => {
    /* v73c：异步回调执行时若响应头已发出（请求被更早的分支/超时逻辑响应过），
       再 writeHead 会抛 ERR_HTTP_HEADERS_SENT —— 因为没有 uncaughtException 处理，
       一次竞态就把整个进程打崩（实测：容器反复重启 RestartCount 飙到 9+）。
       这里双写防护 + 留痕（记录是哪个 URL 走到的），以后能顺藤摸到真正的双写源头 */
    if (res.headersSent) {
      log('warn', 'static', '双响应防护触发: ' + req.method + ' ' + urlPath.slice(0, 120));
      try { res.end(); } catch (e) {}
      return;
    }
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    const ext = path.extname(fp);
    /* html/js/css 一律「每次校验」+ ETag：
       ① 后台改了站名/标题要立刻生效；② 部署新版 admin.js/app.js 后用户浏览器不能再拿旧脚本
       （旧脚本提交旧字段会把已保存的配置冲掉，表现为「保存后又复原」）；有 ETag 时命中仍是 304，开销极小 */
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (ext === '.html' || ext === '.js' || ext === '.css') {
      headers['Cache-Control'] = 'no-cache, must-revalidate';
      const etag = '"' + buf.length.toString(16) + '-' + Number(fileMtime(fp)).toString(16) + '"';
      headers.ETag = etag;
      if ((req.headers['if-none-match'] || '') === etag) { res.writeHead(304, headers); return res.end(); }
    }
    let out = buf;
    if (ext === '.html') {
      try { out = Buffer.from(renderTpl(buf.toString('utf8')), 'utf8'); }
      catch (e) { log('error', 'static', '模板渲染失败: ' + p + ' ' + (e.message || e)); out = buf; }
      /* 二级目录部署 / 统一网关：在 <head> 注入 <base>，让页面内所有相对地址（CSS/JS/API/fetch/img/src）都解析到前缀下。
         根路径部署（req._baseHref 为空）不注入，行为与改动前完全一致。 */
      if (req._baseHref) {
        const s = out.toString('utf8');
        const baseTag = '<base href="' + req._baseHref + '">';
        out = Buffer.from(/<head>/i.test(s) ? s.replace(/<head>/i, '<head>\n  ' + baseTag) : ('<head>\n  ' + baseTag + s), 'utf8');
      }
    }
    /* 飞牛统一网关：把响应里残留的「根相对」URL 改写为带网关前缀的绝对路径（/app/aistream/…），
       否则 <base href> 对根相对 URL 不生效，会被解析到网关前缀之外 → 404。
       仅当配置了 GATEWAY_PREFIX（运行在飞牛网关后）时启用；HTML/JS/CSS 三类资源都处理。 */
    if (GATEWAY_PREFIX && (ext === '.html' || ext === '.js' || ext === '.css')) {
      out = Buffer.from(rewriteGatewayUrls(out.toString('utf8'), GATEWAY_PREFIX), 'utf8');
    }
    res.writeHead(200, headers);
    res.end(out);
  });
}

/* ---------- 路由 ---------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  /* 飞牛统一网关 / 二级目录部署：计算本次请求的基础前缀 baseHref，并剥掉前缀后再做路由/静态分发。
     - 统一网关：请求带 GATEWAY_PREFIX（如 /app/aistream），剥掉后路由，baseHref 设为该前缀；
     - 反代子路径：BASE_PATH（如 aistream），剥掉后路由，baseHref 设为该前缀。
     两者都让页面内相对地址（CSS/JS/API/img）解析到前缀下；直接 TCP 访问(:8890)仍走根路径、baseHref 为空，不受影响。 */
  /* 飞牛统一网关：只要配置了 GATEWAY_PREFIX，就注入 <base href> 并剥离前缀路由。
     baseHref 在「配置即启用」（不依赖请求是否带前缀），这样桌面网关与实际直连 :8890 两种访问
     方式都能正确命中：带前缀的请求剥前缀后路由，根相对 URL 经 rewriteGatewayUrls 改前缀绝对路径。 */
  let baseHref = GATEWAY_PREFIX ? (GATEWAY_PREFIX + '/') : '';
  if (GATEWAY_PREFIX) {
    if (p === GATEWAY_PREFIX || p === GATEWAY_PREFIX + '/') { p = '/'; }
    else if (p.startsWith(GATEWAY_PREFIX + '/')) { p = p.slice(GATEWAY_PREFIX.length); }
  }
  if (!baseHref && BASE_PATH) {
    const pre = '/' + BASE_PATH;
    if (p === pre || p === pre + '/') { p = '/'; baseHref = pre + '/'; }
    else if (p.startsWith(pre + '/')) { p = p.slice(pre.length); baseHref = pre + '/'; }
  }
  req._baseHref = baseHref;
  const method = req.method.toUpperCase();
  req._t0 = Date.now();
  /* 基础安全响应头 */
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  /* 飞牛 fnOS 桌面快捷方式以 iframe 方式打开本应用（app/ui/config 的 type=iframe，端口 8890）。
     主文档 / 静态资源若带 X-Frame-Options，浏览器会拒绝嵌入 → 桌面图标点开白屏（破图）。
     故仅对 API / 鉴权类接口保留 DENY 防点击劫持，主文档与静态资源放开以便被正常嵌入。 */
  if (p.startsWith('/api/')) res.setHeader('X-Frame-Options', 'DENY');

  /* 站点图标（不进门禁，浏览器打开任何页面都会来要） */
  if (p === '/favicon.ico') {
    const FAV_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAfUlEQVR42u3XQQrAIAwEQH8gPfT/T7XUQ0HEonHjBqOQ885BNBvidYefSaBpZmiGdmFW' +
      'h1cIRniBYIV/iANghucZBryHDkAixAAUZBowC4EBpAgoQAJRAYxAVAE9iL0B/i6hz4fI52dE/Y41FpKzE5oA0IuJiWpmopwur+cPP6ul2BS6jkoAAAAA' +
      'SUVORK5CYII=', 'base64');
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': FAV_PNG.length, 'Cache-Control': 'public, max-age=86400' });
    return res.end(FAV_PNG);
  }

  try {
    /* 公开：登录页品牌 */
    if (p === '/api/public' && method === 'GET') {
      return sendJSON(res, 200, { siteName: config.siteName, hero: config.hero || null, needLogin: true, regEnabled: !!(config.reg && config.reg.enabled), inviteRequired: !!((config.points || {}).invite || {}).requireRegister });
    }
    /* 登录 */
    if (p === '/api/auth/login' && method === 'POST') {
      const b = await readBody(req);
      const user = users.find(x => x.username === b.username);
      const ip = (req.socket && req.socket.remoteAddress) || '';
      /* 防暴力破解：同 IP 连续失败 5 次锁定 15 分钟 */
      const lf = loginFails.get(ip);
      if (lf && lf.until > Date.now()) {
        log('warn', 'auth', 'IP 锁定中拒绝登录: ' + ip);
        return sendJSON(res, 429, { error: '失败次数过多，请 ' + Math.ceil((lf.until - Date.now()) / 60000) + ' 分钟后再试' });
      }
      /* v1.5.12：统一校验入口（scrypt / 旧 sha256 都认），旧格式登录成功即刻升级为新格式 */
      const _pv = user ? verifyPw(b.password || '', user.passwordHash) : { ok: false, legacy: false };
      if (!user || !_pv.ok) {
        const rec = lf || { n: 0, until: 0 };
        rec.n++;
        if (rec.n >= 5) { rec.until = Date.now() + 15 * 60 * 1000; rec.n = 0; log('warn', 'auth', '连续失败 5 次，锁定该 IP 15 分钟: ' + ip); }
        loginFails.set(ip, rec);
        log('warn', 'auth', '登录失败: ' + (b.username || '?') + ' ip=' + ip + ' 已败 ' + rec.n + ' 次');
        return sendJSON(res, 401, { error: '用户名或密码错误（连续失败 5 次将锁定 15 分钟）' });
      }
      loginFails.delete(ip);
      /* v1.5.12：旧哈希（sha256+固定pepper）用户首次登录成功 → 就地改写为 scrypt，用户无感知 */
      if (_pv.legacy) {
        user.passwordHash = hashPw(b.password || '');
        saveUsers();
        log('info', 'auth', '密码哈希已升级为 scrypt: ' + user.username);
      }
      const token = uid();
      sessions[token] = { userId: user.id, createdAt: Date.now() };
      log('info', 'auth', '登录成功: ' + user.username + ' ip=' + ip);
      res.setHeader('Set-Cookie', sidCookie(token, false));
      return sendJSON(res, 200, { token, user: { id: user.id, username: user.username, role: user.role } });
    }
    /* 注册（后台可关；开着时任何人可自助建普通账号） */
    if (p === '/api/auth/register' && method === 'POST') {
      if (!(config.reg && config.reg.enabled)) { log('warn', 'auth', '注册被拒绝（注册已关闭）'); return sendJSON(res, 403, { error: '管理员已关闭注册' }); }
      const b = await readBody(req);
      const name = String(b.username || '').trim();
      const pw = String(b.password || '');
      const ip = (req.socket && req.socket.remoteAddress) || '';
      if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/.test(name)) return sendJSON(res, 400, { error: '用户名需 2-20 位（中文/字母/数字/下划线）' });
      if (pw.length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
      if (users.find(x => x.username === name)) return sendJSON(res, 409, { error: '用户名已存在' });
      /* 邀请注册：带码先校验有效性；后台开了「必须邀请码」则没码直接拒 */
      const inv = String(b.invite || b.inviteCode || '').trim();
      const pinv = (config.points || {}).invite || {};
      let inviter = null;
      if (inv) {
        inviter = users.find(x => x.inviteCode && x.inviteCode.toLowerCase() === inv.toLowerCase());
        if (!inviter) return sendJSON(res, 400, { error: '邀请码无效' });
      } else if (pinv.requireRegister) {
        log('warn', 'auth', '注册被拒（缺少邀请码）: ' + name);
        return sendJSON(res, 400, { error: '需要邀请码才能注册，请联系已注册用户索取' });
      }
      const nu = { id: uid(), username: name, passwordHash: hashPw(pw), role: 'user', createdAt: Date.now(), points: 0 };
      users.push(nu); saveUsers();
      /* 新用户按后台「注册访问权限」模板落权限（未配置的栏目默认全允许，避免普通用户权限过高） */
      const hasAny = VIEW_KEYS.some(k => ((config.reg || {}).defaultPerm || {})[k] !== undefined);
      if (hasAny) {
        const m = (config.viewPerm.users || (config.viewPerm.users = {}));
        m[name] = regPermRow();
        saveConfig();
        log('info', 'auth', '新用户 ' + name + ' 按注册模板授权，IPTV=' + m[name].iptv);
      }
      /* 邀请人奖励（受每日上限，达到上限不再发但注册仍成功） */
      if (inviter) {
        const d = userDaily(inviter);
        const cap = Number(pinv.dailyCap) > 0 ? Number(pinv.dailyCap) : 9999;
        if (d.invitePts < cap) {
          const g = addPoints(inviter, Number(pinv.perInvite) || 0, '邀请注册');
          d.invitePts += g; inviter.invited = (inviter.invited || 0) + 1; saveUsers();
        }
        log('info', 'auth', '邀请注册: ' + name + ' ← 邀请人 ' + inviter.username);
      }
      const token = uid();
      sessions[token] = { userId: nu.id, createdAt: Date.now() };
      log('info', 'auth', '新用户注册: ' + name + ' ip=' + ip);
      res.setHeader('Set-Cookie', sidCookie(token, false));
      return sendJSON(res, 200, { token, user: { id: nu.id, username: nu.username, role: nu.role } });
    }
    /* 登出 */
    if (p === '/api/auth/logout' && method === 'POST') {
      const h = (req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
      if (h) delete sessions[h[1]];
      res.setHeader('Set-Cookie', sidCookie('', true));
      return sendJSON(res, 200, { ok: true });
    }
    /* 当前用户 */
    /* 修改密码（本人） */
    if (p === '/api/auth/change-password' && method === 'POST') {
      const user = authUser(req, u);
      if (!user) return sendJSON(res, 401, { error: '未登录' });
      const b = await readBody(req);
      if (!b.oldPassword || !b.newPassword || String(b.newPassword).length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
      /* v1.5.12：旧密码校验兼容旧哈希（老账号改密时不必先登录一次） */
      if (!verifyPw(b.oldPassword || '', user.passwordHash).ok) return sendJSON(res, 400, { error: '原密码错误' });
      user.passwordHash = hashPw(b.newPassword);
      saveUsers();
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/auth/me' && method === 'GET') {
      const user = authUser(req, u);
      if (!user) return sendJSON(res, 401, { error: '未登录' });
      /* v71：token 有效但会话 Cookie 没了（用户清过 Cookie / 关浏览器自动清 / 站点 Cookie 被拦）
         → 顺手把 Cookie 补回去，用同一个 token 当 sid。
         不补的后果：大门禁只认 Cookie → 访问 / 一律被打回登录页，登录页又凭 token 判定
         「已登录」→ 跳回 / → 再被打回 → 整页无限循环刷新（线上实测 12 秒 200+ 次 /api/auth/me）。
         补了 Cookie，下一次访问 / 就能拿到完整首页，环自然解开。 */
      try {
        const bm = (req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
        const tk0 = bm ? bm[1] : '';
        const cur = getCookie(req, SID_NAME);
        const cs = cur ? sessions[cur] : null;
        const cookieOk = !!(cs && Date.now() - (cs.createdAt || 0) < SESSION_TTL);
        if (!cookieOk && tk0 && sessions[tk0]) {
          res.setHeader('Set-Cookie', sidCookie(tk0));
          log('info', 'auth', '会话 Cookie 缺失，已凭有效 token 补发（防登录页刷新死循环）');
        }
      } catch (e) {}
      return sendJSON(res, 200, { user: { id: user.id, username: user.username, role: user.role, points: user.points || 0, vip: vipInfo(user) } });
    }

    /* v63 授权：免登录查询激活状态（激活页/后台授权页都要用）
       v1.5.45：contact 三级兜底 —— 本地后台填的 > CF 授权后台云端 > 随代码内置的 LIC_CONTACT */
    if (p === '/api/license/status' && method === 'GET') {
      machineId();
      const info = licInfo();
      const local = String((config.license || {}).contact || '').trim();
      if (!local) {
        const cloud = await cfSiteContact();
        if (cloud) info.contact = cloud;
      }
      return sendJSON(res, 200, info);
    }
    /* v63 授权：提交授权码激活（免登录，未激活的实例唯一能做的事） */
    if (p === '/api/license/activate' && method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const v = licVerify(b.code);
      if (!v.ok) { log('warn', 'license', '激活失败: ' + (v.reason || '未知')); return sendJSON(res, 400, { error: v.reason || '授权码无效' }); }
      config.license = config.license || {};
      const code = String(b.code || '').trim().replace(/\s+/g, '');
      config.license.code = code;
      config.license.at = Date.now();
      /* v73f：码里带了签发方联系方式 → 写进本实例（激活页/签发台账都显示签发方最新的联系方法） */
      if (v.c) config.license.contact = String(v.c).slice(0, 300);
      /* v63d：台账回写「该码已在 X 时激活」（签发方是本机时才看得到） */
      const rec = licFind(code);
      if (rec) { rec.activatedAt = Date.now(); rec.lastMid = machineId(); }
      saveConfig();
      _licMemo = { t: 0, ok: null };
      log('info', 'license', '站点已激活 exp=' + (v.exp || '永久'));
      /* v73f：码里带了签发方站点地址 → 异步上报激活回执，让签发方台账记下「已激活/对方机器码」 */
      if (v.u) licReport(v.u, code);
      return sendJSON(res, 200, { ok: true, info: licInfo() });
    }
    /* v73f：激活回执接收端（签发方用）。免登录 —— 对方实例激活成功那一刻自动 POST 过来。
       只验「码是本机签的」（签名），不比本机机器码（码绑的是对方机器）。伪造最多把台账激活时间写假，无实害 */
    if (p === '/api/license/report' && method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const v = licParseCode(b.code);
      if (!v.ok) return sendJSON(res, 400, { error: v.reason || '授权码无效' });
      const rec = licFind(String(b.code || '').trim().replace(/\s+/g, ''));
      if (rec) {
        rec.activatedAt = Number(b.at) || Date.now();
        rec.lastMid = String(b.mid || '').toUpperCase().slice(0, 16);
        saveConfig();
        /* v11-01：把「已激活」同步回 CF KV（按 code 定位，避免与机器人发的记录 key 不一致） */
        cfKvLedgerActivateByCode(String(b.code || '').trim().replace(/\s+/g, ''), rec.activatedAt, rec.lastMid).catch(() => {});
        log('info', 'license', '收到激活回执 mid=' + rec.lastMid + '（码 id=' + rec.id + '）');
      }
      return sendJSON(res, 200, { ok: true });
    }

    const user = authUser(req, u);
    /* v63 授权门禁：未激活的空壳站点，除「授权/登录」相关接口外一律 402。
       前端（app.js / admin.js）收到 needLicense 就跳 /activate.html。
       ⚠️ 必须排在登录门禁「之前」：否则未登录的人撞到的是 401「未登录」，
       会被前端当成「该去登录」而不是「该去激活」，在空壳上凭空多一道没账号可用的登录墙。 */
    if (p.startsWith('/api/') && !licActive()) {
      const LIC_FREE = ['/api/license/status', '/api/license/activate', '/api/admin/license', '/api/admin/license/gen'];
      if (LIC_FREE.indexOf(p) < 0) return sendJSON(res, 402, { error: '站点未授权，请先激活后再使用', needLicense: true });
    }


    /* 以下 API 均需登录（静态页面/前端资源不拦截，由页面内 API 调用保证登录门禁） */
    /* v1.5.56：TV 端走「路径式设备码」，本身不带 Bearer/会话，必须在门禁前放行 */
    const _tvPub = /^\/api\/tvbox\/[A-Za-z0-9]{4,12}(\/[A-Za-z0-9]{4,16})?\/(vod|live\.m3u|rule\.js)$/.test(p);
    if (p.startsWith('/api/') && !user && p !== '/api/dimg' && !p.startsWith('/api/dimg/') && !_tvPub) return sendJSON(res, 401, { error: '未登录' });

    /* SSE 广播通道（同时用于「预约影片已上线」的定向推送，故记下 userId） */
    if (p === '/api/stream' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write('retry: 3000\n\n');
      res._uid = user.id;
      sseClients.add(res);
      if (config.announcement && config.announcement.enabled) sseSend(res, { type: 'announcement', data: config.announcement });
      req.on('close', () => sseClients.delete(res));
      return;
    }

    /* 本周追剧周历（主源=上游追剧日历接口，回退 TMDB 按日聚合，再回退内置热门池；服务端 6h 缓存）；off=周偏移，date=任意日期（取其所在周） */
    if (p === '/api/weekly' && method === 'GET') {
      if (!viewAllowed(user, 'rec')) return sendJSON(res, 200, { weekStart: '', today: '', days: [] });
      const off = parseInt(u.searchParams.get('off') || '0', 10) || 0;
      const dateM = (u.searchParams.get('date') || '').match(/^\d{4}-\d{2}-\d{2}$/);
      try { return sendJSON(res, 200, await weeklyBuild(dateM ? 0 : off, dateM ? dateM[0] : '')); }
      catch (e) { log('error', 'weekly', e.message || e); return sendJSON(res, 200, { weekStart: '', today: '', days: [] }); }
    }

    /* 版本信息（后台「概览」显示当前版本 / 是否有新版本） */
    if (p === '/api/version' && method === 'GET') {
      /* ?force=1 绕过 6 小时缓存立即查远端（后台「检查更新」按钮用） */
      const latest = await checkLatestVersion(u.searchParams.get('force') === '1');
      return sendJSON(res, 200, {
        running: APP_VERSION,
        latest: latest || '',
        hasUpdate: !!(latest && semverGt(latest, APP_VERSION))
      });
    }
    /* 新片预告（首页区块数据源：未上映 + 预告片，最多 2 部；reserved=当前用户已预约的 id 列表） */
    if (p === '/api/preview' && method === 'GET') {
      try {
        const data = await previewMemo();
        data.reserved = (reserves[user.id] || []).map(x => x.id);
        /* TV 端首页「新片预告」区块总开关（后台可关；TV 端另存本地开关做二次确认） */
        /* v1.5.7 修复：TV 端新片预告永远不显示的真根因 —— 本字段缺失时（站长从没在后台
           动过「TV 端首页显示」开关）旧逻辑 !!(...) 算出 false，TV 判成「后台关了」直接藏。
           改成默认开：只有后台显式勾掉（homeShow === false）才算关。 */
        data.homeShow = config.preview ? config.preview.homeShow !== false : true;
        return sendJSON(res, 200, data);
      }
      catch (e) { return sendJSON(res, 200, { items: [], reserved: [] }); }
    }
    /* 我的预约列表（左侧栏「🔔 我的预约」用；ready=已检测到站内有播放资源） */
    if (p === '/api/preview/reserved' && method === 'GET') {
      if (!viewAllowed(user, 'reserve')) return sendJSON(res, 200, { items: [], denied: true });
      return sendJSON(res, 200, { items: reserves[user.id] || [] });
    }
    /* 预约/取消预约（切换）：{ id, title, year, kind, poster } */
    if (p === '/api/preview/reserve' && method === 'POST') {
      if (!viewAllowed(user, 'reserve')) return sendJSON(res, 403, { error: '管理员未对你的账号开放「预约」功能' });
      const b = await readBody(req);
      const id = String(b.id || '');
      if (!id) return sendJSON(res, 400, { error: 'bad body' });
      const arr = reserves[user.id] || (reserves[user.id] = []);
      const ix = arr.findIndex(x => x.id === id);
      if (ix >= 0) { arr.splice(ix, 1); saveReserves(); return sendJSON(res, 200, { ok: true, on: false }); }
      arr.unshift({ id, title: String(b.title || ''), year: String(b.year || ''), kind: String(b.kind || ''), poster: String(b.poster || ''), at: Date.now() });
      if (arr.length > 100) arr.length = 100;
      saveReserves();
      log('info', 'preview', '预约「' + (b.title || id) + '」← ' + user.username);
      return sendJSON(res, 200, { ok: true, on: true });
    }
    /* 预告片播放地址：豆瓣 video_url 是带时效的签名直链，播放时实时解析后 302 跳过去
       （<video> 带不了 Authorization 头，前端用 ?token= 兜底；只允许跳 doubanio 域，防跳板） */
    if (p === '/api/preview/video' && method === 'GET') {
      const sid = String(u.searchParams.get('sid') || '').replace(/\D/g, '');
      const tid = String(u.searchParams.get('tid') || '').replace(/\D/g, '');
      if (!sid) return sendJSON(res, 400, { error: 'bad sid' });
      try {
        const tr = await doubanJson('movie/' + sid + '/trailers', 10 * 60e3);
        const list = ((tr && tr.trailers) || []).filter(t => t && t.video_url);
        const hit = (tid ? list.find(t => String(t.id) === tid) : null) || list.find(t => /预告/.test(String(t.title || ''))) || list[0];
        const url = hit && hit.video_url;
        if (!url) return sendJSON(res, 404, { error: '没有可播放的预告片' });
        if (!/^https:\/\/[a-z0-9.-]+doubanio\.com\//i.test(url)) return sendJSON(res, 502, { error: 'bad trailer url' });
        res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
        return res.end();
      } catch (e) { return sendJSON(res, 502, { error: '预告片解析失败' }); }
    }

    /* v1.5.27：裸 MPEG-TS 流判定（rtp/udp 中继、或 .ts/.m2ts 直链）—— 这类流 <video>/hls.js 解不了，
       前端需改用 mpegts.js 在浏览器端 demux 播放 */
    function isTsStream(url) {
      const u = String(url || '');
      if (/\.(ts|m2ts|mts|mpegts)(\?|$)/i.test(u)) return true;
      if (/(^|[?/])(rtp|udp|rtsp|rtmp)([%:?/]|$)/i.test(u)) return true;
      /* v1.5.48：很多直播源是裸 TS 但没有 .ts 后缀（/live、/stream、/play?cid=、
         udp 代理输出的 /ts/xxx）。按常见路径特征识别，让前端走 mpegts.js demux。 */
      if (/\/(ts|mpegts|m2ts|stream|live|play)(\/|\?|$)/i.test(u) && !/\.m3u8(\?|$)/i.test(u)) return true;
      if (/[?&](type|fmt|format)=(ts|mpegts|m2ts)\b/i.test(u)) return true;
      return false;
    }

    /* v1.5.49：MPEG-DASH 流判定（.mpd 清单）—— 前端改用 dash.js 播放 */
    function isDashStream(url) {
      const u = String(url || '');
      if (/\.mpd(\?|$)/i.test(u)) return true;
      if (/[?&](type|fmt|format)=dash\b/i.test(u)) return true;
      return false;
    }

    /* IPTV 直播：解析 m3u 清单（登录后可用） */
    if (p === '/api/iptv' && method === 'GET') {
      const conf = config.iptv || {};
      const srcN = ((conf.sources || []).filter(s => s.enabled !== false && (s.url || s.inline))).length || (conf.m3uUrl ? 1 : 0);
      if (!conf.enabled || !srcN) return sendJSON(res, 200, { enabled: false, channels: [] });
      if (!iptvAllowed(user)) return sendJSON(res, 200, { enabled: true, denied: true, channels: [] });
      try {
        const all = await iptvAllChannels();
        /* 按分组权限过滤：后台矩阵按会员等级/用户控制能看哪些分组（用户未设置的分组继承所属等级） */
        const ch = all.filter(c => iptvGroupAllowed(user, c.group));
        const usedSrc = {};
        for (const c of ch) usedSrc[c.src] = c.srcName || c.src;
        /* EPG 当前节目（可选，失败不影响频道列表） */
        let now = {};
        if (conf.epgEnabled && conf.epgUrl) { try { now = await epgNow(conf.epgUrl); } catch (e) {} }
        /* 频道 → EPG 匹配：tvg-id 直配，否则按名称归一化匹配 */
        let chNameMap = {};
        const eh = EPG_CACHE.get(conf.epgUrl);
        if (eh) chNameMap = eh.chName || {};   // 同时含 id->display-name 与 归一化名->id
        const idNorm = {};
        for (const k of Object.keys(chNameMap)) idNorm[normCh(k)] = chNameMap[k];
        const now2 = {};
        const chOut = [];
        for (const c of ch) {
          let hit = c.tid && now[c.tid];
          if (!hit) {
            const pid = idNorm[normCh(c.name)];
            hit = pid && now[pid];
          }
          /* v31 防窥：响应不再携带真实流地址（F12 里只有不透明 cid） */
          if (hit) now2[c.cid] = hit;
          chOut.push({ cid: c.cid, name: c.name, group: c.group, tid: c.tid, src: c.src, direct: /\.(mp4|mkv|webm)(\?|$)/i.test(c.url), ts: isTsStream(c.url), dash: isDashStream(c.url), logo: c.lcid ? '/api/iptv/logo?c=' + c.lcid + '&token=' + encodeURIComponent(reqToken(req, u)) : '' });
        }
        return sendJSON(res, 200, { enabled: true, count: ch.length, total: all.length, sources: usedSrc, channels: chOut, now: now2, groupOrder: (conf.groupOrder || []) });
      } catch (e) { log('error', 'iptv', '清单拉取失败: ' + (e.message || e)); return sendJSON(res, 200, { enabled: true, error: '清单拉取失败: ' + (e.message || e), channels: [] }); }
    }

    /* v57b：m3u8 改写 —— 相对地址按清单真实 URL 补成绝对地址，再统一包一层本站代理 /api/iptv/px。
   绝对地址进 IPTV_PX 白名单，代理端只放行清单里出现过的地址（防任意 URL 代理被滥用）。 */
const IPTV_PX = new Map();
function pxAllow(abs) {
  if (IPTV_PX.size > 8000) IPTV_PX.clear();
  IPTV_PX.set(abs, Date.now());
  return abs;
}
/* useProxy=true 时把地址包进本站 /api/iptv/px 由服务端代拉；
   默认 false：只把相对地址补成绝对地址后交给浏览器直连（跟历史行为一致，不占 NAS 转发带宽）。
   注意 base 必须用「跟随 302 之前」的原始地址——ott 这类域名会按来源调度 CDN，
   若用 302 后的 CDN 地址当 base，浏览器直连那个 CDN 节点可能是不可达的（实测 miguvideo 就不通）。 */
function rewriteM3u(txt, baseUrl, token, useProxy) {
  return String(txt || '').split('\n').map(ln => {
    const s = ln.trim();
    if (!s || s[0] === '#') return ln;
    let abs = s;
    if (!/^https?:\/\//i.test(s)) {
      try { abs = new URL(s, baseUrl).href; } catch (e) { return ln; }
    }
    if (!useProxy) return abs;
    pxAllow(abs);
    return '/api/iptv/px?u=' + encodeURIComponent(abs) + (token ? '&token=' + encodeURIComponent(token) : '');
  }).join('\n');
}

/* v1.5.49：DASH MPD 改写 —— 把 BaseURL / 绝对媒体 URL 统一包进本站 /api/iptv/px 代理，
   dash.js 再按 BaseURL 拼接相对分片模板时，分片请求自然走服务端代拉（同源 + CORS 无跨域）。 */
function rewriteDash(mpd, baseUrl, token) {
  const tok = token ? ('&token=' + encodeURIComponent(token)) : '';
  const px = abs => {
    try { pxAllow(abs); } catch (e) {}
    return '/api/iptv/px?u=' + encodeURIComponent(abs) + tok;
  };
  const resolve = s => {
    if (/^https?:\/\//i.test(s)) return s;
    try { return new URL(s, baseUrl).href; } catch (e) { return s; }
  };
  let out = String(mpd || '');
  /* 1) <BaseURL>…</BaseURL>：相对/绝对都改成走代理（dash.js 的分片模板相对它解析） */
  out = out.replace(/(<BaseURL[^>]*>)([\s\S]*?)(<\/BaseURL>)/gi, (m, a, c, b) => {
    const v = String(c).trim();
    if (!v) return m;
    return a + px(resolve(v)) + b;
  });
  /* 2) 绝对 http(s) 媒体 URL 属性：media / initialization / sourceURL / value / Location */
  out = out.replace(/\b(media|initialization|sourceURL|value|Location)="(https?:\/\/[^"]+)"/gi, (m, attr, url) => attr + '="' + px(url) + '"');
  return out;
}

/* v1.5.8：IPTV 直连探测（方案一）—— 能直连的源返回 302，让播放端自己从 CDN 拉流，
   NAS 只做一次跳转、不再转发字节（原先每个分片都要 NAS 代拉代发，一路高清就吃掉 8~11 Mbps 上行）。
   直连条件三条全满足才放行，否则维持原代理 —— 保证「现在能播的台不会因此播不了」：
     ① 不是混合内容（https 页面拉 http 流会被浏览器拦）；
     ② 探测请求（普通 UA + 页面 Referer + Range，与浏览器同款）上游回 2xx；
     ③ m3u8 场景还要求清单与首个分片都带 Access-Control-Allow-Origin
        （hls.js 用 XHR 取清单/分片，缺这个头必失败）。
   探测结果按地址缓存 10 分钟：起播只多一次轻量请求，同频道后续全走缓存判定。 */
const IPTV_DIRECT = new Map();   // url -> { ok, cors, t, fresh }
async function iptvProbeDirect(url, origin, needCors) {
  const hit = IPTV_DIRECT.get(url);
  /* v1.5.11：失败缓存 10min → 2min —— 探测偶发超时（源瞬断）会把可直连的源压在代理里
     整整 10 分钟；成功仍缓存 10min，减少重复探测开销 */
  if (hit && Date.now() - hit.t < (hit.ok ? 10 : 2) * 60e3) return { ok: hit.ok, cors: hit.cors, fresh: false };
  const out = { ok: false, cors: false, t: Date.now(), fresh: true };
  const probe = async (extra) => {
    const h = { 'User-Agent': 'Mozilla/5.0' };
    if (needCors) h['Origin'] = origin; else h['Referer'] = origin + '/';
    Object.assign(h, extra || {});
    const pr = await fetch(url, { headers: h, signal: AbortSignal.timeout(6000) });
    const r = { st: pr.status, cors: !!(pr.headers.get('access-control-allow-origin') || '') };
    try { if (pr.body && pr.body.cancel) await pr.body.cancel(); } catch (e) {}
    return r;
  };
  try {
    let pr = await probe({ 'Range': 'bytes=0-1023' });
    /* v1.5.11：416（Range Not Satisfiable）也算能直连 —— 一部分直播流服务器不支持 Range，
       旧判定直接把它打入代理，白吃 NAS 带宽；服务器活着且可达才是直连的关键。
       其余失败再补一次不带 Range 的裸探测（个别源见 Range/Referer 就掐） */
    if (!(pr.st >= 200 && pr.st < 400) && pr.st !== 416) pr = await probe({});
    out.ok = (pr.st >= 200 && pr.st < 400) || pr.st === 416;
    out.cors = pr.cors;
  } catch (e) { out.ok = false; }
  if (IPTV_DIRECT.size > 2000) IPTV_DIRECT.clear();
  IPTV_DIRECT.set(url, out);
  return out;
}
/* 清单里第一条媒体行（跳过 #EXTINF 等标签），按 base 补成绝对地址 */
function firstMediaUrl(txt, base) {
  for (const ln of String(txt || '').split('\n')) {
    const s = ln.trim();
    if (!s || s[0] === '#') continue;
    try { return new URL(s, base).href; } catch (e) { return ''; }
  }
  return '';
}
/* v1.5.8b：回环/内网地址判定（isLocalUrl 只认 NAS 局域网 IP，不覆盖 127.0.0.1——
   而本地中继源的清单地址恰恰是 127.0.0.1:1905 这类，302 给播放端等于让它打自己） */
function isLoopLocal(u) {
  return /\/\/(127\.|localhost|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(String(u || ''));
}

/* IPTV 流代理：?ch= 不透明频道 id（v31 防窥，不再接受明文 u=）+ ?token=（video 标签带不了 header） */
    if (p === '/api/iptv/stream' && method === 'GET') {
      if (!iptvAllowed(user)) return sendJSON(res, 403, { error: 'IPTV 未对你的账号开放' });
      const chId = u.searchParams.get('ch') || '';
      if (IPTV_CGROUP.has(chId) && !iptvGroupAllowed(user, IPTV_CGROUP.get(chId))) return sendJSON(res, 403, { error: '该分组未对你的账号开放' });
      const target = IPTV_CID.get(chId);
      if (!target) return sendJSON(res, 403, { error: '流地址不在当前播放清单内' });
      try {
        /* v1.5.44：给「拿到响应头」加超时。果果这类 /play 取流接口要现场去上游解析
           m3u8，上游失效时会几十秒不给响应头；原来这里无超时 → 请求永久挂死、
           前端 hls.js 10s 超时直接判失败。12s 后明确失败，不再重复叠加等待。 */
        const STREAM_HEAD_TIMEOUT = 12000;
        /* v1.5.49：AbortSignal.timeout 把 signal 绑到整个响应体 —— 裸 TS 是持续流，
           播放满 12s 时 signal 触发 abort，响应体被掐断 → mpegts.js 断流卡死。
           改为 AbortController + 定时器：只覆盖「等响应头」阶段，拿到 headers 后
           clearTimeout，body 持续流动不再受超时影响。 */
        const tryFetch = u => {
          const h2 = { 'User-Agent': 'Mozilla/5.0' };
          if (req.headers.range) h2.Range = req.headers.range;
          const ac = new AbortController();
          const timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, STREAM_HEAD_TIMEOUT);
          return fetch(u, { headers: h2, signal: ac.signal }).then(r => { clearTimeout(timer); return r; });
        };
        /* 本机域名/本机 IP 回流改写优先（容器里访问宿主机 LAN IP 不通）。
           仅「连接被立即拒绝」时回退原始地址重试；超时类错误不再重试，
           否则 12s + 12s 叠加会把前台拖死（果果实测曾 50s 无响应）。 */
        const t2 = isLocalUrl(target) ? iptvFix(target) : target;
        let r;
        try { r = await tryFetch(t2); }
        catch (e) {
          const timedOut = /timeout|abort/i.test(String(e && (e.name || e.message) || e));
          if (timedOut || t2 === target) throw e;
          r = await tryFetch(target);
        }
        /* v1.5.48：TS 兼容 —— 上游常返回 application/octet-stream 或干脆没有
           Content-Type，mpegts.js / <video> 会拒播。统一按 video/mp2t 输出；
           Range / Content-Range / Content-Length 全透传，禁用 nginx/浏览器缓冲。 */
        let ct = String(r.headers.get('content-type') || '').toLowerCase();
        const looksTs = !/mpegurl|m3u8|mp4|json|text\//.test(ct);
        if (looksTs) ct = 'video/mp2t';
        else if (!ct) ct = 'video/mp2t';
        const h = { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*',
                    'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Accept-Ranges',
                    'Accept-Ranges': r.headers.get('accept-ranges') || 'bytes',
                    'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };
        const cr = r.headers.get('content-range'); if (cr) h['Content-Range'] = cr;
        const cl = r.headers.get('content-length'); if (cl) h['Content-Length'] = cl;
        /* 裸 TS 一律不 302 直连：浏览器 mpegts.js 需要同源流，直连会跨域失败 */
        const isBareTs = looksTs && !/mpegurl|m3u8/.test(ct);
        /* v1.5.8：直连判定的上下文 —— ?direct=0 可强制走代理（调试用）。
           v1.5.23：config.iptvDirect tri-state：'auto'=探测可达且有 CORS 才 302；'force'=中转改直连，跳过 CORS 门槛尽量 302；'off'=强制全部中转 */
        const isHttpsReq = !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        const pageOrigin = (isHttpsReq ? 'https' : 'http') + '://' + (req.headers.host || 'localhost');
        const _directParam = String(u.searchParams.get('direct') || '');
        const _noDirect = _directParam === '0';                       // 调试：强制走代理
        /* v1.5.31：配置实际存在 config.iptv.iptvDirect（初始化 / 后台保存 / diag 都走这个路径），
           旧代码读 config.iptvDirect 恒为 undefined → 后台「中转改直连」开关从来没生效过，
           无 CORS 的直连订阅源就一直被判成中转。 */
        const _dm = ((config.iptv && config.iptv.iptvDirect) || config.iptvDirect || 'auto');
        /* v1.5.32：每个直播源可单独设 direct（force=直连 / off=中转）覆盖全局 iptvDirect，
           免去「要么全直连、要么全中转」的两难；跟随全局(auto)时不覆盖 */
        const _srcDirect = IPTV_CID_DIRECT.get(chId);
        if (_srcDirect === 'force') _dm = 'force';
        else if (_srcDirect === 'off') _dm = 'off';
        const wantDirect = !_noDirect && _dm !== 'off' && !isBareTs;  // 裸 TS 强制中转（mpegts.js 同源要求）
        const forceDirect = !_noDirect && _dm === 'force';           // 中转改直连：跳过 CORS 探测门槛直接 302
        const mixedBlocked = addr => isHttpsReq && /^http:/i.test(String(addr || ''));
        /* v57b：清单必须改写后返回，不能原样透传——
           ① 相对路径会被 hls.js 按本站 URL 拼出 /api/iptv/01.m3u8 打回自己 → 401；
           ② 即便补成绝对地址，咪咕等源浏览器直连也不通（IPTV 系统能播是因为走它服务端代理），
              所以统一改写成走本站 /api/iptv/px 代理，由服务端去拉。 */
        const ctUp = String(r.headers.get('content-type') || '').toLowerCase();
        const looksPlaylist = (/mpegurl|text\/plain|application\/octet-stream|dash\+xml|application\/xml|text\/xml/.test(ctUp)) || /\.mpd(\?|$)/i.test(String(target));
        if (looksPlaylist) {
          const txt = await r.text();
          if (/^\s*#EXTM3U/.test(txt)) {
            /* v1.5.8 方案一：清单与首个分片都允许浏览器直连 → 302 交给播放端自己拉，
               NAS 省下整路带宽（否则每个分片都要代拉代发）。任一条件不满足就照旧改写走代理。 */
            if (wantDirect && !mixedBlocked(r.url || target) && !isLoopLocal(r.url || target)) {
              /* ⚠️ 本机/内网地址（127.0.0.1、局域网 IP 的本地中继服务）绝不 302 —— 播放端拿到
                 127.0.0.1 打的是它自己；这类源必须继续走服务端代拉 */
              const plAcao = !!(r.headers.get('access-control-allow-origin') || '');
              const seg = firstMediaUrl(txt, (r.url && /^https?:\/\//i.test(r.url)) ? r.url : target);
              /* v1.5.31：pb 原本声明在下面这个 if 块内，force 分支又在块外引用 pb.fresh
                 → 一旦「中转改直连」真生效就会抛 ReferenceError 被外层 catch 成 502。
                 把 fresh 提到外层局部变量，两个分支都能安全用。 */
              let probeFresh = false;
              if (plAcao && seg) {
                const pb = await iptvProbeDirect(seg, pageOrigin, true);
                probeFresh = pb.fresh;
                if (pb.ok && pb.cors) {
                  if (probeFresh) log('info', 'iptv', '302 直连(清单)：' + String(r.url || target).slice(0, 90));
                  res.writeHead(302, { 'Location': r.url || target, 'Cache-Control': 'no-store' });
                  return res.end();
                }
              }
              /* v1.5.23：中转改直连（force）模式 —— 跳过 CORS 探测门槛，直接 302 交播放端直连，
                 最大化省 NAS 上行带宽。仅对浏览器 hls.js（需 CORS）的少数无 CORS 源可能失效，
                 出问题把 iptvDirect 切回 auto 即可自动回落中转。本机/内网/混合内容已在上面拦住。 */
              if (forceDirect && (r.url || target)) {
                if (probeFresh) log('info', 'iptv', '302 直连(清单·中转改直连)：' + String(r.url || target).slice(0, 90));
                res.writeHead(302, { 'Location': r.url || target, 'Cache-Control': 'no-store' });
                return res.end();
              }
            }
            /* v1.5.6 修复：① base 必须用 302 重定向后的最终地址 r.url —— 卫视组这类
               「302 跳咪咕 CDN」的源，清单里是相对路径（01.m3u8?签名参数），
               按原始 1905 地址拼接会得到不存在的路径（上游还瞎响应 200，hls.js 拿到
               垃圾清单就无限转圈）；只有未发生重定向时才回落原始 target。
               ② 统一走 /api/iptv/px 代拉（useProxy=true）：咪咕等外源浏览器直连不通
               （CORS + 网络），必须由服务端拉。相对路径按本站 URL 解析后经 px 取回。 */
            const base = (r.url && r.url !== t2 && /^https?:\/\//i.test(r.url)) ? r.url : target;
            const out = rewriteM3u(txt, base, reqToken(req, u), true);
            res.writeHead(r.status, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*' });
            return res.end(out);
          }
          /* v1.5.49：DASH MPD —— 内容嗅探（<MPD / <?xml）。部分源用 octet-stream/text-plain 发 MPD */
          if (/<MPD[\s>]/i.test(txt) || /^\s*<\?xml/i.test(txt)) {
            const base = (r.url && r.url !== t2 && /^https?:\/\//i.test(r.url)) ? r.url : target;
            const out = rewriteDash(txt, base, reqToken(req, u));
            res.writeHead(r.status, { 'Content-Type': 'application/dash+xml', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
            return res.end(out);
          }
          res.writeHead(r.status, h);
          return res.end(txt);
        }
        /* v1.5.8 方案一（非清单流：mp4/mp2t 等）：探测通过就 302，让 <video>/ExoPlayer 直连源，
           不再经 NAS 转发字节。探测失败（源认 Referer/UA）照旧走下面的代理，功能不受影响。 */
        if (wantDirect && !mixedBlocked(r.url || target) && !isLoopLocal(r.url || target)) {
          /* v1.5.23：中转改直连（force）模式 —— 直接 302，不探测（浏览器 <video>/ExoPlayer 对裸流无需 CORS） */
          if (forceDirect) {
            /* v1.5.31：这里原来引用了下面才声明的 pb（块内 TDZ），force 模式必抛 502。
               force 模式本来就不探测，直接记一条日志即可。 */
            log('info', 'iptv', '302 直连(流·中转改直连)：' + String(r.url || target).slice(0, 90));
            res.writeHead(302, { 'Location': r.url || target, 'Cache-Control': 'no-store' });
            return res.end();
          }
          const pb = await iptvProbeDirect(r.url || target, pageOrigin, false);
          if (pb.ok) {
            if (pb.fresh) log('info', 'iptv', '302 直连(流)：' + String(r.url || target).slice(0, 90));
            res.writeHead(302, { 'Location': r.url || target, 'Cache-Control': 'no-store' });
            return res.end();
          }
        }
        res.writeHead(r.status, h);
        if (r.body && r.body.getReader) {
          const { Readable } = require('stream');
          Readable.fromWeb(r.body).pipe(res);
        } else res.end();
      } catch (e) { try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('upstream error'); } catch (x) {} }
      return;
    }

    /* v57b：清单内 m3u8/分片代理（浏览器直连咪咕等源会失败，必须服务端代拉）。
       只放行清单改写时登记过的地址，避免变成任意 URL 代理。 */
    if (p === '/api/iptv/px' && method === 'GET') {
      if (!iptvAllowed(user)) return sendJSON(res, 403, { error: 'IPTV 未对你的账号开放' });
      const abs = u.searchParams.get('u') || '';
      /* 与 /api/m3u8filter 同一标准：登录即可 + 必须是 http(s)。
         （原本用"清单登记白名单"校验，实际会因清单重建/列表刷新登记不到而误杀，已放开） */
      if (!/^https?:\/\//i.test(abs)) return sendJSON(res, 403, { error: '地址非法' });
      try {
        const h2 = { 'User-Agent': 'Mozilla/5.0' };
        if (req.headers.range) h2.Range = req.headers.range;
        const t3 = isLocalUrl(abs) ? iptvFix(abs) : abs;
        const r = await fetch(t3, { headers: h2 });
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        if (/mpegurl|text\/plain/.test(ct)) {
          const txt = await r.text();
          if (/^\s*#EXTM3U/.test(txt)) {
            /* px 是显式代拉通道：这里继续用代拉（base 用 302 后的最终地址，因为后续也由服务端拉） */
            const out = rewriteM3u(txt, r.url || t3, reqToken(req, u), true);
            res.writeHead(r.status, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*' });
            return res.end(out);
          }
          res.writeHead(r.status, { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*' });
          return res.end(txt);
        }
        let ct2 = String(r.headers.get('content-type') || '').toLowerCase();
        if (/octet-stream|video\/mp2t|application\/x-mpeg|^$/.test(ct2)) ct2 = 'video/mp2t';
        const h = { 'Content-Type': ct2 || 'video/mp2t', 'Access-Control-Allow-Origin': '*',
                    'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Accept-Ranges',
                    'Accept-Ranges': r.headers.get('accept-ranges') || 'bytes',
                    'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };
        const cr2 = r.headers.get('content-range'); if (cr2) h['Content-Range'] = cr2;
        const cl2 = r.headers.get('content-length'); if (cl2) h['Content-Length'] = cl2;
        res.writeHead(r.status, h);
        if (r.body && r.body.getReader) {
          const { Readable } = require('stream');
          Readable.fromWeb(r.body).pipe(res);
        } else res.end();
      } catch (e) { try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('upstream error'); } catch (x) {} }
      return;
    }

    /* IPTV 台标代理：?c= 不透明台标 id（清单里的 logo 常被生成成 127.0.0.1，浏览器侧连不上） */
    if (p === '/api/iptv/logo' && method === 'GET') {
      if (!iptvAllowed(user)) { res.writeHead(403); return res.end('denied'); }
      const lg = IPTV_LOGO_CID.get(u.searchParams.get('c') || '');
      const hit = LOGO_CACHE.get(lg);
      if (hit && Date.now() - hit.t < 3600000) {
        res.writeHead(200, { 'Content-Type': hit.ct, 'Cache-Control': 'public, max-age=3600' });
        return res.end(hit.buf);
      }
      try {
        const lgT = isLocalUrl(lg) ? iptvFix(lg) : lg;   /* v57：本机 IP/域名台标同样要回环改写 */
        const r = await fetch(lgT, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
        const buf = Buffer.from(await r.arrayBuffer());
        const ct = r.headers.get('content-type') || 'image/png';
        if (r.ok && buf.length) { LOGO_CACHE.set(lg, { t: Date.now(), ct, buf }); if (LOGO_CACHE.size > 400) LOGO_CACHE.clear(); }
        res.writeHead(r.ok ? 200 : 404, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=3600' });
        return res.end(buf);
      } catch (e) { try { res.writeHead(502); res.end(''); } catch (x) {} }
      return;
    }

    /* v1.5.27d：轻量配置版本号 —— 前台开着的页面轮询它，发现变化就重新拉首页，
       不用等首页 30~60s 缓存自然过期，也不用一个数字去暴露任何配置内容。 */
    if (p === '/api/config/rev' && method === 'GET') return sendJSON(res, 200, { rev: CONFIG_REV });

    /* 前台配置(开关/提示/公告弹窗/首页/广播) */
    if (p === '/api/config' && method === 'GET') {
      return sendJSON(res, 200, {
        rev: CONFIG_REV,
        siteName: config.siteName,
        home: config.home,
        tip: config.home.tip,
        toggles: config.toggles,
        announcement: config.announcement.enabled ? config.announcement : { enabled: false },
        lastBroadcast: config.lastBroadcast || null,
        broadcast: { enabled: !!(config.broadcast || {}).enabled },
        hasParse: (config.parseList || []).length > 0,
        officialVod: { enabled: !!((config.officialVod || {}).enabled) },
        adFilter: { enabled: !!config.adFilter.enabled, tsProxy: !!config.adFilter.tsProxy },
        iptv: { enabled: !!(config.iptv && config.iptv.enabled), allowed: iptvAllowed(user) },
        sportsLive: {
          enabled: !!(config.sportsLive && config.sportsLive.enabled),
          url: (config.sportsLive && config.sportsLive.url) || '',
          title: (config.sportsLive && config.sportsLive.title) || '体育直播'
        },
        views: VIEW_KEYS.reduce((m, k) => (m[k] = viewAllowed(user, k), m), {}),
        weekly: { enabled: config.weekly === undefined || !!(config.weekly && config.weekly.enabled !== false) },
        /* TV 版 App 自更新：后台配置下载地址 + 最新版本号，TV 端拉到后比对本地 versionName 弹更新 */
        tmdbApiBase: (config.tmdbApiBase || ''),
        tmdbImgBase: (config.tmdbImgBase || ''),
        appTv: {
          url: (config.appTv && config.appTv.url) || '',
          version: (config.appTv && config.appTv.version) || ''
        },
        preview: { homeShow: !!(config.preview && config.preview.homeShow) },
        ads: (config.ads || {}).enabled ? config.ads : { enabled: false },
        points: {
          enabled: !!(config.points || {}).enabled,
          checkin: (config.points || {}).checkin || {},
          invite: { perInvite: ((config.points || {}).invite || {}).perInvite || 0, requireRegister: !!((config.points || {}).invite || {}).requireRegister },
          watch: (config.points || {}).watch || {}
        },
        vip: { enabled: !!(config.vip || {}).enabled, levels: (config.vip || {}).levels || [] },
        /* v63 其他设置：播放器加载卡文案 + 继续发现轮播间隔（前端按缺项回落默认文案） */
        misc: { rotMs: ((config.misc || {}).rotMs) || 10, text: ((config.misc || {}).text) || {} }
      });
    }

    /* m3u8 广告过滤代理：改写清单、切片保持采集站直链（浏览器直连，不占家庭上行） */
    if (p === '/api/m3u8filter' && method === 'GET') {
      const target = u.searchParams.get('url');
      if (!target) return sendJSON(res, 400, { error: 'missing url' });
      /* 优先 ?token=（原生 HLS / iframe 无法自定义请求头），否则回落到 Authorization 头 */
      const hm = (req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
      const token = u.searchParams.get('token') || (hm ? hm[1] : '') || '';
      const text = await filterManifestCached(target, token);
      if (text == null) {
        res.writeHead(502, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
        return res.end('#EXTM3U\n');
      }
      return sendFiltered(res, text);
    }

    /* 广告过滤实时预览：分析一条播放地址（直链 m3u8 / resolve:// 凭证 / 主清单）的插播广告情况。
       与线上过滤共用同一套 analyzeMedia 规则（含断点插播 discAd），后台「广告过滤」页与选线面板都走这里。 */
    if (p === '/api/ad-preview' && method === 'GET') {
      const target0 = u.searchParams.get('url');
      if (!target0) return sendJSON(res, 400, { error: 'missing url' });
      const token = u.searchParams.get('token') || '';
      try {
        let target = target0;
        if (target.startsWith('resolve://')) {
          const t = target.replace('resolve://', '');
          const lj = await upResolveLine(t);
          const pick = j => (j && ((j.line && j.line.url) || (j.urls && j.urls[0] && j.urls[0].url) || j.resolved_url || j.url)) || '';
          target = pick(lj);
          if (!target) return sendJSON(res, 200, { error: '无法解析该线路', blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], verdict: 'error' });
        }
        /* v55：先用全线路扫描缓存（warm 预扫描写的），命中秒回——面板 annotateLine 的单条
           分析就不再现场打上游；未命中才真分析 */
        for (const sc of SCAN_CACHE.values()) {
          const hit = (sc.out || []).find(x => x.url === target);
          if (hit && Date.now() - sc.t < 300000) {
            return sendJSON(res, 200, { verdict: hit.verdict, discAd: hit.discAd, discMarkers: 0, adBlocks: hit.blocks || [], enabled: !!config.adFilter.enabled, cached: 1 });
          }
        }
        const r = await analyzeM3u8(target, config.adFilter, token);
        r.enabled = !!config.adFilter.enabled;
        try { r.host = regDomain(new URL(target).host); } catch (e) { r.host = ''; }
        return sendJSON(res, 200, r);
      } catch (e) {
        return sendJSON(res, 200, { error: String(e.message || e), blocked: 0, discAd: 0, discMarkers: 0, adBlocks: [], verdict: 'error' });
      }
    }

    /* 切片代理回退（仅当 adFilter.tsProxy 开启；开启后会占用家庭上行） */
    if (p === '/api/m3u8slice' && method === 'GET') {
      if (!config.adFilter.tsProxy) return sendJSON(res, 403, { error: 'ts proxy disabled' });
      const target = u.searchParams.get('url');
      if (!target) return sendJSON(res, 400, { error: 'missing url' });
      try {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 20000);
        const r = await fetch(target, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': target } });
        clearTimeout(t);
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'video/MP2T', 'Access-Control-Allow-Origin': '*' });
        if (r.body && typeof r.body.pipe === 'function') return r.body.pipe(res);
        const buf = await r.arrayBuffer(); res.end(Buffer.from(buf));
      } catch (e) {         res.writeHead(502); res.end('ts proxy error'); }
    }

    /* 抽取网页播放页内嵌的真实视频直链（dytt 分享页 / 厂长播放页等）。
       这类线路服务端返回的是「网页地址」而非视频直链，前端若直接塞 iframe 会导致 ART 为空，
       播放/暂停/倍速全部失效。这里把网页拉回来，用正则抽出内嵌的 m3u8/mp4 直链（相对地址补成绝对），
       前端拿到直链后用原生播放器播，ART 建起来，按钮全部生效。抽不到才回落 iframe 兜底。 */
    if (p === '/api/resolve-page' && method === 'GET') {
      const target = u.searchParams.get('url');
      if (!target) return sendJSON(res, 400, { url: null, error: 'missing url' });
      let cu;
      try { cu = new URL(target); } catch (e) { return sendJSON(res, 400, { url: null, error: 'bad url' }); }
      if (cu.protocol !== 'http:' && cu.protocol !== 'https:') return sendJSON(res, 400, { url: null, error: 'bad protocol' });
      try {
        const found = await resolvePageDirect(target, 12000);
        if (!found) return sendJSON(res, 200, { url: null });
        return sendJSON(res, 200, { url: found });
      } catch (e) { return sendJSON(res, 200, { url: null, error: String(e.message || e) }); }
    }

    /* v1.5.23d：官源播放元信息（点播直击）—— 一次请求带回：
       ① poster：官源页 og:image（海报，修「官源播放左边没海报」）；
       ② parseList：后台每条解析地址各包一条候选播放线路，并逐条探直链
         （抽到 m3u8/mp4 → direct，前端原生播放 + 失败自动换下一条；抽不到 → 走 iframe 解析页）。
       全程并行 + 各自超时，最慢 8s 返回，抽不到的字段给 null，前端都有兜底。 */
    if (p === '/api/official-meta' && method === 'GET') {
      const target = u.searchParams.get('url');
      if (!target) return sendJSON(res, 200, { poster: null, parseList: [], error: 'missing url' });
      let cu;
      try { cu = new URL(target); } catch (e) { return sendJSON(res, 200, { poster: null, parseList: [] }); }
      if (cu.protocol !== 'http:' && cu.protocol !== 'https:') return sendJSON(res, 200, { poster: null, parseList: [] });
      const parseCfg = (config.parseList || []).slice(0, 6);
      const posterJob = (async () => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          const r = await fetch(target, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)', 'Referer': cu.origin + '/' } });
          clearTimeout(t);
          let html = await r.text();
          if (html.length > 400000) html = html.slice(0, 400000);
          const og = (html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']{1,500})["']/i) || html.match(/<meta[^>]+content=["']([^"']{1,500})["'][^>]*property=["']og:image["']/i) || [])[1];
          return og || null;
        } catch (e) { return null; }
      })();
      const lineJobs = parseCfg.map(async (p) => {
        const playUrl = wrapParseUrl(p.url || '', target);
        let direct = null;
        try { direct = await resolvePageDirect(playUrl, 6000); } catch (e) {}
        return { name: p.name || '解析线路', playUrl, direct: direct || null };
      });
      const [poster, parseList] = await Promise.all([posterJob, Promise.all(lineJobs)]);
      return sendJSON(res, 200, { poster, parseList });
    }

    /* v1.5.23d：前台「点播」栏目数据 —— 后台保存的官源地址清单（开关关闭时回空清单）
       playUrl 已按第一条解析地址包好，前台点击即播；详细换线由播放器拉 /api/official-meta 完成 */
    if (p === '/api/official-vod' && method === 'GET') {
      const ov = config.officialVod || {};
      if (!ov.enabled) return sendJSON(res, 200, { enabled: false, list: [] });
      const p0 = ((config.parseList || [])[0] || {}).url || '';
      const list = (ov.list || []).map(x => ({
        id: x.id, name: x.name || '官方点播', url: x.url, poster: x.poster || '',
        playUrl: p0 ? wrapParseUrl(p0, x.url) : x.url
      }));
      return sendJSON(res, 200, { enabled: true, list });
    }

    /* v1.5.23：官源页面标题抓取 —— 官方视频接口直填播放时自动取影片名。
       实测：腾讯视频对普通 UA 只返回壳页（title=「腾讯视频」，og/description 全空），
       对搜索引擎蜘蛛 UA 才返回带片名的完整 SEO 页 → 双 UA 并行抓、蜘蛛优先。
       标题降噪：按分隔符拆段过滤站点名/营销词；《x》存在时优先取书名号内片名。
       8 秒超时，抓不到返回 title:null（前端回落「官源播放」或后台手填片名），永不阻塞播放 */
    if (p === '/api/official-title' && method === 'GET') {
      const target = u.searchParams.get('url');
      if (!target) return sendJSON(res, 200, { title: null, error: 'missing url' });
      let cu;
      try { cu = new URL(target); } catch (e) { return sendJSON(res, 200, { title: null }); }
      if (cu.protocol !== 'http:' && cu.protocol !== 'https:') return sendJSON(res, 200, { title: null });
      const JUNK = /(腾讯视频|爱奇艺|优酷|youku|芒果TV|咪咕|哔哩哔哩|bilibili|影视大全|在线观看|高清正版|正版高清|手机在线|完整版|免费观看|免费|全网影视|高清完整版|视频大全|第一集|预告片花絮网)/i;
      const clean = (raw) => {
        let s = String(raw || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (!s) return '';
        const bk = s.match(/《([^》]{1,40})》/);
        if (bk) return bk[1].trim();
        const segs = s.split(/[_|·—\-]/).map(x => x.trim()).filter(Boolean);
        const keep = segs.filter(x => !JUNK.test(x));
        const out = (keep.length ? keep : segs).join(' ').trim();
        return out;
      };
      const grab = async (ua) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        try {
          const r = await fetch(target, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': ua, 'Referer': cu.origin + '/' } });
          let html = await r.text();
          if (html.length > 400000) html = html.slice(0, 400000);
          const og = (html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']{1,200})["']/i) || html.match(/<meta[^>]+content=["']([^"']{1,200})["'][^>]*property=["']og:title["']/i) || [])[1];
          /* v1.5.23d：顺手抓 og:image 海报 —— 官源播放页左侧海报就靠它 */
          const ogImg = (html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']{1,500})["']/i) || html.match(/<meta[^>]+content=["']([^"']{1,500})["'][^>]*property=["']og:image["']/i) || [])[1];
          const m = html.match(/<title[^>]*>([\s\S]{1,300}?)<\/title>/i);
          return { title: og || (m ? m[1] : ''), poster: ogImg || '' };
        } catch (e) { return { title: '', poster: '' }; } finally { clearTimeout(t); }
      };
      const [spider, normal] = await Promise.all([
        grab('Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)'),
        grab('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36')
      ]);
      let title = clean(spider.title) || clean(normal.title);
      /* 抓到的仍是纯站点名（如「腾讯视频」）视为无效 */
      if (title && JUNK.test(title) && title.replace(new RegExp(JUNK.source, 'gi'), '').replace(/[\s_|·—-]/g, '').length < 2) title = '';
      return sendJSON(res, 200, { title: title || null, poster: spider.poster || normal.poster || null });
    }

    /* 首页栏目 */
    if (p === '/api/home' && method === 'GET') {
      if (!viewAllowed(user, 'rec')) return sendJSON(res, 200, { columns: [] });
      /* 走整体缓存：常访问时秒回（旧数据先给 + 后台刷新） */
      const cols = await buildHomeServed();
      /* stations / hasUpstream 给前台判断「该显示引导卡片还是空态」用 */
      return sendJSON(res, 200, {
        columns: filterHomeForUser(cols, user),   /* v1.5.27d：出口按当前用户/等级过滤（管理员也过滤） */
        rev: CONFIG_REV,
        stations: (config.collectList || []).length,
        hasUpstream: !!String(((config.upstream || {}).base) || '')
      });
    }

    /* v74：首页栏目「显示更多」——按栏目序号翻下一页，条目 shape 与 /api/home 一致。
       page 从 2 起（第 1 页首页已经带了）；拉空说明没更多了，前端据此置灰按钮 */
    if (p === '/api/home/more' && method === 'GET') {
      if (!viewAllowed(user, 'rec')) return sendJSON(res, 200, { items: [] });
      const ci = Number(u.searchParams.get('idx')) | 0;
      const pg = Number(u.searchParams.get('page')) | 0;
      const cfg = homeColsCfg()[ci];
      if (!cfg || pg < 2) return sendJSON(res, 200, { items: [] });
      const items = await homeColItems(cfg, pg);
      /* v1.5.27d：「显示更多」与首页出口用同一套过滤，管理员也不豁免，
         否则站长自己翻页还能翻出刚停用的站，误判成「设置没生效」。 */
      const list = (items || []).filter(it => !it.station || stationAllowed(user, it.station));
      return sendJSON(res, 200, { items: list });
    }

    /* v1.5.27c：站点标题后的分类标签 —— 按 type_id 拉该采集站的这一分类，翻页沿用 page。
       权限与首页一致：先看 rec 栏目权限，再看该站是否对当前用户放行。 */
    if (p === '/api/home/cat' && method === 'GET') {
      if (!viewAllowed(user, 'rec')) return sendJSON(res, 200, { items: [] });
      const ci = Number(u.searchParams.get('idx')) | 0;
      const tid = String(u.searchParams.get('t') || '').replace(/[^\w-]/g, '').slice(0, 20);
      const pg = Math.max(1, Math.min(50, Number(u.searchParams.get('page')) || 1));
      const cfg = homeColsCfg()[ci];
      if (!cfg || !tid || (cfg.type !== 'collect' && cfg.type !== 'official')) return sendJSON(res, 200, { items: [] });
      const st = findCatalogStation(cfg.stationId);
      if (!st || !stationAllowed(user, st.id)) return sendJSON(res, 200, { items: [] });
      /* v1.5.28：目录权限拦截必须放在 catPageGet 缓存读取之前，否则缓存会绕过权限。
         标签已被 filterHomeForUser 过滤掉，这里防的是手改请求直接拉被禁目录。 */
      if (!catAllowed(user, st.id, tid)) return sendJSON(res, 200, { items: [] });
      try {
        /* v1.5.27d：命中分类页缓存直接秒回（自动获取分类时已把第 1 页预存好） */
        const hit = catPageGet(st.id, tid, pg);
        if (hit) {
          if (hit.fallback) catBadMark(st.id, tid);
          return sendJSON(res, 200, { items: hit.items, fallback: hit.fallback, cached: true });
        }
        const ent = catsCached(st.id) || {};
        const kids = (ent.children && ent.children[tid]) || [];
        const seen = {}, list = [];
        const take = arr => {
          for (const v of (arr || [])) {
            if (!v || v.vod_id == null) continue;
            const k = String(v.vod_id);
            if (seen[k]) continue;
            seen[k] = 1; list.push(v);
          }
        };
        /* 4.5s 超时（原 collectRaw 是 9s），并发子分类 6 → 3，前台最坏等待从 9s 降到 4.5s */
        const fetchT = (k, p) => collectApiJson(st, 'ac=videolist&t=' + encodeURIComponent(k) + '&pg=' + p, 4500)
          .then(j => (j && j.list) || []).catch(() => []);
        if (kids.length) {
          /* 实测：360资源/电影天堂/牛牛/无水印 这类站 t=<一级分类id> 返回 0 条，
             只有 t=<子分类id> 才有内容 → 点一级分类时并发展开子分类再合并去重。 */
          const rs = await Promise.all(kids.slice(0, 3).map(k => fetchT(k, pg)));
          rs.forEach(take);
        } else {
          take(await fetchT(tid, pg));
        }
        let fallback = false;
        if (!list.length) {
          /* 站方没开放该分类筛选时，用「影片列表里确实出现过的 type_id」兜底，
             最后再退到该站最新列表，保证点了分类不会一片空白；fallback 交给前台如实提示。 */
          const samples = (ent.sampleTids || []).slice(0, 3);
          if (samples.length) {
            const rs2 = await Promise.all(samples.map(k => fetchT(k, pg)));
            rs2.forEach(take);
          }
          if (!list.length) {
            take(await collectApiJson(st, 'ac=videolist&pg=' + pg, 4500).then(j => (j && j.list) || []).catch(() => []));
          }
          fallback = true;
        }
        collectRawPut(st.id, list);   /* 分类拉到的原始条目也进播放缓存，点进去才有片源 */
        const items = homeItemsFromRaw(list, st.id);
        catPagePut(st.id, tid, pg, items, fallback);
        if (fallback) catBadMark(st.id, tid);   /* 站方没给这个分类的专属内容 → 首页不再显示该标签 */
        return sendJSON(res, 200, { items, fallback });
      } catch (e) {
        log('warn', 'home', '分类拉取失败 ' + (st.name || '') + ' t=' + tid + ': ' + (e && e.message || e));
        return sendJSON(res, 200, { items: [], fallback: true });
      }
    }

    /* TMDB 代理 */
    if (p.startsWith('/api/tmdb/') && method === 'GET') {
      const sub = p.replace('/api/tmdb', '') + (u.search || '');
      const data = await tmdbFetch(sub, {}, 1800000);
      return sendJSON(res, 200, data);
    }

    /* 搜索(TMDB + 采集站) */
    if (p === '/api/search' && method === 'GET') {
      const q = u.searchParams.get('q') || '';
      /* TMDB 与采集站并行（原来 TMDB 先串行跑完才轮到采集站） */
      const [tmdb, collect] = await Promise.all([
        tmdbFetch('/search/multi', { query: q, page: 1 }, 600000)
          .then(d => (d.results || []).filter(x => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 20).map(x => mapItem(x, () => x.media_type)))
          .catch(() => []),
        aggregatePlay(q, user).catch(() => [])
      ]);
      return sendJSON(res, 200, { tmdb, collect });
    }

    /* v1.5.27e：采集站起播预热 —— 首页点卡片时 fire-and-forget 调用。
       服务端立即返回，后台把「按 id 精确取源 + 同名聚合」都跑一遍填缓存；
       播放页加载 hls/artplayer 那几百毫秒里数据已经备好，再拉就是 0ms 命中。
       （浏览器端预取会被页面跳转取消，必须服务端预热，同 /api/up/warm 一个思路） */
    if (p === '/api/play/warm' && method === 'GET') {
      const ws = u.searchParams.get('sid') || '', wv = u.searchParams.get('vid') || '';
      const wn = u.searchParams.get('name') || '';
      sendJSON(res, 200, { ok: 1 });
      (async () => {
        try {
          const done = new Set();
          if (ws && wv) {
            const one = await playByVid(ws, wv, user);
            if (one && one.name) { done.add(one.name); await aggregatePlay(one.name, user).catch(() => {}); }
          }
          if (wn && !done.has(wn)) await aggregatePlay(wn, user).catch(() => {});
        } catch (e) {}
      })();
      return;
    }

    /* 播放解析聚合(采集站搜索) */
    if (p === '/api/play' && method === 'GET') {
      /* v72：优先「采集站 id + 站内 vod_id」精确取。
         v1.5.27e：retry=1 时绕开各级缓存重拉，供播放页判「暂无片源」前做最后一次确认。 */
      const fresh = u.searchParams.get('retry') === '1';
      const sid0 = u.searchParams.get('sid') || '';
      const vid0 = u.searchParams.get('vid') || '';
      let name = u.searchParams.get('name') || '';
      const year = u.searchParams.get('year') || '';
      let one = null;
      if (sid0 && vid0) {
        one = await playByVid(sid0, vid0, user, fresh);
        if (one && (one.sources || []).length) {
          log('info', 'play', '按 id 取到「' + one.name + '」（' + one.station + '）→ ' + one.sources.length + ' 条线路');
          /* v1.5.9：精确取只覆盖「点进来的那一个站」，后台配了多个采集站时换源面板会只剩一条线路。
             这里先把「同名聚合」缓存预热好，前端打开面板再用 /api/play?name= 补齐时基本 0ms 命中，
             也不拖慢起播（不 await）。 */
          aggregatePlay(one.name, user).catch(() => {});
          return sendJSON(res, 200, { results: applyLineAliases([one]), parseList: config.parseList || [], hasParse: (config.parseList || []).length > 0 });
        }
        /* 精确取不到（缓存里是精简条目 / 站方 ids 也不支持）→ 落到按名字搜的老路 */
        if (one) log('warn', 'play', '按 id 取到条目但无播放地址，回退按名搜索：' + one.name);
      }
      if (!name && one && one.name) name = one.name;
      let results = applyLineAliases(await aggregatePlay(name, user, fresh));
      /* URL 上的标题可能带季尾缀/别名，站方真实片名不一样：再用真实片名补一次聚合并去重 */
      if (one && one.name && one.name !== name && !(results || []).some(st => (st.sources || []).length)) {
        const more = await aggregatePlay(one.name, user, fresh).catch(() => []);
        const seen = new Set(results.map(x => String(x.stationId) + '|' + x.id));
        for (const x of (more || [])) {
          const k = String(x.stationId) + '|' + x.id;
          if (!seen.has(k)) { seen.add(k); results.push(x); }
        }
        results = applyLineAliases(results);
      }
      /* 有线路的结果一律排前，避免播放器拿空壳条目做换源聚合 / 详情展示 */
      results.sort((a, b) => (((b.sources || []).length ? 1 : 0) - ((a.sources || []).length ? 1 : 0))
        || (year ? ((b.year === year ? 1 : 0) - (a.year === year ? 1 : 0)) : 0));
      log('info', 'play', '聚合搜索「' + name + '」→ ' + results.length + ' 条结果');
      return sendJSON(res, 200, { results, parseList: config.parseList || [], hasParse: (config.parseList || []).length > 0 });
    }

    /* ================= 上游资源库（自建，需站长自行填写地址与密钥） ================= */
    if (p === '/api/up/feed' && method === 'GET') {
      if (!viewAllowed(user, 'rec')) return sendJSON(res, 200, { sections: [] });
      try {
        const j = await upJson('/v1/feed/home', 'scope=public&mode=preview&sections=6&cards=16', 300000);
        return sendJSON(res, 200, { sections: j.sections || j.cards || [] });
      } catch (e) {
        console.error('[up] feed', e.message);
        /* v73：没配上游（空壳常态）→ 豆瓣热门拼 3 个推荐区块兜底（推荐页开箱有内容） */
        try {
          const mk = (kind, label) => doubanList(kind, 1, 20).then(items => items.length ? { title: label, cards: items } : null).catch(() => null);
          const secs = (await Promise.all([mk('series', '热门剧集'), mk('movie', '热门电影'), mk('variety', '热门综艺')])).filter(Boolean);
          return sendJSON(res, 200, { sections: secs });
        } catch (e2) { return sendJSON(res, 200, { sections: [] }); }
      }
    }
    if (p === '/api/up/catalog' && method === 'GET') {
      const kind = u.searchParams.get('kind') || 'movie';
      if (!viewAllowed(user, kind)) return sendJSON(res, 200, { items: [], total: 0 });
      const page = u.searchParams.get('page') || '1';
      const limit = u.searchParams.get('limit') || '40';
      try {
        let j;
        let pageSize = 0;
        if (kind === 'short') {
          /* 短剧优先走 browse/catalog（支持 limit/page 分页）；上游不支持时回退专用 feed。
             v55：short-drama/feed 每页固定 12 条且必须显式传 page（不传每页都返回第一页），
             所以这里用 12 为页大小并把 pageSize 回给前端，让「显示更多」判断准确 */
          j = await upJson('/v1/browse/catalog', 'kind=short&limit=' + limit + '&page=' + page, 180000).catch(() => null);
          if (!j || !(j.items || j.cards || []).length) {
            j = await upJson('/v1/short-drama/feed', 'limit=12&page=' + page, 180000);
            pageSize = 12;
          }
        } else {
          j = await upJson('/v1/browse/catalog', 'kind=' + encodeURIComponent(kind) + '&limit=' + limit + '&page=' + page, 180000);
        }
        return sendJSON(res, 200, { items: (j && (j.items || j.cards)) || [], pageSize });
      } catch (e) {
        console.error('[up] catalog', e.message);
        /* v73：没配上游（空壳常态）→ 内置豆瓣榜单兜底，分类页开箱有内容 */
        try {
          const items = await doubanList(kind, Number(page) || 1, Number(limit) || 48);
          return sendJSON(res, 200, { items, pageSize: 48 });
        } catch (e2) { return sendJSON(res, 200, { items: [] }); }
      }
    }
    /* v53：起播预热——首页点击卡片时调用。服务端立即返回，detail 在后台拉齐进缓存，
       播放页 initUp 再拉就是 0ms 命中（浏览器端预取会被页面跳转取消，不可靠） */
    if (p === '/api/up/warm' && method === 'GET') {
      const wid = u.searchParams.get('id') || '';
      if (/^av_/.test(wid)) {
        (async () => {
          try {
            const d = await upJson('/v1/catalog/' + encodeURIComponent(wid), '', 300000);
            const e0 = await upJson('/v1/catalog/' + encodeURIComponent(wid) + '/episodes', '', 300000).catch(() => null);
            /* v53b：顺手预热第一集的 resolve（line_options 缓存）+ 前 8 条线路凭证转换，
               这样用户点进播放页时 resolve 也是 0ms 命中——冷起播从 ~4s 砍到 ~2s */
            const eps = (e0 && (e0.episodes || e0.items || e0.list)) || [];
            const tk = eps[0] && (eps[0].token || eps[0].playback_token);
            if (tk) {
              const rj = await upJson('/v1/playback/resolve/' + encodeURIComponent(tk), '', 300000).catch(() => null);
              const opts = (rj && (rj.line_options || rj.lines)) || [];
              opts.slice(0, 8).forEach(o => {
                const uo = String((o && o.url) || '');
                if (uo.startsWith('resolve://')) upResolveLine(uo.slice('resolve://'.length)).catch(() => {});
              });
              /* v55：顺手触发全线路插播扫描（fire-and-forget）——以前要等播放页起播后 2s 才扫，
                 用户点开换源面板时大部分线路还是「分析中…」。现在从点首页卡片就开始扫，进页面基本已标好 */
              scanAllLines(tk).catch(() => {});
            }
          } catch (e) {}
        })();
      }
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/up/search' && method === 'GET') {
      const q = u.searchParams.get('q') || '';
      const limit = u.searchParams.get('limit') || '40';
      /* v54：上游搜索降级——/v1/browse/catalog?q= 挂掉时（10-15 晚抽风一小时，全站搜索空、
         随机一部失效），本机用 feed 卡片做标题匹配顶上。覆盖不了全库但至少能搜、有海报 */
      const norm = s => String(s || '').toLowerCase().replace(/\s|第[一二三四五六七八九十0-9]+季|season\s*\d+/gi, '');
      let items = [];
      let degraded = 0;
      try {
        const j = await upJson('/v1/browse/catalog', 'q=' + encodeURIComponent(q) + '&limit=' + limit, 600000);
        items = j.cards || j.items || [];
      } catch (e) { console.error('[up] search', e.message); }
      if (!items.length) {
        try {
          /* 与 /api/up/feed 相同的查询参数，否则上游返回空 */
          const fd = await upJson('/v1/feed/home', 'scope=public&mode=preview&sections=6&cards=16', 180000);
          const pool = [];
          for (const s of (fd.sections || [])) for (const c of (s.cards || s.items || [])) if (c && c.id) pool.push(c);
          const nq = norm(q);
          items = pool.filter(c => {
            const t = norm(c.title || c.normalized_title);
            return nq && (t.indexOf(nq) >= 0 || (t.length >= 2 && nq.indexOf(t) >= 0));
          }).slice(0, parseInt(limit, 10) || 40);
          if (items.length) { degraded = 1; log('info', 'search', '上游搜索降级：feed 本地匹配「' + q + '」命中 ' + items.length + ' 条'); }
        } catch (e) {}
      }
      return sendJSON(res, 200, { items, degraded });
    }
    /* 上游剧集分页合并：每页固定 48 条，按 offset 翻页并发拉全（长剧可达 20 页）。
       合并结果写入 detailCache(full:true)，前端 quick 模式回来补拉时优先复用，避免重复打上游 */
    const _mergeJobs = new Map();   // id -> Promise（防止并发重复合并）
    async function mergeEpisodes(id, e0) {
      const ej0 = (e0 && (e0.episodes || e0.items || e0.list)) || [];
      const pz = (e0 && e0.episode_pagination) || {};
      const total = Number(pz.total_count) || Number(e0 && e0.episode_count) || ej0.length;
      const pgSz = Number(pz.limit) || Math.max(ej0.length, 1);
      const pages = Math.min(20, Math.ceil(total / pgSz));
      if (pages <= 1) return e0;
      const rs = await Promise.all(Array.from({ length: pages - 1 }, (_, i) =>
        upJson('/v1/catalog/' + encodeURIComponent(id) + '/episodes', 'offset=' + ((i + 1) * pgSz), 300000).catch(() => null)));
      const seen = new Set(ej0.map(x => x && x.id));
      const all = ej0.slice();
      for (const r of rs) {
        for (const ep of ((r && (r.episodes || r.items || r.list)) || [])) {
          if (ep && ep.id && !seen.has(ep.id)) { seen.add(ep.id); all.push(ep); }
        }
      }
      all.sort((a, b) => (Number(a && a.number) || 0) - (Number(b && b.number) || 0));
      return Object.assign({}, e0, { episodes: all });
    }
    async function getFullEpisodes(id, d, e0, pages) {
      if (pages <= 1) return e0;
      const cached = detailCache.get(id);
      if (cached && cached.full) return cached.e;
      if (_mergeJobs.has(id)) return await _mergeJobs.get(id);
      const job = (async () => {
        try {
          const merged = await mergeEpisodes(id, e0);
          detailCache.set(id, { t: Date.now(), d, e: merged, full: true });
          log('info', 'up', '剧集分页合并(后台): ' + id.slice(0, 24) + ' 共 ' + ((merged.episodes || merged.items || merged.list) || []).length + ' 集');
          return merged;
        } finally { _mergeJobs.delete(id); }
      })();
      _mergeJobs.set(id, job);
      return await job;
    }
    if (p === '/api/up/detail' && method === 'GET') {
      /* 分发版：没配上游时直接返回空，不要抛 500。
         只装采集站的用户根本不该碰到上游接口，返回空可以让调用方安静降级 */
      if (!String(((config.upstream || {}).base) || '')) {
        return sendJSON(res, 200, { detail: null, episodes: [], noUpstream: true });
      }
      const id = u.searchParams.get('id') || '';
      const phase = u.searchParams.get('phase');   // '1' = 快速模式：仅返回第 1 页分集，立即渲染+起播，剩余页后台合并
      const fill = u.searchParams.get('fill');      // '1' = 确保拉全部分页（优先复用后台合并结果，不重复打上游）
      try {
        const [d, e0] = await Promise.all([
          upJson('/v1/catalog/' + encodeURIComponent(id), '', 300000),
          upJson('/v1/catalog/' + encodeURIComponent(id) + '/episodes', '', 300000).catch(() => null)
        ]);
        /* 上游剧集接口每页固定 48 条，分页参数是 offset（episode_pagination: {offset,limit,total_count,has_more}）。
           按 offset 翻页并发拉全，否则长剧只能看到前 48 集 */
        const ej0 = (e0 && (e0.episodes || e0.items || e0.list)) || [];
        const pz = (e0 && e0.episode_pagination) || {};
        const total = Number(pz.total_count) || Number(e0 && e0.episode_count) || ej0.length;
        const pgSz = Number(pz.limit) || Math.max(ej0.length, 1);
        const pages = Math.min(20, Math.ceil(total / pgSz));
        const hasMore = pages > 1;
        let e = e0;
        if (fill) {
          /* 确保全量：复用后台合并结果（若已合并完）或立即合并，避免每次都重新翻页打上游 */
          e = await getFullEpisodes(id, d, e0, pages);
        } else if (phase === '1' && hasMore) {
          /* 快速模式：先缓存第 1 页并立即返回，剩余分页丢到后台合并，前端先渲染+起播，不再干等全部页 */
          detailCache.set(id, { t: Date.now(), d, e: e0, full: false });
          getFullEpisodes(id, d, e0, pages).catch(() => {});   // 后台合并，不 await
          return sendJSON(res, 200, { detail: d, episodes: e0, quick: true, pagination: { total, limit: pgSz, pages, has_more: hasMore } });
        } else if (hasMore) {
          e = await getFullEpisodes(id, d, e0, pages);
        }
        detailCache.set(id, { t: Date.now(), d, e, full: !hasMore || true });
        if (detailCache.size > 600) detailCache.clear();
        return sendJSON(res, 200, { detail: d, episodes: e });
      } catch (ex) {
        /* 上游抖动：30 分钟内成功过的详情直接回退，页面不再「加载失败」 */
        const oc = detailCache.get(id);
        if (oc) { log('warn', 'play', '详情上游失败，回退缓存: ' + id.slice(0, 24)); return sendJSON(res, 200, { detail: oc.d, episodes: oc.e, cached: true }); }
        return sendJSON(res, 500, { error: '详情获取失败' });
      }
    }
    if (p === '/api/up/resolve' && method === 'GET') {
      const tk = u.searchParams.get('token') || '';
      const pickLine = j => (j && ((j.line && j.line.url) || (j.urls && j.urls[0] && j.urls[0].url) || j.resolved_url || j.url)) || '';
      const isBlockedLine = o => {
          const BL = config.blockedLines || [];
          if (!BL.length) return false;
          const lb = String((o && (o.display_label || o.label || o.provider_name)) || '');
          const uo = String((o && o.url) || '');
          return BL.some(b => (lb && lb.indexOf(b) >= 0) || (uo && uo.indexOf(b) >= 0));
        };
      try {
        const rj = await upJson('/v1/playback/resolve/' + encodeURIComponent(tk), '', 300000);
        const rawOpts = (rj && (rj.line_options || rj.lines)) || [];
        const isOfficial = upIsOfficial;
        /* 跟随上游「智能选择」：selected 是上游钦定的那条，preference_weight 是上游的权重排序。
           旧逻辑只按名字里有没有「官方」二字排序，会把专享Y/腾讯这类（名字不含官方但权重最高）挤到后面，
           导致我们默认选中的线和上游管理页显示的不是同一条。 */
        const isSel = o => o && (o.selected === true || o.selected === 'true' || o.selected === 1);
        const pw = o => { const n = Number(o && o.preference_weight); return isNaN(n) ? -1 : n; };
        /* 拉黑过滤 */
        const usable = rawOpts.filter(o => {
          if (isBlockedLine(o)) { log('info', 'play', '跳过已拉黑线路: ' + (o.display_label || o.label || o.provider_name || '官方')); return false; }
          return true;
        });
        usable.sort((a, b) => {
          const sa = isSel(a) ? 1 : 0, sb = isSel(b) ? 1 : 0;
          if (sa !== sb) return sb - sa;                                          /* 1. 上游 selected 置顶 */
          const wa = pw(a), wb = pw(b);
          if (wa !== wb) return wb - wa;                                          /* 2. 按上游权重降序 */
          return (isOfficial(a) ? 0 : 1) - (isOfficial(b) ? 0 : 1);               /* 3. 兜底：官方优先 */
        });
        const skipN = Math.max(0, parseInt(u.searchParams.get('skip') || '0', 10) || 0);
        /* v69：沿用当前播放源（keep=线路名）——自动下一集/手动选集时不再重新挑一条，
           继续用正在播的那条源（命中缓存更快、画质/音量体验一致）。
           ⚠️ 必须在下面用它之前声明：const 有 TDZ，晚声明会让整个 resolve 抛
           「Cannot access 'keepLb' before initialization」，全网播放直接失败（v69 首版踩过） */
        const keepLb = (u.searchParams.get('keep') || '').trim();
        /* v52 秒换预热：后台把前 8 条 ticket 提前转正（rlCache 缓存 10 分钟）。
           之后用户手动换线/自动换线 = 纯本地缓存，不再现场打上游 —— 上游能秒切，我们也秒切。
           v55：debug 请求（换源面板拉列表用）跳过预热——面板只读列表，预热纯属拖慢打开速度 */
        /* v69：沿用当前源时不再预热 8 条凭证——只打算用这一条，预热纯属给上游加压，
           实测把上游打到 429 并发限流，反过来让这条源的体检/转正失败，被迫顺延（得不偿失） */
        if (!u.searchParams.get('debug') && !keepLb) setTimeout(() => {
          /* v69：8 条 → 3 条。实测同时转正 8 条凭证会把上游打到 429 并发限流
             （playback_account_concurrency），反过来让真正要用的那条也转不正、被迫顺延换源。
             换线本来就是「顺延下一条」，预热 3 条足够覆盖常规换线 */
          usable.slice(0, 3).forEach(o => {
            const uo = String((o && o.url) || '');
            if (uo.startsWith('resolve://')) {
              const t2 = uo.slice('resolve://'.length);
              if (t2) upResolveLine(t2).catch(() => {});
            }
          });
        }, 50);
        if (skipN > 0) log('info', 'play', '用户手动换线：跳过前 ' + skipN + ' 条可用线路');
        if (u.searchParams.get('debug')) {
          let conv = null;
          if (u.searchParams.get('debug') === '2') {
            const t0 = usable.map(o => ({ o, t: String((o && o.url) || '').replace('resolve://', '') })).filter(x => x.t);
            for (const x of t0.slice(0, 3)) {
              try {
                const lj = await upJson('/v1/playback/resolve-line', 'view=compact', 600000, 'POST', { ticket: x.t });
                conv = conv || [];
                conv.push({ label: (x.o.display_label || x.o.label || x.o.provider_name) || '官方', raw: JSON.stringify(lj).slice(0, 4000) });
              } catch (e) {
                conv = conv || [];
                conv.push({ label: (x.o.display_label || x.o.label || x.o.provider_name) || '官方', error: String(e.message || e) });
              }
            }
          }
          return sendJSON(res, 200, { debug: true, total: usable.length, conv, lines: usable.map(o => ({ label: (o.display_label || o.label || o.provider_name) || '官方', official: isOfficial(o), selected: isSel(o), weight: pw(o), type: String((o && o.url) || '').startsWith('resolve://') ? 'ticket' : 'direct', url: String((o && o.url) || '') })) });
        }
        /* v69：把用户正在用的那条源挪到队首，下面的选线循环自然就先试它。
           该源失效（体检不过/凭证转不正）时循环里的 continue 会顺延下一条，前端无感知 */
        if (keepLb) {
          const lbOf = o => (o && (o.display_label || o.label || o.provider_name)) || '官方';
          const ki = usable.findIndex(o => lbOf(o) === keepLb);
          if (ki > 0) { const k = usable.splice(ki, 1)[0]; usable.unshift(k); }
          else if (ki === 0) { /* 已是首选，无需重排 */ }
          else log('info', 'play', '续用线路不在当前可用列表（可能已失效），按默认顺序选: ' + keepLb);
        }
        const maxTry = Math.min(usable.length, 8);   /* 单次最多试 8 条，剩余由前端 skip 换线接力 */
        for (let i = 0; i < maxTry; i++) {
          const o = usable[(i + skipN) % usable.length];
          const lb = (o && (o.display_label || o.label || o.provider_name)) || '官方';
          const uo = String((o && o.url) || '');
          if (uo && !uo.startsWith('resolve://')) {
            log('info', 'play', '上游直连线路: ' + lb + ' ← ' + uo.slice(0, 120));
            if (!(await lineIsPlayable(uo))) { log('info', 'play', (keepLb && lb === keepLb ? '续用线路体检未通过，无感顺延: ' : '线路体检未通过，顺延下一条: ') + lb); continue; }
            schedulePlayAd(lb, uo);
            /* v41.1 修复：resolve 不再阻塞等清单过滤（实测把起播拖到 11s+ 且触发前端 22s 超时连环换线）。
               改为后台预热 AD_CACHE，前端随后的 /api/m3u8filter 命中缓存/in-flight 秒回。 */
            resolveInlineManifest(uo, tk).catch(() => {});
            return sendJSON(res, 200, { url: uo, label: lb, official: isOfficial(o) });
          }
          const ticket = uo.replace('resolve://', '');
          if (!ticket) continue;
          try {
            const lj = await upResolveLine(ticket);
            const lu = pickLine(lj);
            if (lu) {
              log('info', 'play', '上游凭证转正: ' + lb + ' ← ' + lu.slice(0, 120));
              if (!(await lineIsPlayable(lu))) { log('info', 'play', (keepLb && lb === keepLb ? '续用线路体检未通过，无感顺延: ' : '线路体检未通过，顺延下一条: ') + lb); continue; }
              schedulePlayAd(lb, lu);
              resolveInlineManifest(lu, tk).catch(() => {});
              return sendJSON(res, 200, { url: lu, label: lb, official: isOfficial(o) });
            }
          } catch (e) {}
        }
        log('warn', 'play', '上游解析无可用线路 token=' + tk.slice(0, 24));
        return sendJSON(res, 200, { url: '', error: '暂无可播线路' });
      } catch (e) { log('error', 'play', '上游解析异常: ' + (e.message || e)); return sendJSON(res, 200, { url: '', error: '解析失败' }); }
    }
    /* 自动识别所有线路插播广告：进入影片/剧集时前端后台调用，逐条分析全部可用线路并落 'play-ad' 日志 */
    if (p === '/api/ad-scan-all' && method === 'GET') {
      const tk = u.searchParams.get('token') || '';
      if (!tk) return sendJSON(res, 400, { error: '缺少 token' });
      const out = await scanAllLines(tk);
      return sendJSON(res, 200, { lines: out, scanned: out.length });
    }
    /* 漏网广告反馈（用户需求：个别遗漏可提交分析、升级规则）。记录到 /data/ad-reports.json 并落 'ad-report' 日志 */
    if (p === '/api/ad-report' && method === 'POST') {
      const b = await readBody(req);
      const rec = {
        t: Date.now(),
        user: (authUser(req, u) && authUser(req, u).username) || '?',
        title: String((b && b.title) || '').slice(0, 120),
        label: String((b && b.label) || '').slice(0, 120),
        url: String((b && b.url) || '').slice(0, 800),
        ts: Number((b && b.ts) || 0) || 0,
        note: String((b && b.note) || '').slice(0, 600)
      };
      try {
        const fp = jp('ad-reports.json');
        let arr = [];
        try { arr = JSON.parse(fs.readFileSync(fp, 'utf8') || '[]'); } catch (e) {}
        arr.push(rec);
        if (arr.length > 800) arr = arr.slice(-800);
        fs.writeFileSync(fp, JSON.stringify(arr, null, 2));
        log('warn', 'ad-report', `漏网广告反馈 ${rec.title} 线路=${rec.label} 时间=${rec.ts}s 备注=${rec.note}`, JSON.stringify(rec));
      } catch (e) { return sendJSON(res, 200, { ok: false, error: String(e.message || e) }); }
      return sendJSON(res, 200, { ok: true });
    }
    /* v36：DLNA 投屏（手机端用）：扫描局域网设备 / 推送播放 / 停止 */
    if (p === '/api/dlna/scan' && method === 'GET') {
      try {
        const list = await dlnaDevices();
        log('info', 'cast', '局域网投屏扫描：发现 ' + list.length + ' 台可用设备');
        return sendJSON(res, 200, { list });
      } catch (e) { return sendJSON(res, 200, { list: [], error: String(e.message || e) }); }
    }
    if (p === '/api/dlna/cast' && method === 'POST') {
      const b = await readBody(req);
      const cu = String((b && b.controlUrl) || '').trim();
      const url = String((b && b.url) || '').trim();
      if (!cu || !url) return sendJSON(res, 400, { error: '缺少设备地址或播放地址' });
      const title = String((b && b.title) || 'AIStream');
      const meta = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
        + '<item id="aistream-1" parentID="0" restricted="1"><dc:title>' + dlnaEsc(title) + '</dc:title>'
        + '<upnp:class>object.item.videoItem</upnp:class>'
        + '<res protocolInfo="http-get:*:video/mp4:*">' + dlnaEsc(url) + '</res></item></DIDL-Lite>';
      try {
        const r1 = await dlnaSoap(cu, 'SetAVTransportURI',
          '<InstanceID>0</InstanceID><CurrentURI>' + dlnaEsc(url) + '</CurrentURI><CurrentURIMetaData>' + dlnaEsc(meta) + '</CurrentURIMetaData>');
        if (r1.status >= 400) return sendJSON(res, 200, { ok: false, error: '设备拒绝了播放请求（HTTP ' + r1.status + '）' });
        await dlnaSoap(cu, 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>').catch(() => null);
        log('info', 'cast', '已投屏：' + title.slice(0, 24));
        return sendJSON(res, 200, { ok: true });
      } catch (e) { return sendJSON(res, 200, { ok: false, error: String(e.message || e) }); }
    }
    /* 兜底：SSDP 被路由器隔离时，手动输入设备描述地址添加 */
    if (p === '/api/dlna/probe' && method === 'POST') {
      const b = await readBody(req);
      const loc = String((b && b.location) || '').trim();
      if (!loc) return sendJSON(res, 400, { error: '缺少设备地址' });
      try {
        const r = await fetch(loc, { headers: { 'User-Agent': 'aistream/1.0' } });
        const xml = await r.text();
        const d = dlnaParseDesc(xml, loc);
        if (!d) return sendJSON(res, 200, { ok: false, error: '该设备上没有可用的投屏服务（AVTransport）' });
        log('info', 'cast', '手动添加投屏设备：' + d.name);
        return sendJSON(res, 200, { ok: true, device: Object.assign({ location: loc }, d) });
      } catch (e) { return sendJSON(res, 200, { ok: false, error: String(e.message || e) }); }
    }
    if (p === '/api/dlna/stop' && method === 'POST') {
      const b = await readBody(req);
      const cu = String((b && b.controlUrl) || '').trim();
      if (!cu) return sendJSON(res, 400, { error: '缺少设备地址' });
      try {
        await dlnaSoap(cu, 'Stop', '<InstanceID>0</InstanceID>');
        return sendJSON(res, 200, { ok: true });
      } catch (e) { return sendJSON(res, 200, { ok: false, error: String(e.message || e) }); }
    }
    /* ---------- 观看历史（继续观看 / 断点续播） ---------- */
    /* ---------- 广告联盟（前台按 slot 取广告；会员去广告特权在服务端生效） ---------- */
    if (p === '/api/ads' && method === 'GET') {
      const slot = (u.searchParams.get('slot') === 'pause') ? 'pause' : 'sidebar';
      const A = config.ads || {};
      const out = { enabled: false, slot, network: A.network || 'custom', items: [], code: '' };
      if (A.enabled && !vipNoAds(user)) {
        if (slot === 'pause' && !(A.pause && A.pause.enabled)) return sendJSON(res, 200, out);
        if (slot === 'sidebar' && !(A.sidebar && A.sidebar.enabled)) return sendJSON(res, 200, out);
        out.enabled = true;
        if ((A.network || 'custom') === 'code') {
          out.code = String((A.code || {})[slot] || '').slice(0, 20000);
        } else {
          const cand = (A.items || []).filter(x => x.enabled !== false && (x.slots || []).indexOf(slot) >= 0 && x.img);
          const max = slot === 'sidebar' ? Math.max(1, Math.min(6, Number((A.sidebar || {}).max) || 2)) : 1;
          const pool = cand.slice(); const picked = [];
          while (picked.length < max && pool.length) {
            const tot = pool.reduce((s, x) => s + (Number(x.weight) > 0 ? Number(x.weight) : 1), 0) || 1;
            let r = Math.random() * tot, idx = pool.length - 1;
            for (let i = 0; i < pool.length; i++) { r -= (Number(pool[i].weight) > 0 ? Number(pool[i].weight) : 1); if (r <= 0) { idx = i; break; } }
            const it = pool.splice(idx, 1)[0];
            picked.push({ id: it.id, title: it.title || '', img: it.img, link: it.link || '' });
          }
          out.items = picked;
        }
      }
      return sendJSON(res, 200, out);
    }
    /* ---------- 积分中心 / 签到 / 邀请 ---------- */
    if (p === '/api/points/me' && method === 'GET') {
      const pc = config.points || {};
      const d = userDaily(user);
      const today = !!(user.checkin && user.checkin.last === dayKey());
      return sendJSON(res, 200, {
        points: user.points || 0,
        vip: vipInfo(user),
        growth: growthInfo(user),
        checkin: { today, streak: (user.checkin && user.checkin.streak) || 0, last: (user.checkin && user.checkin.last) || '' },
        invite: { code: ensureInviteCode(user), invited: user.invited || 0, perInvite: (pc.invite || {}).perInvite || 0 },
        daily: { watchMin: d.watchMin, date: d.date },
        cfg: { enabled: !!pc.enabled, checkin: pc.checkin || {}, invite: { perInvite: (pc.invite || {}).perInvite || 0, requireRegister: !!(pc.invite || {}).requireRegister }, watch: pc.watch || {} }
      });
    }
    if (p === '/api/checkin' && method === 'POST') {
      const pc = config.points || {};
      if (!pc.enabled) return sendJSON(res, 200, { ok: false, error: '积分系统未开启' });
      const today = dayKey();
      if (user.checkin && user.checkin.last === today) return sendJSON(res, 200, { ok: false, error: '今天已经签到过了', points: user.points || 0, streak: user.checkin.streak || 0 });
      const c = pc.checkin || {};
      let streak = 1;
      if (user.checkin && user.checkin.last === dayKey(new Date(Date.now() - 86400000))) streak = (user.checkin.streak || 0) + 1;
      const bonus = Math.min(Math.max(0, streak - 1), Number(c.streakMax) || 0) * (Number(c.streakBonus) || 0);
      const raw = (Number(c.base) || 0) + bonus;
      const gain = addPoints(user, raw, '每日签到');
      user.checkin = { last: today, streak };
      userDaily(user).checkins = (userDaily(user).checkins || 0) + 1;
      saveUsers();
      return sendJSON(res, 200, { ok: true, gained: gain, streak, points: user.points || 0, msg: '签到成功 +' + gain + ' 分' + (bonus > 0 ? '（连签 ' + streak + ' 天加成）' : '') });
    }
    if (p === '/api/invite' && method === 'GET') {
      return sendJSON(res, 200, { code: ensureInviteCode(user), invited: user.invited || 0, perInvite: ((config.points || {}).invite || {}).perInvite || 0 });
    }
    /* ---------- 积分兑换（会员时长 / 限时权限） ---------- */
    if (p === '/api/redeem' && method === 'GET') {
      const r = config.redeem || {};
      return sendJSON(res, 200, {
        enabled: r.enabled !== false,
        items: (r.items || []).filter(x => x.enabled !== false).map(x => ({
          id: x.id, title: x.title || '', desc: x.desc || '', kind: x.kind === 'perm' ? 'perm' : 'vip',
          level: Number(x.level) || 0, permKey: x.permKey || '', days: Number(x.days) || 0,
          cost: Number(x.cost) || 0, stock: x.stock === undefined ? -1 : Number(x.stock),
          soldOut: (x.stock !== undefined && Number(x.stock) === 0)
        })),
        me: { points: user.points || 0, vip: vipInfo(user) }
      });
    }
    if (p === '/api/redeem' && method === 'POST') {
      const b = await readBody(req);
      const r = config.redeem || {};
      if (r.enabled === false) return sendJSON(res, 200, { ok: false, error: '兑换功能未开启' });
      const it = (r.items || []).find(x => x.id === String(b.id || ''));
      if (!it || it.enabled === false) return sendJSON(res, 200, { ok: false, error: '兑换项不存在或已下架' });
      const stock = it.stock === undefined ? -1 : Number(it.stock);
      if (stock === 0) return sendJSON(res, 200, { ok: false, error: '该兑换项已兑完' });
      const cost = Number(it.cost) || 0;
      if ((user.points || 0) < cost) return sendJSON(res, 200, { ok: false, error: '积分不足，还差 ' + (cost - (user.points || 0)) + ' 分' });
      const days = Number(it.days) || 0;
      if (it.kind === 'perm') {
        const key = String(it.permKey || '');
        if (VIEW_KEYS.indexOf(key) < 0) return sendJSON(res, 200, { ok: false, error: '该兑换项配置的权限无效，请联系管理员' });
        const exp = Date.now() + (days > 0 ? days : 3650) * 86400000;
        user.grants = (user.grants || []).filter(g => g.key !== key);
        user.grants.push({ key: key, expire: exp });
      } else {
        const lv = Number(it.level) || 0;
        const base = Math.max(Date.now(), (user.vip && Number(user.vip.expire)) || 0);
        user.vip = { level: lv, expire: days > 0 ? base + days * 86400000 : 0 };
      }
      user.points = (user.points || 0) - cost;
      if (stock > 0) { it.stock = stock - 1; saveConfig(); }
      saveUsers();
      log('info', 'redeem', '积分兑换: ' + user.username + ' -> ' + (it.title || it.id) + ' -' + cost + ' 分，余 ' + user.points);
      return sendJSON(res, 200, { ok: true, points: user.points, msg: '兑换成功：' + (it.title || '') });
    }
    if (p === '/api/history' && method === 'GET') {
      if (!viewAllowed(user, 'history')) return sendJSON(res, 200, { items: [] });
      return sendJSON(res, 200, { items: (hist[user.id] || []).slice(0, 60) });
    }
    if (p === '/api/history' && method === 'POST') {
      const b = await readBody(req);
      if (b.clear) { hist[user.id] = []; saveHist(); return sendJSON(res, 200, { ok: true }); }
      const it = { id: String(b.id || ''), title: b.title || '', poster: b.poster || '', year: b.year || '',
        ep: b.ep || 0, epTotal: b.epTotal || 0, pos: b.pos || 0, dur: b.dur || 0, t: Date.now() };
      if (!it.id || !it.title) return sendJSON(res, 400, { error: 'bad body' });
      /* v47：未开放「历史记录」栏目时不再落库——否则关了权限照样偷偷攒记录，
         哪天管理员一开权限，一堆陈年记录全冒出来。观看积分照常累加，不受栏目开关影响 */
      if (!viewAllowed(user, 'history')) {
        try { accWatchPoints(user, it.id, it.pos); } catch (e) {}
        return sendJSON(res, 200, { ok: true, ignored: true });
      }
      const arr = hist[user.id] || (hist[user.id] = []);
      const ix = arr.findIndex(x => x.id === it.id);
      if (ix >= 0) arr.splice(ix, 1);
      arr.unshift(it);
      if (arr.length > 60) arr.length = 60;
      saveHist();
      try { accWatchPoints(user, it.id, it.pos); } catch (e) {}
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/history' && method === 'DELETE') {
      const b = await readBody(req);
      hist[user.id] = b.id ? (hist[user.id] || []).filter(x => x.id !== b.id) : [];
      saveHist();
      return sendJSON(res, 200, { ok: true });
    }
    /* ---------- 我的收藏 ---------- */
    if (p === '/api/fav' && method === 'GET') {
      if (!viewAllowed(user, 'fav')) return sendJSON(res, 200, { items: [] });
      return sendJSON(res, 200, { items: favs[user.id] || [] });
    }
    if (p === '/api/fav' && method === 'POST') {
      /* v47：写收藏同样要过「我的收藏」栏目权限。之前只拦了 GET，导致没权限的用户
         点收藏照样 200 保存成功（前端提示成功、数据也进库），只是列表读不出来，
         一旦权限放开历史脏数据全冒出来——现在写入直接 403，前后端口径一致 */
      if (!viewAllowed(user, 'fav')) return sendJSON(res, 403, { error: '管理员未对你的账号开放「我的收藏」功能' });
      const b = await readBody(req);
      const arr = favs[user.id] || (favs[user.id] = []);
      if (b.del) { favs[user.id] = arr.filter(x => x.id !== b.del); saveFavs(); return sendJSON(res, 200, { ok: true, on: false }); }
      if (b.add && b.add.id) {
        const ix = arr.findIndex(x => x.id === b.add.id);
        if (ix >= 0) arr.splice(ix, 1); else arr.unshift(b.add);
        if (arr.length > 100) arr.length = 100;
        saveFavs();
        return sendJSON(res, 200, { ok: true, on: ix < 0 });
      }
      return sendJSON(res, 400, { error: 'bad body' });
    }

    /* Emby 海报代理（带 Key，服务端拉取；避免把 Key 暴露给前端 / 走 dimg 白名单） */
    if (p.startsWith('/api/emby-img/') && method === 'GET') {
      const itemId = p.slice('/api/emby-img/'.length).split('?')[0];
      if (!itemId) { res.writeHead(400); return res.end(); }
      return embyImg(req, res, itemId);
    }


    /* 海报图片代理（公开：img 标签无法携带 Authorization；已做内网 SSRF 防护） */
    if ((p === '/api/dimg' || p.startsWith('/api/dimg/u/') || p.startsWith('/api/dimg/b/')) && (method === 'GET' || method === 'HEAD')) {
      /* 1x1 透明 PNG：第三方图床拉不到时的兜底，避免把 502 抛给浏览器 */
      const BLANK_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64');
      /* v1.5.61：支持 /api/dimg/u/<编码后的原图>.jpg —— 带图片后缀，部分壳才肯加载 */
      let src = u.searchParams.get('u') || '';
      if (!src && p.startsWith('/api/dimg/u/')) {
        src = p.slice('/api/dimg/u/'.length).replace(/\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i, '');
        try { src = decodeURIComponent(src); } catch (e) {}
      }
      if (!src && p.startsWith('/api/dimg/b/')) {
        let b64 = p.slice('/api/dimg/b/'.length).replace(/\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i, '');
        b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
        try { src = Buffer.from(b64, 'base64').toString('utf8'); } catch (e) { src = ''; }
      }
      /* v1.5.12：换统一白名单（旧正则漏 169.254 云元数据 + 无 IPv6 判定 + 无重定向防护） */
      if (!isSafeFetchUrl(src)) { res.writeHead(403); return res.end(); }
      const ext = (src.split('?')[0].match(/\.(jpg|jpeg|png|webp|gif|bmp|avif)(\/|$)/i) || [])[1] || 'jpg';
      const hk = crypto.createHash('md5').update(src).digest('hex');
      const cacheFile = path.join(DIMGCACHE, hk + '.' + ext);
      const ctyOf = e => (e === 'png' ? 'image/png' : e === 'webp' ? 'image/webp' : e === 'gif' ? 'image/gif' : e === 'avif' ? 'image/avif' : 'image/jpeg');
      /* 内存 + 磁盘双层缓存：海报/剧照等第三方图床 CDN 直链首次拉取后落盘，重复请求秒回，不再每次打上游 */
      const mc = _dimgMem.get(hk);
      if (mc && Date.now() - mc.t < 7 * 86400000) {
        try { const buf = fs.readFileSync(cacheFile); res.writeHead(200, { 'Content-Type': mc.cty, 'Cache-Control': 'public, max-age=86400', 'X-Dimg': 'mem' }); return res.end(buf); } catch (e) {}
      }
      if (fs.existsSync(cacheFile)) {
        try { const buf = fs.readFileSync(cacheFile); const cty = ctyOf(ext); _dimgMem.set(hk, { t: Date.now(), cty }); res.writeHead(200, { 'Content-Type': cty, 'Cache-Control': 'public, max-age=86400', 'X-Dimg': 'disk' }); return res.end(buf); } catch (e) {}
      }
      try {
        /* 豆瓣图床有 Referer 防盗链（无 Referer 返回 418），v73：对豆瓣域名带上来源页；
           其他图床带不带都行，统一带也无副作用 */
        const ih = { 'User-Agent': 'Mozilla/5.0', 'Accept': 'image/*', 'Referer': 'https://movie.douban.com/' };
        let buf = null, cty = 'image/jpeg';
        try {
          /* v1.5.12：逐跳校验的重定向跟随（默认 follow 会绕过主机白名单） */
          const ir = await fetchGuarded(src, { headers: ih, signal: AbortSignal.timeout(9000) }, 0);
          if (!ir.ok) throw new Error('HTTP ' + ir.status);
          /* v1.5.12：响应类型只放行图片。上游若返回 text/html，旧代码会原样透传
             Content-Type —— 等于给了攻击者一个「本站域名下的 HTML」，可读 localStorage 里的 token（XSS）。 */
          let ctRaw = String(ir.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
          /* v1.5.75：不少图床（如 obs.3688baihuo.com）把图片当 application/octet-stream 发，
             旧逻辑直接判「非图片」返回透明占位 → 海报全空白。这里按文件头嗅探真实类型。 */
          const _buf = Buffer.from(await ir.arrayBuffer());
          if (!/^image\//.test(ctRaw)) {
            const m = _buf;
            if (m.length > 12 && m[0] === 0xFF && m[1] === 0xD8) ctRaw = 'image/jpeg';
            else if (m.length > 8 && m.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) ctRaw = 'image/png';
            else if (m.length > 12 && m.slice(0, 4).toString('ascii') === 'RIFF' && m.slice(8, 12).toString('ascii') === 'WEBP') ctRaw = 'image/webp';
            else if (m.length > 6 && m.slice(0, 3).toString('ascii') === 'GIF') ctRaw = 'image/gif';
            else throw new Error('非图片响应：' + (ctRaw || '未知类型'));
          }
          cty = ctRaw;
          buf = _buf;
        } catch (e1) {
          /* 直连不稳（CloudFront IPv6 可用/IPv4 受限）：走 mihomo 隧道拿原始字节（重试 1 次） */
          let _tp = 0;
          const cands = proxyList();
          const tunnel = () => new Promise((resolve, reject) => {
            const u = new URL(src);
            const pu = cands[(_tp++ % cands.length + cands.length) % cands.length];
            const rq0 = http.request({ host: pu.host, port: pu.port, method: 'CONNECT', path: u.hostname + ':443', timeout: 8000 });
            rq0.on('connect', (pc, socket) => {
              if (pc.statusCode !== 200) { socket.destroy(); return reject(new Error('proxy ' + pc.statusCode)); }
              const rq = https.request(u, {
                method: 'GET',
                createConnection: () => require('tls').connect({ socket, servername: u.hostname }),
                headers: ih, timeout: 9000
              }, rs => {
                const chunks = [];
                rs.on('data', c => chunks.push(c));
                rs.on('end', () => resolve(Buffer.concat(chunks)));
              });
              rq.on('timeout', () => rq.destroy(new Error('timeout')));
              rq.on('error', reject);
              rq.end();
            });
            rq0.on('error', reject);
            rq0.end();
          });
          try { buf = await tunnel(); }
          catch (e2) { buf = await tunnel(); }
        }
        if (!buf || !buf.length) throw new Error('empty image');
        try { fs.writeFileSync(cacheFile, buf); } catch (e) {}
        _dimgMem.set(hk, { t: Date.now(), cty });
        res.writeHead(200, { 'Content-Type': cty, 'Cache-Control': 'public, max-age=86400', 'X-Dimg': 'fresh' });
        return res.end(buf);
      } catch (e) {
        log('warn', 'dimg', src.slice(0, 100) + ' -> ' + (e.message || e));
        /* 拉不到就给一张 1x1 透明占位图（200），别把 502 甩给浏览器：
           ① 控制台/网络面板不再刷红色报错；② <img> 不会抛 onerror，
           卡片里 .ph 占位照常垫底，页面不闪。要不要用代理是站长自己的选择。 */
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=600', 'X-Dimg': 'blank' });
        return res.end(BLANK_PNG);
      }
    }

    /* ================= 后台 (需管理员) ================= */
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(user)) return sendJSON(res, 403, { error: '需要管理员权限' });
      /* v1.5.27d：所有后台写操作统一递增配置版本号，前台轮询 /api/config/rev 感知后刷新首页。
         测试/自检类接口不写配置，跳过；纯查询 GET 也跳过。 */
      if ((method === 'POST' || method === 'DELETE' || method === 'PUT') && !/\/test(\/|$)/.test(p)) bumpConfigRev();

      if (p === '/api/admin/config' && method === 'GET') {
        /* v1.5.23b：home.columns 出「实际生效」的合并视图（含自动补的豆瓣/采集站/官方栏目），
           后台栏目管理才能看到这些默认栏目并单个 ↑↓ 排序、删除；保存时整体写回并置 colsAuto */
        const colsView = homeColsCfg().map(c => ({ type: c.type, key: c.key, stationId: c.stationId, label: c.label, kind: c.kind, colId: colId(c) }));
        /* v1.5.28：把自动获取的「采集站栏目目录」清单一起下发给权限设置 UI，
           新增站 / 新增目录都自动出现在勾选列表里。 */
        return sendJSON(res, 200, Object.assign({}, config, {
          home: Object.assign({}, config.home, { columns: colsView }),
          catPermList: catPermList()
        }));
      }

      /* ---------- v1.5.11 一键更新（容器自更新握手机制） ----------
         容器里没有 docker CLI / docker.sock，删自己建自己必须由宿主机完成。
         握手流程：本接口只往数据卷写一个请求文件 → NAS 上每分钟跑一次的
         update-cron.sh 检测到后执行 docker compose pull && docker compose up -d
         （compose 目录与数据卷路径固定，参数全在 compose 文件里不会拼错）→ 结果回写
         result 文件 → 前端轮询展示。接口立刻返回 202：更新时本进程会被杀，
         绝不能在这里等同步结果。 */
      if (p === '/api/admin/update/apply' && method === 'POST') {
        const resF = path.join(DATA_DIR, '.aistream-update-result');
        let prev = null;
        try { prev = JSON.parse(fs.readFileSync(resF, 'utf8')); } catch (e) {}
        /* 防抖：cron 已开工（result.ok===null 即进行中）且 2 分钟内 → 不重发 */
        if (prev && prev.ok === null && prev.startedAt && (Date.now() / 1000 - prev.startedAt) < 120) {
          return sendJSON(res, 429, { error: '更新已在进行中，请勿重复发起' });
        }
        try {
          /* 先清掉上一次的 result，防止前端轮询把旧的成功结果误判成本次完成 */
          try { fs.unlinkSync(resF); } catch (e) {}
          fs.writeFileSync(path.join(DATA_DIR, '.aistream-update-request'),
            JSON.stringify({ requestedAt: Math.floor(Date.now() / 1000), from: APP_VERSION }));
        } catch (e) { return sendJSON(res, 500, { error: '数据卷不可写：' + (e.message || e) }); }
        log('info', 'update', '管理员发起一键更新：当前 v' + APP_VERSION);
        return sendJSON(res, 202, { ok: true, msg: '更新指令已发出，宿主机任务将在 1 分钟内执行，期间服务会短暂中断（约 5~30 秒）' });
      }
      if (p === '/api/admin/update/status' && method === 'GET') {
        let requested = null, result = null;
        try { requested = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '.aistream-update-request'), 'utf8')); } catch (e) {}
        try { result = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '.aistream-update-result'), 'utf8')); } catch (e) {}
        return sendJSON(res, 200, { running: APP_VERSION, requested: requested, result: result });
      }

      /* ---------- v73g 配置全量备份 / 恢复（导出 tar.gz / 导入压缩包） ----------
         导出：把 /data 整体打包（排除图片缓存 dimg-cache 与更新握手临时文件），自动压缩下载。
         导入：仅接受压缩包（.tar.gz/.tar/.zip），后台解压到临时目录，校验白名单 JSON 合法后
         覆盖写入 /data，再 reloadData() 重载内存 —— 无需重启容器，前端刷新页面即生效。 */
      if (p === '/api/admin/config/export' && method === 'GET') {
        const tmp = path.join(DATA_DIR, '.aistream-export-' + Date.now() + '.tgz');
        try {
          execFileSync('tar', ['-czf', tmp, '--exclude=dimg-cache', '--exclude=.aistream-update-request', '--exclude=.aistream-update-result', '-C', DATA_DIR, '.'],
            { stdio: 'ignore' });
          const buf = fs.readFileSync(tmp);
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          res.writeHead(200, {
            'Content-Type': 'application/gzip',
            'Content-Disposition': 'attachment; filename="aistream-config-' + stamp + '.tar.gz"',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store'
          });
          return res.end(buf);
        } catch (e) {
          return sendJSON(res, 500, { error: '导出失败：' + (e.message || e) });
        } finally {
          try { fs.unlinkSync(tmp); } catch (e) {}
        }
      }
      if (p === '/api/admin/config/import' && method === 'POST') {
        let buf;
        try { buf = await readRaw(req, 200 * 1024 * 1024); } catch (e) { return sendJSON(res, 413, { error: '上传包过大或被取消' }); }
        if (!buf || !buf.length) return sendJSON(res, 400, { error: '空文件' });
        const pkg = path.join(DATA_DIR, '.aistream-import-' + Date.now() + '.pkg');
        const tmp = path.join(DATA_DIR, '.aistream-import-' + Date.now());
        try {
          fs.writeFileSync(pkg, buf);
          fs.mkdirSync(tmp, { recursive: true });
          let ok = false;
          const tries = [['tar', ['-xzf', pkg, '-C', tmp]], ['tar', ['-xf', pkg, '-C', tmp]], ['unzip', ['-o', pkg, '-d', tmp]]];
          for (const [bin, args] of tries) {
            try { execFileSync(bin, args, { stdio: 'ignore' }); ok = true; break; } catch (e) {}
          }
          if (!ok) return sendJSON(res, 400, { error: '无法解压：仅支持 .tar.gz / .tar / .zip 备份包' });
          /* 白名单：只认这些核心数据文件，且每个都必须能解析为合法 JSON，任意不合法即整体中止（不改动任何数据） */
          const whitelist = ['config.json', 'users.json', 'history.json', 'fav.json', 'reserve.json', 'logs.json', 'ad-reports.json'];
          const imported = [];
          for (const f of whitelist) {
            const src = path.join(tmp, f);
            let content;
            try { content = fs.readFileSync(src, 'utf8'); } catch (e) { continue; }
            try { JSON.parse(content); } catch (e) { return sendJSON(res, 400, { error: '文件 ' + f + ' 不是合法 JSON，已中止导入（未改动任何数据）' }); }
            fs.copyFileSync(src, path.join(DATA_DIR, f));
            imported.push(f);
          }
          if (!imported.length) return sendJSON(res, 400, { error: '备份包内没有可识别的核心数据文件' });
          reloadData();
          log('info', 'config', '管理员导入配置备份：' + imported.join(', '));
          return sendJSON(res, 200, { ok: true, files: imported, msg: '已导入 ' + imported.length + ' 个数据文件，刷新页面即可生效' });
        } catch (e) {
          return sendJSON(res, 500, { error: '导入失败：' + (e.message || e) });
        } finally {
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
          try { fs.unlinkSync(pkg); } catch (e) {}
        }
      }

      /* ---------- v63 授权管理 ---------- */
      if (p === '/api/admin/license' && method === 'GET') {
        const L = config.license || {};
        licEnsureSelf();
        const cur = String(L.code || '');
        return sendJSON(res, 200, {
          info: licInfo(),
          privKeyTail: L.privateKey ? String(L.privateKey).slice(-24) : '',
          /* 私钥只在站长自己这份配置里存在；空壳仓库没有，签不了码 */
          canSign: !!L.privateKey,
          contact: String(L.contact || ''),
          siteUrl: String(L.siteUrl || ''),   /* v73f：漏了这个后台输入框回填永远是空的 */
          /* v63d 台账：签出去的码一览（没有私钥的实例不该看到签发/管理功能，前端据此隐藏） */
          issued: [
            ...licLedger().map(r => ({
              id: r.id, mid: r.mid, midFmt: fmtMid(r.mid), exp: r.exp || 0,
              expText: !r.exp ? '永久' : licStamp(r.exp).slice(0, 10),
              createdAt: r.createdAt, createdText: licStamp(r.createdAt),
              activatedAt: r.activatedAt || 0, activatedText: licStamp(r.activatedAt || 0),
              /* v73f：激活方回执上报来的机器码（谁的码被用在哪台机上，一目了然） */
              lastMid: r.lastMid || '', lastMidFmt: r.lastMid ? fmtMid(r.lastMid) : '',
              note: r.note || '', replacedBy: r.replacedBy || '',
              state: licRecState(r),
              isCurrent: !!(cur && r.code === cur),
              /* 码本身只在「未使用 / 本人这台」时下发，避免台账被人直接抄走别人的码 */
              code: (!r.activatedAt && !r.locked && !r.replacedBy) ? r.code : ''
            })),
            ...(await cfKvLedger().catch(() => [])),
          ]
        });
      }
      if (p === '/api/admin/license' && method === 'POST') {
        const b = await readBody(req).catch(() => ({}));
        const act = String(b.action || 'activate');
        if (act === 'activate') {
          const v = licVerify(b.code);
          if (!v.ok) return sendJSON(res, 400, { error: v.reason || '授权码无效' });
          config.license = config.license || {};
          config.license.code = String(b.code || '').trim().replace(/\s+/g, '');
          config.license.at = Date.now();
          saveConfig(); _licMemo = { t: 0, ok: null };
          log('info', 'license', '后台激活成功 exp=' + (v.exp || '永久'));
          return sendJSON(res, 200, { ok: true, info: licInfo() });
        }
        if (act === 'clear') {   /* 解除激活（换机器/重装时用） */
          if (config.license) { delete config.license.code; config.license.at = 0; saveConfig(); _licMemo = { t: 0, ok: null }; }
          return sendJSON(res, 200, { ok: true, info: licInfo() });
        }
        /* ---------- v63d：台账管理 ---------- */
        if (act === 'lock') {    /* 停用 / 恢复：停用后对方再激活会被拒（已激活的实例无法远程关停，属预期） */
          const rec = licLedger().find(x => x && x.id === b.id);
          if (!rec) return sendJSON(res, 400, { error: '找不到该授权码' });
          if (String(config.license.code || '') === rec.code && b.on) return sendJSON(res, 400, { error: '这是本站当前正在用的授权码，停用会把本站锁死，已拒绝' });
          rec.locked = !!b.on;
          saveConfig(); _licMemo = { t: 0, ok: null };
          log('info', 'license', (b.on ? '停用' : '恢复') + '授权码 id=' + rec.id + ' mid=' + rec.mid);
          return sendJSON(res, 200, { ok: true });
        }
        if (act === 'del') {     /* 从台账删除（只删记录，不影响对方已激活的实例） */
          const arr = licLedger();
          const i = arr.findIndex(x => x && x.id === b.id);
          if (i < 0) return sendJSON(res, 400, { error: '找不到该授权码' });
          if (String(config.license.code || '') === arr[i].code) return sendJSON(res, 400, { error: '这是本站当前正在用的授权码，不能删除' });
          arr.splice(i, 1);
          (config.license).issued = arr;
          saveConfig();
          return sendJSON(res, 200, { ok: true });
        }
        /* 改时长：签名里写死了到期时间，改不了旧码 —— 只能给同一台机器重签一个新码，旧码标记「已换发」 */
        if (act === 'regen') {
          const pk = (config.license || {}).privateKey;
          if (!pk) return sendJSON(res, 400, { error: '本实例没有签发私钥，无法重新签发' });
          const arr = licLedger();
          const old = arr.find(x => x && x.id === b.id);
          if (!old) return sendJSON(res, 400, { error: '找不到该授权码' });
          let out;
          /* v73d：换发一律永久（旧码若带期限也一并升级成永久） */
          try { out = licSign(old.mid, 0, pk, { c: (config.license || {}).contact || LIC_CONTACT, u: (config.license || {}).siteUrl || '' }); }
          catch (e) { return sendJSON(res, 400, { error: '重签失败：' + (e.message || e) }); }
          const nid = (crypto.randomUUID() || '').slice(0, 8) || Date.now().toString(36);
          const rec = { id: nid, mid: old.mid, code: out.code, exp: out.exp, createdAt: Date.now(), note: (old.note || '') + '（换发·永久）', locked: false, activatedAt: 0, replacedBy: '' };
          old.locked = false; old.replacedBy = nid;
          /* 对方用的就是旧码时，本站也不能把它继续当有效码 */
          if (String(config.license.code || '') === old.code) { config.license.code = out.code; config.license.at = Date.now(); _licMemo = { t: 0, ok: null }; }
          arr.unshift(rec);
          (config.license).issued = arr.slice(0, 500);
          saveConfig();
          log('info', 'license', '换发永久码 id=' + old.id + ' → ' + nid + ' mid=' + old.mid);
          /* v73d：带上 exp，前端/脚本能直接确认换发出来的是永久码（exp=0） */
          return sendJSON(res, 200, { ok: true, code: out.code, id: nid, midFmt: fmtMid(old.mid), exp: out.exp, expText: !out.exp ? '永久' : licStamp(out.exp).slice(0, 10) });
        }
        if (act === 'note') {
          const rec = licLedger().find(x => x && x.id === b.id);
          if (!rec) return sendJSON(res, 400, { error: '找不到该授权码' });
          rec.note = String(b.note || '').slice(0, 40);
          saveConfig();
          return sendJSON(res, 200, { ok: true });
        }
        if (act === 'contact') {  /* 前台激活页展示的「怎么拿到授权码」 */
          config.license = config.license || {};
          config.license.contact = String(b.contact || '').slice(0, 300);
          saveConfig();
          return sendJSON(res, 200, { ok: true, info: licInfo() });
        }
        if (act === 'siteurl') {  /* v73f：签发方站点地址（嵌进码里，对方激活后向这里回执） */
          let su = String(b.siteUrl || '').trim();
          if (su && !/^https?:\/\//i.test(su)) su = 'http://' + su;
          if (su) su = su.replace(/\/+$/, '');
          if (su && !/^https?:\/\/[A-Za-z0-9._:-]+/.test(su)) return sendJSON(res, 400, { error: '站点地址格式不对（示例 http://your-domain.com:8890）' });
          config.license = config.license || {};
          config.license.siteUrl = su;
          saveConfig();
          return sendJSON(res, 200, { ok: true, info: licInfo() });
        }
        if (act === 'setkey') {  /* 导入/更换签发私钥（GitHub 空壳没有私钥，站长自己这份才有） */
          const pk = String(b.privateKey || '').trim();
          if (!pk) return sendJSON(res, 400, { error: '私钥不能为空' });
          let okKey = false;
          try {
            const t = b64u(Buffer.from('{"v":1,"m":"TEST"}', 'utf8'));
            const s = crypto.createSign('RSA-SHA256'); s.update(t); s.end();
            const vv = crypto.createVerify('RSA-SHA256'); vv.update(t); vv.end();
            okKey = vv.verify(((config.license || {}).publicKey) || LIC_PUB, s.sign(pk));
          } catch (e) { okKey = false; }
          if (!okKey) return sendJSON(res, 400, { error: '私钥无效或与当前公钥不匹配' });
          config.license = config.license || {};
          config.license.privateKey = pk;
          saveConfig();
          return sendJSON(res, 200, { ok: true, info: licInfo() });
        }
        return sendJSON(res, 400, { error: '未知操作' });
      }
      /* 签发授权码：给别人的机器码签一个。
         v73d：授权一律永久 —— 即使请求里带了 days 也强制按 0（永久）签，不再有期限档位 */
      if (p === '/api/admin/license/gen' && method === 'POST') {
        const b = await readBody(req).catch(() => ({}));
        const pk = (config.license || {}).privateKey;
        if (!pk) return sendJSON(res, 400, { error: '本实例没有签发私钥，无法生成授权码（私钥只保存在站长自己的站点配置里）' });
        const mid = String(b.machineId || '').toUpperCase().replace(/[^0-9A-F]/g, '');
        if (mid.length !== 16) return sendJSON(res, 400, { error: '机器码必须是 16 位（可在对方后台「授权管理」里复制）' });
        let out;
        try { out = licSign(mid, 0, pk, { c: (config.license || {}).contact || LIC_CONTACT, u: (config.license || {}).siteUrl || '' }); }
        catch (e) { return sendJSON(res, 400, { error: '签发失败：' + (e.message || e) }); }
        /* v63d：记进台账，之后才能停用 / 改时长 / 查状态 */
        const rec = { id: (crypto.randomUUID() || '').slice(0, 8) || Date.now().toString(36), mid, code: out.code, exp: out.exp, createdAt: Date.now(), note: String(b.note || '').slice(0, 40), locked: false, activatedAt: 0, replacedBy: '' };
        licRecord(rec);
        /* v11-01：8890 手动签发的码同步写进 CF KV 共享台账（CF 授权后台可直接看到/管理）。
           机器人经上游转发签发的码由机器人自己写 CF KV（note='tg' / via='bot'），此处跳过以免产生重复记录。 */
        if (!(b.via === 'bot' || b.note === 'tg')) cfKvLedgerPut(rec).catch(() => {});
        log('info', 'license', '签发授权码 id=' + rec.id + ' mid=' + mid + ' days=' + (Number(b.days) || 0));
        return sendJSON(res, 200, { ok: true, code: out.code, id: rec.id, machineIdFmt: fmtMid(mid), exp: out.exp, expText: !out.exp ? '永久' : licStamp(out.exp).slice(0, 10) });
      }
      if (p === '/api/admin/config' && method === 'POST') {
        const b = await readBody(req);
        if (b.siteName !== undefined) config.siteName = String(b.siteName).slice(0, 40);
        if (b.home) { config.home = Object.assign(config.home, b.home); homeInvalidate(); }
        if (b.toggles) config.toggles = Object.assign(config.toggles, b.toggles);
        if (b.hero) config.hero = Object.assign(config.hero || {}, b.hero);
        if (b.announcement) config.announcement = Object.assign(config.announcement, b.announcement);
        if (b.adFilter) config.adFilter = Object.assign(config.adFilter || {}, {
          enabled: b.adFilter.enabled !== false,
          tsProxy: !!b.adFilter.tsProxy,
          blacklist: Array.isArray(b.adFilter.blacklist) ? b.adFilter.blacklist.map(x => String(x).trim()).filter(Boolean) : (config.adFilter.blacklist || [])
        });
        /* v63 其他设置：轮播间隔（秒，3~120）+ 加载卡文案（白名单键，空值=回落默认） */
        if (b.misc && typeof b.misc === 'object' && !Array.isArray(b.misc)) {
          const m = (config.misc = config.misc || {});
          if (b.misc.rotMs !== undefined) m.rotMs = Math.min(120, Math.max(3, parseInt(b.misc.rotMs, 10) || 10));
          if (b.misc.text && typeof b.misc.text === 'object' && !Array.isArray(b.misc.text)) {
            const t = (m.text = m.text || {});
            const KEYS = ['slHead', 'slBig', 'slLine', 'slFeats', 'slSwitch', 'slTickSoon', 'slTickWait',
              'stTitle', 'stSub', 'stLineOne', 'stLineN', 'infoTitle', 'infoSub', 'matchTitle', 'matchSub',
              'badgeInit', 'badgeOfficial', 'badgeCollect'];
            for (const k of KEYS) {
              if (!(k in b.misc.text)) continue;
              const v = String(b.misc.text[k] == null ? '' : b.misc.text[k]).slice(0, 120);
              if (!v.trim()) delete t[k]; else t[k] = v;
            }
          }
        }
        if (b.outProxy !== undefined) config.outProxy = String(b.outProxy).trim();
        /* TV 版 App 自更新配置：下载地址（APK 直链）+ 最新版本号（语义化或纯数字均可，TV 端按 versionName 比对） */
        if (b.appTv && typeof b.appTv === 'object' && !Array.isArray(b.appTv)) {
          config.appTv = {
            url: String(b.appTv.url || '').trim().slice(0, 500),
            version: String(b.appTv.version || '').trim().slice(0, 40)
          };
        }
        /* 新片预告设置：轮换间隔（分钟，5~1440）+ 自定义视频源（默认关闭） */
        if (b.preview && typeof b.preview === 'object' && !Array.isArray(b.preview)) {
          const pv = (config.preview = config.preview || {});
          if (b.preview.rotMin !== undefined) pv.rotMin = Math.min(1440, Math.max(5, parseInt(b.preview.rotMin, 10) || 20));
          /* TV 端首页「新片预告」区块总开关（默认关，后台开启后 TV 端才显示该区块入口） */
          if (b.preview.homeShow !== undefined) pv.homeShow = !!b.preview.homeShow;
          if (b.preview.custom && typeof b.preview.custom === 'object') {
            const cus = (pv.custom = pv.custom || {});
            if (b.preview.custom.enabled !== undefined) cus.enabled = !!b.preview.custom.enabled;
            if (Array.isArray(b.preview.custom.items)) {
              cus.items = b.preview.custom.items.filter(x => x && String(x.url || '').trim()).slice(0, 20).map((x, i) => ({
                id: String(x.id || ('c' + (i + 1))),
                title: String(x.title || '').slice(0, 60),
                year: String(x.year || '').slice(0, 8),
                url: String(x.url || '').trim().slice(0, 500),
                poster: String(x.poster || '').trim().slice(0, 500),
                subtitle: String(x.subtitle || '').slice(0, 120)
              }));
            }
          }
          _previewMemo = { t: 0, data: null };   /* 配置一改立即生效 */
        }
        if (b.tmdbRegion !== undefined) config.tmdbRegion = String(b.tmdbRegion).trim().toUpperCase().slice(0, 8) || 'CN';
        /* v1.5.48：TMDB 反代基址（后台可填，留空回落官方）。只接受 http(s) 且限制长度。 */
        if (b.tmdbApiBase !== undefined) {
          const v = String(b.tmdbApiBase || '').trim().slice(0, 300);
          config.tmdbApiBase = (/^https?:\/\//i.test(v) ? v.replace(/\/+$/, '') : '');
          TMDB_CACHE_CLEAR();
        }
        if (b.tmdbImgBase !== undefined) {
          const v = String(b.tmdbImgBase || '').trim().slice(0, 300);
          config.tmdbImgBase = (/^https?:\/\//i.test(v) ? v.replace(/\/+$/, '') : '');
        }
        if (b.reg) {
          /* 关键：没传 defaultPerm 时必须保留原值，绝不能重置成「全 true」（否则旧页面/部分提交会把已取消的勾选冲掉） */
          const dp = (b.reg.defaultPerm && typeof b.reg.defaultPerm === 'object' && !Array.isArray(b.reg.defaultPerm)) ? b.reg.defaultPerm : (((config.reg || {}).defaultPerm) || REG_DEF_PERM);
          const row = {};
          /* 「跳过片头/片尾」是会员特权：旧页面提交里没这两个键时必须按「关」处理，绝不能因为缺失就放开 */
          VIEW_KEYS.forEach(k => { row[k] = (k === 'skipIntro' || k === 'skipOutro') ? (dp[k] === true) : (dp[k] !== false); });
          /* v46c 审计：reg 被谁改的必须留痕（来源 IP + 传入内容 + 落库结果），排查「取消勾选又复原」 */
          log('info', 'admin', '注册权限保存 audit: ip=' + ((req.socket && req.socket.remoteAddress) || '?')
            + ' 传入=' + (b.reg.defaultPerm && typeof b.reg.defaultPerm === 'object' ? JSON.stringify(b.reg.defaultPerm) : '(未传，保留原值)')
            + ' 落库=' + JSON.stringify(row));
          config.reg = { enabled: !!b.reg.enabled, defaultPerm: row };
        }
        if (b.viewPerm && b.viewPerm.users && typeof b.viewPerm.users === 'object' && !Array.isArray(b.viewPerm.users)) {
          const m = {};
          for (const k in b.viewPerm.users) {
            const src = b.viewPerm.users[k];
            if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
            const mm = {};
            for (const vk of VIEW_KEYS) if (src[vk] !== undefined) mm[vk] = !!src[vk];
            /* v1.5.27d：采集站权限三态严格保留 —— true=使用(放行)、false=停用(只拦这一个用户)、
               没这个键=不干预。不能用 !! 强转，否则「没配置」会被写成 false 变成误拦。
               v1.5.28：新增 cat: 采集站栏目目录权限（与 station: 同一套三态）；
               旧的 col: 首页栏目权限机制已删除，随保存自然清理掉历史残留。 */
            for (const sk in src) {
              if (!/^station:/.test(sk) && !/^cat:/.test(sk)) continue;
              /* v1.5.28：cat: 键 = 'cat:' + 36位UUID站点id + ':' + 20位分类id，最长 61，
                 原来的 60 截断会切掉最后一位导致权限对不上，统一放宽到 96。 */
              const sk2 = String(sk).slice(0, 96);
              if (src[sk] === true) mm[sk2] = true;
              else if (src[sk] === false) mm[sk2] = false;
            }
            m[String(k).slice(0, 40)] = mm;
          }
          config.viewPerm = { users: m };
        }
        /* v1.5.27d：旧版「全局停用」config.stationOff 彻底作废。
           这是「用户管理里改一个人，所有人的采集站都跟着变」的根因：停用写进全局字段。
           现在不再接受前端提交的 stationOff，并且每次后台保存都把历史残留清空。
           停用请按「用户单独」或「会员等级」写 station:<id> = false。 */
        config.stationOff = {};
        if (b.iptv) {
          const iv = config.iptv = config.iptv || {};
          if (b.iptv.enabled !== undefined) iv.enabled = !!b.iptv.enabled;
          if (b.iptv.m3uUrl !== undefined) iv.m3uUrl = String(b.iptv.m3uUrl).trim();
          if (b.iptv.epgUrl !== undefined) iv.epgUrl = String(b.iptv.epgUrl).trim();
          if (b.iptv.epgEnabled !== undefined) iv.epgEnabled = !!b.iptv.epgEnabled;
          /* v1.5.23：直连模式（中转改直连）tri-state 持久化 */
          if (b.iptv.iptvDirect !== undefined && ['auto', 'force', 'off'].includes(b.iptv.iptvDirect)) iv.iptvDirect = b.iptv.iptvDirect;
          /* v1.5.48：后台改了直连模式立刻清探测缓存 + 清单缓存，否则 IPTV_DIRECT
             的 10 分钟缓存会让「强制中转 / 中转改直连」改了像没改（用户反馈设置无效）。 */
          try { IPTV_DIRECT.clear(); IPTV_CACHE.clear(); IPTV_PX.clear(); } catch (e) {}
          /* v1.5.23：分组自动刷新（开关 + 间隔）持久化 */
          if (b.iptv.groupAuto && typeof b.iptv.groupAuto === 'object') {
            const ga = (iv.groupAuto = iv.groupAuto || {});
            ga.enabled = !!b.iptv.groupAuto.enabled;
            ga.intervalMin = Math.max(5, parseInt(b.iptv.groupAuto.intervalMin, 10) || 60);
          }
          /* v44 多直播源：sources=[{id,name,url,enabled}]；m3uUrl 同步为第一个启用的源（兼容旧逻辑） */
          if (Array.isArray(b.iptv.sources)) {
            try { IPTV_DIRECT.clear(); IPTV_CACHE.clear(); IPTV_CID_DIRECT.clear(); } catch (e) {}
            iv.sources = b.iptv.sources.slice(0, 20).map((s, i) => ({
              id: String((s && s.id) || ('s' + (i + 1))).slice(0, 12),
              name: String((s && s.name) || '').slice(0, 30) || ('源' + (i + 1)),
              url: String((s && s.url) || '').trim().slice(0, 500),
              /* v104：本地文件导入的源不带 url，改为携带 inline（原始 m3u/txt 文本）；服务端按 inline 解析 */
              inline: typeof (s && s.inline) === 'string' ? s.inline.slice(0, 1000000) : '',
              chCount: Number((s && s.chCount) || 0) || 0,
              enabled: !s || s.enabled !== false,
              /* v57：手动分组——留空则用清单自带的 group-title；填了就把该源全部频道归入这个分组 */
              group: String((s && s.group) || '').trim().slice(0, 30)
            })).filter(s => s.url || s.inline);
            const firstOn = iv.sources.find(s => s.enabled) || iv.sources[0];
            if (firstOn) iv.m3uUrl = firstOn.url;
          }
          /* 分组权限（v45b/v46）：{users:{对象:{分组:bool}},levels:{...}}，显式 true/false；
             等级未设置=默认允许，用户未设置=继承所属等级，以后新增的分组默认可看 */
          const normPermRow = row => {
            const mm = {};
            if (!row || typeof row !== 'object' || Array.isArray(row)) return mm;
            for (const sk in row) { const v = row[sk]; if (v === true || v === false) mm[String(sk).slice(0, 30)] = !!v; }
            return mm;
          };
          if (b.iptv.groupPerm && typeof b.iptv.groupPerm === 'object' && !Array.isArray(b.iptv.groupPerm)) {
            const users = {};
            if (b.iptv.groupPerm.users && typeof b.iptv.groupPerm.users === 'object' && !Array.isArray(b.iptv.groupPerm.users)) {
              for (const k in b.iptv.groupPerm.users) users[String(k).slice(0, 40)] = normPermRow(b.iptv.groupPerm.users[k]);
            }
            const levels = {};
            if (b.iptv.groupPerm.levels && typeof b.iptv.groupPerm.levels === 'object' && !Array.isArray(b.iptv.groupPerm.levels)) {
              for (const k in b.iptv.groupPerm.levels) levels[String(k).slice(0, 4)] = normPermRow(b.iptv.groupPerm.levels[k]);
            }
            iv.groupPerm = { users, levels };
          }
          /* 分组快照：后台「获取/刷新分组」的结果持久化，进后台就能直接看到列表 */
          if (Array.isArray(b.iptv.groupStats)) {
            iv.groupStats = b.iptv.groupStats.slice(0, 100).map(g => ({ name: String((g && g.name) || '').slice(0, 40), count: Math.max(0, Number((g && g.count) || 0)) })).filter(g => g.name);
          }
          /* v64：分组排序 —— 后台拖上下序，前台分组页签按此顺序显示；不在名单里的分组排后面（按字典序） */
          if (Array.isArray(b.iptv.groupOrder)) {
            iv.groupOrder = b.iptv.groupOrder.slice(0, 100).map(n => String(n == null ? '' : n).trim().slice(0, 40)).filter(Boolean);
            if (!iv.groupOrder.length) delete iv.groupOrder;   // 清空 = 恢复默认字典序
          }
          if (b.iptv.users && typeof b.iptv.users === 'object' && !Array.isArray(b.iptv.users)) {
            const m = {};
            for (const k in b.iptv.users) m[String(k).slice(0, 40)] = !!b.iptv.users[k];
            iv.users = m;
          }
        }
        /* 体育直播：总开关 + 嵌入地址（默认斗球直播）+ 可改名标题 */
        if (b.sportsLive) {
          const sl = config.sportsLive = config.sportsLive || {};
          if (b.sportsLive.enabled !== undefined) sl.enabled = !!b.sportsLive.enabled;
          if (b.sportsLive.url !== undefined) sl.url = String(b.sportsLive.url).trim().slice(0, 2000);
          if (b.sportsLive.title !== undefined) sl.title = String(b.sportsLive.title).trim().slice(0, 40) || '体育直播';
        }
        if (b.lineAlias !== undefined) {
          /* v1.5.11 采集线路显示名：{ '站名|线路原名': '显示名', '线路原名': '显示名' }。
             精确键（带站名）优先于宽松键（只写线路原名）。清洗：键 120 字 / 值 60 字，最多 200 条 */
          const la = {};
          if (b.lineAlias && typeof b.lineAlias === 'object' && !Array.isArray(b.lineAlias)) {
            for (const k of Object.keys(b.lineAlias).slice(0, 200)) {
              const key = String(k).trim().slice(0, 120);
              const val = String(b.lineAlias[k] || '').trim().slice(0, 60);
              if (key && val) la[key] = val;
            }
          }
          config.lineAlias = la;
        }
        /* v1.5.27d：任何后台配置保存都递增版本号（前台轮询感知）+ 清聚合搜索缓存，
           否则 5 分钟内搜索仍复用旧结果，表现为「刚停用还能搜到」。
           权限过滤在 /api/home 出口实时做，不必重建首页缓存；只有首页/解析/地区等
           内容类配置才清分类页缓存并让首页重建。 */
        bumpConfigRev();
        if (b.home || b.parseList || b.tmdbRegion) { try { catPageClearAll(); homeInvalidate(); } catch (e) {} }
        saveConfig();
        return sendJSON(res, 200, { ok: true, config });
      }
      /* IPTV 清单连通测试 */
      /* IPTV 清单测试：v44 起逐个测试全部（或草稿）直播源，并汇总自动获取的分组 */
      if (p === '/api/admin/iptv-test' && method === 'POST') {
        const conf = config.iptv || {};
        const b = await readBody(req).catch(() => ({}));
        let srcs = (Array.isArray(b.sources) && b.sources.length ? b.sources : (conf.sources || []).filter(s => s.enabled !== false))
          .map((s, i) => ({ id: (s && s.id) || ('s' + (i + 1)), name: (s && s.name) || ('源' + (i + 1)), url: String((s && s.url) || '').trim(), inline: (s && s.inline) || '', group: String((s && s.group) || '').trim() }))
          .filter(s => s.url || s.inline);
        if (!srcs.length && conf.m3uUrl) srcs = [{ id: 's1', name: '默认源', url: conf.m3uUrl }];
        if (!srcs.length) return sendJSON(res, 200, { ok: false, error: '请先添加直播源' });
        const results = [];
        const groups = new Map();
        let total = 0;
        for (const s of srcs) {
          try {
            let ch;
            if (s.url) ch = await iptvChannels(s);
            else ch = parseM3U(s.inline);
            if (!ch.length) throw new Error('清单解析为空');
            const isSingle = ch.length === 1 && ch[0].url === s.url;
            results.push({ id: s.id, name: s.name, ok: true, count: ch.length, group: s.group || '', note: isSingle ? '单频道直链（非 M3U 清单）' : '' });
            total += ch.length;
            /* v57：手动分组优先 —— 该源频道全部计入手动分组，不再按清单自带分组拆开统计 */
            if (s.group) groups.set(s.group, (groups.get(s.group) || 0) + ch.length);
            else for (const c of ch) groups.set(c.group, (groups.get(c.group) || 0) + 1);
          } catch (e) { results.push({ id: s.id, name: s.name, ok: false, error: (e.message || '拉取失败') }); }
        }
        /* v1.5.44：可选「取流探测」——清单能拉到 ≠ 频道能播。果果这类源清单 8599 个全通过，
           但 /play 取流接口挂死，用户会误以为「测试通就该能播」。带 probeStream 时对每个源的
           首频道做一次真实取流（8s 上限），把结论单独返回，后台据此提示「清单通/取流超时」。 */
        if (b.probeStream) {
          await Promise.all(results.map(async (r) => {
            if (!r.ok) return;
            const s = srcs.find(x => x.id === r.id);
            if (!s) return;
            let first = '';
            try {
              const ch = s.url ? await iptvChannels(s) : parseM3U(s.inline);
              first = (ch[0] && ch[0].url) || '';
            } catch (e) { r.stream = { ok: false, note: '清单读取失败' }; return; }
            if (!first) { r.stream = { ok: false, note: '首频道无地址' }; return; }
            const t0 = Date.now();
            try {
              const tgt = isLocalUrl(first) ? iptvFix(first) : first;
              const pr = await fetch(tgt, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
              try { if (pr.body && pr.body.cancel) await pr.body.cancel(); } catch (e2) {}
              const ct = String(pr.headers.get('content-type') || '');
              r.stream = { ok: pr.ok, ms: Date.now() - t0, status: pr.status, ct, note: pr.ok ? '取流可达' : ('HTTP ' + pr.status) };
            } catch (e) {
              const to = /timeout|abort/i.test(String(e && (e.name || e.message) || e));
              r.stream = { ok: false, ms: Date.now() - t0, note: to ? '取流超时（8s 无响应）' : ('取流失败：' + String(e && e.message || e).slice(0, 60)) };
            }
          }));
        }
        const okAny = results.some(r => r.ok);
        return sendJSON(res, 200, {
          ok: okAny,
          results,
          total,
          groups: Array.from(groups.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
        });
      }
      /* v1.5.23：IPTV 线路「中转 / 直连」自动识别 —— 逐个源取首个频道，判定其播放时是走服务端中转还是浏览器直连。
         返回每个源的 mode：'direct'(可 302 直连) / 'relay'(需中转) / 'unknown'(取不到)。后台据此展示徽标，
         配合「中转改直连」开关（config.iptv.iptvDirect）调节实际行为。 */
      if (p === '/api/admin/iptv/diag' && method === 'POST') {
        const conf = config.iptv || {};
        const b = await readBody(req).catch(() => ({}));
        let srcs = (Array.isArray(b.sources) && b.sources.length ? b.sources : (conf.sources || []).filter(s => s.enabled !== false))
          .map((s, i) => ({ id: (s && s.id) || ('s' + (i + 1)), name: (s && s.name) || ('源' + (i + 1)), url: String((s && s.url) || '').trim(), inline: (s && s.inline) || '' }))
          .filter(s => s.url || s.inline);
        if (!srcs.length && conf.m3uUrl) srcs = [{ id: 's1', name: '默认源', url: conf.m3uUrl }];
        if (!srcs.length) return sendJSON(res, 200, { ok: false, error: '请先添加直播源', items: [] });
        const dm = (config.iptv && config.iptv.iptvDirect) || 'auto';
        /* v1.5.48：诊断返回值明确带生效模式，后台能看到设置确实落地 */
        const pageOrigin = (String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() === 'https' ? 'https' : 'http') + '://' + (req.headers.host || 'localhost');
        const items = [];
        for (const s of srcs) {
          try {
            let ch;
            if (s.url) ch = await iptvChannels(s);
            else ch = parseM3U(s.inline);
            if (!ch.length) { items.push({ id: s.id, name: s.name, mode: 'unknown', note: '清单解析为空' }); continue; }
            const u0 = (ch[0] && ch[0].url) || '';
            if (!u0) { items.push({ id: s.id, name: s.name, mode: 'unknown', note: '首频道无地址' }); continue; }
            if (/\.(mp4|mkv|webm|flv|mov)(\?|$)/i.test(u0)) {
              items.push({ id: s.id, name: s.name, mode: 'direct', note: '裸流(mp4等)可直连', sample: u0.slice(0, 80) });
              continue;
            }
            if (isLoopLocal(u0)) { items.push({ id: s.id, name: s.name, mode: 'relay', note: '本机/内网地址，必须中转', sample: u0.slice(0, 80) }); continue; }
            const host = (() => { try { return new URL(u0).host; } catch (e) { return ''; } })();
            if (!host) { items.push({ id: s.id, name: s.name, mode: 'relay', note: '地址无法解析', sample: u0.slice(0, 80) }); continue; }
            const pb = await iptvProbeDirect(u0, pageOrigin, true);
            const canDirect = pb.ok && pb.cors;
            items.push({ id: s.id, name: s.name, mode: canDirect ? 'direct' : 'relay', note: canDirect ? '可达且有 CORS，可直连' : (pb.ok ? '可达但缺 CORS，需中转' : '不可达，需中转'), sample: u0.slice(0, 80) });
          } catch (e) { items.push({ id: s.id, name: s.name, mode: 'unknown', note: '探测异常: ' + (e.message || e) }); }
        }
        const summary = items.reduce((a, x) => { a[x.mode] = (a[x.mode] || 0) + 1; return a; }, {});
        return sendJSON(res, 200, { ok: true, mode: dm, items, summary });
      }
      /* 节目单（EPG）连通测试：识别 xmltv / M3U 冒充 / 无效内容 */
      if (p === '/api/admin/epg-test' && method === 'POST') {
        const conf = config.iptv || {};
        const b0 = await readBody(req).catch(() => ({}));
        const eurl = String(b0.url || conf.epgUrl || '').trim();
        if (!eurl) return sendJSON(res, 200, { ok: false, error: '请先填写节目单（EPG）地址' });
        try {
          /* v1.5.50：与 epgNow 同源，xmltv 大文件 25s 偏紧，放宽到 60s */
          const text = await fetchIptv(eurl, 60000);
          if (/^\s*#EXTM3U/.test(text)) return sendJSON(res, 200, { ok: false, kind: 'm3u', error: '该地址返回的是 M3U 频道清单、不是 xmltv 节目单（频道可正常播放，但匹配不到节目信息）。请换真正的 xmltv 地址' });
          const chN = (text.match(/<channel[\s>]/g) || []).length;
          const pgN = (text.match(/<programme[\s>]/g) || []).length;
          if (!chN && !pgN) return sendJSON(res, 200, { ok: false, error: '内容不是有效的 xmltv 节目单（' + Math.round(text.length / 1024) + 'KB）' });
          return sendJSON(res, 200, { ok: true, kind: 'xmltv', channels: chN, programmes: pgN, kb: Math.round(text.length / 1024) });
        } catch (e) { return sendJSON(res, 200, { ok: false, error: e.message || '拉取失败' }); }
      }

      /* 广播推送配置（v41.2）：独立开关 + 连续推送次数 + 间隔(秒/分/时)；保存后按配置启动/停止定时器 */
      if (p === '/api/admin/broadcast' && method === 'POST') {
        const b = await readBody(req);
        config.broadcast = Object.assign(config.broadcast || {}, {
          enabled: !!b.enabled,
          title: (b.title || '').slice(0, 80),
          content: (b.content || '').slice(0, 2000),
          count: Math.max(1, Math.min(50, parseInt(b.count, 10) || 1)),
          intervalUnit: ['s', 'm', 'h'].includes(b.intervalUnit) ? b.intervalUnit : 'h',
          interval: Math.max(1, Math.min(1440, parseInt(b.interval, 10) || 1))
        });
        saveConfig();
        if (config.broadcast.enabled) startBcTimer();
        else { stopBcTimer(); config.lastBroadcast = null; saveConfig(); }   /* 关推送即清除末条，避免新用户首次进页面还看到一次已删除的推送 */
        return sendJSON(res, 200, { ok: true, broadcast: config.broadcast, clients: sseClients.size });
      }
      /* 公告弹窗（v41.2）：mode=maintenance 为强制维护公告（前台无法关闭、刷新也弹）；「当天不再弹」由前台 localStorage 控制，后台不接收 */
      if (p === '/api/admin/announcement' && method === 'POST') {
        const b = await readBody(req);
        config.announcement = Object.assign(config.announcement || {}, {
          enabled: !!b.enabled,
          title: (b.title || '').slice(0, 80),
          content: (b.content || '').slice(0, 2000),
          mode: b.mode === 'maintenance' ? 'maintenance' : 'normal'
        });
        saveConfig();
        if (b.push && config.announcement.enabled) {
          broadcast({ type: 'announcement', data: config.announcement });
        }
        return sendJSON(res, 200, { ok: true, announcement: config.announcement });
      }
      /* 用户管理 */
      if (p === '/api/admin/users' && method === 'GET') {
        return sendJSON(res, 200, { users: users.map(x => ({ id: x.id, username: x.username, role: x.role, createdAt: x.createdAt, points: x.points || 0, invited: x.invited || 0, inviteCode: x.inviteCode || '', vip: vipInfo(x), checkin: { last: (x.checkin && x.checkin.last) || '', streak: (x.checkin && x.checkin.streak) || 0 } })) });
      }
      if (p === '/api/admin/users' && method === 'POST') {
        const b = await readBody(req);
        if (!b.username || !b.password) return sendJSON(res, 400, { error: '用户名和密码必填' });
        if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/.test(String(b.username).trim())) return sendJSON(res, 400, { error: '用户名需 2-20 位（中文/字母/数字/下划线）' });
        if (String(b.password).length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
        if (users.find(x => x.username === b.username)) return sendJSON(res, 400, { error: '用户名已存在' });
        const role = b.role === 'admin' ? 'admin' : 'user';
        users.push({ id: uid(), username: b.username, passwordHash: hashPw(b.password), role, createdAt: Date.now() });
        saveUsers();
        /* v46：后台添加的普通用户同样套用「新用户默认访问权限」模板（之前不走模板 → 缺省全允许，权限过高） */
        let applied = false;
        if (role === 'user' && VIEW_KEYS.some(k => ((config.reg || {}).defaultPerm || {})[k] !== undefined)) {
          (config.viewPerm.users || (config.viewPerm.users = {}))[b.username] = regPermRow();
          saveConfig();
          applied = true;
          log('info', 'admin', '后台添加用户 ' + b.username + ' 按注册模板授权，IPTV=' + config.viewPerm.users[b.username].iptv);
        }
        return sendJSON(res, 200, { ok: true, permApplied: applied });
      }
      /* v46：把当前「新用户默认访问权限」模板一键应用到全部现有普通用户（管理员不动） */
      if (p === '/api/admin/reg-apply' && method === 'POST') {
        const row = regPermRow();
        const m = (config.viewPerm.users || (config.viewPerm.users = {}));
        let n = 0;
        users.forEach(u => {
          if (u.role !== 'admin') { m[u.username] = Object.assign({}, row); n++; }
        });
        saveConfig();
        log('info', 'admin', '注册模板已应用到 ' + n + ' 个普通用户');
        return sendJSON(res, 200, { ok: true, applied: n, perm: row });
      }
      if (p === '/api/admin/users/role' && method === 'POST') {
        const b = await readBody(req);
        const t = getUser(b.id);
        if (!t) return sendJSON(res, 404, { error: '用户不存在' });
        if (t.username === 'admin') return sendJSON(res, 400, { error: '内置管理员不可修改' });
        t.role = b.role === 'admin' ? 'admin' : 'user';
        saveUsers();
        return sendJSON(res, 200, { ok: true });
      }
      if (p === '/api/admin/users/password' && method === 'POST') {
        const b = await readBody(req);
        if (!b.id || !b.newPassword || String(b.newPassword).length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
        const t = getUser(b.id);
        if (!t) return sendJSON(res, 404, { error: '用户不存在' });
        t.passwordHash = hashPw(b.newPassword);
        saveUsers();
        return sendJSON(res, 200, { ok: true });
      }
      /* 会员：设置等级与时长（level=0 取消会员；days>0 在现有到期时间上叠加，days=0 表示永久） */
      if (p === '/api/admin/users/vip' && method === 'POST') {
        const b = await readBody(req);
        const t = getUser(b.id);
        if (!t) return sendJSON(res, 404, { error: '用户不存在' });
        const levels = (config.vip || {}).levels || [];
        const lv = Number(b.level) || 0;
        if (!levels.some(x => Number(x.level) === lv)) return sendJSON(res, 400, { error: '会员等级不存在' });
        const days = Number(b.days) || 0;
        if (lv === 0) t.vip = { level: 0, expire: 0 };
        else {
          const base = Math.max(Date.now(), (t.vip && Number(t.vip.expire)) || 0);
          t.vip = { level: lv, expire: days > 0 ? base + days * 86400000 : 0 };
        }
        saveUsers();
        log('info', 'admin', '设置会员: ' + t.username + ' -> Lv' + lv + (days > 0 ? ' +' + days + '天' : (lv ? ' 永久' : '')));
        return sendJSON(res, 200, { ok: true, vip: vipInfo(t) });
      }
      /* 积分：后台手动调整（delta 正加负减） */
      if (p === '/api/admin/users/points' && method === 'POST') {
        const b = await readBody(req);
        const t = getUser(b.id);
        if (!t) return sendJSON(res, 404, { error: '用户不存在' });
        const delta = Number(b.delta) || 0;
        t.points = Math.max(0, (t.points || 0) + delta);
        saveUsers();
        log('info', 'admin', '调整积分: ' + t.username + ' ' + (delta >= 0 ? '+' : '') + delta + ' -> ' + t.points);
        return sendJSON(res, 200, { ok: true, points: t.points });
      }
      /* ---------- 广告联盟配置 ---------- */
      if (p === '/api/admin/ads' && method === 'GET') return sendJSON(res, 200, { ads: config.ads || {} });
      if (p === '/api/admin/ads' && method === 'POST') {
        const b = await readBody(req);
        const a = b.ads || {};
        const items = (Array.isArray(a.items) ? a.items : []).map(x => ({
          id: String(x.id || uid()).slice(0, 40),
          title: String(x.title || '').slice(0, 60),
          img: String(x.img || '').slice(0, 500),
          link: String(x.link || '').slice(0, 500),
          slots: (Array.isArray(x.slots) ? x.slots : []).filter(s => s === 'sidebar' || s === 'pause'),
          weight: Math.max(1, Math.min(99, Number(x.weight) || 1)),
          enabled: x.enabled !== false
        })).filter(x => x.img && x.slots.length).slice(0, 60);
        config.ads = {
          enabled: !!a.enabled,
          network: a.network === 'code' ? 'code' : 'custom',
          items,
          code: { sidebar: String((a.code || {}).sidebar || '').slice(0, 20000), pause: String((a.code || {}).pause || '').slice(0, 20000) },
          pause: { enabled: !!(a.pause || {}).enabled, delay: Math.max(0, Math.min(10000, Number((a.pause || {}).delay) || 0)), closeable: (a.pause || {}).closeable !== false, autoClose: Math.max(0, Math.min(600, Number((a.pause || {}).autoClose) || 0)) },
          sidebar: { enabled: !!(a.sidebar || {}).enabled, position: ['belowDetail', 'belowPoster', 'aboveHistory', 'topOfSide'].indexOf((a.sidebar || {}).position) >= 0 ? (a.sidebar || {}).position : 'belowDetail', width: String((a.sidebar || {}).width || '100%').slice(0, 20), height: String((a.sidebar || {}).height || 'auto').slice(0, 20), max: Math.max(1, Math.min(6, Number((a.sidebar || {}).max) || 2)) }
        };
        saveConfig();
        return sendJSON(res, 200, { ok: true, ads: config.ads });
      }
      /* ---------- 积分配置 ---------- */
      if (p === '/api/admin/points' && method === 'GET') return sendJSON(res, 200, { points: config.points || {} });
      if (p === '/api/admin/points' && method === 'POST') {
        const b = await readBody(req);
        const q = b.points || {};
        const num = (v, d, lo, hi) => { const n = Number(v); return isNaN(n) ? d : Math.max(lo, Math.min(hi, n)); };
        const vm = {}; const vsrc = q.vipMul || {};
        for (const k in vsrc) vm[String(k).slice(0, 4)] = num(vsrc[k], 1, 0, 100);
        config.points = {
          enabled: q.enabled !== false,
          checkin: { base: num(q.checkin && q.checkin.base, 10, 0, 100000), streakBonus: num(q.checkin && q.checkin.streakBonus, 5, 0, 100000), streakMax: num(q.checkin && q.checkin.streakMax, 7, 0, 365) },
          invite: { perInvite: num(q.invite && q.invite.perInvite, 50, 0, 100000), dailyCap: num(q.invite && q.invite.dailyCap, 200, 0, 100000), requireRegister: !!(q.invite && q.invite.requireRegister) },
          watch: { pointsPerMin: num(q.watch && q.watch.pointsPerMin, 1, 0, 100000), dailyCapMin: num(q.watch && q.watch.dailyCapMin, 120, 0, 1440) },
          vipMul: vm
        };
        saveConfig();
        return sendJSON(res, 200, { ok: true, points: config.points });
      }
      /* ---------- 会员等级配置 ---------- */
      if (p === '/api/admin/vip' && method === 'GET') return sendJSON(res, 200, { vip: config.vip || {} });      if (p === '/api/admin/vip' && method === 'POST') {
        const b = await readBody(req);
        const v = b.vip || {};
        const levels = (Array.isArray(v.levels) ? v.levels : []).map(x => {
          const perm = {};
          const psrc = (x.perm && typeof x.perm === 'object' && !Array.isArray(x.perm)) ? x.perm : {};
          VIEW_KEYS.forEach(k => { if (psrc[k] === true) perm[k] = true; });   /* 只存勾选的键，未勾=按用户单独设置 */
          /* v1.5.27d：会员等级「使用 / 停用」都要落库 —— 上一版只留 true、把 false 丢掉，
             正是「勾了停用、保存后前台还显示」的直接原因。没配置的站不写键 = 兼容旧行为。
             v1.5.28：cat: 采集站栏目目录权限同套三态；col: 旧首页栏目权限已删除。 */
          for (const sk in psrc) {
            if (!/^station:/.test(sk) && !/^cat:/.test(sk)) continue;
            /* v1.5.28：同 /api/admin/config，cat: 键最长 61，放宽到 96 免得被截断 */
            const k = String(sk).slice(0, 96);
            if (psrc[sk] === true) perm[k] = true;
            else if (psrc[sk] === false) perm[k] = false;
          }
          return {
            level: Math.max(0, Math.min(9, Number(x.level) || 0)),
            name: String(x.name || '').slice(0, 20) || ('Lv' + (Number(x.level) || 0)),
            noAds: !!x.noAds,
            pointMul: Math.max(0, Math.min(100, Number(x.pointMul) || 1)),
            iptv: !!x.iptv,
            points: Math.max(0, Math.min(99999999, Number(x.points) || 0)),
            perm
          };
        }).slice(0, 10);
        if (!levels.some(x => x.level === 0)) levels.unshift({ level: 0, name: '普通用户', noAds: false, pointMul: 1 });
        config.vip = { enabled: v.enabled !== false, levels };
        bumpConfigRev();     /* v1.5.27d：等级权限变了 → 版本号 + 清聚合搜索缓存，前台立刻感知 */
        saveConfig();
        return sendJSON(res, 200, { ok: true, vip: config.vip });
      }
      /* ---------- 积分兑换项配置 ---------- */
      if (p === '/api/admin/redeem' && method === 'GET') return sendJSON(res, 200, { redeem: config.redeem || { enabled: true, items: [] } });
      if (p === '/api/admin/redeem' && method === 'POST') {
        const b = await readBody(req);
        const r = b.redeem || {};
        const items = (Array.isArray(r.items) ? r.items : []).map(x => ({
          id: String(x.id || uid()).slice(0, 40),
          title: String(x.title || '').slice(0, 40),
          desc: String(x.desc || '').slice(0, 120),
          kind: x.kind === 'perm' ? 'perm' : 'vip',
          level: Math.max(0, Math.min(9, Number(x.level) || 0)),
          permKey: String(x.permKey || '').slice(0, 20),
          days: Math.max(0, Math.min(3650, Number(x.days) || 0)),
          cost: Math.max(0, Math.min(9999999, Number(x.cost) || 0)),
          stock: x.stock === undefined ? -1 : Math.max(-1, Math.min(999999, Number(x.stock) || 0)),
          enabled: x.enabled !== false
        })).filter(x => x.title && (x.kind === 'vip' || VIEW_KEYS.indexOf(x.permKey) >= 0)).slice(0, 60);
        config.redeem = { enabled: r.enabled !== false, items };
        saveConfig();
        return sendJSON(res, 200, { ok: true, redeem: config.redeem });
      }
      if (p.startsWith('/api/admin/users/') && method === 'DELETE') {
        const id = p.split('/').pop();
        const t = getUser(id);
        if (!t) return sendJSON(res, 404, { error: '用户不存在' });
        if (t.role === 'admin') return sendJSON(res, 400, { error: '管理员账号不可删除' });
        const admins = users.filter(x => x.role === 'admin');
        if (admins.length <= 1 && t.role !== 'admin') { /* 删除普通用户不影响 */ }
        users = users.filter(x => x.id !== id);
        saveUsers();
        /* v46：同步清理该用户的权限残留（栏目权限/分组权限），不再越积越多 */
        let touched = false;
        if (config.viewPerm && config.viewPerm.users && config.viewPerm.users[t.username]) { delete config.viewPerm.users[t.username]; touched = true; }
        const gp = (config.iptv || {}).groupPerm;
        if (gp && gp.users && gp.users[t.username]) { delete gp.users[t.username]; touched = true; }
        if (touched) saveConfig();
        return sendJSON(res, 200, { ok: true });
      }
      /* 解析地址 (官方解析) */
      if (p === '/api/admin/parse' && method === 'GET') {
        return sendJSON(res, 200, { list: config.parseList || [] });
      }
      if (p === '/api/admin/parse' && method === 'POST') {
        const b = await readBody(req);
        if (!b.name || !b.url) return sendJSON(res, 400, { error: '名称和地址必填' });
        config.parseList = config.parseList || [];
        config.parseList.push({ id: uid(), name: b.name, url: b.url });
        saveConfig();
        return sendJSON(res, 200, { ok: true, list: config.parseList });
      }
      /* v1.5.27c：解析地址排序 —— 首条是官源播放的默认线路，顺序也决定自动换线优先级 */
      if (p === '/api/admin/parse/reorder' && method === 'POST') {
        const b = await readBody(req);
        const id = String((b && b.id) || '');
        const dir = Number((b && b.dir) || 0) < 0 ? -1 : 1;
        const arr = config.parseList = config.parseList || [];
        const i = arr.findIndex(x => String(x.id) === id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return sendJSON(res, 400, { error: '已到边界' });
        const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        saveConfig();
        return sendJSON(res, 200, { ok: true, list: arr });
      }
      if (p.startsWith('/api/admin/parse/') && method === 'DELETE') {
        const id = p.split('/').pop();
        config.parseList = (config.parseList || []).filter(x => x.id !== id);
        saveConfig();
        return sendJSON(res, 200, { ok: true });
      }
      /* 系统日志 */
      if (p === '/api/admin/logs' && method === 'GET') {
        const level = u.searchParams.get('level') || '';
        const q = (u.searchParams.get('q') || '').toLowerCase();
        const limit = parseInt(u.searchParams.get('limit') || '400', 10) || 400;
        let list = LOGS.slice().reverse();
        if (level && level !== 'all') list = list.filter(e => e.l === level);
        if (q) list = list.filter(e => ((e.m || '') + ' ' + (e.g || '') + ' ' + (e.x || '')).toLowerCase().includes(q));
        return sendJSON(res, 200, { list: list.slice(0, limit), total: LOGS.length });
      }
      if (p === '/api/admin/logs' && method === 'DELETE') {
        LOGS = [];
        try { fs.writeFileSync(path.join(DATA_DIR, 'logs.json'), '[]'); } catch (e) {}
        log('info', 'sys', '日志已清空');
        return sendJSON(res, 200, { ok: true });
      }
      /* 播放速度巡查：实测「上游清单/直链出网耗时 / 我方过滤处理耗时 / 切片直连耗时」，对比我方链路与上游直连差异 */
      if (p === '/api/admin/speedtest' && method === 'GET') {
        const url = u.searchParams.get('url') || '';
        const token = u.searchParams.get('token') || '';
        if (!url) return sendJSON(res, 400, { error: 'missing url' });
        const isM3u8 = /\.m3u8(\?|$)/i.test(url) || url.indexOf('/hls') >= 0;
        try {
          if (!isM3u8) {
            const t0h = Date.now();
            const upHeadMs = await (async () => {
              const ac = new AbortController(); const tt = setTimeout(() => { try { ac.abort(); } catch (e) {} }, 12000);
              try { const r = await fetch(url, { method: 'GET', signal: ac.signal, headers: { 'Range': 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0' } }); await r.arrayBuffer(); return Date.now() - t0h; }
              finally { clearTimeout(tt); }
            })();
            return sendJSON(res, 200, { isM3u8: false, upHeadMs, filterMs: 0, blocked: 0, segMs: upHeadMs, note: '直链视频(mp4等)：我方与上游路径完全一致，均直连源站，无清单过滤' });
          }
          const t0 = Date.now();
          const raw = await fetchText(url, 15000);
          const upMasterMs = Date.now() - t0;
          const isMaster = /#EXT-X-STREAM-INF/i.test(raw);
          let variantMs = 0, variantUrl = '';
          if (isMaster) {
            const lines = raw.split('\n').map(l => l.replace(/\r$/, ''));
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].trim().startsWith('#EXT-X-STREAM-INF')) {
                let u2 = ''; for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim().startsWith('#')) { u2 = lines[j].trim(); break; } }
                if (u2) { variantUrl = absUrl(u2, url); break; }
              }
            }
            if (variantUrl) { const tv = Date.now(); const vraw = await fetchText(variantUrl, 15000); variantMs = Date.now() - tv; }
          }
          const src = variantUrl ? await fetchText(variantUrl, 15000) : raw;
          const segs = parseSegs(src.split('\n').map(l => l.replace(/\r$/, '')), variantUrl || url).slice(0, 3);
          let segMs = 0, sampleSeg = '';
          if (segs[0]) {
            const t0s = Date.now();
            try { const ac = new AbortController(); const tt = setTimeout(() => { try { ac.abort(); } catch (e) {} }, 12000); const r = await fetch(segs[0].url, { signal: ac.signal, headers: { 'Range': 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0' } }); await r.arrayBuffer(); clearTimeout(tt); segMs = Date.now() - t0s; sampleSeg = segs[0].url.slice(0, 70); }
            catch (e) { segMs = -1; }
          }
          const tf = Date.now();
          const filtered = config.adFilter.enabled ? await filterPlaylist(raw, url, config.adFilter, token) : { blocked: 0 };
          const filterMs = Date.now() - tf;
          return sendJSON(res, 200, {
            isM3u8: true, upMasterMs, isMaster, variantMs, segMs, filterMs,
            blocked: filtered.blocked, sampleSeg,
            note: '切片由浏览器直连上游（两路径一致）；我方仅在服务端过滤清单一次并缓存30s，去广告可避免解码器重置造成的卡顿/无声'
          });
        } catch (e) { return sendJSON(res, 200, { error: String(e.message || e) }); }
      }
      /* ---------- v60：上游接入（API 地址 / 密钥 / Cookie / 镜像） ---------- */
      if (p === '/api/admin/upstream' && method === 'GET') {
        const c = upCfg();
        return sendJSON(res, 200, {
          base: c.base || '', key: c.key || '', cookie: c.cookie || '',
          mirrors: Array.isArray(c.mirrors) ? c.mirrors : []
        });
      }
      if (p === '/api/admin/upstream' && method === 'POST') {
        const b = await readBody(req);
        const cur = upCfg();
        const nb = String((b && b.base != null) ? b.base : (cur.base || '')).trim().replace(/\/+$/, '');
        if (!nb) return sendJSON(res, 400, { error: '上游 API 地址不能为空' });
        if (!/^https?:\/\//i.test(nb)) return sendJSON(res, 400, { error: '上游 API 地址需以 http:// 或 https:// 开头' });
        const mirrors = ((b && Array.isArray(b.mirrors)) ? b.mirrors : (cur.mirrors || []))
          .map(x => String(x || '').trim().replace(/\/+$/, '')).filter(x => /^https?:\/\//i.test(x)).slice(0, 10);
        config.upstream = Object.assign({}, config.upstream || {}, {
          base: nb,
          key: String((b && b.key != null) ? b.key : (cur.key || '')).trim(),
          cookie: String((b && b.cookie != null) ? b.cookie : (cur.cookie || '')).trim(),
          mirrors
        });
        /* 换地址/密钥后必须清缓存，否则新上游还在吃旧上游的缓存数据（表现为"改了没反应"） */
        upCache.clear();
        UP_FAILS.clear();
        saveConfig();
        log('warn', 'sys', '上游接入已更新: ' + nb + (mirrors.length ? ('（镜像 ' + mirrors.length + ' 个）') : '') + '，缓存已清空');
        return sendJSON(res, 200, { ok: true, base: nb, mirrors });
      }
      /* 连通自检：支持传入待验证的地址/密钥先测后存 */
      if (p === '/api/admin/upstream/test' && method === 'POST') {
        const b = await readBody(req) || {};
        const cur = upCfg();
        const cfg = {
          base: String((b && b.base != null) ? b.base : (cur.base || '')).trim().replace(/\/+$/, ''),
          key: String((b && b.key != null) ? b.key : (cur.key || '')).trim(),
          cookie: String((b && b.cookie != null) ? b.cookie : (cur.cookie || '')).trim(),
          mirrors: (b && Array.isArray(b.mirrors)) ? b.mirrors : (cur.mirrors || [])
        };
        if (!cfg.base) return sendJSON(res, 400, { error: '请先填写上游 API 地址' });
        if (!/^https?:\/\//i.test(cfg.base)) return sendJSON(res, 400, { error: '上游 API 地址需以 http:// 或 https:// 开头' });
        const rs = await probeUpstream(cfg);
        const good = rs.find(x => x.ok);
        log(good ? 'info' : 'warn', 'sys', '上游连通自检：' + cfg.base + ' → ' + (good ? ('连通 ' + good.ms + 'ms') : ((rs[0] && rs[0].msg) || '不可达')));
        return sendJSON(res, 200, {
          ok: !!good, results: rs,
          base: good ? good.base : '', ms: good ? good.ms : 0,
          secs: good ? good.secs : 0, cards: good ? good.cards : 0,
          error: good ? '' : ((rs[0] && rs[0].msg) || '全部候选不可达')
        });
      }
      /* 上游官方线路（解析地址）：查看 + 从上游同步 */
      if (p === '/api/admin/up-lines' && method === 'GET') {
        return sendJSON(res, 200, {
          list: config.upstreamLines || [],
          blocked: config.blockedLines || [],
          collect: config.upstreamCollectLines || [],
          colBlocked: config.colBlockedLines || []
        });
      }
      /* v1.5.27c：解析地址页「上游解析线路」列表排序 —— 按索引交换相邻项并持久化 */
      if (p === '/api/admin/up-lines/reorder' && method === 'POST') {
        const b = await readBody(req);
        const i = Number(b && b.index);
        const dir = Number((b && b.dir) || 0) < 0 ? -1 : 1;
        const arr = config.upstreamLines = config.upstreamLines || [];
        const j = i + dir;
        if (!Number.isInteger(i) || j < 0 || i < 0 || i >= arr.length || j >= arr.length) return sendJSON(res, 400, { error: '已到边界' });
        const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        saveConfig();
        return sendJSON(res, 200, { ok: true, list: arr });
      }
      /* v60：删除上游采集档线路（同时记进 colBlockedLines，同步上游时不再拉回来） */
      if (p === '/api/admin/up-lines/collect/delete' && method === 'POST') {
        const b = await readBody(req);
        const lb = String((b && b.label) || '').trim();
        if (!lb) return sendJSON(res, 400, { error: '缺少线路名' });
        const before = (config.upstreamCollectLines || []).length;
        config.upstreamCollectLines = (config.upstreamCollectLines || []).filter(x => String(x.label || '') !== lb);
        setColBlocked(lb, true);
        saveConfig();
        log('info', 'sys', '已删除上游采集线路: ' + lb + '（' + before + ' → ' + config.upstreamCollectLines.length + '）');
        return sendJSON(res, 200, { ok: true, deleted: lb, left: config.upstreamCollectLines.length, colBlocked: config.colBlockedLines });
      }
      /* v60：恢复已删除的上游采集档线路（让它下次同步时能再回来） */
      if (p === '/api/admin/up-lines/collect/restore' && method === 'POST') {
        const b = await readBody(req);
        const lb = String((b && b.label) || '').trim();
        if (lb === '__all__') {
          const n = (config.colBlockedLines || []).length;
          config.colBlockedLines = []; saveConfig();
          log('info', 'sys', '已恢复全部被删除的上游采集线路（' + n + ' 条，下次同步后重新出现）');
          return sendJSON(res, 200, { ok: true, colBlocked: [] });
        }
        if (!lb) return sendJSON(res, 400, { error: '缺少线路名' });
        setColBlocked(lb, false);
        saveConfig();
        log('info', 'sys', '已恢复上游采集线路: ' + lb + '（下次同步后重新出现）');
        return sendJSON(res, 200, { ok: true, colBlocked: config.colBlockedLines });
      }
      if (p === '/api/admin/up-lines/block' && method === 'POST') {
        const b = await readBody(req);
        const lb = String((b && b.label) || '').trim();
        if (!lb) return sendJSON(res, 400, { error: '缺少线路名' });
        config.blockedLines = config.blockedLines || [];
        if (config.blockedLines.indexOf(lb) < 0) config.blockedLines.push(lb);
        saveConfig();
        log('warn', 'sys', '已拉黑播放线路: ' + lb);
        return sendJSON(res, 200, { ok: true, blocked: config.blockedLines });
      }
      if (p === '/api/admin/up-lines/update' && method === 'POST') {
        const b = await readBody(req);
        const lb = String((b && b.label) || '').trim();
        const nl = String((b && b.newLabel) || '').trim();
        const nu = String((b && b.newUrl) || '').trim();
        if (!lb) return sendJSON(res, 400, { error: '缺少线路名' });
        const arr = config.upstreamLines || [];
        const it = arr.find(x => String(x.label || '') === lb);
        if (!it) return sendJSON(res, 404, { error: '线路不存在: ' + lb });
        if (nl && nl !== lb) {
          it.label = nl;
          /* 改名后同步拉黑名单，避免按旧名拉黑的条目失配 */
          config.blockedLines = (config.blockedLines || []).map(x => x === lb ? nl : x);
        }
        if (nu) it.url = nu;
        saveConfig();
        log('info', 'sys', '已修改播放线路: ' + lb + ' → ' + it.label + (nu ? '（地址已更新）' : ''));
        return sendJSON(res, 200, { ok: true, line: it });
      }
      if (p === '/api/admin/up-lines/unblock' && method === 'POST') {
        const b = await readBody(req);
        const lb = String((b && b.label) || '').trim();
        config.blockedLines = (config.blockedLines || []).filter(x => x !== lb);
        saveConfig();
        log('info', 'sys', '已恢复播放线路: ' + lb);
        return sendJSON(res, 200, { ok: true, blocked: config.blockedLines });
      }
      if (p === '/api/admin/parse/sync-upstream' && method === 'POST') {
        /* v34：逻辑抽到 syncUpstreamLines()，与定时自动同步共用 */
        return sendJSON(res, 200, await syncUpstreamLines());
      }
      /* v34：上游线路自动同步（ticket 被上游轮换时自动更新并保存） */
      if (p === '/api/admin/up-autosync' && method === 'GET') {
        const st = upAutoSyncState();
        return sendJSON(res, 200, { enabled: !!st.enabled, intervalMin: st.intervalMin, lastRun: st.lastRun || 0, lastOk: st.lastOk, lastMsg: st.lastMsg || '' });
      }
      if (p === '/api/admin/up-autosync' && method === 'POST') {
        const b = await readBody(req);
        const st = upAutoSyncState();
        if (b && b.enabled != null) st.enabled = !!b.enabled;
        if (b && b.intervalMin != null) { const n = parseInt(b.intervalMin, 10); if (n >= 5) st.intervalMin = n; }
        saveConfig();
        log('info', 'sys', '上游线路自动同步已' + (st.enabled ? '开启（每 ' + st.intervalMin + ' 分钟检查）' : '关闭'));
        let run = null;
        if (st.enabled && b && b.runNow) run = await upAutoSyncTick('手动');
        return sendJSON(res, 200, { ok: true, state: st, run });
      }

      /* ========== v1.5.41：Emby / Jellyfin 媒体库客户端后台接口 ========== */
      if (p === '/api/admin/emby' && method === 'GET') {
        const e = config.emby || {};
        return sendJSON(res, 200, {
          enabled: !!e.enabled, url: e.url || 'http://192.168.2.225:8096',
          name: e.name || 'Emby 媒体库', hasKey: !!(e.apiKey && e.apiKey.length),
          libraries: Array.isArray(e.libraries) ? e.libraries : []
        });
      }
      if (p === '/api/admin/emby' && method === 'POST') {
        const b = await readBody(req);
        const e = config.emby = config.emby || {};
        if (b.enabled !== undefined) e.enabled = !!b.enabled;
        if (b.url !== undefined) e.url = String(b.url || '').trim().replace(/\/+$/, '') || 'http://192.168.2.225:8096';
        if (b.name !== undefined) e.name = String(b.name || '').trim().slice(0, 40) || 'Emby 媒体库';
        /* apiKey 为空时保留原值，避免保存时把已存的 Key 清空 */
        if (b.apiKey !== undefined && String(b.apiKey).trim().length) e.apiKey = String(b.apiKey).trim();
        try { homeInvalidate(); catPageClearAll(); } catch (e2) {}
        saveConfig();
        log('info', 'sys', 'Emby 媒体库已保存：' + (e.enabled ? '启用 ' + e.name + ' / ' + e.url : '已关闭'));
        return sendJSON(res, 200, { ok: true, emby: { enabled: !!e.enabled, url: e.url, name: e.name, hasKey: !!e.apiKey } });
      }
      if (p === '/api/admin/emby/test' && method === 'POST') {
        const b = await readBody(req);
        const url = String((b && b.url) || (config.emby && config.emby.url) || '').trim().replace(/\/+$/, '');
        const apiKey = String((b && b.apiKey) || (config.emby && config.emby.apiKey) || '').trim();
        const out = { ok: false, url, reachable: false, authed: false, serverName: '', version: '', totalItems: 0, error: '' };
        if (!/^https?:\/\//i.test(url)) { out.error = 'Emby 地址需以 http:// 或 https:// 开头'; return sendJSON(res, 200, out); }
        try {
          const c1 = new AbortController(); const t1 = setTimeout(() => c1.abort(), 9000);
          const r = await fetch(localFetchUrl(url + '/System/Info/Public'), { signal: c1.signal, headers: { 'User-Agent': 'AIStream/1.5.42' } });
          clearTimeout(t1);
          if (!r.ok) { out.error = 'Emby 返回 ' + r.status; return sendJSON(res, 200, out); }
          const pub = await r.json();
          out.reachable = true; out.serverName = pub.ServerName || ''; out.version = pub.Version || '';
          if (!apiKey) { out.error = 'Emby 可达，但未填 API Key（无法拉取媒体库）'; return sendJSON(res, 200, out); }
          const c2 = new AbortController(); const t2 = setTimeout(() => c2.abort(), 9000);
          const r2 = await fetch(localFetchUrl(url + '/Items?IncludeItemTypes=Movie,Series&Recursive=true&Limit=1&Fields=Name'), {
            signal: c2.signal, headers: { 'Accept': 'application/json', 'X-Emby-Token': apiKey, 'User-Agent': 'AIStream/1.5.42' }
          });
          clearTimeout(t2);
          if (r2.status === 401) { out.error = 'API Key 无效或无权限（Emby 返回 401）'; return sendJSON(res, 200, out); }
          if (!r2.ok) { out.error = 'Emby Items 返回 ' + r2.status; return sendJSON(res, 200, out); }
          const j = await r2.json();
          out.authed = true; out.totalItems = j.TotalRecordCount || 0; out.ok = true;
        } catch (e3) { out.error = String(e3 && e3.message || e3).slice(0, 160); }
        return sendJSON(res, 200, out);
      }
      /* 采集地址 */
      if (p === '/api/admin/collect' && method === 'GET') {
        return sendJSON(res, 200, { list: config.collectList || [] });
      }
      if (p === '/api/admin/collect' && method === 'POST') {
        const b = await readBody(req);
        if (!b.name || !b.api) return sendJSON(res, 400, { error: '名称和API地址必填' });
        const na = normalizeCollectApi(b.api);
        if (na.error) return sendJSON(res, 400, { error: na.error });
        config.collectList = config.collectList || [];
        const nsC = { id: uid(), name: String(b.name).trim().slice(0, 40), api: na.api };
        config.collectList.push(nsC);
        autoColAppend(nsC, false);
        saveConfig();
        autoFetchCats(nsC);        /* v1.5.27c：加站即自动拉取该站的栏目分类 */
        return sendJSON(res, 200, { ok: true, list: config.collectList, api: na.api, fixed: na.fixed });
      }
      /* v1.5.27c：采集站排序 —— 影响后台列表、搜索/换源优先级与首页自动补栏目的顺序 */
      if (p === '/api/admin/collect/reorder' && method === 'POST') {
        const b = await readBody(req);
        const id = String((b && b.id) || '');
        const dir = Number((b && b.dir) || 0) < 0 ? -1 : 1;
        const arr = config.collectList = config.collectList || [];
        const i = arr.findIndex(x => String(x.id) === id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return sendJSON(res, 400, { error: '已到边界' });
        const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        reorderHomeCollectCols(arr);
        AGG_CACHE.clear();
        catPageClearAll();      /* v1.5.27d：站点顺序变了，分类页缓存一并失效 */
        homeInvalidate();
        saveConfig();
        return sendJSON(res, 200, { ok: true, list: arr });
      }
      /* v1.5.27c：栏目分类缓存 —— 后台查看 / 手动强制刷新（不传 id 刷全部） */
      if (p === '/api/admin/collect/cats' && method === 'GET') {
        const out = {};
        (config.collectList || []).forEach(s => {
          const h = catsCached(s.id);
          out[s.id] = { name: s.name, cats: (h && h.cats) || [], t: (h && h.t) || 0 };
        });
        return sendJSON(res, 200, { cats: out });
      }
      if (p === '/api/admin/collect/cats/refresh' && method === 'POST') {
        const b = await readBody(req);
        const id = String((b && b.id) || '');
        const list = (config.collectList || []).filter(s => !id || String(s.id) === id);
        const out = {};
        await Promise.all(list.map(async s => { out[s.id] = await refreshStationCats(s, true); }));
        catPageClearAll();      /* v1.5.27d：分类重新探测后，旧页缓存必须全清，否则还显示被剔除的空分类内容 */
        homeInvalidate();
        return sendJSON(res, 200, { ok: true, cats: out });
      }
      if (p === '/api/admin/collect/update' && method === 'POST') {
        const b = await readBody(req);
        const cid = String((b && b.id) || '');
        const it = (config.collectList || []).find(x => x.id === cid);
        if (!it) return sendJSON(res, 404, { error: '采集站不存在' });
        if (b.name && String(b.name).trim()) it.name = String(b.name).trim().slice(0, 40);
        if (b.api && String(b.api).trim()) {
          const na = normalizeCollectApi(b.api);
          if (na.error) return sendJSON(res, 400, { error: na.error });
          it.api = na.api;
        }
        saveConfig();
        log('info', 'sys', '已修改采集站: ' + it.name + ' ← ' + it.api);
        return sendJSON(res, 200, { ok: true, api: it.api });
      }
      if (p.startsWith('/api/admin/collect/') && method === 'DELETE') {
        const id = p.split('/').pop();
        config.collectList = (config.collectList || []).filter(x => x.id !== id);
        autoColRemove(id);
        saveConfig();
        /* 若首页源指向它则复位 */
        if (config.home.source === id) config.home.source = 'tmdb';
        saveConfig();
        return sendJSON(res, 200, { ok: true });
      }
      /* 测试采集站连通性 */
      if (p === '/api/admin/collect/test' && method === 'POST') {
        const b = await readBody(req);
        const _ap = String((b && b.api) || '').trim();
        /* v73：先规范化，用户填域名根也能测出真实结果，而不是打到一个不存在的路径上说不通 */
        const _na = normalizeCollectApi(_ap);
        if (_na.error) return sendJSON(res, 200, { ok: false, error: _na.error });
        const _use = _na.api;
        try {
          const j = await collectRaw({ api: _use }, 'pg=1');
          const got = !!(j && j.list && j.list.length);
          return sendJSON(res, 200, {
            ok: got, api: _use, fixed: !!_na.fixed, total: j && j.total,
            error: got ? null : '地址可访问但没有返回影片列表（可能不是苹果CMS 采集接口，确认形如 https://域名/api.php/provide/vod）'
          });
        } catch (e) { return sendJSON(res, 200, { ok: false, api: _use, error: String(e.message || e) }); }
      }
      /* v1.5.23：官方视频接口（与采集站同套苹果CMS 采集通道，仅 id 用 of_ 前缀区分，来源标记 official=true） */
      if (p === '/api/admin/official' && method === 'GET') {
        return sendJSON(res, 200, { list: config.officialList || [] });
      }
      if (p === '/api/admin/official' && method === 'POST') {
        const b = await readBody(req);
        if (!b.name || !b.api) return sendJSON(res, 400, { error: '名称和API地址必填' });
        const na = normalizeCollectApi(b.api);
        if (na.error) return sendJSON(res, 400, { error: na.error });
        config.officialList = config.officialList || [];
        const nsO = { id: 'of_' + uid(), name: String(b.name).trim().slice(0, 40), api: na.api };
        config.officialList.push(nsO);
        autoColAppend(nsO, true);
        saveConfig();
        return sendJSON(res, 200, { ok: true, list: config.officialList, api: na.api, fixed: na.fixed });
      }
      /* v1.5.23d：官源点播库（后台保存官源地址清单 + 前台「点播」入口开关） */
      if (p === '/api/admin/official-vod' && method === 'GET') {
        const ov = config.officialVod = config.officialVod || { enabled: false, list: [] };
        return sendJSON(res, 200, { enabled: !!ov.enabled, list: ov.list || [] });
      }
      if (p === '/api/admin/official-vod' && method === 'POST') {
        const b = await readBody(req);
        const ov = config.officialVod = config.officialVod || { enabled: false, list: [] };
        if (b.enabled !== undefined) ov.enabled = !!b.enabled;
        if (Array.isArray(b.list)) {
          const seen = new Set();
          ov.list = b.list.filter(x => x && /^https?:\/\//i.test(String(x.url || '')) && !seen.has(x.url) && seen.add(x.url)).slice(0, 200)
            .map(x => ({ id: x.id || ('ov_' + uid()), name: String(x.name || '').trim().slice(0, 60) || '官方点播', url: String(x.url).trim(), poster: String(x.poster || '').trim().slice(0, 500) }));
        }
        saveConfig();
        log('info', 'sys', '官源点播库已保存：' + (ov.list || []).length + ' 条 · 前台入口' + (ov.enabled ? '开' : '关'));
        return sendJSON(res, 200, { ok: true, enabled: ov.enabled, list: ov.list });
      }
      if (p === '/api/admin/official/update' && method === 'POST') {
        const b = await readBody(req);
        const cid = String((b && b.id) || '');
        const it = (config.officialList || []).find(x => x.id === cid);
        if (!it) return sendJSON(res, 404, { error: '官方接口不存在' });
        if (b.name && String(b.name).trim()) it.name = String(b.name).trim().slice(0, 40);
        if (b.api && String(b.api).trim()) {
          const na = normalizeCollectApi(b.api);
          if (na.error) return sendJSON(res, 400, { error: na.error });
          it.api = na.api;
        }
        saveConfig();
        log('info', 'sys', '已修改官方视频接口: ' + it.name + ' ← ' + it.api);
        return sendJSON(res, 200, { ok: true, api: it.api });
      }
      if (p.startsWith('/api/admin/official/') && method === 'DELETE') {
        const id = p.split('/').pop();
        config.officialList = (config.officialList || []).filter(x => x.id !== id);
        autoColRemove(id);
        saveConfig();
        if (config.home.source === id) config.home.source = 'tmdb';
        saveConfig();
        return sendJSON(res, 200, { ok: true });
      }
      /* 测试官方接口连通性 */
      if (p === '/api/admin/official/test' && method === 'POST') {
        const b = await readBody(req);
        const _ap = String((b && b.api) || '').trim();
        const _na = normalizeCollectApi(_ap);
        if (_na.error) return sendJSON(res, 200, { ok: false, error: _na.error });
        const _use = _na.api;
        try {
          const j = await collectRaw({ api: _use }, 'pg=1');
          const got = !!(j && j.list && j.list.length);
          return sendJSON(res, 200, {
            ok: got, api: _use, fixed: !!_na.fixed, total: j && j.total,
            error: got ? null : '地址可访问但没有返回影片列表（可能不是苹果CMS 采集接口，确认形如 https://域名/api.php/provide/vod）'
          });
        } catch (e) { return sendJSON(res, 200, { ok: false, api: _use, error: String(e.message || e) }); }
      }
      /* ---------- v60：自动获取上游采集地址（先拉上游采集档线路 → 展开候选 → 真实测通 → 自动保存） ----------
         实测结论（写在注释里备忘）：上游没有「采集站清单」接口（50 个候选端点全 404），
         上游给的采集档地址是「播放 CDN」，与苹果CMS 采集 API 是两套体系，166 个候选 0 命中。
         因此这里做的是「尽最大努力自动探测」，探测不到时如实上报原因，日常补站走批量导入。 */
      if (p === '/api/admin/collect/auto' && method === 'POST') {
        const b = await readBody(req) || {};
        const st = collectAutoState();
        if (b && b.setAuto) {
          st.enabled = !!b.enabled; saveConfig();
          log('info', 'sys', '采集站自动获取已' + (st.enabled ? '开启（每天一次）' : '关闭'));
          return sendJSON(res, 200, { ok: true, enabled: st.enabled });
        }
        if (collectAutoRunning) return sendJSON(res, 200, { error: '正在探测中，请稍候' });
        collectAutoRunning = true;
        try {
          let ups = (config.upstreamCollectLines || []).slice();
          if (!ups.length) {
            const s = await syncUpstreamLines();
            ups = (config.upstreamCollectLines || []).slice();
            if (!ups.length) {
              /* 区分两种空：自己全删了 vs 上游真没给 */
              const nb = (config.colBlockedLines || []).length;
              if (nb && !(s && s.error)) return sendJSON(res, 200, { error: '你已把 ' + nb + ' 条上游采集线路全部删除了，先到下面点「恢复全部」再来获取' });
              return sendJSON(res, 200, { error: '上游没有返回采集档线路' + (s && s.error ? '（' + s.error + '）' : '') + '，先到「解析地址」页点「重新获取并添加」' });
            }
          }
          /* 1) 展开候选地址 */
          const seen = {}, cands = [];
          for (const e of ups) {
            for (const api of collectCandidatesFromUrl(e.url || '')) {
              if (seen[api]) continue; seen[api] = 1;
              cands.push({ name: String(e.label || '').replace(/资源$/, '') || '未命名', api });
            }
          }
          const have = {};
          (config.collectList || []).forEach(c => { have[String(c.api || '').replace(/\/+$/, '').toLowerCase()] = 1; });
          const todo = cands.filter(c => !have[c.api.toLowerCase()]);
          const skipped = cands.filter(c => !todo.includes(c)).map(c => ({ name: c.name, api: c.api, why: '已存在，跳过' }));
          /* 2) 并发真实连通测试 */
          const rs = await probeMany(todo.map(c => c.api), 5000, 12);
          /* 3) 通过的自动保存（同一资源名只保留第一个通的） */
          const added = [], failed = skipped.slice(), byName = {};
          todo.forEach((c, i) => {
            const r = rs[i] || { ok: false, why: '未测试' };
            if (r && r.ok && !byName[c.name]) { byName[c.name] = 1; added.push({ name: c.name, api: c.api, total: r.total }); }
            else if (!(r && r.ok)) failed.push({ name: c.name, api: c.api, why: (r && r.why) || '不可达' });
          });
          if (added.length) {
            config.collectList = config.collectList || [];
            added.forEach(a => { const ns = { id: uid(), name: a.name, api: a.api }; config.collectList.push(ns); autoColAppend(ns, false); });
            saveConfig();
            log('info', 'sys', '自动获取采集地址：探测 ' + todo.length + ' 个候选，新增 ' + added.length + ' 个采集站');
          } else {
            log('warn', 'sys', '自动获取采集地址：探测 ' + todo.length + ' 个候选，无一通过（上游播放 CDN 上通常没有采集 API）');
          }
          st.lastRun = Date.now();
          st.lastMsg = added.length ? ('新增 ' + added.length + ' 个') : ('探测 ' + todo.length + ' 个，0 通过');
          saveConfig();
          return sendJSON(res, 200, {
            ok: true, tested: todo.length, added, failed, skipped,
            note: added.length ? '' : '（上游只提供播放地址，不提供采集站 API，自动反推命中率低）'
          });
        } catch (e) {
          return sendJSON(res, 200, { error: String(e.message || e) });
        } finally { collectAutoRunning = false; }
      }
      /* ---------- v60：批量导入采集地址（逐条真实测通后才保存） ---------- */
      if (p === '/api/admin/collect/import' && method === 'POST') {
        const b = await readBody(req) || {};
        const rawText = String(b.text || '').trim();
        let items = null;
        /* v1.5.51：粘贴的是 TVBox 配置源(JSON 文本或 .json 地址)时，自动抽取 MacCMS(type 0) 采集站 */
        if (rawText.startsWith('{') || rawText.startsWith('[') || /^https?:\/\/\S+$/i.test(rawText)) {
          try {
            const j = await fetchTvboxJson(rawText);
            if (j && (Array.isArray(j.sites) || (j.sites && typeof j.sites === 'object') || Array.isArray(j.urls) || j.spider)) {
              items = await tvboxCollectCandidates(j, 2);
              if (!items.length) {
                return sendJSON(res, 200, { ok: true, added: [], failed: [], skipped: [], note: '该 TVBox 配置源里没有可用的 MacCMS(type 0) 采集站（爬虫 jar / py 规则 / 网盘类源需要另外的解析引擎，暂不支持）' });
              }
            }
          } catch (e) { /* 不是合法 TVBox json → 回落行式解析 */ }
        }
        if (!items) {
          const lines = String(b.text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
          if (!lines.length) return sendJSON(res, 400, { error: '请粘贴至少一条采集地址，或 TVBox 配置源 JSON / 地址' });
          if (lines.length > 200) return sendJSON(res, 400, { error: '一次最多导入 200 条' });
          items = lines.map(l => {
            const i = l.indexOf('|');
            if (i > 0) return { name: l.slice(0, i).trim() || '未命名', api: l.slice(i + 1).trim() };
            let api = l, host = '';
            try { host = new URL(l).hostname; } catch (e) {}
            return { name: host || '未命名', api };
          });
        }
        const bad = [], good = [];
        items.forEach(it => {
          /* v73：批量导入同样先规范化，域名根自动补全、视频直链直接剔除 */
          const na = normalizeCollectApi(it.api);
          if (na.error) { bad.push(Object.assign({}, it, { why: na.error })); return; }
          good.push(Object.assign({}, it, { api: na.api }));
        });
        const have = {};
        (config.collectList || []).forEach(c => { have[String(c.api || '').replace(/\/+$/, '').toLowerCase()] = 1; });
        const todo = [], skipped = [];
        good.forEach(c => { if (have[c.api.toLowerCase()]) skipped.push({ name: c.name, api: c.api, why: '已存在，跳过' }); else todo.push(c); });
        const rs = await probeMany(todo.map(c => c.api), 8000, 10);
        const added = [], failed = bad.slice();
        todo.forEach((c, i) => {
          const r = rs[i] || { ok: false, why: '未测试' };
          if (r && r.ok) added.push({ name: c.name, api: c.api, total: r.total });
          else failed.push({ name: c.name, api: c.api, why: (r && r.why) || '不可达' });
        });
        if (added.length) {
          config.collectList = config.collectList || [];
          added.forEach(a => { const ns = { id: uid(), name: a.name, api: a.api }; config.collectList.push(ns); autoColAppend(ns, false); });
          saveConfig();
          log('info', 'sys', '批量导入采集站：提交 ' + lines.length + ' 条，通过 ' + added.length + ' 条已保存');
        }
        return sendJSON(res, 200, { ok: true, added, failed, skipped });
      }
    }

    /* 客户端（播放器）上报日志：音频出错 / 解码重置 / 卡顿 等前端才能感知的事件，汇入同一套后台日志。
       放在管理员块之外：播放器用登录用户 token（可能是普通用户），只需登录即可上报 */
    if (p === '/api/log' && method === 'POST') {
      const user = authUser(req, u);
      if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
      const b = await readBody(req);
      const lvl = ['info', 'warn', 'error', 'debug'].includes(b.level) ? b.level : 'info';
      const tag = String(b.tag || 'client').slice(0, 24).replace(/[^a-zA-Z0-9_:-]/g, '');
      const msg = String(b.msg || '').slice(0, 400);
      const extra = b.extra != null ? String(b.extra).slice(0, 300) : '';
      if (!msg) return sendJSON(res, 400, { error: 'empty' });
      log(lvl, 'c:' + tag, msg, extra);
      return sendJSON(res, 200, { ok: true });
    }

    /* v1.5.58：TVBox JS 规则 —— 有些壳只认 type 3（由 spider jar 里的 JS 引擎执行），
       不认苹果CMS(type 0)。这里动态生成一份 JS 规则，数据仍走本服务的接口。 */
    const _tvJs = /^\/api\/tvbox\/([A-Za-z0-9]{4,12})\/rule\.js$/.exec(p);
    if (_tvJs && method === 'GET') {
      const user = tvDeviceUser(_tvJs[1]);
      const og = reqOrigin(req);
      const A = og + '/api/tvbox/' + _tvJs[1];
      const js = [
        'var rule = {title:"AIStream",host:"",homeUrl:"",url:"",searchUrl:"",detailUrl:"",headers:{}};',
        'var A="' + A + '";',
        'function _j(u){ try{ var r=request(u); return JSON.parse(r.content); }catch(e){ return {list:[],class:[]}; } }',
        'function _f(v){ return {vod_id:v.vod_id,vod_name:v.vod_name,vod_pic:v.vod_pic||"",vod_remarks:v.vod_remarks||"",vod_year:v.vod_year||"",type_name:v.type_name||""}; }',
        'function home(){ var d=_j(A+"/vod?ac=class"); return {class:(d.class||[]).map(function(c){return {type_id:c.type_id,type_name:c.type_name};}),list:[]}; }',
        'function homeVod(){ var d=_j(A+"/vod?ac=videolist&pg=1"); return {list:(d.list||[]).map(_f)}; }',
        'function category(tid,pg,filter,ext){ var d=_j(A+"/vod?ac=videolist&t="+tid+"&pg="+pg); return {list:(d.list||[]).map(_f),page:pg,pagecount:d.pagecount||1,limit:20,total:d.total||0}; }',
        'function detail(id){ var d=_j(A+"/vod?ac=detail&ids="+id); return {list:(d.list||[])}; }',
        'function search(wd,quick,pg){ var d=_j(A+"/vod?ac=videolist&wd="+encodeURIComponent(wd)+"&pg="+pg); return {list:(d.list||[]).map(_f)}; }',
        'function play(flag,id){ return {parse:0,url:id}; }',
        'function isVideoFormat(u){ return /\\.(m3u8|mp4|mkv|ts|flv)(\\?|$)/i.test(u||""); }',
        'function manualVideoCheck(){ return false; }'
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(js) });
      return res.end(js);
    }
    /* v1.5.55：TV 端 maccms 适配层（壳只连这一个地址，权限每次实时算） */
    /* v1.5.55：TV 端 maccms 适配层（壳只连这一个地址，权限每次实时算） */
    const _tvPath = /^\/api\/tvbox\/([A-Za-z0-9]{4,12})(?:\/([A-Za-z0-9]{4,16}))?\/vod$/.exec(p);
    if ((p === '/api/tvbox/vod' || _tvPath) && method === 'GET') {
      const user = _tvPath ? tvDeviceUser(_tvPath[1]) : authUser(req, u);
      if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
      let ac = String(u.searchParams.get('ac') || '');
      const _wd0 = String(u.searchParams.get('wd') || '').trim();
      /* 有的壳搜索时不带 ac，只给 wd → 按搜索处理 */
      if (!ac && _wd0) ac = 'videolist';
      try { log('info', 'tvbox', 'ac=' + (ac || '-') + ' t=' + (u.searchParams.get('t') || '-') + ' wd=' + (u.searchParams.get('wd') || '-') + ' ids=' + String(u.searchParams.get('ids') || '-').slice(0, 20) + ' ua=' + String(req.headers['user-agent'] || '').slice(0, 30)); } catch (e) {}
      const pg = Math.max(1, Math.min(500, Number(u.searchParams.get('pg') || u.searchParams.get('page')) || 1));
      let sts = tvboxStations(user);
      /* v1.5.64：/api/tvbox/<码>/<站key>/vod —— 每个采集站一个独立站点，壳里显示站名 */
      const _stSel = _tvPath ? (_tvPath[2] || '') : '';
      if (_stSel) sts = sts.filter(s => tvStKey(s) === _stSel);
      if (!sts.length) return sendJSON(res, 200, { list: [], class: [] });
      const pick = key => {
        const k = String(key || '');
        const f = tvCatFind(k);
        if (!f) return null;
        const st = sts.find(s => tvStKey(s) === f.stk);
        return st ? { st, cat: f.cat } : null;
      };
      /* v1.5.61：60 秒结果缓存 —— 壳翻页/回退会重复请求，缓存后打开速度明显变快 */
      /* 缓存键必须带「站key」，否则不同采集站会共用同一份缓存 → 切换站看到的数据一模一样 */
      const _ck = _tvPath[1] + '|' + (_tvPath[2] || '') + '|' + ac + '|' + (u.searchParams.get('t') || '') + '|' + pg + '|' + _wd0 + '|' + (u.searchParams.get('ids') || '');
      const _ogNow = reqOrigin(req);
      /* 缓存里存的是「当时 Host」拼出的图片地址，出口统一改写为本次 origin */
      const _fixPics = obj => {
        try {
          if (obj && obj.list && obj.list.length) {
            const fix = u => String(u || '').replace(/^https?:\/\/[^\/]+(\/api\/dimg\/)/, _ogNow + '$1');
            obj.list.forEach(v => {
              if (!v) return;
              ['vod_pic', 'vod_pic_slide', 'vod_pic_thumb'].forEach(k => { if (v[k]) v[k] = fix(v[k]); });
            });
          }
        } catch (e) {}
        return obj;
      };
      const _ch = TVBOX_RESP.get(_ck);
      if (_ch && Date.now() - _ch.t < 300000) return sendJSON(res, 200, _fixPics(_ch.j));
      const _send = (res2, code2, obj) => {
        obj = _fixPics(obj);
        /* 只缓存「有内容」的结果：上游偶发限流返回空列表时若也缓存，
           60 秒内会一直给空 → 表现为「刚才还有数据，突然全没了」 */
        const _hasData = !!(obj && ((obj.list && obj.list.length) || (obj.class && obj.class.length)));
        if (code2 === 200 && _hasData) {
          if (TVBOX_RESP.size > 500) TVBOX_RESP.clear();
          TVBOX_RESP.set(_ck, { t: Date.now(), j: obj });
          if (obj.list) tvboxPrewarm(obj.list);
        }
        return sendJSON(res2, code2, obj);
      };
      if (ac === 'class' || ac === 'list') {
        const cls = [];
        for (const st of sts) {
          const cats = await tvboxCats(st).catch(() => []);
          for (const c of cats) cls.push({ type_id: String(tvCatNum(tvStKey(st), c.id)), type_name: (sts.length > 1 ? (st.name + '·') : '') + c.name });
        }
        return _send(res, 200, { class: cls });
      }
      if (ac === 'videolist') {
        const wd = String(u.searchParams.get('wd') || '').trim();
        if (wd) {
          const ogS = reqOrigin(req);
          const rs = await Promise.all(sts.slice(0, 6).map(st =>
            collectApiJson(st, 'ac=videolist&wd=' + encodeURIComponent(wd) + '&pg=' + pg, 8000)
              .then(j => ((j && j.list) || []).map(v => tvboxFixItem(Object.assign({}, v, { vod_id: tvStKey(st) + ':' + v.vod_id }), ogS)))
              .catch(() => [])));
          const seen = {}, list = [];
          rs.forEach(a => a.forEach(v => { const k = String(v.vod_id); if (!seen[k]) { seen[k] = 1; list.push(v); } }));
          return _send(res, 200, { list, page: pg, pagecount: 1, limit: list.length, total: list.length });
        }
        const t = String(u.searchParams.get('t') || '');
        const hit = pick(t);
        if (!hit) {
          /* 没有指定分类 → 各站最新列表合并 */
          const og5 = reqOrigin(req);
          const rs = await Promise.all(sts.slice(0, 6).map(st => collectApiJson(st, 'ac=videolist&pg=' + pg, 8000)
            .then(j => ((j && j.list) || []).map(v => tvboxFixItem(Object.assign({}, v, { vod_id: tvStKey(st) + ':' + v.vod_id }), og5))).catch(() => [])));
          const seen = {}, list = [];
          rs.forEach(a => a.forEach(v => { const k = String(v.vod_id); if (!seen[k]) { seen[k] = 1; list.push(v); } }));
          return _send(res, 200, { list, page: pg, pagecount: 9999, limit: list.length, total: list.length });
        }
        const j = await collectApiJson(hit.st, 'ac=videolist&t=' + encodeURIComponent(hit.cat) + '&pg=' + pg, 9000).catch(() => null);
        const og2 = reqOrigin(req);
        let _items = (j && j.list) || [];
        /* v1.5.67：这个分类上游返回 0 条时（很多站只开放「子分类」接口），
           先试子分类，再兜底到该站最新列表 —— 否则点一级分类是一片空白 */
        if (!_items.length) {
          const _ent = catsCached(hit.st.id) || {};
          const _kids = (_ent.children && _ent.children[hit.cat]) || [];
          for (const _k of _kids.slice(0, 3)) {
            const _jj = await collectApiJson(hit.st, 'ac=videolist&t=' + encodeURIComponent(_k) + '&pg=' + pg, 8000).catch(() => null);
            if (_jj && (_jj.list || []).length) { _items = _jj.list; break; }
          }
          if (!_items.length) {
            const _jf = await collectApiJson(hit.st, 'ac=videolist&pg=' + pg, 8000).catch(() => null);
            _items = (_jf && _jf.list) || [];
          }
        }
        const list = _items.map(v => tvboxFixItem(Object.assign({}, v, { vod_id: tvStKey(hit.st) + ':' + v.vod_id }), og2));
        return _send(res, 200, { list, page: pg, pagecount: (j && j.pagecount) || 1, limit: (j && j.limit) || list.length, total: (j && j.total) || list.length });
      }
      if (ac === 'detail') {
        const ids = String(u.searchParams.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        for (const full of ids) {
          const i = full.indexOf(':');
          if (i < 0) continue;
          const pre = full.slice(0, i), vid = full.slice(i + 1);
          const st = sts.find(s => tvStKey(s) === pre);
          if (!st) continue;
          const j = await collectApiJson(st, 'ac=detail&ids=' + encodeURIComponent(vid), 9000).catch(() => null);
          const og3 = reqOrigin(req);
          for (const v of ((j && j.list) || [])) out.push(tvboxFixItem(Object.assign({}, v, { vod_id: pre + ':' + v.vod_id }), og3));
        }
        return _send(res, 200, { list: out });
      }
      return _send(res, 200, { list: [], class: [] });
    }
    /* ---------- v1.5.52：TV 端配置入口 ---------- */
    if ((p === '/t' || p.startsWith('/t/')) && method === 'GET') {
      let user = null;
      /* 支持 /t/<设备码>.json 与 /t/<设备码>/<站key>.json（单站专属配置） */
      const _mT = /^\/t\/([A-Za-z0-9]{4,12})(?:\/([A-Za-z0-9]{4,16}))?(?:\.json)?$/i.exec(decodeURIComponent(p));
      const code = _mT ? _mT[1] : (p.startsWith('/t/') ? decodeURIComponent(p.slice(3)).replace(/\.json$/i, '') : '');
      const _onlySt = _mT ? (_mT[2] || '') : '';
      if (code) user = tvDeviceUser(code);
      if (!user) user = tvIpUser(req);
      if (!user) {
        return sendJSON(res, 200, {
          sites: [], lives: [],
          error: 'TV 设备未绑定：请到后台「TV 端」为你的账号生成设备码，或在后台绑定本电视的 IP'
        });
      }
      let r = tvRec(user.username);
      if (!r) { r = { code: tvCode(), ips: [] }; config.tvDevices.users[user.username] = r; saveConfig(); }
      else if (!r.code) { r.code = tvCode(); saveConfig(); }
      let cfg = await tvboxConfigFor(user, reqOrigin(req));
      /* 只要某个站时，过滤成单站配置（壳里只显示这一个站） */
      if (_onlySt) cfg.sites = cfg.sites.filter(s => String(s.ext || '').split('/').pop() === _onlySt);
      /* v1.5.68：配置一拉就后台预热各站「分类 + 首页第一页」，
         壳切站时直接命中缓存，不再等上游 1~3 秒 */
      try {
        const _code = (tvRec(user.username) || {}).code || '';
        cfg.sites.forEach((s, i) => {
          const ext = String(s.ext || '');
          const stk = ext.split('/').pop();
          if (!stk) return;
          const base = 'http://127.0.0.1:' + PORT + '/api/tvbox/' + _code + '/' + stk + '/vod';
          setTimeout(() => {
            fetch(base + '?ac=class', { signal: AbortSignal.timeout(15000) }).catch(() => {});
            setTimeout(async () => {
              try {
                const r = await fetch(base + '?ac=videolist&pg=1', { signal: AbortSignal.timeout(15000) });
                const j = await r.json();
                if (j && j.list) tvboxPrewarm(j.list);
              } catch (e) {}
            }, 1200 * (i + 1));
          }, 500 * (i + 1));
        });
      } catch (e) {}
      try { log('info', 'tvbox', '拉配置 /t user=' + user.username + ' sites=' + cfg.sites.length + ' ua=' + String(req.headers['user-agent'] || '').slice(0, 30)); } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(cfg, null, 2));
    }
    /* IPTV 直播清单（给 TVBox 的 lives 用），按该用户的 IPTV 分组权限过滤 */
    const _tvLive = /^\/api\/tvbox\/([A-Za-z0-9]{4,12})\/live\.m3u$/.exec(p);
    if ((p === '/api/tvbox/live.m3u' || _tvLive) && method === 'GET') {
      const user = _tvLive ? tvDeviceUser(_tvLive[1]) : authUser(req, u);
      if (!user || !iptvAllowed(user)) return sendJSON(res, 403, { error: 'IPTV 未开放' });
      const all = await iptvAllChannels();
      const tok = _tvLive ? _tvLive[1] : reqToken(req, u); const og = reqOrigin(req);
      let out = '#EXTM3U\n';
      for (const c of all) {
        if (!iptvGroupAllowed(user, c.group)) continue;
        out += '#EXTINF:-1 tvg-id="' + String(c.tid || '').replace(/"/g, '') + '" tvg-name="' + String(c.name || '').replace(/"/g, '') + '" group-title="' + String(c.group || '').replace(/"/g, '') + '",' + c.name + '\n';
        out += og + '/api/iptv/stream?ch=' + encodeURIComponent(c.cid) + '&token=' + encodeURIComponent(tok) + (isTsStream(c.url) ? '&direct=0' : '') + '\n';
      }
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return res.end(out);
    }
    /* 后台：TV 设备码 / IP 绑定管理 */
    if (p === '/api/admin/tvbox' && method === 'GET') {
      const origin = reqOrigin(req);
      const iptvAll = (config.iptv && config.iptv.enabled) ? await iptvAllChannels().catch(() => []) : [];
      let dirty = false;
      const list = users.map(x => {
        let r = tvRec(x.username);
        if (!r) { r = { code: tvCode(), ips: [] }; config.tvDevices.users[x.username] = r; dirty = true; }
        if (!r.code) { r.code = tvCode(); dirty = true; }
        if (!Array.isArray(r.ips)) { r.ips = []; dirty = true; }
        /* v1.5.54：顺手算出这个用户在 TV 端实际能看到什么，管理员一屏核对权限 */
        let sites = 0;
        const pool = (config.collectList || []).concat(config.officialList || []);
        const seenApi = {};
        for (const s of pool) {
          if (!s || s.emby || !s.api) continue;
          const api = String(s.api).replace(/\/+$/, '').toLowerCase();
          if (!/api\.php/i.test(api) || seenApi[api]) continue;
          if (!stationEnabled(s.id) || !stationAllowed(x, s.id)) continue;
          seenApi[api] = 1; sites++;
        }
        let iptvOn = false, groups = 0;
        if (config.iptv && config.iptv.enabled && iptvAllowed(x)) {
          iptvOn = true;
          const gs = new Set();
          iptvAll.forEach(c => { if (iptvGroupAllowed(x, c.group)) gs.add(c.group || ''); });
          groups = gs.size;
        }
        return { username: x.username, role: x.role, code: r.code, ips: r.ips,
                 url: origin + '/t/' + r.code, shortUrl: origin + '/t',
                 sites: sites, iptv: iptvOn, groups: groups };
      });
      if (dirty) saveConfig();
      return sendJSON(res, 200, { list });
    }
    if (p === '/api/admin/tvbox' && method === 'POST') {
      const b = await readBody(req) || {};
      const name = String(b.username || '').trim();
      const tgt = tvUserByName(name);
      if (!tgt) return sendJSON(res, 404, { error: '用户不存在' });
      let r = tvRec(name);
      if (!r) { r = { code: tvCode(), ips: [] }; config.tvDevices.users[name] = r; }
      if (b.resetCode) r.code = tvCode();
      if (b.ips !== undefined) {
        r.ips = String(b.ips || '').split(/[\s,;，；]+/).map(s => s.trim()).filter(s => /^[0-9a-fA-F.:]+$/.test(s));
      }
      saveConfig();
      log('info', 'sys', 'TV 设备绑定更新：' + name + ' code=' + r.code + ' ips=' + r.ips.join(','));
      return sendJSON(res, 200, { ok: true, code: r.code, ips: r.ips, url: reqOrigin(req) + '/t/' + r.code });
    }
    /* v1.5.72：版本化 spider jar 入口 */
    if (/^\/spider-[0-9.]+[0-9]\.jar$/.test(p) && (method === 'GET' || method === 'HEAD')) {
      const jf = path.join(PUBLIC_DIR, 'aistream_spider.jar');
      return fs.readFile(jf, (err, buf) => {
        if (err) { res.writeHead(404); return res.end('no jar'); }
        res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
        if (method === 'HEAD') return res.end();
        res.end(buf);
      });
    }
    /* 静态 */
    if (method === 'GET') return serveStatic(req, res, p);

    return sendJSON(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[err]', p, e);
    if (!res.headersSent) sendJSON(res, 500, { error: String(e.message || e) });
  }
});

/* v73c：进程级守护。之前任何异步回调里的未捕获异常（如静态文件双响应的
   ERR_HTTP_HEADERS_SENT）都会把进程打崩，docker --restart always 拉起后
   再崩，循环重启期间全站 401（会话在内存里）。守住进程，异常留痕继续服务。 */
process.on('uncaughtException', e => {
  try { log('error', 'crash', '未捕获异常(已守护): ' + (e && (e.stack || e.message) || e).split('\n').slice(0, 4).join(' | ')); } catch (x) {}
  console.error('[uncaught]', e && (e.stack || e.message) || e);
});
process.on('unhandledRejection', e => {
  try { log('error', 'crash', '未处理的Promise拒绝(已守护): ' + (e && (e.stack || e.message) || e).split('\n').slice(0, 4).join(' | ')); } catch (x) {}
  console.error('[unhandledRejection]', e && (e.stack || e.message) || e);
});

let _listenStarted = false;
function onServerStart(where) {
  if (_listenStarted) { console.log('[aistream] additional listener ready: ' + where); return; }
  _listenStarted = true;
  console.log(`[aistream] listening on ${HOST}:${PORT}  data=${DATA_DIR}`);
  log('info', 'sys', '服务启动 ' + HOST + ':' + PORT + ' data=' + DATA_DIR);
  startBcTimer();   // 启动/重启后恢复广播连推定时器（若后台已启用）
  /* 首页预热：启动 2.5s 后后台拉一遍栏目缓存，第一个访客也不用白等（失败无所谓，下次请求再拉） */
  setTimeout(() => { try { homeRefreshBg(); } catch (e) {} }, 2500);
  /* 新片预告同时预热（豆瓣列表+预告并行，2h 缓存）——首屏预告块不再等豆瓣往返 */
  setTimeout(() => { try { previewMemo().catch(() => {}); } catch (e) {} }, 1500);
  /* 预约到片检测（每 30 分钟；启动 90s 后先跑一轮） */
  try { startReserveTimer(); } catch (e) {}
  /* 首页缓存常保温：每 4 分钟后台刷新一次，避免用户偶尔来一次时正好是冷的（那一次要等好几秒） */
  setInterval(() => { try { if (Date.now() - _homeMemo.t > 4 * 60e3) homeRefreshBg(); } catch (e) {} }, 4 * 60e3);
}
server.listen(PORT, HOST, () => onServerStart('tcp ' + HOST + ':' + PORT));
/* 飞牛统一网关：额外监听 Unix socket（与 TCP 并存），由 fnOS 网关转发同源 HTTPS 请求，
   桌面 iframe 不再走 http://:8890 混合内容 → 彻底解决桌面图标白屏。 */
if (GATEWAY_SOCKET) {
  try { fs.unlinkSync(GATEWAY_SOCKET); } catch (e) {}
  server.listen(GATEWAY_SOCKET, () => { console.log('[aistream] gateway socket ready: ' + GATEWAY_SOCKET); onServerStart('socket ' + GATEWAY_SOCKET); });
  const _rmSock = () => { try { fs.unlinkSync(GATEWAY_SOCKET); } catch (e) {} };
  process.on('SIGTERM', _rmSock);
  process.on('SIGINT', _rmSock);
  process.on('exit', _rmSock);
}

