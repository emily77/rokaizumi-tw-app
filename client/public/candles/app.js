// ROKA IZUMI 日本向けキャンドル販売ページ（全31種・各¥1,999税込）
// 金額はサーバー側でも同じ単価・送料ルールで再計算されます。
const PRICE = 1999;
const SHIPPING = 850;
const FREE_SHIPPING_FROM = 5000;
const products = [
  [1, '親子ぞうのキャンドル'], [2, 'レトリバーのキャンドル'], [3, 'たまごの中の子犬のキャンドル'],
  [4, 'フルーツパンケーキのキャンドル'], [5, '氷入りカフェラテのキャンドル'], [6, 'アイスコーヒーのキャンドル'],
  [7, 'いちごシェイクのキャンドル'], [8, 'チェリーシェイクのキャンドル'], [9, 'パイナップルドリンクのキャンドル'],
  [10, 'パッションフルーツのキャンドル'], [11, 'マンゴーパフェのキャンドル'], [12, 'ザクロドリンクのキャンドル'],
  [13, 'グリーンゼリーのキャンドル'], [14, 'ブルーゼリーのキャンドル'], [15, '淡色フラワーのキャンドル'],
  [16, 'ピンクの花カップキャンドル'], [17, '花びら重なるカップキャンドル'], [18, '白い花のカップキャンドル'],
  [21, 'マカロンとスイーツのキャンドル'], [25, 'くまとチョコレートのキャンドル'], [26, '雪だるまとツリーのキャンドル'],
  [27, 'フルーツと花のケーキキャンドル'], [28, 'いちごケーキのキャンドル'], [29, 'ニットミトンと毛糸玉のキャンドル'],
  [30, 'バラの花球キャンドル'], [31, '２色アイスクリームのキャンドル'], [32, '花のガーデン缶キャンドル'],
  [33, '花びら重なる缶入りキャンドル'], [34, '泡たっぷりビールのグラスキャンドル'], [35, '３色スクープのキャンドル'],
  [36, '小さなフルーツケーキのキャンドル'],
];
const scents = ['スズラン', 'レモン', 'パフューム', 'シトラス', 'マグノリア'];
const prefectures = ['北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県'];
const yen = n => `¥${n.toLocaleString('ja-JP')}`;
const skuOf = id => `RZ-C${String(id).padStart(3, '0')}`;
const imgOf = id => `images/jp-c${String(id).padStart(3, '0')}.webp`;
const nameOf = id => (products.find(([n]) => n === id) || [])[1] || skuOf(id);
const escapeHtml = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// カート: key = `${id}|${scent}` -> {id, scent, qty}
const cart = new Map();
let orderPlaced = false;
let submitting = false;
const grid = document.getElementById('products');
const dialog = document.getElementById('photo-dialog');
const orderForm = document.getElementById('order-form');

const prefSelect = document.getElementById('customer-prefecture');
for (const p of prefectures) prefSelect.add(new Option(p, p));

for (const [id, name] of products) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = String(id);
  card.innerHTML = `<button class="photo-trigger" type="button" aria-label="${escapeHtml(name)}の写真を大きく表示"><img class="photo lit" src="${imgOf(id)}" alt="${escapeHtml(name)}" loading="lazy"></button>
    <div class="card-body"><div class="sku">${skuOf(id)}</div><div class="name">${escapeHtml(name)}</div>
    <div class="card-price">${yen(PRICE)}<small>（税込）</small></div>
    <label class="scent-label">香り（必須）<select class="scent-select" aria-label="${escapeHtml(name)}の香り"><option value="">香りを選択</option>${scents.map(s => `<option value="${s}">${s}</option>`).join('')}</select></label>
    <button class="pick" type="button">カートに入れる</button>
    <p class="card-status" role="status"></p></div>`;
  card.querySelector('.photo-trigger').addEventListener('click', () => {
    document.getElementById('dialog-title').textContent = `${skuOf(id)} · ${name}`;
    const img = document.getElementById('dialog-image');
    img.src = imgOf(id); img.alt = name;
    dialog.showModal();
  });
  card.querySelector('.pick').addEventListener('click', () => {
    if (orderPlaced || submitting) return;
    const select = card.querySelector('.scent-select');
    const status = card.querySelector('.card-status');
    if (!select.value) { status.textContent = '香りを選択してください。'; select.focus(); return; }
    const key = `${id}|${select.value}`;
    const line = cart.get(key) || { id, scent: select.value, qty: 0 };
    if (line.qty >= 10) { status.textContent = '同じ商品・同じ香りは10点までです。'; return; }
    line.qty += 1;
    cart.set(key, line);
    status.textContent = `カートに追加しました（${select.value}）。`;
    update();
  });
  grid.append(card);
}
dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });

