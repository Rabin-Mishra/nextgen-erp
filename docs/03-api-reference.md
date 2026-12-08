# API and Server Actions Reference — NextGen Interior & Waterproofing ERP

## SECTION 1: API Overview

NextGen Interior And Waterproofing ERP is designed around a hybrid API architecture. The application leverages **Next.js Server Actions** as its primary mutation and remote procedure call (RPC) mechanism, providing direct type-safety between React components and the database. 

Traditional **REST API Routes** are reserved exclusively for file-based streams (such as Excel spreadsheets exports), public/external lookups, and specialized transactional endpoints.
- **Authentication Safeguard**: Every mutation verify-hooks session authentication inside the transaction bounds using NextAuth credentials.
- **Strict Parameter Guards**: Parameter payloads are parsed and validated at runtime using strict Zod schemas, mitigating parameter pollution and injection attacks.

```mermaid
graph LR
  subgraph "Pattern A: Server Actions (Mutations & RPC)"
    CA[Client Component] -->|type-safe call| SA[Server Action]
    SA --> ZV[Zod schema parse]
    ZV --> AU[Session Role Check]
    AU --> DB[(PostgreSQL DB)]
    DB --> RV[revalidatePath/Router refresh]
    RV --> CA
  end

  subgraph "Pattern B: REST API Routes (Data Exports & Feeds)"
    CC[Client Component] -->|HTTP GET/POST| AR[/api/inventory/*]
    AR --> DB2[(PostgreSQL DB)]
    DB2 --> JSON[JSON / Stream StreamResponse]
    JSON --> CC
  end
```

---

## SECTION 2: REST API Routes

### 1. `GET /api/inventory/lookups`
- **Purpose**: Fetches active categories, brands, warehouses and suppliers for inventory dropdown lists.
- **Authentication**: Logged-in user with `inventory:view` (`checkServerPermission`).
- **Response Format**: `application/json`
- **Success Response (200 OK)**:
  ```json
  {
    "categories": [{"id": "cat-1", "name": "Cement"}],
    "brands": [{"id": "brd-1", "name": "Maruti"}],
    "warehouses": [{"id": "wh-1", "name": "Main Warehouse"}],
    "suppliers": [{"id": "sup-1", "name": "Supplier A"}]
  }
  ```
- **Error Codes**: `401 Unauthorized` (no session), `403 Forbidden` (no `inventory:view`)

### 2. `POST /api/inventory/create`
- **Purpose**: Programmatic endpoint to register new master products.
- **Authentication**: Logged-in user; the underlying action requires `inventory:create`. The acting user is taken from the session.
- **Request Body**:
  ```json
  {
    "name": "Wall Putty White 40Kg",
    "categoryId": "cat-putty",
    "brandId": "brd-birla",
    "unit": "BAG",
    "minStockLevel": 10,
    "reorderLevel": 15
  }
  ```
- **Success Response (201 Created)**:
  ```json
  {
    "success": true,
    "productId": "itm-putty-40",
    "code": "ITM-0004"
  }
  ```
- **Error Codes**: `401 Unauthorized` (no session), `400 Bad Request` (validation failure or permission denied by the action)

### 3. `POST /api/inventory/adjust`
- **Purpose**: Adjusts inventory stocks for audit corrections.
- **Authentication**: Logged-in user; the underlying action requires `inventory:edit`. The acting user is taken from the session.
- **Request Body**:
  ```json
  {
    "productId": "itm-cement",
    "warehouseId": "wh-main",
    "adjustmentQty": -5,
    "notes": "Damaged during warehouse transit"
  }
  ```
- **Success Response (200 OK)**:
  ```json
  {
    "success": true,
    "stockId": "stk-cement-main",
    "newAvailableQuantity": 150
  }
  ```
- **Error Codes**: `401 Unauthorized` (no session), `400 Bad Request` (validation failure or permission denied by the action)

### 4. `GET /api/inventory/export`
- **Purpose**: Downloads a CSV of every inventory stock row (product, warehouse, quantity, reserved quantity, reorder level, last updated).
- **Authentication**: Logged-in user with `inventory:export` (`checkServerPermission`).
- **Response Format**: `text/csv` (attachment)
- **Error Codes**: `401 Unauthorized` (no session), `403 Forbidden` (no `inventory:export`)

---

## SECTION 3: Inventory Server Actions

These actions reside within `src/modules/inventory/actions.ts` and manage master data catalogs and stock adjustments.

### `createInventoryItem(data)`
- **Purpose**: Creates a new product card, establishes variant pricing, and hooks empty stock tracking rows.
- **Authentication**: `checkServerPermission("inventory", "create")`. The creator is the logged-in user (`getActingUserId()`), never a client-supplied id.
- **Parameters**:
  - `data` (`CreateInventoryItemInput`): Object containing name, unit, minStockLevel, reorderLevel, categoryId, and brandId.
