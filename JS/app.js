// SQLite取引一覧 + CSVインポート + インライン編集・削除
const reloadButton = document.getElementById("reloadButton");
const tableBody = document.getElementById("transactionTableBody");
const recordCount = document.getElementById("recordCount");
const loadStatus = document.getElementById("loadStatus");
const unclassifiedOnly = document.getElementById("unclassifiedOnly");
const viewLatestDate = document.getElementById("viewLatestDate");
const suicaLatestDate = document.getElementById("suicaLatestDate");
const transactionMonth = document.getElementById("transactionMonth");
const transactionPeriodLabel = document.getElementById("transactionPeriodLabel");
const fixedCostMonth = document.getElementById("fixedCostMonth");

const csvFileInput = document.getElementById("csvFile");
const previewButton = document.getElementById("previewCsvButton");
const importButton = document.getElementById("commitImportButton");
const importStatus = document.getElementById("importStatus");
const previewBody = document.getElementById("importPreviewBody");
const previewCount = document.getElementById("importPreviewCount");

const switchModal = document.getElementById("switchEditModal");
const dontAskAgain = document.getElementById("dontAskAgain");
const saveAndSwitchButton = document.getElementById("saveAndSwitchButton");
const discardAndSwitchButton = document.getElementById("discardAndSwitchButton");
const cancelSwitchButton = document.getElementById("cancelSwitchButton");

let currentPreviewToken = null;
let currentPreviewRows = [];
let transactions = [];
let displayTransactions = [];
let selectedPayPeriod = null;
let categoryMaster = [];
let incomeMaster = [];
let editingId = null;
let pendingEditId = null;

const transactionTypeOptions = ["支出", "収入", "資金移動"];
const budgetOptions = ["通常", "特別費", "予備費", "未設定"];

function formatDate(value) {
  return value ? String(value).replaceAll("-", "/") : "";
}
function formatAmount(value) {
  const amount = Number(value);
  const formatted = Math.abs(amount).toLocaleString("ja-JP");
  if (amount < 0) return `-${formatted}円`;
  if (amount > 0) return `+${formatted}円`;
  return "0円";
}
function addCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.textContent = value ?? "";
  if (className) cell.className = className;
  row.appendChild(cell);
  return cell;
}
function makeInput(value, type = "text") {
  const input = document.createElement("input");
  input.type = type;
  input.value = value ?? "";
  input.className = "inline-input";
  if (type === "number") input.step = "1";
  return input;
}
function makeSelect(value, options) {
  const select = document.createElement("select");
  select.className = "inline-input";
  const values = [...new Set([...(value ? [value] : []), ...options])];
  for (const optionValue of values) {
    const option = document.createElement("option");
    option.value = optionValue;
    option.textContent = optionValue || "未設定";
    select.appendChild(option);
  }
  select.value = value ?? "";
  return select;
}
function makeReadOnlyValue(value) {
  const span = document.createElement("span");
  span.className = "master-derived-value";
  span.textContent = value || "—";
  return span;
}
function makeCategorySelect(value, transactionType = "支出") {
  const select = document.createElement("select");
  select.className = "inline-input";
  const sourceMaster = transactionType === "収入" ? incomeMaster : categoryMaster;
  for (const item of sourceMaster) {
    const option = document.createElement("option");
    option.value = item.category;
    option.textContent = item.category;
    select.appendChild(option);
  }
  select.value = value;
  select.addEventListener("change", () => {
    const selected = sourceMaster.find(item => item.category === select.value);
    const row = select.closest("tr");
    row.querySelector('[data-field="purpose"] .master-derived-value').textContent =
      transactionType === "収入" ? "—" : (selected?.purpose || "—");
    row.querySelector('[data-field="type"] .master-derived-value').textContent =
      transactionType === "収入" ? "—" : (selected?.type || "—");
  });
  return select;
}
function makeEditorCell(row, field, value, control) {
  const cell = document.createElement("td");
  cell.dataset.field = field;
  cell.appendChild(control);
  row.appendChild(cell);
  return cell;
}
function readEditValues(row) {
  const value = field => row.querySelector(`[data-field="${field}"] .inline-input`)?.value ?? "";
  return {
    id: editingId,
    date: value("date"),
    service: value("service"),
    description: value("description"),
    amount: value("amount"),
    transaction_type: value("transaction_type"),
    category: value("category"),
    purpose: "",
    type: "",
    budget: value("budget"),
    comment: value("comment"),
  };
}


