'use strict';

// ============================================================================
// CONFIGURAÇÃO PADRÃO DO ADMINISTRADOR (opcional)
// Preencha antes de publicar a pasta web/ para que a equipe já abra pronta,
// ou compartilhe o link com ?api=URL_DO_WEB_APP&pin=PIN_DA_EQUIPE
// ============================================================================
const DEFAULT_CONFIG = {
  apiUrl: 'https://script.google.com/macros/s/AKfycbxRjQnf0xtJrRb7UWifTNQhF6S608E2HTfN9boByhkXFm2DOODpWH2un2dKmlCB9HF2/exec',
  pin: '0000'
};

const CATALOG_HEADERS = ['CODIGO', 'PLAQUETA', 'BEM', 'SETOR', 'LOCALIDADE'];
const SESSION_KEY = 'inventario-patrimonial-v2-session';
const CONN_KEY = 'inventario-patrimonial-v2-conn';
const DEVICE_KEY = 'inventario-patrimonial-v2-device';

const $ = (id) => document.getElementById(id);
const uniq = (arr) => [...new Set(arr.filter((x) => String(x ?? '').trim()).map((x) => String(x).trim()))]
  .sort((a, b) => a.localeCompare(b, 'pt-BR'));

let BASE = [];
let sectors = [];
const localitiesBySector = new Map();
const exactIndex = new Map();
const numericIndex = new Map();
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
function buildCatalogIndexes(rows) {
  BASE = rows.map((r) => ({
    CODIGO: r[0] ?? '',
    PLAQUETA: String(r[1] ?? '').trim(),
    BEM: String(r[2] ?? ''),
    SETOR: String(r[3] ?? '').trim(),
    LOCALIDADE: String(r[4] ?? '').trim()
  }));

  sectors = uniq(BASE.map((x) => x.SETOR));
  localitiesBySector.clear();
  exactIndex.clear();
  numericIndex.clear();

  for (const a of BASE) {
    if (a.SETOR && a.LOCALIDADE) {
      if (!localitiesBySector.has(a.SETOR)) localitiesBySector.set(a.SETOR, new Set());
      localitiesBySector.get(a.SETOR).add(a.LOCALIDADE);
    }
    const raw = a.PLAQUETA;
    if (!raw) continue;
    const exKey = raw.toUpperCase();
    if (!exactIndex.has(exKey)) exactIndex.set(exKey, []);
    exactIndex.get(exKey).push(a);
    if (/^\d+$/.test(raw)) {
      if (!numericIndex.has(raw)) numericIndex.set(raw, []);
      numericIndex.get(raw).push(a);
    }
  }
}

async function loadCatalog() {
  const res = await fetch('./catalog.json');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  buildCatalogIndexes(rows);
  initSelect('sector', sectors);
  loadSession();
  updateLocation();
  $('headerSub').textContent = `Base cadastrada: ${BASE.length.toLocaleString('pt-BR')} bens · PWA offline com sincronização`;
  $('lookup').textContent = 'Localizar patrimônio';
  $('lookup').disabled = false;
  await refresh();
}

function findAssetsByCode(rawInput) {
  const clean = String(rawInput ?? '').trim().toUpperCase();
  if (!clean) return { matches: [], keyUsed: '' };
  if (exactIndex.has(clean)) return { matches: exactIndex.get(clean), keyUsed: clean };
  const compact = clean.replace(/\s+/g, ' ');
  if (exactIndex.has(compact)) return { matches: exactIndex.get(compact), keyUsed: compact };

  if (!/[A-Z]/.test(clean)) {
    const d = clean.replace(/\D/g, '');
    if (!d) return { matches: [], keyUsed: clean };
    if (numericIndex.has(d)) return { matches: numericIndex.get(d), keyUsed: d };
    if (d.startsWith('11') && d.length > 2) {
      const no11 = d.slice(2);
      if (numericIndex.has(no11)) return { matches: numericIndex.get(no11), keyUsed: no11 };
      if (no11.length < 12) {
        const padNo11 = no11.padStart(12, '0');
        if (numericIndex.has(padNo11)) return { matches: numericIndex.get(padNo11), keyUsed: padNo11 };
      }
    }
    if (d.length < 12) {
      const pad = d.padStart(12, '0');
      if (numericIndex.has(pad)) return { matches: numericIndex.get(pad), keyUsed: pad };
    }
    return { matches: [], keyUsed: d.startsWith('11') && d.length > 2 ? d.slice(2) : d };
  }
  return { matches: [], keyUsed: clean };
}

