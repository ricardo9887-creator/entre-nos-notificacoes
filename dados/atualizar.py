"""Entre nós — atualiza os dados do simulador de viagens (dados/viagens.json).

Corre no GitHub Actions todas as semanas:
- preços médios da gasolina 95 e do gasóleo em cada país da UE (Boletim Petrolífero Semanal da Comissão Europeia);
- taxas de portagem de Portugal, Classe 1, por autoestrada (tabela anual do IMT).
Se uma fonte falhar, mantém os valores anteriores dessa parte.
"""
import datetime as dt, html, io, json, os, re, sys, urllib.request

AQUI = os.path.dirname(os.path.abspath(__file__))
SAIDA = os.path.join(AQUI, 'viagens.json')
UA = {'User-Agent': 'Mozilla/5.0 (EntreNos atualizador; +https://github.com/ricardo9887-creator/entre-nos-notificacoes)'}

PAISES = {'AT': ['austria', 'österreich'], 'BE': ['belgium', 'belgique'], 'BG': ['bulgaria'], 'HR': ['croatia'], 'CY': ['cyprus'],
          'CZ': ['czechia', 'czech republic'], 'DK': ['denmark'], 'EE': ['estonia'], 'FI': ['finland'], 'FR': ['france'],
          'DE': ['germany', 'deutschland'], 'GR': ['greece'], 'HU': ['hungary'], 'IE': ['ireland'], 'IT': ['italy', 'italia'],
          'LV': ['latvia'], 'LT': ['lithuania'], 'LU': ['luxembourg'], 'MT': ['malta'], 'NL': ['netherlands'], 'PL': ['poland'],
          'PT': ['portugal'], 'RO': ['romania'], 'SK': ['slovakia'], 'SI': ['slovenia'], 'ES': ['spain', 'españa'], 'SE': ['sweden']}


def obter(url, binario=False):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        d = r.read()
    return d if binario else d.decode('utf-8', 'replace')


def ler_anterior():
    try:
        with open(SAIDA, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}


# ---------- combustíveis: Boletim Petrolífero Semanal ----------
def url_boletim():
    pag = obter('https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en')
    links = [html.unescape(h) for h in re.findall(r'href="([^"]+)"', pag)]
    cand = [l for l in links if 'download' in l and re.search(r'with(%20|\s|_)*taxes', l, re.I) and 'xlsx' in l.lower()]
    cand = [l for l in cand if not re.search(r'without', l, re.I)]
    if not cand:
        raise RuntimeError('link do boletim não encontrado')
    u = cand[0]
    return u if u.startswith('http') else 'https://energy.ec.europa.eu' + u


