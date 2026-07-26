// 招聘数据自动化 Demo - 后端服务
// 功能：
//   POST /api/extract  -> 调用 Claude API，把粘贴的群聊/文档文本抽取成结构化招聘数据
//   GET  /api/records   -> 获取所有已保存的招聘记录
//   POST /api/records   -> 保存一批新记录（前端确认后写入）
//   DELETE /api/records/:id -> 删除一条记录（demo用，方便清理测试数据）
//
//   POST /api/resume/extract -> 上传简历 PDF，抽取文本后调用 LLM 结构化为简历信息（不落库，供前端确认）
//   GET  /api/resumes        -> 获取所有已保存的简历记录
//   POST /api/resumes        -> 保存一批确认后的简历记录
//   DELETE /api/resumes/:id  -> 删除一条简历记录
//
// 存储：用 JSON 文件当数据库，足够 demo 使用，避免引入额外依赖。

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { PDFParse } = require('pdf-parse');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// 简历文件走内存存储，解析完文本就丢弃原始文件，不落盘（demo 不需要保留原始 PDF）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('只支持 PDF 格式的简历文件'));
    }
    cb(null, true);
  },
});

const DB_PATH = path.join(__dirname, 'db.json');
const RESUME_DB_PATH = path.join(__dirname, 'resumes.json');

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

function loadResumes() {
  if (!fs.existsSync(RESUME_DB_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(RESUME_DB_PATH, 'utf-8'));
  } catch (e) {
    return [];
  }
}

function saveResumes(resumes) {
  fs.writeFileSync(RESUME_DB_PATH, JSON.stringify(resumes, null, 2), 'utf-8');
}

// ==== 限流：防止 HR 测试时把自己的 DeepSeek 额度消耗过快 ====
// 这是一个单实例 demo，内存里维护计数即可，不需要引入 Redis 之类的依赖。
// 重启服务会清空计数（demo 场景可以接受）。
const RATE_LIMIT = {
  perIpWindowMs: 10 * 60 * 1000, // 滑动窗口：10 分钟
  perIpMaxCalls: 5,              // 同一 IP 在窗口内最多调用 5 次 AI 接口（extract + resume/extract 共享额度）
  globalDailyMaxCalls: 60,       // 所有人加起来，一天最多 60 次 AI 调用，防止被无限刷
  maxExtractChars: 4000,         // 群聊/文档文本抽取：单次最多喂给模型这么多字，超出部分截断
};

const ipCallLog = new Map(); // ip -> [timestamp, ...]（只保留窗口内的）
let globalDailyCount = 0;
let globalDailyResetAt = nextMidnight();

