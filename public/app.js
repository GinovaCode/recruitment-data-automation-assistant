'use strict';

// 前端：只负责交互与渲染，业务规则（谁能做什么、额度够不够、字段合不合法）全部交给服务端。
// v1 的主要问题是在前端拉全量数据自己算统计、自己拼 SQL 式过滤，数据一多就不可用。

const STAGE_ORDER = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职', '已拒绝', '已放弃'];

const SAMPLE_TEXT = `HR-李雯 09:14
早，各位
HR-李雯 09:15
张三那个前端岗简历筛选过了，约了周四上午10点初面
面试官-王工 09:16
收到，我这边没问题
HR-李雯 10:40
王五（后端开发）刚复试完
HR-李雯 10:41
技术总监反馈不错，可以推进到终面
HR-李雯 11:20
刘芳 产品经理那个候选人，薪资没谈拢，她自己放弃了
HR-李雯 15:02
陈晨数据分析岗初面通过了，本周安排复试`;

const SAMPLE_TEXT_DOC = `招聘进度跟踪表（更新至本周）

岗位：前端开发工程师
候选人：张三
当前阶段：初面
面试官：王工
下一步：周四上午10点初面

岗位：后端开发工程师
候选人：王五
当前阶段：终面
面试官：技术总监-陈总

岗位：产品经理
候选人：刘芳
当前阶段：已放弃
负责HR：李雯`;

const state = {
  user: null,
  quota: null,
  aiConfigured: true,
  pendingRecords: [],
  pendingResume: null,
  currentFile: null,
  records: { page: 1, pages: 1, selected: new Set() },
  resumes: { page: 1, pages: 1 },
  charts: { funnel: null, position: null, edu: null, resumePosition: null },
};

// ---------------- 通用工具 ----------------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(message, kind = 'ok') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.add('hidden'), 4000);
}

function setStatus(el, message, kind = '') {
  el.textContent = message || '';
  el.className = kind ? `status ${kind}` : 'status';
}

// 统一请求封装：自动带 cookie、统一解析错误结构（后端永远返回 {error:{code,message,details}}）
async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
    ...options,
  });

  if (res.status === 401) {
    window.location.replace('/login.html');
    throw new Error('登录状态已失效');
  }

  let payload = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (_) {
      payload = null;
    }
  }

  if (!res.ok) {
    const err = payload?.error || {};
    const detail = Array.isArray(err.details) && err.details.length ? err.details[0].message : null;
    const message = detail || err.message || `请求失败（${res.status}）`;
    const e = new Error(message);
    e.code = err.code;
    e.status = res.status;
    e.details = err.details;
    throw e;
  }
  return payload;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stageBadge(stage) {
  const safe = STAGE_ORDER.includes(stage) ? stage : '简历筛选';
  return `<span class="stage-badge" data-stage="${escapeHtml(safe)}">${escapeHtml(safe)}</span>`;
}

// ---------------- 初始化 ----------------

async function init() {
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.quota = me.quota;
    state.aiConfigured = me.aiConfigured;
  } catch (err) {
    return; // api() 已处理跳转
  }

  $('user-name').textContent = state.user.name || state.user.email;
  $('workspace-line').textContent = `工作区：${state.user.workspace?.name || '-'} · ${roleLabel(state.user.role)}`;

  if (!state.aiConfigured) {
    const banner = $('ai-warning');
    banner.textContent = 'AI 服务未配置（缺少 DEEPSEEK_API_KEY），抽取与解析功能暂不可用，其余功能正常。';
    banner.classList.remove('hidden');
  }

  renderQuota();
  bindTabs();
  bindResume();
  bindIngest();
  bindDashboard();
  bindSettings();
  loadResumeList();
  renderStageFilter();
}

function roleLabel(role) {
  return { owner: '所有者', admin: '管理员', member: '成员' }[role] || role;
}

function renderQuota() {
  const badge = $('quota-badge');
  if (!state.quota) {
    badge.textContent = '额度未知';
    return;
  }
  badge.textContent = `本工作区今日额度上限 ${state.quota.dailyPerWorkspace} 次`;
}

function bindTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
      if (btn.dataset.tab === 'dashboard') loadDashboard();
      if (btn.dataset.tab === 'settings') loadUsers();
    });
  });
}

