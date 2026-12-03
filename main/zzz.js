// 绝区零：日志链接提取与在线获取
const { app, ipcMain, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  GAMES, getGameLogDir, fetchJson, fixAuthkey, beginOnlineFetch, savedLink, forgetLinks, rememberLink, sleep,
} = require('./shared');

// 纯检测逻辑（不读写缓存）
function detectLogDir() {
  const home = app.getPath('home');
  const vendors = ['miHoYo', 'Cognosphere'];
  const names = ['绝区零', 'ZenlessZoneZero', 'Zenless Zone Zero'];
  const candidates = [];
  vendors.forEach((v) => names.forEach((n) => candidates.push(path.join(home, 'AppData', 'LocalLow', v, n))));
  return candidates.find((d) => fs.existsSync(path.join(d, 'Player.log')) || fs.existsSync(path.join(d, 'output_log.txt'))) || '';
}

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

function register() {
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

  ipcMain.handle('zzz:fetch', (e, knownLatest, link, uid, prefer) => zzzFetch(e, knownLatest, link, uid, prefer, true));
}

module.exports = { register, detectLogDir };
