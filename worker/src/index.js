// ============================================================
//  Worker: Últimos Resultados das Loterias — Sorte Analisada
//
//  - Roda via Cron Trigger (ver wrangler.toml) e também sob demanda em /__scheduled,
//    protegido por um token (secret ATUALIZAR_TOKEN).
//  - Consulta a API pública da Caixa, padroniza os dados e grava
//    um único JSON consolidado no KV (chave "resultados").
//  - Se uma loteria falhar ou vier incompleta/inválida, o dado
//    anterior dela é preservado.
//  - Não toca no site, não carrega anúncios, não guarda dados de visitantes.
// ============================================================

const API = "https://servicebus2.caixa.gov.br/portaldeloterias/api/";
const CHAVE_RESULTADOS = "resultados";
const CHAVE_STATUS = "status";
const TENTATIVAS = 2;
const TIMEOUT_MS = 15000;
const ESPERA_ENTRE_TENTATIVAS_MS = 3000;
const PAUSA_ENTRE_LOTERIAS_MS = 400;

// Ordem em que os cards aparecem no site.
// dezenas = quantidade esperada em listaDezenas (usada para validar a resposta).
const LOTERIAS = [
    { chave: "maismilionaria", nome: "+Milionária", dezenas: 6, trevos: 2 },
    { chave: "megasena",       nome: "Mega-Sena",   dezenas: 6 },
    { chave: "quina",          nome: "Quina",       dezenas: 5 },
    { chave: "lotofacil",      nome: "Lotofácil",   dezenas: 15 },
    { chave: "duplasena",      nome: "Dupla-Sena",  dezenas: 6, segundoSorteio: 6 },
    { chave: "lotomania",      nome: "Lotomania",   dezenas: 20 },
    { chave: "diadesorte",     nome: "Dia de Sorte", dezenas: 7, mesDaSorte: true },
    { chave: "timemania",      nome: "Timemania",   dezenas: 7, timeDoCoracao: true },
    { chave: "supersete",      nome: "Super Sete",  dezenas: 7, colunas: true },
    { chave: "loteca",         nome: "Loteca",      jogos: 14 },
    { chave: "federal",        nome: "Federal",     bilhetes: 5 }
];

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === "/__scheduled") {
            // Execução manual. Só existe se o secret ATUALIZAR_TOKEN estiver configurado
            // (npx wrangler secret put ATUALIZAR_TOKEN); sem ele a rota responde 404.
            if (!env.ATUALIZAR_TOKEN) return new Response("Not found", { status: 404 });
            if (url.searchParams.get("token") !== env.ATUALIZAR_TOKEN) {
                return new Response("Forbidden", { status: 403 });
            }
            const status = await atualizar(env, "manual");
            return new Response(JSON.stringify(status, null, 2), {
                status: 200,
                headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
            });
        }
        return new Response("Worker de loterias ativo.", { status: 200 });
    },
    async scheduled(event, env, ctx) {
        // await (e não waitUntil): a execução só termina depois de gravar no KV
        await atualizar(env, "cron");
    }
};

// ---------- fluxo principal ----------
export async function atualizar(env, origem) {
    const agora = new Date().toISOString();
    const salvo = await lerJson(env, CHAVE_RESULTADOS);

    const consolidado = {
        versao: 1,
        atualizadoEm: (salvo && salvo.atualizadoEm) || null,
        loterias: Object.assign({}, (salvo && salvo.loterias) || {})
    };
    const status = { origem: origem || "manual", tentativaEm: agora, emAndamento: true, atualizadas: [], inalteradas: [], falhas: {} };

    // Marca o início: se a execução for interrompida (limite de CPU, tempo etc.), o "status"
    // fica com emAndamento = true, o que diferencia "o cron rodou e foi interrompido" de "o cron não rodou".
    try {
        await env.LOTERIAS_KV.put(CHAVE_STATUS, JSON.stringify(status));
    } catch (e) {
        console.error("Não foi possível gravar o início do status:", e && e.message ? e.message : e);
    }

    for (let i = 0; i < LOTERIAS.length; i++) {
        const cfg = LOTERIAS[i];
        if (i > 0) await esperar(PAUSA_ENTRE_LOTERIAS_MS);
        try {
            const bruto = await buscar(cfg.chave);
            const item = normalizar(cfg, bruto);
            const anterior = consolidado.loterias[cfg.chave];

            if (anterior && anterior.concurso > item.concurso) {
                throw new Error("concurso " + item.concurso + " é anterior ao já salvo (" + anterior.concurso + ")");
            }

            if (anterior && igual(anterior, item)) {
                status.inalteradas.push(cfg.chave);
            } else {
                item.coletadoEm = agora;
                consolidado.loterias[cfg.chave] = item;
                status.atualizadas.push(cfg.chave);
            }
        } catch (erro) {
            status.falhas[cfg.chave] = String(erro && erro.message ? erro.message : erro).slice(0, 200);
            console.error("Falha em " + cfg.chave + ":", status.falhas[cfg.chave]);
        }
    }

    const sucessos = status.atualizadas.length + status.inalteradas.length;
    if (sucessos > 0) {
        consolidado.atualizadoEm = agora;   // última atualização bem-sucedida
        await env.LOTERIAS_KV.put(CHAVE_RESULTADOS, JSON.stringify(consolidado));
    } else {
        console.error("Nenhuma loteria atualizada; dados anteriores preservados.");
    }
    status.emAndamento = false;
    status.concluidaEm = new Date().toISOString();
    await env.LOTERIAS_KV.put(CHAVE_STATUS, JSON.stringify(status));
    console.log(JSON.stringify({ origem: status.origem, atualizadas: status.atualizadas, inalteradas: status.inalteradas, falhas: status.falhas }));
    return status;
}

