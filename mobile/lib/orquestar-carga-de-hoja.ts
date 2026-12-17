import { faseDeCierre } from './dominio/ajuste-final';
import type { HojaConteo } from './dominio/tipos';
import { ORDINAL } from './dominio/texto-cierre-ronda';
import type { EstadoInventario } from './puertos/repositorios';

/**
 * Orquesta la resolución de "qué hoja le toca ver al Contador ahora mismo"
 * en `app/conteo/contar.tsx` — vive FUERA de la pantalla para poder probarse
 * sin montar React Native, mismo criterio que `ejecutar-ingreso.ts`.
 *
 * HALLAZGO DEL CLIENTE (2026-09-08): tenía abierta la Hoja #001 de la RONDA 2;
 * el Coordinador cerró esa ronda y abrió la 3ra. Al refrescar la ronda activa,
 * la pantalla resolvía el NÚMERO "001" contra la ronda 3 -> terminaba parado
 * en OTRA hoja #001, de otra persona, con los mismos productos a la vista;
 * cada conteo daba 403. Causa: el número de hoja se REPITE en cada ronda, no
 * es identidad.
 *
 * La regla que arregla esto: se navega y se resuelve por `hojaId` (identidad
 * ESTABLE entre rondas), buscando la hoja abierta en `mias()` de la ronda
 * ACTIVA -- que son las hojas de la ronda en curso asignadas a esta persona.
 * Buscar por id ahí enforcea las dos condiciones a la vez: ronda activa Y
 * pertenencia. Si el id ya no está (la ronda se cerró, o se reasignó), la hoja
 * quedó VIEJA: se saca de la vista con un aviso claro, en vez de dejar contar
 * en el vacío.
 *
 * Los conteos locales sin sincronizar NUNCA se tocan acá: esta función solo
 * decide QUÉ MOSTRAR, jamás borra nada (mismo criterio que `asegurarSembrada`
 * en hojas-sqlite.ts, que siempre protege el trabajo del Contador).
 */
export interface AccionesCargaHoja {
  /**
   * `estado` es imprescindible, no un extra: `rondaActiva` es la última ronda
   * que EXISTE (`max(numeroConteo)`), así que sigue siendo un número mientras
   * el Auditor ajusta. Sin el estado, el Contador entraba a "contar" la ronda
   * 3 de un inventario que ya no admite conteos.
   */
  activo: () => Promise<{
    inventarioId: number;
    estado: EstadoInventario;
    rondaActiva: number | null;
    /**
     * Las hojas que tuvo el inventario EN TOTAL. Hace falta para que
     * `faseDeCierre` distinga "todavía no se crearon las hojas" de "se
     * cerraron todas las rondas": las dos llegan con `rondaActiva: null` y
     * son lo contrario una de la otra.
     */
    totalHojas: number;
    /**
     * La ultima ronda CERRADA. Sin esto, una ronda que cerro sin nada que
     * recontar seguia leyendose como abierta y el Contador podia entrar a
     * contarla -- ver `faseDeCierre`.
     */
    ultimaRondaCerrada: number | null;
  } | null>;
  /** Sin red (u otra falla de `activo`): cae al inventario/ronda que ya se descargó localmente alguna vez. */
  inventarioIdSinRed: () => Promise<number | null>;
  rondaActivaSinRed: (inventarioId: number) => Promise<number | null>;
  /** Las hojas de la ronda dada asignadas a esta persona. La resolución por id se hace contra esto. */
  mias: (inventarioId: number, ronda: number) => Promise<HojaConteo[]>;
}

/**
 * Por qué NO hay hoja para mostrar:
 *   'sin-inventario'  no hay inventario/ronda en curso todavía.
 *   'conteo-terminado' HAY inventario abierto, pero ya no hay ninguna ronda
 *                     para contar: cerró la última y el auditor todavía no
 *                     decidió, o ya está haciendo el ajuste final. Es un
 *                     motivo aparte de 'sin-inventario' porque la salida es
 *                     distinta: esperar a que asignen hojas NO va a funcionar
 *                     nunca, y decirle eso a quien cuenta lo deja mirando una
 *                     pantalla que no va a cambiar.
 *   'sin-hoja'        hay ronda, pero a esta persona no le asignaron ninguna.
 *   'hoja-vieja'      la que estaba abierta ya no es de la ronda activa (o se
 *                     reasignó): se saca de la vista con un aviso.
 *   'error'           `mias()` reventó (backend caído/timeout) DESPUÉS de que
 *                     `activo()` resolvió bien -- bug real (2026-09-10): sin
 *                     este motivo, la excepción escapaba sin control y dejaba
 *                     la pantalla de Contar con el spinner girando para siempre.
 */
export type MotivoSinHoja = 'sin-inventario' | 'conteo-terminado' | 'sin-hoja' | 'hoja-vieja' | 'error';

export interface EstadoCargaHoja {
  inventarioId: number | null;
  ronda: number | null;
  /** La hoja resuelta, por ID (identidad estable). null si no hay ninguna válida. */
  hojaId: number | null;
  hoja: HojaConteo | null;
  motivo: MotivoSinHoja | null;
  /** La ronda en la que estaba la hoja que quedó vieja — para el texto del aviso. */
  rondaVieja: number | null;
}

/** La hoja que le toca ver a quien entra sin una elegida: la que está en proceso, o si no, la primera con catálogo cargado. */
function elegirHoja(hojas: HojaConteo[]): HojaConteo | null {
  return (
    hojas.find((h) => h.estado === 'en-proceso' && h.productos.length > 0) ??
    hojas.find((h) => h.productos.length > 0) ??
    null
  );
}