function renderStageFilter() {
  const sel = $('records-stage');
  sel.innerHTML = ['<option value="">全部阶段</option>']
    .concat(STAGE_ORDER.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`))
    .join('');
}

// ---------------- 简历解析 ----------------

function bindResume() {
  const drop = $('resume-drop');
  const input = $('resume-file');

  drop.addEventListener('click', () => input.click());
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    if (e.dataTransfer.files.length) {
      input.files = e.dataTransfer.files;
      onFileChosen();
    }
  });

  input.addEventListener('change', onFileChosen);

  $('btn-resume-extract').addEventListener('click', extractResume);
  $('btn-resume-save').addEventListener('click', saveResume);
  $('btn-resume-search').addEventListener('click', () => {
    state.resumes.page = 1;
    loadResumeList();
  });
  $('btn-resume-refresh').addEventListener('click', () => loadResumeList());
  $('resume-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      state.resumes.page = 1;
      loadResumeList();
    }
  });
}

function onFileChosen() {
  const file = $('resume-file').files[0];
  state.currentFile = file || null;
  $('resume-filename').textContent = file ? `${file.name}（${(file.size / 1024).toFixed(0)} KB）` : '';
  $('btn-resume-extract').disabled = !file || !state.aiConfigured;
  if (!state.aiConfigured && file) {
    setStatus($('resume-status'), 'AI 服务未配置，暂时无法解析', 'error');
  }
}

const RESUME_FIELDS = [
  ['name', '姓名'],
  ['gender', '性别'],
  ['age_or_birth', '年龄/出生'],
  ['phone', '手机号'],
  ['email', '邮箱'],
  ['education', '学历'],
  ['school', '毕业院校'],
  ['major', '专业'],
  ['position_applied', '投递岗位'],
  ['skills', '技能'],
  ['work_experience', '工作经历'],
  ['internship_experience', '实习经历'],
  ['project_experience', '项目经历'],
  ['campus_experience', '校园经历'],
  ['summary', '亮点摘要'],
];

async function extractResume() {
  if (!state.currentFile) return;
  const statusEl = $('resume-status');
  const btn = $('btn-resume-extract');

  btn.disabled = true;
  setStatus(statusEl, '正在解析 PDF 并调用 AI…');

  const form = new FormData();
  form.append('resume', state.currentFile);

  try {
    const data = await api('/api/extract/resume', { method: 'POST', body: form });
    state.pendingResume = data.resume;
    renderResumeEditor(data.resume);
    $('btn-resume-save').disabled = false;
    setStatus(statusEl, `解析完成（${data.meta?.pageCount || '?'} 页），请核对后保存`, 'ok');
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function renderResumeEditor(resume) {
  const wrap = $('resume-result');
  wrap.innerHTML = RESUME_FIELDS.map(([key, label]) => {
    const value = resume[key] || '';
    const isLong = ['work_experience', 'internship_experience', 'project_experience', 'campus_experience', 'summary'].includes(key);
    return `
      <div class="field">
        <label for="rf-${key}">${label}</label>
        ${isLong
          ? `<textarea id="rf-${key}" class="input" rows="3">${escapeHtml(value)}</textarea>`
          : `<input id="rf-${key}" class="input" type="text" value="${escapeHtml(value)}" />`}
      </div>`;
  }).join('');
}

function collectResumeForm() {
  const out = {};
  for (const [key] of RESUME_FIELDS) {
    const el = $(`rf-${key}`);
    if (el) out[key] = el.value.trim();
  }
  if (state.pendingResume) {
    out.file_name = state.pendingResume.file_name || '';
    out.file_size = state.pendingResume.file_size || 0;
    out.raw_text = state.pendingResume.raw_text || '';
  }
  return out;
}

async function saveResume() {
  const statusEl = $('resume-status');
  const payload = collectResumeForm();
  try {
    const data = await api('/api/resumes', {
      method: 'POST',
      body: JSON.stringify({ resumes: [payload] }),
    });
    if (data.inserted === 0) {
      setStatus(statusEl, '这份简历已在库中（按姓名、手机号、邮箱、院校识别为重复），未重复入库', 'error');
    } else {
      setStatus(statusEl, '已保存到简历库', 'ok');
      toast('已保存到简历库');
    }
    state.pendingResume = null;
    state.currentFile = null;
    $('resume-file').value = '';
    $('resume-filename').textContent = '';
    $('btn-resume-save').disabled = true;
    $('btn-resume-extract').disabled = true;
    $('resume-result').innerHTML = '<div class="empty-state">已处理完成，可继续上传下一份</div>';
    loadResumeList();
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  }
}

async function loadResumeList() {
  const params = new URLSearchParams({ page: state.resumes.page, pageSize: 20 });
  const q = $('resume-q').value.trim();
  const edu = $('resume-edu').value.trim();
  if (q) params.set('q', q);
  if (edu) params.set('education', edu);

  const tbody = $('resume-table').querySelector('tbody');
  tbody.innerHTML = '<tr><td colspan="10" class="loading">加载中…</td></tr>';

  try {
    const data = await api(`/api/resumes?${params}`);
    if (!data.resumes.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-state">暂无数据</td></tr>';
    } else {
      tbody.innerHTML = data.resumes.map((r) => `
        <tr>
          <td>${escapeHtml(r.name)}</td>
          <td>${escapeHtml(r.gender)}</td>
          <td>${escapeHtml(r.ageOrBirth)}</td>
          <td>${escapeHtml(r.phone)}</td>
          <td>${escapeHtml(r.education)}</td>
          <td>${escapeHtml(r.school)}</td>
          <td>${escapeHtml(r.major)}</td>
          <td>${escapeHtml(r.positionApplied)}</td>
          <td>${fmtTime(r.createdAt)}</td>
          <td><button class="btn-danger small" data-del-resume="${r.id}">删除</button></td>
        </tr>`).join('');
    }
    renderPager('resume-pager', data.pagination, (page) => {
      state.resumes.page = page;
      loadResumeList();
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="10" class="status error">加载失败：${escapeHtml(err.message)}</td></tr>`;
  }
}

