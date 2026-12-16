/**
 * TOP STORE — Phase 6 Batch 2-A Security Remediation Verification Suite
 *
 * Runs against the REAL Java Firebase Firestore Emulator (`@firebase/rules-unit-testing`)
 * using local `/firestore.rules` & `/firestore.indexes.json` (NEVER touches live production).
 *
 * Verifies:
 *   1. Privilege escalation blocked across update, delete+create, fresh anon UID, and cross-role claims.
 *   2. Session lifecycle (create, renew, revoke, expiry) works cleanly under real Firestore serverTimestamp rules.
 *   3. Cross-UID isolation on store_sessions, connected_devices, sync_conflicts, cloud_audit_logs, users.
 *   4. Same physical deviceId across UID switch succeeds via buildUserScopedDocId without aborting store_state saves.
 *   5. Full snapshot (store_state + store_shards), delta (store_deltas), and shard delete RBAC for all roles.
 *   6. Custom passwords + default bootstrap owner password + RS256 Firebase Custom Token minting in server.ts.
 */

process.env.TOPSTORE_SKIP_AUTOSTART = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where
} from 'firebase/firestore';
import { buildUserScopedDocId } from '../src/firebase/FirebaseContext';
import { ROLE_PERMISSIONS, hasPermission } from '../src/services/SecurityAndIntegrityTests';
import { AppRole, SyncAuthRole } from '../src/types';

const PROJECT_ID = 'topstore-emulator-audit';
const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');

function makeSessionPayload(uid: string, role: string, deviceId: string, proof = 'a'.repeat(64)) {
  const expiresAt = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
  return {
    uid,
    role,
    deviceId,
    sessionProof: proof,
    revoked: false,
    issuedAt: serverTimestamp(),
    expiresAt,
    updatedAt: serverTimestamp()
  };
}