/**
 * Qué hoja tiene que cargar Contar: la que llega en la RUTA (elegida en Mis
 * hojas) si viene, y si no la que ya tenía abierta.
 *
 * No alcanza con la del estado: al volver a Contar desde Mis hojas, la recarga
 * del foco corre en el mismo render que trae el `hojaId` nuevo en la ruta,
 * antes de que el efecto lo pase al estado. Con solo el estado cargaba la
 * hoja anterior y la volvía a fijar encima de la elegida: tocar la #007 abría
 * la #001 (teléfono, 2026-12-16).
 */
export function hojaAPedir(hojaIdDeLaRuta: string | undefined, hojaIdActivo: number | null): number | null {
  return hojaIdDeLaRuta ? Number(hojaIdDeLaRuta) : hojaIdActivo;
}

/**
 * El aviso cuando la hoja abierta quedó vieja. Si cambió la ronda, dice de cuál
 * era y a cuál volver; si es la misma ronda (se reasignó a otra persona), lo
 * dice sin inventar un cierre de ronda que no pasó.
 */
export function textoHojaVieja(rondaVieja: number | null, rondaActiva: number): string {
  if (rondaVieja !== null && rondaVieja !== rondaActiva) {
    return `Esta hoja es del ${ORDINAL[rondaVieja]} conteo, que ya cerró. Vuelve a Mis hojas para tomar una del ${ORDINAL[rondaActiva]}.`;
  }
  return 'Esta hoja ya no está asignada a ti. Vuelve a Mis hojas para ver las que te tocan ahora.';
}

export async function cargarHojaActiva(
  estadoActual: { ronda: number | null; hojaId: number | null },
  acciones: AccionesCargaHoja,
): Promise<EstadoCargaHoja> {
  let inventarioId: number | null;
  let ronda: number | null;
  /** `true` = el inventario está abierto pero ya no se cuenta (ajuste del auditor, o cerrado). */
  let yaNoSeCuenta = false;
  try {
    const activo = await acciones.activo();
    inventarioId = activo?.inventarioId ?? null;
    ronda = activo?.rondaActiva ?? null;
    // La FASE, no la ronda: durante el ajuste `rondaActiva` sigue trayendo la
    // última ronda que existe, y contarla otra vez daría 403 en cada ítem.
    yaNoSeCuenta = activo !== null && faseDeCierre(activo.estado, activo.rondaActiva, activo.totalHojas, activo.ultimaRondaCerrada) !== 'contando';
  } catch {
    // Sin red (u otra falla): no hay forma de preguntarle al servidor cuál es
    // la ronda activa, pero el avance de hoy puede estar completo en SQLite —
    // se sigue con eso en vez de dejar la pantalla colgada.
    inventarioId = await acciones.inventarioIdSinRed();
    ronda = inventarioId ? await acciones.rondaActivaSinRed(inventarioId) : null;
  }

  if (!inventarioId) {
    return { inventarioId, ronda, hojaId: null, hoja: null, motivo: 'sin-inventario', rondaVieja: estadoActual.ronda };
  }
  // HAY inventario pero NO hay ronda abierta: el conteo terminó y lo que sigue
  // lo decide el auditor. Antes caía en 'sin-inventario' junto con "todavía no
  // armaron nada", y las dos situaciones daban el mismo mensaje pese a tener
  // salidas opuestas -- en una hay que esperar que asignen hojas, en la otra
  // esperar es inútil porque ya no se cuenta más.
  if (ronda === null || yaNoSeCuenta) {
    return { inventarioId, ronda, hojaId: null, hoja: null, motivo: 'conteo-terminado', rondaVieja: estadoActual.ronda };
  }

  // Se resuelve SIEMPRE contra `mias()` de la ronda ACTIVA. El número de hoja
  // no sirve para resolver: se repite en cada ronda. El id, sí.
  //
  // A DIFERENCIA de `activo()` arriba, acá no hay a qué caer sin red -- si
  // revienta, se devuelve el motivo 'error' en vez de dejar la excepción
  // escapar (bug real 2026-09-10: sin este catch, un backend caído colgaba
  // la pantalla de Contar para siempre, sin ni un mensaje).
  let mias: HojaConteo[];
  try {
    mias = await acciones.mias(inventarioId, ronda);
  } catch {
    return { inventarioId, ronda, hojaId: null, hoja: null, motivo: 'error', rondaVieja: null };
  }

  if (estadoActual.hojaId !== null) {
    const abierta = mias.find((h) => h.id === estadoActual.hojaId);
    if (abierta) {
      return { inventarioId, ronda, hojaId: abierta.id, hoja: abierta, motivo: null, rondaVieja: null };
    }
    // La hoja abierta ya no está entre las de la ronda activa asignadas a la
    // persona: quedó vieja. Se saca de la vista con aviso (cada conteo sobre
    // ella daría 403).
    return { inventarioId, ronda, hojaId: null, hoja: null, motivo: 'hoja-vieja', rondaVieja: estadoActual.ronda };
  }

  // Entró sin una hoja elegida (por el tab): se elige la que le corresponde.
  const elegida = elegirHoja(mias);
  if (!elegida) {
    return { inventarioId, ronda, hojaId: null, hoja: null, motivo: 'sin-hoja', rondaVieja: null };
  }
  return { inventarioId, ronda, hojaId: elegida.id, hoja: elegida, motivo: null, rondaVieja: null };
}
