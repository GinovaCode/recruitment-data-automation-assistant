'use strict';

// AI 抽取接口：文本抽取 + 简历 PDF 解析。
// 与 demo 的关键差别：配额落库、AI 未配置返回 503 而不是 500、简历原文入库供追溯、
// 单次返回条数有上限、所有错误都带稳定错误码。

const express = require('express');
const multer = require('multer');

const config = require('../config');
const { asyncHandler, validate, audit } = require('../middleware');
const { badRequest } = require('../lib/errors');
const { extractSchema } = require('../schemas');
const { withUsage } = require('../services/quota');
const ai = require('../services/ai');
const { extractPdfText } = require('../services/pdf');
const logger = require('../lib/logger');

const router = express.Router();

// 只接受 PDF，且限制体积；文件仅存内存，解析完即释放，不落盘
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.upload.maxBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    const isPdfMime = file.mimetype === 'application/pdf';
    const isPdfName = /\.pdf$/i.test(file.originalname || '');
    if (!isPdfMime && !isPdfName) {
      return cb(badRequest('只支持 PDF 格式的简历文件'));
    }
    cb(null, true);
  },
});

router.post(
  '/text',
  validate(extractSchema),
  asyncHandler(async (req, res) => {
    const { text, channel } = req.body;
    const workspaceId = req.auth.workspace.id;

    const result = await withUsage(
      { workspaceId, userId: req.auth.user.id, kind: 'extract_text', requestId: req.id },
      () => ai.extractRecordsFromText(text, req.id),
    );

    audit(req, 'ai.extract_text', { detail: `records=${result.items.length}` });
    res.json({
      records: result.items.map((item) => ({ ...item, channel })),
      meta: { count: result.items.length, durationMs: result.durationMs },
    });
  }),
);

router.post(
  '/resume',
  (req, res, next) => {
    upload.single('resume')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(badRequest(`文件过大，请上传 ${Math.round(config.upload.maxBytes / 1024 / 1024)}MB 以内的 PDF`));
      }
      return next(err);
    });
  },
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('请上传一份 PDF 简历文件');

    const workspaceId = req.auth.workspace.id;
    const { text, pageCount } = await extractPdfText(req.file.buffer);

    const result = await withUsage(
      { workspaceId, userId: req.auth.user.id, kind: 'extract_resume', requestId: req.id },
      () => ai.extractResumeFromText(text, req.id),
    );

    audit(req, 'ai.extract_resume', { detail: `file=${req.file.originalname}` });
    logger.info(
      { requestId: req.id, workspaceId, pageCount, chars: text.length },
      '简历解析完成',
    );

    res.json({
      resume: {
        ...result.resume,
        file_name: req.file.originalname,
        file_size: req.file.size,
        // 原文入库，便于后续人工复核抽取结果是否正确
        raw_text: text.slice(0, 20000),
      },
      meta: { durationMs: result.durationMs, pageCount, chars: text.length },
    });
  }),
);

// 前端用它判断「AI 能不能用」，避免用户点了按钮才报错
router.get(
  '/status',
  asyncHandler(async (req, res) => {
    res.json({ configured: ai.isConfigured(), model: ai.isConfigured() ? config.ai.model : null });
  }),
);

module.exports = router;
