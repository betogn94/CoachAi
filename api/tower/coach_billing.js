// GET /api/tower/coach_billing            → tenants con trato por alumno (branding_config.facturacion_coach)
// GET /api/tower/coach_billing?tenant=slug → alumnos facturables por mes + total a cobrarle al coach
//
// Las ventas del coach NO van a tower_revenue (eso es el MRR propio): acá se mira
// beta_invitados + usuarios + beta_eventos stripe_coach_* del tenant.
// Regla y exclusiones: ver _coach_billing_math.js.

import { withAuth } from './_auth.js';
import { sb } from './_db.js';
import { buildCoachBilling } from './_coach_billing_math.js';

export default withAuth(async (req, res) => {
  const slug = String(req.query.tenant || '').trim();

  if (!slug) {
    const rows = await sb(`/tenants?select=slug,name,branding_config->facturacion_coach&branding_config->facturacion_coach=not.is.null&order=name`);
    return res.status(200).json({
      ok: true,
      tenants: (rows || []).map(r => ({ slug: r.slug, name: r.name, config: r.facturacion_coach })),
    });
  }

  const tRows = await sb(`/tenants?select=id,slug,name,created_at,branding_config->facturacion_coach&slug=eq.${encodeURIComponent(slug)}&limit=1`);
  const tenant = tRows[0];
  if (!tenant) return res.status(404).json({ ok: false, error: 'tenant_not_found' });
  const cfg = tenant.facturacion_coach || null;
  if (!cfg || !(Number(cfg.usd_por_alumno) > 0)) {
    return res.status(400).json({ ok: false, error: 'sin_trato', detail: 'El tenant no tiene branding_config.facturacion_coach.usd_por_alumno' });
  }

  const enc = encodeURIComponent(slug);
  const [invitados, usuarios, eventos] = await Promise.all([
    sb(`/beta_invitados?select=email,created_at,acceso_hasta,suscripcion_cancelada_at,invitado_por,no_facturable,no_facturable_motivo&tenant_slug=eq.${enc}`),
    sb(`/usuarios?select=email,nombre,role,created_at,acceso_hasta,last_active&tenant_id=eq.${encodeURIComponent(tenant.id)}`),
    sb(`/beta_eventos?select=evento,created_at,meta&evento=like.stripe_coach_*&meta->>tenant=eq.${enc}&order=created_at.asc&limit=5000`),
  ]);

  const data = buildCoachBilling({
    tenant,
    usdPorAlumno: Number(cfg.usd_por_alumno),
    desde: cfg.desde || null,
    invitados, usuarios, eventos,
  });

  return res.status(200).json({
    ok: true,
    tenant: { slug: tenant.slug, name: tenant.name },
    config: cfg,
    ...data,
    generated_at: new Date().toISOString(),
  });
});
