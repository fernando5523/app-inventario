/**
 * Catalogo de Dynamics mapeado a NUESTRO dominio (Producto/Empaque, ver
 * mobile/lib/dominio/tipos.ts) y el snapshot que consume el paso 1 del
 * wizard del Coordinador (RepositorioInventario.traerSnapshot).
 *
 * SOLO LECTURA: esta funcion nunca escribe de vuelta a Dynamics. El unico
 * lado que persiste algo es Postgres, del lado de aca.
 */

import { Prisma, type ClaseItem } from '@prisma/client';
import { mensajeSinAlmacen } from '../tiendas/tiendas.almacen';
import { factorDesdeSimbolo } from '../../dominio/empaque';
import { prisma } from '../../config/database';
import { d365AuthService } from './d365-auth.service';
import {
  CLAVE_ALMACENES,
  filtrar as filtrarHabilitados,
  parsear as parsearAlmacenes,
} from './d365.almacenes-inventario';
import { registrarAuditoria } from '../../shared/auditoria';
import { Conflicto, ErrorHttp } from '../../shared/errores';
import { d365EntityService } from './d365-entity.service';
import * as progreso from './d365.progreso';
import type {
  CatalogoItemDto,
  D365ProductBarcode,
  D365ProductTranslation,
  D365ReleasedProduct,
  D365CategoriaItem,
  D365ResponsableItem,
  D365Almacen,
  D365PrecioVenta,
  D365StockAlmacen,
  D365UnitConversion,
  EmpaqueDto,
} from './d365.types';

export type ModoCatalogo = 'real' | 'ejemplo';

/**
 * Los dos universos del inventario (ver d365.schema.ts para la decision del
 * cliente). No es una preferencia de configuracion: cambia QUE se cuenta.
 */
export type TipoInventario = 'mensual' | 'anual';

// ---------------------------------------------------------------------------
// Mapeo (puro, sin red ni DB -- ver d365-catalogo.test.ts)
// ---------------------------------------------------------------------------

function agruparPor<T>(filas: T[], clave: (fila: T) => string): Map<string, T[]> {
  const mapa = new Map<string, T[]>();
  for (const fila of filas) {
    const k = clave(fila);
    const existentes = mapa.get(k) ?? [];
    existentes.push(fila);
    mapa.set(k, existentes);
  }
  return mapa;
}

/** Agrupa los codigos de barra de ProductBarcodesV2 por ItemNumber. */
export function agruparBarcodesPorItem(barcodes: D365ProductBarcode[]): Map<string, D365ProductBarcode[]> {
  return agruparPor(barcodes, (b) => b.ItemNumber);
}

/**
 * El NOMBRE LARGO de cada producto: `ProductTranslations.ProductName`, el
 * "Nombre del producto" de Dynamics. Si hay varios idiomas gana el español
 * (`es`, `es-PE`...); si no hay ninguno en español, el primero que tenga
 * nombre. Un producto sin nombre en ninguna fila NO entra al mapa: quien
 * llama cae al SearchName y lo cuenta (ver `codigosSinNombreLargo`).
 */
export function nombresLargosPorProducto(traducciones: D365ProductTranslation[]): Map<string, string> {
  const esEspanol = (t: D365ProductTranslation) => (t.LanguageId ?? '').trim().toLowerCase().startsWith('es');
  const nombres = new Map<string, string>();
  // sort estable: entre filas del mismo grupo se respeta el orden de Dynamics.
  for (const t of [...traducciones].sort((a, b) => Number(esEspanol(b)) - Number(esEspanol(a)))) {
    const nombre = t.ProductName?.trim();
    if (nombre && !nombres.has(t.ProductNumber)) nombres.set(t.ProductNumber, nombre);
  }
  return nombres;
}

/** Los codigos que quedaron con el SearchName porque Dynamics no les tiene nombre largo. */
export function codigosSinNombreLargo(catalogo: { codigo: string }[], nombres: Map<string, string>): string[] {
  return catalogo.filter((item) => !nombres.has(item.codigo)).map((item) => item.codigo);
}

/** Agrupa las conversiones de unidad de ProductSpecificUnitOfMeasureConversions por ProductNumber. */
export function agruparConversionesPorProducto(conversiones: D365UnitConversion[]): Map<string, D365UnitConversion[]> {
  return agruparPor(conversiones, (c) => c.ProductNumber);
}

/**
 * El/los empaque/s de un producto salen de
 * ProductSpecificUnitOfMeasureConversions, NO de
 * ProductBarcodesV2.ProductQuantity (que en este tenant siempre es 0 -- ver
 * el comentario largo en d365.types.ts#D365ProductBarcode). Una fila con
 * Factor=1 es solo la equivalencia entre "U" y "U." (misma unidad, distinta
 * grafia) y no cuenta como empaque; el resto (Factor != 1) son empaques
 * alternos de verdad, ej. `{FromUnitSymbol:'Emp.12', Factor:12}`.
 *
 * Nuestro dominio ahora modela VARIOS Empaque por producto (decision del
 * cliente: un mismo item puede venir en Caja x12 Y Pack x6) -- antes se
 * descartaban todos menos el de mayor factor. Se devuelven ordenados de
 * mayor a menor factor: el mas grande (ej. Caja antes que Pack) queda
 * primero, mismo criterio que ya usaba el desempate viejo, ahora aplicado
 * al orden de oferta en vez de a un descarte.
 */
export function elegirEmpaques(conversionesDelProducto: D365UnitConversion[], producto: D365ReleasedProduct): EmpaqueDto[] {
  /**
   * SOLO LAS CONVERSIONES A LA UNIDAD BASE, y este filtro es el arreglo de un
   * bug que costaba plata.
   *
   * Un mismo simbolo tiene VARIAS filas de conversion, una por unidad destino,
   * y antes se guardaba el factor de cualquiera -- ganaba la ultima que
   * apareciera. Caso real del tenant (item 100428, ALTOMAYOCAFEGOURMETI):
   *
   *     Emp.160 -> U       = 160   <- la buena: va a la unidad suelta
   *     Emp.160 -> Emp.16  = 10    <- la que ganaba, por venir despues
   *
   * El catalogo guardaba un empaque llamado "Emp.160" con factor 10: el
   * nombre decia 160 y la cuenta usaba 10. Quien contaba 2 registraba 20
   * unidades en vez de 320 -- un faltante de 300 que nadie se llevo,
   * descontado del sueldo de la gente y SILENCIOSO, porque el numero se ve
   * razonable. Eran 728 de 14.485 productos, medidos contra el tenant.
   *
   * El conteo se hace en unidades SUELTAS, asi que el unico factor que sirve
   * es el que llega a la unidad base. Es exactamente lo que `empaqueDeCompra`
   * ya exigia unas lineas mas abajo -- por eso el de compra estaba bien
   * (980 de 980) y este estaba mal.
   */
  const factoresPorUnidad = new Map<string, number>();
  for (const conversion of conversionesDelProducto) {
    if (!esUnidadBase(conversion.ToUnitSymbol)) continue;
    if (conversion.Factor && conversion.Factor !== 1) {
      factoresPorUnidad.set(conversion.FromUnitSymbol, conversion.Factor);
    }
  }

  /**
   * RESPALDO -- no reemplazo.
   *
   * Cuando D365 tiene una conversion de unidad, ESE numero manda: es un dato
   * explicito del ERP, no una lectura del nombre. Parsear el texto por encima
   * de una conversion seria cambiar un dato duro por una inferencia.
   *
   * Pero 3.728 de 11.835 productos no tienen ninguna conversion cargada, y
   * para esos el unico lugar donde vive el factor es el nombre de la unidad
   * de compra ("Emp.12"). Ahi aplica la regla del cliente
   * (dominio/empaque.ts): sacar el numero, y si no hay, factor 1.
   */
  if (factoresPorUnidad.size === 0) {
    const simbolo = producto.PurchaseUnitSymbol || producto.InventoryUnitSymbol || 'UND';
    // Se parsea EL MISMO simbolo que se usa de nombre. Mirar solo
    // `PurchaseUnitSymbol` daba un empaque llamado "Emp.12" con factor 1
    // cuando el numero venia en `InventoryUnitSymbol` -- visto en datos
    // reales (item 100018): el nombre decia 12 y la cuenta usaba 1.
    const factor = factorDesdeSimbolo(simbolo);
    return [{ nombre: simbolo, factor }];
  }

  return [...factoresPorUnidad.entries()].sort((a, b) => b[1] - a[1]).map(([nombre, factor]) => ({ nombre, factor }));
}

/**
 * "U" y "U." son LA MISMA unidad escrita distinto -- el tenant tiene la
 * conversion U->U. con Factor 1 justamente por eso. Las dos cuentan como
 * unidad base, que es en la que se cuenta en gondola.
 */
function esUnidadBase(simbolo: string): boolean {
  return /^u\.?$/i.test(simbolo.trim());
}

/**
 * EL EMPAQUE DE COMPRA de un producto, en unidades sueltas. El denominador de
 * la regla del faltante por paquete.
 *
 * ---------------------------------------------------------------------------
 * POR QUE EL DE COMPRA Y NO EL DE VENTA
 * ---------------------------------------------------------------------------
 * Gilmer lo dijo tres veces en la reunion 2: "lo que estoy hablando aca es el
 * empaque de compra, que no se base al empaque de venta". Su ejemplo es un
 * chocolate con empaque de compra 540 y display de venta 20: 10 unidades
 * faltantes son media caja de venta -- se le descuenta al trabajador -- o
 * 1/54 de la de compra -- no se le descuenta. Es la diferencia entre cobrarle
 * y no cobrarle a alguien.
 *
 * ---------------------------------------------------------------------------
 * DE DONDE SALE, Y LA TRAMPA DEL MEDIO
 * ---------------------------------------------------------------------------
 * El ERP da el NOMBRE de la unidad de compra en `PurchaseUnitSymbol`
 * ("Emp.12") y el FACTOR en las conversiones. Pero un mismo simbolo tiene
 * VARIAS conversiones, una por unidad destino. Caso real (item 100016):
 *
 *     Emp.48 -> Emp.12   Factor 4
 *     Emp.48 -> U        Factor 48
 *
 * Tomar "la primera que coincida" devuelve 4 -- cuantos Emp.12 entran en un
 * Emp.48 --, no 48. Hay que pedir EXPLICITAMENTE la que va a la unidad base,
 * porque el conteo se hace en unidades sueltas y el umbral compara unidades
 * faltantes contra el tamano del paquete.
 *
 * RESPALDO, el mismo que ya usa `elegirEmpaques`: si no hay conversion a la
 * unidad base, el numero adentro del nombre ("Emp.12" -> 12). Medido contra
 * el tenant real, 1.950 de 2.000 items resuelven por conversion.
 *
 * DEVUELVE NULL cuando no hay ninguna de las dos, y NULL NO ES 1: "no se sabe
 * el tamano del paquete" es distinto de "se compra por unidad". Con 1, la
 * regla del umbral tratara a ese item como suelto y le descontara el faltante
 * entero al personal; con null, quien calcule tiene que decidir que hace.
 */
