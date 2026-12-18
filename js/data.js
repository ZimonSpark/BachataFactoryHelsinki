// Single data-access layer used by every page. Transparently switches between the real
// Firebase project and the in-memory mock (see mock-data.js) based on whether
// firebase-config.js has been filled in yet.

import { firebaseConfig, isConfigured, ADMIN_EMAIL } from "./firebase-config.js";
import { generateToken, normalizeKey } from "./util.js";
import { mockDancers } from "./mock-data.js";

// Ephemeral, mock-mode-only audit trail (resets on reload, same as the rest of mock state).
const mockNameChangeLog = [];

// Ephemeral, mock-mode-only calendar attendance store: { [date]: string[] of tokens }.
const mockCalendarAttendance = {};

// Ephemeral, mock-mode-only team status: { [token]: { absences, confirmed } }.
const mockTeamStatus = {
  demo1234a: { absences: { "2027-02-19": "Trip" }, confirmed: ["2027-01-15", "2027-01-22"] },
  midcount1: {
    absences: { "2027-01-22": "Work trip to Tampere" },
    confirmed: ["2027-01-15"],
    submitted: { absences: { "2027-01-22": "Work trip to Tampere" }, confirmed: ["2027-01-15"], at: "2026-12-16T18:00:00Z" },
  },
};

const SDK = "https://www.gstatic.com/firebasejs/10.13.2";

export const MOCK_MODE = !isConfigured;
export const MAX_SENT_NOMINATIONS = 10;

let firebasePromise;
async function getFirebase() {
  if (!firebasePromise) {
    firebasePromise = (async () => {
      const { initializeApp } = await import(`${SDK}/firebase-app.js`);
      const firestore = await import(`${SDK}/firebase-firestore.js`);
      const authMod = await import(`${SDK}/firebase-auth.js`);
      const app = initializeApp(firebaseConfig);
      return { db: firestore.getFirestore(app), firestore, auth: authMod.getAuth(app), authMod };
    })();
  }
  return firebasePromise;
}