- **Returns**: `{ success: boolean; data?: Product; error?: string }`
- **Database Operations**: `Prisma.product.create`
- **Side Effects**: Generates unique `ITM-XXXX` prefix code and posts a `CREATE` audit log.
- **Throws When**: Unique constraints on product name or code are violated.

### `adjustInventoryQuantity(stockId, adjustment, newReorderLevel?, notes?)`
- **Purpose**: Performs a physical stock correction.
- **Authentication**: `checkServerPermission("inventory", "edit")`. The acting user is the logged-in user (`getActingUserId()`).
- **Parameters**:
  - `stockId` (`string`): Target `InventoryStock` record ID.
  - `adjustment` (`number`): Positive or negative quantity offset.
  - `newReorderLevel` (`number`, optional), `notes` (`string`, optional).
- **Returns**: `{ success: boolean; data?: InventoryStock; error?: string }`
- **Database Operations**: Multi-row `$transaction` writing:
  - `Prisma.inventoryStock.update` (quantity offset incremented/decremented).
  - `Prisma.stockTransaction.create` (registers `ADJUSTMENT_IN` or `ADJUSTMENT_OUT`).
- **Throws When**: Available quantities would drop below zero.

### `getInventoryAlerts()`
- **Purpose**: Identifies items currently below their registered `minStockLevel`.
- **Authentication**: `checkServerPermission("inventory", "view")`.
- **Returns**: `{ success: boolean; data?: Array<{ id: string; name: string; available: number; minLimit: number }> }`
- **Database Operations**: `Prisma.product.findMany` with custom filters summing stock entries.

---

## SECTION 4: Purchase Server Actions

These actions reside within `src/modules/purchase/actions.ts` and coordinate supplier accounts and stock inbound dispatches.

```mermaid
stateDiagram-v2
  [*] --> DRAFT : createPurchaseOrder()
  DRAFT --> ORDERED : submitPurchaseOrder()
  DRAFT --> CANCELLED : cancelPurchaseOrder()
  DRAFT --> [*] : deletePurchaseOrder()
  ORDERED --> PARTIAL : receiveGoods() partial
  ORDERED --> RECEIVED : receiveGoods() full
  ORDERED --> CANCELLED : cancelPurchaseOrder()
  PARTIAL --> PARTIAL : receiveGoods() still partial
  PARTIAL --> RECEIVED : receiveGoods() completes all
  CANCELLED --> [*] : deletePurchaseOrder()
```

### `createPurchaseOrder(data)`
- **Purpose**: Creates a draft purchase order.
- **Authentication**: `checkServerPermission("purchase", "create")`. The creator is the logged-in user (`getActingUserId()`).
- **Parameters**: `data` (`CreatePurchaseOrderInput` schema).
- **Returns**: `{ success: boolean; data?: PurchaseOrder }`
- **Database Operations**: `Prisma.purchaseOrder.create`, `Prisma.purchaseOrderItem.create`.

### `receiveGoods(data)`
- **Purpose**: Receives bulk supply deliveries at a specific warehouse.
- **Authentication**: `checkServerPermission("purchase", "edit")`. The acting user is the logged-in user (`getActingUserId()`).
- **Parameters**: `data` containing `purchaseOrderId`, `warehouseId`, and an array of `{ productId, receivedQty }`.
- **Returns**: `{ success: boolean; error?: string }`
- **Database Operations**: Multi-row `$transaction` writing:
  - Increments `orderedOrderItem.receivedQty`.
  - Upserts `inventoryStock` per warehouse.
  - Creates `stockTransaction` of type `PURCHASE_IN`.
  - Auto-updates `purchaseOrder.status` to `RECEIVED` or `PARTIAL`.
- **Throws When**: Received quantity exceeds remaining ordered balance.

### `createPurchaseReturn(data)`
- **Purpose**: Logs defective materials shipped back to suppliers.
- **Returns**: `{ success: boolean; data?: PurchaseReturn }`
- **Side Effects**: Debits supplier balance ledger and decrements warehouse stocks.

---

## SECTION 5: Sales Server Actions

These actions reside within `src/modules/sales/actions.ts` and manage customers, payment registrations, invoicing, and return credits.

