// ============================================================
// equipo-datos.js — Datos del equipo en línea (jefe, líderes e
// ingenieros) que se comparten a través del servidor del equipo
// (apps-script/Equipo.gs, en el Drive del jefe).
//
// - Varios equipos (p. ej. uno por cliente): cada uno con su servidor,
//   su copia local y su cola; se cambia de equipo con un toque.
// - Copia local en IndexedDB: funciona sin internet.
// - Los cambios esperan en una cola y se suben al sincronizar.
// - Cada persona recibe solo lo que puede ver (lo decide el servidor).
// ============================================================
import * as G from './google.js';
import * as store from './store.js';
import { uid, nowIso, hoy, debounce, fechaLocal, pad } from './util.js';

const TABLAS = ['tareas', 'miembros', 'planes'];
const REG = 'control.equipos';          // { activo, lista: [{ id, url, eq, db, nombre }] }  (eq: equipo dentro del servidor; '' = principal)
const datos = Object.fromEntries(TABLAS.map((t) => [t, new Map()]));
const oyentes = new Set();
let db = null;
let estado = 'sin'; // sin | ok | sync | solicitud | inactivo | reauth | offline | error
let mensaje = '';
let enCurso = null;

// ---------------- Registro de equipos ----------------
const leerJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? d; } catch { return d; } };
const registro = () => leerJSON(REG, { activo: '', lista: [] });
const guardarRegistro = (r) => localStorage.setItem(REG, JSON.stringify(r));
(function migrar() {
  // Versión anterior: un solo equipo en "control.equipo" y la base "control-equipo"
  if (localStorage.getItem(REG)) return;
  const viejo = leerJSON('control.equipo', null);
  if (!viejo?.url) { guardarRegistro({ activo: '', lista: [] }); return; }
  localStorage.setItem('control.equipo.e1', JSON.stringify(viejo));
  localStorage.setItem('control.equipo.cola.e1', localStorage.getItem('control.equipo.cola') || '{}');
  localStorage.removeItem('control.equipo'); localStorage.removeItem('control.equipo.cola');
  guardarRegistro({ activo: 'e1', lista: [{ id: 'e1', url: viejo.url, db: 'control-equipo', nombre: viejo.config?.nombreEquipo || 'Mi equipo' }] });
})();
const actual = () => { const r = registro(); return r.lista.find((e) => e.id === r.activo) || null; };
const idActual = () => actual()?.id || '';

// ---------------- Configuración local (del equipo activo, o del indicado) ----------------
export function cfg(id = idActual()) { return id ? leerJSON(`control.equipo.${id}`, {}) : {}; }
function guardarCfg(c, id = idActual()) { if (id) localStorage.setItem(`control.equipo.${id}`, JSON.stringify({ ...cfg(id), ...c })); }
const cola = (id = idActual()) => (id ? leerJSON(`control.equipo.cola.${id}`, {}) : {});
const guardarCola = (o, id = idActual()) => { if (id) localStorage.setItem(`control.equipo.cola.${id}`, JSON.stringify(o)); };

/** Equipos de este dispositivo, para el selector. */
export function equipos() {
  const r = registro();
  return r.lista.map((e) => {
    const c = cfg(e.id);
    return { id: e.id, url: e.url, eq: e.eq || '', nombre: c.config?.nombreEquipo || e.nombre || 'Equipo', rol: c.rol || '', estado: c.estado || '', activo: e.id === r.activo };
  });
}
const mismo = (e, url, eq) => e.url === (url || '').trim() && (e.eq || '') === (eq || '');
export const tieneEquipo = (url, eq = '') => registro().lista.some((e) => mismo(e, url, eq));

export const configurado = () => !!actual() && !!cfg().url;
export const activo = () => configurado() && cfg().estado === 'activo';
export const miEmail = () => (cfg().email || store.config().googleEmail || '').toLowerCase();
export const miRol = () => (activo() ? cfg().rol || 'ingeniero' : '');
export const esJefe = () => miRol() === 'jefe';
export const veEquipo = () => miRol() === 'jefe' || miRol() === 'lider';
export const configEquipo = () => ({ horaPlan: '9', dias: '1,2,3,4,5', correoRecordatorio: 'si', correoAsignacion: 'si', correoResumen: 'si', nombreEquipo: 'Mi equipo', ...(cfg().config || {}) });
export const estadoEquipo = () => ({ estado, mensaje, pendientes: Object.keys(cola()).length });