// Dancers are matched/deduped by their (normalized) name, not contact info — nominators
// often type descriptive text instead of a real email/phone, so name is the more reliable key.
function nameDocId(nameKey) {
  return nameKey.replace(/\//g, "_").slice(0, 1500);
}

export async function getDancerByToken(token) {
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    return d ? { id: token, ...d } : null;
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDoc(firestore.doc(db, "dancers", token));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

// Lets a dancer fill in their proper name from their own invite page. Also refreshes the
// nameIndex so future nominations-by-name match this record under the new name too, and
// logs the before/after to nameChangeLog so the admin can spot misuse (e.g. someone
// overwriting their name with a different real person's name).
export async function updateOwnName(token, firstName, lastName) {
  const name = `${firstName.trim()} ${lastName.trim()}`.trim();
  if (!name) return;
  const nameKey = normalizeKey(name);

  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    const oldName = d.name;
    d.name = name;
    d.nameKey = nameKey;
    if (oldName !== name) {
      mockNameChangeLog.push({ token, oldName, newName: name, timestamp: new Date().toISOString() });
    }
    return;
  }

  const { db, firestore } = await getFirebase();
  const dancerRef = firestore.doc(db, "dancers", token);
  const dancerSnap = await firestore.getDoc(dancerRef);
  const oldName = dancerSnap.data()?.name || "";

  const indexRef = firestore.doc(db, "nameIndex", nameDocId(nameKey));
  const indexSnap = await firestore.getDoc(indexRef);

  const batch = firestore.writeBatch(db);
  batch.update(dancerRef, { name, nameKey });
  // Only write the index if this exact nameKey is genuinely new — writing to an existing
  // doc is an "update" under the rules (admin-only), even via set(), and a name that was
  // used before (e.g. reverting an edit) would already have one.
  if (!indexSnap.exists()) {
    batch.set(indexRef, { token });
  }
  if (oldName !== name) {
    batch.set(firestore.doc(firestore.collection(db, "nameChangeLog")), {
      token,
      oldName,
      newName: name,
      timestamp: firestore.serverTimestamp(),
    });
  }
  await batch.commit();
}

export async function listNameChangeLog() {
  if (MOCK_MODE) {
    return [...mockNameChangeLog].reverse();
  }
  const { db, firestore } = await getFirebase();
  const q = firestore.query(
    firestore.collection(db, "nameChangeLog"),
    firestore.orderBy("timestamp", "desc"),
    firestore.limit(200)
  );
  const snap = await firestore.getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Nominator is the already-fetched dancer record for the person submitting the nomination
// (looked up via their own invite token) — their name is trusted from that record, never
// typed in by hand.
export async function submitNomination({ nomineeName, nomineeContact, nominator }) {
  const nameKey = normalizeKey(nomineeName);
  const nominatorEntry = { name: nominator.name, timestamp: new Date(), nominatorToken: nominator.id };

  if (MOCK_MODE) {
    const existing = [...mockDancers.values()].find((d) => d.nameKey === nameKey);
    if (existing) {
      existing.receivedNominationCount += 1;
      existing.receivedNominators = [...existing.receivedNominators, nominatorEntry];
    } else {
      mockDancers.set(generateToken(), {
        name: nomineeName.trim(),
        contact: nomineeContact.trim(),
        nameKey,
        status: "pending",
        receivedNominationCount: 1,
        receivedNominators: [nominatorEntry],
        sentNominationCount: 0,
        sentNominatedNames: [],
      });
    }
    const me = mockDancers.get(nominator.id);
    me.sentNominationCount += 1;
    me.sentNominatedNames = [...me.sentNominatedNames, nomineeName.trim()];
    return;
  }

  const { db, firestore } = await getFirebase();
  const indexRef = firestore.doc(db, "nameIndex", nameDocId(nameKey));
  const indexSnap = await firestore.getDoc(indexRef);
  const batch = firestore.writeBatch(db);

  if (indexSnap.exists()) {
    const targetToken = indexSnap.data().token;
    const targetRef = firestore.doc(db, "dancers", targetToken);
    const targetSnap = await firestore.getDoc(targetRef);
    const targetData = targetSnap.data();
    batch.update(targetRef, {
      receivedNominationCount: (targetData.receivedNominationCount || 0) + 1,
      receivedNominators: [...(targetData.receivedNominators || []), nominatorEntry],
    });
  } else {
    const newToken = generateToken();
    batch.set(firestore.doc(db, "dancers", newToken), {
      name: nomineeName.trim(),
      contact: nomineeContact.trim(),
      nameKey,
      status: "pending",
      receivedNominationCount: 1,
      receivedNominators: [nominatorEntry],
      sentNominationCount: 0,
      sentNominatedNames: [],
      createdAt: firestore.serverTimestamp(),
    });
    batch.set(indexRef, { token: newToken });
  }

  batch.update(firestore.doc(db, "dancers", nominator.id), {
    sentNominationCount: (nominator.sentNominationCount || 0) + 1,
    sentNominatedNames: [...(nominator.sentNominatedNames || []), nomineeName.trim()],
  });

  await batch.commit();
}

export function onAdminAuthChange(callback) {
  if (MOCK_MODE) {
    callback({ signedIn: false, isAdmin: false, email: null });
    return () => {};
  }
  let unsub = () => {};
  getFirebase().then(({ auth, authMod }) => {
    unsub = authMod.onAuthStateChanged(auth, (user) => {
      callback({
        signedIn: !!user,
        isAdmin: !!user && user.email === ADMIN_EMAIL,
        email: user?.email ?? null,
      });
    });
  });
  return () => unsub();
}

export async function signInAdmin() {
  if (MOCK_MODE) throw new Error("Sign-in isn't available in local preview mode.");
  const { auth, authMod } = await getFirebase();
  await authMod.signInWithPopup(auth, new authMod.GoogleAuthProvider());
}

export async function signOutAdmin() {
  if (MOCK_MODE) return;
  const { auth, authMod } = await getFirebase();
  await authMod.signOut(auth);
}

// Outreach tracker (WhatsApp campaigns): written by the local BFH-outreach CLI, read here
// by outreach.html. Admin-only end to end (phone numbers live here).
export async function listOutreach() {
  if (MOCK_MODE) return { contacts: [], messages: [], campaigns: [] };
  const { db, firestore } = await getFirebase();
  const toPlain = (v) => (v && typeof v.toDate === "function" ? v.toDate().toISOString() : v);
  const read = async (name) => {
    const snap = await firestore.getDocs(firestore.collection(db, name));
    return snap.docs.map((d) => {
      const o = { id: d.id };
      for (const [k, v] of Object.entries(d.data())) o[k] = toPlain(v);
      return o;
    });
  };
  const [contacts, messages, campaigns] = await Promise.all([
    read("outreachContacts"),
    read("outreachMessages"),
    read("outreachCampaigns"),
  ]);
  return { contacts, messages, campaigns };
}

export async function listAllDancers() {
  let list;
  if (MOCK_MODE) {
    list = [...mockDancers.entries()].map(([id, d]) => ({ id, ...d }));
  } else {
    const { db, firestore } = await getFirebase();
    const snap = await firestore.getDocs(firestore.collection(db, "dancers"));
    list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  return list.sort((a, b) => {
    const aFlagged = a.flaggedRed ? 1 : 0;
    const bFlagged = b.flaggedRed ? 1 : 0;
    if (aFlagged !== bFlagged) return aFlagged - bFlagged;
    return (b.receivedNominators?.length || 0) - (a.receivedNominators?.length || 0);
  });
}

// Public-facing counts for invite.html. Firestore blocks non-admin "list" queries on the
// dancers collection (that's what keeps invite tokens unguessable), so these two numbers
// live in their own doc that only the admin dashboard is allowed to write — see
// refreshPublicStats, called from admin.html on every dashboard load.
export async function getPublicStats() {
  if (MOCK_MODE) {
    const list = [...mockDancers.values()];
    return {
      nomineeCount: list.length,
      totalNominations: list.reduce((sum, d) => sum + (d.receivedNominationCount || 0), 0),
    };
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDoc(firestore.doc(db, "stats", "global"));
  if (!snap.exists()) return { nomineeCount: 0, totalNominations: 0 };
  const data = snap.data();
  return { nomineeCount: data.nomineeCount || 0, totalNominations: data.totalNominations || 0 };
}

// Recomputes and republishes the public stats doc from an already-fetched dancers list
// (the admin dashboard's own listAllDancers() result), so it doesn't need a second query.
export async function refreshPublicStats(dancers) {
  if (MOCK_MODE) return;
  // people who only signed up for the waiting list were never nominated
  const nomineeCount = dancers.filter((d) => d.source !== "waitingList").length;
  const totalNominations = dancers.reduce((sum, d) => sum + (d.receivedNominationCount || 0), 0);
  const { db, firestore } = await getFirebase();
  await firestore.setDoc(firestore.doc(db, "stats", "global"), { nomineeCount, totalNominations });
}

export async function approveDancer(token) {
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    d.status = "approved";
    d.approvedAt = new Date().toISOString();
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), {
    status: "approved",
    approvedAt: firestore.serverTimestamp(),
  });
}

// Restarts the 48-hour nomination window for an already-approved dancer, e.g. when the
// admin wants to give them a fresh 48 hours after contacting them again.
export async function resetNominationTimer(token) {
  if (MOCK_MODE) {
    mockDancers.get(token).approvedAt = new Date().toISOString();
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), {
    approvedAt: firestore.serverTimestamp(),
  });
}

function nominatorTimestampMs(entry) {
  const t = entry?.timestamp;
  if (t?.toDate) return t.toDate().getTime();
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function latestNominatorIndex(list) {
  let best = 0;
  let bestMs = nominatorTimestampMs(list[0]);
  for (let i = 1; i < list.length; i++) {
    const ms = nominatorTimestampMs(list[i]);
    if (ms >= bestMs) {
      best = i;
      bestMs = ms;
    }
  }
  return best;
}

// Admin-side corrections: every count change is tied to an actual nominator name/timestamp
// so the received count and the nominators list can never drift apart.
export async function addNominator(token, nominatorName) {
  const name = nominatorName.trim();
  if (!name) return;
  const entry = { name, timestamp: new Date() };
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    d.receivedNominators = [...(d.receivedNominators || []), entry];
    d.receivedNominationCount = d.receivedNominators.length;
    return;
  }
  const { db, firestore } = await getFirebase();
  const ref = firestore.doc(db, "dancers", token);
  const snap = await firestore.getDoc(ref);
  const updated = [...(snap.data().receivedNominators || []), entry];
  await firestore.updateDoc(ref, { receivedNominators: updated, receivedNominationCount: updated.length });
}

export async function removeLatestNominator(token) {
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    const list = d.receivedNominators || [];
    if (!list.length) return;
    const idx = latestNominatorIndex(list);
    d.receivedNominators = list.filter((_, i) => i !== idx);
    d.receivedNominationCount = d.receivedNominators.length;
    return;
  }
  const { db, firestore } = await getFirebase();
  const ref = firestore.doc(db, "dancers", token);
  const snap = await firestore.getDoc(ref);
  const list = snap.data().receivedNominators || [];
  if (!list.length) return;
  const idx = latestNominatorIndex(list);
  const updated = list.filter((_, i) => i !== idx);
  await firestore.updateDoc(ref, { receivedNominators: updated, receivedNominationCount: updated.length });
}

