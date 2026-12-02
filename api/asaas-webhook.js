// Recebe o aviso automático da Asaas quando um pagamento é confirmado
// e libera o restaurante correspondente no Supabase (plano_ativo = true).
import webpush from 'web-push';
import { reportarErro } from './_sentry.js';
import { ativarCompletoPago } from './_trocar-plano.js';

const SUPABASE_URL = 'https://qdyhmtccahlqscvrckpx.supabase.co';

// Descobre de qual restaurante é o pagamento. Pagamentos de assinatura criados pelo Checkout
// podem vir sem externalReference; nesse caso olhamos a assinatura e depois o cliente no Asaas.
async function descobrirRestauranteId(pagamento) {
  if (!pagamento) return null;
  if (pagamento.externalReference) return pagamento.externalReference;
  const headers = { 'access_token': process.env.ASAAS_API_KEY };
  try {
    if (pagamento.subscription) {
      const r = await fetch(`https://api.asaas.com/v3/subscriptions/${pagamento.subscription}`, { headers });
      const d = await r.json();
      if (d && d.externalReference) return d.externalReference;
    }
    if (pagamento.customer) {
      const r = await fetch(`https://api.asaas.com/v3/customers/${pagamento.customer}`, { headers });
      const d = await r.json();
      if (d && d.externalReference) return d.externalReference;
    }
  } catch (e) {}
  return null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).end();
  }

  try {
    // Confere se o aviso realmente veio da Asaas (token combinado nas duas pontas)
    const tokenRecebido = req.headers['asaas-access-token'];
    if (!tokenRecebido || tokenRecebido !== process.env.ASAAS_WEBHOOK_TOKEN) {
      return res.status(401).json({ error: 'Token inválido' });
    }

    const evento = req.body || {};
    const tipo = evento.event;
    const pagamento = evento.payment;

    // Cobrança avulsa da "diferença do plano Completo": não é a assinatura, então não mexe em plano_ativo.
    // Quando é paga, liga o Completo e acerta o valor da assinatura.
    if (pagamento && !pagamento.subscription && /Diferen[cç]a/i.test(pagamento.description || '')) {
      if ((tipo === 'PAYMENT_CONFIRMED' || tipo === 'PAYMENT_RECEIVED') && /^upgrade:/.test(pagamento.externalReference || '')) {
        await ativarCompletoPago(pagamento.externalReference.slice(8));
      }
      return res.status(200).json({ received: true, ignorado: 'diferenca-de-plano' });
    }

    const eventosQueLiberam = ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'];
    const eventosQueCancelam = ['PAYMENT_OVERDUE', 'PAYMENT_DELETED', 'PAYMENT_REFUNDED'];

    const restauranteIdEvento = (eventosQueLiberam.includes(tipo) || eventosQueCancelam.includes(tipo))
      ? await descobrirRestauranteId(pagamento) : null;

    if (eventosQueLiberam.includes(tipo) && restauranteIdEvento) {
      const restauranteId = restauranteIdEvento;

      const svcHeadersLeitura = {
        'apikey': process.env.SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`
      };
      const buscaResp = await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}&select=plano_tipo,plano_painel_proximo`, { headers: svcHeadersLeitura });
      const buscaData = await buscaResp.json();
      const planoTipo = Array.isArray(buscaData) && buscaData[0] ? buscaData[0].plano_tipo : null;
      const painelProximo = Array.isArray(buscaData) && buscaData[0] ? buscaData[0].plano_painel_proximo : null;
      const diasCiclo = planoTipo === 'anual' ? 365 : 30;
      const proximaCobranca = new Date(Date.now() + diasCiclo * 24 * 60 * 60 * 1000).toISOString();

      const resp = await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify(Object.assign({ plano_ativo: true, proxima_cobranca: proximaCobranca },
          // Mudança de plano combinada (ex.: voltar ao Simples) passa a valer a partir deste pagamento
          (painelProximo === 'simples' || painelProximo === 'completo') ? { plano_painel: painelProximo, plano_painel_proximo: null } : {}))
      });

      if (!resp.ok) {
        const errText = await resp.text();
        return res.status(500).json({ error: 'Erro ao atualizar restaurante no Supabase', detalhe: errText });
      }

      // Registra no histórico, pra alimentar os relatórios de crescimento
      await fetch(`${SUPABASE_URL}/rest/v1/eventos_plano`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ restaurante_id: restauranteId, evento: 'ativado' })
      }).catch(() => {});
    }

    if (eventosQueCancelam.includes(tipo) && restauranteIdEvento) {
      const restauranteId = restauranteIdEvento;

      // Excluir uma cobrança que ainda estava PENDENTE (ninguém pagou) não é cancelamento de assinante:
      // é só limpeza. Não muda nada e não manda aviso.
      const nuncaFoiPaga = !pagamento || (!pagamento.paymentDate && !pagamento.confirmedDate && !pagamento.clientPaymentDate
        && ['PENDING', 'OVERDUE', 'AWAITING_RISK_ANALYSIS', undefined, null, ''].includes(pagamento.status));
      if (tipo === 'PAYMENT_DELETED' && nuncaFoiPaga) {
        return res.status(200).json({ received: true, ignorado: 'cobranca-pendente-excluida' });
      }

      // Só trata como cancelamento quem JÁ PAGOU de verdade: plano ativo agora, ou pagamento confirmado no passado
      // (registro 'ativado' no histórico). Uma data de próxima cobrança sozinha NÃO prova pagamento.
      let jaPagou = true; // se não conseguir conferir, mantém o comportamento antigo
      try {
        const svcH = { 'apikey': process.env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}` };
        const confResp = await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}&select=plano_ativo`, { headers: svcH });
        const confData = await confResp.json();
        const histResp = await fetch(`${SUPABASE_URL}/rest/v1/eventos_plano?restaurante_id=eq.${restauranteId}&evento=eq.ativado&select=restaurante_id&limit=1`, { headers: svcH });
        const histData = await histResp.json();
        if (confResp.ok && histResp.ok && Array.isArray(confData) && confData[0] && Array.isArray(histData)) {
          jaPagou = confData[0].plano_ativo === true || histData.length > 0;
        }
      } catch (e) {}
      if (!jaPagou) {
        return res.status(200).json({ received: true, ignorado: 'cobranca-de-quem-nunca-pagou' });
      }

      await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ plano_ativo: false })
      }).catch(() => {});

      await fetch(`${SUPABASE_URL}/rest/v1/eventos_plano`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ restaurante_id: restauranteId, evento: 'cancelado' })
      }).catch(() => {});

      // Avisa o Super Admin que um assinante cancelou
      if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        try {
          const svcHeaders = { 'apikey': process.env.SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}` };
          const restResp = await fetch(`${SUPABASE_URL}/rest/v1/restaurantes?id=eq.${restauranteId}&select=nome`, { headers: svcHeaders });
          const restData = await restResp.json();
          const nomeLoja = Array.isArray(restData) && restData[0] ? restData[0].nome : 'uma loja';

          webpush.setVapidDetails('mailto:contato@servidelivery.com.br', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
          const inscResp = await fetch(`${SUPABASE_URL}/rest/v1/admin_push_subscriptions?select=id,subscription`, { headers: svcHeaders });
          const inscricoes = await inscResp.json();
          const payload = JSON.stringify({ titulo: '⚠️ Assinante cancelou', corpo: `${nomeLoja} deixou de ser assinante (${tipo}).`, url: '/painel' });
          for (const insc of (Array.isArray(inscricoes) ? inscricoes : [])) {
            webpush.sendNotification(insc.subscription, payload).catch(() => {});
          }
        } catch (e) {}
      }
    }

    return res.status(200).json({ received: true });
  } catch (e) {
    await reportarErro(e, 'asaas-webhook');
    return res.status(500).json({ error: 'Erro interno', detalhe: e.message });
  }
}
