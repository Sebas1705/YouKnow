// Security rules tests. Each case mirrors a real operation of the app (data/firestore and
// data/realtime) or something a client must not be able to do. Run: npm test (starts the
// Firestore and Realtime Database emulators, see package.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import {
  Timestamp, collection, deleteDoc, doc, getDoc, getDocs, orderBy, query, serverTimestamp, setDoc, updateDoc, where, writeBatch,
} from "firebase/firestore";
import { ref, get, remove, set, update } from "firebase/database";
import { ref as storageRef, deleteObject, getBytes, uploadBytes } from "firebase/storage";

const alice = "alice";
const bob = "bob";
const user = (over = {}) => ({
  provider: 0, nickName: "alice", photoUrl: null, groupId: null,
  points: 0, credits: 1000, logged: true, ...over,
});
const maxInt = 2147483647; // UserDocument maps points and credits onto a Kotlin Int.

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-youknow",
    firestore: { rules: readFileSync("../firestore.rules", "utf8") },
    database: { rules: readFileSync("../database.rules.json", "utf8") },
    storage: { rules: readFileSync("../storage.rules", "utf8") },
  });
});
after(() => env.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await env.clearDatabase();
});

const smallImage = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0]); // a few JPEG-ish bytes, well under the 5 MB cap
const bigImage = () => new Uint8Array(6 * 1024 * 1024); // over the 5 MB cap

const as = (uid) => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext());
const seed = (fn) => env.withSecurityRulesDisabled(fn);

// What the app does at the end of a round (FirestoreRepository.addRoundRewards): one batch with the
// profile update and the round event keyed by the new points total.
const earn = async (db, uid, { points, credits = 0, kind = "game", date, total, at = serverTimestamp() }) => {
  const current = (await getDoc(doc(db, "users", uid))).data() ?? { points: 0, credits: 0 };
  const after = { points: current.points + points, credits: current.credits + credits };
  const batch = writeBatch(db);
  batch.update(doc(db, "users", uid), after);
  const event = { kind, points, credits, at, ...(date ? { date } : {}) };
  batch.set(doc(db, "users", uid, "events", String(total ?? after.points)), event);
  if (kind === "daily") batch.set(doc(db, "users", uid, "dailyCompletions", date), { date, at: serverTimestamp() });
  return batch.commit();
};
const longAgo = () => Timestamp.fromMillis(Date.now() - 60_000);
const seedEvent = (uid, total, at) =>
  seed((c) => setDoc(doc(c.firestore(), "users", uid, "events", String(total)), { kind: "game", points: total, credits: 0, at }));