export function empaqueDeCompra(
  conversionesDelProducto: D365UnitConversion[],
  producto: D365ReleasedProduct,
): { unidades: number; simbolo: string } | null {
  const simbolo = (producto.PurchaseUnitSymbol ?? '').trim();
  if (simbolo === '') return null;

  // Se compra por unidad: el paquete es 1, y eso es un dato, no una falta de
  // dato. Son 457 de los primeros 2.000 items del catalogo real.
  if (esUnidadBase(simbolo)) return { unidades: 1, simbolo };

  const aLaBase = conversionesDelProducto.find(
    (c) => c.FromUnitSymbol === simbolo && esUnidadBase(c.ToUnitSymbol),
  );
  if (aLaBase && Number.isFinite(aLaBase.Factor) && aLaBase.Factor > 0) {
    return { unidades: aLaBase.Factor, simbolo };
  }

  const delNombre = factorDesdeSimbolo(simbolo);
  return delNombre > 1 ? { unidades: delNombre, simbolo } : null;
}

/**
 * COMO SE TRATA EL FALTANTE de este item -- las tres vias del cliente. Pura, y
 * es la unica regla que decide la clase: si algun dia cambia, se toca aca.
 *
 *   empresa  lo absorbe la empresa, no se descuenta a nadie;
 *   paquete  viene en paquete -> le aplica la regla de la media unidad;
 *   unidad   se compra suelto -> no hay paquete contra el cual medir.
 *
 * SIN EMPAQUE (null) DA `unidad`, que es el tratamiento de SIEMPRE: su
 * faltante se descuenta al personal, como venia pasando. No se inventa un
 * paquete que nadie midio, y no se lo manda al cuadro del almacenero por no
 * tener el dato -- eso sacaria plata del descuento sin que nadie lo decida.
 * La columna `empaqueCompra` queda en null al lado, asi que el caso se puede
 * encontrar y revisar.
 */
export function clasificarItem(esEmpresa: boolean, empaqueCompra: number | null): ClaseItem {
  if (esEmpresa) return 'empresa';
  return empaqueCompra !== null && empaqueCompra > 1 ? 'paquete' : 'unidad';
}

/**
 * Un producto de D365 a nuestro Producto (sin `id`/`ubicacion`, que salen
 * de la hoja, no del catalogo).
 *   - codigoBarras (unidad SUELTA) = el barcode marcado
 *     IsDefaultDisplayedBarcode, o el primero que haya (ProductQuantity no
 *     sirve de desempate en este tenant: siempre es 0).
 *   - descripcion = el nombre largo de Dynamics (ProductTranslations, ver
 *     `nombresLargosPorProducto`); solo si no lo tiene, el SearchName de
 *     ReleasedProductsV2. El ProductDescription del codigo de barras ya no
 *     se usa (ver D365ProductBarcode).
 *   - cada empaque.codigoBarras NUNCA se llena: no existe un barcode
 *     especifico por empaque en este tenant (ver D365ProductBarcode) --
 *     queda siempre undefined, a proposito.
 */
/**
 * SOLO SE CUENTA LO QUE ES RESPONSABILIDAD DEL EMPLEADO.
 *
 * `TRU_InventoryManagerPEEntities` es una entidad CUSTOM del tenant de
 * Market Trujillo: por cada item dice quien responde por su faltante.
 * Valores crudos `Employee` / `Company` / `None`.
 *
 * Se descubrio leyendo el desarrollo que el cliente ya usa
 * (D:/Documentos/node/app_inventarioautomatico, sync.service.ts +
 * report.service.ts#buildReportRows): ahi el reporte de conteo descarta
 * todo lo que no sea `Employee`. No es una convencion nuestra -- es la
 * regla que la empresa ya aplica hoy en papel.
 *
 * `ModuleType === 'Invent'` filtra las filas de inventario: la misma
 * entidad guarda responsables de otros modulos.
 */
const RESPONSABLE_EMPLEADO = 'Employee';
const RESPONSABLE_EMPRESA = 'Company';

export function agruparResponsablesPorItem(responsables: D365ResponsableItem[]): Map<string, string> {
  const mapa = new Map<string, string>();
  for (const r of responsables) {
    if (r.ModuleType === 'Invent' && r.ItemId) mapa.set(r.ItemId, r.TRU_InventoryManagerPE);
  }
  return mapa;
}

/**
 * Categoria por ItemNumber, para ordenar las hojas.
 *
 * Se filtra por jerarquia aunque hoy el tenant tenga UNA sola ("Catalogo
 * Ventas"): el dia que alguien cargue "Catalogo Compras", sin este filtro el
 * mismo producto entraria dos veces y se contaria dos veces en gondola. El
 * costo de la linea es cero; el de no tenerla, una jornada de conteo.
 *
 * Ante dos filas de la misma jerarquia para un producto (no pasa hoy: 0/2000
 * en la muestra) gana la primera. Cualquier criterio sirve mientras sea UNO:
 * lo que no puede pasar es que el item aparezca duplicado.
 */
export const JERARQUIA_CATEGORIAS = 'Catalogo Ventas';

export function agruparCategoriasPorItem(categorias: D365CategoriaItem[]): Map<string, string> {
  const mapa = new Map<string, string>();
  for (const c of categorias) {
    if (c.ProductCategoryHierarchyName !== JERARQUIA_CATEGORIAS) continue;
    if (!c.ProductNumber || !c.ProductCategoryName) continue;
    if (!mapa.has(c.ProductNumber)) mapa.set(c.ProductNumber, c.ProductCategoryName);
  }
  return mapa;
}

/**
 * Un item entra al inventario solo si su responsable es el Empleado.
 *
 * Los `Company` no se cuentan (los asume la empresa) y los `None` o sin
 * fila TAMPOCO: sin responsable asignado no hay a quien liquidarle una
 * diferencia, y contar algo que despues nadie puede resolver solo agrega
 * ruido a la auditoria. Mismo criterio que el reporte que el cliente ya usa.
 */
export function seCuenta(responsableCrudo: string | undefined): boolean {
  return responsableCrudo === RESPONSABLE_EMPLEADO;
}

export function esDeLaEmpresa(responsableCrudo: string | undefined): boolean {
  return responsableCrudo === RESPONSABLE_EMPRESA;
}

/**
 * La clasificacion COMPLETA (para persistir en CatalogoItem.responsable), sin
 * colapsar a un booleano: a diferencia de `esDeLaEmpresa`, esta SI distingue
 * `Employee` de `None`/sin fila -- necesario para que el export de
 * diferencias pueda EXCLUIR a los dos del reporte, no solo a `Company`.
 */
export function clasificarResponsable(responsableCrudo: string | undefined): 'empleado' | 'empresa' | null {
  if (responsableCrudo === RESPONSABLE_EMPLEADO) return 'empleado';
  if (responsableCrudo === RESPONSABLE_EMPRESA) return 'empresa';
  return null;
}

/**
 * Stock por item para UN almacen. `WarehousesOnHandV2` devuelve una fila por
 * (item, almacen): filtrando por almacen, cada item aparece una sola vez.
 *
 * Se suman las filas repetidas por las dudas (dimensiones de inventario
 * distintas del mismo item en el mismo almacen): sumar es lo correcto, quedarse
 * con la ultima perderia existencias.
 */
export function agruparStockPorItem(filas: D365StockAlmacen[]): Map<string, number> {
  const mapa = new Map<string, number>();
  for (const fila of filas) {
    if (!fila.ItemNumber) continue;
    const cantidad = typeof fila.OnHandQuantity === 'number' ? fila.OnHandQuantity : 0;
    mapa.set(fila.ItemNumber, (mapa.get(fila.ItemNumber) ?? 0) + cantidad);
  }
  return mapa;
}

/**
 * ---------------------------------------------------------------------------
 * EL STOCK DE UNA LISTA ACOTADA DE CODIGOS -- la descarga por RONDA
 * ---------------------------------------------------------------------------
 * Misma entidad y mismo almacen que el snapshot (`WarehousesOnHandV2`), pero
 * al reves: el snapshot trae el almacen ENTERO (11.863 items) y filtra
 * despues; esto pide POR CODIGO los pocos que arrastra un reconteo -- decenas
 * o cientos. Ver `d365.stock-ronda.service.ts` para por que existe.
 *
 * NO es un segundo cliente de Dynamics: pagina con `d365EntityService`, el
 * mismo que usa el snapshot, con su renovacion de token y su `$count`. Lo
 * unico propio es el `$filter`, que es justamente lo que lo hace barato.
 *
 * POR QUE EN LOTES Y NO UN SOLO `$filter`. La lista viaja en la URL
 * (`ItemNumber eq '101127' or ...`), y una URL no es infinita: IIS corta en
 * ~16 KB y un proxy en el camino puede cortar antes, con un 404 o un 414 que
 * no dice nada de codigos. Con ~25 caracteres por codigo, 80 codigos son
 * ~2 KB de filtro -- margen de sobra y todavia una sola vuelta de red para el
 * caso normal (una ronda de 130 items son 2 lotes).
 */
export const CODIGOS_POR_CONSULTA = 80;

/**
 * Parte una lista en lotes de `porLote`. Pura, para poder probar el borde sin
 * red y sin base. Una lista vacia da CERO lotes, no un lote vacio: un lote
 * vacio armaria un `$filter` con `()` o un INSERT sin filas, y los dos fallan.
 */