function nextMidnight() {
  const d = new Date();
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// 检查是否超限；没超限的话顺带把这次调用计入次数
function checkAiRateLimit(ip) {
  const now = Date.now();

  if (now >= globalDailyResetAt) {
    globalDailyCount = 0;
    globalDailyResetAt = nextMidnight();
  }
  if (globalDailyCount >= RATE_LIMIT.globalDailyMaxCalls) {
    return {
      ok: false,
      message: `今天的 AI 测试额度已经用完了（全部访客共 ${RATE_LIMIT.globalDailyMaxCalls} 次/天），麻烦明天再试，或联系我加量～`,
    };
  }

  const windowStart = now - RATE_LIMIT.perIpWindowMs;
  const recent = (ipCallLog.get(ip) || []).filter((t) => t > windowStart);
  if (recent.length >= RATE_LIMIT.perIpMaxCalls) {
    const waitMin = Math.ceil((recent[0] + RATE_LIMIT.perIpWindowMs - now) / 60000);
    return {
      ok: false,
      message: `测试有点频繁啦，请等约 ${waitMin} 分钟后再试（每 ${RATE_LIMIT.perIpWindowMs / 60000} 分钟最多调用 ${RATE_LIMIT.perIpMaxCalls} 次 AI 接口）。`,
    };
  }

  recent.push(now);
  ipCallLog.set(ip, recent);
  globalDailyCount += 1;
  return { ok: true };
}

// 挂在 AI 调用接口前面的中间件（只限流会真正花钱的接口，/api/records 等纯读写接口不受影响）
function aiRateLimitMiddleware(req, res, next) {
  const ip = getClientIp(req);
  const result = checkAiRateLimit(ip);
  if (!result.ok) {
    return res.status(429).json({ error: result.message });
  }
  next();
}

const VALID_STAGES = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职', '已拒绝', '已放弃'];

const EXTRACTION_SYSTEM_PROMPT = `你是一个招聘数据结构化助手。你会收到一段原始文本，来源是企业微信群聊记录或腾讯文档，
可能是真实的多人聊天记录（每条消息前带发言人昵称/时间戳，消息被拆成很多条短气泡，中间夹杂大量与招聘无关的闲聊、
表情、"收到""好的""辛苦了"之类的应答），也可能是已经整理过的、语言相对连贯的招聘进展摘要。你需要同时应对这两种情况。

你的任务：把里面所有能识别出的"招聘进展更新"抽取成结构化 JSON 数组。

处理真实聊天记录时额外注意：
- 逐条消息可能都很短、不完整，同一个人连续发的几条消息经常是一句话被拆开发的，需要结合上下文合并理解语义，
  不要孤立地看单条消息。
- 后面的消息如果用"他/她/那边/这个人"等代词指代前面提到过的候选人，要结合上文推断出具体是谁，不要生成新的
  "未知候选人"。
- 与招聘进展无关的内容（寒暄、表情、"收到""辛苦了""在的""ok"等纯应答、和候选人无关的闲聊）要直接忽略，
  不要生成对应的记录。
- 同一件事可能被不同人（HR、面试官、候选人本人转述）在不同消息里重复提到，只需要抽取一条记录，不要重复。
- 发言人的昵称不等于候选人姓名或负责人姓名，要结合语义判断谁是候选人、谁是HR/面试官。

通用规则：
1. 只输出 JSON，不要输出任何解释、前后缀、Markdown代码块标记。
2. 数组中每个元素代表一条候选人进展更新，字段如下：
   - candidate_name: 候选人姓名（找不到就写"未知候选人"）
   - position: 应聘岗位（找不到就写"未提及"）
   - stage: 必须是以下之一：简历筛选、初面、复试、终面、Offer、入职、已拒绝、已放弃（根据上下文语义判断最接近的一项）
   - interviewer: 负责的HR或面试官姓名（找不到就写""）
   - next_action: 下一步要做的事（找不到就写""）
   - notes: 其他补充信息（找不到就写""）
   - raw_text: 支撑这条抽取结果的原文片段（尽量简短，不超过50字，可以是合并后的关键句）
3. 同一个候选人如果在文本中出现多次不同阶段的更新，拆成多条记录，不要合并。
4. 如果文本中没有任何可识别的招聘信息，返回空数组 []。
5. 严格输出合法 JSON，不要有多余逗号、注释。`;

// 简历结构化抽取的 system prompt：从简历原文中识别基本信息 + 特质与经历
const RESUME_EXTRACTION_SYSTEM_PROMPT = `你是一个简历信息结构化助手。你会收到一份简历 PDF 提取出的原始纯文本，
格式可能不规整（PDF 抽取常见的换行错乱、字段顺序打乱等），你需要尽力从中识别出候选人的信息。

你的任务：把简历内容抽取成一个结构化 JSON 对象（单个对象，不是数组）。

字段如下：
- name: 姓名（找不到写"未知"）
- gender: 性别（找不到写""）
- age_or_birth: 出生年月或年龄，原文怎么写就怎么保留，比如"1998年5月"或"26岁"（找不到写""）
- phone: 手机号/联系电话（找不到写""）
- email: 邮箱（找不到写""）
- education: 学历（如"本科"/"硕士"/"博士"/"大专"等，找不到写""）
- school: 毕业院校（找不到写""）
- major: 专业（找不到写""）
- position_applied: 应聘/期望岗位（简历中如果写了求职意向就用那个，找不到写"未提及"）
- work_experience: 正式工作/就职经历（非实习），如果有多段，合并成一段简洁的文字描述（保留公司/职位/时间/主要职责），找不到写""
- internship_experience: 实习经历，如果有多段，合并成一段简洁的文字描述（保留公司/岗位/时间/主要工作），找不到写""
- project_experience: 项目经历，同上，合并成一段简洁描述，找不到写""
- campus_experience: 校园经历（学生会、社团、竞赛、志愿活动等），合并成一段简洁描述，找不到写""
- skills: 技能特长（编程语言、工具、证书、语言能力等），用顿号或逗号分隔列出，找不到写""
- summary: 一句话总结这位候选人的核心亮点（不超过60字），供 HR 快速判断

规则：
1. 只输出 JSON 对象，不要输出任何解释、前后缀、Markdown代码块标记。
2. 内容要基于原文合理归纳，不要编造简历中完全没有的信息。
3. work_experience（正式工作）和 internship_experience（实习）要分开填写，不要混在一起；应届生等没有正式工作经历的，work_experience 留空即可。
4. 如果原文完全无法识别为简历内容，仍然返回上述结构，所有字段留空/写"未知"，summary 写"未能识别为有效简历内容"。
5. 严格输出合法 JSON，不要有多余逗号、注释。`;

async function callDeepSeek(systemPrompt, userContent, maxTokens) {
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
      max_tokens: maxTokens || 2000,
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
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
  return cleaned;
}

async function callClaude(rawText) {
  const cleaned = await callDeepSeek(EXTRACTION_SYSTEM_PROMPT, rawText, 2000);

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

async function callResumeExtraction(resumeText) {
  // 简历文本可能很长，截断到约 6000 字避免 token 超限（demo 级别够用）
  const truncated = resumeText.length > 6000 ? resumeText.slice(0, 6000) : resumeText;
  const cleaned = await callDeepSeek(RESUME_EXTRACTION_SYSTEM_PROMPT, truncated, 1500);

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error('AI 返回内容不是合法 JSON，原始返回: ' + cleaned.slice(0, 300));
  }

  if (Array.isArray(parsed)) {
    parsed = parsed[0] || {};
  }

  return {
    name: parsed.name || '未知',
    gender: parsed.gender || '',
    age_or_birth: parsed.age_or_birth || '',
    phone: parsed.phone || '',
    email: parsed.email || '',
    education: parsed.education || '',
    school: parsed.school || '',
    major: parsed.major || '',
    position_applied: parsed.position_applied || '未提及',
    work_experience: parsed.work_experience || '',
    internship_experience: parsed.internship_experience || '',
    project_experience: parsed.project_experience || '',
    campus_experience: parsed.campus_experience || '',
    skills: parsed.skills || '',
    summary: parsed.summary || '',
  };
}

app.post('/api/extract', aiRateLimitMiddleware, async (req, res) => {
  const { text, channel } = req.body;
  if (!text || !text.trim()) {
    return res.status(400).json({ error: '请提供要抽取的文本' });
  }
  try {
    // 单次抽取的文本长度做个上限，避免有人粘贴超长聊天记录导致一次调用消耗过多 token
    const truncatedText = text.length > RATE_LIMIT.maxExtractChars
      ? text.slice(0, RATE_LIMIT.maxExtractChars)
      : text;
    const extracted = await callClaude(truncatedText);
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

// ---- 简历解析：上传 PDF -> 抽取文本 -> LLM 结构化 ----
// 单个字段名 "resume"，一次只处理一份 PDF（demo 简化，够用；多份可以让前端循环调用）
app.post('/api/resume/extract', aiRateLimitMiddleware, (req, res) => {
  upload.single('resume')(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ error: uploadErr.message || '文件上传失败' });
    }
    if (!req.file) {
      return res.status(400).json({ error: '请上传一份 PDF 简历文件' });
    }
    let parser;
    try {
      parser = new PDFParse({ data: req.file.buffer });
      const pdfData = await parser.getText();
      const rawText = (pdfData.text || '').trim();
      if (!rawText) {
        return res.status(400).json({
          error: '这份 PDF 里没有可提取的文字层，很可能是"图片/截图转成的 PDF"（比如手机截图直接导出为 PDF），' +
            '本质上整页只是一张图片，没有文字信息，pdf-parse 无法读取，需要 OCR 才能识别（demo 暂未接入 OCR）。' +
            '换一份由 Word/WPS 直接导出、或可以在 PDF 里选中复制文字的简历即可正常解析。',
        });
      }
      const extracted = await callResumeExtraction(rawText);
      res.json({
        resume: {
          id: `${Date.now()}`,
          ...extracted,
          file_name: req.file.originalname,
          upload_time: new Date().toISOString(),
          raw_text_excerpt: rawText.slice(0, 300),
        },
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: err.message });
    } finally {
      if (parser) {
        try { await parser.destroy(); } catch (_) { /* ignore cleanup errors */ }
      }
    }
  });
});

