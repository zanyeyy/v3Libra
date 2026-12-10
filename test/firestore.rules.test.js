import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp } from 'firebase/app';
import { applyActionCode, sendEmailVerification, connectAuthEmulator, createUserWithEmailAndPassword, getAuth, sendPasswordResetEmail } from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where
} from 'firebase/firestore';

const PROJECT_ID = 'demo-smart-library-emulator';
const FUTURE_DATE = '2099-01-03';
const profiles = {
  'student-a': { uid: 'student-a', name: 'Student A', role: 'student', username: 'student-a', seatLockKey: 'seat-lock-key-student-a-000000000001' },
  'student-b': { uid: 'student-b', name: 'Student B', role: 'student', username: 'student-b', seatLockKey: 'seat-lock-key-student-b-000000000002' },
  moderator: { uid: 'moderator', name: 'Library Moderator', role: 'moderator', username: 'moderator', seatLockKey: 'seat-lock-key-moderator-000000000003' }
};

let testEnv;
const dbFor = uid => testEnv.authenticatedContext(uid, { email_verified: true, email: `${uid}@libratech-b27e.firebaseapp.com` }).firestore();
const adminDb = callback => testEnv.withSecurityRulesDisabled(async context => callback(context.firestore()));
const TEST_COLLECTIONS = ['profiles','members','usernames','books','copyLocks','loans','bookings','seatLocks','seatLockManifests','history','genres'];

async function clearTestDocuments() {
  await testEnv.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const name of TEST_COLLECTIONS) {
      const snapshot = await getDocs(collection(db, name));
      await Promise.all(snapshot.docs.map(item => deleteDoc(item.ref)));
    }
  });
}

async function seedFixtures({ copies = 2 } = {}) {
  await adminDb(async db => {
    for (const [uid, profile] of Object.entries(profiles)) {
      await setDoc(doc(db, 'profiles', uid), profile);
      await setDoc(doc(db, 'members', uid), { id: uid, name: profile.name, credit: 80 });
    }
    await setDoc(doc(db, 'books', 'book-one'), {
      id: 'book-one', title: 'Concurrency in Practice', copies, out: 0,
      loans: 0, activeLoanCount: 0, availableNow: copies, lastLoanId: ''
    });
  });
}

function lockEntries({ date, start, end }) {
  const entries = new Map();
  for (let minute = start; minute < end; minute += 15) {
    const bucket = Math.floor(minute / 30) * 30;
    const id = `${date}_${bucket}`;
    if (!entries.has(id)) entries.set(id, { id, date, bucket, slices: [] });
    entries.get(id).slices.push((minute - bucket) / 15);
  }
  return [...entries.values()];
}

async function reserveSeat(uid, bookingId, seat, start, end, { skipClientConflictCheck = false, omitLockIndex = -1 } = {}) {
  const db = dbFor(uid);
  const studentKey = profiles[uid].seatLockKey;
  const entries = lockEntries({ date: FUTURE_DATE, start, end });
  const booking = {
    id: bookingId, user: uid, studentKey, date: FUTURE_DATE, start, end,
    seat, status: 'booked', lockIds: entries.map(entry => entry.id)
  };

  await runTransaction(db, async tx => {
    const memberSnapshot = await tx.get(doc(db, 'members', uid));
    if (!memberSnapshot.exists()) throw new Error('Member record missing in test fixture.');
    const snapshots = await Promise.all(entries.map(entry => tx.get(doc(db, 'seatLocks', entry.id))));
    if (!skipClientConflictCheck && snapshots.some((snapshot, index) => entries[index].slices.some(slice => {
      const data = snapshot.exists() ? snapshot.data() : {};
      return data[`seats${slice}`]?.[seat] || data[`students${slice}`]?.[studentKey];
    }))) throw new Error('That seat or time was just taken.');

    tx.set(doc(db, 'bookings', bookingId), booking);
    tx.set(doc(db, 'seatLockManifests', bookingId), { id: bookingId, bookingId });
    entries.forEach((entry, index) => {
      if (index === omitLockIndex) return;
      const data = snapshots[index].exists() ? snapshots[index].data() : {
        id: entry.id, date: entry.date, bucket: entry.bucket,
        seats0: {}, seats1: {}, students0: {}, students1: {}
      };
      for (const slice of entry.slices) {
        data[`seats${slice}`] = { ...data[`seats${slice}`], [seat]: bookingId };
        data[`students${slice}`] = { ...data[`students${slice}`], [studentKey]: bookingId };
      }
      data.lastMutation = { bookingId, seat, studentKey, action: 'reserve' };
      tx.set(doc(db, 'seatLocks', entry.id), data);
    });
  });
  return booking;
}

