'use strict';

// 数据层：SQLite（better-sqlite3）。
// 相对 demo 的 JSON 文件，这里解决了四类真实问题：
//   1. 并发写：JSON 文件 read-modify-write 会互相覆盖，SQLite 有事务。
//   2. 持久化：容器重启不再丢数据（DB 文件落在挂载卷）。
//   3. 多租户：所有业务表带 workspace_id，查询强制带租户条件。
//   4. 可追溯：created_at / updated_at / created_by 统一维护，不再靠前端传。

const fs = require('fs');
const path = require('path');

const config = require('./config');

let db;

// better-sqlite3 是原生模块，必须与运行它的 Node 主版本匹配。
// 同一台机器装了两个 Node（nvm、多个安装目录、包装器 shim）时，
// npm install 用的是 A、启动用的是 B，就会在启动那一刻抛 NODE_MODULE_VERSION。
// 注意：这个错误实际发生在 new Database() 时才触发（better-sqlite3 内部惰性加载 .node），
// 所以 require 和构造两处都要过一遍翻译，否则原始堆栈会直接甩给用户。
function explainNativeError(err) {
  const detail = String(err && err.message ? err.message : err);
  if (!detail.includes('NODE_MODULE_VERSION')) return null;

  const compiled = /compiled against a different Node\.js version using\s*NODE_MODULE_VERSION\s*(\d+)/i.exec(detail);
  const required = /requires\s*NODE_MODULE_VERSION\s*(\d+)/i.exec(detail);
  const hint = [
    `数据库原生模块与当前 Node 版本不匹配（当前 ${process.version}，ABI ${process.versions.modules}`,
    compiled ? `，模块按 ABI ${compiled[1]} 编译` : '',
    required ? `，运行中的 Node 需要 ABI ${required[1]}` : '',
    '）。',
    '',
    '原因：装依赖和启动用的不是同一个 Node。这台机器上有多个 Node 时很常见。',
    '处理办法：',
    '  1. 用准备长期运行的那个 node 重新编译：npm rebuild better-sqlite3',
    '  2. 或删掉 node_modules 后重装：npm install',
    '  3. where node 确认 npm install 与 npm start 指向同一个可执行文件',
  ].join('');

  const friendly = new Error(hint);
  friendly.code = 'NATIVE_MODULE_ABI_MISMATCH';
  friendly.cause = err;
  return friendly;
}

function loadDatabaseClass() {
  try {
    // eslint-disable-next-line global-require
    return require('better-sqlite3');
  } catch (err) {
    const friendly = explainNativeError(err);
    if (friendly) throw friendly;

    const other = new Error(`数据库原生模块加载失败：${String(err && err.message ? err.message : err)}`);
    other.code = 'NATIVE_MODULE_LOAD_FAILED';
    other.cause = err;
    throw other;
  }
}

function nowIso() {
  return new Date().toISOString();
}