describe("Firestore users", () => {
  test("a user creates, updates and deletes their own profile", async () => {
    const db = as(alice).firestore();
    await assertSucceeds(setDoc(doc(db, "users", alice), user()));
    await assertSucceeds(updateDoc(doc(db, "users", alice), { credits: 5 })); // spending credits
    await assertSucceeds(updateDoc(doc(db, "users", alice), { groupId: "g-alice" }));
    await assertSucceeds(updateDoc(doc(db, "users", alice), { groupId: null }));
    await assertSucceeds(updateDoc(doc(db, "users", alice), { nickName: "Ali", photoUrl: "https://x/y.png" }));
    await assertSucceeds(deleteDoc(doc(db, "users", alice)));
  });

  test("signed-in users read others (ranking, nickname search), anonymous clients do not", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "users", bob), user({ nickName: "bob", points: 7 })));
    const db = as(alice).firestore();
    await assertSucceeds(getDoc(doc(db, "users", bob)));
    await assertSucceeds(getDocs(query(collection(db, "users"), orderBy("points"))));
    await assertSucceeds(getDocs(query(collection(db, "users"), where("nickName", "==", "bob"))));
    await assertFails(getDoc(doc(as(null).firestore(), "users", bob)));
  });

  test("nobody writes someone else's profile", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "users", bob), user({ nickName: "bob" })));
    const db = as(alice).firestore();
    await assertFails(updateDoc(doc(db, "users", bob), { nickName: "mine now" }));
    await assertFails(earn(db, bob, { points: 10, credits: 1 }));
    await assertFails(deleteDoc(doc(db, "users", bob)));
    await assertFails(setDoc(doc(db, "users", "carol"), user()));
  });

  test("profiles reject negative credits, unknown fields and wrong types", async () => {
    const db = as(alice).firestore();
    await assertFails(setDoc(doc(db, "users", alice), user({ credits: -1 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ isAdmin: true })));
    await assertFails(setDoc(doc(db, "users", alice), user({ points: "lots" })));
  });

  test("profiles reject every value UserDocument can't map: everyone reads them in the ranking", async () => {
    const db = as(alice).firestore();
    await assertFails(setDoc(doc(db, "users", alice), user({ logged: "x" })));
    await assertFails(setDoc(doc(db, "users", alice), user({ provider: "x" })));
    await assertFails(setDoc(doc(db, "users", alice), user({ provider: 2 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ provider: -1 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ points: maxInt + 1 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ credits: maxInt + 1 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ nickName: 7 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ photoUrl: 7 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ groupId: {} })));

    await assertSucceeds(setDoc(doc(db, "users", alice), user({ provider: 1 })));
    await assertFails(updateDoc(doc(db, "users", alice), { logged: "x" }));
    await assertFails(updateDoc(doc(db, "users", alice), { points: maxInt + 1 }));
  });

  test("a new profile cannot carry an email, not even the user's own", async () => {
    const db = as(alice).firestore();
    await assertFails(setDoc(doc(db, "users", alice), user({ email: "a@example.com" })));

    await assertSucceeds(setDoc(doc(db, "users", alice), user()));
    await assertFails(updateDoc(doc(db, "users", alice), { email: "a@example.com" }));
  });

  test("a profile written by an old version keeps working until the migration removes its email", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "users", alice), user({ email: "a@example.com" })));
    const db = as(alice).firestore();

    await assertSucceeds(earn(db, alice, { points: 30, credits: 3 }));
    await assertSucceeds(updateDoc(doc(db, "users", alice), { nickName: "Ali" }));
    await assertFails(updateDoc(doc(db, "users", alice), { email: "other@example.com" }));

    await assertSucceeds(setDoc(doc(db, "users", alice), user({ nickName: "Ali", points: 30, credits: 1003 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ nickName: "Ali", points: 30, credits: 1003, email: "a@example.com" })));
  });
});

