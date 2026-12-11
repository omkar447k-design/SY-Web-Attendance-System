import { db } from './firebase.js';
import {
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  deleteDoc,
  deleteField,
  runTransaction,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  writeBatch
} from 'firebase/firestore';

// V3 cache never stores HOD passwords/hashes, security docs, or bulk base64 ID photos
const LOCAL_STORAGE_KEY = 'sy_firestore_cache_v3';

let memoryCache = {
  students: [],
  sessions: [],
  logs: [],
  teachers: []
};

// Strip large base64 ID card photos before saving to browser localStorage (~5MB cap)
function sanitizeStudentsForStorage(list) {
  if (!Array.isArray(list)) return [];
  return list.map(({ idCardPhoto, ...rest }) => rest);
}

try {
  if (typeof localStorage !== 'undefined') {
    const local = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (local) {
      const parsed = JSON.parse(local);
      memoryCache = {
        students: Array.isArray(parsed.students) ? parsed.students : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        teachers: Array.isArray(parsed.teachers) ? parsed.teachers : []
      };
    } else {
      // Purge all legacy caches that may contain plaintext passwords or stale student records
      const legacyKeys = [
        'sy_firestore_cache_v2',
        'sy_firestore_cache_v1',
        'sy_cloud_cache_v12',
        'sy_cloud_cache_v11',
        'sy_cloud_cache_v10',
        'sy_perm_students',
        'sy_deleted_students_v9',
        'sy_deleted_sessions_v9',
        'sy_deleted_teachers_v9'
      ];
      legacyKeys.forEach(k => {
        try { localStorage.removeItem(k); } catch (e) {}
      });
    }
  }
} catch (e) {}

function persistLocalState(state) {
  memoryCache = state;
  try {
    if (typeof localStorage !== 'undefined') {
      const safeToStore = {
        students: sanitizeStudentsForStorage(state.students),
        sessions: (state.sessions || []).slice(0, 30),
        logs: (state.logs || []).slice(0, 100).map(({ idCardPhoto, ...rest }) => rest),
        teachers: state.teachers || []
      };
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(safeToStore));
    }
  } catch (e) {
    // Ignore QuotaExceededError safely without breaking app flow
  }
}