export function suscribir(fn) { oyentes.add(fn); return () => oyentes.delete(fn); }
function emitir(tipo) { for (const fn of oyentes) { try { fn(tipo); } catch (e) { console.error(e); } } }
function ponerEstado(e, m = '') { estado = e; mensaje = m; emitir('estado'); }

// ---------------- IndexedDB ----------------
function abrir() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open(actual()?.db || 'control-equipo', 1);
    r.onupgradeneeded = () => { for (const t of TABLAS) if (!r.result.objectStoreNames.contains(t)) r.result.createObjectStore(t, { keyPath: 'id' }); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
const tx = (t, modo, fn) => new Promise((ok, mal) => { const x = db.transaction(t, modo); fn(x.objectStore(t)); x.oncomplete = () => ok(); x.onerror = () => mal(x.error); });
const idbPoner = (t, regs) => (regs.length ? tx(t, 'readwrite', (st) => regs.forEach((r) => st.put(r))) : Promise.resolve());
const idbBorrar = (t, ids) => (ids.length ? tx(t, 'readwrite', (st) => ids.forEach((id) => st.delete(id))) : Promise.resolve());
const idbTodos = (t) => new Promise((ok, mal) => { const r = db.transaction(t).objectStore(t).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => mal(r.error); });

/** Normaliza lo que llega del servidor (todo viene como texto). */
function normalizar(t, r) {
  const o = { ...r };
  for (const k of ['deleted', 'visto']) o[k] = o[k] === true || o[k] === 'true';
  if (t === 'tareas') {
    if (typeof o.comentarios === 'string') { try { o.comentarios = o.comentarios ? JSON.parse(o.comentarios) : []; } catch { o.comentarios = []; } }
    if (!Array.isArray(o.comentarios)) o.comentarios = [];
    o.avance = Number(o.avance) || 0;
    o.estado = o.estado || 'pendiente';
  }
  delete o._srv;
  return o;
}

async function cargarActual() {
  for (const t of TABLAS) datos[t].clear();
  if (db) { try { db.close(); } catch { /* */ } db = null; }
  if (!configurado()) { estado = 'sin'; return; }
  db = await abrir();
  for (const t of TABLAS) for (const r of await idbTodos(t)) datos[t].set(r.id, r);
  estado = cfg().estado === 'activo' ? 'ok' : cfg().estado || 'sin';
  configPorEnviar = null;
}

export async function iniciarEquipo() {
  if (!configurado()) return;
  await cargarActual();
  programar();
}

/** Cambia el equipo activo (los datos de cada equipo quedan separados). */
export async function cambiarEquipo(id) {
  const r = registro();
  if (!r.lista.some((e) => e.id === id) || r.activo === id) return;
  r.activo = id; guardarRegistro(r);
  await cargarActual();
  emitir('cambio');
  Promise.resolve(enCurso).finally(() => sincronizarEquipo());
}

// ---------------- Lectura ----------------
/** Sugerencia aún sin tomar (o rechazada): no cuenta como pendiente de nadie. */
export const esSugerencia = (t) => t.sugerencia === 'pendiente' || t.sugerencia === 'rechazada';
export const tareas = () => [...datos.tareas.values()].filter((t) => !t.deleted && !esSugerencia(t));
export const sugerencias = () => [...datos.tareas.values()].filter((t) => !t.deleted && esSugerencia(t));
export const tarea = (id) => { const t = datos.tareas.get(id); return t && !t.deleted ? t : null; };
export const miembros = () => [...datos.miembros.values()].sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''));
export const activos = () => miembros().filter((m) => m.estado === 'activo');
export const solicitudes = () => miembros().filter((m) => m.estado === 'solicitud');
export const miembro = (email) => datos.miembros.get((email || '').toLowerCase()) || null;
export const nombreDe = (email) => miembro(email)?.nombre || (email || '').split('@')[0];
export const primerNombre = (email) => nombreDe(email).split(' ')[0];
export const plan = (email, fecha = hoy()) => datos.planes.get(`${email}|${fecha}`) || null;

