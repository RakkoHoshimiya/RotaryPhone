/**
 * Runner 进程的命令行入口。
 *
 * `main.ts` 的 `runMain` 要第二个参数 `deps`——执行端口、收尾端口这些
 * 「谁来真的动手」的东西。它们不是配置，是接线，所以 `runMain` 不自己
 * 造一个：一个能凭空造出执行端口的默认值，等于把「执行器还没接好」这
 * 件事藏起来。
 *
 * 于是这个文件就是那唯一一处接线，而且它**如实**接：
 *
 *  - `execute` 用 `unsupportedExecute("runner.execute")`。控制面派下来的
 *    每一条运行都会拿到一个明确的 `execute-failed` 并写明「尚未接线」，
 *    而不是一个假装跑过、退出码 0 的结局。RP-I07 补齐之后换掉这一行即可。
 *  - `finish` 不传，`createRunLoopPorts` 会用 `createFinishPort(transport,
 *    settings)`——收尾就是「运行已停止」这个事实，它不需要本地能力。
 *
 * 启动时把这条未接线打在 stderr 上：一个只会派工、不会执行的 runner 空转
 * 起来的样子和正常的一模一样，除非它自己说出来。
 */
import { readSettings, runMain, unsupportedExecute, type RunnerDependencies } from "./main.ts";

function buildDependencies(): RunnerDependencies {
  return {
    execute: unsupportedExecute("runner.execute"),
  };
}

/**
 * 只有在配置读得通的情况下才喊这一句。
 *
 * `runMain` 自己在配置出错时以 2 退出，此时喊「execute 未接线」会把人往
 * 错误的方向带——真正要改的是环境变量，不是执行器。
 */
try {
  readSettings(process.env);
  process.stderr.write(
    "runner: 注意：执行端口仍是 unsupportedExecute 占位（RP-I07 待补）；" +
      "本进程会领取运行但无法执行，每条运行都会以 execute-failed 结单。\n",
  );
} catch {
  // 交给 runMain 去报那一条更准确的错误。
}

try {
  process.exitCode = await runMain(process.env, buildDependencies);
} catch (error) {
  process.stderr.write(`runner: 未预期的失败：${(error as Error)?.stack ?? String(error)}\n`);
  process.exitCode = 1;
}
