// 家計簿アプリ：取り込み・自動分類
let active = 'suica';
let records = [];
const $ = id => document.getElementById(id);

// 費目マスターはSQLiteの共通マスターAPIから取得する。
let CATEGORY_MASTER = [];
const CATEGORY_LOOKUP = new Map();
let masterReady = false;

async function loadCategoryMaster() {
  const response = await fetch('/api/category-master', { cache: 'no-store' });
  if (!response.ok) throw new Error('費目マスターを取得できませんでした。');
  const data = await response.json();
  if (!data.ok || !Array.isArray(data.categories)) {
    throw new Error(data.message || '費目マスターの形式が正しくありません。');
  }
  CATEGORY_MASTER = data.categories;
  CATEGORY_LOOKUP.clear();
  CATEGORY_MASTER.forEach(item => {
    CATEGORY_LOOKUP.set(item.category, {
      type: item.type, purpose: item.purpose, category: item.category
    });
  });
  masterReady = true;
}

async function loadLatestImportDates() {
  const response = await fetch('/api/transactions', { cache: 'no-store' });
  if (!response.ok) throw new Error('最新取得日を読み込めませんでした。');
  const data = await response.json();
  if (!data.ok || !Array.isArray(data.transactions)) throw new Error(data.message || '最新取得日の形式が正しくありません。');
  const latest = predicate => data.transactions
    .filter(item => predicate(item) && /^\d{4}-\d{2}-\d{2}$/.test(item.date || ''))
    .reduce((value, item) => item.date > value ? item.date : value, '');
  const display = date => date ? date.replaceAll('-', '/') : '未登録';
  $('suicaImportLatestDate').textContent = display(latest(item => item.source === 'Suica' || item.service === 'モバイルSuica' || item.service === 'Suica'));
  $('viewImportLatestDate').textContent = display(latest(item => item.source === 'Viewカード' || item.service === 'Viewカード'));
}

function normalize(s) {
  return String(s ?? '').normalize('NFKC').toUpperCase().replace(/\s+/g,'').replace(/[　]/g,'');
}
function yen(s) {
  const t = String(s ?? '').normalize('NFKC').replace(/[¥￥,\\\s]/g,'');
  const m = t.match(/[+-]?\d+/);
  return m ? parseInt(m[0],10) : null;
}
function dateISO(year, md) {
  const m = String(md).match(/(\d{1,2})\/(\d{1,2})/);
  return m ? `${year}-${String(+m[1]).padStart(2,'0')}-${String(+m[2]).padStart(2,'0')}` : '';
}

// 費目を設定する。confidenceはrule/manual/noneのいずれか。
function assignCategory(r, category, confidence='rule') {
  const found = CATEGORY_LOOKUP.get(category);
  r.category = category;
  r.type = found?.type || '';
  r.purpose = found?.purpose || '';
  r.classification = confidence;
}

// レコードを作成する。categoryが未分類でない場合は費目を設定する。
function makeRecord(data, category='その他') {
  const r = {
    ...data,
    type: '',
    purpose: '',
    category: '未分類',
    classification: 'none',
    budget: '通常',
    comment: ''
  };
  if (category !== '未分類') assignCategory(r, category);
  return r;
}

// VIEW_RULES は export_csv.html から読み込む設定ファイルを参照します。

// 利用先の文字列に対して自動分類する。ルールに一致しない場合は未分類。
function classifyView(description) {
  const n = normalize(description);
  const rule = (window.VIEW_RULES || []).find(x => n.includes(normalize(x.contains)));
  return rule ? rule.category : '未分類';
}

// Suicaの利用履歴を自動分類する。ルールに一致しない場合は未分類。
function classifySuica(cells, amount) {
  const joined = normalize(cells.join(' '));
  if (amount > 0) return {category:'未分類', type:'資金移動', note:'チャージ'};
  // 行が「入」「出」の両方を含む場合は交通費とする。定期券圏外で生産したが場合は「定」と「出」となるため、そのパターンも交通費とする。
  if ((cells.some(x => normalize(x) === '入') || (cells.some(x => normalize(x) === '定'))) && cells.some(x => normalize(x) === '出')) {
    return {category:'交通費', type:'支出'};
  }
  const abs = Math.abs(amount);
  // 50〜180円、10円刻み。該当しても確認・変更は可能。
  if (abs >= 50 && abs <= 180 && abs % 10 === 0) return {category:'自販機', type:'支出'};
  return {category:'未分類', type:'支出'};
}

