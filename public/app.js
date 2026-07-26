const STAGE_ORDER = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职'];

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
面试官-赵工 10:42
[强]
HR-李雯 11:20
刘芳 产品经理那个候选人，薪资没谈拢，她自己放弃了，辛苦了
HR-李雯 15:02
陈晨数据分析岗初面通过了，本周安排复试
HR-李雯 15:03
我这边来负责
HR-李雯 16:48
小林UI设计那个已经发offer了，等对方回复中`;

// 模拟"腾讯文档"里常见的招聘进度表写法：更像一段结构化摘要/表格文字，
// 没有聊天气泡、没有发言人+时间戳，用来测试"文本粘贴"入口应对非聊天格式文本的能力。
const SAMPLE_TEXT_DOC = `招聘进度跟踪表（更新至本周）

岗位：前端开发工程师
候选人：张三
当前阶段：初面
面试官：王工
下一步：周四上午10点初面
备注：简历筛选已通过，重点考察项目经验

岗位：后端开发工程师
候选人：王五
当前阶段：终面
面试官：技术总监-陈总
下一步：安排终面时间
备注：复试反馈良好

岗位：产品经理
候选人：刘芳
当前阶段：已放弃
负责HR：李雯
备注：薪资未谈拢，候选人主动放弃

岗位：数据分析
候选人：陈晨
当前阶段：复试
负责HR：李雯
下一步：本周内安排复试