// ---------------- 数据导入 ----------------

function bindIngest() {
  $('btn-sample').addEventListener('click', () => {
    $('raw-text').value = SAMPLE_TEXT;
    document.querySelector('input[name="channel"][value="企业微信群"]').checked = true;
  });
  $('btn-sample-doc').addEventListener('click', () => {
    $('raw-text').value = SAMPLE_TEXT_DOC;
    document.querySelector('input[name="channel"][value="腾讯文档"]').checked = true;
  });
  $('btn-extract').addEventListener('click', extractRecords);
  $('btn-save').addEventListener('click', saveRecords);
  $('records-stage').addEventListener('change', () => {
    state.records.page = 1;
    loadRecords();
  });
  $('records-sort').addEventListener('change', () => {
    state.records.page = 1;
    loadRecords();
  });
  $('btn-records-search').addEventListener('click', () => {
    state.records.page = 1;
    loadRecords();
  });
  $('records-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      state.records.page = 1;
      loadRecords();
    }
  });
  $('records-select-all').addEventListener('change', (e) => {
    const boxes = document.querySelectorAll('[data-row-check]');
    state.records.selected.clear();
    boxes.forEach((b) => {
      b.checked = e.target.checked;
      if (e.target.checked) state.records.selected.add(Number(b.dataset.rowCheck));
    });
    syncBulkButton();
  });
  $('btn-records-bulk-delete').addEventListener('click', bulkDeleteRecords);
  $('btn-logout').addEventListener('click', logout);
}