def num(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace('\xa0', '').replace(' ', '')
    if not s:
        return None
    if ',' in s and '.' in s:
        s = s.replace(',', '')
    else:
        s = s.replace(',', '.')
    try:
        return float(s)
    except ValueError:
        return None


def ler_boletim(dados_xlsx, nome_ficheiro=''):
    import openpyxl
    wb = openpyxl.load_workbook(io.BytesIO(dados_xlsx), data_only=True, read_only=True)
    precos, datas = {}, []
    for ws in wb.worksheets:
        linhas = [list(r) for r in ws.iter_rows(values_only=True)]
        c95 = cgo = None
        for r in linhas:
            for j, v in enumerate(r):
                t = str(v or '').lower()
                if c95 is None and 'euro-super 95' in t.replace('eurosuper', 'euro-super'):
                    c95 = j
                if cgo is None and ('gas oil automobile' in t or 'automotive gas oil' in t or t.strip() in ('diesel', 'gasoil')):
                    cgo = j
                if isinstance(v, (dt.date, dt.datetime)) and 2020 <= v.year <= 2100:
                    datas.append(v.strftime('%Y-%m-%d'))
                elif isinstance(v, str):
                    for a, b, c in re.findall(r'\b(\d{1,2})[/.](\d{1,2})[/.](20\d\d)\b', v):
                        datas.append(f'{c}-{int(b):02d}-{int(a):02d}')
                    datas += re.findall(r'\b(20\d\d-\d\d-\d\d)\b', v)
            if c95 is not None and cgo is not None:
                break
        if c95 is None or cgo is None:
            continue
        for r in linhas:
            nomes = ' '.join(str(x or '') for x in r[:3]).lower()
            for cc, ns in PAISES.items():
                if cc in precos:
                    continue
                if any(re.search(r'\b' + re.escape(n) + r'\b', nomes) for n in ns) or any(str(x or '').strip() == cc for x in r[:3]):
                    a, b = num(r[c95] if c95 < len(r) else None), num(r[cgo] if cgo < len(r) else None)
                    if a and b:
                        a, b = (a / 1000 if a > 20 else a), (b / 1000 if b > 20 else b)
                        if 0.6 < a < 4 and 0.6 < b < 4:
                            precos[cc] = [round(a, 3), round(b, 3)]
        if len(precos) >= 20:
            break
    if len(precos) < 20:
        raise RuntimeError(f'só {len(precos)} países lidos do boletim')
    hoje = dt.date.today().isoformat()
    datas = [d for d in datas if d <= hoje]
    if datas:
        data = max(datas)
    else:  # sem data na folha: semana do boletim (segunda-feira anterior)
        h = dt.date.today()
        data = (h - dt.timedelta(days=h.weekday() + (7 if h.weekday() < 3 else 0))).isoformat()
    return precos, data


# ---------- portagens de Portugal: IMT ----------
def ler_imt():
    pag = obter('https://www.imt-ip.pt/rodoviario/infraestruturas-rodoviarias/rede-rodoviaria/taxas-de-portagem/')
    ano = None
    m = re.search(r'Taxas de Portagem de (20\d\d)', pag)
    if m:
        ano = int(m.group(1))
    tot = {}
    atual = None
    blocos = re.split(r'(?i)(<h\d[^>]*>.*?</h\d>|<strong>\s*A\s?\d+[^<]{0,80}</strong>|<p[^>]*>\s*A\s?\d+\s*[.\-–][^<]{0,80}</p>)', pag)
    linhas = []
    for b in blocos:
        mt = re.search(r'>\s*A\s?(\d+)\s*[.\-–/ ]', b) if b.startswith('<') and not b.lower().startswith('<tr') and len(b) < 300 else None
        if mt:
            linhas.append(('TIT', 'A' + mt.group(1)))
            continue
        linhas += [('TR', l) for l in re.findall(r'<tr[^>]*>(.*?)</tr>', b, re.S | re.I)]
    for tipo, linha in linhas:
        if tipo == 'TIT':
            atual = linha
            continue
        cel = [re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', c))).strip() for c in re.findall(r'<t[dh][^>]*>(.*?)</t[dh]>', linha, re.S | re.I)]
        if not cel:
            continue
        for c in cel[:2]:
            mm = re.match(r'^A\s?(\d+)(?:\s*/\s*I[CP]\s?\d+)?$', c)
            if mm:
                atual = 'A' + mm.group(1)
        if not atual:
            continue
        idx = next((i for i, c in enumerate(cel) if '/' in c and not re.match(r'^A\s?\d', c)), None)
        if idx is None or idx + 2 >= len(cel) or re.search(r'ponte', cel[idx], re.I):
            continue
        km, cl1 = num(cel[idx + 1]), num(cel[idx + 2])
        if km is None or cl1 is None or km <= 0 or km > 80:
            continue
        t = tot.setdefault(atual, [0.0, 0.0])
        t[0] += km
        t[1] += cl1
    taxas = {}
    for a, (km, eur) in tot.items():
        if km >= 3 and eur > 0:
            r = eur / km
            if 0.03 < r < 0.25:
                taxas[a] = round(r, 4)
    if 'A1' not in taxas or len(taxas) < 8:
        raise RuntimeError(f'tabela do IMT incompleta ({len(taxas)} autoestradas)')
    return taxas, ano


def main():
    ant = ler_anterior()
    with open(os.path.join(AQUI, 'manual.json'), encoding='utf-8') as f:
        man = json.load(f)
    agora = dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%MZ')
    out = {'versao': 1, 'verificado': agora,
           'combustivel': ant.get('combustivel'), 'portagens_pt': ant.get('portagens_pt'),
           'vinhetas': man['vinhetas'], 'portagem_km': man['portagem_km'], 'pt_gratis': man['pt_gratis']}
    erros = []
    try:
        u = url_boletim()
        nome = urllib.request.unquote(u.split('filename=')[-1]) if 'filename=' in u else ''
        precos, data = ler_boletim(obter(u, True), nome)
        for cc, v in man.get('combustivel_fora_ue', {}).items():
            precos.setdefault(cc, v + [1])
        out['combustivel'] = {'data': data, 'fonte': 'Comissão Europeia, Weekly Oil Bulletin', 'precos': precos}
        print(f'Boletim {data}: {len(precos)} países. PT={precos.get("PT")} ES={precos.get("ES")}')
    except Exception as e:
        erros.append(f'boletim: {e}')
    try:
        taxas, ano = ler_imt()
        out['portagens_pt'] = {'ano': ano, 'fonte': 'IMT, taxas de portagem', 'taxas': taxas}
        print(f'IMT {ano}: {len(taxas)} autoestradas. A1={taxas.get("A1")} A2={taxas.get("A2")}')
    except Exception as e:
        erros.append(f'IMT: {e}')
    for e in erros:
        print('AVISO', e, file=sys.stderr)
    novo = {k: v for k, v in out.items() if k != 'verificado'}
    velho = {k: v for k, v in ant.items() if k != 'verificado'}
    if novo == velho and ant:
        print('Sem alterações.')
        out['verificado'] = ant.get('verificado', agora)
    if out['combustivel'] is None and out['portagens_pt'] is None:
        sys.exit('Nenhuma fonte respondeu.')
    with open(SAIDA, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write('\n')


if __name__ == '__main__':
    main()