岗位：UI设计
候选人：小林
当前阶段：Offer
负责HR：李雯
备注：Offer已发出，等待候选人回复`;

let pendingExtracted = [];

// ---- Tab 切换 ----
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'dashboard') loadDashboard();
    if (btn.dataset.tab === 'resume') loadResumeList();
    if (btn.dataset.tab === 'ingest') loadImportList();
  });
});

document.getElementById('btn-sample').addEventListener('click', () => {
  document.getElementById('raw-text').value = SAMPLE_TEXT;
  document.querySelector('input[name="channel"][value="企业微信群"]').checked = true;
});

document.getElementById('btn-sample-doc').addEventListener('click', () => {
  document.getElementById('raw-text').value = SAMPLE_TEXT_DOC;
  document.querySelector('input[name="channel"][value="腾讯文档"]').checked = true;
});

// ---- AI 抽取 ----
document.getElementById('btn-extract').addEventListener('click', async () => {
  const text = document.getElementById('raw-text').value.trim();
  const channel = document.querySelector('input[name="channel"]:checked').value;
  const statusEl = document.getElementById('extract-status');
  const resultsEl = document.getElementById('extract-results');
  const saveBtn = document.getElementById('btn-save');

  if (!text) {
    statusEl.textContent = '请先粘贴一段文本';
    statusEl.className = 'status error';
    return;
  }

  statusEl.textContent = 'AI 正在抽取结构化数据…';
  statusEl.className = 'status';
  saveBtn.disabled = true;

  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, channel }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '抽取失败');

    pendingExtracted = data.records;
    if (pendingExtracted.length === 0) {
      resultsEl.innerHTML = '<div class="empty-state">未识别到有效的招聘信息，试试换一段文本</div>';
      statusEl.textContent = '未抽取到数据';
      statusEl.className = 'status error';
      return;
    }

    resultsEl.innerHTML = pendingExtracted.map((r) => `
      <div class="result-item">
        <span class="rname">${escapeHtml(r.candidate_name)}</span>
        <span class="rmeta">${escapeHtml(r.position)} · <span class="stage-badge stage-${r.stage}">${r.stage}</span> · 负责人：${escapeHtml(r.interviewer || '未填')}</span>
        ${r.next_action ? `<div class="rmeta">下一步：${escapeHtml(r.next_action)}</div>` : ''}
        <div class="rraw">"${escapeHtml(r.raw_text)}"</div>
      </div>
    `).join('');

    statusEl.textContent = `成功抽取 ${pendingExtracted.length} 条记录，确认后点击保存`;
    statusEl.className = 'status ok';
    saveBtn.disabled = false;
  } catch (err) {
    statusEl.textContent = '错误：' + err.message;
    statusEl.className = 'status error';
  }
});

// ---- 保存 ----
document.getElementById('btn-save').addEventListener('click', async () => {
  if (pendingExtracted.length === 0) return;
  const statusEl = document.getElementById('extract-status');
  try {
    const res = await fetch('/api/records', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: pendingExtracted }),
    });
    if (!res.ok) throw new Error('保存失败');
    statusEl.textContent = '已保存到数据库，下方“导入记录库”和“招聘看板”都能看到';
    statusEl.className = 'status ok';
    pendingExtracted = [];
    document.getElementById('btn-save').disabled = true;
    document.getElementById('extract-results').innerHTML = '<div class="empty-state">已保存，继续粘贴下一段文本吧</div>';
    loadImportList();
  } catch (err) {
    statusEl.textContent = '错误：' + err.message;
    statusEl.className = 'status error';
  }
});

// ---- 招聘看板：统计 + 图表，数据来自"数据导入"的招聘记录库 + "简历解析"的简历库 ----
// 注意：这里所有数字都是从数据库里现查现算的真实值，不预置/编造任何数据；
// 数据库为空时就是 0，不会显示假的示例数字。
// 看板分三块：总览（两个库合计）、招聘记录库（漏斗+岗位分布）、简历库（学历分布+意向岗位分布），
// 对应"简历解析"和"数据导入"两个数据来源在看板里都有完整的统计+图表，而不只是塞一个数字。
let funnelChart, positionChart, eduChart, resumePositionChart;

async function loadDashboard() {
  const [recordsRes, resumesRes] = await Promise.all([
    fetch('/api/records'),
    fetch('/api/resumes'),
  ]);
  const recordsData = await recordsRes.json();
  const resumesData = await resumesRes.json();
  const records = recordsData.records || [];
  const resumes = resumesData.resumes || [];

  renderOverviewStats(records, resumes);
  renderRecordStats(records);
  renderResumeStats(resumes);

  // 图表渲染单独 try/catch：即便图表库因为某些原因没能正常加载，也不影响统计数字正常显示
  try {
    renderFunnel(records);
    renderPositionChart(records);
  } catch (err) {
    console.error('招聘记录图表渲染失败：', err);
  }
  try {
    renderEduChart(resumes);
    renderResumePositionChart(resumes);
  } catch (err) {
    console.error('简历库图表渲染失败：', err);
  }
}

function renderOverviewStats(records, resumes) {
  document.getElementById('dash-stats-overview').innerHTML = `
    <div class="stat-box"><div class="val">${records.length}</div><div class="label">招聘记录库总数</div></div>
    <div class="stat-box"><div class="val">${resumes.length}</div><div class="label">简历库总数</div></div>
    <div class="stat-box"><div class="val">${records.length + resumes.length}</div><div class="label">两个数据库合计条目数</div></div>
  `;
}

function renderRecordStats(records) {
  const inProgress = records.filter((r) => !['入职', '已拒绝', '已放弃'].includes(r.stage)).length;
  const hired = records.filter((r) => r.stage === '入职').length;
  const offer = records.filter((r) => r.stage === 'Offer').length;

  document.getElementById('dash-stats-records').innerHTML = `
    <div class="stat-box"><div class="val">${records.length}</div><div class="label">累计候选人</div></div>
    <div class="stat-box"><div class="val">${inProgress}</div><div class="label">进行中</div></div>
    <div class="stat-box"><div class="val">${offer}</div><div class="label">Offer阶段</div></div>
    <div class="stat-box"><div class="val">${hired}</div><div class="label">已入职</div></div>
  `;
}

function renderResumeStats(resumes) {
  const total = resumes.length;
  const withContact = resumes.filter((r) => (r.phone && r.phone.trim()) || (r.email && r.email.trim())).length;
  const withSchool = resumes.filter((r) => r.school && r.school.trim()).length;

  document.getElementById('dash-stats-resumes').innerHTML = `
    <div class="stat-box"><div class="val">${total}</div><div class="label">简历库总数</div></div>
    <div class="stat-box"><div class="val">${withContact}</div><div class="label">含有效联系方式（手机/邮箱）</div></div>
    <div class="stat-box"><div class="val">${withSchool}</div><div class="label">含毕业院校信息</div></div>
  `;
}

function renderFunnel(records) {
  const counts = STAGE_ORDER.map((s) => records.filter((r) => r.stage === s).length);
  const ctx = document.getElementById('funnel-chart');
  if (funnelChart) funnelChart.destroy();
  funnelChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: STAGE_ORDER,
      datasets: [{ label: '候选人数', data: counts, backgroundColor: '#1f9d8a', borderRadius: 6 }],
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { stepSize: 1 } } },
    },
  });
}

function renderPositionChart(records) {
  const byPosition = {};
  records.forEach((r) => { byPosition[r.position] = (byPosition[r.position] || 0) + 1; });
  const ctx = document.getElementById('position-chart');
  if (positionChart) positionChart.destroy();
  positionChart = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: Object.keys(byPosition),
      datasets: [{
        data: Object.values(byPosition),
        backgroundColor: ['#1f9d8a', '#2166b0', '#e0a030', '#7a2fb0', '#c0392b', '#4c8a1f', '#5c6b7a'],
      }],
    },
    options: { plugins: { legend: { position: 'bottom' } } },
  });
}

function renderEduChart(resumes) {
  const byEdu = {};
  resumes.forEach((r) => {
    const key = (r.education && r.education.trim()) || '未提及';
    byEdu[key] = (byEdu[key] || 0) + 1;
  });
  const ctx = document.getElementById('edu-chart');
  if (eduChart) eduChart.destroy();
  eduChart = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: Object.keys(byEdu),
      datasets: [{
        data: Object.values(byEdu),
        backgroundColor: ['#2166b0', '#1f9d8a', '#e0a030', '#7a2fb0', '#c0392b', '#4c8a1f', '#5c6b7a'],
      }],
    },
    options: { plugins: { legend: { position: 'bottom' } } },
  });
}

function renderResumePositionChart(resumes) {
  const byPosition = {};
  resumes.forEach((r) => {
    const key = (r.position_applied && r.position_applied.trim()) || '未提及';
    byPosition[key] = (byPosition[key] || 0) + 1;
  });
  const ctx = document.getElementById('resume-position-chart');
  if (resumePositionChart) resumePositionChart.destroy();
  resumePositionChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: Object.keys(byPosition),
      datasets: [{ label: '简历数', data: Object.values(byPosition), backgroundColor: '#2166b0', borderRadius: 6 }],
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { stepSize: 1 } } },
    },
  });
}

// ---- 数据导入 Tab 下方的"导入记录库" ----
async function loadImportList() {
  const res = await fetch('/api/records');
  const data = await res.json();
  const records = data.records || [];
  const tbody = document.querySelector('#records-table tbody');

  if (records.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">还没有导入过数据，先在上方粘贴文本并保存试试</td></tr>`;
  } else {
    tbody.innerHTML = records.map((r) => `
      <tr>
        <td>${escapeHtml(r.candidate_name)}</td>
        <td>${escapeHtml(r.position)}</td>
        <td><span class="stage-badge stage-${r.stage}">${r.stage}</span></td>
        <td>${escapeHtml(r.interviewer || '-')}</td>
        <td>${escapeHtml(r.next_action || '-')}</td>
        <td>${escapeHtml(r.channel)}</td>
        <td>${formatTime(r.update_time)}</td>
        <td><button class="del-btn" data-id="${r.id}">删除</button></td>
      </tr>
    `).join('');
  }

  tbody.querySelectorAll('.del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/records/${btn.dataset.id}`, { method: 'DELETE' });
      loadImportList();
    });
  });
}

