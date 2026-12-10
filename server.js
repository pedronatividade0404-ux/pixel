import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
const env = process.env;

for (const key of ['MISTICPAY_CLIENT_ID', 'MISTICPAY_CLIENT_SECRET', 'DISCORD_WEBHOOK_URL', 'WEBHOOK_TOKEN']) {
  if (!env[key]) {
    console.error(`Faltou preencher ${key} no arquivo .env`);
    process.exit(1);
  }
}

/* ---------- Preços (em centavos, para não ter erro de arredondamento) ---------- */
const PRICING = {
  min: 1000,
  max: 100000,        // limite por pedido: ajuste conforme seu estoque
  per1000: 3000,      // R$ 30,00 a cada 1.000 Robux
  priorityFee: 1000,  // R$ 10,00
};
const priceCents = (qty, priority) =>
  Math.round((qty * PRICING.per1000) / 1000) + (priority ? PRICING.priorityFee : 0);
const brl = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/* ---------- Pedidos salvos em arquivo ---------- */
const DATA_DIR = env.DATA_DIR || join(ROOT, 'data');
const DB_FILE = join(DATA_DIR, 'orders.json');
mkdirSync(DATA_DIR, { recursive: true });
const orders = existsSync(DB_FILE) ? JSON.parse(readFileSync(DB_FILE, 'utf8')) : {};
function save() {
  writeFileSync(DB_FILE + '.tmp', JSON.stringify(orders, null, 2));
  renameSync(DB_FILE + '.tmp', DB_FILE);
}

/* ---------- Chamadas externas ---------- */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${new URL(url).host} respondeu ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const misticpay = (path, body) =>
  requestJson(`https://api.misticpay.com/api/transactions/${path}`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${env.MISTICPAY_CLIENT_ID}:${env.MISTICPAY_CLIENT_SECRET}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

async function avatarUrl(userId) {
  const data = await requestJson(
    `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=420x420&format=Png&isCircular=false`
  );
  return data.data?.[0]?.imageUrl || null;
}

async function findRobloxUser(username) {
  const data = await requestJson('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
  });
  const user = data.data?.[0];
  if (!user) return null;
  return { id: user.id, name: user.name, displayName: user.displayName, avatar: await avatarUrl(user.id) };
}

/* ---------- Aviso no Discord ---------- */
const notifying = new Set();
async function notifyDiscord(order) {
  if (order.notified || notifying.has(order.id)) return;
  notifying.add(order.id);
  try {
    const avatar = await avatarUrl(order.robloxId).catch(() => null);
    await requestJson(env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{
          title: order.priority ? '⚡ Nova compra PRIORITÁRIA (até 1h)' : '🛒 Nova compra (até 24h)',
          color: order.priority ? 0xffb020 : 0x5b47fb,
          thumbnail: avatar ? { url: avatar } : undefined,
          fields: [
            { name: 'Usuário do Roblox', value: `[${order.robloxName.replace(/_/g, '\\_')}](https://www.roblox.com/users/${order.robloxId}/profile)`, inline: true },
            { name: 'ID da conta', value: String(order.robloxId), inline: true },
            { name: 'Robux', value: order.quantity.toLocaleString('pt-BR'), inline: true },
            { name: 'Valor pago', value: brl(order.total), inline: true },
            { name: 'Entregar até', value: `<t:${Math.floor((order.paidAt + (order.priority ? 1 : 24) * 3600e3) / 1000)}:f>`, inline: true },
            { name: 'Pedido', value: `\`${order.id}\`` },
          ],
          timestamp: new Date(order.paidAt).toISOString(),
        }],
      }),
    });
    order.notified = true;
    save();
  } catch (err) {
    console.error('Discord (tentarei de novo):', err.message);
  } finally {
    notifying.delete(order.id);
  }
}

/* ---------- Confirmação de pagamento ----------
   O pedido só vira "pago" depois de consultar a própria MisticPay.
   Assim, ninguém consegue falsificar um aviso de pagamento. */
const checking = new Set();
async function confirmPayment(order) {
  if (order.status !== 'pending' || checking.has(order.id) || Date.now() - order.checkedAt < 5000) return;
  checking.add(order.id);
  order.checkedAt = Date.now();
  try {
    let result;
    try {
      result = await misticpay('check', { transactionId: String(order.gatewayId) });
    } catch {
      result = await misticpay('check', { transactionId: order.id });
    }
    const state = result.transaction?.transactionState;
    if (state === 'COMPLETO') {
      order.status = 'paid';
      order.paidAt = Date.now();
      save();
      await notifyDiscord(order);
    } else if (state === 'FALHA' || state === 'CANCELADO') {
      order.status = 'failed';
      save();
    }
  } catch (err) {
    console.error('MisticPay (consulta):', err.message);
  } finally {
    checking.delete(order.id);
  }
}

// Confere pedidos mesmo se o cliente fechar a página ou o webhook falhar.
setInterval(async () => {
  for (const order of Object.values(orders)) {
    const age = Date.now() - order.createdAt;
    if (order.status === 'paid') await notifyDiscord(order);
    else if (order.status === 'pending' && age < 48 * 3600e3) {
      const wait = age < 3600e3 ? 20e3 : 10 * 60e3;
      if (Date.now() - order.checkedAt >= wait) await confirmPayment(order);
    }
  }
}, 15000);

/* ---------- Validações e limite de requisições ---------- */
function validCpf(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  return [9, 10].every((len) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(cpf[i]) * (len + 1 - i);
    return ((sum * 10) % 11) % 10 === Number(cpf[len]);
  });
}

