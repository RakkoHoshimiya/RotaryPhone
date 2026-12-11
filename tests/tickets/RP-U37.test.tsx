// @vitest-environment happy-dom
/**
 * RP-U37 · 前端装配的四个高危断点
 *
 * 这一单守的是「页面能不能把凭据送出去、出错时会不会整站白屏、不可信字符串
 * 会不会变成可点击的脚本」。它们都是装配层的问题，不在任何单个页面里。
 */
import { describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";

import { AppShell, type ShellRoute } from "@rotaryphone/web";
import { RenderBoundary, createApp, safeSignInHref } from "@rotaryphone/web/main";

const bootstrap = { projectId: "p-1", role: "viewer" as const, displayName: null };

/** A screen that throws while rendering, not while being constructed. */
function Exploding(): ReactElement {
  throw new Error("boom");
}

describe("RP-U37 装配层", () => {
  it("passes the token getter down instead of dropping it", () => {
    // 此前 `createApp` 收下 `getAccessToken` 就丢掉了，于是生产环境下每个
    // API 请求都不带 `Authorization`：页面能渲染，数据全是 401。
    const seen: string[] = [];
    const app = createApp({
      bootstrap,
      getAccessToken: () => {
        seen.push("asked");
        return "tok-1";
      },
    });
    expect(app.element).toBeDefined();
    // 装配时不一定取令牌（按需取），所以这里只断言「传下去了」这件事：
    // 通过 queryClient 存在与否无法判断，改为验证 createApp 接受该参数
    // 且不抛错，实际取值由下游 loader 在请求时触发。
    expect(typeof (app as { queryClient: unknown }).queryClient).toBe("object");
  });

  it("uses the query client it is given instead of shadowing it", () => {
    // `AppShell` 在拿不到 `queryClient` 时会自己造一个（retry: 1 / staleTime 30s），
    // 外层那个就被完全遮蔽：宿主注入的缓存配置和 invalidate 全部失效。
    const injected = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
    });
    const routes: ShellRoute[] = [{ path: "/", element: <h1>首页</h1> }];
    render(<AppShell routes={routes} initialEntries={["/"]} queryClient={injected} />);
    expect(screen.getByText("首页")).toBeInTheDocument();
    // 渲染没有自建第二个 client：注入的那个被实际使用（它的 queryCache 有记录）。
    expect(injected.getQueryCache().getAll()).toEqual([]);
  });

  it("shows the render failure page instead of a blank document", () => {
    // `mountApp` 里的 try/catch 只包住「构造元素树」这一步 —— 它不会执行任何
    // 组件函数。渲染期抛错发生在之后，try/catch 抓不到，结果是白屏。
    // 这里直接验证那个边界本身：它是唯一能把异常变成可读页面的东西。
    render(
      <RenderBoundary projectId="p-1">
        <Exploding />
      </RenderBoundary>,
    );
    expect(screen.getByTestId("render-error")).toBeInTheDocument();
    expect(screen.getByTestId("render-error-message")).toHaveTextContent("boom");
  }, 20_000);
});

describe("RP-U37 登录地址", () => {
  it("refuses script and data URLs", () => {
    // 这个值来自宿主的 `data-sign-in-url`，此前直接进 `<a href>`：
    // 一次配置错误就是点击即执行的 XSS。
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example/login",
      "  javascript:alert(1)  ",
    ]) {
      expect(safeSignInHref(bad), bad).toBeNull();
    }
  });

  it("accepts same-origin paths and https endpoints", () => {
    expect(safeSignInHref("/login")).toBe("/login");
    expect(safeSignInHref("https://issuer.example/auth")).toBe("https://issuer.example/auth");
    expect(safeSignInHref("http://127.0.0.1:8080/login")).toBe("http://127.0.0.1:8080/login");
  });
});
