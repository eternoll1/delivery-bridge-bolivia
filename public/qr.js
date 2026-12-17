'use strict';
/**
 * ============================================================================
 *  GENERADOR DE CÓDIGOS QR (public/qr.js) — sin dependencias
 * ============================================================================
 *  Dibuja el QR del enlace de Yango (https://yango.go.link/route?...), el mismo
 *  que genera Motoclick, para escanearlo con otro celular si hace falta.
 *  (El celular conectado por USB no lo necesita: el servidor abre el enlace
 *  directo, que es más rápido que escanear.)
 *
 *  Implementa el estándar QR (ISO/IEC 18004) en lo justo para enlaces:
 *   - modo byte (UTF-8), corrección de errores nivel M (~15 %),
 *   - versiones 1 a 20 (hasta 666 bytes: sobra para un enlace),
 *   - elige la máscara con menor penalización, como manda la norma.
 *
 *  Uso: QR.svg(texto, { escala: 4 })  → texto SVG
 *       QR.matriz(texto)              → filas de booleanos (true = negro)
 * ============================================================================
 */
(function (global) {
  // ---------------------------------------------------------------------------
  // 1. TABLAS DEL ESTÁNDAR (nivel M, versiones 1–20)
  // ---------------------------------------------------------------------------

  /** Por versión: [EC por bloque, bloques grupo 1, datos g1, bloques grupo 2, datos g2]. */
  const BLOQUES_M = [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
    [30, 1, 50, 4, 51],
    [22, 6, 36, 2, 37],
    [22, 8, 37, 1, 38],
    [24, 4, 40, 5, 41],
    [24, 5, 41, 5, 42],
    [28, 7, 45, 3, 46],
    [28, 10, 46, 1, 47],
    [26, 9, 43, 4, 44],
    [26, 3, 44, 11, 45],
    [26, 3, 41, 13, 42]
  ];

  /** Centros de los patrones de alineación por versión. */
  const ALINEACION = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54],
    [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
    [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90]
  ];

  /** Bytes de datos que caben en una versión (nivel M). */
  const capacidad = v => {
    const [, b1, d1, b2, d2] = BLOQUES_M[v];
    return b1 * d1 + b2 * d2;
  };

  // ---------------------------------------------------------------------------
  // 2. REED–SOLOMON (corrección de errores) en GF(256), polinomio 0x11D
  // ---------------------------------------------------------------------------

  function mul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }

  /** Polinomio generador de grado n (coeficientes sin el término principal). */
  function divisor(n) {
    const r = new Array(n).fill(0);
    r[n - 1] = 1;
    let raiz = 1;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        r[j] = mul(r[j], raiz);
        if (j + 1 < n) r[j] ^= r[j + 1];
      }
      raiz = mul(raiz, 0x02);
    }
    return r;
  }

  /** Bytes de corrección de un bloque de datos. */
  function resto(datos, div) {
    const r = new Array(div.length).fill(0);
    for (const b of datos) {
      const f = b ^ r.shift();
      r.push(0);
      for (let i = 0; i < r.length; i++) r[i] ^= mul(div[i], f);
    }
    return r;
  }

  // ---------------------------------------------------------------------------
  // 3. CODIFICAR EL TEXTO (modo byte) Y REPARTIRLO EN BLOQUES
  // ---------------------------------------------------------------------------

  function codewords(bytes, v) {
    // Cabecera: modo byte (0100) + longitud (8 bits hasta v9, 16 desde v10) + datos.
    const bits = [];
    const poner = (val, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    poner(0b0100, 4);
    poner(bytes.length, v < 10 ? 8 : 16);
    for (const b of bytes) poner(b, 8);
    // Terminador (hasta 4 ceros), completar el byte y rellenar con 0xEC / 0x11.
    const total = capacidad(v) * 8;
    poner(0, Math.min(4, total - bits.length));
    while (bits.length % 8) bits.push(0);
    for (let pad = 0xec; bits.length < total; pad ^= 0xec ^ 0x11) poner(pad, 8);
    const datos = [];
    for (let i = 0; i < bits.length; i += 8)
      datos.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

    // Partir en bloques, calcular la corrección de cada uno e intercalar.
    const [ec, b1, d1, b2, d2] = BLOQUES_M[v];
    const div = divisor(ec);
    const bloques = [];
    let k = 0;
    for (let i = 0; i < b1 + b2; i++) {
      const largo = i < b1 ? d1 : d2;
      const d = datos.slice(k, k + largo);
      k += largo;
      bloques.push({ d, e: resto(d, div) });
    }
    const salida = [];
    for (let i = 0; i < Math.max(d1, d2); i++)
      for (const b of bloques) if (i < b.d.length) salida.push(b.d[i]);
    for (let i = 0; i < ec; i++) for (const b of bloques) salida.push(b.e[i]);
    return salida;
  }

  // ---------------------------------------------------------------------------
  // 4. DIBUJAR LA MATRIZ
  // ---------------------------------------------------------------------------

  const MASCARAS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x, y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  ];

  function construir(v, datos, mascara) {
    const n = v * 4 + 17;
    const m = Array.from({ length: n }, () => new Array(n).fill(false));
    const fija = Array.from({ length: n }, () => new Array(n).fill(false)); // no son datos
    const set = (x, y, oscuro) => {
      m[y][x] = oscuro;
      fija[y][x] = true;
    };

    // Patrones de tiempo (líneas alternadas en fila y columna 6).
    for (let i = 0; i < n; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    // Tres cuadros de las esquinas (con su borde blanco).
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]])
      for (let dy = -4; dy <= 4; dy++)
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx,
            y = cy + dy;
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < n && y >= 0 && y < n) set(x, y, d !== 2 && d !== 4);
        }
    // Patrones de alineación (todos menos los que chocan con las esquinas).
    const pos = ALINEACION[v];
    for (const ay of pos)
      for (const ax of pos) {
        const esquina =
          (ax === 6 && ay === 6) || (ax === 6 && ay === pos.at(-1)) || (ax === pos.at(-1) && ay === 6);
        if (esquina) continue;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }

    // Información de formato (nivel M = 00) + máscara, con su BCH.
    const formato = (0 << 3) | mascara;
    let r = formato;
    for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    const fb = ((formato << 10) | r) ^ 0x5412;
    const bit = (val, i) => ((val >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(fb, i));
    set(8, 7, bit(fb, 6));
    set(8, 8, bit(fb, 7));
    set(7, 8, bit(fb, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(fb, i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(fb, i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(fb, i));
    set(8, n - 8, true); // módulo oscuro fijo

    // Información de versión (desde la versión 7).
    if (v >= 7) {
      let rv = v;
      for (let i = 0; i < 12; i++) rv = (rv << 1) ^ ((rv >>> 11) * 0x1f25);
      const vb = (v << 12) | rv;
      for (let i = 0; i < 18; i++) {
        const a = n - 11 + (i % 3),
          b = Math.floor(i / 3);
        set(a, b, bit(vb, i));
        set(b, a, bit(vb, i));
      }
    }

    // Datos en zigzag, de abajo a la derecha, columnas de dos en dos.
    let i = 0;
    for (let der = n - 1; der >= 1; der -= 2) {
      if (der === 6) der = 5; // saltar la columna de tiempo
      for (let vert = 0; vert < n; vert++)
        for (let j = 0; j < 2; j++) {
          const x = der - j;
          const subiendo = ((der + 1) & 2) === 0;
          const y = subiendo ? n - 1 - vert : vert;
          if (fija[y][x]) continue;
          let oscuro = false;
          if (i < datos.length * 8) oscuro = bit(datos[i >>> 3], 7 - (i & 7));
          i++;
          m[y][x] = oscuro !== MASCARAS[mascara](x, y); // aplicar máscara
        }
    }
    return m;
  }

  // ---------------------------------------------------------------------------
  // 5. ELEGIR LA MEJOR MÁSCARA (penalización de la norma)
  // ---------------------------------------------------------------------------

  function penalizacion(m) {
    const n = m.length;
    let p = 0,
      oscuros = 0;
    const lineas = [];
    for (let a = 0; a < n; a++) {
      lineas.push(m[a]);
      lineas.push(m.map(fila => fila[a]));
    }
    for (const l of lineas) {
      // Regla 1: 5 o más módulos seguidos del mismo color.
      let corrida = 1;
      for (let i = 1; i <= n; i++) {
        if (i < n && l[i] === l[i - 1]) corrida++;
        else {
          if (corrida >= 5) p += corrida - 2;
          corrida = 1;
        }
      }
      // Regla 3: patrón parecido a los cuadros de las esquinas.
      const s = l.map(b => (b ? '1' : '0')).join('');
      for (const pat of ['10111010000', '00001011101'])
        for (let k = s.indexOf(pat); k >= 0; k = s.indexOf(pat, k + 1)) p += 40;
    }
    // Regla 2: bloques de 2×2 del mismo color.
    for (let y = 0; y < n - 1; y++)
      for (let x = 0; x < n - 1; x++) {
        const c = m[y][x];
        if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3;
      }
    // Regla 4: equilibrio entre negro y blanco.
    for (const fila of m) for (const b of fila) if (b) oscuros++;
    const total = n * n;
    p += Math.max(0, Math.ceil(Math.abs(oscuros * 20 - total * 10) / total) - 1) * 10;
    return p;
  }

  // ---------------------------------------------------------------------------
  // 6. API PÚBLICA
  // ---------------------------------------------------------------------------

  /** Matriz del QR (filas de booleanos, true = negro). */
  function matriz(texto) {
    const bytes = Array.from(new TextEncoder().encode(String(texto)));
    let v = 1;
    // +3 bytes de margen para la cabecera (modo + longitud).
    while (v <= 20 && capacidad(v) < bytes.length + (v < 10 ? 2 : 3)) v++;
    if (v > 20) throw new Error('Texto demasiado largo para el QR.');
    const datos = codewords(bytes, v);
    let mejor = null,
      menor = Infinity;
    for (let k = 0; k < 8; k++) {
      const m = construir(v, datos, k);
      const p = penalizacion(m);
      if (p < menor) [mejor, menor] = [m, p];
    }
    return mejor;
  }

  /** Dibujo SVG con margen blanco de 4 módulos. */
  function svg(texto, { escala = 4 } = {}) {
    const m = matriz(texto);
    const n = m.length + 8;
    let d = '';
    m.forEach((fila, y) =>
      fila.forEach((b, x) => {
        if (b) d += `M${x + 4} ${y + 4}h1v1h-1z`;
      })
    );
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * escala}" ` +
      `height="${n * escala}" shape-rendering="crispEdges" role="img" aria-label="Código QR">` +
      `<rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
    );
  }

  const api = { matriz, svg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; // pruebas en Node
  else global.QR = api;
})(typeof window !== 'undefined' ? window : globalThis);