function activateInputTab(which) {
  const manualActive = which === "manual";
  const fixedCostActive = which === "fixedCost";
  const manualTab = document.getElementById("manualTab");
  const fixedCostTab = document.getElementById("fixedCostTab");
  const csvTab = document.getElementById("csvTab");
  const manualPanel = document.getElementById("manualPanel");
  const fixedCostPanel = document.getElementById("fixedCostPanel");
  const csvPanel = document.getElementById("csvPanel");
  manualTab.classList.toggle("active", manualActive);
  fixedCostTab.classList.toggle("active", fixedCostActive);
  csvTab.classList.toggle("active", !manualActive && !fixedCostActive);
  manualTab.setAttribute("aria-selected", String(manualActive));
  fixedCostTab.setAttribute("aria-selected", String(fixedCostActive));
  csvTab.setAttribute("aria-selected", String(!manualActive && !fixedCostActive));
  manualPanel.hidden = !manualActive;
  fixedCostPanel.hidden = !fixedCostActive;
  csvPanel.hidden = manualActive || fixedCostActive;
}
function getVisibleTransactions() {
  if (!unclassifiedOnly.checked) return displayTransactions;
  return displayTransactions.filter(item =>
    item.transaction_type !== "資金移動" &&
    (!item.category || item.category === "未分類")
  );
}

function renderTransactions(items) {
  transactions = items;
  updateLatestImportDates(items);
  displayTransactions = selectedPayPeriod
    ? items.filter(item => item.date >= selectedPayPeriod.start_date && item.date <= selectedPayPeriod.end_date)
    : items;
  const visibleItems = getVisibleTransactions();
  tableBody.replaceChildren();
  recordCount.textContent = unclassifiedOnly.checked
    ? `${visibleItems.length}件 / 月度内${displayTransactions.length}件（未分類のみ）`
    : `${displayTransactions.length}件 / 全${transactions.length}件（月度内）`;

  if (!visibleItems.length) {
    const row = document.createElement("tr");
    const cell = addCell(row, "登録されている取引データはありません。", "empty");
    cell.colSpan = 12;
    tableBody.appendChild(row);
    return;
  }

  for (const item of visibleItems) {
    const row = document.createElement("tr");
    row.dataset.id = item.id;

    if (editingId === item.id) {
      renderEditingRow(row, item);
    } else {
      addCell(row, formatDate(item.date));
      addCell(row, item.service);
      addCell(row, item.description, "description-cell");
      addCell(row, formatAmount(item.amount), `amount-cell ${Number(item.amount) < 0 ? "expense" : "income"}`);
      addCell(row, item.transaction_type);
      addCell(row, item.purpose);
      addCell(row, item.type);
      addCell(row, item.category);
      addCell(row, item.budget);
      addCell(row, item.comment);
      addCell(row, item.source);

      const actions = document.createElement("td");
      actions.className = "action-cell";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "small-button";
      edit.textContent = "編集";
      edit.addEventListener("click", () => requestEdit(item.id));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "small-button danger-button";
      del.textContent = "削除";
      del.addEventListener("click", () => deleteTransaction(item.id));
      actions.append(edit, del);
      row.appendChild(actions);
    }
    tableBody.appendChild(row);
  }
}

