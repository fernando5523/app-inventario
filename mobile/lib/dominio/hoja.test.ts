import { describe, expect, it } from 'vitest';
import { avance, avanceConjunto, estadoConjunto, finalizar, puedeEditar, puedeFinalizar, textoConfirmarFinalizar } from './hoja';
import type { Conteo, EstadoHoja, HojaConteo, Producto } from './tipos';

function producto(id: number): Producto {
  return {
    id,
    codigo: String(id).padStart(4, '0'),
    codigoBarras: `775000${id}`,
    descripcion: `Producto ${id}`,
    empaques: [{ nombre: 'Caja', factor: 12 }],
  };
}

function conteoDe(productoId: number): Conteo {
  return {
    productoId,
    empaques: [{ empaqueNombre: 'Caja', cantidad: 1 }],
    sueltas: 0,
    confirmadoPorEscaner: false,
    contadoEn: '2026-09-01T10:00:00.000Z',
  };
}

function hoja(parciales: Partial<HojaConteo> = {}): HojaConteo {
  return {
    id: 1,
    inventarioId: 1,
    numero: '002',
    zona: 'Abarrotes',
    gondola: 'A2',
    tamano: 50,
    estado: 'pendiente',
    sync: 'local',
    asignados: [],
    productos: [],
    conteos: [],
    ...parciales,
  };
}

describe('avance', () => {
  it('cuenta productos distintos contados sobre el total', () => {
    const h = hoja({
      productos: [producto(1), producto(2), producto(3), producto(4), producto(5)],
      conteos: [conteoDe(1), conteoDe(2), conteoDe(3)],
    });
    expect(avance(h)).toEqual({ contados: 3, total: 5, porcentaje: 60, sinConteo: 2 });
  });

  it('hoja vacia (sin productos): 0/0, porcentaje 0 y no NaN', () => {
    const h = hoja({ productos: [], conteos: [] });
    expect(avance(h)).toEqual({ contados: 0, total: 0, porcentaje: 0, sinConteo: 0 });
  });

  it('no cuenta dos veces un conteo repetido para el mismo producto (correccion, no duplicado)', () => {
    const h = hoja({
      productos: [producto(1), producto(2)],
      conteos: [conteoDe(1), { ...conteoDe(1), empaques: [{ empaqueNombre: 'Caja', cantidad: 2 }] }],
    });
    expect(avance(h)).toEqual({ contados: 1, total: 2, porcentaje: 50, sinConteo: 1 });
  });

  it('redondea el porcentaje cuando la division no es exacta', () => {
    const h = hoja({
      productos: [producto(1), producto(2), producto(3)],
      conteos: [conteoDe(1)],
    });
    // 1/3 = 33.33...
    expect(avance(h).porcentaje).toBe(33);
  });
});

describe('avance: sinConteo (con lo que el Coordinador valida antes de cerrar)', () => {
  it('sin ningun conteo: faltan todos', () => {
    const h = hoja({ productos: [producto(1), producto(2), producto(3)], conteos: [] });
    expect(avance(h).sinConteo).toBe(3);
  });

  it('todo contado: cero (y por eso la tarjeta no muestra el aviso)', () => {
    const h = hoja({ productos: [producto(1), producto(2)], conteos: [conteoDe(1), conteoDe(2)] });
    expect(avance(h).sinConteo).toBe(0);
  });

  it('un conteo de un producto que NO esta en la hoja no baja el faltante ni lo vuelve negativo', () => {
    // Pasa de verdad: una hoja reconstruida de SQLite con conteos de la
    // ronda anterior en el mismo cache. Sin la interseccion contra los
    // productos de la hoja, esto daba contados: 2 sobre total: 1 -> -1.
    const h = hoja({ productos: [producto(1)], conteos: [conteoDe(1), conteoDe(99)] });
    expect(avance(h)).toEqual({ contados: 1, total: 1, porcentaje: 100, sinConteo: 0 });
  });

  it('solo conteos huerfanos: no cuenta ninguno como contado', () => {
    const h = hoja({ productos: [producto(1), producto(2)], conteos: [conteoDe(98), conteoDe(99)] });
    expect(avance(h)).toEqual({ contados: 0, total: 2, porcentaje: 0, sinConteo: 2 });
  });
});

describe('puedeEditar', () => {
  it.each<[EstadoHoja, boolean]>([
    ['pendiente', true],
    ['en-proceso', true],
    ['finalizada', false],
  ])('estado %s -> puedeEditar %s', (estado, esperado) => {
    expect(puedeEditar(hoja({ estado }))).toBe(esperado);
  });
});