// ============================================================================
// Armazenamento Resiliente em 3 Camadas (IndexedDB -> localStorage -> Memória)
// ============================================================================
const StorageAdapter = (() => {
  const DB_NAME = 'inventario-patrimonial-v2';
  const STORE = 'events';
  const LS_KEY = 'inventario-patrimonial-v2-events';
  let mode = 'memory';
  let db = null;
  let mem = [];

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

  async function init() {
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
    $('storageWarn').classList.remove('hidden');
    return mode;
  }

  async function getAll() {
    if (mode === 'idb' && db) {
      return new Promise((res, rej) => {
        const r = db.transaction(STORE).objectStore(STORE).getAll();
        r.onsuccess = () => {
          const list = r.result || [];
          list.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
          res(list);
        };
        r.onerror = () => rej(r.error);
      });
    }
    if (mode === 'ls') return readLS() || [];
    return [...mem];
  }

  async function put(ev) {
    if (mode === 'idb' && db) {
      return new Promise((res, rej) => {
        const r = db.transaction(STORE, 'readwrite').objectStore(STORE).put(ev);
        r.onsuccess = () => res(ev.eventId);
        r.onerror = () => rej(r.error);
      });
    }
    const list = mode === 'ls' ? (readLS() || []) : mem;
    const idx = list.findIndex((x) => x.eventId === ev.eventId);
    if (idx >= 0) list[idx] = ev;
    else list.push(ev);
    if (mode === 'ls' && !writeLS(list)) {
      mem = list;
      mode = 'memory';
      $('storageWarn').classList.remove('hidden');
    }
    return ev.eventId;
  }

  async function markSynced(eventIds, syncedAtStr) {
    if (!eventIds.length) return;
    const idSet = new Set(eventIds);
    const all = await getAll();
    for (const ev of all) {
      if (idSet.has(ev.eventId) && ev.syncStatus !== 'synced') {
        ev.syncStatus = 'synced';
        ev.syncedAt = syncedAtStr;
        await put(ev);
      }
    }
  }

  async function voidEvent(eventId) {
    const all = await getAll();
    const target = all.find((x) => x.eventId === eventId);
    if (!target || target.voided) return false;

    if (target.syncStatus !== 'synced') {
      // Never left this device: mark voided + synced locally so nothing useless is sent
      target.voided = true;
      target.syncStatus = 'synced';
      await put(target);
      return true;
    }

    target.voided = true;
    await put(target);

    const estorno = {
      eventId: makeUuid(),
      action: 'ESTORNO',
      refEventId: target.eventId,
      syncStatus: 'pending',
      syncedAt: null,
      voided: false,
      createdAtMs: Date.now(),
      worker: $('worker').value.trim() || target.worker || '',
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
      deviceId: DEVICE_ID
    };
    await put(estorno);
    return true;
  }

  async function importMany(items) {
    const existing = await getAll();
    const seenIds = new Set(existing.map((e) => e.eventId));
    const sig = (e) => `${e.plaqueta}|${e.codigo}|${e.datetime}|${e.status}|${e.foundSector}|${e.foundLocality}`;
    const seenSigs = new Set(existing.map(sig));
    let added = 0;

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
        createdAtMs: Number(raw.createdAtMs) || Date.now() + added,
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
        deviceId: String(raw.deviceId || DEVICE_ID)
      };
      seenIds.add(evId);
      seenSigs.add(sig(normalized));
      await put(normalized);
      added++;
    }
    return added;
  }

  return { init, getAll, put, markSynced, voidEvent, importMany, getMode: () => mode };
})();

// ============================================================================
// Conexão com Google Apps Script & Sincronização em Lote Offline-First
// ============================================================================
function getConnectionConfig() {
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(CONN_KEY) || '{}') || {};
  } catch {}
  return {
    apiUrl: String(stored.apiUrl ?? DEFAULT_CONFIG.apiUrl ?? '').trim(),
    pin: String(stored.pin ?? DEFAULT_CONFIG.pin ?? '').trim()
  };
}