```mermaid
stateDiagram-v2
  [*] --> DRAFT : createInvoice(initialPayment = 0)
  [*] --> SENT : createInvoice(credit sales)
  [*] --> PAID : createInvoice(full cash checkout)
  DRAFT --> SENT : manual print / dispatch
  DRAFT --> CANCELLED : cancelInvoice()
  SENT --> PARTIAL : recordSalePayment() partial payment
  SENT --> PAID : recordSalePayment() final clearing
  PARTIAL --> PAID : recordSalePayment() final clearing
  SENT --> OVERDUE : automatic due date pass
  OVERDUE --> PAID : recordSalePayment()
  CANCELLED --> [*]
```

### `createInvoice(data)`
- **Purpose**: Commits sales, reserves or decrements stock, issues ledger credit bounds, and triggers double-entry balances.
- **Authentication**: `checkServerPermission("sales", "create")`. The creator is the logged-in user (`getActingUserId()`).
- **Parameters**: `data` (`CreateInvoiceInput` schema containing customer, items, invoice type, tax, and optional initial payment).
- **Returns**: serialized `SalesInvoice` object.
- **Database Operations**: Atomic `$transaction` writing to:
  - `salesInvoice` (inserts billing headers)
  - `salesInvoiceItem` (inserts item lists)
  - `inventoryStock` (decrements stock balances)
  - `stockTransaction` (inserts `SALE_OUT` entry)
  - `ledgerEntry` (DEBITS customer ledger account with full invoice value)
  - `payment` & `cashBookEntry` (credits payment if initial deposit made)

### `createSalesReturn(data)`
- **Purpose**: Logs credit note returns for products sent back by clients.
- **Authentication**: `checkServerPermission("sales", "create")`. The acting user is the logged-in user (`getActingUserId()`).
- **Parameters**: `data` (`CreateReturnInput` schema containing return quantities per item).
- **Returns**: Net adjusted `SalesInvoice` card.
- **Database Operations**: Atomic `$transaction` writing to:
  - `salesReturn` & `salesReturnItem` (creates return credit note)
  - `inventoryStock` (increments available quantities)
  - `stockTransaction` (inserts `RETURN_IN` entry)
  - `ledgerEntry` (posts CREDIT entry to customer balance, decreasing outstanding dues)
  - `cashBookEntry` (posts `PAID` outflow refund entry if cash refund given)
  - `salesInvoice` (updates `totalAmount` and `balanceAmount` to the net adjusted figures)

### Pricing & Tax Calculations Logic:
```mermaid
flowchart TD
  NewInvoice[New Invoice Initiated] --> ChannelType{Invoice Type?}
  ChannelType -->|RETAIL| RP[Use retailPrice from ProductVariant]
  ChannelType -->|WHOLESALE| WP[Use wholesalePrice from ProductVariant]
  ChannelType -->|PROJECT| PP[Use projectPrice from ProductVariant]
  RP & WP & PP --> Discount[Deduct line item discount %]
  Discount --> VAT{Apply VAT?}
  VAT -->|Yes 13%| VATC[Calculate and add 13% VAT to taxable subtotal]
  VAT -->|No| NOVAT[VAT is 0.00]
  VATC & NOVAT --> Total[Calculate grand totalAmount]
  Total --> Payment{Payment received?}
  Payment -->|Full Cash| PAID[Invoice status: PAID]
  Payment -->|Partial Deposit| PARTIAL[Invoice status: PARTIAL]
  Payment -->|Zero / Credit| CREDIT[Invoice status: SENT]
```

---

## SECTION 6: Accounting Server Actions

These actions reside within `/src/modules/accounting/` and coordinate bookkeeping records.

```mermaid
flowchart LR
  subgraph "Purchase Event"
    GR[Goods Received] --> SL[Supplier Ledger CREDIT\nIncreases payables balance]
  end
  subgraph "Supplier Settlement"
    PM[Payment Dispatched] --> SLD[Supplier Ledger DEBIT\nDecreases payables balance]
  end
  subgraph "Sales Invoicing"
    INV[Sales Invoice Created] --> CLD[Customer Ledger DEBIT\nIncreases receivables balance]
  end
  subgraph "Customer Settlement"
    PAY[Payment Received] --> CLC[Customer Ledger CREDIT\nDecreases receivables balance]
  end
```

### `createFixedAssetAction(data)`
- **Purpose**: Registers high-value company assets (machinery, store vehicles).
- **Authentication**: `checkServerPermission("ledger", "create")` (SUPERADMIN, OWNER, MANAGER).
- **Database Operations**: `Prisma.fixedAsset.create`.

### `runDepreciationAction()`
- **Purpose**: Iterates over all active fixed assets and posts monthly depreciation entries based on straight-line or declining balance methods.
- **Authentication**: `checkServerPermission("ledger", "approve")` (SUPERADMIN, OWNER).
- **Database Operations**: Multi-row `$transaction` updating `currentValue` in `fixedAsset` and creating `depreciationEntry` logs.

