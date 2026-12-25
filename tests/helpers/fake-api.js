// ---------------------------------------------------------------------------
// 测试用的内存假后端：按 backend/repo/ 的语义实现实体接口
//
// 只给前端 store 测试用（不连真 SQLite）。能做的：
//   · seedFromState(state) 把前端 state 里的项目 / 环境 / 偏好灌进来
//   · calls 记录每次请求 { method, url, path, query, body }
//   · on(method, path, handler) 挂自定义路由（覆盖默认实现或补 /api/execute 等）
//
// 行为和真后端对齐的要点：
//   · 写接口带行级 rev，baseRev 给了且对不上 → 409 { conflict:true, entity, current }
//   · 每次写都推进 seq，并记一条 changes
//   · 删除目录只删选中的目录子树与其中请求；批量删除不连带清理无关空目录
//   · 删脚本会把请求与方案步骤里对它的引用清掉
// ---------------------------------------------------------------------------
const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

const jsonReply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

let uidSeq = 0;
const genId = (prefix) => `${prefix}-${(uidSeq += 1)}`;

const ok = (value) => (value === undefined || value === null ? '' : String(value));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const arr = (v) => (Array.isArray(v) ? v : []);

export function createFakeApi() {
  const db = {
    projects: [],
    environments: [],
    prefs: { activeEnvId: '', activeUserId: '', settings: {} },
    seq: 0,
    changes: [],
  };
  const calls = [];
  const overrides = new Map();

  const bump = (entity, entityId, projectId, op) => {
    db.seq += 1;
    db.changes.push({ seq: db.seq, entity, entityId, projectId: projectId || '', op, at: db.seq });
    return db.seq;
  };

  const findProject = (pid) => db.projects.find((p) => p.id === pid) || null;
  const findRequest = (rid) => {
    for (const p of db.projects) {
      const r = p.requests.find((x) => x.id === rid);
      if (r) return { project: p, request: r };
    }
    return null;
  };
  const findDir = (did) => {
    for (const p of db.projects) {
      const d = p.dirs.find((x) => x.id === did);
      if (d) return { project: p, dir: d };
    }
    return null;
  };
  const findPlan = (planId) => {
    for (const p of db.projects) {
      const plan = p.plans.find((x) => x.id === planId);
      if (plan) return { project: p, plan };
    }
    return null;
  };
  const findPlanGroup = (gid) => {
    for (const p of db.projects) {
      const g = p.planGroups.find((x) => x.id === gid);
      if (g) return { project: p, group: g };
    }
    return null;
  };
  const findScript = (sid) => {
    for (const p of db.projects) {
      const s = p.publicScripts.find((x) => x.id === sid);
      if (s) return { project: p, script: s };
    }
    return null;
  };
  const findEnv = (eid) => db.environments.find((e) => e.id === eid) || null;

  const checkRev = (row, baseRev, entity) => {
    if (baseRev === undefined || baseRev === null || baseRev === '') return null;
    // 与后端 _base_rev + check_rev 对齐：URL query 里的数字字符串先转 int，其余非整数拒绝
    const n = typeof baseRev === 'number' ? baseRev
      : (typeof baseRev === 'string' && /^-?\d+$/.test(baseRev.trim()) ? Number(baseRev.trim()) : NaN);
    if (!Number.isInteger(n)) {
      return jsonReply({ error: 'baseRev 必须是整数', code: 'bad-base-rev' }, 400);
    }
    if (n === Number(row.rev || 1)) return null;
    return jsonReply({ error: '数据已在别处被修改', code: 'conflict', conflict: true, entity, current: clone(row) }, 409);
  };

  const nextSort = (list) => list.reduce((m, x) => Math.max(m, Number(x.sort) || 0), -1) + 1;

  const projectSummary = (p) => ({
    id: p.id,
    name: p.name,
    description: p.description || '',
    sort: p.sort || 0,
    rev: p.rev || 1,
    counts: { dirs: arr(p.dirs).length, requests: arr(p.requests).length, plans: arr(p.plans).length },
  });

  const envSummary = (e) => ({ id: e.id, projectId: e.projectId, name: e.name || '', rev: e.rev || 1 });

  const listEnvs = (pid) => db.environments.filter((e) => e.projectId === pid).map(clone);

  const normalizeProjectRow = (p) => {
    const out = clone(p);
    out.description = out.description || '';
    out.sort = isNum(out.sort) ? out.sort : 0;
    out.rev = isNum(out.rev) ? out.rev : 1;
    out.dirs = arr(out.dirs).map((d, i) => ({
      ...d,
      parentId: d.parentId || '',
      sort: isNum(d.sort) ? d.sort : i,
      rev: isNum(d.rev) ? d.rev : 1,
    }));
    out.requests = arr(out.requests).map((r, i) => ({
      ...r,
      dirId: r.dirId || '',
      sort: isNum(r.sort) ? r.sort : i,
      rev: isNum(r.rev) ? r.rev : 1,
    }));
    out.planGroups = arr(out.planGroups).map((g, i) => ({
      ...g,
      sort: isNum(g.sort) ? g.sort : i,
      rev: isNum(g.rev) ? g.rev : 1,
    }));
    out.plans = arr(out.plans).map((pl, i) => ({
      ...pl,
      groupId: pl.groupId || '',
      sort: isNum(pl.sort) ? pl.sort : i,
      rev: isNum(pl.rev) ? pl.rev : 1,
      steps: arr(pl.steps).map((s) => ({ ...s, id: s.id || genId('step') })),
      vars: arr(pl.vars),
    }));
    out.publicScripts = arr(out.publicScripts).map((s, i) => ({
      ...s,
      scope: s.scope || 'both',
      script: ok(s.script),
      sort: isNum(s.sort) ? s.sort : i,
      rev: isNum(s.rev) ? s.rev : 1,
    }));
    return out;
  };

  const normalizeEnvRow = (env) => ({
    ...clone(env),
    groups: arr(env.groups).map((g) => ({ ...g, vars: arr(g.vars) })),
    users: arr(env.users).map((u) => ({ ...u, vars: arr(u.vars) })),
    rev: isNum(env.rev) ? env.rev : 1,
  });

  // ---- 内容整份同步（import / content / duplicate 共用） ----
  const replaceProjectTree = (project, incoming, merge = false) => {
    const keepRev = (list, oldList, key = 'id') => {
      const oldById = new Map((oldList || []).map((x) => [x[key], x]));
      const seen = new Set();
      const mapped = arr(list).map((item) => {
        seen.add(item[key]);
        const old = oldById.get(item[key]);
        const next = clone(item);
        const strip = (o) => {
          const c = { ...o };
          delete c.rev;
          delete c.baseRev;
          return JSON.stringify(c);
        };
        const same = old && strip(old) === strip(next);
        next.rev = old ? (same ? (old.rev || 1) : (old.rev || 1) + 1) : 1;
        return next;
      });
      if (merge) (oldList || []).forEach((x) => {
        if (!seen.has(x[key])) mapped.push(clone(x));
      });
      return mapped;
    };
    project.dirs = keepRev(
      arr(incoming.dirs).map((d, i) => ({ ...d, parentId: d.parentId || '', sort: isNum(d.sort) ? d.sort : i })),
      project.dirs
    );
    project.requests = keepRev(
      arr(incoming.requests).map((r, i) => ({ ...r, dirId: r.dirId || '', sort: isNum(r.sort) ? r.sort : i })),
      project.requests
    );
    project.planGroups = keepRev(
      arr(incoming.planGroups).map((g, i) => ({ ...g, sort: isNum(g.sort) ? g.sort : i })),
      project.planGroups
    );
    project.plans = keepRev(
      arr(incoming.plans).map((pl, i) => ({
        ...pl,
        groupId: pl.groupId || '',
        sort: isNum(pl.sort) ? pl.sort : i,
        steps: arr(pl.steps).map((s) => ({ ...s, id: s.id || genId('step') })),
        vars: arr(pl.vars),
      })),
      project.plans
    );
    project.publicScripts = keepRev(
      arr(incoming.publicScripts).map((s, i) => ({
        ...s,
        scope: s.scope || 'both',
        script: ok(s.script),
        sort: isNum(s.sort) ? s.sort : i,
      })),
      project.publicScripts
    );
  };

  const replaceProjectEnvs = (pid, incoming, merge = false) => {
    const old = db.environments.filter((e) => e.projectId === pid);
    const oldById = new Map(old.map((e) => [e.id, e]));
    const keep = new Set();
    arr(incoming).forEach((raw) => {
      if (!raw || !raw.id) return;
      keep.add(raw.id);
      const prev = oldById.get(raw.id);
      const next = normalizeEnvRow({ ...raw, projectId: pid });
      const strip = (o) => {
        const c = { ...o };
        delete c.rev;
        return JSON.stringify(c);
      };
      if (prev) next.rev = strip(prev) === strip(next) ? (prev.rev || 1) : (prev.rev || 1) + 1;
      if (prev) {
        db.environments[db.environments.indexOf(prev)] = next;
      } else {
        db.environments.push(next);
      }
      bump('env', next.id, pid, 'upsert');
    });
    old.forEach((e) => {
      if (!merge && !keep.has(e.id)) {
        db.environments.splice(db.environments.indexOf(e), 1);
        bump('env', e.id, pid, 'delete');
        if (db.prefs.activeEnvId === e.id) {
          db.prefs.activeEnvId = '';
          db.prefs.activeUserId = '';
          bump('prefs', 'prefs', '', 'upsert');
        }
      }
    });
  };

  const duplicateProject = (pid, body) => {
    const src = findProject(pid);
    if (!src) return jsonReply({ error: '项目不存在', code: 'not_found' }, 404);
    const newPid = genId('prj');
    const idMap = new Map();
    const mapId = (old) => {
      if (!old) return '';
      if (!idMap.has(old)) idMap.set(old, genId('x'));
      return idMap.get(old);
    };
    const remapRequest = (r) => {
      const doc = clone(r);
      doc.id = mapId(r.id);
      doc.dirId = mapId(r.dirId || '');
      if (doc.preScriptId) doc.preScriptId = mapId(doc.preScriptId);
      if (doc.postScriptId) doc.postScriptId = mapId(doc.postScriptId);
      delete doc.rev;
      return doc;
    };
    const copy = {
      id: newPid,
      name: ok(body && body.name).trim() || `${src.name} copy`,
      description: src.description || '',
      sort: db.projects.length,
      rev: 1,
      dirs: src.dirs.map((d) => ({ id: mapId(d.id), name: d.name, parentId: mapId(d.parentId || ''), sort: d.sort || 0, rev: 1 })),
      requests: src.requests.map(remapRequest).map((r) => ({ ...r, rev: 1 })),
      planGroups: src.planGroups.map((g) => ({ id: mapId(g.id), name: g.name, sort: g.sort || 0, rev: 1 })),
      plans: src.plans.map((pl) => {
        const cfg = clone(pl);
        cfg.id = mapId(pl.id);
        cfg.groupId = mapId(pl.groupId || '');
        cfg.steps = arr(pl.steps).map((s) => {
          const step = clone(s);
          step.id = genId('step');
          step.sourceId = mapId(s.sourceId || '');
          if (step.request && typeof step.request === 'object') step.request = remapRequest(step.request);
          return step;
        });
        delete cfg.rev;
        cfg.rev = 1;
        return cfg;
      }),
      publicScripts: src.publicScripts.map((s) => ({
        id: mapId(s.id),
        name: s.name,
        scope: s.scope || 'both',
        script: ok(s.script),
        sort: s.sort || 0,
        rev: 1,
      })),
    };
    db.projects.push(copy);
    db.environments
      .filter((e) => e.projectId === pid)
      .forEach((env) => {
        const c = clone(env);
        c.id = mapId(env.id);
        c.projectId = newPid;
        c.users = arr(env.users).map((u) => ({ ...u, id: genId('u') }));
        c.rev = 1;
        db.environments.push(c);
      });
    const seq = bump('project', newPid, newPid, 'upsert');
    return jsonReply({ project: clone(copy), seq }, 201);
  };

  const moveNodes = (pid, body) => {
    const project = findProject(pid);
    if (!project) return jsonReply({ error: '项目不存在', code: 'not_found' }, 404);
    const target = ok(body.targetParentId);
    const beforeId = ok(body.beforeId);
    const afterId = ok(body.afterId);
    const nodes = arr(body.nodes);
    const dirById = new Map(project.dirs.map((d) => [d.id, d]));
    const subtree = (root) => {
      const out = new Set([root]);
      let changed = true;
      while (changed) {
        changed = false;
        project.dirs.forEach((d) => {
          if (d.parentId && out.has(d.parentId) && !out.has(d.id)) {
            out.add(d.id);
            changed = true;
          }
        });
      }
      return out;
    };
    const movedKeys = new Set();
    nodes.forEach((node) => {
      if (!node) return;
      if (node.kind === 'dir') {
        const d = dirById.get(node.id);
        if (!d) return;
        if (target && (target === d.id || subtree(d.id).has(target))) return;
        d.parentId = target;
        movedKeys.add(`dir:${d.id}`);
      } else if (node.kind === 'req') {
        const r = project.requests.find((x) => x.id === node.id);
        if (!r) return;
        r.dirId = target;
        movedKeys.add(`req:${r.id}`);
      }
    });
    // 目标父级下的同级：未移动的保持原顺序，移动的按 nodes 顺序插到 before/after/末尾
    const siblings = [];
    project.dirs.forEach((d) => {
      if ((d.parentId || '') === target) siblings.push({ kind: 'dir', id: d.id, node: d });
    });
    project.requests.forEach((r) => {
      if ((r.dirId || '') === target) siblings.push({ kind: 'req', id: r.id, node: r });
    });
    siblings.sort((a, b) => (a.node.sort || 0) - (b.node.sort || 0) || a.id.localeCompare(b.id));
    const rest = siblings.filter((s) => !movedKeys.has(`${s.kind}:${s.id}`));
    const moved = siblings.filter((s) => movedKeys.has(`${s.kind}:${s.id}`));
    const order = new Map(nodes.map((n, i) => [`${n.kind}:${n.id}`, i]));
    moved.sort((a, b) => (order.get(`${a.kind}:${a.id}`) ?? 999) - (order.get(`${b.kind}:${b.id}`) ?? 999));
    let at = rest.length;
    if (beforeId) {
      const idx = rest.findIndex((s) => s.id === beforeId);
      if (idx >= 0) at = idx;
    } else if (afterId) {
      const idx = rest.findIndex((s) => s.id === afterId);
      if (idx >= 0) at = idx + 1;
    }
    const final = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
    final.forEach((s, i) => {
      if (s.node.sort !== i) {
        s.node.sort = i;
        s.node.rev = (s.node.rev || 1) + 1;
        bump(s.kind === 'dir' ? 'dir' : 'request', s.id, pid, 'upsert');
      }
    });
    // 被移走的节点也记一次变更（即使 sort 碰巧没变）
    moved.forEach((s) => bump(s.kind === 'dir' ? 'dir' : 'request', s.id, pid, 'upsert'));
    return jsonReply({ ok: true, seq: db.seq });
  };

  const deleteTree = (pid, body) => {
    const project = findProject(pid);
    if (!project) return jsonReply({ error: '项目不存在', code: 'not_found' }, 404);
    const reqIds = new Set(arr(body.requestIds).map(String));
    const dirIds = arr(body.dirIds).map(String);
    const subtree = (root) => {
      const out = new Set([root]);
      let changed = true;
      while (changed) {
        changed = false;
        project.dirs.forEach((d) => {
          if (d.parentId && out.has(d.parentId) && !out.has(d.id)) {
            out.add(d.id);
            changed = true;
          }
        });
      }
      return out;
    };
    const doomedDirs = new Set();
    dirIds.forEach((did) => subtree(did).forEach((x) => doomedDirs.add(x)));
    project.requests.forEach((r) => {
      if (doomedDirs.has(r.dirId)) reqIds.add(r.id);
    });
    const removedReqs = project.requests.filter((r) => reqIds.has(r.id));
    project.requests = project.requests.filter((r) => !reqIds.has(r.id));
    removedReqs.forEach((r) => bump('request', r.id, pid, 'delete'));
    // 只删选中的目录子树，绝不连带清理无关空目录或父目录
    const realDoomed = new Set(project.dirs.filter((d) => doomedDirs.has(d.id)).map((d) => d.id));
    const removedDirs = project.dirs.filter((d) => realDoomed.has(d.id));
    project.dirs = project.dirs.filter((d) => !realDoomed.has(d.id));
    removedDirs.forEach((d) => bump('dir', d.id, pid, 'delete'));
    return jsonReply({ ok: true, removed: { requests: removedReqs.length, dirs: removedDirs.length }, seq: db.seq });
  };

  const mergeRecordsFake = (body) => {
    let historyAdded = 0;
    let runsAdded = 0;
    arr(body && body.history).forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const copy = clone(raw);
      if (!copy.id) copy.id = genId('h');
      const dup = extra.history.some(
        (h) =>
          (copy.id && h.id === copy.id) ||
          (h.projectId === copy.projectId && h.at === copy.at && (h.requestId || '') === (copy.requestId || '') && (h.url || '') === (copy.url || ''))
      );
      if (dup) return;
      extra.history.push(copy);
      historyAdded += 1;
    });
    const runsMap = body && body.planRuns;
    if (runsMap && typeof runsMap === 'object') {
      Object.entries(runsMap).forEach(([planId, list]) => {
        const prev = arr(extra.planRuns[planId]);
        const next = [...prev];
        arr(list).forEach((r) => {
          if (!r || next.some((x) => x && x.at === r.at)) return;
          next.push(clone(r));
          runsAdded += 1;
        });
        if (next.length) extra.planRuns[planId] = next;
      });
    }
    return { historyAdded, runsAdded };
  };

  const handlers = [
    ['GET', /^\/api\/bootstrap$/, () => jsonReply({
      projects: db.projects.map(projectSummary),
      environments: db.environments.map(envSummary),
      activeEnvId: db.prefs.activeEnvId || '',
      activeUserId: db.prefs.activeUserId || '',
      settings: clone(db.prefs.settings || {}),
      prefs: clone(db.prefs),
      seq: db.seq,
    })],

    ['GET', /^\/api\/state\/meta$/, () => jsonReply({ revision: db.seq, mtime: String(Date.now()) })],

    ['GET', /^\/api\/changes$/, ({ query }) => {
      const since = Number(query.get('since') || 0) || 0;
      const pid = query.get('projectId') || '';
      const limit = Number(query.get('limit') || 500) || 500;
      let list = db.changes.filter((c) => c.seq > since);
      if (pid) list = list.filter((c) => c.projectId === pid);
      const page = list.slice(0, limit);
      return jsonReply({ changes: page, latestSeq: db.seq, hasMore: list.length > limit });
    }],

    ['GET', /^\/api\/projects\/([^/]+)$/, ({ m }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      return jsonReply({ project: clone(project), seq: db.seq });
    }],

    ['POST', /^\/api\/projects$/, ({ body }) => {
      const pid = ok(body.id).trim() || genId('prj');
      if (findProject(pid)) return jsonReply({ error: '项目 id 已存在', code: 'exists' }, 409);
      const project = normalizeProjectRow({
        id: pid,
        name: ok(body.name).trim() || '未命名项目',
        description: ok(body.description),
        sort: db.projects.length,
        rev: 1,
      });
      db.projects.push(project);
      const seq = bump('project', pid, pid, 'upsert');
      return jsonReply({ project: clone(project), seq }, 201);
    }],

    ['PATCH', /^\/api\/projects\/([^/]+)$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(project, body.baseRev, 'project');
      if (bad) return bad;
      if (body.name !== undefined) project.name = ok(body.name).trim() || project.name;
      if (body.description !== undefined) project.description = ok(body.description);
      project.rev = (project.rev || 1) + 1;
      const seq = bump('project', project.id, project.id, 'upsert');
      return jsonReply({ project: projectSummary(project), seq });
    }],

    ['DELETE', /^\/api\/projects\/([^/]+)$/, ({ m, query, body }) => {
      const pid = decodeURIComponent(m[1]);
      const project = findProject(pid);
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const baseRev = query.get('baseRev') ?? (body ? body.baseRev : undefined);
      const bad = checkRev(project, baseRev, 'project');
      if (bad) return bad;
      const removed = {
        requests: project.requests.length,
        dirs: project.dirs.length,
        plans: project.plans.length,
        planSteps: project.plans.reduce((n, p) => n + arr(p.steps).length, 0),
        planRuns: 0,
        history: 0,
        captureRecords: 0,
        environments: db.environments.filter((e) => e.projectId === pid).length,
      };
      const envIds = new Set(db.environments.filter((e) => e.projectId === pid).map((e) => e.id));
      db.projects.splice(db.projects.indexOf(project), 1);
      db.environments = db.environments.filter((e) => e.projectId !== pid);
      if (db.prefs.activeEnvId && envIds.has(db.prefs.activeEnvId)) {
        db.prefs.activeEnvId = '';
        db.prefs.activeUserId = '';
        bump('prefs', 'prefs', '', 'upsert');
      }
      const seq = bump('project', pid, pid, 'delete');
      return jsonReply({ ok: true, removed, seq });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/duplicate$/, ({ m, body }) => {
      return duplicateProject(decodeURIComponent(m[1]), body || {});
    }],

    ['POST', /^\/api\/projects\/import$/, ({ body }) => {
      const incoming = body && body.project;
      if (!incoming || typeof incoming !== 'object' || !Object.keys(incoming).length) {
        return jsonReply({ error: '缺少 project 对象', code: 'bad_request' }, 400);
      }
      const pid = ok(incoming.id).trim() || genId('prj');
      if (findProject(pid)) return jsonReply({ error: '项目 id 已存在', code: 'exists' }, 409);
      const project = normalizeProjectRow({
        ...incoming,
        id: pid,
        name: ok(incoming.name).trim() || '未命名项目',
        sort: db.projects.length,
        rev: 1,
      });
      project.dirs = arr(incoming.dirs);
      project.requests = arr(incoming.requests);
      project.planGroups = arr(incoming.planGroups);
      project.plans = arr(incoming.plans);
      project.publicScripts = arr(incoming.publicScripts);
      db.projects.push(project);
      replaceProjectEnvs(pid, body.environments);
      const imported = mergeRecordsFake(body);
      const seq = bump('project', pid, pid, 'upsert');
      return jsonReply({ project: clone(project), environments: listEnvs(pid), imported, warnings: [], seq }, 201);
    }],

    ['PUT', /^\/api\/projects\/([^/]+)\/content$/, ({ m, body }) => {
      const pid = decodeURIComponent(m[1]);
      const project = findProject(pid);
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const incoming = body && body.project;
      if (!incoming || typeof incoming !== 'object' || !Object.keys(incoming).length) {
        return jsonReply({ error: '缺少 project 对象', code: 'bad_request' }, 400);
      }
      const merge = !!(body && body.merge);
      let projChanged = false;
      if (incoming.name !== undefined) {
        const nextName = ok(incoming.name).trim() || project.name;
        if (nextName !== project.name) { project.name = nextName; projChanged = true; }
      }
      if (incoming.description !== undefined) {
        const nextDesc = ok(incoming.description);
        if (nextDesc !== project.description) { project.description = nextDesc; projChanged = true; }
      }
      replaceProjectTree(project, incoming, merge);
      replaceProjectEnvs(pid, body.environments, merge);
      if (projChanged) project.rev = (project.rev || 1) + 1;
      const imported = mergeRecordsFake(body);
      const seq = bump('project', pid, pid, 'upsert');
      return jsonReply({ project: clone(project), environments: listEnvs(pid), imported, warnings: [], seq });
    }],

    // ---- 目录 / 请求 ----
    ['POST', /^\/api\/projects\/([^/]+)\/dirs$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const name = ok(body.name).trim();
      if (!name) return jsonReply({ error: '目录名不能为空', code: 'bad_request' }, 400);
      const parentId = ok(body.parentId);
      if (parentId && !project.dirs.some((d) => d.id === parentId)) {
        return jsonReply({ error: '目标目录不存在', code: 'bad-parent' }, 400);
      }
      const dir = {
        id: ok(body.id).trim() || genId('dir'),
        name,
        parentId,
        sort: isNum(body.sort) ? body.sort : nextSort(project.dirs.filter((d) => (d.parentId || '') === parentId)),
        rev: 1,
      };
      project.dirs.push(dir);
      const seq = bump('dir', dir.id, project.id, 'upsert');
      return jsonReply({ dir: clone(dir), seq }, 201);
    }],

    ['PATCH', /^\/api\/dirs\/([^/]+)$/, ({ m, body }) => {
      const found = findDir(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '目录不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.dir, body.baseRev, 'dir');
      if (bad) return bad;
      if (body.name !== undefined) found.dir.name = ok(body.name).trim() || found.dir.name;
      if (body.parentId !== undefined) found.dir.parentId = ok(body.parentId);
      if (body.sort !== undefined) found.dir.sort = Number(body.sort) || 0;
      found.dir.rev = (found.dir.rev || 1) + 1;
      const seq = bump('dir', found.dir.id, found.project.id, 'upsert');
      return jsonReply({ dir: clone(found.dir), seq });
    }],

    ['DELETE', /^\/api\/dirs\/([^/]+)$/, ({ m, query }) => {
      const found = findDir(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '目录不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.dir, query.get('baseRev'), 'dir');
      if (bad) return bad;
      const { project, dir } = found;
      const parent = dir.parentId || '';
      let movedDirs = 0;
      let movedReqs = 0;
      project.dirs.forEach((d) => {
        if (d.parentId === dir.id) {
          d.parentId = parent;
          d.rev = (d.rev || 1) + 1;
          movedDirs += 1;
          bump('dir', d.id, project.id, 'upsert');
        }
      });
      project.requests.forEach((r) => {
        if (r.dirId === dir.id) {
          r.dirId = parent;
          r.rev = (r.rev || 1) + 1;
          movedReqs += 1;
          bump('request', r.id, project.id, 'upsert');
        }
      });
      project.dirs.splice(project.dirs.indexOf(dir), 1);
      const seq = bump('dir', dir.id, project.id, 'delete');
      return jsonReply({ ok: true, movedDirs, movedRequests: movedReqs, seq });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/requests$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const src = body && body.request;
      if (!src || typeof src !== 'object') {
        return jsonReply({ error: '缺少 request 对象', code: 'bad_request' }, 400);
      }
      const rid = ok(src.id || body.id).trim() || genId('req');
      const dirId = body.dirId !== undefined ? ok(body.dirId) : ok(src.dirId);
      if (dirId && !project.dirs.some((d) => d.id === dirId)) {
        return jsonReply({ error: '目标目录不存在', code: 'bad-parent' }, 400);
      }
      const sort = isNum(src.sort) ? src.sort : isNum(body.sort) ? body.sort : nextSort(project.requests.filter((r) => (r.dirId || '') === dirId));
      const doc = { ...clone(src), id: rid, dirId, sort, rev: 1 };
      delete doc.rev;
      doc.rev = 1;
      project.requests.push(doc);
      const seq = bump('request', rid, project.id, 'upsert');
      return jsonReply({ request: clone(doc), seq }, 201);
    }],

    ['PUT', /^\/api\/requests\/([^/]+)$/, ({ m, body }) => {
      const found = findRequest(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '接口不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.request, body.baseRev, 'request');
      if (bad) return bad;
      const src = body && body.request;
      if (!src || typeof src !== 'object') {
        return jsonReply({ error: '缺少 request 对象', code: 'bad_request' }, 400);
      }
      const next = { ...clone(src), id: found.request.id };
      if (src.dirId !== undefined) next.dirId = ok(src.dirId);
      if (src.sort !== undefined) next.sort = Number(src.sort) || 0;
      next.rev = (found.request.rev || 1) + 1;
      Object.assign(found.request, next);
      const seq = bump('request', found.request.id, found.project.id, 'upsert');
      return jsonReply({ request: clone(found.request), seq });
    }],

    ['DELETE', /^\/api\/requests\/([^/]+)$/, ({ m, query }) => {
      const found = findRequest(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '接口不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.request, query.get('baseRev'), 'request');
      if (bad) return bad;
      found.project.requests.splice(found.project.requests.indexOf(found.request), 1);
      const seq = bump('request', found.request.id, found.project.id, 'delete');
      return jsonReply({ ok: true, seq });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/tree\/move$/, ({ m, body }) => {
      return moveNodes(decodeURIComponent(m[1]), body || {});
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/tree\/delete$/, ({ m, body }) => {
      return deleteTree(decodeURIComponent(m[1]), body || {});
    }],

    // ---- 方案 / 方案目录 ----
    ['POST', /^\/api\/projects\/([^/]+)\/plans$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const src = body && typeof body === 'object' ? body : {};
      const plan = {
        ...clone(src),
        id: ok(src.id).trim() || genId('plan'),
        name: ok(src.name).trim() || '未命名方案',
        groupId: ok(src.groupId),
        sort: isNum(src.sort) ? src.sort : nextSort(project.plans),
        rev: 1,
        steps: arr(src.steps).map((s) => ({ ...s, id: s.id || genId('step') })),
        vars: arr(src.vars),
      };
      if (plan.groupId && !project.planGroups.some((g) => g.id === plan.groupId)) plan.groupId = '';
      project.plans.push(plan);
      const seq = bump('plan', plan.id, project.id, 'upsert');
      return jsonReply({ plan: clone(plan), seq }, 201);
    }],

    ['PUT', /^\/api\/plans\/([^/]+)$/, ({ m, body }) => {
      const found = findPlan(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.plan, body.baseRev, 'plan');
      if (bad) return bad;
      const src = body && body.plan;
      if (!src || typeof src !== 'object') {
        return jsonReply({ error: '缺少 plan 对象', code: 'bad_request' }, 400);
      }
      const next = {
        ...clone(src),
        id: found.plan.id,
        groupId: ok(src.groupId),
        rev: (found.plan.rev || 1) + 1,
        steps: 'steps' in src ? arr(src.steps).map((s) => ({ ...s, id: s.id || genId('step') })) : arr(found.plan.steps),
        vars: 'vars' in src ? arr(src.vars) : arr(found.plan.vars),
      };
      Object.assign(found.plan, next);
      const seq = bump('plan', found.plan.id, found.project.id, 'upsert');
      return jsonReply({ plan: clone(found.plan), seq });
    }],

    ['GET', /^\/api\/plans\/([^/]+)$/, ({ m }) => {
      const found = findPlan(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案不存在，可能已被删除', code: 'not_found' }, 404);
      return jsonReply({ plan: clone(found.plan) });
    }],
    ['PATCH', /^\/api\/plans\/([^/]+)\/data$/, ({ m, body }) => {
      const found = findPlan(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案不存在，可能已被删除', code: 'not_found' }, 404);
      const nextData = body.data !== undefined ? clone(body.data) : found.plan.data;
      const nextLimit = body.dataLimit !== undefined ? body.dataLimit : found.plan.dataLimit;
      const changed = JSON.stringify(found.plan.data) !== JSON.stringify(nextData)
        || found.plan.dataLimit !== nextLimit;
      found.plan.data = nextData;
      found.plan.dataLimit = nextLimit;
      // 测试数据落盘不推升方案正文 rev，避免和编辑正文互相 409
      const seq = changed ? bump('plan_data', found.plan.id, found.project.id, 'upsert') : db.seq;
      return jsonReply({ rev: found.plan.rev || 1, seq });
    }],

    ['PATCH', /^\/api\/plans\/([^/]+)$/, ({ m, body }) => {
      const found = findPlan(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.plan, body.baseRev, 'plan');
      if (bad) return bad;
      ['name', 'groupId', 'envId', 'userId', 'sort'].forEach((key) => {
        if (body[key] !== undefined) found.plan[key] = body[key];
      });
      if (found.plan.name !== undefined) found.plan.name = ok(found.plan.name).trim() || '未命名方案';
      found.plan.rev = (found.plan.rev || 1) + 1;
      const seq = bump('plan', found.plan.id, found.project.id, 'upsert');
      return jsonReply({ plan: clone(found.plan), seq });
    }],

    ['DELETE', /^\/api\/plans\/([^/]+)$/, ({ m, query }) => {
      const found = findPlan(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.plan, query.get('baseRev'), 'plan');
      if (bad) return bad;
      const steps = arr(found.plan.steps).length;
      found.project.plans.splice(found.project.plans.indexOf(found.plan), 1);
      const seq = bump('plan', found.plan.id, found.project.id, 'delete');
      return jsonReply({ ok: true, removed: { planRuns: 0, planSteps: steps }, seq });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/plan-groups$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const group = {
        id: ok(body.id).trim() || genId('pg'),
        name: ok(body.name).trim() || '未命名目录',
        sort: isNum(body.sort) ? body.sort : nextSort(project.planGroups),
        rev: 1,
      };
      project.planGroups.push(group);
      const seq = bump('plan_group', group.id, project.id, 'upsert');
      return jsonReply({ planGroup: clone(group), seq }, 201);
    }],

    ['PATCH', /^\/api\/plan-groups\/([^/]+)$/, ({ m, body }) => {
      const found = findPlanGroup(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案目录不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.group, body.baseRev, 'plan_group');
      if (bad) return bad;
      if (body.name !== undefined) found.group.name = ok(body.name).trim() || found.group.name;
      if (body.sort !== undefined) found.group.sort = Number(body.sort) || 0;
      found.group.rev = (found.group.rev || 1) + 1;
      const seq = bump('plan_group', found.group.id, found.project.id, 'upsert');
      return jsonReply({ planGroup: clone(found.group), seq });
    }],

    ['DELETE', /^\/api\/plan-groups\/([^/]+)$/, ({ m, query }) => {
      const found = findPlanGroup(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '方案目录不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.group, query.get('baseRev'), 'plan_group');
      if (bad) return bad;
      let ungrouped = 0;
      found.project.plans.forEach((pl) => {
        if (pl.groupId === found.group.id) {
          pl.groupId = '';
          pl.rev = (pl.rev || 1) + 1;
          ungrouped += 1;
          bump('plan', pl.id, found.project.id, 'upsert');
        }
      });
      found.project.planGroups.splice(found.project.planGroups.indexOf(found.group), 1);
      const seq = bump('plan_group', found.group.id, found.project.id, 'delete');
      return jsonReply({ ok: true, ungrouped, seq });
    }],

    // ---- 环境 / 偏好 / 公共脚本 ----
    ['GET', /^\/api\/projects\/([^/]+)\/environments$/, ({ m }) => {
      const pid = decodeURIComponent(m[1]);
      if (!findProject(pid)) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      return jsonReply({ environments: listEnvs(pid) });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/environments$/, ({ m, body }) => {
      const pid = decodeURIComponent(m[1]);
      if (!findProject(pid)) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const src = body && body.env && typeof body.env === 'object' ? body.env : body || {};
      const eid = ok(src.id).trim() || genId('env');
      const env = normalizeEnvRow({
        ...clone(src),
        id: eid,
        projectId: pid,
        name: ok(src.name).trim() || '新环境',
        groups: src.groups === undefined && src.users === undefined
          ? [{ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'baseUrl', value: '' }] }]
          : src.groups,
        users: src.users,
      });
      env.rev = 1;
      db.environments.push(env);
      const seq = bump('env', eid, pid, 'upsert');
      return jsonReply({ environment: clone(env), env: clone(env), seq }, 201);
    }],

    ['PUT', /^\/api\/environments\/([^/]+)$/, ({ m, body }) => {
      const env = findEnv(decodeURIComponent(m[1]));
      if (!env) return jsonReply({ error: '环境不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(env, body.baseRev, 'env');
      if (bad) return bad;
      const src = body && body.env && typeof body.env === 'object' ? body.env : body || {};
      const next = normalizeEnvRow({
        ...clone(src),
        id: env.id,
        projectId: env.projectId,
        name: ok(src.name).trim() || env.name,
      });
      next.rev = (env.rev || 1) + 1;
      Object.assign(env, next);
      const seq = bump('env', env.id, env.projectId, 'upsert');
      return jsonReply({ environment: clone(env), env: clone(env), seq });
    }],

    ['DELETE', /^\/api\/environments\/([^/]+)$/, ({ m, query }) => {
      const env = findEnv(decodeURIComponent(m[1]));
      if (!env) return jsonReply({ error: '环境不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(env, query.get('baseRev'), 'env');
      if (bad) return bad;
      db.environments.splice(db.environments.indexOf(env), 1);
      const prefs = {};
      if (db.prefs.activeEnvId === env.id) {
        const next = db.environments.find((e) => e.projectId === env.projectId);
        db.prefs.activeEnvId = next ? next.id : '';
        db.prefs.activeUserId = '';
        prefs.activeEnvId = db.prefs.activeEnvId;
        prefs.activeUserId = '';
        bump('prefs', 'prefs', '', 'upsert');
      }
      const seq = bump('env', env.id, env.projectId, 'delete');
      return jsonReply({ ok: true, seq, prefs });
    }],

    ['GET', /^\/api\/prefs$/, () => jsonReply(clone(db.prefs))],

    ['PUT', /^\/api\/prefs$/, ({ body }) => {
      ['activeEnvId', 'activeUserId'].forEach((key) => {
        if (typeof body[key] === 'string') db.prefs[key] = body[key];
      });
      if (body.settings && typeof body.settings === 'object') {
        db.prefs.settings = { ...(db.prefs.settings || {}), ...clone(body.settings) };
      }
      const seq = bump('prefs', 'prefs', '', 'upsert');
      return jsonReply({ ...clone(db.prefs), seq });
    }],

    ['POST', /^\/api\/projects\/([^/]+)\/scripts$/, ({ m, body }) => {
      const project = findProject(decodeURIComponent(m[1]));
      if (!project) return jsonReply({ error: '项目不存在，可能已被删除', code: 'not_found' }, 404);
      const src = body && typeof body === 'object' ? body : {};
      const script = {
        id: ok(src.id).trim() || genId('ps'),
        name: ok(src.name).trim() || '未命名公共脚本',
        scope: ok(src.scope) || 'both',
        script: ok(src.script),
        sort: isNum(src.sort) ? src.sort : nextSort(project.publicScripts),
        rev: 1,
      };
      project.publicScripts.push(script);
      const seq = bump('script', script.id, project.id, 'upsert');
      return jsonReply({ script: clone(script), publicScript: clone(script), seq }, 201);
    }],

    ['PUT', /^\/api\/scripts\/([^/]+)$/, ({ m, body }) => {
      const found = findScript(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '公共脚本不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.script, body.baseRev, 'script');
      if (bad) return bad;
      if (body.name !== undefined) found.script.name = ok(body.name).trim() || found.script.name;
      if (body.scope !== undefined) found.script.scope = ok(body.scope) || 'both';
      if (body.script !== undefined) found.script.script = ok(body.script);
      if (body.sort !== undefined) found.script.sort = Number(body.sort) || 0;
      found.script.rev = (found.script.rev || 1) + 1;
      let seq = bump('script', found.script.id, found.project.id, 'upsert');
      const updatedRequests = [];
      const updatedPlans = [];
      if (body.syncDrafts) {
        const sid = found.script.id;
        const sync = (r) => {
          if (!r || (r.preScriptId !== sid && r.postScriptId !== sid)) return false;
          if (!r.scriptDrafts || typeof r.scriptDrafts !== 'object') r.scriptDrafts = {};
          r.scriptDrafts[sid] = found.script.script;
          return true;
        };
        arr(found.project.requests).forEach((r) => {
          if (sync(r)) {
            r.rev = (r.rev || 1) + 1;
            seq = bump('request', r.id, found.project.id, 'upsert');
            updatedRequests.push(clone(r));
          }
        });
        arr(found.project.plans).forEach((pl) => {
          let touched = false;
          arr(pl.steps).forEach((s) => {
            if (sync(s && s.request)) touched = true;
          });
          if (touched) {
            pl.rev = (pl.rev || 1) + 1;
            seq = bump('plan', pl.id, found.project.id, 'upsert');
            updatedPlans.push({ id: pl.id, rev: pl.rev });
          }
        });
      }
      return jsonReply({
        script: clone(found.script),
        publicScript: clone(found.script),
        seq,
        requests: updatedRequests,
        plans: updatedPlans,
      });
    }],

    ['DELETE', /^\/api\/scripts\/([^/]+)$/, ({ m, query }) => {
      const found = findScript(decodeURIComponent(m[1]));
      if (!found) return jsonReply({ error: '公共脚本不存在，可能已被删除', code: 'not_found' }, 404);
      const bad = checkRev(found.script, query.get('baseRev'), 'script');
      if (bad) return bad;
      const sid = found.script.id;
      const unlink = (r) => {
        if (!r || typeof r !== 'object') return false;
        let hit = false;
        if (r.preScriptId === sid) {
          r.preScriptId = '';
          hit = true;
        }
        if (r.postScriptId === sid) {
          r.postScriptId = '';
          hit = true;
        }
        return hit;
      };
      let unlinked = 0;
      found.project.requests.forEach((r) => {
        if (unlink(r)) {
          r.rev = (r.rev || 1) + 1;
          unlinked += 1;
          bump('request', r.id, found.project.id, 'upsert');
        }
      });
      found.project.plans.forEach((pl) => {
        let changed = false;
        arr(pl.steps).forEach((s) => {
          if (unlink(s && s.request)) changed = true;
        });
        if (changed) {
          pl.rev = (pl.rev || 1) + 1;
          bump('plan', pl.id, found.project.id, 'upsert');
        }
      });
      found.project.publicScripts.splice(found.project.publicScripts.indexOf(found.script), 1);
      const seq = bump('script', sid, found.project.id, 'delete');
      return jsonReply({ ok: true, unlinked, seq });
    }],
  ];

  // 额外的常见接口：历史 / 运行记录（测试里常要断言这两个按项目删）
  let history = [];
  let planRuns = {};
  const extra = {
    history,
    planRuns,
  };

  const dispatch = async (method, path, query, body, rawUrl) => {
    const key = `${method} ${path}`;
    if (overrides.has(key)) {
      const fn = overrides.get(key);
      const out = await fn({ method, path, query, body, url: rawUrl });
      if (out !== undefined) return out;
    }
    for (const [m, re, fn] of handlers) {
      if (m !== method) continue;
      const match = path.match(re);
      if (!match) continue;
      return fn({ m: match, query, body, method, path, url: rawUrl });
    }
    if (method === 'GET' && path === '/api/history') {
      const pid = query.get('projectId') || '';
      return jsonReply({ entries: clone(pid ? extra.history.filter((h) => h.projectId === pid) : extra.history) });
    }
    if (method === 'DELETE' && path === '/api/history') {
      const pid = query.get('projectId') || '';
      const before = extra.history.length;
      extra.history = pid ? extra.history.filter((h) => h.projectId !== pid) : [];
      return jsonReply({ ok: true, removed: before - extra.history.length });
    }
    if (method === 'POST' && path === '/api/history/import') {
      const entries = arr(body && body.entries);
      extra.history.push(...clone(entries));
      return jsonReply({ ok: true, added: entries.length });
    }
    if (method === 'GET' && path === '/api/plan-runs') {
      const pid = query.get('projectId') || '';
      const plans = new Set();
      (pid ? [findProject(pid)].filter(Boolean) : db.projects).forEach((p) => {
        p.plans.forEach((pl) => plans.add(pl.id));
      });
      const runs = {};
      Object.entries(extra.planRuns).forEach(([planId, list]) => {
        if (plans.has(planId)) runs[planId] = clone(list);
      });
      return jsonReply({ runs, active: [] });
    }
    if (method === 'DELETE' && path === '/api/plan-runs') {
      const pid = query.get('projectId') || '';
      const project = pid ? findProject(pid) : null;
      const planIds = new Set(project ? project.plans.map((pl) => pl.id) : Object.keys(extra.planRuns));
      let removed = 0;
      planIds.forEach((id) => {
        if (extra.planRuns[id]) {
          delete extra.planRuns[id];
          removed += 1;
        }
      });
      return jsonReply({ ok: true, removed });
    }
    if (method === 'POST' && path === '/api/plan-runs/import') {
      const runs = (body && body.runs) || {};
      let added = 0;
      Object.entries(runs).forEach(([planId, list]) => {
        extra.planRuns[planId] = [...arr(extra.planRuns[planId]), ...clone(arr(list))];
        added += arr(list).length;
      });
      return jsonReply({ ok: true, added });
    }
    return jsonReply({ error: `unhandled ${method} ${rawUrl}` }, 404);
  };

  const fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const rawUrl = String(url);
    let path = rawUrl;
    let query = new URLSearchParams();
    const qIdx = rawUrl.indexOf('?');
    if (qIdx >= 0) {
      path = rawUrl.slice(0, qIdx);
      query = new URLSearchParams(rawUrl.slice(qIdx + 1));
    }
    let body;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      } else {
        body = init.body;
      }
    }
    calls.push({ method, url: rawUrl, path, query, body });
    return dispatch(method, path, query, body, rawUrl);
  };

  const api = {
    db,
    calls,
    fetch,
    get history() {
      return extra.history;
    },
    set history(v) {
      extra.history = v;
    },
    get planRuns() {
      return extra.planRuns;
    },
    set planRuns(v) {
      extra.planRuns = v;
    },
    /** 挂 / 覆盖某个路由：fn({ method, path, query, body, url }) 返回 Response 或 undefined（走默认） */
    on(method, path, fn) {
      overrides.set(`${String(method).toUpperCase()} ${path}`, fn);
      return api;
    },
    /** 把前端 state 里的项目 / 环境 / 偏好灌进假后端 */
    seedFromState(state) {
      db.projects = arr(state.projects).map((p) => normalizeProjectRow(p));
      db.environments = arr(state.environments).map((e) => normalizeEnvRow(e));
      db.prefs = {
        activeEnvId: state.activeEnvId || '',
        activeUserId: state.activeUserId || '',
        settings: clone(state.settings || {}),
      };
      db.seq = 0;
      db.changes = [];
      return api;
    },
    seedProject(project) {
      db.projects.push(normalizeProjectRow(project));
      return api;
    },
    seedEnvs(list) {
      arr(list).forEach((e) => db.environments.push(normalizeEnvRow(e)));
      return api;
    },
    reset() {
      db.projects = [];
      db.environments = [];
      db.prefs = { activeEnvId: '', activeUserId: '', settings: {} };
      db.seq = 0;
      db.changes = [];
      calls.length = 0;
      overrides.clear();
      extra.history = [];
      extra.planRuns = {};
      return api;
    },
    install(target = globalThis) {
      target.fetch = fetch;
      return api;
    },
  };
  return api;
}

export { jsonReply, clone as cloneJson };
