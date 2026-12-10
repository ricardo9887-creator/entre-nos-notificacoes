// Entre nós — envio de notificações.
// Corre de 10 em 10 minutos no GitHub Actions (grátis num repositório público).
// Lê a agenda e as compras no Firestore e envia avisos pelo Firebase Cloud Messaging (FCM),
// que é gratuito no plano Spark. Precisa do segredo FIREBASE_SERVICE_ACCOUNT (ver README).
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (!sa.project_id) { console.error('Falta o segredo FIREBASE_SERVICE_ACCOUNT.'); process.exit(1); }
initializeApp({ credential: cert(sa) });
const db = getFirestore();
const fcm = getMessaging();

const TZ = 'Europe/Lisbon';
const AGORA = Date.now();
const MIN = 60e3;
const JANELA = 40 * MIN;          // tolerância a atrasos do agendador do GitHub
const SIMULAR = process.argv.includes('--simular');   // mostra o que enviaria, sem enviar

// ---------- datas na hora de Lisboa ----------
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function local(ms) {
  const o = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  return { d: `${o.year}-${o.month}-${o.day}`, h: +o.hour, mi: +o.minute };
}
// "AAAA-MM-DD" + "HH:MM" em Lisboa → milissegundos
function lisboa(d, hhmm = '00:00') {
  const [y, m, dd] = d.split('-').map(Number), [h, mi] = hhmm.split(':').map(Number);
  const alvo = Date.UTC(y, m - 1, dd, h, mi);
  let t = alvo;
  for (let i = 0; i < 2; i++) {
    const l = local(t), visto = Date.UTC(+l.d.slice(0, 4), +l.d.slice(5, 7) - 1, +l.d.slice(8, 10), l.h, l.mi);
    t += alvo - visto;
  }
  return t;
}
const somaDias = (d, n) => { const x = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)); return x.toISOString().slice(0, 10); };
const HOJE = local(AGORA).d, HORA = local(AGORA).h;
const diaTxt = d => d === HOJE ? 'hoje' : d === somaDias(HOJE, 1) ? 'amanhã' : new Date(lisboa(d, '12:00')).toLocaleDateString('pt-PT', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const lista = a => a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' e ' + a[a.length - 1];

// ---------- envio ----------
let enviadas = 0;
async function enviar(dev, msg) {
  if (SIMULAR) { console.log(`[simulação] ${dev.id}: ${msg.title} — ${msg.body}`); enviadas++; return true; }
  try {
    await fcm.send({
      token: dev.token,
      data: { title: msg.title, body: msg.body, link: msg.link || '/', tag: msg.tag || '' },
      webpush: { headers: { Urgency: 'high', TTL: String(msg.ttl || 3600) } }
    });
    enviadas++;
    return true;
  } catch (e) {
    const code = e.errorInfo?.code || e.code || '';
    console.warn('Falha no envio', dev.id, code);
    if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) await dev.ref.delete();
    return false;
  }
}