describe("Firestore points and credits", () => {
  const seedAlice = (over = {}) => seed((c) => setDoc(doc(c.firestore(), "users", alice), user(over)));

  test("a new profile starts at 0 points and 1000 credits, not at a forged score", async () => {
    const db = as(alice).firestore();
    await assertFails(setDoc(doc(db, "users", alice), user({ points: 5000000 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ points: 1 })));
    await assertFails(setDoc(doc(db, "users", alice), user({ credits: 999999 })));
    await assertSucceeds(setDoc(doc(db, "users", alice), user()));
  });

  test("a round adds its points and credits together with its event", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertSucceeds(earn(db, alice, { points: 100, credits: 10 }));
    const profile = (await getDoc(doc(db, "users", alice))).data();
    assert.equal(profile.points, 100);
    assert.equal(profile.credits, 1010);
    assert.equal((await getDoc(doc(db, "users", alice, "events", "100"))).data().points, 100);
  });

  test("points cannot be written directly, without an event", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertFails(updateDoc(doc(db, "users", alice), { points: 5 }));
    await assertFails(updateDoc(doc(db, "users", alice), { credits: 5000 }));
    await assertFails(updateDoc(doc(db, "users", alice), { points: 5, credits: 1001 }));
  });

  test("an event alone, without the profile update, is refused", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertFails(setDoc(doc(db, "users", alice, "events", "100"), { kind: "game", points: 100, credits: 0, at: serverTimestamp() }));
  });

  test("the event has to state exactly what the profile gained", async () => {
    await seedAlice({ points: 50, credits: 1000 });
    const db = as(alice).firestore();
    const batchWith = (profile, event, total = String(profile.points)) => {
      const batch = writeBatch(db);
      batch.update(doc(db, "users", alice), profile);
      batch.set(doc(db, "users", alice, "events", total), { kind: "game", at: serverTimestamp(), ...event });
      return batch.commit();
    };
    await assertFails(batchWith({ points: 150, credits: 1000 }, { points: 50, credits: 0 })); // gained more than stated
    await assertFails(batchWith({ points: 100, credits: 1050 }, { points: 50, credits: 0 })); // credits not stated
    await assertFails(batchWith({ points: 100, credits: 1000 }, { points: 50, credits: 0 }, "999")); // wrong event key
    await assertFails(batchWith({ points: 100, credits: 1000 }, { points: 50, credits: 0, extra: 1 })); // unknown field
    await assertFails(batchWith({ points: 100, credits: 1000 }, { points: 50, credits: 0, at: Timestamp.fromMillis(1) })); // forged time
    await assertFails(batchWith({ points: 100, credits: 1000 }, { points: 50, credits: 0, kind: "bonus" })); // unknown kind
    await assertSucceeds(batchWith({ points: 100, credits: 1000 }, { points: 50, credits: 0 }));
  });

  test("one round is capped at 10000 points and credits at a tenth of the points", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertFails(earn(db, alice, { points: 10001 }));
    await assertFails(earn(db, alice, { points: 100, credits: 11 }));
    await assertFails(earn(db, alice, { points: 0, credits: 0 }));
    await assertFails(earn(db, alice, { points: -5 }));
    await assertSucceeds(earn(db, alice, { points: 10000, credits: 1000 }));
  });

  test("points never decrease and credits only decrease on their own", async () => {
    await seedAlice({ points: 500, credits: 500 });
    const db = as(alice).firestore();
    await assertFails(updateDoc(doc(db, "users", alice), { points: 400 }));
    await assertFails(updateDoc(doc(db, "users", alice), { points: 0 }));
    await assertSucceeds(updateDoc(doc(db, "users", alice), { credits: 100 })); // e.g. creating a group
    await assertFails(earn(db, alice, { points: -100 }));
  });

  test("rounds are at least 10 seconds apart; the first one, or one after a pause, goes through", async () => {
    await seedAlice({ points: 100 });
    await seedEvent(alice, 100, Timestamp.now());
    const db = as(alice).firestore();
    await assertFails(earn(db, alice, { points: 10 }));

    await seedEvent(alice, 100, longAgo());
    await assertSucceeds(earn(db, alice, { points: 10 }));
    await assertFails(earn(db, alice, { points: 10 })); // right after the one above
  });

  test("an event cannot be edited or deleted, so a total is reached once", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertSucceeds(earn(db, alice, { points: 100 }));
    await assertFails(updateDoc(doc(db, "users", alice, "events", "100"), { points: 1 }));
    await assertFails(deleteDoc(doc(db, "users", alice, "events", "100")));
    // Reaching the same total again is refused, whatever the profile says.
    await seed((c) => updateDoc(doc(c.firestore(), "users", alice), { points: 0 }));
    await seedEvent(alice, 0, longAgo());
    await assertFails(earn(db, alice, { points: 100 }));
  });

  test("totals stay under 10 000 000 points and 1 000 000 credits", async () => {
    await seedAlice({ points: 9995000, credits: 1000 });
    const db = as(alice).firestore();
    await assertFails(earn(db, alice, { points: 6000, credits: 600 }));
    await seedAlice({ points: 100, credits: 999999 });
    await assertFails(earn(db, alice, { points: 100, credits: 10 }));
  });

  test("nobody reads or writes someone else's events", async () => {
    await seedAlice();
    await seedEvent(alice, 10, longAgo());
    const db = as(bob).firestore();
    await assertFails(getDoc(doc(db, "users", alice, "events", "10")));
    await assertFails(setDoc(doc(db, "users", alice, "events", "20"), { kind: "game", points: 10, credits: 0, at: serverTimestamp() }));
    await assertSucceeds(getDoc(doc(as(alice).firestore(), "users", alice, "events", "10")));
  });
});