export async function removeNominatorAt(token, index) {
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    const list = d.receivedNominators || [];
    d.receivedNominators = list.filter((_, i) => i !== index);
    d.receivedNominationCount = d.receivedNominators.length;
    return;
  }
  const { db, firestore } = await getFirebase();
  const ref = firestore.doc(db, "dancers", token);
  const snap = await firestore.getDoc(ref);
  const list = snap.data().receivedNominators || [];
  const updated = list.filter((_, i) => i !== index);
  await firestore.updateDoc(ref, { receivedNominators: updated, receivedNominationCount: updated.length });
}

export async function setContacted(token, contacted) {
  if (MOCK_MODE) {
    mockDancers.get(token).contacted = contacted;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { contacted });
}

export async function setContact(token, contact) {
  const value = contact.trim();
  if (!value) return;
  if (MOCK_MODE) {
    mockDancers.get(token).contact = value;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { contact: value });
}

// Free-text admin notes, private to the dashboard (never shown to the dancer). Unlike
// contact, an empty value is valid — it's how the admin clears a note.
export async function setNotes(token, notes) {
  const value = notes.trim();
  if (MOCK_MODE) {
    mockDancers.get(token).notes = value;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { notes: value });
}

// Manual override for the "sent nominations" indicator color, so the admin can flag a
// dancer green/red by hand regardless of their actual sentNominationCount.
export async function setQualifiedOverride(token, qualified) {
  if (MOCK_MODE) {
    mockDancers.get(token).qualifiedOverride = qualified;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { qualifiedOverride: qualified });
}

