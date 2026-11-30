import { readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Ticket fixtures live in tests/tickets. The override exists so a test can
 * point the runner at a throwaway directory and prove the selection is exact
 * without recursing into itself.
 */
export const TICKET_DIR = process.env.ROTARYPHONE_TICKET_DIR
  ? resolve(process.env.ROTARYPHONE_TICKET_DIR)
  : join(REPO_ROOT, "tests", "tickets");

const ID_PATTERN = /^RP-[A-Z]\d{2}$/;

/**
 * Normalize a user supplied ticket id: `f01` -> `RP-F01`.
 * Throws on anything that can never be a ticket id.
 */
export function normalizeTicketId(raw) {
  if (typeof raw !== "string") throw new Error("ticket id must be a string");
  const trimmed = raw
    .trim()
    .toUpperCase()
    .replace(/\.TEST\.TSX?$/, "");
  if (trimmed === "") throw new Error("ticket id is empty");
  const withPrefix = trimmed.includes("-") ? trimmed : `RP-${trimmed}`;
  if (!ID_PATTERN.test(withPrefix)) {
    throw new Error(`malformed ticket id: ${raw}`);
  }
  return withPrefix;
}

/** All ticket test files currently on disk, keyed by ticket id. */
export function listTickets() {
  if (!existsSync(TICKET_DIR)) return new Map();
  const out = new Map();
  for (const file of readdirSync(TICKET_DIR).sort()) {
    const match = /^(.+)\.test\.tsx?$/.exec(file);
    if (!match) continue;
    const id = match[1];
    out.set(id, join(TICKET_DIR, file));
  }
  return out;
}

/**
 * Resolve one ticket id to exactly one test file.
 * A missing ticket throws instead of silently running nothing, so a typo can
 * never be mistaken for a green run.
 */
export function resolveTicket(raw) {
  const id = normalizeTicketId(raw);
  const tickets = listTickets();
  const file = tickets.get(id);
  if (!file) {
    const known = [...tickets.keys()].join(", ") || "(none)";
    throw new Error(`unknown ticket ${id}; available: ${known}`);
  }
  return { id, file };
}
