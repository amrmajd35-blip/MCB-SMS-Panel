import { useEffect, useState } from "react";
import { ArrowRight, DollarSign, RefreshCw, Search } from "lucide-react";

type PaymentRow = { id: number; username?: string; phoneNumber: string; rangeName: string; appName: string; provider: string; reward: string; status: string; createdAt: string };
type UserSummary = { username: string; numberCount: number; paymentCount: number; total: string };

function formatMoney(value: string | number) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "0";
  return amount.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0";
}

export default function PaymentPanel({ admin = false, owner = false }: { admin?: boolean; owner?: boolean }) {
  const [total, setTotal] = useState("0");
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [summaries, setSummaries] = useState<UserSummary[]>([]);
  const [selectedUser, setSelectedUser] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("");
  const load = async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/panel/payment", { credentials: "include", cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      setTotal(formatMoney(data.total ?? "0"));
      setPayments(Array.isArray(data.payments) ? data.payments : []);
      setSummaries(Array.isArray(data.userSummaries) ? data.userSummaries : []);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);

  const detailRows = admin && selectedUser ? payments.filter(item => item.username === selectedUser) : payments;
  const visibleRows = (admin ? detailRows : payments).filter(item => { const haystack = `${item.phoneNumber} ${item.rangeName} ${item.appName} ${item.username || ""}`.toLowerCase(); const queryMatch = !query.trim() || haystack.includes(query.trim().toLowerCase()); const statusMatch = statusFilter === "all" || item.status === statusFilter; const dateMatch = !dateFilter || String(item.createdAt).slice(0, 10) === dateFilter; return queryMatch && statusMatch && dateMatch; });

  return <div className="payment-panel">
    <div className="payment-total-card"><div className="stat-icon green"><DollarSign size={24} /></div><div><span>{admin ? "Total earned across all users" : "Total earnings"}</span><strong>USD {formatMoney(total)}</strong><small>Rewarded once per number after a valid code</small></div></div>
    {admin && !selectedUser ? <>
      <div className="section-head"><div><span className="eyebrow">PAYMENT ACCOUNTS</span><h3>All payments <span className="count-badge">{summaries.length}</span></h3></div><button className="ghost-button" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh</button></div>
      {summaries.length ? <div className="payment-user-list">{summaries.map(item => <button className="payment-user-card" key={item.username} onClick={() => setSelectedUser(item.username)}><div><b>{item.username}</b><span>{item.numberCount} numbers active · {item.paymentCount} earnings</span></div><strong>USD {formatMoney(item.total)}</strong><ArrowRight size={18} /></button>)}</div> : <div className="empty-state"><DollarSign size={25} /><b>No earnings yet</b><span>Accounts with rewards will appear here.</span></div>}
    </> : <>
      <div className="section-head"><div><span className="eyebrow">PAYMENT LEDGER</span><h3>{admin ? `Payments: ${selectedUser}` : "My payments"} <span className="count-badge">{visibleRows.length}</span></h3></div><div className="payment-detail-actions">{admin && <button className="ghost-button" onClick={() => setSelectedUser(null)}><ArrowRight size={15} /> Back</button>}<button className="ghost-button" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh</button></div></div><div className="payment-filters"><label><Search size={14} /> Search<input value={query} onChange={event => setQuery(event.target.value)} placeholder="Number, app or range" /></label><label>Status<select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}><option value="all">All statuses</option>{Array.from(new Set(detailRows.map(item => item.status))).map(status => <option key={status} value={status}>{status}</option>)}</select></label><label>Date<input type="date" value={dateFilter} onChange={event => setDateFilter(event.target.value)} /></label><button className="ghost-button" onClick={() => { setQuery(""); setStatusFilter("all"); setDateFilter(""); }}>Clear filters</button></div>
      {visibleRows.length ? <div className="payment-table"><div className="payment-head"><span>Number</span>{admin && <span>User</span>}<span>Range</span><span>App</span>{owner && <span>Provider</span>}<span>Reward (USD)</span><span>Status</span></div>{visibleRows.map(item => <div className="payment-row" key={item.id}><code>{item.phoneNumber}</code>{admin && <span>{item.username}</span>}<span>{item.rangeName}</span><span>{item.appName}</span>{owner && <span>{item.provider}</span>}<b>USD {formatMoney(item.reward)}</b><span className="live-tag">{item.status}</span></div>)}</div> : <div className="empty-state"><DollarSign size={25} /><b>No earnings yet</b><span>A reward is recorded after a valid SMS code arrives.</span></div>}
    </>}
  </div>;
}
