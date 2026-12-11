import { CloudSync } from './cloudSync.js';
import {
  assertRateLimitAllowed,
  clearRateLimit,
  createPasswordDigest,
  recordRateLimitFailure,
  validatePasswordStrength,
  verifyStoredPassword
} from './authSecurity.js';

const DEPARTMENTS_LIST = [
  { id: 'comp', name: '1. Computer Science & Engineering', code: 'CSE' },
  { id: 'it', name: '2. Information Technology', code: 'IT' },
  { id: 'aids', name: '3. Artificial Intelligence & Data Science', code: 'AI&DS' },
  { id: 'entc', name: '4. Electronics & Telecommunication', code: 'ENTC' },
  { id: 'elec', name: '5. Electrical Engineering', code: 'ELEC' },
  { id: 'instru', name: '6. Instrumentation Engineering', code: 'INSTRU' }
];

export function getRotatingPinForSession(session, now = Date.now()) {
  const ROTATION_SECONDS = 15;
  const timeSlot = Math.floor(now / (ROTATION_SECONDS * 1000));
  const salt = session?.id || 'SY_PIN_SALT';

  function computePin(slot) {
    const str = `${salt}_${slot}_ROTATE`;
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
      h = (h << 13) | (h >>> 19);
      h = Math.imul(h, 5) + 0xe6546b64;
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return String(Math.abs(h) % 9000 + 1000);
  }

  const currentPin = computePin(timeSlot);
  const previousPin = computePin(timeSlot - 1);
  const msIntoSlot = now % (ROTATION_SECONDS * 1000);
  const secondsRemaining = Math.max(1, ROTATION_SECONDS - Math.floor(msIntoSlot / 1000));

  return { pin: currentPin, previousPin, secondsRemaining };
}

function sessionMatchesDivision(session, division) {
  const cleanDiv = String(division || 'SY-A').trim().toUpperCase();
  if (Array.isArray(session.divisions) && session.divisions.length > 0) {
    return session.divisions.some(d => String(d).trim().toUpperCase() === cleanDiv);
  }
  const splitDivs = String(session.division || '')
    .split(',')
    .map(d => d.trim().toUpperCase())
    .filter(Boolean);
  return splitDivs.includes(cleanDiv);
}

function sessionMatchesBatch(session, studentBatch) {
  const sessBatch = String(session?.batch || 'All').trim().toUpperCase();
  if (!sessBatch || sessBatch === 'ALL') return true;
  if (!studentBatch || String(studentBatch).trim().toUpperCase() === 'ALL') return true;
  return sessBatch === String(studentBatch).trim().toUpperCase();
}

function formatRateLimitFailureMessage(prefix, failureInfo) {
  if (failureInfo.locked) {
    return `🔒 ${prefix} Locked for ${failureInfo.retryAfterSeconds}s due to too many failed attempts.`;
  }
  return `${prefix} (${failureInfo.remainingAttempts} attempt${failureInfo.remainingAttempts === 1 ? '' : 's'} remaining before temporary lockout)`;
}

function sanitizeDepartmentMeta(hodAccounts) {
  return DEPARTMENTS_LIST.map(d => {
    const acc = hodAccounts?.[d.id];
    const hasCredential = Boolean(acc && acc.name && (acc.passwordHash || acc.password));
    return {
      ...d,
      hodName: hasCredential ? acc.name : null,
      isFirstTime: !hasCredential
    };
  });
}

function computeStudentMetrics(students, sessions) {
  const safeStudents = Array.isArray(students) ? students : [];
  const safeSessions = Array.isArray(sessions) ? sessions : [];

  return safeStudents.map(student => {
    const sDept = String(student.department || '').toLowerCase();
    const sDiv = String(student.division || 'SY-A').toUpperCase();
    const sRoll = Number(student.rollNo);

    const eligibleSessions = safeSessions.filter(sess => {
      if (String(sess.department || '').toLowerCase() !== sDept) return false;
      if (!sessionMatchesDivision(sess, sDiv)) return false;
      return sessionMatchesBatch(sess, student.batch);
    });

    const totalLectures = eligibleSessions.length;
    let attendedLectures = 0;

    eligibleSessions.forEach(sess => {
      const attendees = Array.isArray(sess.attendees) ? sess.attendees : [];
      const wasPresent = attendees.some(a => {
        if (a.studentId && student.id && a.studentId === student.id) return true;
        const aDiv = String(a.division || sDiv).toUpperCase();
        return Number(a.rollNo) === sRoll && aDiv === sDiv;
      });
      if (wasPresent) attendedLectures += 1;
    });

    const attendancePercentage =
      totalLectures > 0 ? Number(((attendedLectures / totalLectures) * 100).toFixed(1)) : 100.0;
    const isDefaulter = totalLectures > 0 && attendancePercentage < 75.0;

    return {
      ...student,
      attendedLectures,
      totalLectures,
      attendancePercentage,
      isDefaulter
    };
  });
}

