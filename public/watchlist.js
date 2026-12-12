// FinHOT 自选（Watchlist）前端助手（Step 8.6.7）—— 经典脚本，挂 window.FinWatch。
//
// 【职责】把「关注列表」的读写从浏览器 localStorage 迁移到后端 /api/watchlist。
// - fetchList()              读取后端关注列表（后端是唯一数据源）
// - add/remove(type, id)     增删（失败会 throw，调用方必须处理 → 不假装保存成功）
// - bulk(list)               整体覆盖（用于一次性迁移）
// - migrateIfNeeded()        旧 localStorage 数据一次性显式迁移
//
// 【迁移约定】仅当「后端为空 且 本地非空」时才导入；导入成功后才清除 localStorage，
// 失败则原样保留本地数据（绝不静默丢弃用户数据）。
// 【不暴露内部细节】错误只带 message / status，不含堆栈或路径。
(function () {
  var KEY = 'finhot_watch';
  var DEFAULT = { companies: [], industries: [] };

  function readLocal() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return { companies: [], industries: [] };
      var p = JSON.parse(raw);
      return {
        companies: Array.isArray(p && p.companies) ? p.companies.slice() : [],
        industries: Array.isArray(p && p.industries) ? p.industries.slice() : [],
      };
    } catch (e) {
      return { companies: [], industries: [] };
    }
  }

  async function send(method, path, body) {
    var r = await fetch('/api/' + path, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var j = {};
    try { j = await r.json(); } catch (e) { j = {}; }
    if (!r.ok || j.error) {
      var err = new Error(j.error || ('http_' + r.status));
      err.status = r.status;
      err.payload = j;
      throw err;
    }
    return j;
  }

  async function fetchList() {
    var j = await send('GET', 'watchlist');
    return {
      companies: Array.isArray(j.companies) ? j.companies : [],
      industries: Array.isArray(j.industries) ? j.industries : [],
      updatedAt: j.updatedAt || null,
    };
  }

  function add(type, id) { return send('POST', 'watchlist/' + type, { id: id }); }
  function remove(type, id) { return send('DELETE', 'watchlist/' + type, { id: id }); }
  function bulk(list) { return send('POST', 'watchlist', list); }

  // 一次性迁移：后端为空 + 本地非空 → 导入后端；成功后清除本地；失败保留本地。
  async function migrateIfNeeded() {
    var local = readLocal();
    var localCount = local.companies.length + local.industries.length;
    if (localCount === 0) return { migrated: false, reason: 'local_empty', count: 0 };
    var cur = await fetchList();
    var backendCount = cur.companies.length + cur.industries.length;
    if (backendCount > 0) return { migrated: false, reason: 'backend_not_empty', count: 0 };
    await bulk({ companies: local.companies, industries: local.industries });
    localStorage.removeItem(KEY); // 仅在导入成功后清除，避免刷新后重复导入
    return { migrated: true, reason: null, count: localCount };
  }

  window.FinWatch = {
    KEY: KEY,
    DEFAULT: DEFAULT,
    readLocal: readLocal,
    fetchList: fetchList,
    add: add,
    remove: remove,
    bulk: bulk,
    migrateIfNeeded: migrateIfNeeded,
  };
})();