export function isPermissionError(err) {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  return code.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function formatCloudError(err, fallbackMsg) {
  if (isPermissionError(err)) {
    return new Error(
      '🔒 Database access denied by Firebase Firestore Rules. Update your Firestore Security Rules in Firebase Console (attendance-portal-5f2a0) to enable cloud sync.'
    );
  }
  return new Error(err?.message || fallbackMsg);
}

function sanitizeRateScope(scope) {
  return String(scope || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
}

function buildAttendeeKey(division, rollNo) {
  const cleanDiv = String(division || 'SY-A').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  return `${cleanDiv}_${Number(rollNo)}`;
}

// ==========================================
// UNIFIED CLOUDSYNC SERVICE (FIRESTORE)
// ==========================================
export const CloudSync = {
  getInitialCache: () => memoryCache,

  // 0. SECURITY / GATEKEEPER CONFIG (Stored hashed in Firestore, never cached in localStorage)
  getGatekeeperConfig: async () => {
    try {
      const snap = await getDoc(doc(db, 'security', 'gatekeeper'));
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() };
    } catch (err) {
      throw formatCloudError(err, 'Unable to connect to security configuration.');
    }
  },

  saveGatekeeperConfig: async (configData) => {
    try {
      await setDoc(doc(db, 'security', 'gatekeeper'), configData);
      return configData;
    } catch (err) {
      throw formatCloudError(err, 'Unable to save gatekeeper security settings.');
    }
  },

  // 0B. SHARED FIRESTORE RATE LIMIT RECORDS
  getRateLimit: async (scope) => {
    try {
      const snap = await getDoc(doc(db, 'authRateLimits', sanitizeRateScope(scope)));
      return snap.exists() ? snap.data() : null;
    } catch (err) {
      // Never block local rate limiting if cloud rule/offline fails
      return null;
    }
  },

  saveRateLimit: async (scope, entry) => {
    try {
      await setDoc(doc(db, 'authRateLimits', sanitizeRateScope(scope)), entry);
    } catch (err) {
      // Ignore quietly; local rate limit still enforces throttle
    }
  },

  clearRateLimit: async (scope) => {
    try {
      await deleteDoc(doc(db, 'authRateLimits', sanitizeRateScope(scope)));
    } catch (err) {}
  },

  // 1. HOD ACCOUNTS (Never cached into localStorage or broadcast to student devices)
  getHodAccounts: async () => {
    try {
      const snapshot = await getDocs(collection(db, 'hodAccounts'));
      const hodMap = {};
      snapshot.forEach(docSnap => {
        if (docSnap.exists()) hodMap[docSnap.id] = docSnap.data();
      });
      return hodMap;
    } catch (err) {
      throw formatCloudError(err, 'Unable to load department administration accounts.');
    }
  },

  getHodAccount: async (department) => {
    const cleanDept = String(department || '').trim().toLowerCase();
    try {
      const snap = await getDoc(doc(db, 'hodAccounts', cleanDept));
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    } catch (err) {
      throw formatCloudError(err, 'Unable to verify HOD account.');
    }
  },

  saveHodAccount: async (department, accountData) => {
    const cleanDept = String(department).trim().toLowerCase();
    const payload = {
      name: (accountData.name || '').trim(),
      passwordSalt: accountData.passwordSalt,
      passwordHash: accountData.passwordHash,
      iterations: accountData.iterations || 100000,
      algorithm: accountData.algorithm || 'PBKDF2-SHA256',
      configuredAt: accountData.configuredAt || new Date().toISOString(),
      password: deleteField() // Scrub any legacy plaintext password field
    };
    try {
      await setDoc(doc(db, 'hodAccounts', cleanDept), payload, { merge: true });
      return { name: payload.name, configuredAt: payload.configuredAt };
    } catch (err) {
      throw formatCloudError(err, 'Unable to save HOD security credentials.');
    }
  },

  // 2. STUDENTS ROSTER (Scoped reads + single-doc lookups to preserve Spark quota)
  getStudentById: async (studentId) => {
    try {
      const snap = await getDoc(doc(db, 'students', studentId));
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
      return (memoryCache.students || []).find(s => s.id === studentId) || null;
    }
  },

  findStudentByDeviceId: async (deviceId) => {
    if (!deviceId) return null;
    try {
      const q = query(collection(db, 'students'), where('boundDeviceId', '==', deviceId), limit(1));
      const snap = await getDocs(q);
      if (snap.empty) return null;
      const first = snap.docs[0];
      return { id: first.id, ...first.data() };
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
      return (memoryCache.students || []).find(s => s.boundDeviceId === deviceId) || null;
    }
  },

  subscribeStudentDoc: (studentId, onUpdate, onError) => {
    return onSnapshot(
      doc(db, 'students', studentId),
      (snap) => {
        onUpdate(snap.exists() ? { id: snap.id, ...snap.data() } : null);
      },
      (err) => {
        if (onError) onError(formatCloudError(err, 'Student sync error'));
      }
    );
  },

  getStudents: async (department = null, division = null) => {
    let list = memoryCache.students || [];

    try {
      let qRef = collection(db, 'students');
      if (department && department !== 'all') {
        const cleanDept = String(department).trim().toLowerCase();
        qRef = query(collection(db, 'students'), where('department', '==', cleanDept));
      }
      const snapshot = await getDocs(qRef);
      const fetched = [];
      snapshot.forEach(docSnap => {
        if (docSnap.exists()) fetched.push({ id: docSnap.id, ...docSnap.data() });
      });

      if (!department || department === 'all') {
        memoryCache.students = fetched;
      } else {
        const cleanDept = String(department).trim().toLowerCase();
        const others = (memoryCache.students || []).filter(
          s => String(s.department || '').toLowerCase() !== cleanDept
        );
        memoryCache.students = [...others, ...fetched];
      }
      persistLocalState(memoryCache);
      list = fetched;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
    }

    if (department && department !== 'all') {
      const cleanDept = String(department).toLowerCase();
      list = list.filter(s => String(s.department || '').toLowerCase() === cleanDept);
    }
    if (division && division !== 'all') {
      const allowedDivs = String(division)
        .split(',')
        .map(d => d.trim().toUpperCase())
        .filter(Boolean);
      list = list.filter(s => allowedDivs.includes(String(s.division || '').toUpperCase()));
    }

    list.sort((a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0));
    return list;
  },

  saveStudent: async (student) => {
    const canonicalDept = String(student.department || 'entc').toLowerCase();
    const canonicalDiv = String(student.division || 'SY-A').toUpperCase();
    const canonicalRoll = Number(student.rollNo);
    const canonicalId = student.id || `S_${canonicalDept}_${canonicalDiv}_${canonicalRoll}`;

    const cleanStudent = {
      ...student,
      id: canonicalId,
      department: canonicalDept,
      division: canonicalDiv,
      rollNo: canonicalRoll
    };

    try {
      await setDoc(doc(db, 'students', canonicalId), cleanStudent, { merge: true });
    } catch (err) {
      throw formatCloudError(err, 'Failed to save student record to database.');
    }

    const idx = (memoryCache.students || []).findIndex(s => s.id === canonicalId);
    if (idx >= 0) {
      memoryCache.students[idx] = { ...memoryCache.students[idx], ...cleanStudent };
    } else {
      memoryCache.students = memoryCache.students || [];
      memoryCache.students.push(cleanStudent);
    }
    persistLocalState(memoryCache);
    return cleanStudent;
  },

  deleteStudent: async (studentId) => {
    try {
      await deleteDoc(doc(db, 'students', studentId));
      // Also permanently remove associated audit logs (including stored ID card photos)
      const logsSnap = await getDocs(query(collection(db, 'logs'), where('studentId', '==', studentId)));
      if (!logsSnap.empty) {
        const batch = writeBatch(db);
        logsSnap.forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    } catch (err) {
      throw formatCloudError(err, 'Failed to delete student record from database.');
    }

    memoryCache.students = (memoryCache.students || []).filter(s => s.id !== studentId);
    memoryCache.logs = (memoryCache.logs || []).filter(l => l.studentId !== studentId);
    persistLocalState(memoryCache);
  },

  clearDepartmentStudents: async (department, division = null) => {
    const cleanDept = String(department).toLowerCase();
    const cleanDiv = division ? String(division).toUpperCase() : null;

    try {
      const studSnap = await getDocs(query(collection(db, 'students'), where('department', '==', cleanDept)));
      const docsToDelete = [];
      const deletedIds = new Set();

      studSnap.forEach(d => {
        const data = d.data();
        if (!cleanDiv || String(data.division || '').toUpperCase() === cleanDiv) {
          docsToDelete.push(d.ref);
          deletedIds.add(d.id);
        }
      });

      // Also delete student-specific registration/login/attendance logs for that scope
      const logsSnap = await getDocs(query(collection(db, 'logs'), where('department', '==', cleanDept)));
      logsSnap.forEach(d => {
        const data = d.data();
        if (!cleanDiv || String(data.division || '').toUpperCase() === cleanDiv) {
          docsToDelete.push(d.ref);
        }
      });

      // Commit in Firestore batches of 450
      for (let i = 0; i < docsToDelete.length; i += 450) {
        const batch = writeBatch(db);
        docsToDelete.slice(i, i + 450).forEach(ref => batch.delete(ref));
        await batch.commit();
      }

      memoryCache.students = (memoryCache.students || []).filter(s => !deletedIds.has(s.id));
      memoryCache.logs = (memoryCache.logs || []).filter(l => !deletedIds.has(l.studentId));
      persistLocalState(memoryCache);
    } catch (err) {
      throw formatCloudError(err, 'Failed to clear division student records.');
    }
  },

  resetDevice: async (studentId) => {
    try {
      await setDoc(
        doc(db, 'students', studentId),
        {
          boundDeviceId: null,
          boundAt: null,
          activeSessionToken: null
        },
        { merge: true }
      );
    } catch (err) {
      throw formatCloudError(err, 'Failed to reset student hardware binding.');
    }

    memoryCache.students = (memoryCache.students || []).map(s =>
      s.id === studentId ? { ...s, boundDeviceId: null, boundAt: null, activeSessionToken: null } : s
    );
    persistLocalState(memoryCache);
  },

  // 3. CONDUCTED LECTURE SESSIONS & CONCURRENT-SAFE ATTENDEES SUBCOLLECTION
  getSessionById: async (sessionId) => {
    try {
      const snap = await getDoc(doc(db, 'sessions', sessionId));
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
      return (memoryCache.sessions || []).find(s => s.id === sessionId) || null;
    }
  },

  getSessionAttendees: async (sessionId) => {
    try {
      const snap = await getDocs(collection(db, 'sessions', sessionId, 'attendees'));
      const subList = [];
      snap.forEach(d => {
        if (d.exists()) subList.push({ id: d.id, ...d.data() });
      });
      subList.sort((a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0));
      return subList;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
      return [];
    }
  },

  // Concurrent-safe transaction on individual attendee doc (no contention across 120 students!)
  recordSessionAttendee: async (sessionId, attendeeRecord) => {
    const key = buildAttendeeKey(attendeeRecord.division, attendeeRecord.rollNo);
    const ref = doc(db, 'sessions', sessionId, 'attendees', key);
    const payload = { ...attendeeRecord, id: key };

    try {
      const alreadyExists = await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists()) return true;
        tx.set(ref, payload);
        return false;
      });
      return { alreadyExists, attendee: payload };
    } catch (err) {
      throw formatCloudError(err, 'Failed to record attendance in database.');
    }
  },

  subscribeActiveSessionsForDept: (department, onUpdate, onError) => {
    const cleanDept = String(department || 'entc').toLowerCase();
    // Single-field query avoids composite index requirements
    const q = query(collection(db, 'sessions'), where('status', '==', 'active'));
    return onSnapshot(
      q,
      (snap) => {
        const activeList = [];
        snap.forEach(d => {
          if (d.exists()) {
            const data = { id: d.id, ...d.data() };
            if (String(data.department || '').toLowerCase() === cleanDept) {
              activeList.push(data);
            }
          }
        });
        activeList.sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));
        onUpdate(activeList);
      },
      (err) => {
        if (onError) onError(formatCloudError(err, 'Live session subscription error'));
      }
    );
  },

  subscribeTeacherSession: (sessionId, onSessionUpdate, onAttendeesUpdate, onError) => {
    const unsubDoc = onSnapshot(
      doc(db, 'sessions', sessionId),
      (snap) => {
        onSessionUpdate(snap.exists() ? { id: snap.id, ...snap.data() } : null);
      },
      (err) => {
        if (onError) onError(formatCloudError(err, 'Session live sync error'));
      }
    );

    const unsubAtt = onSnapshot(
      collection(db, 'sessions', sessionId, 'attendees'),
      (snap) => {
        const list = [];
        snap.forEach(d => {
          if (d.exists()) list.push({ id: d.id, ...d.data() });
        });
        list.sort((a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0));
        onAttendeesUpdate(list);
      },
      (err) => {
        if (onError) onError(formatCloudError(err, 'Attendee live feed error'));
      }
    );

    return () => {
      unsubDoc();
      unsubAtt();
    };
  },

  getSessions: async (department = null) => {
    let list = memoryCache.sessions || [];

    try {
      let qRef;
      if (department && department !== 'all') {
        const cleanDept = String(department).trim().toLowerCase();
        qRef = query(collection(db, 'sessions'), where('department', '==', cleanDept));
      } else {
        qRef = query(collection(db, 'sessions'), orderBy('startTime', 'desc'), limit(80));
      }
      const snapshot = await getDocs(qRef);
      const fetched = [];
      snapshot.forEach(docSnap => {
        if (docSnap.exists()) fetched.push({ id: docSnap.id, ...docSnap.data() });
      });
      fetched.sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));

      if (!department || department === 'all') {
        memoryCache.sessions = fetched;
      } else {
        const cleanDept = String(department).trim().toLowerCase();
        const others = (memoryCache.sessions || []).filter(
          s => String(s.department || '').toLowerCase() !== cleanDept
        );
        memoryCache.sessions = [...others, ...fetched];
      }
      persistLocalState(memoryCache);
      list = fetched;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
    }

    if (department && department !== 'all') {
      list = list.filter(s => String(s.department || '').toLowerCase() === String(department).toLowerCase());
    }

    list.sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));
    return list;
  },

  saveSession: async (session) => {
    try {
      await setDoc(doc(db, 'sessions', session.id), session, { merge: true });
    } catch (err) {
      throw formatCloudError(err, 'Failed to save lecture session.');
    }

    const idx = (memoryCache.sessions || []).findIndex(s => s.id === session.id);
    if (idx >= 0) {
      memoryCache.sessions[idx] = { ...memoryCache.sessions[idx], ...session };
    } else {
      memoryCache.sessions = memoryCache.sessions || [];
      memoryCache.sessions.unshift(session);
    }
    persistLocalState(memoryCache);
    return session;
  },

  deleteSession: async (sessionId) => {
    try {
      const attSnap = await getDocs(collection(db, 'sessions', sessionId, 'attendees'));
      if (!attSnap.empty) {
        const docs = [];
        attSnap.forEach(d => docs.push(d.ref));
        for (let i = 0; i < docs.length; i += 450) {
          const batch = writeBatch(db);
          docs.slice(i, i + 450).forEach(ref => batch.delete(ref));
          await batch.commit();
        }
      }
      await deleteDoc(doc(db, 'sessions', sessionId));
    } catch (err) {
      throw formatCloudError(err, 'Failed to delete lecture session.');
    }

    memoryCache.sessions = (memoryCache.sessions || []).filter(s => s.id !== sessionId);
    persistLocalState(memoryCache);
  },

  // 4. AUDIT LOGS
  getLogs: async (department = null) => {
    let list = memoryCache.logs || [];

    try {
      let qRef;
      if (department && department !== 'all') {
        const cleanDept = String(department).trim().toLowerCase();
        qRef = query(collection(db, 'logs'), where('department', '==', cleanDept));
      } else {
        qRef = query(collection(db, 'logs'), orderBy('timestamp', 'desc'), limit(150));
      }
      const snapshot = await getDocs(qRef);
      const fetched = [];
      snapshot.forEach(docSnap => {
        if (docSnap.exists()) fetched.push({ id: docSnap.id, ...docSnap.data() });
      });
      fetched.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
      const trimmed = fetched.slice(0, 150);

      if (!department || department === 'all') {
        memoryCache.logs = trimmed;
      } else {
        const cleanDept = String(department).trim().toLowerCase();
        const others = (memoryCache.logs || []).filter(
          l => String(l.department || '').toLowerCase() !== cleanDept
        );
        memoryCache.logs = [...others, ...trimmed];
      }
      persistLocalState(memoryCache);
      list = trimmed;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
    }

    if (department && department !== 'all') {
      list = list.filter(l => String(l.department || '').toLowerCase() === String(department).toLowerCase());
    }

    list.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    return list;
  },

  saveLog: async (log) => {
    const logId = log.id || `LOG_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const fullLog = { ...log, id: logId };

    try {
      await setDoc(doc(db, 'logs', logId), fullLog, { merge: true });
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
    }

    memoryCache.logs = memoryCache.logs || [];
    memoryCache.logs.unshift(fullLog);
    if (memoryCache.logs.length > 200) memoryCache.logs.pop();
    persistLocalState(memoryCache);
    return fullLog;
  },

  // 5. REGISTERED TEACHERS
  getTeachers: async (department = null) => {
    let list = memoryCache.teachers || [];

    try {
      let qRef = collection(db, 'teachers');
      if (department && department !== 'all') {
        const cleanDept = String(department).trim().toLowerCase();
        qRef = query(collection(db, 'teachers'), where('department', '==', cleanDept));
      }
      const snapshot = await getDocs(qRef);
      const fetched = [];
      snapshot.forEach(docSnap => {
        if (docSnap.exists()) fetched.push({ id: docSnap.id, ...docSnap.data() });
      });

      if (!department || department === 'all') {
        memoryCache.teachers = fetched;
      } else {
        const cleanDept = String(department).trim().toLowerCase();
        const others = (memoryCache.teachers || []).filter(
          t => String(t.department || '').toLowerCase() !== cleanDept
        );
        memoryCache.teachers = [...others, ...fetched];
      }
      persistLocalState(memoryCache);
      list = fetched;
    } catch (err) {
      if (isPermissionError(err)) throw formatCloudError(err);
    }

    if (department && department !== 'all') {
      list = list.filter(t => String(t.department || '').toLowerCase() === String(department).toLowerCase());
    }

    return list;
  },

  saveTeacher: async (teacher) => {
    const teacherId = teacher.id || `T_${String(teacher.department || 'entc').toLowerCase()}_${Date.now()}`;
    const cleanTeacher = { ...teacher, id: teacherId };

    try {
      await setDoc(doc(db, 'teachers', teacherId), cleanTeacher, { merge: true });
    } catch (err) {
      throw formatCloudError(err, 'Failed to save faculty profile.');
    }

    const idx = (memoryCache.teachers || []).findIndex(t => t.id === teacherId);
    if (idx >= 0) {
      memoryCache.teachers[idx] = { ...memoryCache.teachers[idx], ...cleanTeacher };
    } else {
      memoryCache.teachers = memoryCache.teachers || [];
      memoryCache.teachers.push(cleanTeacher);
    }
    persistLocalState(memoryCache);
    return cleanTeacher;
  },

  deleteTeacher: async (teacherId) => {
    try {
      await deleteDoc(doc(db, 'teachers', teacherId));
    } catch (err) {
      throw formatCloudError(err, 'Failed to remove faculty member.');
    }

    memoryCache.teachers = (memoryCache.teachers || []).filter(t => t.id !== teacherId);
    persistLocalState(memoryCache);
  }
};