describe("Firestore daily challenge completions", () => {
  const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const today = day(0);
  const publish = (date) => seed((c) => setDoc(doc(c.firestore(), "dailyChallenges", date), { date, questions: [] }));
  const seedAlice = () => seed((c) => setDoc(doc(c.firestore(), "users", alice), user()));

  test("a player completes the day's challenge once", async () => {
    await publish(today);
    await seedAlice();
    const db = as(alice).firestore();
    await assertSucceeds(earn(db, alice, { points: 40, credits: 4, kind: "daily", date: today }));
    assert.equal((await getDoc(doc(db, "users", alice, "dailyCompletions", today))).data().date, today);
  });

  test("the same day cannot be replayed for points, not even after the rate limit", async () => {
    await publish(today);
    await seedAlice();
    const db = as(alice).firestore();
    await assertSucceeds(earn(db, alice, { points: 40, kind: "daily", date: today }));
    await seedEvent(alice, 40, longAgo());
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: today }));
    await assertFails(setDoc(doc(db, "users", alice, "dailyCompletions", today), { date: today, at: serverTimestamp() }));
    await assertFails(deleteDoc(doc(db, "users", alice, "dailyCompletions", today)));
  });

  test("each player has their own completion for the day", async () => {
    await publish(today);
    await seedAlice();
    await seed((c) => setDoc(doc(c.firestore(), "users", bob), user({ nickName: "bob" })));
    await assertSucceeds(earn(as(alice).firestore(), alice, { points: 40, kind: "daily", date: today }));
    await assertSucceeds(earn(as(bob).firestore(), bob, { points: 40, kind: "daily", date: today }));
  });

  test("yesterday is accepted for a round that ended after midnight; other days are not", async () => {
    await publish(day(-1));
    await publish(day(-5));
    await publish(day(2));
    await seedAlice();
    const db = as(alice).firestore();
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: day(-5) }));
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: day(2) }));
    await assertSucceeds(earn(db, alice, { points: 40, kind: "daily", date: day(-1) }));
  });

  test("a day with no published challenge, a daily round over 100 points or a malformed date is refused", async () => {
    await seedAlice();
    const db = as(alice).firestore();
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: today })); // nothing published
    await publish(today);
    await assertFails(earn(db, alice, { points: 101, kind: "daily", date: today }));
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: "today" }));
  });

  test("a completion on its own, without a points gain, is refused", async () => {
    await publish(today);
    await seedAlice();
    await assertFails(setDoc(doc(as(alice).firestore(), "users", alice, "dailyCompletions", today), { date: today, at: serverTimestamp() }));
  });
});

describe("Firestore account deletion leftovers", () => {
  const today = new Date().toISOString().slice(0, 10);
  const seedAll = () =>
    seed(async (c) => {
      const db = c.firestore();
      await setDoc(doc(db, "dailyChallenges", today), { date: today, questions: [] });
      await setDoc(doc(db, "users", alice), user({ points: 40 }));
      await setDoc(doc(db, "users", alice, "events", "40"), { kind: "daily", points: 40, credits: 0, at: Timestamp.now(), date: today });
      await setDoc(doc(db, "users", alice, "dailyCompletions", today), { date: today, at: Timestamp.now() });
    });
  const dropProfile = () => seed((c) => deleteDoc(doc(c.firestore(), "users", alice)));

  test("while the profile exists, events and completions cannot be deleted", async () => {
    await seedAll();
    const db = as(alice).firestore();
    await assertFails(deleteDoc(doc(db, "users", alice, "events", "40")));
    await assertFails(deleteDoc(doc(db, "users", alice, "dailyCompletions", today)));
  });

  test("the owner deletes events and completions once the profile is gone", async () => {
    await seedAll();
    await dropProfile();
    const db = as(alice).firestore();
    await assertSucceeds(deleteDoc(doc(db, "users", alice, "events", "40")));
    await assertSucceeds(deleteDoc(doc(db, "users", alice, "dailyCompletions", today)));
  });

  test("the profile and its leftovers cannot go in the same batch", async () => {
    await seedAll();
    const db = as(alice).firestore();
    const batch = writeBatch(db);
    batch.delete(doc(db, "users", alice));
    batch.delete(doc(db, "users", alice, "events", "40"));
    await assertFails(batch.commit()); // exists() sees the profile as it was before the batch
  });

  test("other users and signed-out clients cannot delete someone else's leftovers", async () => {
    await seedAll();
    await dropProfile();
    await assertFails(deleteDoc(doc(as(bob).firestore(), "users", alice, "events", "40")));
    await assertFails(deleteDoc(doc(as(bob).firestore(), "users", alice, "dailyCompletions", today)));
    await assertFails(deleteDoc(doc(as(null).firestore(), "users", alice, "events", "40")));
  });

  test("a deleted account cannot edit leftovers or add events or completions without a profile", async () => {
    await seedAll();
    await dropProfile();
    const db = as(alice).firestore();
    await assertFails(updateDoc(doc(db, "users", alice, "events", "40"), { points: 10000 }));
    await assertFails(setDoc(doc(db, "users", alice, "events", "99"), { kind: "game", points: 59, credits: 0, at: serverTimestamp() }));
    await assertFails(setDoc(doc(db, "users", alice, "dailyCompletions", "2000-01-01"), { date: "2000-01-01", at: serverTimestamp() }));
  });

  test("deleting the account does not reopen replays: a new profile starts from 0 and the day pays once", async () => {
    await seedAll();
    await dropProfile();
    const db = as(alice).firestore();
    await assertSucceeds(deleteDoc(doc(db, "users", alice, "events", "40")));
    await assertSucceeds(deleteDoc(doc(db, "users", alice, "dailyCompletions", today)));
    await assertFails(setDoc(doc(db, "users", alice), user({ points: 40 }))); // no carrying the score over
    await assertSucceeds(setDoc(doc(db, "users", alice), user()));
    await assertSucceeds(earn(db, alice, { points: 40, kind: "daily", date: today })); // a fresh profile
    await seedEvent(alice, 40, longAgo());
    await assertFails(earn(db, alice, { points: 40, kind: "daily", date: today })); // the day is spent again
    await assertFails(deleteDoc(doc(db, "users", alice, "dailyCompletions", today))); // and cannot be cleared
  });
});