function updateLatestImportDates(items) {
  const latestFor = predicate => items
    .filter(item => predicate(item) && /^\d{4}-\d{2}-\d{2}$/.test(item.date || ""))
    .reduce((latest, item) => item.date > latest ? item.date : latest, "");
  const viewDate = latestFor(item => item.source === "Viewカード" || item.service === "Viewカード");
  const suicaDate = latestFor(item => item.source === "Suica" || item.service === "モバイルSuica" || item.service === "Suica");
  if (viewLatestDate) viewLatestDate.textContent = viewDate ? formatDate(viewDate) : "未登録";
  if (suicaLatestDate) suicaLatestDate.textContent = suicaDate ? formatDate(suicaDate) : "未登録";
}
function renderEditingRow(row, item) {
  row.classList.add("editing-row");
  makeEditorCell(row, "date", item.date, makeInput(item.date, "date"));
  makeEditorCell(row, "service", item.service, makeInput(item.service));
  makeEditorCell(row, "description", item.description, makeInput(item.description));
  makeEditorCell(row, "amount", item.amount, makeInput(item.amount, "number"));
  makeEditorCell(row, "transaction_type", item.transaction_type, makeSelect(item.transaction_type, transactionTypeOptions));
  makeEditorCell(row, "purpose", item.purpose, makeReadOnlyValue(item.purpose));
  makeEditorCell(row, "type", item.type, makeReadOnlyValue(item.type));
  makeEditorCell(row, "category", item.category, makeCategorySelect(item.category, item.transaction_type));
  makeEditorCell(row, "budget", item.budget, makeSelect(item.budget, budgetOptions));
  makeEditorCell(row, "comment", item.comment, makeInput(item.comment));
  addCell(row, item.source, "source-readonly");

  const actions = document.createElement("td");
  actions.className = "action-cell";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "small-button save-button";
  save.textContent = "保存";
  save.addEventListener("click", () => saveCurrentEdit());
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "small-button";
  cancel.textContent = "取消";
  cancel.addEventListener("click", () => cancelCurrentEdit());
  actions.append(save, cancel);
  row.appendChild(actions);
}

function populateManualCategories() {
  const type = document.getElementById("manualTransactionType").value;
  const select = document.getElementById("manualCategory");
  const items = type === "収入" ? incomeMaster : categoryMaster;
  select.replaceChildren();
  for (const item of items) {
    const option = document.createElement("option");
    option.value = item.category;
    option.textContent = item.category;
    select.appendChild(option);
  }
}
async function loadIncomeMaster() {
  const response = await fetch("/api/income-master", { cache: "no-store" });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "収入分類マスターを取得できませんでした。");
  incomeMaster = result.categories;
}
async function submitManualEntry(event) {
  event.preventDefault();
  const status = document.getElementById("manualStatus");
  const button = document.getElementById("manualSubmit");
  const payload = {
    date: document.getElementById("manualDate").value,
    transaction_type: document.getElementById("manualTransactionType").value,
    amount: document.getElementById("manualAmount").value,
    service: document.getElementById("manualService").value,
    category: document.getElementById("manualCategory").value,
    budget: document.getElementById("manualBudget").value,
    description: document.getElementById("manualDescription").value,
    comment: document.getElementById("manualComment").value,
  };
  button.disabled = true;
  status.textContent = "登録しています...";
  status.className = "status";
  try {
    const response = await fetch("/api/transactions/create", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || "登録に失敗しました。");
    status.textContent = result.message;
    status.className = "status success";
    document.getElementById("manualAmount").value = "";
    document.getElementById("manualDescription").value = "";
    document.getElementById("manualComment").value = "";
    await loadTransactions();
  } catch (error) {
    status.textContent = error.message;
    status.className = "status error";
  } finally {
    button.disabled = false;
  }
}

async function loadCategoryMaster() {
  const response = await fetch("/api/category-master", { cache: "no-store" });
  if (!response.ok) throw new Error(`費目マスター取得エラー: HTTP ${response.status}`);
  const result = await response.json();
  if (!result.ok) throw new Error(result.message || "費目マスターを取得できませんでした。");
  categoryMaster = result.categories;
}