export function enLotes<T>(items: readonly T[], porLote: number): T[][] {
  if (porLote <= 0) throw new Error('enLotes: el tamaño de lote tiene que ser positivo.');
  const lotes: T[][] = [];
  for (let i = 0; i < items.length; i += porLote) lotes.push(items.slice(i, i + porLote));
  return lotes;
}

/** Los codigos que entran en UNA consulta a Dynamics. El limite es la URL -- ver arriba. */
export function lotesDeCodigos(codigos: readonly string[], porLote = CODIGOS_POR_CONSULTA): string[][] {
  return enLotes(codigos, porLote);
}

/**
 * CUANTAS FILAS ENTRAN EN UN `createMany`, y el limite no es de Prisma: es de
 * Postgres, que acepta 65.535 PARAMETROS por statement. Una fila de
 * `stock_rondas` son 5 columnas, asi que el techo duro esta en ~13.100 filas --
 * y el catalogo anual real tiene 11.863. O sea que un solo INSERT entra HOY y
 * revienta el dia que el catalogo crezca un 10%, con un error de Postgres que no
 * nombra ni la tabla ni el snapshot.
 *
 * 5.000 deja el statement en 25.000 parametros (tres INSERT para el anual
 * completo) y saca el problema de la lista de cosas que pueden pasar. Los lotes
 * van TODOS en la misma `$transaction`, asi que partirlos no parte la atomicidad.
 */
export const FILAS_POR_INSERT = 5000;

/** Los lotes de un `createMany`. El limite es el de parametros de Postgres -- ver arriba. */
export function lotesDeFilas<T>(filas: readonly T[], porLote = FILAS_POR_INSERT): T[][] {
  return enLotes(filas, porLote);
}

/**
 * Escapa un literal de texto de OData: la comilla simple se duplica.
 *
 * Los ItemNumber del tenant son numericos ("101127"), asi que hoy esto no
 * cambia ninguna consulta. Va igual y no "por si acaso": el codigo entra por
 * la URL de un endpoint HTTP -- sale de la base, pero la base se llena con lo
 * que trae Dynamics -- y un apostrofo sin escapar no da un error, CIERRA el
 * literal y el resto del codigo pasa a ser sintaxis del filtro. Eso no falla:
 * devuelve otras filas, o todas, y el stock de un reconteo queda mal sin que
 * nadie vea un error.
 */
export function comillarLiteralOData(valor: string): string {
  return `'${valor.replace(/'/g, "''")}'`;
}

/** El `$filter` de un lote: el almacen (AND) y los codigos del lote (OR). */
export function filtroStockDeCodigos(almacen: string, codigos: readonly string[]): string {
  const porCodigo = codigos.map((c) => `ItemNumber eq ${comillarLiteralOData(c)}`).join(' or ');
  // El parentesis alrededor del OR NO es cosmetico: sin el, `and` liga mas
  // fuerte que `or` y el filtro pasaria a ser "(almacen y el primer codigo) o
  // cualquiera de los demas EN CUALQUIER ALMACEN" -- traeria el stock de las
  // otras tres tiendas y la auditoria compararia contra numeros de Luzuriaga
  // sumados a los de Huaraz. Es el mismo error caro que el comentario de
  // `almacenOverride` describe, por otra via.
  return `InventoryWarehouseId eq ${comillarLiteralOData(almacen)} and (${porCodigo})`;
}

/**
 * El stock de HOY en `almacen` para esos codigos, agrupado por item.
 *
 * UN CODIGO QUE NO VUELVE NO ESTA EN EL MAPA -- y eso NO es 0. Quien llama
 * tiene que distinguir "el ERP no tiene registro de ese item en ese almacen"
 * de "el ERP dice que hay cero", igual que hace el snapshot (ver
 * `tieneExistencia` y `CatalogoItem.stockErp`). Devolver un Map y no un
 * arreglo de pares es justamente lo que obliga a decidir el `?? null`.
 *
 * LOS ERRORES SE PROPAGAN TAL CUAL, con su status. El snapshot envuelve esta
 * misma consulta en un `.catch(() => [])` porque alla el stock es UNA de siete
 * entidades y un catalogo sin stock es mejor que ningun catalogo. Aca el stock
 * es lo unico que se vino a buscar: tragarse el error dejaria una ronda entera
 * con `stockErp: null`, o sea "no se puede auditar nada", como si Dynamics
 * hubiera contestado eso. El 502 de `d365EntityService` es lo que la pantalla
 * usa para distinguir "Azure rechazo las credenciales" de "Dynamics contesto
 * mal" (ver `inventario-api.ts#comoErrorSnapshot`).
 *
 * `onLote` se llama con el acumulado y el total DE CODIGOS PEDIDOS -- no de
 * filas traidas. Es el numero que el Coordinador reconoce: pidio stock para
 * 130 items, la barra habla de 130. Ver `d365.progreso.ts`.
 */
export async function stockDeCodigos(
  almacen: string,
  codigos: readonly string[],
  onLote?: (resueltos: number, total: number) => void,
): Promise<Map<string, number>> {
  if (codigos.length === 0) return new Map();

  const lotes = lotesDeCodigos(codigos);
  const filas: D365StockAlmacen[] = [];
  let pedidos = 0;
  for (const lote of lotes) {
    filas.push(
      ...(await d365EntityService.obtenerTodos<D365StockAlmacen>('WarehousesOnHandV2', {
        $filter: filtroStockDeCodigos(almacen, lote),
        $select: 'ItemNumber,InventoryWarehouseId,OnHandQuantity,AvailableOnHandQuantity,TotalAvailableQuantity',
      })),
    );
    pedidos += lote.length;
    // Igual que `obtenerTodos#avisar`: reportar el avance nunca puede voltear
    // la descarga.
    try {
      onLote?.(pedidos, codigos.length);
    } catch {
      /* el progreso es accesorio */
    }
  }

  // `agruparStockPorItem` y no un `new Map(filas.map(...))`: es la MISMA
  // funcion que agrupa el stock del snapshot, con su suma de filas repetidas
  // por dimension de inventario. Dos formas de agrupar el mismo dato darian
  // dos stocks distintos para el mismo item segun por donde entre.
  return agruparStockPorItem(filas);
}

/**
 * Normaliza un simbolo de unidad para poder cruzarlo entre entidades.
 *
 * NO es cosmetica: medido contra el tenant real, `ReleasedProductsV2` dice
 * `"U."`, `"SA."`, `"LTR."` y `SalesPriceAgreements` dice `"U"`, `"SA"`,
 * `"LTR"`. Con comparacion exacta coinciden CERO de 1.554 filas -- o sea que
 * `precioVenta` habria quedado en null en el 100% del catalogo, en silencio y
 * sin ningun error. La diferencia es el punto final.
 */
export function normalizarUnidad(simbolo: string | null | undefined): string {
  if (!simbolo) return '';
  return simbolo.trim().replace(/\.+$/, '').toUpperCase();
}

export function agruparPreciosPorItem(filas: D365PrecioVenta[]): Map<string, D365PrecioVenta[]> {
  const mapa = new Map<string, D365PrecioVenta[]>();
  for (const fila of filas) {
    if (!fila.ItemNumber) continue;
    const previos = mapa.get(fila.ItemNumber);
    if (previos) previos.push(fila);
    else mapa.set(fila.ItemNumber, [fila]);
  }
  return mapa;
}

/**
 * Elige el precio de la UNIDAD SUELTA entre las filas de precio del item.
 *
 * Por que hay que elegir y no alcanza con tomar la primera: dentro de UN
 * almacen el mismo item puede tener dos filas, una por unidad y otra por
 * empaque. Caso real medido (item 101127, MD01_LUZ):
 *
 *     U        ->  S/  1.20
 *     Emp.20   ->  S/ 22.80
 *
 * `ItemAuditoria.precioVenta` valoriza UNIDADES (el conteo se convierte a
 * unidades con el factor del empaque). Tomar la fila del empaque valorizaria
 * cada unidad al precio de la caja: 20x de mas en la liquidacion de alguien.
 *
 * Y no se deriva el precio unitario dividiendo el del empaque: 1.20 x 20 =
 * 24, no 22.80. El empaque tiene descuento por volumen, asi que dividir
 * inventaria plata. Sin fila de unidad suelta, `null` -- no sabemos.
 */
export function elegirPrecioVenta(
  preciosDelItem: D365PrecioVenta[],
  unidadDeInventario: string | null | undefined,
): number | null {
  const objetivo = normalizarUnidad(unidadDeInventario);
  if (!objetivo) return null;

  const fila = preciosDelItem.find((p) => normalizarUnidad(p.QuantityUnitySymbol) === objetivo);
  if (!fila) return null;

  const precio = typeof fila.Price === 'number' ? fila.Price : Number(fila.Price);
  // 0 se trata como "sin precio": un producto de la gondola no vale cero, y
  // valorizarlo asi esconde el faltante en vez de mostrarlo.
  if (!Number.isFinite(precio) || precio <= 0) return null;
  return precio;
}

/**
 * SOLO SE CUENTA LO QUE TIENE EXISTENCIA. Decision del cliente, confirmada.
 *
 * Misma condicion que el desarrollo que ya usa la empresa en produccion
 * (app_inventarioautomatico, report.service.ts#buildReportRows:
 * `if (qty === undefined || qty <= 0) continue`). Descarta DOS cosas
 * distintas y por eso se cuentan por separado:
 *
 *   - `null`  -> el ERP no tiene registro de ese item en ese almacen.
 *   - `<= 0`  -> el ERP dice explicitamente que hay cero.
 *
 * La distincion no es academica: "no se" y "hay cero" llevan a
 * conversaciones distintas el dia que alguien pregunte por que una hoja no
 * trae tal producto. Por eso `resumirDescartes` los separa y el snapshot los
 * deja en el registro de auditoria.
 *
 * OJO con el riesgo, que existe y hay que tenerlo presente: un producto que
 * ESTA en la gondola pero que el ERP cree en cero nunca se va a contar. El
 * inventario deja de poder descubrir ese caso. Es la contrapartida de la
 * decision, no un efecto no deseado.
 */
