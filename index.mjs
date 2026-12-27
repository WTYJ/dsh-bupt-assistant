import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  normalizeConfig,
  resolveEffectivePaths,
  resolveLiveConfig,
  saveLiveConfig,
} from './config.mjs';
import {
  deleteCredentialFromKeychain,
  getCredentialStatus,
  saveCredentialToKeychain,
  verifyKeychainCredentials,
} from './keychain-bridge.mjs';
import { createSyncEngine, extractRadarPreview } from './sync-engine.mjs';

const PKG_META = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return Object.freeze({
      name: pkg.name || 'dsh-bupt-assistant',
      version: pkg.version || '1.0.0',
      description: pkg.description || '',
      license: pkg.license || 'MIT',
    });
  } catch {
    return Object.freeze({
      name: 'dsh-bupt-assistant',
      version: '1.0.0',
      description: '',
      license: 'MIT',
    });
  }
})();

export const name = 'dsh-bupt-assistant';
export const inject = ['webServer'];
export const API_ROUTE = '/dsh-bupt-assistant/api';

function isLoopbackRequest(request) {
  const addr = request?.socket?.remoteAddress;
  if (!addr) return true; // allow in-process test mocks
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sendJson(response, status, body) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(JSON.stringify(body));
}

function readJsonBody(request) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const detach = () => {
      request.removeListener?.('data', onData);
      request.removeListener?.('end', onEnd);
      request.removeListener?.('error', onError);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 64 * 1024) {
        settled = true;
        chunks.length = 0;
        detach();
        request.pause?.();
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      detach();
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      detach();
      reject(err);
    };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
  });
}