function saveConnectionConfig(apiUrl, pin) {
  try {
    localStorage.setItem(CONN_KEY, JSON.stringify({
      apiUrl: String(apiUrl || '').trim(),
      pin: String(pin || '').trim()
    }));
  } catch {}
}

function applyUrlQueryConfig() {
  try {
    const params = new URLSearchParams(location.search);
    const qApi = params.get('api');
    const qPin = params.get('pin');
    if (qApi !== null || qPin !== null) {
      const cur = getConnectionConfig();
      saveConnectionConfig(qApi !== null ? qApi : cur.apiUrl, qPin !== null ? qPin : cur.pin);
    }
  } catch {}
}

function updateConnectionUI(lastMsg = '') {
  const { apiUrl, pin } = getConnectionConfig();
  $('apiUrl').value = apiUrl;
  $('teamPin').value = pin;

  const hasApi = Boolean(apiUrl);
  $('connSummaryPill').textContent = hasApi ? 'Configurada' : 'Não configurada';
  $('connSummaryPill').className = 'pill ' + (hasApi ? 'ok' : 'warn');
  $('connBox').open = !hasApi;

  const online = navigator.onLine;
  const netBadge = $('netBadge');
  netBadge.textContent = online ? 'Online' : 'Offline';
  netBadge.className = 'hbadge ' + (online ? 'ok' : 'warn');

  if (lastMsg) $('syncInfo').textContent = lastMsg;
  else if (!hasApi) $('syncInfo').textContent = 'Configure a URL do Google Apps Script acima para sincronizar com a planilha central.';
}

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
    const { apiUrl, pin } = getConnectionConfig();
    if (!apiUrl) {
      if (manual) {
        $('connBox').open = true;
        toast('Informe a URL do Web App do Google Apps Script antes de sincronizar.');
      }
      return;
    }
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
        const res = await fetch(apiUrl, {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({
            action: 'syncBatch',
            pin,
            deviceId: DEVICE_ID,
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
              deviceId: e.deviceId || DEVICE_ID
            }))
          })
        });

        if (!res.ok) throw new Error(`Erro HTTP ${res.status}`);
        const data = await res.json();
        if (!data || !data.ok) {
          throw new Error(data?.error || 'Resposta inválida da planilha');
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
    const apiUrl = $('apiUrl').value.trim();
    const pin = $('teamPin').value.trim();
    if (!apiUrl) return toast('Cole a URL do Web App do Google Apps Script.');
    saveConnectionConfig(apiUrl, pin);
    updateConnectionUI('Testando conexão com Google Planilhas...');
    try {
      const sep = apiUrl.includes('?') ? '&' : '?';
      const url = `${apiUrl}${sep}action=ping&pin=${encodeURIComponent(pin)}`;
      const res = await fetch(url, { method: 'GET', redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !data.ok) throw new Error(data?.error || 'Falha na validação');
      const msg = `Conectado! Planilha: ${data.baseRows ?? '?'} bens · ${data.confRows ?? 0} conferências (${data.serverTime || 'OK'}).`;
      updateConnectionUI(msg);
      $('connBox').open = false;
      toast('Conexão com Google Planilhas verificada!');
      syncPending(false);
    } catch (err) {
      const msg = `Erro ao conectar: ${err?.message || 'verifique a URL, o PIN e a implantação como Qualquer pessoa.'}`;
      updateConnectionUI(msg);
      toast(msg, 5000);
    }
  }

  return { scheduleSync, syncPending, testConnection };
})();