function totals() {
  let count = 0;
  for (const line of cart.values()) count += line.qty;
  const subtotal = count * PRICE;
  const shipping = count === 0 || subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING;
  return { count, subtotal, shipping, total: subtotal + shipping };
}

function update() {
  const { count, subtotal, shipping, total } = totals();
  document.getElementById('order-count').textContent = `${count}点`;
  document.getElementById('sticky-count').textContent = count;
  document.getElementById('sticky-total').textContent = yen(total);
  document.getElementById('sticky').hidden = count === 0;
  document.getElementById('subtotal').textContent = yen(subtotal);
  document.getElementById('shipping').textContent = count === 0 ? yen(0) : shipping === 0 ? '無料' : yen(shipping);
  document.getElementById('grand-total').textContent = yen(total);
  document.getElementById('free-ship-note').textContent = count === 0 ? ''
    : shipping === 0 ? '商品合計¥5,000以上のため送料無料です。'
    : `あと${yen(FREE_SHIPPING_FROM - subtotal)}で送料無料になります。`;
  const box = document.getElementById('selection');
  box.replaceChildren();
  if (!cart.size) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'カートは空です。商品一覧から香りを選んで追加してください。';
    box.append(p);
  }
  for (const [key, line] of cart) {
    const row = document.createElement('div');
    row.className = 'cart-line';
    row.innerHTML = `<div class="cart-line-main"><strong>${escapeHtml(nameOf(line.id))}</strong><span>${skuOf(line.id)} · 香り：${escapeHtml(line.scent)}</span></div>
      <div class="cart-line-controls">
        <button type="button" data-act="dec" aria-label="数量を減らす">−</button>
        <span class="qty">${line.qty}</span>
        <button type="button" data-act="inc" aria-label="数量を増やす">＋</button>
        <span class="line-total">${yen(line.qty * PRICE)}</span>
        <button type="button" data-act="remove" class="remove">削除</button>
      </div>`;
    row.querySelector('[data-act="dec"]').addEventListener('click', () => {
      if (orderPlaced || submitting) return;
      line.qty -= 1;
      if (line.qty <= 0) cart.delete(key);
      update();
    });
    row.querySelector('[data-act="inc"]').addEventListener('click', () => {
      if (orderPlaced || submitting || line.qty >= 10) return;
      line.qty += 1; update();
    });
    row.querySelector('[data-act="remove"]').addEventListener('click', () => {
      if (orderPlaced || submitting) return;
      cart.delete(key); update();
    });
    box.append(row);
  }
  const btn = document.getElementById('inquire');
  btn.disabled = count === 0 || orderPlaced;
  btn.textContent = count === 0 ? 'カートに商品を追加してください' : 'お届け先を入力する';
  setSubmitLabel();
}

function setSubmitLabel() {
  const { total } = totals();
  document.getElementById('submit-order').textContent = `決済へ進む · 合計 ${yen(total)}`;
}

document.getElementById('inquire').addEventListener('click', () => {
  if (!cart.size || orderPlaced || submitting) return;
  const panel = document.getElementById('order-help');
  panel.hidden = false;
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('customer-name').focus({ preventScroll: true });
});

