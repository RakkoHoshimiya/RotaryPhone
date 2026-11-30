import { StringDecoder } from "node:string_decoder";

/** Default ceiling for one JSONL frame. A native harness never sends more. */
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;

export type FrameErrorKind = "oversized" | "invalid-utf8";

export interface FrameError {
  kind: FrameErrorKind;
  /** Bytes seen for the offending frame (oversized) or of the bad chunk. */
  bytes: number;
}

export interface FramerHandlers {
  onLine(line: string): void;
  onError(error: FrameError): void;
}

/**
 * Splits a byte stream into newline-delimited frames.
 *
 * One framer per stream: the connection hands it the only consumer of stdout, so
 * no two parsers can both believe they own the stream. It tolerates a frame
 * arriving in pieces (half a line), CRLF, blank lines, and UTF-8 sequences split
 * across chunk boundaries.
 *
 * A frame longer than `maxLineBytes` is reported once and then dropped whole,
 * whether the oversize is noticed mid-line or on a complete line. A runaway
 * write therefore cannot exhaust memory, and the dropped frame can never be
 * mis-parsed as a truncated message.
 */
export class JsonlFramer {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  /** True while discarding the remainder of an already-reported oversize frame. */
  private discarding = false;

  /** Plain fields, not parameter properties: see ProgressError for why. */
  private readonly handlers: FramerHandlers;
  private readonly maxLineBytes: number;

  constructor(handlers: FramerHandlers, maxLineBytes: number = DEFAULT_MAX_LINE_BYTES) {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
      throw new RangeError("maxLineBytes must be a positive integer");
    }
    this.handlers = handlers;
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer | string): void {
    // Whatever was left from the previous chunk is the head of this frame.
    const incoming = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let rest = this.buffer + incoming;
    this.buffer = "";

    for (;;) {
      const newline = rest.indexOf("\n");
      if (newline === -1) break;

      const raw = rest.slice(0, newline);
      rest = rest.slice(newline + 1);

      if (this.discarding) {
        // The tail of an oversized frame ends here; drop it without parsing.
        this.discarding = false;
        continue;
      }

      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() === "") continue;

      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > this.maxLineBytes) {
        this.handlers.onError({ kind: "oversized", bytes });
        continue;
      }
      this.handlers.onLine(line);
    }

    if (this.discarding) {
      // Still inside an oversized frame: keep nothing.
      return;
    }

    const pending = Buffer.byteLength(rest, "utf8");
    if (pending > this.maxLineBytes) {
      this.discarding = true;
      this.handlers.onError({ kind: "oversized", bytes: pending });
      return;
    }

    this.buffer = rest;
  }

  /** Flush the decoder and, if a partial frame is buffered, report it as corrupt. */
  end(): string[] {
    const tail = this.buffer + this.decoder.end();
    this.buffer = "";
    this.discarding = false;
    const leftover = tail.trim();
    return leftover === "" ? [] : [leftover];
  }
}
