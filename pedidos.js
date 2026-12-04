// ===== MÓDULO PEDIDOS E COMANDAS =====
// Extraído de prattus.html pra deixar o arquivo principal menor. Pedidos e Comandas
// compartilham muita lógica (mesmo card, mesmos botões de status), por isso vieram juntos.
// Usa as mesmas variáveis globais do arquivo principal (db, restauranteAtual, esc, toast,
// abrirModal, fecharModal, comandaAtual, modoComandaAtivo, paginaAtual).

// ===== MODO COMANDA (garçom) =====
async function carregarModoComanda(comandaId) {
  const { data: codigo, error } = await db.from('codigos_comanda').select('*').eq('id', comandaId).maybeSingle();
  if (error || !codigo) {
    alert('Código de comanda não encontrado ou inválido.');
    return;
  }
  if (codigo.restaurante_id !== restauranteAtual.id) {
    alert('Esse código de comanda não pertence a esse restaurante.');
    return;
  }

  let historicoId = null;
  if (codigo.status !== 'em_uso') {
    // Comanda nova. Aqui (e só aqui) dá pra "Pular" o número da mesa — serve pro restaurante
    // por peso: a atendente da balança lança o prato e o garçom informa a mesa depois.
    // Aberta pelo mapa de mesas: a mesa já foi escolhida, não pergunta de novo
    const mesaDoMapa = (typeof mapaMesaPreDefinida === 'function') ? mapaMesaPreDefinida(codigo) : null;
    const resp = mesaDoMapa ? { mesa: mesaDoMapa } : await perguntarMesaComanda({ titulo: 'Código livre! Qual o número da mesa?', podePular: true });
    if (!resp) return;
    const mesaNova = resp.pular ? null : resp.mesa;
    const abertaEm = new Date().toISOString();
    const { error: erroAbrir } = await db.from('codigos_comanda').update({
      status: 'em_uso', mesa: mesaNova, aberta_em: abertaEm
    }).eq('id', comandaId);
    if (erroAbrir) { alert('Erro ao abrir a comanda. Tente de novo.'); return; }
    codigo.mesa = mesaNova;
    codigo.aberta_em = abertaEm;

    // Guarda um registro permanente dessa abertura — sobrevive mesmo depois da mesa fechar,
    // pra contar corretamente quantas comandas foram abertas por dia/mês
    const { data: historico } = await db.from('comandas_historico').insert({
      restaurante_id: restauranteAtual.id, codigo_comanda_id: codigo.id, mesa: codigo.mesa
    }).select().single();
    historicoId = historico?.id || null;
  } else {
    // Mesa já estava aberta (garçom voltou pra adicionar mais itens) — reaproveita o
    // registro de histórico já criado, não cria um novo
    const { data: historicoExistente } = await db.from('comandas_historico')
      .select('id').eq('codigo_comanda_id', codigo.id).is('fechada_em', null)
      .order('aberta_em', {ascending: false}).limit(1).maybeSingle();
    historicoId = historicoExistente?.id || null;

    // Comanda aberta SEM mesa (veio da balança): a pergunta da mesa abre sempre, sem "Pular",
    // até alguém informar. Exceções: se ainda não tem nenhum pedido (ainda está na balança),
    // pode pular de novo; e o gerente/caixa pode seguir sem mesa só pra fechar a conta.
    if (!codigo.mesa) {
      let semPedidos = true;
      try {
        const { count } = await db.from('pedidos').select('id', { count: 'exact', head: true })
          .eq('codigo_comanda_id', codigo.id).neq('status', 'cancelado').gte('criado_em', codigo.aberta_em || '1970-01-01');
        semPedidos = (count || 0) === 0;
      } catch (e) {}
      const resp = await perguntarMesaComanda({
        titulo: 'Essa comanda ainda está sem mesa. Qual o número da mesa?',
        podePular: semPedidos,
        podeSeguirSemMesa: !semPedidos && meuPapel !== 'garcom'
      });
      if (!resp) return;
      if (resp.mesa) {
        const ok = await informarMesaDaComanda(codigo, resp.mesa, historicoId);
        if (!ok) return;
        codigo.mesa = resp.mesa;
      }
    }
  }

  comandaAtual = { id: codigo.id, mesa: codigo.mesa, historicoId, abertaEm: codigo.aberta_em || null, totalFechamento: null };
  modoComandaAtivo = true;
  carrinho = [];

  const [{ data: rest }, { data: itens }, { data: cats }, { data: etiquetasData }] = await Promise.all([
    db.from('restaurantes').select('*').eq('id', restauranteAtual.id).single(),
    db.from('itens').select('*').eq('restaurante_id', restauranteAtual.id).is('excluido_em', null).order('nome'),
    db.from('categorias').select('*').eq('restaurante_id', restauranteAtual.id).is('excluido_em', null).order('ordem'),
    db.from('etiquetas').select('*').eq('restaurante_id', restauranteAtual.id)
  ]);

  restPublico = rest;
  todosItensPublico = itens || [];
  categorias = cats || [];
  etiquetasCache = etiquetasData || [];

  document.getElementById('pub-rest-nome').textContent = textoMesa(codigo.mesa);
  document.getElementById('pub-rest-sub').textContent = '📋 Comanda do garçom';
  const infoBar = document.getElementById('pub-info-bar');
  if (infoBar) infoBar.innerHTML = `
    <button onclick="sairModoComanda()" style="background:rgba(255,255,255,0.2);border:none;color:#fff;padding:5px 12px;border-radius:20px;font-size:12px;cursor:pointer;">← Voltar pro painel</button>
    ${typeof mapaTrocaBotaoHtml === 'function' ? mapaTrocaBotaoHtml() : ''}
  `;
  const fechado = document.getElementById('pub-fechado');
  if (fechado) fechado.style.display = 'none';
  const rodapePriv = document.getElementById('pub-rodape-privacidade');
  if (rodapePriv) rodapePriv.style.display = 'none';

  const catsEl = document.getElementById('pub-cats');
  catsEl.innerHTML = `<div class="pub-cat ativo" onclick="filtrarCat('todas',this)">Todos</div>` +
    (cats||[]).map(c => `<div class="pub-cat" onclick="filtrarCat('${c.id}',this)">${esc(c.nome)}</div>`).join('');
  renderItensPublico(itens||[]);

  const rankingWrap = document.getElementById('pub-ranking-wrap');
  if (rankingWrap) {
    if (meuPapel === 'garcom') {
      // Garçom / atendente da balança: botões do prato por peso e do Livre
      const precoLivre = parseFloat(rest?.comanda_livre_preco) || 0;
      rankingWrap.innerHTML = `
        <div style="display:flex;gap:8px;flex-wrap:wrap;padding:10px 16px;">
          <button onclick="adicionarPratoPorPeso()" style="flex:1;min-width:140px;background:var(--laranja);color:#fff;border:none;border-radius:12px;padding:12px;font-size:14px;font-weight:700;cursor:pointer;">⚖️ Prato por peso</button>
          <button onclick="adicionarPratoLivre()" style="flex:1;min-width:140px;background:#0F6E56;color:#fff;border:none;border-radius:12px;padding:12px;font-size:14px;font-weight:700;cursor:pointer;">♾️ Livre${precoLivre ? ' — R$ ' + precoLivre.toFixed(2).replace('.', ',') : ''}</button>
        </div>${outroItemAtivo(rest) ? outroItemBotaoHtml() : ''}`;
    } else {
      // Caixa / dono: botão grande pra fechar a conta
      rankingWrap.innerHTML = `${outroItemAtivo(rest) ? outroItemBotaoHtml() : ''}
        <div style="padding:10px 16px;">
          <button onclick="abrirFechamentoComanda()" style="width:100%;background:#0F6E56;color:#fff;border:none;border-radius:14px;padding:18px;font-size:19px;font-weight:800;cursor:pointer;letter-spacing:.3px;box-shadow:0 3px 10px rgba(0,0,0,.2);">💰 FECHAR CONTA</button>
        </div>`;
    }
  }

  mostrarTela('cliente');
  atualizarCarrinho();
  toast(`Comanda aberta — ${textoMesa(codigo.mesa)}`, 'ok');
}

// Abre a comanda sem recarregar a página (recarregar fazia o garçom passar pela tela de login antes de entrar).
// Vale para todas as lojas.
async function abrirComandaSemRecarregar(id) {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('comanda', id);
    window.history.replaceState({}, '', url.pathname + url.search);
    await carregarModoComanda(id);
  } catch (e) {
    console.error(e);
    toast('Não consegui abrir a mesa. Tente de novo.', 'erro');
  }
  if (!modoComandaAtivo) {
    const u = new URL(window.location.href);
    u.searchParams.delete('comanda');
    window.history.replaceState({}, '', u.pathname + u.search);
  }
}

// ===== COMANDA SEM MESA / PRATO POR PESO / LIVRE =====
function textoMesa(mesa) {
  return mesa ? `Mesa ${mesa}` : 'Sem mesa';
}

// Janelinha que pergunta o número da mesa. Devolve: {mesa:'12'}, {pular:true}, {semMesa:true} ou null (cancelou).
function perguntarMesaComanda({ titulo, podePular, podeSeguirSemMesa }) {
  return new Promise(resolve => {
    const fundo = document.createElement('div');
    fundo.className = 'modal-overlay aberto';
    fundo.style.zIndex = '9999';
    fundo.innerHTML = `
      <div class="modal" style="max-width:400px;">
        <div class="modal-titulo" style="margin-bottom:14px;">${esc(titulo)}</div>
        <input type="text" id="mesa-comanda-input" name="mesa_comanda_numero" placeholder="Número da mesa" autocomplete="off" style="width:100%;font-size:20px;text-align:center;padding:12px;margin-bottom:14px;">
        <button id="mesa-comanda-ok" style="width:100%;background:var(--laranja);color:#fff;border:none;border-radius:10px;padding:13px;font-size:15px;font-weight:700;cursor:pointer;margin-bottom:8px;">✅ Confirmar mesa</button>
        ${podePular ? `<button id="mesa-comanda-pular" style="width:100%;background:#fff;color:var(--laranja);border:2px solid var(--laranja);border-radius:10px;padding:12px;font-size:14px;font-weight:700;cursor:pointer;margin-bottom:8px;">⏭️ Pular (a mesa será informada depois)</button>` : ''}
        ${podeSeguirSemMesa ? `<button id="mesa-comanda-sem" style="width:100%;background:#fff;color:#444;border:1px solid #ccc;border-radius:10px;padding:12px;font-size:14px;cursor:pointer;margin-bottom:8px;">Seguir sem mesa (só pra fechar a conta)</button>` : ''}
        <button id="mesa-comanda-cancela" style="width:100%;background:none;color:#888;border:none;padding:10px;font-size:13px;cursor:pointer;">Cancelar</button>
      </div>`;
    document.body.appendChild(fundo);
    window.__aguardandoUsuario = true;
    const campo = fundo.querySelector('#mesa-comanda-input');
    setTimeout(() => campo.focus(), 50);
    const fechar = (valor) => { window.__aguardandoUsuario = false; fundo.remove(); resolve(valor); };
    const confirmar = () => {
      const m = campo.value.trim();
      if (!m) { campo.style.border = '2px solid #C00000'; campo.focus(); return; }
      fechar({ mesa: m });
    };
    fundo.querySelector('#mesa-comanda-ok').onclick = confirmar;
    campo.addEventListener('keydown', e => { if (e.key === 'Enter') confirmar(); });
    fundo.querySelector('#mesa-comanda-pular')?.addEventListener('click', () => fechar({ pular: true }));
    fundo.querySelector('#mesa-comanda-sem')?.addEventListener('click', () => fechar({ semMesa: true }));
    fundo.querySelector('#mesa-comanda-cancela').onclick = () => fechar(null);
  });
}

// Garçom informou a mesa de uma comanda que estava sem mesa: atualiza a comanda, o histórico e os pedidos já lançados
async function informarMesaDaComanda(codigo, mesa, historicoId) {
  const { error } = await db.from('codigos_comanda').update({ mesa }).eq('id', codigo.id);
  if (error) { alert('Erro ao salvar a mesa. Tente de novo.'); return false; }
  try {
    if (historicoId) await db.from('comandas_historico').update({ mesa }).eq('id', historicoId);
    const { data: peds } = await db.from('pedidos').select('id,observacao')
      .eq('codigo_comanda_id', codigo.id).gte('criado_em', codigo.aberta_em || '1970-01-01');
    for (const p of (peds || [])) {
      await db.from('pedidos').update({
        endereco: `Mesa ${mesa}`,
        observacao: (p.observacao || '').replace('Comanda — Sem mesa', `Comanda — Mesa ${mesa}`)
      }).eq('id', p.id);
    }
  } catch (e) { console.error('Erro ao atualizar pedidos com a mesa:', e); }
  return true;
}

function lerValorEmReais(texto) {
  let s = String(texto || '').replace(/[^\d,.]/g, '');
  s = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s; // "11,89" ou "1.234,50" ou "11.89"
  const v = parseFloat(s);
  return (isFinite(v) && v > 0 && v < 10000) ? Math.round(v * 100) / 100 : null;
}

// ===== IMPRESSÃO SEPARADA DA COMANDA: só COMIDA (cozinha) ou só BEBIDA (copa) =====
// Sem programa extra: o botão manda só aquela parte para impressão e o computador pergunta a impressora.
// Por enquanto só no Frigideiras Bar (e na Demo). Cada aparelho também pode imprimir sozinho só uma parte.
function impSepAtivo(r) { return !!(r && (r.slug === 'servidelivery-demo' || r.slug === 'frigideiras-bar')); }
function impSepParteAparelho() {
  try { const v = localStorage.getItem('imprimir_parte_' + restauranteAtual.id); if (v === 'comida' || v === 'bebida') return v; } catch (e) {}
  return 'tudo';
}
// Separa as linhas do pedido em comida e bebida (categorias marcadas como bebida na loja; item "Outro item" usa o tipo que o garçom escolheu)
async function impSepLinhas(p) {
  const { data: linhas, error } = await db.from('pedido_itens').select('item_id,nome,quantidade,preco,observacao,tipo').eq('pedido_id', p.id);
  if (error || !linhas || !linhas.length) throw new Error('sem-itens');
  const ids = [...new Set(linhas.map(l => l.item_id).filter(Boolean))];
  const catDoItem = {};
  if (ids.length) {
    const { data: its, error: e2 } = await db.from('itens').select('id,categoria_id').in('id', ids);
    if (e2) throw new Error('sem-itens-cat');
    (its || []).forEach(i => { catDoItem[i.id] = i.categoria_id; });
  }
  const { data: cats, error: e3 } = await db.from('categorias').select('id,nome').eq('restaurante_id', restauranteAtual.id);
  if (e3) throw new Error('sem-categorias');
  const bebidas = semBebidasCategorias(cats);
  const ehBeb = l => l.tipo === 'bebida' || (l.tipo !== 'comida' && !!l.item_id && bebidas.has(catDoItem[l.item_id]));
  return { comida: linhas.filter(l => !ehBeb(l)), bebida: linhas.filter(ehBeb) };
}
// Imprime só uma parte do pedido. Se der qualquer problema, imprime o pedido inteiro (nunca deixa sem papel).
async function imprimirParteComanda(pOuId, parte) {
  const p = (typeof pOuId === 'string') ? (pedidosCache || []).find(x => x.id === pOuId) : pOuId;
  if (!p) { toast('Pedido não encontrado pra imprimir.', 'erro'); return; }
  try {
    const r = await impSepLinhas(p);
    const linhas = parte === 'bebida' ? r.bebida : r.comida;
    if (!linhas.length) { toast(parte === 'bebida' ? 'Esse pedido não tem bebida.' : 'Esse pedido não tem comida.', 'ok'); return; }
    imprimirComanda(Object.assign({}, p, { pedido_itens: linhas, __semBebidas: true, __parte: parte === 'bebida' ? 'BEBIDAS' : 'COZINHA' }));
  } catch (e) {
    console.error('Impressão separada falhou, imprimindo tudo:', e);
    toast('Não consegui separar. Imprimindo o pedido inteiro.', 'erro');
    imprimirComanda(Object.assign({}, p, { __semBebidas: true }), true);
  }
}
// Impressão automática: se este aparelho foi marcado para só comida ou só bebida, imprime só essa parte.
function imprimirComandaAuto(p) {
  try {
    const parte = impSepParteAparelho();
    if (parte !== 'tudo' && impSepAtivo(restauranteAtual) && ehComandaPedido(p)) { imprimirParteComanda(p, parte); return; }
  } catch (e) {}
  imprimirComanda(p);
}
function imprimirComandaAutoPorId(id) {
  const pedido = (pedidosCache || []).find(p => p.id === id);
  if (!pedido) { toast('Pedido não encontrado pra imprimir.', 'erro'); return; }
  imprimirComandaAuto(pedido);
}
// Botões do cartão do pedido (só comanda e só nas lojas com o recurso)
function impSepBotoesLink(p) {
  if (!impSepAtivo(restauranteAtual) || !ehComandaPedido(p)) return '';
  return `<button class="pn-link" onclick="imprimirParteComanda('${p.id}','comida')">🍽️ Só comida</button><button class="pn-link" onclick="imprimirParteComanda('${p.id}','bebida')">🥤 Só bebida</button>`;
}
function impSepBotoesGaveta(p) {
  if (!impSepAtivo(restauranteAtual) || !ehComandaPedido(p)) return '';
  return `<div style="display:flex;gap:10px;"><button class="pn-btn claro" style="flex:1;" onclick="imprimirParteComanda('${p.id}','comida')">🍽️ Só comida</button><button class="pn-btn claro" style="flex:1;" onclick="imprimirParteComanda('${p.id}','bebida')">🥤 Só bebida</button></div>`;
}
// Botões pequenos do cartão da tela Comandas (é lá que os pedidos de mesa aparecem)
function impSepBotoesCartao(p) {
  if (!impSepAtivo(restauranteAtual) || !ehComandaPedido(p)) return '';
  return `<button class="btn-sm" onclick="imprimirParteComanda('${p.id}','comida')" title="Imprimir só a comida (cozinha)">🍽️ Só comida</button><button class="btn-sm" onclick="imprimirParteComanda('${p.id}','bebida')" title="Imprimir só a bebida (copa)">🥤 Só bebida</button>`;
}
// Configurações > impressão: o que ESTE aparelho imprime sozinho
function impSepConfigHtml() {
  if (!impSepAtivo(restauranteAtual)) return '';
  const v = impSepParteAparelho();
  const op = (val, txt) => `<option value="${val}"${v === val ? ' selected' : ''}>${txt}</option>`;
  return `
    <div style="padding:10px 0;border-top:1px solid rgba(0,0,0,.08);">
      <div style="font-weight:600;font-size:13px;">O que este aparelho imprime sozinho</div>
      <div style="font-size:12px;color:var(--texto-muted);margin:2px 0 8px;">Ex.: o computador da cozinha imprime só a comida e o da copa só a bebida. Vale só neste aparelho. Os botões "Só comida" e "Só bebida" de cada pedido continuam funcionando.</div>
      <select style="width:100%;" onchange="try{localStorage.setItem('imprimir_parte_' + restauranteAtual.id, this.value);}catch(e){} toast('Salvo neste aparelho.', 'ok');">
        ${op('tudo', 'Tudo junto (comida e bebida)')}${op('comida', 'Só comida (cozinha)')}${op('bebida', 'Só bebida (copa)')}
      </select>
    </div>`;
}

