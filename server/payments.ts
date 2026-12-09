import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { getDb } from "./db";
import { auditPanelAction, getActivePanelSession, getPanelSession } from "./panelAuth";

const DEFAULT_REWARDS: Record<string, string> = {
  whatsapp: "0.006",
  facebook: "0.003",
  instagram: "0.003",
  tiktok: "0.004",
  imo: "0.001",
  other: "0.002",
};

let tablesReady = false;

async function ensurePaymentTables() {
  if (tablesReady) return;
  const db = await getDb();
  if (!db) return;
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelRanges (
    id INT AUTO_INCREMENT PRIMARY KEY,
    rangeName VARCHAR(128) NOT NULL UNIQUE,
    reward DECIMAL(18,6) NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  try { await db.execute(sql.raw("ALTER TABLE panelRanges ADD COLUMN reward DECIMAL(18,6) NULL")); } catch {}
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelRangeNumbers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    rangeName VARCHAR(128) NOT NULL,
    phoneNumber VARCHAR(64) NOT NULL,
    assignedTo VARCHAR(128) NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_range_number (rangeName, phoneNumber)
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelNumberRates (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(128) NOT NULL,
    phoneNumber VARCHAR(64) NOT NULL UNIQUE,
    rate DECIMAL(18,6) NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelPayments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(128) NOT NULL,
    phoneNumber VARCHAR(64) NOT NULL UNIQUE,
    rangeName VARCHAR(128) NOT NULL,
    appName VARCHAR(64) NOT NULL,
    provider VARCHAR(32) NOT NULL,
    messageId VARCHAR(255) NOT NULL UNIQUE,
    reward DECIMAL(18,6) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'earned',
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  tablesReady = true;
}

function sessionFrom(req: Request) { return getPanelSession(req); }

export function defaultRewardFor(appName: string) {
  const key = appName.trim().toLowerCase();
  return DEFAULT_REWARDS[key] || DEFAULT_REWARDS.other;
}

export function registerPaymentRoutes(app: Express) {
  app.get("/api/panel/search-cli", async (req, res) => {
    const session = await getActivePanelSession(req);
    if (!session || (session.role === "manager" && !(session.permissions || []).includes("search.read"))) return res.status(401).json({ error: "Unauthorized" });
    const query = String(req.query.q || "").trim().toLowerCase();
    if (!query) return res.json({ results: [] });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    const result = await db.execute(sql`SELECT number, sender, message FROM smsMessages ORDER BY createdAt DESC LIMIT 10000`) as any;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    const prefixes: Array<[string, string]> = [["+20", "Egypt"], ["+966", "Saudi Arabia"], ["+967", "Yemen"], ["+971", "United Arab Emirates"], ["+90", "Turkey"], ["+91", "India"], ["+39", "Italy"], ["+44", "United Kingdom"], ["+49", "Germany"], ["+33", "France"], ["+34", "Spain"], ["+7", "Russia / Kazakhstan"], ["+1", "North America"], ["+86", "China"], ["+81", "Japan"], ["+82", "South Korea"], ["+92", "Pakistan"], ["+93", "Afghanistan"], ["+98", "Iran"], ["+212", "Morocco"], ["+213", "Algeria"], ["+216", "Tunisia"], ["+218", "Libya"], ["+234", "Nigeria"], ["+27", "South Africa"], ["+55", "Brazil"], ["+52", "Mexico"]];
    const countryFor = (value: string) => { const normalized = value.replace(/[^0-9+]/g, "").replace(/^00/, "+"); const match = prefixes.sort((a, b) => b[0].length - a[0].length).find(([prefix]) => normalized.startsWith(prefix)); const prefix = match?.[0] || normalized.slice(0, Math.min(4, normalized.length)) || "—"; return { country: match?.[1] || `Prefix ${prefix}`, prefix }; };
    const serviceFor = (sender: string, message: string) => { const text = `${sender} ${message}`.toLowerCase(); if (text.includes("whatsapp")) return "WhatsApp"; if (text.includes("facebook")) return "Facebook"; if (text.includes("instagram")) return "Instagram"; if (text.includes("telegram")) return "Telegram"; if (text.includes("tiktok") || text.includes("tik tok")) return "TikTok"; if (text.includes("snapchat")) return "Snapchat"; if (text.includes("imo")) return "IMO"; return sender.trim() || "Other"; };
    const groups = new Map<string, { country: string; prefix: string; service: string; messageCount: number }>();
    for (const row of rows) { const service = serviceFor(String(row.sender || ""), String(row.message || "")); const location = countryFor(String(row.number || "")); const haystack = `${service} ${location.country} ${location.prefix} ${String(row.sender || "")} ${String(row.message || "")}`.toLowerCase(); if (!haystack.includes(query)) continue; const key = `${location.country}\u0000${location.prefix}\u0000${service}`; const current = groups.get(key) || { country: location.country, prefix: location.prefix, service, messageCount: 0 }; current.messageCount += 1; groups.set(key, current); }
    return res.json({ results: Array.from(groups.values()).filter(item => item.messageCount >= 5).sort((a, b) => b.messageCount - a.messageCount || a.country.localeCompare(b.country)) });
  });
  app.get("/api/panel/range-rewards", async (req, res) => {
    const session = sessionFrom(req);
    if (!session || session.role !== "admin") return res.status(401).json({ error: "Unauthorized" });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    const result = await db.execute(sql`SELECT rangeName, reward FROM panelRanges`) as any;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    const rewards: Record<string, string> = {};
    for (const row of rows) if (row.reward !== null && row.reward !== undefined) rewards[String(row.rangeName)] = String(row.reward);
    return res.json({ rewards });
  });

  app.get("/api/panel/payment", async (req, res) => {
    const session = await getActivePanelSession(req);
    if (!session || (session.role === "manager" && !(session.permissions || []).includes("payments.read"))) return res.status(401).json({ error: "Unauthorized" });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    await backfillPayments();
    const filter = session.role === "admin" || session.role === "manager" ? "" : ` WHERE username = ${session.username}`;
    const totalResult = filter ? await db.execute(sql`SELECT CAST(COALESCE(SUM(reward), 0) AS DECIMAL(18,6)) AS total FROM panelPayments WHERE username = ${session.username}`) as any : await db.execute(sql`SELECT CAST(COALESCE(SUM(reward), 0) AS DECIMAL(18,6)) AS total FROM panelPayments`) as any;
    const rowsResult = filter ? await db.execute(sql`SELECT id, username, phoneNumber, rangeName, appName, provider, reward, status, createdAt FROM panelPayments WHERE username = ${session.username} ORDER BY createdAt DESC`) as any : await db.execute(sql`SELECT id, username, phoneNumber, rangeName, appName, provider, reward, status, createdAt FROM panelPayments ORDER BY createdAt DESC`) as any;
    const totalRows = Array.isArray(totalResult) && Array.isArray(totalResult[0]) ? totalResult[0] : [];
    const rows = Array.isArray(rowsResult) && Array.isArray(rowsResult[0]) ? rowsResult[0] : [];
    const total = Number(totalRows[0]?.total || 0);
    const payments = rows.map((row: any) => ({ ...row, provider: session.role === "admin" ? row.provider : undefined, reward: Number(row.reward || 0).toFixed(6) }));
    if (session.role !== "admin" && session.role !== "manager") return res.json({ total: Number.isFinite(total) ? total.toFixed(6) : "0.000000", payments });
    const accountResult = await db.execute(sql`SELECT username, numbers FROM panelAccounts`) as any;
    const accountRows = Array.isArray(accountResult) && Array.isArray(accountResult[0]) ? accountResult[0] : [];
    const numberCounts = new Map(accountRows.map((row: any) => {
      let numbers: unknown[] = [];
      try { const parsed = JSON.parse(String(row.numbers || "[]")); if (Array.isArray(parsed)) numbers = parsed; } catch {}
      return [String(row.username), numbers.length] as const;
    }));
    const summaries = new Map<string, { username: string; numberCount: number; paymentCount: number; total: number }>();
    for (const row of payments) {
      const username = String(row.username || "Unknown");
      const current = summaries.get(username) || { username, numberCount: numberCounts.get(username) || 0, paymentCount: 0, total: 0 };
      current.paymentCount += 1;
      current.total += Number(row.reward || 0);
      summaries.set(username, current);
    }
    return res.json({ total: Number.isFinite(total) ? total.toFixed(6) : "0.000000", payments, userSummaries: Array.from(summaries.values()).map(item => ({ ...item, total: item.total.toFixed(6) })) });
  });

  app.get("/api/panel/my-numbers", async (req, res) => {
    const session = sessionFrom(req);
    if (!session || session.role !== "user") return res.status(401).json({ error: "Unauthorized" });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    const accountResult = await db.execute(sql`SELECT numbers FROM panelAccounts WHERE username = ${session.username} LIMIT 1`) as any;
    const accountRows = Array.isArray(accountResult) && Array.isArray(accountResult[0]) ? accountResult[0] : [];
    let accountNumbers: string[] = [];
    try { accountNumbers = JSON.parse(String(accountRows[0]?.numbers || "[]")).map(String); } catch {}
    const rangeResult = await db.execute(sql`SELECT phoneNumber, rangeName FROM panelRangeNumbers WHERE assignedTo = ${session.username} ORDER BY rangeName, id`) as any;
    const rangeRows = Array.isArray(rangeResult) && Array.isArray(rangeResult[0]) ? rangeResult[0] : [];
    const ratesResult = await db.execute(sql`SELECT phoneNumber, rate FROM panelNumberRates WHERE username = ${session.username}`) as any;
    const rateRows = Array.isArray(ratesResult) && Array.isArray(ratesResult[0]) ? ratesResult[0] : [];
    const rates = new Map(rateRows.map((row: any) => [String(row.phoneNumber), String(row.rate)]));
    const byNumber = new Map<string, { phoneNumber: string; rangeName: string; rate?: string }>();
    for (const row of rangeRows) byNumber.set(String(row.phoneNumber), { phoneNumber: String(row.phoneNumber), rangeName: String(row.rangeName), rate: rates.get(String(row.phoneNumber)) });
    for (const phoneNumber of accountNumbers) if (!byNumber.has(phoneNumber)) byNumber.set(phoneNumber, { phoneNumber, rangeName: "Unassigned", rate: rates.get(phoneNumber) });
    return res.json({ numbers: Array.from(byNumber.values()) });
  });

  app.post("/api/panel/number-rates", async (req, res) => {
    const session = await getActivePanelSession(req);
    if (!session || (session.role !== "admin" && (session.role !== "manager" || !(session.permissions || []).includes("rates.write")))) return res.status(401).json({ error: "Unauthorized" });
    const username = String(req.body?.username || "").trim();
    const numbers: string[] = Array.isArray(req.body?.numbers) ? Array.from(new Set(req.body.numbers.map((value: unknown) => String(value).trim()).filter((value: string) => Boolean(value)))).slice(0, 5000) as string[] : [];
    const rangeName = String(req.body?.rangeName || "").trim().slice(0, 128);
    const rate = Number(req.body?.rate);
    if (!username || !numbers.length || !rangeName || !Number.isFinite(rate) || rate < 0.0001 || rate > 0.12) return res.status(400).json({ error: "Range name and rate are required; rate must be between 0.00010 and 0.12 USD" });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    const accountResult = await db.execute(sql`SELECT numbers FROM panelAccounts WHERE username = ${username} LIMIT 1`) as any;
    const accountRows = Array.isArray(accountResult) && Array.isArray(accountResult[0]) ? accountResult[0] : [];
    if (!accountRows.length) return res.status(404).json({ error: "Account not found" });
    let existingNumbers: string[] = [];
    try {
      const parsed = JSON.parse(String(accountRows[0].numbers || "[]"));
      if (Array.isArray(parsed)) existingNumbers = parsed.map((value: unknown) => String(value).trim()).filter(Boolean);
    } catch {}
    const existingSet = new Set(existingNumbers);
    const addedNumbers = numbers.filter(phoneNumber => !existingSet.has(phoneNumber));
    const mergedNumbers = Array.from(new Set([...existingNumbers, ...numbers])).slice(0, 5000);
    await db.execute(sql`UPDATE panelAccounts SET numbers = ${JSON.stringify(mergedNumbers)} WHERE username = ${username}`);
    await db.execute(sql`INSERT INTO panelRanges (rangeName) VALUES (${rangeName}) ON DUPLICATE KEY UPDATE rangeName = ${rangeName}`);
    for (const phoneNumber of numbers) {
      await db.execute(sql`INSERT INTO panelNumberRates (username, phoneNumber, rate) VALUES (${username}, ${phoneNumber}, ${rate.toFixed(6)}) ON DUPLICATE KEY UPDATE username = ${username}, phoneNumber = ${phoneNumber}, rate = ${rate.toFixed(6)}`);
      await db.execute(sql`INSERT INTO panelRangeNumbers (rangeName, phoneNumber, assignedTo) VALUES (${rangeName}, ${phoneNumber}, ${username}) ON DUPLICATE KEY UPDATE rangeName = ${rangeName}, assignedTo = ${username}`);
    }
    return res.json({ ok: true, username, rangeName, count: numbers.length, added: addedNumbers.length, total: mergedNumbers.length, rate: rate.toFixed(6) });
  });

  app.post("/api/panel/ranges/reward", async (req, res) => {
    const session = sessionFrom(req);
    if (!session || session.role !== "admin") return res.status(401).json({ error: "Unauthorized" });
    const rangeName = String(req.body?.rangeName || "").trim();
    const rawReward = String(req.body?.reward ?? "").trim();
    if (!rangeName) return res.status(400).json({ error: "Range is required" });
    const reward = rawReward === "" ? null : Number(rawReward);
    if (reward !== null && (!Number.isFinite(reward) || reward < 0 || reward > 1000)) return res.status(400).json({ error: "Reward must be a valid positive number" });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePaymentTables();
    if (reward === null) await db.execute(sql`UPDATE panelRanges SET reward = NULL WHERE rangeName = ${rangeName}`);
    else await db.execute(sql`UPDATE panelRanges SET reward = ${reward.toFixed(6)} WHERE rangeName = ${rangeName}`);
    return res.json({ ok: true, reward: reward === null ? null : reward.toFixed(6) });
  });
}

export async function recordPaymentForMessage(record: { id: string; number: string; provider: string; sender: string; message: string }) {
  const codeMatch = record.message.match(/(?:^|\D)(\d{4,8})(?:\D|$)/);
  if (!codeMatch) return false;
  const db = await getDb();
  if (!db) return false;
  try {
    await ensurePaymentTables();
    const rateResult = await db.execute(sql`SELECT username, rate FROM panelNumberRates WHERE phoneNumber = ${record.number} LIMIT 1`) as any;
    const rateRows = Array.isArray(rateResult) && Array.isArray(rateResult[0]) ? rateResult[0] : [];
    const numberRate = rateRows[0] ? Number(rateRows[0].rate) : null;
    const rangeResult = await db.execute(sql`SELECT rangeName, assignedTo, (SELECT reward FROM panelRanges r WHERE r.rangeName = n.rangeName LIMIT 1) AS rangeReward FROM panelRangeNumbers n WHERE n.phoneNumber = ${record.number} ORDER BY (assignedTo IS NOT NULL) DESC, n.id DESC LIMIT 1`) as any;
    const rangeRows = Array.isArray(rangeResult) && Array.isArray(rangeResult[0]) ? rangeResult[0] : [];
    let range = rangeRows[0];
    if (numberRate !== null) range = { ...(range || {}), assignedTo: String(rateRows[0].username), rangeName: range?.rangeName || "Direct Assignment", rangeReward: numberRate };
    if (!range?.assignedTo) {
      const accountsResult = await db.execute(sql`SELECT username, numbers FROM panelAccounts`) as any;
      const accounts = Array.isArray(accountsResult) && Array.isArray(accountsResult[0]) ? accountsResult[0] : [];
      const owner = accounts.find((account: any) => { try { return JSON.parse(String(account.numbers || "[]")).map(String).includes(record.number); } catch { return false; } });
      if (!owner) return false;
      range = { rangeName: "Direct Assignment", assignedTo: String(owner.username), rangeReward: null };
    }
    const text = `${record.sender} ${record.message}`.toLowerCase();
    const appName = text.includes("whatsapp") ? "WhatsApp" : text.includes("facebook") ? "Facebook" : text.includes("instagram") ? "Instagram" : text.includes("tiktok") || text.includes("tik tok") ? "TikTok" : text.includes("imo") ? "imo" : "Other";
    const configuredReward = range.rangeReward === null || range.rangeReward === undefined ? null : Number(range.rangeReward);
    const reward = configuredReward === null || !Number.isFinite(configuredReward) ? defaultRewardFor(appName) : Math.min(0.12, Math.max(0.0001, configuredReward)).toFixed(6);
    await db.execute(sql`INSERT INTO panelPayments (username, phoneNumber, rangeName, appName, provider, messageId, reward, status) VALUES (${String(range.assignedTo)}, ${record.number}, ${String(range.rangeName)}, ${appName}, ${record.provider}, ${record.id}, ${reward}, 'earned')`);
    return true;
  } catch { return false; }
}

async function backfillPayments() {
  const db = await getDb();
  if (!db) return;
  try {
    const result = await db.execute(sql`SELECT providerMessageId AS id, number, provider, sender, message FROM smsMessages ORDER BY createdAt ASC LIMIT 5000`) as any;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    for (const row of rows) await recordPaymentForMessage({ id: String(row.id), number: String(row.number), provider: String(row.provider), sender: String(row.sender), message: String(row.message) });
  } catch {}
}
