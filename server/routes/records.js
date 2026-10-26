'use strict';

// 招聘记录：列表（分页/筛选/排序）、新增（幂等 + 去重）、更新、删除（单条与批量）。
// 每条查询都带 workspace_id，跨租户读取在 SQL 层就不可能发生。

const express = require('express');
const db = require('../db');
const { asyncHandler, validate, audit } = require('../middleware');
const { notFound, badRequest } = require('../lib/errors');
const {
  recordsCreateSchema,
  recordUpdateSchema,
  recordsBulkDeleteSchema,
  paginationSchema,
  STAGES,
} = require('../schemas');
const { buildIdempotencyKey, idempotencyPrefix, buildRecordDedupeKey } = require('../services/quota');

const router = express.Router();

function toPublic(row) {
  return {
    id: row.id,
    candidateName: row.candidate_name,
    position: row.position,
    stage: row.stage,
    interviewer: row.interviewer,
    nextAction: row.next_action,
    notes: row.notes,
    rawText: row.raw_text,
    channel: row.channel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

router.get(
  '/',
  validate(paginationSchema, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.validatedQuery;
    const result = db.records.list({ workspaceId: req.auth.workspace.id, ...q });
    res.json({
      records: result.items.map(toPublic),
      pagination: { page: result.page, pageSize: result.pageSize, total: result.total, pages: result.pages },
      facets: { positions: db.records.distinctPositions({ workspaceId: req.auth.workspace.id }), stages: STAGES },
    });
  }),
);

router.post(
  '/',
  validate(recordsCreateSchema),
  asyncHandler(async (req, res) => {
    const { records: incoming, idempotencyKey } = req.body;
    const workspaceId = req.auth.workspace.id;

    // 显式幂等键：整批数据只允许落一次（同一 key 的任意行已存在即视为重复提交）
    if (idempotencyKey) {
      const existing = db
        .getDb()
        .prepare('SELECT id FROM records WHERE workspace_id = ? AND dedupe_key LIKE ? LIMIT 1')
        .get(workspaceId, idempotencyPrefix('records', idempotencyKey));
      if (existing) {
        return res.status(200).json({ inserted: 0, skipped: incoming.length, idempotent: true });
      }
    }

    const rows = incoming.map((r, idx) => ({
      ...r,
      dedupe_key: idempotencyKey
        ? buildIdempotencyKey('records', idempotencyKey, idx)
        : buildRecordDedupeKey(r),
    }));

    const result = db.records.createMany({
      workspaceId,
      userId: req.auth.user.id,
      items: rows,
    });
    audit(req, 'record.create', { targetType: 'record', detail: `inserted=${result.inserted}` });
    res.status(201).json(result);
  }),
);

router.patch(
  '/:id',
  validate(recordUpdateSchema),
  asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('记录 ID 不合法');

    const updated = db.records.update({ workspaceId: req.auth.workspace.id, id, patch: req.body });
    if (!updated) throw notFound('记录不存在或已删除');

    audit(req, 'record.update', { targetType: 'record', targetId: id });
    res.json({ record: toPublic(updated) });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('记录 ID 不合法');

    const ok = db.records.softDelete({ workspaceId: req.auth.workspace.id, id });
    if (!ok) throw notFound('记录不存在或已删除');

    audit(req, 'record.delete', { targetType: 'record', targetId: id });
    res.json({ ok: true });
  }),
);

router.post(
  '/bulk-delete',
  validate(recordsBulkDeleteSchema),
  asyncHandler(async (req, res) => {
    const count = db.records.softDeleteMany({
      workspaceId: req.auth.workspace.id,
      ids: req.body.ids,
    });
    audit(req, 'record.bulk_delete', { detail: `count=${count}` });
    res.json({ deleted: count });
  }),
);

module.exports = router;
module.exports.toPublic = toPublic;