// ===== OUTRO ITEM (fora do cardápio) na comanda da mesa =====
// O garçom/caixa digita nome, preço, quantidade e se é comida ou bebida; o item entra na comanda como qualquer outro
// (vai para a cozinha/copa e entra na conta). Por enquanto só na loja Demo.
function outroItemAtivo(r) { return !!(r && (r.slug === 'servidelivery-demo' || r.slug === 'frigideiras-bar')); }
function outroItemBotaoHtml() {
  return `<div style="padding:0 16px 10px;"><button onclick="outroItemAbrir()" style="width:100%;background:#fff;border:2.5px solid #2563EB;color:#1D4ED8;border-radius:12px;padding:12px;font-size:14px;font-weight:800;cursor:pointer;">➕ Outro item (fora do cardápio)</button></div>`;
}
var outroItemTipo = 'comida', outroItemQtd = 1;
function outroItemAbrir() {
  outroItemFechar();
  outroItemTipo = 'comida'; outroItemQtd = 1;
  const f = document.createElement('div');
  f.id = 'modal-outro-item';
  f.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10050;display:flex;align-items:center;justify-content:center;padding:16px;';
  f.innerHTML = `
    <div style="background:#fff;border-radius:18px;width:100%;max-width:400px;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.3);max-height:92vh;overflow:auto;">
      <div style="font-size:20px;font-weight:800;margin-bottom:14px;">Outro item</div>
      <label style="font-size:13px;font-weight:700;display:block;margin-bottom:4px;">Nome</label>
      <input id="oi-nome" type="text" maxlength="60" placeholder="Ex: Pastel de queijo" autocomplete="off" style="width:100%;box-sizing:border-box;border:1.5px solid #d8cfc7;border-radius:10px;padding:12px;font-size:16px;margin-bottom:12px;">
      <div style="display:flex;gap:12px;margin-bottom:12px;">
        <div style="flex:1;">
          <label style="font-size:13px;font-weight:700;display:block;margin-bottom:4px;">Preço (R$)</label>
          <input id="oi-preco" type="text" inputmode="decimal" placeholder="Ex: 12,00" autocomplete="off" style="width:100%;box-sizing:border-box;border:1.5px solid #d8cfc7;border-radius:10px;padding:12px;font-size:16px;">
        </div>
        <div style="width:122px;">
          <label style="font-size:13px;font-weight:700;display:block;margin-bottom:4px;">Quantidade</label>
          <div style="display:flex;align-items:center;justify-content:space-between;border:1.5px solid #d8cfc7;border-radius:10px;height:49px;">
            <button type="button" onclick="outroItemMudaQtd(-1)" style="border:none;background:none;font-size:22px;width:38px;height:100%;cursor:pointer;">−</button>
            <span id="oi-qtd" style="font-size:16px;font-weight:700;">1</span>
            <button type="button" onclick="outroItemMudaQtd(1)" style="border:none;background:none;font-size:22px;width:38px;height:100%;cursor:pointer;">+</button>
          </div>
        </div>
      </div>
      <div style="font-size:13px;font-weight:700;margin-bottom:6px;">O que é?</div>
      <div style="display:flex;gap:10px;margin-bottom:16px;">
        <button type="button" id="oi-tipo-comida" onclick="outroItemEscolheTipo('comida')" style="flex:1;border-radius:10px;padding:11px;font-size:15px;cursor:pointer;">🍽️ Comida</button>
        <button type="button" id="oi-tipo-bebida" onclick="outroItemEscolheTipo('bebida')" style="flex:1;border-radius:10px;padding:11px;font-size:15px;cursor:pointer;">🥤 Bebida</button>
      </div>
      <button type="button" onclick="outroItemAdicionar()" style="width:100%;background:#0F6E56;color:#fff;border:none;border-radius:12px;padding:14px;font-size:16px;font-weight:800;cursor:pointer;">Adicionar à comanda</button>
      <button type="button" onclick="outroItemFechar()" style="width:100%;background:none;border:none;color:#6B5B50;padding:12px;font-size:14px;cursor:pointer;margin-top:4px;">Cancelar</button>
    </div>`;
  document.body.appendChild(f);
  outroItemEscolheTipo('comida');
  setTimeout(() => { const n = document.getElementById('oi-nome'); if (n) n.focus(); }, 50);
}
function outroItemFechar() { document.getElementById('modal-outro-item')?.remove(); }
function outroItemMudaQtd(d) {
  outroItemQtd = Math.max(1, Math.min(50, outroItemQtd + d));
  const el = document.getElementById('oi-qtd'); if (el) el.textContent = outroItemQtd;
}
function outroItemEscolheTipo(t) {
  outroItemTipo = t;
  const on = 'border:2px solid #E86339;background:#FFF1EA;color:#B8431D;font-weight:800;';
  const off = 'border:1.5px solid #d8cfc7;background:#fff;color:#5b4a3f;font-weight:600;';
  const c = document.getElementById('oi-tipo-comida'), b = document.getElementById('oi-tipo-bebida');
  if (c) c.style.cssText = 'flex:1;border-radius:10px;padding:11px;font-size:15px;cursor:pointer;' + (t === 'comida' ? on : off);
  if (b) b.style.cssText = 'flex:1;border-radius:10px;padding:11px;font-size:15px;cursor:pointer;' + (t === 'bebida' ? on : off);
}
function outroItemAdicionar() {
  const nome = (document.getElementById('oi-nome')?.value || '').trim().replace(/\s+/g, ' ');
  if (!nome) { toast('Digite o nome do item.', 'erro'); return; }
  const valor = lerValorEmReais(document.getElementById('oi-preco')?.value);
  if (!valor) { toast('Preço inválido. Digite assim: 12,00', 'erro'); return; }
  carrinho.push({ id: 'avulso-' + Date.now(), avulso: true, tipo: outroItemTipo, nome: nome, preco: valor, qtd: outroItemQtd, obs: '' });
  atualizarCarrinho();
  outroItemFechar();
  toast(`${outroItemQtd}x ${nome} — R$ ${(valor * outroItemQtd).toFixed(2).replace('.', ',')} adicionado!`);
}

function adicionarPratoPorPeso() {
  const txt = prompt('Qual o valor do prato? (ex: 11,89)');
  if (txt === null) return;
  const valor = lerValorEmReais(txt);
  if (!valor) { toast('Valor inválido. Digite assim: 11,89', 'erro'); return; }
  carrinho.push({ id: 'especial-peso-' + Date.now(), especial: true, nome: 'Prato por peso', preco: valor, qtd: 1, obs: '' });
  atualizarCarrinho();
  toast(`Prato por peso — R$ ${valor.toFixed(2).replace('.', ',')} adicionado!`);
}

function adicionarPratoLivre() {
  let valor = parseFloat(restPublico?.comanda_livre_preco) || 0;
  if (!valor) {
    const txt = prompt('Qual o valor do prato Livre? (ex: 20,00)\nDica: fixe esse valor em Configurações.');
    if (txt === null) return;
    valor = lerValorEmReais(txt);
    if (!valor) { toast('Valor inválido. Digite assim: 20,00', 'erro'); return; }
  }
  carrinho.push({ id: 'especial-livre-' + Date.now(), especial: true, nome: 'Prato Livre', preco: valor, qtd: 1, obs: '' });
  atualizarCarrinho();
  toast(`Prato Livre — R$ ${valor.toFixed(2).replace('.', ',')} adicionado!`);
}

// Nome de quem lançou o pedido da mesa (login do garçom/gerente; o dono aparece como "Dono").
// Vai no papel, em baixo, para a cozinha saber a quem entregar, e em letra pequena no cartão do painel.
// Vale para todas as lojas.
function lancadoPorAtivo() {
  return !!restauranteAtual; // liberado para todas as lojas
}
function nomeDeQuemLancou() {
  try {
    if (typeof meuPapel !== 'undefined' && meuPapel === 'dono') return 'Dono';
    const em = (typeof usuarioAtual !== 'undefined' && usuarioAtual && usuarioAtual.email) || '';
    if (em.endsWith('.equipe.servidelivery.internal')) {
      const u = em.split('@')[0];
      return u ? u.charAt(0).toUpperCase() + u.slice(1) : '';
    }
    return (typeof meuPapel !== 'undefined' && meuPapel === 'funcionario') ? 'Gerente' : '';
  } catch (e) { return ''; }
}

var comandaEmAndamento = false;
async function finalizarComanda() {
  if (comandaEmAndamento) return;
  comandaEmAndamento = true;
  const btnEnvio = document.getElementById('btn-finalizar-pedido');
  const textoOriginalBtn = btnEnvio ? btnEnvio.textContent : '';
  if (btnEnvio) { btnEnvio.disabled = true; btnEnvio.textContent = 'Enviando...'; }
  try {
    await finalizarComandaInterno();
  } finally {
    comandaEmAndamento = false;
    if (btnEnvio) { btnEnvio.disabled = false; btnEnvio.textContent = textoOriginalBtn; }
  }
}

async function finalizarComandaInterno(jaConfirmado) {
  if (carrinho.length === 0) { toast('Adicione itens antes de enviar.', 'erro'); return; }

  const sub = carrinho.reduce((s,i) => s + parseFloat(i.preco) * i.qtd, 0);
  const obsGeral = document.getElementById('ped-obs')?.value || '';

  // Só prato por peso / Livre = não precisa ir pra cozinha: já entra como finalizado
  const soEspeciais = carrinho.every(i => i.especial);

  const dadosPedido = {
    restaurante_id: restauranteAtual.id,
    status: soEspeciais ? 'entregue' : (jaConfirmado ? 'preparando' : 'novo'),
    endereco: textoMesa(comandaAtual.mesa),
    bairro: 'Salão',
    frete: 0, subtotal: sub, total: sub,
    codigo_comanda_id: comandaAtual.id,
    observacao: `Comanda — ${textoMesa(comandaAtual.mesa)}${obsGeral ? '\nObs: '+obsGeral : ''}`
  };
  if (jaConfirmado || soEspeciais) dadosPedido.aceito_em = new Date().toISOString();
  if (lancadoPorAtivo()) { const quem = nomeDeQuemLancou(); if (quem) dadosPedido.lancado_por = quem; }

  const { data: pedido, error } = await db.from('pedidos').insert(dadosPedido).select().single();

  if (error || !pedido) { toast('Erro ao enviar pedido. Tente de novo.', 'erro'); return; }

  const { error: erroItens } = await db.from('pedido_itens').insert(carrinho.map(i => ({
    pedido_id: pedido.id, item_id: (i.resgate || i.especial || i.avulso) ? null : i.id, nome: i.nome,
    preco: i.preco, quantidade: i.qtd, observacao: [i.variacao, i.obs].filter(Boolean).join(' · ') || null,
    ...(i.avulso ? { tipo: i.tipo || 'comida' } : {})
  })));
  if (erroItens) console.error('Erro ao salvar itens da comanda:', erroItens);

  carrinho = [];
  atualizarCarrinho();
  fecharModal('modal-carrinho');
  if (document.getElementById('ped-obs')) document.getElementById('ped-obs').value = '';
  toast(soEspeciais ? `Prato lançado na comanda — ${textoMesa(comandaAtual.mesa)}! ✅` : `Pedido enviado pra cozinha — ${textoMesa(comandaAtual.mesa)}! 🍽️`, 'ok');
}

async function sairModoComanda() {
  // Mapa de mesas: se a mesa foi aberta mas não teve nenhum pedido, ela volta a ficar livre
  if (typeof mapaMesaSoltarSeVazia === 'function') await mapaMesaSoltarSeVazia(comandaAtual);
  modoComandaAtivo = false;
  comandaAtual = null;
  carrinho = [];
  const url = new URL(window.location.href);
  url.searchParams.delete('comanda');
  window.history.replaceState({}, '', url.pathname);
  mostrarTela('painel');
  irPara(paginaInicialDoPapel());
}

async function abrirFechamentoComanda() {
  if (meuPapel === 'garcom') { toast('Só o gerente/caixa fecha a conta.', 'erro'); return; }
  if (!comandaAtual) return;

  // Se tiver item ainda no carrinho (adicionado mas não enviado), manda pra mesa
  // automaticamente antes de mostrar o resumo — evita item "esquecido" e cobrado errado.
  if (carrinho.length > 0) {
    toast('Enviando itens pendentes pra mesa antes de fechar...', 'ok');
    await finalizarComandaInterno(true);
  }

  document.getElementById('fechar-comanda-mesa').textContent = textoMesa(comandaAtual.mesa);
  document.getElementById('fechar-comanda-lista').innerHTML = 'Carregando...';
  document.getElementById('fechar-comanda-total').textContent = 'R$ 0,00';
  abrirModal('modal-fechar-comanda');
  if (typeof contaMesaLimpar === 'function') contaMesaLimpar();
  if (typeof finFormaPagMostrar === 'function') finFormaPagMostrar(); // Completo: Pix / Cartão / Dinheiro

  const comTimeout = (promessa) => Promise.race([
    promessa,
    new Promise((_, rej) => setTimeout(() => rej(new Error('demorou_demais')), 15000))
  ]);

  let codigo, pedidos;
  try {
    if (comandaAtual.abertaEm) {
      codigo = { aberta_em: comandaAtual.abertaEm };
    } else {
      const r1 = await comTimeout(db.from('codigos_comanda').select('aberta_em').eq('id', comandaAtual.id).single());
      codigo = r1.data;
      comandaAtual.abertaEm = codigo?.aberta_em || null;
    }
    const r2 = await comTimeout(db.from('pedidos')
      .select('id,total,status,criado_em,pedido_itens(nome,quantidade,preco)')
      .eq('codigo_comanda_id', comandaAtual.id)
      .gte('criado_em', codigo?.aberta_em)
      .order('criado_em'));
    // Pedido recusado não entra na conta da mesa
    pedidos = (r2.data || []).filter(p => p.status !== 'cancelado');
  } catch (e) {
    document.getElementById('fechar-comanda-lista').innerHTML = '<div class="empty"><div class="empty-txt">Demorou demais pra carregar. Feche essa janela e tente de novo — se continuar acontecendo, avise o suporte.</div></div>';
    return;
  }

  const lista = document.getElementById('fechar-comanda-lista');
  if (!pedidos || pedidos.length === 0) {
    lista.innerHTML = '<div class="empty"><div class="empty-txt">Nenhum pedido registrado ainda nessa visita.</div></div>';
    comandaAtual.totalFechamento = 0;
    return;
  }

  // Junta só o que tem o MESMO NOME e o MESMO PREÇO (antes juntava só pelo nome e usava o preço do primeiro:
  // um drink "Frigideiras" de R$ 29 e um prato "Frigideiras" de R$ 60 viravam "2x Frigideiras R$ 58").
  const itensAgrupados = {};
  let total = 0;
  pedidos.forEach(p => {
    total += parseFloat(p.total || 0);
    (p.pedido_itens || []).forEach(i => {
      const precoI = parseFloat(i.preco) || 0;
      const chave = i.nome + '||' + precoI.toFixed(2);
      if (!itensAgrupados[chave]) itensAgrupados[chave] = { nome: i.nome, qtd: 0, preco: precoI };
      itensAgrupados[chave].qtd += i.quantidade;
    });
  });
  const itensConta = Object.values(itensAgrupados).map(v => [v.nome, { qtd: v.qtd, preco: v.preco }]);

  lista.innerHTML = itensConta.map(([nome, info]) => `
    <div class="frete-row">
      <span>${info.qtd}x ${esc(nome)}</span>
      <span style="font-weight:600;">R$ ${(info.preco * info.qtd).toFixed(2).replace('.',',')}</span>
    </div>
  `).join('');
  document.getElementById('fechar-comanda-total').textContent = 'R$ ' + total.toFixed(2).replace('.',',');
  comandaAtual.totalFechamento = total;
  if (typeof contaMesaIniciar === 'function') contaMesaIniciar(total, itensConta); // taxa de serviço + dividir conta
}

async function confirmarFechamentoComanda(btn) {
  if (meuPapel === 'garcom') { toast('Só o gerente/caixa fecha a conta.', 'erro'); return; }
  if (!comandaAtual) return;
  if (btn && btn.disabled) return;
  if (typeof contaMesaValidar === 'function') { const msgConta = contaMesaValidar(); if (msgConta) { toast(msgConta, 'erro'); return; } }
  const dividindoConta = typeof contaMesaDividindo === 'function' && contaMesaDividindo();
  if (!dividindoConta && typeof finFormaPagFaltando === 'function' && finFormaPagFaltando()) { toast('Escolha como o cliente pagou: Pix, Cartão ou Dinheiro.', 'erro'); return; }
  if (!confirm('Confirma o pagamento e libera essa mesa pra um novo cliente?')) return;
  const textoBtn = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Fechando a conta...'; }
  const reabilita = () => { if (btn) { btn.disabled = false; btn.textContent = textoBtn; } };

  // Total já calculado na tela de fechamento; só recalcula se por algum motivo não tiver
  let totalFechamento = comandaAtual.totalFechamento;
  if (totalFechamento === null || totalFechamento === undefined) {
    const { data: pedidosFechando } = await db.from('pedidos').select('total')
      .eq('codigo_comanda_id', comandaAtual.id).neq('status', 'cancelado').gte('criado_em', comandaAtual.abertaEm || '1970-01-01');
    totalFechamento = (pedidosFechando||[]).reduce((s,p) => s + parseFloat(p.total||0), 0);
  }

  const formaPago = (typeof finFormaPagValor === 'function') ? finFormaPagValor() : null; // 'pix' | 'cartao' | 'dinheiro' (só Completo)
  // Taxa de serviço / conta dividida (só quando a função está ligada): o total passa a incluir a taxa
  const camposConta = (typeof contaMesaCampos === 'function') ? contaMesaCampos() : null;
  if (camposConta && camposConta.total != null) totalFechamento = camposConta.total;
  const dadosFechamento = { fechada_em: new Date().toISOString(), total: totalFechamento, ...(formaPago ? { forma_pagamento: formaPago } : {}) };
  const dadosFechamentoCompleto = camposConta ? { ...dadosFechamento, ...camposConta } : dadosFechamento;
  // Histórico e liberação da mesa ao mesmo tempo (mais rápido)
  const [resHist, resLiberar] = await Promise.all([
    comandaAtual.historicoId
      ? db.from('comandas_historico').update(dadosFechamentoCompleto).eq('id', comandaAtual.historicoId)
      : Promise.resolve(),
    db.from('codigos_comanda').update({ status: 'livre', mesa: null, aberta_em: null }).eq('id', comandaAtual.id)
  ]);

  if (resLiberar && resLiberar.error) { toast('Erro ao liberar a mesa. Tente de novo.', 'erro'); reabilita(); return; }
  // Se o banco ainda não tem as colunas novas, grava só o básico (a conta nunca fica sem registro)
  if (resHist && resHist.error && camposConta && comandaAtual.historicoId) {
    await db.from('comandas_historico').update(dadosFechamento).eq('id', comandaAtual.historicoId);
  }

  reabilita();
  fecharModal('modal-fechar-comanda');
  toast('Conta fechada e mesa liberada!', 'ok');
  sairModoComanda();
}