// ---------- busca na API ----------
async function buscar(chave) {
    let ultimoErro;
    for (let t = 1; t <= TENTATIVAS; t++) {
        const controle = new AbortController();
        const timer = setTimeout(function () { controle.abort(); }, TIMEOUT_MS);
        try {
            const resp = await fetch(API + chave, {
                headers: {
                    "Accept": "application/json, text/plain, */*",
                    "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
                    "Referer": "https://loterias.caixa.gov.br/",
                    "Origin": "https://loterias.caixa.gov.br",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                },
                signal: controle.signal
            });
            if (!resp.ok) {
                const corpo = await resp.text().catch(function () { return ""; });
                const ray = resp.headers.get("cf-ray") || "";
                throw new Error("HTTP " + resp.status + (ray ? " [" + ray + "]" : "") + (corpo ? " - " + corpo.slice(0, 80).replace(/\s+/g, " ") : ""));
            }
            return await resp.json();
        } catch (e) {
            ultimoErro = e;
            if (t < TENTATIVAS) await esperar(ESPERA_ENTRE_TENTATIVAS_MS * t);
        } finally {
            clearTimeout(timer);
        }
    }
    throw ultimoErro;
}

// ---------- padronização e validação ----------
// Qualquer inconsistência lança erro: nesse caso o dado anterior é mantido.
export function normalizar(cfg, b) {
    if (!b || typeof b !== "object") throw new Error("resposta vazia");

    const concurso = Number(b.numero);
    if (!Number.isInteger(concurso) || concurso <= 0) throw new Error("número do concurso inválido");

    const data = String(b.dataApuracao || "");
    if (!/^\d{2}\/\d{2}\/\d{4}$/.test(data)) throw new Error("data do sorteio inválida");

    if (!Array.isArray(b.listaRateioPremio)) throw new Error("premiação ausente");

    const item = {
        chave: cfg.chave,
        nome: cfg.nome,
        concurso: concurso,
        data: data,
        local: capitalizar(limpar(b.localSorteio)),
        cidadeUF: acentuarCidade(capitalizar(limpar(b.nomeMunicipioUFSorteio))),
        acumulou: b.acumulado === true,
        valorAcumulado: numero(b.valorAcumuladoProximoConcurso),
        premiacao: b.listaRateioPremio.map(function (p) {
            return {
                faixa: Number(p.faixa) || 0,
                descricao: limpar(p.descricaoFaixa) || "",
                ganhadores: Math.max(0, Math.trunc(Number(p.numeroDeGanhadores) || 0)),
                premio: numero(p.valorPremio)
            };
        }),
        proximo: {
            concurso: inteiroOuNulo(b.numeroConcursoProximo),
            data: /^\d{2}\/\d{2}\/\d{4}$/.test(String(b.dataProximoConcurso || "")) ? b.dataProximoConcurso : null,
            valorEstimado: numero(b.valorEstimadoProximoConcurso)
        }
    };
    if (item.cidadeUF && /^[,\s]*$/.test(item.cidadeUF)) item.cidadeUF = null;

    if (cfg.dezenas) {
        const reDezena = cfg.colunas ? /^\d$/ : /^\d{1,2}$/;
        item.dezenas = listaDe(b.listaDezenas, cfg.dezenas, reDezena, "dezenas");
        // Super Sete: cada dígito pertence a uma coluna, então a ordem é mantida.
        if (!cfg.colunas) item.dezenas.sort(function (a, c) { return a - c; });
    }
    if (cfg.segundoSorteio) {
        item.dezenas2 = listaDe(b.listaDezenasSegundoSorteio, cfg.segundoSorteio, /^\d{1,2}$/, "dezenas do 2º sorteio")
            .sort(function (a, c) { return a - c; });
    }
    if (cfg.trevos) {
        item.trevos = listaDe(b.trevosSorteados, cfg.trevos, /^\d$/, "trevos").sort(function (a, c) { return a - c; });
    }
    if (cfg.mesDaSorte) item.mesDaSorte = capitalizar(limpar(b.nomeTimeCoracaoMesSorte));
    if (cfg.timeDoCoracao) item.timeDoCoracao = capitalizar(limpar(b.nomeTimeCoracaoMesSorte));

    if (cfg.bilhetes) {
        item.bilhetes = listaDe(b.listaDezenas, cfg.bilhetes, /^\d{6}$/, "bilhetes");   // ordem = 1º ao 5º prêmio
    }

    if (cfg.jogos) {
        const lista = Array.isArray(b.listaResultadoEquipeEsportiva) ? b.listaResultadoEquipeEsportiva : [];
        if (lista.length !== cfg.jogos) throw new Error("jogos da Loteca incompletos (" + lista.length + ")");
        item.jogos = lista
            .slice()
            .sort(function (a, c) { return (a.nuSequencial || 0) - (c.nuSequencial || 0); })
            .map(function (j) {
                return {
                    data: limpar(j.dtJogo),
                    timeA: capitalizar(limpar(j.nomeEquipeUm)) || "",
                    timeB: capitalizar(limpar(j.nomeEquipeDois)) || "",
                    golsA: inteiroOuNulo(j.nuGolEquipeUm),
                    golsB: inteiroOuNulo(j.nuGolEquipeDois)
                };
            });
    }
    return item;
}

