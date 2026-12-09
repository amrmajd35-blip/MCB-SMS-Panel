import type { Express } from "express";
import { count, desc, eq, sql } from "drizzle-orm";
import { smsMessages } from "../drizzle/schema";
import { getDb } from "./db";
import { getActivePanelSession, getPanelSession, getUserApiAccount, isOwnerApiRequest } from "./panelAuth";
import { recordPaymentForMessage } from "./payments";

type ProviderName = "shark" | "prime" | "pscall" | "telcorix";
type SmsRecord = { id: string; provider: ProviderName; number: string; message: string; sender: string; receivedAt: string };
const PROVIDERS: Record<ProviderName, { name: string; url: string; env: string[] }> = {
  shark: { name: "Shark SMS", url: "https://sharksms.org/api/v1/messages", env: ["SHARK_SMS_API_KEY", "SHARKSMS_API_KEY"] },
  prime: { name: "Prime SMS", url: "https://primesms.org/api/v1/sms-logs", env: ["PRIME_SMS_API_KEY"] },
  pscall: { name: "PS CALL", url: "https://pscall.net/api/v1/messages", env: ["PS_CALL_API_KEY", "PSCALL_API_KEY"] },
  telcorix: { name: "Telcorix", url: "https://server.telcorix.com/api/message-data-record/viewstats", env: ["TELCORIX_API_KEY"] },
};
const memoryInbox: SmsRecord[] = [];
const memorySeen = new Set<string>();
let pollRunning = false;
type ProviderPollResult = { provider: ProviderName; name: string; ok: boolean; fetched: number; inserted: number; error: string | null; stale?: boolean; consecutiveFailures?: number; lastSuccessAt?: string | null; batchLimit?: number | null };
type ProviderHealthState = ProviderPollResult & { lastSuccessAt: string | null; consecutiveFailures: number; lastAttemptAt: string };
const providerHealth = new Map<ProviderName, ProviderHealthState>();
let activePoll: Promise<ProviderPollResult[]> | null = null;
let tableReady = false;

async function ensureSmsTable() {
  if (tableReady) return;
  const db = await getDb();
  if (!db) return;
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS smsMessages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    providerMessageId VARCHAR(255) NOT NULL UNIQUE,
    provider ENUM('shark','prime','pscall','telcorix') NOT NULL,
    number VARCHAR(64) NOT NULL,
    sender VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    receivedAt VARCHAR(64) NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  try { await db.execute(sql.raw("ALTER TABLE smsMessages MODIFY COLUMN provider ENUM('shark','prime','pscall','telcorix') NOT NULL")); } catch {}
  tableReady = true;
}