/** Correos que puedo ver/asignar (igual que el servidor). */
export function visibles(email = miEmail()) {
  const yo = miembro(email);
  const act = activos();
  if (!yo) return [email];
  if (yo.rol === 'jefe') return act.map((m) => m.id);
  const r = [yo.id];
  if (yo.rol === 'lider') {
    const pila = [yo.id];
    while (pila.length) { const l = pila.shift(); for (const m of act) if (m.lider === l && !r.includes(m.id)) { r.push(m.id); if (m.rol === 'lider') pila.push(m.id); } }
  }
  return r;
}
/** Mi equipo (sin mí). */
export const miEquipo = () => visibles().filter((e) => e !== miEmail()).map(miembro).filter(Boolean);

/**
 * Estado del día de una persona.
 * Plan cargado = primera tarea propia creada hoy para hoy, o "Confirmar plan".
 */
/** proyecto (opcional): cuenta solo los pendientes de ese proyecto; el plan del día es siempre de la persona. */
export function estadoDia(email, fecha = hoy(), proyecto = '') {
  const todas = tareas().filter((t) => t.asignadoA === email);
  const suyas = proyecto ? todas.filter((t) => mismoProyecto(t.proyecto, proyecto)) : todas;
  const delDia = suyas.filter((t) => t.fecha === fecha || (t.estado === 'hecho' && fechaLocal(t.completado) === fecha) || (t.estado !== 'hecho' && t.fecha && t.fecha < fecha && fecha === hoy()) || (!t.fecha && t.estado !== 'hecho' && fecha === hoy()));
  const propias = todas.filter((t) => t.creadoPor === email && t.fecha === fecha && fechaLocal(t.creado) === fecha);
  const p = plan(email, fecha);
  const horas = propias.map((t) => t.creado);
  if (p?.enviado) horas.push(p.enviado);
  horas.sort();
  const hechas = delDia.filter((t) => t.estado === 'hecho');
  const ultima = suyas.map((t) => t.updatedAt || '').sort().pop() || '';
  return {
    planIso: horas[0] || '',
    total: delDia.length,
    hechas: hechas.length,
    curso: delDia.filter((t) => t.estado === 'curso').length,
    bloqueadas: suyas.filter((t) => t.estado === 'bloqueado').length,
    vencidas: suyas.filter((t) => t.estado !== 'hecho' && t.fecha && t.fecha < hoy()).length,
    nuevasSinVer: suyas.filter((t) => t.creadoPor !== email && !t.visto && t.estado !== 'hecho').length,
    cierre: p?.cierre || '',
    comentarioCierre: p?.comentario || '',
    ultima,
  };
}
const normP = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
export const mismoProyecto = (a, b) => !!a && normP(a) === normP(b);
/** Proyectos usados en el equipo (el nombre más usado de cada uno), de más a menos pendientes. */
export function proyectosEquipo() {
  const cuenta = new Map();
  for (const t of tareas()) {
    if (!t.proyecto) continue;
    const k = normP(t.proyecto);
    const x = cuenta.get(k) || { n: 0, nombres: {} };
    x.n++; x.nombres[t.proyecto] = (x.nombres[t.proyecto] || 0) + 1;
    cuenta.set(k, x);
  }
  return [...cuenta.values()].sort((a, b) => b.n - a.n).map((x) => Object.entries(x.nombres).sort((a, b) => b[1] - a[1])[0][0]);
}
/** ¿La persona tiene pendientes en ese proyecto (abiertos o cerrados en los últimos 14 días)? */
export function trabajaEn(email, proyecto) {
  const desde = new Date(Date.now() - 14 * 86400000).toISOString();
  return tareas().some((t) => t.asignadoA === email && mismoProyecto(t.proyecto, proyecto) && (t.estado !== 'hecho' || (t.completado || '') >= desde));
}