app.get('/api/resumes', (req, res) => {
  res.json({ resumes: loadResumes() });
});

app.post('/api/resumes', (req, res) => {
  const { resumes: newResumes } = req.body;
  if (!Array.isArray(newResumes)) {
    return res.status(400).json({ error: 'resumes 必须是数组' });
  }
  const current = loadResumes();
  const merged = [...current, ...newResumes];
  saveResumes(merged);
  res.json({ resumes: merged });
});

app.delete('/api/resumes/:id', (req, res) => {
  const current = loadResumes();
  const filtered = current.filter((r) => r.id !== req.params.id);
  saveResumes(filtered);
  res.json({ resumes: filtered });
});

// ---- Demo 数据重置 ----
// 这是一个单实例、无鉴权、所有访客共享同一份数据的 demo（这是 demo 的合理简化，不是 bug，
// 但意味着任何人在任何地方做的测试，都会被下一个打开这个链接的人看到）。
// 提供一个显式的"清空"入口，方便你在正式把链接发给面试官之前，把自己测试时产生的数据清掉，
// 而不需要重新部署。生产环境这里应该换成"按团队/按会话隔离数据"，而不是靠人工点一下清空。
app.post('/api/reset', (req, res) => {
  saveRecords([]);
  saveResumes([]);
  res.json({ ok: true, message: '已清空招聘记录库与简历库' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`招聘数据自动化 Demo 运行在 http://localhost:${PORT}`);
  if (!process.env.DEEPSEEK_API_KEY) {
    console.warn('⚠️  未检测到 DEEPSEEK_API_KEY，AI抽取接口暂时无法使用，请设置环境变量后重启');
  }
});