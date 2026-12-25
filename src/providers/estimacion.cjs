'use strict';
/**
 * ============================================================================
 *  ESTIMACIÓN INTERNA (providers/estimacion.cjs)
 * ============================================================================
 *  Calcula un precio APROXIMADO al instante, mientras llegan las tarifas
 *  reales. NO es una tarifa de ningún proveedor: se muestra siempre como
 *  "Estimación interna".
 *
 *  Método: recta de mínimos cuadrados  precio = base + por_km × km
 *  ajustada con las cotizaciones REALES de Yango moto ya guardadas
 *  (distancia del pedido → precio leído en Yango).
 *  Requiere al menos 5 cotizaciones con distancia. Se informa el margen
 *  típico de error (desviación media) y cuántos datos se usaron.
 *  (Horario, demanda y otros factores: pendientes, faltan datos.)
 * ============================================================================
 */

const MIN_POINTS = 5;

/**
 * Ajusta la recta y = a + b·x por mínimos cuadrados.
 * points: [{ km, cents }]. Devuelve { a, b, margin, n } o null si no alcanza.
 */
function fit(points) {
  const n = points.length;
  if (n < MIN_POINTS) return null;
  const mx = points.reduce((s, p) => s + p.km, 0) / n;
  const my = points.reduce((s, p) => s + p.cents, 0) / n;
  const sxx = points.reduce((s, p) => s + (p.km - mx) ** 2, 0);
  // Si todas las distancias son iguales, no hay pendiente que calcular: usar el promedio.
  const b = sxx > 0 ? points.reduce((s, p) => s + (p.km - mx) * (p.cents - my), 0) / sxx : 0;
  const a = my - b * mx;
  const margin = points.reduce((s, p) => s + Math.abs(p.cents - (a + b * p.km)), 0) / n;
  return { a, b, margin, n };
}

const provider = {
  id: 'estimacion',
  name: 'Estimación interna',
  service: 'Referencia (moto)',
  services: ['moto'], // la estimación se calcula solo con tarifas de moto
  channel: 'local', // no usa el celular: se calcula al instante
  priceType: 'estimado',
  enabled: true,
  canPrepare: false,
  validation: 'Cálculo propio a partir de cotizaciones reales de Yango guardadas. No es una tarifa.',

  /** ctx.history() devuelve [{ km, cents }] con las cotizaciones reales guardadas. */
  async quote(ctx, order) {
    if (order.distance_m == null)
      return { status: 'sin_datos', message: 'El pedido no trae distancia estimada.' };
    const model = fit(ctx.history());
    if (!model)
      return {
        status: 'sin_datos',
        message: `Hacen falta al menos ${MIN_POINTS} cotizaciones reales con distancia.`
      };
    const km = order.distance_m / 1000;
    // Redondeado a bolivianos enteros: no tiene sentido más precisión.
    const cents = Math.max(100, Math.round((model.a + model.b * km) / 100) * 100);
    const margin = Math.round(model.margin / 100);
    return {
      status: 'ok',
      price_cents: cents,
      message: `Según ${model.n} cotizaciones reales de Yango moto · margen típico ±Bs ${margin}`,
      extra: { base_cents: Math.round(model.a), per_km_cents: Math.round(model.b), n: model.n }
    };
  }
};

module.exports = { provider, fit };