/** ¿Ya pasó la hora límite del plan hoy? */
export function pasoHoraPlan(fecha = hoy()) {
  if (fecha !== hoy()) return fecha < hoy();
  return new Date().getHours() >= Number(configEquipo().horaPlan || 9);
}
export const esDiaLaborable = (fecha = hoy()) => {
  const [y, m, d] = fecha.split('-').map(Number);
  return configEquipo().dias.split(',').map(Number).includes(new Date(y, m - 1, d).getDay());
};
export const horaCorta = (iso) => { if (!iso) return ''; const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
/** ¿El plan se cargó a tiempo? 'ok' | 'tarde' | 'falta' | 'espera' */
export function semaforoPlan(email, fecha = hoy()) {
  const e = estadoDia(email, fecha);
  const limite = Number(configEquipo().horaPlan || 9);
  if (e.planIso) return fechaLocal(e.planIso) === fecha && new Date(e.planIso).getHours() < limite ? 'ok' : 'tarde';
  return pasoHoraPlan(fecha) ? 'falta' : 'espera';
}

// ---------------- Escritura ----------------
function encolar(t, r) { const o = cola(); o[`${t}:${r.id}`] = r.updatedAt; guardarCola(o); }

export async function guardarTarea(cambios) {
  const previo = cambios.id ? datos.tareas.get(cambios.id) : null;
  // Un cambio parcial a una tarea que no está en este equipo (p. ej. se cambió de equipo) se ignora
  if (cambios.id && !previo && !cambios.titulo) return null;
  const ahora = nowIso();
  const r = { estado: 'pendiente', avance: 0, comentarios: [], prioridad: 'media', asignadoA: miEmail(), creadoPor: miEmail(), ...(previo || {}), ...cambios, updatedAt: ahora };
  if (!r.id) r.id = uid();
  if (!r.creado) r.creado = ahora;
  if (r.estado === 'hecho' && !r.completado) r.completado = ahora;
  if (r.estado !== 'hecho') r.completado = '';
  datos.tareas.set(r.id, r);
  await idbPoner('tareas', [r]);
  encolar('tareas', r);
  emitir('cambio');
  pronto();
  return r;
}
export async function comentarTarea(id, texto) {
  const t = datos.tareas.get(id);
  if (!t || !texto.trim()) return;
  const c = { ts: nowIso(), autor: miEmail(), texto: texto.trim().slice(0, 2000) };
  return guardarTarea({ id, comentarios: [...(t.comentarios || []), c] });
}
export const borrarTarea = (id) => guardarTarea({ id, deleted: true });
/** Respuesta a una sugerencia de un compañero. */
export function responderSugerencia(id, acepta, respuesta = '') {
  return guardarTarea({ id, sugerencia: acepta ? 'aceptada' : 'rechazada', respuesta: respuesta.slice(0, 500), visto: true, ...(acepta ? {} : { estado: 'pendiente' }) });
}

export async function guardarPlan(cambios, fecha = hoy()) {
  const id = `${miEmail()}|${fecha}`;
  const r = { ...(datos.planes.get(id) || { id, email: miEmail(), fecha, creado: nowIso() }), ...cambios, updatedAt: nowIso() };
  datos.planes.set(id, r);
  await idbPoner('planes', [r]);
  encolar('planes', r);
  emitir('cambio');
  pronto();
  return r;
}
/** Solo el jefe: crear/editar miembros (se aplica en el servidor). */
export async function guardarMiembro(m) {
  const id = (m.id || m.email || '').toLowerCase().trim();
  const r = { ...(datos.miembros.get(id) || {}), ...m, id, email: id, updatedAt: nowIso() };
  datos.miembros.set(id, r);
  await idbPoner('miembros', [r]);
  encolar('miembros', r);
  emitir('cambio');
  pronto();
  return r;
}
let configPorEnviar = null;
export function guardarConfigEquipo(c) {
  guardarCfg({ config: { ...configEquipo(), ...c } });
  configPorEnviar = { ...(configPorEnviar || {}), ...c };
  emitir('cambio');
  pronto();
}

// ---------------- Conexión ----------------
/** Conecta este dispositivo a un servidor de equipo (URL /exec). */
/** Conecta este dispositivo a un servidor de equipo (URL /exec). Si es nuevo, se agrega como otro equipo. */
export async function conectar(url, eq = '') {
  url = (url || '').trim(); eq = (eq || '').trim();
  if (!/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(url)) throw new Error('La dirección debe ser la URL de Apps Script que termina en /exec');
  const r = registro();
  const ya = r.lista.find((e) => mismo(e, url, eq));
  const previo = r.activo;
  let id = ya?.id;
  if (!ya) {
    id = 'e' + Date.now().toString(36);
    r.lista.push({ id, url, eq, db: `control-equipo-${id}`, nombre: 'Equipo' });
    guardarCfg({ url, cursor: 0, huella: '', estado: 'conectando' }, id);
  }
  r.activo = id; guardarRegistro(r);
  await Promise.resolve(enCurso).catch(() => {});
  await cargarActual();
  emitir('cambio');
  try {
    const res = await sincronizarEquipo({ lanzar: true });
    programar();
    return res;
  } catch (e) {
    if (!ya) { await olvidar(false); if (previo) await cambiarEquipo(previo); } // dirección equivocada: no dejar un equipo roto
    throw e;
  }
}
/** Saca el equipo activo de este dispositivo (los datos siguen en el servidor). Pasa al siguiente equipo si hay. */
export async function olvidar(avisar = true) {
  const e = actual();
  if (!e) return;
  localStorage.removeItem(`control.equipo.${e.id}`); localStorage.removeItem(`control.equipo.cola.${e.id}`);
  for (const t of TABLAS) datos[t].clear();
  if (db) { try { db.close(); } catch { /* */ } db = null; }
  try { indexedDB.deleteDatabase(e.db); } catch { /* */ }
  const r = registro();
  r.lista = r.lista.filter((x) => x.id !== e.id);
  r.activo = r.lista[0]?.id || '';
  guardarRegistro(r);
  await cargarActual();
  if (configurado()) sincronizarEquipo();
  if (avisar) emitir('cambio');
}

async function llamar(url, cuerpo) {
  const token = G.tokenActual();
  if (!token) { const e = new Error('Reconecta con Google'); e.reauth = true; throw e; }
  const resp = await fetch(url, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // sin "preflight" (Apps Script no lo admite)
    body: JSON.stringify({ ...cuerpo, token, nombre: store.config().googleNombre || store.config().miNombre || '' }),
  });
  if (!resp.ok) throw new Error(`El servidor del equipo respondió ${resp.status}`);
  let json;
  try { json = await resp.json(); } catch { throw new Error('El servidor del equipo no respondió bien. ¿La implementación tiene acceso "Cualquier usuario"?'); }
  if (!json.ok) { const e = new Error(json.error || 'Error del servidor'); if (/^sesion/.test(json.error || '')) e.reauth = true; throw e; }
  return json;
}

