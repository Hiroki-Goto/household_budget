(() => {
  const button = document.getElementById('downloadTransactionsCsv');
  const status = document.getElementById('exportStatus');
  if (!button) return;
  const fields = ['date','service','description','amount','transaction_type','purpose','type','category','budget','comment','source'];
  const csvValue = value => {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"','""') + '"' : text;
  };
  button.addEventListener('click', async () => {
    button.disabled = true; status.textContent = '取引データを取得しています...'; status.className = 'status';
    try {
      const response = await fetch('/api/transactions', {cache:'no-store'});
      if (!response.ok) throw new Error('取引データを取得できませんでした。');
      const data = await response.json();
      if (!data.ok || !Array.isArray(data.transactions)) throw new Error(data.message || 'データ形式が正しくありません。');
      const rows = [fields.join(','), ...data.transactions.map(row => fields.map(field => csvValue(row[field])).join(','))];
      const blob = new Blob(['\ufeff' + rows.join('\r\n')], {type:'text/csv;charset=utf-8'});
      const url = URL.createObjectURL(blob); const a = document.createElement('a');
      a.href = url; a.download = 'transactions_' + new Date().toISOString().slice(0,10) + '.csv';
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      status.textContent = data.transactions.length + '件の取引をCSV出力しました。'; status.className = 'status success';
    } catch (error) { status.textContent = error.message || 'CSV出力に失敗しました。'; status.className = 'status error'; }
    finally { button.disabled = false; }
  });
})();