export function tieneExistencia(stockErp: number | null): boolean {
  return stockErp !== null && stockErp > 0;
}

export interface DescartesPorStock {
  sinRegistro: number;
  stockCero: number;
}

export function resumirDescartes(items: { stockErp: number | null }[]): DescartesPorStock {
  let sinRegistro = 0;
  let stockCero = 0;
  for (const item of items) {
    if (item.stockErp === null) sinRegistro++;
    else if (item.stockErp <= 0) stockCero++;
  }
  return { sinRegistro, stockCero };
}

export function mapearProducto(
  producto: D365ReleasedProduct,
  barcodesDelItem: D365ProductBarcode[],
  conversionesDelItem: D365UnitConversion[],
  responsableCrudo?: string,
  stockErp: number | null = null,
  categoria: string | null = null,
  precioVenta: number | null = null,
  nombreLargo: string | null = null,
): CatalogoItemDto {
  const suelto = barcodesDelItem.find((b) => b.IsDefaultDisplayedBarcode === 'Yes') ?? barcodesDelItem[0];

  const descripcion = nombreLargo || producto.SearchName || producto.ItemNumber;

  const compra = empaqueDeCompra(conversionesDelItem, producto);

  return {
    codigo: producto.ItemNumber,
    // Sin ningun barcode: el ItemNumber hace de codigo de barras de ultimo
    // recurso -- nunca se deja vacio, el escaner necesita algo para matchear.
    codigoBarras: suelto?.Barcode || producto.ItemNumber,
    descripcion,
    /**
     * SOLO EL EMPAQUE DE COMPRA -- decision del usuario (2026-09-22), tomada
     * mirando los datos reales.
     *
     * Antes se ofrecian TODOS los empaques del producto (`elegirEmpaques`), y
     * esa lista tenia el factor mal en 728 de 14.485 productos: se quedaba
     * con el factor de cualquier conversion sin mirar a que unidad convertia
     * (ver su comentario). El de COMPRA nunca tuvo ese problema -- 980 de 980
     * con numero y simbolo -- porque `empaqueDeCompra` si exige la conversion
     * a la unidad base.
     *
     * Y es ademas el que la gente ya usa: el proyecto original del cliente
     * imprime UNA sola unidad en la columna "Cant." de su papel, la de compra
     * (`PurchaseUnitSymbol`). Es tambien el denominador de la regla de media
     * caja de Gilmer, asi que lo que se cuenta y lo que se liquida pasan a
     * mirar el mismo numero.
     *
     * LISTA VACIA cuando el producto se compra por unidad suelta (`U`, 4.042
     * de los items del tenant: el caso mas comun). No es un dato faltante --
     * es que no hay ningun empaque que ofrecer, y la pantalla carga solo
     * "Unidades sueltas". Un empaque de factor 1 al lado del campo de sueltas
     * seria un control que no decide nada.
     */
    empaques: compra !== null && compra.unidades > 1 ? [{ nombre: compra.simbolo, factor: compra.unidades }] : [],
    // El de COMPRA, aparte de los de gondola: es el unico contra el que se
    // puede medir "media unidad de paquete" (ver `empaqueDeCompra`).
    empaqueCompra: compra?.unidades ?? null,
    empaqueCompraSimbolo: compra?.simbolo ?? null,
    esEmpresa: esDeLaEmpresa(responsableCrudo),
    // Las dos se escriben JUNTAS y de la MISMA fuente: mientras el booleano
    // siga existiendo, `clase === 'empresa'` y `esEmpresa === true` son el
    // mismo hecho y no pueden discrepar.
    clase: clasificarItem(esDeLaEmpresa(responsableCrudo), compra?.unidades ?? null),
    responsable: clasificarResponsable(responsableCrudo),
    stockErp,
    precioVenta,
    categoria,
  };
}

// ---------------------------------------------------------------------------
// Datos de ejemplo -- mismos 4 productos/empaques/codigos de barra que ya
// usa mobile/lib/adaptadores/_compartido.ts (BASE_PRODUCTOS): no se inventan
// datos nuevos, se reusa lo que el cliente ya valido en la maqueta. Forma
// alineada a como responde el tenant real (barcode SIEMPRE de unidad
// suelta, factor en una conversion aparte).
//
// El Aceite (0051) suma un segundo empaque alterno (Emp.6, "Pack") para que
// el modo "ejemplo" pueda probar de verdad la pantalla con mas de un
// empaque por producto -- mismo criterio que
// mobile/lib/adaptadores/_compartido.ts#BASE_PRODUCTOS, que ya tiene ese
// producto con ['caja', 'pack'].
// ---------------------------------------------------------------------------

const PRODUCTOS_EJEMPLO: D365ReleasedProduct[] = [
  { ItemNumber: '0051', SearchName: 'ACEITEVEGETALPRIMOR', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'Emp.12' },
  { ItemNumber: '0052', SearchName: 'CERVEZACUSQUENATRIGO', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'Emp.6' },
  { ItemNumber: '0053', SearchName: 'LECHEEVAPORADAGLORIA', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'Emp.24' },
  { ItemNumber: '0054', SearchName: 'FIDEOSCANUTOLAVAGGI', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'Emp.20' },
  /**
   * SE COMPRA POR UNIDAD SUELTA -- el caso MAS COMUN del tenant real (4.042
   * de sus items) y el que faltaba en este catalogo: los otros cuatro tienen
   * empaque, asi que el modal de conteo sin empaques no se podia ver en modo
   * ejemplo. Su `empaques` sale VACIO y la pantalla carga solo "Unidades
   * sueltas".
   */
  { ItemNumber: '0055', SearchName: 'PANETONTODINNO900G', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'U' },
];

const BARCODES_EJEMPLO: D365ProductBarcode[] = [
  { ItemNumber: '0051', Barcode: '7750123051', ProductQuantityUnitSymbol: 'U', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'Yes' },
  { ItemNumber: '0052', Barcode: '7750999015', ProductQuantityUnitSymbol: 'U', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'Yes' },
  { ItemNumber: '0053', Barcode: '7750123088', ProductQuantityUnitSymbol: 'U', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'Yes' },
  { ItemNumber: '0054', Barcode: '7750123054', ProductQuantityUnitSymbol: 'U', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'Yes' },
  { ItemNumber: '0055', Barcode: '7750123055', ProductQuantityUnitSymbol: 'U', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'Yes' },
];

const TRADUCCIONES_EJEMPLO: D365ProductTranslation[] = [
  { ProductNumber: '0051', LanguageId: 'es', ProductName: 'Aceite Vegetal Primor 1L' },
  { ProductNumber: '0052', LanguageId: 'es', ProductName: 'Cerveza Cusqueña Trigo 310ml' },
  { ProductNumber: '0053', LanguageId: 'es', ProductName: 'Leche Evaporada Gloria Azul 400g' },
  { ProductNumber: '0054', LanguageId: 'es', ProductName: 'Fideos Canuto Lavaggi 500g' },
  { ProductNumber: '0055', LanguageId: 'es', ProductName: 'Panetón Todinno 900g' },
];

const CONVERSIONES_EJEMPLO: D365UnitConversion[] = [
  { ProductNumber: '0051', FromUnitSymbol: 'U', ToUnitSymbol: 'U.', Factor: 1 },
  { ProductNumber: '0051', FromUnitSymbol: 'Emp.12', ToUnitSymbol: 'U', Factor: 12 },
  /**
   * Un SEGUNDO empaque del mismo producto, y una conversion que NO va a la
   * unidad base. Las dos siguen acá a proposito aunque el catalogo ya no las
   * ofrezca: son el escenario que prueba que `mapearProducto` se queda solo
   * con el de COMPRA (`Emp.12`) y que `elegirEmpaques` no vuelve a agarrar el
   * factor de una conversion entre empaques -- el bug del item 100428, que
   * guardaba "Emp.160" con factor 10.
   */
  { ProductNumber: '0051', FromUnitSymbol: 'Emp.6', ToUnitSymbol: 'U', Factor: 6 },
  { ProductNumber: '0051', FromUnitSymbol: 'Emp.12', ToUnitSymbol: 'Emp.6', Factor: 2 },
  { ProductNumber: '0052', FromUnitSymbol: 'U', ToUnitSymbol: 'U.', Factor: 1 },
  { ProductNumber: '0052', FromUnitSymbol: 'Emp.6', ToUnitSymbol: 'U', Factor: 6 },
  { ProductNumber: '0053', FromUnitSymbol: 'U', ToUnitSymbol: 'U.', Factor: 1 },
  { ProductNumber: '0053', FromUnitSymbol: 'Emp.24', ToUnitSymbol: 'U', Factor: 24 },
  { ProductNumber: '0054', FromUnitSymbol: 'U', ToUnitSymbol: 'U.', Factor: 1 },
  { ProductNumber: '0054', FromUnitSymbol: 'Emp.20', ToUnitSymbol: 'U', Factor: 20 },
  // El 0055 solo tiene la equivalencia U -> U.: se compra suelto, sin empaque.
  { ProductNumber: '0055', FromUnitSymbol: 'U', ToUnitSymbol: 'U.', Factor: 1 },
];

/**
 * Que filtros corrieron de verdad, con los MISMOS insumos que decide
 * `mapearCatalogo` -- no una promesa fija. Aparte de esa funcion para no
 * cambiarle el tipo de retorno (y sus tests) por un dato de reporte.
 *
 * `porEstadoActivo` es una constante `false` a proposito, no un olvido:
 * ReleasedProductsV2 no se consulta ni se filtra por estado hoy. Declararlo
 * hace que el dia que exista el filtro alcance con devolver `true` aca y el
 * texto de la pantalla se actualice solo.
 */
export function criteriosDelSnapshot(args: {
  tipo: TipoInventario;
  /** Cuantos responsables llego a cruzar -- 0 = la entidad fallo o vino vacia. */
  cantidadResponsables: number;
  /** Si habia almacen configurado para filtrar por existencia. */
  filtrarPorStock: boolean;
}): CriteriosSnapshot {
  return {
    porStock: args.filtrarPorStock,
    // En el ANUAL no se filtra por responsable a proposito (se cuenta todo,
    // empresa incluida), asi que tampoco se puede afirmar ese criterio.
    porResponsable: args.tipo !== 'anual' && args.cantidadResponsables > 0,
    porEstadoActivo: false,
  };
}

