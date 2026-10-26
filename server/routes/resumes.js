'use strict';

// 简历库：与 records 同构，额外处理文件元信息与去重。

const express = require('express');
const db = require('../db');
const { asyncHandler, validate, audit } = require('../middleware');
const { notFound, badRequest } = require('../lib/errors');
const { resumesCreateSchema, resumeUpdateSchema, paginationSchema } = require('../schemas');
const { buildIdempotencyKey, buildResumeDedupeKey } = require('../services/quota');

const router = express.Router();

function toPublic(row) {
  return {
    id: row.id,
    name: row.name,
    gender: row.gender,
    ageOrBirth: row.age_or_birth,
    phone: row.phone,
    email: row.email,
    education: row.education,
    school: row.school,
    major: row.major,
    positionApplied: row.position_applied,
    workExperience: row.work_experience,
    internshipExperience: row.internship_experience,
    projectExperience: row.project_experience,
    campusExperience: row.campus_experience,
    skills: row.skills,
    summary: row.summary,
    fileName: row.file_name,
    fileSize: row.file_size,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

router.get(
  '/',
  validate(paginationSchema, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.validatedQuery;
    const result = db.resumes.list({ workspaceId: req.auth.workspace.id, ...q });
    res.json({
      resumes: result.items.map(toPublic),
      pagination: { page: result.page, pageSize: result.pageSize, total: result.total, pages: result.pages },
    });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('简历 ID 不合法');
    const row = db.resumes.findById({ workspaceId: req.auth.workspace.id, id });
    if (!row) throw notFound('简历不存在或已删除');
    res.json({ resume: { ...toPublic(row), rawText: row.raw_text } });
  }),
);

router.post(
  '/',
  validate(resumesCreateSchema),
  asyncHandler(async (req, res) => {
    const { resumes: incoming, idempotencyKey } = req.body;
    const workspaceId = req.auth.workspace.id;

    const rows = incoming.map((r, idx) => ({
      ...r,
      dedupe_key: idempotencyKey
        ? buildIdempotencyKey('resumes', idempotencyKey, idx)
        : buildResumeDedupeKey(r),
    }));

    const result = db.resumes.createMany({ workspaceId, userId: req.auth.user.id, items: rows });
    audit(req, 'resume.create', { targetType: 'resume', detail: `inserted=${result.inserted}` });
    res.status(201).json(result);
  }),
);

router.patch(
  '/:id',
  validate(resumeUpdateSchema),
  asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('简历 ID 不合法');

    const updated = db.resumes.update({ workspaceId: req.auth.workspace.id, id, patch: req.body });
    if (!updated) throw notFound('简历不存在或已删除');

    audit(req, 'resume.update', { targetType: 'resume', targetId: id });
    res.json({ resume: toPublic(updated) });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('简历 ID 不合法');

    const ok = db.resumes.softDelete({ workspaceId: req.auth.workspace.id, id });
    if (!ok) throw notFound('简历不存在或已删除');

    audit(req, 'resume.delete', { targetType: 'resume', targetId: id });
    res.json({ ok: true });
  }),
);

module.exports = router;
module.exports.toPublic = toPublic;
