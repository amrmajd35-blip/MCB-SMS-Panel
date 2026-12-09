import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Express, Request, Response } from "express";
import { parse, serialize } from "cookie";
import { sql } from "drizzle-orm";
import { getDb } from "./db";

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = "mcb_panel_session";
const SESSION_TTL = 60 * 60;
const MAX_NUMBERS = 5000;
let tableReady = false;

type PanelSession = { username: string; role: "admin" | "manager" | "user"; exp: number; sessionVersion?: number; permissions?: string[] };
type SyncAccount = { username: string; password?: string; apiKey?: string; numbers?: string[]; createdAt?: string };

async function ensurePanelTable() {
  if (tableReady) return;
  const db = await getDb();
  if (!db) return;
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelAccounts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(128) NOT NULL UNIQUE,
    passwordHash VARCHAR(255) NOT NULL,
    apiKey VARCHAR(128) NOT NULL UNIQUE,
    numbers LONGTEXT NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelManagers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(128) NOT NULL UNIQUE,
    passwordHash VARCHAR(255) NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    permissions LONGTEXT NOT NULL,
    mustChangePassword BOOLEAN NOT NULL DEFAULT FALSE,
    lastLoginAt TIMESTAMP NULL,
    sessionVersion INT NOT NULL DEFAULT 1
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelManagerAudit (
    id INT AUTO_INCREMENT PRIMARY KEY,
    actor VARCHAR(128) NOT NULL,
    action VARCHAR(64) NOT NULL,
    target VARCHAR(128) NULL,
    details LONGTEXT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'active'")); } catch {}
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN permissions LONGTEXT NOT NULL")); } catch {}
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN mustChangePassword BOOLEAN NOT NULL DEFAULT FALSE")); } catch {}
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN lastLoginAt TIMESTAMP NULL")); } catch {}
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN sessionVersion INT NOT NULL DEFAULT 1")); } catch {}
  try { await db.execute(sql.raw("ALTER TABLE panelManagers ADD COLUMN messagesPermissionMigrated BOOLEAN NOT NULL DEFAULT FALSE")); } catch {}
  try { await db.execute(sql.raw("UPDATE panelManagers SET permissions = JSON_ARRAY_APPEND(COALESCE(NULLIF(permissions, ''), '[]'), '$', 'messages.read'), messagesPermissionMigrated = TRUE WHERE messagesPermissionMigrated = FALSE")); } catch {}
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelRanges (
    id INT AUTO_INCREMENT PRIMARY KEY,
    rangeName VARCHAR(128) NOT NULL UNIQUE,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelRangeRequests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(128) NOT NULL,
    rangeName VARCHAR(128) NOT NULL,
    count INT NOT NULL DEFAULT 50,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelRangeNumbers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    rangeName VARCHAR(128) NOT NULL,
    phoneNumber VARCHAR(64) NOT NULL,
    assignedTo VARCHAR(128) NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_range_number (rangeName, phoneNumber)
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelNotifications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(160) NOT NULL,
    message TEXT NOT NULL,
    createdBy VARCHAR(128) NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelNotificationReads (
    notificationId INT NOT NULL,
    username VARCHAR(128) NOT NULL,
    readAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (notificationId, username),
    CONSTRAINT fk_notification_read FOREIGN KEY (notificationId) REFERENCES panelNotifications(id) ON DELETE CASCADE
  )`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelLiveTraffic (
    id INT AUTO_INCREMENT PRIMARY KEY,
    rangeName VARCHAR(128) NOT NULL,
    testNumber VARCHAR(64) NOT NULL,
    appName VARCHAR(64) NOT NULL,
    message TEXT NOT NULL,
    createdBy VARCHAR(128) NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  tableReady = true;
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}
async function verifyPassword(password: string, stored: string) {
  const [salt, hex] = stored.split(":");
  if (!salt || !hex) return false;
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hex, "hex");
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}
function secret() { return process.env.MANUS_JWT_SECRET || "mcb-panel-session-secret"; }
function signSession(session: PanelSession) {
  const body = Buffer.from(JSON.stringify(session)).toString("base64url");
  const signature = createHmac("sha256", secret()).update(body).digest("base64url");
  return `${body}.${signature}`;
}
function readSession(req: Request): PanelSession | null {
  const token = parse(req.headers.cookie || "")[SESSION_COOKIE];
  if (!token) return null;
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = createHmac("sha256", secret()).update(body).digest("base64url");
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try { const session = JSON.parse(Buffer.from(body, "base64url").toString()) as PanelSession; return session.exp > Math.floor(Date.now() / 1000) ? session : null; } catch { return null; }
}
export function getPanelSession(req: Request) { return readSession(req); }
const DEFAULT_MANAGER_PERMISSIONS = ["accounts.read", "accounts.write", "numbers.write", "rates.write", "payments.read", "search.read", "messages.read"];
function parsePermissions(value: unknown) { try { const parsed = JSON.parse(String(value || "[]")); return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : DEFAULT_MANAGER_PERMISSIONS; } catch { return DEFAULT_MANAGER_PERMISSIONS; } }
export async function getActivePanelSession(req: Request) {
  const session = readSession(req);
  if (!session || session.role !== "manager") return session;
  const db = await getDb(); if (!db) return null;
  await ensurePanelTable();
  const result = await db.execute(sql`SELECT status, permissions, sessionVersion, mustChangePassword FROM panelManagers WHERE username = ${session.username} LIMIT 1`) as any;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; const row = rows[0];
  if (!row || String(row.status || "active") !== "active" || Number(row.sessionVersion || 1) !== Number(session.sessionVersion || 1)) return null;
  return { ...session, permissions: parsePermissions(row.permissions), mustChangePassword: Boolean(row.mustChangePassword) } as PanelSession & { mustChangePassword?: boolean };
}
export async function auditPanelAction(actor: string, action: string, target?: string, details?: unknown) { const db = await getDb(); if (!db) return; await ensurePanelTable(); try { await db.execute(sql`INSERT INTO panelManagerAudit (actor, action, target, details) VALUES (${actor}, ${action}, ${target || null}, ${details === undefined ? null : JSON.stringify(details)})`); } catch {} }
function hasPermission(session: PanelSession, permission: string) { return session.role === "admin" || (session.permissions || DEFAULT_MANAGER_PERMISSIONS).includes(permission); }
async function requireActiveManager(req: Request, res: Response, permission?: string) { const session = await getActivePanelSession(req); if (!session || (session.role !== "admin" && session.role !== "manager") || (permission && !hasPermission(session, permission))) { res.status(401).json({ error: "Unauthorized" }); return null; } return session; }
function setSession(res: Response, session: PanelSession) {
  res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, signSession(session), { httpOnly: true, secure: true, sameSite: "none", path: "/", maxAge: SESSION_TTL }));
}
function clearSession(res: Response) { res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, "", { httpOnly: true, secure: true, sameSite: "none", path: "/", maxAge: 0 })); }
function refreshSession(res: Response, session: PanelSession) { const refreshed = { ...session, exp: Math.floor(Date.now() / 1000) + SESSION_TTL }; setSession(res, refreshed); return refreshed; }
function requireAdmin(req: Request, res: Response) { const session = readSession(req); if (!session || session.role !== "admin") { res.status(401).json({ error: "Unauthorized" }); return null; } return refreshSession(res, session); }
function requireManager(req: Request, res: Response) { const session = readSession(req); if (!session || (session.role !== "admin" && session.role !== "manager")) { res.status(401).json({ error: "Unauthorized" }); return null; } return refreshSession(res, session); }
function requireUser(req: Request, res: Response) { const session = readSession(req); if (!session || (session.role !== "user" && session.role !== "admin")) { res.status(401).json({ error: "Unauthorized" }); return null; } return refreshSession(res, session); }
function cleanNumbers(value: unknown) { return Array.isArray(value) ? Array.from(new Set(value.map(String).map(v => v.trim()).filter(Boolean))).slice(0, MAX_NUMBERS) : []; }
function accountResponse(row: any) { let numbers: string[] = []; try { numbers = cleanNumbers(JSON.parse(String(row.numbers || "[]"))); } catch {} return { username: row.username, apiKey: row.apiKey, numbers, createdAt: row.createdAt }; }
const ADMIN_USERNAME = process.env.MCB_ADMIN_USERNAME || "";
const ADMIN_PASSWORD = process.env.MCB_ADMIN_PASSWORD || "";

let ownerApiReady = false;
async function ensureOwnerApiTable() {
  if (ownerApiReady) return;
  const db = await getDb();
  if (!db) return;
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS panelOwnerApi (
    id INT PRIMARY KEY,
    apiKey VARCHAR(128) NOT NULL UNIQUE,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`));
  ownerApiReady = true;
}
export async function getOwnerApiKey() {
  const db = await getDb();
  if (!db) return null;
  await ensureOwnerApiTable();
  const result = await db.execute(sql`SELECT apiKey FROM panelOwnerApi WHERE id = 1 LIMIT 1`) as any;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
  if (rows[0]?.apiKey) return String(rows[0].apiKey);
  const key = `mcb_owner_${randomBytes(32).toString("hex")}`;
  await db.execute(sql`INSERT INTO panelOwnerApi (id, apiKey) VALUES (1, ${key}) ON DUPLICATE KEY UPDATE apiKey = apiKey`);
  const saved = await db.execute(sql`SELECT apiKey FROM panelOwnerApi WHERE id = 1 LIMIT 1`) as any;
  const savedRows = Array.isArray(saved) && Array.isArray(saved[0]) ? saved[0] : [];
  return savedRows[0]?.apiKey ? String(savedRows[0].apiKey) : key;
}
export async function isOwnerApiRequest(req: Request) {
  const provided = String(req.headers["x-api-key"] || req.headers.authorization?.replace(/^Bearer\s+/i, "") || "").trim();
  if (!provided) return false;
  const expected = await getOwnerApiKey();
  if (!expected || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

export async function getUserApiAccount(req: Request) {
  const provided = String(req.headers["x-api-key"] || req.headers.authorization?.replace(/^Bearer\s+/i, "") || "").trim();
  if (!provided || provided.startsWith("mcb_owner_")) return null;
  const db = await getDb();
  if (!db) return null;
  await ensurePanelTable();
  const result = await db.execute(sql`SELECT username, numbers FROM panelAccounts WHERE apiKey = ${provided} LIMIT 1`) as any;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
  const row = rows[0];
  if (!row) return null;
  let numbers: string[] = [];
  try { numbers = cleanNumbers(JSON.parse(String(row.numbers || "[]"))); } catch {}
  return { username: String(row.username), numbers };
}

export function registerPanelAuthRoutes(app: Express) {
  app.post("/api/panel/login", async (req, res) => {
    const username = String(req.body?.username || "").trim(); const password = String(req.body?.password || "");
    if (ADMIN_USERNAME && ADMIN_PASSWORD && username === ADMIN_USERNAME && password === ADMIN_PASSWORD) { await auditPanelAction(username, "admin.login", username); setSession(res, { username, role: "admin", exp: Math.floor(Date.now() / 1000) + SESSION_TTL }); return res.json({ role: "admin" }); }
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Authentication service unavailable" });
    await ensurePanelTable();
    const managerRows = await db.execute(sql`SELECT username, passwordHash, status, permissions, sessionVersion, mustChangePassword FROM panelManagers WHERE username = ${username} LIMIT 1`) as any;
    const manager = Array.isArray(managerRows) && Array.isArray(managerRows[0]) ? managerRows[0][0] : null;
    if (manager && String(manager.status || "active") === "active" && await verifyPassword(password, String(manager.passwordHash))) { const permissions = parsePermissions(manager.permissions); await db.execute(sql`UPDATE panelManagers SET lastLoginAt = CURRENT_TIMESTAMP WHERE username = ${username}`); await auditPanelAction(username, "manager.login", username); setSession(res, { username, role: "manager", exp: Math.floor(Date.now() / 1000) + SESSION_TTL, sessionVersion: Number(manager.sessionVersion || 1), permissions }); return res.json({ role: "manager", permissions, mustChangePassword: Boolean(manager.mustChangePassword) }); }
    const rows = await db.execute(sql`SELECT username, passwordHash, apiKey, numbers, createdAt FROM panelAccounts WHERE username = ${username} LIMIT 1`) as any;
    const row = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : null;
    if (!row || !(await verifyPassword(password, String(row.passwordHash)))) return res.status(401).json({ error: "Invalid credentials" });
    await auditPanelAction(username, "user.login", username);
    setSession(res, { username, role: "user", exp: Math.floor(Date.now() / 1000) + SESSION_TTL }); return res.json({ role: "user", account: accountResponse(row) });
  });
  app.get("/api/panel/session", async (req, res) => {
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: "Unauthorized" });
    const refreshed = refreshSession(res, session);
    if (refreshed.role === "admin") return res.json({ role: refreshed.role, username: refreshed.username });
    if (refreshed.role === "manager") { const active = await getActivePanelSession(req); if (!active) { clearSession(res); return res.status(401).json({ error: "Account suspended or session revoked" }); } return res.json({ role: "manager", username: active.username, permissions: active.permissions, mustChangePassword: (active as any).mustChangePassword }); }
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Authentication service unavailable" });
    await ensurePanelTable();
    const rows = await db.execute(sql`SELECT username, apiKey, numbers, createdAt FROM panelAccounts WHERE username = ${refreshed.username} LIMIT 1`) as any;
    const row = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : null;
    if (!row) { clearSession(res); return res.status(401).json({ error: "Account not found" }); }
    return res.json({ role: "user", account: accountResponse(row) });
  });
  app.get("/api/panel/owner-api", async (req, res) => {
    const session = readSession(req);
    if (!session || session.role !== "admin") return res.status(401).json({ error: "Unauthorized" });
    const apiKey = await getOwnerApiKey();
    if (!apiKey) return res.status(503).json({ error: "Owner API unavailable" });
    return res.json({ apiKey, endpoint: "/api/owner/messages" });
  });
  app.post("/api/panel/logout", async (req, res) => { const session = await getActivePanelSession(req); if (session) await auditPanelAction(session.username, `${session.role}.logout`, session.username); clearSession(res); res.json({ ok: true }); });
  app.get("/api/panel/live-traffic", async (req, res) => {
    const session = await getActivePanelSession(req); if (!session) return res.status(401).json({ error: "Unauthorized" });
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    await db.execute(sql`DELETE FROM panelLiveTraffic WHERE createdAt <= (CURRENT_TIMESTAMP - INTERVAL 5 HOUR)`);
    const result = await db.execute(sql`SELECT id, rangeName, testNumber, appName, message, createdAt FROM panelLiveTraffic WHERE createdAt > (CURRENT_TIMESTAMP - INTERVAL 5 HOUR) ORDER BY createdAt DESC LIMIT 500`) as any;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    res.json({ traffic: rows });
  });
  app.post("/api/panel/live-traffic", async (req, res) => {
    const session = requireAdmin(req, res); if (!session) return;
    const rangeName = String(req.body?.rangeName || "").trim().slice(0, 128);
    const testNumber = String(req.body?.testNumber || "").trim().slice(0, 64);
    const appName = String(req.body?.appName || "").trim().slice(0, 64);
    const message = String(req.body?.message || "").trim().slice(0, 5000);
    if (!rangeName || !testNumber || !appName || !message) return res.status(400).json({ error: "Range, test number, app, and SMS are required" });
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    await db.execute(sql`INSERT INTO panelLiveTraffic (rangeName, testNumber, appName, message, createdBy) VALUES (${rangeName}, ${testNumber}, ${appName}, ${message}, ${session.username})`);
    await auditPanelAction(session.username, "live-traffic.create", rangeName, { testNumber, appName });
    res.json({ ok: true });
  });
  app.get("/api/panel/notifications", async (req, res) => {
    const session = await getActivePanelSession(req);
    if (!session) return res.status(401).json({ error: "Unauthorized" });
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    const result = await db.execute(sql`SELECT n.id, n.title, n.message, n.createdBy, n.createdAt, r.readAt FROM panelNotifications n LEFT JOIN panelNotificationReads r ON r.notificationId = n.id AND r.username = ${session.username} ORDER BY n.createdAt DESC LIMIT 100`) as any;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
    res.json({ notifications: rows });
  });
  app.post("/api/panel/notifications", async (req, res) => {
    const session = requireAdmin(req, res); if (!session) return;
    const title = String(req.body?.title || "").trim().slice(0, 160);
    const message = String(req.body?.message || "").trim().slice(0, 5000);
    if (!title || !message) return res.status(400).json({ error: "Title and message are required" });
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    await db.execute(sql`INSERT INTO panelNotifications (title, message, createdBy) VALUES (${title}, ${message}, ${session.username})`);
    await auditPanelAction(session.username, "notification.broadcast", undefined, { title });
    res.json({ ok: true });
  });
  app.post("/api/panel/notifications/read", async (req, res) => {
    const session = await getActivePanelSession(req); if (!session) return res.status(401).json({ error: "Unauthorized" });
    const notificationId = Number(req.body?.notificationId); if (!Number.isInteger(notificationId) || notificationId < 1) return res.status(400).json({ error: "Valid notificationId is required" });
    const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    await db.execute(sql`INSERT INTO panelNotificationReads (notificationId, username) VALUES (${notificationId}, ${session.username}) ON DUPLICATE KEY UPDATE readAt = CURRENT_TIMESTAMP`);
    res.json({ ok: true });
  });
  app.get("/api/panel/managers", async (req, res) => { if (!requireAdmin(req, res)) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT username, createdAt, status, permissions, mustChangePassword, lastLoginAt FROM panelManagers ORDER BY createdAt DESC`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; res.json({ managers: rows }); });
  app.post("/api/panel/managers", async (req, res) => { if (!requireAdmin(req, res)) return; const username = String(req.body?.username || "").trim(); const password = String(req.body?.password || ""); if (!username || password.length < 8) return res.status(400).json({ error: "Username and password are required; password must be at least 8 characters" }); if (username === ADMIN_USERNAME || username === "Admin12") return res.status(400).json({ error: "Username is reserved" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const existing = await db.execute(sql`SELECT username FROM panelAccounts WHERE username = ${username} UNION SELECT username FROM panelManagers WHERE username = ${username} LIMIT 1`) as any; const existingRows = Array.isArray(existing) && Array.isArray(existing[0]) ? existing[0] : []; if (existingRows.length) return res.status(409).json({ error: "Username already exists" }); const passwordHash = await hashPassword(password); await db.execute(sql`INSERT INTO panelManagers (username, passwordHash, permissions) VALUES (${username}, ${passwordHash}, ${JSON.stringify(DEFAULT_MANAGER_PERMISSIONS)})`); await auditPanelAction(String((await getPanelSession(req))?.username || "admin"), "manager.create", username); res.json({ ok: true, username }); });
  app.post("/api/panel/manager/password", async (req, res) => { const session = await getActivePanelSession(req); if (!session || session.role !== "manager") return res.status(401).json({ error: "Unauthorized" }); const password = String(req.body?.password || ""); if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`UPDATE panelManagers SET passwordHash = ${await hashPassword(password)}, mustChangePassword = FALSE, sessionVersion = sessionVersion + 1 WHERE username = ${session.username}`); await auditPanelAction(session.username, "manager.password.change", session.username); clearSession(res); res.json({ ok: true, signedOut: true }); });
  app.post("/api/panel/manager/password", async (req, res) => { const session = await getActivePanelSession(req); if (!session || session.role !== "manager") return res.status(401).json({ error: "Unauthorized" }); const password = String(req.body?.password || ""); if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`UPDATE panelManagers SET passwordHash = ${await hashPassword(password)}, mustChangePassword = FALSE, sessionVersion = sessionVersion + 1 WHERE username = ${session.username}`); await auditPanelAction(session.username, "manager.password.change", session.username); clearSession(res); res.json({ ok: true, signedOut: true }); });
  app.delete("/api/panel/managers", async (req, res) => { const actor = requireAdmin(req, res); if (!actor) return; const username = String(req.query.username || "").trim(); if (!username) return res.status(400).json({ error: "Valid username is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`DELETE FROM panelManagers WHERE username = ${username}`); await auditPanelAction(actor.username, "manager.delete", username); res.json({ ok: true }); });
  app.patch("/api/panel/managers", async (req, res) => { const actor = requireAdmin(req, res); if (!actor) return; const username = String(req.body?.username || "").trim(); if (!username) return res.status(400).json({ error: "Valid username is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const status = req.body?.status === "suspended" ? "suspended" : "active"; const permissions = Array.isArray(req.body?.permissions) ? Array.from(new Set(req.body.permissions.map(String).filter(Boolean))).slice(0, 20) : DEFAULT_MANAGER_PERMISSIONS; await db.execute(sql`UPDATE panelManagers SET status = ${status}, permissions = ${JSON.stringify(permissions)}, sessionVersion = sessionVersion + 1 WHERE username = ${username}`); await auditPanelAction(actor.username, "manager.update", username, { status, permissions }); res.json({ ok: true, status, permissions }); });
  app.post("/api/panel/managers/password", async (req, res) => { const actor = requireAdmin(req, res); if (!actor) return; const username = String(req.body?.username || "").trim(); const password = String(req.body?.password || ""); if (!username || password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`UPDATE panelManagers SET passwordHash = ${await hashPassword(password)}, mustChangePassword = FALSE, sessionVersion = sessionVersion + 1 WHERE username = ${username}`); await auditPanelAction(actor.username, "manager.password.reset", username); res.json({ ok: true }); });
  app.get("/api/panel/audit", async (req, res) => { const actor = requireAdmin(req, res); if (!actor) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT id, actor, action, target, details, createdAt FROM panelManagerAudit ORDER BY createdAt DESC LIMIT 500`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; res.json({ events: rows }); });
  app.delete("/api/panel/audit", async (req, res) => { const actor = requireAdmin(req, res); if (!actor) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`DELETE FROM panelManagerAudit`); res.json({ ok: true }); });
  app.delete("/api/panel/accounts", async (req, res) => { const session = await requireActiveManager(req, res, "accounts.write"); if (!session) return; const username = String(req.query.username || "").trim(); if (!username || username === ADMIN_USERNAME) return res.status(400).json({ error: "Valid username is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`DELETE FROM panelAccounts WHERE username = ${username}`); await auditPanelAction(session.username, "account.delete", username); res.json({ ok: true }); });
  app.get("/api/panel/accounts", async (req, res) => { const session = await requireActiveManager(req, res, "accounts.read"); if (!session) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT username, apiKey, numbers, createdAt FROM panelAccounts ORDER BY createdAt DESC`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; res.json({ accounts: rows.map(accountResponse) }); });
  app.post("/api/panel/accounts/sync", async (req, res) => { const session = await requireActiveManager(req, res, "accounts.write"); if (!session) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const accounts = Array.isArray(req.body?.accounts) ? req.body.accounts.slice(0, 500) as SyncAccount[] : []; const usernames = new Set<string>(); for (const account of accounts) { const username = String(account.username || "").trim(); const password = String(account.password || ""); if (!username || username === "Admin12") continue; usernames.add(username); const apiKey = String(account.apiKey || randomBytes(34).toString("base64url")).slice(0, 128); const numbers = JSON.stringify(cleanNumbers(account.numbers)); if (password) { const passwordHash = await hashPassword(password); await db.execute(sql`INSERT INTO panelAccounts (username, passwordHash, apiKey, numbers) VALUES (${username}, ${passwordHash}, ${apiKey}, ${numbers}) ON DUPLICATE KEY UPDATE passwordHash = ${passwordHash}, apiKey = ${apiKey}, numbers = ${numbers}`); } else { await db.execute(sql`UPDATE panelAccounts SET apiKey = ${apiKey}, numbers = ${numbers} WHERE username = ${username}`); } } if (req.body?.replace === true && session.role === "admin") { const existing = await db.execute(sql`SELECT username FROM panelAccounts`) as any; const rows = Array.isArray(existing) && Array.isArray(existing[0]) ? existing[0] : []; for (const row of rows) { const name = String(row.username || ""); if (!usernames.has(name)) await db.execute(sql`DELETE FROM panelAccounts WHERE username = ${name}`); } } await auditPanelAction(session.username, "accounts.sync", undefined, { count: accounts.length, replace: Boolean(req.body?.replace && session.role === "admin") }); res.json({ ok: true }); });
  app.get("/api/panel/ranges", async (req, res) => { if (!requireUser(req, res)) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT r.rangeName, (SELECT COUNT(*) FROM panelRangeNumbers n WHERE n.rangeName = r.rangeName) AS numberCount FROM panelRanges r ORDER BY r.rangeName`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; const ranges = rows.map((row: any) => String(row.rangeName)); const counts: Record<string, number> = {}; for (const row of rows) counts[String(row.rangeName)] = Number(row.numberCount || 0); res.json({ ranges, counts }); });
  app.post("/api/panel/ranges/sync", async (req, res) => { if (!requireAdmin(req, res)) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const ranges = Array.isArray(req.body?.ranges) ? Array.from(new Set(req.body.ranges.map(String).map((v: string) => v.trim()).filter(Boolean))).slice(0, 1000) : []; for (const rangeName of ranges) await db.execute(sql`INSERT INTO panelRanges (rangeName) VALUES (${rangeName}) ON DUPLICATE KEY UPDATE rangeName = ${rangeName}`); res.json({ ok: true, ranges }); });
  app.get("/api/panel/ranges/numbers", async (req, res) => { if (!requireAdmin(req, res)) return; const rangeName = String(req.query.rangeName || "").trim(); if (!rangeName) return res.status(400).json({ error: "Range is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT phoneNumber, assignedTo FROM panelRangeNumbers WHERE rangeName = ${rangeName} ORDER BY id`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; res.json({ numbers: rows }); });
  app.post("/api/panel/ranges/numbers", async (req, res) => { if (!requireAdmin(req, res)) return; const rangeName = String(req.body?.rangeName || "").trim(); const numbers = Array.isArray(req.body?.numbers) ? Array.from(new Set(req.body.numbers.map(String).map((v: string) => v.trim()).filter(Boolean))).slice(0, 5000) : []; if (!rangeName || !numbers.length) return res.status(400).json({ error: "Range and numbers are required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); for (const phoneNumber of numbers) await db.execute(sql`INSERT INTO panelRangeNumbers (rangeName, phoneNumber) VALUES (${rangeName}, ${phoneNumber}) ON DUPLICATE KEY UPDATE phoneNumber = ${phoneNumber}`); res.json({ ok: true, added: numbers.length }); });
  app.delete("/api/panel/ranges", async (req, res) => { if (!requireAdmin(req, res)) return; const rangeName = String(req.query.rangeName || "").trim(); if (!rangeName) return res.status(400).json({ error: "Range is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`DELETE FROM panelRangeNumbers WHERE rangeName = ${rangeName}`); await db.execute(sql`DELETE FROM panelRanges WHERE rangeName = ${rangeName}`); res.json({ ok: true }); });
  app.get("/api/panel/range-requests", async (req, res) => { if (!requireAdmin(req, res)) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const result = await db.execute(sql`SELECT id, username, rangeName, count, status, createdAt FROM panelRangeRequests ORDER BY createdAt DESC LIMIT 200`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; res.json({ requests: rows }); });
  app.delete("/api/panel/range-requests", async (req, res) => { if (!requireAdmin(req, res)) return; const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); await db.execute(sql`DELETE FROM panelRangeRequests`); res.json({ ok: true }); });
  app.post("/api/panel/range-requests", async (req, res) => { const session = requireUser(req, res); if (!session) return; const rangeName = String(req.body?.rangeName || "").trim(); if (!rangeName) return res.status(400).json({ error: "Range is required" }); const db = await getDb(); if (!db) return res.status(503).json({ error: "Database unavailable" }); await ensurePanelTable(); const previousRequest = await db.execute(sql`SELECT id FROM panelRangeRequests WHERE username = ${session.username} AND rangeName = ${rangeName} LIMIT 1`) as any; const previousRows = Array.isArray(previousRequest) && Array.isArray(previousRequest[0]) ? previousRequest[0] : []; if (previousRows.length) return res.status(409).json({ error: "لقد طلبت من هذا الرنج مسبقا." }); const result = await db.execute(sql`SELECT phoneNumber FROM panelRangeNumbers WHERE rangeName = ${rangeName} AND assignedTo IS NULL ORDER BY id LIMIT 50`) as any; const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; if (rows.length < 50) return res.status(409).json({ error: `No 50 numbers are available in range ${rangeName}` }); const numbers = rows.map((row: any) => String(row.phoneNumber)); let accountRows = await db.execute(sql`SELECT numbers FROM panelAccounts WHERE username = ${session.username} LIMIT 1`) as any; const accountRow = Array.isArray(accountRows) && Array.isArray(accountRows[0]) ? accountRows[0][0] : null; if (!accountRow) return res.status(404).json({ error: "Account not found" }); let current: string[] = []; try { current = cleanNumbers(JSON.parse(String(accountRow.numbers || "[]"))); } catch {} const merged = Array.from(new Set([...current, ...numbers])).slice(0, MAX_NUMBERS); for (const phoneNumber of numbers) await db.execute(sql`UPDATE panelRangeNumbers SET assignedTo = ${session.username} WHERE rangeName = ${rangeName} AND phoneNumber = ${phoneNumber} AND assignedTo IS NULL`); await db.execute(sql`UPDATE panelAccounts SET numbers = ${JSON.stringify(merged)} WHERE username = ${session.username}`); await db.execute(sql`INSERT INTO panelRangeRequests (username, rangeName, count, status) VALUES (${session.username}, ${rangeName}, 50, 'fulfilled')`); res.json({ ok: true, count: numbers.length, rangeName, numbers }); });
  app.get("/api/panel/backup", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    await ensurePanelTable();
    const read = async (query: any) => { try { const result = await db.execute(query) as any; return Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; } catch { return []; } };
    const accounts = await read(sql`SELECT username, apiKey, numbers, createdAt, updatedAt FROM panelAccounts ORDER BY username`);
    const ranges = await read(sql`SELECT rangeName, createdAt FROM panelRanges ORDER BY rangeName`);
    const rangeNumbers = await read(sql`SELECT rangeName, phoneNumber, assignedTo, createdAt FROM panelRangeNumbers ORDER BY rangeName, id`);
    const requests = await read(sql`SELECT id, username, rangeName, count, status, createdAt FROM panelRangeRequests ORDER BY createdAt`);
    const payments = await read(sql`SELECT id, username, phoneNumber, rangeName, appName, provider, reward, status, createdAt FROM panelPayments ORDER BY createdAt`);
    const rates = await read(sql`SELECT username, phoneNumber, rate, createdAt, updatedAt FROM panelNumberRates ORDER BY username, phoneNumber`);
    res.setHeader("Content-Disposition", `attachment; filename=mcb-sms-backup-${new Date().toISOString().slice(0, 10)}.json`);
    return res.json({ schemaVersion: 1, exportedAt: new Date().toISOString(), warning: "This backup excludes password hashes. Keep the API keys secure.", accounts: accounts.map((item: any) => ({ username: item.username, apiKey: item.apiKey, numbers: (() => { try { return cleanNumbers(JSON.parse(String(item.numbers || "[]"))); } catch { return []; } })(), createdAt: item.createdAt, updatedAt: item.updatedAt })), ranges, rangeNumbers, requests, rates, payments });
  });
}