describe("Firestore news and surveys", () => {
  test("news are read-only", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "news", "n1"), { title_es: "t" }));
    const db = as(alice).firestore();
    await assertSucceeds(getDocs(collection(db, "news")));
    await assertFails(setDoc(doc(db, "news", "n2"), { title_es: "spam" }));
  });

  test("each user publishes only their own survey", async () => {
    const db = as(alice).firestore();
    await assertSucceeds(setDoc(doc(db, "surveys", alice), { authorFirebaseId: alice, authorNickName: "alice" }));
    await assertSucceeds(getDocs(collection(db, "surveys")));
    await assertFails(setDoc(doc(db, "surveys", bob), { authorFirebaseId: bob }));
    await assertFails(setDoc(doc(db, "surveys", alice), { authorFirebaseId: bob }));
  });

  test("only the author deletes their survey, and deleting one that is not there is fine", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "surveys", alice), { authorFirebaseId: alice, authorNickName: "alice", authorAge: 30, profession: "dev" }));
    await assertFails(deleteDoc(doc(as(bob).firestore(), "surveys", alice)));
    await assertFails(deleteDoc(doc(as(null).firestore(), "surveys", alice)));
    await assertSucceeds(deleteDoc(doc(as(alice).firestore(), "surveys", alice)));
    assert.equal((await getDoc(doc(as(alice).firestore(), "surveys", alice))).exists(), false);
    await assertSucceeds(deleteDoc(doc(as(alice).firestore(), "surveys", alice))); // a retry
  });

  test("anything else is denied", async () => {
    await assertFails(setDoc(doc(as(alice).firestore(), "other", "x"), { a: 1 }));
  });
});

