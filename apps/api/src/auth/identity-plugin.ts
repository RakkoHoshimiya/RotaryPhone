import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  resolvePrincipal,
  type IdentityConfig,
  type Principal,
} from "./principal.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the identity plugin for every request that carries credentials. */
    principal?: Principal;
  }
}

export interface IdentityPluginOptions {
  config: IdentityConfig;
  /**
   * Paths served without an identity (liveness, readiness). Everything else is
   * resolved, because a route that silently ran without a principal would be a
   * hole the type system cannot see.
   */
  publicPaths?: string[];
}

/**
 * Resolve the caller's identity once per request and hang it off the request.
 *
 * Resolving here rather than in each route gives one code path for the "who is
 * this" question, so a new route cannot invent a weaker check. Routes that need
 * an identity call `requirePrincipal`; routes that allow anonymous callers say so
 * by listing their path in `publicPaths`.
 */
export function identityPlugin(options: IdentityPluginOptions): FastifyPluginAsync {
  const publicPaths = new Set(options.publicPaths ?? ["/health/live", "/health/ready"]);

  const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
    app.addHook("onRequest", async (request: FastifyRequest) => {
      if (publicPaths.has(request.routeOptions.url ?? request.url.split("?")[0] ?? "")) return;
      request.principal = resolvePrincipal(request, options.config);
    });
  };

  // Fastify encapsulates hooks inside registered plugins, so a plain plugin would
  // only guard routes declared in its own scope. Identity is cross-cutting: it has
  // to apply to every route in the instance, so the plugin opts out of encapsulation.
  Object.defineProperty(plugin, Symbol.for("skip-override"), { value: true });
  return plugin;
}

/**
 * The identity of the current request. Throws 401 when the route was reached
 * without a principal, which can only happen if it was listed as public.
 */
export function requirePrincipal(request: FastifyRequest): Principal {
  if (!request.principal) {
    throw Object.assign(new Error("principal missing"), { code: "UNAUTHENTICATED" });
  }
  return request.principal;
}