async function extractRecords() {
  const text = $('raw-text').value.trim();
  const channel = document.querySelector('input[name="channel"]:checked').value;
  const statusEl = $('extract-status');
  const btn = $('btn-extract');

  if (!text) {
    setStatus(statusEl, '请先粘贴一段文本', 'error');
    return;
  }
  if (!state.aiConfigured) {
    setStatus(statusEl, 'AI 服务未配置，请联系管理员', 'error');
    return;
  }

  btn.disabled = true;
  setStatus(statusEl, 'AI 正在抽取结构化数据…');

  try {
    const data = await api('/api/extract/text', {
      method: 'POST',
      body: JSON.stringify({ text, channel }),
    });
    state.pendingRecords = data.records;
    if (!data.records.length) {
      $('extract-results').innerHTML = '<div class="empty-state">未识别到有效招聘信息，试试换一段文本</div>';
      setStatus(statusEl, '未抽取到数据', 'error');
      return;
    }
    renderRecordsEditor(data.records);
    $('btn-save').disabled = false;
    setStatus(statusEl, `成功抽取 ${data.records.length} 条，确认后保存`, 'ok');
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function renderRecordsEditor(records) {
  const stageOptions = (current) =>
    STAGE_ORDER.map((s) => `<option value="${s}"${s === current ? ' selected' : ''}>${s}</option>`).join('');

  $('extract-results').innerHTML = records.map((r, idx) => `
    <div class="result-item" data-idx="${idx}">
      <div class="result-head">
        <input class="input sm" data-field="candidate_name" value="${escapeHtml(r.candidate_name)}" />
        <input class="input sm" data-field="position" value="${escapeHtml(r.position)}" />
        <select class="input sm" data-field="stage">${stageOptions(r.stage)}</select>
      </div>
      <div class="result-body">
        <label>负责人 <input class="input sm" data-field="interviewer" value="${escapeHtml(r.interviewer || '')}" /></label>
        <label>下一步 <input class="input" data-field="next_action" value="${escapeHtml(r.next_action || '')}" /></label>
      </div>
      <div class="rraw">${escapeHtml(r.raw_text || '')}</div>
    </div>`).join('');
}

function collectPendingRecords() {
  const items = [];
  document.querySelectorAll('#extract-results .result-item').forEach((node) => {
    const idx = Number(node.dataset.idx);
    const base = state.pendingRecords[idx] || {};
    const record = { ...base, channel: base.channel };
    node.querySelectorAll('[data-field]').forEach((el) => {
      record[el.dataset.field] = el.value.trim();
    });
    items.push(record);
  });
  return items;
}

async function saveRecords() {
  const statusEl = $('extract-status');
  const records = collectPendingRecords();
  if (!records.length) return;

  // 幂等键：本次确认对应一次唯一提交，重复点击不会写两遍
  const idempotencyKey = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    const data = await api('/api/records', {
      method: 'POST',
      body: JSON.stringify({ records, idempotencyKey }),
    });
    const skipped = data.skipped || 0;
    setStatus(
      statusEl,
      skipped ? `已写入 ${data.inserted} 条，${skipped} 条识别为重复未重复入库` : `已写入 ${data.inserted} 条`,
      'ok',
    );
    toast('已保存到记录库');
    state.pendingRecords = [];
    $('btn-save').disabled = true;
    $('extract-results').innerHTML = '<div class="empty-state">已保存，可继续粘贴下一段</div>';
    loadRecords();
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  }
}

async function loadRecords() {
  const params = new URLSearchParams({
    page: state.records.page,
    pageSize: 20,
    sort: $('records-sort').value,
  });
  const q = $('records-q').value.trim();
  const stage = $('records-stage').value;
  if (q) params.set('q', q);
  if (stage) params.set('stage', stage);

  const tbody = $('records-table').querySelector('tbody');
  tbody.innerHTML = '<tr><td colspan="9" class="loading">加载中…</td></tr>';
  state.records.selected.clear();
  syncBulkButton();

  try {
    const data = await api(`/api/records?${params}`);
    if (!data.records.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-state">暂无数据</td></tr>';
    } else {
      tbody.innerHTML = data.records.map((r) => `
        <tr>
          <td><input type="checkbox" data-row-check="${r.id}" /></td>
          <td>${escapeHtml(r.candidateName)}</td>
          <td>${escapeHtml(r.position)}</td>
          <td>${stageBadge(r.stage)}</td>
          <td>${escapeHtml(r.interviewer)}</td>
          <td>${escapeHtml(r.nextAction)}</td>
          <td>${escapeHtml(r.channel)}</td>
          <td>${fmtTime(r.updatedAt)}</td>
          <td><button class="btn-danger small" data-del-record="${r.id}">删除</button></td>
        </tr>`).join('');
    }
    renderPager('records-pager', data.pagination, (page) => {
      state.records.page = page;
      loadRecords();
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="status error">加载失败：${escapeHtml(err.message)}</td></tr>`;
  }
}

function syncBulkButton() {
  $('btn-records-bulk-delete').disabled = state.records.selected.size === 0;
  $('btn-records-bulk-delete').textContent = state.records.selected.size
    ? `删除所选（${state.records.selected.size}）`
    : '删除所选';
}

async function bulkDeleteRecords() {
  const ids = Array.from(state.records.selected);
  if (!ids.length) return;
  if (!window.confirm(`确认删除选中的 ${ids.length} 条记录？删除后不可在界面恢复。`)) return;

  try {
    const data = await api('/api/records/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    toast(`已删除 ${data.deleted} 条`);
    loadRecords();
  } catch (err) {
    toast('删除失败：' + err.message, 'error');
  }
}

// 表格里的事件委托：删除按钮是动态生成的
document.addEventListener('click', async (event) => {
  const recordBtn = event.target.closest('[data-del-record]');
  if (recordBtn) {
    const id = recordBtn.dataset.delRecord;
    if (!window.confirm('确认删除这条招聘记录？')) return;
    try {
      await api(`/api/records/${id}`, { method: 'DELETE' });
      toast('已删除');
      loadRecords();
    } catch (err) {
      toast('删除失败：' + err.message, 'error');
    }
    return;
  }

  const resumeBtn = event.target.closest('[data-del-resume]');
  if (resumeBtn) {
    const id = resumeBtn.dataset.delResume;
    if (!window.confirm('确认删除这份简历？')) return;
    try {
      await api(`/api/resumes/${id}`, { method: 'DELETE' });
      toast('已删除');
      loadResumeList();
    } catch (err) {
      toast('删除失败：' + err.message, 'error');
    }
  }
});

document.addEventListener('change', (event) => {
  const box = event.target.closest('[data-row-check]');
  if (!box) return;
  const id = Number(box.dataset.rowCheck);
  if (box.checked) state.records.selected.add(id);
  else state.records.selected.delete(id);
  syncBulkButton();
});

function renderPager(containerId, pagination, onGo) {
  const el = $(containerId);
  if (!pagination || pagination.pages <= 1) {
    el.innerHTML = pagination ? `<span class="hint">共 ${pagination.total} 条</span>` : '';
    return;
  }
  el.innerHTML = `
    <span class="hint">共 ${pagination.total} 条 · 第 ${pagination.page}/${pagination.pages} 页</span>
  `;
  const prev = document.createElement('button');
  prev.className = 'btn-ghost small';
  prev.textContent = '上一页';
  prev.disabled = pagination.page <= 1;
  prev.addEventListener('click', () => onGo(pagination.page - 1));

  const next = document.createElement('button');
  next.className = 'btn-ghost small';
  next.textContent = '下一页';
  next.disabled = pagination.page >= pagination.pages;
  next.addEventListener('click', () => onGo(pagination.page + 1));

  el.appendChild(prev);
  el.appendChild(next);
}

// ---------------- 看板 ----------------

function bindDashboard() {
  $('btn-dash-refresh').addEventListener('click', () => loadDashboard());
  $('dash-range').addEventListener('change', () => loadDashboard());
}

async function loadDashboard() {
  const days = $('dash-range').value;
  try {
    const data = await api(`/api/dashboard?days=${days}`);
    renderOverview(data);
    renderCharts(data);
    const activity = await api('/api/dashboard/activity');
    renderActivity(activity.activity);
  } catch (err) {
    toast('看板加载失败：' + err.message, 'error');
  }
}

function renderOverview(data) {
  const o = data.overview;
  $('dash-stats-overview').innerHTML = `
    <div class="stat-box"><div class="val">${o.records}</div><div class="label">招聘记录（近 ${data.range.days} 天）</div></div>
    <div class="stat-box"><div class="val">${o.resumes}</div><div class="label">简历库总数</div></div>
    <div class="stat-box"><div class="val">${o.aiCallsToday}</div><div class="label">今日 AI 调用</div></div>
    <div class="stat-box"><div class="val">${o.aiFailedInRange}</div><div class="label">区间内 AI 失败次数</div></div>`;

  $('dash-stats-resumes').innerHTML = `
    <div class="stat-box"><div class="val">${data.overview.resumes}</div><div class="label">在库简历</div></div>
    <div class="stat-box"><div class="val">${data.resumes.byEducation.length}</div><div class="label">学历层次数</div></div>
    <div class="stat-box"><div class="val">${data.resumes.byPosition.length}</div><div class="label">意向岗位数</div></div>`;
}

function destroyChart(key) {
  if (state.charts[key]) {
    state.charts[key].destroy();
    state.charts[key] = null;
  }
}

function renderCharts(data) {
  if (typeof Chart === 'undefined') return;

  const palette = ['#2563eb', '#0ea5e9', '#14b8a6', '#f59e0b', '#ef4444', '#8b5cf6', '#64748b', '#22c55e'];

  destroyChart('funnel');
  state.charts.funnel = new Chart($('funnel-chart'), {
    type: 'bar',
    data: {
      labels: data.records.funnel.map((f) => f.stage),
      datasets: [{ label: '人数', data: data.records.funnel.map((f) => f.count), backgroundColor: palette[0] }],
    },
    options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true } } },
  });

  destroyChart('position');
  state.charts.position = new Chart($('position-chart'), {
    type: 'doughnut',
    data: {
      labels: data.records.byPosition.map((p) => p.position),
      datasets: [{ data: data.records.byPosition.map((p) => p.c), backgroundColor: palette }],
    },
    options: { plugins: { legend: { position: 'bottom' } } },
  });

  destroyChart('edu');
  state.charts.edu = new Chart($('edu-chart'), {
    type: 'bar',
    data: {
      labels: data.resumes.byEducation.map((e) => e.education),
      datasets: [{ label: '人数', data: data.resumes.byEducation.map((e) => e.c), backgroundColor: palette[2] }],
    },
    options: { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } },
  });

  destroyChart('resumePosition');
  state.charts.resumePosition = new Chart($('resume-position-chart'), {
    type: 'doughnut',
    data: {
      labels: data.resumes.byPosition.map((p) => p.position_applied),
      datasets: [{ data: data.resumes.byPosition.map((p) => p.c), backgroundColor: palette }],
    },
    options: { plugins: { legend: { position: 'bottom' } } },
  });
}

function renderActivity(rows) {
  const tbody = $('activity-table').querySelector('tbody');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-state">暂无操作记录</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((r) => `
    <tr>
      <td>${fmtTime(r.createdAt)}</td>
      <td>${escapeHtml(r.action)}</td>
      <td>${escapeHtml(r.targetType)}${r.targetId ? ` #${escapeHtml(r.targetId)}` : ''}</td>
      <td>${escapeHtml(r.detail)}</td>
    </tr>`).join('');
}

// ---------------- 设置 ----------------

function bindSettings() {
  $('btn-change-password').addEventListener('click', changePassword);
  $('btn-add-user').addEventListener('click', addUser);
}

async function changePassword() {
  const statusEl = $('password-status');
  const currentPassword = $('cur-password').value;
  const newPassword = $('new-password').value;
  if (!currentPassword || !newPassword) {
    setStatus(statusEl, '请填写当前口令与新口令', 'error');
    return;
  }
  try {
    const data = await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    $('cur-password').value = '';
    $('new-password').value = '';
    setStatus(statusEl, data.message || '已更新', 'ok');
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  }
}

async function loadUsers() {
  const tbody = $('users-table').querySelector('tbody');
  try {
    const data = await api('/api/auth/users');
    tbody.innerHTML = data.users.map((u) => `
      <tr>
        <td>${escapeHtml(u.email)}</td>
        <td>${escapeHtml(u.name)}</td>
        <td>${escapeHtml(roleLabel(u.role))}</td>
        <td>${fmtTime(u.last_login_at)}</td>
      </tr>`).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="status error">加载失败：${escapeHtml(err.message)}</td></tr>`;
  }
}

async function addUser() {
  const statusEl = $('add-user-status');
  try {
    await api('/api/auth/users', {
      method: 'POST',
      body: JSON.stringify({
        email: $('new-user-email').value.trim(),
        name: $('new-user-name').value.trim(),
        password: $('new-user-password').value,
        role: $('new-user-role').value,
      }),
    });
    setStatus(statusEl, '成员已创建', 'ok');
    $('new-user-email').value = '';
    $('new-user-name').value = '';
    $('new-user-password').value = '';
    loadUsers();
  } catch (err) {
    setStatus(statusEl, '错误：' + err.message, 'error');
  }
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch (_) {
    /* 忽略：本地状态无论如何都要清掉 */
  }
  window.location.replace('/login.html');
}

document.addEventListener('DOMContentLoaded', init);