async function runEmulatorSecurityTests() {
  const rules = fs.readFileSync(RULES_PATH, 'utf-8');
  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: '127.0.0.1',
      port: 8080
    }
  });

  try {
    await testEnv.clearFirestore();

    // Helper contexts carrying trusted server custom claims (topstoreRole)
    const ctxViewer = testEnv.authenticatedContext('ts_viewer_u1', { topstoreRole: 'viewer' });
    const ctxCashier = testEnv.authenticatedContext('ts_cashier_u1', { topstoreRole: 'cashier' });
    const ctxAccountant = testEnv.authenticatedContext('ts_accountant_u1', { topstoreRole: 'accountant' });
    const ctxManager = testEnv.authenticatedContext('ts_manager_u1', { topstoreRole: 'manager' });
    const ctxOwner = testEnv.authenticatedContext('ts_owner_u1', { topstoreRole: 'owner' });
    const ctxRawAnon = testEnv.authenticatedContext('anon_untrusted_u1');
    const ctxExpired = testEnv.authenticatedContext('ts_owner_expired', { topstoreRole: 'owner' });

    const dbViewer = ctxViewer.firestore();
    const dbCashier = ctxCashier.firestore();
    const dbAccountant = ctxAccountant.firestore();
    const dbManager = ctxManager.firestore();
    const dbOwner = ctxOwner.firestore();
    const dbRawAnon = ctxRawAnon.firestore();
    const dbExpired = ctxExpired.firestore();

    // 1. Default deny catch-all (test/connection)
    await assertFails(getDoc(doc(dbOwner, 'test', 'connection')));
    console.log('[OK] [1/8] Catch-all rule denies test/connection and unknown paths');

    // 2. Privilege escalation prevention (update, delete+create, fresh anon UID, invalid roles)
    await assertSucceeds(
      setDoc(doc(dbViewer, 'store_sessions', 'ts_viewer_u1'), makeSessionPayload('ts_viewer_u1', 'viewer', 'dev_v1'))
    );
    // 2a. Attempt update role viewer -> owner
    await assertFails(
      updateDoc(doc(dbViewer, 'store_sessions', 'ts_viewer_u1'), {
        role: 'owner',
        updatedAt: serverTimestamp()
      })
    );
    // 2b. Attempt delete + recreate session as owner
    await assertFails(deleteDoc(doc(dbViewer, 'store_sessions', 'ts_viewer_u1')));
    await assertFails(
      setDoc(
        doc(testEnv.authenticatedContext('ts_viewer_u1', { topstoreRole: 'viewer' }).firestore(), 'store_sessions', 'ts_viewer_u2'),
        makeSessionPayload('ts_viewer_u2', 'owner', 'dev_v1')
      )
    );
    // 2c. Attempt raw anonymous auth creating owner session with fake/wrong proof
    await assertFails(
      setDoc(doc(dbRawAnon, 'store_sessions', 'anon_untrusted_u1'), makeSessionPayload('anon_untrusted_u1', 'owner', 'dev_anon', 'f'.repeat(64)))
    );
    // 2d. Attempt cashier escalating to manager/accountant/owner
    await assertFails(
      setDoc(doc(dbCashier, 'store_sessions', 'ts_cashier_u1'), makeSessionPayload('ts_cashier_u1', 'accountant', 'dev_c1'))
    );
    // 2e. Attempt unconfigured AppRoles (sales/shipping/customer_service) creating session
    for (const unauthRole of ['sales', 'shipping', 'customer_service']) {
      const ctxSub = testEnv.authenticatedContext(`sub_${unauthRole}`, { topstoreRole: unauthRole });
      await assertFails(
        setDoc(
          doc(ctxSub.firestore(), 'store_sessions', `sub_${unauthRole}`),
          makeSessionPayload(`sub_${unauthRole}`, unauthRole, 'dev_sub')
        )
      );
    }
    console.log('[OK] [2/8] Role escalation blocked across update, delete+create, raw anon, and non-sync roles');

    // 3. Session create, renew, revoke, expiry
    await assertSucceeds(
      setDoc(doc(dbCashier, 'store_sessions', 'ts_cashier_u1'), makeSessionPayload('ts_cashier_u1', 'cashier', 'dev_c1'))
    );
    // Renew keeps issuedAt and role
    await assertSucceeds(
      updateDoc(doc(dbCashier, 'store_sessions', 'ts_cashier_u1'), {
        expiresAt: Timestamp.fromMillis(Date.now() + 48 * 60 * 60 * 1000),
        updatedAt: serverTimestamp()
      })
    );
    // Create owner, manager, accountant sessions
    await assertSucceeds(
      setDoc(doc(dbOwner, 'store_sessions', 'ts_owner_u1'), makeSessionPayload('ts_owner_u1', 'owner', 'dev_shared_01'))
    );
    await assertSucceeds(
      setDoc(doc(dbAccountant, 'store_sessions', 'ts_accountant_u1'), makeSessionPayload('ts_accountant_u1', 'accountant', 'dev_a1'))
    );
    await assertSucceeds(
      setDoc(doc(dbManager, 'store_sessions', 'ts_manager_u1'), makeSessionPayload('ts_manager_u1', 'manager', 'dev_m1'))
    );

    // Seed expired owner session directly to verify rules reject expired sessions on data access
    await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
      const adminDb = adminCtx.firestore();
      await setDoc(doc(adminDb, 'store_sessions', 'ts_owner_expired'), {
        uid: 'ts_owner_expired',
        role: 'owner',
        deviceId: 'dev_exp',
        sessionProof: 'a'.repeat(64),
        revoked: false,
        issuedAt: Timestamp.fromMillis(Date.now() - 100_000),
        expiresAt: Timestamp.fromMillis(Date.now() - 5_000),
        updatedAt: Timestamp.fromMillis(Date.now() - 100_000)
      });
    });

    // Owner seeds store_state/main_backup & shards & deltas
    await assertSucceeds(
      setDoc(doc(dbOwner, 'store_state', 'main_backup'), {
        id: 'main_backup',
        userId: 'ts_owner_u1',
        version: '2.1.0',
        activeVersionId: 'v_100',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        totalChars: 120,
        revision: 100,
        baseCheckpointRev: 100,
        deltaSeq: 0,
        checksum: 'abc',
        originDeviceId: 'dev_shared_01',
        deviceId: 'dev_shared_01',
        schemaVersion: 2,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    await assertSucceeds(
      setDoc(doc(dbOwner, 'store_shards', 'main_backup_v_100_c_0'), {
        id: 'main_backup_v_100_c_0',
        stateId: 'main_backup',
        userId: 'ts_owner_u1',
        versionId: 'v_100',
        shardIndex: 0,
        chunkCount: 1,
        revision: 100,
        checksum: 'abc',
        payload: '{"ok":true}',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );

    // Expired session denied read
    await assertFails(getDoc(doc(dbExpired, 'store_state', 'main_backup')));

    // Revoke cashier session -> update succeeds -> subsequent read denied!
    await assertSucceeds(
      updateDoc(doc(dbCashier, 'store_sessions', 'ts_cashier_u1'), {
        revoked: true,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(getDoc(doc(dbCashier, 'store_state', 'main_backup')));
    // Restore active cashier session via a fresh UID for RBAC tests
    const ctxCashier2 = testEnv.authenticatedContext('ts_cashier_u2', { topstoreRole: 'cashier' });
    const dbCashier2 = ctxCashier2.firestore();
    await assertSucceeds(
      setDoc(doc(dbCashier2, 'store_sessions', 'ts_cashier_u2'), makeSessionPayload('ts_cashier_u2', 'cashier', 'dev_shared_01'))
    );
    console.log('[OK] [3/8] Session lifecycle (create, renew, revoke, expiry) verified in Emulator');

    // 4. Cross-UID isolation across sessions, devices, conflicts, audit logs
    await assertFails(getDoc(doc(dbViewer, 'store_sessions', 'ts_owner_u1')));
    await assertFails(getDocs(collection(dbOwner, 'store_sessions')));

    const devOwnerDocId = buildUserScopedDocId('dev_shared_01', 'ts_owner_u1');
    const devCashierDocId = buildUserScopedDocId('dev_shared_01', 'ts_cashier_u2');
    await assertSucceeds(
      setDoc(doc(dbOwner, 'connected_devices', devOwnerDocId), {
        deviceId: 'dev_shared_01',
        userId: 'ts_owner_u1',
        deviceName: 'Owner Browser',
        deviceType: 'desktop',
        browser: 'Chrome',
        os: 'Linux',
        syncType: 'firebase_push',
        syncStatus: 'success',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    // Cashier on the exact SAME physical device cannot read/update Owner's device doc
    await assertFails(getDoc(doc(dbCashier2, 'connected_devices', devOwnerDocId)));
    await assertFails(
      updateDoc(doc(dbCashier2, 'connected_devices', devOwnerDocId), {
        syncStatus: 'failed',
        updatedAt: serverTimestamp()
      })
    );
    // Instead, Cashier creates its OWN user-scoped device doc seamlessly with same deviceId
    await assertSucceeds(
      setDoc(doc(dbCashier2, 'connected_devices', devCashierDocId), {
        deviceId: 'dev_shared_01',
        userId: 'ts_cashier_u2',
        deviceName: 'Cashier Browser',
        deviceType: 'desktop',
        browser: 'Chrome',
        os: 'Linux',
        syncType: 'firebase_push',
        syncStatus: 'success',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    // And Cashier's saveStoreToCloud update to store_state/main_backup succeeds cleanly!
    await assertSucceeds(
      updateDoc(doc(dbCashier2, 'store_state', 'main_backup'), {
        userId: 'ts_cashier_u2',
        revision: 101,
        baseRevision: 100,
        originDeviceId: 'dev_shared_01',
        deviceId: 'dev_shared_01',
        updatedAt: serverTimestamp()
      })
    );

    // Sync conflicts UID isolation + same-conflict-ID resolution across UIDs
    const conflictOwnerDoc = buildUserScopedDocId('conflict_orders_5_100', 'ts_owner_u1');
    const conflictCashierDoc = buildUserScopedDocId('conflict_orders_5_100', 'ts_cashier_u2');
    await assertSucceeds(
      setDoc(doc(dbOwner, 'sync_conflicts', conflictOwnerDoc), {
        id: 'conflict_orders_5_100',
        userId: 'ts_owner_u1',
        table: 'orders',
        recordId: '5',
        conflictType: 'concurrent_edit',
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(getDoc(doc(dbCashier2, 'sync_conflicts', conflictOwnerDoc)));
    await assertFails(
      updateDoc(doc(dbCashier2, 'sync_conflicts', conflictOwnerDoc), {
        status: 'resolved',
        resolution: 'remote',
        updatedAt: serverTimestamp()
      })
    );
    await assertSucceeds(
      setDoc(doc(dbCashier2, 'sync_conflicts', conflictCashierDoc), {
        id: 'conflict_orders_5_100',
        userId: 'ts_cashier_u2',
        table: 'orders',
        recordId: '5',
        conflictType: 'concurrent_edit',
        status: 'resolved',
        resolution: 'remote',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );

    // Cloud audit logs: immutable + UID-filtered list
    await assertSucceeds(
      setDoc(doc(dbOwner, 'cloud_audit_logs', 'log_1'), {
        id: 'log_1',
        userId: 'ts_owner_u1',
        action: 'SYNC',
        details: 'Verified sync',
        createdAt: serverTimestamp()
      })
    );
    await assertFails(getDocs(collection(dbOwner, 'cloud_audit_logs'))); // unfiltered list denied
    await assertSucceeds(
      getDocs(
        query(
          collection(dbOwner, 'cloud_audit_logs'),
          where('userId', '==', 'ts_owner_u1'),
          orderBy('createdAt', 'desc'),
          limit(20)
        )
      )
    );
    await assertFails(deleteDoc(doc(dbOwner, 'cloud_audit_logs', 'log_1')));
    console.log('[OK] [4/8] Cross-UID isolation & device/conflict re-binding verified');

    // 5. Store Shards, Store Deltas, Viewer & Cashier RBAC matrix
    // Viewer can read state, shards, deltas — CANNOT write any
    await assertSucceeds(getDoc(doc(dbViewer, 'store_state', 'main_backup')));
    await assertSucceeds(getDoc(doc(dbViewer, 'store_shards', 'main_backup_v_100_c_0')));
    await assertFails(
      updateDoc(doc(dbViewer, 'store_state', 'main_backup'), {
        userId: 'ts_viewer_u1',
        revision: 102,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      setDoc(doc(dbViewer, 'store_deltas', 'd_100_1'), {
        id: 'd_100_1',
        userId: 'ts_viewer_u1',
        deviceId: 'dev_v1',
        baseCheckpointRev: 100,
        deltaSeq: 1,
        revision: 102,
        payloadJson: '[]',
        checksum: 'c',
        opsCount: 1,
        createdAt: serverTimestamp()
      })
    );

    // Cashier can create delta and checkpoint shard, CANNOT delete shard or delta
    await assertSucceeds(
      setDoc(doc(dbCashier2, 'store_deltas', 'd_100_1'), {
        id: 'd_100_1',
        userId: 'ts_cashier_u2',
        deviceId: 'dev_shared_01',
        baseCheckpointRev: 100,
        deltaSeq: 1,
        revision: 102,
        payloadJson: '[{"table":"payments"}]',
        checksum: 'sum1',
        opsCount: 1,
        createdAt: serverTimestamp()
      })
    );
    await assertSucceeds(getDoc(doc(dbViewer, 'store_deltas', 'd_100_1')));
    await assertSucceeds(
      setDoc(doc(dbCashier2, 'store_shards', 'main_backup_v_101_c_0'), {
        id: 'main_backup_v_101_c_0',
        stateId: 'main_backup',
        userId: 'ts_cashier_u2',
        versionId: 'v_101',
        shardIndex: 0,
        chunkCount: 1,
        revision: 101,
        checksum: 'abc2',
        payload: '{"ok":2}',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(deleteDoc(doc(dbCashier2, 'store_shards', 'main_backup_v_100_c_0')));
    await assertFails(deleteDoc(doc(dbCashier2, 'store_deltas', 'd_100_1')));

    // Accountant & Manager can clean up old shards and deltas; nobody can delete main_backup
    await assertSucceeds(deleteDoc(doc(dbAccountant, 'store_shards', 'main_backup_v_100_c_0')));
    await assertSucceeds(deleteDoc(doc(dbManager, 'store_deltas', 'd_100_1')));
    await assertFails(deleteDoc(doc(dbOwner, 'store_state', 'main_backup')));
    console.log('[OK] [5/8] Full snapshot, delta, shard delete, and role RBAC verified in Emulator');
  } finally {
    await testEnv.cleanup();
  }
}

async function runCustomPasswordAndTokenTests() {
  const {
    verifyAccessPassword,
    resolveCloudAuthForRole,
    verifySignedSessionToken,
    issueSignedSessionToken
  } = await import('../server');

  const envBackup = {
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    TOPSTORE_OWNER_PASSWORD: process.env.TOPSTORE_OWNER_PASSWORD,
    TOPSTORE_MANAGER_PASSWORD: process.env.TOPSTORE_MANAGER_PASSWORD,
    TOPSTORE_ACCOUNTANT_PASSWORD: process.env.TOPSTORE_ACCOUNTANT_PASSWORD,
    TOPSTORE_CASHIER_PASSWORD: process.env.TOPSTORE_CASHIER_PASSWORD,
    TOPSTORE_VIEWER_PASSWORD: process.env.TOPSTORE_VIEWER_PASSWORD,
    TOPSTORE_FIRESTORE_GATE_PROOF: process.env.TOPSTORE_FIRESTORE_GATE_PROOF
  };

  try {
    // 6. Verify legacy owner proof never leaks to non-owner roles & custom passwords without SA fail-closed to server_only
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.TOPSTORE_FIRESTORE_GATE_PROOF = 'e'.repeat(64);
    process.env.TOPSTORE_OWNER_PASSWORD = `own_${crypto.randomBytes(4).toString('hex')}`;
    process.env.TOPSTORE_MANAGER_PASSWORD = `mgr_${crypto.randomBytes(4).toString('hex')}`;
    process.env.TOPSTORE_ACCOUNTANT_PASSWORD = `acc_${crypto.randomBytes(4).toString('hex')}`;
    process.env.TOPSTORE_CASHIER_PASSWORD = `csh_${crypto.randomBytes(4).toString('hex')}`;
    process.env.TOPSTORE_VIEWER_PASSWORD = `vw_${crypto.randomBytes(4).toString('hex')}`;

    for (const role of ['manager', 'accountant', 'cashier', 'viewer'] as SyncAuthRole[]) {
      const auth = resolveCloudAuthForRole(role);
      assert.equal(auth.cloudAuthMode, 'server_only', `${role} must never receive owner proof`);
      assert.equal(auth.firebaseProof, '', `${role} firebaseProof must be empty when custom token is unconfigured`);
    }
    const ownerLegacyAuth = resolveCloudAuthForRole('owner');
    assert.equal(ownerLegacyAuth.cloudAuthMode, 'legacy_owner_proof');
    assert.equal(ownerLegacyAuth.firebaseProof, 'e'.repeat(64));
    console.log('[OK] [6/8] Legacy owner proof isolated strictly from non-owner roles');

    // 7. Generate ephemeral RSA-2048 keypair in memory to verify RS256 Custom Token minting for ALL 5 custom passwords
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'firebase-adminsdk-test@topstore-emulator-audit.iam.gserviceaccount.com',
      private_key: privateKey
    });

    const rolePwMap: Array<[SyncAuthRole, string]> = [
      ['owner', process.env.TOPSTORE_OWNER_PASSWORD!],
      ['manager', process.env.TOPSTORE_MANAGER_PASSWORD!],
      ['accountant', process.env.TOPSTORE_ACCOUNTANT_PASSWORD!],
      ['cashier', process.env.TOPSTORE_CASHIER_PASSWORD!],
      ['viewer', process.env.TOPSTORE_VIEWER_PASSWORD!]
    ];

    const issuedProofs = new Set<string>();
    for (const [expectedRole, pw] of rolePwMap) {
      const check = verifyAccessPassword(pw);
      assert.equal(check.ok, true, `Custom password failed for ${expectedRole}`);
      assert.equal(check.role, expectedRole);
      assert.equal(check.usedLegacyBootstrapOwner, false);

      const cloud = resolveCloudAuthForRole(check.role!);
      assert.equal(cloud.cloudAuthMode, 'custom_token');
      assert.ok(cloud.firebaseCustomToken.split('.').length === 3, 'Must issue 3-part RS256 JWT');
      issuedProofs.add(cloud.firebaseProof);

      // Verify RS256 signature + claims cryptographically
      const [h, p, s] = cloud.firebaseCustomToken.split('.');
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(`${h}.${p}`);
      assert.equal(verifier.verify(publicKey, s, 'base64url'), true, `JWT signature invalid for ${expectedRole}`);

      const decoded = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      assert.equal(decoded.claims?.topstoreRole, expectedRole);
      assert.ok(String(decoded.uid).startsWith(`ts_${expectedRole}_`));

      const srvToken = issueSignedSessionToken(expectedRole).token;
      const srvCheck = verifySignedSessionToken(srvToken);
      assert.equal(srvCheck.valid, true);
      assert.equal(srvCheck.role, expectedRole);
    }
    assert.equal(issuedProofs.size, rolePwMap.length, 'No shared proof reused across roles');
    console.log('[OK] [7/8] All 5 custom passwords mint verified role-bound RS256 Firebase Custom Tokens');

    // 8. Verify UI role matrix alignment (no extra permissions granted)
    assert.equal(hasPermission('cashier', 'payments.create'), true);
    assert.equal(hasPermission('cashier', 'payments.edit'), false);
    assert.equal(hasPermission('cashier', 'customers.delete'), false);
    assert.equal(hasPermission('cashier', 'backup.restore'), false);
    assert.equal(hasPermission('sales', 'orders.create'), true);
    assert.equal(hasPermission('sales', 'orders.cancel'), false);
    assert.equal(hasPermission('shipping', 'orders.edit'), true);
    assert.equal(hasPermission('shipping', 'payments.view'), false);
    assert.equal(hasPermission('customer_service', 'customers.create'), true);
    assert.equal(hasPermission('customer_service', 'orders.edit'), false);
    assert.equal(hasPermission('viewer', 'orders.create'), false);
    assert.ok(ROLE_PERMISSIONS.owner.includes('backup.restore'));
    console.log('[OK] [8/8] UI RBAC least-privilege matrix verified (no unintended permission expansion)');
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete (process.env as any)[k];
      else (process.env as any)[k] = v;
    }
  }
}

async function main() {
  await runEmulatorSecurityTests();
  await runCustomPasswordAndTokenTests();
  console.log('ALL PHASE 6 BATCH 2-A EMULATOR & SECURITY REMEDIATION TESTS PASSED!');
  process.exit(0);
}

main().catch((err) => {
  console.error('Batch 2-A verification failed:', err);
  process.exit(1);
});