document.getElementById('btn-import-refresh').addEventListener('click', loadImportList);
document.getElementById('btn-resume-refresh').addEventListener('click', loadResumeList);

function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- 简历解析 ----
let selectedResumeFile = null;
let pendingResume = null;

const resumeDropEl = document.getElementById('resume-drop');
const resumeFileInput = document.getElementById('resume-file');
const resumeFilenameEl = document.getElementById('resume-filename');
const btnResumeExtract = document.getElementById('btn-resume-extract');
const resumeStatusEl = document.getElementById('resume-status');
const resumeResultEl = document.getElementById('resume-result');
const btnResumeSave = document.getElementById('btn-resume-save');

resumeDropEl.addEventListener('click', () => resumeFileInput.click());
resumeDropEl.addEventListener('dragover', (e) => { e.preventDefault(); resumeDropEl.classList.add('dragover'); });
resumeDropEl.addEventListener('dragleave', () => resumeDropEl.classList.remove('dragover'));
resumeDropEl.addEventListener('drop', (e) => {
  e.preventDefault();
  resumeDropEl.classList.remove('dragover');
  if (e.dataTransfer.files && e.dataTransfer.files[0]) {
    setResumeFile(e.dataTransfer.files[0]);
  }
});
resumeFileInput.addEventListener('change', () => {
  if (resumeFileInput.files && resumeFileInput.files[0]) {
    setResumeFile(resumeFileInput.files[0]);
  }
});

