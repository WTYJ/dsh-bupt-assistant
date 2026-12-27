import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { normalizeConfig, resolveLiveConfig, saveLiveConfig } from '../config.mjs';
import { API_ROUTE, createBuptAssistantPlugin } from '../index.mjs';

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bupt-assistant-test-'));
  const ws = join(root, 'export-dir');
  const data = join(root, 'data');
  const configFile = join(data, 'settings.json');
  return { root, ws, data, configFile, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const ownerConnection = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function makeHttpMocks({ method = 'GET', body = null, remoteAddress = '127.0.0.1', headers: reqHeaders = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.socket = { remoteAddress };
  req.headers = reqHeaders ?? (method === 'POST' ? { 'content-type': 'application/json' } : {});

  const headers = {};
  let resolveEnd;
  const done = new Promise((r) => {
    resolveEnd = r;
  });
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(payload) {
      this.body = payload;
      this.json = payload ? JSON.parse(payload) : null;
      this.headers = headers;
      resolveEnd(this);
    },
  };

  setImmediate(() => {
    if (body !== null) {
      req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    }
    req.emit('end');
  });

  return { req, res, done };
}

test('config hot-save persists independent switches and clamps bounds', () => {
  const env = createTempEnv();
  try {
    const base = normalizeConfig({ configFile: env.configFile });
    const saved = saveLiveConfig(base, {
      autoSync: { enabled: false, intervalMinutes: 5 }, // clamps to 10
      ucloudSync: { enabled: false },
      contextInject: { enabled: false },
      exportMarkdown: { dir: env.ws },
    });
    assert.equal(saved.autoSync.enabled, false);
    assert.equal(saved.autoSync.intervalMinutes, 10);
    assert.equal(saved.ucloudSync.enabled, false);
    assert.equal(saved.academicSync.enabled, true);

    const reloaded = resolveLiveConfig(base);
    assert.equal(reloaded.autoSync.intervalMinutes, 10);
    assert.equal(reloaded.contextInject.enabled, false);
    assert.equal(reloaded.exportMarkdown.dir, env.ws);
  } finally {
    env.cleanup();
  }
});

test('plugin HTTP API enforces loopback, saves credentials without echoing, and runs pure BUPT sync', async () => {
  const env = createTempEnv();
  try {
    mkdirSync(env.ws, { recursive: true });
    writeFileSync(
      join(env.ws, '待办与日程.md'),
      `# 待办与日程\n\n## ✍️ 个人手记待办与日程\n\n- 记得取快递\n`,
      'utf8',
    );

    const savedCreds = [];
    const routes = new Map();
    const registeredTools = new Map();
    const promptHooks = [];
    const cleanups = [];

    const mockCtx = {
      connection: ownerConnection,
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') cleanups.push(d);
      },
      webServer: {
        register(route) {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      tools: {
        register(t, opts) {
          registeredTools.set(t.name, { tool: t, opts });
        },
      },
      systemPrompt: {
        context(entry) {
          promptHooks.push(entry);
        },
      },
    };

    const plugin = createBuptAssistantPlugin({
      nowFn: () => new Date('2026-11-23T16:00:00+08:00'),
      getCredentialStatus: async () => ({
        ok: true,
        ucloud: { configured: true },
        academic: { configured: true },
      }),
      saveCredentialToKeychain: async (_paths, payload) => {
        savedCreds.push(payload);
        return { ok: true, saved: true, service: payload.service };
      },
      cliRunner: async (_paths, _sub, args) => {
        const tool = args[0];
        if (tool === 'ucloud.todos') {
          return {
            ok: true,
            data: {
              items: [
                {
                  id: '9001',
                  name: '光学实验报告',
                  type: 3,
                  deadline: '2026-11-24 23:59',
                  course_name: null,
                },
              ],
            },
          };
        }
        if (tool === 'ucloud.courses') {
          return { ok: true, data: { items: [{ id: 'c1', name: '光电检测技术' }] } };
        }
        if (tool === 'ucloud.assignments') {
          return { ok: true, data: { items: [{ id: '9001', title: '光学实验报告' }] } };
        }
        if (tool === 'ucloud.upcoming_assignments') {
          return { ok: true, data: { items: [] } };
        }
        if (tool === 'academic.schedule') {
          return {
            ok: true,
            data: {
              term_start: '2026-09-07',
              items: [
                {
                  name: '光电检测技术',
                  teacher: '张老师',
                  room: '教三-305',
                  weekday: 2,
                  slots: [1, 2],
                  weeks: [12],
                },
              ],
            },
          };
        }
        if (tool === 'academic.exams') {
          return {
            ok: true,
            data: {
              items: [{ name: '激光原理', time_text: '2026-12-01 09:00-11:00', place: '教三-401' }],
            },
          };
        }
        return { ok: false, error: { code: 'UNKNOWN', message: 'unknown' } };
      },
    });

    plugin.apply(mockCtx, {
      configFile: env.configFile,
      autoSync: { enabled: false, syncOnStartup: false },
      exportMarkdown: { dir: env.ws },
      paths: { buptAgentDir: env.root },
    });

    const handler = routes.get(API_ROUTE);
    assert.ok(handler, 'API route should be registered');

    const remoteCall = makeHttpMocks({ method: 'GET', remoteAddress: '192.168.1.99' });
    handler(remoteCall.req, remoteCall.res);
    await remoteCall.done;
    assert.equal(remoteCall.res.statusCode, 403);

    const getCall = makeHttpMocks({ method: 'GET' });
    handler(getCall.req, getCall.res);
    await getCall.done;
    assert.equal(getCall.res.statusCode, 200);
    assert.equal(getCall.res.json.meta.name, 'dsh-bupt-assistant');
    assert.equal(getCall.res.json.meta.version, PKG_VERSION);

    const saveCredCall = makeHttpMocks({
      method: 'POST',
      body: { action: 'saveCredential', service: 'ucloud', username: '2024000001', password: 'secret-value' },
    });
    handler(saveCredCall.req, saveCredCall.res);
    await saveCredCall.done;
    assert.equal(saveCredCall.res.statusCode, 200);
    assert.equal(savedCreds.length, 1);
    assert.doesNotMatch(saveCredCall.res.body, /secret-value/);
    assert.doesNotMatch(saveCredCall.res.body, /2024000001/);

    const syncCall = makeHttpMocks({ method: 'POST', body: { action: 'syncNow' } });
    handler(syncCall.req, syncCall.res);
    await syncCall.done;
    assert.equal(syncCall.res.statusCode, 200);
    assert.equal(syncCall.res.json.ok, true);
    assert.equal(syncCall.res.json.summary.ucloud.todoCount, 1);
    assert.equal(syncCall.res.json.summary.academic.examCount, 1);

    const scheduleMd = readFileSync(join(env.ws, '待办与日程.md'), 'utf8');
    assert.match(scheduleMd, /- 记得取快递/);
    assert.match(scheduleMd, /【光电检测技术】光学实验报告/);
    assert.match(scheduleMd, /明天有早八（11-24（周二））：光电检测技术/);
    assert.doesNotMatch(scheduleMd, /记得提前定闹钟/);
    assert.match(scheduleMd, /临近考试.*激光原理/);
    assert.doesNotMatch(scheduleMd, /重要日子/);

    assert.equal(promptHooks.length, 1);
    const promptInWs = promptHooks[0].text({ agent: { workspace: env.ws } });
    assert.match(promptInWs, /光学实验报告/);
    assert.match(promptInWs, /bupt_refresh_schedule/);
    assert.match(promptInWs, /切勿拿来催早起/);
    const promptOtherWs = promptHooks[0].text({ agent: { workspace: '/tmp/other-workspace' } });
    assert.equal(promptOtherWs, '');
    const promptNoWs = promptHooks[0].text({ agent: {} });
    assert.equal(promptNoWs, '');

    const refreshEntry = registeredTools.get('bupt_refresh_schedule');
    assert.ok(refreshEntry?.tool);
    assert.equal(refreshEntry.opts.when({ agent: { workspace: env.ws } }), true);
    assert.equal(refreshEntry.opts.when({ agent: { workspace: '/tmp/other-workspace' } }), false);
    assert.equal(refreshEntry.opts.when({ agent: {} }), false);

    const blockedOut = await refreshEntry.tool.execute({}, { agent: { workspace: '/tmp/other-workspace' } });
    assert.equal(blockedOut.ok, false);
    assert.match(blockedOut.message, /不匹配/);

    const toolOut = await refreshEntry.tool.execute({}, { agent: { workspace: env.ws } });
    assert.equal(toolOut.ok, true);
    assert.equal(toolOut.todoCount, 1);

    for (const c of cleanups) c();
  } finally {
    env.cleanup();
  }
});

test('plugin HTTP API requires authenticated DSH owner, enforces JSON Content-Type, and stays Cordis strict-proxy safe', async () => {
  const env = createTempEnv();
  try {
    const routes = new Map();
    const injected = new Map();
    const rawCtx = {
      webServer: {
        register(route) {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      inject(deps, cb) {
        injected.set(deps.join(','), cb);
      },
      effect(fn) {
        fn?.();
      },
    };
    const strictCtx = new Proxy(rawCtx, {
      get(target, prop) {
        if (prop === 'connection' || prop === 'tools' || prop === 'systemPrompt') {
          throw new Error(`cannot get property "${String(prop)}" without inject`);
        }
        return target[prop];
      },
    });

    createBuptAssistantPlugin({
      getCredentialStatus: async () => ({ ok: true, ucloud: { configured: false }, academic: { configured: false } }),
    }).apply(strictCtx, {
      configFile: env.configFile,
      autoSync: { enabled: false, syncOnStartup: false },
    });

    const handler = routes.get(API_ROUTE);
    assert.ok(handler);

    // 1. Before connection service is injected -> fail closed 503
    const beforeAuth = makeHttpMocks({ method: 'GET' });
    handler(beforeAuth.req, beforeAuth.res);
    await beforeAuth.done;
    assert.equal(beforeAuth.res.statusCode, 503);

    // 2. Inject connection service -> test 401, 403, 415, and 200
    let admissionResult = { rejection: 401 };
    injected.get('connection')?.({
      connection: { admit: () => admissionResult },
      effect() {},
    });

    const unauth = makeHttpMocks({ method: 'GET' });
    handler(unauth.req, unauth.res);
    await unauth.done;
    assert.equal(unauth.res.statusCode, 401);

    admissionResult = { peer: { principal: { kind: 'guest' } } };
    const guest = makeHttpMocks({ method: 'GET' });
    handler(guest.req, guest.res);
    await guest.done;
    assert.equal(guest.res.statusCode, 403);

    admissionResult = { peer: { principal: { kind: 'owner' } } };
    const badCt = makeHttpMocks({
      method: 'POST',
      body: { action: 'syncNow' },
      headers: { 'content-type': 'text/plain' },
    });
    handler(badCt.req, badCt.res);
    await badCt.done;
    assert.equal(badCt.res.statusCode, 415);

    const okGet = makeHttpMocks({ method: 'GET' });
    handler(okGet.req, okGet.res);
    await okGet.done;
    assert.equal(okGet.res.statusCode, 200);
    assert.equal(okGet.res.json.ok, true);

    // 3. DSH 0.3.0 webserver pre-admitted peer (3rd arg) works without calling connection.admit
    const guestPeer = makeHttpMocks({ method: 'GET' });
    handler(guestPeer.req, guestPeer.res, { principal: { kind: 'guest' } });
    await guestPeer.done;
    assert.equal(guestPeer.res.statusCode, 403);

    const ownerPeer = makeHttpMocks({ method: 'GET' });
    handler(ownerPeer.req, ownerPeer.res, { principal: { kind: 'owner' } });
    await ownerPeer.done;
    assert.equal(ownerPeer.res.statusCode, 200);
    assert.equal(ownerPeer.res.json.ok, true);
  } finally {
    env.cleanup();
  }
});

test('morning-class radar shows exact weekday/date at early morning, honors ignoreCourseKeywords and toggle, and scopes tools via tools.include', async () => {
  const env = createTempEnv();
  try {
    mkdirSync(env.ws, { recursive: true });
    const routes = new Map();
    const includedRegistries = [];
    const cleanups = [];

    const mockCtx = {
      connection: ownerConnection,
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') cleanups.push(d);
      },
      webServer: {
        register(route) {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      tools: {
        include(registry) {
          includedRegistries.push(registry);
          return () => {};
        },
        register() {
          throw new Error('should prefer tools.include when available');
        },
      },
      systemPrompt: { context() {} },
    };

    const plugin = createBuptAssistantPlugin({
      // 2026-12-24 Thursday 00:05 Beijing (early morning after midnight)
      nowFn: () => new Date('2026-12-24T00:05:00+08:00'),
      getCredentialStatus: async () => ({
        ok: true,
        ucloud: { configured: true },
        academic: { configured: true },
      }),
      cliRunner: async (_paths, _sub, args) => {
        const tool = args[0];
        if (tool === 'ucloud.todos' || tool === 'ucloud.upcoming_assignments') {
          return { ok: true, data: { items: [] } };
        }
        if (tool === 'academic.schedule') {
          return {
            ok: true,
            data: {
              term_start: '2026-09-07',
              items: [
                { name: '通信原理I', teacher: '张老师', room: '4-238', weekday: 4, slots: [3, 4], weeks: [16] },
                { name: '激光原理', teacher: '吴老师', room: '3-540', weekday: 5, slots: [3, 4, 5], weeks: [16] },
              ],
            },
          };
        }
        if (tool === 'academic.exams') {
          return { ok: true, data: { items: [] } };
        }
        return { ok: false, error: { code: 'UNKNOWN', message: 'unknown' } };
      },
    });

    plugin.apply(mockCtx, {
      configFile: env.configFile,
      autoSync: { enabled: false, syncOnStartup: false },
      exportMarkdown: { dir: env.ws },
      paths: { buptAgentDir: env.root },
    });

    // 1. tools.include scoping: unscoped returns tool, export ws returns tool, other desktop ws returns []
    assert.equal(includedRegistries.length, 1);
    const reg = includedRegistries[0];
    assert.deepEqual(reg.getAll().map((t) => t.name), ['bupt_refresh_schedule']);
    assert.equal(reg.get('bupt_refresh_schedule')?.name, 'bupt_refresh_schedule');
    assert.deepEqual(reg.getAll({ workspace: env.ws }).map((t) => t.name), ['bupt_refresh_schedule']);
    assert.deepEqual(reg.getAll({ workspace: '/tmp/other-desktop-project' }), []);
    assert.equal(reg.get('bupt_refresh_schedule', { workspace: '/tmp/other-desktop-project' }), undefined);

    // 2. Sync at 00:05 Thu -> radar shows BOTH Thu (today) and Fri (tomorrow) with explicit dates and no alarm nag
    const handler = routes.get(API_ROUTE);
    const syncCall = makeHttpMocks({ method: 'POST', body: { action: 'syncNow' } });
    handler(syncCall.req, syncCall.res);
    await syncCall.done;
    assert.equal(syncCall.res.statusCode, 200);
    let md = readFileSync(join(env.ws, '待办与日程.md'), 'utf8');
    assert.match(md, /今天上午有课（12-24（周四））：通信原理I/);
    assert.match(md, /明天上午有课（12-25（周五））：激光原理/);
    assert.doesNotMatch(md, /记得提前定闹钟/);

    // 3. Updating ignoreCourseKeywords via saveSettings immediately rerenders cached Markdown
    const ignoreCall = makeHttpMocks({
      method: 'POST',
      body: { action: 'saveSettings', patch: { academicSync: { ignoreCourseKeywords: '激光原理, 通信原理' } } },
    });
    handler(ignoreCall.req, ignoreCall.res);
    await ignoreCall.done;
    assert.equal(ignoreCall.res.statusCode, 200);
    assert.deepEqual(ignoreCall.res.json.settings.academicSync.ignoreCourseKeywords, ['激光原理', '通信原理']);
    md = readFileSync(join(env.ws, '待办与日程.md'), 'utf8');
    assert.doesNotMatch(md, /今天上午有课/);
    assert.doesNotMatch(md, /明天上午有课/);
    assert.match(md, /未来 72 小时内暂无紧急 DDL、上午课程或临近考试/);

    // 4. Turning off morningClassRadarEnabled also omits morning class radar even with empty ignore list
    const offCall = makeHttpMocks({
      method: 'POST',
      body: {
        action: 'saveSettings',
        patch: { academicSync: { morningClassRadarEnabled: false, ignoreCourseKeywords: [] } },
      },
    });
    handler(offCall.req, offCall.res);
    await offCall.done;
    assert.equal(offCall.res.statusCode, 200);
    md = readFileSync(join(env.ws, '待办与日程.md'), 'utf8');
    assert.match(md, /上午课雷达已关闭/);
    assert.match(md, /通信原理I/); // full schedule table below is still preserved

    for (const c of cleanups) c();
  } finally {
    env.cleanup();
  }
});

test('scheduleDays renders configured horizon (1..7), scheduleFileName blocks path traversal, tool fails closed, and oversize body returns 413', async () => {
  const env = createTempEnv();
  try {
    mkdirSync(env.ws, { recursive: true });
    const routes = new Map();
    const includedRegistries = [];
    const cleanups = [];

    const mockCtx = {
      connection: ownerConnection,
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') cleanups.push(d);
      },
      webServer: {
        register(route) {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      tools: {
        include(registry) {
          includedRegistries.push(registry);
          return () => {};
        },
      },
      systemPrompt: { context() {} },
    };

    const plugin = createBuptAssistantPlugin({
      // 2026-12-21 Monday 10:00 Beijing (Week 16)
      nowFn: () => new Date('2026-12-21T10:00:00+08:00'),
      getCredentialStatus: async () => ({
        ok: true,
        ucloud: { configured: true },
        academic: { configured: true },
      }),
      cliRunner: async (_paths, _sub, args) => {
        const tool = args[0];
        if (tool === 'ucloud.todos' || tool === 'ucloud.upcoming_assignments') {
          return { ok: true, data: { items: [] } };
        }
        if (tool === 'academic.schedule') {
          return {
            ok: true,
            data: {
              term_start: '2026-09-07',
              items: [
                { name: '周一课程', teacher: 'A', room: '1-101', weekday: 1, slots: [1, 2], weeks: [16] },
                { name: '周四课程', teacher: 'D', room: '4-404', weekday: 4, slots: [5, 6], weeks: [16] },
                { name: '周五课程', teacher: 'E', room: '5-505', weekday: 5, slots: [7, 8], weeks: [16] },
              ],
            },
          };
        }
        if (tool === 'academic.exams') {
          return { ok: true, data: { items: [] } };
        }
        return { ok: false, error: { code: 'UNKNOWN', message: 'unknown' } };
      },
    });

    plugin.apply(mockCtx, {
      configFile: env.configFile,
      autoSync: { enabled: false, syncOnStartup: false },
      academicSync: { enabled: true, scheduleDays: 5 },
      exportMarkdown: { dir: env.ws, scheduleFileName: '../escape.md' },
      paths: { buptAgentDir: env.root },
    });

    const handler = routes.get(API_ROUTE);

    // 1. Path traversal in scheduleFileName falls back to safe default filename inside exportDir
    const syncCall = makeHttpMocks({ method: 'POST', body: { action: 'syncNow' } });
    handler(syncCall.req, syncCall.res);
    await syncCall.done;
    assert.equal(syncCall.res.statusCode, 200);
    assert.equal(existsSync(join(env.root, 'escape.md')), false);
    const md5 = readFileSync(join(env.ws, '待办与日程.md'), 'utf8');
    assert.match(md5, /### 📅 近期课表（未来 5 天）/);
    assert.match(md5, /周一课程/);
    assert.match(md5, /2026-12-24 周四/);
    assert.match(md5, /周四课程/);
    assert.match(md5, /2026-12-25 周五/);
    assert.match(md5, /周五课程/);

    // 2. Updating scheduleDays to 1 and changing export filename immediately rerenders from cache
    const updateCall = makeHttpMocks({
      method: 'POST',
      body: {
        action: 'saveSettings',
        patch: {
          academicSync: { scheduleDays: 1 },
          exportMarkdown: { scheduleFileName: '自定义日程.md' },
        },
      },
    });
    handler(updateCall.req, updateCall.res);
    await updateCall.done;
    assert.equal(updateCall.res.statusCode, 200);
    const md1 = readFileSync(join(env.ws, '自定义日程.md'), 'utf8');
    assert.match(md1, /### 📅 近期课表（今天）/);
    assert.match(md1, /周一课程/);
    assert.doesNotMatch(md1, /周四课程/);
    assert.doesNotMatch(md1, /周五课程/);

    // 3. bupt_refresh_schedule fails closed when exec.agent is missing
    const refreshTool = includedRegistries[0].get('bupt_refresh_schedule');
    const noAgentRes = await refreshTool.execute({}, {});
    assert.equal(noAgentRes.ok, false);
    assert.match(noAgentRes.message, /不匹配/);

    // 4. Oversize POST body returns 413 and pauses request stream
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    let paused = false;
    req.pause = () => { paused = true; };
    const headers = {};
    let body = '';
    const res = {
      statusCode: 0,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(chunk = '') { body += chunk; },
    };
    const pending = handler(req, res, { principal: { kind: 'owner' } });
    req.emit('data', Buffer.alloc(70 * 1024, 'x'));
    await pending;
    assert.equal(res.statusCode, 413);
    assert.equal(paused, true);
    assert.equal(headers.connection, 'close');
    assert.equal(JSON.parse(body).ok, false);

    for (const c of cleanups) c();
  } finally {
    env.cleanup();
  }
});
