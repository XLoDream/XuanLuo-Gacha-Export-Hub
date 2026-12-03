const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const { autoUpdater } = require('electron-updater');

const shared = require('./main/shared');
const {
  GAMES, dataDir, readConfig, writeConfig, DEFAULT_SETTINGS, LINK_TTL_MS,
  savedLink, forgetLinks, currentLogDir, saveGameLogDir, detectLogDir, withGhMirrors,
} = shared;
const genshin = require('./main/genshin');
const hsr = require('./main/hsr');
const zzz = require('./main/zzz');
const wuwa = require('./main/wuwa');

genshin.register();
hsr.register();
zzz.register();
wuwa.register();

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
  if (!detected && game === 'wuwa') detected = await wuwa.scanWuwaGameDir(true);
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
