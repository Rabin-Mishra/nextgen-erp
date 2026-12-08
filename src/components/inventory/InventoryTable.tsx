"use client";

import { type ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../shared/DataTable";
import { Badge } from "../ui/badge";
import type { InventoryItemSchema } from "@/modules/inventory/types";
import { Button } from "../ui/button";
import AdjustStockModal from "./AdjustStockModal";
import EditProductModal from "./EditProductModal";
import { useState, useTransition, useEffect } from "react";
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { deleteInventoryProduct } from "@/modules/inventory/actions";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { formatUomDisplay } from "@/lib/uom";
import { hasPermission } from "@/auth/permissions";
import { Role } from "@/lib/constants";

interface InventoryTableProps {
  items: InventoryItemSchema[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
  };
  searchQuery: string;
  role?: string;
}

export function InventoryTable({ items, pagination, searchQuery, role }: InventoryTableProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const [selectedStockId, setSelectedStockId] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);

  const [localSearch, setLocalSearch] = useState(searchQuery);

  // Sync local search state with searchQuery prop when it changes
  useEffect(() => {
    setLocalSearch(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    const urlSearch = searchParams.get("search") ?? "";
    // If the local search matches the search in URL, do nothing to prevent reset loops on page changes
    if (localSearch === urlSearch) {
      return;
    }

    const timer = setTimeout(() => {
      const current = new URLSearchParams(Array.from(searchParams.entries()));
      if (localSearch) {
        current.set("search", localSearch);
      } else {
        current.delete("search");
      }
      current.set("page", "1"); // reset to page 1 on search
      router.push(`${pathname}?${current.toString()}`);
    }, 350);

    return () => clearTimeout(timer);
  }, [localSearch, pathname, router, searchParams]);

  const handlePageChange = (pageIndex: number) => {
    const current = new URLSearchParams(Array.from(searchParams.entries()));
    current.set("page", String(pageIndex + 1));
    router.push(`${pathname}?${current.toString()}`);
  };

  const tablePagination = {
    pageIndex: pagination.page - 1,
    pageSize: pagination.pageSize,
    pageCount: Math.ceil(pagination.total / pagination.pageSize),
    totalItems: pagination.total,
  };

  const handleDeleteProduct = (productId: string, productName: string) => {
    if (!confirm(`Are you sure you want to delete "${productName}"? This will permanently erase this product record.`)) {
      return;
    }

    startTransition(async () => {
      try {
        const res = await deleteInventoryProduct(productId);
        if (res.success) {
          toast.success(`Product "${productName}" deleted successfully.`);
          router.refresh();
        }
      } catch (err: any) {
        toast.error(err.message || "Failed to delete product");
      }
    });
  };

  const columns: ColumnDef<InventoryItemSchema, any>[] = [
    {
      accessorKey: "productCode",
      header: "Product",
      filterFn: (row, columnId, filterValue) => {
        const query = String(filterValue).toLowerCase().trim();
        if (!query) return true;
        const productName = (row.original.name || "").toLowerCase();
        const brandName = (row.original.brand || "").toLowerCase();
        const warehouseName = (row.original.warehouse || "").toLowerCase();
        return (
          productName.includes(query) ||
          brandName.includes(query) ||
          warehouseName.includes(query)
        );
      },
      cell: ({ row }) => (
        <div className="space-y-1 whitespace-normal min-w-[200px] max-w-[340px]">
          <div className="text-sm font-medium text-zinc-900 dark:text-zinc-50">{`${row.original.productCode} · ${row.original.name}`}</div>
          <div className="text-xs text-zinc-500 dark:text-zinc-400">{row.original.category ?? "Uncategorized"}</div>
        </div>
      ),
    },
    {
      accessorKey: "brand",
      header: "Brand",
      cell: ({ row }) => (
        <span className="font-bold text-zinc-950 dark:text-zinc-50">
          {row.original.brand ?? "—"}
        </span>
      ),
    },
    {
      accessorKey: "warehouse",
      header: "Warehouse",
    },
    {
      accessorKey: "quantity",
      header: "Available",
      cell: ({ row }) => {
        const display = formatUomDisplay(
          row.original.quantity,
          row.original.altSalesConversionFactor || row.original.purchaseConversionFactor,
          row.original.unit,
          row.original.altSalesUnit || row.original.purchaseUnit
        );
        return (
          <span className="font-bold font-mono text-emerald-600 dark:text-emerald-400">
            {display}
          </span>
        );
      },
    },
    {
      accessorKey: "reservedQty",
      header: "Reserved",
      cell: ({ row }) => {
        const display = formatUomDisplay(
          row.original.reservedQty,
          row.original.altSalesConversionFactor || row.original.purchaseConversionFactor,
          row.original.unit,
          row.original.altSalesUnit || row.original.purchaseUnit
        );
        return (
          <span className="font-bold font-mono text-amber-600 dark:text-amber-50">
            {display}
          </span>
        );
      },
    },
    {
      accessorKey: "reorderLevel",
      header: "Reorder Level",
      cell: ({ row }) => (
        <span className="font-bold font-mono text-rose-500 dark:text-rose-400">
          {row.original.reorderLevel} {row.original.unit}
        </span>
      ),
    },
    {
      accessorKey: "status",
      header: "Status",
      cell: ({ row }) => (
        <Badge variant={row.original.status === "reorder" ? "destructive" : "secondary"}>
          {row.original.status === "reorder" ? "Reorder" : "Healthy"}
        </Badge>
      ),
    },
  ];

  const canEdit = hasPermission(role as Role, "inventory", "edit");
  const canDelete = hasPermission(role as Role, "inventory", "delete");

  if (canEdit || canDelete) {
    columns.push({
      id: 'actions',
      header: 'Actions',
      cell: ({ row }) => (
        <div className="flex items-center gap-1.5">
          {canEdit && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setSelectedStockId(row.original.id)} className="h-8 px-2.5 rounded-lg text-zinc-600 hover:text-zinc-950 font-bold border border-zinc-150">
                Adjust
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSelectedProductId(row.original.productId)} className="h-8 px-2.5 rounded-lg text-amber-600 hover:text-amber-700 hover:bg-amber-50 font-bold border border-amber-200">
                Edit
              </Button>
            </>
          )}
          {canDelete && (
            <Button
              size="sm"
              variant="ghost"
              disabled={isPending}
              onClick={() => handleDeleteProduct(row.original.productId, row.original.name)}
              className="h-8 px-2.5 rounded-lg text-rose-600 hover:text-rose-700 hover:bg-rose-50 font-bold border border-rose-200 flex items-center gap-1"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete
            </Button>
          )}
        </div>
      ),
    });
  }

  columns.push({
    accessorKey: "lastUpdated",
    header: "Last Updated",
    cell: ({ row }) => <span className="text-sm text-zinc-500 dark:text-zinc-400">{new Date(row.original.lastUpdated).toLocaleString()}</span>,
  });

  return (
    <>
      <DataTable
        columns={columns}
        data={items}
        searchPlaceholder="Search products, brands, warehouses..."
        searchValue={localSearch}
        onSearchChange={setLocalSearch}
        pagination={tablePagination}
        onPageChange={handlePageChange}
      />

      <div className="flex items-center justify-between mt-4">
        <div />
        <div className="flex items-center gap-2">
          <a className="btn" href="/api/inventory/export">Export CSV</a>
        </div>
      </div>

      {selectedStockId && (
        <AdjustStockModal initialStockId={selectedStockId} stocks={items} open={true} onOpenChange={(o) => { if (!o) setSelectedStockId(null); }} />
      )}

      {selectedProductId && (
        <EditProductModal productId={selectedProductId} open={true} onOpenChange={(o) => { if (!o) setSelectedProductId(null); }} />
      )}
    </>
  );
}
