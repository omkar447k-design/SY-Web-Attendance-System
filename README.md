# 🎓 SY Attendance System (Web & PWA Platform)
**Engineering Multi-Department Attendance Portal • Vercel + Google Cloud Firestore**

---

## 🌟 Key Features

1. **15-Second Dynamic 4-Digit Rolling PIN**:
   - Giant high-contrast numbers projected on the classroom screen.
   - Rotates dynamically every 15 seconds with a circular countdown ring and 15s sliding network grace window.
   - Prevents screenshot forwarding over WhatsApp/Telegram.

2. **1-Device = 1-Student Hardware Binding**:
   - Cross-browser hardware vault + WebAuthn device check binds one student roll number to one physical phone.
   - Blocks multiple student roll registrations on the same phone.
   - Department HOD has 1-click device reset when a student changes phones.

3. **Role-Based Real-Time Portals**:
   - **Student Portal**: Physical ID card upload + OCR branch detection, 4-digit PIN entry, and live Firestore session subscription.
   - **Faculty Portal**: Projector PIN view, live Firestore subcollection attendee stream (`sessions/{id}/attendees`), timer extensions (`+1m` / `+3m`), manual roll mark, and formatted `.xlsx` export.
   - **HOD / Admin Portal**: Verified student roster by division (`SY-A`, `SY-B`, `SY-C`), permanent student removal, live attendance % & `<75%` defaulter tracking, and encrypted security controls.

4. **Security & Rate Limiting**:
   - Zero hardcoded passwords in frontend source or bundle.
   - PBKDF2-SHA256 salted password hashing (`100,000` iterations) for Gatekeeper and HOD credentials.
   - Sliding-window rate limiting (`localStorage` + Firestore `authRateLimits`) locking repeated failed password or PIN attempts.

---

## 🚀 How to Run Locally

1. **Prerequisites**: Node.js LTS installed.
2. **Install & Run**:
   ```bash
   cd client
   npm install
   npm run dev
   ```
3. Open **`http://localhost:3000`** in your browser.

---

## 🔐 First-Time Security Setup

- Open **Faculty & Department Admin Access** (`#admin`) on the login page.
- If no Master Gatekeeper Access Code is configured in Firestore yet, the portal prompts you to create and confirm one on first launch (stored hashed in Firestore `security/gatekeeper`).
- Each Department HOD registers their name and private password on first entry (stored hashed in Firestore `hodAccounts/{department}`).
