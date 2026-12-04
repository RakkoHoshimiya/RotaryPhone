/**
 * API 进程的命令行入口。
 *
 * 为什么这一个文件单独存在，而不是在 `main.ts` 末尾写一行
 * `await runApiMain()`：`main.ts` 被 e2e 与票证用例 `import` 了十几次,
 * 里面任何一行顶层副作用都会在那些测试里被顺带执行一遍——起一个真监听
 * 8080 的服务器，把同批用例全带崩。把「谁在启动」和「怎么装配」分开
 * 之后，`main.ts` 保持可 import，启动只发生在这里。
 *
 * 退出码的契约（见 `runApiMain` 的注释）：配置错 2、启动/迁移失败 3、
 * 其余意外 1。分开是因为自动重启策略应当只对 1 重试。
 */
import { runApiMain } from "./main.ts";

try {
  process.exitCode = await runApiMain();
} catch (error) {
  // `runApiMain` 只把**预期内**的失败翻译成退出码，剩下的原样抛上来。
  // 这里补一句人能读的话和一条栈，然后以 1 退出——不是 0，也不是 2。
  process.stderr.write(`api: 未预期的失败：${(error as Error)?.stack ?? String(error)}\n`);
  process.exitCode = 1;
}