async function autoFinalizarEntregasAntigas() {
  if (!restauranteAtual) return;
  const limite = new Date(Date.now() - 30*60*1000).toISOString();
  await db.from('pedidos').update({ status: 'entregue' })
    .eq('restaurante_id', restauranteAtual.id).eq('status', 'entrega').lt('saiu_entrega_em', limite);
  await autoFinalizarComandasAntigas();
}

// Comandas das mesas que ficaram "em preparo" por mais de 45 minutos (ninguém clicou em "Pronto para Servir")
// passam sozinhas para "Servido". Só comandas; o delivery não muda. Sem aviso de WhatsApp.
// Vale para todas as lojas.
async function autoFinalizarComandasAntigas() {
  try {
    if (!restauranteAtual) return;
    const agora = Date.now();
    const limiteMs = 45 * 60 * 1000;
    const limite = new Date(agora - limiteMs).toISOString();
    const { data: abertos, error } = await db.from('pedidos')
      .select('id,codigo_comanda_id,observacao,aceito_em,criado_em')
      .eq('restaurante_id', restauranteAtual.id).eq('status', 'preparando').lt('criado_em', limite).limit(200);
    if (error || !abertos || !abertos.length) return;
    const ids = abertos.filter(p => {
      const ehComanda = !!p.codigo_comanda_id || (p.observacao || '').includes('Modo: Consumir no local');
      if (!ehComanda) return false;
      const base = dataDoBanco(p.aceito_em || p.criado_em);
      return base && (agora - base.getTime()) >= limiteMs;
    }).map(p => p.id);
    if (!ids.length) return;
    await db.from('pedidos').update({ status: 'entrega', saiu_entrega_em: new Date().toISOString() })
      .in('id', ids).eq('status', 'preparando');
  } catch (e) { console.warn('autoFinalizarComandasAntigas:', e); }
}

async function renderDashboard() {
  await autoFinalizarEntregasAntigas();
  if (!restauranteAtual) return;
  const rid = restauranteAtual.id;

  // Todas as buscas ao mesmo tempo (antes eram uma de cada vez e a tela demorava)
  const inicioMes = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
  const okStatus = ['preparando','entrega','entregue'];
  const [
    { data: pedHoje }, { data: pedMes }, { data: comandaHoje }, { data: comandaMes },
    { data: comandaFatHoje }, { data: comandaFatMes }, { data: clientes },
    { data: pedidosDelivery }, { data: pedidosComanda }
  ] = await Promise.all([
    db.from('pedidos').select('total').eq('restaurante_id', rid).in('status', okStatus).is('codigo_comanda_id', null).gte('criado_em', inicioDoDiaLocal()),
    db.from('pedidos').select('total').eq('restaurante_id', rid).in('status', okStatus).is('codigo_comanda_id', null).gte('criado_em', inicioMes),
    db.from('pedidos').select('id').eq('restaurante_id', rid).in('status', okStatus).not('codigo_comanda_id', 'is', null).gte('criado_em', inicioDoDiaLocal()),
    db.from('pedidos').select('id').eq('restaurante_id', rid).in('status', okStatus).not('codigo_comanda_id', 'is', null).gte('criado_em', inicioMes),
    db.from('pedidos').select('total').eq('restaurante_id', rid).in('status', okStatus).not('codigo_comanda_id', 'is', null).gte('criado_em', inicioDoDiaLocal()),
    db.from('pedidos').select('total').eq('restaurante_id', rid).in('status', okStatus).not('codigo_comanda_id', 'is', null).gte('criado_em', inicioMes),
    db.from('clientes').select('id').eq('restaurante_id', rid),
    db.from('pedidos').select('*,clientes(nome),pedido_itens(nome,quantidade,preco)').eq('restaurante_id', rid).is('codigo_comanda_id', null).order('criado_em', {ascending:false}).limit(5),
    db.from('pedidos').select('*,clientes(nome),pedido_itens(nome,quantidade,preco)').eq('restaurante_id', rid).not('codigo_comanda_id', 'is', null).order('criado_em', {ascending:false}).limit(5)
  ]);

  const fatHoje = (pedHoje||[]).reduce((s,p) => s + parseFloat(p.total||0), 0);
  const fatMes = (pedMes||[]).reduce((s,p) => s + parseFloat(p.total||0), 0);
  const fatComandaHoje = (comandaFatHoje||[]).reduce((s,p) => s + parseFloat(p.total||0), 0);
  const fatComandaMes = (comandaFatMes||[]).reduce((s,p) => s + parseFloat(p.total||0), 0);
  const ticketMedio = pedHoje && pedHoje.length ? (fatHoje / pedHoje.length) : 0;
  const ticketMedioComanda = comandaHoje && comandaHoje.length ? (fatComandaHoje / comandaHoje.length) : 0;
  const fatTotalHoje = fatHoje + fatComandaHoje;
  const fatTotalMes = fatMes + fatComandaMes;

  if (usarDashboardNovo()) {
    await renderDashboardNovo({
      fatHoje, fatMes, fatComandaHoje, fatComandaMes, fatTotalHoje, fatTotalMes,
      qtdDeliveryHoje: (pedHoje || []).length, qtdComandaHoje: (comandaHoje || []).length,
      clientes: (clientes || []).length,
      pedidosDelivery: pedidosDelivery || [], pedidosComanda: pedidosComanda || []
    });
    return;
  }

  document.getElementById('conteudo').innerHTML = `
    <div style="font-size:13px;font-weight:700;color:var(--texto-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px;">🛵 Delivery</div>
    <div class="metricas">
      <div class="metrica"><div class="metrica-label">Pedidos hoje</div><div class="metrica-val">${(pedHoje||[]).length}</div></div>
      <div class="metrica"><div class="metrica-label">Faturamento hoje</div><div class="metrica-val laranja">R$ ${fatHoje.toFixed(2).replace('.',',')}</div></div>
      <div class="metrica"><div class="metrica-label">Ticket médio</div><div class="metrica-val">R$ ${ticketMedio.toFixed(2).replace('.',',')}</div></div>
      <div class="metrica"><div class="metrica-label">Faturamento do mês</div><div class="metrica-val">R$ ${fatMes.toFixed(2).replace('.',',')}</div></div>
    </div>

    <div style="font-size:13px;font-weight:700;color:var(--texto-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px;">🍽️ Comandas</div>
    <div class="metricas">
      <div class="metrica"><div class="metrica-label">Comandas hoje</div><div class="metrica-val">${(comandaHoje||[]).length}</div></div>
      <div class="metrica"><div class="metrica-label">Faturamento comandas hoje</div><div class="metrica-val laranja">R$ ${fatComandaHoje.toFixed(2).replace('.',',')}</div></div>
      <div class="metrica"><div class="metrica-label">Ticket médio comandas</div><div class="metrica-val">R$ ${ticketMedioComanda.toFixed(2).replace('.',',')}</div></div>
      <div class="metrica"><div class="metrica-label">Faturamento comandas no mês</div><div class="metrica-val">R$ ${fatComandaMes.toFixed(2).replace('.',',')}</div></div>
    </div>

    <div style="font-size:13px;font-weight:700;color:var(--texto-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px;">💰 Total geral (delivery + comandas)</div>
    <div class="metricas">
      <div class="metrica"><div class="metrica-label">Faturamento total hoje</div><div class="metrica-val laranja">R$ ${fatTotalHoje.toFixed(2).replace('.',',')}</div></div>
      <div class="metrica"><div class="metrica-label">Faturamento total do mês</div><div class="metrica-val laranja">R$ ${fatTotalMes.toFixed(2).replace('.',',')}</div></div>
    </div>

    <div style="font-size:13px;font-weight:700;color:var(--texto-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px;">👥 Clientes</div>
    <div class="metricas" style="margin-bottom:24px;">
      <div class="metrica">
        <div class="metrica-label">Clientes cadastrados</div>
        <div class="metrica-val">${(clientes||[]).length}</div>
        <button class="btn-sm" style="margin-top:6px;" onclick="resetarFormCliente();abrirModal('modal-cadastro-cliente')">+ Cadastrar cliente</button>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;">
    <div class="card">
      <div class="card-titulo">Últimos pedidos</div>
      ${(pedidosDelivery||[]).length === 0 ? '<div class="empty"><div class="empty-ico">🛵</div><div class="empty-txt">Nenhum pedido ainda</div></div>' :
        (pedidosDelivery||[]).map(p => `
          <div class="pedido-card">
            <div class="pedido-info">
              <div class="pedido-num">#${p.id.slice(-4).toUpperCase()} — ${esc(p.observacao?.split('Nome:')[1]?.split('\n')[0]?.trim() || p.clientes?.nome || 'Cliente')}${(p.observacao||'').includes('JÁ PAGO') ? ' <span style="background:#0F6E56;color:#fff;font-size:10px;font-weight:800;padding:2px 8px;border-radius:10px;">✅ PAGO ' + ((p.observacao||'').includes('Cartão online') ? 'NO CARTÃO' : 'NO PIX') + '</span>' : badgeNaoPago(p)}${badgeRetirada(p)}${textoAgendamento(p) ? ' <span style="background:#FFD60A;color:#C00000;font-size:10px;font-weight:800;padding:2px 8px;border-radius:10px;border:1px solid #C00000;">⏰ AGENDADO ' + esc(textoAgendamento(p)) + '</span>' : ''}</div>
              <div class="pedido-cliente">${esc(p.bairro)} · ${dataDoBanco(p.criado_em).toLocaleString('pt-BR')}</div>
            </div>
            <div class="pedido-val">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
            <span class="badge badge-${p.status === 'novo' ? 'novo' : p.status === 'preparando' ? 'prep' : p.status === 'entrega' ? 'entrega' : 'entregue'}">${p.status}</span>
          </div>
        `).join('')
      }
    </div>
    <div class="card">
      <div class="card-titulo">🍽️ Últimas comandas</div>
      ${(pedidosComanda||[]).length === 0 ? '<div class="empty"><div class="empty-ico">🍽️</div><div class="empty-txt">Nenhuma comanda ainda</div></div>' :
        (pedidosComanda||[]).map(p => {
          const mesaMatch = (p.observacao||'').match(/Mesa\s+(\S+)/);
          return `
          <div class="pedido-card">
            <div class="pedido-info">
              <div class="pedido-num">#${p.id.slice(-4).toUpperCase()}${mesaMatch ? ' — Mesa '+esc(mesaMatch[1]) : ''}</div>
              <div class="pedido-cliente">${dataDoBanco(p.criado_em).toLocaleString('pt-BR')}</div>
            </div>
            <div class="pedido-val">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
            <span class="badge badge-${p.status === 'novo' ? 'novo' : p.status === 'preparando' ? 'prep' : p.status === 'entrega' ? 'entrega' : 'entregue'}">${(p.status === 'entrega' || p.status === 'entregue') ? 'Finalizado' : p.status}</span>
          </div>
        `}).join('')
      }
    </div>
    </div>
  `;
}

// ===== PEDIDOS =====
async function buscarComandaPorCodigo() {
  if (meuPapel === 'garcom') { toast('Só o gerente/caixa fecha a conta.', 'erro'); return; }
  const campo = document.getElementById('busca-codigo-barras');
  const codigo = campo.value.trim();
  if (!codigo) return;

  const { data, error } = await db.from('codigos_comanda').select('id,status')
    .eq('restaurante_id', restauranteAtual.id).eq('codigo_curto', codigo).maybeSingle();

  if (error || !data) {
    // Cartão que o restaurante já tinha impresso (ex.: 000191): acha pelo número ou cadastra
    const idCartao = await achaOuCadastraCartao(codigo);
    if (idCartao) { window.location.href = `?comanda=${idCartao}`; return; }
    toast('Nenhuma comanda encontrada com esse código.', 'erro');
    campo.value = '';
    return;
  }
  window.location.href = `?comanda=${data.id}`;
}