// ============================================================================
// Sessão do colaborador e localização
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
async function renderAsset(a, code) {
  activeAsset = a;
  const origSector = String(a.SETOR || '').trim();
  const origLoc = String(a.LOCALIDADE || '').trim();
  const curSector = $('sector').value;
  const curLoc = $('locality').value;
  const isDiff = (s, l) => Boolean(s && l) && (origSector !== s || origLoc !== l);
  const diff = isDiff(curSector, curLoc);

  const previous = await StorageAdapter.getAll();
  const key = assetKey(a.PLAQUETA, a.CODIGO);
  const alreadyCounted = previous.some((x) =>
    x.action === 'REGISTRO' && !x.voided && assetKey(x.plaqueta, x.codigo) === key && x.status !== 'Não localizado'
  );

  $('result').innerHTML = `<div class="asset">
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
      <span id="locPill" class="pill ${diff ? 'warn' : 'ok'}">${diff ? 'Localização divergente' : 'Cadastro localizado'}</span>
      ${alreadyCounted ? '<span class="pill warn">Já contado neste aparelho</span>' : ''}
    </div>
    <strong>${safe(a.BEM)}</strong>
    <small>PLAQUETA: ${safe(a.PLAQUETA)} · CÓDIGO: ${safe(a.CODIGO)}</small>
    <p class="hint">Cadastrado em: ${safe(origSector || '—')} · ${safe(origLoc || '—')}</p>
    <label for="condition">Estado de conservação</label>
    <select id="condition"><option>Bom</option><option>Regular</option><option>Ruim</option><option>Inservível</option></select>
    <label for="status">Situação</label>
    <select id="status">
      <option value="Encontrado e conferido" ${!diff ? 'selected' : ''}>Encontrado e conferido</option>
      <option value="Encontrado com divergência" ${diff ? 'selected' : ''}>Encontrado com divergência</option>
    </select>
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
      x.action === 'REGISTRO' && !x.voided && assetKey(x.plaqueta, x.codigo) === key && x.status !== 'Não localizado'
    );
    if (already && !confirm('Este patrimônio já foi contado neste aparelho. Deseja registrar uma nova conferência?')) return;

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
      deviceId: DEVICE_ID
    };

    await StorageAdapter.put(ev);
    activeAsset = null;
    $('result').innerHTML = '';
    $('code').value = '';
    toast('Contagem salva localmente.');
    await refresh();
    SyncManager.scheduleSync(2500);
  };

  $('clearAsset').onclick = () => {
    $('result').innerHTML = '';
    activeAsset = null;
  };
}

function lookup() {
  const raw = $('code').value.trim();
  if (!raw) return toast('Leia ou digite o código da plaqueta.');
  if (!BASE.length) return toast('Aguarde o carregamento do catálogo.');
  const { matches, keyUsed } = findAssetsByCode(raw);
  if (!matches.length) {
    $('result').innerHTML = `<div class="asset"><strong>Patrimônio não encontrado</strong><p class="hint">Código utilizado na busca: ${safe(keyUsed)}. Confira a leitura ou tente a digitação manual.</p></div>`;
    return;
  }
  if (matches.length > 1) {
    $('result').innerHTML = '<div class="asset"><strong>Mais de um cadastro possui esta plaqueta.</strong><p class="hint">Selecione o registro correto:</p>' +
      matches.map((a, i) => `<button type="button" class="secondary" style="width:100%;margin:4px 0;text-align:left" data-dup="${i}">${safe(a.BEM)} · ${safe(a.SETOR)} · ${safe(a.LOCALIDADE)} (Cód. ${safe(a.CODIGO)})</button>`).join('') + '</div>';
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
  $('countAll').textContent = BASE.length.toLocaleString('pt-BR');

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
        <small>${safe(x.status)} · ${safe(x.foundSector)} · ${safe(x.foundLocality)} · ${safe(x.datetime)}</small>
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
  const NATIVE_FORMATS = ['code_128', 'code_39', 'code_93', 'itf', 'codabar', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code', 'data_matrix'];
  let nativeDetector = null;
  let nativeFailCount = 0;
  let zxingFastReader = null;
  let zxingHardReader = null;
  let initPromise = null;

  function makeReader(formats, tryHarder) {
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, formats);
    if (tryHarder) hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    const r = new ZXing.MultiFormatReader();
    r.setHints(hints);
    return r;
  }

  function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (typeof ZXing !== 'undefined' && ZXing.MultiFormatReader) {
        try {
          const formats = [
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
          zxingFastReader = makeReader(formats, false);
          zxingHardReader = makeReader(formats, true);
        } catch {}
      }
      if ('BarcodeDetector' in window && typeof BarcodeDetector.getSupportedFormats === 'function') {
        try {
          const supported = await BarcodeDetector.getSupportedFormats();
          const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
          if (formats.length) nativeDetector = new BarcodeDetector({ formats });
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
    return source;
  }

  function runReader(reader, bitmap) {
    try {
      const res = reader.decodeWithState(bitmap);
      if (res && res.getText()) {
        try { reader.reset(); } catch {}
        return res.getText();
      }
    } catch {}
    try { reader.reset(); } catch {}
    return null;
  }

  function decodeCanvasWithZXing(canvas, opts = {}) {
    const { tryInverted = false, hard = true, allowRotate = true } = opts;
    const reader = hard ? (zxingHardReader || zxingFastReader) : (zxingFastReader || zxingHardReader);
    if (!reader) return null;
    try {
      const source = createCanvasSource(canvas, hard && allowRotate);
      const hit1 = runReader(reader, new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source)));
      if (hit1) return hit1;
      if (hard) {
        const hit2 = runReader(reader, new ZXing.BinaryBitmap(new ZXing.GlobalHistogramBinarizer(source)));
        if (hit2) return hit2;
      }
      if (tryInverted && ZXing.InvertedLuminanceSource) {
        const inv = new ZXing.InvertedLuminanceSource(source);
        const hit3 = runReader(reader, new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(inv)));
        if (hit3) return hit3;
      }
    } catch {}
    return null;
  }

  async function detectNativeSafe(source, timeoutMs = 1500) {
    if (!nativeDetector) return null;
    let timer = null;
    try {
      const codes = await Promise.race([
        nativeDetector.detect(source),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); })
      ]);
      clearTimeout(timer);
      nativeFailCount = 0;
      if (codes && codes.length && codes[0].rawValue) return codes[0].rawValue;
      return null;
    } catch {
      if (timer) clearTimeout(timer);
      nativeFailCount++;
      if (nativeFailCount >= 3) nativeDetector = null;
      return null;
    }
  }

  async function detectCanvas(canvas, opts = {}) {
    const nativeHit = await detectNativeSafe(canvas, 2000);
    if (nativeHit) return nativeHit;
    return decodeCanvasWithZXing(canvas, opts);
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

  async function detectVideoFrame(video, tick) {
    await init();
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    const nativeVideoHit = await detectNativeSafe(video, 1200);
    if (nativeVideoHit) return nativeVideoHit;
    if (!nativeDetector && !zxingFastReader && !zxingHardReader) return null;

    const canvas = $('scanCanvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const isPortrait = vh > vw;
    const mode = tick % 4;
    const cropMode = (mode !== 1);
    const boost = (mode === 3);
    const sx = cropMode ? Math.round(vw * 0.04) : 0;
    const sy = cropMode ? Math.round(vh * (isPortrait ? 0.26 : 0.20)) : 0;
    const sw = cropMode ? Math.round(vw * 0.92) : vw;
    const sh = cropMode ? Math.round(vh * (isPortrait ? 0.48 : 0.60)) : vh;
    const maxDim = mode === 0 ? 1080 : (mode === 1 ? 960 : 1000);
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    if (boost) enhanceContrast(ctx, canvas.width, canvas.height);

    const nativeCanvasHit = await detectNativeSafe(canvas, 1200);
    if (nativeCanvasHit) return nativeCanvasHit;

    const fastHit = decodeCanvasWithZXing(canvas, { hard: false, tryInverted: mode === 2, allowRotate: false });
    if (fastHit) return fastHit;
    if (mode === 0 || mode === 2) {
      return decodeCanvasWithZXing(canvas, { hard: true, tryInverted: mode === 2, allowRotate: true });
    }
    return null;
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
        const code = await detectCanvas(canvas, { tryInverted: i === 0 || i === 4, hard: true, allowRotate: i !== 3 });
        if (code) return code;
      }
      return null;
    } finally {
      src.close();
      canvas.width = 1;
      canvas.height = 1;
    }
  }

  return { init, detectVideoFrame, detectImageFile, label: () => nativeDetector ? 'Nativo + ZXing offline' : 'ZXing offline' };
})();

let stream = null, scanTimer = null, isStartingCam = false, isScanningFrame = false, scanTick = 0, camSessionSeq = 0;
let torchOn = false, zoomActive = false, zoomCap = null, videoDevices = [], currentDeviceIdx = -1, pendingResumeHandler = null;
const brokenDeviceIds = new Set();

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
    attempts.push({ video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false, isTargetDevice: true });
    attempts.push({ video: { deviceId: { exact: deviceId } }, audio: false, isTargetDevice: true });
    attempts.push({ video: { facingMode: { ideal: 'environment' } }, audio: false, isTargetDevice: false });
    attempts.push({ video: true, audio: false, isTargetDevice: false });
  } else {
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
      if (caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max >= Math.max(1.5, caps.zoom.min + 0.5)) {
        zoomCap = caps.zoom;
        $('zoomBtn').textContent = 'Zoom: 1x';
        $('zoomBtn').classList.remove('hidden');
        hasTools = true;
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
  const mySession = ++camSessionSeq;
  try {
    $('startCam').disabled = true;
    if (hadStream) {
      await new Promise((r) => setTimeout(r, 150));
      if (mySession !== camSessionSeq) return;
    }
    const enginePromise = BarcodeEngine.init().catch(() => {});
    const acquiredStream = await openVideoStream(deviceId);
    if (mySession !== camSessionSeq) {
      acquiredStream.getTracks().forEach((t) => t.stop());
      return;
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
    await setupCameraTrackTools(stream, deviceId);
    if (mySession !== camSessionSeq || !stream) return;

    if (needsManualPlay) {
      $('camBadge').textContent = 'Toque na imagem da câmera para iniciar o vídeo';
      clearPendingResume();
      pendingResumeHandler = async () => {
        if (mySession !== camSessionSeq || !stream) return;
        try {
          await playVideoSafely(vid);
          await waitForVideoReady(vid, 3000);
          if (mySession !== camSessionSeq || !stream) return;
          clearPendingResume();
          $('camBadge').textContent = `Alinhe o código na faixa central (${BarcodeEngine.label()})`;
          scanTick = 0;
          scheduleNextScan();
        } catch {
          toast('Toque novamente na imagem da câmera ou use “Fotografar código”.');
        }
      };
      $('camWrap').addEventListener('click', pendingResumeHandler);
    } else {
      $('camBadge').textContent = `Alinhe o código na faixa central (${BarcodeEngine.label()})`;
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
  scanTimer = setTimeout(async () => {
    if (!stream || session !== camSessionSeq || isScanningFrame) return;
    isScanningFrame = true;
    try {
      const prevLabel = BarcodeEngine.label();
      const code = await BarcodeEngine.detectVideoFrame($('camera'), scanTick++);
      if (session !== camSessionSeq || !stream) return;
      const curLabel = BarcodeEngine.label();
      if (curLabel !== prevLabel) $('camBadge').textContent = `Alinhe o código na faixa central (${curLabel})`;
      if (code) {
        feedbackSuccess();
        $('code').value = code;
        stopCamera();
        lookup();
        return;
      }
    } catch {} finally {
      if (session === camSessionSeq) isScanningFrame = false;
    }
    if (session === camSessionSeq && stream) scheduleNextScan();
  }, 180);
}

function stopCamera() {
  camSessionSeq++;
  clearPendingResume();
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  isScanningFrame = false;
  torchOn = false;
  zoomActive = false;
  zoomCap = null;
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
$('saveConn').onclick = () => {
  saveConnectionConfig($('apiUrl').value, $('teamPin').value);
  updateConnectionUI('Configuração salva neste aparelho.');
  refresh();
  toast('Configuração salva.');
  SyncManager.syncPending(false);
};
$('testConn').onclick = () => SyncManager.testConnection();
$('syncNow').onclick = () => SyncManager.syncPending(true);

$('worker').addEventListener('input', saveSession);
$('sector').onchange = () => populateLocalities();
$('locality').onchange = updateLocation;

$('lookup').onclick = lookup;
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') lookup(); });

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

$('zoomBtn').onclick = async () => {
  const track = stream?.getVideoTracks()?.[0];
  if (!track || !zoomCap) return;
  try {
    zoomActive = !zoomActive;
    let target = zoomActive ? Math.min(zoomCap.max, Math.max(zoomCap.min, 2)) : Math.max(zoomCap.min, 1);
    if (zoomCap.step > 0) target = zoomCap.min + Math.round((target - zoomCap.min) / zoomCap.step) * zoomCap.step;
    target = Math.min(zoomCap.max, Math.max(zoomCap.min, target));
    await track.applyConstraints({ advanced: [{ zoom: target }] });
    $('zoomBtn').textContent = zoomActive ? `Zoom: ${Number(target.toFixed(1))}x` : 'Zoom: 1x';
  } catch {
    zoomActive = false;
    $('zoomBtn').textContent = 'Zoom: 1x';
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

$('export').onclick = async () => {
  const ev = (await StorageAdapter.getAll()).filter((x) => x.action === 'REGISTRO' && !x.voided);
  if (!ev.length) return toast('Ainda não há contagens para exportar.');
  const extra = ['SITUACAO_INVENTARIO', 'ESTADO_CONSERVACAO', 'SETOR_ENCONTRADO', 'LOCALIDADE_ENCONTRADA', 'COLABORADOR', 'DATA_HORA_CONTAGEM', 'CODIGO_LIDO', 'OBSERVACOES', 'EVENT_ID', 'SYNC_STATUS'];
  const lines = [[...CATALOG_HEADERS, ...extra].map(csvCell).join(';')];
  for (const e of ev) {
    lines.push([
      e.codigo, e.plaqueta, e.bem, e.originalSector, e.originalLocality,
      e.status, e.condition, e.foundSector, e.foundLocality, e.worker,
      e.datetime, e.barcodeRaw, e.notes, e.eventId, e.syncStatus
    ].map(csvCell).join(';'));
  }
  download('\ufeff' + lines.join('\r\n'), 'inventario_contado_local.csv', 'text/csv;charset=utf-8');
  toast('Arquivo CSV local exportado.');
};

$('backup').onclick = async () => {
  const ev = await StorageAdapter.getAll();
  if (!ev.length) return toast('Ainda não há contagens para fazer cópia de segurança.');
  download(JSON.stringify({ createdAt: dateNow(), deviceId: DEVICE_ID, events: ev }, null, 2), 'backup_inventario.json', 'application/json');
  toast('Cópia de segurança (JSON) exportada.');
};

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

$('search').oninput = () => {
  const rawQ = $('search').value.trim();
  const q = rawQ.toLocaleLowerCase('pt-BR');
  if (q.length < 3) {
    $('searchResults').textContent = 'Digite pelo menos 3 caracteres.';
    return;
  }
  const digQ = rawQ.replace(/\D/g, '');
  const no11Q = digQ.startsWith('11') && digQ.length > 4 ? digQ.slice(2) : '';
  const found = BASE.filter((a) => {
    const pl = a.PLAQUETA.toLocaleLowerCase('pt-BR');
    const bem = a.BEM.toLocaleLowerCase('pt-BR');
    const cod = String(a.CODIGO || '');
    return pl.includes(q) || bem.includes(q) || cod.includes(q) || (no11Q && pl.includes(no11Q));
  }).slice(0, 12);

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
      if (previous.some((x) => x.action === 'REGISTRO' && !x.voided && assetKey(x.plaqueta, x.codigo) === key && x.status === 'Não localizado')) {
        return toast('Este bem já foi registrado como não localizado neste aparelho.');
      }
      if (!confirm('Confirma que o bem foi procurado e não localizado?')) return;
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
        deviceId: DEVICE_ID
      });
      toast('Não localização registrada.');
      await refresh();
      SyncManager.scheduleSync(2500);
    };
  });
};

window.addEventListener('online', () => {
  updateConnectionUI();
  SyncManager.syncPending(false);
});
window.addEventListener('offline', () => updateConnectionUI());
document.addEventListener('visibilitychange', () => { if (document.hidden && stream) stopCamera(); });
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
  .then(() => loadCatalog())
  .then(() => SyncManager.syncPending(false))
  .catch(() => {
    $('headerSub').textContent = 'Erro ao carregar catálogo local.';
    toast('Não foi possível carregar catalog.json. Recarregue com internet na primeira abertura.');
  });
