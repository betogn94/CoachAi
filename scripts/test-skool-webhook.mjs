// node scripts/test-skool-webhook.mjs — prueba api/skool-webhook.js con una
// base y un fetch SIMULADOS (no toca Supabase ni manda mails).
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.SKOOL_WEBHOOK_SECRET = 'secreto-test';
process.env.INTERNAL_API_KEY = 'interna';

const TENANT_ID = 't-jesus';
let db, invites, eventos;
function reset(cfg) {
  db = {
    tenants: [{ id: TENANT_ID, slug: 'jesus', branding_config: cfg === undefined ? null : { skool_app: cfg } }],
    beta_invitados: [],
    usuarios: [],
  };
  invites = []; eventos = [];
}

function filtros(qs) {
  const out = [];
  for (const [k, v] of qs) {
    if (['select', 'limit', 'on_conflict'].includes(k)) continue;
    out.push([k, v]);
  }
  return out;
}
function match(row, fs) {
  return fs.every(([k, v]) => {
    if (v === 'is.null') return row[k] == null;
    if (v.startsWith('eq.')) return String(row[k]) === v.slice(3);
    throw new Error('filtro no soportado ' + v);
  });
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const ok = (data, status = 200) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
  if (u.pathname === '/api/send-invite') {
    if (init.headers['x-internal-key'] !== 'interna') return ok({ error: 'x' }, 403);
    invites.push(JSON.parse(init.body)); return ok({ ok: true });
  }
  const tabla = u.pathname.replace('/rest/v1/', '');
  const fs = filtros(u.searchParams);
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  if (tabla === 'beta_eventos') { eventos.push(body); return { ok: true, status: 201, headers: { get: () => '' }, text: async () => '' }; }
  const rows = db[tabla];
  if (method === 'GET') return ok(rows.filter(r => match(r, fs)));
  if (method === 'POST') {
    if (rows.some(r => r.email === body.email)) return ok({ message: 'duplicate key' }, 409);
    rows.push({ ...body }); return { ok: true, status: 201, headers: { get: () => '' }, text: async () => '' };
  }
  if (method === 'PATCH') { rows.filter(r => match(r, fs)).forEach(r => Object.assign(r, body)); return { ok: true, status: 204, headers: { get: () => '' } }; }
  throw new Error('método ' + method);
};

const { default: handler, matchPlan, leerPayload } = await import('../api/skool-webhook.js');

async function llamar(body, { key = 'secreto-test', method = 'POST', query = {} } = {}) {
  const res = { code: 0, data: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(d) { this.data = d; return this; } };
  await handler({ method, headers: { 'x-skool-key': key }, query, body }, res);
  return res;
}

let pasa = 0, falla = 0;
function check(nombre, cond, extra) { if (cond) { pasa++; console.log('  ✓', nombre); } else { falla++; console.log('  ✗', nombre, extra ?? ''); } }
const DIA = 86400000;
const dias = (iso) => Math.round((Date.parse(iso) - Date.now()) / DIA);
const CFG = { activo: true, gracia_dias: 3, renew_url: 'https://www.skool.com/king', planes: { 'king mensual': { nombre: 'Mensual', dias: 30 }, 'king anual': { nombre: 'Anual', dias: 365 }, '97|month': { nombre: '97 mensual', dias: 30 } } };

console.log('Seguridad');
reset(CFG);
check('GET → 405', (await llamar({}, { method: 'GET' })).code === 405);
check('sin secreto → 401', (await llamar({ email: 'a@b.com', plan: 'King Mensual' }, { key: '' })).code === 401);
check('secreto malo → 401', (await llamar({ email: 'a@b.com', plan: 'King Mensual' }, { key: 'otro' })).code === 401);
check('tenant no habilitado → 404', (await llamar({ email: 'a@b.com' }, { query: { tenant: 'arete' } })).code === 404);
check('nada escrito', db.beta_invitados.length === 0 && invites.length === 0);
{ const s = process.env.SKOOL_WEBHOOK_SECRET; delete process.env.SKOOL_WEBHOOK_SECRET;
  check('sin env → 500 not_configured', (await llamar({ email: 'a@b.com' })).data?.error === 'skool_not_configured');
  process.env.SKOOL_WEBHOOK_SECRET = s; }

console.log('Config apagada / datos malos');
reset(undefined);
let r = await llamar({ email: 'nueva@x.com', plan: 'King Mensual' });
check('sin config → 200 ignorado + evento con email', r.code === 200 && r.data.motivo === 'sin_config' && eventos[0]?.evento === 'skool_ignorado' && eventos[0].meta.email === 'nueva@x.com');
check('sin config → no escribe', db.beta_invitados.length === 0 && invites.length === 0);
reset({ ...CFG, activo: false });
check('activo:false → ignorado', (await llamar({ email: 'n@x.com', plan: 'King Mensual' })).data.motivo === 'sin_config');
reset(CFG);
r = await llamar({ nombre: 'Sin mail', plan: 'King Mensual' });
check('sin email → sin_email', r.data.motivo === 'sin_email' && eventos[0].evento === 'skool_sin_email');
r = await llamar({ email: 'x@y.com', plan: 'Plan raro' });
check('plan desconocido sin default → ignorado', r.data.motivo === 'plan_desconocido' && db.beta_invitados.length === 0);