async function loadTransactions() {
  reloadButton.disabled = true;
  loadStatus.textContent = "SQLiteからデータを取得しています...";
  loadStatus.className = "status";
  recordCount.textContent = "読み込み中...";
  try {
    const response = await fetch("/api/transactions", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTPエラー: ${response.status}`);
    const result = await response.json();
    if (!result.ok) throw new Error(result.message || "データ取得に失敗しました。");
    if (!transactionMonth.value) await initializeTransactionMonth();
    const periodResponse = await fetch(`/api/pay-period?month=${encodeURIComponent(transactionMonth.value)}`, { cache: "no-store" });
    const periodResult = await periodResponse.json();
    if (!periodResponse.ok || !periodResult.ok) throw new Error(periodResult.message || "月度の期間を取得できませんでした。");
    selectedPayPeriod = periodResult.period;
    transactionPeriodLabel.textContent = `${selectedPayPeriod.label}：${selectedPayPeriod.start_date} ～ ${selectedPayPeriod.end_date}`;
    renderTransactions(result.transactions);
    fixedCostMonth.value = transactionMonth.value;
    await loadFixedCostStatus();
    loadStatus.textContent = "SQLiteからの読み込みに成功しました。";
    loadStatus.className = "status success";
  } catch (error) {
    console.error(error);
    loadStatus.textContent = error.message;
    loadStatus.className = "status error";
  } finally {
    reloadButton.disabled = false;
  }
}

async function initializeTransactionMonth() {
  const now = new Date();
  const current = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const response = await fetch(`/api/pay-period?month=${encodeURIComponent(current)}`, { cache: "no-store" });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.message || "月度を初期化できませんでした。");
  const today = new Date().toLocaleDateString("sv-SE");
  const monthDate = new Date(now.getFullYear(), now.getMonth() - (today < result.period.start_date ? 1 : 0), 1);
  transactionMonth.value = `${monthDate.getFullYear()}-${String(monthDate.getMonth() + 1).padStart(2, "0")}`;
}

function shiftTransactionMonth(delta) {
  if (!transactionMonth.value) return;
  const [year, month] = transactionMonth.value.split("-").map(Number);
  const shifted = new Date(year, month - 1 + delta, 1);
  transactionMonth.value = `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}`;
  loadTransactions();
}

function renderFixedCostStatus(data) {
  const body=document.getElementById("fixedCostStatusBody");body.replaceChildren();
  const costs=data.fixed_costs||[];
  document.getElementById("fixedCostPeriodLabel").textContent=`${data.period.label}：${formatDate(data.period.start_date)} ～ ${formatDate(data.period.end_date)}`;
  if(!costs.length){const row=document.createElement("tr"),cell=addCell(row,"設定画面で固定費を登録してください。","empty");cell.colSpan=5;body.append(row);document.getElementById("registerFixedCostsButton").disabled=true;return;}
  let canRegister=false;
  costs.forEach(cost=>{const row=document.createElement("tr");addCell(row,cost.description);addCell(row,`${Number(cost.amount).toLocaleString("ja-JP")}円`);addCell(row,cost.category);addCell(row,cost.date?formatDate(cost.date):"—");addCell(row,cost.registered?"登録済":cost.date?"未登録":"月度内に登録日なし",cost.registered?"fixed-cost-registered":"");if(!cost.registered&&cost.date)canRegister=true;body.append(row);});
  document.getElementById("registerFixedCostsButton").disabled=!canRegister;
}

async function loadFixedCostStatus() {
  if(!fixedCostMonth.value)return;
  const status=document.getElementById("fixedCostStatus");status.textContent="固定費の登録状況を読み込んでいます...";status.className="status";
  try{const response=await fetch(`/api/fixed-costs/status?month=${encodeURIComponent(fixedCostMonth.value)}`,{cache:"no-store"});const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.message||"固定費の状態を取得できませんでした。");renderFixedCostStatus(result);status.textContent=`${result.fixed_costs.filter(item=>item.registered).length}件登録済み / 全${result.fixed_costs.length}件`;status.className="status";}
  catch(error){status.textContent=error.message;status.className="status error";document.getElementById("registerFixedCostsButton").disabled=true;}
}

async function registerFixedCosts() {
  const button=document.getElementById("registerFixedCostsButton"),status=document.getElementById("fixedCostStatus");button.disabled=true;status.textContent="固定費を登録しています...";status.className="status";
  try{const response=await fetch("/api/fixed-costs/register",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({month:fixedCostMonth.value})});const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.message||"固定費を登録できませんでした。");renderFixedCostStatus(result);status.textContent=result.message;status.className="status success";await loadTransactions();}
  catch(error){status.textContent=error.message;status.className="status error";button.disabled=false;}
}

function shiftFixedCostMonth(delta) {
  if(!fixedCostMonth.value)return;
  const [year,month]=fixedCostMonth.value.split("-").map(Number),shifted=new Date(year,month-1+delta,1);
  fixedCostMonth.value=`${shifted.getFullYear()}-${String(shifted.getMonth()+1).padStart(2,"0")}`;
  transactionMonth.value=fixedCostMonth.value;loadTransactions();
}

function requestEdit(id) {
  if (editingId === id) return;
  if (editingId !== null) {
    pendingEditId = id;
    if (localStorage.getItem("suppressEditSwitchPrompt") === "true") {
      // 確認を省略する設定時は、未保存変更を破棄して移動する。
      editingId = pendingEditId;
      pendingEditId = null;
      renderTransactions(transactions);
      return;
    }
    dontAskAgain.checked = false;
    switchModal.hidden = false;
    return;
  }
  editingId = id;
  renderTransactions(transactions);
}
function closeSwitchModal() {
  switchModal.hidden = true;
  pendingEditId = null;
}
function applyPromptPreference() {
  if (dontAskAgain.checked) {
    localStorage.setItem("suppressEditSwitchPrompt", "true");
  }
}
async function saveCurrentEdit() {
  if (editingId === null) return;
  const row = tableBody.querySelector(`tr[data-id="${editingId}"]`);
  const payload = readEditValues(row);
  const saveButton = row.querySelector(".save-button");
  saveButton.disabled = true;
  try {
    const response = await fetch("/api/transactions/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || "保存に失敗しました。");
    editingId = null;
    loadStatus.textContent = result.message;
    loadStatus.className = "status success";
    await (async () => {
  try {
    await loadCategoryMaster();
    await loadIncomeMaster();
    populateManualCategories();
    await loadTransactions();
  } catch (error) {
    console.error(error);
    loadStatus.textContent = error.message;
    loadStatus.className = "status error";
  }
})();
  } catch (error) {
    alert(error.message);
    saveButton.disabled = false;
  }
}
function cancelCurrentEdit() {
  editingId = null;
  renderTransactions(transactions);
}
async function deleteTransaction(id) {
  const item = transactions.find(entry => entry.id === id);
  const label = item ? `${formatDate(item.date)} ${item.description}` : "この取引";
  if (!window.confirm(`${label}\n\nこの取引を削除します。よろしいですか？`)) return;
  try {
    const response = await fetch("/api/transactions/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || "削除に失敗しました。");
    loadStatus.textContent = result.message;
    loadStatus.className = "status success";
    await loadTransactions();
  } catch (error) {
    alert(error.message);
  }
}

saveAndSwitchButton.addEventListener("click", async () => {
  const nextId = pendingEditId;
  applyPromptPreference();
  await saveCurrentEdit();
  if (nextId !== null && editingId === null) {
    editingId = nextId;
    renderTransactions(transactions);
  }
  closeSwitchModal();
});
discardAndSwitchButton.addEventListener("click", () => {
  const nextId = pendingEditId;
  applyPromptPreference();
  editingId = nextId;
  closeSwitchModal();
  renderTransactions(transactions);
});
cancelSwitchButton.addEventListener("click", closeSwitchModal);
switchModal.addEventListener("click", event => {
  if (event.target === switchModal) closeSwitchModal();
});

// CSV import
function clearPreview() {
  currentPreviewToken = null;
  currentPreviewRows = [];
  importButton.disabled = true;
  previewCount.textContent = "";
  previewBody.replaceChildren();
  const row = document.createElement("tr");
  const cell = addCell(row, "CSVを選択して「CSVを読み込んで確認」を押してください。", "empty");
  cell.colSpan = 7;
  previewBody.appendChild(row);
}
function resetImport() {
  clearPreview();
  csvFileInput.value = "";
  importStatus.textContent = "CSVインポートをリセットしました。";
  importStatus.className = "status";
}
function renderPreview(rows) {
  previewBody.replaceChildren();
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = addCell(row, "プレビューできるデータがありません。", "empty");
    cell.colSpan = 7;
    previewBody.appendChild(row);
    return;
  }
  for (const item of rows) {
    const row = document.createElement("tr");
    if (item.is_duplicate) row.classList.add("duplicate-row");
    addCell(row, formatDate(item.date));
    addCell(row, item.service);
    addCell(row, item.description);
    addCell(row, formatAmount(item.amount), `amount-cell ${Number(item.amount) < 0 ? "expense" : "income"}`);
    addCell(row, item.transaction_type);
    addCell(row, item.category);
    addCell(row, item.is_duplicate ? "重複・登録対象外" : "新規登録");
    previewBody.appendChild(row);
  }
}
async function previewCsv() {
  const file = csvFileInput.files?.[0];
  if (!file) {
    importStatus.textContent = "先にCSVファイルを選択してください。";
    importStatus.className = "status error";
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    importStatus.textContent = "CSVファイルは10MB以下にしてください。";
    importStatus.className = "status error";
    return;
  }
  clearPreview();
  previewButton.disabled = true;
  importStatus.textContent = "CSVを読み込んで確認しています...";
  importStatus.className = "status";
  try {
    const csvText = await file.text();
    const response = await fetch("/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: file.name, csv_text: csvText }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || `HTTPエラー: ${response.status}`);
    currentPreviewToken = result.token;
    currentPreviewRows = result.records;
    renderPreview(result.records);
    previewCount.textContent = `全${result.count}件 / 新規${result.new_count}件 / 重複${result.duplicate_count}件`;
    importStatus.textContent = `${result.filename} の確認が完了しました。内容を確認してからDBに登録してください。`;
    importStatus.className = "status success";
    importButton.disabled = result.new_count === 0;
  } catch (error) {
    console.error(error);
    importStatus.textContent = error.message;
    importStatus.className = "status error";
  } finally {
    previewButton.disabled = false;
  }
}
async function commitImport() {
  if (!currentPreviewToken) return;
  const newCount = currentPreviewRows.filter(row => !row.is_duplicate).length;
  if (!window.confirm(`${newCount}件をSQLiteに登録します。よろしいですか？`)) return;
  importButton.disabled = true;
  previewButton.disabled = true;
  importStatus.textContent = "DBに登録しています...";
  importStatus.className = "status";
  try {
    const response = await fetch("/api/import/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentPreviewToken }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || `HTTPエラー: ${response.status}`);
    importStatus.textContent = result.message;
    importStatus.className = "status success";
    clearPreview();
    csvFileInput.value = "";
    await loadTransactions();
  } catch (error) {
    console.error(error);
    importStatus.textContent = error.message;
    importStatus.className = "status error";
    importButton.disabled = false;
  } finally {
    previewButton.disabled = false;
  }
}
document.getElementById("manualTransactionType").addEventListener("change", populateManualCategories);
document.getElementById("manualEntryForm").addEventListener("submit", submitManualEntry);
document.getElementById("manualDate").value = new Date().toLocaleDateString("sv-SE");
document.getElementById("manualTab").addEventListener("click", () => activateInputTab("manual"));
document.getElementById("fixedCostTab").addEventListener("click", () => activateInputTab("fixedCost"));
document.getElementById("csvTab").addEventListener("click", () => activateInputTab("csv"));
document.getElementById("previousFixedCostMonth").addEventListener("click", () => shiftFixedCostMonth(-1));
document.getElementById("nextFixedCostMonth").addEventListener("click", () => shiftFixedCostMonth(1));
fixedCostMonth.addEventListener("change", () => {transactionMonth.value=fixedCostMonth.value;loadTransactions();});
document.getElementById("registerFixedCostsButton").addEventListener("click", registerFixedCosts);
document.getElementById("previousTransactionMonth").addEventListener("click", () => shiftTransactionMonth(-1));
document.getElementById("nextTransactionMonth").addEventListener("click", () => shiftTransactionMonth(1));
transactionMonth.addEventListener("change", loadTransactions);
if (window.location.hash === "#csvPanel" || window.location.hash === "#csv-import") {
  activateInputTab("csv");
}
reloadButton.addEventListener("click", loadTransactions);
unclassifiedOnly.addEventListener("change", () => renderTransactions(transactions));
previewButton.addEventListener("click", previewCsv);
importButton.addEventListener("click", commitImport);
document.getElementById("resetImportButton").addEventListener("click", resetImport);
csvFileInput.addEventListener("change", () => {
  clearPreview();
  importStatus.textContent = csvFileInput.files?.[0] ? `${csvFileInput.files[0].name} を選択しました。` : "";
  importStatus.className = "status";
});
// 費目マスターを先に読み込み、編集用プルダウンが空のままにならないようにする。
(async () => {
  try {
    await loadCategoryMaster();
    await loadIncomeMaster();
    populateManualCategories();
    await loadTransactions();
  } catch (error) {
    console.error(error);
    loadStatus.textContent = error.message;
    loadStatus.className = "status error";
  }
})();
