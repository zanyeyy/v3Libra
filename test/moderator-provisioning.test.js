import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initializeApp as initializeAdminApp, deleteApp as deleteAdminApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeApp as initializeClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import { connectAuthEmulator, getAuth as getClientAuth, signInWithEmailAndPassword } from 'firebase/auth';
import {
  checkExistingStudentPreflight, checkModeratorPreflight,
  promoteExistingStudent, provisionModerator
} from '../scripts/moderator-provisioning-core.mjs';

const PROJECT_ID = 'demo-smart-library-emulator';
const TEST_PASSWORD = 'ModeratorEmulator!123';
const EMULATORS_ACTIVE = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

async function seedExistingStudent(auth, db, username, legacy = true) {
  const email = username + (legacy ? '@libratech-b27e.firebaseapp.com' : '@example.com');
  const password = 'ExistingStudent!123';
  const user = await auth.createUser({ email, password, displayName: 'Existing Student' });
  const profile = {
    uid: user.uid, memberId: user.uid, name: 'Existing Student', username,
    role: 'student', seatLockKey: '0123456789abcdef0123456789abcdef', customField: 'preserve-this',
    ...(legacy ? {} : { email })
  };
  const member = { id: user.uid, name: 'Existing Student', credit: 63, customMemberField: 'also-preserve' };
  await Promise.all([
    db.doc(`profiles/${user.uid}`).create(profile),
    db.doc(`members/${user.uid}`).create(member),
    db.doc(`usernames/${username}`).create({ uid: user.uid })
  ]);
  return { user, email, password, profile, member };
}

test('public registration UI is student-only and does not accept a submitted role', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const registration = html.slice(html.indexOf('async function doRegister()'), html.indexOf('/* ================= shell ================= */'));
  assert.match(registration, /authMode !== 'register' \|\| authRole !== 'student'/);
  assert.match(registration, /role:'student'/);
  assert.doesNotMatch(registration, /\.value[^;]*role|role\s*=\s*\$\(/i);
  assert.match(html, /data-role="moderator">Admin sign in/);
});

test('dry run preflights without creating an account or profile', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-dry-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `dry-${Date.now()}`;
  try {
    const result = await provisionModerator({ auth, db, username, name: 'Dry Run Owner', password: TEST_PASSWORD });
    assert.equal(result.applied, false);
    assert.equal(result.email, `${username}@libratech-b27e.firebaseapp.com`);
    await assert.rejects(auth.getUserByEmail(result.email), error => error.code === 'auth/user-not-found');
    assert.equal((await db.doc(`usernames/${username}`).get()).exists, false);
  } finally { await deleteAdminApp(app); }
});

test('trusted Admin SDK provisioning creates a moderator Auth account and exact role records', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-apply-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `owner-${Date.now()}`;
  let uid;
  try {
    const result = await provisionModerator({ auth, db, username, name: 'Provisioned Owner', password: TEST_PASSWORD, apply: true });
    uid = result.uid;
    const [user, profile, member, usernameDoc] = await Promise.all([
      auth.getUser(uid), db.doc(`profiles/${uid}`).get(), db.doc(`members/${uid}`).get(), db.doc(`usernames/${username}`).get()
    ]);
    assert.equal(user.email, result.email);
    assert.equal(profile.data().role, 'moderator');
    assert.equal(profile.data().uid, uid);
    assert.equal(profile.data().memberId, uid);
    assert.equal(profile.data().username, username);
    assert.equal(profile.data().seatLockKey.length >= 32, true);
    assert.deepEqual(member.data(), { id: uid, name: 'Provisioned Owner', credit: 75 });
    assert.deepEqual(usernameDoc.data(), { uid });
  } finally {
    if (uid) {
      await Promise.all([
        auth.deleteUser(uid).catch(() => {}),
        db.doc(`profiles/${uid}`).delete(),
        db.doc(`members/${uid}`).delete(),
        db.doc(`usernames/${username}`).delete()
      ]);
    }
    await deleteAdminApp(app);
  }
});

