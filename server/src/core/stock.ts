import type { PoolClient } from 'pg';
import { one } from '../db/pool';
import { badRequest } from '../http/errors';

export type MovementType = 'in' | 'out' | 'transfer_in' | 'transfer_out' | 'adjustment';

export interface MovementInput {
  product_id: string;
  warehouse_id: string;
  type: MovementType;
  quantity: number; // positive for in/out/transfer, signed delta for adjustment
  reference?: string | null;
  notes?: string | null;
}

export interface MovementResult {
  quantity: number;
  skipped: boolean;
}

/**
 * Apply a stock movement inside an existing transaction. Enforces tenant
 * ownership of product and warehouse and never allows negative stock.
 */
export async function applyStockMovement(c: PoolClient, companyId: string, userId: string | null, mv: MovementInput): Promise<MovementResult> {
  const product = await one<{ name: string; type: string }>(c, 'SELECT name, type FROM products WHERE id = $1 AND company_id = $2', [mv.product_id, companyId]);
  if (!product) throw badRequest('Product not found in this company');
  const warehouse = await one(c, 'SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2', [mv.warehouse_id, companyId]);
  if (!warehouse) throw badRequest('Warehouse not found in this company');
  if (product.type === 'service') return { quantity: 0, skipped: true };

  if (mv.type === 'adjustment') {
    if (!Number.isFinite(mv.quantity) || mv.quantity === 0) throw badRequest('Adjustment quantity must be a non-zero number');
  } else if (!(mv.quantity > 0)) {
    throw badRequest('Quantity must be greater than zero');
  }

  const level = await one<{ id: string; quantity: string }>(
    c,
    'SELECT id, quantity FROM stock_levels WHERE company_id = $1 AND product_id = $2 AND warehouse_id = $3 FOR UPDATE',
    [companyId, mv.product_id, mv.warehouse_id],
  );
  const current = level ? Number(level.quantity) : 0;

  let next: number;
  if (mv.type === 'in' || mv.type === 'transfer_in') {
    next = current + mv.quantity;
  } else if (mv.type === 'out' || mv.type === 'transfer_out') {
    if (current < mv.quantity) throw badRequest(`Insufficient stock for ${product.name}: ${current} available, ${mv.quantity} requested`);
    next = current - mv.quantity;
  } else {
    next = current + mv.quantity;
    if (next < 0) throw badRequest(`Adjustment would make stock for ${product.name} negative (${current} available)`);
  }

  const round = Math.round(next * 10000) / 10000;
  if (level) {
    await c.query('UPDATE stock_levels SET quantity = $1, updated_at = now() WHERE id = $2', [round, level.id]);
  } else if (round !== 0) {
    await c.query('INSERT INTO stock_levels (company_id, product_id, warehouse_id, quantity) VALUES ($1, $2, $3, $4)', [companyId, mv.product_id, mv.warehouse_id, round]);
  }

  const signed = mv.type === 'out' || mv.type === 'transfer_out' ? -Math.abs(mv.quantity) : mv.quantity;
  await c.query(
    'INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [companyId, mv.product_id, mv.warehouse_id, mv.type, signed, mv.reference ?? null, mv.notes ?? null, userId],
  );
  return { quantity: round, skipped: false };
}