describe("Firestore daily challenges", () => {
  const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const today = day(0);
  const question = (over = {}) => ({ question: "q", answers: ["a", "b"], correctAnswer: "a", category: "ANY", difficulty: "MEDIUM", quizType: "MULTIPLE", ...over });
  const challenge = (over = {}) => ({ date: today, questions: [question()], ...over });
  const publish = (db, date, data) => setDoc(doc(db, "dailyChallenges", date), data);
  const verified = (uid) => env.authenticatedContext(uid, { email_verified: true });

  test("the first device publishes the day's shared round", async () => {
    const db = verified(alice).firestore();
    await assertSucceeds(publish(db, today, challenge()));
    await assertSucceeds(getDoc(doc(db, "dailyChallenges", today)));
  });

  test("accepts the largest round the rules allow", async () => {
    // Exactly what the app publishes every day (5 questions, up to 4 answers), so it also guards the
    // budget of 1000 expressions per request: over it, this write is denied.
    const answers = ["a", "b", "c", "d"];
    const questions = Array(5).fill(question({ answers, correctAnswer: "d" }));
    await assertSucceeds(publish(verified(alice).firestore(), today, challenge({ questions })));
  });

  test("only verified accounts publish", async () => {
    await assertFails(publish(as(alice).firestore(), today, challenge()));
    await assertFails(publish(env.authenticatedContext(alice, { email_verified: false }).firestore(), today, challenge()));
  });

  test("only the current day can be published, with a day of clock skew", async () => {
    const db = verified(alice).firestore();
    for (const date of [day(1), day(-1)]) {
      await assertSucceeds(publish(db, date, challenge({ date })));
    }
    for (const date of [day(3), day(365), day(-3), "2099-01-01"]) {
      await assertFails(publish(db, date, challenge({ date })));
    }
    await assertFails(publish(db, "2026-13-45", challenge({ date: "2026-13-45" })));
  });

  test("rejects questions the app can't map or play", async () => {
    const db = verified(alice).firestore();
    const bad = [
      [1, 2],
      ["text"],
      [null],
      [{}],
      [question(), 1],
      [question({ question: 7 })],
      [question({ question: "" })],
      [question({ answers: "ab" })],
      [question({ answers: [1, 2], correctAnswer: 1 })],
      [question({ answers: ["a", 2] })],
      [question({ answers: ["a", "b", 3] })],
      [question({ answers: ["a", "b", "c", 4] })],
      [question({ answers: ["a"] })],
      [question({ answers: ["a", "b", "c", "d", "e"] })],
      [question({ correctAnswer: "z" })],
      [question({ correctAnswer: 1 })],
      [question({ category: 7 })],
      [question({ difficulty: null })],
      [question({ quizType: {} })],
      [question({ extra: true })],
      [question({ question: "q".repeat(1001) })],
      [{ question: "q", answers: ["a", "b"], correctAnswer: "a" }],
    ];
    for (const questions of bad) {
      await assertFails(publish(db, today, challenge({ questions })));
    }
  });

  test("a bad question is caught at any position", async () => {
    const db = verified(alice).firestore();
    for (let i = 0; i < 5; i++) {
      const questions = Array(5).fill(question());
      questions[i] = 1;
      await assertFails(publish(db, today, challenge({ questions })));
    }
  });

  test("anonymous clients neither read nor publish", async () => {
    const db = as(null).firestore();
    await assertFails(getDoc(doc(db, "dailyChallenges", today)));
    await assertFails(publish(db, today, challenge()));
  });

  test("once published, the day is immutable — the losing device just reads it back", async () => {
    await seed((c) => setDoc(doc(c.firestore(), "dailyChallenges", today), challenge()));
    const db = verified(alice).firestore();
    await assertFails(publish(db, today, challenge()));
    await assertFails(publish(db, today, challenge({ questions: [] })));
    await assertFails(updateDoc(doc(db, "dailyChallenges", today), { questions: [] }));
    await assertFails(deleteDoc(doc(db, "dailyChallenges", today)));
    await assertSucceeds(getDoc(doc(db, "dailyChallenges", today)));
  });

  test("rejects a mismatched date, an empty or oversized round, and unknown fields", async () => {
    const db = verified(alice).firestore();
    await assertFails(publish(db, today, challenge({ date: "2020-01-01" })));
    await assertFails(publish(db, today, challenge({ questions: [] })));
    await assertFails(publish(db, today, challenge({ questions: "x" })));
    await assertFails(publish(db, today, challenge({ questions: Array(6).fill(question()) })));
    await assertFails(publish(db, today, challenge({ createdBy: alice })));
    await assertFails(publish(db, "not-a-date", challenge({ date: "not-a-date" })));
  });
});

describe("Storage profile photos", () => {
  const path = (uid) => `profile_photos/${uid}`;

  test("a user uploads and reads their own profile photo", async () => {
    const storage = as(alice).storage();
    await assertSucceeds(uploadBytes(storageRef(storage, path(alice)), smallImage(), { contentType: "image/jpeg" }));
    await assertSucceeds(getBytes(storageRef(storage, path(alice))));
  });

  test("signed-in users read someone else's profile photo, anonymous clients do not", async () => {
    await seed((c) => uploadBytes(storageRef(c.storage(), path(bob)), smallImage(), { contentType: "image/jpeg" }));
    await assertSucceeds(getBytes(storageRef(as(alice).storage(), path(bob))));
    await assertFails(getBytes(storageRef(as(null).storage(), path(bob))));
  });

  test("nobody uploads, overwrites or deletes someone else's photo", async () => {
    await seed((c) => uploadBytes(storageRef(c.storage(), path(bob)), smallImage(), { contentType: "image/jpeg" }));
    const storage = as(alice).storage();
    await assertFails(uploadBytes(storageRef(storage, path(bob)), smallImage(), { contentType: "image/jpeg" }));
    await assertFails(deleteObject(storageRef(storage, path(bob))));
  });

  test("rejects a non-image and a file over 5 MB", async () => {
    const storage = as(alice).storage();
    await assertFails(uploadBytes(storageRef(storage, path(alice)), smallImage(), { contentType: "text/plain" }));
    await assertFails(uploadBytes(storageRef(storage, path(alice)), bigImage(), { contentType: "image/jpeg" }));
  });

  test("anonymous clients neither read nor write", async () => {
    const storage = as(null).storage();
    await assertFails(getBytes(storageRef(storage, path(alice))));
    await assertFails(uploadBytes(storageRef(storage, path(alice)), smallImage(), { contentType: "image/jpeg" }));
  });
});