// Manual flag for a still-pending dancer, so the admin can mark one with a red X (e.g. to
// note a rejection) instead of the default hourglass, purely as a visual reminder.
export async function setFlaggedRed(token, flagged) {
  if (MOCK_MODE) {
    mockDancers.get(token).flaggedRed = flagged;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { flaggedRed: flagged });
}

// Moves an approved dancer between the "Nominated dancers" and "Dancers in the team"
// sections on the admin dashboard.
// Team is either/or with Past team and with Invited to team: switching Team on switches
// both off. All may be off.
export async function setInTeam(token, inTeam) {
  const changes = inTeam ? { inTeam: true, pastTeam: false, invitedToTeam: false } : { inTeam: false };
  if (MOCK_MODE) {
    Object.assign(mockDancers.get(token), changes);
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), changes);
}

// "Has been a team member in a past season" (yes/no), listed under "Past team members".
// Either/or with inTeam: switching it on takes the dancer out of the current team.
export async function setPastTeam(token, pastTeam) {
  const changes = pastTeam ? { pastTeam: true, inTeam: false } : { pastTeam: false };
  if (MOCK_MODE) {
    Object.assign(mockDancers.get(token), changes);
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), changes);
}

// "Invited to the team" for the coming season: gets a team.html link, and joins the team
// automatically when they press the final Send there. Either/or with Team (switching it on
// takes them out of the current team); can be on together with Past team (re-invited).
export async function setInvitedToTeam(token, invitedToTeam) {
  const changes = invitedToTeam ? { invitedToTeam: true, inTeam: false } : { invitedToTeam: false };
  if (MOCK_MODE) {
    Object.assign(mockDancers.get(token), changes);
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), changes);
}

// Admin: a personal price per practice for one dancer (team.html price + total), or null
// to go back to the standard PRICE_PER_PRACTICE_EUR.
export async function setPricePerPractice(token, price) {
  if (MOCK_MODE) {
    const d = mockDancers.get(token);
    if (price === null) delete d.pricePerPractice;
    else d.pricePerPractice = price;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), {
    pricePerPractice: price === null ? firestore.deleteField() : price,
  });
}

