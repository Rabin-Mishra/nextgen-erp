import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getCurrentUser } from '@/auth/session';
import { checkServerPermission } from '@/auth/permissions.server';

export async function GET() {
  const user = await getCurrentUser();
  if (!user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    await checkServerPermission('inventory', 'view');
  } catch {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const db = await getDb();

  const [categories, brands, warehouses, suppliers] = await Promise.all([
    db.category.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    db.brand.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    db.warehouse.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    db.supplier.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
  ]);

  return NextResponse.json({ categories, brands, warehouses, suppliers });
}
