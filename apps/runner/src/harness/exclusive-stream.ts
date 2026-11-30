/**
 * Ownership of a single byte stream.
 *
 * The plan's constraint is blunt: one stdout may have exactly one framer. Two
 * parsers on the same stream each see a partial protocol and both look healthy
 * while dropping half the messages, which is far worse than an outright error.
 * So the claim is asserted at the seam instead of being a convention in a
 * comment: whichever component reads the stream takes the claim, and a second
 * attempt fails loudly with the holder named.
 */

const holders = new Map<string, string>();

/** Raised when a second component tries to frame a stream already claimed. */
export class StreamClaimError extends Error {
  readonly stream: string;
  readonly holder: string;

  constructor(stream: string, holder: string) {
    super(`stream ${stream} is already framed by ${holder}`);
    this.name = "StreamClaimError";
    this.stream = stream;
    this.holder = holder;
  }
}

/**
 * Take exclusive ownership of `stream` for `owner`.
 *
 * Returns a release function. Releasing is safe to call twice and only clears
 * the claim if `owner` still holds it, so a late release cannot evict a new
 * owner.
 */
export function claimStream(stream: string, owner: string): () => void {
  const existing = holders.get(stream);
  if (existing !== undefined && existing !== owner) {
    throw new StreamClaimError(stream, existing);
  }
  holders.set(stream, owner);
  return () => {
    if (holders.get(stream) === owner) holders.delete(stream);
  };
}

/** Who currently frames `stream`, if anyone. */
export function streamHolder(stream: string): string | undefined {
  return holders.get(stream);
}

/** Test hook: drop all claims so cases cannot leak into each other. */
export function releaseAllStreams(): void {
  holders.clear();
}
