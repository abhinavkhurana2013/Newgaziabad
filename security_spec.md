# Firestore Security Specification

## 1. Data Invariants
1. **Default-Deny Catch-All**: All paths not explicitly permitted default to `allow read, write: if false;`.
2. **Verified Admin Writes Only**: Public visitors can read `markets` and `daily_results` (neither contains PII), while ALL creates, updates, and deletes across `markets`, `daily_results`, `admins`, and `admin_settings` require `request.auth != null && request.auth.token.email_verified == true` AND verified admin membership (`request.auth.token.email == 'abhinavkhurana2013@gmail.com'` or `exists(/databases/$(database)/documents/admins/$(request.auth.uid))`).
3. **Zero PII Exposure**: `admins/{userId}` and `admin_settings/{settingId}` forbid `list` queries and block all reads from non-admins.
4. **Strict Schema & Size Bounds**: Every document enforces exact key allowlists (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update), strict string `.size()` bounds, regex-guarded IDs (`^[a-zA-Z0-9_-]+$`), and server-enforced timestamps (`request.time`).
5. **Immutable Identity & Creation Timestamps**: `id` and `createdAt` cannot change after creation; `updatedAt` must equal `request.time`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Market Create**: Anonymous visitor attempts `POST /markets/m-99` with valid schema -> Denied (`isVerifiedUser()` false).
2. **Unverified Admin Email Spoof**: User signs in with `email == 'abhinavkhurana2013@gmail.com'` and `email_verified == false` attempts write on `/markets/m-1` -> Denied (`email_verified == true` check fails).
3. **Non-Admin Verified User Write**: Verified user `other@example.com` attempts to update `/markets/m-1` -> Denied (`isAdmin()` false).
4. **Shadow Field Injection on Market Create**: Admin attempts creating `/markets/m-99` with extra field `isSuperUser: true` -> Denied (`hasOnly` rejects ghost key).
5. **Shadow Update on Market Update**: Admin updates `/markets/m-1` adding ghost key `extraFlag: true` -> Denied (`affectedKeys().hasOnly(...)` rejects ghost key).
6. **Document ID Poisoning**: Admin creates `/markets/invalid id!@#` or 200-char ID -> Denied (`isValidId` regex + max 128 check fails).
7. **Denial-of-Wallet Large String**: Admin sets `market_name` to a 500-char string -> Denied (`market_name.size() <= 80` fails).
8. **Client Timestamp Tampering**: Admin creates `/daily_results/dr-1` with past client `createdAt` instead of `serverTimestamp()` -> Denied (`createdAt == request.time` fails).
9. **Immutable `createdAt` Overwrite**: Admin updates `/markets/m-1` changing `createdAt` -> Denied (`incoming().createdAt == existing().createdAt` fails).
10. **Invalid Daily Result Format**: Admin writes `result_number: "ABC"` or `"12345"` into `/daily_results/dr-1` -> Denied (`matches('^\\d{1,4}$')` fails).
11. **PII Listing / Scraping on `/admins`**: Signed-in non-admin runs `list` on `/admins` -> Denied (`allow list: if false;`).
12. **Self-Privilege Escalation on `/admins`**: Non-bootstrap verified user writes `/admins/<theirUid>` with `{ role: 'admin' }` -> Denied (`isBootstrapAdmin()` false).