// Suicaの履歴を解析する。日付は年を補完してISO形式に変換する。
function suicaParse(text) {
  const out = [], year = Number($('year').value) || new Date().getFullYear();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /月日|利用場所|残高|入金・利用額/.test(line)) continue;
    let cells = line.split('\t').map(x=>x.trim().replace(/^["']|["']$/g,''));
    if (line.includes('|')) cells = line.split('|').map(x=>x.trim()).filter((x,i,a)=>i>0 && i<a.length-1);
    const dateIdx = cells.findIndex(x=>/^\d{1,2}\/\d{1,2}$/.test(x));
    if (dateIdx < 0) continue;
    const date = dateISO(year,cells[dateIdx]);
    // Suica列：月日 / 種別 / 利用場所 / 種別 / 利用場所 / 残高 / 入金・利用額
    // 最後の数値列を取引金額として採用。チェックボックス列の有無には依存しない。
    const numeric = cells.map((v,i)=>({i,n:yen(v)})).filter(x=>x.n!==null && /\d/.test(cells[x.i]));
    if (!numeric.length) continue;
    const amount = numeric[numeric.length-1].n;
    const detailCells = cells.slice(dateIdx+1, numeric[numeric.length-1].i);
    const meaningful = detailCells.filter(x=>x && !/^[+-]?\d[\d,]*$/.test(x));
    const description = meaningful.join(' ').replace(/\s+/g,' ').trim() || 'Suica利用';
    const result = classifySuica(meaningful,amount);
    // Suicaの履歴は入金・利用額が正負反転しているので、支出は負、収入は正に変換する。
    const r = makeRecord({date,service:'モバイルSuica',description,amount,transaction_type:result.type,source:'Suica'}, result.category);
    if (result.note) r.note = result.note;
    out.push(r);
  }
  return out;
}
// Viewカードの明細を解析する。日付は年を補完してISO形式に変換する。
function viewParse(text) {
  const out=[]; let year=Number($('year').value)||new Date().getFullYear();
  const lines=text.replace(/\r/g,'').split('\n').map(x=>x.trim()).filter(Boolean);
  for (const raw of lines) {
    if (/^20\d{2}$/.test(raw)) { year=Number(raw); continue; }
    // 明細の行を整形して、日付・金額・利用先を抽出する。マスクされたカード番号は除去する。
    const line=raw.replace(/\s+/g,' ');
    const dm=line.match(/^(\d{1,2})\/(\d{1,2})\s+/);
    if (!dm) continue;
    let rest=line.slice(dm[0].length);
    // マスクされたカード番号を除去（カード番号自体は保持しない）
    rest=rest.replace(/(?:_|\*)+[\d*_ -]*/g,' ').replace(/^\S{2,20}-[\d*]+(?:-[\d*]+)+\s*/,'').trim();
    const beforeParen=rest.split('(')[0];
    const moneyMatch=beforeParen.match(/([\d,]+)\s*$/);
    if (!moneyMatch) continue;
    const amount=yen(moneyMatch[1]);
    let description=beforeParen.slice(0,moneyMatch.index).trim().replace(/^[\s_*]+|[\s_*]+$/g,'');
    if (amount===null || !description) continue;
    const transfer=/モバイル\s*Ｓｕｉｃａ|モバイルSuica|オートチャージ|チャージ|入金/i.test(description);
    const category=transfer?'未分類':classifyView(description);
    out.push(makeRecord({
      date:`${year}-${String(+dm[1]).padStart(2,'0')}-${String(+dm[2]).padStart(2,'0')}`,
      service:'Viewカード',description,amount:-Math.abs(amount),
      transaction_type:transfer?'資金移動':'支出',source:'Viewカード'
    },category));
  }
  return out;
}

function categoryOptions(selected) {
  let html = `<option value="未分類" ${selected === '未分類' ? 'selected' : ''}>未分類</option>`;
  const groups = new Map();
  CATEGORY_MASTER.forEach(item => {
    const key = `${item.type} / ${item.purpose}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item.category);
  });
  groups.forEach((categories, label) => {
    html += `<optgroup label="${label}">`;
    categories.forEach(category => {
      html += `<option value="${category}" ${category === selected ? 'selected' : ''}>${category}</option>`;
    });
    html += '</optgroup>';
  });
  return html;
}

// 費目を更新する。未分類に設定した場合はtype/purpose/classificationをクリアする。
function updateCategory(r, value) {
  if (value==='未分類') {r.category=value;r.type='';r.purpose='';r.classification='none';return;}
  assignCategory(r,value,'manual');
}

// 費目マスターを表示する
function renderMaster() {
  $('master').innerHTML = '';
  const groups = new Map();
  CATEGORY_MASTER.forEach(item => {
    const key = `${item.type} ＞ ${item.purpose}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item.category);
  });
  groups.forEach((categories, label) => {
    const div = document.createElement('div'); div.className = 'master-group';
    const h = document.createElement('strong'); h.textContent = label; div.appendChild(h);
    const p = document.createElement('p'); p.textContent = categories.join(' ・ '); div.appendChild(p);
    $('master').appendChild(div);
  });
}

