// ============================================================================
// Step 8.6.8：Personal Digest 运行状态 —— 前端助手（经典脚本，无构建步骤）
//
// 【职责】只做「取数 + 渲染字符串」，不含业务逻辑、不轮询、不新增自动化能力。
//   · fetchDigestStatus(fetchImpl, limit)  —— 取调度状态 + 最近运行记录
//   · renderDigestSection(model)           —— 产出 HTML 片段（供自动化页插入）
//
// 【诚实性原则】
//   - 请求失败 → 抛错（模型里带 error），**绝不**渲染成「空历史」或「成功」；
//   - runs === null（后端存储损坏）→ 显示「运行记录不可用」，不是「暂无记录」；
//   - runs === [] → 才显示真实空状态「暂无运行记录」；
//   - 时间统一按 Asia/Shanghai 展示，并明确标注时区。
// ============================================================================
(function (global) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // UTC 存储 → Asia/Shanghai 展示（与 app.js 的 fmtShanghai 同策略：Intl 显式时区）
  function fmtShanghai(s) {
    if (!s) return '-';
    const d = new Date(s);
    if (isNaN(d.getTime())) return esc(String(s));
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d);
  }

  // 状态 → CSS 类（复用 app.css 已有的 .status.*，不新增样式）
  function statusClass(s) {
    return ({
      SUCCESS: 'success',
      NO_PERSONALIZATION_DATA: 'paused',
      DAILY_REPORT_NOT_FOUND: 'failed',
      ALREADY_RUNNING: 'running',
      BUILD_ERROR: 'failed',
      SAVE_FAILED: 'failed',
      DIGEST_STORE_UNAVAILABLE: 'failed',
      WATCHLIST_UNAVAILABLE: 'failed',
      GENERATION_ERROR: 'failed',
      RUNNING: 'running',
      INTERRUPTED: 'failed',
    }[s] || 'idle');
  }

  function statusLabel(s) {
    return ({
      SUCCESS: '成功',
      NO_PERSONALIZATION_DATA: '无个性化数据',
      DAILY_REPORT_NOT_FOUND: '当日日报缺失',
      ALREADY_RUNNING: '已在运行中',
      BUILD_ERROR: '生成异常',
      SAVE_FAILED: '保存失败',
      DIGEST_STORE_UNAVAILABLE: '摘要存储不可用',
      WATCHLIST_UNAVAILABLE: '自选读取失败',
      GENERATION_ERROR: '执行异常',
      RUNNING: '运行中',
      INTERRUPTED: '异常中断',
    }[s] || (s ? String(s) : '未知'));
  }

  function triggerLabel(t) {
    return ({ SCHEDULED: '定时', STARTUP_CATCHUP: '启动补跑', MANUAL: '手动' }[t] || (t ? String(t) : '-'));
  }

  /**
   * 取 Digest 状态 + 最近运行记录。
   *
   * Step 8.6.10【故障隔离】：状态请求与历史请求**独立**取数、独立降级 ——
   *   - 状态请求失败            → error   （整块降级，绝不伪装成空历史）
   *   - 历史请求失败            → runsError（状态卡照常显示，仅历史区显示不可用）
   * 历史「不可用」与「确实为空」绝不混为一谈：
   *   runs === null / runsError → 不可用；runs === [] → 暂无记录。
   *
   * @param {function} fetchImpl 注入的 fetch（默认全局 fetch），便于测试
   * @param {number} limit 运行记录条数
   * @returns {Promise<{status:object|null, runs:Array|null, error:string|null, runsError:string|null}>}
   */
  async function fetchDigestStatus(fetchImpl, limit) {
    const f = typeof fetchImpl === 'function'
      ? fetchImpl
      : (global && typeof global.fetch === 'function' ? global.fetch : null);
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
    if (typeof f !== 'function') throw new Error('fetch_unavailable');
    let status = null;
    let runs = null;
    let error = null;
    let runsError = null;

    // ① 状态（调度状态 + 当日摘要）—— 失败即整块不可用
    try {
      const rs = await f(`/api/admin/digest?limit=${n}`);
      if (!rs.ok) {
        const b = await rs.json().catch(() => ({}));
        throw new Error(b && (b.error || b.reason) ? String(b.error || b.reason) : 'digest_status_unavailable');
      }
      status = await rs.json();
    } catch (e) {
      error = String((e && e.message) || e || 'digest_status_unavailable');
      return { status, runs, error, runsError };
    }

    // ② 运行历史 —— 失败只影响历史区，状态卡继续展示
    try {
      const rr = await f(`/api/admin/digest/runs?limit=${n}`);
      if (!rr.ok) {
        const b = await rr.json().catch(() => ({}));
        throw new Error(b && (b.error || b.reason) ? String(b.error || b.reason) : 'digest_run_store_unavailable');
      }
      const rj = await rr.json();
      runs = Array.isArray(rj && rj.items) ? rj.items : (Array.isArray(status && status.runs) ? status.runs : null);
    } catch (e) {
      runsError = String((e && e.message) || e || 'digest_run_store_unavailable');
      runs = null;
    }
    return { status, runs, error, runsError };
  }

  // 单条运行记录 → 表格行
  function runRow(r) {
    const st = r && r.status;
    const preserved = r && r.preservedExistingSuccess === true;
    const attempts = (r && r.attempts != null) ? r.attempts : '-';
    const err = r && r.error ? esc(r.error) : '';
    return `
    <tr>
      <td>${esc(r && r.runId ? String(r.runId).slice(-12) : '-')}</td>
      <td>${esc(r && r.date ? r.date : '-')}</td>
      <td><span class="status ${statusClass(st)}">${esc(statusLabel(st))}</span></td>
      <td>${esc(triggerLabel(r && r.trigger))}</td>
      <td>${fmtShanghai(r && r.startedAt)}</td>
      <td>${fmtShanghai(r && r.finishedAt)}</td>
      <td>${(r && r.durationMs != null) ? r.durationMs : '-'}ms</td>
      <td>${esc(attempts)}</td>
      <td>${esc(r && r.digestStatus ? r.digestStatus : '-')}${preserved ? ' <b>(保留已有成功)</b>' : ''}</td>
      <td class="err">${err}</td>
    </tr>`;
  }

  /**
   * 渲染 Digest 状态区块。
   * @param {{status:object|null, runs:Array|null, error:string|null, runsError:string|null}} model
   * @returns {string} HTML 片段
   */
  function renderDigestSection(model) {
    const m = model || {};
    const error = m.error;                 // 状态请求失败 → 整块降级
    const runsError = m.runsError || null; // 仅历史请求失败 → 状态卡照常显示
    const status = m.status || null;
    const runs = m.runs === undefined ? (status ? status.runs : null) : m.runs;
    const sch = (status && status.scheduler) || {};

    if (error) {
      // 请求失败 ≠ 空历史：明确显示加载错误
      return `
    <h2><span class="bar"></span>个人摘要（Personal Digest）</h2>
    <div class="card">
      <div class="sub">Digest 运行状态加载失败：<span class="err">${esc(error)}</span></div>
    </div>`;
    }

    const running = sch.running === true;
    const inFlight = sch.isRunning === true;
    const lastRun = status && status.lastRun ? status.lastRun : null;
    const lastRunSource = (status && status.lastRunSource) || 'none';
    const store = (status && status.store) || {};
    const latest = (status && status.latestDigest) || null;
    // Step 8.6.10：摘要「存储不可用」与「当日无摘要」严格区分（绝不把损坏显示成暂无摘要）
    const digestStore = (status && status.digestStore) || {};
    const digestText = digestStore.corrupt
      ? '<span class="err">摘要存储不可用（不可读取，且不会被自动覆盖/重建）</span>'
      : (latest ? esc(latest.status) : '<span class="muted">无</span>');

    let body;
    if (runsError) {
      // 历史请求失败：状态卡仍在，历史区明确「不可用 + 稳定错误码」，绝不冒充空历史
      body = `<tr><td colspan="10" class="muted">运行历史不可用（<span class="err">${esc(runsError)}</span>），并非「暂无记录」</td></tr>`;
    } else if (runs === null) {
      body = '<tr><td colspan="10" class="muted">运行记录不可用（存储损坏或被占用），并非「暂无记录」</td></tr>';
    } else if (!runs.length) {
      body = '<tr><td colspan="10" class="muted">暂无运行记录</td></tr>';
    } else {
      body = runs.map(runRow).join('');
    }

    const restored = lastRunSource === 'persisted';
    return `
    <h2><span class="bar"></span>个人摘要（Personal Digest）</h2>
    <div class="card">
      <div class="row" style="gap:18px;align-items:center;flex-wrap:wrap">
        <div class="metric"><span class="l">摘要调度</span><span class="n ${running ? 'up' : 'down'}">${running ? '已启动' : '未启动'}</span></div>
        <div class="metric"><span class="l">周期</span><span class="n" style="font-size:15px">${esc(sch.schedule || '-')} ${esc(sch.timezone || 'Asia/Shanghai')}</span></div>
        <div class="metric"><span class="l">下次执行（北京）</span><span class="n" style="font-size:15px">${fmtShanghai(sch.nextRunAt)}</span></div>
        <div class="metric"><span class="l">上次执行（北京）</span><span class="n" style="font-size:15px">${fmtShanghai(sch.lastRunAt || (lastRun && lastRun.startedAt))}</span></div>
        <div class="metric"><span class="l">执行中</span><span class="n ${inFlight ? 'up' : ''}" style="font-size:15px">${inFlight ? '是' : '否'}</span></div>
        <div class="metric"><span class="l">上次结果</span><span class="n" style="font-size:15px"><span class="status ${statusClass(lastRun && lastRun.status)}">${esc(statusLabel(lastRun && lastRun.status))}</span></span></div>
        <div class="metric"><span class="l">上次触发</span><span class="n" style="font-size:15px">${esc(triggerLabel(lastRun && lastRun.trigger))}</span></div>
        <div class="metric"><span class="l">当日摘要</span><span class="n" style="font-size:15px">${digestText}</span></div>
      </div>
      <div class="sub" style="margin-top:8px">
        最近一次运行 ${esc(lastRun && lastRun.runId ? String(lastRun.runId) : '-')}
        ${restored ? '　·　<b>来源：持久化历史（进程重启后恢复，不代表调度器正在运行）</b>' : (lastRunSource === 'memory' ? '　·　来源：本次进程内存' : '　·　来源：无记录')}
        ${lastRun && lastRun.attempts != null ? `　·　日报探测 ${esc(lastRun.attempts)} 次` : ''}
        ${lastRun && lastRun.preservedExistingSuccess === true ? '　·　<b>已保留已有成功摘要（未被降级覆盖）</b>' : ''}
        ${store.corrupt ? '　·　<span class="err">运行记录存储损坏，历史不可用</span>' : ''}
        ${digestStore.corrupt ? '　·　<span class="err">摘要存储损坏，当日摘要不可读（未覆盖、未重建）</span>' : ''}
        ${sch.lastRunLogError ? `　·　<span class="err">运行记录写入失败：${esc(sch.lastRunLogError)}</span>` : ''}
      </div>
    </div>
    <div class="card" style="overflow-x:auto;margin-top:12px">
      <table>
        <thead><tr><th>Run</th><th>业务日期</th><th>状态</th><th>触发</th><th>开始（北京）</th><th>结束（北京）</th><th>耗时</th><th>日报探测</th><th>摘要状态</th><th>错误码</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
  }

  global.FinDigestStatus = { fetchDigestStatus, renderDigestSection, fmtShanghai, statusClass, statusLabel, triggerLabel };
})(typeof window !== 'undefined' ? window : globalThis);
