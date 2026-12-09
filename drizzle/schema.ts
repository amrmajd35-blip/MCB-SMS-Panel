import { int, mysqlEnum, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";

export const users = mysqlTable("users", {
  id: int("id").autoincrement().primaryKey(),
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
});

export const smsMessages = mysqlTable("smsMessages", {
  id: int("id").autoincrement().primaryKey(),
  providerMessageId: varchar("providerMessageId", { length: 255 }).notNull().unique(),
  provider: mysqlEnum("provider", ["shark", "prime", "pscall", "telcorix"]).notNull(),
  number: varchar("number", { length: 64 }).notNull(),
  sender: varchar("sender", { length: 255 }).notNull(),
  message: text("message").notNull(),
  receivedAt: varchar("receivedAt", { length: 64 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;
export type SmsMessage = typeof smsMessages.$inferSelect;
export type InsertSmsMessage = typeof smsMessages.$inferInsert;