async function finishSeatBooking(bookingId, status, uid) {
  const db = dbFor(uid);
  const bookingRef = doc(db, 'bookings', bookingId);
  await runTransaction(db, async tx => {
    const bookingSnapshot = await tx.get(bookingRef);
    assert.ok(bookingSnapshot.exists());
    const booking = bookingSnapshot.data();
    const locks = await Promise.all(booking.lockIds.map(id => tx.get(doc(db, 'seatLocks', id))));
    tx.update(bookingRef, { status });
    locks.forEach((snapshot, index) => {
      if (!snapshot.exists()) return;
      const lockId = booking.lockIds[index], data = snapshot.data(), changes = {};
      changes.lastMutation = { bookingId, seat: booking.seat, studentKey: booking.studentKey, action: 'release' };
      for (const slice of [0, 1]) {
        const seats = { ...data[`seats${slice}`] };
        const students = { ...data[`students${slice}`] };
        if (seats[booking.seat] === bookingId) { delete seats[booking.seat]; changes[`seats${slice}`] = seats; }
        if (students[booking.studentKey] === bookingId) { delete students[booking.studentKey]; changes[`students${slice}`] = students; }
      }
      tx.update(doc(db, 'seatLocks', lockId), changes);
    });
  });
}

async function borrow(uid, loanId) {
  const db = dbFor(uid);
  const bookRef = doc(db, 'books', 'book-one');
  const memberRef = doc(db, 'members', uid);
  const loanRef = doc(db, 'loans', loanId);
  return runTransaction(db, async tx => {
    const [bookSnapshot, memberSnapshot] = await Promise.all([tx.get(bookRef), tx.get(memberRef)]);
    const book = bookSnapshot.data();
    assert.ok(memberSnapshot.exists());
    if (!bookSnapshot.exists() || book.availableNow < 1) throw new Error('No copies left.');
    let copyLockId;
    let copyLockRef;
    for (let copy = 1; copy <= book.copies; copy += 1) {
      const candidateId = `book-one_${copy}`;
      const candidateRef = doc(db, 'copyLocks', candidateId);
      const candidate = await tx.get(candidateRef);
      if (!candidate.exists()) { copyLockId = candidateId; copyLockRef = candidateRef; break; }
    }
    if (!copyLockRef) throw new Error('No copies left.');
    const loan = { id: loanId, user: uid, bookId: 'book-one', mode: 'dine', created: FUTURE_DATE, due: FUTURE_DATE, status: 'reserved', copyLockId };
    tx.set(loanRef, loan);
    tx.set(copyLockRef, { id: copyLockId, bookId: 'book-one', copyNumber: Number(copyLockId.split('_')[1]), loanId });
    tx.update(bookRef, {
      loans: book.loans + 1,
      activeLoanCount: book.activeLoanCount + 1,
      availableNow: book.availableNow - 1,
      lastLoanId: loanId
    });
    return loan;
  });
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host: '127.0.0.1', port: 8080 }
  });
});

beforeEach(async () => {
  await clearTestDocuments();
  await seedFixtures();
});

after(async () => {
  await testEnv?.cleanup();
});