---

## SECTION 7: Auth Server Actions

These actions reside within `src/modules/auth/actions.ts` and handle the password-recovery OTP flow.
`requestPasswordReset`, `verifyOTP`, `resetPasswordWithToken` and `resendOTP` are intentionally public
(the user is logged out); every other action in this file requires a session.

```mermaid
sequenceDiagram
  actor User
  participant FP as /forgot-password & /verify-otp pages
  participant Action as Server Action
  participant DB as Database
  participant Resend as Resend API

  User->>FP: Enter email address
  FP->>Action: requestPasswordReset(email)
  Action->>DB: Find ACTIVE user by email (case-insensitive)
  alt Active user found and not throttled (60 s cooldown, max 4 OTPs / 30 min)
    Action->>Action: otp = crypto.randomInt(100000, 1000000)
    Action->>Action: bcrypt.hash(otp, 12)
    Action->>DB: Invalidate old tokens, INSERT PasswordResetToken (expires 10 min)
    Action->>Resend: sendOTPEmail(user.email, otp)
  end
  Note over Action: Identical response for unknown, inactive and existing accounts,<br/>padded to a minimum duration (no account enumeration).
  Action-->>FP: { success: true, ref: base64url(email), maskedEmail }
  User->>FP: Enter 6-digit OTP
  FP->>Action: verifyOTP(ref, otp)
  Action->>DB: attempts = attempts + 1 (atomic), reject after 5
  Action->>Action: bcrypt.compare(otp, token.otpHash)
  Action-->>FP: { success: true, resetToken } or one generic error message
  User->>FP: New password
  FP->>Action: resetPasswordWithToken(resetToken, newPassword)
  Action->>DB: UPDATE user.passwordHash, mark all unused tokens used, audit log
  Action-->>FP: { success: true }
```

---

## SECTION 8: RBAC Permission Matrix

The source of truth is `src/auth/permissions.ts` (`hasPermission(role, module, action)`).
"All" means `view, create, edit, delete, export, approve`; "—" means no access.

| Module | SUPERADMIN | OWNER | MANAGER | SALES_STAFF | PURCHASE_STAFF | VIEWER |
|--------|------------|-------|---------|-------------|----------------|--------|
| dashboard | All | All | All | view | view | view |
| inventory | All | All | All | view, create, edit | All | view |
| purchase | All | All | All | — | All | view |
| sales | All | All | All | All | — | view |
| projects | All | All | All | view, create, edit | view, create, edit | view |
| ledger | All | All | view, create, edit | — | — | view |
| cashbook | All | All | All | view, create, edit | view, create, edit | view |
| reports | All | All | All | — | — | view |
| users | All | view | — | — | — | — |
| expenses | All | All | All | view | view | view |
| incomes | All | All | All | view | view | view |

Enforcement:
- **Pages**: `src/proxy.ts` requires `view` on the module named by the first URL segment
  (`/assets` and `/settings` are not in its module list and only require login).
- **Server actions and API routes**: each one calls `checkServerPermission(module, action)`
  (or `getCurrentUser()` plus an explicit role check for user, settings and backup actions).
  Customer/supplier ledger reads require `dashboard:view` because the dashboard search
  widget opens them for every role.
- Users, warehouse, fiscal-year, business-settings and backup actions use explicit role
  checks in `src/modules/users/actions.ts`, `src/modules/settings/actions.ts` and
  `src/modules/auth/actions.ts` rather than the matrix.

---

## SECTION 9: Error Handling Patterns

Every Server Action conforms to a strict unified response structure:

- **Success Standard**: `{ success: true, data: T }`
- **Failure Standard**: `{ success: false, error: string, code: string }`

### Common System Error Codes:

| Error Code | HTTP Equiv | Root Cause | Example Scenario |
|------------|------------|------------|------------------|
| **`UNAUTHORIZED`** | 401 | Missing or expired JWT session. | User calls createInvoice after session has expired. |
| **`FORBIDDEN`** | 403 | Authenticated, but has insufficient role permission. | Sales Staff attempts to edit warehouse settings. |
| **`VALIDATION_ERROR`** | 400 | Zod parsing failed due to input type mismatches. | Quantities sent as text instead of positive integer. |
| **`INSUFFICIENT_STOCK`** | 409 | Inventory available quantity is lower than required. | Attempting to invoice 50 bags when only 5 exist. |
| **`DUPLICATE_CODE`** | 409 | Violation of unique constraints in indexes. | Registering a new product with an existing code. |
| **`NOT_FOUND`** | 444 | Record ID does not exist in databases. | Querying getInvoiceById with a bad UUID string. |
