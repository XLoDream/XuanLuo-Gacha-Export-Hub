// 主进程共享模块：配置存储、按账号保存的抽卡链接、日志目录检测与通用网络工具
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

// ---------- 本地数据存储 ----------
// 配置固定放在用户目录（打包后也可写）；json/ 卡池配置从 asar 内读取（只读）
const configDir = () => path.join(app.getPath('userData'), 'userdata');
const builtinDir = () => app.getAppPath(); // asar 内，只读（含 json/ games 配置、icon/ 图标）
const configFile = () => path.join(configDir(), 'app.config.json');
const DEFAULT_SETTINGS = { theme: 'dark', autoUpdate: true, autoUpdateOnSwitch: true };
const LEGACY_CONFIGS = ['state.json', 'app.json'];

// 账号数据目录：优先用用户配置，默认与配置目录相同
function dataDir() {
  try { return readConfig().settings.dataDir || configDir(); } catch { return configDir(); }
}

// 内置游戏卡池配置（打包后从 asar 读取）
const GAMES = require(path.join(builtinDir(), 'json', 'games.json'));

// 读取应用配置（settings + active）；旧配置首次读取时合并迁移到 app.config.json
function readConfig() {
  try {
    if (fs.existsSync(configFile())) {
      const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
      return {
        version: 1,
        settings: { ...DEFAULT_SETTINGS, ...(cfg.settings || {}) },
        active: cfg.active || {},
        links: cfg.links || {},
      };
    }
  } catch { /* 配置损坏则按旧配置重建 */ }

  const active = {};
  const settings = {};
  for (const name of LEGACY_CONFIGS) {
    try {
      const old = JSON.parse(fs.readFileSync(path.join(configDir(), name), 'utf8'));
      Object.assign(settings, old.settings || {});
      for (const [game, uid] of Object.entries(old.active || {})) if (uid) active[game] = uid;
    } catch { /* 旧文件不存在或损坏 */ }
  }
  const cfg = { version: 1, settings: { ...DEFAULT_SETTINGS, ...settings }, active, links: {} };
  writeConfig(cfg);
  for (const name of LEGACY_CONFIGS) {
    try { fs.unlinkSync(path.join(configDir(), name)); } catch { /* 已不存在 */ }
  }
  return cfg;
}

function writeConfig(cfg) {
  fs.mkdirSync(configDir(), { recursive: true });
  const text = JSON.stringify({
    version: 1,
    settings: cfg.settings || DEFAULT_SETTINGS,
    active: cfg.active || {},
    links: cfg.links || {},
  }, null, 2);
  let prev = '';
  try { prev = fs.readFileSync(configFile(), 'utf8'); } catch { /* 首次写入 */ }
  fs.writeFileSync(configFile(), text);
  // 文件内容真正变化时通知界面重新加载配置，保证展示实时
  if (prev !== text) {
    try {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('config:updated');
    } catch { /* 窗口尚未创建 */ }
  }
}

// ---------- 按账号保存的抽卡链接 ----------
// 每次成功拉取后把所用链接按 uid 存入 app.config.json（links[game][uid]）；
// 默认更新读游戏缓存最后的链接（按游戏内最后打开的账号更新），失效回退该账号保存链接；
// 切换账号后（prefer='saved'）只用该账号自己保存的链接，避免被缓存带去别的账号
// 链接统一 12 小时过期（服务端约 24 小时失效，取半保守），读取时惰性清除
const LINK_TTL_MS = 12 * 60 * 60 * 1000;
function savedLink(game, uid) {
  if (!uid) return '';
  try {
    const rec = readConfig().links?.[game]?.[String(uid)];
    if (!rec?.url) return '';
    if (Date.now() - (rec.savedAt || 0) > LINK_TTL_MS) { forgetLinks(game, uid); return ''; }
    return rec.url;
  } catch { return ''; }
}
function rememberLink(game, uid, url) {
  if (!uid || !url) return;
  try {
    const cfg = readConfig();
    const links = { ...(cfg.links || {}) };
    const per = { ...(links[game] || {}) };
    per[String(uid)] = { url, savedAt: Date.now() };
    links[game] = per;
    cfg.links = links;
    writeConfig(cfg);
  } catch { /* 忽略写入失败 */ }
}
function forgetLinks(game, uid) {
  try {
    const cfg = readConfig();
    const key = String(uid);
    if (!cfg.links?.[game]?.[key]) return;
    const links = { ...cfg.links };
    const per = { ...links[game] };
    delete per[key];
    links[game] = per;
    cfg.links = links;
    writeConfig(cfg);
  } catch { /* 忽略写入失败 */ }
}