describe('Authentication profile and private-record rules', () => {
  for (const legacy of [true, false]) it('registers a ' + (legacy ? 'legacy alias' : 'real email') + ' account with a student profile', async () => {
    const app = initializeApp({
      apiKey: 'emulator-api-key',
      authDomain: `${PROJECT_ID}.firebaseapp.com`,
      projectId: PROJECT_ID
    }, `auth-test-${Date.now()}`);
    try {
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      const db = getFirestore(app);
      connectFirestoreEmulator(db, '127.0.0.1', 8080);
      const username = 'auth-emulator-student';
      const email = legacy ? username + '@libratech-b27e.firebaseapp.com' : 'student@example.com';
      const credential = await createUserWithEmailAndPassword(
        auth,
        email,
        'EmulatorPass!123'
      );
      const uid = credential.user.uid;
      const profile = {
        uid, memberId: uid, name: 'Auth Emulator Student', username,
        role: 'student', seatLockKey: 'random-seat-lock-key-auth-test-0001',
        ...(legacy ? {} : { email })
      };
      await assertSucceeds(runTransaction(db, async tx => {
        tx.set(doc(db, 'usernames', username), { uid });
        tx.set(doc(db, 'profiles', uid), profile);
        tx.set(doc(db, 'members', uid), { id: uid, name: profile.name, credit: 75 });
      }));
      await assertSucceeds(getDoc(doc(db, 'profiles', uid)));
      await assertFails(getDocs(collection(db,'books')));
      if (!legacy) {
        await sendEmailVerification(credential.user);
        const response=await fetch('http://127.0.0.1:9099/emulator/v1/projects/'+PROJECT_ID+'/oobCodes');
        assert.equal(response.status,200);
        const {oobCodes}=await response.json();
        const verification=oobCodes.find(code=>code.email===email && code.requestType==='VERIFY_EMAIL');
        assert.ok(verification);
        await applyActionCode(auth,verification.oobCode);
        await credential.user.reload();
        assert.equal(credential.user.emailVerified,true);
        await credential.user.getIdToken(true);
        await assertSucceeds(getDocs(collection(db,'books')));
        await sendPasswordResetEmail(auth,email);
      }
    } finally {
      await deleteApp(app);
    }
  });

  it('allows self-registration as a student with a complete profile/member pair', async () => {
    const uid = 'new-student';
    const username = 'new-student';
    const db = testEnv.authenticatedContext(uid, { email: `${username}@libratech-b27e.firebaseapp.com` }).firestore();
    const profile = {
      uid, memberId: uid, name: 'New Student', username,
      role: 'student', seatLockKey: 'random-seat-lock-key-new-student-0001'
    };
    await assertSucceeds(runTransaction(db, async tx => {
      tx.set(doc(db, 'usernames', username), { uid });
      tx.set(doc(db, 'profiles', uid), profile);
      tx.set(doc(db, 'members', uid), { id: uid, name: profile.name, credit: 75 });
    }));
    await assertSucceeds(getDoc(doc(db, 'profiles', uid)));
    await assertFails(getDoc(doc(testEnv.authenticatedContext(uid,{email_verified:false}).firestore(),'members',uid)));
    await assertSucceeds(getDoc(doc(dbFor(uid),'members',uid)));
  });

  it('rejects student role escalation and moderator self-registration', async () => {
    const studentDb = dbFor('student-a');
    await assertFails(updateDoc(doc(studentDb, 'profiles', 'student-a'), { role: 'moderator' }));
    await assertFails(updateDoc(doc(studentDb, 'profiles', 'student-b'), { role: 'moderator' }));

    const uid = 'self-appointed-moderator';
    const username = 'self-appointed-moderator';
    const db = testEnv.authenticatedContext(uid, { email: `${username}@libratech-b27e.firebaseapp.com` }).firestore();
    await assertFails(runTransaction(db, async tx => {
      tx.set(doc(db, 'usernames', username), { uid });
      tx.set(doc(db, 'profiles', uid), {
        uid, memberId: uid, name: 'Not a moderator', username,
        role: 'moderator', seatLockKey: 'random-seat-lock-key-self-appoint-0001'
      });
      tx.set(doc(db, 'members', uid), { id: uid, name: 'Not a moderator', credit: 75 });
    }));

    const ownerUid = 'self-appointed-system-owner';
    const ownerUsername = 'self-appointed-system-owner';
    const ownerDb = testEnv.authenticatedContext(ownerUid, { email: `${ownerUsername}@libratech-b27e.firebaseapp.com` }).firestore();
    await assertFails(runTransaction(ownerDb, async tx => {
      tx.set(doc(ownerDb, 'usernames', ownerUsername), { uid: ownerUid });
      tx.set(doc(ownerDb, 'profiles', ownerUid), {
        uid: ownerUid, memberId: ownerUid, name: 'Not an owner', username: ownerUsername,
        role: 'systemOwner', seatLockKey: 'random-seat-lock-key-system-owner-0001'
      });
      tx.set(doc(ownerDb, 'members', ownerUid), { id: ownerUid, name: 'Not an owner', credit: 75 });
    }));
  });

  it('preserves library access for moderators with legacy internal addresses', async () => {
    const db=testEnv.authenticatedContext('moderator',{email_verified:false}).firestore();
    await assertSucceeds(getDocs(collection(db,'books')));
    await assertSucceeds(getDocs(collection(db,'members')));
  });

  it('does not let an existing moderator assign moderator role to another profile', async () => {
    await assertFails(updateDoc(doc(dbFor('moderator'), 'profiles', 'student-a'), { role: 'moderator' }));
  });

  it('denies students access to another student’s member, booking, loan, and history documents', async () => {
    await adminDb(async db => {
      await setDoc(doc(db, 'bookings', 'private-booking'), { id: 'private-booking', user: 'student-b', status: 'booked' });
      await setDoc(doc(db, 'loans', 'private-loan'), { id: 'private-loan', user: 'student-b', status: 'reserved' });
      await setDoc(doc(db, 'history', 'private-history'), { user: 'student-b', delta: 3, reason: 'private' });
    });
    const db = dbFor('student-a');
    await assertFails(getDoc(doc(db, 'members', 'student-b')));
    await assertFails(getDoc(doc(db, 'bookings', 'private-booking')));
    await assertFails(getDoc(doc(db, 'loans', 'private-loan')));
    await assertFails(getDoc(doc(db, 'history', 'private-history')));
    await assertFails(getDocs(query(collection(db, 'loans'), where('user', '==', 'student-b'))));
  });
});