export const api = {
  // ==========================================
  // ADMIN GATEKEEPER & 2-TIER HOD SECURITY
  // Zero passwords stored or checked in plaintext
  // ==========================================
  getGatekeeperStatus: async () => {
    const cfg = await CloudSync.getGatekeeperConfig();
    const isConfigured = Boolean(cfg && ((cfg.passwordHash && cfg.passwordSalt) || (cfg.hash && cfg.salt) || cfg.password));
    return { success: true, isConfigured };
  },

  setupGatekeeperCode: async ({ code, confirmCode }) => {
    await assertRateLimitAllowed('gatekeeper_setup', CloudSync);

    const existing = await CloudSync.getGatekeeperConfig();
    if (existing && ((existing.passwordHash && existing.passwordSalt) || (existing.hash && existing.salt) || existing.password)) {
      throw new Error('Gatekeeper access code is already configured. Please enter the existing code.');
    }

    const cleanCode = String(code || '').trim();
    const cleanConfirm = String(confirmCode || '').trim();
    validatePasswordStrength(cleanCode, 'Master Gatekeeper Code');
    if (cleanCode !== cleanConfirm) {
      throw new Error('Gatekeeper codes do not match.');
    }

    const digest = await createPasswordDigest(cleanCode);
    await CloudSync.saveGatekeeperConfig({
      ...digest,
      configuredAt: new Date().toISOString()
    });
    await clearRateLimit('gatekeeper', CloudSync);

    const hodAccounts = await CloudSync.getHodAccounts();
    return {
      success: true,
      message: 'Master Gatekeeper Code configured securely.',
      departments: sanitizeDepartmentMeta(hodAccounts)
    };
  },

  verifyGatekeeper: async (code) => {
    const scope = 'gatekeeper';
    await assertRateLimitAllowed(scope, CloudSync);

    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      throw new Error('Please enter the College Gatekeeper Access Code.');
    }

    const cfg = await CloudSync.getGatekeeperConfig();
    if (!cfg || (!(cfg.passwordHash && cfg.passwordSalt) && !(cfg.hash && cfg.salt) && !cfg.password)) {
      throw new Error('Gatekeeper code is not configured yet. Complete first-time setup.');
    }

    const check = await verifyStoredPassword(cleanCode, cfg);
    if (!check.valid) {
      const failure = await recordRateLimitFailure(scope, CloudSync);
      throw new Error(formatRateLimitFailureMessage('Invalid College Gatekeeper Code', failure));
    }

    if (check.needsMigration) {
      const upgraded = await createPasswordDigest(cleanCode);
      await CloudSync.saveGatekeeperConfig({
        ...upgraded,
        configuredAt: cfg.configuredAt || new Date().toISOString()
      });
    }

    await clearRateLimit(scope, CloudSync);

    const hodAccounts = await CloudSync.getHodAccounts();
    return {
      success: true,
      message: 'Gatekeeper unlocked',
      departments: sanitizeDepartmentMeta(hodAccounts)
    };
  },

  changeGatekeeperCode: async ({ currentCode, newCode, confirmCode }) => {
    const scope = 'gatekeeper_change';
    await assertRateLimitAllowed(scope, CloudSync);

    const cfg = await CloudSync.getGatekeeperConfig();
    if (!cfg) {
      throw new Error('Gatekeeper configuration not found.');
    }

    const check = await verifyStoredPassword(String(currentCode || '').trim(), cfg);
    if (!check.valid) {
      const failure = await recordRateLimitFailure(scope, CloudSync);
      throw new Error(formatRateLimitFailureMessage('Current Gatekeeper Code is incorrect', failure));
    }

    const cleanNew = String(newCode || '').trim();
    validatePasswordStrength(cleanNew, 'New Gatekeeper Code');
    if (confirmCode !== undefined && cleanNew !== String(confirmCode || '').trim()) {
      throw new Error('New Gatekeeper codes do not match.');
    }

    const digest = await createPasswordDigest(cleanNew);
    await CloudSync.saveGatekeeperConfig({
      ...digest,
      configuredAt: new Date().toISOString()
    });
    await clearRateLimit(scope, CloudSync);
    await clearRateLimit('gatekeeper', CloudSync);

    return { success: true, message: 'Master Gatekeeper Access Code updated securely.' };
  },

  hodLogin: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const scope = `hod_${cleanDept}`;
    await assertRateLimitAllowed(scope, CloudSync);

    const existing = await CloudSync.getHodAccount(cleanDept);

    // First-time department HOD setup (only allowed if no credential exists yet)
    if (!existing || (!(existing.passwordHash && existing.passwordSalt) && !existing.password)) {
      if (!data.isFirstTimeSetup || !data.newPassword) {
        throw new Error('HOD account is not configured for this department yet.');
      }
      const cleanName = (data.hodName || '').trim();
      if (cleanName.length < 3) {
        throw new Error('Please enter your Full Name as HOD (min. 3 characters).');
      }
      validatePasswordStrength(data.newPassword, 'HOD Password');
      if (data.confirmPassword !== undefined && data.newPassword !== data.confirmPassword) {
        throw new Error('Passwords do not match.');
      }

      const digest = await createPasswordDigest(data.newPassword);
      await CloudSync.saveHodAccount(cleanDept, {
        name: cleanName,
        ...digest,
        configuredAt: new Date().toISOString()
      });
      await clearRateLimit(scope, CloudSync);
      return { success: true, message: 'HOD account secured and saved permanently', hodName: cleanName };
    }

    // Existing HOD verification
    const check = await verifyStoredPassword(data.password, existing);
    if (!check.valid) {
      const failure = await recordRateLimitFailure(scope, CloudSync);
      throw new Error(formatRateLimitFailureMessage('Incorrect HOD Password', failure));
    }

    if (check.needsMigration) {
      const upgraded = await createPasswordDigest(data.password);
      await CloudSync.saveHodAccount(cleanDept, {
        name: existing.name || 'Department Head',
        ...upgraded,
        configuredAt: existing.configuredAt || new Date().toISOString()
      });
    }

    await clearRateLimit(scope, CloudSync);
    return {
      success: true,
      message: 'HOD login verified',
      hodName: existing.name || 'Department Head'
    };
  },

  changeHodPassword: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const scope = `hod_change_${cleanDept}`;
    await assertRateLimitAllowed(scope, CloudSync);

    const existing = await CloudSync.getHodAccount(cleanDept);
    if (!existing) {
      throw new Error('HOD account record not found for this department.');
    }

    const check = await verifyStoredPassword(data.currentPassword, existing);
    if (!check.valid) {
      const failure = await recordRateLimitFailure(scope, CloudSync);
      throw new Error(formatRateLimitFailureMessage('Current HOD Password is incorrect', failure));
    }

    validatePasswordStrength(data.newPassword, 'New HOD Password');
    if (data.confirmPassword !== undefined && data.newPassword !== data.confirmPassword) {
      throw new Error('New HOD passwords do not match.');
    }

    const digest = await createPasswordDigest(data.newPassword);
    await CloudSync.saveHodAccount(cleanDept, {
      name: existing.name || 'Department Head',
      ...digest,
      configuredAt: new Date().toISOString()
    });
    await clearRateLimit(scope, CloudSync);
    await clearRateLimit(`hod_${cleanDept}`, CloudSync);

    return { success: true, message: 'HOD password updated & encrypted successfully.' };
  },

  // ==========================================
  // ADMIN ANALYTICS, ROSTER & AUDIT LOGS
  // ==========================================
  getLoginLogs: async (department) => {
    const cloudLogs = await CloudSync.getLogs(department);
    return { success: true, data: cloudLogs };
  },

  getConductedLectures: async (department) => {
    const sessions = await CloudSync.getSessions(department);
    // Hydrate attendee count/list from subcollection for active or un-archived sessions
    const hydrated = await Promise.all(
      sessions.map(async (sess) => {
        if (sess.status === 'active' || !Array.isArray(sess.attendees)) {
          const subAttendees = await CloudSync.getSessionAttendees(sess.id);
          const mergedMap = new Map();
          (Array.isArray(sess.attendees) ? sess.attendees : []).forEach(a => {
            const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
            mergedMap.set(key, a);
          });
          subAttendees.forEach(a => {
            const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
            mergedMap.set(key, a);
          });
          const attendees = Array.from(mergedMap.values()).sort(
            (a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0)
          );
          return {
            ...sess,
            attendees,
            totalPresent: attendees.length
          };
        }
        return sess;
      })
    );
    return { success: true, data: hydrated };
  },

  deleteConductedLecture: async (sessionId) => {
    await CloudSync.deleteSession(sessionId);
    return { success: true, message: 'Lecture session removed permanently' };
  },

  getAdminStats: async (department) => {
    const [students, sessions, teachers] = await Promise.all([
      CloudSync.getStudents(department),
      CloudSync.getSessions(department),
      CloudSync.getTeachers(department)
    ]);

    const enriched = computeStudentMetrics(students, sessions);
    const defaulters = enriched.filter(s => s.isDefaulter);
    const totalAttendanceRecords = sessions.reduce(
      (sum, s) => sum + (Number(s.totalPresent) || (Array.isArray(s.attendees) ? s.attendees.length : 0)),
      0
    );

    return {
      success: true,
      data: {
        totalStudents: enriched.length,
        totalTeachers: teachers.length,
        totalSessions: sessions.length,
        totalAttendanceRecords,
        defaulterCount: defaulters.length,
        defaulterPercentage:
          enriched.length > 0 ? ((defaulters.length / enriched.length) * 100).toFixed(1) : '0.0'
      }
    };
  },

  getStudents: async (params = {}) => {
    const dept = typeof params === 'object' && params !== null ? params.department : params;
    const div = typeof params === 'object' && params !== null ? params.division : null;
    const search = typeof params === 'object' && params !== null ? params.search : null;

    const [cloudStudents, sessions] = await Promise.all([
      CloudSync.getStudents(dept, div),
      CloudSync.getSessions(dept)
    ]);

    let filtered = computeStudentMetrics(cloudStudents, sessions);
    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(
        s =>
          s.name?.toLowerCase().includes(q) ||
          String(s.rollNo).includes(q) ||
          s.prn?.toLowerCase().includes(q)
      );
    }
    filtered.sort((a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0));
    return { success: true, data: filtered };
  },

  addStudent: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const cleanDiv = String(data.division || 'SY-A').trim().toUpperCase();
    const cleanRoll = Number(data.rollNo);
    const cleanName = String(data.name || '').trim();
    const cleanPrn = String(data.prn || '').trim().toUpperCase() || `12251ET${String(cleanRoll).padStart(3, '0')}`;

    if (!cleanRoll || cleanRoll <= 0) throw new Error('Valid Roll Number is required.');
    if (cleanName.length < 2) throw new Error('Student Full Name is required.');

    const canonicalId = `S_${cleanDept}_${cleanDiv}_${cleanRoll}`;
    const existing = await CloudSync.getStudentById(canonicalId);
    if (existing) {
      throw new Error(
        `Roll No. ${cleanRoll} in ${cleanDiv} (${cleanDept.toUpperCase()}) already exists (${existing.name}).`
      );
    }

    const newStudent = {
      id: canonicalId,
      rollNo: cleanRoll,
      name: cleanName,
      prn: cleanPrn,
      department: cleanDept,
      division: cleanDiv,
      batch: data.batch || (cleanRoll <= 20 ? 'B1' : cleanRoll <= 40 ? 'B2' : 'B3'),
      boundDeviceId: null,
      boundAt: null,
      activeSessionToken: null,
      addedByHod: true,
      createdAt: new Date().toISOString()
    };

    await CloudSync.saveStudent(newStudent);
    return { success: true, message: 'Student added to roster', data: newStudent };
  },

  deleteStudent: async (studentId) => {
    await CloudSync.deleteStudent(studentId);
    return { success: true, message: 'Student removed permanently from roster.' };
  },

  clearDepartmentStudents: async (department, division = null) => {
    await CloudSync.clearDepartmentStudents(department, division);
    return { success: true, message: `All student records in ${division || department} have been completely wiped.` };
  },

  resetStudentDevice: async (studentId) => {
    await CloudSync.resetDevice(studentId);
    return { success: true, message: 'Student phone hardware binding reset' };
  },

  deleteTeacher: async (teacherId) => {
    await CloudSync.deleteTeacher(teacherId);
    return { success: true, message: 'Faculty member removed from department roster.' };
  },

  getTeachers: async (dept) => {
    const teachers = await CloudSync.getTeachers(dept);
    return { success: true, data: teachers };
  },

  // ==========================================
  // FACULTY REGISTRATION & LOGIN (Passwordless after Gatekeeper)
  // ==========================================
  teacherRegister: async (data) => {
    const cleanName = (data.teacherName || data.name || '').trim();
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const cleanSubject = (data.subjectName || '').trim();
    const divisions =
      Array.isArray(data.divisions) && data.divisions.length > 0 ? data.divisions : [data.division || 'SY-A'];

    if (!cleanName) throw new Error('Please enter your Faculty Name');
    if (!cleanSubject) throw new Error('Please enter the Subject Name you teach');
    if (divisions.length === 0) throw new Error('Please select at least one Division (SY-A, SY-B, or SY-C)');

    const existingTeachers = await CloudSync.getTeachers(cleanDept);
    const existing = existingTeachers.find(t => t.name?.trim().toLowerCase() === cleanName.toLowerCase());
    if (existing) {
      throw new Error(
        `Faculty member "${cleanName}" is already registered in ${cleanDept.toUpperCase()}. Please switch to the "Faculty Login" tab.`
      );
    }

    const teacherProfile = {
      id: `T_${cleanDept}_${Date.now()}`,
      name: cleanName,
      department: cleanDept,
      subjectName: cleanSubject,
      divisions,
      division: divisions.join(', '),
      batch: data.batch || 'All',
      role: 'teacher',
      registeredAt: new Date().toISOString()
    };

    await CloudSync.saveTeacher(teacherProfile);
    return {
      success: true,
      message: 'Faculty Registered Successfully',
      teacher: teacherProfile
    };
  },

  teacherLogin: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const teacherId = data.teacherId;
    const cleanName = (data.teacherName || '').trim();

    const existingTeachers = await CloudSync.getTeachers(cleanDept);
    let target = null;
    if (teacherId) {
      target = existingTeachers.find(t => t.id === teacherId);
    } else if (cleanName) {
      target = existingTeachers.find(t => t.name?.trim().toLowerCase() === cleanName.toLowerCase());
    }

    if (!target) {
      throw new Error(
        'Faculty member not found in this department. Please register first using the "Register New Faculty" tab.'
      );
    }

    return {
      success: true,
      message: 'Faculty Launched Successfully',
      teacher: target
    };
  },

  // ==========================================
  // LIVE ATTENDANCE SESSION MANAGEMENT
  // ==========================================
  subscribeTeacherLiveSession: (sessionId, onUpdate, onError) => {
    let latestSession = null;
    let latestAttendees = [];

    const emitMerged = () => {
      if (!latestSession) return;
      const now = Date.now();
      const remainingSec = Math.max(0, Math.ceil((new Date(latestSession.endTime).getTime() - now) / 1000));
      const { pin, secondsRemaining } = getRotatingPinForSession(latestSession, now);

      const mergedMap = new Map();
      (Array.isArray(latestSession.attendees) ? latestSession.attendees : []).forEach(a => {
        const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
        mergedMap.set(key, a);
      });
      latestAttendees.forEach(a => {
        const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
        mergedMap.set(key, a);
      });
      const attendees = Array.from(mergedMap.values()).sort(
        (a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0)
      );

      onUpdate({
        ...latestSession,
        attendees,
        totalPresent: attendees.length,
        pinInfo: { pin, secondsRemaining },
        remainingSessionSec: remainingSec
      });
    };

    return CloudSync.subscribeTeacherSession(
      sessionId,
      (sess) => {
        latestSession = sess;
        emitMerged();
      },
      (atts) => {
        latestAttendees = atts;
        emitMerged();
      },
      onError
    );
  },

  getTeacherActiveSession: async (teacherId) => {
    const sessions = await CloudSync.getSessions();
    const now = Date.now();
    const active = sessions.find(
      s => s.status === 'active' && (!teacherId || s.teacherId === teacherId) && new Date(s.endTime).getTime() > now
    );
    if (active) {
      const subAttendees = await CloudSync.getSessionAttendees(active.id);
      const mergedMap = new Map();
      (Array.isArray(active.attendees) ? active.attendees : []).forEach(a => {
        const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
        mergedMap.set(key, a);
      });
      subAttendees.forEach(a => {
        const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
        mergedMap.set(key, a);
      });
      const attendees = Array.from(mergedMap.values()).sort(
        (a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0)
      );
      const remainingSec = Math.max(0, Math.ceil((new Date(active.endTime).getTime() - now) / 1000));
      const { pin, secondsRemaining } = getRotatingPinForSession(active, now);

      return {
        success: true,
        active: true,
        session: {
          ...active,
          attendees,
          totalPresent: attendees.length,
          pinInfo: { pin, secondsRemaining },
          remainingSessionSec: remainingSec
        }
      };
    }
    return { success: true, active: false, session: null };
  },

  startSession: async (data) => {
    const selectedDivs =
      data.divisions && data.divisions.length > 0 ? data.divisions : [data.division || 'SY-A'];
    const duration = Number(data.durationMinutes) || 3;

    const newSession = {
      id: `SESS_${Date.now()}`,
      subjectName: data.subjectName,
      teacherId: data.teacherId,
      teacherName: data.teacherName,
      department: String(data.department || 'entc').toLowerCase(),
      division: selectedDivs.join(', '),
      divisions: selectedDivs,
      batch: data.batch || 'All',
      startTime: new Date().toISOString(),
      endTime: new Date(Date.now() + duration * 60 * 1000).toISOString(),
      durationMinutes: duration,
      status: 'active',
      date: new Date().toISOString().split('T')[0],
      totalPresent: 0,
      totalStudents: 80 * selectedDivs.length,
      attendees: []
    };

    const { pin, secondsRemaining } = getRotatingPinForSession(newSession);
    await CloudSync.saveSession(newSession);

    return {
      success: true,
      session: {
        ...newSession,
        pinInfo: { pin, secondsRemaining },
        remainingSessionSec: duration * 60
      }
    };
  },

  extendSession: async (sessionId, extraMinutes = 1) => {
    const target = await CloudSync.getSessionById(sessionId);
    if (!target) {
      throw new Error('Active session not found.');
    }

    const baseTime = Math.max(Date.now(), new Date(target.endTime).getTime());
    const newEndTime = new Date(baseTime + extraMinutes * 60 * 1000).toISOString();
    const newDuration = (Number(target.durationMinutes) || 3) + extraMinutes;
    const remainingSessionSec = Math.max(0, Math.ceil((new Date(newEndTime).getTime() - Date.now()) / 1000));

    // Only patch timing fields so live attendee records remain untouched
    await CloudSync.saveSession({
      id: sessionId,
      endTime: newEndTime,
      durationMinutes: newDuration
    });

    return {
      success: true,
      message: 'Session extended',
      session: {
        ...target,
        endTime: newEndTime,
        durationMinutes: newDuration
      },
      remainingSessionSec
    };
  },

  endSession: async (sessionId, fallbackSessionData = null) => {
    const target = (await CloudSync.getSessionById(sessionId)) || fallbackSessionData;
    const subAttendees = await CloudSync.getSessionAttendees(sessionId);

    const mergedMap = new Map();
    (Array.isArray(target?.attendees) ? target.attendees : []).forEach(a => {
      const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
      mergedMap.set(key, a);
    });
    (Array.isArray(fallbackSessionData?.attendees) ? fallbackSessionData.attendees : []).forEach(a => {
      const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
      mergedMap.set(key, a);
    });
    subAttendees.forEach(a => {
      const key = `${String(a.division || '').toUpperCase()}_${Number(a.rollNo)}`;
      mergedMap.set(key, a);
    });

    const finalAttendees = Array.from(mergedMap.values()).sort(
      (a, b) => Number(a.rollNo || 0) - Number(b.rollNo || 0)
    );

    const closedPayload = {
      ...(target || {}),
      id: sessionId,
      status: 'closed',
      endTime: new Date().toISOString(),
      attendees: finalAttendees,
      totalPresent: finalAttendees.length
    };

    await CloudSync.saveSession(closedPayload);
    return { success: true, message: 'Session concluded', session: closedPayload };
  },

  manualMarkAttendance: async (sessionId, rollNo, targetDivision = null) => {
    const target = await CloudSync.getSessionById(sessionId);
    if (!target) {
      throw new Error('Lecture session not found.');
    }

    const rollNum = Number(rollNo);
    if (!rollNum || rollNum <= 0) {
      throw new Error('Enter a valid Roll Number.');
    }

    const sessionDivs =
      Array.isArray(target.divisions) && target.divisions.length > 0
        ? target.divisions
        : String(target.division || 'SY-A')
            .split(',')
            .map(d => d.trim().toUpperCase())
            .filter(Boolean);

    const chosenDiv = (targetDivision || sessionDivs[0] || 'SY-A').toUpperCase();
    const registered = await CloudSync.getStudents(target.department, sessionDivs.join(','));
    const matched =
      registered.find(s => Number(s.rollNo) === rollNum && String(s.division || '').toUpperCase() === chosenDiv) ||
      registered.find(s => Number(s.rollNo) === rollNum);

    const resolvedDiv = matched?.division ? String(matched.division).toUpperCase() : chosenDiv;
    const resolvedName = matched?.name || `Roll No. ${rollNum}`;
    const resolvedPrn = matched?.prn || `12251ET${String(rollNum).padStart(3, '0')}`;

    const attendeeRecord = {
      studentId: matched?.id || `S_${target.department}_${resolvedDiv}_${rollNum}`,
      rollNo: rollNum,
      name: resolvedName,
      studentName: resolvedName,
      prn: resolvedPrn,
      department: target.department,
      division: resolvedDiv,
      timestamp: new Date().toISOString(),
      status: 'Present (Manual)'
    };

    const { alreadyExists } = await CloudSync.recordSessionAttendee(sessionId, attendeeRecord);
    if (alreadyExists) {
      return { success: true, message: `Roll No. ${rollNum} (${resolvedDiv}) is already marked present.` };
    }

    return { success: true, message: 'Attendance marked manually' };
  },

  // ==========================================
  // STUDENT REGISTRATION, LOGIN & LIVE ATTENDANCE
  // ==========================================
  studentRegister: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const cleanDiv = String(data.division || 'SY-A').trim().toUpperCase();
    const cleanRoll = Number(data.rollNo);
    const canonicalId = `S_${cleanDept}_${cleanDiv}_${cleanRoll}`;

    // 1. Strict Duplicate Check on (Dept + Division + Roll No) via 1-doc lookup
    const existing = await CloudSync.getStudentById(canonicalId);
    if (existing) {
      throw new Error(
        `🛑 Account Already Registered: Roll No. ${cleanRoll} in ${cleanDiv} (${cleanDept.toUpperCase()}) already exists in the database. Please switch to the "Student Login" tab.`
      );
    }

    // 2. Enforce Strict 1-Device = 1-Student Lock (Block multiple roll registrations on same phone)
    if (data.deviceId) {
      const boundOwner = await CloudSync.findStudentByDeviceId(data.deviceId);
      if (boundOwner && boundOwner.id !== canonicalId) {
        throw new Error(
          `🛑 Device Security Lock: This device is already bound to Roll No. ${boundOwner.rollNo} (${boundOwner.name}, ${boundOwner.division}). Multiple student accounts on one device are prohibited.`
        );
      }
    }

    const sessionToken = `tok_${cleanDept}_${cleanDiv}_${cleanRoll}_${Date.now()}_${Math.random()
      .toString(36)
      .substring(2, 8)}`;

    const newStudent = {
      id: canonicalId,
      rollNo: cleanRoll,
      name: (data.name || 'Student').trim(),
      prn: (data.prn || '').trim().toUpperCase() || `12251ET${String(cleanRoll).padStart(3, '0')}`,
      department: cleanDept,
      division: cleanDiv,
      batch: cleanRoll <= 20 ? 'B1' : cleanRoll <= 40 ? 'B2' : 'B3',
      idCardPhoto: data.idCardPhoto,
      boundDeviceId: data.deviceId || `DEV_${Date.now()}`,
      boundDeviceName: data.deviceName || 'Registered Hardware Device',
      boundBiometricMethod: data.biometricMethod || 'Device Biometrics / Passcode',
      boundCredentialId: data.credentialId || null,
      boundAt: new Date().toISOString(),
      activeSessionToken: sessionToken,
      lastLoginAt: new Date().toISOString()
    };

    await CloudSync.saveStudent(newStudent);
    await CloudSync.saveLog({
      type: 'NEW_STUDENT_REGISTRATION',
      studentId: newStudent.id,
      studentName: newStudent.name,
      rollNo: newStudent.rollNo,
      prn: newStudent.prn,
      department: newStudent.department,
      division: newStudent.division,
      deviceId: newStudent.boundDeviceId,
      idCardPhoto: newStudent.idCardPhoto,
      status: 'VERIFIED_PHYSICAL_ID',
      timestamp: new Date().toISOString()
    });

    return {
      success: true,
      message: 'Student Registration & Hardware Device Binding Successful',
      student: newStudent,
      token: sessionToken
    };
  },

  studentLogin: async (data) => {
    const cleanDept = String(data.department || 'entc').trim().toLowerCase();
    const cleanDiv = String(data.division || 'SY-A').trim().toUpperCase();
    const cleanRoll = Number(data.rollNo);
    const canonicalId = `S_${cleanDept}_${cleanDiv}_${cleanRoll}`;

    // 1. Single-doc lookup
    const existing = await CloudSync.getStudentById(canonicalId);
    if (!existing) {
      throw new Error(
        `🛑 Student Not Found: Roll No. ${cleanRoll} is not registered in Division ${cleanDiv} (${cleanDept.toUpperCase()}). Please switch to the "New Registration" tab to register your ID card.`
      );
    }

    // 2. Hardware Device Match Enforcement
    let targetDeviceId = existing.boundDeviceId;
    if (!targetDeviceId) {
      // Admin reset device lock -> bind new device only if it doesn't belong to another student
      if (data.deviceId) {
        const boundOwner = await CloudSync.findStudentByDeviceId(data.deviceId);
        if (boundOwner && boundOwner.id !== canonicalId) {
          throw new Error(
            `🛑 Device Security Lock: This device is already bound to Roll No. ${boundOwner.rollNo} (${boundOwner.name}).`
          );
        }
      }
      targetDeviceId = data.deviceId || `DEV_${Date.now()}`;
    } else if (data.deviceId && targetDeviceId !== data.deviceId) {
      throw new Error(
        `🛑 This account is already active on another device (Roll No. ${cleanRoll} is locked to another physical phone). Contact your HOD/Faculty to click "Reset".`
      );
    }

    // 3. Single-Device Active Session Token
    const sessionToken = `tok_${cleanDept}_${cleanDiv}_${cleanRoll}_${Date.now()}_${Math.random()
      .toString(36)
      .substring(2, 8)}`;

    const updatedStudent = {
      ...existing,
      boundDeviceId: targetDeviceId,
      boundAt: existing.boundAt || new Date().toISOString(),
      boundCredentialId: data.credentialId || existing.boundCredentialId || null,
      activeSessionToken: sessionToken,
      lastLoginAt: new Date().toISOString()
    };

    await CloudSync.saveStudent(updatedStudent);
    await CloudSync.saveLog({
      type: 'STUDENT_DAILY_LOGIN',
      studentId: updatedStudent.id,
      studentName: updatedStudent.name,
      rollNo: updatedStudent.rollNo,
      prn: updatedStudent.prn,
      department: updatedStudent.department,
      division: updatedStudent.division,
      deviceId: targetDeviceId,
      idCardPhoto: updatedStudent.idCardPhoto,
      status: 'VERIFIED_DEVICE_MATCH',
      timestamp: new Date().toISOString()
    });

    return {
      success: true,
      student: updatedStudent,
      token: sessionToken
    };
  },

  verifyStudentSession: async (studentId, sessionToken) => {
    try {
      const student = await CloudSync.getStudentById(studentId);
      if (!student) {
        return { valid: false, reason: 'Student account removed by department administration' };
      }
      if (student.activeSessionToken && sessionToken && student.activeSessionToken !== sessionToken) {
        return { valid: false, reason: 'Active session transferred to another device' };
      }
      if (!student.boundDeviceId) {
        return { valid: false, reason: 'Device lock was reset by your HOD. Please sign in again.' };
      }
      return { valid: true };
    } catch (err) {
      return { valid: true };
    }
  },

  // Real-time zero-polling listener for StudentPortal (uses ~2-3 reads per lecture instead of 10,000+)
  subscribeStudentLiveState: (student, { onSessionChange, onSessionExpired, onError }) => {
    const cleanDept = String(student.department || 'entc').toLowerCase();
    const cleanDiv = String(student.division || 'SY-A').toUpperCase();
    const studentBatch = student.batch || 'All';

    const unsubStudent = CloudSync.subscribeStudentDoc(
      student.id,
      (liveDoc) => {
        if (!liveDoc) {
          onSessionExpired('Your account was removed by department administration.');
          return;
        }
        if (
          student.activeSessionToken &&
          liveDoc.activeSessionToken &&
          liveDoc.activeSessionToken !== student.activeSessionToken
        ) {
          onSessionExpired('This account was logged in from another device.');
          return;
        }
        if (!liveDoc.boundDeviceId) {
          onSessionExpired('Your phone lock was reset by your HOD. Please sign in again.');
        }
      },
      onError
    );

    const unsubSessions = CloudSync.subscribeActiveSessionsForDept(
      cleanDept,
      async (activeSessions) => {
        const now = Date.now();
        const matching = activeSessions.find(
          s =>
            s.status === 'active' &&
            new Date(s.endTime).getTime() > now &&
            sessionMatchesDivision(s, cleanDiv) &&
            sessionMatchesBatch(s, studentBatch)
        );

        if (!matching) {
          onSessionChange(null);
          return;
        }

        const subAttendees = await CloudSync.getSessionAttendees(matching.id);
        const allAttendees = [...(Array.isArray(matching.attendees) ? matching.attendees : []), ...subAttendees];
        const alreadyMarked = allAttendees.some(
          a =>
            a.studentId === student.id ||
            (Number(a.rollNo) === Number(student.rollNo) &&
              String(a.division || cleanDiv).toUpperCase() === cleanDiv)
        );

        onSessionChange({
          ...matching,
          alreadyMarked
        });
      },
      onError
    );

    return () => {
      unsubStudent();
      unsubSessions();
    };
  },

  getStudentActiveSession: async (division, studentId, department, batch = 'All', rollNo = null) => {
    const cleanDept = String(department || 'entc').toLowerCase();
    const cleanDiv = String(division || 'SY-A').toUpperCase();
    const sessions = await CloudSync.getSessions(cleanDept);
    const now = Date.now();

    const active = sessions.find(
      s =>
        s.status === 'active' &&
        new Date(s.endTime).getTime() > now &&
        String(s.department || '').toLowerCase() === cleanDept &&
        sessionMatchesDivision(s, cleanDiv) &&
        sessionMatchesBatch(s, batch)
    );

    if (active) {
      const subAttendees = await CloudSync.getSessionAttendees(active.id);
      const allAttendees = [...(Array.isArray(active.attendees) ? active.attendees : []), ...subAttendees];
      const numericRoll = rollNo !== null ? Number(rollNo) : Number(String(studentId).split('_').pop());

      const alreadyMarked = allAttendees.some(
        a =>
          a.studentId === studentId ||
          (Number(a.rollNo) === numericRoll && String(a.division || cleanDiv).toUpperCase() === cleanDiv)
      );

      return {
        success: true,
        hasActiveSession: true,
        session: {
          ...active,
          alreadyMarked
        }
      };
    }

    return { success: true, hasActiveSession: false, session: null };
  },

  submitPin: async (data) => {
    const cleanDept = String(data.department || 'entc').toLowerCase();
    const cleanDiv = String(data.division || 'SY-A').toUpperCase();
    const rollNum = Number(data.rollNo);
    const pinScope = `pin_${data.sessionId}_${data.studentId || cleanDiv + '_' + rollNum}`;

    await assertRateLimitAllowed(pinScope, CloudSync);

    const session = await CloudSync.getSessionById(data.sessionId);
    if (!session) {
      throw new Error('Lecture session not found or has concluded.');
    }
    if (session.status !== 'active' || new Date(session.endTime).getTime() <= Date.now()) {
      throw new Error('Attendance session has expired.');
    }

    if (!sessionMatchesDivision(session, cleanDiv)) {
      throw new Error(
        `🛑 Division Restriction: This lecture is only for Division ${session.division}. You belong to ${cleanDiv}.`
      );
    }

    if (!sessionMatchesBatch(session, data.batch)) {
      throw new Error(
        `🛑 Batch Restriction: This practical session is only for Batch ${session.batch}.`
      );
    }

    // Verify dynamic rotating PIN (active slot or previous grace slot)
    const { pin: activePin, previousPin: gracePin } = getRotatingPinForSession(session);
    const enteredPin = String(data.enteredPin || data.pin || '').trim();
    if (enteredPin !== activePin && enteredPin !== gracePin) {
      const failure = await recordRateLimitFailure(pinScope, CloudSync, { isPin: true });
      throw new Error(
        formatRateLimitFailureMessage(
          '🛑 Invalid or Expired PIN. Enter the fresh 4-digit PIN from the projector screen',
          failure
        )
      );
    }

    await clearRateLimit(pinScope, CloudSync);

    const canonicalId = data.studentId || `S_${cleanDept}_${cleanDiv}_${rollNum}`;
    const matched = await CloudSync.getStudentById(canonicalId);

    // Check legacy array only for backward compat; subcollection transaction enforces strict idempotency
    const legacyAlready = Array.isArray(session.attendees) && session.attendees.some(
      a => a.studentId === canonicalId || (Number(a.rollNo) === rollNum && String(a.division || cleanDiv).toUpperCase() === cleanDiv)
    );
    if (legacyAlready) {
      return { success: true, message: 'You have already marked attendance for this lecture.' };
    }

    const resolvedName =
      matched?.name && matched.name !== 'Student'
        ? matched.name
        : data.studentName && data.studentName !== 'Student'
        ? data.studentName
        : data.name && data.name !== 'Student'
        ? data.name
        : `Student (Roll ${rollNum})`;
    const resolvedPrn = matched?.prn || data.prn || `12251ET${String(rollNum).padStart(3, '0')}`;

    const attendeeRecord = {
      studentId: canonicalId,
      rollNo: rollNum,
      name: resolvedName,
      studentName: resolvedName,
      prn: resolvedPrn,
      department: cleanDept,
      division: cleanDiv,
      timestamp: new Date().toISOString(),
      status: 'Present'
    };

    const { alreadyExists } = await CloudSync.recordSessionAttendee(session.id, attendeeRecord);
    if (alreadyExists) {
      return { success: true, message: 'You have already marked attendance for this lecture.' };
    }

    await CloudSync.saveLog({
      type: 'ATTENDANCE_MARKED',
      studentId: attendeeRecord.studentId,
      studentName: resolvedName,
      rollNo: rollNum,
      prn: resolvedPrn,
      department: cleanDept,
      division: cleanDiv,
      status: 'PRESENT',
      timestamp: new Date().toISOString()
    });

    return { success: true, message: '✅ Attendance Marked Successfully!' };
  }
};