function setResumeFile(file) {
  if (file.type !== 'application/pdf') {
    resumeStatusEl.textContent = '只支持 PDF 格式的简历文件';
    resumeStatusEl.className = 'status error';
    return;
  }
  selectedResumeFile = file;
  resumeFilenameEl.textContent = `已选择：${file.name}`;
  btnResumeExtract.disabled = false;
  resumeStatusEl.textContent = '';
  resumeStatusEl.className = 'status';
}

btnResumeExtract.addEventListener('click', async () => {
  if (!selectedResumeFile) return;
  resumeStatusEl.textContent = 'AI 正在解析简历…';
  resumeStatusEl.className = 'status';
  btnResumeExtract.disabled = true;
  btnResumeSave.disabled = true;

  try {
    const formData = new FormData();
    formData.append('resume', selectedResumeFile);
    const res = await fetch('/api/resume/extract', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '解析失败');

    pendingResume = data.resume;
    renderResumeResult(pendingResume);
    resumeStatusEl.textContent = '解析完成，确认/编辑无误后点击保存';
    resumeStatusEl.className = 'status ok';
    btnResumeSave.disabled = false;
  } catch (err) {
    resumeStatusEl.textContent = '错误：' + err.message;
    resumeStatusEl.className = 'status error';
  } finally {
    btnResumeExtract.disabled = false;
  }
});

const RESUME_FIELDS = [
  { key: 'name', label: '姓名' },
  { key: 'gender', label: '性别' },
  { key: 'age_or_birth', label: '年龄/出生年月' },
  { key: 'phone', label: '手机号' },
  { key: 'email', label: '邮箱' },
  { key: 'education', label: '学历' },
  { key: 'school', label: '毕业院校' },
  { key: 'major', label: '专业' },
  { key: 'position_applied', label: '投递岗位' },
  { key: 'skills', label: '技能', multiline: true },
  { key: 'work_experience', label: '工作经历', multiline: true },
  { key: 'internship_experience', label: '实习经历', multiline: true },
  { key: 'project_experience', label: '项目经历', multiline: true },
  { key: 'campus_experience', label: '校园经历', multiline: true },
  { key: 'summary', label: 'AI 一句话总结', multiline: true },
];