export function mapearCatalogo(
  productos: D365ReleasedProduct[],
  barcodes: D365ProductBarcode[],
  conversiones: D365UnitConversion[],
  responsables: D365ResponsableItem[] = [],
  tipo: TipoInventario = 'mensual',
  stockPorItem: Map<string, number> = new Map(),
  filtrarPorStock = false,
  categoriaPorItem: Map<string, string> = new Map(),
  preciosPorItem: Map<string, D365PrecioVenta[]> = new Map(),
  nombrePorItem: Map<string, string> = new Map(),
): CatalogoItemDto[] {
  const barcodesPorItem = agruparBarcodesPorItem(barcodes);
  const conversionesPorItem = agruparConversionesPorProducto(conversiones);
  const responsablePorItem = agruparResponsablesPorItem(responsables);

  /**
   * El filtro se aplica ACA y no con un `$filter` de OData, y no es por
   * comodidad: el responsable vive en OTRA entidad
   * (TRU_InventoryManagerPEEntities), asi que OData no puede cruzarlo en la
   * misma consulta. El proyecto de referencia hace exactamente lo mismo.
   *
   * Si no llego ningun responsable (la entidad fallo o el tenant no la
   * tiene), NO se filtra nada: es preferible un catalogo de mas que uno
   * vacio por un error de red. Se ve en `snapshotItems` y se puede revisar.
   */
  const listos = productos.map((producto) =>
    mapearProducto(
      producto,
      barcodesPorItem.get(producto.ItemNumber) ?? [],
      conversionesPorItem.get(producto.ItemNumber) ?? [],
      responsablePorItem.get(producto.ItemNumber),
      // `?? null` y NUNCA `?? 0`: un item sin fila de stock es "no sabemos",
      // no "hay cero". Ver CatalogoItemDto.stockErp.
      stockPorItem.get(producto.ItemNumber) ?? null,
      // Sin categoria el item NO se descarta: va al final del orden, junto
      // con los otros sin categoria. Un producto que esta en la gondola
      // tiene que contarse aunque el ERP no lo haya clasificado.
      categoriaPorItem.get(producto.ItemNumber) ?? null,
      // La unidad de inventario del PRODUCTO es la que decide cual de sus
      // filas de precio corresponde (ver elegirPrecioVenta).
      elegirPrecioVenta(preciosPorItem.get(producto.ItemNumber) ?? [], producto.InventoryUnitSymbol),
      nombrePorItem.get(producto.ItemNumber) ?? null,
    ),
  );

  /**
   * ANUAL: se cuenta TODO, empresa incluida. El `esEmpresa` de cada item
   * queda mapeado igual -- la auditoria necesita saber de quien es cada
   * faltante aunque los cuente a todos.
   */
  const porResponsable =
    tipo === 'anual' || responsablePorItem.size === 0
      ? listos
      : listos.filter((_, i) => seCuenta(responsablePorItem.get(productos[i]!.ItemNumber)));

  /**
   * `filtrarPorStock` es explicito y no "hay mapa de stock, filtro": si la
   * consulta de stock falla y vuelve vacia, filtrar dejaria el inventario en
   * CERO items y el Coordinador no podria arrancar. Prefiero un catalogo de
   * mas, que se ve, a uno vacio por un error de red.
   */
  if (!filtrarPorStock) return porResponsable;
  return porResponsable.filter((item) => tieneExistencia(item.stockErp));
}

/** modo='ejemplo': nunca toca red, siempre disponible sin credenciales. */
export function obtenerCatalogoEjemplo(): CatalogoItemDto[] {
  return mapearCatalogo(
    PRODUCTOS_EJEMPLO,
    BARCODES_EJEMPLO,
    CONVERSIONES_EJEMPLO,
    [],
    'mensual',
    new Map(),
    false,
    new Map(),
    new Map(),
    nombresLargosPorProducto(TRADUCCIONES_EJEMPLO),
  );
}

/**
 * modo='real': trae ReleasedProductsV2 + ProductBarcodesV2 + las
 * conversiones de unidad, paginado. `ReleasedProducts`/`ProductBarcodes`
 * a secas (sin V2) dan 404 en el tenant real -- ver d365.types.ts.
 * ProductSpecificUnitOfMeasureConversions no acepta filtro por dataAreaId
 * (confirmado contra el tenant real), asi que se trae completa y se
 * agrupa localmente por ProductNumber en vez de filtrar por item.
 */
async function obtenerCatalogoReal(
  tipo: TipoInventario,
  almacen?: string,
  onProductos?: (traidos: number, total: number) => void,
  /**
   * Solo para sembrar un inventario de PRUEBA chico (ver
   * scripts/sembrar-inventario-prueba.ts): trunca el catalogo a los
   * primeros N items CON EXISTENCIA, despues de filtrar por stock -- nunca
   * antes, o "los primeros N" podrian no tener nada en el almacen.
   * `undefined` (el default real, usado por crearSnapshot) no trunca nada.
   */
  limite?: number,
): Promise<{
  catalogo: CatalogoItemDto[];
  descartes: DescartesPorStock;
  criterios: CriteriosSnapshot;
  sinNombreLargo: string[];
}> {
  const dataAreaId = await d365AuthService.getDataAreaId();
  const filtroCompania = dataAreaId ? `dataAreaId eq '${dataAreaId}'` : undefined;

  const [productos, barcodes, conversiones, responsables, stock, categorias, precios, traducciones] = await Promise.all([
    // El progreso sale de ESTA entidad y no de la suma de las 7: es la que
    // define el universo del catalogo y la que domina el tiempo. Ver el
    // comentario largo de d365.progreso.ts sobre por que el numero que se
    // reporta (productos bajados) no es el mismo que el del resultado
    // (items que entraron al inventario).
    d365EntityService.obtenerTodos<D365ReleasedProduct>(
      'ReleasedProductsV2',
      {
        $select: 'ItemNumber,SearchName,InventoryUnitSymbol,PurchaseUnitSymbol',
        ...(filtroCompania ? { $filter: filtroCompania } : {}),
      },
      undefined,
      onProductos,
    ),
    d365EntityService.obtenerTodos<D365ProductBarcode>('ProductBarcodesV2', {
      $select: 'ItemNumber,Barcode,ProductQuantityUnitSymbol,ProductQuantity,IsDefaultDisplayedBarcode',
      ...(filtroCompania ? { $filter: filtroCompania } : {}),
    }),
    d365EntityService.obtenerTodos<D365UnitConversion>('ProductSpecificUnitOfMeasureConversions', {
      $select: 'ProductNumber,FromUnitSymbol,ToUnitSymbol,Factor',
    }),
    // Si esta entidad falla NO se cae el snapshot entero: se sigue sin
    // filtro (ver mapearCatalogo). Un catalogo de mas es revisable; un
    // snapshot que no existe deja al Coordinador sin poder arrancar.
    d365EntityService
      .obtenerTodos<D365ResponsableItem>('TRU_InventoryManagerPEEntities', {
        $select: 'ItemId,ModuleType,TRU_InventoryManagerPE',
      })
      .catch(() => [] as D365ResponsableItem[]),
    /**
     * EL STOCK NO VIENE DEL CATALOGO DE PRODUCTOS: vive en una data entity
     * aparte, `WarehousesOnHandV2`, y se consulta POR ALMACEN. Por eso no
     * aparecia por mas campos que se le agregaran al $select de
     * ReleasedProductsV2.
     *
     * Sin `almacen` no se consulta nada y todo queda en null -- traer el
     * consolidado de las 4 sucursales seria peor que no tener el dato: la
     * auditoria de Luzuriaga compararia contra el stock de todas.
     */
    almacen
      ? d365EntityService
          .obtenerTodos<D365StockAlmacen>('WarehousesOnHandV2', {
            $filter: `InventoryWarehouseId eq '${almacen}'`,
            $select: 'ItemNumber,InventoryWarehouseId,OnHandQuantity,AvailableOnHandQuantity,TotalAvailableQuantity',
          })
          .catch(() => [] as D365StockAlmacen[])
      : Promise.resolve([] as D365StockAlmacen[]),
    /**
     * CATEGORIAS -- lo que ORDENA las hojas de conteo.
     *
     * Mismo criterio que responsables: si falla, NO se cae el snapshot. Se
     * sigue sin categoria y las hojas salen por codigo, que es como salian
     * antes de esto. Un recorrido peor es un problema; un inventario que no
     * se puede arrancar es otro mucho mayor.
     *
     * No lleva `filtroCompania`: la entidad no expone `dataAreaId` (las
     * categorias son del producto, no de la empresa que lo vende).
     */
    d365EntityService
      .obtenerTodos<D365CategoriaItem>('ProductCategoryAssignments', {
        $select: 'ProductNumber,ProductCategoryHierarchyName,ProductCategoryName',
      })
      .catch(() => [] as D365CategoriaItem[]),
    /**
     * EL PRECIO TAMPOCO VIENE DEL CATALOGO, igual que el stock: vive en
     * `SalesPriceAgreements` y es POR ALMACEN (el mismo item vale distinto en
     * cada tienda -- medido: hasta 15 filas por item sin filtrar).
     *
     * Sin `almacen` no se consulta: traer el consolidado mezclaria precios de
     * las 4 sucursales y valorizaria el faltante de una con el precio de otra.
     *
     * `.catch(() => [])` como las demas: si esta entidad falla, el snapshot
     * sigue y los precios quedan en null. Un catalogo sin precio se puede
     * auditar en unidades; un snapshot que no existe deja al Coordinador sin
     * poder arrancar.
     */
    almacen
      ? d365EntityService
          .obtenerTodos<D365PrecioVenta>('SalesPriceAgreements', {
            $filter: `PriceWarehouseId eq '${almacen}'`,
            $select: 'ItemNumber,Price,QuantityUnitySymbol,PriceWarehouseId,PriceCurrencyCode',
          })
          .catch(() => [] as D365PrecioVenta[])
      : Promise.resolve([] as D365PrecioVenta[]),
    /**
     * EL NOMBRE LARGO (decision de Fernando, 16/12/2026: "todos deben salir
     * con nombre largo"). Sin `.catch` A PROPOSITO, igual que productos y
     * codigos de barra: si esta entidad falla, seguir dejaria TODO el
     * inventario con el SearchName (el defecto que esto corrige) sin que
     * nadie lo note hasta ver la hoja. Mejor un error visible al crear.
     * Sin `filtroCompania`: la entidad no expone `dataAreaId`.
     */
    d365EntityService.obtenerTodos<D365ProductTranslation>('ProductTranslations', {
      $select: 'ProductNumber,LanguageId,ProductName',
    }),
  ]);
  const nombres = nombresLargosPorProducto(traducciones);

  /**
   * Se mapea SIN filtrar para poder contar por que quedo afuera cada item, y
   * recien despues se filtra. Contar primero es lo que permite responder "por
   * que esta hoja no trae tal producto" sin volver a golpear Dynamics.
   */
  const sinFiltrar = mapearCatalogo(
    productos,
    barcodes,
    conversiones,
    responsables,
    tipo,
    agruparStockPorItem(stock),
    false,
    agruparCategoriasPorItem(categorias),
    agruparPreciosPorItem(precios),
    nombres,
  );
  const descartes = resumirDescartes(sinFiltrar);

  // Solo se filtra si de verdad se consulto stock: sin almacen no hay dato y
  // filtrar dejaria el inventario vacio.
  const catalogo = almacen ? sinFiltrar.filter((item) => tieneExistencia(item.stockErp)) : sinFiltrar;
  // Los MISMOS insumos con los que se decidio arriba, para que el reporte no
  // pueda discrepar de lo que realmente corrio.
  const criterios = criteriosDelSnapshot({
    tipo,
    cantidadResponsables: responsables.length,
    filtrarPorStock: Boolean(almacen),
  });
  const final = limite !== undefined ? catalogo.slice(0, limite) : catalogo;
  return { catalogo: final, descartes, criterios, sinNombreLargo: codigosSinNombreLargo(final, nombres) };
}