console.log('Alta nueva');
reset(CFG);
r = await llamar({ email: '  Ana@Mail.com ', first_name: 'Ana', last_name: 'Pérez', tier: 'KING  Mensual' });
const ana = db.beta_invitados[0];
check('200 ok alta', r.code === 200 && r.data.accion === 'alta' && r.data.invitacion === 'enviada', r.data);
check('email normalizado', ana?.email === 'ana@mail.com');
check('tenant jesus + invitado_por skool + metodo_king false', ana.tenant_slug === 'jesus' && ana.invitado_por === 'skool' && ana.metodo_king === false);
check('acceso = 30 + 3 días', dias(ana.acceso_hasta) === 33, dias(ana.acceso_hasta));
check('renew_url de Skool', ana.renew_url === 'https://www.skool.com/king');
check('nombre armado', ana.nombre === 'Ana Pérez');
check('invitación con tenant jesus', invites.length === 1 && invites[0].tenantSlug === 'jesus' && invites[0].email === 'ana@mail.com');
check('evento skool_alta', eventos.some(e => e.evento === 'skool_alta' && e.meta.nueva === true));

console.log('Repetido / renovación');
r = await llamar({ email: 'ana@mail.com', plan: 'King Anual' });
check('segunda vez → extendido, sin 2da invitación', r.data.accion === 'extendido' && invites.length === 1);
check('extiende a 365+3', dias(db.beta_invitados[0].acceso_hasta) === 368);
r = await llamar({ email: 'ana@mail.com', plan: 'King Mensual' });
check('nunca acorta (sigue 368)', dias(db.beta_invitados[0].acceso_hasta) === 368);
check('sin duplicados', db.beta_invitados.length === 1);

console.log('Usuaria existente');
reset(CFG);
db.beta_invitados.push({ email: 'vieja@x.com', tenant_slug: 'jesus', acceso_hasta: new Date(Date.now() - 5 * DIA).toISOString(), suscripcion_cancelada_at: '2026-11-01T00:00:00Z' });
db.usuarios.push({ email: 'vieja@x.com', tenant_id: TENANT_ID, acceso_hasta: new Date(Date.now() - 5 * DIA).toISOString(), suscripcion_cancelada_at: '2026-11-01T00:00:00Z' });
db.usuarios.push({ email: 'vieja@x.com', tenant_id: 'otro-tenant', acceso_hasta: null });
r = await llamar({ email: 'vieja@x.com', price: '97', recurring_interval: 'month' });
check('vencida vuelve: match precio|intervalo', r.data.accion === 'extendido', r.data);
check('usuario del tenant extendido + baja limpiada', dias(db.usuarios[0].acceso_hasta) === 33 && db.usuarios[0].suscripcion_cancelada_at === null);
check('usuario de OTRO tenant intacto', db.usuarios[1].acceso_hasta === null && db.usuarios[1].renew_url === undefined);
check('no reenvía invitación', invites.length === 0);

console.log('Candados');
reset(CFG);
db.beta_invitados.push({ email: 'lucas@x.com', tenant_slug: 'arete', acceso_hasta: '2027-01-01T00:00:00Z' });
r = await llamar({ email: 'lucas@x.com', plan: 'King Mensual' });
check('otro tenant → conflicto, no se toca', r.data.accion === 'conflicto_tenant' && db.beta_invitados[0].tenant_slug === 'arete' && db.beta_invitados[0].acceso_hasta === '2027-01-01T00:00:00Z');
check('evento conflicto', eventos.some(e => e.evento === 'skool_conflicto_tenant'));
db.beta_invitados.push({ email: 'gratis@x.com', tenant_slug: 'jesus', acceso_hasta: null });
r = await llamar({ email: 'gratis@x.com', plan: 'King Mensual' });
check('acceso permanente NULL no se pisa', r.data.accion === 'ya_permanente' && db.beta_invitados[1].acceso_hasta === null);

console.log('dias_default + gracia');
reset({ activo: true, dias_default: 31, gracia_dias: 0, planes: {} });
r = await llamar({ email: 'd@x.com', plan: 'Cualquiera' });
check('dias_default 31 + gracia 0', dias(db.beta_invitados[0].acceso_hasta) === 31);
reset(CFG);
r = await llamar(JSON.stringify({ email: 's@x.com', plan: 'king mensual' }));
check('acepta body como string', r.data.accion === 'alta');

console.log('Helpers');
check('leerPayload Email mayúscula', leerPayload({ Email: 'A@B.com' }).email === 'a@b.com');
check('matchPlan con tilde/espacios', !!matchPlan({ planes: { 'Plan Anual Élite': { dias: 365 } } }, { plan: '  plan  anual elite ' }));

console.log(`\n${pasa} OK · ${falla} fallas`);
process.exit(falla ? 1 : 0);
