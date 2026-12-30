import { jsonResponse } from '../ops/response.js';
import { serviceRightCovers } from '../contract/rights.js';
import type { Actor } from './actor.js';
import { createLocalSessionAuthenticator, type LocalUserStore } from './local.js';
import { resolveLocalUserStore } from './localDb.js';
import { getLoginCapabilities } from './login.js';
import { createLocalUsersRouter, type LocalUsersRouterOptions } from './localUsersRoutes.js';
import {
  createLogoutHandler, createSessionManager, resolveSessionSecret,
  type AsyncSessionManager, type SessionManager, type SessionOptions, type StatefulSessionOptions,
} from './session.js';

export interface LocalAuthHelpersOptions {
  service: string;
  beforeOpenStore?: (env: NodeJS.ProcessEnv) => void | Promise<void>;
  resolveStore?: (env: NodeJS.ProcessEnv) => LocalUserStore | null | Promise<LocalUserStore | null>;
  getOidcConfig?: (env: NodeJS.ProcessEnv) => { enabled: boolean; publicUrl: string; sessionTtlSeconds: number };
  session?: Omit<SessionOptions, 'service' | 'env'>;
  localUsers?: Omit<LocalUsersRouterOptions, 'store' | 'sessionManager' | 'env' | 'service'>;
  apiKey?: {
    isApiKeyRequest?: (request: Request) => boolean;
    authenticate: (request: Request) => Actor | null | Promise<Actor | null>;
    adminScope: string;
  };
}

export interface LocalAuthHelpers<M extends SessionManager | AsyncSessionManager = SessionManager> {
  getLocalUserStore(env?: NodeJS.ProcessEnv): Promise<LocalUserStore | null>;
  resetStoreCache(): void;
  getSessionManager(env?: NodeJS.ProcessEnv): M;
  getLoginCapabilities(env?: NodeJS.ProcessEnv): ReturnType<typeof getLoginCapabilities>;
  handleLogoutRequest(request: Request, env?: NodeJS.ProcessEnv): Promise<Response>;
  handleLocalUsersRequest(request: Request, env?: NodeJS.ProcessEnv): Promise<Response>;
}

export function createLocalAuthHelpers(options: LocalAuthHelpersOptions & { session: Omit<StatefulSessionOptions, 'service' | 'env'> }): LocalAuthHelpers<AsyncSessionManager>;
export function createLocalAuthHelpers(options: LocalAuthHelpersOptions & { session?: Omit<SessionOptions, 'service' | 'env' | 'store'> & { store?: never } }): LocalAuthHelpers;
export function createLocalAuthHelpers(options: LocalAuthHelpersOptions): LocalAuthHelpers<SessionManager | AsyncSessionManager>;
export function createLocalAuthHelpers(options: LocalAuthHelpersOptions): LocalAuthHelpers<SessionManager | AsyncSessionManager> {
  let cachedStore: Promise<LocalUserStore | null> | undefined;
  async function openStore(env: NodeJS.ProcessEnv) {
    await options.beforeOpenStore?.(env);
    return options.resolveStore ? options.resolveStore(env) : resolveLocalUserStore({ env });
  }
  function getLocalUserStore(env: NodeJS.ProcessEnv = process.env) {
    if (env !== process.env) return openStore(env);
    if (!cachedStore) {
      const pending = openStore(env).catch((error: unknown) => {
        if (cachedStore === pending) cachedStore = undefined;
        throw error;
      });
      cachedStore = pending;
    }
    return cachedStore;
  }
  function getSessionManager(env: NodeJS.ProcessEnv = process.env) {
    const config = options.getOidcConfig?.(env);
    return createSessionManager({
      ...options.session,
      service: options.service,
      env,
      secret: options.session?.secret ?? (options.session?.secrets ? undefined : resolveSessionSecret({ env })),
      ...(config ? { publicUrl: config.publicUrl, maxAgeSeconds: config.sessionTtlSeconds } : {}),
    });
  }
  return {
    getLocalUserStore,
    resetStoreCache() { cachedStore = undefined; },
    getSessionManager,
    getLoginCapabilities(env = process.env) {
      return getLoginCapabilities(options.getOidcConfig?.(env).enabled ?? Boolean(env.OIDC_ISSUER && env.OIDC_CLIENT_ID), env);
    },
    async handleLogoutRequest(request, env = process.env) {
      const sessionManager = getSessionManager(env);
      const store = await getLocalUserStore(env);
      return createLogoutHandler({
        sessionManager,
        ...(store ? { revokeSession: { sessionManager, store, env } } : {}),
      })(request);
    },
    async handleLocalUsersRequest(request, env = process.env) {
      const store = await getLocalUserStore(env);
      if (!store) return jsonResponse({ error: 'unauthorized' }, 401, { 'cache-control': 'no-store' });
      const sessionManager = getSessionManager(env);
      const config = options.getOidcConfig?.(env);
      const apiKey = options.apiKey;
      const keyRequest = apiKey && (apiKey.isApiKeyRequest?.(request) ?? (/^Bearer\s/i.test(request.headers.get('authorization') ?? '') || request.headers.has('x-api-key')));
      let authenticate = options.localUsers?.authenticate;
      if (keyRequest) {
        authenticate = async (req) => {
          const actor = await apiKey.authenticate(req);
          if (!actor) return null;
          const allowed = (actor.scopes ?? []).some((scope) => serviceRightCovers(options.service, scope, apiKey.adminScope));
          return { ...actor, roles: allowed ? ['admin'] : [], scopes: [], grants: [], authMethod: 'api_key' };
        };
      } else {
        authenticate ??= createLocalSessionAuthenticator({ store, sessionManager, env, onBeforeRevoke: options.localUsers?.onBeforeRevoke });
      }
      const csrf = options.localUsers?.csrf;
      return createLocalUsersRouter({
        ...options.localUsers, store, sessionManager, env, service: options.service, authenticate,
        csrf: keyRequest ? false : csrf === false ? false : { ...csrf, ...(config ? { publicUrl: config.publicUrl } : {}), sessionCookieName: sessionManager.cookieName },
      })(request);
    },
  };
}