test('provisioning rejects an existing Auth username before writing', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-taken-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `taken-${Date.now()}`;
  try {
    await db.doc(`usernames/${username}`).create({ uid: 'existing-user' });
    await assert.rejects(checkModeratorPreflight({ auth, db, username, name: 'Conflict Owner', password: TEST_PASSWORD }), /already reserved/);
  } finally {
    await db.doc(`usernames/${username}`).delete().catch(() => {});
    await deleteAdminApp(app);
  }
});

test('existing-account promotion dry run verifies linked records and makes no changes', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-promotion-dry-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `pdry-${Date.now()}`;
  let seeded;
  try {
    seeded = await seedExistingStudent(auth, db, username);
    const verified = await checkExistingStudentPreflight({ auth, db, username });
    assert.equal(verified.uid, seeded.user.uid);
    const result = await promoteExistingStudent({ auth, db, username, apply: false });
    assert.equal(result.applied, false);
    assert.deepEqual((await db.doc(`profiles/${seeded.user.uid}`).get()).data(), seeded.profile);
    assert.deepEqual((await db.doc(`members/${seeded.user.uid}`).get()).data(), seeded.member);
  } finally {
    if (seeded) {
      await Promise.all([
        auth.deleteUser(seeded.user.uid).catch(() => {}),
        db.doc(`profiles/${seeded.user.uid}`).delete(),
        db.doc(`members/${seeded.user.uid}`).delete(),
        db.doc(`usernames/${username}`).delete()
      ]);
    }
    await deleteAdminApp(app);
  }
});

for (const legacy of [true, false]) test('promotion preserves the password and records for a ' + (legacy ? 'legacy alias' : 'real email') + ' account', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-promotion-apply-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `promote${Date.now()}`;
  let seeded;
  let clientApp;
  try {
    seeded = await seedExistingStudent(auth, db, username, legacy);
    const result = await promoteExistingStudent({ auth, db, username, apply: true });
    assert.equal(result.applied, true);
    assert.equal(result.uid, seeded.user.uid);
    assert.deepEqual((await db.doc(`profiles/${seeded.user.uid}`).get()).data(), { ...seeded.profile, role: 'moderator' });
    assert.deepEqual((await db.doc(`members/${seeded.user.uid}`).get()).data(), seeded.member);
    assert.deepEqual((await db.doc(`usernames/${username}`).get()).data(), { uid: seeded.user.uid });
    const authUserAfter = await auth.getUser(seeded.user.uid);
    assert.equal(authUserAfter.email, seeded.email);

    clientApp = initializeClientApp({
      apiKey: 'emulator-api-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID
    }, `promoted-login-${Date.now()}`);
    const clientAuth = getClientAuth(clientApp);
    connectAuthEmulator(clientAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
    const credential = await signInWithEmailAndPassword(clientAuth, seeded.email, seeded.password);
    assert.equal(credential.user.uid, seeded.user.uid);
  } finally {
    if (clientApp) await deleteClientApp(clientApp);
    if (seeded) {
      await Promise.all([
        auth.deleteUser(seeded.user.uid).catch(() => {}),
        db.doc(`profiles/${seeded.user.uid}`).delete(),
        db.doc(`members/${seeded.user.uid}`).delete(),
        db.doc(`usernames/${username}`).delete()
      ]);
    }
    await deleteAdminApp(app);
  }
});

test('promotion aborts if the username index points to a different account', { skip: !EMULATORS_ACTIVE }, async () => {
  const app = initializeAdminApp({ projectId: PROJECT_ID }, `moderator-promotion-mismatch-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const username = `pbad-${Date.now()}`;
  let seeded;
  try {
    seeded = await seedExistingStudent(auth, db, username);
    await db.doc(`usernames/${username}`).set({ uid: 'another-account' });
    await assert.rejects(promoteExistingStudent({ auth, db, username, apply: true }), /username index does not point/);
    assert.equal((await db.doc(`profiles/${seeded.user.uid}`).get()).data().role, 'student');
  } finally {
    if (seeded) {
      await Promise.all([
        auth.deleteUser(seeded.user.uid).catch(() => {}),
        db.doc(`profiles/${seeded.user.uid}`).delete(),
        db.doc(`members/${seeded.user.uid}`).delete(),
        db.doc(`usernames/${username}`).delete()
      ]);
    }
    await deleteAdminApp(app);
  }
});
