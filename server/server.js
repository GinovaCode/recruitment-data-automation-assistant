// 招聘数据自动化 Demo - 后端服务
// 功能：
//   POST /api/extract  -> 调用 Claude API，把粘贴的群聊/文档文本抽取成结构化招聘数据
//   GET  /api/records   -> 获取所有已保存的招聘记录
//   POST /api/records   -> 保存一批新记录（前端确认后写入）
//   DELETE /api/records/:id -> 删除一条记录（demo用，方便清理测试数据）
//
// 存储：用一个 JSON 文件当数据库，足够 demo 使用，避免引入额外依赖。

const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const DB_PATH = path.join(__dirname, 'db.json');

function loadRecords() {
  if (!fs.existsSync(DB_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
  } catch (e) {
    return [];
  }
}

function saveRecords(records) {
  fs.writeFileSync(DB_PATH, JSON.stringify(records, null, 2), 'utf-8');
}

const VALID_STAGES = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职', '已拒绝', '已放弃'];

const EXTRACTION_SYSTEM_PROMPT = `你是一个招聘数据结构化助手。你会收到一段来自企业微信群聊记录或腾讯文档的原始文本，
里面可能包含多个候选人、多条招聘进展更新，语言随意、口语化、格式不统一。

你的任务：把里面所有能识别出的"招聘进展更新"抽取成结构化 JSON 数组。

规则：
1. 只输出 JSON，不要输出任何解释、前后缀、Markdown代码块标记。
2. 数组中每个元素代表一条候选人进展更新，字段如下：
   - candidate_name: 候选人姓名（找不到就写"未知候选人"）
   - position: 应聘岗位（找不到就写"未提及"）
   - stage: 必须是以下之一：简历筛选、初面、复试、终面、Offer、入职、已拒绝、已放弃（根据上下文语义判断最接近的一项）
   - interviewer: 负责的HR或面试官姓名（找不到就写""）
   - next_action: 下一步要做的事（找不到就写""）
   - notes: 其他补充信息（找不到就写""）
   - raw_text: 支撑这条抽取结果的原文片段（尽量简短，不超过50字）
3. 同一个候选人如果在文本中出现多次不同阶段的更新，拆成多条记录，不要合并。
4. 如果文本中没有任何可识别的招聘信息，返回空数组 []。
5. 严格输出合法 JSON，不要有多余逗号、注释。`;

async function callClaude(rawText) {
  // 改用 DeepSeek API（OpenAI 兼容格式），因为目前手上是 DeepSeek 的 key。
  // DeepSeek 官方在 2026-07-24 把旧的 'deepseek-chat' 别名下线，现在指向新的
  // 'deepseek-v4-flash'（非思考模式），这里直接用新模型名。
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error('未配置 DEEPSEEK_API_KEY 环境变量，请先设置后再调用抽取接口');
  }

  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'deepseek-v4-flash',
      max_tokens: 2000,
      temperature: 0,
      messages: [
        { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
        { role: 'user', content: rawText },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`DeepSeek API 调用失败: ${response.status} ${errText}`);
  }

  const data = await response.json();
  const messageContent = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!messageContent) throw new Error('DeepSeek 未返回文本内容');

  let cleaned = messageContent.trim();
  // 兜底：去掉模型可能带的 ```json 包裹
  cleaned = cleaned.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error('AI 返回内容不是合法 JSON，原始返回: ' + cleaned.slice(0, 300));
  }

  if (!Array.isArray(parsed)) {
    throw new Error('AI 返回内容不是数组');
  }

  return parsed.map((item) => ({
    candidate_name: item.candidate_name || '未知候选人',
    position: item.position || '未提及',
    stage: VALID_STAGES.includes(item.stage) ? item.stage : '简历筛选',
    interviewer: item.interviewer || '',
    next_action: item.next_action || '',
    notes: item.notes || '',
    raw_text: item.raw_text || '',
  }));
}

app.post('/api/extract', async (req, res) => {
  const { text, channel } = req.body;
  if (!text || !text.trim()) {
    return res.status(400).json({ error: '请提供要抽取的文本' });
  }
  try {
    const extracted = await callClaude(text);
    const now = new Date().toISOString();
    const withMeta = extracted.map((item, idx) => ({
      id: `${Date.now()}-${idx}`,
      ...item,
      channel: channel || '企业微信群',
      update_time: now,
    }));
    res.json({ records: withMeta });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/records', (req, res) => {
  res.json({ records: loadRecords() });
});

app.post('/api/records', (req, res) => {
  const { records: newRecords } = req.body;
  if (!Array.isArray(newRecords)) {
    return res.status(400).json({ error: 'records 必须是数组' });
  }
  const current = loadRecords();
  const merged = [...current, ...newRecords];
  saveRecords(merged);
  res.json({ records: merged });
});

app.delete('/api/records/:id', (req, res) => {
  const current = loadRecords();
  const filtered = current.filter((r) => r.id !== req.params.id);
  saveRecords(filtered);
  res.json({ records: filtered });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`招聘数据自动化 Demo 运行在 http://localhost:${PORT}`);
  if (!process.env.DEEPSEEK_API_KEY) {
    console.warn('⚠️  未检测到 DEEPSEEK_API_KEY，AI抽取接口暂时无法使用，请设置环境变量后重启');
  }
});