// ---------------------------------------------------------------------------
// Almacenes -- para ELEGIR, no para tipear
// ---------------------------------------------------------------------------

export interface AlmacenDto {
  codigo: string;
  nombre: string;
}

/**
 * Lista los almacenes de Dynamics para que el Administrador elija uno al dar
 * de alta una tienda.
 *
 * POR QUE UN ENDPOINT Y NO UN CAMPO DE TEXTO: un codigo mal tipeado no falla
 * -- trae el stock de OTRA tienda. La auditoria compara contra numeros que
 * parecen validos y nadie se entera hasta que no cuadra a fin de mes. Si la
 * lista sale del ERP, el error deja de ser posible.
 *
 * FILTRADA por `ALMACENES_INVENTARIO` (ver d365.almacenes-inventario.ts): el
 * tenant tiene 70 almacenes y solo un punado se inventaria. Los de Transito
 * (mercaderia en viaje) y Cuarentena (mercaderia bloqueada) NO se cuentan, y
 * sus nombres se parecen tanto a los de tienda que elegir el equivocado es
 * cuestion de tiempo: "ALMACEN CUARENTENA MARKET LUZURIAGA" contra "ALMACEN
 * DISPONIBLE MARKET LUZURIAGA".
 *
 * `todos: true` saltea el filtro -- es para dar de alta una tienda cuyo
 * almacen todavia no esta habilitado. No se saca el filtro entero por eso:
 * el caso raro no puede volver peligroso el caso comun.
 *
 * Se ordena por codigo: la lista se lee, no se busca.
 */
export async function listarAlmacenes(opciones?: { todos?: boolean }): Promise<AlmacenDto[]> {
  const almacenes = await d365EntityService.obtenerTodos<D365Almacen>('Warehouses', {
    $select: 'WarehouseId,WarehouseName',
  });

  const listados = almacenes
    .filter((a) => a.WarehouseId)
    .map((a) => ({ codigo: a.WarehouseId, nombre: a.WarehouseName || a.WarehouseId }))
    .sort((a, b) => a.codigo.localeCompare(b.codigo));

  if (opciones?.todos === true) return listados;
  return filtrarHabilitados(listados, await almacenesHabilitados());
}

/** Los codigos habilitados, leidos de `Configuracion`. Vacio = sin filtro. */
export async function almacenesHabilitados(): Promise<string[]> {
  const fila = await prisma.configuracion.findUnique({ where: { clave: CLAVE_ALMACENES } });
  return parsearAlmacenes(fila?.valor);
}

// ---------------------------------------------------------------------------
// Snapshot (paso 1 del Coordinador) -- ver
// mobile/lib/puertos/repositorios.ts#RepositorioInventario.traerSnapshot
// ---------------------------------------------------------------------------

/**
 * QUE FILTROS SE APLICARON DE VERDAD en esta corrida. Datos, no un texto
 * armado en el servidor: la pantalla lo redacta (ver
 * mobile/lib/dominio/criterios-snapshot.ts).
 *
 * Existe porque la pantalla del Coordinador afirmaba SIEMPRE los tres
 * criterios ("productos activos, con stock en el almacen y responsabilidad
 * del personal"), y ninguno de los tres estaba garantizado:
 *
 *   - `porEstadoActivo` NUNCA se aplico -- ReleasedProductsV2 no se filtra ni
 *     se consulta por estado (ver el $select de `obtenerCatalogoReal`). El
 *     campo se declara igual, en `false`, para que el dia que exista el filtro
 *     el texto se actualice solo sin tocar la pantalla.
 *   - `porStock` se cae cuando la sucursal no tiene almacen configurado.
 *   - `porResponsable` se cae cuando la entidad de responsables falla o viene
 *     vacia (decision deliberada: mejor un catalogo de mas, que se ve, que
 *     uno vacio por un error de red).
 *
 * Un texto que promete un filtro que no corrio es un dato que miente, y en
 * este sistema eso termina en un faltante descontado a alguien.
 */
export interface CriteriosSnapshot {
  /** Solo se quedaron los que tienen existencia en el almacen de la tienda. */
  porStock: boolean;
  /** Solo los que son responsabilidad del personal (nunca en el anual: ahi se cuenta todo a proposito). */
  porResponsable: boolean;
  /** HOY SIEMPRE FALSE: no se filtra por estado del producto en Dynamics. */
  porEstadoActivo: boolean;
}

export interface SnapshotDto {
  inventarioId: number;
  /** Items CONTABLES: los que quedaron tras el filtro de existencia. */
  items: number;
  tomadoEn: string;
  /** Cuantos quedaron afuera y por que. Ausente en un inventario ya existente. */
  descartados?: DescartesPorStock;
  /** Que filtros corrieron. Ausente en un inventario ya existente (no se volvio a filtrar nada). */
  criterios?: CriteriosSnapshot;
  /**
   * Cuantos items quedaron con el SearchName porque Dynamics no les tiene
   * nombre largo (los codigos van en la auditoria `inventario.snapshot`).
   * Ausente en un inventario ya existente.
   */
  sinNombreLargo?: number;
}

const NOMBRES_MES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

/** Estado del inventario -> texto legible para el Coordinador (no el enum crudo). */
const ESTADO_INVENTARIO_LEGIBLE: Record<string, string> = {
  en_curso: 'conteo en curso',
  conteo_cerrado: 'conteo cerrado',
  liquidado: 'liquidado',
  lacrado: 'lacrado',
  anulado: 'anulado',
};

/**
 * El mensaje HONESTO cuando la tienda ya tiene el inventario de ese tipo y
 * periodo (regla de negocio, no error del servidor). Puro y exportado para
 * poder fijarlo con un test: es la unica frase que ve el Coordinador y no
 * puede volver a "El servidor tuvo un problema. Vuelve a intentar".
 *
 * Con `inventarioId`/`estado` da el dato completo ("... (#34, conteo
 * cerrado).") -- lo tiene el pre-chequeo, que ya leyo la fila. La barrera del
 * INSERT (P2002) no tiene la fila a mano y los omite: la frase queda mas
 * corta pero igual de cierta.
 */
export function mensajeInventarioDuplicado(args: {
  sucursalNombre: string;
  tipo: TipoInventario;
  periodoAnio: number;
  periodoMes: number;
  inventarioId?: number;
  estado?: string;
}): string {
  const tipoTexto = args.tipo === 'anual' ? 'anual' : 'mensual';
  const mes = NOMBRES_MES[args.periodoMes - 1] ?? `mes ${args.periodoMes}`;
  const detalle =
    args.inventarioId !== undefined && args.estado !== undefined
      ? ` (#${args.inventarioId}, ${ESTADO_INVENTARIO_LEGIBLE[args.estado] ?? args.estado})`
      : '';
  return `${args.sucursalNombre} ya tiene su inventario ${tipoTexto} de ${mes} ${args.periodoAnio}${detalle}.`;
}

/**
 * Traduce el P2002 del INSERT del inventario a un Conflicto (409) honesto,
 * segun CUAL de los dos @@unique choco:
 *   - `[sucursalId, periodoAnio, periodoMes, tipo]` -> "ya tiene su inventario
 *     mensual de este mes" (el caso de BUG A que otro camino haya esquivado el
 *     pre-chequeo: borde de fin de mes o dos coordinadores a la vez).
 *   - `[sucursalId, abierto]` -> "ya hay un inventario abierto".
 * En ningun caso es un error del servidor: un choque de unicidad es una regla
 * de negocio, y devolver 500 mentiria igual que el bug que esto viene a sacar.
 */
function conflictoDesdeP2002(
  err: Prisma.PrismaClientKnownRequestError,
  ctx: { sucursalNombre: string; tipo: TipoInventario; periodoAnio: number; periodoMes: number },
): Conflicto {
  const objetivo = Array.isArray(err.meta?.target)
    ? (err.meta.target as string[]).join(',')
    : String(err.meta?.target ?? '');
  if (objetivo.includes('abierto')) {
    return new Conflicto(`${ctx.sucursalNombre} ya tiene un inventario abierto. Hay que cerrarlo antes de crear otro.`);
  }
  return new Conflicto(mensajeInventarioDuplicado(ctx));
}