function renderResumeResult(resume) {
  resumeResultEl.innerHTML = `
    <div class="resume-form">
      ${RESUME_FIELDS.map((f) => `
        <div class="rf-row">
          <label>${f.label}</label>
          ${f.multiline
            ? `<textarea data-field="${f.key}" rows="2">${escapeHtml(resume[f.key] || '')}</textarea>`
            : `<input type="text" data-field="${f.key}" value="${escapeHtml(resume[f.key] || '')}" />`}
        </div>
      `).join('')}
    </div>
    <div class="rraw">来源文件：${escapeHtml(resume.file_name || '')} · 原文片段："${escapeHtml((resume.raw_text_excerpt || '').slice(0, 80))}…"</div>
  `;
}

btnResumeSave.addEventListener('click', async () => {
  if (!pendingResume) return;

  // 从表单里读取（可能被用户编辑过）的最新值
  const updated = { ...pendingResume };
  resumeResultEl.querySelectorAll('[data-field]').forEach((el) => {
    updated[el.dataset.field] = el.value;
  });

  try {
    const res = await fetch('/api/resumes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resumes: [updated] }),
    });
    if (!res.ok) throw new Error('保存失败');
    resumeStatusEl.textContent = '已保存到简历库';
    resumeStatusEl.className = 'status ok';
    pendingResume = null;
    selectedResumeFile = null;
    resumeFileInput.value = '';
    resumeFilenameEl.textContent = '';
    btnResumeSave.disabled = true;
    btnResumeExtract.disabled = true;
    resumeResultEl.innerHTML = '<div class="empty-state">已保存，继续上传下一份简历吧</div>';
    loadResumeList();
  } catch (err) {
    resumeStatusEl.textContent = '错误：' + err.message;
    resumeStatusEl.className = 'status error';
  }
});

async function loadResumeList() {
  const res = await fetch('/api/resumes');
  const data = await res.json();
  const resumes = data.resumes || [];
  const tbody = document.querySelector('#resume-table tbody');
  if (resumes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" class="empty-state">还没有保存过简历，去左侧上传一份试试</td></tr>`;
  } else {
    tbody.innerHTML = resumes.map((r) => `
      <tr>
        <td>${escapeHtml(r.name)}</td>
        <td>${escapeHtml(r.gender || '-')}</td>
        <td>${escapeHtml(r.age_or_birth || '-')}</td>
        <td>${escapeHtml(r.phone || '-')}</td>
        <td>${escapeHtml(r.education || '-')}</td>
        <td>${escapeHtml(r.school || '-')}</td>
        <td>${escapeHtml(r.major || '-')}</td>
        <td>${escapeHtml(r.position_applied || '-')}</td>
        <td class="ellipsis" title="${escapeHtml(r.skills || '')}">${escapeHtml(r.skills || '-')}</td>
        <td>${formatTime(r.upload_time)}</td>
        <td><button class="del-btn" data-id="${r.id}">删除</button></td>
      </tr>
    `).join('');
  }

  tbody.querySelectorAll('.del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/resumes/${btn.dataset.id}`, { method: 'DELETE' });
      loadResumeList();
    });
  });
}

// ---- 清空 demo 数据 ----
// 这是一个所有访客共享同一份数据的单实例 demo，没有账号/团队隔离，任何人做的测试都会留在这里，
// 被下一个打开这个链接的人看到。正式把链接发出去之前，点这个按钮清空掉自己测试时产生的数据。
document.getElementById('btn-reset-demo').addEventListener('click', async () => {
  if (!confirm('确定要清空全部招聘记录库和简历库数据吗？此操作不可恢复。')) return;
  try {
    const res = await fetch('/api/reset', { method: 'POST' });
    if (!res.ok) throw new Error('清空失败');
    alert('已清空全部 demo 数据');
    loadDashboard();
  } catch (err) {
    alert('错误：' + err.message);
  }
});

// ---- 初始加载：简历解析是默认打开的 Tab，进页面就把简历库加载出来 ----
loadResumeList();