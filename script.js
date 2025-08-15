import React, { useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ResponsiveContainer, ComposedChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, Legend, Area, BarChart, Bar } from "recharts";
import { Plus, Trash2 } from "lucide-react";
import { motion } from "framer-motion";

// ===================== Helpers =====================
function currency(n) {
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString(undefined, { style: "currency", currency: "USD" });
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function uuid() {
  return Math.random().toString(36).slice(2);
}

function monthlyRate(apr) {
  return apr / 100 / 12;
}

// Compute minimum payment given policy (percent of balance with dollar floor)
function calcMinPayment(balance, minPct, minFloor) {
  return Math.max((minPct / 100) * balance, balance > 0 ? minFloor : 0);
}

// Safe accessors
function nz(v, fallback) { return v != null ? v : fallback; }
function hasLimit(c) { return c.limit != null && c.limit > 0; }

// Defensive numeric parser for inputs
function num(v, def = 0) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : def;
}

// ===================== Payoff Simulation =====================
// strategy: "avalanche" | "snowball"

function simulate(cards, monthlyBudget, strategy, maxMonths = 600) {
  const cardsCopy = cards.map(c => ({ ...c }));
  const schedule = [];
  const totalLimit = cardsCopy.length && cardsCopy.every(hasLimit)
    ? cardsCopy.reduce((s, c) => s + nz(c.limit, 0), 0)
    : null;

  let monthIndex = 0;
  let totalInterestAccrued = 0;

  const byAvalanche = (a, b) => (b.apr - a.apr) || (a.balance - b.balance);
  const bySnowball = (a, b) => (a.balance - b.balance) || (b.apr - a.apr);

  while (monthIndex < maxMonths) {
    const now = new Date();
    const pointDate = new Date(now.getFullYear(), now.getMonth() + monthIndex, 1);

    const totalBalPreCheck = cardsCopy.reduce((s, c) => s + c.balance, 0);
    if (totalBalPreCheck <= 0.009) break;

    const opening = Object.fromEntries(cardsCopy.map(c => [c.id, c.balance]));
    const minimums = Object.fromEntries(cardsCopy.map(c => [c.id, calcMinPayment(opening[c.id], c.minPct, c.minFloor)]));
    const interests = Object.fromEntries(cardsCopy.map(c => [c.id, opening[c.id] > 0 ? opening[c.id] * monthlyRate(c.apr) : 0]));

    // Apply monthly interest and accumulate once per month (not per-card payment)
    const monthlyInterestSum = Object.values(interests).reduce((s, v) => s + v, 0);
    for (const c of cardsCopy) {
      c.balance += interests[c.id];
    }
    totalInterestAccrued += monthlyInterestSum;

    let budget = monthlyBudget;
    const paid = Object.fromEntries(cardsCopy.map(c => [c.id, { min: 0, extra: 0 }]));

    // Pay minimums first
    for (const c of cardsCopy) {
      if (budget <= 0 || c.balance <= 0) continue;
      const need = Math.min(minimums[c.id], c.balance);
      const applied = Math.min(budget, need);
      c.balance = Math.max(0, c.balance - applied);
      budget -= applied;
      paid[c.id].min += applied;
    }

    // Target extra by chosen order
    const order = cardsCopy.slice().sort(strategy === "avalanche" ? byAvalanche : bySnowball);
    for (const target of order) {
      if (budget <= 0) break;
      if (target.balance <= 0) continue;
      const applied = Math.min(budget, target.balance);
      target.balance -= applied;
      budget -= applied;
      paid[target.id].extra += applied;
    }

    const totalBalance = cardsCopy.reduce((s, c) => s + c.balance, 0);
    const utilization = totalLimit ? totalBalance / totalLimit : null;

    schedule.push({
      monthIndex: monthIndex,
      dateISO: pointDate.toISOString().slice(0, 10),
      totalBalance: totalBalance,
      totalInterest: totalInterestAccrued,
      utilization: utilization,
      perCard: cardsCopy.map(c => {
        const interest = interests[c.id];
        const totalPaid = (paid[c.id].min || 0) + (paid[c.id].extra || 0);
        return {
          id: c.id,
          name: c.name,
          balance: c.balance,
          interest: interest,
          principal: Math.max(0, totalPaid - interest),
          paid: totalPaid
        };
      })
    });

    monthIndex += 1;

    // Stop if plan can't cover minimums (unsustainable)
    const totalMinsOnOpen = Object.values(minimums).reduce((s, v) => s + v, 0);
    if (monthlyBudget + 1e-9 < totalMinsOnOpen && monthIndex > 1) break;
  }

  return schedule;
}

