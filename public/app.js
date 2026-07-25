const STAGE_ORDER = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职'];

const SAMPLE_TEXT = `【招聘进展同步】
张三，前端开发岗，简历screen通过，约了周四上午10点初面，负责人李HR
王五 后端开发 那边刚复试完，技术总监反馈不错，可以推进到终面
刘芳，产品经理岗位候选人，因为薪资谈不拢，候选人自己放弃了
陈晨 数据分析岗 初面通过，本周安排复试，负责人赵HR
小林（UI设计）已经发了offer，等对方回复中`;

let pendingExtracted = [];

// ---- Tab 切换 ----
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'dashboard') loadDashboard();
  });
});

document.getElementById('btn-sample').addEventListener('click', () => {
  document.getElementById('raw-text').value = SAMPLE_TEXT;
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
    statusEl.textContent = '已保存到数据库，可以去"招聘看板"查看';
    statusEl.className = 'status ok';
    pendingExtracted = [];
    document.getElementById('btn-save').disabled = true;
    document.getElementById('extract-results').innerHTML = '<div class="empty-state">已保存，继续粘贴下一段文本吧</div>';
  } catch (err) {
    statusEl.textContent = '错误：' + err.message;
    statusEl.className = 'status error';
  }
});

// ---- 看板 ----
let funnelChart, positionChart;

async function loadDashboard() {
  const res = await fetch('/api/records');
  const data = await res.json();
  const records = data.records || [];
  renderStats(records);
  renderFunnel(records);
  renderPositionChart(records);
  renderTable(records);
}

function renderStats(records) {
  const total = records.length;
  const inProgress = records.filter((r) => !['入职', '已拒绝', '已放弃'].includes(r.stage)).length;
  const hired = records.filter((r) => r.stage === '入职').length;
  const offer = records.filter((r) => r.stage === 'Offer').length;

  document.getElementById('dash-stats').innerHTML = `
    <div class="stat-box"><div class="val">${total}</div><div class="label">累计候选人</div></div>
    <div class="stat-box"><div class="val">${inProgress}</div><div class="label">进行中</div></div>
    <div class="stat-box"><div class="val">${offer}</div><div class="label">Offer阶段</div></div>
    <div class="stat-box"><div class="val">${hired}</div><div class="label">已入职</div></div>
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

function renderTable(records) {
  const tbody = document.querySelector('#records-table tbody');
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

  tbody.querySelectorAll('.del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/records/${btn.dataset.id}`, { method: 'DELETE' });
      loadDashboard();
    });
  });
}

document.getElementById('btn-refresh').addEventListener('click', loadDashboard);

function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
