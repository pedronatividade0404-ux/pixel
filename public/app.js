const $ = (id) => document.getElementById(id);
const money = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const number = (n) => n.toLocaleString('pt-BR');

let config = { min: 1000, max: 100000, per1000: 3000, priorityFee: 1000 };
let user = null;
let orderId = null;
let timer = null;

const quantity = () => Number($('quantity').value);
const priority = () => document.querySelector('[name=delivery]:checked').value === 'priority';
const price = () => Math.round((quantity() * config.per1000) / 1000) + (priority() ? config.priorityFee : 0);
const robuxPrice = () => Math.round((quantity() * config.per1000) / 1000);

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

function go(step) {
  clearTimeout(timer);
  if (step !== 'pix' && step !== 'done') orderId = null;
  showError('');
  for (const el of document.querySelectorAll('.step')) el.hidden = el.dataset.step !== step;
  const index = { user: 0, confirm: 0, amount: 1, delivery: 2, pix: 3, done: 3 }[step];
  [...$('progress').children].forEach((li, i) => li.classList.toggle('on', i <= index));
  document.querySelector(`[data-step=${step}] h2`).focus({ preventScroll: true });
}

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error('Sem conexão. Confira sua internet e tente de novo.');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

async function busy(button, label, task) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  showError('');
  try {
    await task();
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function update() {
  const q = quantity();
  const valid = Number.isInteger(q) && q >= config.min && q <= config.max;
  $('amountTotal').textContent = valid ? money(robuxPrice()) : '—';
  $('amountNext').disabled = !valid;
  for (const chip of $('chips').children) chip.setAttribute('aria-pressed', Number(chip.dataset.qty) === q);
  $('payTotal').textContent = money(price());
  $('sumUser').textContent = user ? user.name : '';
  $('sumQty').textContent = number(q);
  $('sumTime').textContent = priority() ? 'Até 1 hora' : 'Até 24 horas';
}

$('userForm').addEventListener('submit', (event) => {
  event.preventDefault();
  busy(event.submitter, 'Buscando…', async () => {
    user = await api('/api/roblox?username=' + encodeURIComponent($('username').value.trim()));
    $('avatar').hidden = !user.avatar;
    if (user.avatar) $('avatar').src = user.avatar;
    $('avatar').alt = `Avatar de ${user.name}`;
    $('displayName').textContent = user.displayName;
    $('userName').textContent = '@' + user.name;
    go('confirm');
  });
});

$('confirmYes').addEventListener('click', () => { go('amount'); update(); });
for (const button of document.querySelectorAll('[data-go]'))
  button.addEventListener('click', () => go(button.dataset.go));

$('quantity').addEventListener('input', update);
$('chips').addEventListener('click', (event) => {
  if (!event.target.dataset.qty) return;
  $('quantity').value = event.target.dataset.qty;
  update();
});
$('amountForm').addEventListener('submit', (event) => {
  event.preventDefault();
  go('delivery');
  update();
});
for (const radio of document.querySelectorAll('[name=delivery]')) radio.addEventListener('change', update);

$('cpf').addEventListener('input', (event) => {
  const d = event.target.value.replace(/\D/g, '').slice(0, 11);
  event.target.value = d
    .replace(/^(\d{3})(\d)/, '$1.$2')
    .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/\.(\d{3})(\d)/, '.$1-$2');
});

$('payForm').addEventListener('submit', (event) => {
  event.preventDefault();
  busy($('payButton'), 'Gerando Pix…', async () => {
    const order = await api('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id, quantity: quantity(), priority: priority(),
        name: $('payerName').value, cpf: $('cpf').value,
      }),
    });
    go('pix');
    orderId = order.orderId;
    $('pixTotal').textContent = money(order.total);
    $('code').value = order.copyPaste;
    $('qr').hidden = !order.qrImage;
    if (order.qrImage) $('qr').src = order.qrImage;
    poll(orderId, Date.now());
  });
});

$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('code').value);
  } catch {
    $('code').select();
    document.execCommand('copy');
  }
  $('copy').textContent = 'Código copiado';
  setTimeout(() => ($('copy').textContent = 'Copiar código Pix'), 2000);
});

function poll(id, startedAt) {
  timer = setTimeout(async () => {
    let status;
    try {
      ({ status } = await api('/api/orders/' + id));
    } catch { /* tenta de novo na próxima rodada */ }
    if (orderId !== id) return;
    if (status === 'paid') {
      go('done');
      $('doneText').textContent =
        `${number(quantity())} Robux para @${user.name}. Entrega em até ${priority() ? '1 hora' : '24 horas'}.`;
      $('orderCode').textContent = id;
    } else if (status === 'failed') {
      showError('Esse Pix não foi concluído. Volte e gere um novo.');
    } else if (Date.now() - startedAt < 30 * 60e3) {
      poll(id, startedAt);
    } else {
      $('waiting').textContent = 'Paramos de atualizar a tela. Se você já pagou, o pedido será conferido automaticamente.';
    }
  }, 5000);
}

api('/api/config').then((data) => {
  config = data;
  $('brand').textContent = data.storeName;
  document.title = `${data.storeName} | Comprar Robux com Pix`;
  $('quantity').min = data.min;
  $('quantity').max = data.max;
  update();
}).catch((err) => showError(err.message));