describe('Borrow, return, and inventory rules', () => {
  it('borrows and returns atomically with activeLoanCount, availability, and copyLocks in sync', async () => {
    const loan = await assertSucceeds(borrow('student-a', 'loan-return-test'));
    const studentDb = dbFor('student-a');
    let book = (await getDoc(doc(studentDb, 'books', 'book-one'))).data();
    assert.equal(book.activeLoanCount, 1);
    assert.equal(book.availableNow, 1);
    assert.equal((await getDoc(doc(studentDb, 'copyLocks', loan.copyLockId))).exists(), true);

    const moderatorDb = dbFor('moderator');
    const historyRef = doc(collection(moderatorDb, 'history'));
    await assertSucceeds(runTransaction(moderatorDb, async tx => {
      const loanRef = doc(moderatorDb, 'loans', loan.id);
      const memberRef = doc(moderatorDb, 'members', 'student-a');
      const bookRef = doc(moderatorDb, 'books', 'book-one');
      const lockRef = doc(moderatorDb, 'copyLocks', loan.copyLockId);
      const [loanSnap, memberSnap, bookSnap, lockSnap] = await Promise.all([
        tx.get(loanRef), tx.get(memberRef), tx.get(bookRef), tx.get(lockRef)
      ]);
      assert.ok(loanSnap.exists() && memberSnap.exists() && bookSnap.exists() && lockSnap.exists());
      const nextCredit = memberSnap.data().credit + 5;
      tx.update(loanRef, { status: 'returned', returnType: 'on-time' });
      tx.delete(lockRef);
      tx.update(bookRef, {
        activeLoanCount: bookSnap.data().activeLoanCount - 1,
        availableNow: bookSnap.data().availableNow + 1,
        lastLoanId: loan.id
      });
      tx.update(memberRef, { credit: nextCredit });
      tx.set(historyRef, { user: 'student-a', delta: 5, reason: 'Returned a book on time', at: 1 });
    }));

    book = (await getDoc(doc(moderatorDb, 'books', 'book-one'))).data();
    assert.equal(book.activeLoanCount, 0);
    assert.equal(book.availableNow, 2);
    assert.equal((await getDoc(doc(moderatorDb, 'copyLocks', loan.copyLockId))).exists(), false);
    assert.equal((await getDoc(doc(moderatorDb, 'loans', loan.id))).data().status, 'returned');
  });

  it('allows only one concurrent borrower to reserve the final copy', async () => {
    await adminDb(async db => {
      await setDoc(doc(db, 'books', 'book-one'), {
        id: 'book-one', title: 'Only Copy', copies: 1, out: 0,
        loans: 0, activeLoanCount: 0, availableNow: 1, lastLoanId: ''
      });
    });
    const results = await Promise.allSettled([
      borrow('student-a', 'concurrent-loan-a'),
      borrow('student-b', 'concurrent-loan-b')
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const db = dbFor('moderator');
    const book = (await getDoc(doc(db, 'books', 'book-one'))).data();
    assert.equal(book.activeLoanCount, 1);
    assert.equal(book.availableNow, 0);
    assert.equal((await getDocs(collection(db, 'copyLocks'))).size, 1);
    assert.equal((await getDocs(query(collection(db, 'loans'), where('status', '==', 'reserved')))).size, 1);
  });

  it('prevents moderators from deleting books with active loans or changing the counter directly', async () => {
    await borrow('student-a', 'loan-prevents-delete');
    const moderatorDb = dbFor('moderator');
    await assertFails(deleteDoc(doc(moderatorDb, 'books', 'book-one')));
    await assertFails(updateDoc(doc(moderatorDb, 'books', 'book-one'), { activeLoanCount: 0 }));
    await assertSucceeds(getDoc(doc(moderatorDb, 'books', 'book-one')));
  });
});

describe('Seat occupancy and overlap lock rules', () => {
  it('uses integer, deterministic lock IDs for a booking starting on a 15-minute boundary', async () => {
    await assertSucceeds(reserveSeat('student-a', 'seat-quarter-hour-start', 'A3', 555, 615));
    const db = dbFor('student-a');
    const booking = (await getDoc(doc(db, 'bookings', 'seat-quarter-hour-start'))).data();
    assert.deepEqual(booking.lockIds, [
      `${FUTURE_DATE}_540`, `${FUTURE_DATE}_570`, `${FUTURE_DATE}_600`
    ]);
    for (const lockId of booking.lockIds) {
      const lock = (await getDoc(doc(db, 'seatLocks', lockId))).data();
      assert.equal(lock.id, lockId);
      assert.equal(lock.date, FUTURE_DATE);
    }
  });

  it('rejects a booking whose manifest does not prove every required lock', async () => {
    await assertFails(reserveSeat('student-a', 'seat-missing-lock', 'A3', 540, 600, { omitLockIndex: 1 }));
    let created;
    await adminDb(async db => { created = (await getDoc(doc(db, 'bookings', 'seat-missing-lock'))).exists(); });
    assert.equal(created, false);
  });

  it('supports the maximum four-hour booking across nine locks and releases every lock on cancellation', async () => {
    await assertSucceeds(reserveSeat('student-a', 'seat-nine-locks', 'A4', 495, 735));
    const studentDb = dbFor('student-a');
    const booking = (await getDoc(doc(studentDb, 'bookings', 'seat-nine-locks'))).data();
    assert.equal(booking.lockIds.length, 9);
    await assertSucceeds(finishSeatBooking('seat-nine-locks', 'cancelled', 'student-a'));
    for (const lockId of booking.lockIds) {
      const lock = (await getDoc(doc(studentDb, 'seatLocks', lockId))).data();
      assert.equal(Object.values(lock.seats0).includes(booking.id) || Object.values(lock.seats1).includes(booking.id), false);
      assert.equal(Object.values(lock.students0).includes(booking.id) || Object.values(lock.students1).includes(booking.id), false);
    }
  });

  it('rejects a student’s overlapping booking on another seat', async () => {
    await assertSucceeds(reserveSeat('student-a', 'seat-a-first', 'A1', 540, 600));
    await assertFails(reserveSeat('student-a', 'seat-a-overlap', 'B1', 555, 615, { skipClientConflictCheck: true }));
  });

  it('rejects two students attempting the same seat and time', async () => {
    await assertSucceeds(reserveSeat('student-a', 'same-seat-first', 'C2', 600, 660));
    await assertFails(reserveSeat('student-b', 'same-seat-second', 'C2', 600, 660, { skipClientConflictCheck: true }));
  });

  it('serializes simultaneous attempts for the same seat and time', async () => {
    const results = await Promise.allSettled([
      reserveSeat('student-a', 'seat-race-a', 'F4', 630, 690),
      reserveSeat('student-b', 'seat-race-b', 'F4', 630, 690)
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const moderatorDb = dbFor('moderator');
    assert.equal((await getDocs(query(collection(moderatorDb, 'bookings'), where('date', '==', FUTURE_DATE)))).size, 1);
    const firstLock = (await getDoc(doc(moderatorDb, 'seatLocks', `${FUTURE_DATE}_630`))).data();
    assert.ok(firstLock.seats0?.F4);
  });

  it('serializes simultaneous overlapping times for one student across different seats', async () => {
    const results = await Promise.allSettled([
      reserveSeat('student-a', 'student-race-a', 'A2', 540, 600),
      reserveSeat('student-a', 'student-race-b', 'B2', 555, 615)
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const moderatorDb = dbFor('moderator');
    assert.equal((await getDocs(query(collection(moderatorDb, 'bookings'), where('date', '==', FUTURE_DATE)))).size, 1);
  });

  it('allows cancellation and no-show only when both seat and student lock slices are released', async () => {
    await assertSucceeds(reserveSeat('student-a', 'seat-cancel-test', 'D1', 540, 600));
    await assertSucceeds(finishSeatBooking('seat-cancel-test', 'cancelled', 'student-a'));
    let db = dbFor('student-a');
    assert.equal((await getDoc(doc(db, 'bookings', 'seat-cancel-test'))).data().status, 'cancelled');
    let lock = (await getDoc(doc(db, 'seatLocks', `${FUTURE_DATE}_540`))).data();
    assert.equal(lock.seats0?.D1, undefined);
    assert.equal(lock.students0?.[profiles['student-a'].seatLockKey], undefined);

    await assertSucceeds(reserveSeat('student-b', 'seat-noshow-test', 'D1', 540, 600));
    await assertSucceeds(finishSeatBooking('seat-noshow-test', 'noshow', 'moderator'));
    db = dbFor('moderator');
    assert.equal((await getDoc(doc(db, 'bookings', 'seat-noshow-test'))).data().status, 'noshow');
    lock = (await getDoc(doc(db, 'seatLocks', `${FUTURE_DATE}_540`))).data();
    assert.equal(lock.seats0?.D1, undefined);
    assert.equal(lock.students0?.[profiles['student-b'].seatLockKey], undefined);
  });

  it('allows attendance while retaining occupancy, and rejects another student cancelling the booking', async () => {
    await assertSucceeds(reserveSeat('student-a', 'seat-attendance-test', 'E1', 540, 600));
    await assertFails(finishSeatBooking('seat-attendance-test', 'cancelled', 'student-b'));

    const moderatorDb = dbFor('moderator');
    await assertSucceeds(updateDoc(doc(moderatorDb, 'bookings', 'seat-attendance-test'), { status: 'attended' }));
    const lock = (await getDoc(doc(moderatorDb, 'seatLocks', `${FUTURE_DATE}_540`))).data();
    assert.equal(lock.seats0?.E1, 'seat-attendance-test');
    assert.equal(lock.students0?.[profiles['student-a'].seatLockKey], 'seat-attendance-test');
  });
});

describe('Genre catalog and book genre rules', () => {
  it('allows moderators to manage genres while students can only read them', async () => {
    const moderatorDb = dbFor('moderator');
    const studentDb = dbFor('student-a');
    const genreRef = doc(moderatorDb, 'genres', 'fantasy');
    await assertSucceeds(setDoc(genreRef, { id: 'fantasy', name: 'Fantasy', bookCount: 0 }));
    await assertSucceeds(getDoc(doc(studentDb, 'genres', 'fantasy')));
    await assertFails(setDoc(doc(studentDb, 'genres', 'student-created'), { id: 'student-created', name: 'Student Genre', bookCount: 0 }));
    await assertFails(updateDoc(doc(studentDb, 'genres', 'fantasy'), { name: 'Renamed by student' }));
    await assertFails(deleteDoc(doc(studentDb, 'genres', 'fantasy')));
  });

  it('accepts books with one or multiple non-empty genres and rejects malformed genre arrays', async () => {
    const moderatorDb = dbFor('moderator');
    await assertSucceeds(setDoc(doc(moderatorDb, 'books', 'one-genre'), {
      id: 'one-genre', title: 'Single', copies: 2, activeLoanCount: 0, availableNow: 2, genres: ['Fantasy']
    }));
    await assertSucceeds(setDoc(doc(moderatorDb, 'books', 'multi-genre'), {
      id: 'multi-genre', title: 'Multiple', copies: 2, activeLoanCount: 0, availableNow: 2, genres: ['Fantasy', 'Adventure']
    }));
    await assertFails(setDoc(doc(moderatorDb, 'books', 'empty-genres'), {
      id: 'empty-genres', title: 'Invalid', copies: 2, activeLoanCount: 0, availableNow: 2, genres: []
    }));
    await assertFails(setDoc(doc(moderatorDb, 'books', 'non-string-genre'), {
      id: 'non-string-genre', title: 'Invalid', copies: 2, activeLoanCount: 0, availableNow: 2, genres: ['Fantasy', 4]
    }));
  });

  it('allows moderators to update genres, denies students, and blocks deletion while bookCount is nonzero', async () => {
    const moderatorDb = dbFor('moderator');
    const studentDb = dbFor('student-a');
    await assertSucceeds(setDoc(doc(moderatorDb, 'genres', 'adventure'), { id: 'adventure', name: 'Adventure', bookCount: 1 }));
    await assertFails(deleteDoc(doc(moderatorDb, 'genres', 'adventure')));
    await assertSucceeds(updateDoc(doc(moderatorDb, 'genres', 'adventure'), { name: 'Adventure Stories' }));
    await assertSucceeds(updateDoc(doc(moderatorDb, 'books', 'book-one'), { genres: ['Adventure', 'Fantasy'] }));
    await assertFails(updateDoc(doc(studentDb, 'books', 'book-one'), { genres: ['Student assigned'] }));
    await assertFails(updateDoc(doc(studentDb, 'genres', 'adventure'), { bookCount: 0 }));
    await assertSucceeds(setDoc(doc(moderatorDb, 'genres', 'unused'), { id: 'unused', name: 'Unused', bookCount: 0 }));
    await assertSucceeds(deleteDoc(doc(moderatorDb, 'genres', 'unused')));
  });
});

describe('Rejected unauthorized operations', () => {
  it('rejects unauthenticated reads and student writes to moderator-only collections/actions', async () => {
    const anonymousDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonymousDb, 'books', 'book-one')));

    const studentDb = dbFor('student-a');
    await assertFails(setDoc(doc(studentDb, 'history', 'student-forged-history'), {
      user: 'student-a', delta: 100, reason: 'forged', at: 1
    }));
    await assertFails(updateDoc(doc(studentDb, 'books', 'book-one'), {
      activeLoanCount: 1, availableNow: 1, loans: 1, lastLoanId: 'forged-loan'
    }));
  });
});