export function sincronizarEquipo(op = {}) {
  if (enCurso) return enCurso;
  enCurso = _sync(op).finally(() => { enCurso = null; });
  return enCurso;
}

async function _sync({ lanzar = false } = {}) {
  if (!configurado()) return null;
  const id = idActual();
  const url = cfg(id).url;
  const eq = actual()?.eq || '';
  if (!navigator.onLine) { ponerEstado('offline', 'Sin conexión'); return null; }
  if (!G.tokenValido()) { ponerEstado('reauth', 'Reconecta con Google'); if (lanzar) { const e = new Error('Primero inicia sesión con Google'); e.reauth = true; throw e; } return null; }
  ponerEstado('sync', 'Sincronizando equipo…');
  const c = cola();
  const cambios = { tareas: [], planes: [], miembros: [] };
  for (const k of Object.keys(c)) {
    const [t, ...resto] = k.split(':');
    const r = datos[t]?.get(resto.join(':'));
    if (r) cambios[t].push({ ...r, comentarios: t === 'tareas' ? JSON.stringify(r.comentarios || []) : undefined });
  }
  const enviados = { ...c };
  try {
    const conf = configPorEnviar; configPorEnviar = null;
    const res = await llamar(url, { equipo: eq || undefined, accion: conf ? 'config' : 'sync', config: conf || undefined, cursor: cfg(id).cursor || 0, huella: cfg(id).huella || '', cambios });
    guardarCfg({ email: res.email, estado: res.estado }, id);
    if (idActual() !== id) return res; // cambió de equipo mientras tanto: no mezclar datos
    if (res.estado !== 'activo') {
      ponerEstado(res.estado, res.estado === 'solicitud' ? 'Esperando aprobación del jefe' : 'Tu acceso al equipo está desactivado');
      emitir('cambio');
      return res;
    }
    // Quitar de la cola lo que se subió (si no cambió mientras tanto)
    const ahora = cola(id);
    for (const [k, v] of Object.entries(enviados)) if (ahora[k] === v) delete ahora[k];
    guardarCola(ahora, id);
    await aplicar(res);
    guardarCfg({ cursor: res.cursor, huella: res.huella, rol: res.rol, nombre: res.nombre, config: res.config, libroUrl: res.libroUrl || cfg(id).libroUrl || '', ultimaSync: nowIso() }, id);
    const reg = registro(); const ent = reg.lista.find((e) => e.id === id);
    if (ent && res.config?.nombreEquipo && ent.nombre !== res.config.nombreEquipo) { ent.nombre = res.config.nombreEquipo; guardarRegistro(reg); }
    ponerEstado(Object.keys(cola()).length ? 'pendiente' : 'ok');
    emitir('cambio');
    return res;
  } catch (e) {
    if (idActual() === id) { if (e.reauth) ponerEstado('reauth', e.message); else ponerEstado('error', e.message); }
    if (lanzar) throw e;
    return null;
  }
}