// ===== CARTÕES DE COMANDA QUE O RESTAURANTE JÁ TINHA IMPRESSOS =====
// O QR Code / código de barras desses cartões traz só o número (ex.: 191 ou 000191).
// Na primeira leitura o sistema pergunta se pode cadastrar; depois vira uma comanda normal.
// Liberado na loja Demo e no Frigideiras (localStorage 'cartao_existente' = 'true'/'false' força).
function usarCartaoExistente() {
  try {
    const v = localStorage.getItem('cartao_existente');
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return !!restauranteAtual && ['servidelivery-demo', 'frigideiras-bar'].includes(restauranteAtual.slug);
}

var cartoesRecusados = {};

function numeroDoCartao(texto) {
  const t = String(texto || '').trim();
  if (!/^\d{1,9}$/.test(t)) return null;
  return t.replace(/^0+/, '') || null;   // 000191 e 191 são o mesmo cartão
}

async function achaOuCadastraCartao(texto) {
  if (!usarCartaoExistente()) return null;
  const numero = numeroDoCartao(texto);
  if (!numero) return null;
  const t = String(texto).trim();
  const { data: achou } = await db.from('codigos_comanda').select('id')
    .eq('restaurante_id', restauranteAtual.id).in('codigo_curto', [numero, t]).limit(1);
  if (achou && achou.length) return achou[0].id;
  if (cartoesRecusados[numero]) return null;   // já disse "não" nesta leitura — não pergunta de novo a cada foto da câmera
  if (!confirm('O cartão número ' + numero + ' ainda não está cadastrado.\n\nQuer cadastrar e abrir essa comanda agora?')) {
    cartoesRecusados[numero] = true;
    setTimeout(() => { delete cartoesRecusados[numero]; }, 15000);
    return null;
  }
  const { data: novo, error } = await db.from('codigos_comanda')
    .insert({ restaurante_id: restauranteAtual.id, status: 'livre', codigo_curto: numero })
    .select('id').single();
  if (error || !novo) { toast('Não consegui cadastrar o cartão. Tente de novo.', 'erro'); return null; }
  return novo.id;
}

async function renderPedidos() {
  await autoFinalizarEntregasAntigas();
  if (!restauranteAtual) return;
  const { data: pedidos } = await db.from('pedidos')
    .select('*,pedido_itens(id,nome,quantidade,preco,observacao)')
    .eq('restaurante_id', restauranteAtual.id)
    .order('criado_em', {ascending: false});

  const ehComanda = p => !!p.codigo_comanda_id || (p.observacao||'').includes('Modo: Consumir no local');
  const lista = (pedidos || []).filter(p => !ehComanda(p));
  pedidosCache = lista;
  if (typeof modoFacilCartoes === 'function' && modoFacilCartoes()) { renderPedidosFacil(lista); return; } // mesmos cartões nos dois modos
  if (usarTelaPedidosNova()) { renderPedidosNovo(lista); return; }
  const novos = lista.filter(p => p.status === 'novo');
  const preparando = lista.filter(p => p.status === 'preparando');
  const finalizados = lista.filter(p => p.status === 'entrega' || p.status === 'entregue');

  function montaCard(p) {
    const telefone = extrairTelefone(p);
    const itensTxt = (p.pedido_itens||[]).map(i => `${i.quantidade}x ${esc(i.nome)}${i.observacao?' ('+esc(i.observacao)+')':''}`).join('<br>');
    const mesaMatch = (p.observacao||'').match(/Mesa\s+(\S+)/);
    return `
      <div class="kanban-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px;">
          <div class="pedido-num">#${p.id.slice(-4).toUpperCase()}</div>
          <div class="pedido-val">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
        </div>
        ${faixaAgendado(p)}
        ${faixaRetirada(p)}
        ${faixaPagamento(p)}
        ${mesaMatch ? `<div style="display:inline-block;background:var(--laranja);color:#fff;font-size:12px;font-weight:700;padding:3px 10px;border-radius:20px;margin-bottom:8px;">🍽️ Mesa ${esc(mesaMatch[1])}</div>` : ''}
        ${p.status === 'preparando' && p.aceito_em ? `<div style="display:inline-block;background:#FFF3E0;color:#B26A00;font-size:11px;font-weight:700;padding:3px 10px;border-radius:20px;margin-bottom:8px;margin-left:4px;">⏱️ ${tempoDecorridoTexto(p.aceito_em)} em preparo</div>` : ''}
        <div class="pedido-cliente" style="margin-bottom:8px;">${[p.endereco, p.bairro].filter(x => x && String(x).trim()).map(esc).join(' — ')}</div>
        <div style="font-size:12px;color:var(--texto-muted);margin-bottom:10px;">${itensTxt}</div>
        ${obsFormatada(p)}
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${montaBotoesStatus(p, telefone)}
          <button class="btn-sm" onclick="imprimirComandaPorId('${p.id}')" title="Imprimir comanda">🖨️</button>
        </div>
      </div>
    `;
  }

  document.getElementById('conteudo').innerHTML = `
    <div style="font-size:14px;color:var(--texto-muted);margin-bottom:16px;">${lista.length} pedido(s) no total</div>
    ${blocoAgendadosHoje(lista)}
    <div class="kanban">
      <div class="kanban-col col-novo">
        <div class="kanban-col-titulo"><span class="kanban-dot novo"></span>Novos pedidos <span class="kanban-count">${novos.length}</span></div>
        ${novos.length === 0 ? '<div class="kanban-empty">Nenhum pedido novo</div>' : novos.map(montaCard).join('')}
      </div>
      <div class="kanban-col col-prep">
        <div class="kanban-col-titulo"><span class="kanban-dot prep"></span>Em preparo <span class="kanban-count">${preparando.length}</span></div>
        ${preparando.length === 0 ? '<div class="kanban-empty">Nenhum pedido em preparo</div>' : preparando.map(montaCard).join('')}
      </div>
      <div class="kanban-col col-entrega">
        <div class="kanban-col-titulo"><span class="kanban-dot entrega"></span>A caminho / Finalizado <span class="kanban-count">${finalizados.length}</span></div>
        ${finalizados.length === 0 ? '<div class="kanban-empty">Nenhum pedido finalizado</div>' : finalizados.slice(0,3).map(montaCard).join('')}
        ${finalizados.length > 3 ? `<div style="text-align:center;font-size:11px;color:var(--texto-muted);padding:8px 0;">Mostrando os 3 mais recentes de ${finalizados.length}</div>` : ''}
      </div>
    </div>
  `;
}

async function renderComandas() {
  if (!restauranteAtual) return;
  // Só os últimos 3 dias (o resto fica no Histórico) — antes trazia TODOS os pedidos e ficava lento
  const desde = new Date(Date.now() - 3*24*3600*1000).toISOString();
  const [{ data: pedidos }, { data: mesasAbertas }] = await Promise.all([
    db.from('pedidos')
      .select('*,pedido_itens(id,nome,quantidade,preco,observacao)')
      .eq('restaurante_id', restauranteAtual.id)
      .gte('criado_em', desde)
      .order('criado_em', {ascending: false})
      .limit(400),
    db.from('codigos_comanda')
      .select('*').eq('restaurante_id', restauranteAtual.id).eq('status', 'em_uso').order('aberta_em'),
    autoFinalizarEntregasAntigas()
  ]);

  const ehComanda = p => !!p.codigo_comanda_id || (p.observacao||'').includes('Modo: Consumir no local');
  const lista = (pedidos || []).filter(ehComanda);
  pedidosCache = lista;
  const novos = lista.filter(p => p.status === 'novo');
  const preparando = lista.filter(p => p.status === 'preparando');
  const finalizados = lista.filter(p => p.status === 'entrega' || p.status === 'entregue');

  function montaCard(p) {
    const telefone = extrairTelefone(p);
    const itensTxt = (p.pedido_itens||[]).map(i => `${i.quantidade}x ${esc(i.nome)}${i.observacao?' ('+esc(i.observacao)+')':''}`).join('<br>');
    const mesaMatch = (p.observacao||'').match(/Mesa\s+(\S+)/);
    return `
      <div class="kanban-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px;">
          <div class="pedido-num">#${p.id.slice(-4).toUpperCase()}</div>
          <div class="pedido-val">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
        </div>
        ${faixaAgendado(p)}
        ${faixaRetirada(p)}
        ${faixaPagamento(p)}
        ${mesaMatch ? `<div style="display:inline-block;background:var(--laranja);color:#fff;font-size:12px;font-weight:700;padding:3px 10px;border-radius:20px;margin-bottom:8px;">🍽️ Mesa ${esc(mesaMatch[1])}</div>` : ''}
        ${p.status === 'preparando' && p.aceito_em ? `<div style="display:inline-block;background:#FFF3E0;color:#B26A00;font-size:11px;font-weight:700;padding:3px 10px;border-radius:20px;margin-bottom:8px;margin-left:4px;">⏱️ ${tempoDecorridoTexto(p.aceito_em)} em preparo</div>` : ''}
        <div class="pedido-cliente" style="margin-bottom:8px;">${[p.endereco, p.bairro].filter(x => x && String(x).trim()).map(esc).join(' — ')}</div>
        <div style="font-size:12px;color:var(--texto-muted);margin-bottom:${p.lancado_por ? '4' : '10'}px;">${itensTxt}</div>
        ${p.lancado_por ? `<div style="font-size:11px;color:var(--texto-muted);margin-bottom:10px;">por ${esc(p.lancado_por)}</div>` : ''}
        ${obsFormatada(p)}
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${montaBotoesStatus(p, telefone)}
          <button class="btn-sm" onclick="imprimirComandaPorId('${p.id}')" title="Imprimir comanda">🖨️</button>
          ${impSepBotoesCartao(p)}
        </div>
      </div>
    `;
  }

  // O total de cada mesa aberta vem dos pedidos DA PRÓPRIA MESA (não só dos últimos 3 dias),
  // senão uma mesa aberta há mais tempo aparecia com R$ 0,00 e "0 pedido(s)".
  let pedidosDasMesas = [];
  if ((mesasAbertas||[]).length > 0) {
    const { data: pm } = await db.from('pedidos')
      .select('id,total,status,criado_em,codigo_comanda_id')
      .eq('restaurante_id', restauranteAtual.id)
      .in('codigo_comanda_id', mesasAbertas.map(m => m.id));
    pedidosDasMesas = pm || [];
  }
  // Pedido recusado ("cancelado") não conta no total da mesa. Mesa que só tem pedido recusado sai da lista (fica livre).
  const mesasComTotal = (mesasAbertas||[]).map(m => {
    const todosDaMesa = pedidosDasMesas.filter(p => p.codigo_comanda_id === m.id && dataDoBanco(p.criado_em) >= dataDoBanco(m.aberta_em));
    const pedidosDaMesa = todosDaMesa.filter(p => p.status !== 'cancelado');
    const total = pedidosDaMesa.reduce((s,p) => s + parseFloat(p.total||0), 0);
    return { ...m, total, qtdPedidos: pedidosDaMesa.length, soRecusados: todosDaMesa.length > 0 && pedidosDaMesa.length === 0 };
  }).filter(m => {
    if (!m.soRecusados) return true;
    // Mesas juntas em que todos os pedidos foram recusados: desfaz a junção (as mesas voltam a ser livres, cada uma no seu quadradinho)
    if (/[+\/]/.test(String(m.mesa || '')) && typeof mapaLiberarLinha === 'function') mapaLiberarLinha(m.id);
    return false;
  });

  document.getElementById('conteudo').innerHTML = `
    ${meuPapel !== 'garcom' ? '' : `<div class="card" style="margin-bottom:20px;text-align:center;">
      <button onclick="abrirLeitorQr()" style="width:100%;background:var(--laranja);color:#fff;border:none;border-radius:12px;padding:16px;font-size:17px;font-weight:700;cursor:pointer;">📷 Ler QR Code da comanda</button>
      <div style="font-size:12px;color:var(--texto-muted);margin-top:8px;">Aponte a câmera do celular para o QR Code do cartão da comanda.</div>
    </div>`}
    ${meuPapel === 'garcom' ? '' : `<div class="card" style="margin-bottom:20px;">
      <div class="card-titulo">🔍 Fechar conta pelo código de barras</div>
      <div style="font-size:12px;color:var(--texto-muted);margin-bottom:10px;">Passe o leitor no código de barras da comanda (ou digite o número e aperte Enter).</div>
      <input type="text" id="busca-codigo-barras" name="leitor_comanda_numero" inputmode="numeric" placeholder="Escaneie ou digite o número da comanda" style="font-size:16px;letter-spacing:2px;" onkeypress="if(event.key==='Enter')buscarComandaPorCodigo()" autocomplete="off" autocorrect="off" spellcheck="false">
    </div>`}
    ${mesasComTotal.length > 0 ? `
    <div class="card" id="mesas-abertas-lista" style="margin-bottom:20px;background:var(--laranja-light);border:1.5px dashed var(--laranja);">
      <div class="card-titulo">🍽️ Mesas abertas agora</div>
      ${mesasComTotal.map(m => `
        <div class="frete-row">
          <div style="flex:1;">
            <div style="font-size:14px;font-weight:600;">${m.mesa ? 'Mesa ' + esc(m.mesa) : '⚖️ Sem mesa (aguardando garçom)'}</div>
            <div style="font-size:12px;color:var(--texto-muted);">${m.qtdPedidos} pedido(s) · aberta desde ${dataDoBanco(m.aberta_em).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</div>
          </div>
          <div style="font-size:15px;font-weight:700;color:var(--laranja);margin-right:12px;">R$ ${m.total.toFixed(2).replace('.',',')}</div>
          <a href="?comanda=${m.id}" class="btn-sm" style="text-decoration:none;">${meuPapel === 'garcom' ? 'Lançar itens' : 'Ver / Fechar conta'}</a>
        </div>
      `).join('')}
    </div>
    ` : ''}
    ${meuPapel === 'garcom' ? (mesasComTotal.length === 0 ? '<div class="empty"><div class="empty-ico">🍽️</div><div class="empty-txt">Nenhuma mesa aberta no momento. Escaneie o QR de uma mesa pra começar.</div></div>' : '') : `
    <div style="font-size:14px;color:var(--texto-muted);margin-bottom:16px;">${lista.length} comanda(s) nos últimos 3 dias</div>
    <div class="kanban">
      <div class="kanban-col col-novo">
        <div class="kanban-col-titulo"><span class="kanban-dot novo"></span>Aguardando Confirmação <span class="kanban-count">${novos.length}</span></div>
        ${novos.length === 0 ? '<div class="kanban-empty">Nenhum pedido novo</div>' : novos.map(montaCard).join('')}
      </div>
      <div class="kanban-col col-prep">
        <div class="kanban-col-titulo"><span class="kanban-dot prep"></span>Em preparo <span class="kanban-count">${preparando.length}</span></div>
        ${preparando.length === 0 ? '<div class="kanban-empty">Nenhum pedido em preparo</div>' : preparando.map(montaCard).join('')}
      </div>
      <div class="kanban-col col-entrega">
        <div class="kanban-col-titulo"><span class="kanban-dot entrega"></span>Pronto/Servido <span class="kanban-count">${finalizados.length}</span></div>
        ${finalizados.length === 0 ? '<div class="kanban-empty">Nenhum pedido finalizado</div>' : finalizados.slice(0,3).map(montaCard).join('')}
        ${finalizados.length > 3 ? `<div style="text-align:center;font-size:11px;color:var(--texto-muted);padding:8px 0;">Mostrando os 3 mais recentes de ${finalizados.length}</div>` : ''}
      </div>
    </div>
    `}
  `;
  if (typeof mapaMesasInserir === 'function') mapaMesasInserir(mesasComTotal);   // mapa de mesas (só lojas com o recurso ligado)
  document.getElementById('busca-codigo-barras')?.focus();
}

async function renderAvaliacoes() {
  if (!restauranteAtual) return;
  const { data: pedidos } = await db.from('pedidos')
    .select('id,criado_em,total,avaliacao,observacao,pedido_itens(nome)')
    .eq('restaurante_id', restauranteAtual.id)
    .not('avaliacao', 'is', null)
    .order('criado_em', {ascending: false});

  const media = (pedidos||[]).length ? ((pedidos||[]).reduce((s,p)=>s+p.avaliacao,0) / (pedidos||[]).length) : 0;
  const ruins = (pedidos||[]).filter(p => p.avaliacao <= 2);

  document.getElementById('conteudo').innerHTML = `
    <div class="metricas" style="margin-bottom:24px;">
      <div class="metrica"><div class="metrica-label">Nota média</div><div class="metrica-val laranja">${media.toFixed(1)} ⭐</div></div>
      <div class="metrica"><div class="metrica-label">Total de avaliações</div><div class="metrica-val">${(pedidos||[]).length}</div></div>
      <div class="metrica"><div class="metrica-label">Avaliações ruins (1-2⭐)</div><div class="metrica-val" style="color:${ruins.length>0?'#C0392B':'inherit'};">${ruins.length}</div></div>
    </div>

    <div class="card">
      <div class="card-titulo">Todas as avaliações</div>
      ${(pedidos||[]).length === 0 ? '<div class="empty"><div class="empty-ico">⭐</div><div class="empty-txt">Nenhuma avaliação recebida ainda</div></div>' :
        (pedidos||[]).map(p => {
          const ruim = p.avaliacao <= 2;
          const telefone = extrairTelefone(p);
          const itensTxt = (p.pedido_itens||[]).map(i => esc(i.nome)).join(', ');
          return `
          <div class="frete-row" style="${ruim?'background:#FBE9E7;border-radius:8px;padding:10px;margin-bottom:6px;':''}">
            <div style="flex:1;">
              <div style="font-size:15px;">${'⭐'.repeat(p.avaliacao)}${'☆'.repeat(5-p.avaliacao)}</div>
              <div style="font-size:12px;color:var(--texto-muted);margin-top:2px;">#${p.id.slice(-4).toUpperCase()} · ${dataDoBanco(p.criado_em).toLocaleDateString('pt-BR')} · R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
              ${itensTxt ? `<div style="font-size:12px;color:var(--texto-muted);margin-top:2px;">${itensTxt}</div>` : ''}
            </div>
            ${ruim && telefone ? `<button class="btn-sm" onclick="window.open('https://wa.me/${telefone.replace(/\D/g,'')}?text=${encodeURIComponent('Olá! Vimos que sua última experiência não foi das melhores. Podemos conversar sobre o que houve?')}','wa_servidelivery')">💬 Entrar em contato</button>` : ''}
          </div>
        `;
        }).join('')
      }
    </div>
  `;
}

// ===== AGENDADOS PARA HOJE: lista no topo de Pedidos, com botão pra confirmar com o cliente no WhatsApp =====
function dataDoAgendamento(p) {
  const t = textoAgendamento(p);
  const m = t.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+às\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const ano = m[3] ? parseInt(m[3]) : new Date().getFullYear();
  return { dia: parseInt(m[1]), mes: parseInt(m[2]), ano, hora: m[4].padStart(2,'0') + ':' + m[5] };
}
function blocoAgendadosHoje(lista) {
  const h = new Date();
  const ativos = (lista || []).filter(p => p.status === 'novo' || p.status === 'preparando');
  const comData = ativos.map(p => ({ p, ag: dataDoAgendamento(p) })).filter(x => x.ag);
  const hoje = comData.filter(x => x.ag.dia === h.getDate() && x.ag.mes === h.getMonth() + 1 && x.ag.ano === h.getFullYear())
    .sort((a, b) => a.ag.hora.localeCompare(b.ag.hora));
  const outros = comData.length - hoje.length;
  if (!hoje.length && !outros) return '';
  const linhas = hoje.map(({ p, ag }) => {
    const nome = ((p.observacao || '').match(/Nome:\s*([^\n]+)/) || [])[1]?.trim() || 'Cliente';
    const pago = (p.observacao || '').includes('JÁ PAGO');
    return `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:#fff;border:1px solid #E0B400;border-radius:8px;padding:8px 10px;margin-top:6px;">
      <b style="font-size:15px;color:#C00000;">⏰ ${ag.hora}</b>
      <span style="font-size:13px;font-weight:700;">#${p.id.slice(-4).toUpperCase()}</span>
      <span style="font-size:13px;">${esc(nome)} · ${tipoAgendamento(p) === 'ENTREGA' ? 'Entrega' : 'Retirada'} · R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</span>
      <span style="font-size:11px;font-weight:800;padding:2px 8px;border-radius:10px;color:#fff;background:${pago ? '#0F6E56' : '#B42318'};">${pago ? '✅ PAGO' : 'NÃO PAGO'}</span>
      ${meuPapel === 'garcom' ? '' : `<button class="btn-sm" style="margin-left:auto;background:#25D366;color:#fff;border:none;font-weight:700;" onclick="confirmarAgendadoWhats('${p.id}')">💬 Confirmar com o cliente</button>`}
    </div>`;
  }).join('');
  return `<div style="background:#FFF7CC;border:2px solid #E0B400;border-radius:10px;padding:12px 14px;margin-bottom:16px;">
    <div style="font-size:14px;font-weight:800;color:#7A5A00;">📅 Agendados para hoje (${hoje.length})</div>
    ${hoje.length ? linhas : '<div style="font-size:12px;color:#7A5A00;margin-top:4px;">Nenhum pedido agendado para hoje.</div>'}
    ${outros > 0 ? `<div style="font-size:12px;color:#7A5A00;margin-top:8px;">Mais ${outros} pedido(s) agendado(s) para outros dias (aparecem nos cartões abaixo).</div>` : ''}
  </div>`;
}
function confirmarAgendadoWhats(id) {
  const p = pedidosCache.find(x => x.id === id);
  if (!p) { toast('Pedido não encontrado.', 'erro'); return; }
  const ag = dataDoAgendamento(p);
  let fone = (extrairTelefone(p) || '').replace(/\D/g, '');
  if (!fone) { toast('Esse pedido não tem telefone do cliente.', 'erro'); return; }
  if (fone.length <= 11) fone = '55' + fone;
  const nome = ((p.observacao || '').match(/Nome:\s*([^\n]+)/) || [])[1]?.trim() || '';
  const tipo = tipoAgendamento(p) === 'ENTREGA' ? 'a entrega' : 'a retirada';
  const msg = `Olá${nome ? ', ' + nome : ''}! Aqui é do ${restauranteAtual?.nome || 'restaurante'}. Seu pedido #${p.id.slice(-4).toUpperCase()} está agendado para hoje às ${ag ? ag.hora : ''} (${tipo}). Está tudo certo? Responda SIM para a gente confirmar e preparar o seu pedido. 😊`;
  window.open(`https://wa.me/${fone}?text=${encodeURIComponent(msg)}`, 'wa_servidelivery');
}

function extrairTelefone(p) {
  const match = (p.observacao||'').match(/Telefone:\s*([^\n]+)/);
  return match ? match[1].trim() : null;
}

// ===== Pedido de comanda (mesa) ou de delivery? =====
function ehComandaPedido(p) {
  return !!p.codigo_comanda_id || (p.observacao || '').includes('Modo: Consumir no local');
}

// ===== Ajustes por aparelho: aceitar sozinho e imprimir sozinho (delivery e comanda separados) =====
function ajusteAparelho(chave, padrao) {
  try {
    const v = localStorage.getItem(chave + '_' + restauranteAtual.id);
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return padrao;
}
// Só comandas (mesas) podem ser aceitas sozinhas. Delivery o dono aceita sempre (várias formas de pagamento).
function aceitarAutoPara(ehCom) { return ehCom ? ajusteAparelho('aceitar_auto_comanda', false) : false; }
function imprimirAutoPara(ehCom) {
  // delivery usa a chave antiga (imprimir_auto); comanda usa a sua e, se nunca mexeram, segue a do delivery
  const delivery = ajusteAparelho('imprimir_auto', true);
  return ehCom ? ajusteAparelho('imprimir_auto_comanda', delivery) : delivery;
}

// Texto "Seu pedido" que vai pro cliente no WhatsApp quando o dono aceita (itens, frete e total)
function blocoItensWhats(ped) {
  const din = v => 'R$ ' + (parseFloat(v) || 0).toFixed(2).replace('.', ',');
  const itens = ped.pedido_itens || [];
  const sub = itens.reduce((s, i) => s + (parseFloat(i.preco) || 0) * (i.quantidade || 1), 0);
  const frete = parseFloat(ped.frete) || 0;
  const total = parseFloat(ped.total) || 0;
  const ehDelivery = /Modo:\s*Delivery/i.test(ped.observacao || '');
  const linhas = ['*Seu pedido:*'];
  itens.forEach(i => linhas.push(`${i.quantidade}x ${i.nome}${i.observacao ? ' (' + i.observacao + ')' : ''} — ${din((parseFloat(i.preco) || 0) * (i.quantidade || 1))}`));
  if (ehDelivery || frete > 0) linhas.push(`Frete: ${frete > 0 ? din(frete) : 'Grátis'}`);
  const desc = sub + frete - total;
  if (desc > 0.009) linhas.push(`Desconto: - ${din(desc)}`);
  linhas.push(`*Total: ${din(total)}*`);
  return linhas.join('\n');
}

// Aceita sozinho os pedidos novos (só no aparelho que ligou a chave) e imprime se estiver ligado
var autoAceitando = false;
async function autoAceitarPedidos() {
  if (!restauranteAtual || meuPapel === 'garcom' || autoAceitando) return;
  const aD = aceitarAutoPara(false), aC = aceitarAutoPara(true);
  if (!aD && !aC) return;
  autoAceitando = true;
  try {
    const { data } = await db.from('pedidos')
      .select('*,pedido_itens(nome,quantidade,preco,observacao)')
      .eq('restaurante_id', restauranteAtual.id).eq('status', 'novo').order('criado_em');
    for (const p of data || []) {
      const com = ehComandaPedido(p);
      if (com ? !aC : !aD) continue;
      // Pix manual (cliente manda comprovante) precisa de conferência: fica esperando o dono
      if (!com) { const d = dadosPagamento(p); if (d && d.pixManual) continue; }
      // "Reserva" o pedido: só segue se ele ainda estava novo (evita aceitar/imprimir duas vezes)
      const { data: ok } = await db.from('pedidos')
        .update({ status: 'preparando', aceito_em: new Date().toISOString() })
        .eq('id', p.id).eq('status', 'novo').select('id');
      if (!ok || !ok.length) continue;
      p.status = 'preparando';
      pedidosCache = [p, ...(pedidosCache || []).filter(x => x.id !== p.id)];
      toast(`✅ Pedido #${p.id.slice(-4).toUpperCase()} aceito automaticamente`, 'ok');
      if (imprimirAutoPara(com)) imprimirComandaAuto(p);
    }
  } catch (e) {
    console.error('autoAceitarPedidos', e);
  } finally {
    autoAceitando = false;
  }
}

function imprimirComandaPorId(id) {
  const pedido = pedidosCache.find(p => p.id === id);
  if (!pedido) { toast('Pedido não encontrado pra imprimir.', 'erro'); return; }
  imprimirComanda(pedido);
}

// Pedido agendado: devolve "dd/mm às hh:mm" (ou '' se o pedido não for agendado)
function textoAgendamento(p) {
  let m = String(p.observacao || '').match(/Agendado para:\s*(\S+)\s+às\s+(\d{1,2}:\d{2})/);
  if (!m) m = String(p.endereco || '').match(/Retirada no local\s+—\s+(\S+)\s+às\s+(\d{1,2}:\d{2})/);
  if (!m) return '';
  let d = m[1];
  const iso = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) d = `${iso[3]}/${iso[2]}/${iso[1]}`;
  return `${d} às ${m[2]}`;
}
function tipoAgendamento(p) {
  return /Modo:\s*Delivery/i.test(p.observacao || '') ? 'ENTREGA' : 'RETIRADA';
}
// Informa com clareza se o pedido JÁ FOI PAGO ou se o dono precisa COBRAR (dinheiro/maquininha)
function dadosPagamento(p) {
  const obs = p.observacao || '';
  if (obs.includes('JÁ PAGO')) return { pago: true, online: obs.includes('Cartão online') ? 'NO CARTÃO' : 'NO PIX' };
  if (/Mesa\s+\S+/.test(obs) || p.codigo_comanda_id) return null; // comanda: paga ao fechar a mesa
  const forma = (obs.match(/Pagamento:\s*([^\n(]+)/) || [])[1]?.trim();
  if (!forma) return null;
  const quando = /Modo:\s*Retirar/i.test(obs) ? 'NA RETIRADA' : (/Modo:\s*Consumir/i.test(obs) ? 'NO LOCAL' : 'NA ENTREGA');
  const trocoPara = parseFloat((obs.match(/troco para R\$\s*([\d.,]+)/i) || [])[1]?.replace(',', '.'));
  const total = parseFloat(p.total) || 0;
  const dinheiro = /dinheiro/i.test(forma);
  const pixManual = /^pix$/i.test(forma); // Pix direto na chave do restaurante: precisa conferir o comprovante
  return { pago: false, forma, quando, dinheiro, pixManual, trocoPara: isNaN(trocoPara) ? null : trocoPara, total };
}

function faixaPagamento(p) {
  const d = dadosPagamento(p);
  if (!d) return '';
  if (d.pago) return `<div style="background:#0F6E56;color:#fff;font-size:13px;font-weight:800;padding:7px 10px;border-radius:8px;margin-bottom:8px;text-align:center;letter-spacing:.3px;">✅ PAGO ${d.online} — não cobrar do cliente</div>`;
  const reais = v => 'R$ ' + v.toFixed(2).replace('.', ',');
  if (d.pixManual) return `<div style="background:#C2410C;color:#fff;padding:8px 10px;border-radius:8px;margin-bottom:8px;text-align:center;"><div style="font-size:13px;font-weight:900;letter-spacing:.3px;">📲 PIX NA CHAVE — CONFERIR O COMPROVANTE antes de liberar</div><div style="font-size:12px;font-weight:700;margin-top:3px;">Valor esperado: ${reais(d.total)}</div></div>`;
  let linha = d.dinheiro ? `💵 NÃO PAGO — COBRAR EM DINHEIRO ${d.quando}` : `💳 NÃO PAGO — COBRAR NA MAQUININHA (${esc(d.forma)}) ${d.quando}`;
  let extra = `Cobrar ${reais(d.total)}`;
  if (d.dinheiro) extra += d.trocoPara ? ` · Cliente paga com ${reais(d.trocoPara)} · Levar troco de ${reais(Math.max(0, d.trocoPara - d.total))}` : ' · Sem troco';
  return `<div style="background:#B42318;color:#fff;padding:8px 10px;border-radius:8px;margin-bottom:8px;text-align:center;"><div style="font-size:13px;font-weight:900;letter-spacing:.3px;">${linha}</div><div style="font-size:12px;font-weight:700;margin-top:3px;">${extra}</div></div>`;
}

function badgeNaoPago(p) {
  const d = dadosPagamento(p);
  if (!d || d.pago) return '';
  return ` <span style="background:${d.pixManual ? '#C2410C' : '#B42318'};color:#fff;font-size:10px;font-weight:800;padding:2px 8px;border-radius:10px;">${d.pixManual ? '📲 CONFERIR PIX' : (d.dinheiro ? '💵 NÃO PAGO' : '💳 NÃO PAGO')}</span>`;
}

// Faixa azul para retirada no local (quando NÃO é agendada; a agendada já tem a faixa amarela)
function ehRetirada(p) {
  return /Modo:\s*Retirar/i.test(p.observacao || '') && !p.codigo_comanda_id;
}
function faixaRetirada(p) {
  if (!ehRetirada(p) || textoAgendamento(p)) return '';
  return `<div style="background:#1D4ED8;color:#fff;font-size:13px;font-weight:800;padding:7px 10px;border-radius:8px;margin-bottom:8px;text-align:center;letter-spacing:.3px;">🏃 RETIRADA NO LOCAL — o cliente vem buscar</div>`;
}
function badgeRetirada(p) {
  if (!ehRetirada(p)) return '';
  return ' <span style="background:#1D4ED8;color:#fff;font-size:10px;font-weight:800;padding:2px 8px;border-radius:10px;">🏃 RETIRADA</span>';
}

function faixaAgendado(p) {
  const t = textoAgendamento(p);
  if (!t) return '';
  return `<div style="background:#FFD60A;color:#C00000;font-size:14px;font-weight:900;padding:8px 10px;border-radius:8px;margin-bottom:8px;text-align:center;border:2px solid #C00000;letter-spacing:.3px;">⏰ ${tipoAgendamento(p)} AGENDADA PARA ${esc(t)}</div>`;
}

// ===== PAPEL AJUSTADO (bobina térmica): imprime UMA folha só, do tamanho exato da comanda =====
// Vale para todas as lojas. Para desligar num aparelho específico: localStorage 'papel_ajustado' = 'false'.
function usarPapelAjustado() {
  try {
    const v = localStorage.getItem('papel_ajustado');
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return true;
}

function imprimirPapelAjustado() {
  const antigo = document.getElementById('sd-papel-ajustado');
  if (antigo) antigo.remove();
  const el = document.getElementById('comanda-print');
  if (!usarPapelAjustado() || !el) { window.print(); return; }
  let st = null;
  try {
    const LARG = 72, PAGINA = 76; // mm: escrita de 72 mm dentro do papel de 76 mm
    // 1) copia as regras de estilo da comanda que existem só para impressão, para poder medir na tela
    let regras = '';
    for (const folha of document.styleSheets) {
      let lista; try { lista = folha.cssRules; } catch (e) { continue; }
      for (const r of lista) {
        if (r.type === 4 && /print/.test(r.media.mediaText)) {
          for (const rr of r.cssRules) {
            if (rr.selectorText && rr.selectorText.indexOf('comanda-print') >= 0 && rr.selectorText.indexOf('body') < 0) regras += rr.cssText + '\n';
          }
        }
      }
    }
    const medir = document.createElement('style');
    medir.id = 'sd-papel-medir';
    medir.textContent = regras + `#comanda-print{display:block !important;position:absolute !important;left:-9999px !important;top:0 !important;visibility:hidden !important;width:${LARG}mm !important;margin:0 !important;}`;
    document.head.appendChild(medir);
    const alturaPx = el.getBoundingClientRect().height;
    medir.remove();
    // 2) altura em milímetros + uma folguinha embaixo (para o corte da guilhotina não pegar a escrita)
    const alturaMm = Math.ceil(alturaPx * 25.4 / 96) + 8;
    st = document.createElement('style');
    st.id = 'sd-papel-ajustado';
    st.textContent = `@page{size:${PAGINA}mm ${alturaMm}mm;margin:0;}
    @media print{
      html,body{height:auto !important;min-height:0 !important;margin:0 !important;padding:0 !important;overflow:visible !important;background:#fff !important;}
      #comanda-print{width:${LARG}mm !important;margin:0 ${(PAGINA - LARG) / 2}mm !important;padding:0 !important;page-break-after:avoid !important;page-break-inside:auto !important;}
    }`;
    document.head.appendChild(st);
  } catch (e) {
    console.error('Papel ajustado falhou, imprimindo do jeito normal:', e);
    if (st) st.remove();
  }
  window.print();
  setTimeout(() => { const s = document.getElementById('sd-papel-ajustado'); if (s) s.remove(); }, 1500);
}

function imprimirComanda(p, forcarNormal) {
  // "Não imprimir as bebidas" (só comandas, só quem ligou neste aparelho): tira a bebida do papel;
  // pedido só de bebida não imprime. Se der qualquer problema, imprime tudo do jeito de sempre.
  if (!forcarNormal && !p.__semBebidas && ehComandaPedido(p) && typeof semBebidasAtivo === 'function' && semBebidasAtivo()
      && !(typeof impressaoSeparadaAtiva === 'function' && impressaoSeparadaAtiva())) {
    semBebidasFiltrar(p).then(r => {
      if (r.vazio) { toast('Pedido só de bebidas: não imprimiu (fica só no sistema).', 'ok'); return; }
      imprimirComanda(r.pedido, forcarNormal);
    }).catch(e => {
      console.error('Filtro de bebidas falhou, imprimindo tudo:', e);
      imprimirComanda(Object.assign({}, p, { __semBebidas: true }), forcarNormal);
    });
    return;
  }
  // Comanda com comida e bebida em impressoras diferentes (só quem ligou isso neste aparelho).
  // Se der qualquer problema, imprime do jeito normal logo em seguida.
  if (!forcarNormal && ehComandaPedido(p) && typeof impressaoSeparadaAtiva === 'function' && impressaoSeparadaAtiva()) {
    imprimirSeparado(p).catch(e => {
      console.error('Impressão separada falhou, imprimindo normal:', e);
      toast('Não consegui usar as duas impressoras. Imprimindo do jeito normal.', 'erro');
      imprimirComanda(p, true);
    });
    return;
  }
  const printCardapio = document.getElementById('print-cardapio');
  if (printCardapio) printCardapio.innerHTML = '';

  const obs = p.observacao || '';
  const nome = (obs.match(/Nome:\s*([^\n]+)/) || [])[1]?.trim() || 'Cliente';
  const telefone = (obs.match(/Telefone:\s*([^\n]+)/) || [])[1]?.trim() || '';
  const modo = (obs.match(/Modo:\s*([^\n]+)/) || [])[1]?.trim() || '';
  const pagamento = (obs.match(/Pagamento:\s*([^\n]+)/) || [])[1]?.trim() || '';
  const obsGeral = (obs.match(/Obs:\s*([^\n]+)/) || [])[1]?.trim() || '';

  let tamLetra = 'normal';
  try {
    tamLetra = localStorage.getItem('imprimir_tam_' + restauranteAtual.id) || 'normal';
  } catch (e) {}
  document.getElementById('comanda-print').className =
    (tamLetra === 'gigante' ? 'cp-gg' : tamLetra === 'extra' ? 'cp-xg' : (tamLetra === 'grande' ? 'cp-g' : ''));

  // Comanda (mesa): o número da mesa vai grande no topo, em negrito
  const ehCom = ehComandaPedido(p);
  const mesa = ehCom ? ((obs.match(/Mesa\s+(\S+)/) || [])[1] || (String(p.endereco || '').match(/Mesa\s+(\S+)/) || [])[1] || '') : '';
  const ehDelivery = /Modo:\s*Delivery/i.test(obs);
  const frete = parseFloat(p.frete) || 0;
  // Pedido editado depois de ir para a cozinha: faixa grande no topo do papel novo
  const faixaAlterado = p.__alterado
    ? '<div style="text-align:center;font-weight:900;font-size:20px;border:3px solid #000;padding:6px;margin:0 0 6px;">*** PEDIDO ALTERADO ***</div><div style="text-align:center;font-weight:800;font-size:13px;margin-bottom:6px;">Jogue fora o papel anterior deste pedido</div>'
    : '';

  // Impressão anterior: continua igual nas outras lojas até a impressão nova ser aprovada.
  if (!usarTelaPedidosNova()) {
    const itensHtml = (p.pedido_itens||[]).map(i => `
      <div class="cp-item">${i.quantidade}x ${esc(i.nome)}${i.observacao ? `<br>&nbsp;&nbsp;Obs: ${esc(i.observacao)}` : ''}</div>
    `).join('');
  const linhaFrete = ehDelivery ? `<div class="cp-info">Frete: ${frete > 0 ? 'R$ ' + frete.toFixed(2).replace('.', ',') : 'Grátis'}</div>` : '';
    document.getElementById('comanda-print').innerHTML = `
      ${faixaAlterado}
      ${mesa ? `<div class="cp-mesa">MESA ${esc(mesa)}</div>` : ''}
      <h2>${esc(restauranteAtual?.nome) || 'Pedido'}</h2>
      <div style="text-align:center;">Pedido #${p.id.slice(-4).toUpperCase()}</div>
      <div style="text-align:center;">${dataDoBanco(p.criado_em).toLocaleString('pt-BR')}</div>
      <div class="cp-linha"></div>
      <div class="cp-info">${esc(modo || (ehCom ? 'Comanda' : ''))}</div>
      ${ehCom && nome === 'Cliente' ? '' : `<div class="cp-info">Cliente: ${esc(nome)}</div>`}
      ${telefone ? `<div class="cp-info">Tel: ${esc(telefone)}</div>` : ''}
      ${textoAgendamento(p) ? `<div style="text-align:center;font-weight:900;font-size:16px;border:2px solid #000;padding:4px;margin:4px 0;">*** ${tipoAgendamento(p)} AGENDADA PARA ${esc(textoAgendamento(p))} ***</div>` : ''}
      ${p.endereco ? `<div class="cp-info">End: ${esc(p.endereco)}</div>` : ''}
      ${p.bairro ? `<div class="cp-info">Bairro: ${esc(p.bairro)}</div>` : ''}
      <div class="cp-linha"></div>
      ${itensHtml}
      <div class="cp-linha"></div>
      <div class="cp-info">Pagamento: ${esc(pagamento)}</div>
      ${obsGeral ? `<div class="cp-item">Obs geral: ${esc(obsGeral)}</div>` : ''}
      ${linhaFrete}
      <div class="cp-total">TOTAL: R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</div>
    `;
    imprimirPapelAjustado();
    return;
  }

  const reais = v => 'R$ ' + (parseFloat(v) || 0).toFixed(2).replace('.', ',');
  const ret = ehRetirada(p);
  const itens = p.pedido_itens || [];
  const subtotal = itens.reduce((t, i) => t + (parseFloat(i.preco) || 0) * (parseInt(i.quantidade) || 1), 0);
  const totalPedido = parseFloat(p.total) || 0;
  const desconto = Math.round((subtotal + frete - totalPedido) * 100) / 100;
  const parteImp = p.__parte || ''; // 'COZINHA' ou 'BEBIDAS' (impressão separada): papel sem preços e sem pagamento
  const itensHtml = itens.map(i => `
    <div class="cp-par cp-item cp-prod"><span>${parseInt(i.quantidade) || 1}x ${esc(i.nome)}</span>${parteImp ? '' : `<span>${reais((parseFloat(i.preco) || 0) * (parseInt(i.quantidade) || 1))}</span>`}</div>
    ${i.observacao ? `<div class="cp-info cp-prod">&nbsp;&nbsp;Obs: ${esc(i.observacao)}</div>` : ''}
  `).join('');

  const tipoPedido = ehCom ? 'COMANDA' : (ret ? 'RETIRADA' : 'ENTREGA');
  const d = dadosPagamento(p);
  let blocoPagamento = '';
  if (d) {
    const forma = d.pago ? (d.online === 'NO CARTÃO' ? 'Cartão online' : 'Pix online') : d.forma;
    const valorCobrar = reais(d.total > 0 ? d.total : totalPedido);
    const aviso = d.pago ? 'NÃO COBRAR (JÁ PAGO)' : (d.pixManual ? 'CONFERIR O COMPROVANTE DO PIX' : 'COBRAR ' + valorCobrar);
    let troco = '';
    if (!d.pago && d.pixManual) {
      troco = `<div class="cp-info">Valor do Pix: ${valorCobrar}</div>`;
    } else if (!d.pago && d.dinheiro) {
      troco = d.trocoPara
        ? `<div class="cp-par cp-info"><span>Cliente vai pagar com</span><span>${reais(d.trocoPara)}</span></div><div class="cp-par cp-prod"><span>DEVOLVER AO CLIENTE</span><span>${reais(Math.max(0, d.trocoPara - d.total))}</span></div>`
        : `<div class="cp-info">Cliente tem o valor certo, sem troco</div>`;
    }
    blocoPagamento = `<div class="cp-linha"></div><div class="cp-tit">PAGAMENTO</div><div class="cp-info">${esc(forma)}</div><div class="cp-caixa">${aviso}</div>${troco}`;
  } else if (pagamento) {
    blocoPagamento = `<div class="cp-linha"></div><div class="cp-tit">PAGAMENTO</div><div class="cp-info">${esc(pagamento)}</div>`;
  }

  const temCliente = ehCom ? (nome !== 'Cliente' || !!telefone) : true;
  const blocoCliente = temCliente ? `
    <div class="cp-linha"></div>
    <div class="cp-tit">CLIENTE</div>
    ${ehCom && nome === 'Cliente' ? '' : `<div class="cp-info">${esc(nome)}</div>`}
    ${telefone ? `<div class="cp-info">Tel: ${esc(telefone)}</div>` : ''}
    ${p.endereco && !ehCom ? `<div class="cp-info">${ret ? '' : 'End: '}${esc(p.endereco)}</div>` : ''}
    ${p.bairro ? `<div class="cp-info">Bairro: ${esc(p.bairro)}</div>` : ''}` : '';

  document.getElementById('comanda-print').innerHTML = `
    ${faixaAlterado}
    ${mesa ? `<div class="cp-mesa">MESA ${esc(mesa)}</div>` : ''}
    <h2>${esc(restauranteAtual?.nome) || 'Pedido'}</h2>
    <div style="text-align:center;">Pedido #${p.id.slice(-4).toUpperCase()}</div>
    <div style="text-align:center;">${dataDoBanco(p.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
    <div class="cp-caixa">${tipoPedido}</div>
    ${parteImp ? `<div style="text-align:center;font-weight:900;font-size:22px;background:#000;color:#fff;margin:6px 0;padding:6px;">${parteImp}</div>` : ''}
    ${textoAgendamento(p) ? `<div style="text-align:center;font-weight:900;font-size:16px;border:2px solid #000;padding:4px;margin:4px 0;">*** ${tipoAgendamento(p)} AGENDADA PARA ${esc(textoAgendamento(p))} ***</div>` : ''}
    <div class="cp-linha"></div>
    <div class="cp-tit">ITENS</div>
    ${itensHtml}
    ${obsGeral ? `<div class="cp-info" style="margin-top:4px;">Obs do pedido: ${esc(obsGeral)}</div>` : ''}
    ${parteImp ? '' : `${blocoCliente}
    ${blocoPagamento}
    <div class="cp-linha"></div>
    <div class="cp-par cp-info"><span>Subtotal</span><span>${reais(subtotal)}</span></div>
    ${ehDelivery ? `<div class="cp-par cp-info"><span>Frete</span><span>${frete > 0 ? reais(frete) : 'Grátis'}</span></div>` : ''}
    ${desconto > 0.009 ? `<div class="cp-par cp-info"><span>Desconto</span><span>- ${reais(desconto)}</span></div>` : ''}
    <div class="cp-par cp-total"><span>TOTAL</span><span>${reais(totalPedido)}</span></div>`}
    ${(ehCom && p.lancado_por) ? `<div class="cp-linha"></div><div style="text-align:center;font-size:16px;font-weight:800;margin-top:2px;">${p.lancado_por === 'Dono' ? 'Atendente' : 'Garçom'}: ${esc(p.lancado_por)}</div>` : ''}
    ${impressaoNaoFiscalAtiva() ? '<div class="cp-linha"></div><div style="text-align:center;font-size:13px;font-weight:700;margin-top:4px;">NÃO É DOCUMENTO FISCAL</div>' : ''}
  `;
  imprimirPapelAjustado();
}

// Linha "NÃO É DOCUMENTO FISCAL" no fim da comanda impressa. Por enquanto só na loja Demo
// (localStorage 'print_nao_fiscal' = 'true' liga / 'false' desliga neste aparelho).
function impressaoNaoFiscalAtiva() {
  try {
    const v = localStorage.getItem('print_nao_fiscal');
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return true; // liberado para todas as lojas
}

function tempoDecorridoTexto(dataIso) {
  if (!dataIso) return null;
  const min = Math.floor((Date.now() - new Date(dataIso).getTime()) / 60000);
  if (min < 1) return 'agora mesmo';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h}h${m > 0 ? m+'min' : ''}`;
}

function montaBotoesStatus(p, telefone) {
  if (meuPapel === 'garcom') return '';
  const nomeMatch = (p.observacao||'').match(/Nome:\s*([^\n]+)/);
  const nomeCliente = nomeMatch ? nomeMatch[1].trim() : 'Cliente';
  const ehComanda = !!p.codigo_comanda_id;

  if (p.status === 'novo') {
    return `
      <button class="btn-sm" style="background:var(--verde);color:#fff;border:none;" onclick="avancarStatus('${p.id}','preparando','${nomeCliente.replace(/'/g,"")}','${telefone||''}','${p.id.slice(-4).toUpperCase()}')">${ehComanda ? 'Enviar para Cozinha' : 'Aceitar pedido'}</button>
      <button class="btn-sm perigo" onclick="mudarStatus('${p.id}','cancelado')">Recusar</button>
      ${typeof editarComandaPode === 'function' && editarComandaPode(p) ? `<button class="btn-sm" onclick="editarComandaAbrir('${p.id}')">✏️ ${ehComanda ? 'Editar comanda' : 'Editar pedido'}</button>` : ''}
    `;
  }
  if (p.status === 'preparando') {
    return `<button class="btn-sm" style="background:var(--laranja);color:#fff;border:none;" onclick="avancarStatus('${p.id}','entrega','${nomeCliente.replace(/'/g,"")}','${telefone||''}','${p.id.slice(-4).toUpperCase()}')">${ehComanda ? 'Pronto para Servir' : 'Pedido pronto, saiu p/ entrega'}</button>
      ${typeof editarComandaPode === 'function' && editarComandaPode(p) ? `<button class="btn-sm" onclick="editarComandaAbrir('${p.id}')">✏️ ${ehComanda ? 'Editar comanda' : 'Editar pedido'}</button>` : ''}`;
  }
  if (ehComanda) {
    return `<button class="btn-sm" disabled style="background:#ccc;color:#fff;border:none;cursor:default;">Servido</button>`;
  }
  if (p.status === 'entrega') {
    return `<button class="btn-sm" style="background:var(--texto);color:#fff;border:none;" onclick="mudarStatus('${p.id}','entregue')">Marcar como entregue</button>`;
  }
  return `<span class="badge badge-entregue">Entregue</span>`;
}

async function avancarStatus(id, novoStatus, nomeCliente, telefone, numPedido) {
  if (typeof chamadoAtenderDoPedido === 'function') chamadoAtenderDoPedido(id);
  const dadosUpdate = { status: novoStatus };
  if (novoStatus === 'preparando') dadosUpdate.aceito_em = new Date().toISOString();
  if (novoStatus === 'entrega') dadosUpdate.saiu_entrega_em = new Date().toISOString();
  await db.from('pedidos').update(dadosUpdate).eq('id', id);
  toast('Status atualizado!', 'ok');

  const avisosConfig = restauranteAtual?.avisos_whatsapp || {};
  const chaveConfigAviso = novoStatus === 'entregue' ? 'entrega' : novoStatus;
  const configAviso = avisosConfig[chaveConfigAviso];
  // Compatibilidade: formato antigo era só true/false; o novo é {ativo, texto}
  const avisoAtivo = chaveConfigAviso === 'preparando'
    ? (typeof configAviso === 'object' && configAviso !== null ? configAviso.ativo === true : configAviso === true) // "Pedido confirmado": desligado de fábrica
    : (typeof configAviso === 'object' && configAviso !== null ? configAviso.ativo !== false : configAviso !== false);
  const textoCustom = typeof configAviso === 'object' && configAviso !== null ? configAviso.texto : null;

  if (telefone && avisoAtivo) {
    const padroes = {
      preparando: `Olá %cliente%! Seu pedido #%pedido% foi confirmado e já está sendo preparado.`,
      entrega: `Seu pedido #%pedido% está pronto e saiu para entrega! Chegará em breve.`,
      entregue: `Seu pedido #%pedido% está pronto e saiu para entrega! Chegará em breve.`
    };
    const modelo = textoCustom || padroes[novoStatus];
    if (modelo) {
      // Link para o cliente acompanhar o pedido (sempre vai junto, exceto ao marcar como entregue)
      // O link precisa ter o endereço da loja (/slug). Só com "/" ele caía no site institucional.
      const linkAcomp = `${window.location.origin}/${restauranteAtual?.slug || 'painel'}?acompanhar=${id}`;
      const pedAceito = (pedidosCache || []).find(x => x.id === id);
      const blocoItens = pedAceito ? blocoItensWhats(pedAceito) : '';
      let msg = modelo.replace(/%cliente%/g, nomeCliente).replace(/%pedido%/g, numPedido).replace(/%link%/g, linkAcomp).replace(/%itens%/g, blocoItens);
      // Ao aceitar, o cliente recebe também o que comprou (itens, valor de cada um, frete e total)
      if (novoStatus === 'preparando' && blocoItens && !modelo.includes('%itens%')) {
        msg += `\n\n${blocoItens}`;
      }
      if (novoStatus !== 'entregue' && !modelo.includes('%link%')) {
        msg += `\n\nAcompanhe seu pedido: ${linkAcomp}`;
      }
      const fone = telefone.replace(/\D/g, '');
      window.open(`https://wa.me/${fone}?text=${encodeURIComponent(msg)}`, 'wa_servidelivery');
    }
  }

  if (novoStatus === 'preparando') {
    const pedParaImprimir = (pedidosCache || []).find(x => x.id === id);
    if (imprimirAutoPara(pedParaImprimir ? ehComandaPedido(pedParaImprimir) : false)) imprimirComandaAutoPorId(id);
  }

  if (paginaAtual === 'pedidos') renderPedidos(); else if (paginaAtual === 'comandas') renderComandas();
}

async function mudarStatus(id, status) {
  if (typeof chamadoAtenderDoPedido === 'function') chamadoAtenderDoPedido(id);
  await db.from('pedidos').update({ status }).eq('id', id);
  toast('Status atualizado!', 'ok');
  if (paginaAtual === 'pedidos') renderPedidos(); else if (paginaAtual === 'comandas') renderComandas();
}


// Observação do pedido: texto preto; só o "Agendado para" fica destacado (vermelho, negrito, maior, marca-texto amarelo)
function obsFormatada(p) {
  if (!p.observacao) return '';
  const partes = String(p.observacao).split('\n').filter(l => !/^Agendado para:/i.test(l)).map(l => esc(l));
  return `<div style="font-size:12px;color:#000;margin-bottom:10px;line-height:1.7;">${partes.join(' · ')}</div>`;
}


// ===== LEITOR DE QR CODE DENTRO DO SISTEMA (câmera do celular) =====
var leitorQr = { stream: null, ativo: false, fundo: null };

function fecharLeitorQr() {
  leitorQr.ativo = false;
  if (leitorQr.stream) { leitorQr.stream.getTracks().forEach(t => t.stop()); leitorQr.stream = null; }
  if (leitorQr.fundo) { leitorQr.fundo.remove(); leitorQr.fundo = null; }
}

function carregarJsQr() {
  return new Promise((resolve, reject) => {
    if (window.jsQR) return resolve();
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
    sc.onload = () => resolve();
    sc.onerror = () => reject(new Error('jsqr'));
    document.head.appendChild(sc);
  });
}

// Descobre o id da comanda a partir do que o QR/código de barras trouxe
async function comandaIdDoTexto(texto) {
  const t = String(texto || '').trim();
  const mLink = t.match(/[?&]comanda=([0-9a-fA-F-]{36})/);
  if (mLink) return mLink[1];
  if (/^[0-9a-fA-F-]{36}$/.test(t)) return t;
  if (/^\d{6}$/.test(t)) {
    const { data } = await db.from('codigos_comanda').select('id')
      .eq('restaurante_id', restauranteAtual.id).eq('codigo_curto', t).maybeSingle();
    if (data?.id) return data.id;
  }
  return await achaOuCadastraCartao(t);
}

async function abrirLeitorQr() {
  if (leitorQr.ativo) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('Este aparelho não deixa abrir a câmera aqui. Use a câmera normal do celular.', 'erro');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch (e) {
    toast('Não consegui abrir a câmera. Toque em "Permitir" quando o celular perguntar.', 'erro');
    return;
  }
  leitorQr.stream = stream;
  leitorQr.ativo = true;

  const fundo = document.createElement('div');
  fundo.style.cssText = 'position:fixed;inset:0;background:#000;z-index:9999;display:flex;flex-direction:column;';
  fundo.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 16px;color:#fff;">
      <div style="font-size:16px;font-weight:700;">📷 Aponte para o QR Code</div>
      <button id="qr-fechar" style="background:rgba(255,255,255,0.2);border:none;color:#fff;padding:8px 16px;border-radius:20px;font-size:14px;cursor:pointer;">✖ Fechar</button>
    </div>
    <div style="flex:1;position:relative;overflow:hidden;">
      <video id="qr-video" playsinline muted autoplay style="width:100%;height:100%;object-fit:cover;"></video>
      <div style="position:absolute;top:50%;left:50%;width:240px;height:240px;transform:translate(-50%,-50%);border:3px solid #fff;border-radius:16px;box-shadow:0 0 0 2000px rgba(0,0,0,0.45);"></div>
    </div>
    <div id="qr-aviso" style="color:#fff;text-align:center;padding:14px;font-size:14px;">Procurando o QR Code...</div>`;
  document.body.appendChild(fundo);
  leitorQr.fundo = fundo;
  fundo.querySelector('#qr-fechar').onclick = fecharLeitorQr;

  const video = fundo.querySelector('#qr-video');
  video.srcObject = stream;
  try { await video.play(); } catch (e) {}

  let detector = null;
  if ('BarcodeDetector' in window) {
    try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { detector = null; }
  }
  if (!detector) {
    try { await carregarJsQr(); } catch (e) {
      fecharLeitorQr();
      toast('Não consegui preparar o leitor. Tente de novo ou use a câmera normal do celular.', 'erro');
      return;
    }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let lendo = false;

  async function tentarLer() {
    if (!leitorQr.ativo) return;
    if (!lendo && video.readyState >= 2 && video.videoWidth) {
      lendo = true;
      try {
        let texto = null;
        if (detector) {
          const achados = await detector.detect(video);
          if (achados.length) texto = achados[0].rawValue;
        } else {
          const w = Math.min(video.videoWidth, 640);
          const h = Math.round(video.videoHeight * (w / video.videoWidth));
          canvas.width = w; canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          const img = ctx.getImageData(0, 0, w, h);
          const r = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
          if (r) texto = r.data;
        }
        if (texto) {
          const id = await comandaIdDoTexto(texto);
          if (id) {
            fecharLeitorQr();
            await carregarModoComanda(id);
            return;
          }
          const aviso = document.getElementById('qr-aviso');
          if (aviso) aviso.textContent = 'Esse QR Code não é de uma comanda. Tente outro.';
        }
      } catch (e) {}
      lendo = false;
    }
    setTimeout(tentarLer, 250);
  }
  tentarLer();
}


// ===================================================================
// TELA DE PEDIDOS NOVA (mais simples e limpa)
// Liberada para todas as lojas.
// Para ligar/desligar num aparelho: localStorage.setItem('tela_pedidos_nova','true' ou 'false').
// ===================================================================
function usarTelaPedidosNova() {
  try {
    const v = localStorage.getItem('tela_pedidos_nova');
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return true;
}

var pnFiltro = 'todos', pnBusca = '', pnTimer = null, pnTeclaEsc = false;

function pnInjetarCss() {
  if (document.getElementById('css-pedidos-novo')) return;
  const st = document.createElement('style');
  st.id = 'css-pedidos-novo';
  st.textContent = `
.pn-topo{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;}
.pn-chips{display:flex;gap:8px;flex-wrap:wrap;}
.pn-chip{font-family:inherit;font-size:13px;font-weight:500;padding:9px 16px;min-height:40px;border-radius:20px;border:1px solid #D9CBBB;background:#fff;color:var(--texto);cursor:pointer;}
.pn-chip.on{background:var(--texto);color:#fff;border-color:var(--texto);}
.pn-busca{width:300px;max-width:100%;box-sizing:border-box;padding:10px 14px;border:1px solid #D9CBBB;border-radius:10px;font-size:14px;font-family:inherit;background:#fff;color:var(--texto);}
.pn-ag{background:#FFF1D6;border-radius:10px;padding:10px 14px;margin-bottom:14px;color:#7A4300;}
.pn-ag-topo{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:13px;font-weight:600;}
.pn-ag-linha{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:#fff;border-radius:8px;padding:8px 10px;margin-top:8px;font-size:13px;color:var(--texto);}
.pn-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:start;}
.pn-col{display:flex;flex-direction:column;gap:12px;min-width:0;}
.pn-coltit{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;padding:2px 4px;}
.pn-cnt{font-size:12px;font-weight:600;background:var(--creme-borda);border-radius:10px;padding:1px 9px;}
.pn-vazio{font-size:13px;color:#6B5B50;text-align:center;padding:22px 8px;border:1px dashed #D9CBBB;border-radius:12px;}
.pn-card{background:#fff;border:1px solid var(--creme-borda);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:8px;}
.pn-lin{display:flex;justify-content:space-between;align-items:baseline;gap:8px;}
.pn-nome{font-size:16px;font-weight:600;word-break:break-word;}
.pn-valor{font-size:16px;font-weight:700;white-space:nowrap;}
.pn-sub{font-size:13px;color:#6B5B50;}
.pn-pag{font-size:13px;font-weight:600;border-radius:8px;padding:8px 10px;line-height:1.35;}
.pn-pag.ok{background:#E3F4EE;color:#0B5C47;}
.pn-pag.cobrar{background:#FFF1D6;color:#7A4300;}
.pn-pag.pix{background:#FDE8DC;color:#8F3010;}
.pn-tempo{font-size:12px;color:#6B5B50;}
.pn-tempo.alerta{color:#8F3010;font-weight:600;}
.pn-btn{font-family:inherit;font-size:15px;font-weight:600;color:#fff;border:none;border-radius:10px;padding:12px 14px;min-height:44px;cursor:pointer;}
.pn-btn.verde{background:var(--verde);}
.pn-btn.laranja{background:#C8481F;}
.pn-btn.escuro{background:var(--texto);}
.pn-btn.zap{background:#fff;color:#0B5C47;border:1.5px solid var(--verde);font-size:13px;padding:8px 14px;min-height:40px;}
.pn-btn.claro{background:#fff;color:var(--texto);border:1.5px solid #D9CBBB;font-size:14px;}
.pn-links{display:flex;justify-content:flex-start;align-items:center;gap:16px;flex-wrap:wrap;}
.pn-link{font-family:inherit;font-size:13px;color:#6B5B50;background:none;border:none;cursor:pointer;padding:6px 0;text-decoration:underline;}
.pn-link.perigo{color:#8F3010;margin-left:auto;}
.pn-nota{font-size:12px;color:#6B5B50;padding:4px;line-height:1.5;}
.pn-fundo{position:fixed;inset:0;background:rgba(35,25,20,.45);z-index:9000;display:flex;justify-content:flex-end;}
.pn-gaveta{background:#fff;width:520px;max-width:100%;height:100%;overflow-y:auto;box-sizing:border-box;padding:24px 28px;display:flex;flex-direction:column;}
.pn-bloco{border-top:1px solid var(--creme-borda);padding:14px 0;}
.pn-rot{font-size:12px;font-weight:600;letter-spacing:.6px;color:#6B5B50;margin-bottom:6px;}
.pn-item{display:flex;justify-content:space-between;gap:12px;font-size:14px;padding:3px 0;}
.pn-chipinfo{font-size:12px;font-weight:600;background:var(--creme-borda);border-radius:12px;padding:3px 12px;}
.pn-chipinfo.alerta{background:#FDE8DC;color:#8F3010;}
@media(max-width:900px){.pn-grid{grid-template-columns:1fr;}.pn-gaveta{padding:20px;}.pn-busca{width:100%;}}
`;
  document.head.appendChild(st);
}

function pnReais(v) { return 'R$\u00a0' + (parseFloat(v) || 0).toFixed(2).replace('.', ','); }
function pnNome(p) { return ((p.observacao || '').match(/Nome:\s*([^\n]+)/) || [])[1]?.trim() || 'Cliente'; }
function pnQtd(p) { return (p.pedido_itens || []).reduce((s, i) => s + (parseInt(i.quantidade) || 1), 0); }
function pnMinutos(iso) {
  const d = iso ? dataDoBanco(iso) : null;
  return d ? Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000)) : null;
}
function pnTempoTxt(min) {
  if (min < 1) return 'agora mesmo';
  if (min < 60) return 'há ' + min + ' min';
  if (min >= 1440) { const d = Math.floor(min / 1440); return 'há ' + d + (d === 1 ? ' dia' : ' dias'); }
  const h = Math.floor(min / 60), m = min % 60;
  return 'há ' + h + 'h' + (m > 0 ? m + 'min' : '');
}

// Uma linha só dizendo o que fazer com o dinheiro
function pnPagamento(p) {
  const d = dadosPagamento(p);
  if (!d) return null;
  if (d.pago) return { cls: 'ok', txt: 'Pago ' + (d.online === 'NO CARTÃO' ? 'no cartão' : 'no Pix') + ' · não cobrar' };
  if (d.pixManual) return { cls: 'pix', txt: 'Conferir o comprovante do Pix antes de liberar · ' + pnReais(d.total) };
  if (d.dinheiro) {
    let t = 'Cobrar ' + pnReais(d.total) + ' em dinheiro';
    t += d.trocoPara ? ' · troco para ' + pnReais(d.trocoPara) + ' (levar ' + pnReais(Math.max(0, d.trocoPara - d.total)) + ')' : ' · sem troco';
    return { cls: 'cobrar', txt: t };
  }
  return { cls: 'cobrar', txt: 'Cobrar ' + pnReais(d.total) + ' na maquininha · ' + d.forma };
}

function pnTempo(p) {
  let m = null, rot = '';
  if (p.status === 'novo') { m = pnMinutos(p.criado_em); rot = 'Chegou '; }
  else if (p.status === 'preparando') { m = pnMinutos(p.aceito_em || p.criado_em); rot = 'Em preparo '; }
  else if (p.status === 'entrega') { m = pnMinutos(p.saiu_entrega_em || p.aceito_em || p.criado_em); rot = 'Saiu '; }
  if (m === null) return null;
  return { txt: rot + pnTempoTxt(m), alerta: (p.status === 'novo' && m >= 10 && !textoAgendamento(p)) || (p.status !== 'novo' && m >= 90) };
}

function pnBotaoPrincipal(p) {
  if (meuPapel === 'garcom') return '';
  const tel = String(extrairTelefone(p) || '').replace(/['"\\<>]/g, '');
  const nome = pnNome(p).replace(/['"\\<>]/g, '');
  const num = p.id.slice(-4).toUpperCase();
  const ret = ehRetirada(p);
  if (p.status === 'novo') return `<button class="pn-btn verde" onclick="pnFecharGaveta();avancarStatus('${p.id}','preparando','${nome}','${tel}','${num}')">Aceitar pedido</button>`;
  if (p.status === 'preparando') return `<button class="pn-btn laranja" onclick="pnFecharGaveta();avancarStatus('${p.id}','entrega','${nome}','${tel}','${num}')">${ret ? 'Pronto para o cliente retirar' : 'Pronto, saiu para entrega'}</button>`;
  if (p.status === 'entrega') return `<button class="pn-btn escuro" onclick="pnFecharGaveta();mudarStatus('${p.id}','entregue')">${ret ? 'Cliente retirou o pedido' : 'Marcar como entregue'}</button>`;
  return '';
}

function pnRecusar(id) {
  if (!confirm('Recusar este pedido?')) return;
  pnFecharGaveta();
  mudarStatus(id, 'cancelado');
}

function pnCard(p) {
  const ag = textoAgendamento(p);
  const ret = ehRetirada(p);
  const qtd = pnQtd(p);
  const partes = [ag ? (ret ? 'Retirada' : 'Entrega') + ' agendada para ' + ag : (ret ? 'Retirada' : 'Entrega')];
  if (!ret && p.bairro && String(p.bairro).trim()) partes.push(p.bairro);
  partes.push(qtd + (qtd === 1 ? ' item' : ' itens'));
  const pag = pnPagamento(p);
  const tp = pnTempo(p);
  return `
    <div class="pn-card">
      <div class="pn-lin"><div class="pn-nome">${esc(pnNome(p))}</div><div class="pn-valor">${pnReais(p.total)}</div></div>
      <div class="pn-sub">${partes.map(esc).join(' · ')}</div>
      ${pag ? `<div class="pn-pag ${pag.cls}">${esc(pag.txt)}</div>` : ''}
      ${tp ? `<div class="pn-tempo${tp.alerta ? ' alerta' : ''}">${esc(tp.txt)}</div>` : ''}
      ${pnBotaoPrincipal(p)}
      <div class="pn-links">
        <button class="pn-link" onclick="pnDetalhes('${p.id}')">Ver detalhes</button>
        <button class="pn-link" onclick="imprimirComandaPorId('${p.id}')">Imprimir</button>
        ${impSepBotoesLink(p)}
        ${typeof editarComandaPode === 'function' && editarComandaPode(p) ? `<button class="pn-link" onclick="editarComandaAbrir('${p.id}')">✏️ Editar pedido</button>` : ''}
        ${p.status === 'novo' && meuPapel !== 'garcom' ? `<button class="pn-link perigo" onclick="pnRecusar('${p.id}')">Recusar</button>` : ''}
      </div>
    </div>`;
}

function pnAtualizarColunas() {
  const alvo = document.getElementById('pn-colunas');
  if (!alvo) return;
  const q = (pnBusca || '').trim().toLowerCase().replace(/^#/, '');
  const qd = q.replace(/\D/g, '');
  let lista = (pedidosCache || []).filter(p => ['novo', 'preparando', 'entrega'].includes(p.status));
  if (pnFiltro === 'entregas') lista = lista.filter(p => !ehRetirada(p));
  if (pnFiltro === 'retirada') lista = lista.filter(p => ehRetirada(p));
  if (q) lista = lista.filter(p =>
    pnNome(p).toLowerCase().includes(q) ||
    p.id.slice(-4).toLowerCase().includes(q) ||
    (qd && String(extrairTelefone(p) || '').replace(/\D/g, '').includes(qd)));
  const novos = lista.filter(p => p.status === 'novo');
  const prep = lista.filter(p => p.status === 'preparando');
  const cam = lista.filter(p => p.status === 'entrega');
  const col = (titulo, arr, vazio, nota) => `
    <div class="pn-col">
      <div class="pn-coltit">${titulo} <span class="pn-cnt">${arr.length}</span></div>
      ${arr.length ? arr.map(pnCard).join('') : `<div class="pn-vazio">${vazio}</div>`}
      ${nota || ''}
    </div>`;
  const nota = `<div class="pn-nota">Pedido entregue sai desta tela${meuPapel === 'dono' ? ' e fica guardado no <button class="pn-link" style="padding:0;font-size:12px;" onclick="pnIrHistorico()">Histórico de pedidos</button>' : ''}.</div>`;
  alvo.innerHTML = `<div class="pn-grid">
    ${col('Novos', novos, 'Nenhum pedido novo')}
    ${col('Em preparo', prep, 'Nenhum pedido em preparo')}
    ${col('A caminho', cam, 'Nenhum pedido a caminho', nota)}
  </div>`;
}

function pnIrHistorico() {
  const el = document.querySelector('[onclick="irPara(\'historico\')"]');
  if (el) el.click(); else irPara('historico');
}
function pnFiltrar(f) {
  pnFiltro = f;
  document.querySelectorAll('.pn-chip').forEach(b => b.classList.toggle('on', b.dataset.f === f));
  pnAtualizarColunas();
}
function pnBuscar(v) { pnBusca = v || ''; pnAtualizarColunas(); }

function pnFaixaAgendados(lista) {
  const h = new Date();
  const ativos = (lista || []).filter(p => p.status === 'novo' || p.status === 'preparando');
  const comData = ativos.map(p => ({ p, ag: dataDoAgendamento(p) })).filter(x => x.ag);
  const hoje = comData.filter(x => x.ag.dia === h.getDate() && x.ag.mes === h.getMonth() + 1 && x.ag.ano === h.getFullYear())
    .sort((a, b) => a.ag.hora.localeCompare(b.ag.hora));
  const outros = comData.length - hoje.length;
  if (!hoje.length && !outros) return '';
  const resumo = hoje.length
    ? `${hoje.length} pedido${hoje.length > 1 ? 's' : ''} agendado${hoje.length > 1 ? 's' : ''} para hoje: ` + hoje.slice(0, 3).map(({ p, ag }) => ag.hora + ' · ' + esc(pnNome(p))).join(' · ') + (hoje.length > 3 ? '…' : '')
    : 'Nenhum pedido agendado para hoje';
  const linhas = hoje.map(({ p, ag }) => {
    const pag = pnPagamento(p);
    return `<div class="pn-ag-linha">
      <b>${ag.hora}</b>
      <span>${esc(pnNome(p))} · ${tipoAgendamento(p) === 'ENTREGA' ? 'Entrega' : 'Retirada'} · ${pnReais(p.total)}</span>
      ${pag ? `<span style="font-weight:600;">${esc(pag.txt)}</span>` : ''}
      ${meuPapel === 'garcom' ? '' : `<button class="pn-btn zap" style="margin-left:auto;" onclick="confirmarAgendadoWhats('${p.id}')">Confirmar com o cliente</button>`}
    </div>`;
  }).join('');
  return `<div class="pn-ag">
    <div class="pn-ag-topo"><span>${resumo}</span>
      <button class="pn-link" style="color:#7A4300;" onclick="const l=document.getElementById('pn-ag-lista');const abrir=l.style.display==='none';l.style.display=abrir?'block':'none';this.textContent=abrir?'Esconder':'Ver agendados';">Ver agendados</button>
    </div>
    <div id="pn-ag-lista" style="display:none;">
      ${linhas}
      ${outros > 0 ? `<div style="font-size:12px;margin-top:8px;">Mais ${outros} pedido${outros > 1 ? 's' : ''} agendado${outros > 1 ? 's' : ''} para outros dias (aparece${outros > 1 ? 'm' : ''} nas colunas abaixo).</div>` : ''}
    </div>
  </div>`;
}

function pnFecharGaveta() {
  const f = document.getElementById('pn-gaveta');
  if (f) f.remove();
}

function pnDetalhes(id) {
  const p = (pedidosCache || []).find(x => x.id === id);
  if (!p) { toast('Pedido não encontrado.', 'erro'); return; }
  pnFecharGaveta();
  const num = p.id.slice(-4).toUpperCase();
  const quando = dataDoBanco(p.criado_em);
  const ret = ehRetirada(p);
  const ag = textoAgendamento(p);
  const tel = extrairTelefone(p) || '';
  let fone = tel.replace(/\D/g, '');
  if (fone && fone.length <= 11) fone = '55' + fone;
  const itens = p.pedido_itens || [];
  const sub = itens.reduce((s, i) => s + (parseFloat(i.preco) || 0) * (parseInt(i.quantidade) || 1), 0);
  const frete = parseFloat(p.frete) || 0;
  const total = parseFloat(p.total) || 0;
  const desc = Math.round((sub + frete - total) * 100) / 100;
  const pag = pnPagamento(p);
  const tp = pnTempo(p);
  const obsGeral = ((p.observacao || '').match(/Obs:\s*([^\n]+)/) || [])[1]?.trim() || '';
  const botao = pnBotaoPrincipal(p);
  const ehNovo = p.status === 'novo' && meuPapel !== 'garcom';
  const fundo = document.createElement('div');
  fundo.id = 'pn-gaveta';
  fundo.className = 'pn-fundo';
  fundo.onclick = e => { if (e.target === fundo) pnFecharGaveta(); };
  fundo.innerHTML = `
    <div class="pn-gaveta" role="dialog" aria-label="Detalhes do pedido">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div style="font-size:13px;color:#6B5B50;">Pedido #${num}${quando ? ' · ' + quando.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</div>
        <button aria-label="Fechar" onclick="pnFecharGaveta()" style="background:none;border:none;cursor:pointer;font-size:24px;line-height:1;padding:4px 8px;color:var(--texto);">×</button>
      </div>
      <div style="font-size:26px;font-weight:700;margin-top:6px;word-break:break-word;">${esc(pnNome(p))}</div>
      <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">
        <span class="pn-chipinfo">${ret ? 'Retirada' : 'Entrega'}</span>
        ${ag ? `<span class="pn-chipinfo alerta">Agendado para ${esc(ag)}</span>` : ''}
        ${tp ? `<span class="pn-chipinfo${tp.alerta ? ' alerta' : ''}">${esc(tp.txt)}</span>` : ''}
      </div>
      ${tel ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin:16px 0 4px;flex-wrap:wrap;">
        <div style="font-size:15px;font-weight:500;">${esc(tel)}</div>
        ${fone ? `<button class="pn-btn zap" onclick="window.open('https://wa.me/${fone}','wa_servidelivery')">Chamar no WhatsApp</button>` : ''}
      </div>` : ''}
      <div class="pn-bloco" style="margin-top:12px;">
        <div class="pn-rot">${ret ? 'RETIRADA' : 'ENDEREÇO'}</div>
        ${ret ? '<div style="font-size:16px;font-weight:600;">O cliente vem buscar no local</div>' : `
          <div style="font-size:16px;font-weight:600;line-height:1.4;">${esc(p.endereco || 'Endereço não informado')}</div>
          ${p.bairro ? `<div style="font-size:14px;color:#6B5B50;">Bairro: ${esc(p.bairro)}</div>` : ''}`}
      </div>
      <div class="pn-bloco">
        <div class="pn-rot">ITENS</div>
        ${itens.map(i => `
          <div class="pn-item"><span style="font-weight:600;">${parseInt(i.quantidade) || 1}x ${esc(i.nome)}</span><span>${pnReais((parseFloat(i.preco) || 0) * (parseInt(i.quantidade) || 1))}</span></div>
          ${i.observacao ? `<div style="font-size:13px;color:#6B5B50;padding:0 0 4px;">${esc(i.observacao)}</div>` : ''}`).join('')}
        ${obsGeral ? `<div style="font-size:13px;margin-top:8px;"><b>Observação do pedido:</b> ${esc(obsGeral)}</div>` : ''}
      </div>
      <div class="pn-bloco">
        <div class="pn-rot">PAGAMENTO</div>
        ${pag ? `<div class="pn-pag ${pag.cls}" style="margin-bottom:10px;">${esc(pag.txt)}</div>` : ''}
        <div class="pn-item" style="color:#6B5B50;"><span>Subtotal</span><span>${pnReais(sub)}</span></div>
        ${!ret ? `<div class="pn-item" style="color:#6B5B50;"><span>Frete</span><span>${frete > 0 ? pnReais(frete) : 'Grátis'}</span></div>` : ''}
        ${desc > 0.009 ? `<div class="pn-item" style="color:#6B5B50;"><span>Desconto</span><span>- ${pnReais(desc)}</span></div>` : ''}
        <div class="pn-item" style="font-size:18px;font-weight:700;padding-top:8px;"><span>Total</span><span>${pnReais(total)}</span></div>
      </div>
      <div style="flex:1;"></div>
      <div style="display:flex;flex-direction:column;gap:10px;padding-top:12px;">
        ${botao}
        <div style="display:flex;gap:10px;">
          <button class="pn-btn claro" style="flex:1;" onclick="imprimirComandaPorId('${p.id}')">Imprimir</button>
          ${ehNovo ? `<button class="pn-btn claro" style="flex:1;color:#8F3010;border-color:#E5B9A5;" onclick="pnRecusar('${p.id}')">Recusar pedido</button>` : ''}
        </div>
        ${impSepBotoesGaveta(p)}
      </div>
    </div>`;
  document.body.appendChild(fundo);
  if (!pnTeclaEsc) { pnTeclaEsc = true; document.addEventListener('keydown', e => { if (e.key === 'Escape') pnFecharGaveta(); }); }
}

function renderPedidosNovo(lista) {
  pnBusca = ''; // a busca por nome/telefone foi retirada da tela (26/11/2026); o cliente acompanha o pedido pelo celular
  pnInjetarCss();
  pnFecharGaveta();
  document.getElementById('conteudo').innerHTML = `
    <div class="pn-topo">
      <div class="pn-chips">${[['todos', 'Todos'], ['entregas', 'Entregas'], ['retirada', 'Retirada']].map(([k, t]) => `<button class="pn-chip${pnFiltro === k ? ' on' : ''}" data-f="${k}" onclick="pnFiltrar('${k}')">${t}</button>`).join('')}</div>
    </div>
    ${pnFaixaAgendados(lista)}
    <div id="pn-colunas"></div>`;
  pnAtualizarColunas();
  if (!pnTimer) pnTimer = setInterval(() => {
    if (paginaAtual === 'pedidos' && usarTelaPedidosNova() && !document.getElementById('pn-gaveta')) pnAtualizarColunas();
  }, 60000);
}


// ===================================================================
// DASHBOARD NOVO (números em cima em tabela pequena + listas de pedidos/comandas no estilo simples)
// Liberado para todas as lojas.
// Para ligar/desligar num aparelho: localStorage.setItem('dashboard_novo','true' ou 'false').
// ===================================================================
function usarDashboardNovo() {
  try {
    const v = localStorage.getItem('dashboard_novo');
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch (e) {}
  return true; // Liberado para todas as lojas
}

function dnInjetarCss() {
  if (document.getElementById('css-dash-novo')) return;
  const st = document.createElement('style');
  st.id = 'css-dash-novo';
  st.textContent = `
.dn-sub{font-size:12px;color:var(--texto-muted);margin-top:6px;line-height:1.4;}
.dn-aviso{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:#FFF1D6;color:#7A4300;border-radius:12px;padding:14px 16px;margin-bottom:18px;font-size:15px;font-weight:600;}
.dn-btn{font-family:inherit;font-size:14px;font-weight:600;color:#fff;background:var(--verde);border:none;border-radius:10px;padding:10px 18px;min-height:42px;cursor:pointer;}
.dn-card{background:var(--branco);border:1px solid var(--creme-borda);border-radius:14px;padding:18px 20px;margin-bottom:18px;}
.dn-card-topo{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;}
.dn-tit{font-size:15px;font-weight:700;}
.dn-link{font-family:inherit;font-size:13px;color:#6B5B50;background:none;border:none;cursor:pointer;text-decoration:underline;padding:6px 0;}
.dn-lin{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid var(--creme-borda);}
.dn-lin:first-of-type{border-top:none;}
.dn-nome{font-size:15px;font-weight:600;word-break:break-word;}
.dn-det{font-size:12px;color:var(--texto-muted);margin-top:2px;}
.dn-dir{text-align:right;flex-shrink:0;}
.dn-valor{font-size:15px;font-weight:700;white-space:nowrap;}
.dn-etq{display:inline-block;font-size:11px;font-weight:700;border-radius:10px;padding:2px 9px;margin-top:4px;}
.dn-etq.ok{background:#E3F4EE;color:#0B5C47;}
.dn-etq.cobrar{background:#FFF1D6;color:#7A4300;}
.dn-etq.pix{background:#FDE8DC;color:#8F3010;}
.dn-etq.neutro{background:var(--creme-borda);color:#6B5B50;}
.dn-grupo{font-size:12px;font-weight:700;color:var(--texto-muted);text-transform:uppercase;letter-spacing:0.5px;margin:0 0 6px;}
.dn-minis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:14px;}
.dn-minis-2{grid-template-columns:repeat(2,minmax(0,1fr));}
.dn-mini{background:var(--branco);border:1px solid var(--creme-borda);border-radius:12px;padding:10px 12px;}
.dn-mini-r{font-size:12px;font-weight:600;color:var(--texto-muted);margin-bottom:2px;}
.dn-mini-v{font-size:19px;font-weight:800;letter-spacing:-0.02em;color:var(--texto);}
.dn-mini-v.laranja{color:var(--laranja);}
@media(max-width:700px){.dn-minis{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;}.dn-mini{padding:8px 10px;}.dn-mini-v{font-size:17px;}.dn-lin>div:first-child{flex:1;min-width:0;}.dn-dir{max-width:52%;}}
.dn-rodape{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:14px;color:var(--texto-muted);margin-bottom:8px;}
`;
  document.head.appendChild(st);
}

function dnIr(pagina) {
  const el = document.querySelector(`[onclick="irPara('${pagina}')"]`);
  if (el) el.click(); else irPara(pagina);
}

// Etiqueta curta de pagamento para a lista
function dnPagamento(p) {
  const d = dadosPagamento(p);
  if (!d) return null;
  if (d.pago) return { cls: 'ok', txt: 'Pago no ' + (d.online === 'NO CARTÃO' ? 'cartão' : 'Pix') };
  if (d.pixManual) return { cls: 'pix', txt: 'Conferir o Pix' };
  return { cls: 'cobrar', txt: 'Cobrar ' + String(d.quando || 'na entrega').toLowerCase() };
}

function dnStatus(s) {
  return ({ novo: 'Novo', preparando: 'Em preparo', entrega: 'A caminho', entregue: 'Entregue', cancelado: 'Recusado' })[s] || s;
}

function dnQuando(iso) {
  const d = dataDoBanco(iso);
  if (!d) return '';
  const h = new Date();
  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === h.toDateString()) return 'hoje ' + hora;
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hora;
}

async function renderDashboardNovo(d) {
  dnInjetarCss();
  const reais = v => 'R$ ' + (parseFloat(v) || 0).toFixed(2).replace('.', ',');
  const qtdHoje = d.qtdDeliveryHoje + d.qtdComandaHoje;
  const media = (fat, qtd) => qtd ? fat / qtd : 0;
  const mini = (rotulo, valor, laranja) => `<div class="dn-mini"><div class="dn-mini-r">${rotulo}</div><div class="dn-mini-v${laranja ? ' laranja' : ''}">${valor}</div></div>`;
  const nomeDe = p => (p.observacao?.split('Nome:')[1]?.split('\n')[0]?.trim()) || p.clientes?.nome || 'Cliente';
  const linhaPedido = p => {
    const ret = ehRetirada(p);
    const ag = textoAgendamento(p);
    const pag = dnPagamento(p);
    const det = [ag ? (ret ? 'Retirada' : 'Entrega') + ' agendada para ' + ag : (ret ? 'Retirada' : 'Entrega'), (!ret && p.bairro) ? p.bairro : '', dnQuando(p.criado_em)].filter(Boolean).map(esc).join(' · ');
    return `<div class="dn-lin">
      <div><div class="dn-nome">${esc(nomeDe(p))}</div><div class="dn-det">${det}</div></div>
      <div class="dn-dir"><div class="dn-valor">${reais(p.total)}</div>
        <span class="dn-etq neutro">${dnStatus(p.status)}</span>${pag && ['novo', 'preparando', 'entrega'].includes(p.status) ? ` <span class="dn-etq ${pag.cls}">${esc(pag.txt)}</span>` : ''}</div>
    </div>`;
  };
  const linhaComanda = p => {
    const mesa = ((p.observacao || '').match(/Mesa\s+(\S+)/) || [])[1];
    return `<div class="dn-lin">
      <div><div class="dn-nome">${mesa ? 'Mesa ' + esc(mesa) : 'Comanda'}</div><div class="dn-det">${esc(dnQuando(p.criado_em))}</div></div>
      <div class="dn-dir"><div class="dn-valor">${reais(p.total)}</div><span class="dn-etq neutro">${(p.status === 'entrega' || p.status === 'entregue') ? 'Finalizada' : dnStatus(p.status)}</span></div>
    </div>`;
  };
  document.getElementById('conteudo').innerHTML = `
    <div class="dn-grupo">🛵 Delivery</div>
    <div class="dn-minis">
      ${mini('Pedidos hoje', d.qtdDeliveryHoje)}${mini('Vendas hoje', reais(d.fatHoje), true)}${mini('Ticket médio', reais(media(d.fatHoje, d.qtdDeliveryHoje)))}${mini('Vendas no mês', reais(d.fatMes))}
    </div>
    <div class="dn-grupo">🍽️ Comandas (mesas)</div>
    <div class="dn-minis">
      ${mini('Comandas hoje', d.qtdComandaHoje)}${mini('Vendas hoje', reais(d.fatComandaHoje), true)}${mini('Ticket médio', reais(media(d.fatComandaHoje, d.qtdComandaHoje)))}${mini('Vendas no mês', reais(d.fatComandaMes))}
    </div>
    <div class="dn-grupo">💰 Total (delivery + comandas)</div>
    <div class="dn-minis dn-minis-2">
      ${mini('Vendas totais hoje', reais(d.fatTotalHoje), true)}${mini('Vendas totais no mês', reais(d.fatTotalMes), true)}
    </div>
    <div class="dn-card">
      <div class="dn-card-topo"><div class="dn-tit">Últimos pedidos</div><button class="dn-link" onclick="dnIr('pedidos')">Ver todos</button></div>
      ${d.pedidosDelivery.length ? d.pedidosDelivery.map(linhaPedido).join('') : '<div class="empty"><div class="empty-ico">🛵</div><div class="empty-txt">Nenhum pedido ainda</div></div>'}
    </div>
    ${d.pedidosComanda.length ? `<div class="dn-card">
      <div class="dn-card-topo"><div class="dn-tit">Últimas comandas (mesas)</div><button class="dn-link" onclick="dnIr('comandas')">Ver comandas</button></div>
      ${d.pedidosComanda.slice(0, 3).map(linhaComanda).join('')}
    </div>` : ''}
    <div class="dn-rodape"><span>${d.clientes} cliente${d.clientes === 1 ? '' : 's'} cadastrado${d.clientes === 1 ? '' : 's'}</span>
      <button class="dn-link" onclick="resetarFormCliente();abrirModal('modal-cadastro-cliente')">+ Cadastrar cliente</button></div>
  `;
}

// ===== HISTÓRICO: UMA MESA = UM CARTÃO (todos os lançamentos da visita juntos) =====
// Liberado para todas as lojas (03/12/2026).
function historicoAgrupadoAtivo(r) { return !!r; }

function _tHist(v) { const d = (typeof dataDoBanco === 'function') ? dataDoBanco(v) : new Date(v); return d ? d.getTime() : NaN; }

// Junta os pedidos (lançamentos) da mesma visita. Visita = abertura/fechamento da comanda (comandas_historico).
// Se não achar a visita, junta pelo mesmo código de comanda + mesma mesa, separando quando passa mais de 3 horas sem lançar.
function agruparPedidosPorVisita(pedidos, visitas) {
  const GAP = 3 * 60 * 60 * 1000, TOL = 2 * 60 * 1000;
  const asc = (pedidos || []).slice().sort((a, b) => _tHist(a.criado_em) - _tHist(b.criado_em));
  const grupos = new Map();
  const ultimo = {};
  asc.forEach(p => {
    const t = _tHist(p.criado_em);
    let vis = null;
    (visitas || []).forEach(v => {
      if (v.codigo_comanda_id !== p.codigo_comanda_id) return;
      const ini = _tHist(v.aberta_em), fim = v.fechada_em ? _tHist(v.fechada_em) : Infinity;
      if (!(t >= ini - TOL && t <= fim + TOL)) return;
      if (!vis || ini > _tHist(vis.aberta_em)) vis = v;
    });
    let chave;
    if (vis) chave = 'v:' + vis.id;
    else {
      const k = p.codigo_comanda_id + '|' + (p.endereco || '');
      let u = ultimo[k];
      if (!u) u = ultimo[k] = { n: 1, t };
      else if (t - u.t > GAP) u.n++;
      u.t = t;
      chave = 'c:' + k + '#' + u.n;
    }
    if (!grupos.has(chave)) grupos.set(chave, { chave, vis, pedidos: [], total: 0 });
    const g = grupos.get(chave);
    g.pedidos.push(p);
    g.total += parseFloat(p.total || 0);
  });
  const lista = Array.from(grupos.values());
  lista.forEach(g => {
    const ult = g.pedidos[g.pedidos.length - 1];
    g.mesa = (ult && ult.endereco) || (g.vis && g.vis.mesa ? 'Mesa ' + g.vis.mesa : 'Mesa');
    g.inicio = _tHist(g.pedidos[0].criado_em);
    g.fim = _tHist(ult.criado_em);
  });
  lista.sort((a, b) => b.fim - a.fim);
  return lista;
}

function _hhmmHist(ms) { return new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); }
function _brlHist(v) { return 'R$ ' + (parseFloat(v) || 0).toFixed(2).replace('.', ','); }

function historicoAgrupadoCartoes(grupos) {
  return grupos.map(g => {
    const junto = {};
    g.pedidos.forEach(p => (p.pedido_itens || []).forEach(i => {
      const k = i.nome + '||' + (parseFloat(i.preco) || 0).toFixed(2);
      if (!junto[k]) junto[k] = { nome: i.nome, qtd: 0, preco: parseFloat(i.preco) || 0 };
      junto[k].qtd += (parseInt(i.quantidade) || 0);
    }));
    const vezesNome = {};
    Object.values(junto).forEach(x => { vezesNome[x.nome] = (vezesNome[x.nome] || 0) + 1; });
    // Mesmo nome com preços diferentes (ex.: prato e drink "Frigideiras"): mostra o preço pra não confundir
    const resumo = Object.values(junto).map(x => `${x.qtd}x ${esc(x.nome)}${vezesNome[x.nome] > 1 ? ' (' + _brlHist(x.preco) + ')' : ''}`).join(' · ');
    const n = g.pedidos.length;
    const horario = g.inicio === g.fim ? _hhmmHist(g.inicio) : `${_hhmmHist(g.inicio)} até ${_hhmmHist(g.fim)}`;
    const dia = new Date(g.inicio).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
    const detalhes = g.pedidos.map(p => {
      const linhas = (p.pedido_itens || []).map(i => {
        const sub = (parseFloat(i.preco) || 0) * (parseInt(i.quantidade) || 0);
        return `<div style="display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #f0ebe4;">
          <div style="font-size:14px;"><b>${i.quantidade}x</b> ${esc(i.nome)}${i.observacao ? `<div style="font-size:12px;color:var(--texto-muted);margin-top:2px;">${esc(i.observacao)}</div>` : ''}</div>
          <div style="font-size:13px;white-space:nowrap;color:var(--texto-muted);">${_brlHist(sub)}</div></div>`;
      }).join('');
      return `<div style="background:#faf6f1;border:1px solid #eadfd2;border-radius:10px;padding:10px 12px;margin-top:10px;">
        <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:4px;">
          <span style="font-size:12.5px;font-weight:700;">🕒 ${_hhmmHist(_tHist(p.criado_em))} <span style="font-weight:500;color:var(--texto-muted);">· pedido #${String(p.id).slice(-4).toUpperCase()}</span></span>
          <b style="font-size:14px;">${_brlHist(p.total)}</b></div>
        ${linhas}</div>`;
    }).join('');
    return `
      <details class="kanban-card hist-mesa" style="margin-bottom:10px;" ontoggle="if(this.open){document.querySelectorAll('.hist-mesa[open]').forEach(function(d){if(d!==this)d.open=false}.bind(this))}">
        <summary style="cursor:pointer;list-style:none;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px;">
            <div class="pedido-num">${esc(g.mesa)} <span style="font-weight:500;font-size:12px;color:var(--texto-muted);">· ${n} lançamento${n === 1 ? '' : 's'}</span></div>
            <div class="pedido-val">${_brlHist(g.total)}</div>
          </div>
          <div style="font-size:12px;color:var(--texto-muted);margin-bottom:4px;">${dia} ${horario}</div>
          <div style="font-size:13px;">${resumo}</div>
          <div style="font-size:12px;color:var(--laranja);margin-top:6px;font-weight:600;">▾ Ver os lançamentos</div>
        </summary>
        <div style="margin-top:4px;">${detalhes}</div>
      </details>`;
  }).join('');
}

// Desenha a aba "Comandas" do Histórico com um cartão por mesa
async function renderHistoricoAgrupado(lista, inicio, fim, periodoFormatado, resultado) {
  let visitas = [];
  try {
    const { data } = await db.from('comandas_historico')
      .select('id,codigo_comanda_id,mesa,aberta_em,fechada_em')
      .eq('restaurante_id', restauranteAtual.id)
      .lt('aberta_em', fim.toISOString())
      .or('fechada_em.is.null,fechada_em.gte.' + inicio.toISOString());
    visitas = data || [];
  } catch (e) { visitas = []; }
  const grupos = agruparPedidosPorVisita(lista, visitas);
  const total = lista.reduce((s, p) => s + parseFloat(p.total || 0), 0);
  resultado.innerHTML = `
    <div class="card" style="margin-bottom:16px;background:var(--laranja-light);border:1.5px dashed var(--laranja);">
      <div style="font-size:13px;color:var(--texto-muted);text-transform:capitalize;">${periodoFormatado}</div>
      <div style="display:flex;gap:24px;margin-top:6px;">
        <div><div style="font-size:22px;font-weight:700;">${grupos.length}</div><div style="font-size:12px;color:var(--texto-muted);">mesa(s) · ${lista.length} lançamento(s)</div></div>
        <div><div style="font-size:22px;font-weight:700;color:var(--laranja);">${_brlHist(total)}</div><div style="font-size:12px;color:var(--texto-muted);">faturado</div></div>
      </div>
    </div>
    ${historicoAgrupadoCartoes(grupos)}`;
}