const hits = new Map();
function limit(req, bucket, max) {
  const forwarded = env.TRUST_PROXY === 'true' && req.headers['x-forwarded-for'];
  const ip = forwarded ? forwarded.split(',').at(-1).trim() : req.socket.remoteAddress;
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < 10 * 60e3);
  if (recent.length >= max) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  hits.set(key, [...recent, now]);
}
setInterval(() => hits.clear(), 3600e3);

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10000) throw new HttpError(413, 'Requisição grande demais.');
  }
  try {
    const body = JSON.parse(raw);
    if (body && typeof body === 'object') return body;
  } catch { /* cai no erro abaixo */ }
  throw new HttpError(400, 'Dados inválidos.');
}

/* ---------- Rotas da API ---------- */
async function createOrder(req) {
  limit(req, 'order', 8);
  const body = await readBody(req);
  const { userId, quantity, priority } = body;
  const payerName = String(body.name || '').trim().replace(/\s+/g, ' ');
  const cpf = String(body.cpf || '').replace(/\D/g, '');

  if (!Number.isSafeInteger(userId) || userId <= 0) throw new HttpError(400, 'Confirme sua conta do Roblox novamente.');
  if (!Number.isInteger(quantity) || quantity < PRICING.min || quantity > PRICING.max)
    throw new HttpError(400, `Escolha entre ${PRICING.min} e ${PRICING.max} Robux.`);
  if (payerName.length < 5 || payerName.length > 100 || !payerName.includes(' '))
    throw new HttpError(400, 'Digite o nome completo de quem vai pagar.');
  if (!validCpf(cpf)) throw new HttpError(400, 'CPF inválido. Confira os números.');

  const user = await requestJson(`https://users.roblox.com/v1/users/${userId}`);
  const id = 'ped' + randomBytes(16).toString('hex');
  const total = priceCents(quantity, priority === true);

  const publicUrl = (env.PUBLIC_URL || '').replace(/\/$/, '');
  const charge = await misticpay('create', {
    amount: total / 100,
    payerName,
    payerDocument: cpf, // enviado à MisticPay e não é salvo aqui
    transactionId: id,
    description: `${quantity} Robux para ${user.name}`,
    ...(publicUrl.startsWith('https://') && {
      projectWebhook: `${publicUrl}/api/webhooks/misticpay?token=${encodeURIComponent(env.WEBHOOK_TOKEN)}`,
    }),
  });
  const data = charge.data;
  if (!data?.copyPaste) throw new Error('MisticPay não devolveu o código Pix.');

  orders[id] = {
    id, gatewayId: data.transactionId ?? id, status: 'pending', robloxId: userId, robloxName: user.name,
    quantity, priority: priority === true, total, createdAt: Date.now(), checkedAt: Date.now(), notified: false,
  };
  save();

  let qrImage = data.qrcodeUrl || null;
  if (data.qrCodeBase64)
    qrImage = data.qrCodeBase64.startsWith('data:') ? data.qrCodeBase64 : `data:image/png;base64,${data.qrCodeBase64}`;
  return { orderId: id, total, copyPaste: data.copyPaste, qrImage };
}

async function handleWebhook(req, url) {
  const given = Buffer.from(url.searchParams.get('token') || '');
  const expected = Buffer.from(env.WEBHOOK_TOKEN);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'Não autorizado.');
  const { transactionId, clientTransactionId } = await readBody(req);
  const order = Object.values(orders).find(
    (o) => String(o.gatewayId) === String(transactionId) || o.id === transactionId || o.id === clientTransactionId
  );
  if (order) {
    order.checkedAt = 0;
    await confirmPayment(order);
  }
  return { ok: true };
}

async function api(req, url) {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/api/config')
    return { storeName: env.STORE_NAME || 'Pixel Store', ...PRICING };

  if (req.method === 'GET' && pathname === '/api/roblox') {
    limit(req, 'user', 30);
    const username = (url.searchParams.get('username') || '').trim().replace(/^@/, '');
    if (!/^\w{3,20}$/.test(username)) throw new HttpError(400, 'O usuário tem de 3 a 20 letras, números ou _.');
    const user = await findRobloxUser(username);
    if (!user) throw new HttpError(404, 'Não encontramos esse usuário. Confira como está escrito.');
    return user;
  }

  if (req.method === 'POST' && pathname === '/api/orders') return createOrder(req);

  const match = pathname.match(/^\/api\/orders\/(ped[0-9a-f]{32})$/);
  if (req.method === 'GET' && match) {
    const order = orders[match[1]];
    if (!order) throw new HttpError(404, 'Pedido não encontrado.');
    await confirmPayment(order);
    return { status: order.status };
  }

  if (req.method === 'POST' && pathname === '/api/webhooks/misticpay') return handleWebhook(req, url);
  throw new HttpError(404, 'Não encontrado.');
}

/* ---------- Servidor ---------- */
const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
};

createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'");
  const send = (status, type, content) => {
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
    res.end(content);
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return send(200, 'application/json', JSON.stringify(await api(req, url)));
    const file = Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
    if (!file) return send(404, 'text/plain', 'Página não encontrada');
    send(200, file[1], await readFile(join(ROOT, 'public', file[0])));
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err.message);
    send(err.status || 502, 'application/json',
      JSON.stringify({ error: err instanceof HttpError ? err.message : 'Algo falhou do nosso lado. Tente de novo em instantes.' }));
  }
}).listen(Number(env.PORT) || 3000, () => console.log(`Loja no ar em http://localhost:${Number(env.PORT) || 3000}`));