// ---------- por casa ----------
async function tratarCasa(casaSnap) {
  const casa = casaSnap.ref;
  const devs = (await casa.collection('dispositivos').get()).docs.map(d => ({ id: d.id, ref: d.ref, ...d.data() })).filter(d => d.token);
  if (!devs.length) return;

  const [agendaSnap, comprasSnap, cfgSnap, enviadasSnap, lembSnap, tarSnap, garSnap] = await Promise.all([
    casa.collection('agenda').where('d', '>=', somaDias(HOJE, -1)).where('d', '<=', somaDias(HOJE, 2)).get(),
    casa.collection('compras').get(),
    casa.collection('config').doc('casal').get(),
    casa.collection('notifs').where('em', '>', AGORA - 3 * 24 * 60 * MIN).get(),
    casa.collection('lembretes').where('d', '<=', HOJE).get(),
    casa.collection('tarefas').get(),
    casa.collection('garantias').get()
  ]);
  // os eventos importados do Google Calendar já são avisados pelo próprio Google
  const agenda = agendaSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(e => e.origem !== 'google');
  const lembretes = lembSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => !x.ok);
  const tarefas = tarSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => !x.ok && x.d && x.d <= HOJE);
  const garantias = garSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const fimGar = g => { const y = +g.d.slice(0, 4) + (+g.a || 3); return `${y}${g.d.slice(4)}`; };
  const compras = comprasSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const nomes = (cfgSnap.exists && cfgSnap.get('nomes')) || ['Pessoa 1', 'Pessoa 2'];
  const quemTxt = q => q === 'ambos' ? 'os dois' : nomes[q === 'b' ? 1 : 0];
  const jaEnviadas = new Set(enviadasSnap.docs.map(d => d.id));
  const novas = [];
  const marcar = k => { jaEnviadas.add(k); novas.push(k); };
  const chave = s => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 300);

  for (const dev of devs) {
    const p = { ev: '30', turno: 'v21', de: 'meus', resumo: true, resumoH: '8', compAdd: true, compLem: false, compH: '18', ...(dev.prefs || {}) };
    const meu = e => p.de === 'todos' || (e.q || 'ambos') === 'ambos' || e.q === dev.quem;

    // 1) eventos e turnos
    for (const e of agenda.filter(meu)) {
      const turno = e.c === 'Turno';
      const lead = turno ? p.turno : p.ev;
      if (!lead || lead === '0') continue;
      const inicio = e.h ? lisboa(e.d, e.h) : lisboa(e.d, '09:00');
      let aviso;
      if (lead === 'v21') aviso = lisboa(somaDias(e.d, -1), '21:00');
      else aviso = e.h ? inicio - (+lead) * MIN : lisboa(e.d, '08:00');
      if (AGORA < aviso || AGORA - aviso > JANELA || AGORA > inicio) continue;
      const k = chave(`ev_${dev.id}_${e.id}_${e.d}_${e.h || ''}_${lead}`);
      if (jaEnviadas.has(k)) continue;
      const quando = e.h ? `${diaTxt(e.d)} às ${e.h}${e.f ? ' até às ' + e.f : ''}` : `${diaTxt(e.d)}, dia todo`;
      const ok = await enviar(dev, {
        title: turno ? `Turno: ${e.t}` : e.t,
        body: `${quando.charAt(0).toUpperCase() + quando.slice(1)} · ${quemTxt(e.q || 'ambos')}`,
        link: '/#agenda', tag: 'ev_' + e.id
      });
      if (ok) marcar(k);
    }

    // 2) resumo do dia
    if (p.resumo && HORA === +p.resumoH) {
      const k = chave(`res_${dev.id}_${HOJE}`);
      if (!jaEnviadas.has(k)) {
        const hoje = agenda.filter(e => e.d === HOJE && meu(e)).sort((a, b) => (a.h || '').localeCompare(b.h || ''));
        const falta = compras.filter(x => !x.ok).length;
        const body = (hoje.length ? hoje.slice(0, 4).map(e => `${e.h || 'Dia todo'} ${e.t}`).join(' · ') : 'Nada marcado para hoje.')
          + (falta ? ` · ${falta} por comprar` : '');
        if (await enviar(dev, { title: `Bom dia! Hoje: ${hoje.length || 'nada'} ${hoje.length === 1 ? 'marcação' : hoje.length ? 'marcações' : 'marcado'}`, body, link: '/#hoje', tag: 'resumo' })) marcar(k);
      }
    }

    // 2b) lembretes e tarefas do dia (à hora do resumo)
    if (HORA === +p.resumoH) {
      const meuL = x => p.de === 'todos' || (x.q || 'ambos') === 'ambos' || x.q === dev.quem;
      const lh = lembretes.filter(meuL), th = tarefas.filter(meuL);
      const k = chave(`lt_${dev.id}_${HOJE}`);
      if ((lh.length || th.length) && !jaEnviadas.has(k)) {
        const partes = [];
        if (lh.length) partes.push(`Lembretes: ${lista(lh.slice(0, 5).map(x => x.t))}`);
        if (th.length) partes.push(`Tarefas: ${lista(th.slice(0, 5).map(x => x.t))}`);
        const n = lh.length + th.length;
        if (await enviar(dev, { title: `${n} ${n === 1 ? 'coisa' : 'coisas'} para hoje`, body: partes.join(' · '), link: '/#hoje', tag: 'lembretes' })) marcar(k);
      }
      // garantias a acabar: aviso 30 dias e 7 dias antes
      for (const g of garantias) {
        if (!g.d) continue;
        const fim = fimGar(g), dias = Math.round((lisboa(fim, '12:00') - lisboa(HOJE, '12:00')) / (24 * 60 * MIN));
        if (dias !== 30 && dias !== 7) continue;
        const kg = chave(`gar_${dev.id}_${g.id}_${dias}`);
        if (jaEnviadas.has(kg)) continue;
        if (await enviar(dev, { title: `A garantia acaba daqui a ${dias} dias`, body: `${g.n}${g.l ? ' (' + g.l + ')' : ''} · até ${diaTxt(fim)}`, link: '/#garantias', tag: 'gar_' + g.id })) marcar(kg);
      }
    }

    // 3) compras acrescentadas pelo outro
    if (p.compAdd) {
      const desde = dev.ultCompras || dev.em || AGORA;
      const novasC = compras.filter(x => !x.ok && +x.em > desde && x.por && x.por !== dev.uid);
      if (novasC.length) {
        const outro = devs.find(d => d.uid === novasC[0].por);
        const quem = outro ? nomes[outro.quem === 'b' ? 1 : 0] : 'O teu par';
        if (await enviar(dev, { title: `${quem} acrescentou às compras`, body: lista(novasC.slice(0, 8).map(x => x.t)) + (novasC.length > 8 ? ` e mais ${novasC.length - 8}` : ''), link: '/#compras', tag: 'compras' })) {
          if (!SIMULAR) await dev.ref.update({ ultCompras: Math.max(...novasC.map(x => +x.em)) });
        }
      }
    }

    // 4) lembrete das compras
    if (p.compLem && HORA === +p.compH) {
      const k = chave(`cl_${dev.id}_${HOJE}`);
      const falta = compras.filter(x => !x.ok);
      if (falta.length && !jaEnviadas.has(k)) {
        if (await enviar(dev, { title: `${falta.length} ${falta.length === 1 ? 'coisa' : 'coisas'} por comprar`, body: lista(falta.slice(0, 8).map(x => x.t)), link: '/#compras', tag: 'compras' })) marcar(k);
      }
    }
  }

  // registo do que foi enviado (evita repetir) e limpeza do registo antigo
  if (!SIMULAR) {
    const lote = db.batch();
    for (const k of novas) lote.set(casa.collection('notifs').doc(k), { em: AGORA });
    const velhas = await casa.collection('notifs').where('em', '<', AGORA - 3 * 24 * 60 * MIN).limit(200).get();
    velhas.forEach(d => lote.delete(d.ref));
    await lote.commit();
  }
}

const casas = await db.collection('casas').get();
for (const c of casas.docs) {
  try { await tratarCasa(c); } catch (e) { console.error('Erro na casa', c.id, e.message); }
}
console.log(`${local(AGORA).d} ${String(HORA).padStart(2, '0')}h — notificações enviadas: ${enviadas}`);
