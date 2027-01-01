/** 账户：资金 / 负债 / 资产 + 余额快照
 *  记账时用 --account <code> 指向某个账户，账户本身只存元数据，余额靠快照追。
 *  资产账户支持原生币种：快照存 qty + rate，balance 永远是折算后的人民币。
 */
import type { Database } from "bun:sqlite";
import { die, money, num, str, today, nowHm, qty } from "./util.ts";

export const ACCOUNT_KINDS = ["资金", "负债", "资产"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** 账户树最大层级：根账户 = 第 1 层 */
export const MAX_ACCOUNT_DEPTH = 5;

export const DEFAULT_CURRENCY = "CNY";

export interface AccountRow {
  code: string;
  name: string;
  kind: string;
  org: string | null;
  last4: string | null;
  note: string | null;
  active: number;
  opening_balance: number | null;
  opening_date: string | null;
  currency: string | null;
  created_at: string | null;
  parent: string | null;
}

export interface BalanceInfo {
  balance: number;
  date: string;
  live: boolean;
  qty: number | null;
  rate: number | null;
  currency: string;
}

/** 建表（幂等）——老库升级时也会跑一遍 */
export function ensureAccountSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_info (
      code       TEXT PRIMARY KEY,          -- 短码：CARD-1234 / WALLET-A / COIN-USDT
      name       TEXT NOT NULL,             -- 全名：示例信用卡
      kind       TEXT NOT NULL,             -- 资金 | 负债 | 资产
      org        TEXT,                      -- 机构：示例银行 / 示例支付 / 示例商城
      last4      TEXT,                      -- 卡号后四位
      note       TEXT,
      active     INTEGER DEFAULT 1,
      currency   TEXT DEFAULT 'CNY',        -- 原生币种：CNY / USD / USDT / HKD
      parent     TEXT,                      -- 上级账户 code（NULL=顶层）；树最多 5 层
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS balance_snapshot (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      date       TEXT NOT NULL,
      time       TEXT,
      account    TEXT NOT NULL,
      balance    REAL NOT NULL,             -- 折算成人民币的市值；负债记正数（欠多少），统计时取负
      qty        REAL,                      -- 原生数量（如 5.995218 USDT）
      rate       REAL,                      -- 折算汇率（如 6.6782）
      note       TEXT,
      created_at TEXT,
      UNIQUE(date, account)
    );
    CREATE INDEX IF NOT EXISTS idx_snap_acc ON balance_snapshot(account, date);
  `);
  // 老库补列：txn.account / txn.to_account
  const cols = (db.query("PRAGMA table_info(txn)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("account")) db.exec("ALTER TABLE txn ADD COLUMN account TEXT");
  if (!cols.includes("to_account")) db.exec("ALTER TABLE txn ADD COLUMN to_account TEXT");

  // 资金/负债账户是「实时余额」：期初余额 + 流水滚动，不用快照
  const acols = (db.query("PRAGMA table_info(account_info)").all() as { name: string }[]).map((c) => c.name);
  if (!acols.includes("opening_balance")) db.exec("ALTER TABLE account_info ADD COLUMN opening_balance REAL DEFAULT 0");
  if (!acols.includes("opening_date")) db.exec("ALTER TABLE account_info ADD COLUMN opening_date TEXT");
  if (!acols.includes("currency")) db.exec("ALTER TABLE account_info ADD COLUMN currency TEXT DEFAULT 'CNY'");
  if (!acols.includes("parent")) db.exec("ALTER TABLE account_info ADD COLUMN parent TEXT");

  const scols = (db.query("PRAGMA table_info(balance_snapshot)").all() as { name: string }[]).map((c) => c.name);
  if (!scols.includes("qty")) db.exec("ALTER TABLE balance_snapshot ADD COLUMN qty REAL");
  if (!scols.includes("rate")) db.exec("ALTER TABLE balance_snapshot ADD COLUMN rate REAL");
}

export function findAccount(db: Database, code: string): AccountRow | null {
  return (db.query("SELECT * FROM account_info WHERE code = ?").get(code) as AccountRow | null) ?? null;
}

/** 允许写得松：大小写/空格都行，落库统一大写 */
export function normCode(v: string): string {
  return v.trim().toUpperCase();
}

/** 直接上级（无则 null） */
function parentOf(db: Database, code: string): string | null {
  const r = db.query("SELECT parent FROM account_info WHERE code = ?").get(code) as { parent: string | null } | null;
  return r?.parent ?? null;
}

/** 该账户是否是「容器」（有启用的子账户）：容器只做分组，不计入净资产 */
export function hasChildren(db: Database, code: string): boolean {
  const r = db.query("SELECT 1 AS x FROM account_info WHERE parent = ? AND active = 1 LIMIT 1").get(code);
  return !!r;
}

/** 层级：根账户 = 第 1 层 */
export function accountDepth(db: Database, code: string): number {
  let depth = 1;
  let cur = code;
  const seen = new Set<string>();
  while (true) {
    const p = parentOf(db, cur);
    if (!p || seen.has(p)) break;
    seen.add(p);
    depth += 1;
    cur = p;
  }
  return depth;
}

/** 校验 --parent：存在、不是自己、不成环、层数 ≤ MAX_ACCOUNT_DEPTH */
function validateParent(db: Database, code: string, raw: string | undefined): string | null {
  if (!raw) return null;
  const parent = normCode(raw);
  if (parent === code) die(`父账户不能是自己：${code}`);
  if (!findAccount(db, parent)) die(`父账户 ${parent} 不存在，先 account add 建它`);
  let cur: string | null = parent;
  const seen = new Set<string>();
  while (cur) {
    if (cur === code) die(`会形成环：${code} 不能挂在 ${parent} 下面`);
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = parentOf(db, cur);
  }
  const depth = accountDepth(db, parent) + 1;
  if (depth > MAX_ACCOUNT_DEPTH) die(`层级超限：${code} 会成为第 ${depth} 层（最多 ${MAX_ACCOUNT_DEPTH} 层）`);
  return parent;
}

export function cmdAccountAdd(db: Database, opts: Record<string, string | boolean>): void {
  const codeRaw = str(opts.code);
  const name = str(opts.name);
  if (!codeRaw) die("--code 必填（短码，如 CARD-1234 / WALLET-A）");
  if (!name) die("--name 必填（账户全名）");
  const code = normCode(codeRaw);
  const kind = str(opts.kind) ?? "资金";
  if (!(ACCOUNT_KINDS as readonly string[]).includes(kind)) {
    die(`--kind 必须是：${ACCOUNT_KINDS.join(" / ")}`);
  }
  const currency = (str(opts.currency) ?? DEFAULT_CURRENCY).trim().toUpperCase();
  const existing = findAccount(db, code);
  const parent =
    opts.parent !== undefined
      ? validateParent(db, code, str(opts.parent) ?? "")
      : (existing?.parent ?? null);
  db.query(
    `INSERT INTO account_info (code, name, kind, org, last4, note, active, opening_balance, opening_date, currency, parent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET name=excluded.name, kind=excluded.kind,
       org=excluded.org, last4=excluded.last4, note=excluded.note, active=1,
       currency=excluded.currency, parent=excluded.parent`
  ).run(
    code,
    name,
    kind,
    str(opts.org) ?? null,
    str(opts.last4) ?? null,
    str(opts.note) ?? null,
    num(opts.opening) ?? 0,
    today(),
    currency,
    parent,
    new Date().toISOString()
  );
  const cur = currency !== DEFAULT_CURRENCY ? `（币种 ${currency}）` : "";
  const pTxt = parent ? `（上级 ${parent}）` : "";
  process.stdout.write(`账户已存：[${kind}] ${code} ${name}${cur}${pTxt}\n`);
}

/** 原生币种展示：5.995218 USDT @6.6782 */
function nativeText(b: BalanceInfo): string {
  if (b.qty === null || b.rate === null || b.currency === DEFAULT_CURRENCY) return "";
  return ` ${qty(b.qty)} ${b.currency} @${b.rate}`;
}

export function cmdAccountList(db: Database): void {
  const rows = db
    .query("SELECT * FROM account_info WHERE active = 1 ORDER BY kind, code")
    .all() as AccountRow[];
  if (!rows.length) {
    process.stdout.write("（还没有账户，用 account add 建）\n");
    return;
  }
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const kids = new Map<string, AccountRow[]>();
  for (const r of rows) {
    const p = r.parent && byCode.has(r.parent) ? r.parent : null;
    if (!p) continue;
    const list = kids.get(p) ?? [];
    list.push(r);
    kids.set(p, list);
  }
  const roots = rows.filter((r) => !(r.parent && byCode.has(r.parent)));
  const line = (r: AccountRow, depth: number) => {
    const indent = depth > 1 ? "  ".repeat(depth - 1) + "└ " : "";
    const b = accountBalance(db, r);
    const tag = b.live ? "实时" : "市值";
    const debtMark = r.kind === "负债" ? "（欠）" : "";
    const children = kids.get(r.code) ?? [];
    if (children.length) {
      // 容器（有子账户）：余额来自子账户汇总，自己不计
      const sum = children.reduce((a, c) => a + accountBalance(db, c).balance, 0);
      process.stdout.write(
        `${indent}${r.kind.padEnd(2, "　")}  ${r.code.padEnd(14)} ${r.name.padEnd(16, "　")}  （容器 · ${children.length} 个子账户，合计 ¥${money(sum)}）\n`
      );
      return;
    }
    process.stdout.write(
      `${indent}${r.kind.padEnd(2, "　")}  ${r.code.padEnd(14)} ${r.name.padEnd(16, "　")}  ${tag}${nativeText(b)}  ¥${money(b.balance)}${debtMark}\n`
    );
  };
  const walk = (r: AccountRow, depth: number) => {
    line(r, depth);
    for (const c of kids.get(r.code) ?? []) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 1);
}

/** 流水净额：out 记负、in 记正、transfer 从本账户流出记负
 *  负债账户整体取反：它的「余额」是欠款，刷卡消费(out)要加欠款，还款(transfer 入账)要减欠款 */
export function ledgerNet(db: Database, code: string): number {
  const r = db
    .query(
      `SELECT COALESCE(SUM(CASE
          WHEN direction = 'in' THEN amount
          WHEN direction IN ('out','transfer') THEN -amount
          ELSE 0 END), 0) AS net
         FROM txn WHERE account = ?`
    )
    .get(code) as { net: number };
  const inflow = db
    .query("SELECT COALESCE(SUM(amount), 0) AS s FROM txn WHERE to_account = ? AND direction = 'transfer'")
    .get(code) as { s: number };
  const flip = findAccount(db, code)?.kind === "负债" ? -1 : 1;
  return (r.net + inflow.s) * flip;
}

/** 账户当前余额
 *  - 资金 / 负债：实时 = 期初 + 流水净额
 *  - 资产（理财/币）：市值快照（净值天天变，不滚动）
 */
export function accountBalance(db: Database, row: AccountRow): BalanceInfo {
  const currency = row.currency ?? DEFAULT_CURRENCY;
  if (row.kind === "资产") {
    const s = latestSnapshot(db, row.code);
    return {
      balance: s?.balance ?? row.opening_balance ?? 0,
      date: s?.date ?? "-",
      live: false,
      qty: s?.qty ?? null,
      rate: s?.rate ?? null,
      currency,
    };
  }
  const base = row.opening_balance ?? 0;
  return { balance: base + ledgerNet(db, row.code), date: row.opening_date ?? "-", live: true, qty: null, rate: null, currency };
}

export function cmdAccountSnap(db: Database, opts: Record<string, string | boolean>): void {
  const codeRaw = str(opts.code);
  if (!codeRaw) die("--code 必填");
  const code = normCode(codeRaw);
  const row = findAccount(db, code);
  if (!row) die(`账户 ${code} 不存在，先 account add`);

  const nativeQty = num(opts.qty);
  const rate = num(opts.rate);
  let bal = num(opts.balance);

  // 资产支持 --qty + --rate：自动折算成人民币市值
  if (row.kind === "资产" && (nativeQty !== null || rate !== null)) {
    if (nativeQty === null || rate === null) die("--qty 和 --rate 要一起给（数量 + 汇率）");
    bal = Math.round(nativeQty * rate * 100) / 100;
  }
  if (bal === null) die("--balance 必填（或用 --qty 5.99 --rate 6.68）");

  const date = str(opts.date) ?? today();
  const time = str(opts.time) ?? nowHm();

  // 资金/负债：对账——把期初余额回调到「让实时余额等于你报的数」，并报出差额
  if (row.kind !== "资产") {
    const net = ledgerNet(db, code);
    const old = row.opening_balance ?? 0;
    const next = bal - net;
    db.query("UPDATE account_info SET opening_balance = ?, opening_date = ? WHERE code = ?").run(next, date, code);
    const delta = next - old;
    const sign = delta >= 0 ? "+" : "";
    process.stdout.write(
      `对账完成 ${code}：实时余额 ¥${money(bal)}（期初 ¥${money(old)} → ¥${money(next)}，差额 ${sign}¥${money(delta)}）\n`
    );
    return;
  }

  db.query(
    `INSERT INTO balance_snapshot (date, time, account, balance, qty, rate, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(date, account) DO UPDATE SET balance=excluded.balance,
       time=excluded.time, qty=excluded.qty, rate=excluded.rate, note=excluded.note`
  ).run(date, time, code, bal, nativeQty, rate, str(opts.note) ?? null, new Date().toISOString());

  const cur = row.currency ?? DEFAULT_CURRENCY;
  const detail =
    nativeQty !== null && rate !== null ? ` ${qty(nativeQty)} ${cur} @${rate} = ¥${money(bal)}` : ` ¥${money(bal)}`;
  process.stdout.write(`市值快照已记 ${date} ${code}${detail}\n`);
}

export function latestSnapshot(db: Database, code: string) {
  return db
    .query("SELECT * FROM balance_snapshot WHERE account = ? ORDER BY date DESC, id DESC LIMIT 1")
    .get(code) as { date: string; balance: number; qty: number | null; rate: number | null; note: string | null } | null;
}

/** 净资产 = 资金（实时）+ 资产（市值快照）− 负债（实时） */
export function netWorth(db: Database): {
  items: {
    code: string;
    name: string;
    kind: string;
    balance: number;
    date: string;
    live: boolean;
    qty: number | null;
    rate: number | null;
    currency: string;
  }[];
  total: number;
  cash: number;
  asset: number;
  debt: number;
} {
  const all = db.query("SELECT * FROM account_info WHERE active = 1").all() as AccountRow[];
  // 容器（有子账户）不参与求和，否则父子重复计
  const parents = new Set(all.map((r) => r.parent).filter((p): p is string => !!p));
  const rows = all.filter((r) => !parents.has(r.code));
  const items = rows.map((r) => {
    const b = accountBalance(db, r);
    return {
      code: r.code,
      name: r.name,
      kind: r.kind,
      balance: b.balance,
      date: b.date,
      live: b.live,
      qty: b.qty,
      rate: b.rate,
      currency: b.currency,
    };
  });
  const sum = (k: string) => items.filter((i) => i.kind === k).reduce((a, b) => a + b.balance, 0);
  const cash = sum("资金");
  const asset = sum("资产");
  const debt = sum("负债");
  return { items, total: cash + asset - debt, cash, asset, debt };
}