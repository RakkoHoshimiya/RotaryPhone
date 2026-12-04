/**
 * 协调进程的命令行入口。
 *
 * 与 `apps/api/src/cli.ts` 同一个理由：`main.ts` 是被用例 import 的装配
 * 模块，顶层不起进程；「把它跑起来」只在 CLI 里发生一次。
 *
 * 这个进程默认会**一直跑**下去（固定间隔的派工循环），SIGTERM/SIGINT 由
 * `runCoordinatorMain` 内部接住并让当前这一轮收尾，所以这里只等它的返回值。
 */
import { runCoordinatorMain } from "./main.ts";

try {
  process.exitCode = await runCoordinatorMain();
} catch (error) {
  process.stderr.write(`coordinator: 未预期的失败：${(error as Error)?.stack ?? String(error)}\n`);
  process.exitCode = 1;
}
