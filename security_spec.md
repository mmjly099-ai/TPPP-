# Security Specification & Test Matrix

## 1. Data Invariants

1. **User Identity Invariant**: `/users/{userId}` remains strictly isolated (`request.auth.uid == userId` and verified email) to protect PII.
2. **Server-Verified Session Gate (No Raw Anonymous Bypass)**: Anonymous Firebase Authentication alone (`request.auth != null`) is NEVER sufficient to read or mutate store data. Clients must authenticate against the server (`/api/auth/login` with scrypt + `timingSafeEqual`), obtain a server-computed cryptographic `sessionProof`, and register an active, non-revoked, unexpired `/store_sessions/{uid}` document whose SHA-256 digest matches the server gate hash in `firestore.rules`.
3. **RBAC Role Enforcement**: `/store_sessions/{uid}` stores validated role (`owner`, `manager`, `accountant`, `cashier`, `viewer`). Read-only `viewer` sessions cannot write `/store_state` or `/store_shards`; only financial editors (`owner`, `manager`, `accountant`) can delete superseded version shards or resolve/delete conflict records; `store_state/main_backup` itself can NEVER be deleted.
4. **Atomic Manifest & Monotonic Revision Guard**: `/store_state/main_backup` requires `revision >= existing().revision` on updates and points atomically to complete versioned shards (`main_backup_v_<rev>_c_<i>`) or legacy shards (`main_backup_c_<i>`).
5. **Device Telemetry & Audit Isolation**: Connected device records and audit logs enforce `userId == request.auth.uid` on writes and `allow list` queries, preventing unauthorized cross-session scraping and keeping `allow list` free of `get()`/`exists()`.
6. **Audit Log Immutability**: Logs in `/cloud_audit_logs/{logId}` cannot be modified or deleted.
7. **Path Poisoning Guard**: All document IDs conform to `^[a-zA-Z0-9_\-]+$` (<= 128 chars), and shards strictly match legacy `^main_backup_c_[0-9]+$` or versioned `^main_backup_v_[0-9]+_c_[0-9]+$`.
8. **Temporal Integrity & Default Deny**: `createdAt`/`issuedAt` and `updatedAt` are validated against `request.time`; unmatched paths default to `false`.

## 2. The "Dirty Dozen" Malicious Payloads

1. **Raw Anonymous Auth Without Session Proof**: Anonymous Firebase client without `/store_sessions/{uid}` tries to read `/store_state/main_backup` -> `PERMISSION_DENIED`.
2. **Forged Session Proof**: Client tries to create `/store_sessions/{uid}` with arbitrary `sessionProof` -> `PERMISSION_DENIED` (SHA-256 gate fails).
3. **Read-Only Viewer Write Attempt**: Authorized `viewer` session tries to update `/store_state/main_backup` -> `PERMISSION_DENIED`.
4. **Store State Deletion**: Even an `owner` session tries to delete `/store_state/main_backup` -> `PERMISSION_DENIED`.
5. **Revision Rollback Attack**: Compromised client tries to write lower `revision` to `/store_state/main_backup` -> `PERMISSION_DENIED`.
6. **Audit Log Tampering**: Attempting an `update` or `delete` on `/cloud_audit_logs/{logId}` -> `PERMISSION_DENIED`.
7. **Path Injection Attack**: Attempting document creation with ID containing `../` or exceeding 128 chars -> `PERMISSION_DENIED`.
8. **Oversized Shard / State Payload**: Write attempting to send `payload` or `dataJson` exceeding 650,000 chars -> `PERMISSION_DENIED`.
9. **ID Spoofing**: Writing `/store_sessions/other_uid` or `/users/other_uid` -> `PERMISSION_DENIED`.
10. **Shadow Key Injection**: Adding unknown field `shadowAdmin: true` to `StoreState`, `StoreShard`, or `StoreSession` -> `PERMISSION_DENIED`.
11. **Blanket Query Scraping**: Running unconstrained `list` on `/store_state`, `/store_shards`, `/users`, or `/connected_devices` -> `PERMISSION_DENIED`.
12. **Revoked or Expired Session Access**: Client with `revoked == true` or `expiresAt <= request.time` reading `/store_state/main_backup` -> `PERMISSION_DENIED`.
