# Loja de Robux com Pix

Precisa do Node.js 20.12 ou mais novo. Não há dependências para instalar.

## Como rodar

1. Copie `.env.example` para `.env` e preencha.
2. Rode `npm start`.
3. Abra http://localhost:3000

## Chaves

- **MisticPay:** painel > API > Chaves de Acesso. Marque TRANSACTION_CREATE e TRANSACTION_READ.
  Não marque permissão de saque.
- **Discord:** canal > Editar > Integrações > Webhooks > Novo webhook > Copiar URL.
- **WEBHOOK_TOKEN:** gere com `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`

## Antes de vender

- Faça uma compra real de teste (você pode baixar `min` e `per1000` em `server.js`
  por alguns minutos) e confira: QR Code aparece, tela muda para "aprovado" e o
  Discord recebe a mensagem. A integração foi testada apenas com respostas simuladas.
- Publique em um servidor que fique sempre ligado e tenha disco persistente
  (VPS, ou Render/Railway com volume). Hospedagem só de arquivos (Netlify estático,
  GitHub Pages) e funções serverless não servem. Os pedidos ficam em `data/orders.json`.
- Use HTTPS e coloque o endereço em `PUBLIC_URL`.

## Onde mudar

- Preços e limites: `PRICING` no `server.js` (o texto da página inicial em
  `public/index.html` também cita o preço).
- Nome da loja: `STORE_NAME` no `.env`.
- Cores: início do `public/style.css`.

## Como o pagamento é confirmado

O servidor consulta a MisticPay antes de marcar um pedido como pago. O aviso (webhook)
serve só para acelerar, e há uma conferência periódica caso ele não chegue.

## Aviso

Os termos de uso da Roblox não permitem a venda de Robux por terceiros. Há risco de
punição ou banimento das contas envolvidas, inclusive a do cliente.
