'use strict';

// AI 服务层：把「调模型 + 解析 JSON + 归一化 + 计费计量」收在一处。
// demo 把这些揉在路由里，导致限流、错误处理、字段兜底互相纠缠。

const config = require('../config');
const { AppError, unavailable } = require('../lib/errors');
const logger = require('../lib/logger');
const { STAGES } = require('../schemas');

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

// 模型偶发返回 ```json 包裹或前后夹带说明，这里做收敛，避免上层解析爆炸
function stripCodeFence(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const firstBrace = s.search(/[[{]/);
  if (firstBrace > 0) s = s.slice(firstBrace);
  const lastBrace = Math.max(s.lastIndexOf(']'), s.lastIndexOf('}'));
  if (lastBrace !== -1) s = s.slice(0, lastBrace + 1);
  return s;
}

function isConfigured() {
  return Boolean(config.ai.apiKey);
}

async function callDeepSeek(systemPrompt, userContent, maxTokens, requestId) {
  if (!isConfigured()) {
    throw unavailable('AI 服务未配置（缺少 DEEPSEEK_API_KEY），请联系管理员');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${config.ai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.ai.apiKey}`,
      },
      body: JSON.stringify({
        model: config.ai.model,
        max_tokens: maxTokens,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      logger.error({ requestId, status: response.status, body: errText.slice(0, 500) }, '上游 AI 接口返回错误');
      if (response.status === 429) {
        throw new AppError('AI 服务当前繁忙，请稍后重试', {
          status: 503,
          code: 'AI_UPSTREAM_BUSY',
          expose: true,
        });
      }
      throw new AppError('AI 服务调用失败', {
        status: 502,
        code: 'AI_UPSTREAM_ERROR',
        expose: true,
      });
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new AppError('AI 未返回有效内容', { status: 502, code: 'AI_EMPTY_RESPONSE', expose: true });
    }
    return { content: stripCodeFence(content), durationMs: Date.now() - startedAt };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new AppError('AI 服务响应超时，请稍后重试', { status: 504, code: 'AI_TIMEOUT', expose: true });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function safeParseJson(raw, requestId) {
  try {
    return JSON.parse(raw);
  } catch (e) {
    logger.warn({ requestId, sample: String(raw).slice(0, 300) }, 'AI 返回内容不是合法 JSON');
    throw new AppError('AI 返回格式异常，请重试或调整输入文本', {
      status: 502,
      code: 'AI_INVALID_JSON',
      expose: true,
    });
  }
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max).trim() : '');

async function extractRecordsFromText(text, requestId) {
  const truncated = text.length > config.ai.maxExtractChars ? text.slice(0, config.ai.maxExtractChars) : text;
  const { content, durationMs } = await callDeepSeek(EXTRACTION_SYSTEM_PROMPT, truncated, 2000, requestId);
  const parsed = safeParseJson(content, requestId);
  if (!Array.isArray(parsed)) {
    throw new AppError('AI 返回内容结构不符合预期', { status: 502, code: 'AI_INVALID_SHAPE', expose: true });
  }

  const items = parsed.slice(0, 100).map((item) => {
    const rawStage = str(item?.stage, 20);
    return {
      candidate_name: str(item?.candidate_name, 60) || '未知候选人',
      position: str(item?.position, 80) || '未提及',
      stage: STAGES.includes(rawStage) ? rawStage : '简历筛选',
      interviewer: str(item?.interviewer, 60),
      next_action: str(item?.next_action, 300),
      notes: str(item?.notes, 2000),
      raw_text: str(item?.raw_text, 2000),
    };
  });

  return { items, durationMs, promptChars: truncated.length };
}

async function extractResumeFromText(rawText, requestId) {
  const truncated = rawText.length > config.ai.maxResumeChars ? rawText.slice(0, config.ai.maxResumeChars) : rawText;
  const { content, durationMs } = await callDeepSeek(RESUME_EXTRACTION_SYSTEM_PROMPT, truncated, 1500, requestId);
  let parsed = safeParseJson(content, requestId);
  if (Array.isArray(parsed)) parsed = parsed[0] || {};
  if (typeof parsed !== 'object' || parsed === null) {
    throw new AppError('AI 返回内容结构不符合预期', { status: 502, code: 'AI_INVALID_SHAPE', expose: true });
  }

  return {
    resume: {
      name: str(parsed.name, 60) || '未知',
      gender: str(parsed.gender, 10),
      age_or_birth: str(parsed.age_or_birth, 40),
      phone: str(parsed.phone, 30),
      email: str(parsed.email, 120),
      education: str(parsed.education, 40),
      school: str(parsed.school, 120),
      major: str(parsed.major, 120),
      position_applied: str(parsed.position_applied, 80) || '未提及',
      work_experience: str(parsed.work_experience, 4000),
      internship_experience: str(parsed.internship_experience, 4000),
      project_experience: str(parsed.project_experience, 4000),
      campus_experience: str(parsed.campus_experience, 4000),
      skills: str(parsed.skills, 1000),
      summary: str(parsed.summary, 300),
    },
    durationMs,
    promptChars: truncated.length,
  };
}

module.exports = {
  isConfigured,
  extractRecordsFromText,
  extractResumeFromText,
  EXTRACTION_SYSTEM_PROMPT,
  RESUME_EXTRACTION_SYSTEM_PROMPT,
};
