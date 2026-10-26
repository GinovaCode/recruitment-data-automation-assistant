'use strict';

// 看板数据：聚合在服务端一次算完，前端不再拉全量数据自己统计。
// demo 是「前端拉全表再 reduce」，数据量一大就崩；这里改成 SQL 聚合 + 时间窗口。

const express = require('express');
const db = require('../db');
const config = require('../config');
const { asyncHandler, validate } = require('../middleware');
const { dashboardQuerySchema, STAGES } = require('../schemas');
const { startOfTodayIso } = require('../services/quota');

const router = express.Router();

function sinceIso(days) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return d.toISOString();
}

router.get(
  '/',
  validate(dashboardQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const { days } = req.validatedQuery;
    const workspaceId = req.auth.workspace.id;
    const from = sinceIso(days);

    const recordStats = db.records.stats({ workspaceId, from });
    const resumeStats = db.resumes.stats({ workspaceId });
    const usageToday = db.usage.summary({ workspaceId, sinceIso: startOfTodayIso() });
    const usageWindow = db.usage.summary({ workspaceId, sinceIso: from });
    // 当前用户的日用量：前端要能显示「你自己今天还剩几次」，而不是只有工作区总量
    const myUsage = db.usage.countSince({
      workspaceId,
      userId: req.auth.user.id,
      sinceIso: startOfTodayIso(),
    });

    // 漏斗按固定阶段顺序输出，缺的阶段补 0，保证图表不会因为数据缺失而错位
    const stageMap = new Map(recordStats.byStage.map((r) => [r.stage, r.c]));
    const funnel = STAGES.map((stage) => ({ stage, count: stageMap.get(stage) || 0 }));

    res.json({
      range: { days, from },
      overview: {
        records: recordStats.total,
        resumes: resumeStats.total,
        aiCallsToday: usageToday.okCalls,
        aiCallsInRange: usageWindow.calls,
        aiFailedInRange: usageWindow.failedCalls,
      },
      quota: {
        usedToday: usageToday.okCalls,
        dailyPerWorkspace: config.quota.dailyPerWorkspace,
        dailyPerUser: config.quota.dailyPerUser,
        usedTodayByMe: myUsage.user,
      },
      records: {
        byStage: recordStats.byStage,
        funnel,
        byPosition: recordStats.byPosition,
        byChannel: recordStats.byChannel,
      },
      resumes: {
        byEducation: resumeStats.byEducation,
        byPosition: resumeStats.byPosition,
      },
    });
  }),
);

// 审计日志：谁在什么时候导入了什么，产品必须能回答这个问题
router.get(
  '/activity',
  asyncHandler(async (req, res) => {
    const rows = db.audit.list({ workspaceId: req.auth.workspace.id, limit: 50 });
    res.json({
      activity: rows.map((r) => ({
        id: r.id,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        detail: r.detail,
        userId: r.user_id,
        createdAt: r.created_at,
      })),
    });
  }),
);

module.exports = router;
