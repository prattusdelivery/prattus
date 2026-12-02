import { reportarErro } from './_sentry.js';
import { calcularPreco } from './_precos.js';
import { trocarPlano } from './_trocar-plano.js';
// Cria (ou reaproveita) um cliente na Asaas e gera uma assinatura recorrente,
// devolvendo o link de pagamento (checkoutUrl) pro restaurante pagar.
async function pagarPendente(req, res) {
  try {
    const { restauranteId } = req.body || {};
    if (!restauranteId) return res.status(400).json({ error: 'Dados incompletos' });
    const KEY = process.env.ASAAS_API_KEY;
    const BASE = 'https://api.asaas.com/v3';
    if (!KEY) return res.status(500).json({ error: 'Chave da Asaas não configurada no servidor' });
    const H = { 'access_token': KEY };
    const cResp = await fetch(`${BASE}/customers?externalReference=${encodeURIComponent(restauranteId)}&limit=10`, { headers: H });
    const cData = await cResp.json();
    if (!cResp.ok) return res.status(500).json({ error: 'Erro ao consultar o Asaas' });
    const achados = [];
    for (const c of (cData && cData.data ? cData.data : []).filter(x => !x.deleted)) {
      for (const st of ['PENDING', 'OVERDUE']) {
        const r = await fetch(`${BASE}/payments?customer=${c.id}&status=${st}&limit=20`, { headers: H });
        const d = await r.json();
        for (const p of (d && d.data ? d.data : [])) { if (p.subscription && !p.deleted && p.invoiceUrl) achados.push(p); }
      }
    }
    if (!achados.length) return res.status(200).json({ ok: false, semPendente: true });
    achados.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
    const p = achados[0];
    let pix = null;
    if (p.billingType === 'PIX') {
      try {
        const qrResp = await fetch(`${BASE}/payments/${p.id}/pixQrCode`, { headers: H });
        const qr = await qrResp.json();
        if (qrResp.ok && qr && qr.payload && qr.encodedImage) pix = { payload: qr.payload, imagem: qr.encodedImage, valor: p.value, vencimento: p.dueDate || null };
      } catch (e) { pix = null; }
    }
    return res.status(200).json({ ok: true, checkoutUrl: p.invoiceUrl, forma: p.billingType, valor: p.value, vencimento: p.dueDate || null, pix });
  } catch (e) {
    await reportarErro(e, 'criar-cobranca-pagar-pendente');
    return res.status(500).json({ error: 'Erro interno' });
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido', versao: 'cartao-v2' });
  }

  // "Pagar agora" do aviso de último dia: acha a cobrança pendente da loja no Asaas (não cria nada novo)
  if (req.body && req.body.acao === 'pagar_pendente') {
    return pagarPendente(req, res);
  }

  // Troca de plano (Simples/Completo) usa esta mesma função para não passar do limite de funções da Vercel
  if (req.body && req.body.acao === 'trocar_plano') {
    return trocarPlano(req, res);
  }

  try {
    const { restauranteId, nome, email, plano, cpfCnpj, metodo } = req.body || {};

    if (!restauranteId || !nome || !email || !plano || !cpfCnpj) {
      return res.status(400).json({ error: 'Dados incompletos (restauranteId, nome, email, cpfCnpj e plano são obrigatórios)' });
    }

    // Teste sem efeito: mostra por qual caminho o pedido passaria (não cria nada na Asaas)
    if (req.body && req.body.teste === 'seco') {
      return res.status(200).json({ teste: true, caminho: ['cartao','pix','pix_so','boleto'].includes(metodo) ? metodo : 'bloqueado', metodoRecebido: metodo || null });
    }

    // Formas: cartao = só cartão; pix_so = só Pix; boleto = só boleto; pix = (tela antiga) cliente escolhe Pix ou boleto.
    // Trava de segurança: o pedido precisa dizer se é cartão ou Pix/boleto. Sem isso, não cria nada
    // (evita gerar boleto sem o cliente escolher boleto).
    if (!['cartao', 'pix', 'pix_so', 'boleto'].includes(metodo)) {
      return res.status(400).json({ error: 'Página desatualizada. Aperte Ctrl + F5 e tente de novo.', metodoRecebido: metodo || null });
    }

    // O valor vem do servidor (plano do painel da loja + preço travado das lojas antigas), nunca do navegador
    const SUPABASE_URL = 'https://qdyhmtccahlqscvrckpx.supabase.co';
    if (!process.env.SUPABASE_SERVICE_KEY) {
      return res.status(500).json({ error: 'Chave de serviço não configurada no servidor' });
    }
    const restResp = await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${encodeURIComponent(restauranteId)}&select=plano_painel,preco_mensal_travado,comandas_ativas,plano_ativo,slug`, {
      headers: { 'apikey': process.env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}` }
    });
    const restData = await restResp.json();
    if (!restResp.ok || !Array.isArray(restData) || !restData[0]) {
      return res.status(404).json({ error: 'Restaurante não encontrado' });
    }
    const preco = calcularPreco(restData[0], plano);
    const valor = preco.valor;

    // Teste sem efeito: mostra o valor que seria cobrado (não cria nada na Asaas)
    if (req.body && req.body.teste === 'preco') {
      return res.status(200).json({ teste: true, painel: preco.painel, travado: preco.travado, mensal: preco.mensal, anual: preco.anual, valor });
    }
    const ciclo = plano === 'anual' ? 'YEARLY' : 'MONTHLY';

    const ASAAS_KEY = process.env.ASAAS_API_KEY;
    const ASAAS_BASE = 'https://api.asaas.com/v3';

    if (!ASAAS_KEY) {
      return res.status(500).json({ error: 'Chave da Asaas não configurada no servidor' });
    }

    // 1. Cria o cliente na Asaas (se já existir com esse e-mail, a Asaas retorna o mesmo)
    const custResp = await fetch(`${ASAAS_BASE}/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_KEY },
      body: JSON.stringify({ name: nome, email, cpfCnpj, externalReference: restauranteId })
    });
    const custData = await custResp.json();
    if (!custResp.ok) {
      return res.status(500).json({ error: 'Erro ao criar cliente na Asaas', detalhe: custData });
    }
    const customerId = custData.id;

    // Garante que o CPF/CNPJ está salvo no cliente, mesmo se ele já existia antes (ex: e-mail repetido)
    if (custData.cpfCnpj !== cpfCnpj) {
      const updResp = await fetch(`${ASAAS_BASE}/customers/${customerId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_KEY },
        body: JSON.stringify({ cpfCnpj })
      });
      if (!updResp.ok) {
        const updData = await updResp.json();
        return res.status(500).json({ error: 'Erro ao atualizar CPF/CNPJ do cliente na Asaas', detalhe: updData });
      }
    }

    // NÃO ACUMULAR PENDÊNCIAS: se a loja ainda NUNCA pagou, reaproveita a cobrança pendente igual (mesma forma e valor)
    // e cancela as pendentes antigas diferentes. Quem já pagou alguma vez (ou tem plano ativo) não é mexido.
    // Por enquanto só na loja Demo (depois liberado para todas).
    let subData = null, paysData = null;
    const reusoLiberado = restData[0].slug === 'servidelivery-demo' && restData[0].plano_ativo !== true;
    if (reusoLiberado) {
      try {
        const H = { 'access_token': ASAAS_KEY };
        const listResp = await fetch(`${ASAAS_BASE}/payments?customer=${customerId}&limit=100`, { headers: H });
        const lista = await listResp.json();
        const todos = Array.isArray(lista && lista.data) ? lista.data : [];
        const jaPagouAlgumaVez = todos.some(p => ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(p.status));
        if (listResp.ok && !jaPagouAlgumaVez) {
          const tipoAsaas = ({ cartao: 'CREDIT_CARD', pix_so: 'PIX', boleto: 'BOLETO' })[metodo] || 'UNDEFINED';
          const hojeIso = new Date().toISOString().split('T')[0];
          const pendentes = todos.filter(p => p.subscription && !p.deleted && (p.status === 'PENDING' || p.status === 'OVERDUE'));
          const igual = pendentes.find(p => p.status === 'PENDING' && p.billingType === tipoAsaas && Number(p.value) === Number(valor) && (!p.dueDate || p.dueDate >= hojeIso));
          const apagar = new Set(pendentes.filter(p => !igual || p.subscription !== igual.subscription).map(p => p.subscription));
          for (const subId of apagar) {
            await fetch(`${ASAAS_BASE}/subscriptions/${subId}`, { method: 'DELETE', headers: H }).catch(() => {});
          }
          if (igual) { subData = { id: igual.subscription }; paysData = { data: [igual] }; }
        }
      } catch (e) { subData = null; paysData = null; }
    }

    if (!subData) {
    // CARTÃO AUTOMÁTICO: assinatura com forma de pagamento = cartão de crédito.
    // A fatura só aceita cartão (nada de boleto/Pix). O cartão é digitado 1 vez na página do Asaas
    // e as próximas cobranças saem sozinhas no mesmo cartão. O cartão nunca passa pelo nosso servidor.
    // 2. Cria a assinatura recorrente (mensal ou anual)
    const hoje = new Date().toISOString().split('T')[0];
    const subResp = await fetch(`${ASAAS_BASE}/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_KEY },
      body: JSON.stringify({
        customer: customerId,
        billingType: ({ cartao: 'CREDIT_CARD', pix_so: 'PIX', boleto: 'BOLETO' })[metodo] || 'UNDEFINED', // pix (tela antiga) = cliente escolhe Pix ou boleto
        value: valor,
        nextDueDate: hoje,
        cycle: ciclo,
        description: 'Assinatura ServiDelivery - ' + nome,
        externalReference: restauranteId
      })
    });
    subData = await subResp.json();
    if (!subResp.ok) {
      const msgForma = metodo === 'pix_so' ? 'Não foi possível gerar o Pix agora. Tente o boleto ou o cartão, ou fale com o suporte.' : 'Erro ao criar assinatura na Asaas';
      return res.status(500).json({ error: msgForma, detalhe: subData });
    }

    // 3. Busca a primeira cobrança gerada pra pegar o link de pagamento
    const paysResp = await fetch(`${ASAAS_BASE}/payments?subscription=${subData.id}`, {
      headers: { 'access_token': ASAAS_KEY }
    });
    paysData = await paysResp.json();
    }
    const checkoutUrl = paysData?.data?.[0]?.invoiceUrl || null;

    // Pix só: pede o QR Code ao Asaas pra mostrarmos já no topo da nossa tela (sem o cliente rolar a página).
    // Se der qualquer problema aqui, segue sem isso e o sistema abre a página do Asaas como antes.
    let pix = null;
    if (metodo === 'pix_so' && paysData?.data?.[0]?.id) {
      try {
        const qrResp = await fetch(`${ASAAS_BASE}/payments/${paysData.data[0].id}/pixQrCode`, { headers: { 'access_token': ASAAS_KEY } });
        const qr = await qrResp.json();
        if (qrResp.ok && qr && qr.payload && qr.encodedImage) {
          pix = { payload: qr.payload, imagem: qr.encodedImage, valor: paysData.data[0].value, vencimento: paysData.data[0].dueDate || null };
        }
      } catch (e) { pix = null; }
    }

    if (!checkoutUrl) {
      return res.status(500).json({ error: 'Assinatura criada, mas não foi possível obter o link de pagamento' });
    }

    // 4. Guarda no restaurante qual plano ele escolheu (mensal/anual), pra calcular o MRR certinho depois
    if (process.env.SUPABASE_SERVICE_KEY) {
      await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ plano_tipo: plano })
      }).catch(() => {}); // não trava o fluxo de pagamento se isso falhar
    }

    return res.status(200).json({ ok: true, checkoutUrl, subscriptionId: subData.id, pix });
  } catch (e) {
    await reportarErro(e, 'criar-cobranca');
    return res.status(500).json({ error: 'Erro interno', detalhe: e.message });
  }
}
