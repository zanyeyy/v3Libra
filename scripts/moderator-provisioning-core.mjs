const PROJECT_ID = 'v2libra-65072';
// Keep the app's existing username-to-email convention; this is intentionally
// distinct from the Firebase project ID used to connect the Admin SDK.
const AUTH_EMAIL_DOMAIN = 'libratech-b27e.firebaseapp.com';

export function validateModeratorInput({ username, name, password }) {
  if (typeof username !== 'string' || !/^[a-z0-9_-]{3,20}$/.test(username)) {
    throw new Error('Username must be 3–20 lowercase letters, numbers, hyphens, or underscores.');
  }
  if (typeof name !== 'string' || !name.trim() || /\d/.test(name) || !/\p{L}/u.test(name)) {
    throw new Error('Enter a display name containing letters and no numbers.');
  }
  if (typeof password !== 'string' || password.length < 9 || !/[A-Z]/.test(password) || !/[^A-Za-z0-9\s]/.test(password)) {
    throw new Error('Password must be at least 9 characters and include an uppercase letter and a special character.');
  }
  return { username, name: name.trim(), email: `${username}@${AUTH_EMAIL_DOMAIN}` };
}

export async function checkModeratorPreflight({ auth, db, username, name, password }) {
  const input = validateModeratorInput({ username, name, password });
  try {
    await auth.getUserByEmail(input.email);
    throw new Error('An Authentication account already uses this username email. No changes were made.');
  } catch (error) {
    if (error.message.includes('already uses this username')) throw error;
    if (error.code !== 'auth/user-not-found') throw error;
  }
  const usernameSnapshot = await db.doc(`usernames/${input.username}`).get();
  if (usernameSnapshot.exists) throw new Error('That username is already reserved in Firestore. No changes were made.');
  return input;
}

function normalizedUsername(value) {
  const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9_-]{3,20}$/.test(username)) {
    throw new Error('Username must be 3–20 letters, numbers, hyphens, or underscores.');
  }
  return username;
}

function assertStudentRecords({ authUser, username, profileSnapshot, memberSnapshot, usernameSnapshot }) {
  if (!authUser || authUser.disabled) {
    throw new Error('The Authentication account is missing, disabled, or does not match this username. No changes were made.');
  }
  if (!profileSnapshot.exists || !memberSnapshot.exists || !usernameSnapshot.exists) {
    throw new Error('The account is missing its profile, member record, or username index. No changes were made.');
  }
  const profile = profileSnapshot.data();
  const member = memberSnapshot.data();
  const usernameIndex = usernameSnapshot.data();
  const expectedEmail = profile.email ?? `${username}@${AUTH_EMAIL_DOMAIN}`;
  if (authUser.email !== expectedEmail || profile.uid !== authUser.uid || profile.memberId !== authUser.uid || profile.username !== username
      || profile.role !== 'student' || typeof profile.name !== 'string' || !profile.name.trim()
      || typeof profile.seatLockKey !== 'string' || profile.seatLockKey.length < 32) {
    throw new Error('The existing profile does not match the expected student identity or is not a student. No changes were made.');
  }
  if (member.id !== authUser.uid || member.name !== profile.name || !Number.isFinite(member.credit)) {
    throw new Error('The member record does not match the existing profile. No changes were made.');
  }
  if (usernameIndex.uid !== authUser.uid) {
    throw new Error('The username index does not point to this Authentication account. No changes were made.');
  }
  return { uid: authUser.uid, username, email: authUser.email, name: profile.name, role: profile.role };
}

/** Read-only verification for an existing student. */
export async function checkExistingStudentPreflight({ auth, db, username: rawUsername }) {
  const username = normalizedUsername(rawUsername);
  const email = `${username}@${AUTH_EMAIL_DOMAIN}`;
  const usernameSnapshot = await db.doc(`usernames/${username}`).get();
  let authUser;
  try {
    // Prefer the legacy alias if it exists so a conflicting index is still rejected.
    authUser = await auth.getUserByEmail(email).catch(error => {
      if (error.code !== 'auth/user-not-found' || !usernameSnapshot.exists) throw error;
      return auth.getUser(usernameSnapshot.data().uid);
    });
  } catch (error) {
    if (error.code === 'auth/user-not-found') {
      throw new Error('No Firebase Authentication account was found for that username. No changes were made.');
    }
    throw error;
  }
  const [profileSnapshot, memberSnapshot] = await Promise.all([
    db.doc(`profiles/${authUser.uid}`).get(),
    db.doc(`members/${authUser.uid}`).get()
  ]);
  return assertStudentRecords({ authUser, username, profileSnapshot, memberSnapshot, usernameSnapshot });
}

/** Promotes a verified existing student by changing only profiles/{uid}.role. */
export async function promoteExistingStudent({ auth, db, username: rawUsername, apply = false }) {
  const verified = await checkExistingStudentPreflight({ auth, db, username: rawUsername });
  if (!apply) return { applied: false, ...verified };

  // Recheck Auth and all Firestore identity links immediately before the write.
  const authUser = await auth.getUser(verified.uid);
  if (authUser.email !== verified.email || authUser.disabled) {
    throw new Error('The Authentication account changed after preflight. No changes were made.');
  }
  const profileRef = db.doc(`profiles/${verified.uid}`);
  const memberRef = db.doc(`members/${verified.uid}`);
  const usernameRef = db.doc(`usernames/${verified.username}`);
  await db.runTransaction(async tx => {
    const [profileSnapshot, memberSnapshot, usernameSnapshot] = await Promise.all([
      tx.get(profileRef), tx.get(memberRef), tx.get(usernameRef)
    ]);
    assertStudentRecords({ authUser, username: verified.username, profileSnapshot, memberSnapshot, usernameSnapshot });
    tx.update(profileRef, { role: 'moderator' });
  });
  return { applied: true, ...verified, role: 'moderator' };
}

/** Creates one Auth user and its library records. Admin SDK access is trusted and bypasses rules. */
export async function provisionModerator({ auth, db, username, name, password, apply = false }) {
  const input = await checkModeratorPreflight({ auth, db, username, name, password });
  if (!apply) return { applied: false, email: input.email };

  const user = await auth.createUser({ email: input.email, password, displayName: input.name });
  const profileRef = db.doc(`profiles/${user.uid}`);
  const memberRef = db.doc(`members/${user.uid}`);
  const usernameRef = db.doc(`usernames/${input.username}`);
  try {
    await db.runTransaction(async tx => {
      const [profile, member, usernameDoc] = await Promise.all([
        tx.get(profileRef), tx.get(memberRef), tx.get(usernameRef)
      ]);
      if (profile.exists || member.exists || usernameDoc.exists) {
        throw new Error('A Firestore record conflicts with the newly created Auth account. No Firestore data was written.');
      }
      tx.create(profileRef, {
        uid: user.uid,
        memberId: user.uid,
        name: input.name,
        username: input.username,
        role: 'moderator',
        seatLockKey: globalThis.crypto.randomUUID()
      });
      tx.create(memberRef, { id: user.uid, name: input.name, credit: 75 });
      tx.create(usernameRef, { uid: user.uid });
    });
  } catch (error) {
    try {
      await auth.deleteUser(user.uid);
    } catch (cleanupError) {
      error.message += ` Auth cleanup failed for newly created UID ${user.uid}; remove or inspect that Auth user manually.`;
    }
    throw error;
  }
  return { applied: true, uid: user.uid, email: input.email };
}
