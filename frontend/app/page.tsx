"use client";

import { useState, useEffect, useRef } from "react";
import { useUser, UserButton, RedirectToSignIn } from "@clerk/nextjs"; 

export default function Home() {
  const { isLoaded, isSignedIn, user } = useUser(); 
  
  // THE FIX: Dynamic floating URL that checks Vercel first, then falls back to localhost
  const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

  const CACHE_KEY = "ff-cache-v1";
  const loadCache = (ledgerId?: string | null) => {
    try {
      const raw = localStorage.getItem(ledgerId ? `${CACHE_KEY}-${ledgerId}` : CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  };
  const saveCache = (data: any, ledgerId?: string | null) => {
    try { localStorage.setItem(ledgerId ? `${CACHE_KEY}-${ledgerId}` : CACHE_KEY, JSON.stringify({ ...data, savedAt: Date.now() })); } catch {}
  };
  const [transactions, setTransactions] = useState<any[]>(() => loadCache()?.transactions || []);
  const [isOffline, setIsOffline] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => loadCache()?.savedAt || null);
  const [saveError, setSaveError] = useState("");
  const retryTimer = useRef<number | null>(null);
  const [inputText, setInputText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPeriod, setSelectedPeriod] = useState<string>("All Time");
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [budgetCaps, setBudgetCaps] = useState<{ total_limit: number; food_limit: number; fuel_limit: number; maint_limit: number; default_currency: string; manual_fx_rate: number | null }>(() => loadCache()?.budgetCaps || { total_limit: 2500000, food_limit: 1920000, fuel_limit: 168000, maint_limit: 412000, default_currency: "IDR", manual_fx_rate: null });
  const [categories, setCategories] = useState<any[]>(() => loadCache()?.categories || []);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [tempCaps, setTempCaps] = useState(budgetCaps);
  const [tempCategories, setTempCategories] = useState<any[]>([]);
  const [categoriesToDelete, setCategoriesToDelete] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<any | null>(null);
  const [activeTab, setActiveTab] = useState<string>("All");
  const [fxRate, setFxRate] = useState<{ rates: { IDR: number }; date: string; source: string } | null>(() => loadCache()?.fxRate || null);
  const [tempManualRate, setTempManualRate] = useState("");
  const [ledgers, setLedgers] = useState<any[]>([]);
  const [activeLedgerId, setActiveLedgerId] = useState<string | null>(null);
  const [balances, setBalances] = useState<any | null>(null);
  const [newLedgerName, setNewLedgerName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [ledgerError, setLedgerError] = useState("");
  const [copiedLedgerId, setCopiedLedgerId] = useState<string | null>(null);
  const joinHandledRef = useRef<string | null>(null);

  const secureHeaders = {
    "Content-Type": "application/json",
    "x-user-id": user?.id || "",
  };

  const displayName = user?.firstName || user?.fullName || user?.id || "";

  const fetchData = async (ledgerId?: string | null) => {
    if (!user) return;
    const lid = ledgerId === undefined ? activeLedgerId : ledgerId;
    try {
      const [txRes, setRes, catRes, fxRes, ledRes, balRes] = await Promise.all([
        fetch(`${API_URL}/api/transactions${lid ? `?ledger_id=${lid}` : ""}`, { headers: secureHeaders }),
        fetch(`${API_URL}/api/settings`, { headers: secureHeaders }),
        fetch(`${API_URL}/api/categories`, { headers: secureHeaders }),
        fetch(`${API_URL}/api/fx-rates`, { headers: secureHeaders }),
        fetch(`${API_URL}/api/ledgers`, { headers: secureHeaders }),
        lid ? fetch(`${API_URL}/api/ledgers/${lid}/balances`, { headers: secureHeaders }) : Promise.resolve(null)
      ]);
      const prev = loadCache(lid) || {};
      const next: any = { ...prev };
      if (txRes.ok) { const tx = await txRes.json(); setTransactions(tx); next.transactions = tx; }
      if (setRes.ok) { const settings = await setRes.json(); setBudgetCaps(settings); setTempCaps(settings); next.budgetCaps = settings; }
      if (catRes.ok) { const cats = await catRes.json(); setCategories(cats); setTempCategories(cats); next.categories = cats; }
      if (fxRes.ok) { const fx = await fxRes.json(); setFxRate(fx); next.fxRate = fx; }
      if (ledRes.ok) { const l = await ledRes.json(); setLedgers(l); }
      if (lid) { if (balRes && balRes.ok) setBalances(await balRes.json()); else setBalances(null); }
      else setBalances(null);
      if (txRes.ok) {
        saveCache(next, lid);
        setLastSyncedAt(Date.now());
        setIsOffline(false);
        setSaveError("");
        if (retryTimer.current) { window.clearTimeout(retryTimer.current); retryTimer.current = null; }
      } else {
        throw new Error("Transactions request failed: " + txRes.status);
      }
    } catch (error: any) {
      console.error("Network Failed: " + error.message);
      setIsOffline(true);
      if (!retryTimer.current) {
        retryTimer.current = window.setTimeout(() => { retryTimer.current = null; fetchData(); }, 30000);
      }
    }
  };

  useEffect(() => { if (user) fetchData(); }, [user]);

  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("join");
    if (code && joinHandledRef.current !== code) {
      joinHandledRef.current = code;
      joinLedger(code, true);
    }
  }, [user]);

  useEffect(() => () => { if (retryTimer.current) window.clearTimeout(retryTimer.current); }, []);

  const handleSaveSettings = async () => {
    try {
      await fetch(`${API_URL}/api/settings`, {
        method: "PUT", headers: secureHeaders,
        body: JSON.stringify({ total_limit: tempCaps.total_limit, default_currency: tempCaps.default_currency || "IDR", manual_fx_rate: tempManualRate.trim() === "" ? null : Number(tempManualRate) }),
      });
      for (const id of categoriesToDelete) {
        await fetch(`${API_URL}/api/categories/${id}`, { method: "DELETE", headers: secureHeaders });
      }
      for (const cat of tempCategories) {
        if (!cat.name.trim()) continue;
        const body = { name: cat.name.trim(), icon: cat.icon || "", keywords: cat.keywords || "", budget_limit: Number(cat.budget_limit) || 0 };
        if (String(cat.id).startsWith("new-")) {
          await fetch(`${API_URL}/api/categories`, { method: "POST", headers: secureHeaders, body: JSON.stringify(body) });
        } else {
          await fetch(`${API_URL}/api/categories/${cat.id}`, { method: "PUT", headers: secureHeaders, body: JSON.stringify(body) });
        }
      }
      setCategoriesToDelete([]);
      setPendingDelete(null);
      setBudgetCaps({ ...tempCaps, manual_fx_rate: tempManualRate.trim() === "" ? null : Number(tempManualRate) });
      setIsSettingsOpen(false);
      fetchData();
    } catch (e: any) { console.error("Settings Save Failed: " + e.message); setSaveError("Couldn't save settings — check your connection and try again."); }
  };

  const handleAddCategory = () => {
    setTempCategories([...tempCategories, { id: `new-${Date.now()}`, name: "", icon: "🏷️", keywords: "", budget_limit: 0, is_default: false, label: "" }]);
  };

  const countTransactionsInCategory = (label: string) => transactions.filter((t) => t.category === label).length;

  const handleAdd = async () => {
    if (!inputText.trim()) return;
    try {
      if (editingId) {
        await fetch(`${API_URL}/api/transactions/${editingId}`, {
          method: "PUT", headers: secureHeaders,
          body: JSON.stringify({ text: inputText, ...(activeLedgerId ? { ledger_id: activeLedgerId } : {}) }),
        });
        setEditingId(null);
      } else {
        await fetch(`${API_URL}/api/add`, {
          method: "POST", headers: secureHeaders,
          body: JSON.stringify({ text: inputText, ...(activeLedgerId ? { ledger_id: activeLedgerId } : {}) }),
        });
      }
      setInputText("");
      setSaveError("");
      if (window.matchMedia("(pointer: fine)").matches) inputRef.current?.focus();
      fetchData();
    } catch (e: any) { console.error("Save Failed: " + e.message); setSaveError("Couldn't save — check your connection and try again."); }
  };

  const handleDelete = async (id: string) => {
    try {
      await fetch(`${API_URL}/api/transactions/${id}`, { 
        method: "DELETE", headers: secureHeaders 
      });
      fetchData();
    } catch (e: any) { console.error("Delete Failed: " + e.message); setSaveError("Couldn't delete — check your connection and try again."); }
  };

  const handleSettle = async (id: string) => {
    try {
      await fetch(`${API_URL}/api/transactions/${id}/settle`, { 
        method: "PUT", headers: secureHeaders 
      });
      fetchData();
    } catch (e: any) { console.error("Settle Failed: " + e.message); setSaveError("Couldn't update — check your connection and try again."); }
  };

  const handleEditClick = (t: any) => {
    const parts = [];
    if (t.is_split && t.split_amount < 0) parts.push("owe");
    const displayAmt = (t.amount >= 1000 && t.amount % 1000 === 0) ? `${t.amount / 1000}k` : t.amount.toString();
    parts.push(displayAmt);
    const entryCurrency = t.currency || "IDR";
    const defaultCurrency = budgetCaps.default_currency || "IDR";
    if (entryCurrency !== defaultCurrency) parts.push(entryCurrency === "CNY" ? "cny" : "idr");
    parts.push(t.description);
    const cat = categories.find((c) => c.label === t.category);
    const catTag = (cat ? cat.name : (t.category || "").split(" ")[0]).toLowerCase();
    if (catTag) parts.push(`#${catTag}`);
    if (t.is_split && t.owed_by) {
      if (t.split_amount < 0) parts.push(`@${t.owed_by}`);
      else {
        const displaySplit = (t.split_amount >= 1000 && t.split_amount % 1000 === 0) ? `${t.split_amount / 1000}k` : t.split_amount.toString();
        parts.push(`@${t.owed_by} ${displaySplit}`);
      }
    }
    setInputText(parts.join(" "));
    setEditingId(t.id);
  };

  const switchLedger = (id: string | null) => {
    setActiveLedgerId(id);
    setActiveTab("All");
    setSelectedPeriod("All Time");
    setEditingId(null);
    setInputText("");
    fetchData(id);
  };

  const joinLedger = async (code: string, fromLink = false) => {
    const clean = code.trim();
    if (!clean) return;
    try {
      const res = await fetch(`${API_URL}/api/ledgers/join`, {
        method: "POST", headers: secureHeaders,
        body: JSON.stringify({ code: clean, display_name: displayName }),
      });
      if (!res.ok) throw new Error("Join failed: " + res.status);
      const ledger = await res.json();
      setLedgers((prev) => [...prev.filter((l: any) => l.id !== ledger.id), ledger]);
      setLedgerError("");
      setJoinCode("");
      setActiveLedgerId(ledger.id);
      if (fromLink) window.history.replaceState({}, "", window.location.pathname);
      fetchData(ledger.id);
    } catch (e: any) { console.error("Join Failed: " + e.message); setLedgerError("Couldn't join that ledger — check the code and try again."); }
  };

  const createLedger = async () => {
    const name = newLedgerName.trim();
    if (!name) return;
    try {
      const res = await fetch(`${API_URL}/api/ledgers`, {
        method: "POST", headers: secureHeaders,
        body: JSON.stringify({ name, display_name: displayName }),
      });
      if (!res.ok) throw new Error("Create failed: " + res.status);
      const ledger = await res.json();
      setLedgers((prev) => [...prev.filter((l: any) => l.id !== ledger.id), ledger]);
      setLedgerError("");
      setNewLedgerName("");
      setActiveLedgerId(ledger.id);
      fetchData(ledger.id);
    } catch (e: any) { console.error("Create Ledger Failed: " + e.message); setLedgerError("Couldn't create that ledger — check your connection and try again."); }
  };

  const leaveLedger = async (id: string) => {
    try {
      const res = await fetch(`${API_URL}/api/ledgers/${id}/leave`, { method: "DELETE", headers: secureHeaders });
      if (!res.ok) throw new Error("Leave failed: " + res.status);
      setLedgers((prev) => prev.filter((l: any) => l.id !== id));
      if (activeLedgerId === id) { setActiveLedgerId(null); fetchData(null); }
      else fetchData();
    } catch (e: any) { console.error("Leave Failed: " + e.message); setLedgerError("Couldn't leave that ledger — check your connection and try again."); }
  };

  const copyInvite = (l: any) => {
    const link = l.invite_link || `${window.location.origin}/?join=${l.invite_code}`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(link).then(() => {
        setCopiedLedgerId(l.id);
        window.setTimeout(() => setCopiedLedgerId((cur) => (cur === l.id ? null : cur)), 2000);
      }).catch(() => {});
    }
  };

  const handleSettleUp = async () => {
    if (!activeLedgerId) return;
    try {
      const res = await fetch(`${API_URL}/api/ledgers/${activeLedgerId}/settle`, { method: "POST", headers: secureHeaders, body: JSON.stringify({}) });
      if (!res.ok) throw new Error("Settle failed: " + res.status);
      fetchData(activeLedgerId);
    } catch (e: any) { console.error("Settle Up Failed: " + e.message); setSaveError("Couldn't settle up — check your connection and try again."); }
  };

  const handleMenuAction = (action: () => void) => {
    action();
    if (window.innerWidth < 768) setIsSidebarOpen(false);
  };

  // 1. If Clerk is still booting up, show the loading screen
  if (!isLoaded) return <div className="h-screen bg-[#0a0a0a] flex items-center justify-center text-white font-bold tracking-widest text-sm">LOADING SECURE VAULT...</div>;
  
  // 2. If Clerk is ready but you aren't logged in, instantly teleport you to the Clerk Login page
  if (!isSignedIn) return <RedirectToSignIn />;

  const archive = transactions.reduce((acc, t) => {
    const d = new Date(t.created_at);
    const year = d.getFullYear().toString();
    const monthName = d.toLocaleString('en-US', { month: 'long' });
    const day = d.getDate().toString();
    const monthKey = `${monthName} ${year}`;
    const dayKey = `${monthName} ${day}, ${year}`;
    if (!acc[year]) acc[year] = {};
    if (!acc[year][monthKey]) acc[year][monthKey] = { name: monthName, count: 0, days: {} };
    acc[year][monthKey].count++;
    if (!acc[year][monthKey].days[dayKey]) acc[year][monthKey].days[dayKey] = { dayNumber: day, count: 0 };
    acc[year][monthKey].days[dayKey].count++;
    return acc;
  }, {} as Record<string, Record<string, { name: string, count: number, days: Record<string, { dayNumber: string, count: number }> }>>);

  const sortedYears = Object.keys(archive).sort((a, b) => Number(b) - Number(a));
  const toggleMonth = (monthKey: string) => setExpandedMonths(prev => ({ ...prev, [monthKey]: !prev[monthKey] }));

  const timeFilteredTransactions = transactions.filter(t => {
    if (selectedPeriod === "All Time") return true;
    const d = new Date(t.created_at);
    return `${d.toLocaleString('en-US', { month: 'long' })} ${d.getFullYear()}` === selectedPeriod || 
           `${d.toLocaleString('en-US', { month: 'long' })} ${d.getDate()}, ${d.getFullYear()}` === selectedPeriod;
  });

  const activeLedger = ledgers.find((l: any) => l.id === activeLedgerId) || null;
  const memberName = (userId: string) => {
    if (userId === user?.id) return "you";
    const m = activeLedger?.members?.find((mm: any) => mm.user_id === userId);
    return m ? m.display_name : "someone";
  };

  const availableCurrencies = Array.from(new Set(transactions.map((t) => t.currency || "IDR")));
  const displayCurrency = activeTab === "All" ? (budgetCaps.default_currency || "IDR") : activeTab;
  const toDisplay = (amount: number, currency?: string) => {
    const cur = currency || "IDR";
    if (cur === displayCurrency) return amount;
    if (!fxRate) return amount;
    const rate = fxRate.rates?.IDR;
    if (!rate) return amount;
    if (cur === "CNY" && displayCurrency === "IDR") return Math.round(amount * rate);
    if (cur === "IDR" && displayCurrency === "CNY") return Math.round(amount / rate);
    return amount;
  };
  const formatIn = (num: number, currency: string) => currency === "CNY" ? `¥${num.toLocaleString("en-US")}` : `Rp ${num.toLocaleString("id-ID")}`;
  const formatMoney = (num: number) => formatIn(num, displayCurrency);
  const tabFilteredTransactions = timeFilteredTransactions.filter(t => activeTab === "All" ? true : (t.currency || "IDR") === activeTab);

  const finalTransactions = tabFilteredTransactions.filter(t => 
    t.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
    t.category.toLowerCase().includes(searchQuery.toLowerCase()) ||
    (t.owed_by && t.owed_by.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  let actualTotal = 0; let nominalTotal = 0;
  const spentByCategory: Record<string, number> = {};

  // In a shared ledger, who someone is by display name / user id. Personal ledger: no members.
  const ledgerMembers: any[] = activeLedger?.members || [];
  const memberByName = (name: string) => ledgerMembers.find((m: any) => (m.display_name || "").toLowerCase() === (name || "").toLowerCase());
  const memberName = (userId: string) => ledgerMembers.find((m: any) => m.user_id === userId)?.display_name;

  tabFilteredTransactions.forEach(t => {
    if ((t.category || "").startsWith("Settle up")) return;
    const dispAmount = toDisplay(t.amount, t.currency);
    const dispSplit = toDisplay(t.split_amount, t.currency);
    // Whose spending is this, from the viewer's side? In the personal
    // ledger the viewer is always the payer; in a shared ledger the
    // payer is t.user_id and the other party is t.owed_by.
    const me = user?.id;
    const iAmPayer = !t.user_id || t.user_id === me;
    const owedMember = t.owed_by ? memberByName(t.owed_by) : undefined;
    const iAmOwed = !!owedMember && owedMember.user_id === me;
    let actualCost = dispAmount; let nominalCost = dispAmount;
    if (t.is_split) {
      if (t.split_amount > 0) {
        // The owed person owes the payer dispSplit.
        actualCost = iAmPayer ? (dispAmount - dispSplit) : (iAmOwed ? dispSplit : 0);
        nominalCost = iAmPayer ? (t.is_settled ? (dispAmount - dispSplit) : dispAmount) : 0;
      } else if (t.split_amount < 0) {
        // The payer owes the owed person |dispSplit|.
        actualCost = iAmPayer ? Math.abs(dispSplit) : 0;
        nominalCost = iAmPayer ? (t.is_settled ? Math.abs(dispSplit) : 0) : 0;
      }
    } else if (!iAmPayer) {
      actualCost = 0; nominalCost = 0;
    }
    actualTotal += actualCost; nominalTotal += nominalCost;
    spentByCategory[t.category] = (spentByCategory[t.category] || 0) + actualCost;
  });

  const owedToMeDict: { [key: string]: number } = {};
  const iOweDict: { [key: string]: number } = {};

  tabFilteredTransactions.forEach(t => {
    if (!t.is_split || !t.owed_by || t.is_settled) return;
    if ((t.category || "").startsWith("Settle up")) return; // settlements live in the balance card, not here
    const amt = Math.abs(toDisplay(t.split_amount, t.currency));
    const payerId = t.user_id;
    const owedMember = memberByName(t.owed_by);
    const owedId = owedMember?.user_id;
    const me = user?.id;
    // split > 0: the owed person owes the payer. split < 0 ("owe ..."): the payer owes the owed person.
    const debtorId = t.split_amount > 0 ? owedId : payerId;
    const creditorId = t.split_amount > 0 ? payerId : owedId;
    if (!debtorId || !creditorId) {
      // Direction unclear (personal ledger, or a name that matches no
      // member): fall back to the old rule, which assumes the viewer paid.
      if (!payerId || payerId === me) {
        if (t.split_amount > 0) owedToMeDict[t.owed_by] = (owedToMeDict[t.owed_by] || 0) + amt;
        else if (t.split_amount < 0) iOweDict[t.owed_by] = (iOweDict[t.owed_by] || 0) + amt;
      }
      return;
    }
    if (me === creditorId) {
      const debtorName = memberName(debtorId) || t.owed_by;
      owedToMeDict[debtorName] = (owedToMeDict[debtorName] || 0) + amt;
    } else if (me === debtorId) {
      const creditorName = memberName(creditorId) || t.owed_by;
      iOweDict[creditorName] = (iOweDict[creditorName] || 0) + amt;
    }
    // A debt between two other members shows in the balance card, not here.
  });

  const totalOwedToMe = Object.values(owedToMeDict).reduce((sum, a) => sum + a, 0);
  const totalIOwe = Object.values(iOweDict).reduce((sum, a) => sum + a, 0);
  const formatIDR = (num: number) => `Rp ${num.toLocaleString("id-ID")}`;
  const formatTime = (isoString: string) => new Date(isoString).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  const getBarColor = (spent: number, cap: number) => (spent / cap >= 1) ? "bg-red-500" : (spent / cap >= 0.8) ? "bg-yellow-500" : "bg-emerald-500";

  return (
    <div className="flex h-screen bg-[#0a0a0a] text-white font-sans overflow-hidden">
      
      {isSettingsOpen && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[100] overflow-y-auto">
          <div className="flex min-h-full items-center justify-center p-3 sm:p-4">
          <div className="bg-[#111111] border border-white/10 rounded-2xl p-6 w-full max-w-md shadow-2xl min-w-0">
            <h2 className="text-xl font-bold tracking-tight text-white flex justify-between mb-6">
              Budget & Categories
              <button onClick={() => { setIsSettingsOpen(false); setTempCaps(budgetCaps); setTempCategories(categories); setCategoriesToDelete([]); setPendingDelete(null); setTempManualRate(budgetCaps.manual_fx_rate ? String(budgetCaps.manual_fx_rate) : ""); }} className="text-gray-500 hover:text-white transition-colors">✕</button>
            </h2>
            
            {(() => {
              const subTotal = tempCategories.reduce((s: number, c: any) => s + (Number(c.budget_limit) || 0), 0);
              const remaining = tempCaps.total_limit - subTotal;
              const isOverBudget = subTotal > tempCaps.total_limit;
              
              return (
                <>
                  <div className="space-y-4">
                    <div className="space-y-1">
                      <label className="text-xs text-gray-400 font-medium ml-1">Total Stipend Limit</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={tempCaps.total_limit === 0 ? "" : tempCaps.total_limit.toLocaleString("id-ID")}
                        placeholder="0"
                        onChange={(e) => {
                          const rawValue = e.target.value.replace(/\D/g, "");
                          setTempCaps({...tempCaps, total_limit: rawValue === "" ? 0 : Number(rawValue)});
                        }}
                        className="w-full bg-[#1a1a1a] border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all text-sm"
                      />
                      <p className={`text-[10px] ml-2 font-medium ${remaining < 0 ? 'text-red-500' : 'text-gray-500'}`}>
                        {remaining < 0 ? 'Over budget by ' : 'Unallocated: '} {formatIDR(Math.abs(remaining))}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs text-gray-400 font-medium ml-1">Default currency</label>
                      <div className="flex gap-2">
                        <button type="button" onClick={() => setTempCaps({...tempCaps, default_currency: "IDR"})} className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-all ${(tempCaps.default_currency || "IDR") === "IDR" ? "bg-emerald-500 text-white" : "bg-[#1a1a1a] border border-white/10 text-gray-300 hover:bg-white/5"}`}>Rp IDR</button>
                        <button type="button" onClick={() => setTempCaps({...tempCaps, default_currency: "CNY"})} className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-all ${(tempCaps.default_currency || "IDR") === "CNY" ? "bg-emerald-500 text-white" : "bg-[#1a1a1a] border border-white/10 text-gray-300 hover:bg-white/5"}`}>¥ CNY</button>
                      </div>
                      <p className="text-[10px] text-gray-500 ml-1">The “All” tab converts everything into this currency, and new entries without a currency are assumed to be in it.</p>
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs text-gray-400 font-medium ml-1">Custom exchange rate (optional)</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={tempManualRate}
                        placeholder="e.g. 2700"
                        onChange={(e) => setTempManualRate(e.target.value.replace(/[^0-9.]/g, ""))}
                        className="w-full bg-[#1a1a1a] border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all text-sm"
                      />
                      <p className="text-[10px] text-gray-500 ml-1">CNY → IDR rate your bank actually gave you. Leave empty to use the live market rate.</p>
                    </div>
                    <div className="pt-2 border-t border-white/5">
                      <p className="text-xs text-gray-400 font-medium ml-1 mb-2">Categories</p>
                      <div className="space-y-3">
                        {tempCategories.map((cat) => (
                          <div key={cat.id} className="bg-[#1a1a1a] border border-white/10 rounded-xl p-3 space-y-2">
                            <div className="flex gap-2">
                              <input type="text" value={cat.icon || ""} placeholder="🍔" onChange={(e) => setTempCategories(tempCategories.map((c) => c.id === cat.id ? {...c, icon: e.target.value} : c))} className="w-12 shrink-0 bg-[#111111] border border-white/10 rounded-lg px-2 py-2 text-center text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                              <input type="text" value={cat.name} placeholder="Category name" onChange={(e) => setTempCategories(tempCategories.map((c) => c.id === cat.id ? {...c, name: e.target.value} : c))} className="flex-1 min-w-0 bg-[#111111] border border-white/10 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                              {!cat.is_default && (
                                <button onClick={() => setPendingDelete(cat)} className="text-gray-500 hover:text-red-500 px-1 text-sm shrink-0">🗑️</button>
                              )}
                            </div>
                            <input type="text" value={cat.keywords || ""} placeholder="Keywords, comma separated (e.g. soto, ayam)" onChange={(e) => setTempCategories(tempCategories.map((c) => c.id === cat.id ? {...c, keywords: e.target.value} : c))} className="w-full min-w-0 bg-[#111111] border border-white/10 rounded-lg px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                            <div className="flex items-center gap-2">
                              <label className="text-[10px] text-gray-500 shrink-0 whitespace-nowrap">Monthly limit</label>
                              <input type="text" inputMode="numeric" value={Number(cat.budget_limit) === 0 ? "" : Number(cat.budget_limit).toLocaleString("id-ID")} placeholder="0" onChange={(e) => { const rawValue = e.target.value.replace(/\D/g, ""); setTempCategories(tempCategories.map((c) => c.id === cat.id ? {...c, budget_limit: rawValue === "" ? 0 : Number(rawValue)} : c)); }} className="flex-1 min-w-0 bg-[#111111] border border-white/10 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                              {cat.is_default && <span className="text-[10px] text-gray-500">Default</span>}
                            </div>
                          </div>
                        ))}
                      </div>
                      <button onClick={handleAddCategory} className="mt-3 w-full border border-dashed border-white/20 rounded-xl py-2 text-sm text-gray-300 hover:bg-white/5 transition-all">+ Add Category</button>
                    </div>
                    <div className="pt-2 border-t border-white/5">
                      <p className="text-xs text-gray-400 font-medium ml-1 mb-2">Shared ledgers</p>
                      <div className="space-y-2">
                        {ledgers.length === 0 && <p className="text-[11px] text-gray-500 ml-1">No shared ledgers yet — create one below and send the invite link to a friend.</p>}
                        {ledgers.map((l: any) => (
                          <div key={l.id} className="bg-[#1a1a1a] border border-white/10 rounded-xl p-3 space-y-1">
                            <div className="flex justify-between items-center gap-2">
                              <p className="text-sm font-bold truncate">{l.name}</p>
                              <button onClick={() => leaveLedger(l.id)} className="text-[11px] text-gray-500 hover:text-red-400 shrink-0">Leave</button>
                            </div>
                            <p className="text-[11px] text-gray-500">{(l.members || []).map((m: any) => m.display_name).join(", ")}</p>
                            <button onClick={() => copyInvite(l)} className="text-[11px] text-emerald-400 hover:text-emerald-300 font-medium">{copiedLedgerId === l.id ? "Link copied ✓" : "Copy invite link"}</button>
                          </div>
                        ))}
                      </div>
                      <div className="flex gap-2 mt-3">
                        <input type="text" value={newLedgerName} onChange={(e) => setNewLedgerName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && createLedger()} placeholder="New ledger name, e.g. Almer & Salwa" className="flex-1 min-w-0 bg-[#1a1a1a] border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                        <button onClick={createLedger} className="bg-emerald-500 text-white font-bold px-4 py-2 rounded-lg text-sm hover:bg-emerald-600 active:scale-95 transition-all shrink-0">Create</button>
                      </div>
                      {ledgerError && <p className="text-[11px] text-red-400 mt-2">{ledgerError}</p>}
                    </div>
                    {pendingDelete && (
                      <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4 space-y-2">
                        <p className="text-sm font-bold text-red-400">Delete “{pendingDelete.name || "this category"}”?</p>
                        <p className="text-xs text-gray-300">
                          {countTransactionsInCategory(pendingDelete.label) > 0
                            ? `${countTransactionsInCategory(pendingDelete.label)} spending ${countTransactionsInCategory(pendingDelete.label) === 1 ? "entry" : "entries"} tagged with this category will be moved to your default category (Maintenance) — their amounts and history stay, only the label changes. New spending will no longer match this category's keywords.`
                            : "No spending is tagged with this category yet, so nothing will be moved. New spending will no longer match this category's keywords."}
                          {" "}You can still go through with it — this takes effect when you press Save Changes.
                        </p>
                        <div className="flex gap-2">
                          <button onClick={() => { if (!String(pendingDelete.id).startsWith("new-")) setCategoriesToDelete([...categoriesToDelete, pendingDelete.id]); setTempCategories(tempCategories.filter((c) => c.id !== pendingDelete.id)); setPendingDelete(null); }} className="flex-1 bg-red-500 text-white font-bold py-2 rounded-lg text-sm hover:bg-red-600 transition-all">Delete anyway</button>
                          <button onClick={() => setPendingDelete(null)} className="flex-1 bg-gray-800 text-gray-200 font-bold py-2 rounded-lg text-sm hover:bg-gray-700 transition-all">Keep it</button>
                        </div>
                      </div>
                    )}
                  </div>
                  
                  <div className="space-y-3 mt-6">
                    {isOverBudget && (
                      <p className="text-red-500 text-[11px] font-medium text-center bg-red-500/10 py-2 rounded-lg border border-red-500/20">
                        ⚠️ Categories ({formatIDR(subTotal)}) exceed Total Stipend ({formatIDR(tempCaps.total_limit)}).
                      </p>
                    )}
                    <button 
                      onClick={handleSaveSettings} 
                      disabled={isOverBudget}
                      className={`w-full font-bold py-3 rounded-xl transition-all shadow-lg ${isOverBudget ? 'bg-gray-800 text-gray-500 cursor-not-allowed' : 'bg-emerald-500 text-white hover:bg-emerald-600 active:scale-95'}`}
                    >
                      Save Changes
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
          </div>
        </div>
      )}

      {isSidebarOpen && <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40 md:hidden transition-all duration-300" onClick={() => setIsSidebarOpen(false)} />}
      <aside className={`fixed inset-y-0 left-0 z-50 bg-[#111111] border-r border-white/5 flex flex-col h-full transition-all duration-300 ease-in-out shrink-0 overflow-hidden shadow-2xl ${isSidebarOpen ? "translate-x-0 w-64" : "-translate-x-full w-64 md:translate-x-0 md:w-0"}`}>
        <div className="w-64 min-w-[16rem] h-full flex flex-col">
          <div className="p-6 border-b border-white/5 flex justify-between items-center">
            <div className="flex items-center gap-3">
              <UserButton appearance={{ elements: { userButtonAvatarBox: "w-8 h-8 rounded-lg" } }} />
              <h2 className="font-bold tracking-widest text-emerald-500 text-sm">FRICTIONLESS</h2>
            </div>
            <button onClick={() => setIsSidebarOpen(false)} className="md:hidden text-gray-500 hover:text-white">✕</button>
          </div>
          
          <div className="flex-1 overflow-y-auto p-4 space-y-6">
            <div className="space-y-2 border-b border-white/5 pb-4">
              <button onClick={() => handleMenuAction(() => { setTempCaps(budgetCaps); setTempCategories(categories); setCategoriesToDelete([]); setPendingDelete(null); setTempManualRate(budgetCaps.manual_fx_rate ? String(budgetCaps.manual_fx_rate) : ""); setIsSettingsOpen(true); })} className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-gray-400 hover:bg-white/5 hover:text-white transition-all">
                <span>⚙️</span> Manage Budget & Categories
              </button>
            </div>

            <div className="space-y-2 border-b border-white/5 pb-4">
              <p className="text-[10px] font-bold text-gray-600 tracking-widest uppercase pl-3">Ledgers</p>
              <button onClick={() => handleMenuAction(() => switchLedger(null))} className={`w-full text-left px-3 py-2 rounded-lg text-sm font-medium transition-all ${!activeLedgerId ? "bg-emerald-500/10 text-emerald-400" : "text-gray-400 hover:bg-white/5 hover:text-white"}`}>My ledger</button>
              {ledgers.map((l: any) => (
                <button key={l.id} onClick={() => handleMenuAction(() => switchLedger(l.id))} className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-all ${activeLedgerId === l.id ? "bg-emerald-500/10 text-emerald-400" : "text-gray-400 hover:bg-white/5 hover:text-white"}`}>
                  <span className="block font-medium">{l.name}</span>
                  <span className="block text-[10px] text-gray-500 truncate">{(l.members || []).map((m: any) => m.display_name).join(", ")}</span>
                </button>
              ))}
              <div className="flex gap-2 pt-1">
                <input type="text" value={joinCode} onChange={(e) => setJoinCode(e.target.value)} onKeyDown={(e) => e.key === "Enter" && joinLedger(joinCode)} placeholder="Paste invite code" className="flex-1 min-w-0 bg-[#1a1a1a] border border-white/10 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50" />
                <button onClick={() => joinLedger(joinCode)} className="bg-emerald-500 text-white font-bold px-3 py-2 rounded-lg text-xs hover:bg-emerald-600 active:scale-95 transition-all shrink-0">Join</button>
              </div>
              {ledgerError && <p className="text-[11px] text-red-400 px-1">{ledgerError}</p>}
            </div>

            <button onClick={() => handleMenuAction(() => setSelectedPeriod("All Time"))} className={`w-full text-left px-3 py-2 rounded-lg text-sm font-medium transition-all ${selectedPeriod === "All Time" ? "bg-emerald-500/10 text-emerald-400" : "text-gray-400 hover:bg-white/5 hover:text-white"}`}>All Time</button>
            {sortedYears.map(year => (
              <div key={year} className="space-y-2">
                <h3 className="text-[10px] font-bold text-gray-600 tracking-widest uppercase pl-3">{year}</h3>
                <div className="space-y-1">
                  {Object.entries(archive[year]).map(([monthKey, monthData]: [string, any]) => (
                    <div key={monthKey} className="space-y-1">
                      <div className="flex gap-1 items-center">
                        <button onClick={() => toggleMonth(monthKey)} className="p-1 text-gray-500 hover:text-white transition-colors">{expandedMonths[monthKey] ? '▼' : '▶'}</button>
                        <button onClick={() => handleMenuAction(() => setSelectedPeriod(monthKey))} className={`flex-1 flex justify-between items-center px-2 py-2 rounded-lg text-sm transition-all ${selectedPeriod === monthKey ? "bg-emerald-500/10 text-emerald-400 font-bold" : "text-gray-400 hover:bg-white/5 hover:text-white"}`}><span>{monthData.name}</span><span className="text-[10px] bg-white/5 px-2 py-0.5 rounded-full">{monthData.count}</span></button>
                      </div>
                      {expandedMonths[monthKey] && (
                        <div className="pl-6 space-y-1 mt-1">
                          {Object.entries(monthData.days).sort((a: [string, any], b: [string, any]) => Number(b[1].dayNumber) - Number(a[1].dayNumber)).map(([dayKey, dayData]: [string, any]) => (
                            <button key={dayKey} onClick={() => handleMenuAction(() => setSelectedPeriod(dayKey))} className={`w-full flex justify-between items-center px-3 py-1.5 rounded-lg text-xs transition-all ${selectedPeriod === dayKey ? "bg-white/10 text-white font-bold" : "text-gray-500 hover:bg-white/5 hover:text-gray-300"}`}><span>Day {dayData.dayNumber}</span><span className="text-[9px] bg-white/5 px-1.5 py-0.5 rounded-full">{dayData.count}</span></button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </aside>

      <main className="flex-1 overflow-y-auto p-4 pb-12 relative">
        <div className="max-w-xl mx-auto space-y-6 pt-6">
          {isOffline && (
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl px-4 py-3 text-xs text-amber-300 font-medium">
              You're offline — showing data from {lastSyncedAt ? new Date(lastSyncedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "before"} · retrying automatically
            </div>
          )}
          {activeLedger && balances && (
            <div className="bg-[#1a1a1a] rounded-2xl p-5 shadow-lg border border-white/5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-gray-400 tracking-widest uppercase mb-1">{activeLedger.name}</p>
                {balances.pair ? (
                  <p className="text-base font-bold leading-snug">
                    {balances.pair.debtor_id === user?.id
                      ? `You owe ${balances.pair.creditor_name} ${formatMoney(toDisplay(balances.pair.amount, "IDR"))}`
                      : `${balances.pair.debtor_name} owes you ${formatMoney(toDisplay(balances.pair.amount, "IDR"))}`}
                  </p>
                ) : (
                  <p className="text-base font-bold text-emerald-400 leading-snug">All settled up 🎉</p>
                )}
              </div>
              {balances.pair && balances.pair.debtor_id === user?.id && (
                <button onClick={handleSettleUp} className="bg-emerald-500 text-white font-bold px-4 py-2.5 rounded-xl text-sm hover:bg-emerald-600 active:scale-95 transition-all shrink-0">Settle up</button>
              )}
            </div>
          )}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button onClick={() => setIsSidebarOpen(!isSidebarOpen)} className="p-2 -ml-2 rounded-lg text-gray-400 hover:text-white hover:bg-white/5 transition-all focus:outline-none active:scale-95"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg></button>
              <h2 className="text-xl font-bold tracking-tight text-white">{selectedPeriod}</h2>
            </div>
          </div>
          
          <div className="bg-[#1a1a1a] rounded-2xl p-6 shadow-lg border border-white/5 space-y-4">
            <div>
              <p className="text-xs font-semibold text-gray-400 tracking-widest uppercase mb-1">Actual Spent in {selectedPeriod} · {displayCurrency}</p>
              <h1 className="text-4xl font-bold tracking-tight">{formatMoney(actualTotal)}</h1>
              <p className="text-xs text-gray-500 mt-1 font-medium">Nominal Cash Flow: {formatMoney(nominalTotal)}</p>
              {activeTab === "All" && availableCurrencies.includes("CNY") && (
                <p className="text-[11px] text-gray-500 mt-1 font-medium">{fxRate && fxRate.rates && typeof fxRate.rates.IDR === "number" ? `1 CNY = ${formatIDR(fxRate.rates.IDR)} · ${fxRate.date} (${fxRate.source})` : "Exchange rate unavailable — converted amounts shown as entered."}</p>
              )}
            </div>
            <div className="pt-3 border-t border-white/5 flex gap-4">
              <div className="flex-1 min-w-0 bg-white/5 p-3 rounded-xl border border-emerald-500/10">
                <p className="text-[10px] font-semibold text-emerald-500 tracking-widest uppercase mb-1">Owed To Me</p>
                <h2 className="text-lg font-bold text-white mb-2">{formatMoney(totalOwedToMe)}</h2>
                <div className="text-xs text-gray-400 space-y-1">{Object.entries(owedToMeDict).map(([name, amt]) => (<div key={name} className="flex justify-between"><span>{name}</span> <span className="text-white">{formatMoney(amt)}</span></div>))}</div>
              </div>
              <div className="flex-1 min-w-0 bg-white/5 p-3 rounded-xl border border-red-500/10">
                <p className="text-[10px] font-semibold text-red-500 tracking-widest uppercase mb-1">I Owe</p>
                <h2 className="text-lg font-bold text-white mb-2">{formatMoney(totalIOwe)}</h2>
                <div className="text-xs text-gray-400 space-y-1">{Object.entries(iOweDict).map(([name, amt]) => (<div key={name} className="flex justify-between"><span>{name}</span> <span className="text-white">{formatMoney(amt)}</span></div>))}</div>
              </div>
            </div>
          </div>

          <div className="bg-[#1a1a1a] rounded-2xl p-5 shadow-lg border border-white/5 space-y-4">
            <h3 className="text-sm font-bold tracking-wide text-gray-300">Allowance Burn Velocity</h3>
            <div className="space-y-1.5"><div className="flex justify-between text-xs font-medium"><span className="text-gray-300 font-bold">Total Stipend Limit</span><span className="text-gray-400">{formatMoney(actualTotal)} / {formatMoney(toDisplay(budgetCaps.total_limit, "IDR"))}</span></div><div className="w-full bg-white/10 h-2.5 rounded-full overflow-hidden"><div className={`h-full transition-all duration-500 ${getBarColor(actualTotal, toDisplay(budgetCaps.total_limit, "IDR"))}`} style={{ width: `${budgetCaps.total_limit > 0 ? Math.min((actualTotal / toDisplay(budgetCaps.total_limit, "IDR")) * 100, 100) : 0}%` }}></div></div></div>
            <div className="pt-2 border-t border-white/5 space-y-3">
              {categories.map((cat) => {
                const spent = spentByCategory[cat.label] || 0;
                const cap = toDisplay(Number(cat.budget_limit) || 0, "IDR");
                const barColor = cap > 0 ? getBarColor(spent, cap) : "bg-gray-500";
                const widthPct = cap > 0 ? Math.min((spent / cap) * 100, 100) : 0;
                return (
                  <div key={cat.id} className="space-y-1"><div className="flex justify-between text-[11px]"><span className="text-gray-400">{cat.icon} {cat.name}</span><span className="text-gray-500">{formatMoney(spent)} / {formatMoney(cap)}</span></div><div className="w-full bg-white/5 h-1.5 rounded-full overflow-hidden"><div className={`h-full transition-all duration-300 ${barColor}`} style={{ width: `${widthPct}%` }}></div></div></div>
                );
              })}
            </div>
          </div>

          <div className="flex gap-2">
            <input ref={inputRef} type="text" value={inputText} onChange={(e) => setInputText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && handleAdd()} placeholder="e.g., owe 50k ayam geprek @salwa" className={`flex-1 min-w-0 bg-[#1a1a1a] border rounded-xl px-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:ring-2 transition-all text-sm shadow-lg ${editingId ? 'border-emerald-500/50 focus:ring-emerald-500/50' : 'border-white/10 focus:ring-white/20'}`} />
            {editingId && (
              <button onClick={() => {setEditingId(null); setInputText("");}} className="bg-gray-800 text-gray-300 font-semibold px-4 py-3 rounded-xl hover:bg-gray-700 active:scale-95 transition-all text-sm shadow-lg">✕</button>
            )}
            <button onClick={handleAdd} className={`${editingId ? 'bg-emerald-500 text-white' : 'bg-white text-black'} font-semibold px-5 py-3 rounded-xl hover:opacity-80 active:scale-95 transition-all text-sm shadow-lg`}>
              {editingId ? 'Save' : 'Add'}
            </button>
          </div>

          {saveError && <p className="text-xs text-red-400 font-medium px-1">{saveError}</p>}

          <div className="relative shadow-lg rounded-xl">
            <input type="text" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="🔍 Quick search ledger..." className="w-full bg-[#161616] border border-white/5 rounded-xl px-4 py-3 text-xs text-gray-300 placeholder-gray-600 focus:outline-none focus:border-white/20 transition-all" />
            {searchQuery && <button onClick={() => setSearchQuery("")} className="absolute right-3 top-3 text-xs text-gray-500 hover:text-white">✕</button>}
          </div>

          <div className="flex gap-2">
            {["All", ...availableCurrencies].map((tab) => (
              <button key={tab} onClick={() => setActiveTab(tab)} className={`px-4 py-2 rounded-xl text-sm font-semibold transition-all ${activeTab === tab ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30" : "bg-[#1a1a1a] text-gray-400 border border-white/10 hover:text-white"}`}>
                {tab === "All" ? `All (${budgetCaps.default_currency || "IDR"})` : tab === "IDR" ? "Rp IDR" : "¥ CNY"}
              </button>
            ))}
          </div>

          <div className="space-y-4 pt-2 border-l border-white/10 ml-2 pl-4">
             {finalTransactions.length === 0 ? <p className="text-xs text-gray-600 italic pl-2 pt-2">No matching items found</p> : (
               finalTransactions.map((t) => (
                 <div key={t.id} className="bg-[#1a1a1a] border border-white/5 rounded-xl p-4 flex flex-col gap-2 relative group transition-all hover:bg-[#1f1f1f]">
                   <div className="absolute -left-[21.5px] top-5 w-2 h-2 rounded-full bg-gray-700 group-hover:bg-emerald-500 transition-all"></div>
                   <div className="flex justify-between items-start">
                     <div className="flex items-center gap-3">
                        <h3 className="text-lg font-bold">{formatMoney(toDisplay(t.amount, t.currency))}</h3>
                        {(t.currency || "IDR") !== displayCurrency && (
                          <span className="text-[11px] text-gray-500 font-medium">{formatIn(t.amount, t.currency || "IDR")}</span>
                        )}
                        <span className="text-[10px] text-gray-500 font-medium tracking-wide">{formatTime(t.created_at)}</span>
                     </div>
                     <div className="flex gap-2">
                       {t.is_split ? (
                         <button onClick={() => handleSettle(t.id)} className={`transition-all text-sm hover:scale-110 ${t.is_settled ? 'text-emerald-500' : 'text-gray-600 hover:text-emerald-400'}`}>
                           {t.is_settled ? '✅' : '✔️'}
                         </button>
                       ) : null}
                       {(!activeLedgerId || !t.user_id || t.user_id === user?.id) && (
                         <>
                           <button onClick={() => handleEditClick(t)} className="text-gray-600 hover:text-blue-400 hover:scale-110 transition-all text-sm">✏️</button>
                           <button onClick={() => handleDelete(t.id)} className="text-gray-600 hover:text-red-500 hover:scale-110 transition-all text-sm">🗑️</button>
                         </>
                       )}
                     </div>
                   </div>
                   <p className={`text-sm capitalize transition-all ${t.is_settled ? 'text-gray-600 line-through' : 'text-gray-400'}`}>{t.description}</p>
                   <div className="flex flex-wrap gap-2 mt-1">
                      <span className="bg-white/5 px-2 py-0.5 rounded text-[10px] text-gray-400 font-medium">{t.category}</span>
                      {activeLedgerId && t.user_id && (
                        <span className="px-2 py-0.5 rounded text-[10px] text-gray-500 font-medium">paid by {memberName(t.user_id)}</span>
                      )}
                      {(t.is_split === true && t.split_amount > 0) ? (
                        <span className={`px-2 py-0.5 rounded text-[10px] font-medium border transition-all ${t.is_settled ? 'bg-gray-800 text-gray-600 border-gray-700 line-through' : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/10'}`}>
                          {t.owed_by} owes {formatMoney(toDisplay(t.split_amount, t.currency))}
                        </span>
                      ) : null}
                      {(t.is_split === true && t.split_amount < 0) ? (
                        <span className={`px-2 py-0.5 rounded text-[10px] font-medium border transition-all ${t.is_settled ? 'bg-gray-800 text-gray-600 border-gray-700 line-through' : 'bg-red-500/10 text-red-400 border-red-500/10'}`}>
                          I owe {t.owed_by} {formatMoney(Math.abs(toDisplay(t.split_amount, t.currency)))}
                        </span>
                      ) : null}
                   </div>
                 </div>
               ))
             )}
          </div>
        </div>
      </main>
    </div>
  );
}