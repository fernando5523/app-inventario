/**
 * EL NOMBRE LARGO EN LA BAJADA REAL (paso 1 del Coordinador). Pedido de la
 * 351 (16/12/2026): «la descripcion del producto debe de salir completo».
 * Dynamics se simula por entidad: lo que se prueba es que la bajada pide
 * ProductTranslations, que la descripcion guardada es ese nombre, que el
 * SearchName queda solo para quien no lo tiene y que el resultado lo cuenta.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../config/database', () => ({
  prisma: {
    sucursal: { findUnique: vi.fn() },
    inventario: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: 7 }) },
    catalogoItem: { create: vi.fn().mockResolvedValue({}) },
    stockRonda: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    configuracion: { findUnique: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn((arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as () => unknown)())),
  },
}));
vi.mock('../../shared/auditoria', () => ({ registrarAuditoria: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./d365-auth.service', () => ({
  d365AuthService: { isConfigured: vi.fn().mockResolvedValue(true), getDataAreaId: vi.fn().mockResolvedValue('trv') },
}));
vi.mock('./d365-entity.service', () => ({ d365EntityService: { obtenerTodos: vi.fn() } }));

import { prisma } from '../../config/database';
import { registrarAuditoria } from '../../shared/auditoria';
import { d365EntityService } from './d365-entity.service';
import { crearSnapshot } from './d365-catalogo.service';

const FILAS: Record<string, unknown[]> = {
  ReleasedProductsV2: [
    { ItemNumber: '100', SearchName: 'BOLIVARDETCUIDADOTOT', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'U' },
    { ItemNumber: '200', SearchName: 'SINNOMBRELARGO', InventoryUnitSymbol: 'U.', PurchaseUnitSymbol: 'U' },
  ],
  ProductBarcodesV2: [
    // Dynamics puede seguir mandando ProductDescription: ya no se usa.
    { ItemNumber: '100', Barcode: '775001', ProductDescription: 'BOLIVAR 140G', ProductQuantity: 0, IsDefaultDisplayedBarcode: 'No' },
  ],
  WarehousesOnHandV2: [
    { ItemNumber: '100', InventoryWarehouseId: 'ALM351', OnHandQuantity: 5 },
    { ItemNumber: '200', InventoryWarehouseId: 'ALM351', OnHandQuantity: 3 },
  ],
  ProductTranslations: [
    { ProductNumber: '100', LanguageId: 'en-us', ProductName: 'BOLIVAR DETERGENT TOTAL CARE' },
    { ProductNumber: '100', LanguageId: 'es', ProductName: 'DETERGENTE BOLIVAR CUIDADO TOTAL 750G' },
  ],
};

beforeEach(() => {
  vi.mocked(prisma.sucursal.findUnique).mockResolvedValue({ id: 1, nombre: 'Market Raymondi', almacenId: 'ALM351' } as never);
  vi.mocked(d365EntityService.obtenerTodos).mockImplementation((async (entidad: string) => FILAS[entidad] ?? []) as never);
});

describe('crearSnapshot real: la descripcion es el nombre largo de Dynamics', () => {
  it('guarda el nombre largo en español, deja el SearchName solo al que no tiene y lo cuenta', async () => {
    const resultado = await crearSnapshot(1, 'real', 'anual');

    expect(vi.mocked(d365EntityService.obtenerTodos).mock.calls.some((c) => c[0] === 'ProductTranslations')).toBe(true);
    const barras = vi.mocked(d365EntityService.obtenerTodos).mock.calls.find((c) => c[0] === 'ProductBarcodesV2');
    expect(String((barras![1] as { $select: string }).$select)).not.toContain('ProductDescription');

    const guardados = new Map(
      vi.mocked(prisma.catalogoItem.create).mock.calls.map((c) => {
        const d = c[0]!.data as { codigo: string; descripcion: string };
        return [d.codigo, d.descripcion] as const;
      }),
    );
    expect(guardados.get('100')).toBe('DETERGENTE BOLIVAR CUIDADO TOTAL 750G');
    expect(guardados.get('200')).toBe('SINNOMBRELARGO');

    expect(resultado.sinNombreLargo).toBe(1);
    const auditoria = vi.mocked(registrarAuditoria).mock.calls.at(-1)![0] as { detalle: Record<string, unknown> };
    expect(auditoria.detalle).toMatchObject({ sinNombreLargo: 1, codigosSinNombreLargo: ['200'] });
  });

  it('si ProductTranslations falla, el snapshot falla: no se guarda un inventario entero con el nombre corto', async () => {
    vi.mocked(d365EntityService.obtenerTodos).mockImplementation((async (entidad: string) => {
      if (entidad === 'ProductTranslations') throw new Error('404 ProductTranslations');
      return FILAS[entidad] ?? [];
    }) as never);
    await expect(crearSnapshot(1, 'real', 'anual')).rejects.toThrow('ProductTranslations');
  });
});