describe('puedeFinalizar', () => {
  it('pendiente sin nada contado: SÍ puede finalizar (regla 2026-12-16), los 2 faltan', () => {
    const h = hoja({ estado: 'pendiente', productos: [producto(1), producto(2)], conteos: [] });
    expect(puedeFinalizar(h)).toEqual({ puede: true, faltantes: 2 });
  });

  it('en-proceso con algunos contados: SÍ puede finalizar, informa cuántos faltan', () => {
    const h = hoja({
      estado: 'en-proceso',
      productos: [producto(1), producto(2), producto(3)],
      conteos: [conteoDe(1)],
    });
    expect(puedeFinalizar(h)).toEqual({ puede: true, faltantes: 2 });
  });

  it('ya finalizada con faltantes: no puede finalizar de nuevo (punto de no retorno)', () => {
    const h = hoja({ estado: 'finalizada', productos: [producto(1), producto(2)], conteos: [conteoDe(1)] });
    expect(puedeFinalizar(h)).toEqual({ puede: false, faltantes: 1 });
  });

  it('completa: puede finalizar (todos con valor, incluso los tecleados en 0)', () => {
    const h = hoja({
      estado: 'en-proceso',
      productos: [producto(1), producto(2)],
      conteos: [conteoDe(1), conteoDe(2)],
    });
    expect(puedeFinalizar(h)).toEqual({ puede: true, faltantes: 0 });
  });

  it('ya finalizada: no puede finalizar de nuevo (punto de no retorno)', () => {
    const h = hoja({
      estado: 'finalizada',
      productos: [producto(1), producto(2)],
      conteos: [conteoDe(1), conteoDe(2)],
    });
    expect(puedeFinalizar(h)).toEqual({ puede: false, faltantes: 0 });
  });
});

describe('textoConfirmarFinalizar', () => {
  it('hoja completa: el texto de siempre', () => {
    expect(textoConfirmarFinalizar(20, 0)).toBe('Los 20 ítems de esta hoja están contados.');
    expect(textoConfirmarFinalizar(1, 0)).toBe('El único ítem de esta hoja está contado.');
  });

  it('con faltantes: dice cuántos y que pasan al reconteo sin ponerse en 0', () => {
    expect(textoConfirmarFinalizar(20, 3)).toBe('Faltan contar 3 productos de esta hoja. No se ponen en 0: quedan sin contar y pasan al reconteo.');
  });

  it('un solo faltante: singular', () => {
    expect(textoConfirmarFinalizar(20, 1)).toBe('Falta contar 1 producto de esta hoja. No se pone en 0: queda sin contar y pasa al reconteo.');
  });
});

describe('estadoConjunto', () => {
  it('sin hojas: "sin-hojas" (el paso ni arrancó, no es "pendiente")', () => {
    expect(estadoConjunto([])).toBe('sin-hojas');
  });

  it('todas pendientes: "pendiente"', () => {
    expect(estadoConjunto([hoja({ estado: 'pendiente' }), hoja({ estado: 'pendiente' })])).toBe('pendiente');
  });

  it('todas finalizadas: "finalizada"', () => {
    expect(estadoConjunto([hoja({ estado: 'finalizada' }), hoja({ estado: 'finalizada' })])).toBe('finalizada');
  });

  it('una sola sin terminar mantiene el conjunto "en-proceso", aunque el resto ya cerró', () => {
    const hojas = [hoja({ estado: 'finalizada' }), hoja({ estado: 'finalizada' }), hoja({ estado: 'en-proceso' })];
    expect(estadoConjunto(hojas)).toBe('en-proceso');
  });

  it('mezcla de pendiente y finalizada (sin ninguna en-proceso todavia) tambien es "en-proceso"', () => {
    expect(estadoConjunto([hoja({ estado: 'pendiente' }), hoja({ estado: 'finalizada' })])).toBe('en-proceso');
  });
});

describe('avanceConjunto', () => {
  it('suma contados/total de items y cuenta hojas finalizadas sobre el total de hojas', () => {
    const hojas = [
      hoja({ estado: 'finalizada', productos: [producto(1), producto(2)], conteos: [conteoDe(1), conteoDe(2)] }),
      hoja({ estado: 'en-proceso', productos: [producto(3), producto(4), producto(5)], conteos: [conteoDe(3)] }),
    ];
    expect(avanceConjunto(hojas)).toEqual({ hojasFinalizadas: 1, totalHojas: 2, itemsContados: 3, totalItems: 5 });
  });

  it('sin hojas: todo en cero, no NaN', () => {
    expect(avanceConjunto([])).toEqual({ hojasFinalizadas: 0, totalHojas: 0, itemsContados: 0, totalItems: 0 });
  });
});

describe('finalizar', () => {
  it('pendiente -> finalizada, sin mutar la hoja original', () => {
    const original = hoja({ estado: 'pendiente' });
    const resultado = finalizar(original);
    expect(resultado.estado).toBe('finalizada');
    expect(original.estado).toBe('pendiente');
    expect(resultado).not.toBe(original);
  });

  it('en-proceso -> finalizada', () => {
    const resultado = finalizar(hoja({ estado: 'en-proceso' }));
    expect(resultado.estado).toBe('finalizada');
  });

  it('nunca al reves: finalizar una hoja ya finalizada lanza error en vez de "reabrirla"', () => {
    const yaFinalizada = hoja({ estado: 'finalizada' });
    expect(() => finalizar(yaFinalizada)).toThrow();
  });

  it('una vez finalizada, la hoja resultante ya no se puede editar (no hay vuelta atras)', () => {
    const resultado = finalizar(hoja({ estado: 'en-proceso' }));
    expect(puedeEditar(resultado)).toBe(false);
  });

  it('conserva el resto de los datos de la hoja intactos', () => {
    const original = hoja({ estado: 'pendiente', numero: '007', zona: 'Lacteos' });
    const resultado = finalizar(original);
    expect(resultado.numero).toBe('007');
    expect(resultado.zona).toBe('Lacteos');
  });
});