// === Strict solver (helper) ===
function solveRequiredPaymentStrict(cards, strategy, targetMonths) {
  let lo = 0;
  const totalBal = cards.reduce((s,c)=>s + (c.balance||0), 0);
  let hi = Math.max(100, totalBal * 1.6);
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    const sim = simulate(cards, mid, strategy, targetMonths + 1);
    const last = sim[sim.length - 1];
    const paidOffStrict = last && last.totalBalance <= 0.01 && sim.length < targetMonths;
    if (paidOffStrict) hi = mid; else lo = mid;
  }
  return Math.ceil(hi);
}

// Rough utilization -> score impact heuristic
function utilizationImpactText(u) {
  if (u == null) return "Add your card limits to estimate utilization & score impact.";
  const pct = u * 100;
  if (pct <= 9) return "Excellent utilization (<=9%). Strong positive impact.";
  if (pct <= 29) return "Good utilization (10-29%). Generally positive.";
  if (pct <= 49) return "Fair utilization (30-49%). Neutral to mildly negative.";
  if (pct <= 74) return "High utilization (50-74%). Noticeable negative impact.";
  return "Very high utilization (75%+). Significant negative impact; paying down here can move scores the fastest.";
}

function estScoreDelta(fromU, toU) {
  if (fromU == null || toU == null) return null;
  const toBand = (u) => (u <= 0.09 ? 5 : u <= 0.29 ? 4 : u <= 0.49 ? 3 : u <= 0.74 ? 2 : 1);
  const deltaBands = toBand(fromU) - toBand(toU);
  const map = {
    0: [0, 10],
    1: [10, 25],
    2: [20, 45],
    3: [35, 70],
    4: [60, 100],
    -1: [-25, -10],
    -2: [-45, -20],
    -3: [-70, -35],
    -4: [-100, -60]
  };
  const clampDelta = clamp(deltaBands, -4, 4);
  const pair = Object.prototype.hasOwnProperty.call(map, clampDelta) ? map[clampDelta] : [0, 10];
  return { lo: pair[0], hi: pair[1], bands: deltaBands };
}

// ===================== Storage =====================
const LS_KEY = "debt_calc_state_v7_js";
function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}
function saveState(data) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) {}
}

