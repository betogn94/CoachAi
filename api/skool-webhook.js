// POST /api/skool-webhook[?tenant=jesus]
// Puerta para las altas que vienen de SKOOL (comunidad paga de King / Daniel).
//
// Skool no tiene webhooks ni API pública: el único aviso oficial es la app de
// Skool en Zapier ("New Paid Member", plan Pro). El Zap reenvía ese aviso acá
// con "Webhooks by Zapier" (POST JSON) y el header x-skool-key.
//
// Qué hace (archivo APARTE de los webhooks de Stripe; no los toca):
//   - alta en beta_invitados del tenant + acceso_hasta = hoy + días del plan +
//     gracia + email de invitación (king.coachaipro.ai, rosado)
//   - si ya era alumna de ESE tenant → extiende el acceso (nunca lo acorta,
//     nunca pisa un acceso permanente NULL) y no reenvía la invitación
//   - si el email es de OTRO coach → no lo mueve, registra evento
//
// Skool NO avisa bajas ni renovaciones: el acceso vence solo al terminar lo
// pagado. Las renovaciones se concilian aparte (export CSV de miembros).
//
// Config (tenants.branding_config.skool_app):
//   { activo: true,
//     planes: { "<nombre del plan/tier/precio, en minúsculas>": { nombre, dias } },
//     dias_default: 30,      // opcional: plan desconocido → estos días (si falta, se ignora)
//     gracia_dias: 3,        // opcional, default 3
//     renew_url: "https://www.skool.com/..." }   // opcional: botón "Renovar" de la app
//
// Candados: secreto SKOOL_WEBHOOK_SECRET (env Vercel), tenants habilitados en
// TENANTS_HABILITADOS, todas las escrituras filtran por tenant.
import crypto from 'node:crypto';
import { sb } from './tower/_db.js';

const APP_URL = 'https://coachaipro.ai';
const TENANTS_HABILITADOS = new Set(['jesus']);   // King
const TENANT_DEFAULT = 'jesus';

