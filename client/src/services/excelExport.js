import * as XLSX from 'xlsx';
import { CloudSync } from './cloudSync.js';

const DEPT_META = {
  comp: { name: 'Computer Science & Engineering', prnCode: 'CS' },
  it: { name: 'Information Technology', prnCode: 'IT' },
  aids: { name: 'Artificial Intelligence & Data Science', prnCode: 'AD' },
  entc: { name: 'Electronics & Telecommunication', prnCode: 'ET' },
  elec: { name: 'Electrical Engineering', prnCode: 'EL' },
  instru: { name: 'Instrumentation Engineering', prnCode: 'IN' }
};

async function getRegisteredRoster(department) {
  try {
    const students = await CloudSync.getStudents(department);
    if (Array.isArray(students) && students.length > 0) return students;
  } catch (e) {}

  try {
    const cache = CloudSync.getInitialCache ? CloudSync.getInitialCache() : null;
    if (cache && Array.isArray(cache.students)) {
      const cleanDept = String(department || '').toLowerCase();
      return cleanDept
        ? cache.students.filter(s => String(s.department || '').toLowerCase() === cleanDept)
        : cache.students;
    }
  } catch (e) {}

  return [];
}

async function getMergedAttendees(session) {
  let subList = [];
  if (session?.id) {
    try {
      subList = await CloudSync.getSessionAttendees(session.id);
    } catch (e) {}
  }

  const mergedMap = new Map();
  const addEntry = (att) => {
    if (!att) return;
    const roll = Number(att.rollNo);
    if (isNaN(roll)) return;
    const div = String(att.division || session.divisions?.[0] || session.division || 'SY-A')
      .split(',')[0]
      .trim()
      .toUpperCase();
    mergedMap.set(`${div}_${roll}`, { ...att, division: div, rollNo: roll });
  };

  (Array.isArray(session.attendees) ? session.attendees : []).forEach(addEntry);
  subList.forEach(addEntry);

  return Array.from(mergedMap.values());
}

