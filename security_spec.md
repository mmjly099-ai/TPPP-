# Security Specification & Test Matrix

## 1. Data Invariants

1. **User Identity Invariant**: `/users/{userId}` remains strictly isolated (`request.auth.uid == userId` and verified email) to protect PII.
2. **Server-Verified Session Gate (No Raw Anonymous Bypass & No Client Role Escalation)**: Anonymous Firebase Authentication alone (`request.auth != null`) is NEVER sufficient to read or mutate store data. Clients must authenticate exclusively against `/api/auth/login` (server-side scrypt/constant-time verification), where the server resolves `role` strictly from server credentials (never trusting `req.body.role`), returns an HMAC-signed token + `sessionProof`, and the client registers an active `/store_sessions/{uid}` document. Listing `/store_sessions` is disabled (`allow list: if false`), and `allow update` forbids elevating `role` above `existing().role`.
3. **RBAC Role Enforcement**: `/store_sessions/{uid}` stores validated role (`owner`, `manager`, `accountant`, `cashier`, `viewer`). Read-only `viewer` sessions cannot write `/store_state` or `/store_shards` or `/api/sync/push` or `/api/assistant/chat`; only financial editors (`owner`, `manager`, `accountant`) can delete superseded version shards or resolve/delete conflict records; sensitive operations (`purge_all`, `import_backup`, `/api/backup/snapshot`) are restricted to `owner` and capture recoverable safety snapshots; `store_state/main_backup` itself can NEVER be deleted.
4. **Atomic Manifest & Monotonic Revision Guard**: `/store_state/main_backup` requires `revision >= existing().revision` on updates and points atomically to complete versioned shards (`main_backup_v_<rev>_c_<i>`) or legacy shards (`main_backup_c_<i>`).
5. **Device Telemetry, Conflict & Audit Isolation**: `/connected_devices`, `/sync_conflicts`, and `/cloud_audit_logs` all require `isAuthorizedSession()` and `existing().userId == request.auth.uid` on reads/queries, prevent changing `userId` on updates, and require the composite index on `/cloud_audit_logs` (`userId ASC, createdAt DESC`).
6. **Audit Log Immutability**: Logs in `/cloud_audit_logs/{logId}` cannot be modified or deleted.
7. **Path Poisoning Guard**: All document IDs conform to `^[a-zA-Z0-9_\-]+$` (<= 128 chars), and shards strictly match legacy `^main_backup_c_[0-9]+$` or versioned `^main_backup_v_[0-9]+_c_[0-9]+$`.
8. **Temporal Integrity & Default Deny**: `createdAt`/`issuedAt` and `updatedAt` are validated against `request.time`; unmatched paths default to `false`.
9. **Incremental Store Deltas**: `/store_deltas/{deltaId}` enforces strict ID regex `^d_[0-9]+_[0-9]+$`, operator role (`owner|manager|accountant|cashier`), server timestamp `createdAt == request.time`, `allow list: if false`, and immutable writes (`allow update: if false`).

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
