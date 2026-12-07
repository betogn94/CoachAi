// Cobro a coaches (B2B por alumno) — lógica pura, sin red, para poder testearla.
//
// Regla (Beto, 2026-12-07): cuenta como alumno del mes TODA persona que haya tenido
// acceso a la app como alumno aunque sea un día de ese mes. Si el coach le dio
// acceso a mano, se asume que le pagó por otro medio → también cuenta.
// NO cuentan:
//   - roles que no son alumno (admin/coach del tenant);
//   - cuentas marcadas `beta_invitados.no_facturable` (internas, prueba, contenido);
//   - quien solo entró por pagos de Stripe en $0 (cupón 100%, prueba).
//
// Ventana de acceso de cada persona = [alta, acceso_hasta]:
//   alta  = la fecha más vieja entre la invitación y la cuenta creada;
//   hasta = la fecha más nueva entre beta_invitados.acceso_hasta y usuarios.acceso_hasta
//           (null en las dos = acceso sin vencimiento → cuenta todos los meses y se avisa).
// Los meses se cortan en UTC.

const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function t(iso) {
  if (!iso) return null;
  const v = new Date(iso).getTime();
  return Number.isFinite(v) ? v : null;
}
function minT(...xs) { const v = xs.filter(x => x != null); return v.length ? Math.min(...v) : null; }
function maxT(...xs) { const v = xs.filter(x => x != null); return v.length ? Math.max(...v) : null; }
function iso(ms) { return ms == null ? null : new Date(ms).toISOString(); }
function monthKey(ms) { const d = new Date(ms); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; }
function monthStart(key) { const [y, m] = key.split('-').map(Number); return Date.UTC(y, m - 1, 1); }
function monthEnd(key) { const [y, m] = key.split('-').map(Number); return Date.UTC(y, m, 1) - 1; }
function nextKey(key) { const [y, m] = key.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; }

/**
 * @param {object} p
 * @param {{slug:string, created_at:string}} p.tenant
 * @param {number} p.usdPorAlumno
 * @param {string} [p.desde]   fecha desde la que rige el trato (YYYY-MM-DD)
 * @param {Array}  p.invitados  beta_invitados del tenant
 * @param {Array}  p.usuarios   usuarios del tenant
 * @param {Array}  p.eventos    beta_eventos stripe_coach_* del tenant
 * @param {number} [p.now]
 */
export function buildCoachBilling({ tenant, usdPorAlumno, desde, invitados, usuarios, eventos, now = Date.now() }) {
  const personas = new Map();
  const get = (email) => {
    const k = String(email || '').trim().toLowerCase();
    if (!k) return null;
    if (!personas.has(k)) personas.set(k, { email: k, inv: null, usr: null, altas: [], ignorados: [], bajas: [] });
    return personas.get(k);
  };
  (invitados || []).forEach(i => { const p = get(i.email); if (p) p.inv = i; });
  (usuarios || []).forEach(u => { const p = get(u.email); if (p) p.usr = u; });
  (eventos || []).forEach(e => {
    const m = e.meta || {};
    const p = get(m.email);
    if (!p) return;
    if (e.evento === 'stripe_coach_alta') p.altas.push({ at: e.created_at, monto: Number(m.monto || 0), producto: m.producto || m.price || null });
    else if (e.evento === 'stripe_coach_ignorado') p.ignorados.push({ at: e.created_at, precios: m.precios || [] });
    else if (e.evento === 'stripe_coach_baja') p.bajas.push({ at: e.created_at });
  });

  const alumnos = [];
  const excluidos = [];
  for (const p of personas.values()) {
    const role = p.usr?.role || null;
    const nombre = p.usr?.nombre || null;
    const base = { email: p.email, nombre };
    if (role && role !== 'user') { excluidos.push({ ...base, motivo: `Rol ${role} (coach/admin)` }); continue; }
    if (p.inv?.no_facturable) { excluidos.push({ ...base, motivo: p.inv.no_facturable_motivo || 'Marcada como no facturable' }); continue; }
    const pagosPositivos = p.altas.filter(a => a.monto > 0);
    if (p.altas.length && !pagosPositivos.length && !(p.inv && p.inv.invitado_por && p.inv.invitado_por !== 'stripe')) {
      excluidos.push({ ...base, motivo: 'Solo pagos de $0 en Stripe' }); continue;
    }

    const alta = minT(t(p.inv?.created_at), t(p.usr?.created_at));
    const hasta = maxT(t(p.inv?.acceso_hasta), t(p.usr?.acceso_hasta));
    if (alta == null) continue;

    let plan, origen;
    const ultAlta = p.altas.slice().sort((a, b) => t(b.at) - t(a.at))[0];
    if (ultAlta) { plan = ultAlta.producto || 'Stripe'; origen = 'Stripe'; }
    else if (p.ignorados.length) { plan = 'Stripe · ' + (p.ignorados[p.ignorados.length - 1].precios[0] || 'producto sin mapear'); origen = 'Stripe (alta manual)'; }
    else { plan = 'Acceso manual'; origen = p.inv?.invitado_por ? `Manual (${p.inv.invitado_por})` : 'Manual'; }

    alumnos.push({
      ...base,
      plan, origen,
      alta: iso(alta),
      acceso_hasta: iso(hasta),
      sin_vencimiento: hasta == null,
      cancelada_at: p.inv?.suscripcion_cancelada_at || null,
      entro_app: !!p.usr,
      pagos: p.altas.map(a => ({ at: a.at, monto: a.monto, producto: a.producto })),
    });
  }

  // Meses: desde el inicio del trato (o la creación del tenant) hasta el mes actual.
  const inicio = t(desde) ?? t(tenant?.created_at) ?? now;
  const nowKey = monthKey(now);
  const months = [];
  for (let k = monthKey(inicio); ; k = nextKey(k)) {
    const s = monthStart(k), e = monthEnd(k);
    const activos = alumnos.filter(a => t(a.alta) <= e && (a.acceso_hasta == null || t(a.acceso_hasta) >= s));
    const altas = activos.filter(a => t(a.alta) >= s);
    const bajas = alumnos.filter(a => {
      const h = t(a.acceso_hasta);
      return h != null && h >= s && h <= e && h < now;
    });
    const cancelaciones = alumnos.filter(a => { const c = t(a.cancelada_at); return c != null && c >= s && c <= e; });
    const [y, m] = k.split('-').map(Number);
    months.push({
      key: k,
      label: `${MESES[m - 1]} ${y}`,
      en_curso: k === nowKey,
      alumnos: activos.map(a => a.email),
      count: activos.length,
      total_usd: Math.round(activos.length * usdPorAlumno * 100) / 100,
      altas: altas.map(a => a.email),
      bajas: bajas.map(a => a.email),
      cancelaciones: cancelaciones.map(a => a.email),
      pagos_stripe_usd: Math.round(alumnos.reduce((acc, a) => acc + a.pagos.filter(pg => { const x = t(pg.at); return x >= s && x <= e; }).reduce((q, pg) => q + pg.monto, 0), 0) * 100) / 100,
    });
    if (k === nowKey || months.length > 120) break;
  }

  return { usd_por_alumno: usdPorAlumno, alumnos, excluidos, months };
}