function recordsFrom(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const value = data as Record<string, unknown>;
  const candidate = value.messages ?? value.messageDataRecords ?? value.messageData ?? value.results ?? value.items ?? value.records ?? value.inbox ?? value.logs ?? value.cdr ?? value.rows ?? value.list;
  if (Array.isArray(candidate)) return candidate;
  return candidate && typeof candidate === "object" ? recordsFrom(candidate) : [];
}
function normalize(provider: ProviderName, raw: unknown): SmsRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const number = String(item.number ?? item.num ?? item.phone ?? item.phone_number ?? item.phoneNumber ?? item.msisdn ?? item.mobile ?? item.to ?? item.recipient ?? item.destination ?? item.receiver ?? "").trim();
  const message = String(item.message ?? item.text ?? item.body ?? item.sms ?? item.sms_body ?? item.sms_text ?? item.message_text ?? item.content ?? item.msg ?? item.sms_content ?? item.messageContent ?? item.message_body ?? item.verification_code ?? item.otp ?? "").trim();
  if (!number || !message) return null;
  const receivedAt = String(item.received_at ?? item.receivedAt ?? item.created_at ?? item.createdAt ?? item.timestamp ?? item.date ?? item.time ?? new Date().toISOString());
  const sender = String(item.cli ?? item.service ?? item.service_name ?? item.app ?? item.application ?? item.from ?? item.sender ?? item.originator ?? item.source ?? PROVIDERS[provider].name);
  const providerId = String(item.id ?? `${receivedAt}:${number}:${sender}:${message}`);
  return { id: `${provider}:${providerId}`, provider, number, message, sender, receivedAt };
}
async function fetchProvider(provider: ProviderName): Promise<SmsRecord[]> {
  const config = PROVIDERS[provider];
  const key = config.env.map(name => process.env[name]).find(Boolean);
  if (!key) throw new Error(`${config.env[0]} is not configured`);
  const headers = { Authorization: `Bearer ${key}`, "X-API-Key": key, "Api-Key": key, Accept: "application/json" };
  const query = provider === "telcorix" ? `?apiKey=${encodeURIComponent(key)}` : "?limit=100";
  const response = await fetch(`${config.url}${query}`, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${config.name} returned HTTP ${response.status}`);
  return recordsFrom(await response.json()).map(item => normalize(provider, item)).filter((item): item is SmsRecord => Boolean(item));
}
async function saveNew(record: SmsRecord): Promise<boolean> {
  const db = await getDb();
  if (!db) {
    if (memorySeen.has(record.id)) return false;
    memorySeen.add(record.id); memoryInbox.unshift(record); while (memoryInbox.length > 1000) memoryInbox.pop(); return true;
  }
  await ensureSmsTable();
  const existing = await db.select({ id: smsMessages.id }).from(smsMessages).where(eq(smsMessages.providerMessageId, record.id)).limit(1);
  if (existing.length) return false;
  await db.insert(smsMessages).values({ providerMessageId: record.id, provider: record.provider, number: record.number, sender: record.sender, message: record.message, receivedAt: record.receivedAt });
  await recordPaymentForMessage(record);
  return true;
}
async function pollProvider(provider: ProviderName): Promise<ProviderPollResult> {
  const previous = providerHealth.get(provider);
  const lastAttemptAt = new Date().toISOString();
  try {
    const records = await fetchProvider(provider); let inserted = 0;
    for (const record of records) if (await saveNew(record)) inserted++;
    const state: ProviderHealthState = { provider, name: PROVIDERS[provider].name, ok: true, fetched: records.length, inserted, error: null, stale: false, consecutiveFailures: 0, lastSuccessAt: lastAttemptAt, lastAttemptAt, batchLimit: provider === "telcorix" ? null : 100 };
    providerHealth.set(provider, state);
    return state;
  } catch (error) {
    const consecutiveFailures = (previous?.consecutiveFailures || 0) + 1;
    const hasRecentSuccess = Boolean(previous?.lastSuccessAt);
    const stable = hasRecentSuccess && consecutiveFailures < 3;
    const state: ProviderHealthState = { provider, name: PROVIDERS[provider].name, ok: stable, fetched: previous?.fetched || 0, inserted: 0, error: stable ? null : (error instanceof Error ? error.message : "Provider request failed"), stale: stable, consecutiveFailures, lastSuccessAt: previous?.lastSuccessAt || null, lastAttemptAt, batchLimit: provider === "telcorix" ? null : 100 };
    providerHealth.set(provider, state);
    return state;
  }
}
export async function pollAllProviders() {
  if (activePoll) return activePoll;
  pollRunning = true;
  activePoll = Promise.all((Object.keys(PROVIDERS) as ProviderName[]).map(pollProvider));
  try { return await activePoll; } finally { pollRunning = false; activePoll = null; }
}
async function readInbox(limit: number) {
  const db = await getDb();
  if (!db) return memoryInbox.slice(0, limit);
  await ensureSmsTable();
  try {
    const result = await db.execute(sql.raw(`SELECT s.providerMessageId AS id, s.provider, s.number, s.message, s.sender, s.receivedAt, COALESCE((SELECT n.rangeName FROM panelRangeNumbers n WHERE n.phoneNumber = s.number ORDER BY n.id DESC LIMIT 1), '') AS rangeName FROM smsMessages s ORDER BY s.createdAt DESC LIMIT ${Math.max(1, Math.min(limit, 5000))}`));
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    return rows;
  } catch {
    return db.select({ id: smsMessages.providerMessageId, provider: smsMessages.provider, number: smsMessages.number, message: smsMessages.message, sender: smsMessages.sender, receivedAt: smsMessages.receivedAt }).from(smsMessages).orderBy(desc(smsMessages.createdAt)).limit(limit);
  }
}
export function registerSmsProviderRoutes(app: Express) {
  app.get("/api/providers/status", async (req, res) => { const session = getPanelSession(req); if (!session || session.role !== "admin") return res.status(401).json({ error: "Unauthorized" }); if (!providerHealth.size) await pollAllProviders(); res.json({ providers: Array.from(providerHealth.values()) }); });
  const userMessages = async (req: any, res: any, apiAccount?: { username: string; numbers: string[] }) => {
    const session = apiAccount ? null : await getActivePanelSession(req);
    if (!apiAccount && (!session || (session.role === "manager" && !(session.permissions || []).includes("messages.read")))) return res.status(401).json({ error: "Unauthorized" });
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 5000);
    const messages = await readInbox(5000);
    const isUser = Boolean(apiAccount || session?.role === "user");
    const allowedNumbers = new Set(apiAccount?.numbers || []);
    const visible = isUser ? messages.filter((item: any) => allowedNumbers.has(String(item.number))) : messages;
    const total = visible.length;
    const safeMessages = visible.slice(0, limit).map((item: any) => isUser || session?.role === "manager"
      ? { ...item, provider: undefined, sender: ["Shark SMS", "Prime SMS", "PS CALL", "Telcorix"].includes(String(item.sender)) ? "SMS" : item.sender }
      : item);
    return res.json({ messages: safeMessages, total });
  };
  app.get("/api/sms/inbox", async (req, res) => { const apiAccount = await getUserApiAccount(req); return userMessages(req, res, apiAccount || undefined); });
  app.get("/api/user/messages", async (req, res) => { const apiAccount = await getUserApiAccount(req); if (!apiAccount) return res.status(401).json({ error: "Invalid user API key" }); return userMessages(req, res, apiAccount); });
  app.get("/api/owner/messages", async (req, res) => { if (!(await isOwnerApiRequest(req))) return res.status(401).json({ error: "Invalid owner API key" }); const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 5000); const query = String(req.query.q || "").trim().toLowerCase(); const provider = String(req.query.provider || "").trim().toLowerCase(); const number = String(req.query.number || "").trim(); const from = String(req.query.from || "").trim(); const to = String(req.query.to || "").trim(); const allMessages = await readInbox(5000); const filtered = allMessages.filter((item: any) => { const haystack = `${item.number || ""} ${item.sender || ""} ${item.message || ""} ${item.provider || ""}`.toLowerCase(); const date = String(item.receivedAt || ""); return (!query || haystack.includes(query)) && (!provider || String(item.provider || "").toLowerCase() === provider) && (!number || String(item.number || "").includes(number)) && (!from || date >= from) && (!to || date <= to); }); const messages = filtered.slice(0, limit); const db = await getDb(); let total = filtered.length; if (db && !query && !provider && !number && !from && !to) { await ensureSmsTable(); const result = await db.select({ total: count() }).from(smsMessages); total = Number(result[0]?.total || 0); } return res.json({ ok: true, messages, total, limit, filters: { q: query || null, provider: provider || null, number: number || null, from: from || null, to: to || null } }); });
}
export function startSmsPolling() { void pollAllProviders(); setInterval(() => void pollAllProviders(), 5000); }