describe("Realtime Database chat", () => {
  const chat = "chat-global-youknow";

  test("a user posts messages keyed by their uid and reads the chat", async () => {
    const db = as(alice).database();
    await assertSucceeds(set(ref(db, `${chat}/${alice}-1000`), { text: "hola", authorName: "alice" }));
    await assertSucceeds(get(ref(db, chat)));
  });

  test("messages cannot impersonate, edit, exceed 50 chars or carry extra fields", async () => {
    const db = as(alice).database();
    await assertFails(set(ref(db, `${chat}/${bob}-1000`), { text: "soy bob", authorName: "bob" }));
    await assertFails(set(ref(db, `${chat}/${alice}-1`), { text: "x".repeat(51), authorName: "alice" }));
    await assertFails(set(ref(db, `${chat}/${alice}-2`), { text: "hi", authorName: "alice", admin: true }));
    await seed((c) => set(ref(c.database(), `${chat}/${bob}-5`), { text: "original", authorName: "bob" }));
    await assertFails(set(ref(db, `${chat}/${bob}-5`), { text: "edited", authorName: "bob" }));
  });

  test("only the author deletes a message, whoever else is signed in", async () => {
    const recent = `${bob}-${Date.now()}`;
    await seed((c) => set(ref(c.database(), `${chat}/${recent}`), { text: "mine", authorName: "bob" }));
    await assertFails(remove(ref(as(alice).database(), `${chat}/${recent}`)));
    await assertFails(set(ref(as(alice).database(), `${chat}/${recent}`), null));
    await assertSucceeds(remove(ref(as(bob).database(), `${chat}/${recent}`)));
  });

  test("a message that does not exist cannot be deleted, and anonymous clients delete nothing", async () => {
    const key = `${bob}-${Date.now() - 30 * 86_400_000}`;
    await seed((c) => set(ref(c.database(), `${chat}/${key}`), { text: "old", authorName: "bob" }));
    await assertFails(remove(ref(as(null).database(), `${chat}/${key}`)));
  });

  test("anonymous clients neither read nor write", async () => {
    const db = as(null).database();
    await assertFails(get(ref(db, chat)));
    await assertFails(set(ref(db, `${chat}/x-1`), { text: "hi", authorName: "x" }));
  });
});

