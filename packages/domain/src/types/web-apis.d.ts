/**
 * 这个包用到的、不属于 ES 语言本身的极少数运行时对象。
 *
 * `lib: ["ES2023"]` 不声明 `TextEncoder`：它来自 WHATWG Encoding，Node 与
 * 浏览器都提供，但都不属于 ECMAScript。与其为了它把整个 `DOM` lib 引进来
 * （那会让 `window`、`document`、`localStorage` 全部编译通过），不如把真正
 * 用到的这一个声明出来 —— 现在这个包能碰到的"宿主"就只剩它。
 */

declare class TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
}
