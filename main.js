const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const ExcelJS = require('exceljs');
const { execFile } = require('child_process');
const { autoUpdater } = require('electron-updater');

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

// 纯检测逻辑（不读写缓存）
function detectGenshinLogDir() {
  const home = app.getPath('home');
  const candidates = ['原神', 'Genshin Impact']
    .map((n) => path.join(home, 'AppData', 'LocalLow', 'miHoYo', n));
  return candidates.find((d) => fs.existsSync(path.join(d, 'output_log.txt'))) || '';
}
function detectHsrLogDir() {
  const home = app.getPath('home');
  const candidates = [
    path.join(home, 'AppData', 'LocalLow', 'miHoYo', '崩坏：星穹铁道'),
    path.join(home, 'AppData', 'LocalLow', 'Cognosphere', 'Star Rail'),
  ];
  return candidates.find((d) => fs.existsSync(path.join(d, 'Player.log'))) || '';
}
function detectZzzLogDir() {
  const home = app.getPath('home');
  const vendors = ['miHoYo', 'Cognosphere'];
  const names = ['绝区零', 'ZenlessZoneZero', 'Zenless Zone Zero'];
  const candidates = [];
  vendors.forEach((v) => names.forEach((n) => candidates.push(path.join(home, 'AppData', 'LocalLow', v, n))));
  return candidates.find((d) => fs.existsSync(path.join(d, 'Player.log')) || fs.existsSync(path.join(d, 'output_log.txt'))) || '';
}
// 客户端目录名固定为 Wuthering Waves Game，父目录不固定（mc、Wuthering Waves、Program Files…）
const WUWA_CLIENT_DIR = 'wuthering waves game';
// 常见布局优先直接命中，未命中再按叶子目录名扫描
function wuwaInstallCandidates() {
  const drives = Array.from({ length: 24 }, (_, i) => String.fromCharCode(67 + i)); // C ~ Z
  const bases = [];
  drives.forEach((c) => {
    bases.push(`${c}:\\Wuthering Waves`);
    bases.push(`${c}:\\Program Files\\Wuthering Waves`);
    bases.push(`${c}:\\Program Files (x86)\\Wuthering Waves`);
    bases.push(`${c}:\\mc`);
  });
  return bases.map((b) => path.join(b, 'Wuthering Waves Game'));
}
function isWuwaGameDir(dir) {
  return fs.existsSync(path.join(dir, 'Client', 'Saved', 'Logs'));
}
// 路径所在盘符是否在线（外置盘未挂载时避免误改配置）
function pathDriveOnline(p) {
  const m = /^([a-zA-Z]):/.exec(String(p || ''));
  return m ? fs.existsSync(`${m[1]}:\\`) : true;
}
function detectWuwaLogDir() {
  // 只做低成本的常见目录检测，全盘扫描交给更新流程异步执行
  const cached = wuwaScanCache.dir && isWuwaGameDir(wuwaScanCache.dir) ? wuwaScanCache.dir : '';
  return wuwaInstallCandidates().find(isWuwaGameDir) || cached;
}
function detectLogDir(game) {
  switch (game) {
    case 'genshin': return detectGenshinLogDir();
    case 'hsr': return detectHsrLogDir();
    case 'zzz': return detectZzzLogDir();
    case 'wuwa': return detectWuwaLogDir();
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

// UIGF v4.1 顶层游戏键
const GAME_BIZ = { genshin: 'hk4e', hsr: 'hkrpg', zzz: 'nap' };

function createWindow() {
  const win = new BrowserWindow({
    width: 1600,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    backgroundColor: '#10121b',
    icon: path.join(__dirname, 'icon', 'app.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile('index.html');
}

// ---------- 窗口控制 ----------
ipcMain.on('win:min', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
ipcMain.on('win:max', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());
ipcMain.on('win:theme', (e, light) => {
  BrowserWindow.fromWebContents(e.sender)?.setBackgroundColor(light ? '#f2f5fb' : '#10121b');
});

// ---------- 本地数据存储 ----------
ipcMain.handle('store:load', () => {
  try {
    const out = { active: {}, accounts: {} };
    out.active = readConfig().active;
    if (!fs.existsSync(dataDir())) return out;
    for (const game of fs.readdirSync(dataDir())) {
      const dir = path.join(dataDir(), game);
      if (!fs.statSync(dir).isDirectory()) continue;
      out.accounts[game] = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
        .filter((a) => a && a.uid);
    }
    return out;
  } catch {
    return null;
  }
});

const SAFE_UID = /^[0-9A-Za-z_-]+$/; // 防止 uid 被构造为路径穿越
// 「未知UID」是导入缺少 uid 时的固定占位名，允许正常落盘，避免重启后丢失
const UNKNOWN_UID = '未知UID';
const isSafeUid = (uid) => {
  const s = typeof uid === 'number' ? String(uid) : uid;
  if (typeof s !== 'string' || !s) return false;
  return s === UNKNOWN_UID || SAFE_UID.test(s);
};

ipcMain.handle('store:save', (e, data) => {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const cfg = readConfig();
    cfg.active = data.active || {};
    writeConfig(cfg);
    for (const [game, list] of Object.entries(data.accounts || {})) {
      const dir = path.join(dataDir(), game);
      fs.mkdirSync(dir, { recursive: true });
      // 只写入账号文件，不在保存时删除磁盘数据
      for (const acc of list) {
        if (!acc?.uid || !isSafeUid(acc.uid)) continue;
        fs.writeFileSync(path.join(dir, `${acc.uid}.json`), JSON.stringify(acc));
      }
    }
    return true;
  } catch {
    return false;
  }
});

// 删除账号：只有显式删除才移除磁盘文件
ipcMain.handle('store:removeAccount', (e, game, uid) => {
  try {
    if (!GAMES[game] || !isSafeUid(uid)) return false;
    fs.rmSync(path.join(dataDir(), game, `${uid}.json`), { force: true });
    forgetLinks(game, uid);
    return true;
  } catch {
    return false;
  }
});

// 查询账号是否有保存链接（渲染进程切换账号后据此决定是否触发 saved 更新）
ipcMain.handle('link:get', (e, game, uid) => savedLink(game, uid));

// 链接管理：只返回 uid → 保存时间，不把带 authkey 的完整链接发给渲染进程；超过 12 小时的顺带清除
ipcMain.handle('links:list', () => {
  try {
    const out = {};
    const links = readConfig().links || {};
    for (const g of Object.keys(links)) {
      for (const u of Object.keys(links[g])) {
        const rec = links[g][u] || {};
        if (Date.now() - (rec.savedAt || 0) > LINK_TTL_MS) { forgetLinks(g, u); continue; }
        (out[g] || (out[g] = {}))[u] = rec.savedAt || 0;
      }
    }
    return out;
  } catch { return {}; }
});
ipcMain.handle('links:forget', (e, game, uid) => { forgetLinks(game, uid); return true; });

// ---------- 应用设置 ----------
ipcMain.handle('settings:save', (e, patch) => {
  try {
    const cfg = readConfig();
    cfg.settings = { ...cfg.settings, ...(patch || {}) };
    writeConfig(cfg);
    return true;
  } catch {
    return false;
  }
});
// 启动时需要首屏就拿到主题，使用同步读取避免闪烁
ipcMain.on('settings:getSync', (e) => {
  try { e.returnValue = readConfig().settings; } catch { e.returnValue = { ...DEFAULT_SETTINGS }; }
});

ipcMain.handle('app:dataDir', () => dataDir());
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('shell:openDataDir', () => shell.openPath(dataDir()));
ipcMain.handle('dialog:pickDir', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择数据目录',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: dataDir(),
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

// ---------- 游戏日志目录（设置中可自定义） ----------
ipcMain.handle('gamelog:get', (e, game) => {
  return { current: currentLogDir(game) };
});

ipcMain.handle('gamelog:set', (e, game, dir) => {
  saveGameLogDir(game, dir);
  return true;
});

ipcMain.handle('gamelog:reset', async (e, game) => {
  // 清除已保存路径并重新自动检测写入
  saveGameLogDir(game, '');
  let detected = detectLogDir(game);
  // 鸣潮允许用户主动触发一次异步全盘扫描，不阻塞界面
  if (!detected && game === 'wuwa') detected = await scanWuwaGameDir(true);
  if (detected) saveGameLogDir(game, detected);
  return true;
});

ipcMain.handle('gamelog:pick', async (e, game) => {
  const cur = currentLogDir(game);
  const res = await dialog.showOpenDialog({
    title: `选择${GAMES[game]?.name || game}日志目录`,
    properties: ['openDirectory'],
    defaultPath: fs.existsSync(cur) ? cur : app.getPath('home'),
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('gamelog:open', (e, game) => {
  const cur = currentLogDir(game);
  if (!fs.existsSync(cur)) return { error: '目录不存在，请先运行一次游戏或检查路径' };
  shell.openPath(cur);
  return { ok: true };
});

// ---------- UIGF v4.1 导入 ----------
ipcMain.handle('uigf:import', async (e, game) => {
  const res = await dialog.showOpenDialog({
    title: '选择 UIGF v4.1 数据文件',
    filters: [{ name: 'UIGF JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;

  const file = res.filePaths[0];
  let json;
  try {
    const text = fs.readFileSync(file, 'utf8');
    json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { error: '文件不是有效的 JSON' };
  }

  const version = json?.info?.version ?? '';
  if (!String(version).startsWith('v4.1')) {
    return { error: `仅支持 UIGF v4.1，当前文件版本：${version || '未知'}` };
  }

  const biz = GAME_BIZ[game];
  const sections = biz ? json[biz] : null;
  if (!Array.isArray(sections) || sections.length === 0) {
    return { error: '文件中没有对应游戏的数据，请确认选择了正确的游戏' };
  }

  return {
    ok: true,
    file,
    // uid 会用于文件名与导出文件名：缺失或异常时统一归入占位账号
    uids: sections.map((s) => ({
      uid: isSafeUid(s.uid) ? String(s.uid) : UNKNOWN_UID,
      list: Array.isArray(s.list) ? s.list : [],
    })),
  };
});

// ---------- 原神：在线获取 ----------
const GENSHIN_TYPES = GAMES.genshin.fetchTypes;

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

// 从游戏日志定位缓存目录，提取祈愿链接
let lastCacheDir = null;
function readGenshinUrl() {
  const home = app.getPath('home');
  const dirs = ['原神', 'Genshin Impact']
    .map((n) => path.join(home, 'AppData', 'LocalLow', 'miHoYo', n));
  const custom = getGameLogDir('genshin');
  if (custom) dirs.unshift(custom);
  const logFiles = dirs.map((d) => path.join(d, 'output_log.txt')).filter((f) => fs.existsSync(f));
  if (!logFiles.length) return { error: '未找到原神日志文件，请先运行一次游戏' };

  for (const logFile of logFiles) {
    const m = fs.readFileSync(logFile, 'utf8').match(/\w:\/.+(GenshinImpact_Data|YuanShen_Data)/);
    if (!m) continue;
    const webCaches = path.join(m[0], 'webCaches');
    const candidates = [];
    const push = (f) => { try { if (fs.existsSync(f)) candidates.push(f); } catch {} };
    push(path.join(webCaches, 'Cache', 'Cache_Data', 'data_2'));
    try {
      fs.readdirSync(webCaches).forEach((sub) => push(path.join(webCaches, sub, 'Cache', 'Cache_Data', 'data_2')));
    } catch {}
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of candidates) {
      const urls = fs.readFileSync(file, 'utf8')
        .match(/https.+?auth_appid=webview_gacha.+?authkey=.+?game_biz=hk4e_\w+/g);
      if (urls && urls.length) {
        lastCacheDir = path.dirname(path.dirname(file)); // …/webCaches/{版本/}Cache
        return { url: urls[urls.length - 1] };
      }
    }
  }
  // 即使没找到链接，也尽量定位缓存目录（供「打开缓存目录」排查）
  return { error: '缓存中未找到祈愿链接，请先在游戏内打开一次「历史记录」页面' };
}

// 复制祈愿链接 / 打开缓存目录
ipcMain.handle('genshin:copyUrl', () => {
  const found = readGenshinUrl();
  if (found.error) return { error: found.error };
  clipboard.writeText(fixAuthkey(found.url));
  return { ok: true };
});

ipcMain.handle('genshin:openCacheDir', () => {
  readGenshinUrl(); // 尝试刷新 lastCacheDir
  if (!lastCacheDir) return { error: '未找到缓存目录，请先运行一次游戏并打开「历史记录」' };
  shell.openPath(lastCacheDir);
  return { ok: true };
});

// knownLatest: { [uid]: [已存记录id...] }，遇到任意已存 id 即停止翻页（增量更新）
// uid: 当前选中账号；默认读游戏缓存最后链接，prefer='saved'（切换账号后）只用该账号保存链接
ipcMain.handle('genshin:fetch', (e, knownLatest, link, uid, prefer) => genshinFetch(e, knownLatest, link, uid, prefer, true));

async function genshinFetch(e, knownLatest, link, uid, prefer, allowFallback) {
  const ctrl = beginOnlineFetch('genshin');
  const saved = link ? '' : savedLink('genshin', uid);
  let found;
  if (link) found = { url: link, from: 'link' };
  else if (prefer === 'saved') {
    if (!saved) return { error: '该账号暂无保存链接', skip: true };
    found = { url: saved, from: 'saved' };
  } else {
    const c = readGenshinUrl();
    found = !c.error ? { url: c.url, from: 'cache' } : saved ? { url: saved, from: 'saved' } : c;
  }
  if (found.error) return { error: found.error };
  const authExpired = () => {
    // 缓存链接失效：回退该账号保存链接重试一次
    if (allowFallback && found.from === 'cache' && saved) return genshinFetch(e, knownLatest, saved, uid, prefer, false);
    if (saved && found.url === saved) forgetLinks('genshin', uid); // 保存链接确认过期：清除，避免每次切换都失败
    return { error: 'authkey 已过期，请重新在游戏内打开「历史记录」后再试' };
  };

  let url;
  try { url = new URL(fixAuthkey(found.url)); } catch { return { error: '链接格式不正确' }; }
  const apiDomain = /webstatic-sea|hk4e-api-os|hoyoverse\.com/.test(url.host)
    ? 'https://public-operation-hk4e-sg.hoyoverse.com'
    : 'https://public-operation-hk4e.mihoyo.com';
  if (!url.searchParams.get('authkey')) return { error: '链接中缺少 authkey' };
  ['page', 'size', 'gacha_type', 'end_id'].forEach((k) => url.searchParams.delete(k));
  const qs = url.searchParams.toString();

  const byUid = new Map();
  // 已存 id 集合：遇到任意已存 id 即停止翻页（同一接口可能返回多个 gacha_type，如原神 301 含 400）
  const knownByUid = new Map();
  for (const [uid, ids] of Object.entries(knownLatest || {})) knownByUid.set(uid, new Set(ids.map(String)));
  let total = 0;
  for (const [key, label] of GENSHIN_TYPES) {
    let page = 1;
    let endId = '';
    for (;;) {
      if (page % 10 === 0) await sleep(1000); // 每 10 页歇 1s
      const api = `${apiDomain}/gacha_info/api/getGachaLog?${qs}&gacha_type=${key}&page=${page}&size=20${endId ? `&end_id=${endId}` : ''}`;
      let json;
      try {
        json = await fetchPage(api, 5, ctrl.signal);
      } catch (err) {
        return { error: ctrl.signal.aborted ? '已被新的更新请求替代' : `获取失败：${err.message}` };
      }
      if (json.authTimeout) return authExpired();

      const list = json.data?.list || [];
      if (!list.length) break;
      await sleep(300); // 每页固定 0.3s

      const uid = String(list[0].uid);
      if (!byUid.has(uid)) byUid.set(uid, []);
      const bucket = byUid.get(uid);
      const knownSet = knownByUid.get(uid);

      let reached = false;
      const before = bucket.length;
      for (const item of list) {
        if (knownSet && knownSet.has(String(item.id))) { reached = true; break; }
        bucket.push(item);
      }
      total += bucket.length - before;
      e.sender.send('genshin:progress', { label, page, total });

      if (reached) break;
      endId = list[list.length - 1].id;
      page += 1;
    }
  }

  // 拉取成功：按账号保存本次所用链接，下次更新优先使用
  for (const u of byUid.keys()) rememberLink('genshin', u, found.url);
  return { ok: true, uids: [...byUid.entries()].map(([uid, list]) => ({ uid, list })) };
}

// ==================== 崩坏：星穹铁道 ====================

// 从游戏日志（Player.log）定位缓存目录，提取跃迁链接
let lastHsrCacheDir = null;
function readHsrUrl() {
  const home = app.getPath('home');
  const dirs = [
    path.join(home, 'AppData', 'LocalLow', 'miHoYo', '崩坏：星穹铁道'),
    path.join(home, 'AppData', 'LocalLow', 'Cognosphere', 'Star Rail'),
  ];
  const custom = getGameLogDir('hsr');
  if (custom) dirs.unshift(custom);
  const logFiles = dirs.map((d) => path.join(d, 'Player.log')).filter((f) => fs.existsSync(f));
  if (!logFiles.length) return { error: '未找到崩铁日志文件（Player.log），请先运行一次游戏' };

  for (const logFile of logFiles) {
    const m = fs.readFileSync(logFile, 'utf8').match(/\w:\/.*?\/StarRail_Data\//i);
    if (!m) continue;
    const webCaches = path.join(m[0].replace(/\//g, path.sep), 'webCaches');
    const candidates = [];
    const push = (f) => { if (fs.existsSync(f)) candidates.push(f); };
    push(path.join(webCaches, 'Cache', 'Cache_Data', 'data_2'));
    try {
      fs.readdirSync(webCaches).forEach((sub) => push(path.join(webCaches, sub, 'Cache', 'Cache_Data', 'data_2')));
    } catch {}
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of candidates) {
      const urls = fs.readFileSync(file, 'utf8')
        .match(/https[^?]+?\?[^?]+?&auth_appid=webview_gacha&.+?authkey=.+?&game_biz=hkrpg_/g);
      if (urls && urls.length) {
        lastHsrCacheDir = path.dirname(path.dirname(file)); // …/webCaches/{版本/}Cache
        return { url: urls[urls.length - 1] };
      }
    }
  }
  return { error: '缓存中未找到跃迁链接，请先在游戏内打开一次「跃迁记录」页面' };
}

ipcMain.handle('hsr:copyUrl', () => {
  const found = readHsrUrl();
  if (found.error) return { error: found.error };
  clipboard.writeText(fixAuthkey(found.url));
  return { ok: true };
});

ipcMain.handle('hsr:openCacheDir', () => {
  readHsrUrl();
  if (!lastHsrCacheDir) return { error: '未找到缓存目录，请先运行一次游戏并打开「跃迁记录」' };
  shell.openPath(lastHsrCacheDir);
  return { ok: true };
});

// 在线拉取（参考 star-rail-warp-export：0.3s/页、每 10 页歇 1s、失败 5s 重试 5 次）
// 21/22 = 联动跃迁，使用独立接口 getLdGachaLog
const HSR_TYPES = GAMES.hsr.fetchTypes;

// uid: 当前选中账号；默认读游戏缓存最后链接，prefer='saved'（切换账号后）只用该账号保存链接
ipcMain.handle('hsr:fetch', (e, knownLatest, link, uid, prefer) => hsrFetch(e, knownLatest, link, uid, prefer, true));

async function hsrFetch(e, knownLatest, link, uid, prefer, allowFallback) {
  const ctrl = beginOnlineFetch('hsr');
  const saved = link ? '' : savedLink('hsr', uid);
  let found;
  if (link) found = { url: link, from: 'link' };
  else if (prefer === 'saved') {
    if (!saved) return { error: '该账号暂无保存链接', skip: true };
    found = { url: saved, from: 'saved' };
  } else {
    const c = readHsrUrl();
    found = !c.error ? { url: c.url, from: 'cache' } : saved ? { url: saved, from: 'saved' } : c;
  }
  if (found.error) return { error: found.error };
  const authExpired = () => {
    // 缓存链接失效：回退该账号保存链接重试一次
    if (allowFallback && found.from === 'cache' && saved) return hsrFetch(e, knownLatest, saved, uid, prefer, false);
    if (saved && found.url === saved) forgetLinks('hsr', uid); // 保存链接确认过期：清除，避免每次切换都失败
    return { error: 'authkey 已过期，请重新在游戏内打开「跃迁记录」后再试' };
  };

  let url;
  try { url = new URL(fixAuthkey(found.url)); } catch { return { error: '链接格式不正确' }; }
  const apiDomain = /webstatic-sea|hkrpg-api-os|api-os-takumi|hoyoverse\.com/.test(url.host)
    ? 'https://public-operation-hkrpg-sg.hoyoverse.com'
    : 'https://public-operation-hkrpg.mihoyo.com';
  if (!url.searchParams.get('authkey')) return { error: '链接中缺少 authkey' };
  ['page', 'size', 'gacha_type', 'end_id'].forEach((k) => url.searchParams.delete(k));
  const qs = url.searchParams.toString();

  // 校验链接有效性
  let test;
  try {
    test = await fetchPage(`${apiDomain}/common/hkrpg_gacha_record/api/getGachaLog?${qs}&gacha_type=1&page=1&size=5`, 5, ctrl.signal);
  } catch (err) {
    return { error: ctrl.signal.aborted ? '已被新的更新请求替代' : `链接校验失败：${err.message}` };
  }
  if (test.authTimeout) return authExpired();
  if (test.error) return { error: test.error };

  const byUid = new Map();
  // 已存 id 集合：遇到任意已存 id 即停止翻页（同一接口可能返回多个 gacha_type）
  const knownByUid = new Map();
  for (const [uid, ids] of Object.entries(knownLatest || {})) knownByUid.set(uid, new Set(ids.map(String)));
  let total = 0;
  for (const [key, label] of HSR_TYPES) {
    const apiPath = ['21', '22'].includes(key) ? 'getLdGachaLog' : 'getGachaLog';
    let page = 1;
    let endId = '';
    for (;;) {
      if (page % 10 === 0) await sleep(1000); // 每 10 页歇 1s
      const api = `${apiDomain}/common/hkrpg_gacha_record/api/${apiPath}?${qs}&gacha_type=${key}&page=${page}&size=20${endId ? `&end_id=${endId}` : ''}`;
      let json;
      try {
        json = await fetchPage(api, 5, ctrl.signal);
      } catch (err) {
        return { error: ctrl.signal.aborted ? '已被新的更新请求替代' : `获取失败：${err.message}` };
      }
      if (json.authTimeout) return authExpired();

      const list = json.data?.list || [];
      if (!list.length) break;
      await sleep(300); // 每页固定 0.3s

      const uid = String(list[0].uid);
      if (!byUid.has(uid)) byUid.set(uid, []);
      const bucket = byUid.get(uid);
      const knownSet = knownByUid.get(uid);

      let reached = false;
      const before = bucket.length;
      for (const item of list) {
        if (knownSet && knownSet.has(String(item.id))) { reached = true; break; }
        bucket.push(item);
      }
      total += bucket.length - before;
      e.sender.send('hsr:progress', { label, page, total });

      if (reached) break;
      endId = list[list.length - 1].id;
      page += 1;
    }
  }

  // 拉取成功：按账号保存本次所用链接，下次更新优先使用
  for (const u of byUid.keys()) rememberLink('hsr', u, found.url);
  return { ok: true, uids: [...byUid.entries()].map(([uid, list]) => ({ uid, list })) };
}

// ==================== 绝区零 ====================

// 从游戏日志（Player.log）提取调频链接（参考 zzz-signal-search-export）：
// 1) 日志中直接出现的调频页 URL（…/info 结尾）；2) 定位 ZenlessZoneZero_Data 进 webCaches 兜底
let lastZzzCacheDir = null;
function readZzzUrl() {
  const home = app.getPath('home');
  const vendors = ['miHoYo', 'Cognosphere'];
  const names = ['绝区零', 'ZenlessZoneZero', 'Zenless Zone Zero'];
  const dirs = [];
  vendors.forEach((v) => names.forEach((n) => dirs.push(path.join(home, 'AppData', 'LocalLow', v, n))));
  const custom = getGameLogDir('zzz');
  if (custom) dirs.unshift(custom);
  const logFiles = [];
  dirs.forEach((d) => {
    logFiles.push(path.join(d, 'Player.log'));
    logFiles.push(path.join(d, 'output_log.txt'));
  });
  const existing = logFiles.filter((f) => fs.existsSync(f));
  if (!existing.length) return { error: '未找到绝区零日志文件（Player.log），请先运行一次游戏' };

  for (const logFile of existing) {
    const logText = fs.readFileSync(logFile, 'utf8');
    // 1) 日志里直接记录的调频页 URL
    const direct = logText.match(/https:\/\/[^\s"']+?\/info/g);
    if (direct && direct.length) return { url: direct[direct.length - 1] };
    // 2) 缓存兜底：webCaches{/,/*/}Cache/Cache_Data/data_2
    const m = logText.match(/[A-Z]:[\\/].*?[\\/](?=ZenlessZoneZero_Data)/i);
    if (!m) continue;
    const dataPath = path.join(m[0], 'ZenlessZoneZero_Data');
    const candidates = [];
    const push = (f) => { if (fs.existsSync(f)) candidates.push(f); };
    push(path.join(dataPath, 'webCaches', 'Cache', 'Cache_Data', 'data_2'));
    try {
      fs.readdirSync(path.join(dataPath, 'webCaches')).forEach((sub) =>
        push(path.join(dataPath, 'webCaches', sub, 'Cache', 'Cache_Data', 'data_2')));
    } catch {}
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of candidates) {
      const urls = fs.readFileSync(file, 'utf8').match(/https.+?authkey=.+?end_id=/g);
      if (urls && urls.length) {
        lastZzzCacheDir = path.dirname(path.dirname(file)); // …/webCaches/{版本/}Cache
        return { url: urls[urls.length - 1] };
      }
    }
  }
  return { error: '缓存中未找到调频链接，请先在游戏内打开一次「调频记录」页面' };
}

ipcMain.handle('zzz:copyUrl', () => {
  const found = readZzzUrl();
  if (found.error) return { error: found.error };
  clipboard.writeText(fixAuthkey(found.url));
  return { ok: true };
});

ipcMain.handle('zzz:openCacheDir', () => {
  readZzzUrl();
  if (!lastZzzCacheDir) return { error: '未找到缓存目录，请先运行一次游戏并打开「调频记录」' };
  shell.openPath(lastZzzCacheDir);
  return { ok: true };
});

// 在线拉取（限流策略同原神/崩铁）
// 频段类型（上游 gachaType.json）：2 独家 / 102 独家重映 / 3 音擎 / 103 音擎回响 / 1 常驻 / 5 邦布
const ZZZ_TYPES = GAMES.zzz.fetchTypes;

async function fetchPageZzz(api, retryCount = 5, signal) {
  try {
    const json = await fetchJson(api, signal);
    if (json.retcode !== 0) {
      if (json.message === 'authkey timeout') return { authTimeout: true };
      if (/param|参数|invalid|gacha_type/i.test(json.message || '')) return { invalid: true };
      throw new Error(json.message || 'unknown error'); // 限流等统一走重试
    }
    return json;
  } catch (err) {
    if (signal?.aborted) throw err; // 被新请求中断时不再重试
    if (retryCount > 0) {
      await sleep(5000);
      return fetchPageZzz(api, retryCount - 1, signal);
    }
    throw err;
  }
}

// uid: 当前选中账号；默认读游戏缓存最后链接，prefer='saved'（切换账号后）只用该账号保存链接
ipcMain.handle('zzz:fetch', (e, knownLatest, link, uid, prefer) => zzzFetch(e, knownLatest, link, uid, prefer, true));

async function zzzFetch(e, knownLatest, link, uid, prefer, allowFallback) {
  const ctrl = beginOnlineFetch('zzz');
  const saved = link ? '' : savedLink('zzz', uid);
  let found;
  if (link) found = { url: link, from: 'link' };
  else if (prefer === 'saved') {
    if (!saved) return { error: '该账号暂无保存链接', skip: true };
    found = { url: saved, from: 'saved' };
  } else {
    const c = readZzzUrl();
    found = !c.error ? { url: c.url, from: 'cache' } : saved ? { url: saved, from: 'saved' } : c;
  }
  if (found.error) return { error: found.error };
  const authExpired = () => {
    // 缓存链接失效：回退该账号保存链接重试一次
    if (allowFallback && found.from === 'cache' && saved) return zzzFetch(e, knownLatest, saved, uid, prefer, false);
    if (saved && found.url === saved) forgetLinks('zzz', uid); // 保存链接确认过期：清除，避免每次切换都失败
    return { error: 'authkey 已过期，请重新在游戏内打开「调频记录」后再试' };
  };

  let url;
  try { url = new URL(fixAuthkey(found.url)); } catch { return { error: '链接格式不正确' }; }
  const apiDomain = /webstatic-sea|api-os|hoyoverse\.com/.test(url.host)
    ? 'https://public-operation-nap-sg.hoyoverse.com'
    : 'https://public-operation-nap.mihoyo.com';
  if (!url.searchParams.get('authkey')) return { error: '链接中缺少 authkey' };
  ['page', 'size', 'gacha_type', 'real_gacha_type', 'end_id'].forEach((k) => url.searchParams.delete(k));
  const qs = url.searchParams.toString();

  const byUid = new Map();
  // 已存 id 集合：遇到任意已存 id 即停止翻页（同一接口可能返回多个 gacha_type，如 102/103 重映回响）
  const knownByUid = new Map();
  for (const [uid, ids] of Object.entries(knownLatest || {})) knownByUid.set(uid, new Set(ids.map(String)));
  let total = 0;
  for (const [key, label] of ZZZ_TYPES) {
    let page = 1;
    let endId = '';
    for (;;) {
      if (page % 10 === 0) await sleep(1000); // 每 10 页歇 1s
      const api = `${apiDomain}/common/gacha_record/api/getGachaLog?${qs}&real_gacha_type=${key}&page=${page}&size=20${endId ? `&end_id=${endId}` : ''}`;
      let json;
      try {
        json = await fetchPageZzz(api, 5, ctrl.signal);
      } catch (err) {
        return { error: ctrl.signal.aborted ? '已被新的更新请求替代' : `获取失败：${err.message}` };
      }
      if (json.authTimeout) return authExpired();
      if (json.invalid) break; // 该频段类型不存在，跳过

      const list = json.data?.list || [];
      if (!list.length) break;
      await sleep(300); // 每页固定 0.3s

      const uid = String(list[0].uid);
      if (!byUid.has(uid)) byUid.set(uid, []);
      const bucket = byUid.get(uid);
      const knownSet = knownByUid.get(uid);

      let reached = false;
      const before = bucket.length;
      for (const item of list) {
        if (knownSet && knownSet.has(String(item.id))) { reached = true; break; }
        bucket.push(item);
      }
      total += bucket.length - before;
      e.sender.send('zzz:progress', { label, page, total });

      if (reached) break;
      endId = list[list.length - 1].id;
      page += 1;
    }
  }

  // 拉取成功：按账号保存本次所用链接，下次更新优先使用
  for (const u of byUid.keys()) rememberLink('zzz', u, found.url);
  return { ok: true, uids: [...byUid.entries()].map(([uid, list]) => ({ uid, list })) };
}

// ==================== 鸣潮 ====================
// 机制与其他游戏不同：链接在游戏日志 Client.log（异或加密）中；API 为 POST 查询，
// 每个卡池一次请求返回全部记录（不分页）；卡池类型 1~13（参考 wuwa-gacha-analyzer）

// 解密 Client.log：字节满足 (b & 0x0F) % 2 == 1 时 XOR 0xA5，否则 XOR 0xEF
function decryptWuwaLog(buf) {
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    out[i] = ((b & 0x0F) % 2 === 1) ? (b ^ 0xA5) : (b ^ 0xEF);
  }
  return out.toString('utf8');
}

// 取最后一个含 player_id/record_id 的唤取链接（旧链接在前新链接在后）
function extractWuwaLink(text) {
  const found = text.match(/https[^\s"'<>]*\/aki\/gacha\/index\.html#\/record[^\s"'<>]*/g) || [];
  let latest = null;
  for (const u of found) {
    const clean = u.replace(/[,，;；]+$/, '').trim();
    if (clean.includes('player_id=') && clean.includes('record_id=')) latest = clean;
  }
  return latest;
}

// 游戏目录下的日志候选：Client.log 优先，备份日志按修改时间倒序
function wuwaLogCandidates(dir) {
  const logsDir = path.join(dir, 'Client', 'Saved', 'Logs');
  if (!fs.existsSync(logsDir)) return [];
  const out = [];
  const main = path.join(logsDir, 'Client.log');
  if (fs.existsSync(main)) out.push(main);
  try {
    fs.readdirSync(logsDir)
      .filter((f) => /^Client-backup.*\.log$/i.test(f))
      .sort((a, b) => fs.statSync(path.join(logsDir, b)).mtimeMs - fs.statSync(path.join(logsDir, a)).mtimeMs)
      .forEach((f) => out.push(path.join(logsDir, f)));
  } catch {}
  return out;
}

// 从注册表卸载信息找安装路径（64 位 / 32 位 / 当前用户）
function readWuwaRegistry() {
  const roots = [
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const query = (root) => new Promise((resolve) => {
    execFile('reg', ['query', root, '/s', '/f', 'Wuthering', '/d'],
      { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err || !stdout) return resolve('');
        const m = stdout.match(/InstallPath\s+REG_SZ\s+(.+)/i);
        resolve(m ? m[1].trim() : '');
      });
  });
  return (async () => {
    for (const root of roots) {
      const found = await query(root);
      if (found) return found;
    }
    return '';
  })();
}

// 按固定叶子目录名搜索，父目录任意；Program Files 作为独立起点，整体最多 12 秒
const WUWA_SKIP_DIRS = new Set(['windows', '$recycle.bin', 'system volume information', 'programdata', 'program files', 'program files (x86)', 'node_modules', 'appdata']);
// 扫描失败后 5 分钟内不重复全盘扫描，避免反复触发造成卡顿
const WUWA_SCAN_RETRY_MS = 5 * 60 * 1000;
let wuwaScanCache = { at: 0, dir: '' };
let wuwaScanTask = null;
function wuwaScanRoots() {
  const roots = [];
  for (let c = 67; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':\\';
    if (!fs.existsSync(root)) continue;
    roots.push(root, path.join(root, 'Program Files'), path.join(root, 'Program Files (x86)'));
  }
  return roots;
}
// 异步遍历，避免同步 readdir 阻塞主进程；force 为真时忽略失败缓存（手动查找）
async function scanWuwaGameDir(force = false) {
  if (wuwaScanCache.dir && isWuwaGameDir(wuwaScanCache.dir)) return wuwaScanCache.dir;
  if (!force && !wuwaScanCache.dir && Date.now() - wuwaScanCache.at < WUWA_SCAN_RETRY_MS) return '';
  if (wuwaScanTask) return wuwaScanTask;
  wuwaScanTask = (async () => {
    const deadline = Date.now() + 12000;
    let found = '';
    for (const root of wuwaScanRoots()) {
      found = await scanWuwaTree(root, 0, deadline);
      if (found || Date.now() > deadline) break;
    }
    wuwaScanCache = { at: Date.now(), dir: found };
    return found;
  })();
  try { return await wuwaScanTask; } finally { wuwaScanTask = null; }
}
async function scanWuwaTree(dir, depth, deadline) {
  if (Date.now() > deadline) return '';
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return ''; }
  const next = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const name = e.name.toLowerCase();
    const full = path.join(dir, e.name);
    if (name === WUWA_CLIENT_DIR) {
      if (isWuwaGameDir(full)) return full;
      continue;
    }
    if (WUWA_SKIP_DIRS.has(name)) continue;
    // 疑似启动器/游戏目录优先下探，减少无关分支
    next.push({ full, hint: /wuthering|^mc$|games?|launcher|client/i.test(e.name) ? 1 : 0 });
  }
  if (depth >= 3) return '';
  next.sort((a, b) => b.hint - a.hint);
  for (const d of next.slice(0, 30)) {
    const found = await scanWuwaTree(d.full, depth + 1, deadline);
    if (found) return found;
    if (Date.now() > deadline) return '';
  }
  return '';
}

let lastWuwaLogDir = null;
// 是否为真实鸣潮安装目录（标准结构带 Client 子目录）
function isWuwaInstallDir(dir) {
  try { return fs.statSync(path.join(dir, 'Client')).isDirectory(); } catch { return false; }
}

async function readWuwaUrl(allowScan = true, notify) {
  const dirs = [];
  const push = (d) => { if (d && !dirs.includes(d) && wuwaLogCandidates(d).length) dirs.push(d); };
  const custom = getGameLogDir('wuwa');
  if (custom) push(custom);
  // 未配置、路径不存在、或路径存在但不是游戏目录时才查找；真实游戏目录只是暂无日志则不查找
  const customValid = Boolean(custom) && fs.existsSync(custom) && isWuwaInstallDir(custom);
  const needSearch = !customValid;
  // 配置目录失效或未找到（且无可读日志）：依次查注册表、常见目录、全盘扫描，命中后写回 app.config.json
  if (!dirs.length && allowScan && needSearch) {
    notify?.({ searching: true }); // 查找阶段较长，通知界面暂停 3 秒超时计时并提示用户
    try {
      // 1) 注册表（快速）
      push(await readWuwaRegistry());
      // 2) 常见安装目录
      wuwaInstallCandidates().forEach(push);
      // 3) 全盘扫描（慢速，仅当前面都没命中时）
      if (!dirs.length) push(await scanWuwaGameDir(true));
    } finally {
      notify?.({ searching: false, located: dirs[0] || null });
    }
  }
  if (dirs.length && dirs[0] !== custom && !(custom && wuwaLogCandidates(custom).length)) {
    // 原路径所在盘符离线（外置盘未挂载等）时保留用户设置，避免误覆盖
    const driveOffline = custom && !fs.existsSync(custom) && !pathDriveOnline(custom);
    if (!driveOffline) saveGameLogDir('wuwa', dirs[0]);
  }

  for (const dir of dirs) {
    for (const logFile of wuwaLogCandidates(dir)) {
      const link = extractWuwaLink(decryptWuwaLog(fs.readFileSync(logFile)));
      if (link) { lastWuwaLogDir = path.dirname(logFile); return { url: link }; }
    }
  }
  if (!dirs.length) {
    if (customValid) {
      return { error: '目录中暂未找到日志，请先运行一次游戏并打开「唤取记录」页面' };
    }
    return {
      error: allowScan
        ? '未找到鸣潮游戏目录，请先运行一次游戏'
        : '鸣潮目录未配置或已失效，请手动更新一次以自动查找',
    };
  }
  return { error: '日志中未找到唤取链接，请先在游戏内打开一次「唤取记录」页面' };
}

// POST 查询单个卡池（code 0 为成功）
async function fetchJsonPost(url, body, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// 卡池类型（上游 POOL_NAMES）：1/2 活动 3/4 常驻 5-7 新手系 8/9 新旅 10/11 联动 12/13 忆旅
const WUWA_TYPES = GAMES.wuwa.fetchTypes;

// 鸣潮接口 time 为 Unix 时间戳（秒），统一转为本地时间字符串，与已有记录的 time 格式对齐，保证指纹匹配
function wuwaTimeToStr(t) {
  if (typeof t === 'number') {
    const ms = t > 1e12 ? t : t * 1000; // 兼容秒和毫秒
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return String(t || '');
}

// uid: 当前选中账号；默认读游戏日志最后链接，prefer='saved'（切换账号后）只用该账号保存链接
ipcMain.handle('wuwa:fetch', (ev, knownKeys, link, allowScan, uid, prefer) => wuwaFetch(ev, knownKeys, link, allowScan, uid, prefer, true));

async function wuwaFetch(ev, knownKeys, link, allowScan, uid, prefer, allowFallback) {
  const ctrl = beginOnlineFetch('wuwa');
  const send = (p) => { if (!ev.sender.isDestroyed()) ev.sender.send('wuwa:progress', p); };
  try {
    const saved = link ? '' : savedLink('wuwa', uid);
    let found;
    if (link) found = { url: link, from: 'link' };
    else if (prefer === 'saved') {
      if (!saved) return { error: '该账号暂无保存链接', skip: true };
      found = { url: saved, from: 'saved' };
    } else {
      const c = await readWuwaUrl(allowScan !== false, send);
      found = !c.error ? { url: c.url, from: 'cache' } : saved ? { url: saved, from: 'saved' } : c;
    }
    if (found.error) return { error: found.error };
    const qIdx = found.url.indexOf('?', found.url.indexOf('#'));
    if (qIdx < 0) return { error: '链接格式不正确' };
    const params = new URLSearchParams(found.url.slice(qIdx + 1));
    const playerId = params.get('player_id');
    const recordId = params.get('record_id');
    const cardPoolId = params.get('resources_id');
    const serverId = params.get('svr_id');
    if (!playerId || !recordId || !cardPoolId || !serverId) return { error: '链接参数不完整，请重新打开游戏内唤取记录页' };
    // 优先 svr_area，缺失时按 playerId 规则（1 开头为国际服）
    const area = (params.get('svr_area') || '').toLowerCase();
    const endpoint = (area === 'cn' || (!area && !playerId.startsWith('1')))
      ? 'https://gmserver-api.aki-game2.com/gacha/record/query'
      : 'https://gmserver-api.aki-game2.net/gacha/record/query';
    const languageCode = params.get('lang') || 'zh-Hans';

    // 增量过滤：用「时间|名称|池|类型|星级」指纹匹配已有记录，相同指纹按次数消耗，只保留真正新增；
    // remain 在所有池之间共享，逐池消费，保证 total 始终是累计新增数（与原神等游戏一致）
    const known = (knownKeys && knownKeys[playerId]) || {};
    const remain = {};
    Object.keys(known).forEach((k) => { remain[k] = known[k]; });

    const list = [];   // 全量（用于最后排序生成合成 id）
    const fresh = [];  // 增量过滤后的新增记录
    let anySuccess = false;
    let lastErr = '';
    for (const [type, label] of WUWA_TYPES) {
      if (ctrl.signal.aborted) return { error: '已被新的更新请求替代' };
      try {
        const json = await fetchJsonPost(endpoint, {
          playerId, recordId, cardPoolId, cardPoolType: type, serverId, languageCode,
        }, ctrl.signal);
        if (json.code !== 0) throw new Error(json.message || '请求失败');
        // 响应记录里的 cardPoolType 可能是中文名（如"角色精准调谐"），以请求的类型码为准；
        // time 转为本地时间字符串，与已有记录格式对齐
        const poolList = (json.data || []).map((it) => ({ ...it, time: wuwaTimeToStr(it.time), cardPoolType: type }));
        list.push(...poolList);
        // 逐池过滤，只保留新增；fresh 与 list 中的对象为同一引用，后续生成 id 时自动同步
        for (const it of poolList) {
          const fp = `${it.time}|${it.name}|${it.cardPoolType}|${it.resourceType || ''}|${Number(it.qualityLevel) || 3}`;
          if (remain[fp] > 0) { remain[fp] -= 1; continue; }
          fresh.push(it);
        }
        anySuccess = true;
      } catch (e) {
        if (ctrl.signal.aborted) return { error: '已被新的更新请求替代' };
        lastErr = e.message;
      } // 空池或已下架池会失败，跳过
      // 每池结束后上报累计新增数（与原神翻页后上报 total 语义一致）
      send({ label, page: 1, total: fresh.length });
      await sleep(200);
    }
    if (!anySuccess) {
      // 缓存链接失效：回退该账号保存链接重试一次
      if (allowFallback && found.from === 'cache' && saved) return wuwaFetch(ev, knownKeys, saved, allowScan, uid, prefer, false);
      if (saved && found.url === saved) forgetLinks('wuwa', uid); // 保存链接拉取失败：自动清除，避免每次切换都失败
      return { error: `未能获取到数据，链接可能已过期（约 12 小时有效），请重新获取${lastErr ? `（${lastErr}）` : ''}` };
    }
    if (!list.length) return { error: '链接有效但没有唤取记录' };

    // 接口记录无官方 id：按 时间→名称→池→类型→星级 升序（多级排序保证同秒记录顺序稳定），
    // 再对同（时间|名称|池）组编序号生成合成 id。seq 基于全量列表位置，保证新增记录的 id 与已有记录不冲突。
    list.sort((a, b) => {
      const t = String(a.time).localeCompare(String(b.time));
      if (t !== 0) return t;
      const n = String(a.name).localeCompare(String(b.name));
      if (n !== 0) return n;
      const p = String(a.cardPoolType).localeCompare(String(b.cardPoolType));
      if (p !== 0) return p;
      const r = String(a.resourceType || '').localeCompare(String(b.resourceType || ''));
      if (r !== 0) return r;
      return Number(a.qualityLevel) - Number(b.qualityLevel);
    });
    const seen = new Map();
    list.forEach((it) => {
      const key = `${it.time}|${it.name}|${it.cardPoolType}`;
      const seq = seen.get(key) || 0;
      seen.set(key, seq + 1);
      it.id = `${key}|${seq}`;
    });

    rememberLink('wuwa', playerId, found.url);
    send({ label: '完成', page: 1, total: fresh.length });
    return { ok: true, uids: fresh.length ? [{ uid: playerId, list: fresh }] : [] };
  } catch (e) {
    return { error: '读取失败：' + e.message };
  }
}

// 工作表名/卡池列值 → cardPoolType（兼容上游中文名与数字码）
const WUWA_NAME_TO_TYPE = GAMES.wuwa.nameToType;

// Excel 单元格 → 文本（兼容日期对象与富文本）
function xlsxCellText(cell) {
  const v = cell.value;
  if (v == null) return '';
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
  }
  if (typeof v === 'object' && v.richText) return v.richText.map((t) => t.text).join('').trim();
  return String(v).trim();
}

// 鸣潮 Excel 导入：工作表名为卡池名，另有数字 UID 工作表；合成 id 规则与在线拉取一致
ipcMain.handle('wuwa:importExcel', async () => {
  const r = await dialog.showOpenDialog({
    filters: [{ name: 'Excel 表格', extensions: ['xlsx'] }],
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(r.filePaths[0]);
    const list = [];
    let uid = (path.basename(r.filePaths[0]).match(/\d{6,}/) || [])[0] || '';
    wb.eachSheet((ws) => {
      if (/^\d{6,}$/.test(ws.name)) { uid = ws.name; return; } // UID 工作表（勿动提示页）
      // 表头列定位（名称/时间必需，类型/星级/卡池可选）
      const head = {};
      ws.getRow(1).eachCell((cell, col) => { head[xlsxCellText(cell)] = col; });
      if (!head['名称'] || !head['时间']) return;
      const sheetType = WUWA_NAME_TO_TYPE[ws.name];
      ws.eachRow((row, n) => {
        if (n === 1) return;
        const name = xlsxCellText(row.getCell(head['名称']));
        const time = xlsxCellText(row.getCell(head['时间']));
        if (!name || !time) return;
        // 卡池类型：优先卡池列，回退工作表名
        const raw = head['卡池'] ? xlsxCellText(row.getCell(head['卡池'])) : '';
        let type = WUWA_NAME_TO_TYPE[raw] || (/^(?:[1-9]|1[0-3])$/.test(raw) ? raw : '') || sheetType;
        if (!type) return; // 无法归池的行跳过
        list.push({
          time,
          name,
          resourceType: head['类型'] ? xlsxCellText(row.getCell(head['类型'])) : '',
          qualityLevel: head['星级'] ? Number(xlsxCellText(row.getCell(head['星级']))) || 3 : 3,
          cardPoolType: type,
        });
      });
    });
    if (!list.length) return { error: 'Excel 中没有可识别的唤取记录' };
    if (!uid) return { error: '无法识别 UID（文件名或工作表名应为数字 UID）' };
    // 合成 id 与在线拉取同规则：按 时间→名称→池→类型→星级 升序，对同（时间|名称|池）组编序号
    list.sort((a, b) => {
      const t = String(a.time).localeCompare(String(b.time));
      if (t !== 0) return t;
      const n = String(a.name).localeCompare(String(b.name));
      if (n !== 0) return n;
      const p = String(a.cardPoolType).localeCompare(String(b.cardPoolType));
      if (p !== 0) return p;
      const r = String(a.resourceType || '').localeCompare(String(b.resourceType || ''));
      if (r !== 0) return r;
      return Number(a.qualityLevel) - Number(b.qualityLevel);
    });
    const seen = new Map();
    list.forEach((it) => {
      const key = `${it.time}|${it.name}|${it.cardPoolType}`;
      const seq = seen.get(key) || 0;
      seen.set(key, seq + 1);
      it.id = `${key}|${seq}`;
    });
    return { ok: true, uids: [{ uid, list }] };
  } catch (e) {
    return { error: 'Excel 读取失败：' + e.message };
  }
});

ipcMain.handle('wuwa:copyUrl', async () => {
  try {
    const found = await readWuwaUrl();
    if (found.error) return { error: found.error };
    clipboard.writeText(found.url);
    return { ok: true };
  } catch (e) {
    return { error: '读取失败：' + e.message };
  }
});

ipcMain.handle('wuwa:openCacheDir', async () => {
  if (lastWuwaLogDir) { shell.openPath(lastWuwaLogDir); return { ok: true }; }
  const found = await readWuwaUrl();
  if (found.error) return { error: found.error };
  if (lastWuwaLogDir) { shell.openPath(lastWuwaLogDir); return { ok: true }; }
  return { error: '未找到日志目录' };
});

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

// ---------- 崩铁物品 ID 表（idJson.json）：启动时自动下载更新并重载 ----------
const HSR_IDMAP_URLS = withGhMirrors(
  'https://raw.githubusercontent.com/biuuu/star-rail-warp-export/refs/heads/main/src/idJson.json');
const hsrIdMapFile = () => path.join(dataDir(), 'hsr-idmap.json');
let hsrIdMap = {}; // { lang: { 名称: id } }
async function updateHsrIdMap() {
  try { hsrIdMap = JSON.parse(fs.readFileSync(hsrIdMapFile(), 'utf8')); } catch { hsrIdMap = {}; }
  for (const url of HSR_IDMAP_URLS) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      hsrIdMap = json; // 重载到内存
      fs.writeFileSync(hsrIdMapFile(), JSON.stringify(json));
      console.log('[hsr-idmap] 已从', url, '更新');
      return true;
    } catch {}
  }
  console.warn('[hsr-idmap] 下载失败，使用本地缓存（条数：', Object.keys(hsrIdMap).length, '）');
  return false;
}

// ---------- 绝区零物品 ID 表（idJson.json）：结构与崩铁相同，同样启动时更新 ----------
const ZZZ_IDMAP_URLS = withGhMirrors(
  'https://raw.githubusercontent.com/earthjasonlin/zzz-signal-search-export/refs/heads/main/src/idJson.json');
const zzzIdMapFile = () => path.join(dataDir(), 'zzz-idmap.json');
let zzzIdMap = {};
async function updateZzzIdMap() {
  try { zzzIdMap = JSON.parse(fs.readFileSync(zzzIdMapFile(), 'utf8')); } catch { zzzIdMap = {}; }
  for (const url of ZZZ_IDMAP_URLS) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      zzzIdMap = json;
      fs.writeFileSync(zzzIdMapFile(), JSON.stringify(json));
      console.log('[zzz-idmap] 已从', url, '更新');
      return true;
    } catch {}
  }
  console.warn('[zzz-idmap] 下载失败，使用本地缓存（条数：', Object.keys(zzzIdMap).length, '）');
  return false;
}
// ---------- item_id 字典（api.uigf.org，7 天本地缓存） ----------
async function loadItemIdTable() {
  const file = path.join(dataDir(), 'uigf-dict.json');
  try {
    const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() - cache.time < 7 * 86400000) return cache.table;
  } catch {}
  try {
    const res = await fetch('https://api.uigf.org/dict/genshin/all.json');
    if (!res.ok) return null;
    const all = await res.json();
    const table = all.chs || all['zh-cn'] || Object.values(all)[0] || {};
    fs.writeFileSync(file, JSON.stringify({ time: Date.now(), table }));
    return table;
  } catch {
    return null;
  }
}

// ---------- UIGF v4.1 导出 ----------
ipcMain.handle('uigf:export', async (e, { game = 'genshin', uid, records }) => {
  // item_id 补全：原神用 UIGF 官方字典，崩铁/绝区零用各自 idJson（启动时已下载）
  let table = null;
  if (game === 'hsr' || game === 'zzz') {
    // idJson 结构为 { 'zh-cn': { id: { name } } }，需反转为 名称 → id
    const src = game === 'hsr' ? hsrIdMap : zzzIdMap;
    const lang = src['zh-cn'] || src.chs || {};
    table = {};
    Object.entries(lang).forEach(([id, v]) => { if (v && v.name) table[v.name] = id; });
    if (!Object.keys(table).length) table = null;
  } else if (game === 'genshin') {
    table = await loadItemIdTable();
  }
  if (table) records.forEach((r) => { r.item_id = table[r.name] ? String(table[r.name]) : ''; });

  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const res = await dialog.showSaveDialog({
    title: '导出 UIGF v4.1',
    defaultPath: `UIGF_v4.1_${uid}_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}.json`,
    filters: [{ name: 'UIGF JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return null;

  const prefix = uid.match(/^(\d{1,2})\d{8}$/)?.[1];
  const tz = prefix === '6' ? -5 : prefix === '7' ? 1 : 8;
  const gameKey = GAME_BIZ[game] || 'hk4e';
  const json = {
    info: {
      uid,
      lang: 'zh-cn',
      export_time: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
      export_timestamp: Math.round(Date.now() / 1000),
      export_app: 'XuanLuo Gacha Export Hub',
      export_app_version: app.getVersion(),
      version: 'v4.1',
      region_time_zone: tz,
    },
    [gameKey]: [{ uid, timezone: tz, lang: 'zh-cn', list: records }],
  };
  fs.writeFileSync(res.filePath, JSON.stringify(json, null, 2));
  return { file: res.filePath };
});

// ---------- Excel 导出 ----------
const EXCEL_FILE_NAME = { genshin: '原神祈愿记录', hsr: '崩铁跃迁记录', zzz: '绝区零调频记录', wuwa: '鸣潮唤取记录' };
ipcMain.handle('excel:export', async (e, { game = 'genshin', uid, pools }) => {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const res = await dialog.showSaveDialog({
    title: '导出 Excel',
    defaultPath: path.join(app.getPath('downloads'), `${EXCEL_FILE_NAME[game] || '抽卡记录'}_${uid}_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.xlsx`),
    filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
  });
  if (res.canceled || !res.filePath) return null;

  const workbook = new ExcelJS.Workbook();
  const rankColor = { 3: 'ff8e8e8e', 4: 'ffa256e1', 5: 'ffbd6932' };
  const thin = { style: 'thin', color: { argb: 'ffc4c2bf' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };

  for (const pool of pools) {
    if (!pool.list.length) continue;
    const sheet = workbook.addWorksheet(pool.label, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: '时间', key: 'time', width: 20 },
      { header: '名称', key: 'name', width: 16 },
      { header: '类别', key: 'type', width: 8 },
      { header: '星级', key: 'rank', width: 6 },
      { header: '总次数', key: 'total', width: 8 },
      { header: '保底内', key: 'pity', width: 8 },
      { header: '备注', key: 'remark', width: 14 },
    ];
    // 表头样式
    'ABCDEFG'.split('').forEach((c) => {
      const cell = sheet.getCell(`${c}1`);
      cell.border = border;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'ffdbd7d3' } };
      cell.font = { color: { argb: 'ff757575' }, bold: true };
    });
    // 数据行：累计总次数 + 保底内计数（出 5★ 清零）
    let total = 0, pity = 0;
    const remarkMap = GAMES[game].remarks || {};
    pool.list.forEach((r) => {
      total += 1; pity += 1;
      const row = { time: r.time, name: r.name, type: r.type, rank: r.rank, total, pity, remark: remarkMap[r.gt] || '' };
      if (r.rank === 5) pity = 0;
      const added = sheet.addRow(row);
      added.eachCell((cell) => {
        cell.border = border;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'ffebebeb' } };
        cell.font = { color: { argb: rankColor[r.rank] || 'ff8e8e8e' }, bold: r.rank !== 3 };
      });
    });
  }

  await workbook.xlsx.writeFile(res.filePath);
  return { file: res.filePath };
});

// ---------- 批量导出 / 导入（本工具自有格式） ----------
const BATCH_FORMAT = 'xle-batch-v1';

ipcMain.handle('data:batchExport', async (e, accounts) => {
  // accounts: { genshin: [...], hsr: [...], ... }，只导出有数据的游戏
  const out = { accounts: {} };
  let totalAcc = 0, totalRec = 0;
  for (const [game, list] of Object.entries(accounts || {})) {
    if (Array.isArray(list) && list.length) {
      out.accounts[game] = list.map((a) => ({
        uid: a.uid,
        remark: a.remark || '',
        updatedAt: a.updatedAt || 0,
        records: Array.isArray(a.records) ? a.records : [],
      }));
      totalAcc += list.length;
      list.forEach((a) => { totalRec += (a.records || []).length; });
    }
  }
  if (!totalAcc) return { error: '暂无账号数据可导出' };

  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const res = await dialog.showSaveDialog({
    title: '批量导出全部数据',
    defaultPath: `XuanLuoGacha_Backup_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}.json`,
    filters: [{ name: '璇洛抽卡备份', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return null;

  const json = {
    info: {
      app: 'XuanLuo Gacha Export Hub',
      app_version: app.getVersion(),
      format: BATCH_FORMAT,
      export_time: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
      accounts: totalAcc,
      records: totalRec,
    },
    ...out,
  };
  fs.writeFileSync(res.filePath, JSON.stringify(json, null, 2), 'utf8');
  return { file: res.filePath, accounts: totalAcc, records: totalRec };
});

ipcMain.handle('data:batchImport', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择璇洛抽卡备份文件',
    filters: [{ name: '璇洛抽卡备份', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;

  const file = res.filePaths[0];
  let json;
  try {
    const text = fs.readFileSync(file, 'utf8');
    json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { error: '文件不是有效的 JSON' };
  }

  if (!json || json.info?.format !== BATCH_FORMAT) {
    return { error: '文件格式不匹配，仅支持本工具导出的备份文件' };
  }
  if (!json.accounts || typeof json.accounts !== 'object') {
    return { error: '备份文件缺少账号数据' };
  }

  // 校验并规范化每个账号
  const validGames = new Set(['genshin', 'hsr', 'zzz', 'wuwa']);
  const accounts = {};
  let totalAcc = 0, totalRec = 0;
  for (const [game, list] of Object.entries(json.accounts)) {
    if (!validGames.has(game) || !Array.isArray(list)) continue;
    const arr = [];
    for (const a of list) {
      if (!a || !a.uid || !Array.isArray(a.records)) continue;
      const uid = String(a.uid);
      if (!isSafeUid(uid)) continue; // uid 会被用作文件名，异常 uid 直接跳过
      arr.push({
        uid,
        remark: typeof a.remark === 'string' ? a.remark : '',
        updatedAt: Number(a.updatedAt) || 0,
        records: a.records,
      });
      totalAcc += 1;
      totalRec += a.records.length;
    }
    if (arr.length) accounts[game] = arr;
  }
  if (!totalAcc) return { error: '备份文件中没有有效账号' };

  return { ok: true, file, accounts, totalAcc, totalRec };
});

// MiniGetGachaLink 生成的 gacha-links.json 批量链接导入
ipcMain.handle('data:batchLinkImport', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择 MiniGetGachaLink 链接文件',
    filters: [{ name: '抽卡链接 JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;

  const file = res.filePaths[0];
  let json;
  try {
    const text = fs.readFileSync(file, 'utf8');
    json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { error: '文件不是有效的 JSON' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { error: '文件格式不匹配，请选择 MiniGetGachaLink 生成的 gacha-links.json' };
  }

  const links = {};
  for (const game of ['genshin', 'hsr', 'zzz', 'wuwa']) {
    const value = json[game];
    if (typeof value !== 'string' || !value.trim()) continue;
    const link = value.trim();
    try {
      const parsed = new URL(link);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error();
    } catch {
      return { error: `${game} 的链接格式无效` };
    }
    links[game] = link;
  }
  if (!Object.keys(links).length) {
    return { error: '文件中没有可导入的游戏链接，请选择 MiniGetGachaLink 生成的 gacha-links.json' };
  }
  return { ok: true, file, links };
});

// ---------- 自动更新（GitHub Releases + 镜像前缀代理） ----------
const GH_RELEASE_BASE = 'https://github.com/XLoDream/XuanLuo-Gacha-Export-Hub/releases/latest/download';
// 镜像只做前缀代理：https://镜像/https://github.com/...
const UPDATE_SOURCES = [
  { name: 'ghfast.top', url: `https://ghfast.top/${GH_RELEASE_BASE}` },
  { name: 'cdn.gh-proxy.com', url: `https://cdn.gh-proxy.com/${GH_RELEASE_BASE}` },
  { name: 'gh.ddlc.top', url: `https://gh.ddlc.top/${GH_RELEASE_BASE}` },
  { name: 'gh-proxy.com', url: `https://gh-proxy.com/${GH_RELEASE_BASE}` },
  { name: 'ghproxy.felicity.land', url: `https://ghproxy.felicity.land/${GH_RELEASE_BASE}` },
  { name: 'gh.llkk.cc', url: `https://gh.llkk.cc/${GH_RELEASE_BASE}` },
  { name: 'GitHub 直连', url: GH_RELEASE_BASE },
];

let sourceIndex = 0;
let probingUpdate = false;
let startingDownload = false;
let downloadingUpdate = false;
let downloadedVersion = null;

function sourceList() {
  return UPDATE_SOURCES.map((s, i) => ({ index: i, name: s.name }));
}

function sendUpdateEvent(type, payload = {}) {
  const win = BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) win.webContents.send('update:event', { type, ...payload });
}

function useUpdateSource(i) {
  sourceIndex = i;
  autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_SOURCES[i].url });
  console.log(`[autoUpdate] 使用源：${UPDATE_SOURCES[i].name}`);
}

// 从当前源起依次尝试，每个源最多 2 次（llkk 偶发超时）
async function checkForUpdatesWithFallback() {
  let lastError = null;
  probingUpdate = true;
  try {
    for (let i = sourceIndex; i < UPDATE_SOURCES.length; i++) {
      useUpdateSource(i);
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          return await autoUpdater.checkForUpdates();
        } catch (e) {
          lastError = e;
          console.warn(`[autoUpdate] ${UPDATE_SOURCES[i].name} 第 ${attempt} 次失败：${e?.message || e}`);
          if (attempt < 2) await new Promise((r) => setTimeout(r, 1200));
        }
      }
    }
  } finally {
    probingUpdate = false;
  }
  throw lastError || new Error('所有更新源均不可用');
}

ipcMain.handle('app:checkUpdate', async () => {
  if (!app.isPackaged) return { status: 'dev', current: app.getVersion() };
  try {
    sourceIndex = 0;
    const res = await checkForUpdatesWithFallback();
    const latest = res?.updateInfo?.version || null;
    const notes = res?.updateInfo?.releaseNotes || '';
    return {
      status: 'ok',
      current: app.getVersion(),
      latest,
      notes,
      downloaded: !!latest && downloadedVersion === latest,
      sources: sourceList(),
    };
  } catch (e) {
    return { status: 'error', error: e?.message || String(e), sources: sourceList() };
  }
});

// 只允许 https 外链，交给系统默认浏览器
ipcMain.handle('shell:openExternal', (e, url) => {
  let target;
  try { target = new URL(url); } catch { return { ok: false }; }
  if (target.protocol !== 'https:') return { ok: false };
  return shell.openExternal(target.href).then(() => ({ ok: true })).catch(() => ({ ok: false }));
});

// 从用户选定的源开始下载，失败则自动回退到后续源
async function downloadFromSource(startIdx) {
  let lastError = null;
  startingDownload = true;
  try {
    for (let i = startIdx; i < UPDATE_SOURCES.length; i++) {
      useUpdateSource(i);
      sendUpdateEvent('source', { name: UPDATE_SOURCES[i].name });
      try {
        const res = await autoUpdater.checkForUpdates();
        if (!res?.updateInfo) throw new Error('该源未返回更新信息');
        downloadingUpdate = true;
        await autoUpdater.downloadUpdate();
        return { ok: true, source: UPDATE_SOURCES[i].name };
      } catch (e) {
        downloadingUpdate = false;
        lastError = e;
        console.warn(`[autoUpdate] 下载源 ${UPDATE_SOURCES[i].name} 失败：${e?.message || e}`);
      }
    }
  } finally {
    startingDownload = false;
    downloadingUpdate = false;
  }
  throw lastError || new Error('所有下载源均失败');
}

ipcMain.handle('update:start', async (e, idx) => {
  if (!app.isPackaged) return { ok: false, error: '开发环境不支持更新' };
  const start = Number.isInteger(idx) ? Math.max(0, Math.min(idx, UPDATE_SOURCES.length - 1)) : 0;
  try {
    return await downloadFromSource(start);
  } catch (err) {
    sendUpdateEvent('error', { message: err?.message || String(err) });
    return { ok: false, error: err?.message || String(err) };
  }
});

function setupAutoUpdate(win) {
  if (!app.isPackaged) return; // 开发环境无 latest.yml，跳过

  autoUpdater.autoDownload = false; // 由用户确认并选择源后再下载
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info) => {
    if (startingDownload) return; // 选源重检时不再弹询问
    downloadingUpdate = false;
    sendUpdateEvent('available', { version: info.version, notes: info.releaseNotes || '', sources: sourceList() });
  });
  autoUpdater.on('update-not-available', () => { downloadingUpdate = false; });
  autoUpdater.on('download-progress', (p) => sendUpdateEvent('progress', { percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => {
    downloadingUpdate = false;
    downloadedVersion = info.version;
    sendUpdateEvent('downloaded', { version: info.version });
    // 下载完成即自动重启安装
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 1200);
  });

  autoUpdater.on('error', (err) => {
    if (probingUpdate || startingDownload) return; // 由回退逻辑处理
    downloadingUpdate = false;
    sendUpdateEvent('error', { message: err?.message || String(err) });
  });

  // 等页面脚本就绪再检查，避免事件早于渲染进程的监听器
  win.webContents.once('did-finish-load', () => {
    sourceIndex = 0;
    checkForUpdatesWithFallback().catch((e) => sendUpdateEvent('error', { message: e?.message || String(e) }));
  });
}

app.whenReady().then(() => {
  updateHsrIdMap(); // 启动后自动下载更新崩铁物品 ID 表并重载（不阻塞窗口）
  updateZzzIdMap(); // 同上：绝区零物品 ID 表
  createWindow();
  setupAutoUpdate(BrowserWindow.getAllWindows()[0]);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
