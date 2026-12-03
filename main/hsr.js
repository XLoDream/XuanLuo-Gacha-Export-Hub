// 崩坏：星穹铁道：日志链接提取与在线获取
const { app, ipcMain, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  GAMES, getGameLogDir, fixAuthkey, beginOnlineFetch, savedLink, forgetLinks, rememberLink, sleep, fetchPage,
} = require('./shared');

// 纯检测逻辑（不读写缓存）
function detectLogDir() {
  const home = app.getPath('home');
  const candidates = [
    path.join(home, 'AppData', 'LocalLow', 'miHoYo', '崩坏：星穹铁道'),
    path.join(home, 'AppData', 'LocalLow', 'Cognosphere', 'Star Rail'),
  ];
  return candidates.find((d) => fs.existsSync(path.join(d, 'Player.log'))) || '';
}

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

// 在线拉取（参考 star-rail-warp-export：0.3s/页、每 10 页歇 1s、失败 5s 重试 5 次）
// 21/22 = 联动跃迁，使用独立接口 getLdGachaLog
const HSR_TYPES = GAMES.hsr.fetchTypes;

// uid: 当前选中账号；默认读游戏缓存最后链接，prefer='saved'（切换账号后）只用该账号保存链接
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

function register() {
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

  ipcMain.handle('hsr:fetch', (e, knownLatest, link, uid, prefer) => hsrFetch(e, knownLatest, link, uid, prefer, true));
}

module.exports = { register, detectLogDir };