// ===================== Component =====================
export default function App() {
  const [cards, setCards] = useState(() => {
    const s = loadState();
    if (s && s.cards) return s.cards;
    return [
      {
        id: uuid(),
        name: "Card A",
        balance: 2000,
        apr: 24.99,
        limit: 5000,
        minPct: 2,
        minFloor: 35
      }
    ];
  });
  const [strategy, setStrategy] = useState(() => {
    const s = loadState();
    return s && s.strategy ? s.strategy : "avalanche";
  });
  const [mode, setMode] = useState(() => {
    const s = loadState();
    return s && s.mode ? s.mode : "budget";
  });
  const [monthlyBudget, setMonthlyBudget] = useState(() => {
    const s = loadState();
    return s && typeof s.monthlyBudget === "number" ? s.monthlyBudget : 300;
  });
  const [targetMonths, setTargetMonths] = useState(() => {
    const s = loadState();
    return s && typeof s.targetMonths === "number" ? s.targetMonths : 24;
  });
  const [showTable, setShowTable] = useState(() => {
    const s = loadState();
    return s && typeof s.showTable === "boolean" ? s.showTable : true;
  });

  const [payFrequency, setPayFrequency] = useState(() => {
    const s = loadState();
    return s && s.payFrequency ? s.payFrequency : "biweekly";
  });
  const [netPayPerCheck, setNetPayPerCheck] = useState(() => {
    const s = loadState();
    return s && typeof s.netPayPerCheck === "number" ? s.netPayPerCheck : 1200;
  });
  const [bills, setBills] = useState(() => {
    const s = loadState();
    return s && s.bills ? s.bills : [
      { id: uuid(), name: "Rent", amountMonthly: 1200 },
      { id: uuid(), name: "Utilities", amountMonthly: 160 },
      { id: uuid(), name: "Phone", amountMonthly: 60 },
      { id: uuid(), name: "Groceries", amountMonthly: 300 }
    ];
  });

  useEffect(() => {
    saveState({
      cards, strategy, mode, monthlyBudget, targetMonths, showTable,
      payFrequency, netPayPerCheck, bills
    });
  }, [cards, strategy, mode, monthlyBudget, targetMonths, showTable, payFrequency, netPayPerCheck, bills]);

  const totalBalance = useMemo(() => cards.reduce((s, c) => s + (c.balance || 0), 0), [cards]);
  const totalLimit = useMemo(() => (cards.length && cards.every(hasLimit) ? cards.reduce((s, c) => s + nz(c.limit, 0), 0) : null), [cards]);
  const currentUtil = totalLimit ? totalBalance / totalLimit : null;

  const computedBudget = useMemo(() => {
    if (mode === "budget") return monthlyBudget;
    return solveRequiredPaymentStrict(cards, strategy, targetMonths);
  }, [mode, monthlyBudget, cards, strategy, targetMonths]);

  const schedule = useMemo(() => simulate(cards, computedBudget, strategy), [cards, computedBudget, strategy]);

  const monthsToZero = schedule.length;
  const payoffDate = useMemo(() => {
    if (!monthsToZero) return null;
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() + monthsToZero, 1);
    return d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
  }, [monthsToZero]);

  const totalInterest = schedule.length ? schedule[schedule.length - 1].totalInterest : 0;
  const endUtil = schedule.length ? schedule[schedule.length - 1].utilization : currentUtil;
  const scoreDelta = estScoreDelta(currentUtil, endUtil);

  const checksPerMonth = useMemo(() => {
    switch (payFrequency) {
      case "weekly": return 52/12;
      case "biweekly": return 26/12;
      case "semimonthly": return 2;
      default: return 1;
    }
  }, [payFrequency]);

  const requiredMonthlyForPlan = computedBudget;
  const requiredPerCheck = requiredMonthlyForPlan / checksPerMonth;

  const monthlyBillsTotal = bills.reduce((s,b) => s + (b.amountMonthly||0), 0);
  const billsPerCheck = monthlyBillsTotal / checksPerMonth;
  const discretionaryPerCheck = netPayPerCheck - billsPerCheck - requiredPerCheck;
  const shortfallPerCheck = Math.max(0, -discretionaryPerCheck);
  const okaySpendPerCheck = Math.max(0, discretionaryPerCheck);

  const checksTimeline = useMemo(() => {
    const n = 6;
    const rows = [];
    for (let i = 1; i <= n; i++) {
      rows.push({
        name: `Check ${i}`,
        Bills: billsPerCheck,
        Debt: requiredPerCheck,
        Discretionary: shortfallPerCheck > 0 ? undefined : okaySpendPerCheck,
        Shortfall: shortfallPerCheck > 0 ? shortfallPerCheck : undefined,
        Net: netPayPerCheck
      });
    }
    return rows;
  }, [billsPerCheck, requiredPerCheck, okaySpendPerCheck, shortfallPerCheck, netPayPerCheck]);

  useEffect(() => {
    try {
      // Existing tests — do not change
      console.assert(Math.abs(monthlyRate(24) - 0.02) < 1e-9, "monthlyRate test failed");
      console.assert(calcMinPayment(1000, 2, 35) === 35, "calcMinPayment floor test failed");
      const s1 = simulate([
        { id: "t1", name: "X", balance: 1000, apr: 0, limit: 1000, minPct: 2, minFloor: 25 }
      ], 100, "avalanche", 24);
      console.assert(s1.length === 10, `simulate zero-APR payoff months expected 10, got ${s1.length}`);
      const s2 = simulate([
        { id: "t2", name: "Y", balance: 500, apr: 24, limit: 1000, minPct: 2, minFloor: 25 }
      ], 50, "avalanche", 24);
      console.assert(s2.length > 0 && s2[s2.length-1].totalBalance < 500, "simulate with interest should reduce balance");

      // Added tests — do not remove
      const tinyTargetSim = simulate([
        { id: "a", name: "A", balance: 1200, apr: 20, limit: 2000, minPct: 2, minFloor: 35 }
      ], 35, "avalanche", 1);
      console.assert(tinyTargetSim.length === 1, "maxMonths constraint should cap schedule length");

      const row = checksTimeline[0];
      if (row) {
        if (row.Shortfall && row.Shortfall > 0) {
          console.assert(Math.abs((row.Bills + row.Debt) - (row.Net + row.Shortfall)) < 1e-6, "shortfall stack mismatch");
        } else {
          const s = row.Bills + row.Debt + (row.Discretionary || 0);
          console.assert(Math.abs(s - row.Net) < 1e-6, "stack sum mismatch");
        }
      }

      const base = simulate([{ id: "z", name: "Z", balance: 1000, apr: 20, limit: 1000, minPct: 2, minFloor: 25 }], 80, "avalanche", 120).length;
      const more = simulate([{ id: "z2", name: "Z2", balance: 1000, apr: 20, limit: 1000, minPct: 2, minFloor: 25 }], 120, "avalanche", 120).length;
      console.assert(more <= base, "increasing payment should not increase payoff months");

      const d1 = estScoreDelta(0.8, 0.4);
      console.assert(d1 && d1.lo >= 0, "utilization delta should be non-negative when utilization drops");

      const strictPay = solveRequiredPaymentStrict([
        { id: "q", name: "Q", balance: 1000, apr: 0, limit: 1000, minPct: 2, minFloor: 25 }
      ], "avalanche", 10);
      console.assert(strictPay > 100, "strictly < target months requires payment > balance/target");

      const ordA = simulate([
        { id: "o1", name: "A", balance: 600, apr: 29.99, limit: 1000, minPct: 2, minFloor: 25 },
        { id: "o2", name: "B", balance: 300, apr: 19.99, limit: 1000, minPct: 2, minFloor: 25 }
      ], 150, "avalanche", 6);
      const ordS = simulate([
        { id: "o3", name: "A", balance: 600, apr: 29.99, limit: 1000, minPct: 2, minFloor: 25 },
        { id: "o4", name: "B", balance: 300, apr: 19.99, limit: 1000, minPct: 2, minFloor: 25 }
      ], 150, "snowball", 6);
      console.assert(ordA.length > 0 && ordS.length > 0, "ordering variants should both simulate");

      console.assert(Number.isFinite(totalBalance) && (endUtil == null || Number.isFinite(endUtil)), "derived values should be finite");

      const underMin = simulate([
        { id: "m1", name: "M", balance: 500, apr: 20, limit: 500, minPct: 2, minFloor: 35 }
      ], 10, "avalanche", 12);
      console.assert(underMin.length >= 1, "simulate should return at least one month even under minimums");
    } catch (e) {
      console.warn("Sanity tests encountered an error:", e);
    }
  }, [checksTimeline, totalBalance, endUtil]);

  function updateCard(id, patch) {
    setCards(cs => cs.map(c => (c.id === id ? { ...c, ...patch } : c)));
  }
  function addCard() {
    setCards(cs => [
      ...cs,
      { id: uuid(), name: `Card ${String.fromCharCode(65 + cs.length)}`, balance: 0, apr: 24.99, limit: 0, minPct: 2, minFloor: 35 }
    ]);
  }
  function removeCard(id) {
    setCards(cs => cs.filter(c => c.id !== id));
  }
  function resetAll() {
    setCards([
      { id: uuid(), name: "Card A", balance: 2000, apr: 24.99, limit: 5000, minPct: 2, minFloor: 35 }
    ]);
    setStrategy("avalanche");
    setMode("budget");
    setMonthlyBudget(300);
    setTargetMonths(24);
    setShowTable(true);
    setPayFrequency("biweekly");
    setNetPayPerCheck(1200);
    setBills([
      { id: uuid(), name: "Rent", amountMonthly: 1200 },
      { id: uuid(), name: "Utilities", amountMonthly: 160 },
      { id: uuid(), name: "Phone", amountMonthly: 60 },
      { id: uuid(), name: "Groceries", amountMonthly: 300 }
    ]);
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-white text-slate-900 p-4 sm:p-8">
      <div className="max-w-6xl mx-auto space-y-6">
        <motion.h1
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          className="text-3xl sm:text-4xl font-bold tracking-tight"
        >
          Debt Payoff & Credit Impact Calculator
        </motion.h1>
        <p className="text-slate-600">
          Plan your credit card payoff, estimate payoff time or required payment, and see how lowering utilization could affect your credit score (rough estimate). Data is saved in your browser.
        </p>

        {/* Controls */}
        <Card className="shadow-sm">
          <CardContent className="p-4 sm:p-6 space-y-4">
            <div className="grid md:grid-cols-2 gap-4">
              <div>
                <Label className="mb-1 block">Payoff strategy</Label>
                <Select value={strategy} onValueChange={(v) => setStrategy(v)}>
                  <SelectTrigger><SelectValue placeholder="Select strategy" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="avalanche">Avalanche (highest APR first)</SelectItem>
                    <SelectItem value="snowball">Snowball (smallest balance first)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="mb-1 block">Mode</Label>
                <Select value={mode} onValueChange={(v) => setMode(v)}>
                  <SelectTrigger><SelectValue placeholder="Select mode" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="budget">Given monthly payment -> how long?</SelectItem>
                    <SelectItem value="targetMonths">Given target months -> required payment (strictly &lt; months)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {mode === "budget" ? (
              <div className="grid md:grid-cols-2 gap-4 items-end">
                <div>
                  <Label className="mb-1 block">Monthly payment budget (total across all cards)</Label>
                  <Input type="number" min={0} value={monthlyBudget} onChange={(e) => setMonthlyBudget(num(e.target.value, 0))} />
                </div>
                <div className="text-sm text-slate-500">
                  Tip: Make this higher than the sum of minimums for real progress. App will route extra to your chosen strategy.
                </div>
              </div>
            ) : (
              <div className="grid md:grid-cols-2 gap-4 items-end">
                <div>
                  <Label className="mb-1 block">Target payoff timeframe (months)</Label>
                  <Input type="number" min={1} value={targetMonths} onChange={(e) => setTargetMonths(num(e.target.value, 1))} />
                </div>
                <div className="text-sm text-slate-500">
                  Required payment is solved approximately (strictly fewer than target months). Interest is simplified to monthly compounding.
                </div>
              </div>
            )}

            <div className="flex items-center gap-3">
              <Switch checked={showTable} onCheckedChange={(v) => setShowTable(!!v)} />
              <span className="text-sm text-slate-600">Show monthly table</span>
              <div className="ml-auto flex gap-2">
                <Button variant="secondary" onClick={resetAll}>Reset</Button>
                <Button onClick={addCard} className="gap-2"><Plus className="w-4 h-4" />Add card</Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Cards editor */}
        <div className="grid lg:grid-cols-2 gap-4">
          {cards.map((c) => (
            <Card key={c.id} className="shadow-sm">
              <CardContent className="p-4 sm:p-6 space-y-3">
                <div className="flex items-center gap-3">
                  <Input className="font-medium" value={c.name} onChange={(e) => updateCard(c.id, { name: e.target.value })} />
                  <Button variant="destructive" size="icon" onClick={() => removeCard(c.id)} title="Remove card"><Trash2 className="w-4 h-4" /></Button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div>
                    <Label>Balance</Label>
                    <Input type="number" min={0} value={c.balance} onChange={(e) => updateCard(c.id, { balance: num(e.target.value, 0) })} />
                  </div>
                  <div>
                    <Label>APR (%)</Label>
                    <Input type="number" min={0} step={0.01} value={c.apr} onChange={(e) => updateCard(c.id, { apr: num(e.target.value, 0) })} />
                  </div>
                  <div>
                    <Label>Credit limit (optional)</Label>
                    <Input type="number" min={0} value={nz(c.limit, 0)} onChange={(e) => updateCard(c.id, { limit: num(e.target.value, 0) })} />
                  </div>
                  <div>
                    <Label>Min payment %</Label>
                    <Input type="number" min={0} step={0.1} value={c.minPct} onChange={(e) => updateCard(c.id, { minPct: num(e.target.value, 0) })} />
                  </div>
                  <div>
                    <Label>Min $ floor</Label>
                    <Input type="number" min={0} value={c.minFloor} onChange={(e) => updateCard(c.id, { minFloor: num(e.target.value, 0) })} />
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Summary */}
        <div className="grid md:grid-cols-3 gap-4">
          <Card className="shadow-sm">
            <CardContent className="p-4 sm:p-6">
              <div className="text-sm text-slate-500">Total balance</div>
              <div className="text-2xl font-semibold">{currency(totalBalance)}</div>
              {totalLimit ? (
                <div className="text-sm text-slate-600 mt-1">Current utilization: {(nz(currentUtil, 0) * 100).toFixed(1)}%</div>
              ) : null}
            </CardContent>
          </Card>

          <Card className="shadow-sm">
            <CardContent className="p-4 sm:p-6">
              <div className="text-sm text-slate-500">{mode === "budget" ? "Estimated months to payoff" : "Required monthly payment"}</div>
              <div className="text-2xl font-semibold">{mode === "budget" ? (monthsToZero || "—") : currency(computedBudget)}</div>
              {payoffDate && mode === "budget" ? (<div className="text-sm text-slate-600 mt-1">Est. {payoffDate}</div>) : null}
            </CardContent>
          </Card>

          <Card className="shadow-sm">
            <CardContent className="p-4 sm:p-6">
              <div className="text-sm text-slate-500">Estimated total interest</div>
              <div className="text-2xl font-semibold">{currency(totalInterest)}</div>
              {scoreDelta && endUtil != null ? (
                <div className="text-sm text-slate-600 mt-1">Utilization down to {(endUtil * 100).toFixed(1)}% -> possible score change ~ +{scoreDelta.lo} to +{scoreDelta.hi}*</div>
              ) : null}
            </CardContent>
          </Card>
        </div>

        {/* Charts: Balance over time */}
        <Card className="shadow-sm">
          <CardContent className="p-4 sm:p-6">
            <div className="text-lg font-semibold mb-3">Balance over time</div>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={schedule.map(function(p){
                  return {
                    name: `M${p.monthIndex + 1}`,
                    Balance: Math.max(0, p.totalBalance),
                    Utilization: p.utilization != null ? Math.round(p.utilization * 10000) / 100 : undefined
                  };
                })}>
                  <CartesianGrid strokeDasharray="3 3" />
                  <XAxis dataKey="name" />
                  <YAxis yAxisId="left" tickFormatter={(v) => '$' + (Math.round(v/100)/10) + 'k'} />
                  {totalLimit ? <YAxis yAxisId="right" orientation="right" domain={[0,100]} /> : null}
                  <Tooltip formatter={(v, n) => [n === 'Balance' ? currency(v) : String(v) + '%', n]} />
                  <Legend />
                  <Area yAxisId="left" type="monotone" dataKey="Balance" stroke="#60a5fa" fillOpacity={0.2} />
                  {totalLimit ? <Line yAxisId="right" type="monotone" dataKey="Utilization" stroke="#94a3b8" dot={false} /> : null}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            {totalLimit ? (
              <div className="text-sm text-slate-600 mt-2">{utilizationImpactText(currentUtil)} As you pay down, utilization trend appears as the gray line.</div>
            ) : (
              <div className="text-sm text-slate-600 mt-2">Add credit limits above to estimate utilization and rough score impact.</div>
            )}
          </CardContent>
        </Card>

        {/* Income & Paycheck Planner */}
        <Card className="shadow-sm">
          <CardContent className="p-4 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="text-lg font-semibold">Income & Paycheck Planner</div>
            </div>
            <div className="grid md:grid-cols-3 gap-4 items-end">
              <div>
                <Label className="mb-1 block">Pay frequency</Label>
                <Select value={payFrequency} onValueChange={(v) => setPayFrequency(v)}>
                  <SelectTrigger><SelectValue placeholder="Choose frequency" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="weekly">Weekly</SelectItem>
                    <SelectItem value="biweekly">Every 2 weeks</SelectItem>
                    <SelectItem value="semimonthly">Twice a month</SelectItem>
                    <SelectItem value="monthly">Monthly</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="mb-1 block">Net pay per paycheck</Label>
                <Input type="number" min={0} value={netPayPerCheck} onChange={(e) => setNetPayPerCheck(num(e.target.value, 0))} />
              </div>
              <div className="text-sm text-slate-600">
                Required for your plan: <span className="font-medium">{currency(requiredPerCheck)}</span> per paycheck toward debt.
                {shortfallPerCheck > 0 ? (
                  <div className="text-rose-600 mt-1">Shortfall: {currency(shortfallPerCheck)} per paycheck — reduce spending, add income, or extend timeline.</div>
                ) : null}
              </div>
            </div>

            {/* Bills editor */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Monthly bills & essentials</Label>
                <Button variant="secondary" size="sm" onClick={() => setBills(bs => [...bs, { id: uuid(), name: `Bill ${bs.length+1}`, amountMonthly: 0 }])}>Add bill</Button>
              </div>
              <div className="grid md:grid-cols-2 gap-3">
                {bills.map(b => (
                  <div key={b.id} className="grid grid-cols-5 gap-2 items-center">
                    <Input className="col-span-3" value={b.name} onChange={(e) => setBills(bs => bs.map(x => x.id===b.id?{...x, name:e.target.value}:x))} />
                    <Input className="col-span-2" type="number" min={0} value={b.amountMonthly} onChange={(e) => setBills(bs => bs.map(x => x.id===b.id?{...x, amountMonthly:num(e.target.value, 0)}:x))} />
                  </div>
                ))}
              </div>
              <div className="text-sm text-slate-600">Monthly bills total: <span className="font-medium">{currency(monthlyBillsTotal)}</span> ({checksPerMonth.toFixed(2)} checks/mo -> {currency(billsPerCheck)} per check)</div>
            </div>

            {/* Stacked bar chart timeline */}
            <div className="grid md:grid-cols-2 gap-6 items-center">
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={checksTimeline}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="name" />
                    <YAxis tickFormatter={(v) => '$' + v} />
                    <Tooltip formatter={(v) => currency(Number(v))} />
                    <Legend />
                    <Bar dataKey="Bills" stackId="a" />
                    <Bar dataKey="Debt" stackId="a" />
                    {shortfallPerCheck > 0 ? (
                      <Bar dataKey="Shortfall" stackId="a" />
                    ) : (
                      <Bar dataKey="Discretionary" stackId="a" />
                    )}
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div className="text-sm text-slate-700 space-y-2">
                <div>Per paycheck plan:</div>
                <ul className="list-disc ml-5 space-y-1">
                  <li><span className="font-medium">Bills:</span> {currency(billsPerCheck)}</li>
                  <li><span className="font-medium">Debt payment (plan):</span> {currency(requiredPerCheck)}</li>
                  {shortfallPerCheck > 0 ? (
                    <li className="text-rose-700"><span className="font-medium">Shortfall:</span> {currency(shortfallPerCheck)} — consider trimming non-essentials or switching to a longer payoff (increase months or lower monthly payment).</li>
                  ) : (
                    <li className="text-emerald-700"><span className="font-medium">Available for discretionary:</span> {currency(okaySpendPerCheck)}</li>
                  )}
                </ul>
                <div className="text-xs text-slate-500">Rule: Bills -> Debt plan -> remainder = Discretionary; if negative, it's Shortfall. Bills are prorated across checks.</div>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Table */}
        {showTable ? (
          <Card className="shadow-sm">
            <CardContent className="p-4 sm:p-6">
              <div className="text-lg font-semibold mb-3">Monthly breakdown (first 24 months)</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="text-left p-2">Month</th>
                      <th className="text-left p-2">Date</th>
                      <th className="text-right p-2">Total Balance</th>
                      <th className="text-right p-2">Total Interest (cum.)</th>
                      {cards.map(c => <th key={c.id} className="text-right p-2">{c.name} Bal</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {schedule.slice(0, 24).map((p, i) => (
                      <tr key={i} className={i % 2 ? "bg-white" : "bg-slate-50/40"}>
                        <td className="p-2">{p.monthIndex + 1}</td>
                        <td className="p-2">{p.dateISO}</td>
                        <td className="p-2 text-right">{currency(p.totalBalance)}</td>
                        <td className="p-2 text-right">{currency(p.totalInterest)}</td>
                        {p.perCard.map(pc => (
                          <td key={pc.id} className="p-2 text-right">{currency(pc.balance)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        ) : null}

        <div className="text-xs text-slate-500 leading-relaxed">
          * This tool uses a simplified model (monthly compounding, fixed minimums, and heuristic credit score ranges based on utilization bands). Real credit scoring (e.g., FICO and VantageScore) considers many factors and uses proprietary formulas. Treat score changes as illustrative only, not guarantees. This is not financial advice.
        </div>
      </div>
    </div>
  );
}