// 住所確認はページ内2段階（内蔵ブラウザで原生confirmが誤動作するため）。
let addressConfirmed = false;
const addressConfirmBox = document.createElement('div');
addressConfirmBox.id = 'address-confirm';
addressConfirmBox.hidden = true;
addressConfirmBox.innerHTML = '<p id="address-confirm-text"></p><button type="button" class="primary" id="address-confirm-yes">住所を確認して決済へ進む</button><button type="button" class="pick" id="address-confirm-edit">住所を修正する</button>';
orderForm.insertBefore(addressConfirmBox, document.getElementById('submit-order'));
addressConfirmBox.querySelector('#address-confirm-yes').addEventListener('click', () => { addressConfirmed = true; orderForm.requestSubmit(); });
addressConfirmBox.querySelector('#address-confirm-edit').addEventListener('click', () => { addressConfirmBox.hidden = true; document.getElementById('street-address').focus(); });
for (const fieldId of ['customer-postcode', 'customer-prefecture', 'customer-city', 'street-address']) {
  const el = document.getElementById(fieldId);
  const reset = () => { addressConfirmed = false; addressConfirmBox.hidden = true; };
  el.addEventListener('input', reset);
  el.addEventListener('change', reset);
}

fetch('/api/candles/orders/payment-methods', { headers: { accept: 'application/json' } })
  .then(r => { if (!r.ok) throw new Error('unavailable'); return r.json(); })
  .then(methods => {
    const available = [];
    for (const method of ['card', 'paypal']) {
      const input = orderForm.querySelector(`input[name="paymentMethod"][value="${method}"]`);
      input.disabled = methods[method] !== true;
      if (!input.disabled) available.push(method);
    }
    if (methods.card) orderForm.querySelector('input[value="card"]').checked = true;
    else if (methods.paypal) orderForm.querySelector('input[value="paypal"]').checked = true;
    document.getElementById('payment-method-status').textContent = available.length
      ? '決済ページで安全にお支払いいただけます。カード情報は当店では保持しません。'
      : '現在オンライン決済をご利用いただけません。時間をおいて再度お試しください。';
  })
  .catch(() => { document.getElementById('payment-method-status').textContent = '決済方法を確認できませんでした。時間をおいて再度お試しください。'; });

orderForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!cart.size || orderPlaced || submitting) return;
  const form = event.currentTarget;
  const status = document.getElementById('order-status');
  const button = document.getElementById('submit-order');
  const fields = Object.fromEntries(new FormData(form));
  const { total } = totals();
  if (!addressConfirmed) {
    document.getElementById('address-confirm-text').textContent =
      `お届け先をご確認ください：${fields.name} 様、〒${fields.postcode} ${fields.prefecture}${fields.city}${fields.street}。合計は${yen(total)}（税込・送料込み）です。`;
    addressConfirmBox.hidden = false;
    status.textContent = '住所をご確認のうえ、決済へお進みください。';
    addressConfirmBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  addressConfirmBox.hidden = true;
  submitting = true;
  status.textContent = '注文を送信しています…';
  button.disabled = true;
  try {
    const payload = { ...fields, market: 'JP', items: [...cart.values()].map(l => ({ id: l.id, qty: l.qty, scent: l.scent })) };
    const response = await fetch('/api/candles/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '時間をおいて再度お試しください。');
    orderPlaced = true;
    if (result.receiptToken) {
      const query = new URLSearchParams({ order: result.orderNumber, receipt: result.receiptToken });
      history.replaceState(null, '', `${location.pathname}?${query}`);
    }
    form.hidden = true;
    document.getElementById('inquire').disabled = true;
    if (result.checkoutUrl) { window.location.assign(result.checkoutUrl); return; }
    status.textContent = result.checkoutError || '注文を受け付けました。決済ページを開けなかった場合は、確認メールからお手続きください。';
    await showPaymentResult();
  } catch (error) {
    submitting = false;
    status.textContent = `注文状況を確認できませんでした。${error.message} 確認メールが届いている場合は、再度注文せずメールにご返信ください。`;
    button.disabled = false;
  }
});