/**
 * Idempotente sobre el inventario EN CURSO (mismo contrato que el puerto del
 * front): si la sucursal ya tiene uno `en_curso`, lo devuelve en vez de crear
 * otro. Ademas hace cumplir la regla "un solo inventario de cada tipo por
 * sucursal y periodo" ANTES de bajar el catalogo de Dynamics -- descargar
 * 11.841 items para recien al final chocar contra el INSERT era esperar
 * minutos para enterarse de algo que ya sabiamos --, y traduce el P2002 del
 * @@unique de periodo a un 409 honesto por si el INSERT se alcanza por otro
 * camino.
 */
export async function crearSnapshot(
  sucursalId: number,
  modo: ModoCatalogo,
  tipo: TipoInventario = 'mensual',
  almacenOverride?: string,
  actorId = 0,
  /** Ver el comentario de `limite` en `obtenerCatalogoReal`. Sin uso en la app real. */
  limite?: number,
  /**
   * SOLO para scripts de siembra (`sembrar-inventario-prueba.ts --periodo`):
   * fija el período en vez de tomarlo de `now()`, para poder armar un
   * inventario de PRUEBA en un mes distinto al actual en una tienda que ya
   * tiene el mensual de HOY. La app real nunca lo manda -- nace `undefined`
   * y el comportamiento es EXACTAMENTE el de siempre (period de `now()`,
   * default de la base en el INSERT).
   */
  periodoOverride?: { anio: number; mes: number },
): Promise<SnapshotDto> {
  const sucursal = await prisma.sucursal.findUnique({
    where: { id: sucursalId },
    select: { id: true, nombre: true, almacenId: true },
  });
  if (sucursal === null) throw new ErrorHttp(404, `No existe la sucursal ${sucursalId}.`);

  // IDEMPOTENTE sobre el inventario EN CURSO, no sobre "la fila mas
  // reciente". La diferencia importa desde que existe `tipo`: buscar
  // cualquier fila hacia que un mensual ya cerrado impidiera abrir el anual.
  //
  // Por `estado: 'en_curso'`, NUNCA por `abierto: true` (bug real,
  // 2026-09-10): `abierto` solo se limpia al LACRAR
  // (historial.service.ts#lacrar), no al cerrar el conteo -- una tienda con
  // el mes anterior `conteo_cerrado` y todavia sin la firma del auditor
  // (normal, tarda dias) tenia un inventario con `abierto: true` que este
  // chequeo confundia con "el conteo del mes que viene ya esta en curso",
  // devolviendo el snapshot VIEJO. `estado` es el dato real del ciclo de
  // vida (ver EstadoInventario); `abierto` solo existe para el
  // @@unique([sucursalId, abierto]) que evita mensual+anual simultaneos, y
  // ahora se limpia tambien al cerrar el conteo (rondas.service.ts) -- ver
  // el comentario de Inventario.abierto en el schema.
  const enCurso = await prisma.inventario.findFirst({ where: { sucursalId, estado: 'en_curso' } });
  if (enCurso) {
    return {
      inventarioId: enCurso.id,
      items: enCurso.snapshotItems ?? 0,
      tomadoEn: (enCurso.snapshotTomadoEn ?? enCurso.createdAt).toISOString(),
    };
  }

  /**
   * REGLA DE NEGOCIO, no error del servidor: un solo inventario de cada TIPO
   * por sucursal y periodo (@@unique([sucursalId, periodoAnio, periodoMes,
   * tipo]) en el schema). Se valida ACA, ANTES de arrancar la descarga de
   * Dynamics: bajar 11.841 items para recien al final chocar contra el INSERT
   * hacia esperar minutos por un "no" que ya se podia dar de entrada.
   *
   * El periodo se calcula como el default de la base -- el mes calendario de
   * HOY (`EXTRACT(... FROM now())`), salvo que venga `periodoOverride` (solo
   * scripts de siembra). El unico hueco sin override es el instante de
   * cambio de mes entre el reloj de Node y el de Postgres; la barrera del
   * INSERT (mas abajo, P2002) lo cubre.
   */
  const ahora = new Date();
  const periodoAnio = periodoOverride?.anio ?? ahora.getFullYear();
  const periodoMes = periodoOverride?.mes ?? ahora.getMonth() + 1;
  const yaDelPeriodo = await prisma.inventario.findFirst({
    where: { sucursalId, tipo, periodoAnio, periodoMes },
  });
  if (yaDelPeriodo) {
    throw new Conflicto(
      mensajeInventarioDuplicado({
        sucursalNombre: sucursal.nombre,
        tipo,
        periodoAnio: yaDelPeriodo.periodoAnio,
        periodoMes: yaDelPeriodo.periodoMes,
        inventarioId: yaDelPeriodo.id,
        estado: yaDelPeriodo.estado,
      }),
    );
  }

  /**
   * EL ALMACEN SALE DE LA SUCURSAL, no de un parametro suelto.
   *
   * Decision del cliente: "al crear el sitio, se debe asociar el almacen".
   * El parametro `almacenOverride` queda como excepcion explicita (probar
   * otro almacen sin reconfigurar la tienda), pero el camino normal es que
   * nadie lo mande y el dato salga de donde vive.
   *
   * Que sea la sucursal y no un parametro es lo que hace imposible el error
   * caro: un almacen tipeado en cada llamada es un almacen que alguna vez se
   * va a tipear mal, y traer el stock de otra tienda no falla -- devuelve
   * numeros que parecen validos.
   */
  const almacen = almacenOverride ?? sucursal.almacenId ?? undefined;

  if (modo === 'real' && almacen === undefined) {
    throw new ErrorHttp(400, mensajeSinAlmacen(sucursal.nombre));
  }

  if (modo === 'real' && !(await d365AuthService.isConfigured())) {
    throw new ErrorHttp(
      400,
      'Dynamics no configurado. Configura D365_TENANT_ID/D365_CLIENT_ID/D365_CLIENT_SECRET/D365_BASE_URL, o pide el snapshot con modo "ejemplo".',
    );
  }

  /**
   * PROGRESO CONSULTABLE, de punta a punta de lo que tarda.
   *
   * `iniciar` antes de la primera llamada a Dynamics y `terminar` en un
   * `finally`: si esto revienta a mitad de camino, el progreso NO puede
   * quedar colgado en "bajando" para siempre -- el proximo sondeo mostraria
   * el avance de un snapshot que ya no existe.
   *
   * El modo `ejemplo` tambien lo registra aunque sea instantaneo: asi el
   * front no tiene dos caminos distintos segun el modo.
   */
  progreso.iniciar(sucursalId);
  let catalogo: CatalogoItemDto[];
  let descartes: DescartesPorStock;
  let criterios: CriteriosSnapshot;
  let sinNombreLargo: string[];
  try {
    const resultado =
      modo === 'ejemplo'
        ? {
            catalogo: obtenerCatalogoEjemplo(),
            descartes: { sinRegistro: 0, stockCero: 0 },
            // El catalogo de ejemplo no pasa por ningun filtro real: decir
            // que si seria la misma mentira que este cambio viene a sacar.
            criterios: { porStock: false, porResponsable: false, porEstadoActivo: false },
            sinNombreLargo: codigosSinNombreLargo(
              PRODUCTOS_EJEMPLO.map((p) => ({ codigo: p.ItemNumber })),
              nombresLargosPorProducto(TRADUCCIONES_EJEMPLO),
            ),
          }
        : await obtenerCatalogoReal(
            tipo,
            almacen,
            (traidos, total) => progreso.reportar(sucursalId, traidos, total),
            limite,
          );
    catalogo = resultado.catalogo;
    descartes = resultado.descartes;
    criterios = resultado.criterios;
    sinNombreLargo = resultado.sinNombreLargo;
    // La OTRA fase lenta: guardar. Son N `create` dentro de una sola
    // transaccion (ver abajo), asi que hasta el commit no hay ni una fila
    // visible -- por eso se marca la fase en vez de seguir contando items.
    progreso.marcarGuardando(sucursalId);
    return await guardarSnapshot({
      sucursalId,
      tipo,
      catalogo,
      descartes,
      criterios,
      sinNombreLargo,
      actorId,
      almacen,
      modo,
      periodoOverride,
    });
  } catch (error) {
    // SEGUNDA BARRERA: si el INSERT se alcanzo pese al pre-chequeo (borde de
    // fin de mes, o dos coordinadores llegando al create a la vez), el
    // @@unique lo frena con P2002. Nunca es un error del servidor: se traduce
    // al mismo 409 honesto, no al 500 generico que mentia.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw conflictoDesdeP2002(error, { sucursalNombre: sucursal.nombre, tipo, periodoAnio, periodoMes });
    }
    throw error;
  } finally {
    progreso.terminar(sucursalId);
  }
}

/**
 * Progreso del snapshot en curso de esa sucursal, o `null` si no hay ninguno.
 * Ver d365.progreso.ts para por que vive en memoria y que numero reporta.
 */
export function progresoDeSnapshot(sucursalId: number): progreso.ProgresoSnapshot | null {
  return progreso.leer(sucursalId);
}

