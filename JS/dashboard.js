const yen = value => `${Math.round(value).toLocaleString("ja-JP")}円`;
const money = value => Math.round(value).toLocaleString("ja-JP");
let allTransactions = [];
let categoryMaster = [];
let selectedPeriod = null;
const hiddenSeries = new Set();

function shiftMonth(delta) {
  const input = document.getElementById("summaryMonth");
  if (!input.value) return;
  const [year, month] = input.value.split("-").map(Number);
  const date = new Date(year, month - 1 + delta, 1);
  input.value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  loadDashboard();
}
function isTransfer(item) { return item.transaction_type === "資金移動" || item.type === "資金移動" || item.purpose === "資金移動"; }
function inPeriod(item, period) { return item.date >= period.start_date && item.date <= period.end_date && !isTransfer(item); }
function total(items, kind) { return items.filter(item => item.transaction_type === kind).reduce((sum, item) => sum + Math.abs(Number(item.amount) || 0), 0); }
function grouped(items, keyName) {
  const map = new Map();
  for (const item of items) { const key = item[keyName] || "未分類"; map.set(key, (map.get(key) || 0) + Math.abs(Number(item.amount) || 0)); }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}
function renderDonut(containerId, items, emptyText, colorMap = null) {
  const container = document.getElementById(containerId); container.replaceChildren();
  const sum = items.reduce((n, item) => n + item[1], 0);
  if (!sum) { const p = document.createElement("p"); p.className = "empty"; p.textContent = emptyText; container.append(p); return; }
  const colors = ["#247ba0", "#70c1b3", "#f3a712", "#d95d39", "#7768ae", "#4c956c", "#e07a5f", "#6c8ead"];
  let cursor = 0;
  const itemColors = items.map(([name], i) => colorMap?.[name] || colors[i % colors.length]);
  const slices = items.map(([, value], i) => { const start = cursor; cursor += value / sum * 100; return `${itemColors[i]} ${start}% ${cursor}%`; });
  const chart = document.createElement("div"); chart.className = "donut-chart"; chart.style.background = `conic-gradient(${slices.join(",")})`;
  const center = document.createElement("div"); center.className = "donut-center"; center.innerHTML = `<strong>${yen(sum)}</strong><span>合計</span>`; chart.append(center);
  const legend = document.createElement("div"); legend.className = "donut-legend";
  items.slice(0, 7).forEach(([name, value], i) => { const row = document.createElement("div"); row.className = "legend-row"; const label = document.createElement("span"); label.className = "legend-name"; const dot = document.createElement("i"); dot.style.background = itemColors[i]; const text = document.createElement("span"); text.textContent = name; label.append(dot, text); const amount = document.createElement("span"); amount.textContent = `${money(value)}円 · ${(value / sum * 100).toFixed(1)}%`; row.append(label, amount); legend.append(row); });
  container.append(chart, legend);
}
function renderCategoryBreakdown(expenses, expenseTotal) {
  const container = document.getElementById("categoryBreakdown"); container.replaceChildren();
  const entries = grouped(expenses, "category");
  if (!entries.length || !expenseTotal) { const p = document.createElement("p"); p.className = "empty"; p.textContent = "この期間の支出データはありません。"; container.append(p); return; }
  for (const [category, amount] of entries) { const pct = amount / expenseTotal * 100; const row = document.createElement("div"); row.className = "category-row"; const heading = document.createElement("div"); heading.className = "category-row-heading"; const name = document.createElement("strong"); name.textContent = category; const detail = document.createElement("span"); detail.textContent = `${yen(amount)}（${pct.toFixed(1)}%）`; heading.append(name, detail); const track = document.createElement("div"); track.className = "category-bar-track"; const bar = document.createElement("div"); bar.className = "category-bar"; bar.style.width = `${pct}%`; bar.style.background = categoryMaster.find(c=>c.category===category)?.color || "#247ba0"; track.append(bar); row.append(heading, track); container.append(row); }
}
async function getPeriod(month) {
  const response = await fetch(`/api/pay-period?month=${encodeURIComponent(month)}`, {cache:"no-store"}); const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "集計期間を取得できませんでした。"); return result.period;
}
function periodKeys(month) {
  const [year, mon] = month.split("-").map(Number); const keys = [];
  for (let offset = 5; offset >= 0; offset--) { const d = new Date(year, mon - 1 - offset, 1); keys.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`); }
  return keys;
}
function makeEl(tag, className, text) { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; }
function renderStackedChart(containerId, periods, groupName) {
  const container = document.getElementById(containerId); container.replaceChildren();
  const categories = categoryMaster.filter(c => c.is_active && c.dashboard_group === groupName).sort((a,b) => a.sort_order-b.sort_order);
  if (!categories.length) { container.append(makeEl("p","empty","設定画面でこのグラフに表示する費目を割り当ててください。")); return; }
  const values = periods.map(period => {
    const tx = allTransactions.filter(t => inPeriod(t,period) && t.transaction_type === "支出");
    const sums = {}; categories.forEach(c => sums[c.category] = 0);
    tx.forEach(t => { if (Object.hasOwn(sums,t.category)) sums[t.category] += Math.abs(Number(t.amount)||0); });
    return {label:period.label.replace("年度",""), sums, total:Object.values(sums).reduce((a,b)=>a+b,0)};
  });
  const visible = categories.filter(c => !hiddenSeries.has(`${containerId}:${c.category}`));
  const max = Math.max(1,...values.map(v=>visible.reduce((n,c)=>n+v.sums[c.category],0)));
  const scale = Math.ceil(max/4/1000)*1000 || 1000;
  const axisMax = scale*4;
  const shell = makeEl("div","stacked-shell");
  const axis = makeEl("div","stacked-axis");
  for(let i=4;i>=0;i--) axis.append(makeEl("span","",`${money(scale*i)}円`));
  const plot = makeEl("div","stacked-plot");
  for(let i=0;i<=4;i++){const line=makeEl("div","stacked-gridline");line.style.bottom=`${i*25}%`;plot.append(line);}
  const columns = makeEl("div","stacked-columns");
  values.forEach((v,index)=>{
    const col=makeEl("div","stacked-column"); const stack=makeEl("div","stacked-bar");
    visible.forEach(c=>{const amount=v.sums[c.category]; if(!amount)return; const segment=makeEl("div","stacked-segment"); const segmentHeight=amount/axisMax*100; segment.style.height=`${segmentHeight}%`; segment.style.background=c.color; segment.title=`${c.category}: ${yen(amount)}`; if(segmentHeight>=7.5){const labelText=amount>=10000?`${(amount/10000).toFixed(1)}万`:money(amount);const label=makeEl("span","stacked-segment-label",labelText);segment.append(label);} stack.append(segment);});
    stack.style.height="100%";
    col.append(stack,makeEl("span","stacked-month",v.label)); if(index<values.length-1) col.classList.add("month-divider"); columns.append(col);
  });
  plot.append(columns); shell.append(axis,plot); container.append(shell);
  const legend=makeEl("div","stacked-legend");
  categories.forEach(c=>{const key=`${containerId}:${c.category}`;const btn=makeEl("button","stacked-legend-item",c.category);btn.type="button";btn.classList.toggle("is-hidden",hiddenSeries.has(key));const swatch=makeEl("i");swatch.style.background=c.color;btn.prepend(swatch);btn.addEventListener("click",()=>{if(hiddenSeries.has(key))hiddenSeries.delete(key);else hiddenSeries.add(key);renderStackedChart(containerId,periods,groupName);});legend.append(btn);});
  container.append(legend);
}
async function renderTrend(month) {
  const periods = await Promise.all(periodKeys(month).map(getPeriod));
  const values = periods.map(period => { const tx=allTransactions.filter(item=>inPeriod(item,period)); return {label:period.label.replace("年度",""),income:total(tx,"収入"),expense:total(tx,"支出")}; });
  const max=Math.max(1,...values.flatMap(v=>[v.income,v.expense])); const step=Math.ceil(max/4/10000)*10000 || 10000; const axisMax=step*4;
  const container=document.getElementById("monthlyTrend");container.replaceChildren();
  const axis=makeEl("div","trend-y-axis");for(let i=4;i>=0;i--)axis.append(makeEl("span","",`${money(step*i)}円`));
  const plot=makeEl("div","trend-plot");for(let i=0;i<=4;i++){const line=makeEl("div","trend-gridline");line.style.bottom=`${i*25}%`;plot.append(line);}
  const cols=makeEl("div","trend-columns");values.forEach((v,i)=>{const col=makeEl("div","trend-column");const bars=makeEl("div","trend-bars");for(const [kind,amount] of [["income",v.income],["expense",v.expense]]){const bar=makeEl("div",`trend-bar ${kind}`);bar.style.height=`${amount/axisMax*100}%`;bar.title=`${kind==="income"?"収入":"支出"} ${yen(amount)}`;bars.append(bar);}col.append(bars,makeEl("span","trend-month",v.label));if(i<values.length-1)col.classList.add("month-divider");cols.append(col);});plot.append(cols);container.append(axis,plot);
}
async function loadDashboard() {
  const status=document.getElementById("dashboardStatus");status.textContent="集計データを読み込んでいます...";status.className="status";
  try {
    const month=document.getElementById("summaryMonth").value;
    const [txResponse,period,masterResponse]=await Promise.all([fetch("/api/transactions",{cache:"no-store"}),getPeriod(month),fetch("/api/category-master",{cache:"no-store"})]);
    const result=await txResponse.json(), master=await masterResponse.json();if(!txResponse.ok||!result.ok)throw new Error(result.message||"取引データを取得できませんでした。");if(!masterResponse.ok||!master.ok)throw new Error("費目マスターを取得できませんでした。");
    allTransactions=result.transactions||[];categoryMaster=master.categories||[];selectedPeriod=period;
    const transactions=allTransactions.filter(item=>inPeriod(item,period));const incomes=transactions.filter(item=>item.transaction_type==="収入");const expenses=transactions.filter(item=>item.transaction_type==="支出");
    const income=total(transactions,"収入"),expense=total(transactions,"支出"),balance=income-expense;
    document.getElementById("monthlyIncome").textContent=yen(income);document.getElementById("monthlyExpense").textContent=yen(expense);const balanceEl=document.getElementById("monthlyBalance");balanceEl.textContent=`${balance>0?"+":balance<0?"−":""}${yen(Math.abs(balance))}`;balanceEl.classList.toggle("positive",balance>=0);balanceEl.classList.toggle("negative",balance<0);
    document.getElementById("periodLabel").textContent=`${period.label}：${period.start_date} ～ ${period.end_date}`;
    renderDonut("incomeBreakdown",grouped(incomes,"category"),"この期間の収入データはありません。");const categoryColors=Object.fromEntries(categoryMaster.map(c=>[c.category,c.color]));renderDonut("expenseBreakdown",grouped(expenses,"category"),"この期間の支出データはありません。",categoryColors);renderDonut("typeBreakdown",grouped(expenses,"purpose"),"この期間の支出データはありません。");renderCategoryBreakdown(expenses,expense);
    const periods=await Promise.all(periodKeys(month).map(getPeriod));
    renderStackedChart("foodTrend",periods,"食費");renderStackedChart("entertainmentTrend",periods,"娯楽費");renderStackedChart("otherVariableTrend",periods,"その他変動費");await renderTrend(month);
    status.textContent=`${period.label}の集計を更新しました。資金移動は集計対象外です。`;status.className="status success";
  }catch(error){status.textContent=error.message;status.className="status error";}
}
function localDateString(date=new Date()){const year=date.getFullYear(),month=String(date.getMonth()+1).padStart(2,"0"),day=String(date.getDate()).padStart(2,"0");return `${year}-${month}-${day}`;}
async function initializeDashboardMonth(){const input=document.getElementById("summaryMonth"),today=new Date(),current=`${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,"0")}`;const period=await getPeriod(current);if(localDateString()<period.start_date){const prev=new Date(today.getFullYear(),today.getMonth()-1,1);input.value=`${prev.getFullYear()}-${String(prev.getMonth()+1).padStart(2,"0")}`;}else input.value=current;}
document.addEventListener("DOMContentLoaded",async()=>{document.getElementById("previousMonth").addEventListener("click",()=>shiftMonth(-1));document.getElementById("nextMonth").addEventListener("click",()=>shiftMonth(1));document.getElementById("summaryMonth").addEventListener("change",loadDashboard);document.getElementById("dashboardReload").addEventListener("click",loadDashboard);try{await initializeDashboardMonth();await loadDashboard();}catch(error){const status=document.getElementById("dashboardStatus");status.textContent=error.message;status.className="status error";}});
