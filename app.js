'use strict';

// ============================================================================
// CONFIGURAÇÃO PADRÃO DO ADMINISTRADOR (opcional)
// Preencha antes de publicar a pasta web/ para que a equipe já abra pronta,
// ou compartilhe o link com ?api=URL_DO_WEB_APP
// ============================================================================
const DEFAULT_CONFIG = {
  apiUrl: 'https://script.google.com/macros/s/AKfycbxRjQnf0xtJrRb7UWifTNQhF6S608E2HTfN9boByhkXFm2DOODpWH2un2dKmlCB9HF2/exec'
};

const CATALOG_HEADERS = ['CODIGO', 'PLAQUETA', 'BEM', 'SETOR', 'LOCALIDADE'];
const SESSION_KEY = 'inventario-patrimonial-v2-session';
const CONN_KEY = 'inventario-patrimonial-v2-conn';
const DEVICE_KEY = 'inventario-patrimonial-v2-device';
const AUTH_KEY = 'inventario-patrimonial-v2-session-auth';
const JUSTIF_PROFILE_KEY = 'inventario-patrimonial-v2-justif-profile';
const JUSTIF_SESSION_KEY = 'inventario-patrimonial-v2-justif-session';
const JUSTIF_BATCH_CHUNK_SIZE = 50;
const JUSTIF_MAX_SELECTION = 200;
const JUSTIF_PAGE_SIZE = 50;
const JUSTIF_OTHER_SECTOR_VAL = '__OUTRO__';
const JUSTIF_TRANSFER_MOTIVO = 'Transferido ou emprestado para outro setor';
const JUSTIF_OTHER_MOTIVO = 'Outro motivo';
const JUSTIF_MOTIVOS = [
  {
    value: 'Em manutenção (Engenharia Clínica / TI / externa)',
    docType: 'text',
    docLabel: 'Nº OS / chamado técnico (opcional)',
    docPlaceholder: 'Ex.: OS 4512 / Chamado TI 908',
    detailRequired: false
  },
  {
    value: JUSTIF_TRANSFER_MOTIVO,
    docType: 'sector',
    docLabel: 'Setor de destino / empréstimo (obrigatório)',
    docPlaceholder: '',
    detailRequired: false
  },
  {
    value: 'Baixado / inservível / descartado sem baixa no MV',
    docType: 'text',
    docLabel: 'Nº processo / termo de baixa (opcional)',
    docPlaceholder: 'Ex.: Processo SEI / Termo nº...',
    detailRequired: false
  },
  {
    value: 'Bem presente sem plaqueta ou etiqueta ilegível (possível sobra física)',
    docType: 'text',
    docLabel: 'Código provisório SP-... ou referência (opcional)',
    docPlaceholder: 'Ex.: SP-ABC12 / Sala 03',
    detailRequired: false
  },
  {
    value: 'Suspeita de extravio / furto',
    docType: 'text',
    docLabel: 'Nº BO / ocorrência (opcional)',
    docPlaceholder: 'Ex.: BO 12345/2026',
    detailRequired: false
  },
  {
    value: JUSTIF_OTHER_MOTIVO,
    docType: 'text',
    docLabel: 'Documento / referência (opcional)',
    docPlaceholder: 'Se houver, informe protocolo ou documento',
    detailRequired: true
  }
];

function normalizeJustifCodeClient(val) {
  const s = String(val || '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^J[A-Z0-9]{6}$/.test(s)) return `J-${s.slice(1)}`;
  return s;
}

function normalizeJustifCtrlStatusClient(val) {
  const raw = String(val || '').trim();
  if (!raw) return 'Pendente análise';
  const low = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (low.startsWith('pendente')) return 'Pendente análise';
  if (low.startsWith('aceit')) return 'Aceita';
  if (low.startsWith('devolvid')) return 'Devolvida';
  if (low.startsWith('substitu')) return 'Substituída';
  return raw;
}

function buildJustifDeepLink(justifCode, sector = '') {
  const code = normalizeJustifCodeClient(justifCode);
  const baseUrl = `${location.origin}${location.pathname}`;
  if (!code) return baseUrl;
  const qs = [`justif=${encodeURIComponent(code)}`];
  const sec = String(sector || '').trim();
  if (sec) qs.push(`setor=${encodeURIComponent(sec)}`);
  return `${baseUrl}?${qs.join('&')}`;
}

const $ = (id) => document.getElementById(id);
const uniq = (arr) => [...new Set(arr.filter((x) => String(x ?? '').trim()).map((x) => String(x).trim()))]
  .sort((a, b) => a.localeCompare(b, 'pt-BR'));

let BASE = [];
let CATALOG_META = null;
let SESA_ONLY = [];
let INST_BASE = [];
let instLoaded = false;
let instLoadingPromise = null;
let instModeEnabled = false;
let sectors = [];
const localitiesBySector = new Map();
const regularExactIndex = new Map();
const regularNumericIndex = new Map();
const regularIntIndex = new Map();
const sesaOnlyExactIndex = new Map();
const sesaOnlyNon11121Index = new Map();
const sesaOnlyNon11121IntIndex = new Map();
const instExactIndex = new Map();
const instBySesa11121Index = new Map();
const instBySuffixIndex = new Map();
const instNumeric12Index = new Map();
const instNumeric12IntIndex = new Map();
const regularCountBySector = new Map();
const instCountBySector = new Map();
const AUTO_INST_SECTORS = new Set(['CENTRAL DE MAT ESTERILIZADOS', 'CENTRO CIRURGICO E RPA']);
let activeAsset = null;
let toastTimer = null;

function toast(msg, ms = 3400) {
  const el = $('toast');
  el.textContent = msg;
  el.style.display = 'block';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.style.display = 'none';
    toastTimer = null;
  }, ms);
}

function dateNow() {
  return new Date().toLocaleString('pt-BR');
}

function safe(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function assetKey(plaqueta, codigo) {
  return `${String(plaqueta ?? '')}|${String(codigo ?? '')}`;
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'ev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function getDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = makeUuid();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return 'dev-mem-' + Math.random().toString(36).slice(2, 8);
  }
}

const DEVICE_ID = getDeviceId();

// ============================================================================
// Catálogo offline (web/catalog.json) & Indexação sem colisões
// ============================================================================
function normalizeSearchText(str) {
  return String(str ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function pushIndex(map, key, val) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(val);
}

function stripLeadingZeros(digStr) {
  const s = String(digStr || '').replace(/^0+/, '');
  return s || '0';
}

function formatBrl(v) {
  const num = Number(v || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  return num.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function buildCatalogIndexes(rows) {
  BASE = rows.map((r) => {
    const codigo = String(r[0] ?? '').trim();
    const plaqueta = String(r[1] ?? '').trim();
    const bem = String(r[2] ?? '').trim();
    const setor = String(r[3] ?? '').trim();
    const localidade = String(r[4] ?? '').trim();
    const sesaStatus = String(r[5] ?? 'N').trim() || 'N';
    const sesaPat = String(r[6] ?? '').trim();
    const valorBruto = Number(r[7] ?? 0) || 0;
    return {
      _source: 'mv_reg',
      CODIGO: codigo,
      PLAQUETA: plaqueta,
      BEM: bem,
      SETOR: setor,
      LOCALIDADE: localidade,
      SESA_STATUS: sesaStatus,
      SESA_PAT: sesaPat,
      VALOR_BRUTO: valorBruto,
      _q: normalizeSearchText(`${plaqueta}\0${codigo}\0${sesaPat}\0${bem}`)
    };
  });

  sectors = uniq(BASE.map((x) => x.SETOR));
  localitiesBySector.clear();
  regularExactIndex.clear();
  regularNumericIndex.clear();
  regularIntIndex.clear();
  regularCountBySector.clear();

  for (const a of BASE) {
    if (a.SETOR) {
      regularCountBySector.set(a.SETOR, (regularCountBySector.get(a.SETOR) || 0) + 1);
    }
    if (a.SETOR && a.LOCALIDADE) {
      if (!localitiesBySector.has(a.SETOR)) localitiesBySector.set(a.SETOR, new Set());
      localitiesBySector.get(a.SETOR).add(a.LOCALIDADE);
    }
    const raw = a.PLAQUETA;
    if (raw) {
      pushIndex(regularExactIndex, raw.toUpperCase(), a);
      if (/^\d+$/.test(raw)) {
        pushIndex(regularNumericIndex, raw, a);
        pushIndex(regularIntIndex, stripLeadingZeros(raw), a);
      }
    }
    if (a.SESA_PAT) {
      pushIndex(regularExactIndex, a.SESA_PAT.toUpperCase(), a);
    }
  }
}

function buildSesaOnlyIndexes(rows) {
  SESA_ONLY = rows.map((r) => {
    const nPatSesa = String(r[0] ?? '').trim();
    const nPatLegado = String(r[1] ?? '').trim();
    const patrimonio = String(r[2] ?? '').trim();
    const setorSesa = String(r[3] ?? '').trim();
    const bloco = String(r[4] ?? 'C').trim() || 'C';
    const categoria = String(r[5] ?? '').trim();
    const valorBruto = Number(r[6] ?? 0) || 0;
    return {
      _source: 'sesa_only',
      CODIGO: `SESA-${nPatSesa}`,
      PLAQUETA: nPatSesa,
      N_PATRIMONIO_LEGADO: nPatLegado,
      BEM: patrimonio,
      SETOR: setorSesa || 'BASE SESA',
      LOCALIDADE: 'BASE_SESA',
      SESA_STATUS: bloco,
      SESA_PAT: nPatSesa,
      CATEGORIA_INVENTARIO: categoria,
      VALOR_BRUTO: valorBruto,
      _q: normalizeSearchText(`${nPatSesa}\0${nPatLegado}\0${patrimonio}\0${setorSesa}`)
    };
  });

  sesaOnlyExactIndex.clear();
  sesaOnlyNon11121Index.clear();
  sesaOnlyNon11121IntIndex.clear();

  for (const a of SESA_ONLY) {
    if (a.PLAQUETA) {
      pushIndex(sesaOnlyExactIndex, a.PLAQUETA.toUpperCase(), a);
      if (!a.PLAQUETA.startsWith('11121')) {
        pushIndex(sesaOnlyNon11121Index, a.PLAQUETA, a);
        if (a.PLAQUETA.startsWith('11') && a.PLAQUETA.length > 2) {
          const tail = a.PLAQUETA.slice(2);
          pushIndex(sesaOnlyNon11121Index, tail, a);
          pushIndex(sesaOnlyNon11121IntIndex, stripLeadingZeros(tail), a);
        }
      }
    }
    if (a.N_PATRIMONIO_LEGADO) {
      pushIndex(sesaOnlyExactIndex, a.N_PATRIMONIO_LEGADO.toUpperCase(), a);
      if (!a.N_PATRIMONIO_LEGADO.startsWith('11121') && /^\d+$/.test(a.N_PATRIMONIO_LEGADO)) {
        pushIndex(sesaOnlyNon11121Index, a.N_PATRIMONIO_LEGADO, a);
        const tail = a.N_PATRIMONIO_LEGADO.startsWith('11') && a.N_PATRIMONIO_LEGADO.length > 2
          ? a.N_PATRIMONIO_LEGADO.slice(2)
          : a.N_PATRIMONIO_LEGADO;
        pushIndex(sesaOnlyNon11121Index, tail, a);
        pushIndex(sesaOnlyNon11121IntIndex, stripLeadingZeros(tail), a);
      }
    }
  }
}

function buildInstIndexes(rows) {
  INST_BASE = rows.map((r) => {
    const codigo = String(r[0] ?? '').trim();
    const plaqueta = String(r[1] ?? '').trim();
    const bem = String(r[2] ?? '').trim();
    const setor = String(r[3] ?? '').trim();
    const localidade = String(r[4] ?? '').trim();
    const sesaStatus = String(r[5] ?? 'N').trim() || 'N';
    const sesaPat = String(r[6] ?? '').trim();
    const valorBruto = Number(r[7] ?? 0) || 0;
    return {
      _source: 'inst',
      CODIGO: codigo,
      PLAQUETA: plaqueta,
      BEM: bem,
      SETOR: setor,
      LOCALIDADE: localidade,
      SESA_STATUS: sesaStatus,
      SESA_PAT: sesaPat,
      VALOR_BRUTO: valorBruto,
      _q: normalizeSearchText(`${plaqueta}\0${codigo}\0${sesaPat}\0${bem}`)
    };
  });

  instExactIndex.clear();
  instBySesa11121Index.clear();
  instBySuffixIndex.clear();
  instNumeric12Index.clear();
  instNumeric12IntIndex.clear();
  instCountBySector.clear();

  for (const a of INST_BASE) {
    if (a.SETOR) {
      instCountBySector.set(a.SETOR, (instCountBySector.get(a.SETOR) || 0) + 1);
    }
    const raw = a.PLAQUETA;
    const up = raw.toUpperCase();
    if (up) pushIndex(instExactIndex, up, a);

    if (up.startsWith('INST-')) {
      const dig = up.slice(5).replace(/\D/g, '');
      if (dig) pushIndex(instBySuffixIndex, stripLeadingZeros(dig), a);
    } else if (/^\d+$/.test(raw)) {
      pushIndex(instNumeric12Index, raw, a);
      if (raw.length < 12) pushIndex(instNumeric12Index, raw.padStart(12, '0'), a);
      pushIndex(instNumeric12IntIndex, stripLeadingZeros(raw), a);
    }

    if (a.SESA_PAT) {
      pushIndex(instExactIndex, a.SESA_PAT.toUpperCase(), a);
      if (/^11121\d{9}$/.test(a.SESA_PAT)) {
        const seq = parseInt(a.SESA_PAT.slice(5), 10);
        const isAllowedTypo = (up === 'INST-0000000031679' && a.SESA_PAT === '11121000001679');
        if (seq <= 5374 || isAllowedTypo) {
          pushIndex(instBySesa11121Index, a.SESA_PAT, a);
        }
      }
    }
  }
}

function updateSectorBaseCounter() {
  const el = $('countAll');
  if (!el) return;
  const sec = $('sector')?.value?.trim() || '';
  if (!sec) {
    el.textContent = BASE.length.toLocaleString('pt-BR');
    return;
  }
  const regCnt = regularCountBySector.get(sec) || 0;
  const instCnt = (instModeEnabled && instLoaded) ? (instCountBySector.get(sec) || 0) : 0;
  el.textContent = (regCnt + instCnt).toLocaleString('pt-BR');
}

function syncAutoInstModeForSector(sectorName) {
  const sec = String(sectorName || '').trim();
  const isAuto = AUTO_INST_SECTORS.has(sec);
  instModeEnabled = isAuto;
  const toggleEl = $('toggleInstrumentais');
  if (toggleEl) toggleEl.checked = isAuto;
  const stEl = $('instModeStatus');

  if (isAuto) {
    if (stEl) stEl.textContent = instLoaded ? 'Ativado automaticamente para este setor' : 'Ativado automaticamente (carregando...)';
    updateSectorBaseCounter();
    ensureInstrumentaisLoaded().then(() => {
      if ($('sector')?.value?.trim() === sec && instModeEnabled && $('instModeStatus')) {
        $('instModeStatus').textContent = 'Ativado automaticamente para este setor';
      }
      updateSectorBaseCounter();
    }).catch(() => {});
  } else {
    if (stEl) stEl.textContent = instLoaded ? `${INST_BASE.length.toLocaleString('pt-BR')} em cache` : 'sob demanda';
    updateSectorBaseCounter();
  }
}

function isPureNumericNon11121(rawInput) {
  const clean = String(rawInput ?? '').trim().toUpperCase();
  if (!clean || /[A-Z]/.test(clean) || /^INST-/i.test(clean)) return '';
  const d = clean.replace(/\D/g, '');
  if (!d || /^11121\d{9}$/.test(d)) return '';
  return d;
}

function extractSesaNo11(clean, d) {
  if (!d || !d.startsWith('11') || d.length <= 2) return '';
  if (d.length >= 7 || /^11\s+\d/.test(clean)) return d.slice(2);
  return '';
}

function lookupRegularByDigits(dig) {
  if (!dig) return null;
  if (regularNumericIndex.has(dig)) return { matches: regularNumericIndex.get(dig), keyUsed: dig };
  for (const len of [12, 11, 13]) {
    if (dig.length < len) {
      const padded = dig.padStart(len, '0');
      if (regularNumericIndex.has(padded)) return { matches: regularNumericIndex.get(padded), keyUsed: padded };
    }
  }
  const stripped = stripLeadingZeros(dig);
  if (regularIntIndex.has(stripped)) return { matches: regularIntIndex.get(stripped), keyUsed: stripped };
  return null;
}

function lookupSesaOnlyByDigits(dig) {
  if (!dig) return null;
  if (sesaOnlyNon11121Index.has(dig)) return { matches: sesaOnlyNon11121Index.get(dig), keyUsed: dig };
  const stripped = stripLeadingZeros(dig);
  if (sesaOnlyNon11121IntIndex.has(stripped)) return { matches: sesaOnlyNon11121IntIndex.get(stripped), keyUsed: stripped };
  return null;
}

function lookupInst12ByDigits(dig) {
  if (!dig) return null;
  if (instNumeric12Index.has(dig)) return { matches: instNumeric12Index.get(dig), keyUsed: dig };
  if (dig.length < 12) {
    const pad12 = dig.padStart(12, '0');
    if (instNumeric12Index.has(pad12)) return { matches: instNumeric12Index.get(pad12), keyUsed: pad12 };
  }
  const stripped = stripLeadingZeros(dig);
  if (instNumeric12IntIndex.has(stripped)) return { matches: instNumeric12IntIndex.get(stripped), keyUsed: dig };
  return null;
}

function lookupNumericInstOnly(rawInput) {
  const clean = String(rawInput ?? '').trim().toUpperCase();
  const d = isPureNumericNon11121(clean);
  if (!d) return { matches: [], keyUsed: '' };
  const no11 = extractSesaNo11(clean, d);
  const candidates = (no11 && d.length <= 6 && /^11\s+\d/.test(clean))
    ? [no11, d]
    : (no11 ? [d, no11] : [d]);
  for (const cand of candidates) {
    const hit = lookupInst12ByDigits(cand);
    if (hit) return hit;
  }
  return { matches: [], keyUsed: no11 || d };
}

async function ensureInstrumentaisLoaded() {
  if (instLoaded) return INST_BASE;
  if (instLoadingPromise) return instLoadingPromise;
  const stEl = $('instModeStatus');
  if (stEl && !stEl.textContent.includes('Ativado automaticamente')) {
    stEl.textContent = 'carregando 8.880...';
  }
  instLoadingPromise = (async () => {
    try {
      const res = await fetch('./instrumentais.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      buildInstIndexes(rows);
      instLoaded = true;
      if (stEl) {
        const curSec = $('sector')?.value?.trim() || '';
        stEl.textContent = (instModeEnabled && AUTO_INST_SECTORS.has(curSec))
          ? 'Ativado automaticamente para este setor'
          : `${INST_BASE.length.toLocaleString('pt-BR')} carregados`;
      }
      updateSectorBaseCounter();
      if (typeof DashboardRenderer !== 'undefined' && typeof DashboardRenderer.onInstLoaded === 'function') {
        DashboardRenderer.onInstLoaded();
      }
      if (typeof JustificationManager !== 'undefined' && typeof JustificationManager.onInstLoaded === 'function') {
        JustificationManager.onInstLoaded();
      }
      return INST_BASE;
    } catch (err) {
      instLoadingPromise = null;
      if (stEl) stEl.textContent = 'erro ao carregar';
      throw err;
    }
  })();
  return instLoadingPromise;
}

async function loadCatalog() {
  const [catRes, sesaRes] = await Promise.all([
    fetch('./catalog.json'),
    fetch('./sesa_only.json').catch(() => null)
  ]);
  if (!catRes.ok) throw new Error(`HTTP ${catRes.status}`);
  const data = await catRes.json();
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  CATALOG_META = data?.meta || null;
  buildCatalogIndexes(rows);

  if (sesaRes && sesaRes.ok) {
    try {
      const sesaData = await sesaRes.json();
      buildSesaOnlyIndexes(Array.isArray(sesaData?.rows) ? sesaData.rows : []);
    } catch {}
  }

  initSelect('sector', sectors);
  initSelect('noTagSector', sectors);
  initSelect('mgrJustifWaSector', sectors);
  const docSecSel = $('justifDocSectorSelect');
  if (docSecSel) {
    docSecSel.innerHTML = '<option value="">Selecione o setor de destino</option>';
    for (const s of sectors) {
      const o = document.createElement('option');
      o.value = s;
      o.textContent = s;
      docSecSel.append(o);
    }
    const otherOpt = document.createElement('option');
    otherOpt.value = JUSTIF_OTHER_SECTOR_VAL;
    otherOpt.textContent = 'Outro / Externo';
    docSecSel.append(otherOpt);
  }
  loadSession();
  updateLocation();
  const sesaOnlySuffix = SESA_ONLY.length ? ` · +${SESA_ONLY.length.toLocaleString('pt-BR')} Só na SESA` : '';
  $('headerSub').textContent = `Base cadastrada: ${BASE.length.toLocaleString('pt-BR')} bens regulares · ${sectors.length} setores${sesaOnlySuffix}`;
  $('lookup').textContent = 'Localizar patrimônio';
  $('lookup').disabled = false;
  DashboardRenderer.onCatalogReady();
  if (typeof JustificationManager !== 'undefined' && typeof JustificationManager.onCatalogReady === 'function') {
    JustificationManager.onCatalogReady();
  }
  await refresh();
}

function shouldAutoLoadInstrumentais(rawInput) {
  if (instLoaded) return false;
  const clean = String(rawInput ?? '').trim().toUpperCase();
  if (!clean) return false;
  if (regularExactIndex.has(clean) || sesaOnlyExactIndex.has(clean)) return false;
  if (instModeEnabled) return true;
  if (/^INST-/i.test(clean)) return true;
  if (!/[A-Z]/.test(clean)) {
    const d = clean.replace(/\D/g, '');
    if (/^11121\d{9}$/.test(d)) {
      if (d === '11121000001679') return true;
      return parseInt(d.slice(5), 10) <= 5374;
    }
  }
  return false;
}

function findAssetsByCode(rawInput) {
  const clean = String(rawInput ?? '').trim().toUpperCase();
  if (!clean) return { matches: [], keyUsed: '' };
  const compact = clean.replace(/\s+/g, ' ');

  // 1. Match exato em Bens Regulares do MV (inclui 11d, 13d, SOFT-, LIC, INSTALACAO-, S/P e SESA_PAT)
  if (regularExactIndex.has(clean)) return { matches: regularExactIndex.get(clean), keyUsed: clean };
  if (regularExactIndex.has(compact)) return { matches: regularExactIndex.get(compact), keyUsed: compact };

  // 2. Match exato em Só na SESA (14 dígitos e legado, incluindo os 69 itens em 11121)
  if (sesaOnlyExactIndex.has(clean)) return { matches: sesaOnlyExactIndex.get(clean), keyUsed: clean };
  if (sesaOnlyExactIndex.has(compact)) return { matches: sesaOnlyExactIndex.get(compact), keyUsed: compact };

  // 3. Prefixo explícito INST- -> busca SOMENTE em instrumentais (12 dígitos padrão + anomalia 13d)
  if (/^INST-/i.test(clean)) {
    if (instExactIndex.has(clean)) return { matches: instExactIndex.get(clean), keyUsed: clean };
    const dig = clean.slice(5).replace(/\D/g, '');
    if (!dig) return { matches: [], keyUsed: clean };
    const pad12 = `INST-${dig.padStart(12, '0')}`;
    if (instExactIndex.has(pad12)) return { matches: instExactIndex.get(pad12), keyUsed: pad12 };
    const pad13 = `INST-${dig.padStart(13, '0')}`;
    if (instExactIndex.has(pad13)) return { matches: instExactIndex.get(pad13), keyUsed: pad13 };
    const sufKey = stripLeadingZeros(dig);
    if (instBySuffixIndex.has(sufKey)) return { matches: instBySuffixIndex.get(sufKey), keyUsed: pad12 };
    return { matches: [], keyUsed: pad12 };
  }

  // 4. Código numérico puro (ou com espaços)
  if (!/[A-Z]/.test(clean)) {
    const d = clean.replace(/\D/g, '');
    if (!d) return { matches: [], keyUsed: clean };

    // Match exato por dígitos compactados (ex.: "11 120000119910" ou "11 121000005391")
    if (d !== clean) {
      if (regularExactIndex.has(d)) return { matches: regularExactIndex.get(d), keyUsed: d };
      if (sesaOnlyExactIndex.has(d)) return { matches: sesaOnlyExactIndex.get(d), keyUsed: d };
    }

    // 4a. Trava explícita série 11121 (14 dígitos): NUNCA remove "11" para cair em 11000 regulares
    if (/^11121\d{9}$/.test(d)) {
      if (d === '11121000001679') {
        if (instBySesa11121Index.has(d)) return { matches: instBySesa11121Index.get(d), keyUsed: d };
        return { matches: [], keyUsed: d };
      }
      const seq = parseInt(d.slice(5), 10);
      if (seq <= 5374 && instBySesa11121Index.has(d)) {
        return { matches: instBySesa11121Index.get(d), keyUsed: d };
      }
      // Para seq > 5374: nunca mapeia para INST-
      return { matches: [], keyUsed: d };
    }

    // 4b-4d. Busca direta primeiro; só remove prefixo SESA "11" em códigos SESA reais (>=7 dígitos ou "11 ...")
    const no11 = extractSesaNo11(clean, d);
    const candidates = (no11 && d.length <= 6 && /^11\s+\d/.test(clean))
      ? [no11, d]
      : (no11 ? [d, no11] : [d]);

    for (const cand of candidates) {
      const regHit = lookupRegularByDigits(cand);
      if (regHit) return regHit;

      const sesaHit = lookupSesaOnlyByDigits(cand);
      if (sesaHit) return sesaHit;

      if (instModeEnabled && instLoaded) {
        const instHit = lookupInst12ByDigits(cand);
        if (instHit) return instHit;
      }
    }

    return { matches: [], keyUsed: no11 || d, strippedSesa11: Boolean(no11) };
  }

  // 5. Alfanuméricos carregados no modo Instrumentais (fallback exato)
  if (instLoaded && instExactIndex.has(clean)) {
    return { matches: instExactIndex.get(clean), keyUsed: clean };
  }

  return { matches: [], keyUsed: clean };
}

// ============================================================================
// Armazenamento Resiliente em 3 Camadas (IndexedDB -> localStorage -> Memória)
// com cache em memória atualizado/invalidado somente após persistência OK
// ============================================================================
const StorageAdapter = (() => {
  const DB_NAME = 'inventario-patrimonial-v2';
  const STORE = 'events';
  const LS_KEY = 'inventario-patrimonial-v2-events';
  let mode = 'memory';
  let db = null;
  let mem = [];
  let cache = null; // null = frio/invalidado; Array = cópia ordenada por createdAtMs
  let cacheVersion = 0;

  function cloneEvent(ev) {
    return { ...ev };
  }

  function sortEvents(list) {
    return list.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  }

  function upsertIntoList(baseList, items) {
    const byId = new Map();
    for (const ev of baseList) {
      if (ev && ev.eventId !== undefined) byId.set(ev.eventId, cloneEvent(ev));
    }
    for (const item of items) {
      if (item && item.eventId !== undefined) byId.set(item.eventId, cloneEvent(item));
    }
    return sortEvents([...byId.values()]);
  }

  function showStorageWarn() {
    const el = $('storageWarn');
    if (el) el.classList.remove('hidden');
  }

  function readLS() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return null;
    }
  }

  function writeLS(arr) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(arr));
      return true;
    } catch {
      return false;
    }
  }

  async function readFromStore() {
    if (mode === 'idb' && db) {
      return new Promise((res, rej) => {
        const r = db.transaction(STORE).objectStore(STORE).getAll();
        r.onsuccess = () => res(sortEvents(r.result || []));
        r.onerror = () => rej(r.error);
      });
    }
    if (mode === 'ls') return sortEvents(readLS() || []);
    return sortEvents(mem.map(cloneEvent));
  }

  async function init() {
    db = null;
    cache = null;
    cacheVersion++;
    if (typeof indexedDB !== 'undefined') {
      try {
        db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(STORE)) {
              req.result.createObjectStore(STORE, { keyPath: 'eventId' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
          req.onblocked = () => reject(new Error('IndexedDB bloqueado'));
        });
        mode = 'idb';
        return mode;
      } catch {}
    }
    const testArr = readLS();
    if (testArr !== null && writeLS(testArr)) {
      mode = 'ls';
      return mode;
    }
    mode = 'memory';
    showStorageWarn();
    return mode;
  }

  async function getAll() {
    if (cache === null) {
      const ver = cacheVersion;
      const loaded = await readFromStore();
      const snapshot = loaded.map(cloneEvent);
      if (ver === cacheVersion) {
        cache = snapshot;
      }
      return snapshot.map(cloneEvent);
    }
    return cache.map(cloneEvent);
  }

  async function putMany(items) {
    if (!Array.isArray(items) || !items.length) return 0;
    const cloned = items.map(cloneEvent);

    if (mode === 'idb' && db) {
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          const store = tx.objectStore(STORE);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('Falha ao persistir no IndexedDB'));
          tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada'));
          try {
            for (const item of cloned) store.put(item);
          } catch (syncErr) {
            try { tx.abort(); } catch {}
            reject(syncErr);
          }
        });
      } catch (err) {
        cacheVersion++;
        cache = null;
        throw err;
      }
      // Atualiza cache em memória somente após tx.oncomplete (persistência confirmada)
      cacheVersion++;
      if (cache !== null) {
        cache = upsertIntoList(cache, cloned);
      }
      return cloned.length;
    }

    if (mode === 'ls') {
      const base = cache !== null ? cache : (readLS() || []);
      const nextList = upsertIntoList(base, cloned);
      if (writeLS(nextList)) {
        cacheVersion++;
        cache = nextList;
      } else {
        // Degradação segura para camada 3 (memória) preservando consistência
        mem = nextList;
        mode = 'memory';
        cacheVersion++;
        cache = nextList;
        showStorageWarn();
      }
      return cloned.length;
    }

    const nextList = upsertIntoList(mem, cloned);
    mem = nextList;
    cacheVersion++;
    cache = nextList;
    return cloned.length;
  }

  async function put(ev) {
    await putMany([ev]);
    return ev.eventId;
  }

  async function clear() {
    if (mode === 'idb' && db) {
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('Falha ao limpar IndexedDB'));
          tx.onabort = () => reject(tx.error || new Error('Limpeza IndexedDB abortada'));
        });
      } catch (err) {
        cacheVersion++;
        cache = null;
        throw err;
      }
      cacheVersion++;
      cache = [];
      return true;
    }

    if (mode === 'ls') {
      if (writeLS([])) {
        cacheVersion++;
        cache = [];
        return true;
      }
      mem = [];
      mode = 'memory';
      cacheVersion++;
      cache = [];
      showStorageWarn();
      return true;
    }

    mem = [];
    cacheVersion++;
    cache = [];
    return true;
  }

  async function markSynced(eventIds, syncedAtStr) {
    if (!Array.isArray(eventIds) || !eventIds.length) return 0;
    const idSet = new Set(eventIds);
    const all = await getAll();
    const toUpdate = [];
    for (const ev of all) {
      if (idSet.has(ev.eventId) && ev.syncStatus !== 'synced') {
        toUpdate.push({ ...ev, syncStatus: 'synced', syncedAt: syncedAtStr });
      }
    }
    if (!toUpdate.length) return 0;
    await putMany(toUpdate);
    return toUpdate.length;
  }

  async function voidEvent(eventId) {
    const all = await getAll();
    const target = all.find((x) => x.eventId === eventId);
    if (!target || target.voided) return false;

    if (target.syncStatus !== 'synced') {
      await put({ ...target, voided: true, syncStatus: 'synced' });
      return true;
    }

    const updatedTarget = { ...target, voided: true };
    const estorno = {
      eventId: makeUuid(),
      action: 'ESTORNO',
      refEventId: target.eventId,
      syncStatus: 'pending',
      syncedAt: null,
      voided: false,
      createdAtMs: Date.now(),
      worker: $('worker')?.value?.trim() || target.worker || '',
      barcodeRaw: target.barcodeRaw || '',
      plaqueta: target.plaqueta,
      codigo: target.codigo,
      bem: target.bem || '',
      status: 'ESTORNO',
      condition: '',
      foundSector: target.foundSector || '',
      foundLocality: target.foundLocality || '',
      originalSector: target.originalSector || '',
      originalLocality: target.originalLocality || '',
      notes: `Estorno do registro ${target.eventId}`,
      datetime: dateNow(),
      deviceId: DEVICE_ID,
      sessionCode: target.sessionCode || SessionManager.getCode() || '',
      inventarioId: target.inventarioId || SessionManager.getInventarioId() || '',
      latitude: target.latitude ?? '',
      longitude: target.longitude ?? '',
      gpsAccuracy: target.gpsAccuracy ?? ''
    };
    await putMany([updatedTarget, estorno]);
    return true;
  }

  async function importMany(items) {
    if (!Array.isArray(items) || !items.length) return 0;
    const existing = await getAll();
    const seenIds = new Set(existing.map((e) => e.eventId));
    const sig = (e) => `${e.plaqueta}|${e.codigo}|${e.datetime}|${e.status}|${e.foundSector}|${e.foundLocality}`;
    const seenSigs = new Set(existing.map(sig));
    const toInsert = [];

    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || !raw.plaqueta) continue;
      const evId = raw.eventId || makeUuid();
      if (seenIds.has(evId)) continue;
      if (!raw.eventId && seenSigs.has(sig(raw))) continue;
      const normalized = {
        eventId: evId,
        action: raw.action === 'ESTORNO' ? 'ESTORNO' : 'REGISTRO',
        refEventId: raw.refEventId || '',
        syncStatus: raw.syncStatus === 'synced' ? 'synced' : 'pending',
        syncedAt: raw.syncedAt || null,
        voided: Boolean(raw.voided),
        createdAtMs: Number(raw.createdAtMs) || Date.now() + toInsert.length,
        worker: String(raw.worker || ''),
        barcodeRaw: String(raw.barcodeRaw || ''),
        plaqueta: String(raw.plaqueta || ''),
        codigo: raw.codigo ?? '',
        bem: String(raw.bem || raw.asset?.BEM || ''),
        status: String(raw.status || ''),
        condition: String(raw.condition || ''),
        foundSector: String(raw.foundSector || ''),
        foundLocality: String(raw.foundLocality || ''),
        originalSector: String(raw.originalSector || ''),
        originalLocality: String(raw.originalLocality || ''),
        notes: String(raw.notes || ''),
        datetime: String(raw.datetime || dateNow()),
        deviceId: String(raw.deviceId || DEVICE_ID),
        sessionCode: String(raw.sessionCode || SessionManager.getCode() || ''),
        inventarioId: String(raw.inventarioId || SessionManager.getInventarioId() || ''),
        latitude: raw.latitude ?? '',
        longitude: raw.longitude ?? '',
        gpsAccuracy: raw.gpsAccuracy ?? ''
      };
      seenIds.add(evId);
      seenSigs.add(sig(normalized));
      toInsert.push(normalized);
    }

    if (!toInsert.length) return 0;
    await putMany(toInsert);
    return toInsert.length;
  }

  return { init, getAll, put, putMany, markSynced, voidEvent, clear, importMany, getMode: () => mode };
})();

// ============================================================================
// Conexão com Google Apps Script & Helper HTTP POST
// ============================================================================
function getConnectionConfig() {
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(CONN_KEY) || '{}') || {};
  } catch {}
  return {
    apiUrl: String(stored.apiUrl || '').trim() || String(DEFAULT_CONFIG.apiUrl || '').trim()
  };
}

function saveConnectionConfig(apiUrl) {
  try {
    localStorage.setItem(CONN_KEY, JSON.stringify({
      apiUrl: String(apiUrl || '').trim()
    }));
  } catch {}
}

function applyUrlQueryConfig() {
  try {
    const params = new URLSearchParams(location.search);
    const qApi = params.get('api');
    if (qApi !== null) {
      saveConnectionConfig(qApi);
    }
  } catch {}
}

function updateConnectionUI(lastMsg = '') {
  const { apiUrl } = getConnectionConfig();
  const hasApi = Boolean(apiUrl);

  const online = navigator.onLine;
  const netBadge = $('netBadge');
  netBadge.textContent = online ? 'Online' : 'Offline';
  netBadge.className = 'hbadge ' + (online ? 'ok' : 'warn');

  const syncInfo = $('syncInfo');
  if (!syncInfo) return;
  if (lastMsg) syncInfo.textContent = lastMsg;
  else if (!hasApi) syncInfo.textContent = 'Sincronização automática indisponível sem URL padrão.';
  else if (syncInfo.textContent.includes('Configure a URL')) syncInfo.textContent = 'Sincronização automática com a planilha ativa em segundo plano.';
}

async function postApi(action, extraPayload = {}) {
  const { apiUrl } = getConnectionConfig();
  if (!apiUrl) throw new Error('URL do Google Apps Script não configurada.');
  const payload = JSON.stringify({ action, deviceId: DEVICE_ID, ...extraPayload });

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(apiUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: payload
    });
    if (!res.ok) throw new Error(`Erro HTTP ${res.status}`);
    const data = await res.json();
    if (!data) throw new Error('Resposta vazia do servidor.');
    if (data.app === 'inventario-patrimonial') {
      if (attempt === 0) continue;
      throw new Error('A requisição foi redirecionada pelo servidor. Tente novamente.');
    }
    return data;
  }
}

// ============================================================================
// Captura Não Bloqueante de GPS (máximo 3s, nunca trava câmera/salvamento)
// ============================================================================
const GpsService = (() => {
  let lastFix = null;
  let warmPromise = null;

  function setBadge(text, cls = '') {
    const el = $('gpsBadge');
    if (!el) return;
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }

  function formatFix(pos) {
    const lat = Number(pos.coords.latitude);
    const lng = Number(pos.coords.longitude);
    const acc = Math.round(Number(pos.coords.accuracy || 0));
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lng.toFixed(6)),
      gpsAccuracy: acc,
      ts: Date.now()
    };
  }

  function requestPosition(timeoutMs) {
    if (!navigator.geolocation || typeof navigator.geolocation.getCurrentPosition !== 'function') {
      setBadge('GPS: indisponível', 'warn');
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      try {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const fix = formatFix(pos);
            if (fix) {
              lastFix = fix;
              setBadge(`GPS ±${fix.gpsAccuracy}m`, 'ok');
            }
            done(fix);
          },
          () => {
            if (!lastFix) setBadge('GPS: sem sinal', 'warn');
            done(null);
          },
          { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 25000 }
        );
      } catch {
        setBadge('GPS: indisponível', 'warn');
        done(null);
      }
    });
  }

  function warmUp() {
    if (lastFix && (Date.now() - lastFix.ts) < 25000) {
      setBadge(`GPS ±${lastFix.gpsAccuracy}m`, 'ok');
      return;
    }
    if (!warmPromise) {
      setBadge('GPS: obtendo...');
      warmPromise = requestPosition(3000).finally(() => { warmPromise = null; });
    }
  }

  async function captureQuick(timeoutMs = 3000) {
    if (lastFix && (Date.now() - lastFix.ts) < 25000) {
      return { latitude: lastFix.latitude, longitude: lastFix.longitude, gpsAccuracy: lastFix.gpsAccuracy };
    }
    const fix = await requestPosition(timeoutMs);
    if (fix) {
      return { latitude: fix.latitude, longitude: fix.longitude, gpsAccuracy: fix.gpsAccuracy };
    }
    return { latitude: '', longitude: '', gpsAccuracy: '' };
  }

  return { warmUp, captureQuick };
})();

// ============================================================================
// Renderizador do Painel Gerencial (Cartões por Setor + ScanDisk <canvas> + TV)
// ============================================================================
const DashboardRenderer = (() => {
  let catalogSorted = [];
  let instSorted = [];
  let lastApiData = null;
  let dataSig = '';
  let hasRendered = false;
  let sectorStatsCache = null;
  let foundSet = new Set();
  let divergentSet = new Set();
  let missingSet = new Set();
  let instFoundSet = new Set();
  let instDivergentSet = new Set();
  let instMissingSet = new Set();
  let sesaOnlyFoundSet = new Set();
  let noTagItems = [];
  let justifSummary = null;
  let justifPendingSet = new Set();
  let justifAcceptedSet = new Set();
  let justifReturnedSet = new Set();
  let justifDetailsMap = new Map();
  let justifDetailsInvId = '';
  let justifFetchPromise = null;

  // Ciclo F: Camadas Pós-Inventário & CME
  let activeLayer = 0; // 0 (Foto Física) | 1 (+ Saneamento) | 2 (+ S/P & CME) | 3 (+ Justif. Aceitas) | 4 (+ Defesa SESA CME)
  let waterfallScope = 'total'; // total | extravio | patrimonial
  let currentInvIdForLayer = '';
  let postInventory = null;
  let l1RevertedSet = new Set();
  let l1ReclassifiedFoundSet = new Set();
  let l1AddedMap = new Map();
  let l2SpByRealMap = new Map();
  let l2SpSesaOnlyMap = new Map();
  let l2SpBySpCodeMap = new Map();
  let l2CmeMap = new Map();
  let l4CmeDefense = { active: false, mode: null, ajusteId: '', obs: '' };
  let l4ExcludedNominalSet = new Set();
  let instByCodigoMap = new Map();
  let cmeData = null;
  let postExportColsRegistered = false;

  let includeInstrumentais = false;
  let sesaFilter = 'all'; // all | C | P | N | sesa_only
  let selectedSector = '';
  let statusFilter = 'all'; // all | pending | found | missing | conciliado_sp | conferido_cme | justif_aceita | defesa_sesa_cme | saneamento_mv_cme | notag | notag_absorbed | sesa_only
  let sectorSort = 'pct_asc';
  let sectorSearch = '';
  let selectedCodigo = '';
  let renderedItems = [];
  let gridLayout = { cols: 1, cell: 8, gap: 2, pad: 4 };
  let isTvMode = false;

  function parseCodeSet(csvVal, arrFallback) {
    if (typeof csvVal === 'string') {
      return new Set(csvVal ? csvVal.split(',').filter(Boolean) : []);
    }
    return new Set((Array.isArray(arrFallback) ? arrFallback : []).map((x) => String(x)));
  }

  function hashStr(s) {
    if (!s) return '0:0';
    let h1 = 2166136261;
    let h2 = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = Math.imul(h2 + c + 1, 31);
    }
    return `${s.length}:${h1 >>> 0}:${h2 >>> 0}`;
  }

  function hashList(arr, toStr) {
    if (!Array.isArray(arr) || !arr.length) return '0:0:0';
    let h1 = 2166136261;
    let h2 = 0;
    for (let i = 0; i < arr.length; i++) {
      const s = toStr ? toStr(arr[i]) : String(arr[i] ?? '');
      for (let j = 0; j < s.length; j++) {
        const c = s.charCodeAt(j);
        h1 = Math.imul(h1 ^ c, 16777619);
        h2 = Math.imul(h2 + c + 1, 31);
      }
      h1 = Math.imul(h1 ^ 124, 16777619);
      h2 = Math.imul(h2 + 124, 31);
    }
    return `${arr.length}:${h1 >>> 0}:${h2 >>> 0}`;
  }

  function computeDataSig(apiData) {
    if (!apiData) return '';
    const inv = apiData.inventory || {};
    const t = apiData.totals || {};
    return [
      inv.isActive ? '1' : '0',
      inv.inventarioId || '',
      inv.sessionCode || '',
      inv.sessionsCount || 0,
      inv.endedAt || '',
      inv.managerName || '',
      t.pctConcluido ?? '',
      t.totalBase ?? '',
      t.totalCounted ?? '',
      t.totalDivergente ?? '',
      t.totalMissing ?? '',
      t.totalPending ?? '',
      t.totalInstCounted ?? '',
      t.totalInstMissing ?? '',
      t.totalSesaOnly ?? '',
      t.totalEvents ?? '',
      t.activeWorkers ?? '',
      t.totalConferido ?? '',
      typeof apiData.foundCsv === 'string' ? hashStr(apiData.foundCsv) : hashList(apiData.foundCodes),
      typeof apiData.divergentCsv === 'string' ? hashStr(apiData.divergentCsv) : hashList(apiData.divergentCodes),
      typeof apiData.missingCsv === 'string' ? hashStr(apiData.missingCsv) : hashList(apiData.missingCodes),
      typeof apiData.instFoundCsv === 'string' ? hashStr(apiData.instFoundCsv) : '',
      typeof apiData.instDivergentCsv === 'string' ? hashStr(apiData.instDivergentCsv) : '',
      typeof apiData.instMissingCsv === 'string' ? hashStr(apiData.instMissingCsv) : '',
      typeof apiData.sesaOnlyFoundCsv === 'string' ? hashStr(apiData.sesaOnlyFoundCsv) : hashList(apiData.sesaOnlyFoundCodes),
      typeof apiData.justifPendingCsv === 'string' ? hashStr(apiData.justifPendingCsv) : '',
      typeof apiData.justifAcceptedCsv === 'string' ? hashStr(apiData.justifAcceptedCsv) : '',
      typeof apiData.justifReturnedCsv === 'string' ? hashStr(apiData.justifReturnedCsv) : '',
      apiData.justifSummary ? `${apiData.justifSummary.status || ''}|${apiData.justifSummary.totalActive || 0}|${apiData.justifSummary.pendente || 0}|${apiData.justifSummary.aceita || 0}|${apiData.justifSummary.devolvida || 0}|${apiData.justifSummary.locatedAfterJustif || 0}` : '',
      apiData.postInventory ? hashStr(JSON.stringify(apiData.postInventory)) : '',
      hashList(apiData.noTagItems, (x) =>
        `${x?.tempCode || ''}|${x?.setor || ''}|${x?.descricao || ''}|${x?.conservacao || ''}|${x?.observacao || ''}|${x?.worker || ''}|${x?.datetime || ''}|${x?.sessionCode || ''}`
      ),
      hashList(apiData.recentActivity, (x) =>
        `${x?.plaqueta || ''}|${x?.bem || ''}|${x?.status || ''}|${x?.foundSector || ''}|${x?.foundLocality || ''}|${x?.worker || ''}|${x?.datetime || ''}`
      )
    ].join('\x1f');
  }

  function sortAssetsBySectorAndPlaqueta(arr) {
    return [...arr].sort((a, b) => {
      const sCmp = a.SETOR.localeCompare(b.SETOR, 'pt-BR');
      if (sCmp !== 0) return sCmp;
      return a.PLAQUETA.localeCompare(b.PLAQUETA, 'pt-BR');
    });
  }

  function rebuildInstMap() {
    instByCodigoMap = new Map();
    for (const a of INST_BASE) {
      instByCodigoMap.set(String(a.CODIGO), a);
    }
  }

  function onCatalogReady() {
    catalogSorted = sortAssetsBySectorAndPlaqueta(BASE);
    if (instLoaded && INST_BASE.length) {
      rebuildInstMap();
      instSorted = sortAssetsBySectorAndPlaqueta(INST_BASE);
    }
    sectorStatsCache = null;
    if (lastApiData) renderAll();
  }

  function onInstLoaded() {
    rebuildInstMap();
    instSorted = sortAssetsBySectorAndPlaqueta(INST_BASE);
    sectorStatsCache = null;
    if (lastApiData && (includeInstrumentais || waterfallScope === 'total' || waterfallScope === 'patrimonial' || l2CmeMap.size > 0 || l4CmeDefense.active || (instFoundSet.size + instDivergentSet.size + instMissingSet.size) > 0)) {
      renderAll();
    } else if (typeof DashboardExporter !== 'undefined' && DashboardExporter.isOpen()) {
      DashboardExporter.refreshPreviewOnly();
    }
  }

  function getPhysicalStatus(codStr, isInst = false) {
    if (isInst) {
      if (instFoundSet.has(codStr)) return 'found';
      if (instDivergentSet.has(codStr)) return 'divergent';
      if (instMissingSet.has(codStr)) return 'missing';
      return 'pending';
    }
    if (foundSet.has(codStr)) return 'found';
    if (divergentSet.has(codStr)) return 'divergent';
    if (missingSet.has(codStr)) return 'missing';
    if (instFoundSet.has(codStr)) return 'found';
    if (instDivergentSet.has(codStr)) return 'divergent';
    if (instMissingSet.has(codStr)) return 'missing';
    return 'pending';
  }

  function getEffectiveStatus(codStr, isInst = false, layer = activeLayer) {
    const phys = getPhysicalStatus(codStr, isInst);
    if (layer <= 0) return phys;
    if (l1RevertedSet.has(codStr)) return 'pending';
    if (phys === 'divergent' && l1ReclassifiedFoundSet.has(codStr)) return 'found';
    if (phys === 'found' || phys === 'divergent') return phys;
    if (l1AddedMap.has(codStr)) return 'saneado_c1';
    if (layer >= 2) {
      if (l2SpByRealMap.has(codStr)) return 'conciliado_sp';
      if (l2CmeMap.has(codStr)) return 'conferido_cme';
    }
    if (layer >= 3 && justifAcceptedSet.has(codStr)) return 'justif_aceita';
    if (layer >= 4 && isInst && l4CmeDefense.active && phys === 'pending') {
      if (l4ExcludedNominalSet.has(codStr)) return phys;
      const instAsset = instByCodigoMap.get(codStr);
      if (!instAsset || Number(instAsset.VALOR_BRUTO || 0) >= 1000) return phys;
      if (instAsset.SESA_STATUS === 'C' || instAsset.SESA_STATUS === 'P') return 'defesa_sesa_cme';
      return 'saneamento_mv_cme';
    }
    return phys;
  }

  function getItemStatus(codStr, isInst = false) {
    return getEffectiveStatus(codStr, isInst, activeLayer);
  }

  function isResolvedStatus(st) {
    return (
      st === 'found' ||
      st === 'divergent' ||
      st === 'saneado_c1' ||
      st === 'conciliado_sp' ||
      st === 'conferido_cme' ||
      st === 'justif_aceita' ||
      st === 'defesa_sesa_cme' ||
      st === 'saneamento_mv_cme'
    );
  }

  function isSesaOnlyPhysicallyFound(codStr) {
    return sesaOnlyFoundSet.has(String(codStr));
  }

  function getSesaOnlyStatus(codStr, layer = activeLayer) {
    const cod = String(codStr || '');
    if (sesaOnlyFoundSet.has(cod)) return 'sesa_only';
    if (layer >= 1 && l1AddedMap.has(cod)) return 'saneado_c1';
    if (layer >= 2 && l2SpSesaOnlyMap.has(cod)) return 'conciliado_sp';
    if (layer >= 3 && justifAcceptedSet.has(cod)) return 'justif_aceita';
    return 'sesa_only_pend';
  }

  function isSesaOnlyFound(codStr, layer = activeLayer) {
    return getSesaOnlyStatus(codStr, layer) !== 'sesa_only_pend';
  }

  function isSpAbsorbed(spCode, layer = activeLayer) {
    return layer >= 2 && l2SpBySpCodeMap.has(String(spCode || '').trim());
  }

  function getStatusText(st) {
    if (st === 'notag') return 'Sem Plaqueta (Sobra Física)';
    if (st === 'notag_absorbed') return 'Sem Plaqueta Absorvida (Vinculada)';
    if (st === 'sesa_only') return 'Só na SESA (Localizado)';
    if (st === 'sesa_only_pend') return 'Só na SESA (Pendente)';
    if (st === 'saneado_c1') return 'Localizado (Saneado C1)';
    if (st === 'conciliado_sp') return 'Conciliado (Sem Plaqueta)';
    if (st === 'conferido_cme') return 'Conferido Nominal (CME)';
    if (st === 'justif_aceita') return 'Justificado Aceito (C3)';
    if (st === 'defesa_sesa_cme') return l4CmeDefense.mode === 'aceito' ? 'Aceito SESA (CME)' : 'Em Defesa SESA (CME)';
    if (st === 'saneamento_mv_cme') return 'Saneamento Interno MV (CME)';
    if (st === 'found') return 'Conferido';
    if (st === 'divergent') return 'Com divergência';
    if (st === 'missing') return 'Não localizado';
    return 'Pendente';
  }

  function getStatusPillClass(st) {
    if (st === 'notag') return 'info';
    if (st === 'notag_absorbed') return 'pos-absorbed';
    if (st === 'sesa_only' || st === 'sesa_only_pend') return 'sesa-only';
    if (st === 'saneado_c1') return 'pos-c1';
    if (st === 'conciliado_sp') return 'pos-sp';
    if (st === 'conferido_cme') return 'pos-cme';
    if (st === 'justif_aceita') return 'pos-justif';
    if (st === 'defesa_sesa_cme') return 'pos-defesa-sesa';
    if (st === 'saneamento_mv_cme') return 'pos-san-mv';
    if (st === 'found') return 'ok';
    if (st === 'divergent' || st === 'missing') return 'warn';
    return 'err';
  }

  function resolveSesaPatNumber(a) {
    if (!a || a._isNoTag) return '';
    if (a._source === 'sesa_only') return String(a.SESA_PAT || a.PLAQUETA || '').trim();
    if (a.SESA_STATUS === 'N') return '';
    if (a.SESA_PAT) return String(a.SESA_PAT).trim();
    const plq = String(a.PLAQUETA || '').trim();
    if (/^\d{12}$/.test(plq)) return `11${plq}`;
    return '';
  }

  function getSesaDedupKey(a) {
    return resolveSesaPatNumber(a) || a.PLAQUETA || a.CODIGO;
  }

  function getActiveOfficialList() {
    if (includeInstrumentais && instSorted.length) {
      return catalogSorted.concat(instSorted);
    }
    return catalogSorted;
  }

  function renderSessionBanner(apiData) {
    const inv = apiData?.inventory || {};
    const liveBadge = $('dashLiveBadge');
    if (inv.isActive) {
      liveBadge.textContent = '🟢 Ao vivo · 20s';
      liveBadge.className = 'pill ok';
    } else {
      liveBadge.textContent = '🔒 Sessão Encerrada / Consulta';
      liveBadge.className = 'pill warn';
    }

    const invLabel = inv.inventarioId ? `${inv.inventarioId} · ` : '';
    const sessInfo = inv.sessionCode ? `Sessão: ${inv.sessionCode}` : '';
    const countInfo = inv.sessionsCount > 1 ? ` · ${inv.sessionsCount} sessões acumuladas` : '';
    const timeInfo = inv.isActive
      ? `Atualizado: ${apiData.serverTime || ''}`
      : `Encerrada em: ${inv.endedAt || '—'}`;
    $('dashSessionInfo').className = inv.isActive ? 'banner info' : 'banner warn';
    $('dashSessionInfo').textContent = `${invLabel}${sessInfo}${countInfo} · Gestor: ${inv.managerName || '—'} · ${timeInfo}`;
  }

  function parsePostInventory(pi) {
    postInventory = (pi && typeof pi === 'object') ? pi : null;
    l1RevertedSet = parseCodeSet(pi?.l1RevertedCsv);
    l1ReclassifiedFoundSet = parseCodeSet(pi?.l1ReclassifiedFoundCsv);
    l1AddedMap = new Map();
    l2SpByRealMap = new Map();
    l2SpSesaOnlyMap = new Map();
    l2SpBySpCodeMap = new Map();
    l2CmeMap = new Map();
    l4CmeDefense = { active: false, mode: null, ajusteId: '', obs: '' };
    l4ExcludedNominalSet = new Set();
    cmeData = (pi && pi.cme && typeof pi.cme === 'object') ? pi.cme : null;

    if (!pi) return;

    if (pi.l4CmeDefense && typeof pi.l4CmeDefense === 'object') {
      const d4 = pi.l4CmeDefense;
      l4CmeDefense = {
        active: Boolean(d4.active),
        mode: d4.mode === 'aceito' ? 'aceito' : (d4.mode === 'em_defesa' ? 'em_defesa' : null),
        ajusteId: String(d4.ajusteId || '').trim(),
        obs: String(d4.obs || '').trim()
      };
      l4ExcludedNominalSet = parseCodeSet(d4.excludedNominalCsv);
    }

    const f1 = Array.isArray(pi.l1AddedFields) ? pi.l1AddedFields : [];
    const idx1 = (name, fb) => { const i = f1.indexOf(name); return i >= 0 ? i : fb; };
    for (const r of (Array.isArray(pi.l1AddedRows) ? pi.l1AddedRows : [])) {
      const cod = String(r?.[idx1('CODIGO', 0)] ?? '').trim();
      if (!cod) continue;
      l1AddedMap.set(cod, {
        codigo: cod,
        ajusteId: String(r[idx1('AJUSTE_ID', 1)] ?? '').trim(),
        camada: String(r[idx1('CAMADA', 2)] ?? 'C1').trim() || 'C1',
        tipoAjuste: String(r[idx1('TIPO_AJUSTE', 3)] ?? '').trim(),
        setorEncontrado: String(r[idx1('SETOR_ENCONTRADO', 4)] ?? '').trim(),
        estadoConservacao: String(r[idx1('ESTADO_CONSERVACAO', 5)] ?? '').trim(),
        eventIdEstorno: String(r[idx1('EVENT_ID_ESTORNO', 6)] ?? '').trim(),
        obs: String(r[idx1('OBS', 7)] ?? '').trim()
      });
    }

    const f2sp = Array.isArray(pi.l2SpFields) ? pi.l2SpFields : [];
    const idx2sp = (name, fb) => { const i = f2sp.indexOf(name); return i >= 0 ? i : fb; };
    for (const r of (Array.isArray(pi.l2SpRows) ? pi.l2SpRows : [])) {
      const codReal = String(r?.[idx2sp('CODIGO_REAL', 0)] ?? '').trim();
      if (!codReal) continue;
      const codSp = String(r[idx2sp('CODIGO_SP', 1)] ?? '').trim();
      const isSesaOnly = Boolean(r[idx2sp('IS_SESA_ONLY', 7)]) || codReal.toUpperCase().startsWith('SESA-');
      const rec = {
        codigoReal: codReal,
        codigoSp: codSp,
        ajusteId: String(r[idx2sp('AJUSTE_ID', 2)] ?? '').trim(),
        camada: String(r[idx2sp('CAMADA', 3)] ?? 'C2').trim() || 'C2',
        setorEncontrado: String(r[idx2sp('SETOR_ENCONTRADO', 4)] ?? '').trim(),
        estadoConservacao: String(r[idx2sp('ESTADO_CONSERVACAO', 5)] ?? '').trim(),
        nivelConfianca: String(r[idx2sp('NIVEL_CONFIANCA', 6)] ?? '').trim(),
        isSesaOnly,
        obs: String(r[idx2sp('OBS', 8)] ?? '').trim()
      };
      if (isSesaOnly) l2SpSesaOnlyMap.set(codReal, rec);
      else l2SpByRealMap.set(codReal, rec);
      if (codSp) l2SpBySpCodeMap.set(codSp, rec);
    }

    const f2c = Array.isArray(pi.l2CmeFields) ? pi.l2CmeFields : [];
    const idx2c = (name, fb) => { const i = f2c.indexOf(name); return i >= 0 ? i : fb; };
    for (const r of (Array.isArray(pi.l2CmeRows) ? pi.l2CmeRows : [])) {
      const codReal = String(r?.[idx2c('CODIGO_REAL', 0)] ?? '').trim();
      if (!codReal) continue;
      l2CmeMap.set(codReal, {
        codigoReal: codReal,
        ajusteId: String(r[idx2c('AJUSTE_ID', 1)] ?? '').trim(),
        camada: String(r[idx2c('CAMADA', 2)] ?? 'CME').trim() || 'CME',
        setorEncontrado: String(r[idx2c('SETOR_ENCONTRADO', 3)] ?? '').trim(),
        estadoConservacao: String(r[idx2c('ESTADO_CONSERVACAO', 4)] ?? '').trim(),
        statusValidacao: String(r[idx2c('STATUS_VALIDACAO', 5)] ?? '').trim(),
        obs: String(r[idx2c('OBS', 6)] ?? '').trim()
      });
    }
  }

  function applyData(apiData) {
    const nextSig = computeDataSig(apiData);
    lastApiData = apiData;
    if (hasRendered && nextSig === dataSig && catalogSorted.length > 0) {
      renderSessionBanner(apiData);
      return false;
    }
    dataSig = nextSig;
    sectorStatsCache = null;
    foundSet = parseCodeSet(apiData.foundCsv, apiData.foundCodes);
    divergentSet = parseCodeSet(apiData.divergentCsv, apiData.divergentCodes);
    missingSet = parseCodeSet(apiData.missingCsv, apiData.missingCodes);
    instFoundSet = parseCodeSet(apiData.instFoundCsv, apiData.instFoundCodes);
    instDivergentSet = parseCodeSet(apiData.instDivergentCsv, apiData.instDivergentCodes);
    instMissingSet = parseCodeSet(apiData.instMissingCsv, apiData.instMissingCodes);
    sesaOnlyFoundSet = parseCodeSet(apiData.sesaOnlyFoundCsv, apiData.sesaOnlyFoundCodes);
    justifSummary = apiData.justifSummary || null;
    justifPendingSet = parseCodeSet(apiData.justifPendingCsv);
    justifAcceptedSet = parseCodeSet(apiData.justifAcceptedCsv);
    justifReturnedSet = parseCodeSet(apiData.justifReturnedCsv);
    parsePostInventory(apiData.postInventory);

    const nextInvId = String(apiData?.inventory?.inventarioId || '').trim().toUpperCase();
    if (nextInvId && nextInvId !== currentInvIdForLayer) {
      currentInvIdForLayer = nextInvId;
      activeLayer = 0;
    } else if (activeLayer === 4 && !l4CmeDefense.active) {
      activeLayer = 0;
    }
    if (nextInvId && nextInvId !== justifDetailsInvId) {
      justifDetailsMap = new Map();
      justifDetailsInvId = nextInvId;
    }
    noTagItems = (Array.isArray(apiData.noTagItems) ? apiData.noTagItems : []).map((x) => ({
      _isNoTag: true,
      CODIGO: String(x.tempCode || '').trim(),
      PLAQUETA: String(x.tempCode || '').trim(),
      BEM: String(x.descricao || '').trim(),
      SETOR: String(x.setor || 'SEM SETOR').trim() || 'SEM SETOR',
      LOCALIDADE: '',
      CONSERVACAO: String(x.conservacao || '').trim(),
      OBSERVACAO: String(x.observacao || '').trim(),
      WORKER: String(x.worker || '').trim(),
      DATETIME: String(x.datetime || '').trim(),
      SESSION_CODE: String(x.sessionCode || '').trim()
    }));

    const hasInstActivity = (instFoundSet.size + instDivergentSet.size + instMissingSet.size + l2CmeMap.size) > 0 || l4CmeDefense.active;
    const needsInstForWaterfall = waterfallScope === 'total' || waterfallScope === 'patrimonial';
    if ((hasInstActivity || needsInstForWaterfall) && !instLoaded) {
      ensureInstrumentaisLoaded().catch(() => {});
    }

    renderAll();
    return true;
  }

  function getLayerActionCounts() {
    const lc = postInventory?.layerCounts || {};
    const c1 = l1AddedMap.size + l1RevertedSet.size + l1ReclassifiedFoundSet.size + Number(lc.l1ConflictsCleared || 0);
    const c2 = l2SpByRealMap.size + l2SpSesaOnlyMap.size + l2CmeMap.size;
    let c3 = 0;
    justifAcceptedSet.forEach((cod) => {
      if (getEffectiveStatus(cod, false, 2) === 'pending' || getEffectiveStatus(cod, false, 2) === 'missing') {
        if (!l2CmeMap.has(cod) && !l2SpSesaOnlyMap.has(cod) && !sesaOnlyFoundSet.has(cod)) c3++;
      }
    });
    if (c3 === 0 && Number(lc.l3JustifAccepted || 0) > 0) c3 = Number(lc.l3JustifAccepted || 0);

    let c4 = 0;
    let c4PendingInst = 0;
    let c4Loading = false;
    if (l4CmeDefense.active) {
      if (instSorted.length === 0) {
        c4Loading = true;
      } else {
        for (const a of instSorted) {
          const st4 = getEffectiveStatus(String(a.CODIGO), true, 4);
          if (st4 === 'defesa_sesa_cme' || st4 === 'saneamento_mv_cme') c4++;
          else if (st4 === 'pending') c4PendingInst++;
        }
      }
    }
    return { c1, c2, c3, c4, c4PendingInst, c4Loading, pendingVal: Number(lc.pendingValidation || 0) };
  }

  function renderLayerSelector() {
    const bar = $('dashLayerBar');
    if (!bar) return;
    const { c1, c2, c3, c4, c4PendingInst, c4Loading, pendingVal } = getLayerActionCounts();
    if ($('layerCnt1')) $('layerCnt1').textContent = c1.toLocaleString('pt-BR');
    if ($('layerCnt2')) $('layerCnt2').textContent = c2.toLocaleString('pt-BR');
    if ($('layerCnt3')) $('layerCnt3').textContent = c3.toLocaleString('pt-BR');
    if ($('layerLbl4')) {
      $('layerLbl4').textContent = l4CmeDefense.mode === 'aceito'
        ? 'Camada 4 · + Aceito SESA'
        : 'Camada 4 · + Defesa SESA';
    }
    if ($('layerCnt4')) $('layerCnt4').textContent = c4Loading ? '...' : c4.toLocaleString('pt-BR');

    bar.querySelectorAll('[data-layer]').forEach((btn) => {
      const l = Number(btn.dataset.layer || 0);
      const isDisabled = l === 4 ? !l4CmeDefense.active : (l > 0 && (l === 1 ? c1 : (l === 2 ? c2 : c3)) === 0);
      btn.disabled = isDisabled;
      btn.classList.toggle('active', activeLayer === l);
      btn.setAttribute('aria-pressed', activeLayer === l ? 'true' : 'false');
    });

    const govEl = $('dashLayerGovNote');
    if (govEl) {
      if (pendingVal > 0) {
        govEl.textContent = `⏳ ${pendingVal.toLocaleString('pt-BR')} ajuste(s) pendente(s) na planilha (não somados)`;
        govEl.classList.remove('hidden');
      } else {
        govEl.textContent = '';
        govEl.classList.add('hidden');
      }
    }

    const defBanner = $('dashLayerDefenseBanner');
    const defText = $('dashLayerDefenseText');
    const btnOpenInst = $('btnOpenInstFromL4');
    if (defBanner && defText) {
      if (activeLayer === 4 && l4CmeDefense.active) {
        defBanner.className = `layer-defense-banner ${l4CmeDefense.mode === 'aceito' ? 'is-aceito' : 'is-defesa'}`;
        const obsSuffix = l4CmeDefense.obs ? ` · ${l4CmeDefense.obs}` : '';
        defText.textContent = l4CmeDefense.mode === 'aceito'
          ? `✅ HOMOLOGADO · Aceito SESA — Defesa coletiva e baixa < 80 VRTE CME homologadas pela SESA${obsSuffix}`
          : `⚖️ CENÁRIO PROJETADO · Em defesa SESA — Defesa coletiva e baixa < 80 VRTE em trâmite na SESA (não homologado)${obsSuffix}`;
        if (btnOpenInst) {
          if (includeInstrumentais) {
            btnOpenInst.classList.add('hidden');
          } else {
            btnOpenInst.textContent = c4Loading
              ? 'Abrir Instrumentais no ScanDisk (8.880)'
              : `Abrir Instrumentais no ScanDisk (ver ${c4PendingInst.toLocaleString('pt-BR')} pendentes)`;
            btnOpenInst.classList.remove('hidden');
          }
        }
      } else {
        defBanner.classList.add('hidden');
        defText.textContent = '';
        if (btnOpenInst) btnOpenInst.classList.add('hidden');
      }
    }
  }

  function matchesWaterfallScope(sesaStatus, scope) {
    if (scope === 'extravio') return sesaStatus === 'C';
    if (scope === 'patrimonial') return sesaStatus === 'P';
    return sesaStatus === 'C' || sesaStatus === 'P';
  }

  function computeWaterfallMetrics(scope = waterfallScope) {
    const sc = (scope === 'extravio' || scope === 'patrimonial' || scope === 'total') ? scope : 'total';

    const regMap = new Map();
    for (const a of catalogSorted) {
      if (!matchesWaterfallScope(a.SESA_STATUS, sc)) continue;
      const key = getSesaDedupKey(a);
      let entry = regMap.get(key);
      if (!entry) {
        entry = { val: Number(a.VALOR_BRUTO || 0) || 0, r0: false, r1: false, r2: false, r3: false };
        regMap.set(key, entry);
      }
      const cod = String(a.CODIGO);
      if (isResolvedStatus(getEffectiveStatus(cod, false, 0))) entry.r0 = true;
      if (isResolvedStatus(getEffectiveStatus(cod, false, 1))) entry.r1 = true;
      if (isResolvedStatus(getEffectiveStatus(cod, false, 2))) entry.r2 = true;
      if (isResolvedStatus(getEffectiveStatus(cod, false, 3))) entry.r3 = true;
    }

    let regBaseCount = 0;
    let regBaseVal = 0;
    const regC = [0, 0, 0, 0];
    const regV = [0, 0, 0, 0];
    regMap.forEach((e) => {
      regBaseCount++;
      regBaseVal += e.val;
      if (e.r0) { regC[0]++; regV[0] += e.val; }
      if (e.r1) { regC[1]++; regV[1] += e.val; }
      if (e.r2) { regC[2]++; regV[2] += e.val; }
      if (e.r3) { regC[3]++; regV[3] += e.val; }
    });

    const soMap = new Map();
    const soBreakdown = { regCnt: 0, softCnt: 0, instCnt: 0, extCnt: 0, patCnt: 0, patVal: 0 };
    for (const a of SESA_ONLY) {
      const key = getSesaDedupKey(a);
      let entry = soMap.get(key);
      if (!entry) {
        const val = Number(a.VALOR_BRUTO || 0) || 0;
        entry = { val, r0: false, r1: false, r2: false, r3: false };
        soMap.set(key, entry);
        if (a.CATEGORIA_INVENTARIO === 'INSTRUMENTAL') soBreakdown.instCnt++;
        else if (a.CATEGORIA_INVENTARIO === 'SOFTWARE_INTANGIVEL') soBreakdown.softCnt++;
        else soBreakdown.regCnt++;
        if (a.SESA_STATUS === 'P') {
          soBreakdown.patCnt++;
          soBreakdown.patVal += val;
        } else {
          soBreakdown.extCnt++;
        }
      }
      const cod = String(a.CODIGO);
      if (isSesaOnlyFound(cod, 0)) entry.r0 = true;
      if (isSesaOnlyFound(cod, 1)) entry.r1 = true;
      if (isSesaOnlyFound(cod, 2)) entry.r2 = true;
      if (isSesaOnlyFound(cod, 3)) entry.r3 = true;
    }

    let soBaseCount = 0;
    let soBaseVal = 0;
    const soC = [0, 0, 0, 0];
    const soV = [0, 0, 0, 0];
    soMap.forEach((e) => {
      soBaseCount++;
      soBaseVal += e.val;
      if (e.r0) { soC[0]++; soV[0] += e.val; }
      if (e.r1) { soC[1]++; soV[1] += e.val; }
      if (e.r2) { soC[2]++; soV[2] += e.val; }
      if (e.r3) { soC[3]++; soV[3] += e.val; }
    });

    const instMap = new Map();
    if (instSorted.length > 0) {
      for (const a of instSorted) {
        if (!matchesWaterfallScope(a.SESA_STATUS, sc)) continue;
        const key = getSesaDedupKey(a);
        let entry = instMap.get(key);
        if (!entry) {
          entry = { val: Number(a.VALOR_BRUTO || 0) || 0, r0: false, r2: false, r4: false };
          instMap.set(key, entry);
        }
        const cod = String(a.CODIGO);
        if (isResolvedStatus(getEffectiveStatus(cod, true, 0))) entry.r0 = true;
        if (isResolvedStatus(getEffectiveStatus(cod, true, 2))) entry.r2 = true;
        if (isResolvedStatus(getEffectiveStatus(cod, true, 4))) entry.r4 = true;
      }
    }

    let instBaseCount = 0;
    let instBaseVal = 0;
    let instValLoading = false;
    let instC0 = 0, instV0 = 0, instC2 = 0, instV2 = 0, instC4 = 0, instV4 = 0;
    if (instMap.size > 0) {
      instMap.forEach((e) => {
        instBaseCount++;
        instBaseVal += e.val;
        if (e.r0) { instC0++; instV0 += e.val; }
        if (e.r2) { instC2++; instV2 += e.val; }
        if (e.r4) { instC4++; instV4 += e.val; }
      });
    } else if (CATALOG_META) {
      const extInstFallbackCnt = Math.max(0, Number(CATALOG_META.sesaExtravioUnicos || 0) - Number(CATALOG_META.sesaExtravioRegularesUnicos || 0));
      const extInstFallbackVal = Math.max(0, Number(CATALOG_META.sesaExtravioValorBruto || 0) - Number(CATALOG_META.sesaExtravioRegularesValorBruto || 0));
      const regPatCntMeta = Number(CATALOG_META.regularesBreakdown?.P || 0);
      const patInstFallbackCnt = Math.max(0, Number(CATALOG_META.sesaPatrimoniaisUnicos || 0) - regPatCntMeta);
      if (sc === 'extravio') {
        instBaseCount = extInstFallbackCnt;
        instBaseVal = extInstFallbackVal;
      } else if (sc === 'patrimonial') {
        instBaseCount = patInstFallbackCnt;
        instBaseVal = 0;
        instValLoading = true;
      } else {
        instBaseCount = extInstFallbackCnt + patInstFallbackCnt;
        instBaseVal = extInstFallbackVal;
        instValLoading = true;
      }
    }

    return {
      scope: sc,
      regBaseCount,
      regBaseVal,
      regC,
      regV,
      soBaseCount,
      soBaseVal,
      soC,
      soV,
      soBreakdown,
      instBaseCount,
      instBaseVal,
      instValLoading,
      instC0,
      instV0,
      instC2,
      instV2,
      instC4,
      instV4,
      hasInstDelta: instC2 > instC0 || l2CmeMap.size > 0 || l4CmeDefense.active
    };
  }

  function setWaterfallScope(scope) {
    const next = (scope === 'extravio' || scope === 'patrimonial' || scope === 'total') ? scope : 'total';
    if (next === waterfallScope) return;
    waterfallScope = next;
    if ((waterfallScope === 'total' || waterfallScope === 'patrimonial') && !instLoaded) {
      ensureInstrumentaisLoaded().catch(() => {});
    }
    renderWaterfallPanel();
  }

  function renderWaterfallPanel() {
    const card = $('dashWaterfallCard');
    const body = $('dashWaterfallBody');
    if (!card || !body || !catalogSorted.length) return;
    const { c1, c2, c3 } = getLayerActionCounts();
    const hasAnyLayerData = (c1 + c2 + c3) > 0 || l4CmeDefense.active || Boolean(cmeData?.rows?.length);
    if (!hasAnyLayerData) {
      card.classList.add('hidden');
      body.innerHTML = '';
      return;
    }

    const scope = waterfallScope;
    const wf = computeWaterfallMetrics(scope);
    const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const pctStr = (v, b) => (b > 0 ? ((v / b) * 100).toFixed(2).replace('.', ',') + '%' : '0,00%');
    const fmtDeltaQ = (d) => d === 0 ? '' : `<span class="wf-delta ${d < 0 ? 'neg' : ''}">(${d > 0 ? '+' : ''}${d.toLocaleString('pt-BR')})</span>`;
    const fmtDeltaV = (d) => Math.abs(d) < 0.01 ? '' : `<span class="wf-delta ${d < 0 ? 'neg' : ''}">(${d > 0 ? '+' : ''}${brl(d)})</span>`;

    const tabsWrap = $('dashWaterfallScopeTabs');
    if (tabsWrap) {
      tabsWrap.querySelectorAll('[data-wf-scope]').forEach((btn) => {
        const active = btn.dataset.wfScope === scope;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    const titleEl = $('dashWaterfallTitle');
    const tagEl = $('dashWaterfallScopeTag');
    const instValWarnSuffix = wf.instValLoading ? ' · carregando R$ Inst.' : '';
    const activeRegIdx = Math.min(3, Math.max(0, activeLayer));

    let colQtyHead = 'Base SESA (Únicos)';
    let colValHead = 'Valor Comprovado';
    let colPctHead = '% s/ Base SESA';

    if (scope === 'extravio') {
      if (titleEl) titleEl.textContent = 'Ponte Executiva SESA — Extravio 897130201';
      if (tagEl) {
        tagEl.className = 'pill warn';
        tagEl.textContent = `Regulares MV: ${wf.regBaseCount.toLocaleString('pt-BR')} únicos · ${brl(wf.regBaseVal)}`;
      }
      colQtyHead = 'Extravio (Únicos)';
      colValHead = 'Valor Recuperado';
      colPctHead = '% s/ Base Extravio';
    } else if (scope === 'patrimonial') {
      if (titleEl) titleEl.textContent = 'Ponte Executiva SESA — Patrimonial Ativo (Risco Novo Extravio)';
      if (tagEl) {
        tagEl.className = 'pill sesa-pat';
        const patTotQ = wf.regBaseCount + wf.instBaseCount;
        const patTotV = wf.regBaseVal + wf.instBaseVal;
        tagEl.textContent = `Patrimonial SESA: ${patTotQ.toLocaleString('pt-BR')} únicos · ${brl(patTotV)}${instValWarnSuffix}`;
      }
      colQtyHead = 'Patrimonial (Únicos)';
      colValHead = 'Valor Comprovado';
      colPctHead = '% s/ Patrimonial';
    } else {
      if (titleEl) titleEl.textContent = 'Ponte Executiva SESA — Base SESA Total';
      if (tagEl) {
        tagEl.className = 'pill ok';
        const totQ = wf.regBaseCount + wf.soBaseCount + wf.instBaseCount;
        const totV = wf.regBaseVal + wf.soBaseVal + wf.instBaseVal;
        tagEl.textContent = `Base SESA Total: ${totQ.toLocaleString('pt-BR')} únicos · ${brl(totV)}${instValWarnSuffix}`;
      }
    }

    const stepNames = [
      'Camada 0 · Foto Física Fechada',
      'Camada 1 · + Saneamento Técnico',
      'Camada 2 · + Vínculos S/P (Regulares)',
      'Camada 3 · + Justificativas Aceitas'
    ];
    const rowsHtml = [];
    for (let l = 0; l <= 3; l++) {
      const q = wf.regC[l];
      const v = wf.regV[l];
      const dQ = l === 0 ? 0 : (q - wf.regC[l - 1]);
      const dV = l === 0 ? 0 : (v - wf.regV[l - 1]);
      const isActive = activeLayer === l;
      rowsHtml.push(`<tr class="wf-row ${isActive ? 'active' : ''}" data-wf-layer="${l}">
        <td>${safe(stepNames[l])}</td>
        <td class="num">${q.toLocaleString('pt-BR')} ${fmtDeltaQ(dQ)}</td>
        <td class="num">${brl(v)} ${fmtDeltaV(dV)}</td>
        <td class="num">${pctStr(v, wf.regBaseVal)}</td>
      </tr>`);
    }

    if (scope === 'patrimonial') {
      const riskQ = Math.max(0, wf.regBaseCount - wf.regC[activeRegIdx]);
      const riskV = Math.max(0, wf.regBaseVal - wf.regV[activeRegIdx]);
      rowsHtml.push(`<tr class="wf-row-open is-clickable" data-wf-jump-sesa="P" title="Filtrar Patrimonial SESA + Pendentes no ScanDisk">
        <td><strong>Saldo em Risco de Novo Extravio (Regulares MV — C${activeRegIdx})</strong><span class="wf-subnote tv-hide">Clique para filtrar Patrimonial SESA + Pendentes no ScanDisk</span></td>
        <td class="num"><strong>${riskQ.toLocaleString('pt-BR')}</strong></td>
        <td class="num"><strong>${brl(riskV)}</strong></td>
        <td class="num"><strong>${pctStr(riskV, wf.regBaseVal)}</strong></td>
      </tr>`);
    } else {
      const openQ = Math.max(0, wf.regBaseCount - wf.regC[3]);
      const openV = Math.max(0, wf.regBaseVal - wf.regV[3]);
      rowsHtml.push(`<tr class="wf-row-open">
        <td>Saldo em Aberto (Regulares MV pós-C3)</td>
        <td class="num">${openQ.toLocaleString('pt-BR')}</td>
        <td class="num">${brl(openV)}</td>
        <td class="num">${pctStr(openV, wf.regBaseVal)}</td>
      </tr>`);
    }

    if (scope === 'total' && wf.soBaseCount > 0) {
      const soResQ = wf.soC[activeRegIdx];
      const soResV = wf.soV[activeRegIdx];
      const soPendQ = Math.max(0, wf.soBaseCount - soResQ);
      const soPendV = Math.max(0, wf.soBaseVal - soResV);
      const bd = wf.soBreakdown;
      const compTxt = `${bd.regCnt} Reg. · ${bd.softCnt} Soft. · ${bd.instCnt} Inst. | ${bd.extCnt} Ext. · ${bd.patCnt} Pat.`;
      rowsHtml.push(`<tr class="wf-row-sesa-only is-clickable" data-wf-jump-sesa="sesa_only" title="Filtrar Só na SESA + Pendentes no ScanDisk">
        <td><strong>Só na SESA (${wf.soBaseCount.toLocaleString('pt-BR')} bens)</strong> — localizados vs. pendentes<span class="wf-subnote">${safe(compTxt)}<span class="tv-hide"> · Clique para auditar pendentes</span></span></td>
        <td class="num">${soResQ.toLocaleString('pt-BR')} / ${wf.soBaseCount.toLocaleString('pt-BR')}<span class="wf-subnote">Pend.: ${soPendQ.toLocaleString('pt-BR')}</span></td>
        <td class="num">${brl(soResV)}<span class="wf-subnote">Pend.: ${brl(soPendV)}</span></td>
        <td class="num">${pctStr(soResV, wf.soBaseVal)}<span class="wf-subnote">Pend.: ${pctStr(soPendV, wf.soBaseVal)}</span></td>
      </tr>`);
    }

    const showInstBlock = scope === 'extravio' ? wf.hasInstDelta : (wf.hasInstDelta || wf.instBaseCount > 0);
    if (showInstBlock) {
      const instLoadWarn = instSorted.length === 0 ? ' (carregando valores R$...)' : '';
      const dInstQ = wf.instC2 - wf.instC0;
      const dInstV = wf.instV2 - wf.instV0;
      const instNomLbl = scope === 'extravio'
        ? '+ Instrumentais CME Nominais (P1 + P2 + Onda 3 — confirmados pelos gestores)'
        : (scope === 'patrimonial'
          ? '+ Instrumentais CME Nominais — Patrimonial (P1 + P2 + Onda 3)'
          : '+ Instrumentais CME Nominais (P1 + P2 + Onda 3 — Patrimonial + Extravio)');
      rowsHtml.push(`<tr class="wf-row-sub">
        <td>${safe(instNomLbl)}${safe(instLoadWarn)}</td>
        <td class="num">${wf.instC2.toLocaleString('pt-BR')} ${fmtDeltaQ(dInstQ)}</td>
        <td class="num">${brl(wf.instV2)} ${fmtDeltaV(dInstV)}</td>
        <td class="num">${pctStr(wf.instV2, wf.instBaseVal)}</td>
      </tr>`);

      if (l4CmeDefense.active) {
        const dL4Q = wf.instC4 - wf.instC2;
        const dL4V = wf.instV4 - wf.instV2;
        const scopeTagInst = scope === 'patrimonial'
          ? 'Patrimonial · '
          : (scope === 'total' ? 'Patrimonial + Extravio · ' : '');
        const instDefLbl = l4CmeDefense.mode === 'aceito'
          ? `+ Instrumentais CME — Aceito SESA (${scopeTagInst}< 80 VRTE + Coletivo)`
          : `+ Instrumentais CME — Defesa SESA (Projetado · ${scopeTagInst}< 80 VRTE + Coletivo)`;
        rowsHtml.push(`<tr class="wf-row-defesa ${activeLayer === 4 ? 'active' : ''}" data-wf-layer="4">
          <td>${safe(instDefLbl)}${safe(instLoadWarn)}</td>
          <td class="num">${wf.instC4.toLocaleString('pt-BR')} ${fmtDeltaQ(dL4Q)}</td>
          <td class="num">${brl(wf.instV4)} ${fmtDeltaV(dL4V)}</td>
          <td class="num">${pctStr(wf.instV4, wf.instBaseVal)}</td>
        </tr>`);
      }

      const instActiveQ = activeLayer >= 4 && l4CmeDefense.active
        ? wf.instC4
        : (activeLayer >= 2 ? wf.instC2 : wf.instC0);
      const instActiveV = activeLayer >= 4 && l4CmeDefense.active
        ? wf.instV4
        : (activeLayer >= 2 ? wf.instV2 : wf.instV0);
      const globalC = activeLayer >= 4 && l4CmeDefense.active ? 4 : activeRegIdx;

      if (scope === 'extravio') {
        const globalBaseV = wf.regBaseVal + wf.instBaseVal;
        const globalRecQ = wf.regC[activeRegIdx] + instActiveQ;
        const globalRecV = wf.regV[activeRegIdx] + instActiveV;
        rowsHtml.push(`<tr class="wf-row-global">
          <td>Subtotal Global Extravio SESA (Regulares C${activeRegIdx} + Instrumentais CME C${globalC})</td>
          <td class="num">${globalRecQ.toLocaleString('pt-BR')} / ${(wf.regBaseCount + wf.instBaseCount).toLocaleString('pt-BR')}</td>
          <td class="num">${brl(globalRecV)}</td>
          <td class="num">${pctStr(globalRecV, globalBaseV)}</td>
        </tr>`);
      } else if (scope === 'patrimonial') {
        const globalBaseQ = wf.regBaseCount + wf.instBaseCount;
        const globalBaseV = wf.regBaseVal + wf.instBaseVal;
        const globalRecQ = wf.regC[activeRegIdx] + instActiveQ;
        const globalRecV = wf.regV[activeRegIdx] + instActiveV;
        const globalRiskQ = Math.max(0, globalBaseQ - globalRecQ);
        const globalRiskV = Math.max(0, globalBaseV - globalRecV);
        rowsHtml.push(`<tr class="wf-row-global">
          <td>Subtotal Global Patrimonial Ativo (Regulares C${activeRegIdx} + Instrumentais CME C${globalC})</td>
          <td class="num">${globalRecQ.toLocaleString('pt-BR')} / ${globalBaseQ.toLocaleString('pt-BR')}<span class="wf-subnote" style="color:#991b1b">Risco: ${globalRiskQ.toLocaleString('pt-BR')}</span></td>
          <td class="num">${brl(globalRecV)}<span class="wf-subnote" style="color:#991b1b">Em risco: ${brl(globalRiskV)}</span></td>
          <td class="num">${pctStr(globalRecV, globalBaseV)}</td>
        </tr>`);
      } else {
        const globalBaseQ = wf.regBaseCount + wf.soBaseCount + wf.instBaseCount;
        const globalBaseV = wf.regBaseVal + wf.soBaseVal + wf.instBaseVal;
        const globalRecQ = wf.regC[activeRegIdx] + wf.soC[activeRegIdx] + instActiveQ;
        const globalRecV = wf.regV[activeRegIdx] + wf.soV[activeRegIdx] + instActiveV;
        rowsHtml.push(`<tr class="wf-row-global">
          <td>Subtotal Global Base SESA (Regulares C${activeRegIdx} + Só na SESA + Instrumentais CME C${globalC})</td>
          <td class="num">${globalRecQ.toLocaleString('pt-BR')} / ${globalBaseQ.toLocaleString('pt-BR')}</td>
          <td class="num">${brl(globalRecV)}</td>
          <td class="num">${pctStr(globalRecV, globalBaseV)}</td>
        </tr>`);
      }
    }

    const footnoteHtml = (scope === 'patrimonial' && wf.soBreakdown.patCnt > 0)
      ? `<p class="wf-footnote">Nota: existem ainda <strong>${wf.soBreakdown.patCnt.toLocaleString('pt-BR')} bens Patrimoniais (${brl(wf.soBreakdown.patVal)})</strong> exclusivos da base <em>Só na SESA</em>, consolidados na visão <strong>Base SESA Total</strong> (17.884 únicos).</p>`
      : '';

    body.innerHTML = `<table class="waterfall-table">
      <thead>
        <tr>
          <th>Camada / Segmento SESA</th>
          <th class="num">${safe(colQtyHead)}</th>
          <th class="num">${safe(colValHead)}</th>
          <th class="num">${safe(colPctHead)}</th>
        </tr>
      </thead>
      <tbody>${rowsHtml.join('')}</tbody>
    </table>${footnoteHtml}`;
    card.classList.remove('hidden');
  }

  function renderCmeSection() {
    const sec = $('dashCmeSection');
    const kpisEl = $('dashCmeKpis');
    const tblEl = $('dashCmeTableBody');
    const badgeEl = $('cmeCovBadge');
    if (!sec || !kpisEl || !tblEl) return;

    const rows = Array.isArray(cmeData?.rows) ? cmeData.rows : [];
    const tot = cmeData?.totals || null;
    const nom = cmeData?.nominalStats || null;

    if (rows.length === 0 && l2CmeMap.size === 0 && !l4CmeDefense.active && !nom?.p1Total && !nom?.p2Total && !nom?.o3Total) {
      sec.classList.add('hidden');
      return;
    }

    const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const f = Array.isArray(cmeData?.fields) ? cmeData.fields : [];
    const idx = (name, fb) => { const i = f.indexOf(name); return i >= 0 ? i : fb; };

    const fisUn = Number(tot?.fisicoUnid || 0);
    const pac = Number(tot?.pacotes || 0);
    const mvUn = Number(tot?.mvUnid || 0);
    const sesaUn = Number(tot?.sesaUnicos || 0);
    const cobPct = Number(tot?.pctCob || 0) * 100;
    const valBruto = Number(tot?.valBruto || 0);
    const valLiq = Number(tot?.valLiq || 0);
    const valExt = Number(tot?.valExt || 0);
    const peqVal = Number(tot?.qtdPeqValor || 0);
    const imobVal = Number(tot?.qtdImob || 0);

    const p1App = Number(nom?.p1Approved || 0);
    const p1Tot = Number(nom?.p1Total || 0);
    const p2App = Number(nom?.p2Approved || 0);
    const p2Tot = Number(nom?.p2Total || 0);
    const o3App = Number(nom?.o3Approved || 0);
    const o3Tot = Number(nom?.o3Total || 0);
    const nomTot = p1Tot + p2Tot + o3Tot;
    const nomApp = p1App + p2App + o3App;
    const nomRem = Math.max(0, nomTot - nomApp);
    const fieldInst = Number(nom?.fieldFoundInst || 0);

    if (badgeEl) {
      badgeEl.textContent = tot
        ? `Cobertura Física CME: ${cobPct.toFixed(1).replace('.', ',')}% s/ SESA (${fisUn.toLocaleString('pt-BR')} un.)`
        : `Nominais CME aprovados: ${l2CmeMap.size.toLocaleString('pt-BR')}`;
    }

    let cmeApprovedVal = 0;
    const nomPendExtMap = new Map();
    if (instSorted.length > 0) {
      for (const a of instSorted) {
        const cod = String(a.CODIGO);
        if (l2CmeMap.has(cod)) cmeApprovedVal += Number(a.VALOR_BRUTO || 0) || 0;
        const inGestorScope = l4ExcludedNominalSet.size > 0
          ? l4ExcludedNominalSet.has(cod)
          : (Number(a.VALOR_BRUTO || 0) >= 1000);
        if (inGestorScope && a.SESA_STATUS === 'C' && getEffectiveStatus(cod, true, 2) === 'pending') {
          const key = getSesaDedupKey(a);
          if (!nomPendExtMap.has(key)) nomPendExtMap.set(key, Number(a.VALOR_BRUTO || 0) || 0);
        }
      }
    }
    let nomPendVal = 0;
    nomPendExtMap.forEach((v) => { nomPendVal += v; });

    const vrteMain = peqVal > 0
      ? `${peqVal.toLocaleString('pt-BR')} < 80 VRTE`
      : 'Lei ES nº 6.265-R';
    const vrteSub = peqVal > 0
      ? `${imobVal.toLocaleString('pt-BR')} Imobilizados · Baixa em lote < 80 VRTE`
      : 'Baixa/reclassificação em lote (< 80 VRTE) + Exaustão 2012–2014';

    const nomCardTitle = o3Tot > 0 ? 'Conferência Nominal P1 / P2 / Onda 3' : 'Conferência Nominal P1 / P2';
    const o3SubPart = o3Tot > 0 ? ` · O3: ${o3App}/${o3Tot}` : '';
    const gestorSaldoHtml = (nomTot > 0 || nomPendExtMap.size > 0)
      ? `<small style="color:#3730a3;font-weight:700">Saldo com gestores: Restam ${nomRem.toLocaleString('pt-BR')} de ${nomTot.toLocaleString('pt-BR')}${instSorted.length > 0 ? ` · Pend. Extravio: ${brl(nomPendVal)}` : (nomRem > 0 ? ' · carregando R$...' : '')}</small>`
      : '';

    kpisEl.innerHTML = `
      <div class="cme-kpi">
        <span>Físico CME × MV × SESA</span>
        <b>${tot ? fisUn.toLocaleString('pt-BR') + ' un.' : '—'}</b>
        <small>${tot ? `${pac.toLocaleString('pt-BR')} pacotes · MV: ${mvUn.toLocaleString('pt-BR')} · SESA: ${sesaUn.toLocaleString('pt-BR')} únicos` : 'Aguardando CONCILIACAO_CME'}</small>
      </div>
      <div class="cme-kpi" style="border-color:#a5b4fc;background:#eef2ff">
        <span>${safe(nomCardTitle)}</span>
        <b>${nomApp.toLocaleString('pt-BR')} / ${nomTot.toLocaleString('pt-BR')}</b>
        <small>P1: ${p1App}/${p1Tot} · P2: ${p2App}/${p2Tot}${safe(o3SubPart)} · +${fieldInst} campo${cmeApprovedVal > 0 ? ` (${brl(cmeApprovedVal)})` : ''}</small>
        ${gestorSaldoHtml}
      </div>
      <div class="cme-kpi" style="border-color:#86efac;background:#f0fdf4">
        <span>Subsídio 80 VRTE &amp; Onda Zero</span>
        <b>${safe(vrteMain)}</b>
        <small>${safe(vrteSub)}</small>
      </div>
      <div class="cme-kpi">
        <span>Materialidade SESA CME</span>
        <b>${tot ? brl(valLiq) : '—'}</b>
        <small>${tot ? `Líquido · Bruto: ${brl(valBruto)} · Extravio: ${brl(valExt)}` : 'Valores SESA na CONCILIACAO_CME'}</small>
      </div>`;

    if (rows.length > 0) {
      const iFam = idx('FAMILIA', 0);
      const iPac = idx('QTD_PACOTES', 1);
      const iFis = idx('FISICO_UNID', 2);
      const iMv = idx('MV_UNID', 3);
      const iSesa = idx('SESA_UNICOS', 4);
      const iSaldo = idx('SALDO_SESA', 5);
      const iPct = idx('PCT_COB', 6);
      const iBr = idx('VAL_BRUTO', 7);
      const iLq = idx('VAL_LIQ', 8);
      const iEnq = idx('ENQUADRAMENTO', 10);

      const trs = rows.map((r) => {
        const p = Number(r[iPct] || 0) * 100;
        const saldo = Number(r[iSaldo] || 0);
        return `<tr>
          <td>${safe(r[iFam])}</td>
          <td class="num">${Number(r[iPac] || 0).toLocaleString('pt-BR')}</td>
          <td class="num">${Number(r[iFis] || 0).toLocaleString('pt-BR')}</td>
          <td class="num">${Number(r[iMv] || 0).toLocaleString('pt-BR')}</td>
          <td class="num">${Number(r[iSesa] || 0).toLocaleString('pt-BR')}</td>
          <td class="num">${saldo >= 0 ? '+' : ''}${saldo.toLocaleString('pt-BR')}</td>
          <td class="num">${p.toFixed(1).replace('.', ',')}%</td>
          <td class="num">${brl(r[iBr])}</td>
          <td class="num">${brl(r[iLq])}</td>
          <td>${safe(r[iEnq])}</td>
        </tr>`;
      }).join('');

      const totRow = tot ? `<tr class="cme-total-row">
        <td>TOTAL 18 FAMÍLIAS</td>
        <td class="num">${pac.toLocaleString('pt-BR')}</td>
        <td class="num">${fisUn.toLocaleString('pt-BR')}</td>
        <td class="num">${mvUn.toLocaleString('pt-BR')}</td>
        <td class="num">${sesaUn.toLocaleString('pt-BR')}</td>
        <td class="num">${tot.saldoSesa >= 0 ? '+' : ''}${Number(tot.saldoSesa || 0).toLocaleString('pt-BR')}</td>
        <td class="num">${cobPct.toFixed(1).replace('.', ',')}%</td>
        <td class="num">${brl(valBruto)}</td>
        <td class="num">${brl(valLiq)}</td>
        <td>Cobertura Global CME</td>
      </tr>` : '';

      tblEl.innerHTML = `<table class="cme-table">
        <thead>
          <tr>
            <th>Família Cirúrgica</th>
            <th class="num">Pacotes</th>
            <th class="num">Físico CME</th>
            <th class="num">MV</th>
            <th class="num">SESA Ún.</th>
            <th class="num">Saldo SESA</th>
            <th class="num">% Cob.</th>
            <th class="num">Bruto SESA</th>
            <th class="num">Líquido SESA</th>
            <th>Enquadramento</th>
          </tr>
        </thead>
        <tbody>${trs}${totRow}</tbody>
      </table>`;
      if ($('dashCmeDetails')) $('dashCmeDetails').classList.remove('hidden');
    } else if ($('dashCmeDetails')) {
      tblEl.innerHTML = '';
      $('dashCmeDetails').classList.add('hidden');
    }

    sec.classList.remove('hidden');
  }

  function renderSesaPanel() {
    if (!catalogSorted.length) return;
    const scopeList = getActiveOfficialList();

    // Anti-dupla-contagem financeira: deduplica por SESA_PAT (14 dígitos)
    const patMap = new Map();
    const extMap = new Map();
    let mvOnlyBase = 0;
    let mvOnlyFound = 0;

    for (const a of scopeList) {
      const cod = String(a.CODIGO);
      const st = getItemStatus(cod, a._source === 'inst');
      const isLocated = isResolvedStatus(st);

      if (a.SESA_STATUS === 'N') {
        mvOnlyBase++;
        if (isLocated) mvOnlyFound++;
        continue;
      }

      const key = getSesaDedupKey(a);
      const targetMap = a.SESA_STATUS === 'P' ? patMap : extMap;
      let entry = targetMap.get(key);
      if (!entry) {
        entry = { val: Number(a.VALOR_BRUTO || 0) || 0, found: false };
        targetMap.set(key, entry);
      }
      if (isLocated) entry.found = true;
    }

    let patBase = 0, patFound = 0, patValBase = 0, patValFound = 0;
    patMap.forEach((e) => {
      patBase++;
      patValBase += e.val;
      if (e.found) {
        patFound++;
        patValFound += e.val;
      }
    });

    let extBase = 0, extFound = 0, extValBase = 0, extValFound = 0;
    extMap.forEach((e) => {
      extBase++;
      extValBase += e.val;
      if (e.found) {
        extFound++;
        extValFound += e.val;
      }
    });

    const soMap = new Map();
    if (SESA_ONLY.length > 0) {
      for (const a of SESA_ONLY) {
        const key = getSesaDedupKey(a);
        let entry = soMap.get(key);
        if (!entry) {
          entry = { val: Number(a.VALOR_BRUTO || 0) || 0, found: false };
          soMap.set(key, entry);
        }
        if (isSesaOnlyFound(String(a.CODIGO), activeLayer)) entry.found = true;
      }
    }

    let sesaOnlyBase = 0, sesaOnlyFound = 0, soValBase = 0, soValFound = 0;
    if (soMap.size > 0) {
      soMap.forEach((e) => {
        sesaOnlyBase++;
        soValBase += e.val;
        if (e.found) {
          sesaOnlyFound++;
          soValFound += e.val;
        }
      });
    } else {
      sesaOnlyBase = Number(CATALOG_META?.sesaOnlyTotal || 309);
      sesaOnlyFound = sesaOnlyFoundSet.size;
    }

    const patPend = Math.max(0, patBase - patFound);
    const patValPend = Math.max(0, patValBase - patValFound);
    const extPend = Math.max(0, extBase - extFound);
    const extValPend = Math.max(0, extValBase - extValFound);
    const soPend = Math.max(0, sesaOnlyBase - sesaOnlyFound);
    const soValPend = Math.max(0, soValBase - soValFound);
    const mvOnlyPend = Math.max(0, mvOnlyBase - mvOnlyFound);

    const totalSesaBase = patBase + extBase + sesaOnlyBase;
    const totalSesaFound = patFound + extFound + sesaOnlyFound;
    const totalSesaValBase = patValBase + extValBase + soValBase;
    const totalSesaValFound = patValFound + extValFound + soValFound;
    const totalSesaPct = totalSesaBase > 0 ? Math.round((totalSesaFound / totalSesaBase) * 1000) / 10 : 0;
    const totalSesaValPct = totalSesaValBase > 0 ? ((totalSesaValFound / totalSesaValBase) * 100).toFixed(1).replace('.', ',') : '0,0';

    const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    if ($('dashSesaThermoTitle')) {
      $('dashSesaThermoTitle').textContent = includeInstrumentais
        ? `Conciliação Base SESA Total (${totalSesaBase.toLocaleString('pt-BR')} · c/ Inst.)`
        : 'Conciliação Base SESA Total (Regulares + Só SESA)';
    }
    $('dashSesaExtPct').textContent = `${totalSesaPct.toLocaleString('pt-BR')}%`;
    $('dashSesaExtFill').style.width = `${Math.min(100, Math.max(0, totalSesaPct))}%`;
    const layerTag = activeLayer > 0 ? ` · Camada ${activeLayer}` : '';
    $('dashSesaExtHeadline').textContent =
      `Base SESA comprovada: ${totalSesaFound.toLocaleString('pt-BR')} / ${totalSesaBase.toLocaleString('pt-BR')} (${brl(totalSesaValFound)} de ${brl(totalSesaValBase)} · ${totalSesaValPct}% fin.)${layerTag}`;

    $('dashQPat').textContent = `${patFound.toLocaleString('pt-BR')} / ${patBase.toLocaleString('pt-BR')}`;
    $('dashQPatSub').innerHTML = `${safe(brl(patValFound))} comprovados` + (
      patPend > 0
        ? `<span class="sesa-risk-val">Risco Extravio: ${patPend.toLocaleString('pt-BR')} (${safe(brl(patValPend))})</span>`
        : `<span style="display:block;color:#166534;font-weight:700;margin-top:2px">0 em risco de Extravio</span>`
    );

    $('dashQExt').textContent = `${extFound.toLocaleString('pt-BR')} / ${extBase.toLocaleString('pt-BR')}`;
    $('dashQExtSub').innerHTML = `${safe(brl(extValFound))} recuperados<span class="sesa-open-val">Em aberto: ${extPend.toLocaleString('pt-BR')} (${safe(brl(extValPend))})</span>`;

    $('dashQMv').textContent = `${mvOnlyFound.toLocaleString('pt-BR')} / ${mvOnlyBase.toLocaleString('pt-BR')}`;
    $('dashQMvSub').textContent = `${mvOnlyPend.toLocaleString('pt-BR')} pendentes · sem impacto SESA`;

    $('dashQSesaOnly').textContent = `${sesaOnlyFound.toLocaleString('pt-BR')} / ${sesaOnlyBase.toLocaleString('pt-BR')}`;
    $('dashQSesaOnlySub').innerHTML = `${safe(brl(soValFound))} localizados<span class="sesa-only-pend">Pendentes: ${soPend.toLocaleString('pt-BR')} (${safe(brl(soValPend))})</span>`;
  }

  function renderAll() {
    if (!lastApiData) return;
    const t = lastApiData.totals || {};

    renderSessionBanner(lastApiData);
    renderLayerSelector();

    const activeList = getActiveOfficialList();
    let dispTotalBase = Number(t.totalBase || BASE.length || 0);
    let dispConferido = Number(t.totalConferido || 0);
    let dispDivergente = Number(t.totalDivergente || 0);
    let dispCounted = Number(t.totalCounted || 0);
    let dispMissing = Number(t.totalMissing || 0);
    let dispPending = Number(t.totalPending || 0);
    let dispPct = Number(t.pctConcluido || 0);
    let cntC1 = 0, cntSp = 0, cntCme = 0, cntJustifAcc = 0, cntDefesaSesa = 0, cntSanMv = 0, cntPhys = 0;

    if (activeList.length > 0) {
      let conf = 0, div = 0, miss = 0, pend = 0;
      for (const a of activeList) {
        const st = getItemStatus(String(a.CODIGO), a._source === 'inst');
        if (st === 'found') { conf++; cntPhys++; }
        else if (st === 'divergent') { div++; cntPhys++; }
        else if (st === 'saneado_c1') cntC1++;
        else if (st === 'conciliado_sp') cntSp++;
        else if (st === 'conferido_cme') cntCme++;
        else if (st === 'justif_aceita') cntJustifAcc++;
        else if (st === 'defesa_sesa_cme') cntDefesaSesa++;
        else if (st === 'saneamento_mv_cme') cntSanMv++;
        else if (st === 'missing') miss++;
        else pend++;
      }
      dispTotalBase = activeList.length;
      dispConferido = conf + cntC1;
      dispDivergente = div;
      dispCounted = conf + div + cntC1 + cntSp + cntCme + cntJustifAcc + cntDefesaSesa + cntSanMv;
      dispMissing = miss;
      dispPending = pend;
      const done = dispCounted + miss;
      dispPct = dispTotalBase > 0 ? Math.round((done / dispTotalBase) * 1000) / 10 : 0;
    }

    $('dashPctLabel').textContent = `${dispPct.toLocaleString('pt-BR')}%`;
    $('dashProgressFill').style.width = `${Math.min(100, Math.max(0, dispPct))}%`;
    $('dashTotalBase').textContent = dispTotalBase.toLocaleString('pt-BR');
    $('dashCounted').textContent = dispCounted.toLocaleString('pt-BR');
    $('dashDivergente').textContent = dispDivergente.toLocaleString('pt-BR');
    $('dashMissing').textContent = dispMissing.toLocaleString('pt-BR');
    $('dashPending').textContent = dispPending.toLocaleString('pt-BR');
    $('dashSessionConfs').textContent = Number(t.totalEvents || 0).toLocaleString('pt-BR');
    $('dashActiveWorkers').textContent = Number(t.activeWorkers || 0).toLocaleString('pt-BR');
    $('dashConferido').textContent = dispConferido.toLocaleString('pt-BR');

    const brkEl = $('dashLayerBreakdown');
    if (brkEl) {
      if (activeLayer > 0 && (cntC1 + cntSp + cntCme + cntJustifAcc + cntDefesaSesa + cntSanMv + l1RevertedSet.size + l1ReclassifiedFoundSet.size) > 0) {
        const parts = [`Achado físico: ${cntPhys.toLocaleString('pt-BR')}`];
        if (cntC1 > 0) parts.push(`Saneado C1: +${cntC1.toLocaleString('pt-BR')}`);
        if (l1RevertedSet.size > 0) parts.push(`Estornados C1: -${l1RevertedSet.size.toLocaleString('pt-BR')}`);
        if (cntSp > 0) parts.push(`Concil. S/P: +${cntSp.toLocaleString('pt-BR')}`);
        if (cntCme > 0) parts.push(`Nominal CME: +${cntCme.toLocaleString('pt-BR')}`);
        if (cntJustifAcc > 0) parts.push(`Justif. Aceita: +${cntJustifAcc.toLocaleString('pt-BR')}`);
        if (cntDefesaSesa > 0) {
          parts.push(`${l4CmeDefense.mode === 'aceito' ? 'Aceito SESA (CME)' : 'Defesa SESA (CME)'}: +${cntDefesaSesa.toLocaleString('pt-BR')}`);
        }
        if (cntSanMv > 0) parts.push(`Saneam. MV (CME): +${cntSanMv.toLocaleString('pt-BR')}`);
        brkEl.textContent = `Camada ${activeLayer}: ${parts.join(' · ')}`;
        brkEl.classList.remove('hidden');
      } else {
        brkEl.textContent = '';
        brkEl.classList.add('hidden');
      }
    }

    const rec = Array.isArray(lastApiData.recentActivity) ? lastApiData.recentActivity : [];
    $('dashRecent').innerHTML = rec.length ? rec.map((x) => `<div class="asset">
      <strong>${safe(x.plaqueta)} · ${safe(x.bem)}</strong>
      <small>${safe(x.status)} · ${safe(x.foundSector)} · ${safe(x.foundLocality)} · ${safe(x.worker || '—')} · ${safe(x.datetime)}</small>
    </div>`).join('') : 'Nenhuma conferência registrada neste inventário.';

    renderWaterfallPanel();
    renderSesaPanel();
    renderJustifSummaryBar();
    renderSectors();
    renderCanvas();
    renderCmeSection();
    if (selectedCodigo) showAssetDetailByCodigo(selectedCodigo, false);
    if (catalogSorted.length > 0) hasRendered = true;
    if (typeof DashboardExporter !== 'undefined' && DashboardExporter.isOpen()) {
      DashboardExporter.refreshPreviewOnly();
    }
  }

  function parseJustifBundleRows(fields, rows) {
    const map = new Map();
    const f = Array.isArray(fields) ? fields : [];
    const idxCod = f.indexOf('CODIGO') >= 0 ? f.indexOf('CODIGO') : 0;
    const idxMot = f.indexOf('MOTIVO_PADRAO') >= 0 ? f.indexOf('MOTIVO_PADRAO') : 1;
    const idxDoc = f.indexOf('DOC_REFERENCIA') >= 0 ? f.indexOf('DOC_REFERENCIA') : 2;
    const idxDet = f.indexOf('DETALHAMENTO') >= 0 ? f.indexOf('DETALHAMENTO') : 3;
    const idxNome = f.indexOf('RESPONSAVEL_NOME') >= 0 ? f.indexOf('RESPONSAVEL_NOME') : 4;
    const idxCont = f.indexOf('RESPONSAVEL_CONTATO') >= 0 ? f.indexOf('RESPONSAVEL_CONTATO') : 5;
    const idxDt = f.indexOf('DATA_HORA_SERVIDOR') >= 0 ? f.indexOf('DATA_HORA_SERVIDOR') : 6;
    const idxVer = f.indexOf('VERSAO') >= 0 ? f.indexOf('VERSAO') : 7;
    const idxCtrl = f.indexOf('STATUS_CONTROLADORIA') >= 0 ? f.indexOf('STATUS_CONTROLADORIA') : 8;
    const idxObs = f.indexOf('OBS_CONTROLADORIA') >= 0 ? f.indexOf('OBS_CONTROLADORIA') : 9;
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const cod = String(r?.[idxCod] ?? '').trim();
      if (!cod) continue;
      map.set(cod, {
        codigo: cod,
        motivoPadrao: String(r[idxMot] ?? '').trim(),
        docReferencia: String(r[idxDoc] ?? '').trim(),
        detalhamento: String(r[idxDet] ?? '').trim(),
        responsavelNome: String(r[idxNome] ?? '').trim(),
        responsavelContato: String(r[idxCont] ?? '').trim(),
        dataHoraServidor: String(r[idxDt] ?? '').trim(),
        versao: Number(r[idxVer] ?? 1) || 1,
        statusControladoria: normalizeJustifCtrlStatusClient(r[idxCtrl]),
        obsControladoria: String(r[idxObs] ?? '').trim()
      });
    }
    return map;
  }

  function setJustifDetails(invId, fields, rows) {
    justifDetailsInvId = String(invId || '').trim().toUpperCase();
    justifDetailsMap = parseJustifBundleRows(fields, rows);
  }

  async function ensureJustifDetails(forceRefresh = false) {
    const invId = String(lastApiData?.inventory?.inventarioId || '').trim().toUpperCase();
    if (!invId || !navigator.onLine) return false;
    if (!forceRefresh && justifDetailsInvId === invId && justifDetailsMap.size > 0) return true;
    if (justifFetchPromise && !forceRefresh) return justifFetchPromise;
    const p = (async () => {
      try {
        const data = await postApi('getJustifBundle', { inventarioId: invId, forceRefresh });
        if (!data || !data.ok) return false;
        setJustifDetails(data.inventarioId || invId, data.justifFields, data.justifRows);
        return true;
      } catch {
        return false;
      } finally {
        if (justifFetchPromise === p) justifFetchPromise = null;
      }
    })();
    justifFetchPromise = p;
    return p;
  }

  function getJustifCategoryForRow(codStr, isPhysicallyLocated) {
    const cod = String(codStr || '').trim();
    const detail = justifDetailsMap.get(cod) || null;
    const hasSet = justifAcceptedSet.has(cod) || justifReturnedSet.has(cod) || justifPendingSet.has(cod);
    if (isPhysicallyLocated) {
      return (detail || hasSet) ? 'loc_after' : 'sem_justif';
    }
    if (!detail && !hasSet) return 'sem_justif';
    const rawSt = detail
      ? detail.statusControladoria
      : (justifAcceptedSet.has(cod) ? 'Aceita' : (justifReturnedSet.has(cod) ? 'Devolvida' : 'Pendente análise'));
    const norm = normalizeJustifCtrlStatusClient(rawSt);
    if (norm === 'Aceita') return 'aceita';
    if (norm === 'Devolvida') return 'devolvida';
    return 'pendente_analise';
  }

  function renderJustifSummaryBar() {
    const el = $('dashJustifSummaryBar');
    if (!el) return;
    const js = justifSummary;
    if (!js || (!js.hasCode && !js.totalActive && !js.locatedAfterJustif)) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    const stLabel = js.status === 'ABERTA' ? 'Janela ABERTA' : (js.status === 'ENCERRADA' ? 'Janela ENCERRADA' : 'Sem código ativo');
    const parts = [
      `Justificativas (${stLabel}): ${Number(js.totalActive || 0).toLocaleString('pt-BR')} ativa(s)`,
      `Pendente análise: ${Number(js.pendente || 0).toLocaleString('pt-BR')}`,
      `Aceitas: ${Number(js.aceita || 0).toLocaleString('pt-BR')}`,
      `Devolvidas: ${Number(js.devolvida || 0).toLocaleString('pt-BR')}`
    ];
    if (Number(js.locatedAfterJustif || 0) > 0) {
      parts.push(`Localizados após justif.: ${Number(js.locatedAfterJustif).toLocaleString('pt-BR')}`);
    }
    el.className = Number(js.devolvida || 0) > 0 ? 'banner warn' : 'banner info';
    el.textContent = parts.join(' · ');
    el.classList.remove('hidden');
  }

  function renderDetailJustifHtml(codStr, isPhysicallyLocated) {
    const detail = justifDetailsMap.get(codStr) || null;
    const inSets = justifAcceptedSet.has(codStr) || justifReturnedSet.has(codStr) || justifPendingSet.has(codStr);
    if (!detail && !inSets) return '';
    if (!detail && inSets) {
      ensureJustifDetails(false).then((ok) => {
        if (ok && selectedCodigo === codStr) showAssetDetailByCodigo(codStr, false);
      });
      return '<div class="justif-prev-box" style="margin-top:8px"><small>Carregando detalhes da justificativa...</small></div>';
    }
    const stNorm = normalizeJustifCtrlStatusClient(detail.statusControladoria);
    const pillCls = isPhysicallyLocated
      ? 'info'
      : (stNorm === 'Aceita' ? 'jst-ok' : (stNorm === 'Devolvida' ? 'jst-dev' : 'jst-pend'));
    const pillTxt = isPhysicallyLocated ? 'Localizado após justificativa' : `Justificativa: ${stNorm}`;
    return `<div class="justif-prev-box" style="margin-top:8px">
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:4px">
        <span class="pill ${pillCls}">${safe(pillTxt)}</span>
        <small>v${detail.versao || 1} · ${safe(detail.dataHoraServidor || '')}</small>
      </div>
      <strong>${safe(detail.motivoPadrao)}</strong>${detail.docReferencia ? ` · Ref.: ${safe(detail.docReferencia)}` : ''}
      ${detail.detalhamento ? `<small style="margin-top:2px">${safe(detail.detalhamento)}</small>` : ''}
      <small style="margin-top:2px">Responsável: ${safe(detail.responsavelNome)}${detail.responsavelContato ? ` (${safe(detail.responsavelContato)})` : ''}</small>
      ${detail.obsControladoria ? `<div class="justif-obs-box" style="margin-top:6px"><strong>Obs. Controladoria:</strong> ${safe(detail.obsControladoria)}</div>` : ''}
    </div>`;
  }

  function getSectorStatsList() {
    if (sectorStatsCache) return sectorStatsCache;
    const map = new Map();
    const activeList = getActiveOfficialList();
    for (const a of activeList) {
      const s = a.SETOR || 'SEM SETOR';
      let stObj = map.get(s);
      if (!stObj) {
        stObj = { setor: s, _q: normalizeSearchText(s), total: 0, found: 0, missing: 0, pending: 0, noTag: 0, noTagAbsorbed: 0 };
        map.set(s, stObj);
      }
      stObj.total++;
      const st = getItemStatus(String(a.CODIGO), a._source === 'inst');
      if (isResolvedStatus(st)) stObj.found++;
      else if (st === 'missing') stObj.missing++;
      else stObj.pending++;
    }
    for (const nt of noTagItems) {
      const s = nt.SETOR || 'SEM SETOR';
      let stObj = map.get(s);
      if (!stObj) {
        stObj = { setor: s, _q: normalizeSearchText(s), total: 0, found: 0, missing: 0, pending: 0, noTag: 0, noTagAbsorbed: 0 };
        map.set(s, stObj);
      }
      if (isSpAbsorbed(nt.CODIGO, activeLayer)) stObj.noTagAbsorbed++;
      else stObj.noTag++;
    }

    sectorStatsCache = [...map.values()].map((s) => {
      const done = s.found + s.missing;
      const pct = s.total > 0 ? (done / s.total) * 100 : 0;
      return { ...s, done, pct };
    });
    return sectorStatsCache;
  }

  function renderSectors() {
    if (!catalogSorted.length) return;
    let list = [...getSectorStatsList()];

    const q = normalizeSearchText(sectorSearch.trim());
    if (q) {
      list = list.filter((s) => s._q.includes(q));
    }

    list.sort((a, b) => {
      if (sectorSort === 'pending_desc') return (b.pending - a.pending) || a.setor.localeCompare(b.setor, 'pt-BR');
      if (sectorSort === 'pct_desc') return (b.pct - a.pct) || a.setor.localeCompare(b.setor, 'pt-BR');
      if (sectorSort === 'alpha') return a.setor.localeCompare(b.setor, 'pt-BR');
      return (a.pct - b.pct) || (b.pending - a.pending) || a.setor.localeCompare(b.setor, 'pt-BR');
    });

    $('sectorCountLabel').textContent = String(list.length);
    const container = $('sectorCards');
    if (!list.length) {
      container.innerHTML = '<p class="hint">Nenhum setor encontrado.</p>';
      return;
    }

    container.innerHTML = list.map((s) => {
      const isActive = selectedSector === s.setor;
      const pctStr = s.pct.toFixed(1).replace('.', ',');
      const spTxt = s.noTag
        ? ` · <span style="color:#2563eb;font-weight:700">Sem plaq.: ${s.noTag}${s.noTagAbsorbed ? ` (${s.noTagAbsorbed} abs.)` : ''}</span>`
        : (s.noTagAbsorbed ? ` · <span style="color:#64748b">S/P abs.: ${s.noTagAbsorbed}</span>` : '');
      return `<button type="button" class="sector-card ${isActive ? 'active' : ''}" data-sector-card="${safe(s.setor)}">
        <div class="sector-card-top">
          <strong>${safe(s.setor)}</strong>
          <b>${pctStr}%</b>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, s.pct).toFixed(1)}%"></div></div>
        <div class="sector-card-meta">
          <span>Localizados: ${s.found}${s.missing ? ` · Não loc.: ${s.missing}` : ''}${spTxt}</span>
          <span>Pendentes: ${s.pending} / ${s.total}</span>
        </div>
      </button>`;
    }).join('');
  }

  function handleSectorCardClick(ev) {
    const container = $('sectorCards');
    const targetEl = ev?.target?.nodeType === 3 ? ev.target.parentElement : ev?.target;
    const btn = targetEl && typeof targetEl.closest === 'function'
      ? targetEl.closest('[data-sector-card]')
      : null;
    if (!btn || !container || !container.contains(btn)) return;
    const name = btn.dataset.sectorCard;
    selectedSector = (selectedSector === name) ? '' : name;
    renderSectors();
    renderCanvas();
  }

  function getPostAuditInfo(codStr, isNoTag = false, layer = activeLayer) {
    if (layer <= 0) return null;
    const cod = String(codStr || '').trim();
    if (!cod) return null;

    if (isNoTag) {
      if (layer >= 2 && l2SpBySpCodeMap.has(cod)) {
        const r = l2SpBySpCodeMap.get(cod);
        return {
          camada: r.camada || 'C2',
          tipoAjuste: 'VINCULO_SEM_PLAQUETA',
          ajusteId: r.ajusteId,
          refVinculo: r.codigoReal,
          statusLabel: `Absorvida (Vinculada a ${r.codigoReal})`,
          setorEncontrado: r.setorEncontrado,
          estadoConservacao: r.estadoConservacao,
          obs: r.obs,
          jumpCodigo: r.codigoReal,
          jumpLabel: `Abrir bem vinculado (${r.codigoReal})`
        };
      }
      return null;
    }

    const phys = getPhysicalStatus(cod, false);
    if (l1RevertedSet.has(cod)) {
      return {
        camada: 'C1',
        tipoAjuste: 'ESTORNO_C1',
        ajusteId: '',
        refVinculo: '',
        statusLabel: 'Pendente (Estornado C1)',
        setorEncontrado: '',
        estadoConservacao: '',
        obs: 'Leitura original estornada na Camada 1 (Saneamento Técnico).',
        jumpCodigo: '',
        jumpLabel: ''
      };
    }
    if (phys === 'divergent' && l1ReclassifiedFoundSet.has(cod)) {
      return {
        camada: 'C1',
        tipoAjuste: 'TROCA_PREFIXO_11',
        ajusteId: '',
        refVinculo: '',
        statusLabel: 'Conferido OK (Saneado C1)',
        setorEncontrado: '',
        estadoConservacao: '',
        obs: 'Falso conflito removido na Camada 1; leitura remanescente conferida no setor.',
        jumpCodigo: '',
        jumpLabel: ''
      };
    }
    if (l1AddedMap.has(cod)) {
      const r = l1AddedMap.get(cod);
      return {
        camada: r.camada || 'C1',
        tipoAjuste: r.tipoAjuste || 'TROCA_PREFIXO_11',
        ajusteId: r.ajusteId,
        refVinculo: r.eventIdEstorno || '',
        statusLabel: 'Localizado (Saneado C1)',
        setorEncontrado: r.setorEncontrado,
        estadoConservacao: r.estadoConservacao,
        obs: r.obs,
        jumpCodigo: '',
        jumpLabel: ''
      };
    }
    if (layer >= 2 && (l2SpByRealMap.has(cod) || l2SpSesaOnlyMap.has(cod))) {
      const r = l2SpByRealMap.get(cod) || l2SpSesaOnlyMap.get(cod);
      return {
        camada: r.camada || 'C2',
        tipoAjuste: 'VINCULO_SEM_PLAQUETA',
        ajusteId: r.ajusteId,
        refVinculo: r.codigoSp || '',
        statusLabel: 'Conciliado (Sem Plaqueta)',
        setorEncontrado: r.setorEncontrado,
        estadoConservacao: r.estadoConservacao,
        obs: r.obs,
        jumpCodigo: r.codigoSp || '',
        jumpLabel: r.codigoSp ? `Ver sobra física (${r.codigoSp})` : ''
      };
    }
    if (layer >= 2 && l2CmeMap.has(cod)) {
      const r = l2CmeMap.get(cod);
      const stLbl = r.estadoConservacao === 'Inservível' ? 'Conferido Nominal CME (Inservível)' : 'Conferido Nominal (CME)';
      return {
        camada: r.camada || 'CME',
        tipoAjuste: 'CONFERENCIA_NOMINAL_CME',
        ajusteId: r.ajusteId,
        refVinculo: '',
        statusLabel: stLbl,
        setorEncontrado: r.setorEncontrado,
        estadoConservacao: r.estadoConservacao,
        obs: r.obs,
        jumpCodigo: '',
        jumpLabel: ''
      };
    }
    if (layer >= 3 && justifAcceptedSet.has(cod) && !isSesaOnlyPhysicallyFound(cod) && phys !== 'found' && phys !== 'divergent') {
      return {
        camada: 'C3',
        tipoAjuste: 'JUSTIFICATIVA_ACEITA',
        ajusteId: '',
        refVinculo: '',
        statusLabel: 'Justificado Aceito (C3)',
        setorEncontrado: '',
        estadoConservacao: '',
        obs: 'Pendência aceita pela Controladoria na aba JUSTIFICATIVAS.',
        jumpCodigo: '',
        jumpLabel: ''
      };
    }
    if (layer >= 4 && l4CmeDefense.active && instByCodigoMap.has(cod)) {
      const effInst = getEffectiveStatus(cod, true, layer);
      if (effInst === 'defesa_sesa_cme') {
        return {
          camada: 'C4-CME',
          tipoAjuste: 'DEFESA_COLETIVA_SESA_CME',
          ajusteId: l4CmeDefense.ajusteId || 'AJ-CME-DEFESA-SESA',
          refVinculo: '',
          statusLabel: l4CmeDefense.mode === 'aceito'
            ? 'Aceito SESA (CME < 80 VRTE / Coletivo)'
            : 'Em Defesa SESA (CME < 80 VRTE / Coletivo)',
          setorEncontrado: '',
          estadoConservacao: '',
          obs: l4CmeDefense.obs || 'Baixa < 80 VRTE / Conciliação Coletiva CME perante a SESA.',
          jumpCodigo: '',
          jumpLabel: ''
        };
      }
      if (effInst === 'saneamento_mv_cme') {
        return {
          camada: 'C4-CME',
          tipoAjuste: 'DEFESA_COLETIVA_SESA_CME',
          ajusteId: l4CmeDefense.ajusteId || 'AJ-CME-DEFESA-SESA',
          refVinculo: '',
          statusLabel: 'Saneamento Interno MV (CME)',
          setorEncontrado: '',
          estadoConservacao: '',
          obs: 'Instrumental sem vínculo SESA (Só no MV — R$ 0,00 na SESA), enquadrado em saneamento interno MV.',
          jumpCodigo: '',
          jumpLabel: ''
        };
      }
    }
    return null;
  }

  function renderDetailPostAuditHtml(codStr, isNoTag = false) {
    const info = getPostAuditInfo(codStr, isNoTag, activeLayer);
    if (!info) return '';
    const refPart = info.refVinculo ? ` · Vínculo: <code>${safe(info.refVinculo)}</code>` : '';
    const locPart = (info.setorEncontrado || info.estadoConservacao)
      ? `<small>Setor ajustado: ${safe(info.setorEncontrado || '—')} · Conservação: ${safe(info.estadoConservacao || '—')}</small>`
      : '';
    const obsPart = info.obs ? `<small>Obs. Controladoria: ${safe(info.obs)}</small>` : '';
    const jumpBtn = info.jumpCodigo
      ? `<button type="button" class="pos-jump-btn" data-jump-codigo="${safe(info.jumpCodigo)}">${safe(info.jumpLabel)}</button>`
      : '';
    return `<div class="pos-audit-box">
      <strong>Pós-Inventário (${safe(info.camada)} · ${safe(info.ajusteId || info.tipoAjuste)})</strong>
      <small>Situação: ${safe(info.statusLabel)}${refPart}</small>
      ${locPart}
      ${obsPart}
      ${jumpBtn}
    </div>`;
  }

  function jumpToCodigo(targetCod) {
    const cod = String(targetCod || '').trim();
    if (!cod) return;
    const nt = noTagItems.find((a) => String(a.CODIGO) === cod);
    if (nt) {
      selectedCodigo = cod;
      if (isSpAbsorbed(cod, activeLayer)) statusFilter = 'notag_absorbed';
      else statusFilter = 'notag';
      sesaFilter = 'all';
      if (selectedSector && nt.SETOR !== selectedSector) selectedSector = nt.SETOR;
      renderSectors();
      renderCanvas();
      showAssetDetailByCodigo(cod, true);
      return;
    }
    findInMatrix(cod);
  }

  function handleDetailClick(ev) {
    const targetEl = ev?.target?.nodeType === 3 ? ev.target.parentElement : ev?.target;
    const jumpBtn = targetEl && typeof targetEl.closest === 'function'
      ? targetEl.closest('[data-jump-codigo]')
      : null;
    if (jumpBtn) {
      jumpToCodigo(jumpBtn.dataset.jumpCodigo);
      return;
    }
    const closeBtn = targetEl && typeof targetEl.closest === 'function'
      ? targetEl.closest('#btnCloseMatrixDetail')
      : null;
    if (!closeBtn) return;
    selectedCodigo = '';
    const box = $('scandiskDetail');
    if (box) box.classList.add('hidden');
    renderCanvas();
  }

  function renderCanvas() {
    const canvas = $('scandiskCanvas');
    const wrap = $('scandiskWrap');
    if (!canvas || !wrap || !catalogSorted.length) return;

    const baseOfficial = getActiveOfficialList();
    let officialItems = selectedSector
      ? baseOfficial.filter((a) => (a.SETOR || 'SEM SETOR') === selectedSector)
      : baseOfficial;

    if (sesaFilter === 'C' || sesaFilter === 'P' || sesaFilter === 'N') {
      officialItems = officialItems.filter((a) => a.SESA_STATUS === sesaFilter);
    } else if (sesaFilter === 'sesa_only') {
      officialItems = [];
    }

    const sectorSesaOnly = (sesaFilter === 'all' || sesaFilter === 'sesa_only')
      ? SESA_ONLY.filter((a) => {
          const inSec = !selectedSector || (a.SETOR || 'BASE SESA') === selectedSector;
          if (!inSec) return false;
          return sesaFilter === 'sesa_only' ? true : isSesaOnlyFound(String(a.CODIGO), activeLayer);
        })
      : [];

    const sectorNoTagAll = (sesaFilter === 'all')
      ? (selectedSector ? noTagItems.filter((a) => (a.SETOR || 'SEM SETOR') === selectedSector) : noTagItems)
      : [];
    const sectorNoTagRem = sectorNoTagAll.filter((a) => !isSpAbsorbed(a.CODIGO, activeLayer));
    const sectorNoTagAbs = sectorNoTagAll.filter((a) => isSpAbsorbed(a.CODIGO, activeLayer));

    const combinedItems = officialItems.concat(sectorSesaOnly, sectorNoTagRem, sectorNoTagAbs);

    let cntPending = 0, cntFound = 0, cntMissing = 0, cntConcSp = 0, cntConfCme = 0, cntJustifAcc = 0, cntDefesaSesa = 0, cntSanMv = 0;
    for (const a of officialItems) {
      const st = getItemStatus(String(a.CODIGO), a._source === 'inst');
      if (st === 'found' || st === 'divergent' || st === 'saneado_c1') cntFound++;
      else if (st === 'conciliado_sp') cntConcSp++;
      else if (st === 'conferido_cme') cntConfCme++;
      else if (st === 'justif_aceita') cntJustifAcc++;
      else if (st === 'defesa_sesa_cme') cntDefesaSesa++;
      else if (st === 'saneamento_mv_cme') cntSanMv++;
      else if (st === 'missing') cntMissing++;
      else cntPending++;
    }
    for (const a of sectorSesaOnly) {
      const sst = getSesaOnlyStatus(String(a.CODIGO), activeLayer);
      if (sst === 'conciliado_sp') cntConcSp++;
      else if (sst === 'justif_aceita') cntJustifAcc++;
      else if (sesaFilter === 'sesa_only') {
        if (sst === 'sesa_only_pend') cntPending++;
        else if (sst === 'sesa_only' || sst === 'saneado_c1') cntFound++;
      }
    }

    const sesaOnlyLocCount = sectorSesaOnly.filter((a) => isSesaOnlyFound(String(a.CODIGO), activeLayer)).length;
    const totalVisibleAll = officialItems.length + sectorSesaOnly.length + sectorNoTagRem.length;
    $('legAll').textContent = totalVisibleAll.toLocaleString('pt-BR');
    $('legPending').textContent = cntPending.toLocaleString('pt-BR');
    $('legFound').textContent = cntFound.toLocaleString('pt-BR');
    $('legMissing').textContent = cntMissing.toLocaleString('pt-BR');
    $('legNoTag').textContent = sectorNoTagRem.length.toLocaleString('pt-BR');
    $('legSesaOnly').textContent = (sesaFilter === 'sesa_only' ? sectorSesaOnly.length : sesaOnlyLocCount).toLocaleString('pt-BR');

    if ($('legConcSp')) $('legConcSp').textContent = cntConcSp.toLocaleString('pt-BR');
    if ($('legConfCme')) $('legConfCme').textContent = cntConfCme.toLocaleString('pt-BR');
    if ($('legJustifAcc')) $('legJustifAcc').textContent = cntJustifAcc.toLocaleString('pt-BR');
    if ($('legDefesaSesa')) $('legDefesaSesa').textContent = cntDefesaSesa.toLocaleString('pt-BR');
    if ($('legDefesaSesaLbl')) {
      $('legDefesaSesaLbl').textContent = l4CmeDefense.mode === 'aceito' ? 'Aceito SESA' : 'Defesa SESA';
    }
    if ($('legSanMv')) $('legSanMv').textContent = cntSanMv.toLocaleString('pt-BR');
    if ($('legNoTagAbs')) $('legNoTagAbs').textContent = sectorNoTagAbs.length.toLocaleString('pt-BR');

    const toggleLegBtn = (filterKey, show) => {
      const btn = document.querySelector(`[data-status-filter="${filterKey}"]`);
      if (btn) btn.classList.toggle('hidden', !show);
    };
    toggleLegBtn('conciliado_sp', activeLayer >= 2 && (cntConcSp > 0 || statusFilter === 'conciliado_sp'));
    toggleLegBtn('conferido_cme', activeLayer >= 2 && (cntConfCme > 0 || statusFilter === 'conferido_cme'));
    toggleLegBtn('justif_aceita', activeLayer >= 3 && (cntJustifAcc > 0 || statusFilter === 'justif_aceita'));
    toggleLegBtn('defesa_sesa_cme', activeLayer >= 4 && (cntDefesaSesa > 0 || statusFilter === 'defesa_sesa_cme'));
    toggleLegBtn('saneamento_mv_cme', activeLayer >= 4 && (cntSanMv > 0 || statusFilter === 'saneamento_mv_cme'));
    toggleLegBtn('notag_absorbed', activeLayer >= 2 && (sectorNoTagAbs.length > 0 || statusFilter === 'notag_absorbed'));

    const extraParts = [];
    if (activeLayer > 0) extraParts.push(`Camada ${activeLayer}`);
    if (includeInstrumentais) extraParts.push('c/ instrumentais');
    if (sectorSesaOnly.length > 0) extraParts.push(`${sectorSesaOnly.length} Só SESA`);
    if (sectorNoTagRem.length > 0) extraParts.push(`${sectorNoTagRem.length} sem plaqueta${sectorNoTagAbs.length ? ` (${sectorNoTagAbs.length} abs.)` : ''}`);
    const extraLabel = extraParts.length ? ` · ${extraParts.join(' · ')}` : '';
    const officialLabel = sesaFilter === 'sesa_only'
      ? `${sectorSesaOnly.length} itens Só na SESA`
      : `${officialItems.length.toLocaleString('pt-BR')} bens${extraLabel}`;

    $('scandiskTitle').textContent = selectedSector
      ? `Matriz ScanDisk — ${selectedSector} (${officialLabel})`
      : `Matriz ScanDisk — Todos os setores (${officialLabel})`;
    $('btnClearSectorFilter').classList.toggle('hidden', !selectedSector);

    renderedItems = combinedItems.filter((a) => {
      if (a._isNoTag) {
        const abs = isSpAbsorbed(a.CODIGO, activeLayer);
        if (statusFilter === 'notag_absorbed') return abs;
        if (statusFilter === 'notag') return !abs;
        if (statusFilter === 'all') return !abs;
        return false;
      }
      if (statusFilter === 'notag' || statusFilter === 'notag_absorbed') return false;
      if (a._source === 'sesa_only') {
        const sst = getSesaOnlyStatus(String(a.CODIGO), activeLayer);
        if (statusFilter === 'all' || statusFilter === 'sesa_only') return true;
        if (statusFilter === 'conciliado_sp') return sst === 'conciliado_sp';
        if (statusFilter === 'justif_aceita') return sst === 'justif_aceita';
        if (statusFilter === 'found') return sst === 'sesa_only' || sst === 'saneado_c1';
        if (statusFilter === 'pending') return sst === 'sesa_only_pend';
        return false;
      }
      if (statusFilter === 'all') return true;
      if (statusFilter === 'sesa_only') return false;
      const st = getItemStatus(String(a.CODIGO), a._source === 'inst');
      if (statusFilter === 'found') return st === 'found' || st === 'divergent' || st === 'saneado_c1';
      if (statusFilter === 'conciliado_sp') return st === 'conciliado_sp';
      if (statusFilter === 'conferido_cme') return st === 'conferido_cme';
      if (statusFilter === 'justif_aceita') return st === 'justif_aceita';
      if (statusFilter === 'defesa_sesa_cme') return st === 'defesa_sesa_cme';
      if (statusFilter === 'saneamento_mv_cme') return st === 'saneamento_mv_cme';
      if (statusFilter === 'missing') return st === 'missing';
      return st === 'pending';
    });

    document.querySelectorAll('[data-status-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.statusFilter === statusFilter);
    });
    document.querySelectorAll('[data-sesa-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.sesaFilter === sesaFilter);
    });

    const width = Math.max(240, wrap.clientWidth - 16);
    const n = renderedItems.length;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (n === 0) {
      canvas.style.width = `${width}px`;
      canvas.style.height = '90px';
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(90 * dpr);
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#0e1b18';
      ctx.fillRect(0, 0, width, 90);
      ctx.fillStyle = '#9bb3ac';
      ctx.font = '13px system-ui,sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Nenhum bem neste filtro.', width / 2, 50);
      return;
    }

    const pad = 4;
    const innerW = width - pad * 2;
    let gap = n > 3000 ? 1 : 2;
    let cell;
    if (n > 6000) {
      cell = width >= 680 ? 5 : 3;
    } else if (n > 1500) {
      cell = width >= 680 ? 7 : 5;
    } else if (n > 300) {
      cell = width >= 680 ? 11 : 8;
    } else {
      cell = width >= 680 ? 16 : 12;
    }

    const step = cell + gap;
    const cols = Math.max(1, Math.floor((innerW + gap) / step));
    const rows = Math.ceil(n / cols);
    const height = Math.max(60, pad * 2 + rows * step - gap);
    gridLayout = { cols, cell, gap, pad };

    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0e1b18';
    ctx.fillRect(0, 0, width, height);

    let selectedIdx = -1;
    for (let i = 0; i < n; i++) {
      const a = renderedItems[i];
      const codStr = String(a.CODIGO);
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = pad + col * step;
      const y = pad + row * step;

      if (a._isNoTag) {
        ctx.fillStyle = isSpAbsorbed(codStr, activeLayer) ? '#94a3b8' : '#2563eb';
      } else if (a._source === 'sesa_only') {
        const sst = getSesaOnlyStatus(codStr, activeLayer);
        if (sst === 'conciliado_sp') ctx.fillStyle = '#06b6d4';
        else if (sst === 'justif_aceita') ctx.fillStyle = '#db2777';
        else if (sst === 'saneado_c1') ctx.fillStyle = '#16a34a';
        else if (sst === 'sesa_only') ctx.fillStyle = '#7c3aed';
        else ctx.fillStyle = '#dc2626';
      } else {
        const st = getItemStatus(codStr, a._source === 'inst');
        if (st === 'found' || st === 'divergent' || st === 'saneado_c1') ctx.fillStyle = '#16a34a';
        else if (st === 'conciliado_sp') ctx.fillStyle = '#06b6d4';
        else if (st === 'conferido_cme') ctx.fillStyle = '#6366f1';
        else if (st === 'justif_aceita') ctx.fillStyle = '#db2777';
        else if (st === 'defesa_sesa_cme') ctx.fillStyle = '#0f766e';
        else if (st === 'saneamento_mv_cme') ctx.fillStyle = '#64748b';
        else if (st === 'missing') ctx.fillStyle = '#d97706';
        else ctx.fillStyle = '#dc2626';
      }

      ctx.fillRect(x, y, cell, cell);
      if (selectedCodigo && codStr === selectedCodigo) selectedIdx = i;
    }

    if (selectedIdx >= 0) {
      const col = selectedIdx % cols;
      const row = Math.floor(selectedIdx / cols);
      const x = pad + col * step;
      const y = pad + row * step;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.strokeRect(Math.max(1, x - 2), Math.max(1, y - 2), cell + 4, cell + 4);
    }
  }

  function getDashboardSesaBadgeInfo(item, effStatus) {
    if (item?._source === 'sesa_only') {
      const resolved = effStatus !== 'sesa_only_pend';
      if (item.SESA_STATUS === 'P') {
        return resolved
          ? { text: 'SESA Patrimonial — Confirmado', cls: 'sesa-pat' }
          : { text: 'SESA Patrimonial — Risco de Extravio', cls: 'sesa-risk' };
      }
      return resolved
        ? { text: 'SESA Extravio — Recuperado!', cls: 'sesa-ext' }
        : { text: 'SESA Extravio — Pendente', cls: 'sesa-ext-pend' };
    }
    const resolved = isResolvedStatus(effStatus);
    if (item?.SESA_STATUS === 'C') {
      return resolved
        ? { text: 'SESA Extravio — Recuperado!', cls: 'sesa-ext' }
        : { text: 'SESA Extravio — Pendente', cls: 'sesa-ext-pend' };
    }
    if (item?.SESA_STATUS === 'P') {
      return resolved
        ? { text: 'SESA Patrimonial — Confirmado', cls: 'sesa-pat' }
        : { text: 'SESA Patrimonial — Risco de Extravio', cls: 'sesa-risk' };
    }
    return { text: 'Só no MV', cls: 'sesa-mv' };
  }

  function showAssetDetailByCodigo(codStr, scrollIntoView = false) {
    const item = catalogSorted.find((a) => String(a.CODIGO) === String(codStr)) ||
      instSorted.find((a) => String(a.CODIGO) === String(codStr)) ||
      SESA_ONLY.find((a) => String(a.CODIGO) === String(codStr)) ||
      noTagItems.find((a) => String(a.CODIGO) === String(codStr));
    const box = $('scandiskDetail');
    if (!item) {
      box.classList.add('hidden');
      return;
    }

    if (item._isNoTag) {
      const abs = isSpAbsorbed(item.CODIGO, activeLayer);
      const stKey = abs ? 'notag_absorbed' : 'notag';
      box.innerHTML = `
        <div class="asset-head">
          <div>
            <span class="pill ${getStatusPillClass(stKey)}" style="margin-bottom:5px">${safe(getStatusText(stKey))}</span>
            <strong>${safe(item.BEM)}</strong>
            <small>CÓDIGO PROVISÓRIO: ${safe(item.CODIGO)} · SETOR: ${safe(item.SETOR)}</small>
            <small>CONSERVAÇÃO: ${safe(item.CONSERVACAO || '—')}${item.OBSERVACAO ? ` · OBS.: ${safe(item.OBSERVACAO)}` : ''}</small>
            <small>COLABORADOR: ${safe(item.WORKER || '—')} · ${safe(item.DATETIME || '—')}${item.SESSION_CODE ? ` · SESSÃO: ${safe(item.SESSION_CODE)}` : ''}</small>
          </div>
          <button type="button" class="secondary btn-sm" id="btnCloseMatrixDetail">Fechar</button>
        </div>${renderDetailPostAuditHtml(String(item.CODIGO), true)}`;
    } else if (item._source === 'sesa_only') {
      const sst = getSesaOnlyStatus(String(item.CODIGO), activeLayer);
      const sb = getDashboardSesaBadgeInfo(item, sst);
      const isLoc = isSesaOnlyPhysicallyFound(String(item.CODIGO));
      const valStr = formatBrl(item.VALOR_BRUTO);
      box.innerHTML = `
        <div class="asset-head">
          <div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:5px">
              <span class="pill ${getStatusPillClass(sst)}">${safe(getStatusText(sst))}</span>
              <span class="pill ${sb.cls}">${safe(sb.text)}</span>
              ${item.CATEGORIA_INVENTARIO === 'INSTRUMENTAL' ? '<span class="pill info">Instrumental</span>' : ''}
            </div>
            <strong>${safe(item.BEM)}</strong>
            <small>Nº PATRIMÔNIO SESA: ${safe(item.PLAQUETA)} · CÓDIGO: ${safe(item.CODIGO)}</small>
            <small>SETOR SESA: ${safe(item.SETOR)}${item.CATEGORIA_INVENTARIO ? ` · ${safe(item.CATEGORIA_INVENTARIO)}` : ''}${valStr ? ` · Valor Bruto SESA: ${safe(valStr)}` : ''}</small>
          </div>
          <button type="button" class="secondary btn-sm" id="btnCloseMatrixDetail">Fechar</button>
        </div>${renderDetailPostAuditHtml(String(item.CODIGO), false)}${renderDetailJustifHtml(String(item.CODIGO), isLoc)}`;
    } else {
      const st = getItemStatus(String(item.CODIGO), item._source === 'inst');
      const physSt = getPhysicalStatus(String(item.CODIGO), item._source === 'inst');
      const sb = getDashboardSesaBadgeInfo(item, st);
      const sesaPatFull = item.SESA_PAT || (/^\d{12}$/.test(item.PLAQUETA) ? `11${item.PLAQUETA}` : '');
      const valStr = formatBrl(item.VALOR_BRUTO);
      const isPhysLoc = physSt === 'found' || physSt === 'divergent';
      box.innerHTML = `
        <div class="asset-head">
          <div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:5px">
              <span class="pill ${getStatusPillClass(st)}">${safe(getStatusText(st))}</span>
              <span class="pill ${sb.cls}">${safe(sb.text)}</span>
              ${item._source === 'inst' ? '<span class="pill info">Instrumental</span>' : ''}
            </div>
            <strong>${safe(item.BEM)}</strong>
            <small>PLAQUETA: ${safe(item.PLAQUETA)} · CÓDIGO: ${safe(item.CODIGO)}${sesaPatFull ? ` · SESA: ${safe(sesaPatFull)}` : ''}</small>
            <small>SETOR: ${safe(item.SETOR)} · LOCALIDADE: ${safe(item.LOCALIDADE)}${valStr ? ` · Valor Bruto SESA: ${safe(valStr)}` : ''}</small>
          </div>
          <button type="button" class="secondary btn-sm" id="btnCloseMatrixDetail">Fechar</button>
        </div>${renderDetailPostAuditHtml(String(item.CODIGO), false)}${renderDetailJustifHtml(String(item.CODIGO), isPhysLoc)}`;
    }
    box.classList.remove('hidden');
    if (scrollIntoView) {
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function handleCanvasTap(ev) {
    const canvas = $('scandiskCanvas');
    if (!canvas || !renderedItems.length) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    const { cols, cell, gap, pad } = gridLayout;
    const step = cell + gap;
    const col = Math.floor((x - pad) / step);
    const row = Math.floor((y - pad) / step);
    if (col < 0 || col >= cols || row < 0) return;
    const idx = row * cols + col;
    if (idx < 0 || idx >= renderedItems.length) return;

    const item = renderedItems[idx];
    selectedCodigo = String(item.CODIGO);
    renderCanvas();
    showAssetDetailByCodigo(selectedCodigo, true);
  }

  function findInMatrix(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return toast('Digite a plaqueta, código ou SP-... para localizar na matriz.');
    let target = null;
    const { matches } = findAssetsByCode(q);
    if (matches.length > 0) {
      target = matches[0];
    } else {
      const qLow = q.toLocaleLowerCase('pt-BR');
      target = catalogSorted.find((a) =>
        String(a.CODIGO) === q || a.PLAQUETA.toLocaleLowerCase('pt-BR').includes(qLow)
      ) || (includeInstrumentais ? instSorted.find((a) =>
        String(a.CODIGO) === q || a.PLAQUETA.toLocaleLowerCase('pt-BR').includes(qLow)
      ) : null) || SESA_ONLY.find((a) =>
        String(a.CODIGO).toUpperCase() === q.toUpperCase() || a.PLAQUETA.includes(q)
      ) || noTagItems.find((a) =>
        String(a.CODIGO).toUpperCase() === q.toUpperCase() ||
        a.CODIGO.toLocaleLowerCase('pt-BR').includes(qLow) ||
        a.BEM.toLocaleLowerCase('pt-BR').includes(qLow)
      );
    }
    if (!target) return toast('Patrimônio não encontrado na base.');

    selectedCodigo = String(target.CODIGO);
    if (target._source === 'inst' && !includeInstrumentais) {
      toast('Este item é um Instrumental. Ative "Incluir Instrumentais (8.880)" na matriz.');
      return;
    }
    if (selectedSector && target.SETOR !== selectedSector) selectedSector = target.SETOR;
    if (target._isNoTag) {
      statusFilter = isSpAbsorbed(target.CODIGO, activeLayer) ? 'notag_absorbed' : 'notag';
    } else {
      statusFilter = 'all';
    }
    if (target._source === 'sesa_only') sesaFilter = 'sesa_only';
    else sesaFilter = 'all';
    renderSectors();
    renderCanvas();
    showAssetDetailByCodigo(selectedCodigo, true);
  }

  function setActiveLayer(layerNum) {
    const target = Math.max(0, Math.min(4, Math.floor(Number(layerNum) || 0)));
    if (target === 4 && !l4CmeDefense.active) return;
    if (target === activeLayer) return;
    activeLayer = target;
    sectorStatsCache = null;
    if (activeLayer === 0 && (statusFilter === 'conciliado_sp' || statusFilter === 'conferido_cme' || statusFilter === 'justif_aceita' || statusFilter === 'notag_absorbed' || statusFilter === 'defesa_sesa_cme' || statusFilter === 'saneamento_mv_cme')) {
      statusFilter = 'all';
    } else if (activeLayer < 2 && (statusFilter === 'conciliado_sp' || statusFilter === 'conferido_cme' || statusFilter === 'notag_absorbed')) {
      statusFilter = 'all';
    } else if (activeLayer < 3 && statusFilter === 'justif_aceita') {
      statusFilter = 'all';
    } else if (activeLayer < 4 && (statusFilter === 'defesa_sesa_cme' || statusFilter === 'saneamento_mv_cme')) {
      statusFilter = 'all';
    }
    if (activeLayer >= 4 && !instLoaded) {
      ensureInstrumentaisLoaded().catch(() => {});
    }
    renderAll();
  }

  function registerPostExportColumns() {
    if (postExportColsRegistered || typeof DashboardExporter === 'undefined') return;
    postExportColsRegistered = true;
    DashboardExporter.registerColumns([
      { id: 'pos_camada', header: 'CAMADA_POS', type: 'text', getValue: (r) => r.posCamada || '' },
      { id: 'pos_tipo_ajuste', header: 'TIPO_AJUSTE_POS', type: 'text', getValue: (r) => r.posTipoAjuste || '' },
      { id: 'pos_codigo_sp', header: 'CODIGO_SP_VINCULADO', type: 'excel_text', getValue: (r) => r.posCodigoSp || '' },
      { id: 'pos_status', header: 'STATUS_POS_INVENTARIO', type: 'text', getValue: (r) => r.posStatus || '' }
    ]);
  }

  async function toggleIncludeInstrumentais(enabled) {
    includeInstrumentais = Boolean(enabled);
    if (includeInstrumentais && !instLoaded) {
      try {
        await ensureInstrumentaisLoaded();
      } catch {
        includeInstrumentais = false;
        const el = $('dashToggleInst');
        if (el) el.checked = false;
        toast('Falha ao carregar instrumentais. Verifique a conexão.');
        return;
      }
    }
    if (includeInstrumentais && !instSorted.length && INST_BASE.length) {
      instSorted = sortAssetsBySectorAndPlaqueta(INST_BASE);
    }
    sectorStatsCache = null;
    renderAll();
  }

  function setSesaFilter(val) {
    sesaFilter = val || 'all';
    if (sesaFilter === 'sesa_only') {
      statusFilter = 'all';
    } else if (statusFilter === 'sesa_only' && sesaFilter !== 'all') {
      statusFilter = 'all';
    }
    renderCanvas();
  }

  function setSectorSort(val) {
    sectorSort = val;
    renderSectors();
  }

  function setSectorSearch(val) {
    sectorSearch = val;
    renderSectors();
  }

  function setStatusFilter(val) {
    statusFilter = val;
    if (val === 'sesa_only' && sesaFilter !== 'all' && sesaFilter !== 'sesa_only') {
      sesaFilter = 'all';
    }
    renderCanvas();
  }

  function jumpToSesaFilter(targetSesa, targetStatus = 'pending') {
    selectedSector = '';
    sesaFilter = targetSesa || 'all';
    statusFilter = targetStatus || 'pending';
    renderSectors();
    renderCanvas();
    const matrixCard = $('scandiskTitle')?.closest ? $('scandiskTitle').closest('.dash-subcard') : null;
    const scrollTarget = matrixCard || $('scandiskWrap');
    if (scrollTarget && typeof scrollTarget.scrollIntoView === 'function') {
      scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function clearSectorFilter() {
    selectedSector = '';
    renderSectors();
    renderCanvas();
  }

  function syncTvButton() {
    $('btnTvMode').textContent = isTvMode ? '📺 Sair do Modo TV' : '📺 Modo TV';
    document.body.classList.toggle('tv-mode', isTvMode);
  }

  function exitTvMode() {
    if (!isTvMode) return;
    isTvMode = false;
    syncTvButton();
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  async function toggleTvMode() {
    isTvMode = !isTvMode;
    syncTvButton();
    if (isTvMode) {
      if (typeof DashboardExporter !== 'undefined') DashboardExporter.closeModal();
      if (document.documentElement.requestFullscreen) {
        try { await document.documentElement.requestFullscreen(); } catch {}
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      try { await document.exitFullscreen(); } catch {}
    }
    requestAnimationFrame(() => renderCanvas());
  }

  function onFullscreenChange() {
    if (!document.fullscreenElement && isTvMode) {
      // Keep layout responsive if user exited OS fullscreen via ESC
      isTvMode = false;
      syncTvButton();
    }
    requestAnimationFrame(() => renderCanvas());
  }

  function getExportSnapshot() {
    return {
      ready: catalogSorted.length > 0 && Boolean(lastApiData),
      activeLayer,
      l4DefenseMode: l4CmeDefense.mode,
      inventory: lastApiData?.inventory || {},
      serverTime: lastApiData?.serverTime || '',
      catalogSorted,
      instSorted,
      sesaOnly: SESA_ONLY,
      noTagItems,
      selectedSector,
      sesaFilter,
      statusFilter,
      includeInstrumentais,
      getPhysicalStatus,
      getItemStatus,
      isSesaOnlyPhysicallyFound,
      isSesaOnlyFound: (codStr) => isSesaOnlyFound(codStr, activeLayer),
      getSesaOnlyStatus: (codStr) => getSesaOnlyStatus(codStr, activeLayer),
      isSpAbsorbed: (spCode) => isSpAbsorbed(spCode, activeLayer),
      getPostAuditInfo: (codStr, isNoTag = false) => getPostAuditInfo(codStr, isNoTag, activeLayer),
      resolveSesaPatNumber,
      getSesaDedupKey,
      justifSummary,
      justifDetailsMap,
      justifPendingSet,
      justifAcceptedSet,
      justifReturnedSet,
      getJustifDetail: (codStr) => justifDetailsMap.get(String(codStr)) || null,
      getJustifCategoryForRow
    };
  }

  return {
    onCatalogReady,
    onInstLoaded,
    applyData,
    setJustifDetails,
    ensureJustifDetails,
    getJustifCategoryForRow,
    setActiveLayer,
    getActiveLayer: () => activeLayer,
    setWaterfallScope,
    getWaterfallScope: () => waterfallScope,
    computeWaterfallMetrics,
    getDashboardSesaBadgeInfo,
    showAssetDetailByCodigo,
    registerPostExportColumns,
    renderCanvas,
    handleCanvasTap,
    handleSectorCardClick,
    handleDetailClick,
    findInMatrix,
    toggleIncludeInstrumentais,
    setSesaFilter,
    setSectorSort,
    setSectorSearch,
    setStatusFilter,
    jumpToSesaFilter,
    clearSectorFilter,
    toggleTvMode,
    exitTvMode,
    onFullscreenChange,
    getExportSnapshot
  };
})();

// ============================================================================
// Exportador Filtrado do Painel Gerencial (Ciclo D — Excel BR + Extensível E)
// ============================================================================
const DashboardExporter = (() => {
  let modalOpen = false;
  let isLoadingInst = false;
  let isDownloading = false;
  let noticeMsg = '';
  let initialized = false;
  const extraColumns = [];

  function csvEscape(s) {
    const str = String(s ?? '');
    if (/[;"\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  }

  function csvSafeTextCell(v) {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return csvEscape(s);
  }

  function csvExcelTextCell(v) {
    const s = String(v ?? '').trim();
    if (!s) return '';
    if (/^\d+$/.test(s)) return csvEscape(`="${s}"`);
    return csvSafeTextCell(s);
  }

  function csvCurrencyBrCell(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num) || num <= 0) return '';
    return num.toFixed(2).replace('.', ',');
  }

  function formatCell(value, type = 'text') {
    if (type === 'excel_text') return csvExcelTextCell(value);
    if (type === 'currency_br') return csvCurrencyBrCell(value);
    return csvSafeTextCell(value);
  }

  const BASE_COLUMNS = [
    { id: 'plaqueta', header: 'PLAQUETA', type: 'excel_text', getValue: (r) => r.plaqueta },
    { id: 'bem', header: 'BEM', type: 'text', getValue: (r) => r.bem },
    { id: 'setor', header: 'SETOR', type: 'text', getValue: (r) => r.setor },
    { id: 'localidade', header: 'LOCALIDADE', type: 'text', getValue: (r) => r.localidade },
    { id: 'codigo_mv', header: 'CODIGO_MV', type: 'text', getValue: (r) => r.codigoMv },
    { id: 'status_inventario', header: 'STATUS_INVENTARIO', type: 'text', getValue: (r) => r.statusLabel },
    { id: 'categoria', header: 'CATEGORIA', type: 'text', getValue: (r) => r.categoria },
    { id: 'status_sesa', header: 'STATUS_SESA', type: 'text', getValue: (r) => r.sesaStatusLabel },
    { id: 'n_patrimonio_sesa', header: 'N_PATRIMONIO_SESA', type: 'excel_text', getValue: (r) => r.nPatrimonioSesa },
    { id: 'valor_bruto_sesa', header: 'VALOR_BRUTO_SESA', type: 'currency_br', getValue: (r) => r.valorBrutoSesa }
  ];

  function registerColumns(cols) {
    if (!Array.isArray(cols)) return;
    for (const col of cols) {
      if (!col || !col.id || !col.header || typeof col.getValue !== 'function') continue;
      const idx = extraColumns.findIndex((c) => c.id === col.id);
      const normalized = {
        id: String(col.id),
        header: String(col.header),
        type: col.type || 'text',
        getValue: col.getValue
      };
      if (idx >= 0) extraColumns[idx] = normalized;
      else extraColumns.push(normalized);
    }
  }

  function clearExtraColumns() {
    extraColumns.length = 0;
  }

  function getColumns() {
    return BASE_COLUMNS.concat(extraColumns);
  }

  const OFFICIAL_STATUS_LABELS = {
    found: 'Conferido OK',
    divergent: 'Divergente',
    missing: 'Não localizado',
    pending: 'Pendente',
    saneado_c1: 'Localizado (Saneado C1)',
    conciliado_sp: 'Conciliado (Sem Plaqueta)',
    conferido_cme: 'Conferido Nominal (CME)',
    justif_aceita: 'Justificado Aceito (C3)',
    defesa_sesa_cme: 'Em Defesa SESA (CME — C4)',
    saneamento_mv_cme: 'Saneamento Interno MV (CME — C4)'
  };

  function getOfficialSesaLabel(code) {
    if (code === 'C') return 'Extravio 897130201';
    if (code === 'P') return 'Patrimonial';
    return 'Só no MV';
  }

  function matchesJustifFilter(justifFilter, codStr, isPhysicallyLocated, snap) {
    if (!justifFilter || justifFilter === 'all') return true;
    const cat = typeof snap.getJustifCategoryForRow === 'function'
      ? snap.getJustifCategoryForRow(codStr, isPhysicallyLocated)
      : 'sem_justif';
    if (justifFilter === 'ja_justif') {
      return cat === 'pendente_analise' || cat === 'aceita' || cat === 'devolvida';
    }
    return cat === justifFilter;
  }

  function buildPosExportMeta(codStr, isNoTag, snap) {
    const info = typeof snap.getPostAuditInfo === 'function'
      ? snap.getPostAuditInfo(codStr, isNoTag)
      : null;
    if (!info) {
      return { posCamada: '', posTipoAjuste: '', posCodigoSp: '', posStatus: '' };
    }
    return {
      posCamada: info.camada || '',
      posTipoAjuste: info.tipoAjuste || '',
      posCodigoSp: info.refVinculo || '',
      posStatus: info.statusLabel || ''
    };
  }

  function collectRows(filters, snap) {
    if (!snap || !snap.ready) return [];
    const sector = String(filters?.sector || '').trim();
    const status = String(filters?.status || 'all').trim();
    const sesa = String(filters?.sesa || 'all').trim();
    const justifFilter = String(filters?.justif || 'all').trim();
    const includeInst = Boolean(filters?.includeInst);
    const rows = [];

    if (status === 'notag' || status === 'notag_absorbed') {
      const wantAbsorbed = status === 'notag_absorbed';
      for (const nt of snap.noTagItems || []) {
        const isAbs = typeof snap.isSpAbsorbed === 'function' ? snap.isSpAbsorbed(nt.CODIGO) : false;
        if (wantAbsorbed !== isAbs) continue;
        const sec = nt.SETOR || 'SEM SETOR';
        if (sector && sec !== sector) continue;
        const posMeta = buildPosExportMeta(nt.CODIGO, true, snap);
        rows.push({
          plaqueta: nt.PLAQUETA || nt.CODIGO || '',
          bem: nt.BEM || '',
          setor: sec,
          localidade: nt.LOCALIDADE || '',
          codigoMv: nt.CODIGO || '',
          statusKey: wantAbsorbed ? 'notag_absorbed' : 'notag',
          statusLabel: wantAbsorbed ? 'Sem Plaqueta Absorvida (Vinculada)' : 'Sem Plaqueta (Sobra Física)',
          categoria: 'Sem Plaqueta',
          sesaStatusCode: '',
          sesaStatusLabel: '',
          nPatrimonioSesa: '',
          valorBrutoSesa: 0,
          dedupKey: nt.CODIGO || '',
          ...posMeta,
          raw: nt
        });
      }
      return rows;
    }

    if (sesa !== 'sesa_only') {
      const pool = (includeInst && snap.instSorted?.length)
        ? snap.catalogSorted.concat(snap.instSorted)
        : snap.catalogSorted;

      for (const a of pool) {
        const sec = a.SETOR || 'SEM SETOR';
        if (sector && sec !== sector) continue;
        if (sesa !== 'all' && a.SESA_STATUS !== sesa) continue;

        const isInst = a._source === 'inst';
        const codStr = String(a.CODIGO);
        const st = snap.getItemStatus(codStr, isInst);
        if (status !== 'all' && st !== status) continue;
        const isPhysLoc = st === 'found' || st === 'divergent' || st === 'saneado_c1';
        if (!matchesJustifFilter(justifFilter, codStr, isPhysLoc, snap)) continue;

        const posMeta = buildPosExportMeta(codStr, false, snap);
        const rowStLabel = st === 'defesa_sesa_cme'
          ? (snap.l4DefenseMode === 'aceito' ? 'Aceito SESA (CME — C4)' : 'Em Defesa SESA (CME — C4)')
          : (OFFICIAL_STATUS_LABELS[st] || 'Pendente');
        rows.push({
          plaqueta: a.PLAQUETA || '',
          bem: a.BEM || '',
          setor: sec,
          localidade: a.LOCALIDADE || '',
          codigoMv: codStr,
          statusKey: st,
          statusLabel: rowStLabel,
          categoria: isInst ? 'Instrumental' : 'Regular',
          sesaStatusCode: a.SESA_STATUS || 'N',
          sesaStatusLabel: getOfficialSesaLabel(a.SESA_STATUS),
          nPatrimonioSesa: snap.resolveSesaPatNumber(a),
          valorBrutoSesa: Number(a.VALOR_BRUTO || 0) || 0,
          dedupKey: snap.getSesaDedupKey(a),
          ...posMeta,
          raw: a
        });
      }
    }

    if (sesa === 'sesa_only' || sesa === 'all') {
      for (const a of snap.sesaOnly || []) {
        const sec = a.SETOR || 'BASE SESA';
        if (sector && sec !== sector) continue;
        const codStr = String(a.CODIGO);
        const sst = typeof snap.getSesaOnlyStatus === 'function'
          ? snap.getSesaOnlyStatus(codStr)
          : (snap.isSesaOnlyFound(codStr) ? 'sesa_only' : 'sesa_only_pend');
        const isFound = sst !== 'sesa_only_pend';
        const isPhysFound = sst === 'sesa_only' || sst === 'saneado_c1';

        if (sesa === 'all') {
          if (!isFound) continue;
          if (status !== 'all') {
            if (status === 'found' && !isPhysFound) continue;
            if (status !== 'found' && status !== sst) continue;
          }
        } else {
          if (status === 'found' && !isPhysFound) continue;
          else if (status === 'pending' && isFound) continue;
          else if (status === 'conciliado_sp' && sst !== 'conciliado_sp') continue;
          else if (status === 'justif_aceita' && sst !== 'justif_aceita') continue;
          else if (status === 'saneado_c1' && sst !== 'saneado_c1') continue;
          else if (status === 'divergent' || status === 'missing' || status === 'conferido_cme' || status === 'defesa_sesa_cme' || status === 'saneamento_mv_cme') continue;
        }
        if (!matchesJustifFilter(justifFilter, codStr, isPhysFound, snap)) continue;

        const isPat = a.SESA_STATUS === 'P';
        const statusLabel = sst === 'sesa_only'
          ? 'Localizado (Só na SESA)'
          : (OFFICIAL_STATUS_LABELS[sst] ? `${OFFICIAL_STATUS_LABELS[sst]} (Só na SESA)` : 'Pendente (Só na SESA)');
        const posMeta = buildPosExportMeta(codStr, false, snap);
        rows.push({
          plaqueta: a.PLAQUETA || '',
          bem: a.BEM || '',
          setor: sec,
          localidade: a.LOCALIDADE || 'BASE_SESA',
          codigoMv: codStr,
          statusKey: sst,
          statusLabel,
          categoria: 'Só na SESA',
          sesaStatusCode: isPat ? 'P' : 'C',
          sesaStatusLabel: isPat ? 'Só na SESA - Patrimonial' : 'Só na SESA - Extravio 897130201',
          nPatrimonioSesa: snap.resolveSesaPatNumber(a),
          valorBrutoSesa: Number(a.VALOR_BRUTO || 0) || 0,
          dedupKey: snap.getSesaDedupKey(a),
          ...posMeta,
          raw: a
        });
      }
    }

    return rows;
  }

  function sortRows(rows, sortMode = 'locality') {
    const copy = [...rows];
    copy.sort((a, b) => {
      if (sortMode === 'value_desc') {
        const vCmp = (b.valorBrutoSesa || 0) - (a.valorBrutoSesa || 0);
        if (vCmp !== 0) return vCmp;
      }
      const sCmp = a.setor.localeCompare(b.setor, 'pt-BR');
      if (sCmp !== 0) return sCmp;
      const lCmp = a.localidade.localeCompare(b.localidade, 'pt-BR');
      if (lCmp !== 0) return lCmp;
      if (sortMode !== 'value_desc') {
        const bCmp = a.bem.localeCompare(b.bem, 'pt-BR');
        if (bCmp !== 0) return bCmp;
      }
      return a.plaqueta.localeCompare(b.plaqueta, 'pt-BR');
    });
    return copy;
  }

  function summarizeRows(rows) {
    const seenTotal = new Map();
    const seenExt = new Map();
    let extravioRows = 0;

    for (const r of rows) {
      if (r.sesaStatusCode === 'C' || r.sesaStatusCode === 'P') {
        if (!seenTotal.has(r.dedupKey)) seenTotal.set(r.dedupKey, Number(r.valorBrutoSesa || 0) || 0);
      }
      if (r.sesaStatusCode === 'C') {
        extravioRows++;
        if (!seenExt.has(r.dedupKey)) seenExt.set(r.dedupKey, Number(r.valorBrutoSesa || 0) || 0);
      }
    }

    let totalValorBruto = 0;
    seenTotal.forEach((v) => { totalValorBruto += v; });
    let extravioValorBruto = 0;
    seenExt.forEach((v) => { extravioValorBruto += v; });

    return {
      count: rows.length,
      totalUniqueSesa: seenTotal.size,
      totalValorBruto,
      extravioRows,
      extravioUnique: seenExt.size,
      extravioValorBruto
    };
  }

  function buildCsv(rows, ctx = {}) {
    const cols = getColumns();
    const headerLine = cols.map((c) => csvSafeTextCell(c.header)).join(';');
    const lines = [headerLine];
    for (const row of rows) {
      lines.push(cols.map((c) => formatCell(c.getValue(row, ctx), c.type)).join(';'));
    }
    return `\uFEFF${lines.join('\r\n')}`;
  }

  function slugify(str, maxLen = 32) {
    const clean = String(str ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return clean.slice(0, maxLen) || 'GERAL';
  }

  function buildFilename(filters, snap, now = new Date()) {
    const invId = slugify(snap?.inventory?.inventarioId || snap?.inventory?.sessionCode || 'INVENTARIO', 24).replace(/_/g, '-');
    const secSlug = filters?.sector ? slugify(filters.sector, 32) : 'TODOS_SETORES';
    const statusMap = {
      all: 'TODOS',
      pending: 'PENDENTES',
      found: 'CONFERIDOS',
      divergent: 'DIVERGENTES',
      missing: 'NAO_LOCALIZADOS',
      saneado_c1: 'SANEADOS_C1',
      conciliado_sp: 'CONCILIADOS_SP',
      conferido_cme: 'CONFERIDOS_CME',
      justif_aceita: 'JUSTIF_ACEITAS',
      defesa_sesa_cme: 'DEFESA_SESA_CME',
      saneamento_mv_cme: 'SANEAMENTO_MV_CME',
      notag: 'SEM_PLAQUETA',
      notag_absorbed: 'SEM_PLAQUETA_ABSORVIDA'
    };
    const stSlug = statusMap[filters?.status] || 'TODOS';
    const parts = [invId];
    if ((snap?.activeLayer || 0) > 0) parts.push(`CAMADA${snap.activeLayer}`);
    parts.push(secSlug, stSlug);
    if (filters?.status !== 'notag' && filters?.status !== 'notag_absorbed') {
      const sesaMap = {
        C: 'EXTRAVIO_897130201',
        P: 'PATRIMONIAL_SESA',
        N: 'SO_MV',
        sesa_only: 'SO_SESA'
      };
      if (sesaMap[filters?.sesa]) parts.push(sesaMap[filters.sesa]);
      if (filters?.includeInst && filters?.sesa !== 'sesa_only') parts.push('INST');
      const jMap = {
        sem_justif: 'SEM_JUSTIF',
        ja_justif: 'JUSTIFICADOS',
        pendente_analise: 'JUSTIF_PENDENTE',
        aceita: 'JUSTIF_ACEITA',
        devolvida: 'JUSTIF_DEVOLVIDA',
        loc_after: 'LOC_APOS_JUSTIF'
      };
      if (jMap[filters?.justif]) parts.push(jMap[filters.justif]);
    }
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    parts.push(ts);
    return `${parts.join('_')}.csv`;
  }

  function formatMoneyBr(val) {
    return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function buildSummaryText(filters, summary, snap) {
    const invId = snap?.inventory?.inventarioId || snap?.inventory?.sessionCode || 'Inventário';
    const secLabel = filters?.sector || 'Todos os setores';
    const stLabels = {
      all: 'todos os status',
      pending: 'pendentes',
      found: 'conferidos OK',
      divergent: 'divergentes',
      missing: 'não localizados',
      saneado_c1: 'saneados C1',
      conciliado_sp: 'conciliados sem plaqueta',
      conferido_cme: 'conferidos nominais CME',
      justif_aceita: 'justificados aceitos',
      notag: 'sem plaqueta (sobra física)',
      notag_absorbed: 'sem plaqueta absorvida'
    };
    const stText = stLabels[filters?.status] || 'itens';
    const layerPrefix = (snap?.activeLayer || 0) > 0 ? ` · Camada ${snap.activeLayer}` : '';
    const basePart = `${invId}${layerPrefix} · ${secLabel} · ${summary.count.toLocaleString('pt-BR')} ${stText}`;
    let out = basePart;
    if (filters?.status !== 'notag' && filters?.status !== 'notag_absorbed') {
      if (summary.extravioRows > 0) {
        out = `${basePart} (${summary.extravioUnique.toLocaleString('pt-BR')} Extravio 897130201 · ${formatMoneyBr(summary.extravioValorBruto)})`;
      } else if (filters?.sesa === 'P' && filters?.status === 'pending' && summary.totalValorBruto > 0) {
        out = `${basePart} (${summary.totalUniqueSesa.toLocaleString('pt-BR')} Patrimonial SESA em risco de Extravio · ${formatMoneyBr(summary.totalValorBruto)})`;
      } else if (summary.totalValorBruto > 0) {
        out = `${basePart} (Valor SESA: ${formatMoneyBr(summary.totalValorBruto)})`;
      }
      if (typeof SessionManager !== 'undefined' && typeof SessionManager.getKnownJustifCode === 'function') {
        const knownCode = SessionManager.getKnownJustifCode(snap?.inventory?.inventarioId || '');
        if (knownCode) {
          out += `\nJustificar pendências: ${buildJustifDeepLink(knownCode, filters?.sector || '')}`;
        }
      }
    }
    return out;
  }

  function getAvailableSectors(snap, filters) {
    const set = new Set();
    if (filters.status === 'notag' || filters.status === 'notag_absorbed') {
      const wantAbs = filters.status === 'notag_absorbed';
      for (const nt of snap.noTagItems || []) {
        const isAbs = typeof snap.isSpAbsorbed === 'function' ? snap.isSpAbsorbed(nt.CODIGO) : false;
        if (wantAbs === isAbs) set.add(nt.SETOR || 'SEM SETOR');
      }
    } else if (filters.sesa === 'sesa_only') {
      for (const a of snap.sesaOnly || []) set.add(a.SETOR || 'BASE SESA');
    } else {
      for (const a of snap.catalogSorted || []) set.add(a.SETOR || 'SEM SETOR');
      if (filters.includeInst) {
        for (const a of snap.instSorted || []) set.add(a.SETOR || 'SEM SETOR');
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }

  function readFilters() {
    return {
      sector: $('expSector')?.value || '',
      status: $('expStatus')?.value || 'all',
      sesa: $('expSesa')?.value || 'all',
      sort: $('expSort')?.value || 'locality',
      justif: $('expJustif')?.value || 'all',
      includeInst: Boolean($('expIncludeInst')?.checked)
    };
  }

  function populateSectorSelect(snap, filters, preferredSector) {
    const sel = $('expSector');
    if (!sel) return;
    const list = getAvailableSectors(snap, filters);
    sel.innerHTML = '<option value="">Todos os setores</option>';
    for (const s of list) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      sel.append(opt);
    }
    if (preferredSector && list.includes(preferredSector)) {
      sel.value = preferredSector;
    } else {
      sel.value = '';
      if (preferredSector) {
        noticeMsg = `Setor ajustado para "Todos os setores" porque "${preferredSector}" não possui itens neste escopo.`;
      }
    }
  }

  function syncDisabledFields(filters, snap) {
    const isNoTag = filters.status === 'notag' || filters.status === 'notag_absorbed';
    const isSesaOnly = !isNoTag && filters.sesa === 'sesa_only';
    const activeLayer = Number(snap?.activeLayer || 0);

    const statusEl = $('expStatus');
    if (statusEl) {
      for (const opt of statusEl.options) {
        const reqLayer = Number(opt.dataset?.posLayer || 0);
        const allow = reqLayer === 0 || activeLayer >= reqLayer;
        opt.hidden = !allow;
        opt.disabled = !allow;
      }
      if (statusEl.selectedOptions?.[0]?.disabled) {
        statusEl.value = 'all';
        filters.status = 'all';
      }
    }

    const layerBanner = $('expLayerBanner');
    if (layerBanner) {
      if (activeLayer > 0) {
        const l4Ctx = activeLayer === 4
          ? (snap?.l4DefenseMode === 'aceito' ? ' · Homologado — Aceito SESA' : ' · Cenário projetado — Em defesa SESA')
          : '';
        layerBanner.textContent = `Exportando visão da Camada ${activeLayer}${l4Ctx} (inclui colunas CAMADA_POS, TIPO_AJUSTE_POS, CODIGO_SP_VINCULADO e STATUS_POS_INVENTARIO).`;
        layerBanner.classList.remove('hidden');
      } else {
        layerBanner.textContent = '';
        layerBanner.classList.add('hidden');
      }
    }

    const sesaEl = $('expSesa');
    const sesaWrap = $('expSesaWrap');
    if (sesaEl) sesaEl.disabled = isNoTag;
    if (sesaWrap) sesaWrap.classList.toggle('exp-field-disabled', isNoTag);

    const instEl = $('expIncludeInst');
    const instWrap = $('expInstWrap');
    const disableInst = isNoTag || isSesaOnly;
    if (instEl) instEl.disabled = disableInst;
    if (instWrap) instWrap.classList.toggle('exp-field-disabled', disableInst);

    const justifEl = $('expJustif');
    const justifWrap = $('expJustifWrap');
    if (justifEl) justifEl.disabled = isNoTag;
    if (justifWrap) justifWrap.classList.toggle('exp-field-disabled', isNoTag);
  }

  function syncPresetButtons(filters) {
    const isPendingPreset = filters.status === 'pending' && filters.sesa === 'all';
    const isExtPreset = filters.status === 'pending' && filters.sesa === 'C';
    const isPatRiskPreset = filters.status === 'pending' && filters.sesa === 'P';
    const btnPending = $('btnExpPresetPending');
    const btnExt = $('btnExpPresetExtravio');
    const btnPatRisk = $('btnExpPresetPatRisk');
    if (btnPending) {
      btnPending.classList.toggle('active', isPendingPreset);
      btnPending.setAttribute('aria-pressed', isPendingPreset ? 'true' : 'false');
    }
    if (btnExt) {
      btnExt.classList.toggle('active', isExtPreset);
      btnExt.setAttribute('aria-pressed', isExtPreset ? 'true' : 'false');
    }
    if (btnPatRisk) {
      btnPatRisk.classList.toggle('active', isPatRiskPreset);
      btnPatRisk.setAttribute('aria-pressed', isPatRiskPreset ? 'true' : 'false');
    }
  }

  function updatePreview() {
    if (!modalOpen) return;
    const snap = DashboardRenderer.getExportSnapshot();
    const filters = readFilters();
    syncDisabledFields(filters, snap);
    syncPresetButtons(filters);

    const box = $('expSummary');
    const dlBtn = $('btnExpDownloadCsv');
    const copyBtn = $('btnExpCopySummary');

    if (isLoadingInst) {
      box.className = 'exp-summary';
      box.innerHTML = '<strong>Carregando 8.880 instrumentais...</strong><span>Aguarde alguns instantes para calcular a prévia completa.</span>';
      if (dlBtn) dlBtn.disabled = true;
      if (copyBtn) copyBtn.disabled = true;
      return;
    }

    const rows = collectRows(filters, snap);
    const summary = summarizeRows(rows);
    const notes = [];
    if (noticeMsg) notes.push(noticeMsg);

    if (filters.status === 'notag' || filters.status === 'notag_absorbed') {
      notes.push('Filtro SESA e Instrumentais não se aplicam a Sobras Físicas (Sem Plaqueta).');
    } else if (filters.sesa === 'sesa_only' && (filters.status === 'divergent' || filters.status === 'missing')) {
      notes.push('Itens "Só na SESA" possuem apenas status Pendente ou Localizado.');
    }

    if (summary.count === 0) {
      box.className = 'exp-summary is-empty';
      box.innerHTML = `<strong>0 itens encontrados neste filtro</strong><span>Ajuste o setor, status ou filtro SESA para liberar a exportação.</span>${notes.length ? `<small>${safe(notes.join(' · '))}</small>` : ''}`;
      if (dlBtn && !isDownloading) dlBtn.disabled = true;
      if (copyBtn) copyBtn.disabled = true;
      return;
    }

    let detailLine = '';
    if (filters.status === 'notag') {
      detailLine = `Sobras físicas registradas sem plaqueta no inventário`;
    } else {
      const parts = [];
      if (summary.extravioRows > 0) {
        parts.push(`Extravio 897130201: ${summary.extravioUnique.toLocaleString('pt-BR')} único(s) · ${formatMoneyBr(summary.extravioValorBruto)}`);
      }
      if (summary.totalValorBruto > 0 && summary.totalValorBruto !== summary.extravioValorBruto) {
        if (filters.sesa === 'P' && filters.status === 'pending') {
          parts.push(`Patrimonial SESA em risco de Extravio: ${summary.totalUniqueSesa.toLocaleString('pt-BR')} único(s) · ${formatMoneyBr(summary.totalValorBruto)}`);
        } else {
          parts.push(`Total SESA (dedup.): ${formatMoneyBr(summary.totalValorBruto)}`);
        }
      }
      if (!parts.length) {
        parts.push(filters.sesa === 'N' ? 'Itens exclusivos do MV (sem vínculo SESA)' : 'Sem valor SESA cadastrado');
      }
      detailLine = parts.join(' · ');
    }

    box.className = 'exp-summary';
    box.innerHTML = `<strong>${summary.count.toLocaleString('pt-BR')} ${summary.count === 1 ? 'item selecionado' : 'itens selecionados'}</strong><span>${safe(detailLine)}</span>${notes.length ? `<small>${safe(notes.join(' · '))}</small>` : ''}`;
    if (dlBtn && !isDownloading) dlBtn.disabled = false;
    if (copyBtn) copyBtn.disabled = false;
  }

  function refreshPreviewOnly() {
    if (!modalOpen || isLoadingInst) return;
    updatePreview();
  }

  function downloadCsvSafe(content, filename) {
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function openModal() {
    const snap = DashboardRenderer.getExportSnapshot();
    if (!snap.ready) {
      toast('Aguarde o carregamento do painel antes de exportar.');
      return;
    }

    noticeMsg = '';
    if (typeof JustificationManager !== 'undefined' && typeof JustificationManager.registerExportColumns === 'function') {
      JustificationManager.registerExportColumns();
    }
    if (typeof DashboardRenderer.registerPostExportColumns === 'function') {
      DashboardRenderer.registerPostExportColumns();
    }
    const allowedStatuses = new Set(['pending', 'missing', 'notag', 'notag_absorbed', 'conciliado_sp', 'conferido_cme', 'justif_aceita']);
    const initialStatus = allowedStatuses.has(snap.statusFilter)
      ? snap.statusFilter
      : 'all';
    const initialSesa = snap.sesaFilter || 'all';
    const initialInst = Boolean(snap.includeInstrumentais);

    $('expStatus').value = initialStatus;
    $('expSesa').value = initialSesa;
    $('expSort').value = 'locality';
    if ($('expJustif')) $('expJustif').value = 'all';
    $('expIncludeInst').checked = initialInst;

    const initialFilters = {
      sector: snap.selectedSector || '',
      status: initialStatus,
      sesa: initialSesa,
      sort: 'locality',
      justif: 'all',
      includeInst: initialInst
    };
    populateSectorSelect(snap, initialFilters, snap.selectedSector || '');
    modalOpen = true;
    $('dashExportModal').classList.remove('hidden');
    updatePreview();
    if (typeof DashboardRenderer.ensureJustifDetails === 'function') {
      DashboardRenderer.ensureJustifDetails(true)
        .then((ok) => { if (ok && modalOpen) updatePreview(); })
        .catch(() => {});
    }
  }

  function closeModal() {
    if (!modalOpen) return;
    modalOpen = false;
    noticeMsg = '';
    $('dashExportModal')?.classList.add('hidden');
  }

  async function onIncludeInstChange(checked) {
    noticeMsg = '';
    const snapBefore = DashboardRenderer.getExportSnapshot();
    const prevSector = $('expSector')?.value || '';

    if (checked && !instLoaded) {
      isLoadingInst = true;
      updatePreview();
      try {
        await ensureInstrumentaisLoaded();
      } catch {
        $('expIncludeInst').checked = false;
        isLoadingInst = false;
        toast('Falha ao carregar instrumentais. Verifique a conexão.');
        updatePreview();
        return;
      }
      isLoadingInst = false;
    }

    const snap = DashboardRenderer.getExportSnapshot();
    populateSectorSelect(snap, readFilters(), prevSector || snapBefore.selectedSector || '');
    updatePreview();
  }

  function onScopeOrFilterChange(refreshSectors = false) {
    noticeMsg = '';
    const snap = DashboardRenderer.getExportSnapshot();
    const filters = readFilters();
    if (refreshSectors) {
      populateSectorSelect(snap, filters, filters.sector);
    }
    updatePreview();
  }

  function applyPreset(preset) {
    noticeMsg = '';
    const cur = readFilters();
    const prevSector = cur.sector;

    if (preset === 'pending') {
      const alreadyActive = cur.status === 'pending' && cur.sesa === 'all';
      $('expStatus').value = alreadyActive ? 'all' : 'pending';
      $('expSesa').value = 'all';
    } else if (preset === 'extravio') {
      const alreadyActive = cur.status === 'pending' && cur.sesa === 'C';
      $('expStatus').value = alreadyActive ? 'all' : 'pending';
      $('expSesa').value = alreadyActive ? 'all' : 'C';
    } else if (preset === 'pat_risk') {
      const alreadyActive = cur.status === 'pending' && cur.sesa === 'P';
      $('expStatus').value = alreadyActive ? 'all' : 'pending';
      $('expSesa').value = alreadyActive ? 'all' : 'P';
      if (!alreadyActive && $('expSort')) $('expSort').value = 'value_desc';
    }

    const nextFilters = readFilters();
    const snap = DashboardRenderer.getExportSnapshot();
    syncDisabledFields(nextFilters, snap);
    populateSectorSelect(snap, nextFilters, prevSector);
    updatePreview();
  }

  function handleDownload() {
    if (isLoadingInst || isDownloading) return;
    if (typeof JustificationManager !== 'undefined' && typeof JustificationManager.registerExportColumns === 'function') {
      JustificationManager.registerExportColumns();
    }
    if (typeof DashboardRenderer.registerPostExportColumns === 'function') {
      DashboardRenderer.registerPostExportColumns();
    }
    const snap = DashboardRenderer.getExportSnapshot();
    if (!snap.ready) return;
    const filters = readFilters();
    const rawRows = collectRows(filters, snap);
    if (!rawRows.length) return;

    const btn = $('btnExpDownloadCsv');
    isDownloading = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Gerando CSV...';
    }
    try {
      const sorted = sortRows(rawRows, filters.sort);
      const csv = buildCsv(sorted, { snapshot: snap, filters });
      const filename = buildFilename(filters, snap, new Date());
      downloadCsvSafe(csv, filename);
      toast(`Planilha exportada (${sorted.length.toLocaleString('pt-BR')} ${sorted.length === 1 ? 'item' : 'itens'}).`);
    } finally {
      setTimeout(() => {
        isDownloading = false;
        if (btn) btn.textContent = 'Baixar CSV (Excel)';
        if (modalOpen) updatePreview();
      }, 400);
    }
  }

  function handleCopySummary() {
    if (isLoadingInst) return;
    const snap = DashboardRenderer.getExportSnapshot();
    if (!snap.ready) return;
    const filters = readFilters();
    const rows = collectRows(filters, snap);
    if (!rows.length) return;
    const summary = summarizeRows(rows);
    const text = buildSummaryText(filters, summary, snap);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text)
        .then(() => toast('Resumo copiado para colar no WhatsApp!'))
        .catch(() => prompt('Copie o resumo:', text));
    } else {
      prompt('Copie o resumo:', text);
    }
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const modal = $('dashExportModal');
    if (!modal) return;

    $('btnExpClose').onclick = closeModal;
    $('btnExpCancel').onclick = closeModal;
    modal.addEventListener('click', (ev) => {
      if (ev.target === modal) closeModal();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && modalOpen) closeModal();
    });

    $('btnExpPresetPending').onclick = () => applyPreset('pending');
    $('btnExpPresetExtravio').onclick = () => applyPreset('extravio');
    if ($('btnExpPresetPatRisk')) $('btnExpPresetPatRisk').onclick = () => applyPreset('pat_risk');
    $('expSector').onchange = () => onScopeOrFilterChange(false);
    $('expStatus').onchange = () => onScopeOrFilterChange(true);
    $('expSesa').onchange = () => onScopeOrFilterChange(true);
    $('expSort').onchange = () => onScopeOrFilterChange(false);
    if ($('expJustif')) $('expJustif').onchange = () => onScopeOrFilterChange(false);
    $('expIncludeInst').onchange = (e) => onIncludeInstChange(Boolean(e.target.checked));
    $('btnExpDownloadCsv').onclick = handleDownload;
    $('btnExpCopySummary').onclick = handleCopySummary;
  }

  return {
    init,
    openModal,
    closeModal,
    isOpen: () => modalOpen,
    refreshPreviewOnly,
    registerColumns,
    clearExtraColumns,
    getColumns,
    collectRows,
    sortRows,
    summarizeRows,
    buildCsv,
    buildFilename,
    buildSummaryText,
    _helpers: { csvEscape, csvSafeTextCell, csvExcelTextCell, csvCurrencyBrCell, formatCell }
  };
})();

// ============================================================================
// Gestão de Sessão Multi-Dia, Portal de 3 Botões e Polling Silencioso
// ============================================================================
const SessionManager = (() => {
  let state = loadState();
  let pendingAuth = null; // { authToken, manager, inventories }
  let justifCodesByInv = state?.justifCodes && typeof state.justifCodes === 'object' ? { ...state.justifCodes } : {};
  let knownInventories = [];
  let currentView = 'portal';
  let checkTimer = null;
  let dashPollTimer = null;
  let lastDashIsActive = false;

  function loadState() {
    try {
      const raw = localStorage.getItem(AUTH_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      return s && (s.sessionCode || s.queryCode) ? s : null;
    } catch {
      return null;
    }
  }

  function saveState(next) {
    state = next;
    try {
      if (!next) localStorage.removeItem(AUTH_KEY);
      else localStorage.setItem(AUTH_KEY, JSON.stringify(next));
    } catch {}
    syncSessionUI();
  }

  function getCode() {
    return state?.sessionCode || '';
  }

  function getInventarioId() {
    return state?.inventarioId || '';
  }

  function isManager() {
    return Boolean(state && state.role === 'manager' && state.managerToken);
  }

  function openSubPanel(panelId) {
    ['managerPanel', 'joinPanel', 'watchPanel', 'justifJoinPanel'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      if (id === panelId) el.classList.toggle('hidden');
      else el.classList.add('hidden');
    });
  }

  function populateMgrJustifInvSelect() {
    const sel = $('mgrJustifInvSelect');
    if (!sel) return;
    const prev = sel.value;
    const seen = new Set();
    const list = [];
    for (const inv of knownInventories) {
      const id = String(inv?.inventarioId || '').trim().toUpperCase();
      if (id && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    const activeId = getInventarioId();
    if (activeId && !seen.has(activeId)) {
      seen.add(activeId);
      list.unshift(activeId);
    }
    for (const id of Object.keys(justifCodesByInv || {})) {
      const up = String(id || '').trim().toUpperCase();
      if (up && !seen.has(up)) {
        seen.add(up);
        list.push(up);
      }
    }
    sel.innerHTML = '';
    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Nenhum inventário encontrado';
      sel.append(opt);
      return;
    }
    for (const id of list) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      sel.append(opt);
    }
    if (prev && list.includes(prev)) sel.value = prev;
    else if (activeId && list.includes(activeId)) sel.value = activeId;
    else sel.value = list[0];
  }

  function renderManagerJustifBox() {
    const box = $('managerJustifBox');
    if (!box) return;
    const canManage = isManager() || Boolean(pendingAuth);
    if (!canManage) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    populateMgrJustifInvSelect();

    const invId = String($('mgrJustifInvSelect')?.value || getInventarioId() || '').trim().toUpperCase();
    const cfg = invId ? (justifCodesByInv?.[invId] || null) : null;
    const pill = $('mgrJustifStatusPill');
    const activeBox = $('mgrJustifActiveState');
    const inactiveBox = $('mgrJustifInactiveState');

    if (cfg && cfg.status === 'ABERTA' && cfg.justifCode) {
      if (pill) {
        pill.textContent = 'Aberta';
        pill.className = 'pill ok';
      }
      if (activeBox) activeBox.classList.remove('hidden');
      if (inactiveBox) inactiveBox.classList.add('hidden');
      if ($('mgrJustifCodeValue')) $('mgrJustifCodeValue').textContent = cfg.justifCode;
      if ($('mgrJustifMeta')) {
        $('mgrJustifMeta').textContent = `Aberta por ${cfg.openedByName || '—'} em ${cfg.openedAt || '—'}`;
      }
    } else {
      if (pill) {
        pill.textContent = cfg?.status === 'ENCERRADA' ? 'Encerrada' : 'Inativa';
        pill.className = cfg?.status === 'ENCERRADA' ? 'pill warn' : 'pill';
      }
      if (activeBox) activeBox.classList.add('hidden');
      if (inactiveBox) inactiveBox.classList.remove('hidden');
      if ($('mgrJustifClosedMeta')) {
        $('mgrJustifClosedMeta').textContent = cfg?.status === 'ENCERRADA'
          ? `Último código (${cfg.justifCode || '—'}) encerrado por ${cfg.closedByName || '—'} em ${cfg.closedAt || '—'}.`
          : 'Nenhum código de justificativas aberto para este inventário.';
      }
    }
    if ($('btnMgrOpenJustif')) $('btnMgrOpenJustif').disabled = !invId;
  }

  function getKnownJustifCode(invId) {
    if (!isManager() && !pendingAuth) return '';
    const target = String(invId || getInventarioId() || '').trim().toUpperCase();
    if (!target) return '';
    const cfg = justifCodesByInv?.[target];
    if (cfg && cfg.status === 'ABERTA' && cfg.justifCode) {
      return normalizeJustifCodeClient(cfg.justifCode);
    }
    return '';
  }

  function syncSessionUI() {
    const code = getCode();
    const invId = getInventarioId();
    const headerBadge = $('sessionBadge');
    const activePill = $('activeSessionPill');
    const endBtn = $('btnCollectorEnd');
    const dashCollect = $('btnDashToCollect');

    if (code || invId) {
      const badgeLabel = invId && code ? `${invId} · ${code}` : (code || invId);
      headerBadge.textContent = badgeLabel;
      headerBadge.className = 'hbadge ok';
      headerBadge.classList.remove('hidden');
      activePill.textContent = invId ? `Sessão: ${invId} (${code})` : `Sessão ativa: ${code}`;
    } else {
      headerBadge.classList.add('hidden');
      activePill.textContent = 'Sessão ativa: —';
    }

    if (isManager()) {
      endBtn.classList.remove('hidden');
      $('managerLoginForm').classList.add('hidden');
      $('managerChoiceBox').classList.add('hidden');
      $('managerActiveBox').classList.remove('hidden');
      $('mgrInventarioId').textContent = invId || 'SEM INV_ID';
      $('mgrSessionCode').textContent = code;
      $('mgrSessionMeta').textContent = `Gestor: ${state.managerName || state.managerEmail || '—'} · Iniciada em ${state.startedAt || '—'}`;
    } else if (pendingAuth) {
      endBtn.classList.add('hidden');
      $('managerLoginForm').classList.add('hidden');
      $('managerActiveBox').classList.add('hidden');
      $('managerChoiceBox').classList.remove('hidden');
    } else {
      endBtn.classList.add('hidden');
      $('managerLoginForm').classList.remove('hidden');
      $('managerChoiceBox').classList.add('hidden');
      $('managerActiveBox').classList.add('hidden');
    }

    if (state && (state.role === 'manager' || state.role === 'participant')) {
      dashCollect.classList.remove('hidden');
    } else {
      dashCollect.classList.add('hidden');
    }
    renderManagerJustifBox();
  }

  async function updateOfflineRescueBox() {
    const all = await StorageAdapter.getAll();
    const pending = all.filter((x) => x.syncStatus === 'pending' && !(x.action === 'REGISTRO' && x.voided));
    const box = $('offlineRescueBox');
    if (pending.length > 0 && (!state || state.role === 'viewer')) {
      $('offlineRescueText').textContent = `Há ${pending.length} registro(s) salvo(s) neste aparelho pendente(s) de envio. Exporte o CSV ou JSON antes de limpar os dados:`;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }

  function stopDashPolling() {
    if (dashPollTimer) {
      clearInterval(dashPollTimer);
      dashPollTimer = null;
    }
  }

  function startDashPolling() {
    stopDashPolling();
    if (currentView !== 'dashboard' || !lastDashIsActive) return;
    dashPollTimer = setInterval(() => {
      if (currentView === 'dashboard' && navigator.onLine && !document.hidden && lastDashIsActive) {
        loadDashboard({ silent: true });
      }
    }, 20000);
  }

  function showView(view) {
    currentView = view;
    if (view !== 'collector') stopCamera();
    if (view !== 'dashboard') {
      stopDashPolling();
      DashboardRenderer.exitTvMode();
      if (typeof DashboardExporter !== 'undefined') DashboardExporter.closeModal();
    }
    if (view !== 'justif' && typeof JustificationManager !== 'undefined' && typeof JustificationManager.closeModal === 'function') {
      JustificationManager.closeModal();
    }
    document.body.classList.toggle('dash-wide', view === 'dashboard');
    document.body.classList.toggle('justif-wide', view === 'justif');
    $('portalView').classList.toggle('hidden', view !== 'portal');
    $('collectorView').classList.toggle('hidden', view !== 'collector');
    $('dashboardView').classList.toggle('hidden', view !== 'dashboard');
    if ($('justifView')) $('justifView').classList.toggle('hidden', view !== 'justif');

    if (view === 'collector') GpsService.warmUp();
    if (view === 'portal') updateOfflineRescueBox().catch(() => {});
    if (view === 'dashboard') requestAnimationFrame(() => DashboardRenderer.renderCanvas());
  }

  function clearNotice() {
    $('portalNotice').classList.add('hidden');
    $('portalNotice').textContent = '';
  }

  function showNotice(msg) {
    $('portalNotice').textContent = msg;
    $('portalNotice').classList.remove('hidden');
  }

  function handleSessionClosed(reasonMsg) {
    stopCamera();
    saveState(null);
    showView('portal');
    const msg = reasonMsg || 'Esta sessão de inventário foi encerrada pelo gestor.';
    showNotice(msg);
    toast(msg, 4800);
  }

  function renderManagerChoices(authData) {
    pendingAuth = {
      authToken: authData.authToken,
      manager: authData.manager,
      inventories: authData.inventories || []
    };
    $('mgrAuthInfo').textContent = `Gestor autenticado: ${authData.manager.nome} (${authData.manager.email})`;
    const sel = $('resumeInvSelect');
    const invs = pendingAuth.inventories;
    if (invs.length > 0) {
      sel.innerHTML = invs.map((x) =>
        `<option value="${safe(x.inventarioId)}">${safe(x.inventarioId)} · ${x.sessionsCount} sessão(ões) · último dia ${safe(x.lastStartedAt || '—')}</option>`
      ).join('');
      $('resumeInvBlock').classList.remove('hidden');
    } else {
      sel.innerHTML = '';
      $('resumeInvBlock').classList.add('hidden');
    }
    syncSessionUI();
  }

  async function authenticateManager() {
    clearNotice();
    const email = $('mgrEmail').value.trim();
    const password = $('mgrPassword').value;
    if (!email || !password) return toast('Informe o e-mail e a senha do gestor.');
    if (!navigator.onLine) return toast('É necessário estar online para autenticar o gestor.');

    const btn = $('btnStartSession');
    btn.disabled = true;
    btn.textContent = 'Autenticando...';
    try {
      const data = await postApi('authManager', { email, password });
      if (!data.ok) {
        if (data.code === 'NO_MANAGERS') alert(data.error);
        toast(data.error || 'Falha na autenticação do gestor.', 4800);
        return;
      }
      $('mgrPassword').value = '';
      $('managerPanel').classList.remove('hidden');
      justifCodesByInv = data.justifCodes && typeof data.justifCodes === 'object' ? { ...data.justifCodes } : {};
      knownInventories = Array.isArray(data.inventories) ? data.inventories : [];

      if (data.activeSession && data.activeSession.sessionCode) {
        pendingAuth = null;
        saveState({
          role: 'manager',
          inventarioId: data.activeSession.inventarioId || '',
          sessionCode: data.activeSession.sessionCode,
          managerName: data.activeSession.managerName,
          managerEmail: data.activeSession.managerEmail,
          managerToken: data.activeSession.managerToken,
          startedAt: data.activeSession.startedAt,
          justifCodes: justifCodesByInv
        });
        toast(`Sessão já estava ativa (${data.activeSession.sessionCode}) e foi vinculada ao seu acesso.`);
        return;
      }

      renderManagerChoices(data);
    } catch (err) {
      toast(`Falha ao autenticar: ${err?.message || 'erro de conexão'}`, 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Autenticar gestor';
    }
  }

  async function createOrResumeSession(mode) {
    if (!pendingAuth || !pendingAuth.authToken) return;
    if (!navigator.onLine) return toast('Conecte-se à internet para iniciar a sessão.');
    const inventarioId = mode === 'resume' ? $('resumeInvSelect').value : '';
    if (mode === 'resume' && !inventarioId) return toast('Selecione um inventário para retomar.');

    const btnNew = $('btnStartNewInv');
    const btnRes = $('btnResumeInv');
    btnNew.disabled = true;
    btnRes.disabled = true;
    try {
      const data = await postApi('startSession', {
        authToken: pendingAuth.authToken,
        mode,
        inventarioId
      });
      if (!data.ok) {
        toast(data.error || 'Não foi possível iniciar a sessão.', 4800);
        return;
      }
      pendingAuth = null;
      if (data.inventarioId && !knownInventories.some((x) => x.inventarioId === data.inventarioId)) {
        knownInventories.unshift({ inventarioId: data.inventarioId });
      }
      saveState({
        role: 'manager',
        inventarioId: data.inventarioId || '',
        sessionCode: data.sessionCode,
        managerName: data.managerName,
        managerEmail: data.managerEmail,
        managerToken: data.managerToken,
        startedAt: data.startedAt,
        justifCodes: justifCodesByInv
      });
      if (data.alreadyActive) {
        toast(`Sessão já estava ativa (${data.sessionCode}) e foi vinculada.`);
      } else {
        toast(`Sessão iniciada: ${data.inventarioId} · Código ${data.sessionCode}`);
      }
    } catch (err) {
      toast(`Erro ao abrir sessão: ${err?.message || 'falha de rede'}`, 4500);
    } finally {
      btnNew.disabled = false;
      btnRes.disabled = false;
    }
  }

  function logoutPendingAuth() {
    pendingAuth = null;
    justifCodesByInv = {};
    knownInventories = [];
    syncSessionUI();
  }

  async function openJustifCode() {
    if (!isManager() && !pendingAuth) return;
    if (!navigator.onLine) return toast('Conecte-se à internet para gerar o código de justificativas.');
    const invId = String($('mgrJustifInvSelect')?.value || getInventarioId() || '').trim().toUpperCase();
    if (!invId) return toast('Selecione um inventário primeiro.');

    const btn = $('btnMgrOpenJustif');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Gerando código...';
    }
    try {
      const data = await postApi('openJustifCode', {
        inventarioId: invId,
        managerToken: state?.managerToken || '',
        authToken: pendingAuth?.authToken || ''
      });
      if (!data.ok) {
        toast(data.error || 'Não foi possível gerar o código de justificativas.', 4500);
        return;
      }
      justifCodesByInv = data.justifCodes && typeof data.justifCodes === 'object' ? { ...data.justifCodes } : justifCodesByInv;
      if (isManager() && state) {
        saveState({ ...state, justifCodes: justifCodesByInv });
      } else {
        renderManagerJustifBox();
      }
      const code = data.justifConfig?.justifCode || '';
      toast(data.alreadyOpen ? `Código de justificativas já aberto: ${code}` : `Código de justificativas aberto: ${code}`);
    } catch (err) {
      toast(`Erro ao abrir justificativas: ${err?.message || 'falha de rede'}`, 4500);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '📝 Gerar / Abrir Código de Justificativas';
      }
    }
  }

  async function closeJustifCode() {
    if (!isManager() && !pendingAuth) return;
    if (!navigator.onLine) return toast('Conecte-se à internet para encerrar as justificativas.');
    const invId = String($('mgrJustifInvSelect')?.value || getInventarioId() || '').trim().toUpperCase();
    if (!invId) return;
    if (!confirm(`Confirma encerrar o envio de justificativas do inventário ${invId}? Os gestores passarão a visualizar apenas em modo consulta.`)) return;

    const btn = $('btnMgrCloseJustif');
    if (btn) btn.disabled = true;
    try {
      const data = await postApi('closeJustifCode', {
        inventarioId: invId,
        managerToken: state?.managerToken || '',
        authToken: pendingAuth?.authToken || ''
      });
      if (!data.ok) {
        toast(data.error || 'Não foi possível encerrar as justificativas.', 4500);
        return;
      }
      justifCodesByInv = data.justifCodes && typeof data.justifCodes === 'object' ? { ...data.justifCodes } : justifCodesByInv;
      if (isManager() && state) {
        saveState({ ...state, justifCodes: justifCodesByInv });
      } else {
        renderManagerJustifBox();
      }
      toast(`Justificativas de ${invId} encerradas.`);
    } catch (err) {
      toast(`Erro ao encerrar justificativas: ${err?.message || 'falha de rede'}`, 4500);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function getMgrSelectedJustifLink() {
    const invId = String($('mgrJustifInvSelect')?.value || getInventarioId() || '').trim().toUpperCase();
    const cfg = invId ? justifCodesByInv?.[invId] : null;
    if (!cfg || !cfg.justifCode) return { code: '', invId, sector: '', url: '' };
    const sector = String($('mgrJustifWaSector')?.value || '').trim();
    return {
      code: cfg.justifCode,
      invId,
      sector,
      url: buildJustifDeepLink(cfg.justifCode, sector)
    };
  }

  function copyManagerJustifCode() {
    const { code } = getMgrSelectedJustifLink();
    if (!code) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(code).then(() => toast(`Código ${code} copiado!`)).catch(() => prompt('Copie o código de justificativas:', code));
    } else {
      prompt('Copie o código de justificativas:', code);
    }
  }

  function copyManagerJustifLink() {
    const { url } = getMgrSelectedJustifLink();
    if (!url) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(url).then(() => toast('Link de justificativas copiado!')).catch(() => prompt('Copie o link:', url));
    } else {
      prompt('Copie o link:', url);
    }
  }

  function shareManagerJustifWhatsApp() {
    const { code, invId, sector, url } = getMgrSelectedJustifLink();
    if (!code || !url) return;
    const secLine = sector ? `Setor: *${sector}*\n` : '';
    const text = `Fase de Justificativas aberta (${invId})!\n${secLine}Código: *${code}*\nAcesse pelo link: ${url}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  }

  async function endSession() {
    if (!state || !isManager()) return;
    if (!navigator.onLine) return toast('Conecte-se à internet para encerrar a sessão na planilha.');
    if (!confirm(`Confirma encerrar a sessão do dia ${state.sessionCode} (${state.inventarioId || 'atual'})? Os participantes serão desconectados, mas o inventário poderá ser retomado depois.`)) return;

    const btn = $('btnEndSession');
    const cBtn = $('btnCollectorEnd');
    btn.disabled = true;
    cBtn.disabled = true;
    try {
      await SyncManager.syncPending(false);
      const data = await postApi('endSession', { managerToken: state.managerToken });
      if (!data.ok) return toast(data.error || 'Não foi possível encerrar a sessão.');
      pendingAuth = null;
      saveState(null);
      showView('portal');
      toast(`Sessão ${data.sessionCode || ''} encerrada. Inventário ${data.inventarioId || ''} preservado para retomada ou consulta.`, 5000);
    } catch (err) {
      toast(`Erro ao encerrar sessão: ${err?.message || 'falha de rede'}`);
    } finally {
      btn.disabled = false;
      cBtn.disabled = false;
    }
  }

  async function joinSession(rawCode) {
    clearNotice();
    const code = String(rawCode || '').trim().toUpperCase();
    if (code.length < 4) return toast('Digite o código da sessão ativa.');
    if (!navigator.onLine) return toast('Na primeira entrada é necessário ter internet para validar o código da sessão.');

    const btn = $('btnJoinSession');
    btn.disabled = true;
    btn.textContent = 'Validando...';
    try {
      const data = await postApi('validateSession', { sessionCode: code });
      if (!data.ok || !data.active) {
        toast(data.error || 'Código de sessão inválido ou sessão encerrada.', 4500);
        return;
      }
      saveState({
        role: 'participant',
        inventarioId: data.inventarioId || '',
        sessionCode: data.sessionCode,
        managerName: data.managerName || '',
        managerEmail: '',
        managerToken: '',
        startedAt: data.startedAt || ''
      });
      showView('collector');
      toast(`Conectado: ${data.inventarioId ? data.inventarioId + ' · ' : ''}Sessão ${data.sessionCode}!`);
      SyncManager.syncPending(false);
    } catch (err) {
      toast(`Erro ao validar sessão: ${err?.message || 'falha de rede'}`, 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Entrar na Sessão';
    }
  }

  async function loadDashboard(opts = {}) {
    const { queryCode = '', silent = false, forceRefresh = false } = opts;
    const effectiveCode = (queryCode || state?.queryCode || state?.inventarioId || state?.sessionCode || '').trim().toUpperCase();
    if (!effectiveCode && !state?.managerToken) return false;

    if (!navigator.onLine) {
      if (!silent) {
        $('dashSessionInfo').className = 'banner warn';
        $('dashSessionInfo').textContent = 'Sem internet no momento. Conecte-se para atualizar os números da planilha.';
      }
      return false;
    }

    const btn = $('btnRefreshDash');
    if (!silent) btn.disabled = true;
    try {
      const data = await postApi('getDashboard', {
        queryCode: effectiveCode,
        managerToken: state?.managerToken || '',
        forceRefresh: forceRefresh ? 1 : 0
      });
      if (!data.ok) {
        if (!silent) toast(data.error || 'Não foi possível carregar o painel.', 4500);
        return false;
      }

      lastDashIsActive = Boolean(data.inventory?.isActive);
      DashboardRenderer.applyData(data);

      if (lastDashIsActive) startDashPolling();
      else stopDashPolling();
      return data;
    } catch (err) {
      if (!silent) {
        $('dashSessionInfo').className = 'banner warn';
        $('dashSessionInfo').textContent = `Não foi possível atualizar o painel: ${err?.message || 'erro de rede'}`;
      }
      return false;
    } finally {
      if (!silent) btn.disabled = false;
    }
  }

  async function openDashboard(rawCode = '') {
    clearNotice();
    const typed = String(rawCode || '').trim().toUpperCase();
    if (!typed && state && (state.inventarioId || state.sessionCode || state.queryCode)) {
      showView('dashboard');
      await loadDashboard({ queryCode: state.inventarioId || state.sessionCode || state.queryCode });
      return;
    }

    if (typed.length < 4) return toast('Digite o Código da Sessão ou o Número do Inventário (ex.: INV-2026-01).');
    if (!navigator.onLine) return toast('Conecte-se à internet para consultar o painel.');

    const btn = $('btnWatchSession');
    btn.disabled = true;
    btn.textContent = 'Carregando...';
    try {
      const data = await loadDashboard({ queryCode: typed });
      if (!data) return;
      if (!state || state.role === 'viewer') {
        saveState({
          role: 'viewer',
          queryCode: typed,
          inventarioId: data.inventory?.inventarioId || '',
          sessionCode: data.inventory?.sessionCode || '',
          managerName: data.inventory?.managerName || '',
          managerEmail: '',
          managerToken: '',
          startedAt: data.inventory?.startedAt || ''
        });
      }
      showView('dashboard');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Abrir Painel';
    }
  }

  async function verifySilently() {
    if (!state || !state.sessionCode || !navigator.onLine || !getConnectionConfig().apiUrl) return;
    if (state.role === 'viewer') return;
    try {
      const data = await postApi('validateSession', { sessionCode: state.sessionCode });
      if (data && data.ok && data.active === false) {
        if (currentView === 'dashboard') {
          loadDashboard({ silent: true });
        } else {
          handleSessionClosed(data.error || 'A sessão de inventário foi encerrada pelo gestor.');
        }
      }
    } catch {}
  }

  function leaveSessionLocally() {
    const msg = state?.role === 'viewer'
      ? 'Voltar ao portal inicial?'
      : 'Deseja sair desta sessão neste aparelho?';
    if (!confirm(msg)) return;
    stopCamera();
    saveState(null);
    showView('portal');
  }

  function copyCode() {
    const code = getCode();
    if (!code) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(code).then(() => toast(`Código ${code} copiado!`)).catch(() => prompt('Copie o código da sessão:', code));
    } else {
      prompt('Copie o código da sessão:', code);
    }
  }

  function shareWhatsApp() {
    const code = getCode();
    const invId = getInventarioId();
    if (!code) return;
    const baseUrl = `${location.origin}${location.pathname}`;
    const joinLink = `${baseUrl}?session=${encodeURIComponent(code)}`;
    const invLine = invId ? `Inventário: *${invId}*\n` : '';
    const text = `Sessão de Inventário Patrimonial aberta!\n${invLine}Código do dia: *${code}*\nAcesse pelo Chrome/Safari: ${joinLink}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  }

  function init() {
    syncSessionUI();

    try {
      const params = new URLSearchParams(location.search);
      const qSess = (params.get('session') || '').trim().toUpperCase();
      const qJustif = normalizeJustifCodeClient(params.get('justif') || '');
      const qSetor = String(params.get('setor') || '').trim();

      if (qSess) {
        $('joinCode').value = qSess;
        $('watchCode').value = qSess;
      }

      if (qJustif) {
        if ($('justifJoinCode')) $('justifJoinCode').value = qJustif;
        if (typeof JustificationManager !== 'undefined') {
          JustificationManager.setPendingDeepLinkSector(qSetor);
        }
        if ($('justifDeepLinkHint')) {
          $('justifDeepLinkHint').textContent = qSetor
            ? `Acesso direto para o setor "${qSetor}". Informe ou confirme seu nome e cargo para entrar.`
            : 'Código de justificativas preenchido pelo link. Informe seu nome e cargo para entrar.';
          $('justifDeepLinkHint').classList.remove('hidden');
        }
        showView('portal');
        openSubPanel('justifJoinPanel');
      } else if (state && (state.sessionCode || state.queryCode)) {
        if (state.role === 'viewer') {
          showView('dashboard');
          loadDashboard({ queryCode: state.queryCode || state.inventarioId || state.sessionCode });
        } else {
          showView('collector');
          verifySilently();
        }
      } else {
        showView('portal');
        if (qSess) openSubPanel('joinPanel');
      }
    } catch {
      showView('portal');
    }

    if (checkTimer) clearInterval(checkTimer);
    checkTimer = setInterval(() => verifySilently(), 60000);
  }

  return {
    init,
    getCode,
    getInventarioId,
    isManager,
    openSubPanel,
    showView,
    authenticateManager,
    createOrResumeSession,
    logoutPendingAuth,
    endSession,
    joinSession,
    openDashboard,
    loadDashboard,
    verifySilently,
    handleSessionClosed,
    leaveSessionLocally,
    copyCode,
    shareWhatsApp,
    renderManagerJustifBox,
    openJustifCode,
    closeJustifCode,
    copyManagerJustifCode,
    copyManagerJustifLink,
    shareManagerJustifWhatsApp,
    getKnownJustifCode,
    getCurrentView: () => currentView
  };
})();

// ============================================================================
// Módulo Dedicado de Justificativas de Pendências (Ciclo E)
// ============================================================================
const JustificationManager = (() => {
  let justifCode = '';
  let inventarioId = '';
  let justifStatus = 'INATIVA';
  let readOnly = true;
  let openedAt = '';
  let closedAt = '';
  let profile = loadProfile();

  let selectedSector = '';
  let scope = 'regular'; // regular | inst | sesa_only | all
  let sesaFilter = 'all'; // all | C | P | N
  let statusFilter = 'all'; // all | sem_justif | ja_justif | pendente_analise | aceita | devolvida
  let sortMode = 'priority'; // priority | value_desc | locality
  let searchQuery = '';
  let visibleLimit = JUSTIF_PAGE_SIZE;

  const selectedCodes = new Set();
  let filteredCache = [];
  let modalOpen = false;
  let modalTargets = [];
  let isSubmitting = false;
  let isLoadingInstScope = false;
  let pendingDeepLinkSector = '';
  let exportColumnsRegistered = false;
  let initialized = false;

  function loadProfile() {
    try {
      const raw = localStorage.getItem(JUSTIF_PROFILE_KEY);
      if (!raw) return { nome: '', contato: '' };
      const parsed = JSON.parse(raw);
      return {
        nome: String(parsed?.nome || '').trim(),
        contato: String(parsed?.contato || '').trim()
      };
    } catch {
      return { nome: '', contato: '' };
    }
  }

  function saveProfile(nome, contato) {
    profile = {
      nome: String(nome || '').trim(),
      contato: String(contato || '').trim()
    };
    try {
      localStorage.setItem(JUSTIF_PROFILE_KEY, JSON.stringify(profile));
    } catch {}
    syncProfileInputs();
  }

  function saveJustifSession(code, invId) {
    try {
      localStorage.setItem(JUSTIF_SESSION_KEY, JSON.stringify({
        justifCode: normalizeJustifCodeClient(code),
        inventarioId: String(invId || '').trim().toUpperCase()
      }));
    } catch {}
  }

  function loadJustifSession() {
    try {
      const raw = localStorage.getItem(JUSTIF_SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function syncProfileInputs() {
    if ($('justifRespName') && !$('justifRespName').value && profile.nome) {
      $('justifRespName').value = profile.nome;
    }
    if ($('justifRespContact') && !$('justifRespContact').value && profile.contato) {
      $('justifRespContact').value = profile.contato;
    }
    const savedSess = loadJustifSession();
    if ($('justifJoinCode') && !$('justifJoinCode').value && savedSess?.justifCode) {
      $('justifJoinCode').value = savedSess.justifCode;
    }
  }

  function setPendingDeepLinkSector(sec) {
    pendingDeepLinkSector = String(sec || '').trim();
  }

  function getExportJustifValues(row, ctx) {
    if (!row || row.statusKey === 'notag' || row.statusKey === 'notag_absorbed') return null;
    const snap = ctx?.snapshot;
    if (!snap) return null;
    const cod = String(row.codigoMv || '').trim();
    const isPhysLoc = row.statusKey === 'found' || row.statusKey === 'divergent' || row.statusKey === 'saneado_c1' || row.statusKey === 'sesa_only';
    const detail = typeof snap.getJustifDetail === 'function' ? snap.getJustifDetail(cod) : null;
    const cat = typeof snap.getJustifCategoryForRow === 'function'
      ? snap.getJustifCategoryForRow(cod, isPhysLoc)
      : 'sem_justif';

    if (!detail && cat === 'sem_justif') return null;

    const ctrlStatus = detail
      ? detail.statusControladoria
      : (cat === 'aceita' ? 'Aceita' : (cat === 'devolvida' ? 'Devolvida' : 'Pendente análise'));
    const situacao = isPhysLoc
      ? 'Localizado após justificativa'
      : `Justificado — ${ctrlStatus}`;

    if (!detail) {
      return {
        situacao,
        motivo: '',
        docRef: '',
        detalhamento: '',
        responsavel: '',
        dataHora: '',
        statusCtrl: ctrlStatus,
        obsCtrl: ''
      };
    }

    const resp = detail.responsavelContato
      ? `${detail.responsavelNome} (${detail.responsavelContato})`
      : detail.responsavelNome;

    return {
      situacao,
      motivo: detail.motivoPadrao || '',
      docRef: detail.docReferencia || '',
      detalhamento: detail.detalhamento || '',
      responsavel: resp || '',
      dataHora: detail.dataHoraServidor || '',
      statusCtrl: detail.statusControladoria || ctrlStatus,
      obsCtrl: detail.obsControladoria || ''
    };
  }

  function registerExportColumns() {
    if (exportColumnsRegistered || typeof DashboardExporter === 'undefined') return;
    exportColumnsRegistered = true;
    DashboardExporter.registerColumns([
      { id: 'justif_situacao', header: 'JUSTIF_SITUACAO', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.situacao || '' },
      { id: 'justif_motivo', header: 'JUSTIF_MOTIVO', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.motivo || '' },
      { id: 'justif_doc_ref', header: 'JUSTIF_DOC_REFERENCIA', type: 'excel_text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.docRef || '' },
      { id: 'justif_detalhamento', header: 'JUSTIF_DETALHAMENTO', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.detalhamento || '' },
      { id: 'justif_responsavel', header: 'JUSTIF_RESPONSAVEL', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.responsavel || '' },
      { id: 'justif_data_hora', header: 'JUSTIF_DATA_HORA', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.dataHora || '' },
      { id: 'justif_status_ctrl', header: 'JUSTIF_STATUS_CONTROLADORIA', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.statusCtrl || '' },
      { id: 'justif_obs_ctrl', header: 'JUSTIF_OBS_CONTROLADORIA', type: 'text', getValue: (r, ctx) => getExportJustifValues(r, ctx)?.obsCtrl || '' }
    ]);
  }

  function applyPendingSectorIfPossible() {
    if (!pendingDeepLinkSector) return;
    const secSel = $('justifSector');
    if (!secSel) return;
    const opts = [...secSel.options].map((o) => o.value);
    const exact = opts.find((v) => v === pendingDeepLinkSector) ||
      opts.find((v) => normalizeSearchText(v) === normalizeSearchText(pendingDeepLinkSector));
    if (exact) {
      selectedSector = exact;
      secSel.value = exact;
      pendingDeepLinkSector = '';
    }
  }

  function populateSectorDropdown() {
    const sel = $('justifSector');
    if (!sel) return;
    const snap = DashboardRenderer.getExportSnapshot();
    const set = new Set();
    if (scope === 'regular' || scope === 'all') {
      for (const a of (snap.catalogSorted || BASE)) set.add(a.SETOR || 'SEM SETOR');
    }
    if (scope === 'inst' || scope === 'all') {
      for (const a of (snap.instSorted || INST_BASE)) set.add(a.SETOR || 'SEM SETOR');
    }
    if (scope === 'sesa_only' || scope === 'all') {
      for (const a of (snap.sesaOnly || SESA_ONLY)) set.add(a.SETOR || 'BASE SESA');
    }
    const list = [...set].sort((a, b) => a.localeCompare(b, 'pt-BR'));
    const cur = selectedSector;
    sel.innerHTML = '<option value="">Todos os setores</option>';
    for (const s of list) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      sel.append(opt);
    }
    if (pendingDeepLinkSector) {
      applyPendingSectorIfPossible();
    } else if (cur && list.includes(cur)) {
      sel.value = cur;
    } else {
      selectedSector = '';
      sel.value = '';
    }
  }

  function buildEligibleItems() {
    const snap = DashboardRenderer.getExportSnapshot();
    if (!snap.ready) return [];
    const list = [];

    const pushOfficial = (arr, isInst) => {
      for (const a of arr) {
        const codStr = String(a.CODIGO);
        const st = snap.getPhysicalStatus
          ? snap.getPhysicalStatus(codStr, isInst)
          : snap.getItemStatus(codStr, isInst);
        if (st !== 'pending' && st !== 'missing') continue;
        const detail = snap.getJustifDetail ? snap.getJustifDetail(codStr) : null;
        const ctrlStatus = detail ? normalizeJustifCtrlStatusClient(detail.statusControladoria) : '';
        const isAccepted = ctrlStatus === 'Aceita';
        const isReturned = ctrlStatus === 'Devolvida';
        const isJustified = Boolean(detail);
        list.push({
          codigo: codStr,
          plaqueta: a.PLAQUETA || '',
          bem: a.BEM || '',
          categoria: isInst ? 'Instrumental' : 'Regular',
          setor: a.SETOR || 'SEM SETOR',
          localidade: a.LOCALIDADE || '',
          sesaStatus: a.SESA_STATUS || 'N',
          sesaStatusLabel: a.SESA_STATUS === 'C' ? 'Extravio 897130201' : (a.SESA_STATUS === 'P' ? 'Patrimonial' : 'Só no MV'),
          sesaPat: snap.resolveSesaPatNumber(a),
          valorBruto: Number(a.VALOR_BRUTO || 0) || 0,
          invStatus: st === 'missing' ? 'Não localizado' : 'Pendente',
          detail,
          ctrlStatus,
          isAccepted,
          isReturned,
          isJustified,
          _q: a._q || normalizeSearchText(`${a.PLAQUETA}\0${codStr}\0${a.BEM}`),
          _qBem: normalizeSearchText(a.BEM || '')
        });
      }
    };

    if (scope === 'regular' || scope === 'all') {
      pushOfficial(snap.catalogSorted || [], false);
    }
    if ((scope === 'inst' || scope === 'all') && instLoaded) {
      pushOfficial(snap.instSorted || [], true);
    }
    if (scope === 'sesa_only' || scope === 'all') {
      for (const a of (snap.sesaOnly || [])) {
        const codStr = String(a.CODIGO);
        const physSesaFound = snap.isSesaOnlyPhysicallyFound
          ? snap.isSesaOnlyPhysicallyFound(codStr)
          : snap.isSesaOnlyFound(codStr);
        if (physSesaFound) continue;
        const detail = snap.getJustifDetail ? snap.getJustifDetail(codStr) : null;
        const ctrlStatus = detail ? normalizeJustifCtrlStatusClient(detail.statusControladoria) : '';
        const isAccepted = ctrlStatus === 'Aceita';
        const isReturned = ctrlStatus === 'Devolvida';
        const isJustified = Boolean(detail);
        const isPat = a.SESA_STATUS === 'P';
        list.push({
          codigo: codStr,
          plaqueta: a.PLAQUETA || '',
          bem: a.BEM || '',
          categoria: 'Só na SESA',
          setor: a.SETOR || 'BASE SESA',
          localidade: a.LOCALIDADE || 'BASE_SESA',
          sesaStatus: isPat ? 'P' : 'C',
          sesaStatusLabel: isPat ? 'Só na SESA - Patrimonial' : 'Só na SESA - Extravio 897130201',
          sesaPat: snap.resolveSesaPatNumber(a),
          valorBruto: Number(a.VALOR_BRUTO || 0) || 0,
          invStatus: 'Pendente (Só na SESA)',
          detail,
          ctrlStatus,
          isAccepted,
          isReturned,
          isJustified,
          _q: a._q || normalizeSearchText(`${a.PLAQUETA}\0${codStr}\0${a.BEM}`),
          _qBem: normalizeSearchText(a.BEM || '')
        });
      }
    }

    return list;
  }

  function getPriorityRank(it) {
    if (it.isReturned) return 0;
    if (!it.isJustified && it.sesaStatus === 'C') return 1;
    if (!it.isJustified) return 2;
    if (!it.isAccepted) return 3;
    return 4;
  }

  function applyFiltersAndSort(items) {
    const rawQ = String(searchQuery || '').trim();
    const normQ = normalizeSearchText(rawQ);
    const digQ = rawQ.replace(/\D/g, '');
    const no11Q = digQ.startsWith('11') && digQ.length > 4 ? digQ.slice(2) : '';

    const filtered = items.filter((it) => {
      if (selectedSector && it.setor !== selectedSector) return false;
      if (sesaFilter !== 'all' && it.sesaStatus !== sesaFilter) return false;
      if (statusFilter === 'sem_justif' && it.isJustified) return false;
      if (statusFilter === 'ja_justif' && !it.isJustified) return false;
      if (statusFilter === 'pendente_analise' && (!it.isJustified || it.ctrlStatus !== 'Pendente análise')) return false;
      if (statusFilter === 'aceita' && !it.isAccepted) return false;
      if (statusFilter === 'devolvida' && !it.isReturned) return false;
      if (normQ) {
        const hitText = it._q.includes(normQ) || (no11Q && it.plaqueta.includes(no11Q));
        if (!hitText) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortMode === 'priority') {
        const rCmp = getPriorityRank(a) - getPriorityRank(b);
        if (rCmp !== 0) return rCmp;
        const vCmp = (b.valorBruto || 0) - (a.valorBruto || 0);
        if (vCmp !== 0) return vCmp;
      } else if (sortMode === 'value_desc') {
        const vCmp = (b.valorBruto || 0) - (a.valorBruto || 0);
        if (vCmp !== 0) return vCmp;
      }
      const sCmp = a.setor.localeCompare(b.setor, 'pt-BR');
      if (sCmp !== 0) return sCmp;
      const lCmp = a.localidade.localeCompare(b.localidade, 'pt-BR');
      if (lCmp !== 0) return lCmp;
      return a.plaqueta.localeCompare(b.plaqueta, 'pt-BR');
    });

    return filtered;
  }

  function syncTopAndBanners(allInScope) {
    if ($('justifInvPill')) $('justifInvPill').textContent = inventarioId || '—';
    const winBadge = $('justifWindowBadge');
    if (winBadge) {
      winBadge.textContent = readOnly ? '🔒 Somente consulta (Encerrada)' : '🟢 Janela Aberta';
      winBadge.className = readOnly ? 'pill warn' : 'pill ok';
    }
    if ($('justifProfilePill')) {
      $('justifProfilePill').textContent = profile.nome
        ? `${profile.nome}${profile.contato ? ` · ${profile.contato}` : ''}`
        : 'Gestor';
    }

    const roBanner = $('justifReadOnlyBanner');
    if (roBanner) {
      if (readOnly) {
        roBanner.textContent = `O envio de justificativas para ${inventarioId || 'este inventário'} foi encerrado pela Controladoria${closedAt ? ` em ${closedAt}` : ''}. Novos envios e edições estão bloqueados (modo consulta).`;
        roBanner.classList.remove('hidden');
      } else {
        roBanner.classList.add('hidden');
      }
    }

    const retItems = allInScope.filter((it) => it.isReturned && (!selectedSector || it.setor === selectedSector));
    const retBanner = $('justifReturnedBanner');
    if (retBanner) {
      if (retItems.length > 0 && !readOnly) {
        if ($('justifReturnedText')) {
          $('justifReturnedText').textContent = `Atenção: há ${retItems.length} item(ns) com justificativa devolvida pela Controladoria aguardando correção.`;
        }
        retBanner.classList.remove('hidden');
      } else {
        retBanner.classList.add('hidden');
      }
    }

    const extPend = filteredCache.filter((it) => it.sesaStatus === 'C' && !it.isJustified);
    const extBanner = $('justifExtravioBanner');
    if (extBanner) {
      if (extPend.length > 0) {
        const extVal = extPend.reduce((acc, it) => acc + (Number(it.valorBruto || 0) || 0), 0);
        extBanner.textContent = `Prioridade SESA (Extravio 897130201): ${extPend.length.toLocaleString('pt-BR')} item(ns) sem justificativa neste filtro (${formatBrl(extVal) || 'R$ 0,00'}).`;
        extBanner.classList.remove('hidden');
      } else {
        extBanner.classList.add('hidden');
      }
    }
  }

  function syncBatchBar() {
    const bar = $('justifBatchBar');
    if (!bar) return;
    if (readOnly) {
      bar.classList.add('hidden');
      return;
    }
    const eligibleIds = new Set(filteredCache.filter((it) => !it.isAccepted).map((it) => it.codigo));
    for (const c of [...selectedCodes]) {
      if (!eligibleIds.has(c)) selectedCodes.delete(c);
    }
    if (filteredCache.length === 0) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    if ($('justifSelInfo')) {
      $('justifSelInfo').textContent = `${selectedCodes.size} selecionado(s) (máx. ${JUSTIF_MAX_SELECTION})`;
    }
    if ($('btnJustifOpenBatch')) $('btnJustifOpenBatch').disabled = selectedCodes.size === 0;
    if ($('btnJustifClearSel')) $('btnJustifClearSel').disabled = selectedCodes.size === 0;
  }

  function renderList() {
    if (SessionManager.getCurrentView() !== 'justif' && !$('justifView')) return;

    if ((scope === 'inst' || scope === 'all') && !instLoaded) {
      if (!isLoadingInstScope) {
        isLoadingInstScope = true;
        ensureInstrumentaisLoaded()
          .then(() => {
            isLoadingInstScope = false;
            populateSectorDropdown();
            renderList();
          })
          .catch(() => {
            isLoadingInstScope = false;
            if ($('justifList')) $('justifList').innerHTML = '<p class="hint">Falha ao carregar instrumentais. Verifique a conexão e tente novamente.</p>';
          });
      }
      if ($('justifList')) $('justifList').innerHTML = '<p class="hint">Carregando 8.880 instrumentais sob demanda...</p>';
      if ($('justifLoadMoreWrap')) $('justifLoadMoreWrap').classList.add('hidden');
      return;
    }

    const allInScope = buildEligibleItems();
    filteredCache = applyFiltersAndSort(allInScope);
    syncTopAndBanners(allInScope);

    const semCnt = filteredCache.filter((x) => !x.isJustified).length;
    const jaCnt = filteredCache.filter((x) => x.isJustified).length;
    const devCnt = filteredCache.filter((x) => x.isReturned).length;
    if ($('jstKpiTotal')) $('jstKpiTotal').textContent = filteredCache.length.toLocaleString('pt-BR');
    if ($('jstKpiSem')) $('jstKpiSem').textContent = semCnt.toLocaleString('pt-BR');
    if ($('jstKpiJa')) $('jstKpiJa').textContent = jaCnt.toLocaleString('pt-BR');
    if ($('jstKpiDev')) $('jstKpiDev').textContent = devCnt.toLocaleString('pt-BR');

    syncBatchBar();

    const listEl = $('justifList');
    const loadWrap = $('justifLoadMoreWrap');
    if (!listEl) return;

    if (!filteredCache.length) {
      listEl.innerHTML = '<p class="hint">Nenhum item pendente ou não localizado encontrado neste filtro.</p>';
      if (loadWrap) loadWrap.classList.add('hidden');
      return;
    }

    // Count matching BEM descriptions among eligible items in filteredCache
    const sameBemCounts = new Map();
    for (const it of filteredCache) {
      if (it.isAccepted || !it._qBem) continue;
      sameBemCounts.set(it._qBem, (sameBemCounts.get(it._qBem) || 0) + 1);
    }

    const slice = filteredCache.slice(0, visibleLimit);
    listEl.innerHTML = slice.map((it) => {
      const cardCls = it.isReturned ? 'is-returned' : (it.isAccepted ? 'is-accepted' : '');
      const isChecked = !readOnly && !it.isAccepted && selectedCodes.has(it.codigo);
      const valStr = formatBrl(it.valorBruto);
      const sesaPillCls = it.sesaStatus === 'C' ? 'sesa-ext' : (it.sesaStatus === 'P' ? 'sesa-pat' : 'sesa-mv');

      let justifPill = '<span class="pill jst-none">Sem justificativa</span>';
      if (it.isJustified) {
        const cls = it.isAccepted ? 'jst-ok' : (it.isReturned ? 'jst-dev' : 'jst-pend');
        justifPill = `<span class="pill ${cls}">${safe(it.ctrlStatus || 'Pendente análise')}</span>`;
      }

      const prevHtml = it.detail ? `<div class="justif-prev-box">
        <strong>${safe(it.detail.motivoPadrao)}</strong>${it.detail.docReferencia ? ` · Ref.: ${safe(it.detail.docReferencia)}` : ''}
        ${it.detail.detalhamento ? `<small>${safe(it.detail.detalhamento)}</small>` : ''}
        <small>v${it.detail.versao || 1} · ${safe(it.detail.responsavelNome)}${it.detail.responsavelContato ? ` (${safe(it.detail.responsavelContato)})` : ''} · ${safe(it.detail.dataHoraServidor || '')}</small>
        ${it.detail.obsControladoria ? `<div class="justif-obs-box" style="margin-top:5px"><strong>Obs. Controladoria:</strong> ${safe(it.detail.obsControladoria)}</div>` : ''}
      </div>` : '';

      const sameTotal = (!readOnly && !it.isAccepted && it._qBem) ? (sameBemCounts.get(it._qBem) || 0) : 0;
      const actionBtnLabel = it.isAccepted
        ? 'Validada (bloqueada)'
        : (it.isReturned ? 'Corrigir devolvida' : (it.isJustified ? 'Atualizar justificativa' : 'Justificar'));

      const actionsHtml = !readOnly ? `<div class="justif-card-actions">
        ${it.isAccepted
          ? '<span class="hint" style="font-weight:600;color:#166534">Aceita pela Controladoria — edição bloqueada</span>'
          : `<button type="button" class="${it.isReturned ? 'primary' : 'secondary'} btn-sm" data-jst-edit="${safe(it.codigo)}">${actionBtnLabel}</button>`}
        ${sameTotal > 1 ? `<button type="button" class="secondary btn-sm" data-jst-same="${safe(it.codigo)}">Selecionar iguais (${sameTotal})</button>` : ''}
      </div>` : '';

      return `<div class="justif-item ${cardCls}">
        <div class="justif-item-top">
          ${(!readOnly && !it.isAccepted) ? `<input type="checkbox" class="justif-check" data-jst-check="${safe(it.codigo)}" ${isChecked ? 'checked' : ''} aria-label="Selecionar ${safe(it.plaqueta)}">` : ''}
          <div class="justif-item-main">
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:4px">
              ${justifPill}
              <span class="pill ${it.invStatus === 'Não localizado' ? 'warn' : 'err'}">${safe(it.invStatus)}</span>
              <span class="pill ${sesaPillCls}">${safe(it.sesaStatusLabel)}</span>
              ${it.categoria !== 'Regular' ? `<span class="pill info">${safe(it.categoria)}</span>` : ''}
            </div>
            <strong>${safe(it.plaqueta)} · ${safe(it.bem)}</strong>
            <small>Cód.: ${safe(it.codigo)} · Setor: ${safe(it.setor)}${it.localidade ? ` · Loc.: ${safe(it.localidade)}` : ''}${valStr ? ` · Valor SESA: ${safe(valStr)}` : ''}</small>
          </div>
        </div>
        ${prevHtml}
        ${actionsHtml}
      </div>`;
    }).join('');

    if (loadWrap) {
      if (filteredCache.length > slice.length) {
        if ($('justifListInfo')) {
          $('justifListInfo').textContent = `Exibindo ${slice.length.toLocaleString('pt-BR')} de ${filteredCache.length.toLocaleString('pt-BR')} itens elegíveis.`;
        }
        loadWrap.classList.remove('hidden');
      } else {
        loadWrap.classList.add('hidden');
      }
    }
  }

  function selectVisibleEligible() {
    if (readOnly) return;
    let added = 0;
    const slice = filteredCache.slice(0, visibleLimit);
    for (const it of slice) {
      if (it.isAccepted) continue;
      if (selectedCodes.has(it.codigo)) continue;
      if (selectedCodes.size >= JUSTIF_MAX_SELECTION) break;
      selectedCodes.add(it.codigo);
      added++;
    }
    if (selectedCodes.size >= JUSTIF_MAX_SELECTION && added === 0) {
      toast(`Limite máximo de ${JUSTIF_MAX_SELECTION} itens selecionados atingido.`);
    }
    renderList();
  }

  function selectSameDescription(codigo) {
    if (readOnly) return;
    const baseItem = filteredCache.find((x) => x.codigo === codigo);
    if (!baseItem || !baseItem._qBem) return;
    let added = 0;
    let hitCap = false;
    for (const it of filteredCache) {
      if (it.isAccepted) continue;
      if (it._qBem !== baseItem._qBem) continue;
      if (selectedCodes.has(it.codigo)) continue;
      if (selectedCodes.size >= JUSTIF_MAX_SELECTION) {
        hitCap = true;
        break;
      }
      selectedCodes.add(it.codigo);
      added++;
    }
    toast(hitCap
      ? `Marcados itens com descrição igual (limite de ${JUSTIF_MAX_SELECTION} atingido).`
      : `${added} item(ns) com a mesma descrição marcado(s) (itens Aceitos ignorados).`);
    renderList();
  }

  function populateMotivoSelect() {
    const sel = $('justifMotivo');
    if (!sel) return;
    sel.innerHTML = '<option value="">Selecione o motivo...</option>';
    for (const m of JUSTIF_MOTIVOS) {
      const opt = document.createElement('option');
      opt.value = m.value;
      opt.textContent = m.value;
      sel.append(opt);
    }
  }

  function syncMotivoFormFields() {
    const motivoVal = $('justifMotivo')?.value || '';
    const meta = JUSTIF_MOTIVOS.find((m) => m.value === motivoVal) || null;
    const textWrap = $('justifDocTextWrap');
    const secWrap = $('justifDocSectorWrap');
    const otherWrap = $('justifDocOtherWrap');
    const detLabel = $('justifDetailLabel');

    if (!meta) {
      if (textWrap) textWrap.classList.add('hidden');
      if (secWrap) secWrap.classList.add('hidden');
      if (otherWrap) otherWrap.classList.add('hidden');
      if (detLabel) detLabel.textContent = 'Detalhamento / observação';
      return;
    }

    if (meta.docType === 'sector') {
      if (textWrap) textWrap.classList.add('hidden');
      if (secWrap) secWrap.classList.remove('hidden');
      const secVal = $('justifDocSectorSelect')?.value || '';
      if (otherWrap) otherWrap.classList.toggle('hidden', secVal !== JUSTIF_OTHER_SECTOR_VAL);
    } else {
      if (secWrap) secWrap.classList.add('hidden');
      if (otherWrap) otherWrap.classList.add('hidden');
      if (textWrap) textWrap.classList.remove('hidden');
      if ($('justifDocTextLabel')) $('justifDocTextLabel').textContent = meta.docLabel;
      if ($('justifDocText')) $('justifDocText').placeholder = meta.docPlaceholder || '';
    }

    if (detLabel) {
      detLabel.textContent = meta.detailRequired
        ? 'Detalhamento / observação (obrigatório — mín. 5 caracteres)'
        : 'Detalhamento / observação (opcional)';
    }
  }

  function openFormForCodes(codes) {
    if (readOnly) return toast('Justificativas encerradas — modo somente consulta.');
    const codeSet = new Set(codes.map((c) => String(c)));
    const targets = filteredCache.filter((it) => codeSet.has(it.codigo) && !it.isAccepted);
    if (!targets.length) return toast('Nenhum item elegível selecionado (itens Aceitos não podem ser editados).');

    modalTargets = targets;
    populateMotivoSelect();

    if ($('justifModalTitle')) {
      $('justifModalTitle').textContent = targets.length === 1
        ? 'Justificar item'
        : `Justificar ${targets.length} itens em lote`;
    }
    if ($('justifModalContext')) {
      $('justifModalContext').textContent = targets.length === 1
        ? `${targets[0].plaqueta} · ${targets[0].bem} (${targets[0].setor})`
        : `${targets.length} itens selecionados · envio automático em blocos de até ${JUSTIF_BATCH_CHUNK_SIZE}.`;
    }

    const retBox = $('justifModalReturnedBox');
    const single = targets.length === 1 ? targets[0] : null;
    if (retBox) {
      if (single && single.isReturned) {
        retBox.innerHTML = `<strong>Devolvida pela Controladoria:</strong> ${safe(single.detail?.obsControladoria || 'Verifique e reenvie a justificativa corrigida.')}`;
        retBox.classList.remove('hidden');
      } else {
        retBox.classList.add('hidden');
        retBox.innerHTML = '';
      }
    }

    // Reset & pre-fill
    if ($('justifMotivo')) $('justifMotivo').value = '';
    if ($('justifDocText')) $('justifDocText').value = '';
    if ($('justifDocSectorSelect')) $('justifDocSectorSelect').value = '';
    if ($('justifDocOtherInput')) $('justifDocOtherInput').value = '';
    if ($('justifDetalhamento')) $('justifDetalhamento').value = '';
    if ($('justifSubmitProgress')) $('justifSubmitProgress').classList.add('hidden');

    if (single && single.detail) {
      const det = single.detail;
      if ($('justifMotivo') && JUSTIF_MOTIVOS.some((m) => m.value === det.motivoPadrao)) {
        $('justifMotivo').value = det.motivoPadrao;
      }
      if (det.motivoPadrao === JUSTIF_TRANSFER_MOTIVO && $('justifDocSectorSelect')) {
        const ref = String(det.docReferencia || '').trim();
        const hasOpt = [...$('justifDocSectorSelect').options].some((o) => o.value === ref);
        if (hasOpt) {
          $('justifDocSectorSelect').value = ref;
        } else if (ref) {
          $('justifDocSectorSelect').value = JUSTIF_OTHER_SECTOR_VAL;
          if ($('justifDocOtherInput')) $('justifDocOtherInput').value = ref;
        }
      } else if ($('justifDocText')) {
        $('justifDocText').value = det.docReferencia || '';
      }
      if ($('justifDetalhamento')) $('justifDetalhamento').value = det.detalhamento || '';
    }

    syncMotivoFormFields();
    modalOpen = true;
    if ($('justifFormModal')) $('justifFormModal').classList.remove('hidden');
  }

  function closeModal() {
    if (!modalOpen || isSubmitting) return;
    modalOpen = false;
    modalTargets = [];
    if ($('justifFormModal')) $('justifFormModal').classList.add('hidden');
  }

  async function submitForm() {
    if (isSubmitting || readOnly || !modalTargets.length) return;
    if (!navigator.onLine) return toast('É necessário estar online para enviar justificativas.');

    const motivoPadrao = $('justifMotivo')?.value || '';
    const meta = JUSTIF_MOTIVOS.find((m) => m.value === motivoPadrao);
    if (!meta) return toast('Selecione um motivo padronizado.');

    let docReferencia = '';
    if (meta.docType === 'sector') {
      const secChoice = $('justifDocSectorSelect')?.value || '';
      if (!secChoice) return toast('Selecione o setor de destino / empréstimo.');
      if (secChoice === JUSTIF_OTHER_SECTOR_VAL) {
        const otherVal = ($('justifDocOtherInput')?.value || '').trim();
        if (otherVal.length < 2) return toast('Informe o setor ou destino externo.');
        docReferencia = otherVal;
      } else {
        docReferencia = secChoice;
      }
    } else {
      docReferencia = ($('justifDocText')?.value || '').trim();
    }

    const detalhamento = ($('justifDetalhamento')?.value || '').trim();
    if (meta.detailRequired && detalhamento.length < 5) {
      return toast('Para "Outro motivo", o detalhamento é obrigatório (mínimo 5 caracteres).');
    }

    const eligibleTargets = modalTargets.filter((it) => !it.isAccepted);
    if (!eligibleTargets.length) {
      return toast('Todos os itens selecionados já foram aceitos pela Controladoria.');
    }

    const total = eligibleTargets.length;
    const chunks = [];
    for (let i = 0; i < total; i += JUSTIF_BATCH_CHUNK_SIZE) {
      chunks.push(eligibleTargets.slice(i, i + JUSTIF_BATCH_CHUNK_SIZE));
    }

    const runBatchId = makeUuid();
    const progEl = $('justifSubmitProgress');
    const btn = $('btnJustifSubmit');
    isSubmitting = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Enviando...';
    }
    if (progEl) {
      progEl.className = 'banner info';
      progEl.classList.remove('hidden');
    }

    const savedCodesAll = [];
    const skippedAccAll = [];
    const skippedLocAll = [];
    let processedCount = 0;

    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (progEl) {
          progEl.textContent = `Enviando ${processedCount}/${total}... (bloco ${i + 1} de ${chunks.length})`;
        }

        const data = await postApi('submitJustificativas', {
          justifCode,
          batchId: `${runBatchId}-c${i + 1}`,
          responsavelNome: profile.nome,
          responsavelContato: profile.contato,
          motivoPadrao,
          docReferencia,
          detalhamento,
          items: chunk.map((it) => ({
            codigo: it.codigo,
            plaqueta: it.plaqueta,
            bem: it.bem,
            categoria: it.categoria,
            setorOrigem: it.setor,
            localidadeOrigem: it.localidade,
            statusSesa: it.sesaStatusLabel
          }))
        });

        if (!data.ok) {
          if (data.code === 'JUSTIF_CLOSED') {
            readOnly = true;
            justifStatus = 'ENCERRADA';
            isSubmitting = false;
            closeModal();
            renderList();
            toast(data.error || 'Justificativas encerradas pela Controladoria.', 5000);
            return;
          }
          throw new Error(data.error || 'Falha ao gravar justificativas.');
        }

        if (Array.isArray(data.savedCodes)) savedCodesAll.push(...data.savedCodes);
        if (Array.isArray(data.skippedAcceptedCodes)) skippedAccAll.push(...data.skippedAcceptedCodes);
        if (Array.isArray(data.skippedLocatedCodes)) skippedLocAll.push(...data.skippedLocatedCodes);
        processedCount += chunk.length;
      }

      if (progEl) progEl.textContent = `Concluído: ${processedCount}/${total} processado(s). Atualizando...`;
      for (const c of [...savedCodesAll, ...skippedAccAll, ...skippedLocAll]) {
        selectedCodes.delete(c);
      }

      isSubmitting = false;
      closeModal();
      await refreshData({ silent: true });

      const parts = [`${savedCodesAll.length} justificativa(s) registrada(s)`];
      if (skippedAccAll.length > 0) parts.push(`${skippedAccAll.length} pulada(s) por já estarem Aceitas`);
      if (skippedLocAll.length > 0) parts.push(`${skippedLocAll.length} pulada(s) por já terem sido localizadas`);
      toast(parts.join(' · ') + '.', 5200);
    } catch (err) {
      if (savedCodesAll.length > 0) {
        for (const c of [...savedCodesAll, ...skippedAccAll, ...skippedLocAll]) {
          selectedCodes.delete(c);
        }
        await refreshData({ silent: true }).catch(() => {});
        toast(`Envio parcial: ${savedCodesAll.length} salva(s), falha no bloco seguinte (${err?.message || 'erro'}). Os restantes seguem selecionados.`, 6000);
      } else {
        toast(`Falha ao salvar: ${err?.message || 'erro de rede'}`, 5000);
      }
    } finally {
      isSubmitting = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Salvar justificativa';
      }
      if (progEl) progEl.classList.add('hidden');
    }
  }

  async function enterWithCode(rawCode, nome, contato) {
    const code = normalizeJustifCodeClient(rawCode);
    const cleanNome = String(nome || '').trim();
    const cleanContato = String(contato || '').trim();
    if (code.length < 4) return toast('Informe o código de justificativas (ex.: J-7K9M2P).');
    if (cleanNome.length < 3) return toast('Informe seu nome completo (mínimo 3 caracteres).');
    if (cleanContato.length < 2) return toast('Informe seu cargo/setor ou e-mail.');
    if (!navigator.onLine) return toast('É necessário estar online para acessar as justificativas.');

    const btn = $('btnEnterJustif');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Validando...';
    }
    try {
      const data = await postApi('getJustifBundle', {
        justifCode: code,
        includeDashboard: true,
        forceRefresh: true
      });
      if (!data.ok) {
        toast(data.error || 'Código de justificativas inválido.', 4500);
        return;
      }

      justifCode = code;
      inventarioId = String(data.inventarioId || '').trim().toUpperCase();
      justifStatus = data.justifStatus || 'ENCERRADA';
      readOnly = Boolean(data.readOnly);
      openedAt = data.openedAt || '';
      closedAt = data.closedAt || '';

      saveProfile(cleanNome, cleanContato);
      saveJustifSession(code, inventarioId);

      if (data.dashboard && data.dashboard.ok) {
        DashboardRenderer.applyData(data.dashboard);
      }
      DashboardRenderer.setJustifDetails(inventarioId, data.justifFields, data.justifRows);

      selectedCodes.clear();
      visibleLimit = JUSTIF_PAGE_SIZE;
      populateSectorDropdown();
      SessionManager.showView('justif');
      renderList();
      toast(readOnly ? `Acesso em modo consulta (${inventarioId}).` : `Conectado às justificativas de ${inventarioId}!`);
    } catch (err) {
      toast(`Erro ao acessar justificativas: ${err?.message || 'falha de rede'}`, 4500);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Entrar nas Justificativas';
      }
    }
  }

  async function refreshData(opts = {}) {
    if (!justifCode || !navigator.onLine) return false;
    const btn = $('btnJustifRefresh');
    if (!opts.silent && btn) btn.disabled = true;
    try {
      const data = await postApi('getJustifBundle', {
        justifCode,
        includeDashboard: true,
        forceRefresh: true
      });
      if (!data.ok) {
        if (!opts.silent) toast(data.error || 'Falha ao atualizar justificativas.');
        return false;
      }
      justifStatus = data.justifStatus || justifStatus;
      readOnly = Boolean(data.readOnly);
      openedAt = data.openedAt || openedAt;
      closedAt = data.closedAt || closedAt;
      if (data.dashboard && data.dashboard.ok) {
        DashboardRenderer.applyData(data.dashboard);
      }
      DashboardRenderer.setJustifDetails(data.inventarioId || inventarioId, data.justifFields, data.justifRows);
      renderList();
      return true;
    } catch {
      if (!opts.silent) toast('Falha ao atualizar justificativas.');
      return false;
    } finally {
      if (!opts.silent && btn) btn.disabled = false;
    }
  }

  function copyShareLink() {
    if (!justifCode) return;
    const url = buildJustifDeepLink(justifCode, selectedSector);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(url).then(() => toast('Link de justificativas copiado!')).catch(() => prompt('Copie o link:', url));
    } else {
      prompt('Copie o link:', url);
    }
  }

  function onCatalogReady() {
    populateSectorDropdown();
    if (SessionManager.getCurrentView() === 'justif') renderList();
  }

  function onInstLoaded() {
    if (SessionManager.getCurrentView() === 'justif' && (scope === 'inst' || scope === 'all')) {
      populateSectorDropdown();
      renderList();
    }
  }

  function init() {
    if (initialized) return;
    initialized = true;
    syncProfileInputs();

    if ($('justifSector')) {
      $('justifSector').onchange = (e) => {
        selectedSector = e.target.value;
        visibleLimit = JUSTIF_PAGE_SIZE;
        renderList();
      };
    }
    if ($('justifScope')) {
      $('justifScope').onchange = (e) => {
        scope = e.target.value || 'regular';
        visibleLimit = JUSTIF_PAGE_SIZE;
        populateSectorDropdown();
        renderList();
      };
    }
    if ($('justifSesaFilter')) {
      $('justifSesaFilter').onchange = (e) => {
        sesaFilter = e.target.value || 'all';
        visibleLimit = JUSTIF_PAGE_SIZE;
        renderList();
      };
    }
    if ($('justifStatusFilter')) {
      $('justifStatusFilter').onchange = (e) => {
        statusFilter = e.target.value || 'all';
        visibleLimit = JUSTIF_PAGE_SIZE;
        renderList();
      };
    }
    if ($('justifSort')) {
      $('justifSort').onchange = (e) => {
        sortMode = e.target.value || 'priority';
        renderList();
      };
    }
    if ($('justifSearch')) {
      let tmr = null;
      $('justifSearch').oninput = (e) => {
        searchQuery = e.target.value || '';
        if (tmr) clearTimeout(tmr);
        tmr = setTimeout(() => {
          tmr = null;
          visibleLimit = JUSTIF_PAGE_SIZE;
          renderList();
        }, 120);
      };
    }

    if ($('btnJustifFilterReturned')) {
      $('btnJustifFilterReturned').onclick = () => {
        statusFilter = 'devolvida';
        if ($('justifStatusFilter')) $('justifStatusFilter').value = 'devolvida';
        visibleLimit = JUSTIF_PAGE_SIZE;
        renderList();
      };
    }
    if ($('btnJustifLoadMore')) {
      $('btnJustifLoadMore').onclick = () => {
        visibleLimit += JUSTIF_PAGE_SIZE;
        renderList();
      };
    }
    if ($('btnJustifSelVisible')) $('btnJustifSelVisible').onclick = selectVisibleEligible;
    if ($('btnJustifClearSel')) {
      $('btnJustifClearSel').onclick = () => {
        selectedCodes.clear();
        renderList();
      };
    }
    if ($('btnJustifOpenBatch')) {
      $('btnJustifOpenBatch').onclick = () => openFormForCodes([...selectedCodes]);
    }
    if ($('btnJustifRefresh')) $('btnJustifRefresh').onclick = () => refreshData({ silent: false });
    if ($('btnJustifShareLink')) $('btnJustifShareLink').onclick = copyShareLink;
    if ($('btnJustifEditProfile')) {
      $('btnJustifEditProfile').onclick = () => {
        SessionManager.showView('portal');
        SessionManager.openSubPanel('justifJoinPanel');
        if ($('justifRespName')) $('justifRespName').focus();
      };
    }
    if ($('btnJustifPortal')) {
      $('btnJustifPortal').onclick = () => SessionManager.showView('portal');
    }

    if ($('justifList')) {
      $('justifList').addEventListener('change', (ev) => {
        const chk = ev?.target?.closest ? ev.target.closest('[data-jst-check]') : null;
        if (!chk) return;
        const cod = chk.dataset.jstCheck;
        if (chk.checked) {
          if (selectedCodes.size >= JUSTIF_MAX_SELECTION) {
            chk.checked = false;
            toast(`Limite máximo de ${JUSTIF_MAX_SELECTION} itens por lote.`);
            return;
          }
          selectedCodes.add(cod);
        } else {
          selectedCodes.delete(cod);
        }
        syncBatchBar();
      });
      $('justifList').addEventListener('click', (ev) => {
        const target = ev?.target?.nodeType === 3 ? ev.target.parentElement : ev?.target;
        const editBtn = target?.closest ? target.closest('[data-jst-edit]') : null;
        if (editBtn) {
          openFormForCodes([editBtn.dataset.jstEdit]);
          return;
        }
        const sameBtn = target?.closest ? target.closest('[data-jst-same]') : null;
        if (sameBtn) {
          selectSameDescription(sameBtn.dataset.jstSame);
        }
      });
    }

    if ($('justifMotivo')) $('justifMotivo').onchange = syncMotivoFormFields;
    if ($('justifDocSectorSelect')) $('justifDocSectorSelect').onchange = syncMotivoFormFields;
    if ($('btnJustifModalClose')) $('btnJustifModalClose').onclick = closeModal;
    if ($('btnJustifModalCancel')) $('btnJustifModalCancel').onclick = closeModal;
    if ($('justifFormModal')) {
      $('justifFormModal').addEventListener('click', (ev) => {
        if (ev.target === $('justifFormModal')) closeModal();
      });
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && modalOpen) closeModal();
    });
    if ($('btnJustifSubmit')) $('btnJustifSubmit').onclick = submitForm;
  }

  return {
    init,
    enterWithCode,
    refreshData,
    setPendingDeepLinkSector,
    onCatalogReady,
    onInstLoaded,
    registerExportColumns,
    openFormForCodes,
    closeModal,
    isModalOpen: () => modalOpen,
    selectSameDescription,
    getFilteredCount: () => filteredCache.length,
    getSelectedCodes: () => [...selectedCodes]
  };
})();

// ============================================================================
// Sincronização em Lote Offline-First (respeitando sessão ativa + GPS)
// ============================================================================
const SyncManager = (() => {
  let isSyncing = false;
  let debounceTimer = null;
  let backoffMs = 5000;
  let nextRetryAt = 0;

  function scheduleSync(delayMs = 2500) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      syncPending(false);
    }, delayMs);
  }

  async function syncPending(manual = false) {
    const { apiUrl } = getConnectionConfig();
    const sessionCode = SessionManager.getCode();
    if (!apiUrl) {
      if (manual) toast('Informe a URL do Web App do Google Apps Script antes de sincronizar.');
      return;
    }
    if (!sessionCode) return;
    if (!navigator.onLine) {
      if (manual) toast('Sem internet no momento. As contagens permanecem salvas na fila offline.');
      return;
    }
    if (isSyncing) return;
    if (!manual && Date.now() < nextRetryAt) return;

    const all = await StorageAdapter.getAll();
    const pending = all.filter((e) => e.syncStatus === 'pending' && !(e.action === 'REGISTRO' && e.voided));

    if (!pending.length) {
      if (manual) toast('Tudo já está sincronizado com a planilha.');
      await refresh();
      return;
    }

    isSyncing = true;
    $('syncNow').disabled = true;
    $('syncBadge').textContent = 'Sincronizando...';
    $('syncBadge').className = 'hbadge warn';

    let totalSynced = 0;
    try {
      for (let i = 0; i < pending.length; i += 25) {
        const chunk = pending.slice(i, i + 25);
        const data = await postApi('syncBatch', {
          sessionCode,
          events: chunk.map((e) => ({
            eventId: e.eventId,
            action: e.action,
            refEventId: e.refEventId || '',
            codigo: e.codigo,
            plaqueta: e.plaqueta,
            bem: e.bem || '',
            status: e.status,
            condition: e.condition,
            foundSector: e.foundSector,
            foundLocality: e.foundLocality,
            originalSector: e.originalSector,
            originalLocality: e.originalLocality,
            worker: e.worker,
            datetime: e.datetime,
            barcodeRaw: e.barcodeRaw || '',
            notes: e.notes || '',
            deviceId: e.deviceId || DEVICE_ID,
            sessionCode: e.sessionCode || sessionCode,
            inventarioId: e.inventarioId || SessionManager.getInventarioId() || '',
            latitude: e.latitude ?? '',
            longitude: e.longitude ?? '',
            gpsAccuracy: e.gpsAccuracy ?? ''
          }))
        });

        if (!data.ok) {
          if (data.code === 'SESSION_CLOSED') {
            SessionManager.handleSessionClosed(data.error);
            return;
          }
          throw new Error(data.error || 'Resposta inválida da planilha');
        }

        const syncedIds = [
          ...(Array.isArray(data.acceptedIds) ? data.acceptedIds : []),
          ...(Array.isArray(data.duplicateIds) ? data.duplicateIds : [])
        ];
        await StorageAdapter.markSynced(syncedIds, data.serverTime || dateNow());
        totalSynced += syncedIds.length;
      }

      backoffMs = 5000;
      nextRetryAt = 0;
      $('syncInfo').textContent = `Última sincronização: ${dateNow()} (${totalSynced} registro(s) enviado(s)).`;
      if (manual) toast(`Sincronização concluída: ${totalSynced} registro(s) enviado(s).`);
    } catch (err) {
      nextRetryAt = Date.now() + backoffMs;
      backoffMs = Math.min(60000, backoffMs * 2);
      const errMsg = err?.message || 'falha de rede';
      $('syncInfo').textContent = `Envio pendente (${errMsg}). Nova tentativa automática ao restabelecer conexão.`;
      if (manual) toast(`Falha ao sincronizar: ${errMsg}`, 4500);
    } finally {
      isSyncing = false;
      $('syncNow').disabled = false;
      await refresh();
    }
  }

  async function testConnection() {
    const { apiUrl } = getConnectionConfig();
    if (!apiUrl) return toast('URL do Web App do Google Apps Script não configurada.');
    updateConnectionUI('Testando conexão com Google Planilhas...');
    try {
      const sep = apiUrl.includes('?') ? '&' : '?';
      const url = `${apiUrl}${sep}action=ping`;
      const res = await fetch(url, { method: 'GET', redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !data.ok) throw new Error(data?.error || 'Falha na validação');
      const msg = `Conectado! Planilha: ${data.baseRows ?? '?'} bens · ${data.confRows ?? 0} conferências (${data.serverTime || 'OK'}).`;
      updateConnectionUI(msg);
      toast('Conexão com Google Planilhas verificada!');
      syncPending(false);
    } catch (err) {
      const msg = `Erro ao conectar: ${err?.message || 'verifique a URL e a implantação como Qualquer pessoa.'}`;
      updateConnectionUI(msg);
      toast(msg, 5000);
    }
  }

  return { scheduleSync, syncPending, testConnection };
})();

// ============================================================================
// Sessão do colaborador e localização física
// ============================================================================
function saveSession() {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({
      worker: $('worker').value,
      sector: $('sector').value,
      locality: $('locality').value
    }));
  } catch {}
}

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s.worker) $('worker').value = s.worker;
    if (s.sector && sectors.includes(s.sector)) {
      $('sector').value = s.sector;
      syncAutoInstModeForSector(s.sector);
      populateLocalities(s.locality || '');
    }
  } catch {}
}

function initSelect(id, values) {
  const s = $(id);
  for (const v of values) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    s.append(o);
  }
}

function populateLocalities(preferred = '') {
  const s = $('sector').value;
  const vals = [...(localitiesBySector.get(s) || [])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const sel = $('locality');
  sel.innerHTML = '<option value="">Selecione a localidade</option>';
  for (const v of vals) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    sel.append(o);
  }
  if (preferred && vals.includes(preferred)) sel.value = preferred;
  updateLocation();
}

function activeLocationReady() {
  return Boolean($('sector').value && $('locality').value);
}

function updateLocation() {
  const s = $('sector').value;
  const l = $('locality').value;
  const el = $('activeLocation');
  if (activeLocationReady()) {
    el.textContent = `Localização ativa: ${s} · ${l}`;
    el.className = 'pill ok';
  } else {
    el.textContent = 'Localização não definida';
    el.className = 'pill warn';
  }
  updateSectorBaseCounter();
  saveSession();
}

function initSelectWithCurrent(id, vals, current, placeholder = 'Selecione...') {
  const s = $(id);
  s.innerHTML = '';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = placeholder;
  s.append(ph);
  for (const v of vals) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    if (v === current) o.selected = true;
    s.append(o);
  }
  if (current && !vals.includes(current)) {
    const o = document.createElement('option');
    o.value = current;
    o.textContent = current;
    o.selected = true;
    s.append(o);
  }
}

// ============================================================================
// Renderização do bem, busca e resumo local
// ============================================================================
function getSesaBadgeInfo(a) {
  if (a?._source === 'sesa_only') return { text: 'Só na SESA', cls: 'sesa-only' };
  if (a?.SESA_STATUS === 'P') return { text: 'SESA Patrimonial', cls: 'sesa-pat' };
  if (a?.SESA_STATUS === 'C') return { text: 'SESA Extravio — Recuperado!', cls: 'sesa-ext' };
  return { text: 'Só no MV', cls: 'sesa-mv' };
}

async function renderAsset(a, code) {
  activeAsset = a;
  const isSesaOnly = a._source === 'sesa_only';
  const isInst = a._source === 'inst';
  const origSector = String(a.SETOR || '').trim();
  const origLoc = String(a.LOCALIDADE || '').trim();
  const curSector = $('sector').value;
  const curLoc = $('locality').value;
  const isDiff = (s, l) => !isSesaOnly && Boolean(s && l) && (origSector !== s || origLoc !== l);
  const diff = isDiff(curSector, curLoc);
  const sesaBadge = getSesaBadgeInfo(a);
  const valFmt = formatBrl(a.VALOR_BRUTO);

  const previous = await StorageAdapter.getAll();
  const key = assetKey(a.PLAQUETA, a.CODIGO);
  const curInv = SessionManager.getInventarioId();
  const alreadyCounted = previous.some((x) =>
    x.action === 'REGISTRO' &&
    !x.voided &&
    assetKey(x.plaqueta, x.codigo) === key &&
    x.status !== 'Não localizado' &&
    (!curInv || !x.inventarioId || x.inventarioId === curInv)
  );

  const metaLineParts = [`PLAQUETA: ${safe(a.PLAQUETA)}`, `CÓDIGO: ${safe(a.CODIGO)}`];
  if (a.SESA_PAT && a.SESA_PAT !== a.PLAQUETA) metaLineParts.push(`SESA: ${safe(a.SESA_PAT)}`);
  if (valFmt) metaLineParts.push(`Valor bruto: ${safe(valFmt)}`);

  const statusOptionsHtml = isSesaOnly
    ? '<option value="SO_NA_SESA" selected>Encontrado (Só na SESA)</option>'
    : `<option value="Encontrado e conferido" ${!diff ? 'selected' : ''}>Encontrado e conferido</option>
       <option value="Encontrado com divergência" ${diff ? 'selected' : ''}>Encontrado com divergência</option>`;

  $('result').innerHTML = `<div class="asset">
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
      <span id="locPill" class="pill ${isSesaOnly ? 'sesa-only' : (diff ? 'warn' : 'ok')}">${isSesaOnly ? 'Item da Base SESA' : (diff ? 'Localização divergente' : 'Cadastro localizado')}</span>
      ${!isSesaOnly ? `<span class="pill ${sesaBadge.cls}">${safe(sesaBadge.text)}</span>` : ''}
      ${isInst ? '<span class="pill info">Instrumental</span>' : ''}
      ${alreadyCounted ? '<span class="pill warn">Já contado neste aparelho</span>' : ''}
    </div>
    <strong>${safe(a.BEM)}</strong>
    <small>${metaLineParts.join(' · ')}</small>
    <p class="hint">${isSesaOnly ? `Setor na SESA: ${safe(origSector || '—')}${a.CATEGORIA_INVENTARIO ? ` · ${safe(a.CATEGORIA_INVENTARIO)}` : ''}` : `Cadastrado em: ${safe(origSector || '—')} · ${safe(origLoc || '—')}`}</p>
    <label for="condition">Estado de conservação</label>
    <select id="condition"><option>Bom</option><option>Regular</option><option>Ruim</option><option>Inservível</option></select>
    <label for="status">Situação</label>
    <select id="status">${statusOptionsHtml}</select>
    <label for="foundSector">SETOR encontrado</label><select id="foundSector"></select>
    <label for="foundLocality">LOCALIDADE encontrada</label><select id="foundLocality"></select>
    <label for="notes">Observações</label><textarea id="notes" placeholder="Registre divergências ou informações relevantes"></textarea>
    <div class="row" style="margin-top:10px">
      <button type="button" class="primary" id="saveFound">Salvar contagem</button>
      <button type="button" class="secondary" id="clearAsset">Cancelar</button>
    </div>
  </div>`;

  initSelectWithCurrent('foundSector', sectors, curSector, 'Selecione o setor');
  const foundLocVals = [...(localitiesBySector.get(curSector) || [])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  initSelectWithCurrent('foundLocality', foundLocVals, curLoc, 'Selecione a localidade');

  function syncDivergence() {
    if (isSesaOnly) {
      $('status').value = 'SO_NA_SESA';
      const pill = $('locPill');
      if (pill) {
        pill.textContent = 'Item da Base SESA';
        pill.className = 'pill sesa-only';
      }
      return;
    }
    const fs = $('foundSector').value;
    const fl = $('foundLocality').value;
    const d = isDiff(fs, fl);
    $('status').value = d ? 'Encontrado com divergência' : 'Encontrado e conferido';
    const pill = $('locPill');
    if (pill) {
      pill.textContent = d ? 'Localização divergente' : 'Cadastro localizado';
      pill.className = 'pill ' + (d ? 'warn' : 'ok');
    }
  }

  $('foundSector').onchange = () => {
    const vals = [...(localitiesBySector.get($('foundSector').value) || [])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
    initSelectWithCurrent('foundLocality', vals, vals[0] || '', 'Selecione a localidade');
    syncDivergence();
  };
  $('foundLocality').onchange = syncDivergence;

  $('saveFound').onclick = async () => {
    const fs = $('foundSector').value;
    const fl = $('foundLocality').value;
    if (!fs || !fl) return toast('Selecione SETOR e LOCALIDADE encontrados antes de salvar.');
    const prevNow = await StorageAdapter.getAll();
    const already = prevNow.some((x) =>
      x.action === 'REGISTRO' &&
      !x.voided &&
      assetKey(x.plaqueta, x.codigo) === key &&
      x.status !== 'Não localizado' &&
      (!curInv || !x.inventarioId || x.inventarioId === curInv)
    );
    if (already && !confirm('Este patrimônio já foi contado neste aparelho. Deseja registrar uma nova conferência?')) return;

    const btn = $('saveFound');
    btn.disabled = true;
    btn.textContent = 'Salvando...';
    try {
      const gps = await GpsService.captureQuick(3000);
      const ev = {
        eventId: makeUuid(),
        action: 'REGISTRO',
        refEventId: '',
        syncStatus: 'pending',
        syncedAt: null,
        voided: false,
        createdAtMs: Date.now(),
        worker: $('worker').value.trim(),
        barcodeRaw: code,
        plaqueta: a.PLAQUETA,
        codigo: a.CODIGO,
        bem: a.BEM,
        status: $('status').value,
        condition: $('condition').value,
        foundSector: fs,
        foundLocality: fl,
        originalSector: a.SETOR,
        originalLocality: a.LOCALIDADE,
        notes: $('notes').value.trim(),
        datetime: dateNow(),
        deviceId: DEVICE_ID,
        sessionCode: SessionManager.getCode(),
        inventarioId: SessionManager.getInventarioId(),
        latitude: gps.latitude,
        longitude: gps.longitude,
        gpsAccuracy: gps.gpsAccuracy
      };

      await StorageAdapter.put(ev);
      activeAsset = null;
      $('result').innerHTML = '';
      $('code').value = '';
      toast('Contagem salva localmente.');
      await refresh();
      SyncManager.scheduleSync(2500);
    } finally {
      if ($('saveFound')) {
        $('saveFound').disabled = false;
        $('saveFound').textContent = 'Salvar contagem';
      }
    }
  };

  $('clearAsset').onclick = () => {
    $('result').innerHTML = '';
    activeAsset = null;
  };
}

function makeNoTagCode() {
  const ts = Date.now().toString(36).toUpperCase().slice(-5);
  const rnd = Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X');
  return `SP-${ts}${rnd}`;
}

function openNoTagForm() {
  if (!SessionManager.getCode()) return toast('Entre em uma sessão ativa antes de cadastrar.');
  $('result').innerHTML = '';
  activeAsset = null;
  const secSel = $('noTagSector');
  const activeSec = $('sector').value;
  if (activeSec && [...secSel.options].some((o) => o.value === activeSec)) {
    secSel.value = activeSec;
  }
  $('noTagPanel').classList.remove('hidden');
  $('noTagDesc').focus();
}

function closeNoTagForm() {
  $('noTagPanel').classList.add('hidden');
  $('noTagDesc').value = '';
  $('noTagNotes').value = '';
  $('noTagCondition').value = 'Bom';
}

async function saveNoTagAsset() {
  if (!SessionManager.getCode()) return toast('Entre em uma sessão ativa antes de salvar.');
  const sec = $('noTagSector').value.trim();
  const desc = $('noTagDesc').value.trim();
  const cond = $('noTagCondition').value.trim() || 'Bom';
  const notes = $('noTagNotes').value.trim();
  if (!sec) return toast('Selecione o setor atual antes de salvar.');
  if (!desc) return toast('Informe a descrição do bem sem plaqueta.');

  const btn = $('btnSaveNoTag');
  btn.disabled = true;
  btn.textContent = 'Salvando...';
  try {
    const gps = await GpsService.captureQuick(3000);
    const tempCode = makeNoTagCode();
    const activeSec = $('sector').value.trim();
    const activeLoc = $('locality').value.trim();
    const ev = {
      eventId: makeUuid(),
      action: 'REGISTRO',
      refEventId: '',
      syncStatus: 'pending',
      syncedAt: null,
      voided: false,
      createdAtMs: Date.now(),
      worker: $('worker').value.trim(),
      barcodeRaw: '',
      plaqueta: tempCode,
      codigo: tempCode,
      bem: desc,
      status: 'SEM_PLAQUETA',
      condition: cond,
      foundSector: sec,
      foundLocality: sec === activeSec ? activeLoc : '',
      originalSector: '',
      originalLocality: '',
      notes,
      datetime: dateNow(),
      deviceId: DEVICE_ID,
      sessionCode: SessionManager.getCode(),
      inventarioId: SessionManager.getInventarioId(),
      latitude: gps.latitude,
      longitude: gps.longitude,
      gpsAccuracy: gps.gpsAccuracy
    };
    await StorageAdapter.put(ev);
    closeNoTagForm();
    toast(`Bem sem plaqueta salvo (${tempCode}).`);
    await refresh();
    SyncManager.scheduleSync(2500);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Salvar sem plaqueta';
  }
}

async function lookup() {
  const raw = $('code').value.trim();
  if (!raw) return toast('Leia ou digite o código da plaqueta.');
  if (!BASE.length) return toast('Aguarde o carregamento do catálogo.');

  const btn = $('lookup');
  if (shouldAutoLoadInstrumentais(raw)) {
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Carregando instrumentais...';
    try {
      await ensureInstrumentaisLoaded();
    } catch {
      toast('Não foi possível carregar os instrumentais. Verifique a conexão.');
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = prevText === 'Carregando instrumentais...' ? 'Localizar patrimônio' : prevText;
    }
  }

  let { matches, keyUsed, strippedSesa11 } = findAssetsByCode(raw);

  // Fallback automático exclusivo para os 542 instrumentais numéricos (sem colisão com INST- nem 11121)
  if (!matches.length && isPureNumericNon11121(raw)) {
    if (!instLoaded) {
      const prevText = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Buscando instrumentais...';
      try {
        await ensureInstrumentaisLoaded();
      } catch {
        // Segue sem fallback de rede offline se ainda não estiver no cache
      } finally {
        btn.disabled = false;
        btn.textContent = prevText === 'Buscando instrumentais...' ? 'Localizar patrimônio' : prevText;
      }
    }
    if (instLoaded) {
      const fallback = lookupNumericInstOnly(raw);
      if (fallback.matches.length) {
        matches = fallback.matches;
        keyUsed = fallback.keyUsed;
      }
    }
  }

  if (!matches.length) {
    const codeMsg = (strippedSesa11 && keyUsed && keyUsed !== raw)
      ? `${safe(keyUsed)} (lido: ${safe(raw)})`
      : safe(keyUsed);
    $('result').innerHTML = `<div class="asset"><strong>Patrimônio não encontrado</strong><p class="hint">Código utilizado na busca: ${codeMsg}. Confira a leitura ou tente a digitação manual.</p></div>`;
    return;
  }
  if (matches.length > 1) {
    $('result').innerHTML = '<div class="asset"><strong>Mais de um cadastro possui esta plaqueta.</strong><p class="hint">Selecione pelo Código MV, Bem e Setor:</p>' +
      matches.map((a, i) => {
        const sb = getSesaBadgeInfo(a);
        const val = formatBrl(a.VALOR_BRUTO);
        return `<button type="button" class="secondary" style="width:100%;margin:4px 0;text-align:left" data-dup="${i}">
          <b>Cód. ${safe(a.CODIGO)}</b> · ${safe(a.BEM)}<br>
          <small>${safe(a.SETOR)} · ${safe(a.LOCALIDADE)} · ${safe(sb.text)}${val ? ` · ${safe(val)}` : ''}</small>
        </button>`;
      }).join('') + '</div>';
    document.querySelectorAll('[data-dup]').forEach((b) => {
      b.onclick = () => renderAsset(matches[Number(b.dataset.dup)], raw);
    });
    return;
  }
  renderAsset(matches[0], raw);
}

async function refresh() {
  const all = await StorageAdapter.getAll();
  const activeRecords = all.filter((x) => x.action === 'REGISTRO' && !x.voided);
  const pendingCount = all.filter((x) => x.syncStatus === 'pending' && !(x.action === 'REGISTRO' && x.voided)).length;

  const latest = new Map();
  for (const x of activeRecords) latest.set(assetKey(x.plaqueta, x.codigo), x);
  const current = [...latest.values()];

  $('countFound').textContent = current.filter((x) => x.status !== 'Não localizado').length.toLocaleString('pt-BR');
  $('countNo').textContent = current.filter((x) => x.status === 'Não localizado').length.toLocaleString('pt-BR');
  $('countPending').textContent = pendingCount.toLocaleString('pt-BR');
  updateSectorBaseCounter();

  const { apiUrl } = getConnectionConfig();
  const syncBadge = $('syncBadge');
  if (!apiUrl) {
    syncBadge.textContent = 'Planilha: não configurada';
    syncBadge.className = 'hbadge';
  } else if (pendingCount > 0) {
    syncBadge.textContent = `Pendentes: ${pendingCount}`;
    syncBadge.className = 'hbadge warn';
  } else {
    syncBadge.textContent = 'Planilha: sincronizado';
    syncBadge.className = 'hbadge ok';
  }

  const last = activeRecords.slice(-10).reverse();
  $('recent').innerHTML = last.length ? last.map((x) => `<div class="asset">
    <div class="asset-head">
      <div>
        <strong>${safe(x.plaqueta)} · ${safe(x.bem || '')}</strong>
        <small>${safe(x.status)} · ${safe(x.foundSector)}${x.foundLocality ? ` · ${safe(x.foundLocality)}` : ''} · ${safe(x.datetime)}${x.latitude !== '' && x.latitude !== undefined ? ` · GPS ±${safe(x.gpsAccuracy)}m` : ''}</small>
        ${x.status === 'SEM_PLAQUETA' ? '<span class="pill info" style="margin-top:5px;margin-right:4px">Sem Plaqueta</span>' : ''}
        ${x.status === 'SO_NA_SESA' ? '<span class="pill sesa-only" style="margin-top:5px;margin-right:4px">Só na SESA</span>' : ''}
        <span class="pill ${x.syncStatus === 'synced' ? 'ok' : 'warn'}" style="margin-top:5px">${x.syncStatus === 'synced' ? 'Sincronizado' : 'Pendente envio'}</span>
      </div>
      <button type="button" class="danger btn-sm" data-del="${safe(x.eventId)}">Excluir</button>
    </div>
  </div>`).join('') : 'Nenhum bem contado neste aparelho.';

  document.querySelectorAll('[data-del]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('Deseja excluir esta conferência? (Se já foi enviada à planilha, um estorno será registrado.)')) return;
      await StorageAdapter.voidEvent(btn.dataset.del);
      toast('Conferência excluída.');
      await refresh();
      SyncManager.scheduleSync(1500);
    };
  });
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/[;"\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function download(content, name, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function exportLocalCsv() {
  const ev = (await StorageAdapter.getAll()).filter((x) => x.action === 'REGISTRO' && !x.voided);
  if (!ev.length) return toast('Ainda não há contagens para exportar.');
  const extra = [
    'SITUACAO_INVENTARIO', 'ESTADO_CONSERVACAO', 'SETOR_ENCONTRADO', 'LOCALIDADE_ENCONTRADA',
    'COLABORADOR', 'DATA_HORA_CONTAGEM', 'CODIGO_LIDO', 'OBSERVACOES',
    'EVENT_ID', 'SYNC_STATUS', 'SESSION_CODE', 'INVENTARIO_ID', 'LATITUDE', 'LONGITUDE', 'PRECISAO_GPS'
  ];
  const lines = [[...CATALOG_HEADERS, ...extra].map(csvCell).join(';')];
  for (const e of ev) {
    lines.push([
      e.codigo, e.plaqueta, e.bem, e.originalSector, e.originalLocality,
      e.status, e.condition, e.foundSector, e.foundLocality, e.worker,
      e.datetime, e.barcodeRaw, e.notes, e.eventId, e.syncStatus,
      e.sessionCode || '', e.inventarioId || '', e.latitude ?? '', e.longitude ?? '', e.gpsAccuracy ?? ''
    ].map(csvCell).join(';'));
  }
  download('\ufeff' + lines.join('\r\n'), 'inventario_contado_local.csv', 'text/csv;charset=utf-8');
  toast('Arquivo CSV local exportado.');
}

async function exportLocalJson() {
  const ev = await StorageAdapter.getAll();
  if (!ev.length) return toast('Ainda não há contagens para fazer cópia de segurança.');
  download(JSON.stringify({ createdAt: dateNow(), deviceId: DEVICE_ID, events: ev }, null, 2), 'backup_inventario.json', 'application/json');
  toast('Cópia de segurança (JSON) exportada.');
}

// ============================================================================
// Scanner Duplo Offline (BarcodeDetector + ZXing-JS) & Câmera Ao Vivo + Foto
// ============================================================================
function feedbackSuccess() {
  try { if (navigator.vibrate) navigator.vibrate(80); } catch {}
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1046;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.11);
    setTimeout(() => ctx.close().catch(() => {}), 250);
  } catch {}
}

const BarcodeEngine = (() => {
  const LIVE_NATIVE_FORMATS = ['code_128', 'code_39', 'qr_code', 'data_matrix', 'itf'];
  const LIVE_ALLOWED_FORMATS = new Set(['CODE_128', 'CODE_39', 'QR_CODE', 'DATA_MATRIX', 'ITF']);
  const PHOTO_NATIVE_FORMATS = ['code_128', 'code_39', 'code_93', 'itf', 'codabar', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code', 'data_matrix'];
  const ITF_LIVE_PATTERN = /^(11\d{12}|0000\d{8})$/;
  const LIVE_ITF_ALLOWED_LENGTHS = [12, 14];
  const LIVE_ROI_W_RATIO = 0.86;
  const LIVE_ROI_H_RATIO = 0.30;
  const LIVE_ROI_MAX_WIDTH = 760;

  let nativeLiveDetector = null;
  let nativeLiveCoversAll = false;
  let nativePhotoDetector = null;
  let nativeFailCount = 0;
  let zxingLiveFastReader = null;
  let zxingLiveHardReader = null;
  let zxingPhotoReader = null;
  let lastLiveMode = null;
  let initPromise = null;

  function resetLiveMode() {
    lastLiveMode = null;
  }

  function normalizeFormat(fmt) {
    if (fmt === null || fmt === undefined) return '';
    if (typeof fmt === 'number' && typeof ZXing !== 'undefined' && ZXing.BarcodeFormat) {
      const mapped = ZXing.BarcodeFormat[fmt] ||
        Object.keys(ZXing.BarcodeFormat).find((k) => ZXing.BarcodeFormat[k] === fmt);
      return String(mapped || fmt).trim().toUpperCase().replace(/-/g, '_');
    }
    return String(fmt).trim().toUpperCase().replace(/-/g, '_');
  }

  function cleanBarcodeText(raw) {
    return String(raw ?? '').replace(/[\x00-\x1f\x7f]+/g, '').trim();
  }

  function validateLiveDetection(hit) {
    if (!hit || typeof hit !== 'object') return null;
    const format = normalizeFormat(hit.format);
    if (!LIVE_ALLOWED_FORMATS.has(format)) return null;
    const text = cleanBarcodeText(hit.text);
    if (!text) return null;
    if (format === 'ITF') {
      const compact = text.replace(/\s+/g, '');
      if (!ITF_LIVE_PATTERN.test(compact)) return null;
      return { text: compact, format: 'ITF' };
    }
    const alnum = text.replace(/[^A-Za-z0-9]/g, '');
    if (alnum.length < 4) return null;
    return { text, format };
  }

  function makeReader(formats, tryHarder, allowedLengths = null) {
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, formats);
    if (tryHarder) hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    if (allowedLengths && ZXing.DecodeHintType.ALLOWED_LENGTHS !== undefined) {
      hints.set(ZXing.DecodeHintType.ALLOWED_LENGTHS, allowedLengths);
    }
    const r = new ZXing.MultiFormatReader();
    r.setHints(hints);
    return r;
  }

  function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (typeof ZXing !== 'undefined' && ZXing.MultiFormatReader) {
        try {
          const liveFormats = [
            ZXing.BarcodeFormat.CODE_128,
            ZXing.BarcodeFormat.CODE_39,
            ZXing.BarcodeFormat.QR_CODE,
            ZXing.BarcodeFormat.DATA_MATRIX,
            ZXing.BarcodeFormat.ITF
          ].filter((x) => x !== undefined);
          const photoFormats = [
            ZXing.BarcodeFormat.CODE_128,
            ZXing.BarcodeFormat.CODE_39,
            ZXing.BarcodeFormat.CODE_93,
            ZXing.BarcodeFormat.ITF,
            ZXing.BarcodeFormat.CODABAR,
            ZXing.BarcodeFormat.EAN_13,
            ZXing.BarcodeFormat.EAN_8,
            ZXing.BarcodeFormat.UPC_A,
            ZXing.BarcodeFormat.UPC_E,
            ZXing.BarcodeFormat.QR_CODE,
            ZXing.BarcodeFormat.DATA_MATRIX
          ].filter((x) => x !== undefined);
          zxingLiveFastReader = makeReader(liveFormats, false, LIVE_ITF_ALLOWED_LENGTHS);
          zxingLiveHardReader = makeReader(liveFormats, true, LIVE_ITF_ALLOWED_LENGTHS);
          zxingPhotoReader = makeReader(photoFormats, true);
        } catch {}
      }
      if ('BarcodeDetector' in window && typeof BarcodeDetector.getSupportedFormats === 'function') {
        try {
          const supported = await BarcodeDetector.getSupportedFormats();
          const liveFmts = LIVE_NATIVE_FORMATS.filter((f) => supported.includes(f));
          if (liveFmts.length) {
            nativeLiveDetector = new BarcodeDetector({ formats: liveFmts });
            nativeLiveCoversAll = (liveFmts.length === LIVE_NATIVE_FORMATS.length);
          }
          const photoFmts = PHOTO_NATIVE_FORMATS.filter((f) => supported.includes(f));
          if (photoFmts.length) {
            nativePhotoDetector = new BarcodeDetector({ formats: photoFmts });
          }
        } catch {}
      }
    })();
    return initPromise;
  }

  // Wrapper imutável que corrige o bug do HTMLCanvasElementLuminanceSource.rotate()
  function createCanvasSource(canvas, allowRotate = true) {
    const source = new ZXing.HTMLCanvasElementLuminanceSource(canvas, false);
    let rotatedSource = null;
    source.isRotateSupported = () => Boolean(allowRotate);
    if (allowRotate) {
      source.rotateCounterClockwise = () => {
        if (!rotatedSource) {
          const rotCanvas = document.createElement('canvas');
          rotCanvas.width = canvas.height;
          rotCanvas.height = canvas.width;
          const rctx = rotCanvas.getContext('2d', { willReadFrequently: true });
          rctx.translate(0, rotCanvas.height);
          rctx.rotate(-Math.PI / 2);
          rctx.drawImage(canvas, 0, 0);
          rotatedSource = createCanvasSource(rotCanvas, false);
        }
        return rotatedSource;
      };
    }
    return source;
  }

  function runReader(reader, bitmap) {
    try {
      const res = reader.decodeWithState(bitmap);
      if (res && res.getText()) {
        const text = res.getText();
        const format = normalizeFormat(
          typeof res.getBarcodeFormat === 'function' ? res.getBarcodeFormat() : ''
        );
        try { reader.reset(); } catch {}
        return { text, format };
      }
    } catch {}
    try { reader.reset(); } catch {}
    return null;
  }

  function decodeCanvasWithZXing(canvas, opts = {}) {
    const { tryInverted = false, hard = true, allowRotate = true, liveOnly = false } = opts;
    const reader = liveOnly
      ? (hard ? (zxingLiveHardReader || zxingLiveFastReader) : (zxingLiveFastReader || zxingLiveHardReader))
      : (zxingPhotoReader || zxingLiveHardReader || zxingLiveFastReader);
    if (!reader) return null;

    const acceptHit = (rawHit) => {
      if (!rawHit) return null;
      if (liveOnly) return validateLiveDetection(rawHit);
      const text = cleanBarcodeText(rawHit.text);
      return text ? { text, format: normalizeFormat(rawHit.format) } : null;
    };

    try {
      const source = createCanvasSource(canvas, !liveOnly && hard && allowRotate);
      const hit1 = acceptHit(runReader(reader, new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source))));
      if (hit1) return hit1;
      if (hard) {
        const hit2 = acceptHit(runReader(reader, new ZXing.BinaryBitmap(new ZXing.GlobalHistogramBinarizer(source))));
        if (hit2) return hit2;
      }
      if (tryInverted && ZXing.InvertedLuminanceSource) {
        const inv = new ZXing.InvertedLuminanceSource(source);
        const hit3 = acceptHit(runReader(reader, new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(inv))));
        if (hit3) return hit3;
      }
    } catch {}
    return null;
  }

  async function detectNativeSafe(detector, source, timeoutMs = 1500, liveOnly = false) {
    if (!detector) return null;
    let timer = null;
    try {
      const codes = await Promise.race([
        detector.detect(source),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); })
      ]);
      clearTimeout(timer);
      if (detector === nativeLiveDetector) nativeFailCount = 0;
      if (!Array.isArray(codes) || !codes.length) return null;

      const roi = (liveOnly && source && source.videoWidth && source.videoHeight)
        ? computeLiveRoi(source)
        : null;
      const candidates = [];
      for (const item of codes) {
        if (!item || !item.rawValue) continue;
        const rawHit = {
          text: String(item.rawValue),
          format: normalizeFormat(item.format)
        };
        if (liveOnly) {
          const valid = validateLiveDetection(rawHit);
          if (!valid) continue;
          const bb = item.boundingBox || null;
          if (roi && bb && typeof bb.x === 'number' && typeof bb.y === 'number' &&
              typeof bb.width === 'number' && typeof bb.height === 'number' &&
              (bb.width > 0 || bb.height > 0)) {
            const overlapsRoi =
              (bb.x + bb.width) >= roi.sx &&
              bb.x <= (roi.sx + roi.sw) &&
              (bb.y + bb.height) >= roi.sy &&
              bb.y <= (roi.sy + roi.sh);
            if (!overlapsRoi) continue;
          }
          candidates.push({ ...valid, boundingBox: bb });
        } else {
          const text = cleanBarcodeText(rawHit.text);
          if (text) return { text, format: rawHit.format };
        }
      }
      if (!candidates.length) return null;
      if (candidates.length === 1 || !source || !source.videoWidth || !source.videoHeight) {
        return { text: candidates[0].text, format: candidates[0].format };
      }

      const cx = source.videoWidth / 2;
      const cy = source.videoHeight / 2;
      let best = candidates[0];
      let bestDist = Infinity;
      for (const cand of candidates) {
        const bb = cand.boundingBox;
        if (!bb || typeof bb.x !== 'number' || typeof bb.y !== 'number') continue;
        const bx = bb.x + (bb.width || 0) / 2;
        const by = bb.y + (bb.height || 0) / 2;
        const dist = (bx - cx) * (bx - cx) + (by - cy) * (by - cy);
        if (dist < bestDist) {
          bestDist = dist;
          best = cand;
        }
      }
      return { text: best.text, format: best.format };
    } catch {
      if (timer) clearTimeout(timer);
      if (detector === nativeLiveDetector) {
        nativeFailCount++;
        if (nativeFailCount >= 3) {
          nativeLiveDetector = null;
          nativeLiveCoversAll = false;
        }
      }
      return null;
    }
  }

  async function detectCanvas(canvas, opts = {}) {
    const detector = nativePhotoDetector || nativeLiveDetector;
    const nativeHit = await detectNativeSafe(detector, canvas, 2000, false);
    if (nativeHit) return nativeHit;
    return decodeCanvasWithZXing(canvas, { ...opts, liveOnly: false });
  }

  function enhanceContrast(ctx, w, h) {
    const n = w * h;
    if (!n) return;
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
    }
    const loTarget = Math.floor(n * 0.02);
    const hiTarget = Math.ceil(n * 0.98);
    let acc = 0, min = 0, max = 255;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= loTarget) { min = i; break; } }
    acc = 0;
    for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= (n - hiTarget)) { max = i; break; } }
    if (max <= min) { min = 0; max = 255; }
    const span = Math.max(1, max - min);
    for (let i = 0; i < d.length; i += 4) {
      const y = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      const v = y <= min ? 0 : (y >= max ? 255 : Math.round(((y - min) * 255) / span));
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(img, 0, 0);
  }

  function computeLiveRoi(video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const cw = video.clientWidth || 0;
    const ch = video.clientHeight || 0;
    let visW = vw;
    let visH = vh;
    if (cw > 0 && ch > 0) {
      const videoAspect = vw / vh;
      const elemAspect = cw / ch;
      if (videoAspect > elemAspect) {
        visH = vh;
        visW = vh * elemAspect;
      } else {
        visW = vw;
        visH = vw / elemAspect;
      }
    }
    const sw = Math.max(1, Math.round(visW * LIVE_ROI_W_RATIO));
    const sh = Math.max(1, Math.round(visH * LIVE_ROI_H_RATIO));
    const sx = Math.max(0, Math.round((vw - sw) / 2));
    const sy = Math.max(0, Math.round((vh - sh) / 2));
    const scale = Math.min(1, LIVE_ROI_MAX_WIDTH / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));
    return { sx, sy, sw, sh, dw, dh };
  }

  async function detectVideoFrame(video, tick, opts = {}) {
    await init();
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;

    const confirming = Boolean(opts && opts.confirming);
    if (!confirming) lastLiveMode = null;

    // Elimina redundância nativo + ZXing no mesmo tick no Android:
    // usa apenas BarcodeDetector quando cobre todos os formatos ao vivo;
    // se cobrir subconjunto, alterna em ticks distintos (mantendo o motor que
    // abriu o consenso no tick de confirmação para evitar reset por frames em branco).
    const useNativeThisTick = (confirming && lastLiveMode)
      ? (lastLiveMode.engine === 'native' && Boolean(nativeLiveDetector))
      : (Boolean(nativeLiveDetector) && (nativeLiveCoversAll || (tick % 2 === 0)));
    if (useNativeThisTick) {
      const nativeHit = await detectNativeSafe(nativeLiveDetector, video, 900, true);
      if (nativeHit) lastLiveMode = { engine: 'native' };
      return nativeHit;
    }

    if (!zxingLiveFastReader && !zxingLiveHardReader) return null;

    const canvas = $('scanCanvas');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const roi = computeLiveRoi(video);
    canvas.width = roi.dw;
    canvas.height = roi.dh;
    ctx.drawImage(video, roi.sx, roi.sy, roi.sw, roi.sh, 0, 0, roi.dw, roi.dh);

    // Loop ao vivo sem enhanceContrast e sem rotateCounterClockwise (allowRotate: false).
    // Quando há leitura pendente de confirmação, repete imediatamente o modo vencedor
    // (hard/inverted) para não perder o consenso por frames rápidos intermediários.
    const stickZxing = confirming && lastLiveMode && lastLiveMode.engine === 'zxing';
    const useHard = stickZxing ? lastLiveMode.hard : (tick % 3 === 2);
    const tryInverted = stickZxing ? lastLiveMode.tryInverted : (tick % 6 === 5);
    const hit = decodeCanvasWithZXing(canvas, {
      hard: useHard,
      tryInverted,
      allowRotate: false,
      liveOnly: true
    });
    if (hit) lastLiveMode = { engine: 'zxing', hard: useHard, tryInverted };
    return hit;
  }

  async function loadImageSource(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file);
        return { img: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
      } catch {}
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ img, w: img.naturalWidth, h: img.naturalHeight, close: () => URL.revokeObjectURL(url) });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Falha ao carregar imagem')); };
      img.src = url;
    });
  }

  async function detectImageFile(file) {
    await init();
    const src = await loadImageSource(file);
    const canvas = $('scanCanvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    try {
      const { w, h } = src;
      if (!w || !h) return null;
      const drawPass = (sx, sy, sw, sh, maxDim, rotate90 = false, boost = false) => {
        const scale = Math.min(1, maxDim / Math.max(sw, sh));
        const dw = Math.max(1, Math.round(sw * scale));
        const dh = Math.max(1, Math.round(sh * scale));
        canvas.width = rotate90 ? dh : dw;
        canvas.height = rotate90 ? dw : dh;
        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (rotate90) {
          ctx.translate(canvas.width / 2, canvas.height / 2);
          ctx.rotate(Math.PI / 2);
          ctx.drawImage(src.img, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
        } else {
          ctx.drawImage(src.img, sx, sy, sw, sh, 0, 0, dw, dh);
        }
        ctx.restore();
        if (boost) enhanceContrast(ctx, canvas.width, canvas.height);
      };

      const passes = [
        () => drawPass(0, 0, w, h, 1400, false, false),
        () => drawPass(Math.round(w * 0.05), Math.round(h * 0.20), Math.round(w * 0.90), Math.round(h * 0.60), 1400, false, false),
        () => drawPass(Math.round(w * 0.18), Math.round(h * 0.25), Math.round(w * 0.64), Math.round(h * 0.50), 1200, false, false),
        () => drawPass(0, 0, w, h, 1400, true, false),
        () => drawPass(0, 0, w, h, 1400, false, true),
        () => drawPass(Math.round(w * 0.05), Math.round(h * 0.20), Math.round(w * 0.90), Math.round(h * 0.60), 1400, false, true)
      ];

      for (let i = 0; i < passes.length; i++) {
        await new Promise((r) => setTimeout(r, 0));
        passes[i]();
        const hit = await detectCanvas(canvas, { tryInverted: i === 0 || i === 4, hard: true, allowRotate: i !== 3 });
        if (hit && hit.text) return hit.text;
      }
      return null;
    } finally {
      src.close();
      canvas.width = 1;
      canvas.height = 1;
    }
  }

  return {
    init,
    detectVideoFrame,
    detectImageFile,
    validateLiveDetection,
    computeLiveRoi,
    resetLiveMode,
    isNativeActive: () => Boolean(nativeLiveDetector),
    label: () => nativeLiveDetector ? 'Leitor nativo' : 'ZXing offline'
  };
})();

const LiveScanConsensus = (() => {
  const WINDOW_MS = 1200;
  const REQUIRED_HITS = 2;
  const MAX_BLANK_FRAMES = 1;
  let candidate = '';
  let count = 0;
  let firstTs = 0;
  let blankStreak = 0;

  function reset() {
    candidate = '';
    count = 0;
    firstTs = 0;
    blankStreak = 0;
  }

  function feed(validHit, now = Date.now()) {
    if (!validHit || !validHit.text) {
      if (candidate) {
        blankStreak++;
        const elapsed = now - firstTs;
        if (blankStreak > MAX_BLANK_FRAMES || elapsed > WINDOW_MS || elapsed < 0) {
          reset();
        }
      }
      return { confirmed: null, pending: Boolean(candidate) };
    }

    const code = validHit.text;
    const elapsed = now - firstTs;
    if (candidate && candidate === code && elapsed >= 0 && elapsed <= WINDOW_MS) {
      count++;
      blankStreak = 0;
      if (count >= REQUIRED_HITS) {
        const confirmed = { text: code, format: validHit.format || '' };
        reset();
        return { confirmed, pending: false };
      }
      return { confirmed: null, pending: true };
    }

    candidate = code;
    count = 1;
    firstTs = now;
    blankStreak = 0;
    return { confirmed: null, pending: true };
  }

  return { reset, feed };
})();

let stream = null, scanTimer = null, isStartingCam = false, isScanningFrame = false, scanTick = 0, camSessionSeq = 0;
let liveConsensusPending = false;
let torchOn = false, zoomActive = false, zoomCap = null, zoomSteps = [], zoomStepIdx = 0;
let videoDevices = [], currentDeviceIdx = -1, pendingResumeHandler = null;
let focusRestoreTimer = null, focusRingTimer = null, lastFocusTapMs = 0, lastCamBadgeText = '';
const brokenDeviceIds = new Set();

const ULTRA_WIDE_CAM_RE = /ultra[\s-]*(wide|angular|grande)|(?:^|[^0-9])0[.,]5(?:x|\b)/i;
const FRONT_CAM_RE = /\b(front|frontal|user|selfie|truedepth|facetime)\b/i;
const BACK_CAM_RE = /\b(back|rear|traseir[ao]|environment|world)\b/i;
const SECONDARY_BACK_CAM_RE = /\b(telephoto|teleobjetiva|macro|depth|profundidade|infrared|mono|bokeh)\b/i;

function isUltraWideCameraLabel(label) {
  return ULTRA_WIDE_CAM_RE.test(String(label || ''));
}

function scoreRearMainCamera(device) {
  const label = String(device?.label || '');
  if (!label) return -1000;
  if (FRONT_CAM_RE.test(label) || isUltraWideCameraLabel(label)) return -1000;
  let score = 0;
  if (BACK_CAM_RE.test(label)) score += 100;
  if (SECONDARY_BACK_CAM_RE.test(label)) score -= 60;
  if (/\b(camera2\s*0|wide|grande[\s-]*angular|dual|dupla|triple|tripla|main|principal|standard|padr[aã]o)\b/i.test(label)) score += 25;
  if (/^(back|rear|câmera traseira|camera traseira)\b/i.test(label.trim())) score += 15;
  return score;
}

async function findPreferredMainRearDevice(mediaStream) {
  if (!mediaStream || !navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
    return null;
  }
  const track = mediaStream.getVideoTracks()[0];
  if (!track) return null;
  const activeId = track.getSettings?.()?.deviceId || '';
  let activeLabel = String(track.label || '');

  const devices = await navigator.mediaDevices.enumerateDevices();
  const videoInputs = devices.filter((d) => d.kind === 'videoinput' && d.deviceId && !brokenDeviceIds.has(d.deviceId));
  if (videoInputs.length < 2) return null;

  if (!activeLabel && activeId) {
    const matched = videoInputs.find((d) => d.deviceId === activeId);
    if (matched?.label) activeLabel = String(matched.label);
  }

  // Safari iOS retorna label vazio antes da permissão; só troca após permissão
  // e somente se a lente ativa indicar explicitamente ultra-wide / 0.5x.
  if (!isUltraWideCameraLabel(activeLabel)) return null;

  let best = null;
  let bestScore = -1;
  for (const d of videoInputs) {
    if (d.deviceId === activeId) continue;
    const score = scoreRearMainCamera(d);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best && bestScore >= 40 ? best.deviceId : null;
}

function clampZoomValue(val, cap) {
  let target = Math.min(cap.max, Math.max(cap.min, val));
  if (cap.step > 0) {
    target = cap.min + Math.round((target - cap.min) / cap.step) * cap.step;
  }
  return Number(Math.min(cap.max, Math.max(cap.min, target)).toFixed(2));
}

function formatZoomLabel(val) {
  const rounded = Number(Number(val).toFixed(1));
  return `Zoom: ${rounded}x`;
}

function setCamBadgeText(text) {
  if (text === lastCamBadgeText) return;
  lastCamBadgeText = text;
  const el = $('camBadge');
  if (el) el.textContent = text;
}

function showFocusRing(x, y) {
  const ring = $('camFocusRing');
  if (!ring) return;
  ring.style.left = `${Math.round(x)}px`;
  ring.style.top = `${Math.round(y)}px`;
  ring.classList.remove('active');
  void ring.offsetWidth;
  ring.classList.add('active');
  if (focusRingTimer) clearTimeout(focusRingTimer);
  focusRingTimer = setTimeout(() => {
    focusRingTimer = null;
    ring.classList.remove('active');
  }, 750);
}

function mapTapToVideoNormalized(rx, ry, rectW, rectH, video) {
  const ex = Math.min(1, Math.max(0, rx / rectW));
  const ey = Math.min(1, Math.max(0, ry / rectH));
  const vw = video?.videoWidth || 0;
  const vh = video?.videoHeight || 0;
  if (!vw || !vh || !rectW || !rectH) {
    return { x: Number(ex.toFixed(3)), y: Number(ey.toFixed(3)) };
  }
  const videoAspect = vw / vh;
  const elemAspect = rectW / rectH;
  let visW = vw;
  let visH = vh;
  if (videoAspect > elemAspect) {
    visH = vh;
    visW = vh * elemAspect;
  } else {
    visW = vw;
    visH = vw / elemAspect;
  }
  const visX = (vw - visW) / 2;
  const visY = (vh - visH) / 2;
  const nx = Math.min(1, Math.max(0, (visX + ex * visW) / vw));
  const ny = Math.min(1, Math.max(0, (visY + ey * visH) / vh));
  return { x: Number(nx.toFixed(3)), y: Number(ny.toFixed(3)) };
}

async function handleCameraTapToFocus(ev) {
  if (pendingResumeHandler || !stream || isStartingCam) return;
  const wrap = $('camWrap');
  if (!wrap) return;
  const now = Date.now();
  if (now - lastFocusTapMs < 350) return;
  lastFocusTapMs = now;

  const rect = wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const rx = Math.min(rect.width, Math.max(0, ev.clientX - rect.left));
  const ry = Math.min(rect.height, Math.max(0, ev.clientY - rect.top));
  showFocusRing(rx, ry);

  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return;
  const mySession = camSessionSeq;

  try {
    const caps = typeof track.getCapabilities === 'function' ? (track.getCapabilities() || {}) : {};
    const supported = (navigator.mediaDevices && typeof navigator.mediaDevices.getSupportedConstraints === 'function')
      ? (navigator.mediaDevices.getSupportedConstraints() || {})
      : {};
    const pt = mapTapToVideoNormalized(rx, ry, rect.width, rect.height, $('camera'));
    const focusModes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
    const canPoi = Boolean(supported.pointsOfInterest || caps.pointsOfInterest);
    const hasSingleShot = focusModes.includes('single-shot');
    const hasContinuous = focusModes.includes('continuous');

    let appliedCombined = false;
    if (canPoi && hasSingleShot) {
      try {
        await track.applyConstraints({
          advanced: [{ pointsOfInterest: [{ x: pt.x, y: pt.y }], focusMode: 'single-shot' }]
        });
        appliedCombined = true;
      } catch {}
    }
    if (mySession !== camSessionSeq || !stream) return;

    if (!appliedCombined) {
      if (canPoi) {
        try {
          await track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x: pt.x, y: pt.y }] }] });
        } catch {}
        if (mySession !== camSessionSeq || !stream) return;
      }
      if (hasSingleShot) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
        } catch {}
        if (mySession !== camSessionSeq || !stream) return;
      } else if (hasContinuous) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        } catch {}
      }
    }

    if (hasSingleShot) {
      if (focusRestoreTimer) clearTimeout(focusRestoreTimer);
      if (hasContinuous) {
        focusRestoreTimer = setTimeout(() => {
          focusRestoreTimer = null;
          if (mySession !== camSessionSeq || !stream) return;
          const activeTrack = stream.getVideoTracks()[0];
          if (activeTrack && activeTrack === track) {
            activeTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
          }
        }, 900);
      }
    }
  } catch {}
}

function clearPendingResume() {
  if (pendingResumeHandler) {
    $('camWrap').removeEventListener('click', pendingResumeHandler);
    pendingResumeHandler = null;
  }
}

function getLegacyGetUserMedia() {
  return navigator.getUserMedia || navigator.webkitGetUserMedia || navigator.mozGetUserMedia || null;
}

function getUserMediaCompat(constraints) {
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    return navigator.mediaDevices.getUserMedia(constraints);
  }
  const legacy = getLegacyGetUserMedia();
  if (legacy) {
    return new Promise((resolve, reject) => legacy.call(navigator, constraints, resolve, reject));
  }
  const err = new Error('API getUserMedia indisponível neste contexto');
  err.name = 'SecurityError';
  return Promise.reject(err);
}

function canUseLiveCamera() {
  const proto = location.protocol || '';
  if (proto === 'content:') return false;
  return Boolean(
    (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') ||
    getLegacyGetUserMedia()
  );
}

function isLocalhostHost() {
  const h = String(location.hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}

function isInAppBrowser() {
  const ua = navigator.userAgent || '';
  return /WhatsApp|Instagram|FBAN|FBAV|Messenger|Line\/|TikTok|Snapchat|;\s*wv\)/i.test(ua);
}

function getCameraDiagText() {
  const proto = location.protocol || 'desconhecido';
  const sec = window.isSecureContext ? 'sim' : 'não';
  const api = canUseLiveCamera() ? 'disponível' : 'indisponível';
  const webview = isInAppBrowser() ? ' · navegador interno' : '';
  return `Diagnóstico: protocolo ${proto} · contexto seguro: ${sec} · câmera ao vivo: ${api}${webview}`;
}

function setCamBanner(type, htmlText) {
  const info = $('camModeInfo');
  info.className = `banner ${type}`;
  info.innerHTML = htmlText;
}

function configureCameraModeUI() {
  const proto = location.protocol || '';
  const diag = `<small>${safe(getCameraDiagText())}</small>`;
  if (canUseLiveCamera()) {
    let msg = 'Câmera ao vivo pronta. Aponte para a plaqueta ou use “Fotografar código” para foco de precisão.';
    if (isInAppBrowser()) {
      msg += ' Se a câmera não abrir neste aplicativo, abra este link diretamente no Chrome ou Safari.';
    }
    setCamBanner('info', safe(msg));
    $('liveCamRow').classList.remove('hidden');
    $('photoCam').className = 'btn secondary';
    $('photoCam').style.marginTop = '8px';
    $('photoCam').textContent = 'Fotografar código (câmera nativa)';
  } else {
    let msg = '';
    if (proto === 'file:' || proto === 'content:') {
      msg = 'Arquivo local detectado: navegadores móveis bloqueiam a câmera ao vivo em file:// ou content://. Use este aplicativo publicado em HTTPS para vídeo ao vivo, ou use o botão abaixo para fotografar a plaqueta.';
    } else if (proto === 'http:' && !isLocalhostHost()) {
      msg = 'Acesso via HTTP sem criptografia detectado: navegadores móveis exigem HTTPS para vídeo ao vivo. Use o link HTTPS ou fotografe a plaqueta abaixo.';
    } else {
      msg = 'Este navegador bloqueou o vídeo ao vivo neste contexto. Use o botão abaixo para abrir a câmera nativa.';
    }
    setCamBanner('warn', `${safe(msg)}${diag}`);
    $('liveCamRow').classList.add('hidden');
    $('photoCam').className = 'btn primary';
    $('photoCam').style.marginTop = '0';
    $('photoCam').textContent = 'Abrir câmera (fotografar plaqueta)';
  }
}

async function openVideoStream(deviceId = null) {
  const attempts = [];
  if (deviceId) {
    attempts.push({ video: { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false, isTargetDevice: true });
    attempts.push({ video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false, isTargetDevice: true });
    attempts.push({ video: { deviceId: { exact: deviceId } }, audio: false, isTargetDevice: true });
    attempts.push({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false, isTargetDevice: false });
    attempts.push({ video: { facingMode: { ideal: 'environment' } }, audio: false, isTargetDevice: false });
    attempts.push({ video: true, audio: false, isTargetDevice: false });
  } else {
    attempts.push({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false, isTargetDevice: false });
    attempts.push({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false, isTargetDevice: false });
    attempts.push({ video: { facingMode: 'environment' }, audio: false, isTargetDevice: false });
    attempts.push({ video: true, audio: false, isTargetDevice: false });
  }
  let lastErr = null;
  let targetFailed = false;
  for (const item of attempts) {
    try {
      const acquired = await getUserMediaCompat({ video: item.video, audio: item.audio });
      if (deviceId && !item.isTargetDevice && targetFailed) brokenDeviceIds.add(deviceId);
      return acquired;
    } catch (e) {
      lastErr = e;
      if (item.isTargetDevice) targetFailed = true;
      if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError' || e.name === 'SecurityError')) throw e;
    }
  }
  throw lastErr || new Error('Falha ao iniciar vídeo');
}

function waitForVideoReady(vid, timeoutMs = 3500) {
  if (vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      vid.removeEventListener('loadedmetadata', check);
      vid.removeEventListener('loadeddata', check);
      vid.removeEventListener('canplay', check);
      vid.removeEventListener('playing', check);
      vid.removeEventListener('resize', check);
      resolve();
    };
    const check = () => { if (!done && vid.videoWidth > 0 && vid.videoHeight > 0) finish(); };
    const timer = setTimeout(finish, timeoutMs);
    vid.addEventListener('loadedmetadata', check);
    vid.addEventListener('loadeddata', check);
    vid.addEventListener('canplay', check);
    vid.addEventListener('playing', check);
    vid.addEventListener('resize', check);
  });
}

async function playVideoSafely(vid) {
  try {
    await vid.play();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      await waitForVideoReady(vid, 1500);
      if (!vid.paused && vid.readyState >= 2) return;
      await vid.play();
      return;
    }
    throw e;
  }
}

async function setupCameraTrackTools(mediaStream, requestedDeviceId = null) {
  torchOn = false;
  zoomActive = false;
  zoomCap = null;
  zoomSteps = [];
  zoomStepIdx = 0;
  $('torchBtn').classList.add('hidden');
  $('zoomBtn').classList.add('hidden');
  $('switchCamBtn').classList.add('hidden');
  $('camTools').classList.add('hidden');

  const track = mediaStream.getVideoTracks()[0];
  let hasTools = false;
  if (track && typeof track.getCapabilities === 'function') {
    try {
      const caps = track.getCapabilities();
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      }
      if (caps.torch) {
        $('torchBtn').textContent = 'Lanterna: Desligada';
        $('torchBtn').classList.remove('hidden');
        hasTools = true;
      }
      if (caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max >= Math.max(1.5, caps.zoom.min + 0.3)) {
        zoomCap = caps.zoom;
        const rawSteps = [Math.max(zoomCap.min, 1), 1.5];
        if (zoomCap.max >= 2) rawSteps.push(2);
        const uniqSteps = [];
        for (const s of rawSteps) {
          if (s < zoomCap.min || s > zoomCap.max) continue;
          const clamped = clampZoomValue(s, zoomCap);
          if (!uniqSteps.some((v) => Math.abs(v - clamped) < 0.05)) {
            uniqSteps.push(clamped);
          }
        }
        if (uniqSteps.length >= 2) {
          zoomSteps = uniqSteps;
          zoomStepIdx = 0;
          const curZoom = track.getSettings?.()?.zoom;
          if (typeof curZoom === 'number' && curZoom < 0.95 && zoomSteps[0] >= 1) {
            track.applyConstraints({ advanced: [{ zoom: zoomSteps[0] }] }).catch(() => {});
          }
          $('zoomBtn').textContent = formatZoomLabel(zoomSteps[0]);
          $('zoomBtn').classList.remove('hidden');
          hasTools = true;
        }
      }
    } catch {}
  }
  try {
    if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
      const devices = await navigator.mediaDevices.enumerateDevices();
      videoDevices = devices.filter((d) => d.kind === 'videoinput' && d.deviceId && !brokenDeviceIds.has(d.deviceId));
      if (videoDevices.length > 1) {
        const activeId = track?.getSettings?.()?.deviceId || requestedDeviceId;
        const idx = videoDevices.findIndex((d) => d.deviceId === activeId);
        currentDeviceIdx = idx >= 0 ? idx : 0;
        $('switchCamBtn').textContent = `Trocar câmera (${currentDeviceIdx + 1}/${videoDevices.length})`;
        $('switchCamBtn').classList.remove('hidden');
        hasTools = true;
      }
    }
  } catch {}
  if (hasTools) $('camTools').classList.remove('hidden');
}

async function startCamera(deviceId = null) {
  if (isStartingCam) return;
  if (!canUseLiveCamera()) {
    $('photoInput').click();
    return;
  }
  isStartingCam = true;
  const hadStream = Boolean(stream);
  if (hadStream) stopCamera();
  LiveScanConsensus.reset();
  BarcodeEngine.resetLiveMode();
  liveConsensusPending = false;
  const mySession = ++camSessionSeq;
  try {
    $('startCam').disabled = true;
    if (hadStream) {
      await new Promise((r) => setTimeout(r, 150));
      if (mySession !== camSessionSeq) return;
    }
    const enginePromise = BarcodeEngine.init().catch(() => {});
    let effectiveDeviceId = deviceId;
    let acquiredStream = await openVideoStream(deviceId);
    if (mySession !== camSessionSeq) {
      acquiredStream.getTracks().forEach((t) => t.stop());
      return;
    }

    // Seleção segura da lente traseira principal (iOS Safari e Android multi-lente):
    // só troca deviceId após permissão se a lente ativa indicar ultra-wide / 0.5x.
    if (!deviceId) {
      let betterId = null;
      try {
        betterId = await findPreferredMainRearDevice(acquiredStream);
      } catch {}
      if (mySession !== camSessionSeq) {
        acquiredStream.getTracks().forEach((t) => t.stop());
        return;
      }
      if (betterId) {
        acquiredStream.getTracks().forEach((t) => t.stop());
        acquiredStream = null;
        await new Promise((r) => setTimeout(r, 120));
        if (mySession !== camSessionSeq) return;
        try {
          acquiredStream = await openVideoStream(betterId);
          effectiveDeviceId = brokenDeviceIds.has(betterId) ? null : betterId;
        } catch {
          brokenDeviceIds.add(betterId);
          acquiredStream = await openVideoStream(null);
          effectiveDeviceId = null;
        }
        if (mySession !== camSessionSeq) {
          acquiredStream.getTracks().forEach((t) => t.stop());
          return;
        }
      }
    }

    stream = acquiredStream;
    const vid = $('camera');
    vid.muted = true;
    vid.defaultMuted = true;
    vid.playsInline = true;
    vid.setAttribute('playsinline', '');
    vid.setAttribute('webkit-playsinline', '');
    vid.setAttribute('muted', '');
    vid.setAttribute('autoplay', '');
    $('camWrap').classList.remove('hidden');
    vid.srcObject = stream;

    let needsManualPlay = false;
    try {
      await playVideoSafely(vid);
    } catch (playErr) {
      if (playErr && playErr.name === 'NotAllowedError') needsManualPlay = true;
      else throw playErr;
    }
    if (mySession !== camSessionSeq || !stream) return;
    if (!needsManualPlay) await waitForVideoReady(vid, 3500);
    await enginePromise;
    if (mySession !== camSessionSeq || !stream) return;

    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (stream && stream.getVideoTracks()[0] === track) {
          stopCamera();
          toast('A câmera foi encerrada pelo sistema. Toque em “Abrir câmera” para retomar.');
        }
      }, { once: true });
    }

    $('stopCam').disabled = false;
    configureCameraModeUI();
    await setupCameraTrackTools(stream, effectiveDeviceId);
    if (mySession !== camSessionSeq || !stream) return;

    if (needsManualPlay) {
      setCamBadgeText('Toque na imagem da câmera para iniciar o vídeo');
      clearPendingResume();
      pendingResumeHandler = async () => {
        if (mySession !== camSessionSeq || !stream) return;
        try {
          await playVideoSafely(vid);
          await waitForVideoReady(vid, 3000);
          if (mySession !== camSessionSeq || !stream) return;
          clearPendingResume();
          LiveScanConsensus.reset();
          BarcodeEngine.resetLiveMode();
          liveConsensusPending = false;
          setCamBadgeText(`Alinhe o código na faixa central (${BarcodeEngine.label()})`);
          scanTick = 0;
          scheduleNextScan();
        } catch {
          toast('Toque novamente na imagem da câmera ou use “Fotografar código”.');
        }
      };
      $('camWrap').addEventListener('click', pendingResumeHandler);
    } else {
      LiveScanConsensus.reset();
      BarcodeEngine.resetLiveMode();
      liveConsensusPending = false;
      setCamBadgeText(`Alinhe o código na faixa central (${BarcodeEngine.label()})`);
      scanTick = 0;
      scheduleNextScan();
    }
  } catch (e) {
    if (mySession !== camSessionSeq) return;
    stopCamera();
    const name = e?.name || 'Erro';
    const detail = e?.message ? `${name}: ${e.message}` : name;
    let msg = 'Não foi possível abrir o vídeo ao vivo neste celular. Use “Fotografar código” ou verifique as permissões da câmera.';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      msg = isInAppBrowser()
        ? 'Permissão bloqueada pelo navegador interno. Abra este link diretamente no Chrome ou Safari, ou use “Fotografar código”.'
        : 'Permissão da câmera negada. Libere a câmera no ícone de cadeado ao lado do endereço ou use “Fotografar código”.';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      msg = 'Nenhuma câmera foi encontrada neste aparelho.';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      msg = 'A câmera está ocupada por outro aplicativo. Feche-o e tente novamente, ou use “Fotografar código”.';
    } else if (name === 'SecurityError') {
      msg = 'Vídeo ao vivo bloqueado sem HTTPS. Abra pelo endereço HTTPS publicado ou use “Fotografar código”.';
    }
    setCamBanner('warn', `${safe(msg)}<small>${safe(getCameraDiagText())} · erro: ${safe(detail)}</small>`);
    toast(msg, 5000);
  } finally {
    isStartingCam = false;
    if (!stream) $('startCam').disabled = false;
  }
}

function scheduleNextScan() {
  if (!stream) return;
  const session = camSessionSeq;
  const delayMs = BarcodeEngine.isNativeActive() ? 100 : 120;
  scanTimer = setTimeout(async () => {
    if (!stream || session !== camSessionSeq || isScanningFrame) return;
    isScanningFrame = true;
    try {
      const rawHit = await BarcodeEngine.detectVideoFrame($('camera'), scanTick++, { confirming: liveConsensusPending });
      if (session !== camSessionSeq || !stream) return;

      // Descarta imediatamente leituras ITF inválidas ou curtas antes do consenso
      const validHit = BarcodeEngine.validateLiveDetection(rawHit);
      const consensus = LiveScanConsensus.feed(validHit, Date.now());
      liveConsensusPending = Boolean(consensus.pending);
      const curLabel = BarcodeEngine.label();

      if (consensus.confirmed && consensus.confirmed.text) {
        const confirmedCode = consensus.confirmed.text;
        liveConsensusPending = false;
        feedbackSuccess();
        $('code').value = confirmedCode;
        stopCamera();
        lookup();
        return;
      }

      if (consensus.pending) {
        setCamBadgeText(`Confirmando leitura... mantenha firme (${curLabel})`);
      } else {
        setCamBadgeText(`Alinhe o código na faixa central (${curLabel})`);
      }
    } catch {} finally {
      if (session === camSessionSeq) isScanningFrame = false;
    }
    if (session === camSessionSeq && stream) scheduleNextScan();
  }, delayMs);
}

function stopCamera() {
  camSessionSeq++;
  clearPendingResume();
  LiveScanConsensus.reset();
  BarcodeEngine.resetLiveMode();
  liveConsensusPending = false;
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  if (focusRestoreTimer) { clearTimeout(focusRestoreTimer); focusRestoreTimer = null; }
  if (focusRingTimer) { clearTimeout(focusRingTimer); focusRingTimer = null; }
  const ring = $('camFocusRing');
  if (ring) ring.classList.remove('active');
  isScanningFrame = false;
  torchOn = false;
  zoomActive = false;
  zoomCap = null;
  zoomSteps = [];
  zoomStepIdx = 0;
  lastCamBadgeText = '';
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  const vid = $('camera');
  try { vid.pause(); } catch {}
  vid.srcObject = null;
  const c = $('scanCanvas');
  if (c) { c.width = 1; c.height = 1; }
  $('camWrap').classList.add('hidden');
  $('camTools').classList.add('hidden');
  $('startCam').disabled = false;
  $('stopCam').disabled = true;
}

// ============================================================================
// Eventos de interface e inicialização
// ============================================================================
$('openManagerBtn').onclick = () => SessionManager.openSubPanel('managerPanel');
$('openJoinBtn').onclick = () => SessionManager.openSubPanel('joinPanel');
$('openWatchBtn').onclick = () => SessionManager.openSubPanel('watchPanel');
if ($('openJustifBtn')) $('openJustifBtn').onclick = () => SessionManager.openSubPanel('justifJoinPanel');

$('btnStartSession').onclick = () => SessionManager.authenticateManager();
$('mgrPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') SessionManager.authenticateManager(); });
$('btnStartNewInv').onclick = () => SessionManager.createOrResumeSession('new');
$('btnResumeInv').onclick = () => SessionManager.createOrResumeSession('resume');
$('btnMgrLogoutAuth').onclick = () => SessionManager.logoutPendingAuth();
$('btnEndSession').onclick = () => SessionManager.endSession();
$('btnCollectorEnd').onclick = () => SessionManager.endSession();
$('btnCopyCode').onclick = () => SessionManager.copyCode();
$('btnShareWhatsApp').onclick = () => SessionManager.shareWhatsApp();
$('btnMgrGoCollect').onclick = () => SessionManager.showView('collector');
$('btnMgrGoDash').onclick = () => SessionManager.openDashboard();
if ($('mgrJustifInvSelect')) $('mgrJustifInvSelect').onchange = () => SessionManager.renderManagerJustifBox();
if ($('btnMgrOpenJustif')) $('btnMgrOpenJustif').onclick = () => SessionManager.openJustifCode();
if ($('btnMgrCloseJustif')) $('btnMgrCloseJustif').onclick = () => SessionManager.closeJustifCode();
if ($('btnMgrCopyJustifCode')) $('btnMgrCopyJustifCode').onclick = () => SessionManager.copyManagerJustifCode();
if ($('btnMgrCopyJustifLink')) $('btnMgrCopyJustifLink').onclick = () => SessionManager.copyManagerJustifLink();
if ($('btnMgrShareJustifWa')) $('btnMgrShareJustifWa').onclick = () => SessionManager.shareManagerJustifWhatsApp();

$('btnJoinSession').onclick = () => SessionManager.joinSession($('joinCode').value);
$('joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') SessionManager.joinSession($('joinCode').value); });

$('btnWatchSession').onclick = () => SessionManager.openDashboard($('watchCode').value);
$('watchCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') SessionManager.openDashboard($('watchCode').value); });

if ($('btnEnterJustif')) {
  $('btnEnterJustif').onclick = () => JustificationManager.enterWithCode(
    $('justifJoinCode')?.value,
    $('justifRespName')?.value,
    $('justifRespContact')?.value
  );
}
if ($('justifJoinCode')) {
  $('justifJoinCode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      JustificationManager.enterWithCode(
        $('justifJoinCode')?.value,
        $('justifRespName')?.value,
        $('justifRespContact')?.value
      );
    }
  });
}
JustificationManager.init();

$('btnCollectorDash').onclick = () => SessionManager.openDashboard();
$('btnCollectorPortal').onclick = () => {
  if (SessionManager.isManager()) SessionManager.showView('portal');
  else SessionManager.leaveSessionLocally();
};
$('btnRefreshDash').onclick = () => SessionManager.loadDashboard({ forceRefresh: true });
$('btnDashToCollect').onclick = () => SessionManager.showView('collector');
$('btnDashToPortal').onclick = () => {
  if (SessionManager.isManager()) SessionManager.showView('portal');
  else SessionManager.leaveSessionLocally();
};

// Eventos do Painel ScanDisk + Setores + Modo TV
$('btnTvMode').onclick = () => DashboardRenderer.toggleTvMode();
$('btnOpenDashExport').onclick = () => DashboardExporter.openModal();
DashboardExporter.init();
$('btnClearSectorFilter').onclick = () => DashboardRenderer.clearSectorFilter();
$('sectorSort').onchange = (e) => DashboardRenderer.setSectorSort(e.target.value);
$('sectorFilterInput').oninput = (e) => DashboardRenderer.setSectorSearch(e.target.value);
$('sectorCards').addEventListener('click', (e) => DashboardRenderer.handleSectorCardClick(e));
$('scandiskDetail').addEventListener('click', (e) => DashboardRenderer.handleDetailClick(e));
$('scandiskCanvas').addEventListener('click', (e) => DashboardRenderer.handleCanvasTap(e));
$('btnScandiskFind').onclick = () => DashboardRenderer.findInMatrix($('scandiskFind').value);
$('scandiskFind').addEventListener('keydown', (e) => { if (e.key === 'Enter') DashboardRenderer.findInMatrix($('scandiskFind').value); });
document.querySelectorAll('[data-status-filter]').forEach((btn) => {
  btn.onclick = () => DashboardRenderer.setStatusFilter(btn.dataset.statusFilter);
});
document.querySelectorAll('[data-sesa-filter]').forEach((btn) => {
  btn.onclick = () => DashboardRenderer.setSesaFilter(btn.dataset.sesaFilter);
});
if ($('dashLayerBar')) {
  $('dashLayerBar').addEventListener('click', (e) => {
    const targetEl = e?.target?.nodeType === 3 ? e.target.parentElement : e?.target;
    const btn = targetEl?.closest ? targetEl.closest('[data-layer]') : null;
    if (!btn || btn.disabled) return;
    DashboardRenderer.setActiveLayer(Number(btn.dataset.layer));
  });
}
if ($('dashWaterfallScopeTabs')) {
  $('dashWaterfallScopeTabs').addEventListener('click', (e) => {
    const targetEl = e?.target?.nodeType === 3 ? e.target.parentElement : e?.target;
    const btn = targetEl?.closest ? targetEl.closest('[data-wf-scope]') : null;
    if (!btn) return;
    DashboardRenderer.setWaterfallScope(btn.dataset.wfScope);
  });
}
if ($('dashWaterfallBody')) {
  $('dashWaterfallBody').addEventListener('click', (e) => {
    const targetEl = e?.target?.nodeType === 3 ? e.target.parentElement : e?.target;
    const jumpRow = targetEl?.closest ? targetEl.closest('[data-wf-jump-sesa]') : null;
    if (jumpRow) {
      DashboardRenderer.jumpToSesaFilter(jumpRow.dataset.wfJumpSesa, 'pending');
      return;
    }
    const row = targetEl?.closest ? targetEl.closest('[data-wf-layer]') : null;
    if (!row) return;
    DashboardRenderer.setActiveLayer(Number(row.dataset.wfLayer));
  });
}
document.querySelectorAll('[data-sesa-jump]').forEach((btn) => {
  btn.onclick = () => DashboardRenderer.jumpToSesaFilter(btn.dataset.sesaJump, 'pending');
});
$('dashToggleInst').onchange = (e) => DashboardRenderer.toggleIncludeInstrumentais(e.target.checked);
if ($('btnOpenInstFromL4')) {
  $('btnOpenInstFromL4').onclick = () => {
    if ($('dashToggleInst')) $('dashToggleInst').checked = true;
    DashboardRenderer.toggleIncludeInstrumentais(true);
  };
}
document.addEventListener('fullscreenchange', () => DashboardRenderer.onFullscreenChange());

let resizeDashTimer = null;
window.addEventListener('resize', () => {
  if (SessionManager.getCurrentView() !== 'dashboard') return;
  if (resizeDashTimer) clearTimeout(resizeDashTimer);
  resizeDashTimer = setTimeout(() => DashboardRenderer.renderCanvas(), 120);
});

$('syncNow').onclick = () => SyncManager.syncPending(true);

$('worker').addEventListener('input', saveSession);
$('sector').onchange = () => {
  syncAutoInstModeForSector($('sector').value);
  populateLocalities();
};
$('locality').onchange = updateLocation;

$('lookup').onclick = lookup;
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') lookup(); });
$('toggleInstrumentais').onchange = async (e) => {
  instModeEnabled = Boolean(e.target.checked);
  if (instModeEnabled) {
    try {
      await ensureInstrumentaisLoaded();
      updateSectorBaseCounter();
      toast(`Modo Instrumentais ativo (${INST_BASE.length.toLocaleString('pt-BR')} itens).`);
    } catch {
      instModeEnabled = false;
      e.target.checked = false;
      updateSectorBaseCounter();
      toast('Falha ao carregar instrumentais. Tente novamente com internet.');
    }
  } else {
    $('instModeStatus').textContent = instLoaded ? `${INST_BASE.length.toLocaleString('pt-BR')} em cache` : 'sob demanda';
    updateSectorBaseCounter();
  }
};
$('btnOpenNoTagForm').onclick = openNoTagForm;
$('btnCancelNoTag').onclick = closeNoTagForm;
$('btnSaveNoTag').onclick = saveNoTagAsset;

$('torchBtn').onclick = async () => {
  const track = stream?.getVideoTracks()?.[0];
  if (!track) return;
  try {
    torchOn = !torchOn;
    await track.applyConstraints({ advanced: [{ torch: torchOn }] });
    $('torchBtn').textContent = torchOn ? 'Lanterna: Ligada' : 'Lanterna: Desligada';
  } catch {
    torchOn = false;
    toast('Não foi possível controlar a lanterna neste aparelho.');
  }
};

$('camWrap').addEventListener('click', handleCameraTapToFocus);

$('zoomBtn').onclick = async () => {
  const track = stream?.getVideoTracks()?.[0];
  if (!track || !zoomCap || zoomSteps.length < 2) return;
  const mySession = camSessionSeq;
  const prevIdx = zoomStepIdx;
  const nextIdx = (zoomStepIdx + 1) % zoomSteps.length;
  const target = zoomSteps[nextIdx];
  try {
    await track.applyConstraints({ advanced: [{ zoom: target }] });
    if (mySession !== camSessionSeq || !stream) return;
    zoomStepIdx = nextIdx;
    zoomActive = zoomStepIdx > 0;
    $('zoomBtn').textContent = formatZoomLabel(target);
  } catch {
    if (mySession !== camSessionSeq || !stream) return;
    zoomStepIdx = prevIdx;
    zoomActive = zoomStepIdx > 0;
    $('zoomBtn').textContent = formatZoomLabel(zoomSteps[zoomStepIdx] || 1);
    toast('Não foi possível ajustar o zoom neste aparelho.');
  }
};

$('switchCamBtn').onclick = () => {
  if (isStartingCam || videoDevices.length < 2) return;
  const nextIdx = (currentDeviceIdx + 1) % videoDevices.length;
  startCamera(videoDevices[nextIdx].deviceId);
};

$('startCam').onclick = () => startCamera();
$('stopCam').onclick = stopCamera;
$('photoCam').onclick = () => { if (stream || isStartingCam) stopCamera(); };

$('photoInput').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  $('photoProgress').classList.remove('hidden');
  try {
    const code = await BarcodeEngine.detectImageFile(file);
    if (code) {
      feedbackSuccess();
      $('code').value = code;
      toast(`Código lido: ${code}`);
      lookup();
    } else {
      toast('Nenhum código de barras identificado na foto. Aproxime mais, evite reflexo e tente novamente.', 4800);
    }
  } catch {
    toast('Erro ao processar a foto da plaqueta. Tente novamente.');
  } finally {
    $('photoProgress').classList.add('hidden');
  }
};

$('export').onclick = exportLocalCsv;
$('rescueExportCsv').onclick = exportLocalCsv;
$('backup').onclick = exportLocalJson;
$('rescueExportJson').onclick = exportLocalJson;

$('importBtn').onclick = () => $('importInput').click();
$('importInput').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.events) ? parsed.events : null);
    if (!items) return toast('Arquivo JSON inválido. Use um backup gerado por este aplicativo.');
    const added = await StorageAdapter.importMany(items);
    toast(added ? `Backup importado: ${added} registro(s) adicionado(s).` : 'Nenhum registro novo encontrado.');
    await refresh();
    SyncManager.scheduleSync(1500);
  } catch {
    toast('Não foi possível ler o arquivo de backup JSON.');
  }
};

let searchDebounceTimer = null;

function runAssetSearch() {
  const rawQ = $('search').value.trim();
  if (rawQ.length < 3) {
    $('searchResults').textContent = 'Digite pelo menos 3 caracteres.';
    return;
  }
  const q = normalizeSearchText(rawQ);
  const digQ = rawQ.replace(/\D/g, '');
  const no11Q = extractSesaNo11(rawQ.toUpperCase(), digQ);
  const found = [];
  const pools = [BASE, SESA_ONLY];
  if (instModeEnabled && instLoaded) pools.push(INST_BASE);
  for (let p = 0; p < pools.length && found.length < 12; p++) {
    const arr = pools[p];
    for (let i = 0; i < arr.length && found.length < 12; i++) {
      const a = arr[i];
      if (a._q.includes(q) || (no11Q && a.PLAQUETA.includes(no11Q))) {
        found.push(a);
      }
    }
  }

  $('searchResults').innerHTML = found.length ? found.map((a, i) => `<div class="asset">
    <strong>${safe(a.PLAQUETA)} · ${safe(a.BEM)}</strong>
    <small>Cód. ${safe(a.CODIGO)} · ${safe(a.SETOR)} · ${safe(a.LOCALIDADE)}</small>
    <button type="button" class="danger" style="width:100%;margin-top:7px" data-missing="${i}">Registrar como não localizado</button>
  </div>`).join('') : 'Nenhum bem encontrado.';

  document.querySelectorAll('[data-missing]').forEach((b) => {
    b.onclick = async () => {
      if (!activeLocationReady()) return toast('Selecione SETOR e LOCALIDADE no topo antes de registrar.');
      const a = found[Number(b.dataset.missing)];
      const previous = await StorageAdapter.getAll();
      const key = assetKey(a.PLAQUETA, a.CODIGO);
      const curInv = SessionManager.getInventarioId();
      if (previous.some((x) =>
        x.action === 'REGISTRO' &&
        !x.voided &&
        assetKey(x.plaqueta, x.codigo) === key &&
        x.status === 'Não localizado' &&
        (!curInv || !x.inventarioId || x.inventarioId === curInv)
      )) {
        return toast('Este bem já foi registrado como não localizado neste aparelho.');
      }
      if (!confirm('Confirma que o bem foi procurado e não localizado?')) return;
      b.disabled = true;
      b.textContent = 'Registrando...';
      try {
        const gps = await GpsService.captureQuick(3000);
        await StorageAdapter.put({
          eventId: makeUuid(),
          action: 'REGISTRO',
          refEventId: '',
          syncStatus: 'pending',
          syncedAt: null,
          voided: false,
          createdAtMs: Date.now(),
          worker: $('worker').value.trim(),
          barcodeRaw: '',
          plaqueta: a.PLAQUETA,
          codigo: a.CODIGO,
          bem: a.BEM,
          status: 'Não localizado',
          condition: '',
          foundSector: $('sector').value,
          foundLocality: $('locality').value,
          originalSector: a.SETOR,
          originalLocality: a.LOCALIDADE,
          notes: 'Bem procurado e não localizado',
          datetime: dateNow(),
          deviceId: DEVICE_ID,
          sessionCode: SessionManager.getCode(),
          inventarioId: SessionManager.getInventarioId(),
          latitude: gps.latitude,
          longitude: gps.longitude,
          gpsAccuracy: gps.gpsAccuracy
        });
        toast('Não localização registrada.');
        await refresh();
        SyncManager.scheduleSync(2500);
      } finally {
        if (b) {
          b.disabled = false;
          b.textContent = 'Registrar como não localizado';
        }
      }
    };
  });
}

$('search').oninput = () => {
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  const rawQ = $('search').value.trim();
  if (rawQ.length < 3) {
    $('searchResults').textContent = 'Digite pelo menos 3 caracteres.';
    return;
  }
  searchDebounceTimer = setTimeout(() => {
    searchDebounceTimer = null;
    runAssetSearch();
  }, 150);
};

window.addEventListener('online', () => {
  updateConnectionUI();
  SessionManager.verifySilently();
  SyncManager.syncPending(false);
});
window.addEventListener('offline', () => updateConnectionUI());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (stream) stopCamera();
  } else {
    SessionManager.verifySilently();
    if (SessionManager.getCurrentView() === 'dashboard') {
      SessionManager.loadDashboard({ silent: true });
    }
  }
});
window.addEventListener('pagehide', stopCamera);

setInterval(() => {
  if (navigator.onLine && getConnectionConfig().apiUrl) SyncManager.syncPending(false);
}, 30000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// Bootstrap
applyUrlQueryConfig();
configureCameraModeUI();
updateConnectionUI();
BarcodeEngine.init().catch(() => {});
StorageAdapter.init()
  .then(() => {
    SessionManager.init();
    return loadCatalog();
  })
  .then(() => SyncManager.syncPending(false))
  .catch(() => {
    $('headerSub').textContent = 'Erro ao carregar catálogo local.';
    toast('Não foi possível carregar catalog.json. Recarregue com internet na primeira abertura.');
  });