async function aplicar(res) {
  const pendientes = cola();
  // Miembros: siempre llega la lista completa
  const ids = new Set(res.miembros.map((m) => m.id));
  const quitar = [...datos.miembros.keys()].filter((id) => !ids.has(id) && !pendientes[`miembros:${id}`]);
  quitar.forEach((id) => datos.miembros.delete(id));
  await idbBorrar('miembros', quitar);
  const mm = res.miembros.filter((m) => !pendientes[`miembros:${m.id}`]).map((m) => normalizar('miembros', m));
  mm.forEach((m) => datos.miembros.set(m.id, m));
  await idbPoner('miembros', mm);
  for (const t of ['tareas', 'planes']) {
    const llegan = res[t].map((r) => normalizar(t, r));
    if (res.completo) {
      // Recarga completa: quitar lo que ya no me corresponde ver
      const ids2 = new Set(llegan.map((r) => r.id));
      const fuera = [...datos[t].keys()].filter((id) => !ids2.has(id) && !pendientes[`${t}:${id}`]);
      fuera.forEach((id) => datos[t].delete(id));
      await idbBorrar(t, fuera);
    }
    const poner = [];
    for (const r of llegan) {
      const loc = datos[t].get(r.id);
      if (loc && pendientes[`${t}:${r.id}`] && (loc.updatedAt || '') > (r.updatedAt || '')) continue;
      datos[t].set(r.id, r); poner.push(r);
    }
    await idbPoner(t, poner);
  }
}

// ---------------- Programación ----------------
const pronto = debounce(() => sincronizarEquipo(), 1500);
let programado = false;
function programar() {
  if (programado) return;
  programado = true;
  sincronizarEquipo();
  setInterval(() => { if (document.visibilityState === 'visible' && configurado()) sincronizarEquipo(); }, 90000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && configurado()) sincronizarEquipo(); });
  window.addEventListener('online', () => configurado() && sincronizarEquipo());
}

/** Enlace de invitación para compartir por WhatsApp/correo (lleva al equipo activo). */
export function enlaceInvitacion() {
  const base = location.origin + location.pathname;
  const eq = actual()?.eq || '';
  const nombreEq = configEquipo().nombreEquipo !== 'Mi equipo' ? configEquipo().nombreEquipo : '';
  return `${base}#/unirse?u=${encodeURIComponent(cfg().url || '')}${eq ? `&e=${encodeURIComponent(eq)}` : ''}&j=${encodeURIComponent((nombreDe(miEmail()) || '').split(' ')[0])}${nombreEq ? `&n=${encodeURIComponent(nombreEq)}` : ''}`;
}

/**
 * Crea otro equipo en el mismo servidor del equipo donde soy jefe (sin volver a Apps Script).
 * Si el servidor es de la versión anterior, lanza un error con .actualizar = true.
 */
export async function crearOtroEquipo(nombre) {
  const r = registro();
  const base = r.lista.find((e) => e.id === r.activo && cfg(e.id).rol === 'jefe') || r.lista.find((e) => cfg(e.id).rol === 'jefe');
  if (!base) { const e = new Error('Primero crea tu equipo (necesitas ser jefe de uno)'); e.sinServidor = true; throw e; }
  if (!G.tokenValido()) await G.pedirToken();
  const res = await llamar(base.url, { accion: 'crearEquipo', nombreEquipo: nombre });
  if (!res.equipoCreado) { const e = new Error('Tu servidor del equipo es de la versión anterior y hay que actualizarlo una vez.'); e.actualizar = true; e.url = base.url; throw e; }
  await conectar(base.url, res.equipoCreado);
  return res.equipoCreado;
}
export const urlServidorJefe = () => { const r = registro(); return (r.lista.find((e) => cfg(e.id).rol === 'jefe') || {}).url || ''; };