function secretoOk(dado, esperado) {
  if (!dado || !esperado) return false;
  const a = Buffer.from(String(dado));
  const b = Buffer.from(String(esperado));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const primero = (obj, claves) => {
  for (const k of claves) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return null;
};

// Lo que manda Zapier lo arma Beto en el Zap: aceptamos varios nombres de campo.
export function leerPayload(body) {
  const b = body && typeof body === 'object' ? body : {};
  const email = (primero(b, ['email', 'Email', 'email_address', 'member_email']) || '').toLowerCase();
  let nombre = primero(b, ['nombre', 'name', 'full_name', 'Name']);
  if (!nombre) {
    const fn = primero(b, ['first_name', 'firstName', 'FirstName']);
    const ln = primero(b, ['last_name', 'lastName', 'LastName']);
    nombre = [fn, ln].filter(Boolean).join(' ') || null;
  }
  const plan = primero(b, ['plan', 'tier', 'Tier', 'producto', 'product', 'membership']);
  const precio = primero(b, ['precio', 'price', 'Price', 'amount']);
  const intervalo = primero(b, ['intervalo', 'interval', 'recurring_interval', 'Recurring Interval', 'billing_interval']);
  return { email, nombre, plan, precio, intervalo };
}

// Busca el plan en el mapa probando, en orden: plan, "plan|intervalo", precio,
// "precio|intervalo", intervalo. Devuelve { cfg, clave } o null.
export function matchPlan(skoolApp, p) {
  const mapa = {};
  for (const [k, v] of Object.entries(skoolApp?.planes || {})) mapa[norm(k)] = v;
  const cands = [
    p.plan && p.intervalo ? `${p.plan}|${p.intervalo}` : null,
    p.plan,
    p.precio && p.intervalo ? `${p.precio}|${p.intervalo}` : null,
    p.precio,
    p.intervalo,
  ].filter(Boolean).map(norm);
  for (const c of cands) {
    const cfg = mapa[c];
    if (cfg && Number(cfg.dias) > 0) return { cfg, clave: c };
  }
  const d = Number(skoolApp?.dias_default);
  if (d > 0) return { cfg: { nombre: p.plan || 'Skool', dias: d }, clave: 'dias_default' };
  return null;
}

export function calcularHasta(dias, graciaDias, ahoraMs = Date.now()) {
  const g = Number.isFinite(Number(graciaDias)) && Number(graciaDias) >= 0 ? Number(graciaDias) : 3;
  return new Date(ahoraMs + (Number(dias) + g) * 86400000).toISOString();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }
  const esperado = process.env.SKOOL_WEBHOOK_SECRET;
  if (!esperado) {
    console.error('[skool] falta SKOOL_WEBHOOK_SECRET');
    return res.status(500).json({ error: 'skool_not_configured' });
  }
  if (!secretoOk(req.headers['x-skool-key'], esperado)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const slug = String(req.query?.tenant || TENANT_DEFAULT).toLowerCase();
  if (!TENANTS_HABILITADOS.has(slug)) return res.status(404).json({ error: 'unknown_tenant' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const p = leerPayload(body);

  try {
    const tRows = await sb(`/tenants?slug=eq.${encodeURIComponent(slug)}&select=id,slug,branding_config&limit=1`);
    const tenant = tRows?.[0];
    if (!tenant) throw new Error('tenant no encontrado: ' + slug);
    const ctx = { slug, tenant };
    const cfgApp = tenant.branding_config?.skool_app || null;

    if (!p.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) {
      await evento(ctx, 'sin_email', { payload_claves: Object.keys(body || {}) });
      return res.status(200).json({ ok: false, motivo: 'sin_email' });
    }
    if (!cfgApp || cfgApp.activo !== true) {
      // Queda registrado con el email para darla de alta a mano si hace falta.
      await evento(ctx, 'ignorado', { motivo: 'sin_config', email: p.email, plan: p.plan, precio: p.precio, intervalo: p.intervalo });
      return res.status(200).json({ ok: false, motivo: 'sin_config' });
    }
    const m = matchPlan(cfgApp, p);
    if (!m) {
      await evento(ctx, 'ignorado', { motivo: 'plan_desconocido', email: p.email, plan: p.plan, precio: p.precio, intervalo: p.intervalo });
      return res.status(200).json({ ok: false, motivo: 'plan_desconocido' });
    }
    const r = await darAlta(ctx, cfgApp, p, m);
    return res.status(200).json({ ok: true, ...r });
  } catch (err) {
    console.error('[skool] error', err?.message || err);
    return res.status(500).json({ error: 'processing_error' }); // Zapier marca el error; todo es idempotente
  }
}

async function evento(ctx, nombre, meta) {
  try {
    await sb('/beta_eventos', { method: 'POST', body: { evento: 'skool_' + nombre, meta: { tenant: ctx.slug, ...meta } }, prefer: 'return=minimal' });
  } catch (e) { /* telemetría best-effort */ }
}

async function darAlta(ctx, cfgApp, p, m) {
  const e = encodeURIComponent(p.email);
  const t = encodeURIComponent(ctx.slug);
  const prevRows = await sb(`/beta_invitados?email=eq.${e}&select=email,tenant_slug,acceso_hasta&limit=1`);
  const previo = prevRows?.[0] || null;

  if (previo && previo.tenant_slug !== ctx.slug) {
    await evento(ctx, 'conflicto_tenant', { email: p.email, tenant_actual: previo.tenant_slug, plan: m.cfg.nombre });
    return { accion: 'conflicto_tenant' };
  }
  if (previo && previo.acceso_hasta === null) {
    // Acceso permanente (gratis a propósito): no lo convertimos en uno con fecha.
    await evento(ctx, 'ya_permanente', { email: p.email, plan: m.cfg.nombre });
    return { accion: 'ya_permanente' };
  }

  let hasta = calcularHasta(m.cfg.dias, cfgApp.gracia_dias);
  if (previo?.acceso_hasta && Date.parse(previo.acceso_hasta) > Date.parse(hasta)) hasta = previo.acceso_hasta; // nunca acorta

  const extra = { acceso_hasta: hasta, suscripcion_cancelada_at: null };
  if (cfgApp.renew_url) extra.renew_url = String(cfgApp.renew_url);

  if (!previo) {
    await sb('/beta_invitados', {
      method: 'POST',
      body: {
        email: p.email, nombre: p.nombre, tenant_slug: ctx.slug, invitado_por: 'skool',
        notas: `Alta automática vía Skool (${m.cfg.nombre || m.clave})`,
        metodo_king: false,   // método King discontinuado: entra a la app clásica
        ...extra,
      },
      prefer: 'return=minimal',
    });
  } else {
    await sb(`/beta_invitados?email=eq.${e}&tenant_slug=eq.${t}`, { method: 'PATCH', body: extra, prefer: 'return=minimal' });
  }
  // Si ya tiene usuario en la app, también ahí (solo dentro del tenant).
  await sb(`/usuarios?email=eq.${e}&tenant_id=eq.${encodeURIComponent(ctx.tenant.id)}`, { method: 'PATCH', body: extra, prefer: 'return=minimal' });

  await evento(ctx, 'alta', { email: p.email, plan: m.cfg.nombre, clave: m.clave, dias: m.cfg.dias, hasta, nueva: !previo });

  let invitacion = 'no_aplica';
  if (!previo) {
    invitacion = 'enviada';
    try {
      const r = await fetch(`${APP_URL}/api/send-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': process.env.INTERNAL_API_KEY || '' },
        body: JSON.stringify({ email: p.email, nombre: p.nombre, tenantSlug: ctx.slug, invitadoPor: 'skool' }),
      });
      if (!r.ok) { invitacion = 'fallo_' + r.status; console.error('[skool] send-invite respondió', r.status); }
    } catch (err) { invitacion = 'fallo'; console.error('[skool] invitación:', err?.message); }
    if (invitacion !== 'enviada') await evento(ctx, 'invitacion_fallida', { email: p.email, detalle: invitacion });
  }
  return { accion: previo ? 'extendido' : 'alta', hasta, invitacion };
}
