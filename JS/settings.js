async function loadSettings() {
  const response = await fetch("/api/settings", {cache:"no-store"});
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "設定を取得できませんでした。");
  const settings = result.settings;
  document.getElementById("salaryDay").value = String(settings.salary_day);
  document.getElementById("adjustHoliday").value = String(settings.adjust_holiday);
}
async function loadPeriodPreview() {
  const month = document.getElementById("previewMonth").value;
  if (!month) return;
  const box = document.getElementById("periodResult");
  try {
    const response = await fetch(`/api/pay-period?month=${encodeURIComponent(month)}`, {cache:"no-store"});
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || "集計期間を計算できませんでした。");
    const p = result.period;
    box.replaceChildren();
    const dates = document.createElement("div");
    dates.className = "period-dates";
    for (const [label,value] of [["開始日",p.start_date],["終了日",p.end_date],["次回給与日",p.next_payday]]) {
      const item=document.createElement("div"); item.className="period-date";
      const span=document.createElement("span"); span.textContent=label;
      const strong=document.createElement("strong"); strong.textContent=value.replaceAll("-","/");
      item.append(span,strong); dates.appendChild(item);
    }
    const title=document.createElement("p"); title.textContent=p.label; title.style.fontWeight="700";
    box.append(title,dates);
  } catch(error) {
    box.textContent=error.message;
  }
}
document.addEventListener("DOMContentLoaded", async () => {
  const day=document.getElementById("salaryDay");
  for(let i=1;i<=31;i++){const o=document.createElement("option");o.value=String(i);o.textContent=String(i);day.appendChild(o);}
  document.getElementById("previewMonth").value=new Date().toLocaleDateString("sv-SE").slice(0,7);
  document.getElementById("previewMonth").addEventListener("change",loadPeriodPreview);
  try {
    await loadSettings();
    await loadPeriodPreview();
  } catch(error) {
    document.getElementById("settingsStatus").textContent=error.message;
    document.getElementById("settingsStatus").className="status error";
  }
  document.getElementById("settingsForm").addEventListener("submit",async event=>{
    event.preventDefault();
    const status=document.getElementById("settingsStatus");
    const button=document.getElementById("saveSettings");
    button.disabled=true; status.textContent="保存しています...";
    try {
      const response=await fetch("/api/settings",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({salary_day:Number(day.value),adjust_holiday:document.getElementById("adjustHoliday").value==="true"})});
      const result=await response.json();
      if(!response.ok||!result.ok) throw new Error(result.message||"設定を保存できませんでした。");
      status.textContent=result.message; status.className="status success";
      await loadPeriodPreview();
    } catch(error){status.textContent=error.message;status.className="status error";}
    finally{button.disabled=false;}
  });
});

