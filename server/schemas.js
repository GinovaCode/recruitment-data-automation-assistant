'use strict';

// 运行时校验：所有写接口的入参必须先过 schema。
// demo 里直接把 req.body 塞进文件；真实产品必须假设客户端会发任何东西。

const { z } = require('zod');

// 说明：zod v4 的 z.enum 直接接受字符串字面量数组，下面按这个写法使用。

const STAGES = ['简历筛选', '初面', '复试', '终面', 'Offer', '入职', '已拒绝', '已放弃'];
const CHANNELS = ['企业微信群', '腾讯文档', '手动录入', '邮件', '其他'];

const trimmed = (max, { min = 0 } = {}) =>
  z
    .string()
    .transform((s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim())
    .refine((s) => s.length >= min, { message: `至少 ${min} 个字符` })
    .refine((s) => s.length <= max, { message: `不能超过 ${max} 个字符` });

const emailSchema = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254, { message: '邮箱格式不正确' });

const passwordSchema = z.string().min(8, '口令至少 8 位').max(200, '口令过长');

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, '请输入口令').max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

const createUserSchema = z.object({
  email: emailSchema,
  name: trimmed(60, { min: 1 }),
  password: passwordSchema,
  role: z.enum(['admin', 'member']).default('member'),
});

const recordInputSchema = z.object({
  candidate_name: trimmed(60, { min: 1 }),
  position: trimmed(80).default('未提及'),
  stage: z.enum(STAGES),
  interviewer: trimmed(60).default(''),
  next_action: trimmed(300).default(''),
  notes: trimmed(2000).default(''),
  raw_text: trimmed(2000).default(''),
  channel: z.enum(CHANNELS).default('企业微信群'),
});

const recordsCreateSchema = z.object({
  records: z.array(recordInputSchema).min(1, '至少提交一条记录').max(100, '单次最多提交 100 条'),
  // 幂等键：前端重试或用户重复点击时，避免把同一批数据写两遍
  idempotencyKey: trimmed(120).optional(),
});

const recordUpdateSchema = recordInputSchema.partial().refine(
  (v) => Object.keys(v).length > 0,
  { message: '没有需要更新的字段' },
);

const recordsBulkDeleteSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
});

const resumeInputSchema = z.object({
  name: trimmed(60).default('未知'),
  gender: trimmed(10).default(''),
  age_or_birth: trimmed(40).default(''),
  phone: trimmed(30).default(''),
  email: trimmed(120).default(''),
  education: trimmed(40).default(''),
  school: trimmed(120).default(''),
  major: trimmed(120).default(''),
  position_applied: trimmed(80).default('未提及'),
  work_experience: trimmed(4000).default(''),
  internship_experience: trimmed(4000).default(''),
  project_experience: trimmed(4000).default(''),
  campus_experience: trimmed(4000).default(''),
  skills: trimmed(1000).default(''),
  summary: trimmed(300).default(''),
  file_name: trimmed(255).default(''),
  file_size: z.number().int().nonnegative().default(0),
  raw_text: trimmed(20000).default(''),
});

const resumesCreateSchema = z.object({
  resumes: z.array(resumeInputSchema).min(1, '至少提交一份简历').max(50, '单次最多提交 50 份'),
  idempotencyKey: trimmed(120).optional(),
});

const resumeUpdateSchema = resumeInputSchema.partial().refine(
  (v) => Object.keys(v).length > 0,
  { message: '没有需要更新的字段' },
);

const extractSchema = z.object({
  text: trimmed(50000, { min: 1 }),
  channel: z.enum(CHANNELS).default('企业微信群'),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  q: trimmed(80).optional(),
  stage: z.enum(STAGES).optional(),
  position: trimmed(80).optional(),
  channel: z.enum(CHANNELS).optional(),
  education: trimmed(40).optional(),
  positionApplied: trimmed(80).optional(),
  sort: z.enum(['updated_at', 'created_at', 'candidate', 'stage']).optional(),
});

const dashboardQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

function formatIssues(error) {
  return error.issues.map((i) => ({
    field: i.path.join('.') || '_',
    message: i.message,
  }));
}

module.exports = {
  STAGES,
  CHANNELS,
  loginSchema,
  changePasswordSchema,
  createUserSchema,
  recordInputSchema,
  recordsCreateSchema,
  recordUpdateSchema,
  recordsBulkDeleteSchema,
  resumeInputSchema,
  resumesCreateSchema,
  resumeUpdateSchema,
  extractSchema,
  paginationSchema,
  dashboardQuerySchema,
  formatIssues,
};
