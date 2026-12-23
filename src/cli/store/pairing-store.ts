// Telegram pairing store (F2-16 / E6.3): CSPRNG 8-char codes, 10-min TTL, rate-limited pending list.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pairingPath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { isPidAlive } from "../../shared/process-tree";

export interface PendingPairing {
  code: string;
  chatId: number;
  userId?: number;
  createdAt: number;
  expiresAt: number;
}

export interface PairingData {
  approvedChatIds: number[];
  pending: PendingPairing[];
}

export const PAIRING_TTL_MS = 10 * 60 * 1000;
const LOCK_WAIT_MS = 5_000;
const STALE_LOCK_MS = 10_000;
const MAX_PENDING = 20;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i]! % ALPHABET.length];
  return out;
}

function load(home: string, nowMs: number): PairingData {
  const path = pairingPath(home);
  if (!existsSync(path)) return { approvedChatIds: [], pending: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PairingData>;
    const approvedChatIds = Array.isArray(raw.approvedChatIds)
      ? raw.approvedChatIds.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
      : [];
    const pending = Array.isArray(raw.pending)
      ? raw.pending.filter(
          (p): p is PendingPairing =>
            typeof p === "object" &&
            p !== null &&
            typeof p.code === "string" &&
            typeof p.chatId === "number" &&
            typeof p.expiresAt === "number" &&
            p.expiresAt > nowMs,
        )
      : [];
    return { approvedChatIds, pending };
  } catch {
    return { approvedChatIds: [], pending: [] };
  }
}

function save(home: string, data: PairingData): void {
  atomicWriteFileSync(pairingPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, forceMode: true, dirMode: 0o700 });
}

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A lock left by a process that is gone, or too old to be a write in progress. */
function isStale(lock: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(lock, "utf8"), 10);
    return Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS || (pid > 0 && !isPidAlive(pid));
  } catch {
    return false;
  }
}

/**
 * Every change is read and written under one lock: the running bot and `karsa telegram pair` are
 * separate processes, and a write from stale data would bring a revoked chat back.
 */
function locked<T>(home: string, work: () => T): T {
  const lock = `${pairingPath(home)}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (isStale(lock)) rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new Error(`the pairing file is locked (${lock}); try again`);
      else pause(5);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

export function requestPairingCode(
  home: string,
  chatId: number,
  userId?: number,
  nowMs = Date.now(),
): { ok: true; code: string; expiresAt: number } | { ok: false; error: string } {
  const pendingFor = (data: PairingData) => data.pending.find((p) => p.chatId === chatId);
  const waiting = pendingFor(load(home, nowMs));
  if (waiting) return { ok: true, code: waiting.code, expiresAt: waiting.expiresAt };
  return locked(home, () => {
    const data = load(home, nowMs);
    const existing = pendingFor(data);
    if (existing) return { ok: true, code: existing.code, expiresAt: existing.expiresAt };
    if (data.pending.length >= MAX_PENDING) {
      return { ok: false, error: "Too many pending pairing requests. Try again later." };
    }
    const code = generateCode();
    const expiresAt = nowMs + PAIRING_TTL_MS;
    data.pending.push({ code, chatId, ...(userId !== undefined ? { userId } : {}), createdAt: nowMs, expiresAt });
    save(home, data);
    return { ok: true, code, expiresAt };
  });
}

/** Read only (the bot asks on every message); expired requests are left out, not rewritten. */
export function listPairing(home: string, nowMs = Date.now()): PairingData {
  return load(home, nowMs);
}

export function approvePairingCode(
  home: string,
  code: string,
  nowMs = Date.now(),
): { ok: true; chatId: number } | { ok: false; error: string } {
  return locked(home, () => {
    const data = load(home, nowMs);
    const normalized = code.trim().toUpperCase();
    const idx = data.pending.findIndex((p) => p.code === normalized);
    if (idx === -1) return { ok: false, error: `Pairing code "${code}" is invalid or expired.` };
    const entry = data.pending.splice(idx, 1)[0]!;
    if (!data.approvedChatIds.includes(entry.chatId)) data.approvedChatIds.push(entry.chatId);
    save(home, data);
    return { ok: true, chatId: entry.chatId };
  });
}

export function revokePairedChat(home: string, chatId: number, nowMs = Date.now()): boolean {
  return locked(home, () => {
    const data = load(home, nowMs);
    const before = data.approvedChatIds.length;
    data.approvedChatIds = data.approvedChatIds.filter((id) => id !== chatId);
    save(home, data);
    return data.approvedChatIds.length < before;
  });
}