describe("Realtime Database groups", () => {
  const groups = "groups-youknow";

  test("the leader creates a group keyed <name>-<leaderUid>", async () => {
    const db = as(alice).database();
    await assertSucceeds(set(ref(db, `${groups}/Team-${alice}`), { description: "d", members: [alice] }));
    await assertSucceeds(get(ref(db, groups)));
  });

  test("nobody creates a group in someone else's name or overwrites one", async () => {
    await seed((c) => set(ref(c.database(), `${groups}/Team-${bob}`), { description: "d", members: [bob] }));
    const db = as(alice).database();
    await assertFails(set(ref(db, `${groups}/Fake-${bob}`), { description: "d", members: [alice] }));
    await assertFails(set(ref(db, `${groups}/Team-${bob}`), { description: "mine now", members: [alice] }));
  });

  const team = `${groups}/Team-${bob}`;
  const seedTeam = (members) => seed((c) => set(ref(c.database(), team), { description: "d", ...(members.length ? { members } : {}) }));
  const members = (db) => ref(db, `${team}/members`);

  test("members join and leave by rewriting the list (set and updateChildren)", async () => {
    await seedTeam([bob]);
    const db = as(alice).database();
    await assertSucceeds(set(members(db), [bob, alice]));
    await assertSucceeds(update(ref(db, team), { members: [bob] }));
    await assertFails(set(ref(db, `${groups}/Ghost-${bob}/members`), [alice]));
  });

  test("someone joins a group that has no members yet, and the last one out leaves it empty", async () => {
    await seedTeam([]);
    await assertSucceeds(set(members(as(alice).database()), [alice]));
    await assertSucceeds(remove(members(as(alice).database())));
  });

  test("a member joins only as themself, at the end of the list", async () => {
    await seedTeam([bob, "carol"]);
    const db = as(alice).database();
    await assertFails(set(members(db), [bob, "carol", "dave"])); // adding someone else
    await assertFails(set(members(db), [alice, bob, "carol"])); // not at the end
    await assertFails(set(members(db), [bob, "carol", alice, "dave"])); // two at once
    await assertFails(set(members(db), [bob, alice])); // replaces carol
    await assertFails(set(members(db), [alice])); // replaces everyone
    await assertSucceeds(set(members(db), [bob, "carol", alice]));
  });

  test("a member cannot join a second time, at the end or in the middle", async () => {
    await seedTeam([bob, alice, "carol"]);
    const db = as(alice).database();
    await assertFails(set(members(db), [bob, alice, "carol", alice])); // again at the end
    await assertFails(set(members(db), [bob, alice, alice, "carol"])); // inserted next to themself
    await assertFails(set(members(db), [bob, alice, "carol", "dave", alice])); // two writes in one
    await seedTeam([bob, alice]);
    await assertFails(set(members(db), [bob, alice, alice])); // duplicate right after themself
    await assertFails(update(ref(db, team), { members: [bob, alice, alice] }));
    await seedTeam([bob]);
    await assertSucceeds(set(members(db), [bob, alice])); // the first join still works
  });

  test("leaving removes exactly the caller, a non-member cannot 'leave', and a leaver can join again", async () => {
    await seedTeam([bob, alice, "carol"]);
    await assertFails(set(members(as("mallory").database()), [bob, alice])); // not a member: takes carol out
    await assertFails(set(members(as("mallory").database()), [bob, alice, "carol"])); // not a member: no change
    const db = as(alice).database();
    await assertSucceeds(set(members(db), [bob, "carol"])); // alice leaves
    await assertFails(set(members(db), [bob])); // alice is no longer a member: cannot take carol out
    await assertSucceeds(set(members(db), [bob, "carol", alice])); // and can join again, once
    await assertFails(set(members(db), [bob, "carol", alice, alice]));
  });

  test("a member leaves only themself, the rest keep their order", async () => {
    await seedTeam([bob, alice, "carol", "dave"]);
    const db = as(alice).database();
    await assertFails(set(members(db), [bob, alice, "dave"])); // kicks carol
    await assertFails(set(members(db), [bob, "carol", "dave", alice])); // not a removal
    await assertFails(set(members(db), [bob, "carol"])); // takes carol or dave out too
    await assertFails(set(members(db), [alice])); // takes everyone but themself... and bob
    await assertFails(set(members(db), [bob, "dave", "carol"])); // reorders
    await assertFails(set(members(db), [bob, "carol", "carol"])); // duplicates
    await assertSucceeds(set(members(db), [bob, "carol", "dave"]));
  });

  test("a member cannot kick or empty a group; the leader can", async () => {
    await seedTeam([bob, alice, "carol"]);
    await assertFails(set(members(as("carol").database()), [bob, "carol"])); // carol kicks alice
    await assertFails(remove(members(as("carol").database())));
    await assertFails(set(members(as("mallory").database()), [bob, alice, "carol", "mallory", "x"]));
    await assertSucceeds(set(members(as(bob).database()), [bob, "carol"])); // the leader kicks alice
  });

  test("an outsider cannot rewrite the members of a group they are not part of, whatever they send", async () => {
    await seedTeam([bob, alice]);
    const db = as("mallory").database();
    await assertFails(set(members(db), ["mallory"]));
    await assertFails(set(members(db), [bob, alice, "mallory", "mallory"]));
    await assertFails(update(ref(db, team), { members: [bob] }));
    await assertFails(set(ref(db, `${team}/description`), "hacked"));
  });

  test("a group holds at most 50 members, indexed 0 to 49", async () => {
    const full = Array.from({ length: 49 }, (_, i) => (i === 0 ? bob : `m${i}`));
    await seedTeam(full);
    const db = as(alice).database();
    await assertSucceeds(set(members(db), [...full, alice])); // the 50th
    await assertFails(set(members(as("zed").database()), [...full, alice, "zed"])); // the 51st
    await assertFails(set(members(as(bob).database()), [...full, alice, "zed"])); // not even the leader
    await assertSucceeds(set(members(as("m7").database()), [...full, alice].filter((m) => m !== "m7"))); // leaving a big group
  });

  test("the leader deletes the group; others only once it has no members", async () => {
    await seed(async (c) => {
      await set(ref(c.database(), `${groups}/Team-${bob}`), { description: "d", members: [bob] });
      await set(ref(c.database(), `${groups}/Empty-${bob}`), { description: "d" });
    });
    await assertFails(remove(ref(as(alice).database(), `${groups}/Team-${bob}`)));
    await assertSucceeds(remove(ref(as(alice).database(), `${groups}/Empty-${bob}`)));
    await assertSucceeds(remove(ref(as(bob).database(), `${groups}/Team-${bob}`)));
  });

  test("everything outside the app's paths is denied", async () => {
    await assertFails(set(ref(as(alice).database(), "admin/flag"), true));
    await assertFails(get(ref(as(alice).database(), "/")));
  });
});