function buildDivisionWorksheet({ session, targetDiv, attendees, registeredStudents }) {
  const cleanDept = String(session.department || 'entc').toLowerCase();
  const deptMeta = DEPT_META[cleanDept] || { name: cleanDept.toUpperCase(), prnCode: 'ET' };
  const subjectName = session.subjectName || 'Lecture';
  const facultyName = session.teacherName || 'Faculty Member';
  const conductedDate =
    session.date ||
    (session.startTime ? new Date(session.startTime).toLocaleDateString() : new Date().toLocaleDateString());
  const conductedTime = session.startTime
    ? new Date(session.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const cleanTargetDiv = String(targetDiv || 'SY-A').trim().toUpperCase();

  const attendeeMap = new Map();
  attendees.forEach(att => {
    const roll = Number(att.rollNo);
    const attDiv = String(att.division || cleanTargetDiv).toUpperCase();
    const matchesDept = !att.department || String(att.department).toLowerCase() === cleanDept;
    if (!isNaN(roll) && attDiv === cleanTargetDiv && matchesDept) {
      attendeeMap.set(roll, att);
    }
  });

  const rosterMap = new Map();
  registeredStudents.forEach(st => {
    const roll = Number(st.rollNo);
    const stDiv = String(st.division || cleanTargetDiv).toUpperCase();
    const matchesDept = !st.department || String(st.department).toLowerCase() === cleanDept;
    if (!isNaN(roll) && stDiv === cleanTargetDiv && matchesDept) {
      rosterMap.set(roll, st);
    }
  });

  const maxAttendeeRoll = Array.from(attendeeMap.keys()).reduce((m, r) => Math.max(m, r), 0);
  const maxRosterRoll = Array.from(rosterMap.keys()).reduce((m, r) => Math.max(m, r), 0);
  const totalClassStrength = Math.max(80, maxAttendeeRoll, maxRosterRoll);

  const rows = [
    ['DEPARTMENT:', deptMeta.name, '', 'DIVISION:', cleanTargetDiv],
    ['SUBJECT / COURSE:', subjectName, '', 'FACULTY / TEACHER:', facultyName],
    ['CONDUCTED DATE & TIME:', `${conductedDate} at ${conductedTime}`, '', 'BATCH:', session.batch || 'All'],
    ['TOTAL CLASS STRENGTH:', `${totalClassStrength} Students`, '', 'TOTAL VERIFIED PRESENT:', `${attendeeMap.size} Present`],
    ['ATTENDANCE PERCENTAGE:', `${((attendeeMap.size / totalClassStrength) * 100).toFixed(1)}%`, '', 'SESSION STATUS:', String(session.status || 'CONCLUDED').toUpperCase()],
    [],
    ['Roll No.', 'Student Name', 'PRN / Enrollment No.', 'Attendance Status', 'Marked Time']
  ];

  for (let roll = 1; roll <= totalClassStrength; roll++) {
    const att = attendeeMap.get(roll);
    const reg = rosterMap.get(roll);

    if (att) {
      const studentName =
        att.studentName && att.studentName !== 'Student'
          ? att.studentName
          : att.name && att.name !== 'Student'
          ? att.name
          : reg?.name || `Student (Roll ${roll})`;
      const prn =
        att.prn && att.prn !== '-'
          ? att.prn
          : reg?.prn || `12251${deptMeta.prnCode}${String(roll).padStart(3, '0')}`;
      const markedTime = att.timestamp
        ? new Date(att.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : conductedTime;

      rows.push([roll, studentName, prn, 'PRESENT', markedTime]);
    } else {
      rows.push([roll, reg?.name || '', reg?.prn || '', 'ABSENT', '']);
    }
  }

  rows.push([]);
  rows.push(['SUMMARY & AUDIT VERIFICATION:']);
  rows.push(['Total Class Strength:', totalClassStrength]);
  rows.push(['Total Present Students:', attendeeMap.size]);
  rows.push(['Total Absent Students:', totalClassStrength - attendeeMap.size]);
  rows.push(['Attendance Percentage:', `${((attendeeMap.size / totalClassStrength) * 100).toFixed(1)}%`]);
  rows.push(['Export Generated On:', `${new Date().toLocaleDateString()} at ${new Date().toLocaleTimeString()}`]);

  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  worksheet['!cols'] = [
    { wch: 10 },
    { wch: 34 },
    { wch: 24 },
    { wch: 20 },
    { wch: 18 }
  ];
  return worksheet;
}

/**
 * Generates an Excel (.xlsx) workbook for a lecture session.
 * Single-division sessions export as 'Attendance Report'; multi-division lectures create one clean tab per division.
 */
export async function exportLectureExcelFile(session) {
  if (!session) return;

  const subjectName = session.subjectName || 'Lecture';
  const divisionLabel = session.division || 'SY-A';
  const conductedDate =
    session.date ||
    (session.startTime ? new Date(session.startTime).toLocaleDateString() : new Date().toLocaleDateString());

  const sessionDivs =
    Array.isArray(session.divisions) && session.divisions.length > 0
      ? session.divisions.map(d => String(d).trim().toUpperCase())
      : String(divisionLabel)
          .split(',')
          .map(d => d.trim().toUpperCase())
          .filter(Boolean);

  const [registeredStudents, attendees] = await Promise.all([
    getRegisteredRoster(session.department),
    getMergedAttendees(session)
  ]);

  const workbook = XLSX.utils.book_new();
  if (sessionDivs.length <= 1) {
    const ws = buildDivisionWorksheet({
      session,
      targetDiv: sessionDivs[0] || 'SY-A',
      attendees,
      registeredStudents
    });
    XLSX.utils.book_append_sheet(workbook, ws, 'Attendance Report');
  } else {
    sessionDivs.forEach(div => {
      const ws = buildDivisionWorksheet({
        session,
        targetDiv: div,
        attendees,
        registeredStudents
      });
      XLSX.utils.book_append_sheet(workbook, ws, div.slice(0, 31));
    });
  }

  const cleanSubject = subjectName.replace(/[^a-zA-Z0-9]/g, '_');
  const cleanDiv = divisionLabel.replace(/[^a-zA-Z0-9]/g, '_');
  const filename = `Attendance_${cleanSubject}_${cleanDiv}_${conductedDate.replace(/[\/\\]/g, '-')}.xlsx`;

  XLSX.writeFile(workbook, filename);
}