function listaDe(lista, esperado, regex, rotulo) {
    if (!Array.isArray(lista) || lista.length !== esperado) {
        throw new Error(rotulo + ": esperado " + esperado + ", recebido " + (Array.isArray(lista) ? lista.length : "nenhum"));
    }
    return lista.map(function (v) {
        const s = String(v).trim();
        if (!regex.test(s)) throw new Error(rotulo + ": valor inválido");
        return s;
    });
}

// ---------- utilidades ----------
// A API devolve campos de texto com caracteres nulos (\u0000) e espaços sobrando.
function limpar(texto) {
    if (texto === null || texto === undefined) return null;
    const s = String(texto).replace(/\u0000/g, "").replace(/\s*\/\s*/g, "/").replace(/\s+/g, " ").trim();
    return s ? s : null;
}

// "SÃO PAULO, SP" -> "São Paulo, SP" | "CASCAVEL/PR" -> "Cascavel/PR"
function capitalizar(texto) {
    if (!texto) return texto;
    const pequenas = { de: 1, da: 1, do: 1, das: 1, dos: 1, e: 1 };
    return texto.toLowerCase().replace(/(^|[\s\/,.-])([a-zà-ú0-9+])([a-zà-ú0-9]*)/g, function (m, pre, c, resto, pos, todo) {
        const palavra = c + resto;
        if (pos > 0 && pequenas[palavra]) return pre + palavra;
        // sigla de UF logo depois de "," ou "/"
        if ((pre === "," || pre === "/" || (pre === " " && /,\s*$/.test(todo.slice(0, pos + 1)))) && palavra.length === 2) {
            return pre + palavra.toUpperCase();
        }
        return pre + c.toUpperCase() + resto;
    });
}

// Algumas loterias vêm sem acento ("SAO PAULO"); corrige o caso do sorteio em São Paulo.
function acentuarCidade(texto) {
    return texto ? texto.replace(/^Sao Paulo\b/, "São Paulo") : texto;
}

function numero(v) {
    const n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
}

function inteiroOuNulo(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
}

function igual(a, b) {
    const copia = function (o) { const c = Object.assign({}, o); delete c.coletadoEm; return JSON.stringify(c); };
    return copia(a) === copia(b);
}

async function lerJson(env, chave) {
    try {
        const v = await env.LOTERIAS_KV.get(chave, "json");
        return v && typeof v === "object" ? v : null;
    } catch (e) {
        return null;
    }
}

function esperar(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
}
