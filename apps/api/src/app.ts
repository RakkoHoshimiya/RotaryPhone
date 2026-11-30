import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import { toErrorBody } from "./http/errors.ts";

declare module "fastify" {
  interface FastifyInstance {
    services: ApiServices;
  }
}

/** Everything a route may use that is not Fastify itself. */
export interface ApiServices {
  /** Monotonic per-process id source; overridable so tests can pin ids. */
  newRequestId: () => string;
  now: () => Date;
}

export interface BuildApiOptions {
  /** Trusted plugins loaded in order, before the error handler is installed. */
  plugins?: FastifyPluginAsync[];
  /** Replaceable services so a test can pin ids and the clock. */
  services?: Partial<ApiServices>;
  logger?: boolean;
}

const defaultServices: ApiServices = {
  newRequestId: () => randomUUID(),
  now: () => new Date(),
};

/**
 * Build one API instance. The factory never starts a server and never reads
 * configuration from the environment: composition is the caller's job so that
 * tickets and tests can inject exactly the plugins they need.
 */
export function buildApi(options: BuildApiOptions = {}): FastifyInstance {
  const services: ApiServices = { ...defaultServices, ...options.services };

  const app = Fastify({
    logger: options.logger ?? false,
  });

  app.decorate("services", services);

  app.addHook("onRequest", async (request) => {
    const inbound = request.headers["x-request-id"];
    request.id = typeof inbound === "string" && inbound.length > 0 ? inbound : services.newRequestId();
  });

  app.get("/health/live", async () => ({ status: "ok" }));

  app.setNotFoundHandler((request, reply) => {
    const { status, body } = toErrorBody(
      { code: "NOT_FOUND", message: "接口不存在" },
      String(request.id),
    );
    void reply.code(status).send(body);
  });

  app.setErrorHandler((error, request, reply) => {
    const { status, body } = toErrorBody(error, String(request.id));
    void reply.code(status).send(body);
  });

  for (const plugin of options.plugins ?? []) {
    void app.register(plugin);
  }

  return app;
}