// ---------- 游戏日志目录（可在设置中自定义） ----------
// 自动检测结果与用户手动设置统一保存在 settings.gameLogDirs
function getGameLogDir(game) {
  try {
    const dirs = readConfig().settings.gameLogDirs || {};
    return dirs[game] || '';
  } catch { return ''; }
}
function saveGameLogDir(game, dir) {
  try {
    const cfg = readConfig();
    const dirs = { ...(cfg.settings.gameLogDirs || {}) };
    if (dir) dirs[game] = dir; else delete dirs[game];
    cfg.settings = { ...cfg.settings, gameLogDirs: dirs };
    writeConfig(cfg);
  } catch { /* 忽略写入失败 */ }
}

// 各游戏的纯检测逻辑按游戏模块拆出，这里按需加载，避免循环依赖
function detectLogDir(game) {
  switch (game) {
    case 'genshin': return require('./genshin').detectLogDir();
    case 'hsr': return require('./hsr').detectLogDir();
    case 'zzz': return require('./zzz').detectLogDir();
    case 'wuwa': return require('./wuwa').detectLogDir();
    default: return '';
  }
}
// 当前日志目录：已保存则直接返回，否则自动检测并写入 gameLogDirs
function currentLogDir(game) {
  const saved = getGameLogDir(game);
  if (saved) return saved;
  const detected = detectLogDir(game);
  if (detected) saveGameLogDir(game, detected);
  return detected;
}
function defaultLogDir(game) {
  return detectLogDir(game);
}

// ---------- 通用网络工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 单次请求（15s 超时），不重试；重试由 fetchPage 统一控制
// signal：同一游戏的新更新请求可立即中断旧请求，避免界面超时后旧请求继续空跑
async function fetchJson(url, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return await res.json();
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// 同一游戏只保留最新一次在线更新：新请求开始时中断旧请求
const onlineFetchCtrl = {};
function beginOnlineFetch(game) {
  try { onlineFetchCtrl[game]?.abort(); } catch { /* 旧请求已结束 */ }
  const ctrl = new AbortController();
  onlineFetchCtrl[game] = ctrl;
  return ctrl;
}

// 参考 genshin-wish-export：任何失败（限流/网络）统一睡 5s 重试同页，最多 5 次
async function fetchPage(api, retryCount = 5, signal) {
  try {
    const json = await fetchJson(api, signal);
    if (json.retcode !== 0) {
      if (json.message === 'authkey timeout') return { authTimeout: true };
      throw new Error(json.message || 'unknown error'); // 限流等统一走重试
    }
    return json;
  } catch (err) {
    if (signal?.aborted) throw err; // 被新请求中断时不再重试
    if (retryCount > 0) {
      await sleep(5000);
      return fetchPage(api, retryCount - 1, signal);
    }
    throw err;
  }
}

// authkey 含未编码的 = 时需要转义
function fixAuthkey(url) {
  const m = url.match(/authkey=([^&]+)/);
  if (m && m[1].includes('=') && !m[1].includes('%')) {
    return url.replace(/authkey=([^&]+)/, `authkey=${encodeURIComponent(m[1])}`);
  }
  return url;
}

// ---------- GitHub 加速镜像（前缀式代理，按实测延迟排序） ----------
const GH_MIRRORS = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://gh.monlor.com/',
  'https://ghproxy.imciel.com/',
  'https://cdn.akaere.online/',
  'https://gh.my-website.ccwu.cc/',
  'https://fastgit.cc/',
  'https://github.mxw.qzz.io/',
  'https://gh.acmsz.top/',
  'https://ghproxy.felicity.land/',
  'https://xsadwsd.kdns.fr/',
];
// raw.githubusercontent.com/o/r/ref/path → [直连, 各镜像(github.com/o/r/raw/ref/path)]
function withGhMirrors(rawUrl) {
  const gh = rawUrl
    .replace('https://raw.githubusercontent.com/', 'https://github.com/')
    .replace(/(github\.com\/[^/]+\/[^/]+)\//, '$1/raw/');
  return [rawUrl, ...GH_MIRRORS.map((m) => m + gh)];
}

module.exports = {
  GAMES,
  configDir,
  configFile,
  DEFAULT_SETTINGS,
  dataDir,
  readConfig,
  writeConfig,
  LINK_TTL_MS,
  savedLink,
  rememberLink,
  forgetLinks,
  getGameLogDir,
  saveGameLogDir,
  detectLogDir,
  currentLogDir,
  defaultLogDir,
  sleep,
  fetchJson,
  beginOnlineFetch,
  fetchPage,
  fixAuthkey,
  GH_MIRRORS,
  withGhMirrors,
};