function workspaceOf(agent) {
  const candidates = [
    agent?.workspace,
    agent?.cwd,
    agent?.session?.workspace,
    agent?.session?.cwd,
    agent?.session?.header?.cwd,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return null;
}

export function createBuptAssistantPlugin(overrides = {}) {
  return Object.freeze({
    name,
    inject,
    apply(ctx, rawConfig = {}) {
      const logger = ctx?.logger?.(name) ?? console;
      const baseConfig = normalizeConfig(rawConfig);
      let runtimeConfig = resolveLiveConfig(baseConfig);
      let activeConnection = null;

      if (typeof ctx?.inject === 'function') {
        ctx.inject(['connection'], (connectionCtx) => {
          const connection = connectionCtx.connection;
          activeConnection = connection;
          connectionCtx.effect?.(() => () => {
            if (activeConnection === connection) activeConnection = null;
          }, `${name}: settings authentication`);
        });
      } else {
        activeConnection = ctx?.connection ?? null;
      }

      const getConfig = () => {
        runtimeConfig = resolveLiveConfig(baseConfig);
        return runtimeConfig;
      };

      const keychain = {
        getStatus: overrides.getCredentialStatus || getCredentialStatus,
        save: overrides.saveCredentialToKeychain || saveCredentialToKeychain,
        remove: overrides.deleteCredentialFromKeychain || deleteCredentialFromKeychain,
        verify: overrides.verifyKeychainCredentials || verifyKeychainCredentials,
      };

      const syncEngine =
        overrides.syncEngine ||
        createSyncEngine({
          getConfig,
          cliRunner: overrides.cliRunner,
          credStatusFn: keychain.getStatus,
          nowFn: overrides.nowFn,
          logger,
        });

      // Start background timer & optional startup sync inside DSH Host
      syncEngine.applySchedule(runtimeConfig);
      if (runtimeConfig.enabled && runtimeConfig.autoSync.enabled && runtimeConfig.autoSync.syncOnStartup) {
        const startupTimer = setTimeout(() => {
          const live = getConfig();
          if (live.enabled && live.autoSync.enabled && live.autoSync.syncOnStartup) {
            syncEngine.syncNow({ reason: 'startup' });
          }
        }, 4000);
        if (typeof startupTimer.unref === 'function') startupTimer.unref();
        ctx?.effect?.(() => () => clearTimeout(startupTimer));
      }
      ctx?.effect?.(() => () => syncEngine.stop());

      // Mount HTTP API for DSH Settings UI
      if (typeof ctx?.webServer?.register === 'function') {
        const registerRoute = () =>
          ctx.webServer.register({
            kind: 'exact',
            path: API_ROUTE,
            auth: 'required',
            handler: async (request, response, peer) => {
              if (!isLoopbackRequest(request)) {
                sendJson(response, 403, { ok: false, error: 'Forbidden' });
                return;
              }
              try {
                let admittedPeer = peer;
                if (admittedPeer === undefined) {
                  if (typeof activeConnection?.admit !== 'function') {
                    sendJson(response, 503, { ok: false, error: 'authentication-unavailable' });
                    return;
                  }
                  const admission = activeConnection.admit(request);
                  if (admission?.peer?.principal?.kind !== 'owner') {
                    const status = admission?.rejection === 401 ? 401 : 403;
                    sendJson(response, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' });
                    return;
                  }
                  admittedPeer = admission.peer;
                } else if (admittedPeer?.principal?.kind !== 'owner') {
                  sendJson(response, 403, { ok: false, error: 'forbidden' });
                  return;
                }
                const cfg = getConfig();
                const paths = resolveEffectivePaths(cfg);

                if (request.method === 'GET') {
                  const credentials = await keychain.getStatus(paths);
                  sendJson(response, 200, {
                    ok: true,
                    meta: PKG_META,
                    settings: cfg,
                    credentials,
                    syncStatus: syncEngine.getStatus(),
                  });
                  return;
                }

                if (request.method === 'POST') {
                  if (request.headers?.['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
                    sendJson(response, 415, { ok: false, error: 'unsupported-media-type' });
                    return;
                  }
                  const body = await readJsonBody(request);
                  const action = body?.action || 'saveSettings';

                  if (action === 'saveSettings') {
                    const patch = body?.patch || body;
                    const updated = saveLiveConfig(baseConfig, patch);
                    runtimeConfig = updated;
                    syncEngine.applySchedule(updated);
                    if (updated.enabled && (patch?.academicSync !== undefined || patch?.exportMarkdown !== undefined)) {
                      syncEngine.rerenderFromCache?.();
                    }
                    const updatedPaths = resolveEffectivePaths(updated);
                    const credentials = await keychain.getStatus(updatedPaths);
                    sendJson(response, 200, {
                      ok: true,
                      settings: updated,
                      credentials,
                      syncStatus: syncEngine.getStatus(),
                    });
                    return;
                  }

                  if (action === 'saveCredential') {
                    const result = await keychain.save(paths, {
                      service: body?.service,
                      username: body?.username,
                      password: body?.password,
                    });
                    const credentials = await keychain.getStatus(paths);
                    sendJson(response, result.ok ? 200 : 400, {
                      ok: Boolean(result.ok),
                      result: { saved: Boolean(result.saved), service: body?.service },
                      error: result.error || null,
                      credentials,
                    });
                    return;
                  }

                  if (action === 'deleteCredential') {
                    const result = await keychain.remove(paths, body?.service);
                    const credentials = await keychain.getStatus(paths);
                    sendJson(response, result.ok ? 200 : 400, {
                      ok: Boolean(result.ok),
                      error: result.error || null,
                      credentials,
                    });
                    return;
                  }

                  if (action === 'verifyCredentials') {
                    const verifyRes = await keychain.verify(paths);
                    const credentials = await keychain.getStatus(paths);
                    sendJson(response, 200, {
                      ok: Boolean(verifyRes.ok),
                      verify: verifyRes,
                      credentials,
                    });
                    return;
                  }

                  if (action === 'syncNow') {
                    const summary = await syncEngine.syncNow({ reason: 'manual-ui' });
                    sendJson(response, 200, {
                      ok: Boolean(summary.ok),
                      summary,
                      syncStatus: syncEngine.getStatus(),
                    });
                    return;
                  }

                  sendJson(response, 400, { ok: false, error: `Unknown action: ${action}` });
                  return;
                }

                sendJson(response, 405, { ok: false, error: 'Method Not Allowed' });
              } catch (err) {
                logger?.warn?.(`[${name}] API error: ${err?.message || err}`);
                const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
                if (err?.code === 'PAYLOAD_TOO_LARGE') {
                  response.setHeader?.('Connection', 'close');
                }
                sendJson(response, status, { ok: false, error: err?.message || 'Internal Error' });
              }
            },
          });

        if (typeof ctx.effect === 'function') {
          ctx.effect(registerRoute);
        } else {
          registerRoute();
        }
      }

      // Mount Agent tool + systemPrompt.context radar injection (strictly scoped to exportDir)
      const isMatchingExportWorkspace = (agent, cfg) => {
        const activeWs = workspaceOf(agent);
        if (!activeWs) return false;
        const paths = resolveEffectivePaths(cfg);
        return resolve(activeWs) === resolve(paths.exportDir);
      };

      const installAgentCapabilities = ({ tools, systemPrompt }) => {
        if (tools && (typeof tools.include === 'function' || typeof tools.register === 'function')) {
          const refreshTool = Object.freeze({
            name: 'bupt_refresh_schedule',
            description:
              'Immediately refresh BUPT UCloud homework DDL, academic class schedule, and exam arrangements into the exported Markdown file, and return the latest alert radar.',
            parameters: {
              type: 'object',
              additionalProperties: false,
              properties: {},
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean' },
                  syncedAt: { type: 'string' },
                  todoCount: { type: 'number' },
                  examCount: { type: 'number' },
                  radarLines: { type: 'array', items: { type: 'string' } },
                  message: { type: 'string' },
                },
                required: ['ok', 'syncedAt', 'todoCount', 'examCount', 'radarLines', 'message'],
              },
              render: (_args, value) => [
                {
                  type: 'text',
                  text: value.ok
                    ? `已刷新北邮日程（${value.syncedAt}）：待办作业 ${value.todoCount} 项、考试 ${value.examCount} 项。\n近期提醒雷达：\n${value.radarLines.join('\n') || '- 暂无紧急项'}`
                    : `刷新失败：${value.message}`,
                },
              ],
            },
            async execute(_args, exec) {
              const cfg = getConfig();
              if (!cfg.enabled) {
                return {
                  ok: false,
                  syncedAt: '',
                  todoCount: 0,
                  examCount: 0,
                  radarLines: [],
                  message: '北邮个人助理插件当前已关闭。',
                };
              }
              if (!isMatchingExportWorkspace(exec?.agent, cfg)) {
                return {
                  ok: false,
                  syncedAt: '',
                  todoCount: 0,
                  examCount: 0,
                  radarLines: [],
                  message: '当前会话工作区与北邮日程导出目录不匹配，已跳过刷新。',
                };
              }
              const summary = await syncEngine.syncNow({ reason: 'agent-tool' });
              if (!summary.ok) {
                return {
                  ok: false,
                  syncedAt: '',
                  todoCount: 0,
                  examCount: 0,
                  radarLines: [],
                  message: summary.error || '同步失败',
                };
              }
              return {
                ok: true,
                syncedAt: summary.syncedAt || '',
                todoCount: summary.ucloud?.todoCount ?? 0,
                examCount: summary.academic?.examCount ?? 0,
                radarLines: Array.isArray(summary.radarLines) ? summary.radarLines : [],
                message: 'ok',
              };
            },
          });

          if (typeof tools.include === 'function') {
            const isVisibleForScope = (scope) => {
              if (scope === undefined) return true;
              const cfg = getConfig();
              return Boolean(cfg.enabled && isMatchingExportWorkspace(scope, cfg));
            };
            tools.include({
              get: (toolName, scope) =>
                toolName === refreshTool.name && isVisibleForScope(scope) ? refreshTool : undefined,
              getAll: (scope) => (isVisibleForScope(scope) ? [refreshTool] : []),
            });
          } else {
            tools.register(refreshTool, {
              when: ({ agent } = {}) => {
                const cfg = getConfig();
                return Boolean(cfg.enabled && isMatchingExportWorkspace(agent, cfg));
              },
            });
          }
        }

        if (systemPrompt && typeof systemPrompt.context === 'function') {
          systemPrompt.context({
            name: 'dsh-bupt-assistant:digest',
            order: 120,
            text: (assembly) => {
              const cfg = getConfig();
              if (!cfg.enabled || !cfg.contextInject?.enabled) return '';

              // Strictly inject only into sessions whose workspace matches the configured export directory
              if (!isMatchingExportWorkspace(assembly?.agent, cfg)) {
                return '';
              }

              const paths = resolveEffectivePaths(cfg);
              const radar = extractRadarPreview(paths.scheduleFile);
              if (!radar.hasFile) return '';

              const lines = [];
              lines.push(
                `当前工作区北邮日程摘要（来源：${cfg.exportMarkdown.scheduleFileName}${
                  radar.syncedAt ? `，最近同步：${radar.syncedAt}` : ''
                }）：`,
              );
              if (radar.radarLines.length > 0) {
                lines.push(...radar.radarLines.slice(0, 8));
              }
              lines.push(
                `说明：以上仅为本机同步的客观作业、课表与考试事实参考（并非必须主动提醒的任务）。请严格结合用户个人习惯与历史记录判断——用户明确不去或无需催促的课程切勿拿来催早起、催上课或定闹钟，也避免重复播报同一事项；仅在确有需要时调用 bupt_refresh_schedule 刷新或查阅工作区内的 ${cfg.exportMarkdown.scheduleFileName}。`,
              );
              return lines.join('\n');
            },
          });
        }
      };

      if (typeof ctx?.inject === 'function') {
        ctx.inject(['tools', 'systemPrompt'], installAgentCapabilities);
      } else {
        installAgentCapabilities(ctx);
      }

      logger?.info?.(`[${name}] host ready: ${API_ROUTE}`);
    },
  });
}

const defaultPlugin = createBuptAssistantPlugin();
export const apply = defaultPlugin.apply;
export default defaultPlugin;