/** El guardado, separado para que `crearSnapshot` pueda envolverlo en el progreso. */
async function guardarSnapshot(args: {
  sucursalId: number;
  tipo: TipoInventario;
  catalogo: CatalogoItemDto[];
  descartes: DescartesPorStock;
  criterios: CriteriosSnapshot;
  sinNombreLargo: string[];
  actorId: number;
  /** `undefined` explícito: el proyecto corre con `exactOptionalPropertyTypes`. */
  almacen: string | undefined;
  modo: ModoCatalogo;
  /**
   * Ver el comentario de `crearSnapshot#periodoOverride`. `undefined` =
   * default de la base (`now()`), como siempre. `| undefined` explícito: el
   * proyecto corre con `exactOptionalPropertyTypes`.
   */
  periodoOverride: { anio: number; mes: number } | undefined;
}): Promise<SnapshotDto> {
  const { sucursalId, tipo, catalogo, descartes, criterios, sinNombreLargo, actorId, almacen, periodoOverride } = args;
  const tomadoEn = new Date();

  /**
   * EL UMBRAL DE MEDIA UNIDAD DE PAQUETE, COPIADO DE LA CONFIG AL INVENTARIO.
   *
   * Es el cable que faltaba: `UMBRAL_MEDIA_UNIDAD_PAQUETE` ya se validaba, se
   * guardaba y se editaba desde la pantalla del Administrador, pero ningun
   * calculo la leia. Estaba la perilla y no el mecanismo.
   *
   * Se COPIA y no se lee en vivo, por lo mismo que `tamanoHoja`: dentro de
   * seis meses la config va a valer otra cosa, y recalcular la liquidacion de
   * agosto con la perilla de hoy le cambiaria el descuento a alguien sobre un
   * sueldo ya pagado.
   *
   * Si la config no esta cargada se deja el default de la columna (0.5, que
   * es "media unidad" tal como lo dijo el cliente) en vez de fallar: un
   * snapshot no se puede caer porque falte una perilla que tiene un valor
   * obvio y ya validado.
   */
  const umbralConfigurado = await prisma.configuracion.findUnique({
    where: { clave: 'UMBRAL_MEDIA_UNIDAD_PAQUETE' },
    select: { valor: true },
  });
  const umbral = Number(umbralConfigurado?.valor);

  const inventario = await prisma.inventario.create({
    // `tipo` se guarda en el inventario: es lo que define QUE universo se
    // conto, y sin el nadie puede saber despues si esos 6.297 items eran
    // "solo responsabilidad del empleado" o un anual incompleto.
    //
    // periodoAnio/periodoMes SOLO se fuerzan con `periodoOverride` (scripts
    // de siembra): sin eso, ni la clave aparece -- el default de la base
    // (`now()`) sigue siendo el camino real, intacto.
    data: {
      sucursalId,
      tipo,
      snapshotItems: catalogo.length,
      snapshotTomadoEn: tomadoEn,
      // Solo si la config trae un numero usable; si no, manda el default de
      // la columna. Un `NaN` acá dejaria el umbral en null y reventaria el
      // calculo mucho mas lejos de donde esta la causa.
      ...(Number.isFinite(umbral) && umbral > 0 && umbral < 1
        ? { umbralMediaUnidadPaquete: umbral }
        : {}),
      ...(periodoOverride ? { periodoAnio: periodoOverride.anio, periodoMes: periodoOverride.mes } : {}),
    },
  });

  if (catalogo.length > 0) {
    // `createMany` no acepta escrituras anidadas (cada item ahora trae una
    // LISTA de empaques, no columnas planas) -- por eso es un create por
    // item envuelto en $transaction, y no un solo createMany masivo.
    await prisma.$transaction([
      ...catalogo.map((item) =>
        prisma.catalogoItem.create({
          data: {
            inventarioId: inventario.id,
            codigo: item.codigo,
            codigoBarras: item.codigoBarras,
            descripcion: item.descripcion,
            // Dato del ERP, no calculado: quien responde por el faltante de
            // este item (ver seCuenta/esDeLaEmpresa). Hasta ahora quedaba
            // NULL en la base y la auditoria no podia distinguirlos.
            esEmpresa: item.esEmpresa,
            // EL DENOMINADOR de la regla del faltante por paquete, congelado
            // con el snapshot igual que todo lo demas: si manana cambia el
            // empaque en Dynamics, el inventario de agosto tiene que seguir
            // diciendo contra que paquete se midio. `null` cuando no se pudo
            // resolver -- y null NO es 1 (ver la columna en schema.prisma).
            empaqueCompra: item.empaqueCompra,
            empaqueCompraSimbolo: item.empaqueCompraSimbolo,
            // Las tres vias del cliente (empresa/paquete/unidad). Se escribe
            // JUNTO a `esEmpresa` y derivada de lo mismo: mientras las dos
            // columnas convivan no pueden discrepar.
            clase: item.clase,
            // Clasificacion COMPLETA (empleado/empresa/null): a diferencia de
            // esEmpresa, distingue 'None'/sin fila -- el export de
            // diferencias filtra por esto. Ver CatalogoItem.responsable.
            responsable: item.responsable,
            // null cuando no hubo dato: nunca 0 (ver CatalogoItemDto.stockErp).
            stockErp: item.stockErp,
            // null cuando no hay fila de precio para la unidad suelta:
            // nunca 0 (ver elegirPrecioVenta).
            precioVenta: item.precioVenta,
            // El ORDEN con el que se van a armar las hojas de conteo. Se
            // guarda con el snapshot y no se recalcula despues: si manana
            // alguien reclasifica un producto en Dynamics, las hojas ya
            // repartidas no pueden cambiar de contenido debajo de quien las
            // esta contando. Mismo criterio que `stockErp`.
            categoria: item.categoria,
            empaques: {
              // `exactOptionalPropertyTypes` no deja `codigoBarras: undefined`
              // explicito -- se omite la clave entera cuando no vino.
              create: item.empaques.map((empaque, orden) => ({
                nombre: empaque.nombre,
                factor: empaque.factor,
                orden,
                ...(empaque.codigoBarras !== undefined ? { codigoBarras: empaque.codigoBarras } : {}),
              })),
            },
          },
        }),
      ),
      /**
       * -----------------------------------------------------------------------
       * Y LA RONDA 1 EN `StockRonda`, EN LA MISMA TRANSACCION.
       * -----------------------------------------------------------------------
       * Desde el cambio del 2026-09-29 cada ronda tiene su propia vara del ERP
       * (ver `StockRonda` en schema.prisma y `d365.stock-ronda.service.ts`). La
       * de la ronda 1 es ESTE snapshot, asi que se escribe ACA -- es el unico
       * lugar donde existe. La migracion de datos relleno los inventarios que ya
       * estaban, pero eso fue de una sola vez: sin esto, un inventario creado de
       * ahora en adelante nace sin la fila de la ronda 1.
       *
       * QUE SE ROMPE SIN ESTO, y no es el calculo: la ronda 1 se resuelve
       * SIEMPRE por `CatalogoItem.stockErp` (ver
       * `auditoria.calculos.ts#stockDeLaMedicion`), asi que ningun numero sale
       * mal. Lo que se rompe es `inventarios.service.ts#activo`, que devuelve
       * `stockDeRondaItems: null` -- y con eso la pantalla del Coordinador marca
       * el paso 1 como PENDIENTE con el catalogo ya traido. La app le pide
       * sincronizar lo que acaba de sincronizar.
       *
       * EN LA MISMA TRANSACCION QUE `catalogo_items`, y eso es el punto: si se
       * escribiera una y no la otra quedaria un inventario con catalogo y sin
       * stock de la ronda 1, que es exactamente el estado que no deberia poder
       * existir. Por eso entra en el array de `$transaction` y no en un `await`
       * aparte despues.
       *
       * SON LA MISMA CIFRA QUE `CatalogoItem.stockErp` y esa es la que manda:
       * esta fila es la copia legible por ronda, no una segunda fuente. Que la
       * ronda 1 fuera el caso especial "esa esta en la otra tabla" garantiza que
       * algun dia alguien lea una y no la otra.
       *
       * `item.stockErp` TAL CUAL, `null` incluido: un item que el ERP no trajo
       * queda en `null` aca tambien. Un 0 afirmaria "el ERP esperaba cero" sobre
       * un dato que nunca existio, y eso se liquida.
       *
       * `tomadoEn` es el del snapshot -- el mismo que `Inventario.snapshotTomadoEn`
       * y el mismo para todas las filas --, no un `now()` por fila: la fecha
       * tiene que decir cuando se bajo esa cifra de Dynamics.
       *
       * -----------------------------------------------------------------------
       * CUANTO CUESTA -- MEDIDO el 2026-09-29 contra la base de desarrollo
       * -----------------------------------------------------------------------
       * Las dos escrituras del guardado, sobre items reales:
       *
       *        985 items   catalogo   250 ms   stock_rondas   21 ms   (+8,4%)
       *      6.297 items   catalogo 1.525 ms   stock_rondas  135 ms   (+8,9%)
       *     11.863 items   catalogo 2.962 ms   stock_rondas  223 ms   (+7,5%)
       *
       * O sea ~8% MAS DE LA FASE DE GUARDADO, y esa fase no es la que se siente:
       * el snapshot lo domina Dynamics (~90 s por 951 items, medido el
       * 2026-09-05; varios minutos con el catalogo anual). Sobre el total, los
       * 223 ms del peor caso son menos del 0,2%. Es un `createMany` por cada
       * 5.000 filas contra 11.863 `create` individuales: por eso cuesta un
       * orden de magnitud menos que el catalogo aunque escriba las mismas filas.
       */
      ...lotesDeFilas(
        catalogo.map((item) => ({
          inventarioId: inventario.id,
          numeroConteo: 1,
          codigo: item.codigo,
          stockErp: item.stockErp,
          tomadoEn,
        })),
      ).map((lote) => prisma.stockRonda.createMany({ data: lote })),
    ]);
  }

  /**
   * Queda registrado CUANTOS quedaron afuera y por que. No es telemetria:
   * es la respuesta a "por que esta hoja no trae tal producto", que alguien
   * va a preguntar, y sin esto habria que volver a correr el snapshot para
   * contestarla.
   */
  await registrarAuditoria({
    actorId,
    accion: 'inventario.snapshot',
    entidad: 'inventario',
    entidadId: inventario.id,
    detalle: {
      tipo,
      almacen: almacen ?? null,
      itemsContables: catalogo.length,
      descartadosSinRegistro: descartes.sinRegistro,
      descartadosStockCero: descartes.stockCero,
      sinNombreLargo: sinNombreLargo.length,
      codigosSinNombreLargo: sinNombreLargo,
    },
  });
  console.log(
    `[snapshot] inventario ${inventario.id}: ${catalogo.length} items, ` +
      `${sinNombreLargo.length} sin nombre largo en Dynamics (quedan con el SearchName)` +
      (sinNombreLargo.length > 0 ? `: ${sinNombreLargo.join(', ')}` : ''),
  );

  return {
    inventarioId: inventario.id,
    items: catalogo.length,
    tomadoEn: tomadoEn.toISOString(),
    descartados: descartes,
    criterios,
    sinNombreLargo: sinNombreLargo.length,
  };
}