const MIGRATIONS = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE IF NOT EXISTS workspaces (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id   INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        email          TEXT NOT NULL,
        name           TEXT NOT NULL DEFAULT '',
        role           TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
        password_hash  TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
        created_at     TEXT NOT NULL,
        last_login_at  TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);

      CREATE TABLE IF NOT EXISTS sessions (
        id          TEXT PRIMARY KEY,
        user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        ip          TEXT NOT NULL DEFAULT '',
        user_agent  TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS records (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        candidate_name TEXT NOT NULL DEFAULT '未知候选人',
        position      TEXT NOT NULL DEFAULT '未提及',
        stage         TEXT NOT NULL,
        interviewer   TEXT NOT NULL DEFAULT '',
        next_action   TEXT NOT NULL DEFAULT '',
        notes         TEXT NOT NULL DEFAULT '',
        raw_text      TEXT NOT NULL DEFAULT '',
        channel       TEXT NOT NULL DEFAULT '企业微信群',
        status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
        dedupe_key    TEXT,
        created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_records_ws ON records(workspace_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_records_stage ON records(workspace_id, stage);
      -- SQLite 中 NULL 互不相等，因此不写 partial index 也能允许多条 dedupe_key 为空；
      -- 非 partial 的唯一索引才能被 INSERT ... ON CONFLICT 直接命中。
      CREATE UNIQUE INDEX IF NOT EXISTS idx_records_dedupe ON records(workspace_id, dedupe_key);

      CREATE TABLE IF NOT EXISTS resumes (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name          TEXT NOT NULL DEFAULT '未知',
        gender        TEXT NOT NULL DEFAULT '',
        age_or_birth  TEXT NOT NULL DEFAULT '',
        phone         TEXT NOT NULL DEFAULT '',
        email         TEXT NOT NULL DEFAULT '',
        education     TEXT NOT NULL DEFAULT '',
        school        TEXT NOT NULL DEFAULT '',
        major         TEXT NOT NULL DEFAULT '',
        position_applied TEXT NOT NULL DEFAULT '未提及',
        work_experience TEXT NOT NULL DEFAULT '',
        internship_experience TEXT NOT NULL DEFAULT '',
        project_experience TEXT NOT NULL DEFAULT '',
        campus_experience TEXT NOT NULL DEFAULT '',
        skills        TEXT NOT NULL DEFAULT '',
        summary       TEXT NOT NULL DEFAULT '',
        file_name     TEXT NOT NULL DEFAULT '',
        file_size     INTEGER NOT NULL DEFAULT 0,
        raw_text      TEXT NOT NULL DEFAULT '',
        status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
        dedupe_key    TEXT,
        created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resumes_ws ON resumes(workspace_id, status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_resumes_dedupe ON resumes(workspace_id, dedupe_key);

      CREATE TABLE IF NOT EXISTS ai_usage (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
        kind          TEXT NOT NULL,
        ok            INTEGER NOT NULL DEFAULT 1,
        prompt_chars  INTEGER NOT NULL DEFAULT 0,
        duration_ms   INTEGER NOT NULL DEFAULT 0,
        error_code    TEXT,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ws_time ON ai_usage(workspace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_user_time ON ai_usage(user_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id  INTEGER REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
        action        TEXT NOT NULL,
        target_type   TEXT NOT NULL DEFAULT '',
        target_id     TEXT NOT NULL DEFAULT '',
        detail        TEXT NOT NULL DEFAULT '',
        ip            TEXT NOT NULL DEFAULT '',
        created_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ws_time ON audit_logs(workspace_id, created_at DESC);
    `,
  },
];

function migrate(conn) {
  conn.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(conn.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    const run = conn.transaction(() => {
      conn.exec(m.sql);
      conn.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(m.id, nowIso());
    });
    run();
  }
}

function init() {
  if (db) return db;

  const file = config.db.file;
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const Database = loadDatabaseClass();
  try {
    db = new Database(file);
  } catch (err) {
    const friendly = explainNativeError(err);
    if (friendly) throw friendly;
    throw err;
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function getDb() {
  if (!db) return init();
  return db;
}

function close() {
  if (db) {
    db.close();
    db = null;
  }
}

// ---------- workspaces / users ----------

const workspaces = {
  create({ name }) {
    const info = getDb()
      .prepare('INSERT INTO workspaces (name, created_at) VALUES (?, ?)')
      .run(name, nowIso());
    return workspaces.findById(info.lastInsertRowid);
  },
  findById(id) {
    return getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(id) || null;
  },
  count() {
    return getDb().prepare('SELECT COUNT(*) AS c FROM workspaces').get().c;
  },
};

const users = {
  findByEmail(email) {
    return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email) || null;
  },
  findById(id) {
    return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
  },
  listByWorkspace(workspaceId) {
    return getDb()
      .prepare('SELECT id, email, name, role, status, created_at, last_login_at FROM users WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId);
  },
  create({ workspaceId, email, name, role, passwordHash }) {
    const info = getDb()
      .prepare(
        `INSERT INTO users (workspace_id, email, name, role, password_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(workspaceId, email, name, role, passwordHash, nowIso());
    return users.findById(info.lastInsertRowid);
  },
  setLastLogin(id) {
    getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), id);
  },
  updatePassword(id, passwordHash) {
    getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
  },
  count() {
    return getDb().prepare('SELECT COUNT(*) AS c FROM users').get().c;
  },
};

const sessions = {
  create({ id, userId, expiresAt, ip, userAgent }) {
    getDb()
      .prepare(
        `INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, nowIso(), expiresAt, ip || '', userAgent || '');
  },
  findValid(id) {
    const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      sessions.destroy(id);
      return null;
    }
    return row;
  },
  destroy(id) {
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id);
  },
  destroyByUser(userId) {
    getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  },
  purgeExpired() {
    return getDb().prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso()).changes;
  },
};

// ---------- records ----------

const RECORD_SORTS = {
  updated_at: 'updated_at DESC, id DESC',
  created_at: 'created_at DESC, id DESC',
  candidate: 'candidate_name ASC, id DESC',
  stage: 'stage ASC, id DESC',
};

const records = {
  list({ workspaceId, stage, position, channel, q, page = 1, pageSize = 20, sort = 'updated_at' }) {
    const where = ['workspace_id = ?', "status = 'active'"];
    const params = [workspaceId];
    if (stage) {
      where.push('stage = ?');
      params.push(stage);
    }
    if (position) {
      where.push('position = ?');
      params.push(position);
    }
    if (channel) {
      where.push('channel = ?');
      params.push(channel);
    }
    if (q) {
      where.push('(candidate_name LIKE ? OR position LIKE ? OR interviewer LIKE ? OR notes LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const orderSql = RECORD_SORTS[sort] || RECORD_SORTS.updated_at;
    const total = getDb().prepare(`SELECT COUNT(*) AS c FROM records ${whereSql}`).get(...params).c;
    const limit = Math.min(Math.max(pageSize, 1), 100);
    const offset = (Math.max(page, 1) - 1) * limit;
    const items = getDb()
      .prepare(`SELECT * FROM records ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total, page: Math.max(page, 1), pageSize: limit, pages: Math.max(1, Math.ceil(total / limit)) };
  },

  createMany({ workspaceId, userId, items }) {
    const db = getDb();
    const insert = db.prepare(
      `INSERT INTO records
        (workspace_id, candidate_name, position, stage, interviewer, next_action, notes, raw_text,
         channel, status, dedupe_key, created_by, created_at, updated_at)
       VALUES (@workspace_id, @candidate_name, @position, @stage, @interviewer, @next_action, @notes, @raw_text,
         @channel, 'active', @dedupe_key, @created_by, @created_at, @updated_at)
       ON CONFLICT(workspace_id, dedupe_key) DO NOTHING`,
    );
    const ts = nowIso();
    let inserted = 0;
    let skipped = 0;
    const run = db.transaction((rows) => {
      for (const r of rows) {
        const info = insert.run({
          workspace_id: workspaceId,
          candidate_name: r.candidate_name,
          position: r.position,
          stage: r.stage,
          interviewer: r.interviewer || '',
          next_action: r.next_action || '',
          notes: r.notes || '',
          raw_text: r.raw_text || '',
          channel: r.channel || '企业微信群',
          dedupe_key: r.dedupe_key || null,
          created_by: userId || null,
          created_at: ts,
          updated_at: ts,
        });
        if (info.changes > 0) inserted += 1;
        else skipped += 1;
      }
    });
    run(items);
    return { inserted, skipped };
  },

  update({ workspaceId, id, patch }) {
    const fields = ['candidate_name', 'position', 'stage', 'interviewer', 'next_action', 'notes', 'channel'];
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (patch[f] !== undefined) {
        sets.push(`${f} = ?`);
        params.push(patch[f]);
      }
    }
    if (!sets.length) return records.findById({ workspaceId, id });
    sets.push('updated_at = ?');
    params.push(nowIso(), workspaceId, id);
    const info = getDb()
      .prepare(`UPDATE records SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ? AND status = 'active'`)
      .run(...params);
    if (info.changes === 0) return null;
    return records.findById({ workspaceId, id });
  },

  findById({ workspaceId, id }) {
    return (
      getDb()
        .prepare("SELECT * FROM records WHERE workspace_id = ? AND id = ? AND status = 'active'")
        .get(workspaceId, id) || null
    );
  },

  softDelete({ workspaceId, id }) {
    const info = getDb()
      .prepare("UPDATE records SET status = 'deleted', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active'")
      .run(nowIso(), workspaceId, id);
    return info.changes > 0;
  },

  softDeleteMany({ workspaceId, ids }) {
    const db = getDb();
    const stmt = db.prepare(
      "UPDATE records SET status = 'deleted', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active'",
    );
    let count = 0;
    const run = db.transaction((list) => {
      for (const id of list) {
        count += stmt.run(nowIso(), workspaceId, id).changes;
      }
    });
    run(ids);
    return count;
  },

  stats({ workspaceId, from, to }) {
    const params = [workspaceId];
    let where = "status = 'active' AND workspace_id = ?";
    if (from) {
      where += ' AND created_at >= ?';
      params.push(from);
    }
    if (to) {
      where += ' AND created_at < ?';
      params.push(to);
    }
    const byStage = getDb()
      .prepare(`SELECT stage, COUNT(*) AS c FROM records WHERE ${where} GROUP BY stage`)
      .all(...params);
    const byPosition = getDb()
      .prepare(`SELECT position, COUNT(*) AS c FROM records WHERE ${where} GROUP BY position ORDER BY c DESC LIMIT 12`)
      .all(...params);
    const byChannel = getDb()
      .prepare(`SELECT channel, COUNT(*) AS c FROM records WHERE ${where} GROUP BY channel`)
      .all(...params);
    const total = getDb().prepare(`SELECT COUNT(*) AS c FROM records WHERE ${where}`).get(...params).c;
    return { total, byStage, byPosition, byChannel };
  },

  distinctPositions({ workspaceId }) {
    return getDb()
      .prepare(
        "SELECT DISTINCT position FROM records WHERE workspace_id = ? AND status = 'active' AND position <> '' ORDER BY position",
      )
      .all(workspaceId)
      .map((r) => r.position);
  },
};

// ---------- resumes ----------

const resumes = {
  list({ workspaceId, education, positionApplied, q, page = 1, pageSize = 20 }) {
    const where = ['workspace_id = ?', "status = 'active'"];
    const params = [workspaceId];
    if (education) {
      where.push('education = ?');
      params.push(education);
    }
    if (positionApplied) {
      where.push('position_applied = ?');
      params.push(positionApplied);
    }
    if (q) {
      where.push('(name LIKE ? OR school LIKE ? OR major LIKE ? OR skills LIKE ? OR position_applied LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = getDb().prepare(`SELECT COUNT(*) AS c FROM resumes ${whereSql}`).get(...params).c;
    const limit = Math.min(Math.max(pageSize, 1), 100);
    const offset = (Math.max(page, 1) - 1) * limit;
    const items = getDb()
      .prepare(`SELECT * FROM resumes ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total, page: Math.max(page, 1), pageSize: limit, pages: Math.max(1, Math.ceil(total / limit)) };
  },

  createMany({ workspaceId, userId, items }) {
    const db = getDb();
    const insert = db.prepare(
      `INSERT INTO resumes
        (workspace_id, name, gender, age_or_birth, phone, email, education, school, major, position_applied,
         work_experience, internship_experience, project_experience, campus_experience, skills, summary,
         file_name, file_size, raw_text, status, dedupe_key, created_by, created_at, updated_at)
       VALUES (@workspace_id, @name, @gender, @age_or_birth, @phone, @email, @education, @school, @major, @position_applied,
         @work_experience, @internship_experience, @project_experience, @campus_experience, @skills, @summary,
         @file_name, @file_size, @raw_text, 'active', @dedupe_key, @created_by, @created_at, @updated_at)
       ON CONFLICT(workspace_id, dedupe_key) DO NOTHING`,
    );
    const ts = nowIso();
    let inserted = 0;
    let skipped = 0;
    const run = db.transaction((rows) => {
      for (const r of rows) {
        const info = insert.run({
          workspace_id: workspaceId,
          name: r.name || '未知',
          gender: r.gender || '',
          age_or_birth: r.age_or_birth || '',
          phone: r.phone || '',
          email: r.email || '',
          education: r.education || '',
          school: r.school || '',
          major: r.major || '',
          position_applied: r.position_applied || '未提及',
          work_experience: r.work_experience || '',
          internship_experience: r.internship_experience || '',
          project_experience: r.project_experience || '',
          campus_experience: r.campus_experience || '',
          skills: r.skills || '',
          summary: r.summary || '',
          file_name: r.file_name || '',
          file_size: r.file_size || 0,
          raw_text: r.raw_text || '',
          dedupe_key: r.dedupe_key || null,
          created_by: userId || null,
          created_at: ts,
          updated_at: ts,
        });
        if (info.changes > 0) inserted += 1;
        else skipped += 1;
      }
    });
    run(items);
    return { inserted, skipped };
  },

  update({ workspaceId, id, patch }) {
    const fields = [
      'name', 'gender', 'age_or_birth', 'phone', 'email', 'education', 'school', 'major',
      'position_applied', 'work_experience', 'internship_experience', 'project_experience',
      'campus_experience', 'skills', 'summary',
    ];
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (patch[f] !== undefined) {
        sets.push(`${f} = ?`);
        params.push(patch[f]);
      }
    }
    if (!sets.length) return resumes.findById({ workspaceId, id });
    sets.push('updated_at = ?');
    params.push(nowIso(), workspaceId, id);
    const info = getDb()
      .prepare(`UPDATE resumes SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ? AND status = 'active'`)
      .run(...params);
    if (info.changes === 0) return null;
    return resumes.findById({ workspaceId, id });
  },

  findById({ workspaceId, id }) {
    return (
      getDb()
        .prepare("SELECT * FROM resumes WHERE workspace_id = ? AND id = ? AND status = 'active'")
        .get(workspaceId, id) || null
    );
  },

  softDelete({ workspaceId, id }) {
    const info = getDb()
      .prepare("UPDATE resumes SET status = 'deleted', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active'")
      .run(nowIso(), workspaceId, id);
    return info.changes > 0;
  },

  stats({ workspaceId }) {
    const byEducation = getDb()
      .prepare(
        "SELECT CASE WHEN education = '' THEN '未填写' ELSE education END AS education, COUNT(*) AS c FROM resumes WHERE workspace_id = ? AND status = 'active' GROUP BY education",
      )
      .all(workspaceId);
    const byPosition = getDb()
      .prepare(
        "SELECT position_applied, COUNT(*) AS c FROM resumes WHERE workspace_id = ? AND status = 'active' GROUP BY position_applied ORDER BY c DESC LIMIT 12",
      )
      .all(workspaceId);
    const total = getDb()
      .prepare("SELECT COUNT(*) AS c FROM resumes WHERE workspace_id = ? AND status = 'active'")
      .get(workspaceId).c;
    return { total, byEducation, byPosition };
  },
};

// ---------- ai usage / quota ----------

const usage = {
  record({ workspaceId, userId, kind, ok, promptChars, durationMs, errorCode }) {
    getDb()
      .prepare(
        `INSERT INTO ai_usage (workspace_id, user_id, kind, ok, prompt_chars, duration_ms, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(workspaceId, userId || null, kind, ok ? 1 : 0, promptChars || 0, durationMs || 0, errorCode || null, nowIso());
  },

  // 配额判定要基于落库数据，进程重启后依然有效
  countSince({ workspaceId, userId, sinceIso }) {
    const wsCount = getDb()
      .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE workspace_id = ? AND ok = 1 AND created_at >= ?")
      .get(workspaceId, sinceIso).c;
    const userCount = userId
      ? getDb()
          .prepare("SELECT COUNT(*) AS c FROM ai_usage WHERE user_id = ? AND ok = 1 AND created_at >= ?")
          .get(userId, sinceIso).c
      : 0;
    const globalCount = getDb()
      .prepare('SELECT COUNT(*) AS c FROM ai_usage WHERE ok = 1 AND created_at >= ?')
      .get(sinceIso).c;
    return { workspace: wsCount, user: userCount, global: globalCount };
  },

  summary({ workspaceId, sinceIso }) {
    const row = getDb()
      .prepare(
        `SELECT COUNT(*) AS calls,
                SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok_calls,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed_calls
         FROM ai_usage WHERE workspace_id = ? AND created_at >= ?`,
      )
      .get(workspaceId, sinceIso);
    return {
      calls: row.calls || 0,
      okCalls: row.ok_calls || 0,
      failedCalls: row.failed_calls || 0,
    };
  },
};

const audit = {
  log({ workspaceId, userId, action, targetType, targetId, detail, ip }) {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (workspace_id, user_id, action, target_type, target_id, detail, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workspaceId || null,
        userId || null,
        action,
        targetType || '',
        targetId === undefined || targetId === null ? '' : String(targetId),
        detail || '',
        ip || '',
        nowIso(),
      );
  },
  list({ workspaceId, limit = 50 }) {
    return getDb()
      .prepare('SELECT * FROM audit_logs WHERE workspace_id = ? ORDER BY id DESC LIMIT ?')
      .all(workspaceId, limit);
  },
};

module.exports = {
  init,
  getDb,
  close,
  nowIso,
  workspaces,
  users,
  sessions,
  records,
  resumes,
  usage,
  audit,
};
