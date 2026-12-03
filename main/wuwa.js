// 鸣潮：日志链接提取（Client.log 异或加密）、目录查找与在线获取
// 机制与其他游戏不同：链接在游戏日志 Client.log（异或加密）中；API 为 POST 查询，
// 每个卡池一次请求返回全部记录（不分页）；卡池类型 1~13（参考 wuwa-gacha-analyzer）
const { ipcMain, clipboard, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const ExcelJS = require('exceljs');
const { execFile } = require('child_process');
const {
  GAMES, getGameLogDir, saveGameLogDir, beginOnlineFetch, savedLink, forgetLinks, rememberLink, sleep,
} = require('./shared');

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

// 纯检测逻辑（不读写缓存，只做低成本的常见目录检测，全盘扫描交给更新流程异步执行）
function detectLogDir() {
  const cached = wuwaScanCache.dir && isWuwaGameDir(wuwaScanCache.dir) ? wuwaScanCache.dir : '';
  return wuwaInstallCandidates().find(isWuwaGameDir) || cached;
}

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

function register() {
  // uid: 当前选中账号；默认读游戏日志最后链接，prefer='saved'（切换账号后）只用该账号保存链接
  ipcMain.handle('wuwa:fetch', (ev, knownKeys, link, allowScan, uid, prefer) => wuwaFetch(ev, knownKeys, link, allowScan, uid, prefer, true));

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
}

module.exports = { register, detectLogDir, scanWuwaGameDir };