// Admin: whether the dancer has paid for Spring 2027 (tick box in the calendar's team
// member links). Admin-only bookkeeping; team.html doesn't show it.
export async function setPaidSpring2027(token, paid) {
  if (MOCK_MODE) {
    mockDancers.get(token).paidSpring2027 = paid;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { paidSpring2027: paid });
}

// Dance role, cycled ? -> L (leader) -> F (follower) -> LF (both) -> ? by the admin.
// null means unset (shown as "?"); Firestore can't store undefined, so null it is.
export async function setRole(token, role) {
  if (MOCK_MODE) {
    mockDancers.get(token).role = role;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { role: role ?? null });
}

// One doc per Friday in the calendarAttendance collection, { participants: string[] of
// dancer tokens, notes: string }. A date with no doc has no explicit record yet —
// calendar.html treats that as "defaults to the current team roster, no notes" rather
// than writing a doc up front.
export async function listCalendarAttendance() {
  if (MOCK_MODE) {
    return { ...mockCalendarAttendance };
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDocs(firestore.collection(db, "calendarAttendance"));
  const result = {};
  snap.docs.forEach((d) => {
    result[d.id] = d.data();
  });
  return result;
}

// Frozen snapshot of a finished season (seasonArchives/{seasonId}), written once from the
// Firebase console/CLI when a new season starts and never changed afterwards (rules:
// admin read only, no client writes). Names, roles and team/guest are stored as they were,
// so later profile changes don't rewrite history. Shape:
//   { label, frozenAt, team: [{ id, name, role, team }],
//     fridays: { "YYYY-MM-DD": { participants: [{ id, name, role, team }], notes } } }
export async function getSeasonArchive(seasonId) {
  if (MOCK_MODE) {
    const p = (id, name, role, team) => ({ id, name, role, team });
    return {
      label: "Autumn 2026",
      frozenAt: "2026-12-17T15:00:00Z",
      team: [p("demo1234a", "Maija Virtanen", "F", true), p("midcount1", "Jussi Korhonen", "L", true)],
      fridays: {
        "2026-09-18": { participants: [p("demo1234a", "Maija Virtanen", "F", true), p("fullcount1", "Petra Salo", "LF", false)], notes: "First session" },
        "2026-11-20": { participants: [], notes: "" },
      },
    };
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDoc(firestore.doc(db, "seasonArchives", seasonId));
  return snap.exists() ? snap.data() : null;
}

// merge: true because participants and notes are saved independently (different buttons)
// and neither write should clobber the other field.
export async function setFridayAttendance(date, participantTokens) {
  if (MOCK_MODE) {
    mockCalendarAttendance[date] = { ...(mockCalendarAttendance[date] || {}), participants: participantTokens };
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.setDoc(firestore.doc(db, "calendarAttendance", date), { participants: participantTokens }, { merge: true });
}

export async function setFridayNotes(date, notes) {
  const value = notes.trim();
  if (MOCK_MODE) {
    mockCalendarAttendance[date] = { ...(mockCalendarAttendance[date] || {}), notes: value };
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.setDoc(firestore.doc(db, "calendarAttendance", date), { notes: value }, { merge: true });
}

// Team status: one doc per team member in teamAbsences, keyed by their dancer token (the
// token is the "login", same as invite links):
//   { absences: { "YYYY-MM-DD": reason }, confirmed: ["YYYY-MM-DD", ...],   <- draft
//     submitted: { absences, confirmed, at },                               <- last sent
//     updatedAt }
// The draft saves on every click; only `submitted` (set by the "Send" button on
// team.html) reaches the admin calendar. Saved whole (no merge) so a cancelled absence /
// confirmation actually disappears; `submitted` is carried through unchanged.
function normalizeAnswers(data) {
  return { absences: { ...(data?.absences || {}) }, confirmed: [...(data?.confirmed || [])] };
}

function normalizeTeamStatus(data) {
  const s = data?.submitted;
  return {
    ...normalizeAnswers(data),
    submitted: s ? { ...normalizeAnswers(s), at: s.at ?? null } : null,
  };
}

// Firestore Timestamp / ISO string / Date -> Date (or null).
export function toDate(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  return new Date(value);
}

export async function getTeamStatus(token) {
  if (MOCK_MODE) {
    return normalizeTeamStatus(mockTeamStatus[token]);
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDoc(firestore.doc(db, "teamAbsences", token));
  return normalizeTeamStatus(snap.exists() ? snap.data() : null);
}

// Saves the draft. `submitted` must be the one read from getTeamStatus (passed through
// unchanged; the rules reject any other change to it outside a real send).
export async function saveTeamStatus(token, { absences, confirmed, submitted }) {
  if (MOCK_MODE) {
    mockTeamStatus[token] = normalizeTeamStatus({ absences, confirmed, submitted });
    return;
  }
  const { db, firestore } = await getFirebase();
  const doc = { absences, confirmed, updatedAt: firestore.serverTimestamp() };
  if (submitted) doc.submitted = submitted;
  await firestore.setDoc(firestore.doc(db, "teamAbsences", token), doc);
}

// The final "Send" from team.html: copies the draft into `submitted`. An invited dancer
// joins the team in the same write (inTeam on, invitedToTeam / pastTeam off).
export async function submitTeamStatus(token, { absences, confirmed }, { joinTeam = false } = {}) {
  if (MOCK_MODE) {
    mockTeamStatus[token] = normalizeTeamStatus({
      absences, confirmed, submitted: { absences, confirmed, at: new Date().toISOString() },
    });
    if (joinTeam) Object.assign(mockDancers.get(token), { inTeam: true, invitedToTeam: false, pastTeam: false });
    return getTeamStatus(token);
  }
  const { db, firestore } = await getFirebase();
  const batch = firestore.writeBatch(db);
  batch.set(firestore.doc(db, "teamAbsences", token), {
    absences,
    confirmed,
    submitted: { absences, confirmed, at: firestore.serverTimestamp() },
    updatedAt: firestore.serverTimestamp(),
  });
  if (joinTeam) {
    batch.update(firestore.doc(db, "dancers", token), { inTeam: true, invitedToTeam: false, pastTeam: false });
  }
  await batch.commit();
  return getTeamStatus(token);
}

// Admin only: { [token]: { absences, confirmed, submitted } } for everyone who saved anything.
export async function listAllTeamStatus() {
  if (MOCK_MODE) {
    return Object.fromEntries(Object.entries(mockTeamStatus).map(([t, v]) => [t, normalizeTeamStatus(v)]));
  }
  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDocs(firestore.collection(db, "teamAbsences"));
  const result = {};
  snap.docs.forEach((d) => {
    result[d.id] = normalizeTeamStatus(d.data());
  });
  return result;
}

// Admin only (the x in the admin calendar): removes the absence from both the sent answers
// and the draft.
export async function removeTeamAbsence(token, date) {
  const status = await getTeamStatus(token);
  delete status.absences[date];
  if (status.submitted) delete status.submitted.absences[date];
  await saveTeamStatus(token, status);
}

export async function deleteDancer(token, nameKey) {
  if (MOCK_MODE) {
    mockDancers.delete(token);
    return;
  }
  const { db, firestore } = await getFirebase();
  const batch = firestore.writeBatch(db);
  batch.delete(firestore.doc(db, "dancers", token));
  if (nameKey) {
    batch.delete(firestore.doc(db, "nameIndex", nameDocId(nameKey)));
  }
  await batch.commit();
}

export async function addDancerManually({ name, contact }) {
  const nameKey = normalizeKey(name);
  const token = generateToken();
  const payload = {
    name: name.trim(),
    contact: contact.trim(),
    nameKey,
    status: "approved",
    receivedNominationCount: 0,
    receivedNominators: [],
    sentNominationCount: 0,
    sentNominatedNames: [],
  };
  if (MOCK_MODE) {
    mockDancers.set(token, { ...payload, approvedAt: new Date().toISOString() });
    return token;
  }
  const { db, firestore } = await getFirebase();
  const batch = firestore.writeBatch(db);
  batch.set(firestore.doc(db, "dancers", token), { ...payload, approvedAt: firestore.serverTimestamp() });
  batch.set(firestore.doc(db, "nameIndex", nameDocId(nameKey)), { token });
  await batch.commit();
  return token;
}

// Bulk-import helper for nominations collected before the site existed (e.g. an offline
// spreadsheet). Matches by name like everything else; safe to re-run — merges any new
// nominator names into an existing record instead of creating a duplicate.
export async function createPendingNominee({ name, contact, nominatorNames }) {
  const nameKey = normalizeKey(name);
  const now = new Date();
  const newNominators = (nominatorNames || []).map((n) => ({ name: n.trim(), timestamp: now }));

  if (MOCK_MODE) {
    const existingToken = [...mockDancers.entries()].find(([, d]) => d.nameKey === nameKey)?.[0];
    if (existingToken) {
      const d = mockDancers.get(existingToken);
      const existingNames = new Set((d.receivedNominators || []).map((n) => n.name.toLowerCase()));
      d.receivedNominators = [...(d.receivedNominators || []), ...newNominators.filter((n) => !existingNames.has(n.name.toLowerCase()))];
      d.receivedNominationCount = d.receivedNominators.length;
      return existingToken;
    }
    const token = generateToken();
    mockDancers.set(token, {
      name: name.trim(),
      contact: contact.trim(),
      nameKey,
      status: "pending",
      receivedNominationCount: newNominators.length,
      receivedNominators: newNominators,
      sentNominationCount: 0,
      sentNominatedNames: [],
    });
    return token;
  }

  const { db, firestore } = await getFirebase();
  const indexRef = firestore.doc(db, "nameIndex", nameDocId(nameKey));
  const indexSnap = await firestore.getDoc(indexRef);

  if (indexSnap.exists()) {
    const token = indexSnap.data().token;
    const ref = firestore.doc(db, "dancers", token);
    const snap = await firestore.getDoc(ref);
    const existing = snap.data().receivedNominators || [];
    const existingNames = new Set(existing.map((n) => n.name.toLowerCase()));
    const updated = [...existing, ...newNominators.filter((n) => !existingNames.has(n.name.toLowerCase()))];
    await firestore.updateDoc(ref, { receivedNominators: updated, receivedNominationCount: updated.length });
    return token;
  }

  const token = generateToken();
  const batch = firestore.writeBatch(db);
  batch.set(firestore.doc(db, "dancers", token), {
    name: name.trim(),
    contact: contact.trim(),
    nameKey,
    status: "pending",
    receivedNominationCount: newNominators.length,
    receivedNominators: newNominators,
    sentNominationCount: 0,
    sentNominatedNames: [],
    createdAt: firestore.serverTimestamp(),
  });
  batch.set(indexRef, { token });
  await batch.commit();
  return token;
}

// ---------- Waiting list ----------
// The public about page can't touch dancer records directly (only a token holder or the
// admin may), so sign-ups land in their own write-only collection. The admin dashboard
// then folds each new sign-up into the matching dancer record (matched by name, like
// nominations) via syncWaitingListSignups, setting waitingList: true and filing the
// WhatsApp number under contact.

// Ephemeral, mock-mode-only sign-up store (resets on reload, same as the rest of mock state).
const mockWaitingListSignups = [];

export async function subscribeToWaitingList({ firstName, lastName, whatsapp }) {
  const entry = { firstName: firstName.trim(), lastName: lastName.trim(), whatsapp: whatsapp.trim() };
  if (!entry.firstName || !entry.lastName || !entry.whatsapp) throw new Error("Please fill in all fields.");
  if (MOCK_MODE) {
    mockWaitingListSignups.push({ ...entry, createdAt: new Date().toISOString() });
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.addDoc(firestore.collection(db, "waitingListSignups"), {
    ...entry,
    createdAt: firestore.serverTimestamp(),
  });
}

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

// Files the WhatsApp number under contact without losing whatever was there before.
function mergeContact(existing, number) {
  const current = (existing || "").trim();
  if (!current) return number;
  if (digitsOnly(current).includes(digitsOnly(number))) return current;
  return `${current} · WhatsApp ${number}`;
}

// Admin only. Processes every not-yet-processed sign-up: an existing dancer with the same
// name gets waitingList: true and the number merged into contact; otherwise a new record
// is created (source: "waitingList", no nominations). Returns how many were processed.
export async function syncWaitingListSignups() {
  if (MOCK_MODE) {
    let count = 0;
    while (mockWaitingListSignups.length) {
      const s = mockWaitingListSignups.shift();
      const name = `${s.firstName} ${s.lastName}`.trim();
      const nameKey = normalizeKey(name);
      const existing = [...mockDancers.values()].find((d) => d.nameKey === nameKey);
      if (existing) {
        existing.waitingList = true;
        existing.contact = mergeContact(existing.contact, s.whatsapp);
      } else {
        mockDancers.set(generateToken(), {
          name, contact: s.whatsapp, nameKey, status: "pending", receivedNominationCount: 0,
          receivedNominators: [], sentNominationCount: 0, sentNominatedNames: [],
          waitingList: true, source: "waitingList",
        });
      }
      count++;
    }
    return count;
  }

  const { db, firestore } = await getFirebase();
  const snap = await firestore.getDocs(firestore.collection(db, "waitingListSignups"));
  const pending = snap.docs.filter((d) => !d.data().processed);
  for (const signup of pending) {
    const { firstName = "", lastName = "", whatsapp = "" } = signup.data();
    const name = `${firstName.trim()} ${lastName.trim()}`.trim();
    const nameKey = normalizeKey(name);
    const number = whatsapp.trim();
    const indexRef = firestore.doc(db, "nameIndex", nameDocId(nameKey));
    const indexSnap = await firestore.getDoc(indexRef);
    const batch = firestore.writeBatch(db);

    let token = indexSnap.exists() ? indexSnap.data().token : null;
    const dancerSnap = token ? await firestore.getDoc(firestore.doc(db, "dancers", token)) : null;
    if (dancerSnap?.exists()) {
      batch.update(dancerSnap.ref, {
        waitingList: true,
        contact: mergeContact(dancerSnap.data().contact, number),
      });
    } else {
      token = generateToken();
      batch.set(firestore.doc(db, "dancers", token), {
        name,
        contact: number,
        nameKey,
        status: "pending",
        receivedNominationCount: 0,
        receivedNominators: [],
        sentNominationCount: 0,
        sentNominatedNames: [],
        waitingList: true,
        source: "waitingList",
        createdAt: firestore.serverTimestamp(),
      });
      batch.set(indexRef, { token });
    }
    batch.update(signup.ref, { processed: true, dancerToken: token, processedAt: firestore.serverTimestamp() });
    await batch.commit();
  }
  return pending.length;
}

// Manual toggle from the admin row (same idea as setContacted).
export async function setWaitingList(token, waitingList) {
  if (MOCK_MODE) {
    mockDancers.get(token).waitingList = waitingList;
    return;
  }
  const { db, firestore } = await getFirebase();
  await firestore.updateDoc(firestore.doc(db, "dancers", token), { waitingList });
}

// One-time migration (2026-09-30): the old "Interested people list" page (nominees not in
// the team whose sent-nominations badge is green) is replaced by the waiting list. Everyone
// who qualified there gets waitingList: true, and the page's blue-tick field
// (interestedChecked) is deleted from every dancer. A marker doc in adminMeta makes sure
// this only ever runs once, so later manual waiting-list changes are never overridden.
// Returns { moved, cleaned } when it ran, or null when it had already run.
export async function migrateInterestedToWaitingList(dancers) {
  if (MOCK_MODE) return null;
  const { db, firestore } = await getFirebase();
  const markerRef = firestore.doc(db, "adminMeta", "migrations");
  const marker = await firestore.getDoc(markerRef);
  if (marker.exists() && marker.data().interestedToWaitingList) return null;

  const wasInterested = (d) => {
    if (d.inTeam) return false;
    return typeof d.qualifiedOverride === "boolean" ? d.qualifiedOverride : (d.sentNominationCount || 0) >= 5;
  };
  const updates = [];
  let moved = 0;
  let cleaned = 0;
  for (const d of dancers) {
    const update = {};
    if (wasInterested(d) && !d.waitingList) {
      update.waitingList = true;
      moved++;
    }
    if ("interestedChecked" in d) {
      update.interestedChecked = firestore.deleteField();
      cleaned++;
    }
    if (Object.keys(update).length) updates.push([d.id, update]);
  }

  // Firestore batches cap at 500 writes; stay well under.
  for (let i = 0; i < updates.length; i += 400) {
    const batch = firestore.writeBatch(db);
    updates.slice(i, i + 400).forEach(([id, update]) => batch.update(firestore.doc(db, "dancers", id), update));
    await batch.commit();
  }
  await firestore.setDoc(
    markerRef,
    { interestedToWaitingList: firestore.serverTimestamp(), interestedMoved: moved, interestedCleaned: cleaned },
    { merge: true }
  );
  return { moved, cleaned };
}