// 戻りURLだけでは支払い完了を証明しません。サーバーの確認結果のみ表示します。
async function showPaymentResult() {
  const params = new URLSearchParams(location.search);
  const order = params.get('order');
  const receipt = params.get('receipt');
  const payment = params.get('payment');
  if (!order && !payment) return;
  orderPlaced = true;
  const notice = document.createElement('div');
  notice.className = 'paid-notice';
  notice.setAttribute('role', 'status');
  const wrap = document.createElement('div'); wrap.className = 'wrap';
  const heading = document.createElement('h2'); heading.textContent = 'お支払いを確認しています';
  const text = document.createElement('p'); text.textContent = '確認が終わるまでこのページを開いたままお待ちください。再度お支払いしないでください。';
  wrap.append(heading, text); notice.append(wrap); document.getElementById('top').prepend(notice);
  window.scrollTo({ top: 0 });
  if (!order || !receipt) {
    heading.textContent = 'お支払いの確認をお願いします';
    text.textContent = '戻りリンクだけではお支払いを確認できません。決済完了メールをご確認いただくか、注文番号を添えて info@rokaizumi-tw.jp までご連絡ください。決済事業者側で完了している場合は再度お支払いしないでください。';
    return;
  }
  try {
    if (payment === 'paypal') {
      const r = await fetch('/api/candles/orders/paypal/capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order, receipt }) });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error || 'お支払いを確認中です。');
    }
    const r = await fetch(`/api/candles/orders/payment-status?${new URLSearchParams({ order, receipt })}`);
    const result = await r.json();
    if (!r.ok) throw new Error(result.error || 'お支払いを確認中です。');
    const amountLabel = result.currency === 'JPY' ? yen(result.amount) : `${result.currency} ${Number(result.amount).toFixed(2)}`;
    if (result.status === 'paid') {
      heading.textContent = 'お支払いが完了しました。ありがとうございます';
      text.textContent = `注文番号 ${result.orderNumber}：${amountLabel}のお支払いを確認しました。領収メールをお送りします。通常3営業日ほどで制作・発送し、追跡番号をお知らせします（配送日数は別途）。`;
    } else {
      heading.textContent = 'ご注文を受け付けました（お支払い確認待ち）';
      text.textContent = `注文番号は ${result.orderNumber} です。${payment === 'cancelled' ? '決済がキャンセルされました。下のボタンから同じ注文の決済を再開できます。' : 'お支払いはまだ確認できていません。すでにお支払い済みの場合は再度お支払いせず、このページを再読み込みするかメールをご確認ください。'}同じ内容で再度注文しないでください。`;
      if (payment !== 'success' && payment !== 'paypal') {
        const resume = document.createElement('button'); resume.className = 'primary'; resume.textContent = '決済を再開する';
        resume.addEventListener('click', async () => {
          resume.disabled = true;
          try {
            const retry = await fetch('/api/candles/orders/checkout/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order, receipt }) });
            const next = await retry.json();
            if (!retry.ok || !next.checkoutUrl) throw new Error(next.error || '決済を一時的にご利用いただけません。');
            window.location.assign(next.checkoutUrl);
          } catch (error) { text.textContent = `注文番号 ${order}：${error.message}`; resume.disabled = false; }
        });
        wrap.append(resume);
      }
      const refresh = document.createElement('button'); refresh.className = 'copy-detail'; refresh.textContent = 'お支払い状況を再確認';
      refresh.addEventListener('click', () => location.reload()); wrap.append(refresh);
    }
  } catch (error) {
    heading.textContent = 'お支払いの確認が保留中です';
    text.textContent = `注文番号 ${order}：${error.message} 決済事業者側で完了している場合は再度お支払いせず、注文番号を添えて info@rokaizumi-tw.jp までご連絡ください。`;
  }
}
update();
void showPaymentResult();