const CATEGORY_GROUPS = ["食費", "娯楽費", "その他変動費", "集計対象外"];
async function categoryApi(url, payload) {
  const response = await fetch(url, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)});
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "費目設定を保存できませんでした。");
  return result;
}
async function loadCategorySettings() {
  const response = await fetch("/api/category-settings", {cache:"no-store"});
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "費目マスターを取得できませんでした。");
  renderCategorySettings(result.categories || []);
}
function renderCategorySettings(categories) {
  const body = document.getElementById("categorySettingsBody"); body.replaceChildren();
  categories.forEach(item => {
    const row = document.createElement("tr");
    const nameCell = document.createElement("td"); const name = document.createElement("input"); name.value=item.category; name.maxLength=40; name.className="category-name-input"; nameCell.append(name);
    const purposeCell = document.createElement("td"); const purpose=document.createElement("input"); purpose.value=item.purpose; purpose.maxLength=30; purposeCell.append(purpose);
    const typeCell = document.createElement("td"); const type=document.createElement("input"); type.value=item.type; type.maxLength=30; typeCell.append(type);
    const groupCell = document.createElement("td"); const group=document.createElement("select"); CATEGORY_GROUPS.forEach(value=>{const option=document.createElement("option");option.value=value;option.textContent=value;group.append(option);}); group.value=item.dashboard_group || "その他変動費"; groupCell.append(group);
    const colorCell=document.createElement("td"); const color=document.createElement("input"); color.type="color"; color.value=item.color || "#64748b"; colorCell.append(color);
    const actionCell=document.createElement("td"); actionCell.className="category-actions";
    const save=document.createElement("button");save.type="button";save.className="secondary-button";save.textContent="保存";
    save.addEventListener("click",async()=>{const status=document.getElementById("categorySettingsStatus");save.disabled=true;try{const result=await categoryApi("/api/category-settings/save",{id:item.id,category:name.value,purpose:purpose.value,type:type.value,dashboard_group:group.value,color:color.value});renderCategorySettings(result.categories);status.textContent="費目を保存しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";save.disabled=false;}});
    const remove=document.createElement("button");remove.type="button";remove.className="danger-button";remove.textContent="削除";
    remove.addEventListener("click",async()=>{if(!confirm(`費目「${item.category}」を削除しますか？`))return;const status=document.getElementById("categorySettingsStatus");remove.disabled=true;try{const result=await categoryApi("/api/category-settings/delete",{id:item.id});renderCategorySettings(result.categories);status.textContent="費目を削除しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";remove.disabled=false;}});
    actionCell.append(save,remove);row.append(nameCell,purposeCell,typeCell,groupCell,colorCell,actionCell);body.append(row);
  });
}
function populateNewCategoryOptions(categories) {
  const purposeSelect=document.getElementById("newCategoryPurpose");
  const typeSelect=document.getElementById("newCategoryType");
  const unique=(key,fallback)=>[...new Set(categories.map(item=>String(item[key]||"").trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"ja"));
  const fill=(select,values,fallback)=>{const current=select.value;select.replaceChildren();(values.length?values:fallback).forEach(value=>{const option=document.createElement("option");option.value=value;option.textContent=value;select.append(option);});if([...select.options].some(option=>option.value===current))select.value=current;};
  fill(purposeSelect,unique("purpose"),["消費","浪費","投資"]);
  fill(typeSelect,unique("type"),["固定費","変動費"]);
}
async function addCategory() {
  const name=document.getElementById("newCategoryName"),purpose=document.getElementById("newCategoryPurpose"),type=document.getElementById("newCategoryType"),group=document.getElementById("newCategoryGroup"),color=document.getElementById("newCategoryColor"),status=document.getElementById("categorySettingsStatus");
  if(!name.value.trim()){status.textContent="費目名を入力してください。";status.className="status error";return;}
  try{const result=await categoryApi("/api/category-settings/save",{category:name.value.trim(),purpose:purpose.value,type:type.value,dashboard_group:group.value,color:color.value});renderCategorySettings(result.categories);populateNewCategoryOptions(result.categories);name.value="";status.textContent="費目を追加しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";}
}

document.addEventListener("DOMContentLoaded", () => {
  const addButton=document.getElementById("addCategoryButton");
  if(addButton){addButton.addEventListener("click",addCategory);loadCategorySettings().catch(error=>{const status=document.getElementById("categorySettingsStatus");status.textContent=error.message;status.className="status error";});fetch("/api/category-master",{cache:"no-store"}).then(response=>response.json()).then(result=>populateNewCategoryOptions(result.categories||[])).catch(()=>populateNewCategoryOptions([]));}
});

const fixedCostCategories = [];
async function fixedCostApi(url, payload) {
  const response = await fetch(url, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)});
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "固定費を保存できませんでした。");
  return result;
}
function fillFixedCostCategorySelect(select, selected="") {
  select.replaceChildren();
  fixedCostCategories.forEach(item => {
    const option=document.createElement("option");option.value=item.category;option.textContent=item.category;select.append(option);
  });
  if (selected) select.value=selected;
}
function renderFixedCostSettings(items) {
  const body=document.getElementById("fixedCostSettingsBody");body.replaceChildren();
  if (!items.length) {const row=document.createElement("tr"),cell=document.createElement("td");cell.colSpan=6;cell.className="empty";cell.textContent="固定費はまだ登録されていません。";row.append(cell);body.append(row);return;}
  items.forEach(item=>{
    const row=document.createElement("tr");
    const description=document.createElement("input");description.value=item.description;description.maxLength=100;
    const amount=document.createElement("input");amount.type="number";amount.min="1";amount.step="1";amount.value=item.amount;
    const category=document.createElement("select");fillFixedCostCategorySelect(category,item.category);
    const dueDay=document.createElement("select");for(let day=1;day<=31;day++){const option=document.createElement("option");option.value=String(day);option.textContent=`${day}日`;dueDay.append(option);}dueDay.value=String(item.due_day);
    const holiday=document.createElement("select");[["before","前倒し"],["after","後ろ倒し"],["none","調整しない"]].forEach(([value,label])=>{const option=document.createElement("option");option.value=value;option.textContent=label;holiday.append(option);});holiday.value=item.holiday_adjust;
    for(const control of [description,amount,category,dueDay,holiday]){const cell=document.createElement("td");cell.append(control);row.append(cell);}
    const actions=document.createElement("td");actions.className="category-actions";
    const save=document.createElement("button");save.type="button";save.className="small-button";save.textContent="保存";
    save.addEventListener("click",async()=>{const status=document.getElementById("fixedCostSettingsStatus");save.disabled=true;try{const result=await fixedCostApi("/api/fixed-costs/save",{id:item.id,description:description.value,amount:amount.value,category:category.value,due_day:dueDay.value,holiday_adjust:holiday.value});renderFixedCostSettings(result.fixed_costs);status.textContent="固定費を保存しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";save.disabled=false;}});
    const remove=document.createElement("button");remove.type="button";remove.className="small-button danger-button";remove.textContent="削除";
    remove.addEventListener("click",async()=>{if(!confirm(`固定費「${item.description}」を削除しますか？`))return;const status=document.getElementById("fixedCostSettingsStatus");remove.disabled=true;try{const result=await fixedCostApi("/api/fixed-costs/delete",{id:item.id});renderFixedCostSettings(result.fixed_costs);status.textContent="固定費を削除しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";remove.disabled=false;}});
    actions.append(save,remove);row.append(actions);body.append(row);
  });
}
async function loadFixedCostSettings() {
  const [costResponse,categoryResponse]=await Promise.all([fetch("/api/fixed-costs",{cache:"no-store"}),fetch("/api/category-master",{cache:"no-store"})]);
  const costs=await costResponse.json(),categories=await categoryResponse.json();
  if(!costResponse.ok||!costs.ok)throw new Error(costs.message||"固定費設定を読み込めませんでした。");
  if(!categoryResponse.ok||!categories.ok)throw new Error(categories.message||"費目を読み込めませんでした。");
  fixedCostCategories.splice(0,fixedCostCategories.length,...(categories.categories||[]));
  fillFixedCostCategorySelect(document.getElementById("fixedCostCategory"));
  renderFixedCostSettings(costs.fixed_costs||[]);
}
document.addEventListener("DOMContentLoaded",()=>{
  const daySelect=document.getElementById("fixedCostDay");
  for(let day=1;day<=31;day++){const option=document.createElement("option");option.value=String(day);option.textContent=String(day);daySelect.append(option);}
  loadFixedCostSettings().catch(error=>{const status=document.getElementById("fixedCostSettingsStatus");status.textContent=error.message;status.className="status error";});
  document.getElementById("fixedCostForm").addEventListener("submit",async event=>{
    event.preventDefault();const status=document.getElementById("fixedCostSettingsStatus"),button=document.getElementById("fixedCostSubmit");button.disabled=true;
    try{const result=await fixedCostApi("/api/fixed-costs/save",{description:document.getElementById("fixedCostDescription").value,amount:document.getElementById("fixedCostAmount").value,category:document.getElementById("fixedCostCategory").value,due_day:document.getElementById("fixedCostDay").value,holiday_adjust:document.getElementById("fixedCostHolidayAdjust").value});renderFixedCostSettings(result.fixed_costs);event.target.reset();status.textContent="固定費を追加しました。";status.className="status success";}catch(error){status.textContent=error.message;status.className="status error";}finally{button.disabled=false;}
  });
});