// レコードを表示する
function render() {
  $('count').textContent=records.length+'件';
  $('total').textContent=records.filter(r=>r.transaction_type==='支出').reduce((a,r)=>a+Math.abs(r.amount),0).toLocaleString('ja-JP')+'円';
  $('transfers').textContent=records.filter(r=>r.transaction_type==='資金移動').length+'件';
  $('uncategorized').textContent=records.filter(r=>r.transaction_type==='支出' && r.category==='未分類').length+'件';
  const body=$('tbody'); body.innerHTML='';
  if (!records.length) {body.innerHTML='<tr><td colspan="10" class="note">まだデータはありません。</td></tr>'; $('download').disabled=true; return;}
  records.forEach(r=>{
    const tr=document.createElement('tr');
    [r.date,r.service,r.description,Math.abs(r.amount).toLocaleString('ja-JP')+'円'].forEach(v=>{
      const td=document.createElement('td');td.textContent=v;tr.appendChild(td);
    });

    // 取引区分のセレクトボックスを作成する。支出・収入・資金移動の3択。
    const typeTd=document.createElement('td');const type=document.createElement('select');
    ['支出','収入','資金移動'].forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v;o.selected=v===r.transaction_type;type.appendChild(o);});
    type.onchange=()=>{r.transaction_type=type.value;render();};typeTd.appendChild(type);tr.appendChild(typeTd);
    // 支出目的のセレクトボックスを作成する。消費・投資・浪費・未設定の4択。
    const genreBTd=document.createElement('td');genreBTd.textContent=r.purpose||'—';tr.appendChild(genreBTd);
    const genreTd=document.createElement('td');genreTd.textContent=r.type||'—';tr.appendChild(genreTd);
    const catTd=document.createElement('td');const cat=document.createElement('select');cat.innerHTML=categoryOptions(r.category);
    cat.onchange=()=>{updateCategory(r,cat.value);render();};catTd.appendChild(cat);tr.appendChild(catTd);
    const budgetTd=document.createElement('td');const budget=document.createElement('select');
    ['通常','賞与','対象外'].forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v;o.selected=v===r.budget;budget.appendChild(o);});
    budget.onchange=()=>r.budget=budget.value;budgetTd.appendChild(budget);tr.appendChild(budgetTd);

    // コメント欄を作成する。入力内容はレコードのcommentプロパティに反映される。
    const commentTd = document.createElement('td');
    const comment = document.createElement('input');
    comment.type = 'text';
    comment.value = r.comment;
    comment.placeholder = 'コメント';
    comment.oninput = () => { r.comment = comment.value; };
    commentTd.appendChild(comment);
    tr.appendChild(commentTd);

    // 自動分類された行は背景色を変える
    if(r.classification==='rule') tr.classList.add('auto-classified');
    body.appendChild(tr);
  });
  $('download').disabled=false;
}

// タブを切り替える
document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>{
  document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x===b));
  active=b.dataset.kind;
  $('suicaPane').classList.toggle('hidden',active!=='suica');
  $('viewPane').classList.toggle('hidden',active!=='view');
  $('message').textContent='';
}));
$('parse').onclick=async()=>{
  if (!masterReady) { $('message').textContent='費目マスターを読み込み中です。少し待ってから再度お試しください。'; return; }
  const text=active==='suica' ? $('suicaText').value : $('viewText').value;
  if(!text.trim()) {$('message').textContent='先に履歴を貼り付けてください。';return;}
  const parsed=active==='suica'?suicaParse(text):viewParse(text);
  if(!parsed.length){$('message').textContent='明細を読み取れませんでした。コピーした内容の形式を確認してください。';$('message').className='note error';return;}
  records=parsed;
  const auto=records.filter(r=>r.category!=='未分類').length;
  $('message').textContent=`${parsed.length}件を読み込みました。うち${auto}件を自動分類しました。`;
  $('message').className='note success';render();
};
$('clear').onclick=()=>{
  if(active==='suica')$('suicaText').value='';else $('viewText').value='';
  $('message').textContent='入力欄をクリアしました。';
};

// CSVをダウンロードする
$('download').onclick=()=>{
  // CSVの列順は、日付・サービス・利用先・金額・取引区分・支出目的・支出タイプ・費目・予算枠・コメント・データソースの順。
  // ここの順を変更することでCSVの列順を変更できる。列名はヘッダ行に出力される。(DBへの影響もあるため基本は変えない)
  const cols=['date','service','description','amount','transaction_type','purpose','type','category','budget','comment','source'];
  const esc=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
  const lines=[cols.join(','),...records.map(r=>cols.map(k=>esc(r[k])).join(','))];
  const blob=new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'});
  const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;
  a.download=records.every(r=>r.service==='モバイルSuica')?'MobileSuica.csv':
    records.every(r=>r.service==='Viewカード')?'ViewCard.csv':'Finance.csv';
  a.click();URL.revokeObjectURL(url);
};
(async function initialize() {
  $('parse').disabled = true;
  $('message').textContent = 'SQLiteから費目マスターを読み込んでいます...';
  try {
    await loadCategoryMaster();
    await loadLatestImportDates();
    renderMaster();
    render();
    $('parse').disabled = false;
    $('message').textContent = '共通費目マスターを読み込みました。';
  } catch (error) {
    $('message').textContent = `${error.message} 家計簿アプリのサーバーを起動してから、このページを開いてください。`;
    $('message').className = 'note error';
    $('parse').disabled = true;
    $('download').disabled = true;
  }
})();
