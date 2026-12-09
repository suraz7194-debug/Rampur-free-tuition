let selectedStudentPhoto = "";
let selectedEditPhoto = "";
let selectedHistoryStudentId = null;
let historyAttendanceMonth = null;   // "YYYY-MM" chosen in Student History; null/invalid = current local month

/* =====================================================
   SUPABASE
===================================================== */

const SUPABASE_URL = "https://gkbhqpikqnhmwqyeamwq.supabase.co";
const SUPABASE_KEY = "sb_publishable_jEydXwqKEqmdmlRPYLAQ9g_wMesM0Kh";

const supabaseClient = supabase.createClient(
    SUPABASE_URL,
    SUPABASE_KEY
);


/* =====================================================
   OWNER / TEACHER DETECTION (Finance access control)

   This is a UI/behavior convenience layer ONLY - it decides what
   THIS DEVICE shows and attempts (nav button, Finance section,
   Finance add/edit/delete, what gets pulled/pushed). It is NOT the
   real security boundary: Supabase Row Level Security on the
   "finance" table (using public.is_owner()) is, and stays, the
   authoritative layer. Even if this client-side check were wrong,
   tampered with, or bypassed entirely, a non-owner's actual
   Supabase requests still have to pass RLS to succeed or return
   data.

   Ownership is determined by a ROLE LOOKUP against the
   public.user_roles table (role = 'owner' or 'teacher'), not by
   comparing the signed-in user's id to any single hardcoded UID.
   This matches the database, which supports multiple simultaneous
   owners (the current seeded owner, and later a second owner
   account) via that same table - there is no "the one owner UID"
   concept on either side anymore.

   currentUserId/currentUserRole are populated from the real
   Supabase Auth session (signInWithPassword's response, or
   getSession()) and a live query against user_roles - never
   invented, never assumed. rftUserId/rftUserRole in localStorage
   are only a cache of those same values so the UI can restore its
   owner/teacher state instantly, including offline (see
   cacheUserId/cacheUserRole below) - neither is itself checked by
   anything on the server.
===================================================== */

let currentUserId = null;
let currentUserRole = null; // 'owner' | 'teacher' | null (no row / unknown)

function isOwner() {
    return currentUserRole === "owner";
}

function isTeacher() {
    return currentUserRole === "teacher";
}

function cacheUserId(id) {
    currentUserId = id || null;
    if (currentUserId) {
        localStorage.setItem("rftUserId", currentUserId);
    } else {
        localStorage.removeItem("rftUserId");
    }
}

function cacheUserRole(role) {
    currentUserRole = role || null;
    if (currentUserRole) {
        localStorage.setItem("rftUserRole", currentUserRole);
    } else {
        localStorage.removeItem("rftUserRole");
    }
}

/* Looks up the given Supabase Auth user's role from user_roles.
   Returns "owner", "teacher", null (authenticated but no role row
   - e.g. a not-yet-assigned future account, correctly treated as
   no special access), or undefined if the lookup itself couldn't
   be performed (offline, network error) - callers should keep
   whatever role was previously cached rather than treat undefined
   as "no role", since that would incorrectly demote someone on a
   transient failure. RLS on user_roles ("Users can view own role")
   already allows any authenticated user to read their own row, so
   this works identically for owners and teachers. */
async function fetchUserRole(userId) {
    if (!userId) return null;
    try {
        const { data, error } = await supabaseClient
            .from("user_roles")
            .select("role")
            .eq("user_id", userId)
            .maybeSingle();
        if (error) {
            console.warn("Could not fetch user role:", error);
            return undefined;
        }
        return data ? data.role : null;
    } catch (err) {
        console.warn("Could not fetch user role:", err);
        return undefined;
    }
}

/* Hides/shows the Finance nav button and Finance section based on
   isOwner(). Called once currentUserId is known (see initApp below).
   This is the UI half of Finance access control - see the owner
   checks inside the Finance functions themselves (addFinance,
   renderFinance, etc.) for the part that holds even if this UI step
   is somehow skipped or a Finance function is called directly. */
/* Hides/shows a nav button and, defensively, bounces the user off its
   section back to Dashboard if it's somehow left active for someone
   who shouldn't be there (e.g. stale UI state on a shared device).
   Shared by Finance and Backup below - same pattern, just parameterized
   by which button/section it applies to. */
function applyNavVisibility(navButtonId, sectionId, allowed) {
    let navButton = document.getElementById(navButtonId);
    if (navButton) navButton.style.display = allowed ? "" : "none";

    let section = document.getElementById(sectionId);
    if (section && !allowed && section.classList.contains("active")) {
        document.querySelectorAll(".section").forEach(s => s.classList.remove("active"));
        document.querySelectorAll("nav button").forEach(btn => btn.classList.remove("active"));

        let dashboard = document.getElementById("dashboard");
        if (dashboard) dashboard.classList.add("active");

        let dashboardBtn = document.querySelector("nav button[onclick^=\"showSection('dashboard'\"]");
        if (dashboardBtn) dashboardBtn.classList.add("active");
    }
}

function applyOwnerVisibility() {
    let owner = isOwner();

    // Finance - unchanged behavior from before, just now expressed
    // through the shared helper above.
    applyNavVisibility("financeNavButton", "fees", owner);

    // Backup/Restore (Stage 1 of the teacher permission fix) - same
    // pattern, applied to the Backup nav button/section. The Backup
    // section contains both Backup and Restore in one place, so hiding
    // this one button/section covers both, matching importData()'s and
    // exportData()'s own owner-only guards.
    applyNavVisibility("backupNavButton", "backup", owner);

    // Delete Exam button (Stage 1) - a static button, not part of a
    // per-item render loop like the student cards, so it's toggled
    // here rather than inline in a template.
    let deleteExamButton = document.getElementById("deleteExamButton");
    if (deleteExamButton) deleteExamButton.style.display = owner ? "" : "none";

    // Events & Notices: Owner can add/edit/delete, Teacher can only
    // view. Unlike Finance/Backup, the Events NAV BUTTON and SECTION
    // stay visible to everyone - only the Add/Edit form panel is
    // owner-only, toggled here the same way deleteExamButton is above.
    // (The per-card edit/delete ⋮ menu is gated separately, inline in
    // renderEvents(), since it depends on isOwner() per render, not
    // just at login/role-refresh time.)
    let eventFormPanel = document.getElementById("eventFormPanel");
    if (eventFormPanel) eventFormPanel.style.display = owner ? "" : "none";
}

/* =====================================================
   WEB PUSH NOTIFICATIONS (Stage 3 - client foundation only)

   This is ONLY the client-side plumbing: request permission, create
   a browser Push subscription, and store it in the existing
   "notification_subscriptions" Supabase table (added in Stage 2).
   No server-side scheduler exists yet, so nothing will actually be
   sent as a result of this - that is a later stage. Uses the same
   currentUserId/supabaseClient as the rest of the app; no separate
   auth mechanism.

   VAPID_PUBLIC_KEY is intentionally empty: no VAPID key pair has
   been generated for this project yet. Only the PUBLIC half of a
   VAPID key may ever go here - never the private key. Until a real
   key is configured, enablePushNotifications() still requests
   permission (so that part can be tested) but stops before calling
   pushManager.subscribe(), since subscribing requires a valid
   applicationServerKey.
===================================================== */

const VAPID_PUBLIC_KEY = "BO-xj4JzWHWuYfYfwRQB0mD0dUoPylT2vaoF5V-1Vxnp8yAj_Sq6I9VWgywZpHpdRIuZLCUNLCTKX3RHbQ-k_8g"; // PUBLIC key only. Private key lives in Supabase Edge Function secrets, never here.

function pushNotificationsSupported() {
    return ("Notification" in window) && ("serviceWorker" in navigator) && ("PushManager" in window);
}

// Converts a base64url VAPID public key (the format it's normally
// generated/shared in) into the Uint8Array pushManager.subscribe() needs.
function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

function setNotificationStatusText(text) {
    let el = document.getElementById("notificationStatusText");
    if (el) el.innerText = text;
}

/* Reflects the CURRENT state only (supported? permission? existing
   subscription?) - never itself prompts for permission. Safe to call
   on every app load/render. */
async function refreshNotificationUI() {
    let button = document.getElementById("notificationEnableButton");
    if (!button) return;

    if (!pushNotificationsSupported()) {
        button.style.display = "none";
        setNotificationStatusText("Notifications aren't supported on this browser/device.");
        return;
    }

    button.style.display = "";

    if (Notification.permission === "denied") {
        button.disabled = true;
        button.innerText = "🔔 Enable Notifications";
        setNotificationStatusText("Notifications are blocked in this browser's site settings.");
        return;
    }

    button.disabled = false;

    try {
        const registration = await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();

        if (existing) {
            button.innerText = "🔕 Disable Notifications";
            button.onclick = disablePushNotifications;
            setNotificationStatusText("Notifications are enabled on this device.");
        } else {
            button.innerText = "🔔 Enable Notifications";
            button.onclick = enablePushNotifications;
            setNotificationStatusText(
                VAPID_PUBLIC_KEY
                    ? "Notifications are off on this device."
                    : "Notifications aren't fully set up yet (server key pending)."
            );
        }
    } catch (err) {
        console.warn("Could not check existing push subscription:", err);
    }
}

/* Only ever called from the "Enable Notifications" button's onclick,
   i.e. an explicit user action - never automatically on page load. */
async function enablePushNotifications() {
    if (!pushNotificationsSupported()) {
        alert("Notifications aren't supported on this browser/device.");
        return;
    }

    if (!currentUserId) {
        alert("Please log in first.");
        return;
    }

    let permission;
    try {
        permission = await Notification.requestPermission();
    } catch (err) {
        console.error("Notification permission request failed:", err);
        setNotificationStatusText("Couldn't request notification permission.");
        return;
    }

    if (permission !== "granted") {
        setNotificationStatusText(
            permission === "denied"
                ? "Notifications are blocked in this browser's site settings."
                : "Notification permission was not granted."
        );
        return;
    }

    if (!VAPID_PUBLIC_KEY) {
        // Matches the project instruction: do not invent/store a VAPID
        // key here. A server-side VAPID key pair (public half placed in
        // VAPID_PUBLIC_KEY above) must exist before a real subscription
        // can be created - see the assistant's Stage 3 report.
        console.warn(
            "Push subscription skipped: no VAPID public key configured yet."
        );
        setNotificationStatusText(
            "Permission granted, but push isn't fully set up yet (server key pending)."
        );
        return;
    }

    try {
        const registration = await navigator.serviceWorker.ready;

        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
            });
        }

        await saveSubscriptionToSupabase(subscription);
        await refreshNotificationUI();
    } catch (err) {
        // Covers "offline during subscribe", "permission changed mid-flow",
        // etc. - fails gracefully, no retry loop.
        console.error("Push subscription failed:", err);
        setNotificationStatusText("Couldn't enable notifications right now. Try again when online.");
    }
}

async function disablePushNotifications() {
    try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();

        if (subscription) {
            await deactivateSubscriptionInSupabase(subscription.endpoint, currentUserId);
            await subscription.unsubscribe();
        }

        await refreshNotificationUI();
    } catch (err) {
        console.error("Failed to disable notifications:", err);
        setNotificationStatusText("Couldn't disable notifications right now.");
    }
}

/* Upserts on "endpoint" (unique in the DB - see Stage 2), so
   re-enabling on the same device/browser updates the existing row
   instead of creating a duplicate. RLS (Stage 2) already restricts
   this to rows where user_id = auth.uid(), so this can never write
   another user's subscription. */
async function saveSubscriptionToSupabase(subscription) {
    const json = subscription.toJSON();
    const row = {
        user_id: currentUserId,
        endpoint: json.endpoint,
        p256dh: json.keys ? json.keys.p256dh : null,
        auth: json.keys ? json.keys.auth : null,
        active: true,
        last_used_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
    };

    const { error } = await supabaseClient
        .from("notification_subscriptions")
        .upsert(row, { onConflict: "endpoint" });

    if (error) {
        console.error("Could not save push subscription to Supabase:", error);
        throw error;
    }
}

/* Marks a subscription inactive rather than deleting the row, and is
   scoped to both endpoint AND the given user id - RLS enforces the
   same restriction server-side regardless. */
async function deactivateSubscriptionInSupabase(endpoint, userId) {
    if (!endpoint || !userId) return;

    try {
        const { error } = await supabaseClient
            .from("notification_subscriptions")
            .update({ active: false, updated_at: new Date().toISOString() })
            .eq("endpoint", endpoint)
            .eq("user_id", userId);

        if (error) console.warn("Could not deactivate push subscription in Supabase:", error);
    } catch (err) {
        // Offline/network failure - best effort only, no retry loop.
        console.warn("Could not deactivate push subscription (offline?):", err);
    }
}

/* Best-effort, fire-and-forget: deactivates THIS device's subscription
   row for the user who is logging out, without unsubscribing the
   browser itself (so re-enabling after logging back in is instant).
   Never blocks logout and never throws. */
async function deactivateCurrentDeviceSubscriptionOnLogout(userId) {
    if (!userId || !("serviceWorker" in navigator)) return;
    try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (!registration) return;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) {
            await deactivateSubscriptionInSupabase(subscription.endpoint, userId);
        }
    } catch (err) {
        console.warn("Could not deactivate push subscription on logout:", err);
    }
}

/* ---------- LOCAL TEST NOTIFICATION (dev/testing only) ----------
   Shows a notification through the service worker WITHOUT sending a
   real Web Push message, and without writing anything to
   notification_logs/absence_alerts/events. This only proves that
   showNotification() and the service-worker registration work on
   THIS device - it is NOT a test of server-side delivery, and it is
   not wired to any button (console-only, so it can't clutter the
   production UI and is easy to remove later).

   Run from the browser console after granting permission:
     testLocalNotification()
===================================================== */
async function testLocalNotification() {
    if (!pushNotificationsSupported()) {
        console.warn("Notifications aren't supported on this browser/device.");
        return;
    }
    if (Notification.permission !== "granted") {
        console.warn("Grant notification permission first, then re-run testLocalNotification().");
        return;
    }
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification("🔔 Local test (not a real push)", {
        body: "This is a local service-worker test notification only - no server involved.",
        icon: "./icons/icon-192.png",
        badge: "./icons/icon-192.png",
        data: { url: "./" }
    });
}

/* =====================================================
   NOTIFICATION BELL (header shortcut)
   Only navigates: goes to the Dashboard through the existing
   showSection() if needed, then scrolls to the existing Notifications
   panel. It never requests permission, subscribes, or sends anything.
===================================================== */
function goToNotificationSettings() {
    const panel = document.getElementById("notificationPanel");
    const dashboard = document.getElementById("dashboard");
    if (!panel || !dashboard) return;

    if (!dashboard.classList.contains("active")) {
        const dashboardBtn = document.querySelector("nav button[onclick^=\"showSection('dashboard'\"]");
        if (dashboardBtn) showSection("dashboard", dashboardBtn);
    }

    panel.scrollIntoView({ behavior: "smooth", block: "start" });
    try { panel.focus({ preventScroll: true }); } catch (e) { /* focus is a nicety only */ }
}

/* =====================================================
   ADMIN LOGIN & SESSION (OFFLINE READY)

   Online: Supabase auth is the source of truth.
   Offline: passwords are never checked offline (there is
   nothing safe to check them against, and a password should
   not sit in the client bundle). Instead, once a device has
   logged in successfully online at least once, that fact -
   not the password - is remembered, so the same device can
   keep working offline afterwards. A brand-new device that
   has never been online cannot log in for the first time
   without connecting once.
===================================================== */

async function adminLogin() {
    const emailInput = document.getElementById("loginEmail");
    const passwordInput = document.getElementById("loginPassword");
    const message = document.getElementById("loginMessage");

    const email = emailInput ? emailInput.value.trim() : "";
    const password = passwordInput ? passwordInput.value.trim() : "";

    if (!email || !password) {
        if (message) message.innerText = "Please enter email and password.";
        return;
    }

    if (message) message.innerText = "Logging in...";

    if (navigator.onLine) {
        try {
            const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
            if (error) throw error;

            localStorage.setItem("adminLoggedIn", "true");
            const uid = data && data.user ? data.user.id : null;
            cacheUserId(uid);

            const role = await fetchUserRole(uid);
            cacheUserRole(role === undefined ? null : role);

            if (message) message.innerText = "";
            document.getElementById("loginScreen").style.display = "none";
            await initApp();
            return;
        } catch (err) {
            console.warn("Supabase login failed:", err.message);
            if (message) message.innerText = "Invalid email or password.";
            return;
        }
    }

    // Offline: only allow re-entry if this device has logged in successfully before.
    if (localStorage.getItem("adminLoggedIn") === "true") {
        // Restore the cached user id and role from the last successful
        // online login on this device - see cacheUserId()/cacheUserRole()'s
        // doc comments for why this is safe to trust for UI purposes
        // while offline.
        currentUserId = localStorage.getItem("rftUserId") || null;
        currentUserRole = localStorage.getItem("rftUserRole") || null;
        if (message) message.innerText = "";
        document.getElementById("loginScreen").style.display = "none";
        await initApp();
    } else {
        if (message) message.innerText = "No internet connection. Please connect once to log in for the first time.";
    }
}

async function adminLogout() {
    // Stage 8C: block logout while a Finance write made offline hasn't
    // synced yet. Finance is excluded from the generic IndexedDB pull
    // (see offline-core.js), so once this device logs out there is no
    // other session that can push a pending Finance outbox entry - RLS
    // correctly rejects it under any other account, and it would just
    // retry forever. Checked first, before anything below is touched, so
    // a blocked logout leaves the session completely untouched. Ordinary
    // pending entries for every other table are intentionally NOT
    // checked here; they're expected to survive a logout/login cycle.
    try {
        const pending = await RFT.getPendingOutbox();
        const pendingFinance = pending.filter(item => item.table === "finance");
        if (pendingFinance.length > 0) {
            alert(
                navigator.onLine
                    ? "You have unsynced Finance changes. Please sync while logged in as Owner before logging out. If a change keeps failing, open Sync details to see why and export a copy - exporting does not clear the queue, and logout stays blocked until the changes sync."
                    : "You have unsynced Finance changes and this device is offline. Logout is blocked until you reconnect and those changes sync."
            );
            return;
        }
    } catch (err) {
        // Couldn't check the outbox (e.g. IndexedDB unavailable) - fail
        // safe by allowing the existing logout behavior to proceed rather
        // than trapping the user in a session they can't exit.
        console.warn("Could not check for pending Finance outbox entries before logout:", err);
    }

    // Stage 8H-5b: this tab stops scheduling retries once logout is allowed
    // (queued, non-Finance changes are untouched and sync after the next login).
    cancelScheduledSync();
    closeSyncPanel();

    // Stage 10: the saved/in-memory absence alert list belongs to the signed-in user.
    // (memory is cleared synchronously; the saved copy's delete is waited for below, at most 2 s)
    const absenceLogoutClear = (typeof clearAbsenceAlertsOnLogout === "function") ? clearAbsenceAlertsOnLogout() : null;

    // Best-effort, non-blocking - see doc comment on the function itself.
    deactivateCurrentDeviceSubscriptionOnLogout(currentUserId);

    localStorage.removeItem("adminLoggedIn");
    currentUserId = null;
    localStorage.removeItem("rftUserId");
    currentUserRole = null;
    localStorage.removeItem("rftUserRole");

    if (navigator.onLine && supabaseClient.auth) {
        supabaseClient.auth.signOut();
    }

    // Finance-specific shared-device cleanup - see clearFinanceLocalData()
    // for exactly what this does and does not remove.
    clearFinanceLocalData();

    // Clear the stale "Logging in..." / error text and the password field
    // so the login screen comes back clean instead of showing leftover
    // state from the previous session.
    const message = document.getElementById("loginMessage");
    if (message) message.innerText = "";

    const passwordInput = document.getElementById("loginPassword");
    if (passwordInput) passwordInput.value = "";

    const loginScreen = document.getElementById("loginScreen");
    if (loginScreen) loginScreen.style.display = "flex";

    // Stage 10: bounded (2 s) wait for the saved alert copy's delete. Account isolation never depends on it.
    if (typeof absenceWaitForLogoutClear === "function") await absenceWaitForLogoutClear(absenceLogoutClear);
}

/* =====================================================
   FINANCE - LOGOUT / SHARED-DEVICE CLEANUP

   Wipes the local Finance IndexedDB store (the read-cache of
   records this device has pulled down) so a Finance-populated
   device doesn't leave that data sitting around for whoever logs
   in next. Deliberately does NOT touch pending (not-yet-synced)
   Finance outbox entries: those represent real unsaved edits, and
   silently discarding them on logout would be data loss, not a
   security fix. If a device that has unsynced Finance edits queued
   is then used to log in as someone else before those edits sync,
   that is a known, disclosed limitation of the shared-device/
   generic-outbox design (see the audit) - it is closed once
   Finance's Supabase RLS policy is locked down to the owner UID,
   which is an explicitly separate, not-yet-approved step.
   Does not touch students/groups/attendance/fees/exams/results
   data or their outbox entries in any way.
===================================================== */

async function clearFinanceLocalData() {
    try {
        await RFT.clearStore("finance");
    } catch (err) {
        console.warn("Could not clear local Finance store on logout:", err);
    }
    finance = [];
}

/* =====================================================
   CHECK ADMIN SESSION

   Runs immediately on script load. Always loads app data
   after confirming the session - this fixes the old bug
   where a returning (already logged-in) teacher saw a blank
   app because nothing ever loaded their data.
===================================================== */

async function checkAdminSession() {
    const isLoggedInLocally = localStorage.getItem("adminLoggedIn") === "true";

    if (isLoggedInLocally) {
        // Restore the cached user id/role first (works fully offline),
        // then best-effort refresh them from the real Supabase session
        // when possible. getSession() reads the locally cached, signed
        // session and does not require a network round trip, so this
        // still works offline - it just falls back to the cached values
        // above if it can't run for any reason. The role refresh only
        // overwrites the cache if the lookup actually succeeded (see
        // fetchUserRole's doc comment) - a transient failure here keeps
        // whatever was already cached rather than clearing it.
        currentUserId = localStorage.getItem("rftUserId") || null;
        currentUserRole = localStorage.getItem("rftUserRole") || null;
        try {
            const { data: { session } } = await supabaseClient.auth.getSession();
            if (session && session.user) {
                cacheUserId(session.user.id);
                const role = await fetchUserRole(session.user.id);
                if (role !== undefined) cacheUserRole(role);
            }
        } catch (err) {
            // Ignore - keep the cached id/role restored above.
        }

        const loginScreen = document.getElementById("loginScreen");
        if (loginScreen) loginScreen.style.display = "none";
        await initApp();
        return;
    }

    if (navigator.onLine) {
        try {
            const { data: { session } } = await supabaseClient.auth.getSession();
            if (session) {
                localStorage.setItem("adminLoggedIn", "true");
                const uid = session.user ? session.user.id : null;
                cacheUserId(uid);
                const role = await fetchUserRole(uid);
                cacheUserRole(role === undefined ? null : role);
                const loginScreen = document.getElementById("loginScreen");
                if (loginScreen) loginScreen.style.display = "none";
                await initApp();
            }
        } catch (err) {
            console.warn("Could not check online session:", err);
        }
    }
}

checkAdminSession();


/* =====================================================
   APP DATA (in-memory - mirrors what is in IndexedDB)
===================================================== */

let students = [];
let fees = [];
let finance = [];
let exams = [];
let results = {};        // { examId: { studentId: {id, english, nepali, math, science, total} } }
let groups = [];
let groupIds = {};       // name -> id
let attendance = {};     // { date: { studentId: status } }
let attendanceIds = {};  // { "date|studentId": id } - lets us upsert instead of duplicate-insert

let studentGroup = "A";
let attendanceGroup = "A";
let resultGroup = "A";

let events = [];
let editingEventId = null;
let eventsView = "upcoming"; // "upcoming" | "past"

/* ---------- row (Supabase/IndexedDB shape) <-> app shape ---------- */

function studentFromRow(row) {
    return {
        id: row.id,
        name: row.name,
        className: row.class,
        roll: row.roll,
        parent: row.parent,
        phone: row.phone,
        group: row.group,
        joined: row.date_joined,
        photo: row.photo || "",
        createdAt: row.created_at || null
    };
}
function studentToRow(s) {
    const row = {
        id: s.id,
        name: s.name,
        class: s.className,
        roll: s.roll,
        parent: s.parent,
        phone: s.phone,
        group: s.group,
        date_joined: s.joined,
        photo: s.photo || "",
        updated_at: new Date().toISOString()
    };
    if (s.createdAt) row.created_at = s.createdAt;
    return row;
}

function feeFromRow(row) {
    return { id: row.id, studentId: row.student_id, month: row.month, amount: Number(row.amount), paidDate: row.date };
}
function feeToRow(f) {
    return { id: f.id, student_id: f.studentId, month: f.month, amount: Number(f.amount), date: f.paidDate, updated_at: new Date().toISOString() };
}

/* ---------- EVENTS & NOTICES ----------
   Owner-only to add/edit/delete (see denyIfNotOwner calls in the Events
   functions further down); Teachers can view them - so unlike "finance",
   this table stays in the GENERIC RFT.TABLES list and goes through the
   normal offline-first load/outbox/sync path everyone else uses. */
function eventFromRow(row) {
    return {
        id: row.id,
        title: row.title,
        type: row.type || "Event",
        date: row.date,
        time: row.time || "",
        location: row.location || "",
        description: row.description || "",
        targetGroup: row.target_group || "",
        priority: row.priority || "Normal",
        createdBy: row.created_by || "",
        createdAt: row.created_at || null
    };
}
function eventToRow(e) {
    const row = {
        id: e.id,
        title: e.title,
        type: e.type || "Event",
        date: e.date,
        time: e.time || null,
        location: e.location || null,
        description: e.description || null,
        target_group: e.targetGroup || null,
        priority: e.priority || "Normal",
        created_by: e.createdBy || null,
        updated_at: new Date().toISOString()
    };
    if (e.createdAt) row.created_at = e.createdAt;
    return row;
}

/* ---------- FINANCIAL MANAGEMENT (NGO income / expense ledger) ----------
   A separate table/store from "fees" on purpose - the old per-student fee
   payments and the NGO's income/expense records mean different things and
   are never converted into one another. */
function financeFromRow(row) {
    return {
        id: row.id,
        type: row.type,                       // "income" | "expense"
        amount: Number(row.amount),
        date: row.date,                       // transaction date (YYYY-MM-DD)
        category: row.category,
        description: row.description || "",
        party: row.party || "",               // Received from / Paid to
        method: row.method || "",             // cash / bank transfer / digital payment / ...
        reference: row.reference || "",       // reference no. / transaction ID
        notes: row.notes || "",
        createdAt: row.created_at || null
    };
}
function financeToRow(f) {
    const row = {
        id: f.id,
        type: f.type,
        amount: Number(f.amount),
        date: f.date,
        category: f.category,
        description: f.description || "",
        party: f.party || "",
        method: f.method || "",
        reference: f.reference || "",
        notes: f.notes || "",
        updated_at: new Date().toISOString()
    };
    if (f.createdAt) row.created_at = f.createdAt;
    return row;
}

function examFromRow(row) {
    return { id: row.id, name: row.exam_name, date: row.date, createdAt: row.created_at || null };
}
function examToRow(e) {
    const row = { id: e.id, exam_name: e.name, date: e.date, updated_at: new Date().toISOString() };
    if (e.createdAt) row.created_at = e.createdAt;
    return row;
}

/* ---------- building the display caches from raw arrays ---------- */

/* Stage 8H-5a: does attendance row `a` beat row `b`? Mirrors the server
   trigger's ordering key (updated_at, then present over absent, then status
   text) so the screen shows what the server will keep. */
function attendanceRowWins(a, b) {
    const ta = Date.parse(a.updated_at);
    const tb = Date.parse(b.updated_at);
    const na = isNaN(ta) ? 0 : ta;
    const nb = isNaN(tb) ? 0 : tb;
    if (na !== nb) return na > nb;
    const pa = a.status === "present";
    const pb = b.status === "present";
    if (pa !== pb) return pa;
    return String(a.status) > String(b.status);
}

function rebuildAttendanceCache(rows) {
    attendance = {};
    attendanceIds = {};

    // Stage 8H-5a: if the local store holds more than one row for the same
    // student/date (e.g. a pending row with a different id next to the
    // server's canonical row), show the one the server would keep instead of
    // whichever happens to come last in IndexedDB key order. With exactly one
    // row per student/date this behaves exactly as before.
    const chosen = {};
    rows.forEach(row => {
        const key = row.date + "|" + row.student_id;
        if (!chosen[key] || attendanceRowWins(row, chosen[key])) chosen[key] = row;
    });

    Object.keys(chosen).forEach(key => {
        const row = chosen[key];
        if (!attendance[row.date]) attendance[row.date] = {};
        attendance[row.date][row.student_id] = row.status;
        attendanceIds[key] = row.id;
    });
}

function rebuildResultsCache(rows) {
    results = {};
    rows.forEach(row => {
        if (!results[row.exam_id]) results[row.exam_id] = {};
        results[row.exam_id][row.student_id] = {
            id: row.id,
            english: Number(row.english || 0),
            nepali: Number(row.nepali || 0),
            math: Number(row.maths || 0),
            science: Number(row.science || 0),
            total: Number(row.total || 0),
            createdAt: row.created_at || null
        };
    });
}

function rebuildGroupsCache(rows) {
    let sorted = rows.slice().sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));

    groupIds = {};
    let names = sorted.map(row => String(row.name).trim()).filter(Boolean);
    sorted.forEach(row => { groupIds[String(row.name).trim()] = row.id; });

    if (names.length === 0) {
        names = ["A"];
    }

    groups = sortGroupsPreferred(names);

    studentGroup = groups.includes(studentGroup) ? studentGroup : groups[0];
    attendanceGroup = groups.includes(attendanceGroup) ? attendanceGroup : groups[0];
    resultGroup = groups.includes(resultGroup) ? resultGroup : groups[0];
}

/* =====================================================
   GROUP DISPLAY ORDER (used everywhere groups are listed -
   Students tabs, Attendance/Results group buttons, and the
   dashboard cards)

   Groups A, B and C are the app's original defaults, so they
   always appear first (in that order) if they exist. Any other
   group - however many get added - appears afterward, in the
   order it was created.
===================================================== */

function sortGroupsPreferred(names) {
    let preferred = ["A", "B", "C"].filter(name => names.includes(name));
    let rest = names.filter(name => !preferred.includes(name));
    return preferred.concat(rest);
}

/* =====================================================
   RECONCILE ORPHAN GROUPS

   students.group is a plain text field, not a foreign key, so
   it's possible for a student to carry a group name (e.g. from
   an older/imported record, or one created on another device in
   a race with the groups table) that has no matching row in the
   groups table. When that happens, that name never showed up as
   a tab/button anywhere driven by the groups list - the student
   was still there, but their group was effectively invisible.

   This self-heals it: any group name actually in use by a
   student that isn't already a real group gets a proper row
   created for it (locally + queued to Supabase), so it becomes a
   normal, fully-functional group from then on.
===================================================== */

async function reconcileOrphanGroups() {
    let changed = false;

    let usedNames = new Set(
        students.map(s => s.group).filter(Boolean)
    );

    for (const name of usedNames) {
        if (!groupIds[name]) {
            const id = RFT.newId();
            const row = { id, name, created_at: new Date().toISOString() };

            await RFT.put("groups", row);
            await RFT.enqueue("groups", "upsert", row);

            groups.push(name);
            groupIds[name] = id;

            changed = true;
        }
    }

    if (changed) {
        groups = sortGroupsPreferred(groups);
    }

    return changed;
}

/* =====================================================
   LOAD ALL DATA FROM LOCAL INDEXEDDB
   Always works, online or offline, and is fast because it
   never waits on the network.
===================================================== */

async function loadAllFromLocal() {
    // Stage 10 (F1): read the attendance-pull stamp BEFORE the attendance rows, so any stamp seen here was
    // written after its pull had stored the attendance and the rows read below include that pull. Bounded
    // (never hangs loading) and never throws; unreadable = null = freshness unproven.
    const absenceStampAtLoad = (typeof absenceReadAttendancePullStamp === "function") ? await absenceReadAttendancePullStamp() : null;
    const [studentRows, feeRows, examRows, groupRows, attendanceRows, resultRows, financeRows, eventRows] = await Promise.all([
        RFT.getAll("students"),
        RFT.getAll("fees"),
        RFT.getAll("exams"),
        RFT.getAll("groups"),
        RFT.getAll("attendance"),
        RFT.getAll("results"),
        RFT.getAll("finance"),
        RFT.getAll("events")
    ]);

    students = studentRows.map(studentFromRow)
        .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    fees = feeRows.map(feeFromRow)
        .sort((a, b) => String(a.paidDate || "").localeCompare(String(b.paidDate || "")));

    exams = examRows.map(examFromRow)
        .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));

    finance = financeRows.map(financeFromRow)
        .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));

    events = eventRows.map(eventFromRow);

    rebuildGroupsCache(groupRows);
    rebuildAttendanceCache(attendanceRows);
    // Stage 10 (F1): remember which attendance pull these rows were loaded after.
    if (typeof absenceNoteAttendanceLoaded === "function") absenceNoteAttendanceLoaded(absenceStampAtLoad);
    rebuildResultsCache(resultRows);
}

/* =====================================================
   PULL FRESH DATA FROM SUPABASE INTO INDEXEDDB
   (download direction of sync - this is how one teacher's
   device sees another teacher's changes)
===================================================== */

/* =====================================================
   PULL FRESH DATA FROM SUPABASE INTO INDEXEDDB
   (download direction of sync - this is how one teacher's
   device sees another teacher's changes)

   Careful about two things a naive "clear + refill" would get
   wrong:
   - A record with a pending (not-yet-synced) outbox change must
     NOT be overwritten by a stale server copy - the local
     pending version stays until it actually syncs up.
   - A row that no longer exists on the server (someone else
     deleted it) and has no pending local change should be
     removed locally too, so deletions propagate correctly.

   Returns true only if every table pulled successfully, so a
   partial failure can be told apart from a full sync.
===================================================== */

/* Stage 8H-5a (attendance only): the server keeps ONE row per student/date
   and its id is canonical. A device can hold a pending local edit under a
   different random id (L) for a pair the server already has as C. This moves
   such pending edits onto C - same status, same original updated_at, still
   pending, local row and outbox item changed together in one transaction -
   so the local store ends up with one row per pair and the server copy can no
   longer sit next to (or overwrite) the pending edit. Nothing is ever dropped:
   distinct pending edits that end up sharing C are all kept (the server's
   ordering rule picks the winner when they are sent).
   Returns the set of pending attendance record ids AFTER reconciliation,
   read fresh so edits queued while the pull request was in flight count. */
async function reconcileAttendanceWithServer(serverRows) {
    const canonicalByPair = new Map();
    serverRows.forEach(r => canonicalByPair.set(r.student_id + "|" + r.date, r));

    if (typeof RFT.rekeyPendingRecord === "function") {
        const pending = await RFT.getPendingOutbox();
        for (const item of pending) {
            if (item.table !== "attendance" || item.action !== "upsert") continue;
            if (!item.record || !item.record.id) continue;
            const canonical = canonicalByPair.get(item.record.student_id + "|" + item.record.date);
            if (!canonical || canonical.id === item.record.id) continue;
            try {
                await RFT.rekeyPendingRecord(
                    "attendance", item.localId, item.record.id, canonical.id,
                    { preferExisting: (moved, current) => !attendanceRowWins(moved, current) }
                );
            } catch (err) {
                // Leave the item exactly as it was; the display rule in
                // rebuildAttendanceCache still shows a single value.
                console.error("Could not reconcile pending attendance with the canonical id:", err);
            }
        }
    }

    const pendingIds = new Set();
    const owners = {};
    (await RFT.getPendingOutbox()).forEach(item => {
        if (!item.record || !item.record.id) return;
        if (item.table !== "attendance") return;
        pendingIds.add(item.record.id);
        if (item.action === "upsert") owners[item.record.id] = (owners[item.record.id] || 0) + 1;
    });
    Object.keys(owners).forEach(id => {
        if (owners[id] > 1) {
            console.warn("Attendance " + id + " has " + owners[id] +
                " distinct pending edits; all are kept and the server's ordering rule decides.");
        }
    });
    return pendingIds;
}

async function pullAllFromSupabase() {
    let allOk = true;

    const pendingOutbox = await RFT.getPendingOutbox();
    const pendingIdsByTable = {};
    pendingOutbox.forEach(item => {
        if (!item.record || !item.record.id) return;
        if (!pendingIdsByTable[item.table]) pendingIdsByTable[item.table] = new Set();
        pendingIdsByTable[item.table].add(item.record.id);
    });

    for (const table of RFT.TABLES) {
        let data, error;

        // Stage 10 (F1): when did THIS attendance snapshot START? (monotonic stamp, taken before the request;
        // recorded below only after the attendance rows are stored). Additive: changes nothing else here.
        const absenceAttendanceStamp = (table === "attendance" && typeof absenceMakeStamp === "function") ? absenceMakeStamp() : null;

        try {
            const res = await RFT.withAbortableTimeout(
                supabaseClient.from(table).select("*"),
                20000,
                `Pull ${table}`
            );
            data = res.data;
            error = res.error;
        } catch (err) {
            error = err;
        }

        if (error) {
            console.error(`Could not pull ${table} from Supabase:`, error);
            allOk = false;
            continue; // keep whatever is already cached locally for this table
        }

        let pendingIds = pendingIdsByTable[table] || new Set();
        const serverRows = data || [];

        // Stage 8H-5a: attendance only - adopt the server's canonical ids for
        // pending edits and refresh the pending set (see above).
        if (table === "attendance") {
            pendingIds = await reconcileAttendanceWithServer(serverRows);
        }

        const serverIds = new Set(serverRows.map(r => r.id));

        // Rows still waiting to sync up keep their local version - don't
        // let a stale server copy clobber an edit that hasn't left yet.
        const rowsToStore = serverRows.filter(r => !pendingIds.has(r.id));

        // A row that's gone from the server, and that we have no pending
        // local change for, was deleted by someone else - remove it here too.
        const localRows = await RFT.getAll(table);
        for (const row of localRows) {
            if (!pendingIds.has(row.id) && !serverIds.has(row.id)) {
                await RFT.remove(table, row.id);
            }
        }

        await RFT.putMany(table, rowsToStore);

        if (absenceAttendanceStamp && typeof absenceRecordAttendancePull === "function") {
            await absenceRecordAttendancePull(absenceAttendanceStamp);   // never throws
        }
    }

    if (allOk) {
        await RFT.setMeta("lastSyncedAt", Date.now());
    }

    return allOk;
}

/* =====================================================
   FINANCE - ISOLATED PULL (owner-only)

   Deliberately separate from pullAllFromSupabase() above, and NOT
   driven by RFT.TABLES (see offline-core.js) - Finance must never be
   downloaded onto a non-owner device. Mirrors the same safe-merge
   logic (respect pending outbox, remove server-deleted rows) as
   pullAllFromSupabase(), scoped to just the "finance" table, and
   only ever does anything when isOwner() is true. For a non-owner
   session this is a harmless no-op - it does not even make a
   network request.
===================================================== */

async function pullFinanceFromSupabase() {
    if (!isOwner()) return true; // nothing to do for a non-owner - not an error

    const table = "finance";
    let data, error;

    try {
        const res = await RFT.withAbortableTimeout(
            supabaseClient.from(table).select("*"),
            20000,
            "Pull finance"
        );
        data = res.data;
        error = res.error;
    } catch (err) {
        error = err;
    }

    if (error) {
        console.error("Could not pull finance from Supabase:", error);
        return false;
    }

    const pendingOutbox = await RFT.getPendingOutbox();
    const pendingIds = new Set(
        pendingOutbox
            .filter(i => i.table === table && i.record && i.record.id)
            .map(i => i.record.id)
    );

    const serverRows = data || [];
    const serverIds = new Set(serverRows.map(r => r.id));

    const rowsToStore = serverRows.filter(r => !pendingIds.has(r.id));

    const localRows = await RFT.getAll(table);
    for (const row of localRows) {
        if (!pendingIds.has(row.id) && !serverIds.has(row.id)) {
            await RFT.remove(table, row.id);
        }
    }

    await RFT.putMany(table, rowsToStore);
    return true;
}

/* =====================================================
   OUTBOX HYGIENE
   Cancels queued upserts for child records that no longer
   have anywhere to go (their parent student/exam was deleted
   locally before the child record ever finished syncing).
===================================================== */

async function purgeOutboxFor(table, predicate) {
    const pending = await RFT.getPendingOutbox();
    for (const item of pending) {
        if (item.table !== table || item.action !== "upsert") continue;
        if (predicate(item.record || {})) {
            await RFT.removeFromOutbox(item.localId);
        }
    }
}

/* =====================================================
   APP INITIALIZATION (single entry point)

   1. Always load from IndexedDB first, so the UI shows data
      immediately - online or offline.
   2. If online, sync in the background: push pending outbox
      changes, then pull fresh shared data, then refresh the
      screen. Never blocks the initial render on the network.
===================================================== */

let appEventsBound = false;

async function initApp() {
    await RFT.openDB();
    await loadAllFromLocal();
    await reconcileOrphanGroups();
    applyOwnerVisibility();
    renderAll();

    // Reflects current permission/subscription state only - never
    // itself prompts for notification permission.
    refreshNotificationUI();

    if (!appEventsBound) {
        appEventsBound = true;
        // Stage 8H-5b: every automatic trigger says where it came from, so only
        // the "Sync now" button / details panel count as manual.
        window.addEventListener("online", () => { updateConnectionBadge(); syncNow({ source: "online" }); });
        window.addEventListener("offline", updateConnectionBadge);
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") maybeSyncOnWake("visibility");
        });
        window.addEventListener("pagehide", cancelScheduledSync);
        window.addEventListener("pageshow", e => { if (e && e.persisted) maybeSyncOnWake("visibility"); });
    }
    updateConnectionBadge();
    updateSyncBadge();
    installSyncPanelEntry();

    if (navigator.onLine) {
        syncNow({ source: "startup" });
    }
}

/* ===== Stage 8H-5b BEGIN: retry scheduling, orphan checks, sync details ===== */

let lastSyncFailed = false;
let syncRerunRequested = false;     // a mutation / manual request arrived while a pass was running
let syncFollowUpStreak = 0;         // consecutive follow-up passes (spaces them out; no tight loops)
let syncTimerId = null;             // the ONE managed retry timer of this tab
let syncTimerAt = 0;
const SYNC_FOLLOWUP_DELAYS_MS = [1000, 15000, 60000, 300000];
const SYNC_TIMER_MAX_MS = 16 * 60 * 1000;

/* Limitations (documented, not solved here): the "syncing" guard and this timer
   are per tab - there is no Web Locks / cross-tab mutual exclusion, so two open
   tabs can both send (safe: upserts are idempotent and removal is conditional),
   and tabs still running older code ignore retry delays and still drop nothing
   new but also do not honour the issue flags. Nothing retries while the app is
   closed (no Background Sync). */

function retryEngineAvailable() {
    return typeof RFT.recordOutboxFailure === "function" &&
        typeof RFT.getOutboxSummary === "function" &&
        typeof RFT.getOutboxIssues === "function";
}

function cancelScheduledSync() {
    if (syncTimerId !== null) clearTimeout(syncTimerId);
    syncTimerId = null;
    syncTimerAt = 0;
}

// Replaces any pending timer (there is never more than one).
function scheduleSyncAt(ts) {
    const target = Number(ts);
    if (!isFinite(target)) return;
    const now = Date.now();
    const delay = Math.min(Math.max(target - now, 1000), SYNC_TIMER_MAX_MS);
    cancelScheduledSync();
    syncTimerAt = now + delay;
    syncTimerId = setTimeout(() => {
        syncTimerId = null;
        syncTimerAt = 0;
        syncNow({ source: "timer" });
    }, delay);
}

// Decide when the next pass should run after one finished: a follow-up for a
// newer edit / retained item (spaced out if it keeps happening), the breaker's
// retry-after, and the earliest backoff of any delayed item.
async function scheduleAfterPass(result) {
    if (!retryEngineAvailable()) return;
    try {
        // Read the queue as it is NOW (after the pass), not as the pass saw it.
        const summary = await RFT.getOutboxSummary();
        const now = Date.now();
        let wantAt = null;
        const want = t => { if (wantAt === null || t < wantAt) wantAt = t; };

        // Stage 8H-5b D1: work that became due while this pass was running
        // (its timer, if any, fired into the "already-syncing" guard and did
        // nothing) must still get another automatic attempt. "Due" only means
        // eligible - it is not assumed sent. A pass that stopped on repeated
        // network failures is excluded: its own retry-after paces the next try.
        // An attempted failure gets a fresh future delay, so it is not due again;
        // anything that stays due anyway rides the growing follow-up spacing
        // below instead of looping.
        const dueNow = !!(summary && summary.sendableDue > 0) && !(result && result.aborted);

        if (syncRerunRequested || (result && result.retained > 0) || dueNow) {
            syncRerunRequested = false;
            want(now + SYNC_FOLLOWUP_DELAYS_MS[Math.min(syncFollowUpStreak, SYNC_FOLLOWUP_DELAYS_MS.length - 1)]);
            syncFollowUpStreak++;
        } else {
            syncFollowUpStreak = 0;
        }
        if (result && result.aborted) want(now + (result.retryAfterMs || 15000));

        if (summary && summary.nextDueAt) want(summary.nextDueAt);

        if (wantAt !== null) scheduleSyncAt(wantAt);
        else cancelScheduledSync();
    } catch (err) {
        console.warn("Could not schedule the next sync:", err);
    }
}

// Tab became visible / page restored: sync only if something is actually due,
// otherwise just re-arm the timer.
async function maybeSyncOnWake(source) {
    if (!retryEngineAvailable() || !navigator.onLine) return;
    try {
        const s = await RFT.getOutboxSummary();
        if (s.sendableDue > 0) { syncNow({ source }); return; }
        if (s.nextDueAt) scheduleSyncAt(s.nextDueAt);
    } catch (err) { /* ignore */ }
}

/* ---- Orphaned attendance: confirm the parent student with a POINT query ----
   A bulk pull is never used as proof (it can be truncated, partial or empty).
   "absent" needs: a signed-in session, a successful point query that returns
   no row, AND a positive control showing this account can read students at all
   (so an RLS-filtered or signed-out read cannot look like "deleted"). Anything
   else is "unverified". Attendance only: its student_id foreign key is the one
   that was verified in earlier audits; fees/results are not assumed. */
async function verifyAttendanceParent(item) {
    const studentId = item && item.record ? item.record.student_id : null;
    if (!studentId) return "unverified";
    try {
        const sess = await RFT.withTimeout(supabaseClient.auth.getSession(), 8000, "Session check");
        const session = sess && sess.data ? sess.data.session : null;
        if (!session || !session.access_token) return "unverified";

        const point = await RFT.withAbortableTimeout(
            supabaseClient.from("students").select("id").eq("id", studentId).limit(1), 15000, "Parent check");
        if (!point || point.error) return "unverified";
        if (Array.isArray(point.data) && point.data.length > 0) return "exists";

        const control = await RFT.withAbortableTimeout(
            supabaseClient.from("students").select("id").limit(1), 15000, "Parent check control");
        if (!control || control.error || !Array.isArray(control.data) || control.data.length === 0) return "unverified";
        return "absent";
    } catch (err) {
        return "unverified";
    }
}

const parentCheckedAt = new Map();

async function verifyOrphanCandidates() {
    if (!retryEngineAvailable()) return;
    let candidates = [];
    try {
        candidates = (await RFT.getPendingOutbox()).filter(i =>
            i.table === "attendance" && i.action === "upsert" && i.issue === "parent-unverified");
    } catch (err) { return; }

    let checked = 0;
    for (const item of candidates) {
        if (checked >= 10) break;
        if (Date.now() - (parentCheckedAt.get(item.localId) || 0) < 60000) continue;
        parentCheckedAt.set(item.localId, Date.now());
        checked++;

        const verdict = await verifyAttendanceParent(item);
        try {
            if (verdict === "absent") {
                await RFT.markOutboxIssue(item.localId, item, "parent-missing",
                    "The student record was not found on the server (verified). Your change is kept, not sent.");
            } else if (verdict === "exists") {
                await RFT.markOutboxIssue(item.localId, item, "rejected",
                    "The server rejected this change although the student exists. Kept for review.");
            }
            // "unverified": leave the item exactly as it is.
        } catch (err) { console.warn("Could not update orphan check result:", err); }
    }
}

// Decides, per queued item, whether a pass may send it. A verified-missing
// parent is only re-sent after a manual retry that re-checks the parent first.
async function syncGate(item, ctx) {
    if (item.issue === "parent-missing") {
        if (!ctx || !ctx.force) return "skip";
        const verdict = await verifyAttendanceParent(item);
        if (verdict !== "exists") return "skip";
        try { await RFT.clearOutboxIssue(item.localId, item, { resetBackoff: true }); } catch (err) { return "skip"; }
        return "send";
    }
    return "send";
}

/* ---- The sync itself ----
   source: "manual" (the Sync now button calls syncNow() with no arguments),
   "panel", "startup", "mutation", "online", "timer", "visibility".
   Only manual/panel ignore retry delays; "online" additionally lets items whose
   last failure was network/timeout go. */
async function syncNow(options) {
    const source = options && typeof options === "object" && typeof options.source === "string"
        ? options.source : "manual";
    const isManual = source === "manual" || source === "panel";

    if (!navigator.onLine) {
        updateSyncBadge();
        return;
    }

    updateSyncBadge("🔄 Syncing...");

    let ok = true;
    let pushResult = null;

    try {
        if (retryEngineAvailable()) {
            pushResult = await RFT.processOutbox(supabaseClient, {
                respectBackoff: true,
                force: isManual,
                bypassClasses: source === "online" ? ["network", "timeout"] : [],
                gate: syncGate
            });
        } else {
            pushResult = await RFT.processOutbox(supabaseClient);
        }

        if (pushResult && pushResult.reason === "already-syncing") {
            // Another sync is already in flight - let it finish and
            // reflect its outcome instead of racing it. A new edit or a
            // manual request asks that pass for exactly one follow-up.
            if (source === "mutation" || isManual) syncRerunRequested = true;
            updateSyncBadge();
            return;
        }

        if (pushResult && pushResult.failed > 0) ok = false;

        await verifyOrphanCandidates();

        // Best-effort role refresh - picks up a role change (e.g. an
        // owner promoting/demoting someone) without requiring the
        // affected device to log out and back in. Only overwrites the
        // cache if the lookup actually succeeded (see fetchUserRole's
        // doc comment), so a transient failure here can't look like a
        // demotion.
        if (currentUserId) {
            const role = await fetchUserRole(currentUserId);
            if (role !== undefined) cacheUserRole(role);
        }

        const pullOk = await pullAllFromSupabase();
        if (!pullOk) ok = false;

        // Finance is intentionally isolated from the generic pull above -
        // see pullFinanceFromSupabase()'s doc comment. This is a no-op
        // for a non-owner session.
        const financeOk = await pullFinanceFromSupabase();
        if (!financeOk) ok = false;

        await loadAllFromLocal();
        await reconcileOrphanGroups();
        applyOwnerVisibility();
        renderAll();
    } catch (err) {
        console.error("Sync failed:", err);
        ok = false;
    }

    lastSyncFailed = !ok;
    await scheduleAfterPass(pushResult);
    updateSyncBadge();
}

function formatClock(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
    catch (err) { return ""; }
}

async function updateSyncBadge(overrideText) {
    const el = document.getElementById("syncBadge");
    if (!el) return;

    if (overrideText) {
        el.textContent = overrideText;
        return;
    }

    const pending = await RFT.outboxCount();

    let summary = null;
    if (retryEngineAvailable()) {
        try { summary = await RFT.getOutboxSummary(); } catch (err) { summary = null; }
    }

    if (!navigator.onLine) {
        el.textContent = pending > 0 ? ("📴 Offline — " + pending + " pending") : "📴 Offline";
        return;
    }

    if (summary && summary.attention > 0) {
        el.textContent = "⚠️ " + summary.attention + " need attention — tap for details" +
            (pending > 0 ? (" (" + pending + " pending)") : "");
        return;
    }

    if (lastSyncFailed) {
        // Only promise a retry when one is really scheduled.
        const when = syncTimerId !== null ? (" — retry at " + formatClock(syncTimerAt)) : " — press Sync now";
        el.textContent = "⚠️ Sync failed" + when + (pending > 0 ? (" (" + pending + " pending)") : "");
        return;
    }

    if (summary && summary.deferred > 0 && summary.sendableDue === 0 && summary.nextDueAt) {
        el.textContent = "⏳ " + summary.deferred + " waiting — next retry at " + formatClock(summary.nextDueAt);
        return;
    }

    el.textContent = pending > 0 ? ("⏳ " + pending + " change(s) waiting to sync") : "✅ All changes synced";
}

/* ---- Sync details panel (built here; no HTML/CSS edits) ----
   View, Retry and Export only. There is deliberately NO discard, clear or
   dismiss action: nothing in this panel removes or alters a queued change. */

const SYNC_ISSUE_TEXT = {
    "unknown-action": "Unknown kind of change. It is kept and never sent.",
    "delete-unconfirmed": "The server did not confirm this delete (the record may already be gone, or this account may not be allowed to delete it). It stays queued.",
    "parent-unverified": "The server rejected this change because a related student is missing, but that could not be verified yet. It stays queued.",
    "parent-missing": "The related student was not found on the server (verified). Your change is kept and not sent; Retry re-checks.",
    "rejected": "The server rejected this change (invalid or conflicting data). It stays queued.",
    "auth-or-permission": "A sign-in or permission problem is blocking this change. It stays queued."
};
const SYNC_CLASS_TEXT = {
    "network": "No connection to the server.",
    "timeout": "The server did not answer in time.",
    "rate-limit": "The server asked us to slow down.",
    "server": "Temporary server problem.",
    "waiting-for-parent": "Waiting for a related record to sync first.",
    "unexpected": "Unexpected problem."
};
const SYNC_TABLE_LABEL = {
    students: "Student", attendance: "Attendance", fees: "Fee", exams: "Exam",
    results: "Result", groups: "Group", events: "Event", finance: "Finance"
};

function describeSyncItem(i) {
    const label = SYNC_TABLE_LABEL[i.table] || String(i.table || "Item");
    const what = label + (i.action === "delete" ? " delete" : i.action === "upsert" ? " change" : " operation");
    let reason;
    if (i.lastErrorClass === "auth-or-permission" || i.issue === "auth-or-permission") {
        if (i.lastErrorSub === "sign-in-required") reason = "Sign-in required: please sign in again. It stays queued.";
        else if (i.lastErrorSub === "permission-denied") reason = "Permission denied for this account. It stays queued.";
        else reason = SYNC_ISSUE_TEXT["auth-or-permission"];
    } else if (i.issue && SYNC_ISSUE_TEXT[i.issue]) {
        reason = SYNC_ISSUE_TEXT[i.issue];
    } else {
        reason = SYNC_CLASS_TEXT[i.lastErrorClass] || "Waiting to sync.";
    }
    if (i.issueDetail) reason += " " + i.issueDetail;
    return { what, reason };
}

function closeSyncPanel() {
    const p = document.getElementById("syncIssuesPanel");
    if (p) p.remove();
}

async function exportQueuedChanges() {
    if (typeof RFT.exportPendingOutbox !== "function") return;
    const snapshot = await RFT.exportPendingOutbox();   // read-only
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const a = document.createElement("a");
    a.href = url;
    a.download = "rampur-unsynced-changes-" + stamp + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function renderSyncPanel() {
    const panel = document.getElementById("syncIssuesPanel");
    if (!panel) return;
    while (panel.firstChild) panel.removeChild(panel.firstChild);

    const add = (tag, text, css) => {
        const e = document.createElement(tag);
        if (text !== undefined) e.textContent = text;
        if (css) e.style.cssText = css;
        panel.appendChild(e);
        return e;
    };

    add("h3", "Sync details", "margin:0 0 6px 0;");

    let summary = { pending: 0, deferred: 0, attention: 0, sendableDue: 0, nextDueAt: null };
    let items = [];
    try {
        summary = await RFT.getOutboxSummary();
        items = await RFT.getOutboxIssues();
    } catch (err) {
        add("p", "Could not read the sync queue.", "margin:4px 0;");
    }

    add("p", "Pending: " + summary.pending + "  ·  Waiting for retry: " + summary.deferred +
        "  ·  Need attention: " + summary.attention, "margin:4px 0;font-weight:600;");
    add("p", "Nothing here is ever deleted automatically. Export keeps a copy of every queued change " +
        "(it contains the records themselves, so store the file safely).", "margin:4px 0;font-size:0.85em;opacity:0.8;");

    if (items.length === 0) {
        add("p", "No blocked or delayed changes.", "margin:8px 0;");
    }
    items.forEach(i => {
        const d = describeSyncItem(i);
        const box = add("div", undefined, "border-top:1px solid #ddd;padding:6px 0;");
        const line1 = document.createElement("div");
        line1.style.cssText = "font-weight:600;";
        line1.textContent = d.what;
        box.appendChild(line1);
        const line2 = document.createElement("div");
        line2.textContent = d.reason;
        box.appendChild(line2);
        const meta = [];
        if (i.attempts) meta.push("attempts: " + i.attempts);
        if (i.lastErrorCode) meta.push("code " + i.lastErrorCode);
        if (i.lastHttpStatus) meta.push("HTTP " + i.lastHttpStatus);
        if (i.issueSince) meta.push("since " + formatClock(i.issueSince));
        if (!i.due && i.nextAttemptAt) meta.push("next retry " + formatClock(i.nextAttemptAt));
        if (meta.length) {
            const line3 = document.createElement("div");
            line3.style.cssText = "font-size:0.8em;opacity:0.7;";
            line3.textContent = meta.join(" · ");
            box.appendChild(line3);
        }
    });

    const row = add("div", undefined, "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;");
    const mkBtn = (text, onClick) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = text;
        b.style.cssText = "padding:6px 12px;border-radius:8px;border:1px solid #888;background:#f3f3f3;color:#111;cursor:pointer;";
        b.onclick = onClick;
        row.appendChild(b);
        return b;
    };
    mkBtn("🔄 Retry now", async () => { await syncNow({ source: "panel" }); renderSyncPanel(); });
    mkBtn("⬇️ Export unsynced changes", async () => {
        try { await exportQueuedChanges(); } catch (err) { console.error("Export failed:", err); alert("Could not export the queued changes."); }
    });
    mkBtn("Close", closeSyncPanel);
}

function toggleSyncPanel() {
    if (!retryEngineAvailable()) return;
    if (document.getElementById("syncIssuesPanel")) { closeSyncPanel(); return; }
    const panel = document.createElement("div");
    panel.id = "syncIssuesPanel";
    panel.style.cssText = "position:fixed;top:8px;left:8px;right:8px;max-width:560px;margin:0 auto;" +
        "max-height:80vh;overflow:auto;background:#fff;color:#111;border-radius:12px;padding:14px;" +
        "box-shadow:0 8px 30px rgba(0,0,0,0.35);z-index:99999;font-size:0.9rem;";
    document.body.appendChild(panel);
    renderSyncPanel();
}

let syncPanelEntryInstalled = false;
function installSyncPanelEntry() {
    if (syncPanelEntryInstalled || !retryEngineAvailable()) return;
    const badge = document.getElementById("syncBadge");
    if (!badge) return;
    syncPanelEntryInstalled = true;
    badge.style.cursor = "pointer";
    badge.title = "Sync details";
    badge.onclick = toggleSyncPanel;
    const bar = badge.parentElement;
    if (bar) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sync-now-button";
        btn.textContent = "📋 Sync details";
        btn.onclick = toggleSyncPanel;
        bar.appendChild(btn);
    }
}

/* ===== Stage 8H-5b END ===== */

function updateConnectionBadge() {
    const el = document.getElementById("connectionBadge");
    if (!el) return;
    el.textContent = navigator.onLine ? "🟢 Online" : "🔴 Offline";
    el.className = navigator.onLine ? "connection-badge online" : "connection-badge offline";
}

/* =====================================================
   NAVIGATION
===================================================== */

function saveAll() {
    // Every mutation writes to IndexedDB and the outbox immediately (see
    // each add/edit/delete function). This just opportunistically pushes
    // those changes to Supabase right away when online, instead of
    // waiting for the next scheduled sync.
    if (navigator.onLine) {
        syncNow({ source: "mutation" });
    } else {
        updateSyncBadge();
    }
}


/* =====================================================
   NAVIGATION
===================================================== */

function showSection(id,button){

    document.querySelectorAll(".section")
    .forEach(section=>{
        section.classList.remove("active");
    });

    document.getElementById(id)
    .classList.add("active");


    document.querySelectorAll("nav button")
    .forEach(btn=>{
        btn.classList.remove("active");
    });

    button.classList.add("active");


    renderAll();

    // STAGE 7D: fetch/refresh absence alerts only when the Attendance
    // section is actually opened, not on every section switch.
    if (id === "attendance") loadAbsenceAlerts();

}


/* =====================================================
   DATE
===================================================== */

function today(){

    // Uses the device's own local date (not UTC), so attendance/fees
    // logged near midnight land on the correct calendar day for
    // whatever timezone the teacher's phone/computer is actually set to.
    let d = new Date();

    let year = d.getFullYear();
    let month = String(d.getMonth() + 1).padStart(2, "0");
    let day = String(d.getDate()).padStart(2, "0");

    return year + "-" + month + "-" + day;

}


/* =====================================================
   GROUP MANAGEMENT
===================================================== */


/* =========================
   RENDER GROUP SELECTS
========================= */

function renderGroupSelects(){

    let addSelect =
        document.getElementById("studentGroup");

    let editSelect =
        document.getElementById("editStudentGroup");


    if(addSelect){

        let oldValue = addSelect.value;

        addSelect.innerHTML = "";

        groups.forEach(group=>{

            addSelect.innerHTML += `

<option value="${escapeHTML(group)}">
${escapeHTML(group)}
</option>

`;

        });


        if(groups.includes(oldValue))
            addSelect.value = oldValue;
        else
            addSelect.value = groups[0] || "";

    }


    /* EDIT SELECT */

    if(editSelect){

        let oldValue = editSelect.value;

        editSelect.innerHTML = "";

        groups.forEach(group=>{

            editSelect.innerHTML += `

<option value="${escapeHTML(group)}">
${escapeHTML(group)}
</option>

`;

        });

        if(groups.includes(oldValue))
            editSelect.value = oldValue;

    }

}


/* =========================
   RENDER GROUP BUTTONS
========================= */

function renderGroupButtons(){

    /* STUDENTS */

    let studentButtons =
        document.getElementById(
            "studentGroupButtons"
        );

    studentButtons.innerHTML = "";

    groups.forEach(group=>{

        let button =
            document.createElement("button");

        button.innerText = group;

        if(group === studentGroup)
            button.classList.add("active");

        button.onclick = function(){

            selectStudentGroup(group);

        };

        studentButtons.appendChild(button);

    });


    /* ATTENDANCE */

    let attendanceButtons =
        document.getElementById(
            "attendanceGroupButtons"
        );

    attendanceButtons.innerHTML = "";

    groups.forEach(group=>{

        let button =
            document.createElement("button");

        button.innerText = group;

        if(group === attendanceGroup)
            button.classList.add("active");

        button.onclick = function(){

            selectAttendanceGroup(group);

        };

        attendanceButtons.appendChild(button);

    });


    /* RESULTS */

    let resultButtons =
        document.getElementById(
            "resultGroupButtons"
        );

    resultButtons.innerHTML = "";

    groups.forEach(group=>{

        let button =
            document.createElement("button");

        button.innerText = group;

        if(group === resultGroup)
            button.classList.add("active");

        button.onclick = function(){

            selectResultGroup(group);

        };

        resultButtons.appendChild(button);

    });

}


/* =========================
   GROUP MANAGEMENT LIST
========================= */
function renderManageGroups(){

    let container =
        document.getElementById(
            "manageGroupsList"
        );

    if(!container)
        return;

    container.innerHTML = "";

    groups.forEach(group => {

        let box =
            document.createElement("div");

        box.className = "modern-group-row";

        let count =
            students.filter(
                s => s.group === group
            ).length;

        let groupId =
            groupIds[group];

        box.innerHTML = `

            <div class="modern-group-info">

                <div class="modern-group-icon">
                    👥
                </div>

                <div>

                    <strong>
                        ${escapeHTML(group)}
                    </strong>

                    <span>
                        ${count} student${count === 1 ? "" : "s"}
                    </span>

                </div>

            </div>


            <div class="modern-group-menu">

                <button
                    class="group-menu-button"
                    onclick="toggleGroupMenu(this)">
                    ⋮
                </button>

                <div class="group-menu-dropdown">

                    <button
                        onclick="editGroup('${groupId}')">
                        ✏️
                        <span>Edit Group</span>
                    </button>

                    <button
                        class="delete-option"
                        onclick="deleteGroup('${groupId}')">
                        🗑️
                        <span>Delete Group</span>
                    </button>

                </div>

            </div>

        `;

        container.appendChild(box);

    });

}
/* =====================================================
   FLOATING MENU POSITIONING (viewport-aware)

   The student/fee/group/exam "..." menus were plain
   position:absolute dropdowns anchored to their button. Near
   the bottom of a long list that meant the menu could open
   off-screen, get clipped by a scrolling/overflow container,
   or end up behind other elements - the button looked broken.
   This computes a fixed, viewport-relative position from the
   button's actual on-screen location every time a menu opens,
   and flips it upward if there isn't room below. position:fixed
   is used (rather than moving the element in the DOM) so it is
   never clipped by an ancestor's overflow, since nothing in this
   app's layout puts a transform/filter on any ancestor of these
   menus - if that ever changes, this positioning would need the
   menu re-parented to <body> instead.
===================================================== */

function positionFloatingMenu(button, menu){

    let rect = button.getBoundingClientRect();

    // Measure it invisibly first (needs to be display:block to have a size).
    menu.style.visibility = "hidden";
    menu.style.display = "block";

    let menuWidth = menu.offsetWidth || 180;
    let menuHeight = menu.offsetHeight || 120;

    menu.style.display = "";
    menu.style.visibility = "";

    let margin = 8;

    let spaceBelow = window.innerHeight - rect.bottom;
    let spaceAbove = rect.top;

    let top;
    if(spaceBelow >= menuHeight + margin || spaceBelow >= spaceAbove){
        top = rect.bottom + 6;          // enough room below (or more room than above) - open downward
    } else {
        top = rect.top - menuHeight - 6; // not enough room below - open upward instead
    }

    // Always keep it fully inside the viewport, even in a very short window.
    top = Math.max(margin, Math.min(top, window.innerHeight - menuHeight - margin));

    let left = rect.right - menuWidth;
    left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));

    menu.style.position = "fixed";
    menu.style.top = top + "px";
    menu.style.left = left + "px";
    menu.style.right = "auto";
}


function toggleGroupMenu(button){

    let menu =
        button.parentElement
        .querySelector(
            ".group-menu-dropdown"
        );

    let willOpen = !menu.classList.contains("show");

    document
        .querySelectorAll(
            ".group-menu-dropdown"
        )
        .forEach(otherMenu => {

            if(otherMenu !== menu){
                otherMenu.classList.remove(
                    "show"
                );
            }

        });

    if(willOpen) positionFloatingMenu(button, menu);
    menu.classList.toggle("show");

}
document.addEventListener("click", function(event){

    if(
        !event.target.closest(
            ".modern-group-menu"
        )
    ){

        document
            .querySelectorAll(
                ".group-menu-dropdown"
            )
            .forEach(menu => {

                menu.classList.remove(
                    "show"
                );

            });

    }

});

/* =========================
   ADD GROUP
========================= */
/* =====================================================
   GROUPS (OFFLINE READY)
===================================================== */

async function addGroup() {
    let input = document.getElementById("newGroupName");
    let name = input.value.trim();

    if (!name) {
        alert("Please enter a group name.");
        return;
    }

    let exists = groups.some(
        g => g.toLowerCase() === name.toLowerCase()
    );

    if (exists) {
        alert("This group already exists.");
        return;
    }

    const id = RFT.newId();
    const row = { id, name, created_at: new Date().toISOString() };

    // 1. Local-first: write to IndexedDB + in-memory immediately - works offline.
    await RFT.put("groups", row);
    await RFT.enqueue("groups", "upsert", row);

    groups.push(name);
    groups = sortGroupsPreferred(groups);
    groupIds[name] = id;

    studentGroup = name;
    attendanceGroup = name;
    resultGroup = name;

    input.value = "";

    saveAll();
    renderAll();

    alert("Group '" + name + "' added successfully.");
}

/* =========================
   EDIT GROUP (OFFLINE READY)
========================= */
async function editGroup(groupId) {
    let oldName = Object.keys(groupIds).find(
        name => String(groupIds[name]) === String(groupId)
    );

    if (!oldName) {
        alert("Group not found.");
        return;
    }

    let newName = prompt("Enter new name for group:", oldName);
    if (newName === null) return;
    newName = newName.trim();

    if (!newName) {
        alert("Group name cannot be empty.");
        return;
    }

    let duplicate = groups.some(
        g => g !== oldName && g.toLowerCase() === newName.toLowerCase()
    );

    if (duplicate) {
        alert("A group with this name already exists.");
        return;
    }

    const groupRow = { id: groupId, name: newName, updated_at: new Date().toISOString() };
    await RFT.put("groups", groupRow);
    await RFT.enqueue("groups", "upsert", groupRow);

    // students.group is a plain text column, not a foreign key, so every
    // affected student's own row needs its own update.
    for (const student of students) {
        if (student.group === oldName) {
            student.group = newName;
            const row = studentToRow(student);
            await RFT.put("students", row);
            await RFT.enqueue("students", "upsert", row);
        }
    }

    let index = groups.indexOf(oldName);
    if (index !== -1) {
        groups[index] = newName;
    }
    groups = sortGroupsPreferred(groups);

    delete groupIds[oldName];
    groupIds[newName] = groupId;

    if (studentGroup === oldName) studentGroup = newName;
    if (attendanceGroup === oldName) attendanceGroup = newName;
    if (resultGroup === oldName) resultGroup = newName;

    saveAll();
    renderAll();

    alert("✅ Group renamed successfully.");
}

/* =========================
   DELETE GROUP (OFFLINE READY)
========================= */
async function deleteGroup(groupId) {
    let group = Object.keys(groupIds).find(
        name => String(groupIds[name]) === String(groupId)
    );

    if (!group) {
        alert("Group not found.");
        return;
    }

    if (groups.length <= 1) {
        alert("You must keep at least one group.");
        return;
    }

    let studentCount = students.filter(s => s.group === group).length;
    let message = "Delete group '" + group + "'?";

    if (studentCount > 0) {
        message += "\n\nThis group has " + studentCount + " student(s).\nDeleting the group will move those students to another group.";
    }

    if (!confirm(message)) return;

    let replacement = groups.find(g => g !== group);

    if (studentCount > 0) {
        for (const student of students) {
            if (student.group === group) {
                student.group = replacement;
                const row = studentToRow(student);
                await RFT.put("students", row);
                await RFT.enqueue("students", "upsert", row);
            }
        }
    }

    await RFT.remove("groups", groupId);
    await RFT.enqueue("groups", "delete", { id: groupId });

    groups = groups.filter(g => g !== group);
    delete groupIds[group];

    if (studentGroup === group) studentGroup = replacement;
    if (attendanceGroup === group) attendanceGroup = replacement;
    if (resultGroup === group) resultGroup = replacement;

    saveAll();
    renderAll();

    alert("✅ Group deleted successfully.\nStudents were moved to " + replacement + ".");
}

/* =====================================================
   PHOTO COMPRESSION
===================================================== */

function previewStudentPhoto(event){

    let file =
        event.target.files[0];


    if(!file){

        selectedStudentPhoto = "";

        return;

    }


    if(!file.type.startsWith("image/")){

        alert("Please select an image.");

        event.target.value = "";

        return;

    }


    let reader =
        new FileReader();


    reader.onload = function(e){

        let img =
            new Image();


        img.onload = function(){

            let canvas =
                document.createElement("canvas");

            let maxSize = 500;

            let width = img.width;
            let height = img.height;


            if(width > height){

                if(width > maxSize){

                    height =
                        height * maxSize / width;

                    width = maxSize;

                }

            }
            else{

                if(height > maxSize){

                    width =
                        width * maxSize / height;

                    height = maxSize;

                }

            }


            canvas.width = width;
            canvas.height = height;


            let ctx =
                canvas.getContext("2d");


            ctx.drawImage(
                img,
                0,
                0,
                width,
                height
            );


            selectedStudentPhoto =
                canvas.toDataURL(
                    "image/jpeg",
                    0.75
                );


            let preview =
                document.getElementById(
                    "photoPreview"
                );


            preview.src =
                selectedStudentPhoto;

            preview.style.display =
                "block";

        };


        img.src = e.target.result;

    };


    reader.readAsDataURL(file);

}


/* =====================================================
   EDIT PHOTO
===================================================== */

function previewEditStudentPhoto(event){

    let file =
        event.target.files[0];


    if(!file)
        return;


    if(!file.type.startsWith("image/")){

        alert("Please select an image.");

        event.target.value = "";

        return;

    }


    let reader =
        new FileReader();


    reader.onload = function(e){

        let img =
            new Image();


        img.onload = function(){

            let canvas =
                document.createElement("canvas");

            let maxSize = 500;

            let width = img.width;
            let height = img.height;


            if(width > height){

                if(width > maxSize){

                    height =
                        height * maxSize / width;

                    width = maxSize;

                }

            }
            else{

                if(height > maxSize){

                    width =
                        width * maxSize / height;

                    height = maxSize;

                }

            }


            canvas.width = width;
            canvas.height = height;


            let ctx =
                canvas.getContext("2d");


            ctx.drawImage(
                img,
                0,
                0,
                width,
                height
            );


            selectedEditPhoto =
                canvas.toDataURL(
                    "image/jpeg",
                    0.75
                );


            let preview =
                document.getElementById(
                    "editPhotoPreview"
                );


            preview.src =
                selectedEditPhoto;

            preview.style.display =
                "block";

        };


        img.src = e.target.result;

    };


    reader.readAsDataURL(file);

}


/* =====================================================
   ADD STUDENT
===================================================== */
async function addStudent() {
    let name = document.getElementById("studentName").value.trim();
    let className = document.getElementById("studentClass").value.trim();
    let roll = document.getElementById("studentRoll").value.trim();
    let parent = document.getElementById("parentName").value.trim();
    let phone = document.getElementById("parentPhone").value.trim();
    let group = document.getElementById("studentGroup").value;

    if (!name || !className || !roll) {
        alert("Please enter name, class and roll.");
        return;
    }

    if (!group) {
        alert("Please select a group.");
        return;
    }

    const newStudent = {
        id: RFT.newId(),
        name, className, roll, parent, phone, group,
        joined: today(),
        photo: selectedStudentPhoto || "",
        createdAt: new Date().toISOString()
    };

    const row = studentToRow(newStudent);

    // 1. Local-first: write to IndexedDB + in-memory immediately - works offline.
    await RFT.put("students", row);
    students.push(newStudent);

    // 2. Queue for Supabase and try to sync now if online.
    await RFT.enqueue("students", "upsert", row);
    saveAll();

    // 3. Reset form
    document.getElementById("studentName").value = "";
    document.getElementById("studentClass").value = "";
    document.getElementById("studentRoll").value = "";
    document.getElementById("parentName").value = "";
    document.getElementById("parentPhone").value = "";
    document.getElementById("studentPhoto").value = "";

    document.getElementById("photoPreview").style.display = "none";
    document.getElementById("photoPreview").src = "";
    selectedStudentPhoto = "";

    renderAll();
    alert("Student added successfully.");
}


/* =====================================================
   STUDENT GROUP
===================================================== */

function selectStudentGroup(group){

    studentGroup = group;

    renderGroupButtons();

    renderStudents();

}


/* =====================================================
   EDIT STUDENT
===================================================== */

function editStudent(id){

    let student =
        students.find(
            s => s.id === id
        );


    if(!student){

        alert("Student not found.");

        return;

    }


    document.getElementById(
        "editStudentBox"
    ).style.display = "block";


    document.getElementById(
        "editStudentId"
    ).value = student.id;


    document.getElementById(
        "editStudentName"
    ).value = student.name;


    document.getElementById(
        "editStudentClass"
    ).value = student.className;


    document.getElementById(
        "editStudentRoll"
    ).value = student.roll;


    document.getElementById(
        "editParentName"
    ).value = student.parent || "";


    document.getElementById(
        "editParentPhone"
    ).value = student.phone || "";


    /* Refresh group select */

    renderGroupSelects();


    document.getElementById(
        "editStudentGroup"
    ).value = student.group;


    selectedEditPhoto = "";


    let preview =
        document.getElementById(
            "editPhotoPreview"
        );


    if(student.photo){

        preview.src = student.photo;
        preview.style.display = "block";

    }
    else{

        preview.src = "";
        preview.style.display = "none";

    }


    document.getElementById(
        "editStudentPhoto"
    ).value = "";


    /*
       Scroll to edit box
    */

    document.getElementById(
        "editStudentBox"
    ).scrollIntoView({
        behavior: "smooth",
        block: "start"
    });

}


/* =====================================================
   SAVE STUDENT EDIT
===================================================== */
async function saveStudentEdit() {
    let id = document.getElementById("editStudentId").value;

    let student = students.find(s => s.id === id);

    if (!student) {
        alert("Student not found.");
        return;
    }

    let name = document.getElementById("editStudentName").value.trim();
    let className = document.getElementById("editStudentClass").value.trim();
    let roll = document.getElementById("editStudentRoll").value.trim();
    let parent = document.getElementById("editParentName").value.trim();
    let phone = document.getElementById("editParentPhone").value.trim();
    let group = document.getElementById("editStudentGroup").value;

    if (!name || !className || !roll) {
        alert("Name, class and roll are required.");
        return;
    }

    let photo = student.photo || "";
    if (selectedEditPhoto) {
        photo = selectedEditPhoto;
    }

    student.name = name;
    student.className = className;
    student.roll = roll;
    student.parent = parent;
    student.phone = phone;
    student.group = group;
    student.photo = photo;

    const row = studentToRow(student);

    // 1. Local-first: write to IndexedDB + in-memory immediately - works offline.
    await RFT.put("students", row);
    await RFT.enqueue("students", "upsert", row);
    saveAll();

    selectedEditPhoto = "";
    document.getElementById("editStudentBox").style.display = "none";
    renderAll();

    alert("Student information updated successfully.");
}



/* =====================================================
   CANCEL EDIT
===================================================== */

function cancelStudentEdit(){

    document.getElementById(
        "editStudentBox"
    ).style.display = "none";


    selectedEditPhoto = "";

}


/* =====================================================
   PHOTO HTML
===================================================== */

function studentPhotoHTML(
    student,
    className = "student-photo"
){

    if(student.photo){

        return `
<img
src="${escapeHTML(student.photo)}"
class="${className}"
alt="${escapeHTML(student.name)}">
`;

    }


    return `
<span
class="${className}"
style="
display:inline-flex;
align-items:center;
justify-content:center;
background:#e5e7eb;
font-size:18px;">
👤
</span>
`;

}


/* =====================================================
   STUDENTS
===================================================== */
function renderStudents(){

    let table =
        document.getElementById(
            "studentTable"
        );

    if(!table)
        return;

    let search =
        document.getElementById(
            "studentSearch"
        ).value.toLowerCase();

    table.innerHTML = "";

    let list =
        students.filter(s =>

            s.group === studentGroup &&

            (
                String(s.name || "")
                    .toLowerCase()
                    .includes(search) ||

                String(s.roll || "")
                    .toLowerCase()
                    .includes(search) ||

                String(s.className || "")
                    .toLowerCase()
                    .includes(search) ||

                String(s.parent || "")
                    .toLowerCase()
                    .includes(search) ||

                String(s.phone || "")
                    .toLowerCase()
                    .includes(search)
            )

        );

    if(list.length === 0){

        table.innerHTML = `
<div class="empty">No students found.</div>
`;

        return;

    }

    list.forEach(s=>{

        table.innerHTML += `

<div class="student-list-card">

<div class="student-list-card-top">

${studentPhotoHTML(s)}

<strong class="student-list-name">${escapeHTML(s.name)}</strong>

<div class="student-menu">

<button
class="student-menu-button"
onclick="toggleStudentMenu(this)">
⋮
</button>

<div class="student-menu-dropdown">

<button
onclick="editStudent('${s.id}')">
✏️
<span>Edit Student</span>
</button>

${isOwner() ? `
<button
class="delete-option"
onclick="deleteStudent('${s.id}')">
🗑️
<span>Delete Student</span>
</button>
` : ""}

</div>

</div>

</div>

<div class="recent-student-meta">
<span>Class ${escapeHTML(s.className)}</span>
<span>Roll ${escapeHTML(s.roll)}</span>
<span>Group ${escapeHTML(s.group)}</span>
</div>

<div class="recent-student-contact">
👨‍👩‍👦 ${escapeHTML(s.parent || "N/A")} | 📞 ${phoneLinkHTML(s.phone, "N/A")}
</div>

</div>

`;

    });

}

/* =====================================================
   DELETE STUDENT
===================================================== */
async function deleteStudent(id){

    if(denyIfNotOwner(true, "Only the owner can delete students.")) return;

    if(!confirm(
        "⚠️ Delete this student and all their records?\n\n" +
        "This will delete the student along with their attendance, fees and results."
    ))
        return;

    // 1. Remove locally (IndexedDB + memory) immediately - this works offline.
    await RFT.remove("students", id);

    const attendanceRows = (await RFT.getAll("attendance")).filter(r => r.student_id === id);
    for (const row of attendanceRows) await RFT.remove("attendance", row.id);

    const feeRows = (await RFT.getAll("fees")).filter(r => r.student_id === id);
    for (const row of feeRows) await RFT.remove("fees", row.id);

    const resultRows = (await RFT.getAll("results")).filter(r => r.student_id === id);
    for (const row of resultRows) await RFT.remove("results", row.id);

    // Cancel any not-yet-synced child records so they don't try to sync
    // after their parent student has already been deleted server-side.
    await purgeOutboxFor("attendance", r => r.student_id === id);
    await purgeOutboxFor("fees", r => r.student_id === id);
    await purgeOutboxFor("results", r => r.student_id === id);

    students = students.filter(s => s.id !== id);

    Object.keys(attendance).forEach(date => {
        if(attendance[date]) delete attendance[date][id];
    });

    fees = fees.filter(f => f.studentId !== id);

    Object.keys(results).forEach(examId => {
        if(results[examId]) delete results[examId][id];
    });

    if(selectedHistoryStudentId === id) selectedHistoryStudentId = null;

    // 2. Queue the student deletion for Supabase. Attendance/fees/results
    //    rows that already made it to the server are removed automatically
    //    via ON DELETE CASCADE.
    await RFT.enqueue("students", "delete", { id });
    saveAll();

    renderAll();

    alert("✅ Student deleted. This finishes syncing to the cloud once you're online.");

}


/* =====================================================
   ATTENDANCE GROUP
===================================================== */

function selectAttendanceGroup(group){

    attendanceGroup = group;

    renderGroupButtons();

    renderAttendance();

    renderMonthlyAttendance();

}


/* =====================================================
   ATTENDANCE
===================================================== */

function renderAttendance(){

    let date =
        document.getElementById(
            "attendanceDate"
        ).value;


    if(!date){

        date = today();

        document.getElementById(
            "attendanceDate"
        ).value = date;

    }


    if(!attendance[date])
        attendance[date] = {};


    let table =
        document.getElementById(
            "attendanceTable"
        );


    table.innerHTML = "";


    let search =
        (document.getElementById("attendanceSearch")?.value || "")
        .trim()
        .toLowerCase();

    // With a search term, look up the student across every group (so you
    // don't have to know/select their group first) - just their date
    // stays fixed to whatever's picked above. With no search term, fall
    // back to the normal per-group view.
    let list = search
        ? students.filter(s =>
            String(s.name || "").toLowerCase().includes(search) ||
            String(s.roll || "").toLowerCase().includes(search) ||
            String(s.className || "").toLowerCase().includes(search)
          )
        : students.filter(s => s.group === attendanceGroup);


    if(list.length === 0){

        table.innerHTML = `

<tr>

<td colspan="4"
class="empty">

${search ? "No matching student found." : "No students in this group."}

</td>

</tr>

`;

        return;

    }


    list.forEach(s=>{

        let status =
            attendance[date][s.id] ||
            "unmarked";


        let buttonText =
            status === "present"
            ? "Present ✓"
            : status === "absent"
            ? "Absent ✗"
            : "Not Marked";


        let cls =
            status === "present"
            ? "green"
            : status === "absent"
            ? "red"
            : "gray";


        table.innerHTML += `

<tr>

<td>

${studentPhotoHTML(s)}

<b>${escapeHTML(s.name)}</b>

${search ? `<span class="small" style="display:block;">Group ${escapeHTML(s.group)}</span>` : ""}

</td>

<td>${escapeHTML(s.className)}</td>

<td>${escapeHTML(s.roll)}</td>

<td>

<button
class="btn ${cls}"
onclick="toggleAttendance(
'${s.id}',
'${date}'
)">

${buttonText}

</button>

</td>

</tr>

`;

    });

}


/* =====================================================
   TOGGLE ATTENDANCE
===================================================== */
/* =====================================================
   TOGGLE ATTENDANCE
===================================================== */

async function toggleAttendance(studentId, date) {
    if (!attendance[date]) attendance[date] = {};

    let current = attendance[date][studentId];
    let newStatus = current === "present" ? "absent" : "present";

    let id = attendanceIds[date + "|" + studentId];
    if (!id) {
        id = RFT.newId();
        attendanceIds[date + "|" + studentId] = id;
    }

    attendance[date][studentId] = newStatus;

    const row = { id, student_id: studentId, date, status: newStatus, updated_at: new Date().toISOString() };

    // 1. Local-first: write to IndexedDB + in-memory immediately - works offline.
    if (typeof RFT.putAndEnqueue === "function") {
        // Stage 8H-5a: one IndexedDB transaction - the row and its outbox
        // entry are saved together or not at all.
        //
        // The id is re-checked INSIDE that transaction: if a pending attendance
        // edit already exists for this student/date under a different id (e.g.
        // pull reconciliation just moved it to the server's canonical id while
        // attendanceIds still held the old one), this toggle is written under
        // that pending item's id instead of creating a second row + item. The
        // new row is always the newest edit; it only replaces/coalesces into
        // that item and never touches other pending items.
        let savedRow = row;
        await RFT.putAndEnqueue("attendance", row, "attendance", "upsert", {
            resolveRow: (pendingItems, r) => {
                let best = null;
                pendingItems.forEach(item => {
                    const rec = item.record;
                    if (item.action !== "upsert" || !rec) return;
                    if (rec.student_id !== r.student_id || rec.date !== r.date) return;
                    if (!best || attendanceRowWins(rec, best)) best = rec;
                });
                if (!best || best.id === r.id) return r;
                savedRow = Object.assign({}, r, { id: best.id });
                return savedRow;
            }
        });
        attendanceIds[date + "|" + studentId] = savedRow.id;
    } else {
        // Older cached offline-core.js without putAndEnqueue: queue FIRST so a
        // crash between the two steps leaves a queued edit (which sync keeps)
        // rather than an unqueued local row (which a later pull would delete).
        await RFT.enqueue("attendance", "upsert", row);
        await RFT.put("attendance", row);
    }
    saveAll();

    // If this row was reached via the search box, clear the search after
    // marking so the view returns to the normal group list instead of
    // making you erase what you typed by hand.
    let searchInput = document.getElementById("attendanceSearch");
    if (searchInput && searchInput.value) searchInput.value = "";

    renderAttendance();
    renderMonthlyAttendance();
    renderDashboard();
    if (typeof refreshAbsenceAlertsView === "function") refreshAbsenceAlertsView();   // Stage 10: alerts follow the local edit at once (display only)
}



/* =====================================================
   MONTHLY ATTENDANCE
===================================================== */

function renderMonthlyAttendance(){

    let month =
        document.getElementById(
            "attendanceMonth"
        ).value;


    if(!month){

        month =
            new Date()
            .toISOString()
            .slice(0,7);


        document.getElementById(
            "attendanceMonth"
        ).value = month;

    }


    let table =
        document.getElementById(
            "monthlyAttendanceTable"
        );


    table.innerHTML = "";


    let list =
        students.filter(
            s => s.group === attendanceGroup
        );


    list.forEach(s=>{

        let present = 0;
        let absent = 0;


        Object.keys(attendance)
        .forEach(date=>{

            if(date.startsWith(month)){

                let status =
                    attendance[date][s.id];


                if(status === "present")
                    present++;

                if(status === "absent")
                    absent++;

            }

        });


        let total =
            present + absent;


        let percent =
            total === 0
            ? 0
            : present / total * 100;


        table.innerHTML += `

<tr>

<td>

${studentPhotoHTML(s)}

<b>${escapeHTML(s.name)}</b>

</td>

<td class="present">
${present}
</td>

<td class="absent">
${absent}
</td>

<td>${total}</td>

<td>${percent.toFixed(1)}%</td>

</tr>

`;

    });

}


/* =====================================================
   FINANCIAL MANAGEMENT
   (NGO income / expense ledger - replaces the old
   per-student Fees section now that the tuition center no
   longer charges fees. Old fee records are left untouched
   in the "fees" table/array - see feeFromRow/feeToRow above
   and the Dashboard / Student History views that still read
   them - they are simply no longer editable from here.)
===================================================== */

const FINANCE_CATEGORIES = {
    income: [
        "Donation - Individual",
        "Donation - Organization",
        "Grant / Financial Assistance",
        "Fundraising Collection",
        "Other Income"
    ],
    expense: [
        "Books & Educational Materials",
        "Stationery & School Supplies",
        "Teaching Materials & Equipment",
        "Student Support & Educational Assistance",
        "Transportation",
        "Events & Activities",
        "Food & Refreshments",
        "Administrative Expenses",
        "Other Operational Expense"
    ]
};

const FINANCE_CUSTOM_VALUE = "__custom__";

/* Fills a <select> with the preset categories for the given type
   (income/expense), plus a "Custom category..." option, and shows/hides
   the matching free-text input depending on what's currently selected. */
function populateFinanceCategorySelect(selectId, type, selectedCategory){
    let select = document.getElementById(selectId);
    if(!select) return;

    let presets = FINANCE_CATEGORIES[type] || [];
    let isCustom = !!selectedCategory && !presets.includes(selectedCategory);

    select.innerHTML =
        presets.map(c => `<option value="${escapeHTML(c)}">${escapeHTML(c)}</option>`).join("") +
        `<option value="${FINANCE_CUSTOM_VALUE}">Other (type your own)...</option>`;

    select.value = isCustom ? FINANCE_CUSTOM_VALUE : (selectedCategory || presets[0] || FINANCE_CUSTOM_VALUE);
}

function toggleFinanceCustomCategory(selectId, customInputId){
    let select = document.getElementById(selectId);
    let customInput = document.getElementById(customInputId);
    if(!select || !customInput) return;

    let showCustom = select.value === FINANCE_CUSTOM_VALUE;
    customInput.style.display = showCustom ? "block" : "none";
    if(!showCustom) customInput.value = "";
}

/* Income / Expense toggle buttons on the Add form. */
function selectFinanceType(type){
    document.getElementById("financeType").value = type;

    let incomeBtn = document.getElementById("financeTypeIncomeBtn");
    let expenseBtn = document.getElementById("financeTypeExpenseBtn");

    if(type === "expense"){
        expenseBtn.classList.add("active", "expense-active");
        incomeBtn.classList.remove("active", "income-active");
    } else {
        incomeBtn.classList.add("active", "income-active");
        expenseBtn.classList.remove("active", "expense-active");
    }

    onFinanceTypeChange();
}

/* Add form: category list depends on whether Income or Expense is
   selected, so it's rebuilt whenever the type changes. */
function onFinanceTypeChange(){
    let type = document.getElementById("financeType").value === "expense" ? "expense" : "income";
    populateFinanceCategorySelect("financeCategory", type, "");
    toggleFinanceCustomCategory("financeCategory", "financeCategoryCustom");
}

function onFinanceCategoryChange(){
    toggleFinanceCustomCategory("financeCategory", "financeCategoryCustom");
}

function onEditFinanceTypeChange(){
    let type = document.getElementById("editFinanceType").value === "expense" ? "expense" : "income";
    populateFinanceCategorySelect("editFinanceCategory", type, "");
    toggleFinanceCustomCategory("editFinanceCategory", "editFinanceCategoryCustom");
}

function onEditFinanceCategoryChange(){
    toggleFinanceCustomCategory("editFinanceCategory", "editFinanceCategoryCustom");
}

/* =====================================================
   ADD FINANCIAL RECORD (OFFLINE-CAPABLE)
===================================================== */

/* Shared guard for every Finance action/render function below, and
   (from Stage 1 of the teacher permission fix) for owner-only actions
   elsewhere in the app too (student/exam delete, Backup/Restore).
   Returns true (and alerts, if requested) if the CURRENT session is
   not the owner, so callers can do `if (denyIfNotOwner(true)) return;`
   at the very top of a function - before any IndexedDB write, outbox
   enqueue, or sync call. message lets each call site show wording
   appropriate to what it's guarding; existing Finance call sites don't
   pass one, so they keep showing exactly the same text as before. */
function denyIfNotOwner(showAlert, message){
    if(isOwner()) return false;
    if(showAlert) alert(message || "Finance is restricted to the owner account.");
    return true;
}

async function addFinance(){
    if(denyIfNotOwner(true)) return;

    let type = document.getElementById("financeType").value === "expense" ? "expense" : "income";
    let amount = Number(document.getElementById("financeAmount").value);
    let date = document.getElementById("financeDate").value;

    let categorySelect = document.getElementById("financeCategory").value;
    let category = categorySelect === FINANCE_CUSTOM_VALUE
        ? document.getElementById("financeCategoryCustom").value.trim()
        : categorySelect;

    let description = document.getElementById("financeDescription").value.trim();
    let party = document.getElementById("financeParty").value.trim();
    let method = document.getElementById("financeMethod").value;
    let reference = document.getElementById("financeReference").value.trim();
    let notes = document.getElementById("financeNotes").value.trim();

    if(!amount || amount <= 0 || !Number.isFinite(amount)){
        alert("Please enter a valid amount greater than zero.");
        return;
    }

    if(!date){
        alert("Please select a transaction date.");
        return;
    }

    if(!category){
        alert("Please select or enter a category.");
        return;
    }

    const newRecord = {
        id: RFT.newId(),
        type,
        amount,
        date,
        category,
        description,
        party,
        method,
        reference,
        notes
    };

    const row = financeToRow(newRecord);

    // Local-first: write to IndexedDB + in-memory immediately - works offline.
    await RFT.put("finance", row);
    await RFT.enqueue("finance", "upsert", row);

    finance.push(newRecord);
    saveAll();

    // Reset the form for the next entry.
    document.getElementById("financeAmount").value = "";
    document.getElementById("financeDescription").value = "";
    document.getElementById("financeParty").value = "";
    document.getElementById("financeReference").value = "";
    document.getElementById("financeNotes").value = "";
    document.getElementById("financeDate").value = today();
    onFinanceTypeChange();

    renderFinance();
    renderFinanceSummary();

    alert((type === "income" ? "Income" : "Expense") + " record saved successfully.");
}

/* =====================================================
   FINANCIAL DASHBOARD (Total Income / Expenses / Balance)
===================================================== */

function renderFinanceSummary(){
    let incomeEl = document.getElementById("financeTotalIncome");
    let expenseEl = document.getElementById("financeTotalExpenses");
    let balanceEl = document.getElementById("financeBalance");

    if(denyIfNotOwner(false)){
        // Not the owner - leave the summary cards blank rather than
        // computing/displaying anything derived from Finance data.
        if(incomeEl) incomeEl.innerText = "Rs. 0";
        if(expenseEl) expenseEl.innerText = "Rs. 0";
        if(balanceEl) balanceEl.innerText = "Rs. 0";
        return;
    }

    let totalIncome = finance
        .filter(f => f.type === "income")
        .reduce((sum, f) => sum + Number(f.amount || 0), 0);

    let totalExpenses = finance
        .filter(f => f.type === "expense")
        .reduce((sum, f) => sum + Number(f.amount || 0), 0);

    let balance = totalIncome - totalExpenses;

    if(incomeEl) incomeEl.innerText = "Rs. " + totalIncome;
    if(expenseEl) expenseEl.innerText = "Rs. " + totalExpenses;
    if(balanceEl) balanceEl.innerText = "Rs. " + balance;
}

/* =====================================================
   RENDER FINANCIAL HISTORY (search + filter + sort)
===================================================== */

let financeTypeFilter = "all"; // "all" | "income" | "expense"

function setFinanceTypeFilter(type, button){
    financeTypeFilter = type;

    document.querySelectorAll("#fees .finance-filter-buttons button")
        .forEach(btn => btn.classList.remove("active"));

    if(button) button.classList.add("active");

    renderFinance();
}

function renderFinance(){
    let container = document.getElementById("financeTable");
    if(!container) return;

    if(denyIfNotOwner(false)){
        container.innerHTML = "";
        return;
    }

    container.innerHTML = "";

    let search = (document.getElementById("financeSearch")?.value || "").trim().toLowerCase();
    let categoryFilter = document.getElementById("financeCategoryFilter")?.value || "";
    let fromDate = document.getElementById("financeFromDate")?.value || "";
    let toDate = document.getElementById("financeToDate")?.value || "";

    let visibleCount = 0;

    finance
    .slice()
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))
    .reverse()
    .forEach(f => {

        if(financeTypeFilter !== "all" && f.type !== financeTypeFilter) return;

        if(categoryFilter && f.category !== categoryFilter) return;

        if(fromDate && String(f.date || "") < fromDate) return;
        if(toDate && String(f.date || "") > toDate) return;

        if(search){
            let haystack = [f.description, f.category, f.party, f.reference]
                .map(v => String(v || "").toLowerCase())
                .join(" ");
            if(!haystack.includes(search)) return;
        }

        visibleCount++;

        let isIncome = f.type === "income";

        container.innerHTML += `

<div class="finance-card">

<div class="finance-card-top">

<div class="finance-card-icon ${isIncome ? "finance-icon-income" : "finance-icon-expense"}">
${isIncome ? "⬇️" : "⬆️"}
</div>

<div class="finance-card-heading">
<strong class="student-list-name">${escapeHTML(f.category)}</strong>
<span class="finance-card-sub">${escapeHTML(f.description || "No description")}</span>
</div>

<div class="fee-menu">

<button
class="fee-menu-button"
onclick="toggleFinanceMenu(this)">
⋮
</button>

<div class="fee-menu-dropdown">

<button
onclick="viewFinance('${f.id}')">
👁️
<span>View Details</span>
</button>

<button
onclick="editFinance('${f.id}')">
✏️
<span>Edit</span>
</button>

<button
class="delete-option"
onclick="deleteFinance('${f.id}')">
🗑️
<span>Delete</span>
</button>

</div>

</div>

</div>

<div class="recent-student-meta">
<span>${escapeHTML(f.date)}</span>
${f.party ? `<span>${isIncome ? "From" : "To"}: ${escapeHTML(f.party)}</span>` : ""}
${f.method ? `<span>${escapeHTML(f.method)}</span>` : ""}
<span class="${isIncome ? "paid" : "due"}">${isIncome ? "INCOME" : "EXPENSE"}</span>
<span class="finance-amount ${isIncome ? "paid" : "due"}">Rs. ${f.amount}</span>
</div>

</div>

`;

    });

    if(visibleCount === 0){
        container.innerHTML = `<div class="empty">${search || categoryFilter || fromDate || toDate || financeTypeFilter !== "all" ? "No matching financial records found." : "No financial records yet."}</div>`;
    }
}

/* Rebuilds the category filter dropdown from whatever categories are
   actually in use (owner-only, like the rest of Finance). */
function renderFinanceCategoryFilterOptions(){
    let select = document.getElementById("financeCategoryFilter");
    if(!select) return;

    if(denyIfNotOwner(false)){
        select.innerHTML = `<option value="">All Categories</option>`;
        return;
    }

    let current = select.value;

    let categories = Array.from(new Set(finance.map(f => f.category).filter(Boolean))).sort();

    select.innerHTML =
        `<option value="">All Categories</option>` +
        categories.map(c => `<option value="${escapeHTML(c)}">${escapeHTML(c)}</option>`).join("");

    if(categories.includes(current)) select.value = current;
}

/* =====================================================
   VIEW FINANCIAL RECORD DETAILS
===================================================== */

function viewFinance(id){
    if(denyIfNotOwner(true)) return;

    let f = finance.find(r => r.id === id);
    if(!f){
        alert("Record not found.");
        return;
    }

    alert(
        (f.type === "income" ? "INCOME RECORD" : "EXPENSE RECORD") + "\n\n" +
        "Amount: Rs. " + f.amount + "\n" +
        "Date: " + f.date + "\n" +
        "Category: " + f.category + "\n" +
        "Description: " + (f.description || "-") + "\n" +
        (f.type === "income" ? "Received from: " : "Paid to: ") + (f.party || "-") + "\n" +
        "Payment method: " + (f.method || "-") + "\n" +
        "Reference / Transaction ID: " + (f.reference || "-") + "\n" +
        "Notes: " + (f.notes || "-")
    );
}

/* =====================================================
   EDIT FINANCIAL RECORD (offline-capable, inline form -
   same pattern as Edit Student, not a prompt() chain, since
   this record has too many fields for that)
===================================================== */

function editFinance(id){
    if(denyIfNotOwner(true)) return;

    let f = finance.find(r => r.id === id);
    if(!f){
        alert("Record not found.");
        return;
    }

    document.getElementById("editFinanceBox").style.display = "block";
    document.getElementById("editFinanceId").value = f.id;
    document.getElementById("editFinanceType").value = f.type;
    document.getElementById("editFinanceAmount").value = f.amount;
    document.getElementById("editFinanceDate").value = f.date;

    let type = f.type === "expense" ? "expense" : "income";
    populateFinanceCategorySelect("editFinanceCategory", type, f.category);
    toggleFinanceCustomCategory("editFinanceCategory", "editFinanceCategoryCustom");
    if(document.getElementById("editFinanceCategory").value === FINANCE_CUSTOM_VALUE){
        document.getElementById("editFinanceCategoryCustom").value = f.category;
    }

    document.getElementById("editFinanceDescription").value = f.description || "";
    document.getElementById("editFinanceParty").value = f.party || "";
    document.getElementById("editFinanceMethod").value = f.method || "";
    document.getElementById("editFinanceReference").value = f.reference || "";
    document.getElementById("editFinanceNotes").value = f.notes || "";

    document.getElementById("editFinanceBox").scrollIntoView({
        behavior: "smooth",
        block: "start"
    });
}

async function saveFinanceEdit(){
    if(denyIfNotOwner(true)) return;

    let id = document.getElementById("editFinanceId").value;
    let f = finance.find(r => r.id === id);
    if(!f){
        alert("Record not found.");
        return;
    }

    let type = document.getElementById("editFinanceType").value === "expense" ? "expense" : "income";
    let amount = Number(document.getElementById("editFinanceAmount").value);
    let date = document.getElementById("editFinanceDate").value;

    let categorySelect = document.getElementById("editFinanceCategory").value;
    let category = categorySelect === FINANCE_CUSTOM_VALUE
        ? document.getElementById("editFinanceCategoryCustom").value.trim()
        : categorySelect;

    if(!amount || amount <= 0 || !Number.isFinite(amount)){
        alert("Please enter a valid amount greater than zero.");
        return;
    }

    if(!date){
        alert("Please select a transaction date.");
        return;
    }

    if(!category){
        alert("Please select or enter a category.");
        return;
    }

    f.type = type;
    f.amount = amount;
    f.date = date;
    f.category = category;
    f.description = document.getElementById("editFinanceDescription").value.trim();
    f.party = document.getElementById("editFinanceParty").value.trim();
    f.method = document.getElementById("editFinanceMethod").value;
    f.reference = document.getElementById("editFinanceReference").value.trim();
    f.notes = document.getElementById("editFinanceNotes").value.trim();

    const row = financeToRow(f);
    await RFT.put("finance", row);
    await RFT.enqueue("finance", "upsert", row);
    saveAll();

    cancelFinanceEdit();
    renderFinance();
    renderFinanceSummary();

    alert("✅ Record updated successfully.");
}

function cancelFinanceEdit(){
    document.getElementById("editFinanceBox").style.display = "none";
    document.getElementById("editFinanceId").value = "";
}

/* =====================================================
   DELETE FINANCIAL RECORD (OFFLINE-CAPABLE)
===================================================== */

async function deleteFinance(id){
    if(denyIfNotOwner(true)) return;

    if(!confirm("Are you sure you want to delete this financial record? This cannot be undone.")){
        return;
    }

    await RFT.remove("finance", id);
    await RFT.enqueue("finance", "delete", { id });

    finance = finance.filter(f => f.id !== id);
    saveAll();

    renderFinance();
    renderFinanceSummary();

    alert("Record deleted.");
}

/* =====================================================
   FINANCE ACTION MENU (⋮) - same dropdown behaviour as the
   rest of the app (toggleExamMenu/toggleFeeMenu), reusing the
   existing .fee-menu / .fee-menu-dropdown styling.
===================================================== */

function toggleFinanceMenu(button){
    let menu = button.parentElement.querySelector(".fee-menu-dropdown");

    let willOpen = !menu.classList.contains("show");

    document.querySelectorAll("#fees .fee-menu-dropdown").forEach(otherMenu => {
        if(otherMenu !== menu) otherMenu.classList.remove("show");
    });

    if(willOpen) positionFloatingMenu(button, menu);
    menu.classList.toggle("show");
}

document.addEventListener("click", function(event){
    if(!event.target.closest("#fees .fee-menu")){
        document.querySelectorAll("#fees .fee-menu-dropdown").forEach(menu => {
            menu.classList.remove("show");
        });
    }
});


/* =====================================================
   CREATE EXAM
===================================================== */

async function createExam(){

    let name = document.getElementById("examName").value.trim();
    let date = document.getElementById("examDate").value;

    if(!name){
        alert("Please enter exam name.");
        return;
    }

    if(!date){
        alert("Please select exam date.");
        return;
    }

    const newExam = {
        id: RFT.newId(),
        name,
        date,
        createdAt: new Date().toISOString()
    };
    const row = examToRow(newExam);

    await RFT.put("exams", row);
    await RFT.enqueue("exams", "upsert", row);

    exams.push(newExam);
    saveAll();

    document.getElementById("examName").value = "";
    document.getElementById("examDate").value = "";

    renderExamSelect();

    alert("Exam created successfully.");

}
// deleteExam() (legacy, argument-less) removed - it was dead code, never
// called from anywhere. deleteExamById()/deleteSelectedExam() below are
// what the UI actually uses.


/* =====================================================
   EXAM SELECT
===================================================== */

function renderExamSelect(){

    let select =
        document.getElementById(
            "examSelect"
        );

    // Remember what was selected so a rename/list-rebuild doesn't silently
    // jump the view back to the first exam (which made an edited exam's
    // marks look like they'd vanished, when they were only ever hidden
    // behind a different exam now showing instead).
    let previousValue = select.value;

    select.innerHTML = "";


    if(exams.length === 0){

        select.innerHTML = `

<option value="">

No exams created

</option>

`;

        return;

    }


    exams.forEach(exam => {

        select.innerHTML += `

<option value="${exam.id}">

${escapeHTML(exam.name)} - ${exam.date}

</option>

`;

    });

    if (previousValue && exams.some(e => e.id === previousValue)) {
        select.value = previousValue;
    }
}


/* =====================================================
   RESULT GROUP
===================================================== */

function selectResultGroup(group){

    resultGroup = group;

    renderGroupButtons();

    renderResults();

}


/* =====================================================
   RESULTS
===================================================== */
let resultsView = "summary";

let resultSearchText = "";

let selectedResultStudentId = null;
function setResultsView(view){

    resultsView = view;

    document
        .getElementById("resultSummaryBtn")
        .classList.toggle(
            "active",
            view === "summary"
        );

    document
        .getElementById("resultEntryBtn")
        .classList.toggle(
            "active",
            view === "entry"
        );

    selectedResultStudentId = null;

    renderResults();
}


function searchResultStudents(){

    resultSearchText =
        document
        .getElementById("resultStudentSearch")
        .value
        .trim()
        .toLowerCase();

    renderResults();
}


function getResultStudents(){

    let list =
        students.filter(
            s => s.group === resultGroup
        );

    if(!resultSearchText)
        return list;

    return list.filter(s => {

        let name =
            String(s.name || "")
            .toLowerCase();

        let roll =
            String(s.roll || "")
            .toLowerCase();

        return (
            name.includes(resultSearchText) ||
            roll.includes(resultSearchText)
        );

    });
}
function renderResults(){

    let table =
        document.getElementById(
            "resultsTable"
        );

    let head =
        document.getElementById(
            "resultsTableHead"
        );

    table.innerHTML = "";
    head.innerHTML = "";

    let select =
        document.getElementById(
            "examSelect"
        );

    let examId =
        select.value;

    if(!examId){

        head.innerHTML = `
<tr>
<th>Student</th>
<th>Total</th>
<th>%</th>
<th>Grade</th>
<th>Result</th>
</tr>
`;

        table.innerHTML = `
<tr>
<td colspan="5" class="empty">
Create an exam first.
</td>
</tr>
`;

        return;
    }

    if(!results[examId])
        results[examId] = {};

    let list =
        getResultStudents();

    if(list.length === 0){

        head.innerHTML = `
<tr>
<th>Student</th>
<th>Total</th>
<th>%</th>
<th>Grade</th>
<th>Result</th>
</tr>
`;

        table.innerHTML = `
<tr>
<td colspan="5" class="empty">
No students found.
</td>
</tr>
`;

        return;
    }


    /* =========================================
       STUDENT DETAIL VIEW
    ========================================= */

    if(selectedResultStudentId){

        renderResultStudentDetail(
            examId,
            selectedResultStudentId
        );

        return;
    }


    /* =========================================
       SUMMARY VIEW
    ========================================= */

    if(resultsView === "summary"){

        head.innerHTML = `
<tr>
<th>Student</th>
<th>Total /100</th>
<th>%</th>
<th>Grade</th>
<th>Result</th>
</tr>
`;

        list.forEach(s => {

            // Read-only default for display - does NOT touch the shared
            // results object. Writing a placeholder here (without an id)
            // used to get "adopted" as if it were a real saved mark the
            // moment you typed one, permanently breaking that save.
            let r =
                results[examId][s.id] || { english: 0, nepali: 0, math: 0, science: 0 };

            let total =
                Number(r.english || 0) +
                Number(r.nepali || 0) +
                Number(r.math || 0) +
                Number(r.science || 0);

            let percentage =
                total;

            let grade =
                getGrade(percentage);

            let pass =
                Number(r.english || 0) >= 10 &&
                Number(r.nepali || 0) >= 10 &&
                Number(r.math || 0) >= 10 &&
                Number(r.science || 0) >= 10;

            let row =
                document.createElement("tr");

            row.innerHTML = `

<td>
    <div
        class="result-student-summary"
        onclick="openResultStudent('${s.id}')">

        ${studentPhotoHTML(s)}

        <div>
            <b>
                ${escapeHTML(s.name)}
            </b>

            <small>
                Roll ${escapeHTML(s.roll)}
            </small>
        </div>

    </div>
</td>

<td>
    <b>${total}/100</b>
</td>

<td>
    ${percentage.toFixed(1)}%
</td>

<td class="${
    grade === "F"
    ? "grade-fail"
    : "grade-good"
}">
    <b>${grade}</b>
</td>

<td class="${
    pass
    ? "present"
    : "absent"
}">
    ${pass ? "PASS" : "FAIL"}
</td>

`;

            table.appendChild(row);

        });

        return;
    }


    /* =========================================
       ENTER MARKS VIEW
    ========================================= */

    head.innerHTML = `
<tr>
<th>Student</th>
<th>English /25</th>
<th>Nepali /25</th>
<th>Math /25</th>
<th>Science /25</th>
<th>Total /100</th>
<th>%</th>
<th>Grade</th>
<th>Result</th>
</tr>
`;

    list.forEach(s => {

        // Read-only default for display - does NOT touch the shared
        // results object (see the other occurrence of this pattern above
        // for why that mattered).
        let r =
            results[examId][s.id] || { english: 0, nepali: 0, math: 0, science: 0 };

        let total =
            Number(r.english || 0) +
            Number(r.nepali || 0) +
            Number(r.math || 0) +
            Number(r.science || 0);

        let percentage =
            total;

        let grade =
            getGrade(percentage);

        let pass =
            Number(r.english || 0) >= 10 &&
            Number(r.nepali || 0) >= 10 &&
            Number(r.math || 0) >= 10 &&
            Number(r.science || 0) >= 10;

        table.innerHTML += `

<tr data-student-id="${s.id}">

<td>
${studentPhotoHTML(s)}
<b>${escapeHTML(s.name)}</b>
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.english}"
oninput="updateMark(
'${examId}',
'${s.id}',
'english',
this.value,
this
)">
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.nepali}"
oninput="updateMark(
'${examId}',
'${s.id}',
'nepali',
this.value,
this
)">
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.math}"
oninput="updateMark(
'${examId}',
'${s.id}',
'math',
this.value,
this
)">
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.science}"
oninput="updateMark(
'${examId}',
'${s.id}',
'science',
this.value,
this
)">
</td>

<td>
<b>${total}/100</b>
</td>

<td>
${percentage.toFixed(1)}%
</td>

<td class="${
    grade === "F"
    ? "grade-fail"
    : "grade-good"
}">
<b>${grade}</b>
</td>

<td class="${
    pass
    ? "present"
    : "absent"
}">
${pass ? "PASS" : "FAIL"}
</td>

</tr>
`;

    });

}
function openResultStudent(studentId){

    selectedResultStudentId =
        studentId;

    renderResults();
}


function renderResultStudentDetail(
    examId,
    studentId
){

    let table =
        document.getElementById(
            "resultsTable"
        );

    let head =
        document.getElementById(
            "resultsTableHead"
        );

    let student =
        students.find(
            s => s.id === studentId
        );

    if(!student){
        selectedResultStudentId = null;
        renderResults();
        return;
    }

    // Read-only default for display - does NOT touch the shared results
    // object (a placeholder without a proper id here used to get
    // "adopted" as the real saved record the moment a mark was typed,
    // and IndexedDB then permanently refused to save it).
    let r =
        results[examId][studentId] || { english: 0, nepali: 0, math: 0, science: 0 };

    let total =
        Number(r.english || 0) +
        Number(r.nepali || 0) +
        Number(r.math || 0) +
        Number(r.science || 0);

    let percentage =
        total;

    let grade =
        getGrade(percentage);

    let pass =
        Number(r.english || 0) >= 10 &&
        Number(r.nepali || 0) >= 10 &&
        Number(r.math || 0) >= 10 &&
        Number(r.science || 0) >= 10;


    head.innerHTML = `
<tr>
<th colspan="2">
    Student Result
</th>
</tr>
`;


    table.innerHTML = `

<tr>
<td colspan="2">

<div class="result-detail-header">

    <button
        class="result-back-button"
        onclick="closeResultStudentDetail()">
        ← Back
    </button>

    <div class="result-detail-student">

        ${studentPhotoHTML(student)}

        <div>

            <h3>
                ${escapeHTML(student.name)}
            </h3>

            <p>
                Class ${escapeHTML(student.className)}
                • Roll ${escapeHTML(student.roll)}
                • Group ${escapeHTML(student.group)}
            </p>

        </div>

    </div>

</div>

</td>
</tr>


<tr>
<td>
    English
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.english}"
oninput="updateMark(
'${examId}',
'${studentId}',
'english',
this.value,
this
)">
<span>/25</span>
</td>
</tr>


<tr>
<td>
    Nepali
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.nepali}"
oninput="updateMark(
'${examId}',
'${studentId}',
'nepali',
this.value,
this
)">
<span>/25</span>
</td>
</tr>


<tr>
<td>
    Math
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.math}"
oninput="updateMark(
'${examId}',
'${studentId}',
'math',
this.value,
this
)">
<span>/25</span>
</td>
</tr>


<tr>
<td>
    Science
</td>

<td>
<input
class="marks-input"
type="number"
min="0"
max="25"
inputmode="numeric"
value="${r.science}"
oninput="updateMark(
'${examId}',
'${studentId}',
'science',
this.value,
this
)">
<span>/25</span>
</td>
</tr>


<tr>
<td>
    <b>Total</b>
</td>

<td>
    <b>${total}/100</b>
</td>
</tr>


<tr>
<td>
    Percentage
</td>

<td>
    ${percentage.toFixed(1)}%
</td>
</tr>


<tr>
<td>
    Grade
</td>

<td class="${
    grade === "F"
    ? "grade-fail"
    : "grade-good"
}">
    <b>${grade}</b>
</td>
</tr>


<tr>
<td>
    Result
</td>

<td class="${
    pass
    ? "present"
    : "absent"
}">
    <b>${pass ? "PASS" : "FAIL"}</b>
</td>
</tr>

`;

}


function closeResultStudentDetail(){

    selectedResultStudentId =
        null;

    renderResults();

}


function refreshResultDetail(
    examId,
    studentId
){

    if(
        selectedResultStudentId !==
        studentId
    )
        return;

    renderResultStudentDetail(
        examId,
        studentId
    );

}


/* =====================================================
   UPDATE MARK
===================================================== */
async function updateMark(
    examId,
    studentId,
    subject,
    value,
    input
){

    let mark = Number(value);
    if(isNaN(mark)) mark = 0;
    mark = Math.max(0, Math.min(25, mark));

    if(!results[examId]) results[examId] = {};

    // If this entry doesn't exist yet, OR exists but is somehow missing
    // its id (e.g. a leftover corrupted entry from a previous bug), give
    // it a fresh id now rather than silently reusing a broken one forever.
    if(!results[examId][studentId] || !results[examId][studentId].id){
        results[examId][studentId] = {
            ...(results[examId][studentId] || {}),
            id: RFT.newId(),
            english: (results[examId][studentId] || {}).english || 0,
            nepali: (results[examId][studentId] || {}).nepali || 0,
            math: (results[examId][studentId] || {}).math || 0,
            science: (results[examId][studentId] || {}).science || 0,
            createdAt: new Date().toISOString()
        };
    }

    results[examId][studentId][subject] = mark;

    let result = results[examId][studentId];

    let total =
        Number(result.english || 0) +
        Number(result.nepali || 0) +
        Number(result.math || 0) +
        Number(result.science || 0);

    result.total = total;

    const row = {
        id: result.id,
        student_id: studentId,
        exam_id: examId,
        english: Number(result.english || 0),
        nepali: Number(result.nepali || 0),
        maths: Number(result.math || 0),
        science: Number(result.science || 0),
        total: total,
        updated_at: new Date().toISOString()
    };
    if (result.createdAt) row.created_at = result.createdAt;

    // Local-first: write + queue, no live "does it exist yet" round trip
    // needed - the id is known client-side so upsert always does the
    // right thing whether this is a new mark or an edit.
    await RFT.put("results", row);
    await RFT.enqueue("results", "upsert", row);
    saveAll();

    if(selectedResultStudentId === studentId){
        refreshResultDetail(examId, studentId);
    }
    else{
        updateResultRow(examId, studentId);
    }
}




/* =====================================================
   UPDATE RESULT ROW
===================================================== */

function updateResultRow(
    examId,
    studentId
){

    let row =
        document.querySelector(
            `tr[data-student-id="${studentId}"]`
        );


    if(!row)
        return;


    let r =
        results[examId][studentId];


    let total =

        Number(r.english || 0) +
        Number(r.nepali || 0) +
        Number(r.math || 0) +
        Number(r.science || 0);


    let percentage = total;


    let grade =
        getGrade(percentage);


    let pass =

        Number(r.english || 0) >= 10 &&
        Number(r.nepali || 0) >= 10 &&
        Number(r.math || 0) >= 10 &&
        Number(r.science || 0) >= 10;


    row.cells[5].innerHTML =
        `<b>${total}/100</b>`;


    row.cells[6].innerText =
        percentage.toFixed(1) + "%";


    row.cells[7].innerHTML =
        `<b>${grade}</b>`;


    row.cells[7].className =
        grade === "F"
        ? "grade-fail"
        : "grade-good";


    row.cells[8].innerText =
        pass
        ? "PASS"
        : "FAIL";


    row.cells[8].className =
        pass
        ? "present"
        : "absent";

}


/* =====================================================
   GRADES
===================================================== */

function getGrade(p){

    if(p >= 90) return "A+";
    if(p >= 80) return "A";
    if(p >= 70) return "B+";
    if(p >= 60) return "B";
    if(p >= 50) return "C+";
    if(p >= 40) return "C";

    return "F";

}


/* =====================================================
   STUDENT HISTORY SEARCH
===================================================== */

function searchHistoryStudents(){

    let input =
        document.getElementById(
            "historySearch"
        );


    let search =
        input.value
        .trim()
        .toLowerCase();


    let container =
        document.getElementById(
            "historySearchResults"
        );


    if(!search){

        container.innerHTML = `

<div class="empty">

Start typing to search students.

</div>

`;

        return;

    }


    let matches =
        students.filter(s=>{

            let name =
                String(s.name || "")
                .toLowerCase();

            let roll =
                String(s.roll || "")
                .toLowerCase();

            let className =
                String(s.className || "")
                .toLowerCase();

            let parent =
                String(s.parent || "")
                .toLowerCase();

            let phone =
                String(s.phone || "")
                .toLowerCase();

            let group =
                String(s.group || "")
                .toLowerCase();


            return (

                name.includes(search) ||

                roll.includes(search) ||

                className.includes(search) ||

                parent.includes(search) ||

                phone.includes(search) ||

                group.includes(search)

            );

        });


    if(matches.length === 0){

        container.innerHTML = `

<div class="empty">

❌ No matching student found.

</div>

`;

        return;

    }


    let displayMatches =
        matches.slice(0,50);


    container.innerHTML = "";


    displayMatches.forEach(student=>{

        let item =
            document.createElement("div");


        item.className =
            "history-student-item";


        if(
            selectedHistoryStudentId ===
            student.id
        ){

            item.classList.add("active");

        }


        let photoHTML;


        if(student.photo){

            photoHTML = `

<img
src="${escapeHTML(student.photo)}"
alt="${escapeHTML(student.name)}">

`;

        }
        else{

            photoHTML = `

<div class="history-avatar">
👤
</div>

`;

        }


        item.innerHTML = `

${photoHTML}

<div class="history-student-info">

<strong>
${escapeHTML(student.name)}
</strong>

<span>

Class ${escapeHTML(student.className)}

&nbsp; • &nbsp;

Roll ${escapeHTML(student.roll)}

&nbsp; • &nbsp;

Group ${escapeHTML(student.group)}

</span>

</div>

`;


        item.onclick = function(){

            selectHistoryStudent(
                student.id
            );

        };


        container.appendChild(item);

    });


    if(matches.length > 50){

        let more =
            document.createElement("div");

        more.className = "empty";

        more.innerHTML =
            "Showing first 50 matches. Refine your search.";

        container.appendChild(more);

    }

}


/* =====================================================
   SELECT HISTORY STUDENT
===================================================== */

function selectHistoryStudent(id){

    selectedHistoryStudentId = id;
    historyAttendanceMonth = historyCurrentMonth();   // newly selected student starts on the current local month


    let student =
        students.find(
            s => s.id === id
        );


    if(!student)
        return;


    let search =
        document.getElementById(
            "historySearch"
        );


    search.value =
        student.name;


    let selected =
        document.getElementById(
            "historySelected"
        );


    selected.style.display =
        "block";


    selected.innerHTML =

        "👤 Selected: <b>" +
        escapeHTML(student.name) +
        "</b> — Class " +
        escapeHTML(student.className) +
        ", Roll " +
        escapeHTML(student.roll) +
        ", Group " +
        escapeHTML(student.group);


    searchHistoryStudents();


    renderStudentHistory();

}


/* =====================================================
   STUDENT HISTORY
===================================================== */

/* Month filter for the Attendance Summary / Date-Status table below.
   Months are plain "YYYY-MM" strings compared against the stored
   "YYYY-MM-DD" attendance keys, so no Date parsing / timezone shift. */
const HISTORY_MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];

function historyCurrentMonth() {
    return today().slice(0, 7);   // device-local month (today() is local, never UTC)
}

function historySelectedMonth() {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(historyAttendanceMonth || "")
        ? historyAttendanceMonth
        : historyCurrentMonth();
}

function historyMonthLabel(month) {   // "2026-10" -> "October 2026"
    let m = /^(\d{4})-(\d{2})$/.exec(month);
    return m ? HISTORY_MONTH_NAMES[+m[2] - 1] + " " + m[1] : month;
}

function setHistoryAttendanceMonth(value) {
    historyAttendanceMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(value || "") ? value : historyCurrentMonth();
    renderStudentHistory();   // same student; only this view re-renders
}

function renderStudentHistory() {

    if (!selectedHistoryStudentId) {
        document.getElementById("studentHistoryContent").innerHTML = `
            <div class="panel">
                <div class="empty">
                    🔎 Search for a student above to view their complete history.
                </div>
            </div>
        `;
        return;
    }

    let id = selectedHistoryStudentId;
    let student = students.find(s => s.id === id);

    if (!student) {
        document.getElementById("studentHistoryContent").innerHTML = "";
        return;
    }

    let content = document.getElementById("studentHistoryContent");

    let month = historySelectedMonth();
    let monthPrefix = month + "-";
    let present = 0;
    let absent = 0;
    let lifetimePresent = 0;   // all months: only feeds the existing top "Attendance" card
    let lifetimeAbsent = 0;
    let attendanceRows = "";

    Object.keys(attendance)
        .sort()
        .reverse()
        .forEach(date => {
            let status = attendance[date][id];
            if (!status) return;

            if (status === "present") lifetimePresent++;
            if (status === "absent") lifetimeAbsent++;

            // Attendance Summary + Date/Status rows show the selected month only.
            if (!date.startsWith(monthPrefix)) return;

            if (status === "present") present++;
            if (status === "absent") absent++;

            attendanceRows += `
                <tr>
                    <td>${date}</td>
                    <td class="${status === "present" ? "present" : "absent"}">
                        ${status === "present" ? "Present ✓" : "Absent ✗"}
                    </td>
                </tr>
            `;
        });

    let totalAttendance = present + absent;
    let attendancePercent = totalAttendance === 0 ? 0 : (present / totalAttendance) * 100;
    let lifetimeTotal = lifetimePresent + lifetimeAbsent;
    let lifetimePercent = lifetimeTotal === 0 ? 0 : (lifetimePresent / lifetimeTotal) * 100;

    /* FEE HISTORY */
    let feeRows = "";
    fees
        .filter(f => f.studentId === id)
        .slice()
        .reverse()
        .forEach(f => {
            feeRows += `
                <tr>
                    <td>${escapeHTML(f.month)}</td>
                    <td>Rs. ${f.amount}</td>
                    <td class="paid">Paid</td>
                    <td>${escapeHTML(f.paidDate)}</td>
                </tr>
            `;
        });

    /* EXAM HISTORY (ALL EXAMS SHOWN) */
    let examRows = "";
    let examsTaken = 0;
    let percentageTotal = 0;

    exams
        .slice()
        .reverse()
        .forEach(exam => {
            let r = results[exam.id] ? results[exam.id][id] : null;

            let total = 0;
            let percentage = 0;
            let grade = "F";
            let pass = false;

            if (r) {
                total =
                    Number(r.english || 0) +
                    Number(r.nepali || 0) +
                    Number(r.math || 0) +
                    Number(r.science || 0);

                percentage = total;
                grade = typeof getGrade === "function" ? getGrade(percentage) : "F";

                pass =
                    Number(r.english || 0) >= 10 &&
                    Number(r.nepali || 0) >= 10 &&
                    Number(r.math || 0) >= 10 &&
                    Number(r.science || 0) >= 10;

                examsTaken++;
                percentageTotal += total;
            }

            examRows += `
                <tr>
                    <td>${escapeHTML(exam.name)}</td>
                    <td>${exam.date || "N/A"}</td>
                    <td>${total}/100</td>
                    <td>${percentage.toFixed(1)}%</td>
                    <td>
                        <span class="${grade === "F" ? "grade-fail" : "grade-good"}">
                            <b>${grade}</b>
                        </span>
                    </td>
                    <td class="${pass ? "present" : "absent"}">
                        ${pass ? "PASS" : "FAIL"}
                    </td>
                </tr>
            `;
        });

    let totalFees = fees
        .filter(f => f.studentId === id)
        .reduce((sum, f) => sum + Number(f.amount || 0), 0);

    let averagePercentage = exams.length === 0 ? 0 : percentageTotal / exams.length;

    /* DISPLAY */
    content.innerHTML = `
        <div class="panel">
            <div class="student-profile">
                ${studentPhotoHTML(student, "student-photo-large")}
                <div class="recent-student-info">
                    <h4>${escapeHTML(student.name)}</h4>
                    <div class="recent-student-meta">
                        <span>Class ${escapeHTML(student.className)}</span>
                        <span>Roll ${escapeHTML(student.roll)}</span>
                        <span>Group ${escapeHTML(student.group)}</span>
                    </div>
                    <div class="recent-student-contact">
                        👨‍👩‍👦 ${escapeHTML(student.parent || "Not provided")} &nbsp;•&nbsp; 📞 ${phoneLinkHTML(student.phone)}
                    </div>
                    <div class="recent-student-contact">
                        🗓️ Joined ${escapeHTML(student.joined || "Not available")}
                    </div>
                </div>
            </div>
        </div>

        <!-- QUICK SUMMARY -->
        <div class="history-summary-grid">
            <div class="history-summary-card">
                <div class="history-summary-icon">📅</div>
                <div>
                    <span>Attendance</span>
                    <strong>${lifetimePercent.toFixed(1)}%</strong>
                </div>
            </div>

            <div class="history-summary-card">
                <div class="history-summary-icon">💰</div>
                <div>
                    <span>Total Fees</span>
                    <strong>Rs. ${totalFees}</strong>
                </div>
            </div>

            <div class="history-summary-card">
                <div class="history-summary-icon">📝</div>
                <div>
                    <span>Exams Graded</span>
                    <strong>${examsTaken}/${exams.length}</strong>
                </div>
            </div>

            <div class="history-summary-card">
                <div class="history-summary-icon">📊</div>
                <div>
                    <span>Average</span>
                    <strong>${averagePercentage.toFixed(1)}%</strong>
                </div>
            </div>
        </div>

        <div class="panel">
            <h3>📅 Attendance Summary</h3>
            <div class="month-box" style="margin-bottom:10px;">
                <label for="historyAttendanceMonth"><b>Month:</b></label>
                <input type="month" id="historyAttendanceMonth" value="${month}" onchange="setHistoryAttendanceMonth(this.value)">
            </div>
            <p>Present: <b class="present">${present}</b></p>
            <p>Absent: <b class="absent">${absent}</b></p>
            <p>Total Recorded: <b>${totalAttendance}</b></p>
            <p>Attendance: <b>${attendancePercent.toFixed(1)}%</b></p>
            <br>
            <table>
                <thead>
                    <tr><th>Date</th><th>Status</th></tr>
                </thead>
                <tbody>
                    ${attendanceRows || `<tr><td colspan="2" class="empty">No attendance records for ${escapeHTML(historyMonthLabel(month))}.</td></tr>`}
                </tbody>
            </table>
        </div>

        <div class="panel">
            <h3>💰 Fee History</h3>
            <div class="table-scroll">
            <table>
                <thead>
                    <tr><th>Month</th><th>Amount</th><th>Status</th><th>Paid Date</th></tr>
                </thead>
                <tbody>
                    ${feeRows || `<tr><td colspan="4" class="empty">No fee records.</td></tr>`}
                </tbody>
            </table>
            </div>
        </div>

        <div class="panel">
            <h3>📝 Exam History</h3>
            <div class="table-scroll">
            <table>
                <thead>
                    <tr>
                        <th>Exam</th>
                        <th>Date</th>
                        <th>Total</th>
                        <th>Percentage</th>
                        <th>Grade</th>
                        <th>Result</th>
                    </tr>
                </thead>
                <tbody>
                    ${examRows || `<tr><td colspan="6" class="empty">No exams found.</td></tr>`}
                </tbody>
            </table>
            </div>
        </div>
    `;
}


/* =====================================================
   DASHBOARD
===================================================== */
function renderDashboard(){

    let dashboardDateEl = document.getElementById("dashboardDate");
    if (dashboardDateEl) {
        dashboardDateEl.innerText = new Date().toLocaleDateString(undefined, {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric"
        });
    }

    document.getElementById("totalStudents").innerText = students.length;

    /* Group cards - one per actual group, A/B/C first if present, then
       whichever other groups exist, so this keeps working no matter how
       many groups get added later. */
    let groupStatContainer = document.getElementById("dashboardGroupStats");
    if (groupStatContainer) {
        let orderedNames = groups;

        groupStatContainer.innerHTML = orderedNames.map(name => {
            let count = students.filter(s => s.group === name).length;
            return `
<div class="group-stat-card">
    <div class="group-stat-icon">${escapeHTML(name)}</div>
    <div class="group-stat-info">
        <span>GROUP ${escapeHTML(name.toUpperCase())}</span>
        <strong>${count}</strong>
        <small>Students</small>
    </div>
    <div class="group-stat-decoration">${escapeHTML(name)}</div>
</div>
`;
        }).join("");
    }

    /* Today's attendance */
    let date = today();
    let todayData = attendance[date] || {};

    let present = Object.values(todayData).filter(v => v === "present").length;
    let absent = Object.values(todayData).filter(v => v === "absent").length;

    document.getElementById("presentToday").innerText = present;
    document.getElementById("absentToday").innerText = absent;

    /* Total donations / income received (was "Total Fees" - this NGO
       doesn't charge tuition fees, so this now reflects the Financial
       Management section's income total instead). */
    let totalDonations = finance
        .filter(f => f.type === "income")
        .reduce((sum, f) => sum + Number(f.amount || 0), 0);
    document.getElementById("dashboardTotalFees").innerText = "Rs. " + totalDonations;

    /* Total exams */
    document.getElementById("dashboardTotalExams").innerText = exams.length;

    /* Overall attendance */
    let overallPresent = 0;
    let overallAbsent = 0;

    Object.values(attendance).forEach(day => {
        Object.values(day).forEach(status => {
            if(status === "present") overallPresent++;
            if(status === "absent") overallAbsent++;
        });
    });

    let totalAttendance = overallPresent + overallAbsent;
    let overallPercentage = totalAttendance === 0 ? 0 : (overallPresent / totalAttendance) * 100;

    document.getElementById("dashboardAttendance").innerText = overallPercentage.toFixed(1) + "%";

    /* Students with records */
    let studentsWithRecords = new Set();

    Object.values(attendance).forEach(day => {
        Object.keys(day).forEach(studentId => {
            studentsWithRecords.add(studentId);
        });
    });

    fees.forEach(fee => {
        studentsWithRecords.add(fee.studentId);
    });

    Object.values(results).forEach(examResults => {
        Object.keys(examResults).forEach(studentId => {
            studentsWithRecords.add(studentId);
        });
    });

    document.getElementById("dashboardStudentsWithRecords").innerText = studentsWithRecords.size;

    /* Recent students (Compact Grid Layout) */
    let container = document.getElementById("dashboardStudents");
    if (!container) return;

    let recentStudents = students.slice(-10).reverse();

    if (recentStudents.length === 0) {
        container.innerHTML = `<div class="empty">No recent students added yet.</div>`;
        return;
    }

    let html = `<div class="recent-students-grid">`;

    recentStudents.forEach(s => {
        html += `
            <div class="recent-student-card">
                ${studentPhotoHTML(s, "recent-student-avatar")}
                <div class="recent-student-info">
                    <strong>${escapeHTML(s.name)}</strong>
                    <div class="recent-student-meta">
                        <span>Class ${escapeHTML(s.className)}</span>
                        <span>Roll ${escapeHTML(s.roll)}</span>
                        <span>Group ${escapeHTML(s.group)}</span>
                    </div>
                    <div class="recent-student-contact">
                        👨‍👩‍👦 ${escapeHTML(s.parent || "N/A")} | 📞 ${phoneLinkHTML(s.phone, "N/A")}
                    </div>
                </div>
            </div>
        `;
    });

    html += `</div>`;
    container.innerHTML = html;
}

/* Data Summary counts on the Backup screen (previously static "0"
   placeholders that no code ever updated). */
function renderBackupSummary(){
    let studentsEl = document.getElementById("backupStudents");
    let attendanceEl = document.getElementById("backupAttendance");
    let feesEl = document.getElementById("backupFees");
    let financeEl = document.getElementById("backupFinance");
    let examsEl = document.getElementById("backupExams");
    let groupsEl = document.getElementById("backupGroups");

    if(studentsEl) studentsEl.innerText = students.length;
    if(attendanceEl) attendanceEl.innerText = Object.keys(attendanceIds).length;
    if(feesEl) feesEl.innerText = fees.length;
    if(financeEl) financeEl.innerText = finance.length;
    if(examsEl) examsEl.innerText = exams.length;
    if(groupsEl) groupsEl.innerText = groups.length;
}


/* =====================================================
   BACKUP
===================================================== */
async function exportData(){

    if(denyIfNotOwner(true, "Backup is restricted to the owner account.")) return;

    try{

        const [
            studentsResponse,
            attendanceResponse,
            feesResponse,
            examsResponse,
            resultsResponse,
            groupsResponse,
            financeResponse,
            eventsResponse
        ] = await Promise.all([

            supabaseClient
                .from("students")
                .select("*"),

            supabaseClient
                .from("attendance")
                .select("*"),

            supabaseClient
                .from("fees")
                .select("*"),

            supabaseClient
                .from("exams")
                .select("*"),

            supabaseClient
                .from("results")
                .select("*"),

            supabaseClient
                .from("groups")
                .select("*")
                .order("id", { ascending: true }),

            // Finance is owner-only. Supabase RLS already enforces this at
            // the database level (finance has an Owner-only policy and no
            // policy at all for any other role), so a Teacher session is
            // blocked server-side regardless of this check. This isOwner()
            // check is defense-in-depth / UI gating on top of that - it
            // just avoids a non-owner session requesting data it can't
            // read anyway, not the thing keeping it out.
            isOwner()
                ? supabaseClient.from("finance").select("*")
                : Promise.resolve({ data: [], error: null }),

            supabaseClient
                .from("events")
                .select("*")

        ]);


        if(studentsResponse.error)
            throw studentsResponse.error;

        if(attendanceResponse.error)
            throw attendanceResponse.error;

        if(feesResponse.error)
            throw feesResponse.error;

        if(examsResponse.error)
            throw examsResponse.error;

        if(resultsResponse.error)
            throw resultsResponse.error;

        if(groupsResponse.error)
            throw groupsResponse.error;

        if(financeResponse.error)
            throw financeResponse.error;

        if(eventsResponse.error)
            throw eventsResponse.error;


        let backup = {

            students:
                studentsResponse.data || [],

            attendance:
                attendanceResponse.data || [],

            fees:
                feesResponse.data || [],

            exams:
                examsResponse.data || [],

            results:
                resultsResponse.data || [],

            groups:
                groupsResponse.data || [],

            finance:
                financeResponse.data || [],

            events:
                eventsResponse.data || [],

            backupDate:
                new Date().toISOString()

        };


        let blob =
            new Blob(
                [
                    JSON.stringify(
                        backup,
                        null,
                        2
                    )
                ],
                {
                    type:
                        "application/json"
                }
            );


        let url =
            URL.createObjectURL(blob);


        let a =
            document.createElement("a");


        a.href = url;


        a.download =
            "rampur-free-tuition-backup-" +
            today() +
            ".json";


        a.click();


        URL.revokeObjectURL(url);


        alert(
            "Cloud backup downloaded successfully."
        );

    }

    catch(error){

        console.error(
            "BACKUP ERROR:",
            error
        );

        alert(
            "Could not create backup:\n" +
            error.message
        );

    }

}

/* =====================================================
   IMPORT BACKUP
===================================================== */

async function importData(){

    if(denyIfNotOwner(true, "Restore is restricted to the owner account.")) return;

    let file =
        document.getElementById(
            "importFile"
        ).files[0];

    if(!file){
        alert(
            "Please select a backup file first."
        );
        return;
    }

    let reader =
        new FileReader();

    reader.onload = async function(e){

        try{

            let data =
                JSON.parse(
                    e.target.result
                );

            // Backups made before Financial Management existed won't have a
            // "finance" array - treat that as simply no financial records
            // to restore, rather than rejecting the whole (otherwise valid)
            // backup file.
            if(data && !Array.isArray(data.finance)){
                data.finance = [];
            }

            // Backups made before Events & Notices existed won't have an
            // "events" array either - same treatment as finance above.
            if(data && !Array.isArray(data.events)){
                data.events = [];
            }

            if(
                !data ||
                !Array.isArray(data.students) ||
                !Array.isArray(data.attendance) ||
                !Array.isArray(data.fees) ||
                !Array.isArray(data.exams) ||
                !Array.isArray(data.results) ||
                !Array.isArray(data.groups) ||
                !Array.isArray(data.finance) ||
                !Array.isArray(data.events)
            ){

                alert(
                    "Invalid cloud backup file."
                );

                return;
            }


            let confirmed =
                confirm(
                    "⚠️ WARNING!\n\n" +
                    "This will DELETE your current cloud data and replace it with this backup.\n\n" +
                    "Students, attendance, fees, exams, results, groups and events/notices will be replaced" +
                    (isOwner() ? ", along with financial records." : ". (Financial records are owner-only and are not affected by your account.)") + "\n\n" +
                    "Are you absolutely sure?"
                );

            if(!confirmed)
                return;


            /* =========================
               RESTORE (single atomic transaction)

               Stage 8D-2: the destructive multi-request delete/insert
               sequence that used to live here has been replaced by one
               call to the server-side "restore_backup" RPC (created and
               verified in Stage 8D-1). That function performs the exact
               same delete+insert sequence across all eight tables, but
               as ONE PostgreSQL transaction: on any failure, Postgres
               itself rolls back everything the function did - nothing
               partial can ever remain. Owner-only access and Finance's
               owner-only protection are enforced the same way they
               always were: by RLS, evaluated against the real caller,
               since the RPC runs as SECURITY INVOKER (not DEFINER).
               This function does not - and must not - attempt its own
               rollback/retry/fallback here; the RPC already owns that
               guarantee.
               ========================= */

            let { data: restoreResult, error: restoreError } =
                await supabaseClient.rpc("restore_backup", { payload: data });

            if (restoreError) throw restoreError;


            /* =========================
               RELOAD EVERYTHING

               (Previously called six/seven separate
               loadXFromSupabase() helpers here that were never
               actually defined anywhere in this file - every
               restore threw a ReferenceError at this point and
               reported "Restore failed" below, even though the
               delete+insert above had already succeeded on
               Supabase. Fixed by reusing the sync functions that
               do exist and already do this correctly: pull the
               fresh server data back into IndexedDB, reload it
               into memory, then re-render.)
               ========================= */

            selectedHistoryStudentId =
                null;

            await pullAllFromSupabase();
            await pullFinanceFromSupabase();
            await loadAllFromLocal();
            applyOwnerVisibility();
            renderAll();


            document.getElementById(
                "importFile"
            ).value = "";


            alert(
                "✅ Cloud backup restored successfully!"
            );

        }

        catch(error){

            console.error(
                "RESTORE ERROR:",
                error
            );

            alert(
                "❌ Restore failed. No changes were committed because the restore is atomic.\n\n" +
                error.message +
                "\n\n" +
                "Check the browser console for details."
            );

        }

    };


    reader.readAsText(file);

}

/* =====================================================
   ESCAPE HTML
===================================================== */

function escapeHTML(value){

    return String(value ?? "")
        .replace(/&/g,"&amp;")
        .replace(/</g,"&lt;")
        .replace(/>/g,"&gt;")
        .replace(/"/g,"&quot;")
        .replace(/'/g,"&#039;");

}


/* =====================================================
   PHONE -> tel: LINK (safe)

   Renders the phone number as tappable text that opens the
   Android dialer. Two layers of safety: the visible text goes
   through escapeHTML like anywhere else user input is shown,
   and the tel: URI itself is built from a separately-sanitized
   copy that only ever contains digits/+/-/spaces/parentheses,
   so nothing in the field can break out of the href attribute
   or turn into some other URI scheme.
===================================================== */

function phoneLinkHTML(phone, fallbackText){

    let raw = String(phone ?? "").trim();

    if(!raw){
        return escapeHTML(fallbackText ?? "Not provided");
    }

    let safeTel = raw.replace(/[^\d+\-\s()]/g, "");

    if(!safeTel){
        return escapeHTML(raw);
    }

    return `<a href="tel:${escapeHTML(safeTel)}" class="phone-link">${escapeHTML(raw)}</a>`;

}


/* =====================================================
   EVENTS & NOTICES

   Same offline-first pattern as everything else: write to
   IndexedDB + in-memory immediately, queue the change, try to
   sync now if online (saveAll()). Nothing here talks to Supabase
   directly except through the existing generic outbox.

   Permissions: Owner can add/edit/delete; Teacher can view only.
   This mirrors Finance's denyIfNotOwner() guard on every write,
   but (unlike Finance) the section and its data stay visible to
   Teachers - only the write paths and the per-card ⋮ menu are
   gated. Supabase RLS on the "events" table should also restrict
   insert/update/delete to the owner role, the same way it does
   for "finance" - this client-side check is a UI convenience, not
   the real security boundary.
===================================================== */

const EVENT_TYPE_ICONS = {
    "Event": "📅",
    "Notice": "📢",
    "Exam": "📝",
    "Holiday": "🏖️",
    "Meeting": "🤝",
    "Class": "📚",
    "Result": "🏆",
    "Important": "❗",
    "Other": "🔔"
};

const EVENT_PRIORITY_ICONS = {
    "Urgent": "🔴",
    "Important": "🟠",
    "Normal": "⚪"
};

function eventTypeIcon(type){
    return EVENT_TYPE_ICONS[type] || "🔔";
}

function eventPriorityIcon(priority){
    return EVENT_PRIORITY_ICONS[priority] || "⚪";
}

function formatEventDate(dateStr){
    if(!dateStr) return "";
    try{
        return new Date(dateStr + "T00:00:00").toLocaleDateString(undefined, {
            year: "numeric", month: "short", day: "numeric"
        });
    } catch(e){
        return dateStr;
    }
}

/* ===== Stage WhatsApp-share BEGIN =====
   "Share on WhatsApp" for event cards. Read-only: builds a plain-text
   message from the stored event and opens https://wa.me/?text=... so the
   user picks the contact/group and presses send themselves. Nothing is
   sent automatically, no permissions are requested, and nothing is read
   from or written to IndexedDB / Supabase. Needs a connection only for the
   link itself (WhatsApp / browser), not for building the message. */

const WA_SHARE_MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const WA_SHARE_DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const WA_SHARE_MAX_DESC = 1500;

/* English date from a stored YYYY-MM-DD, using integer/UTC math only
   (no new Date("YYYY-MM-DD") parsing, so no timezone shift). Falls back to
   the raw string if it is not a valid calendar date. */
function whatsappFormatDate(dateStr){
    let raw = String(dateStr ?? "").trim();
    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if(!m) return raw;
    let y = +m[1], mo = +m[2], d = +m[3];
    let t = new Date(Date.UTC(y, mo - 1, d));
    if(t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return raw;
    return WA_SHARE_DAYS[t.getUTCDay()] + ", " + d + " " + WA_SHARE_MONTHS[mo - 1] + " " + y;
}

/* "14:30" -> "2:30 PM". Anything unexpected is returned as stored. */
function whatsappFormatTime(timeStr){
    let raw = String(timeStr ?? "").trim();
    let m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw);
    if(!m) return raw;
    let h = +m[1], min = m[2];
    if(h > 23 || +min > 59) return raw;
    let suffix = h >= 12 ? "PM" : "AM";
    let h12 = h % 12 === 0 ? 12 : h % 12;
    return h12 + ":" + min + " " + suffix;
}

/* Builds the share text. Missing fields are simply left out. */
function buildEventWhatsAppMessage(ev){
    if(!ev) return "";
    let clean = v => String(v ?? "").replace(/\r\n?/g, "\n").trim();
    let title = clean(ev.title).replace(/\*/g, "").replace(/\s*\n\s*/g, " ");
    let lines = [];
    lines.push(eventTypeIcon(ev.type) + " *" + (title || "Untitled") + "*");
    if(clean(ev.type)) lines.push("Type: " + clean(ev.type));
    if(clean(ev.date)) lines.push("📅 Date: " + whatsappFormatDate(ev.date));
    if(clean(ev.time)) lines.push("🕐 Time: " + whatsappFormatTime(ev.time));
    if(clean(ev.location)) lines.push("📍 Venue: " + clean(ev.location).replace(/\s*\n\s*/g, ", "));
    let desc = clean(ev.description);
    if(desc){
        if(desc.length > WA_SHARE_MAX_DESC) desc = desc.slice(0, WA_SHARE_MAX_DESC).replace(/[\uD800-\uDBFF]$/, "") + "…";
        lines.push("");
        lines.push(desc);
    }
    return lines.join("\n");
}

function buildWhatsAppShareUrl(message){
    let text;
    try{
        text = encodeURIComponent(message);
    } catch(e){
        // lone surrogate in user text would throw; drop it and retry
        text = encodeURIComponent(String(message).replace(/[\uD800-\uDFFF]/g, ""));
    }
    return "https://wa.me/?text=" + text;
}

function shareEventOnWhatsApp(eventId){
    let ev = events.find(e => String(e.id) === String(eventId));
    if(!ev){
        alert("This event could not be found.");
        return;
    }
    if(typeof navigator !== "undefined" && navigator.onLine === false){
        alert("You appear to be offline. Connect to the internet to share on WhatsApp.");
        return;
    }
    let a = document.createElement("a");
    a.href = buildWhatsAppShareUrl(buildEventWhatsAppMessage(ev));
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
}
/* ===== Stage WhatsApp-share END ===== */

/* =========================
   ADD / EDIT (one form, same pattern as the rest of the app)
========================= */

function resetEventForm(){
    editingEventId = null;

    document.getElementById("eventTitle").value = "";
    document.getElementById("eventDate").value = "";
    document.getElementById("eventTime").value = "";
    document.getElementById("eventLocation").value = "";
    document.getElementById("eventDescription").value = "";
    document.getElementById("eventTargetGroup").value = "";
    document.getElementById("eventType").value = "Event";
    document.getElementById("eventPriority").value = "Normal";

    const saveBtn = document.getElementById("eventSaveButton");
    if(saveBtn) saveBtn.innerText = "+ Add Event / Notice";
}

function editEvent(id){
    if(denyIfNotOwner(true, "Only the owner can edit events.")) return;

    let ev = events.find(e => e.id === id);
    if(!ev){
        alert("Event/notice not found.");
        return;
    }

    editingEventId = id;

    document.getElementById("eventTitle").value = ev.title || "";
    document.getElementById("eventDate").value = ev.date || "";
    document.getElementById("eventTime").value = ev.time || "";
    document.getElementById("eventLocation").value = ev.location || "";
    document.getElementById("eventDescription").value = ev.description || "";
    document.getElementById("eventTargetGroup").value = ev.targetGroup || "";
    document.getElementById("eventType").value = ev.type || "Event";
    document.getElementById("eventPriority").value = ev.priority || "Normal";

    const saveBtn = document.getElementById("eventSaveButton");
    if(saveBtn) saveBtn.innerText = "💾 Update Event / Notice";

    document.getElementById("eventTitle").scrollIntoView({ behavior: "smooth", block: "center" });
}

async function saveEvent(){
    if(denyIfNotOwner(true, "Only the owner can add or edit events.")) return;

    let title = document.getElementById("eventTitle").value.trim();
    let date = document.getElementById("eventDate").value;
    let type = document.getElementById("eventType").value;

    if(!title){
        alert("Please enter a title.");
        return;
    }
    if(!date){
        alert("Please select a date.");
        return;
    }
    if(!type){
        alert("Please select a type.");
        return;
    }

    let time = document.getElementById("eventTime").value.trim();
    let location = document.getElementById("eventLocation").value.trim();
    let description = document.getElementById("eventDescription").value.trim();
    let targetGroup = document.getElementById("eventTargetGroup").value;
    let priority = document.getElementById("eventPriority").value;

    let isEdit = !!editingEventId;
    let ev;

    if(isEdit){
        ev = events.find(e => e.id === editingEventId);
        if(!ev){
            alert("Event/notice not found.");
            return;
        }
    } else {
        ev = {
            id: RFT.newId(),
            createdBy: currentUserId || "",
            createdAt: new Date().toISOString()
        };
        events.push(ev);
    }

    ev.title = title;
    ev.date = date;
    ev.type = type;
    ev.time = time;
    ev.location = location;
    ev.description = description;
    ev.targetGroup = targetGroup;
    ev.priority = priority;

    const row = eventToRow(ev);

    // Local-first: write to IndexedDB + in-memory immediately - works offline.
    await RFT.put("events", row);
    await RFT.enqueue("events", "upsert", row);
    saveAll();

    resetEventForm();
    renderEvents();

    alert(isEdit ? "✅ Event/notice updated successfully." : "✅ Event/notice added successfully.");
}

async function deleteEvent(id){
    if(denyIfNotOwner(true, "Only the owner can delete events.")) return;

    let ev = events.find(e => e.id === id);
    if(!ev){
        alert("Event/notice not found.");
        return;
    }

    if(!confirm("Delete \"" + ev.title + "\"?\n\nThis cannot be undone.")){
        return;
    }

    await RFT.remove("events", id);
    await RFT.enqueue("events", "delete", { id });

    events = events.filter(e => e.id !== id);

    if(editingEventId === id){
        resetEventForm();
    }

    saveAll();
    renderEvents();

    alert("Event/notice deleted.");
}

function selectEventsView(view){
    eventsView = view;
    renderEvents();
}

/* =========================
   MENU (same viewport-aware pattern as student/fee/group/exam menus)
========================= */

function toggleEventMenu(button){

    let menu =
        button.parentElement
        .querySelector(
            ".event-menu-dropdown"
        );

    let willOpen = !menu.classList.contains("show");

    document
        .querySelectorAll(
            ".event-menu-dropdown"
        )
        .forEach(otherMenu => {

            if(otherMenu !== menu){
                otherMenu.classList.remove(
                    "show"
                );
            }

        });

    if(willOpen) positionFloatingMenu(button, menu);
    menu.classList.toggle("show");

}

document.addEventListener("click", function(event){
    if(!event.target.closest(".event-menu")){
        document.querySelectorAll(".event-menu-dropdown.show")
            .forEach(menu => menu.classList.remove("show"));
    }
});

/* =========================
   TARGET GROUP DROPDOWN
========================= */

function renderEventTargetGroupSelect(){
    let select = document.getElementById("eventTargetGroup");
    if(!select) return;

    let previousValue = select.value;

    select.innerHTML = `<option value="">All Students</option>` +
        groups.map(g => `<option value="${escapeHTML(g)}">${escapeHTML(g)}</option>`).join("");

    if(previousValue && (previousValue === "" || groups.includes(previousValue))){
        select.value = previousValue;
    }
}

/* =========================
   RENDER
========================= */

function renderEvents(){
    let container = document.getElementById("eventsList");
    if(!container) return;

    renderEventTargetGroupSelect();

    let upcomingBtn = document.getElementById("eventsUpcomingBtn");
    let pastBtn = document.getElementById("eventsPastBtn");
    if(upcomingBtn) upcomingBtn.className = "btn " + (eventsView === "upcoming" ? "active" : "");
    if(pastBtn) pastBtn.className = "btn " + (eventsView === "past" ? "active" : "");

    let search =
        (document.getElementById("eventsSearch")?.value || "")
        .trim()
        .toLowerCase();

    let categoryFilter = document.getElementById("eventsCategoryFilter")?.value || "";

    let todayStr = today();

    let list = events.filter(ev => {
        if(eventsView === "upcoming" && ev.date < todayStr) return false;
        if(eventsView === "past" && ev.date >= todayStr) return false;

        if(categoryFilter && ev.type !== categoryFilter) return false;

        if(search){
            let haystack = (ev.title + " " + (ev.description || "") + " " + (ev.location || "")).toLowerCase();
            if(!haystack.includes(search)) return false;
        }

        return true;
    });

    list.sort((a, b) => {
        return eventsView === "past"
            ? String(b.date).localeCompare(String(a.date)) // most recent past first
            : String(a.date).localeCompare(String(b.date)); // soonest upcoming first
    });

    if(list.length === 0){
        container.innerHTML = `<div class="empty">${search || categoryFilter ? "No matching events/notices found." : (eventsView === "upcoming" ? "No upcoming events or notices." : "No past events or notices.")}</div>`;
        return;
    }

    let owner = isOwner();

    container.innerHTML = list.map(ev => {
        let metaParts = [`<span>${escapeHTML(ev.type)}</span>`, `<span>📅 ${escapeHTML(formatEventDate(ev.date))}</span>`];
        if(ev.time) metaParts.push(`<span>🕐 ${escapeHTML(ev.time)}</span>`);
        if(ev.location) metaParts.push(`<span>📍 ${escapeHTML(ev.location)}</span>`);
        metaParts.push(`<span>${escapeHTML(ev.targetGroup ? "Group " + ev.targetGroup : "All Students")}</span>`);

        return `
<div class="event-card event-priority-${escapeHTML((ev.priority || "Normal").toLowerCase())}">

<div class="event-card-top">

<span class="event-type-icon">${eventTypeIcon(ev.type)}</span>

<strong class="student-list-name">${eventPriorityIcon(ev.priority)} ${escapeHTML(ev.title)}</strong>

${owner ? `
<div class="event-menu">
<button class="event-menu-button" onclick="toggleEventMenu(this)">⋮</button>
<div class="event-menu-dropdown">
<button data-event-id="${escapeHTML(ev.id)}" onclick="editEvent(this.dataset.eventId)">✏️<span>Edit</span></button>
<button class="delete-option" data-event-id="${escapeHTML(ev.id)}" onclick="deleteEvent(this.dataset.eventId)">🗑️<span>Delete</span></button>
</div>
</div>
` : ""}

</div>

<div class="recent-student-meta">${metaParts.join("")}</div>

${ev.description ? `<div class="recent-student-contact">${escapeHTML(ev.description)}</div>` : ""}

<div class="event-footer">Added by Owner</div>

<button type="button" class="event-share-btn" data-event-id="${escapeHTML(ev.id)}" onclick="shareEventOnWhatsApp(this.dataset.eventId)" style="align-self:flex-start;margin-top:6px;padding:6px 11px;border:1px solid #16a34a;border-radius:7px;background:transparent;color:#16a34a;font-size:0.8rem;font-weight:600;">💬 Share on WhatsApp</button>

</div>
`;
    }).join("");
}


/* =====================================================
   RENDER EVERYTHING
===================================================== */

function renderAll(){

    /*
       Make sure groups are valid.
    */

    if(groups.length === 0){

        groups = ["A"];

    }


    if(!groups.includes(studentGroup))
        studentGroup = groups[0];

    if(!groups.includes(attendanceGroup))
        attendanceGroup = groups[0];

    if(!groups.includes(resultGroup))
        resultGroup = groups[0];


    renderGroupSelects();

    renderGroupButtons();

    renderManageGroups();

    renderStudents();

    renderAttendance();

    renderMonthlyAttendance();

    renderFinanceCategoryFilterOptions();

    renderFinance();

    renderFinanceSummary();

    renderExamSelect();

    renderResults();

    renderStudentHistory();

    renderEvents();

    renderDashboard();

    renderBackupSummary();

    // Stage 10: keep the Absence Alerts list in step with local data (display only).
    if (typeof refreshAbsenceAlertsView === "function") refreshAbsenceAlertsView();

}


/* =====================================================
   DEFAULT DATES
===================================================== */

document.getElementById(
    "attendanceDate"
).value =
    today();


document.getElementById(
    "attendanceMonth"
).value =
    new Date()
    .toISOString()
    .slice(0,7);


document.getElementById(
    "financeDate"
).value =
    today();

// One-time initial population of the Add Financial Record category
// dropdown (defaults to Income). Deliberately NOT part of renderAll() -
// renderAll() runs on every background sync, and re-populating this here
// would reset whatever the teacher is mid-typing in that form, the same
// way the rest of the app's add-forms are left alone by renderAll().
onFinanceTypeChange();


/* =====================================================
   START APP
===================================================== */

// startApp() removed - initApp() (see top of file) is now the single startup path.

function toggleExamMenu(button){

    let menu =
        button.parentElement
        .querySelector(
            ".exam-menu-dropdown"
        );

    let willOpen = !menu.classList.contains("show");

    document
        .querySelectorAll(
            ".exam-menu-dropdown"
        )
        .forEach(otherMenu => {

            if(otherMenu !== menu){
                otherMenu.classList.remove(
                    "show"
                );
            }

        });

    if(willOpen) positionFloatingMenu(button, menu);
    menu.classList.toggle("show");

}
function editSelectedExam(){

    let select = document.getElementById("examSelect");
    let examId = select.value;

    if(!examId){
        alert("Please select an exam first.");
        return;
    }

    let exam = exams.find(e => e.id === examId);
    if(!exam){
        alert("Exam not found.");
        return;
    }

    let newName = prompt("Enter new exam name:", exam.name);
    if(newName === null) return;
    newName = newName.trim();
    if(!newName){
        alert("Exam name cannot be empty.");
        return;
    }

    let newDate = prompt("Enter exam date (YYYY-MM-DD):", exam.date || "");
    if(newDate === null) return;
    newDate = newDate.trim();
    if(!newDate){
        alert("Exam date cannot be empty.");
        return;
    }

    editExamLocal(examId, newName, newDate);
}

async function editExamLocal(examId, newName, newDate){

    let exam = exams.find(e => e.id === examId);
    if(!exam) return;

    exam.name = newName;
    exam.date = newDate;

    const row = examToRow(exam);
    await RFT.put("exams", row);
    await RFT.enqueue("exams", "upsert", row);
    saveAll();

    renderExamSelect();
    renderResults();

    alert("✅ Exam updated successfully.");

}

function deleteSelectedExam(){

    let select = document.getElementById("examSelect");
    let examId = select.value;

    if(!examId){
        alert("Please select an exam first.");
        return;
    }

    deleteExamById(examId);

}

async function deleteExamById(id){

    if(denyIfNotOwner(true, "Only the owner can delete exams.")) return;

    let exam = exams.find(e => e.id === id);

    if(!exam){
        alert("Exam not found.");
        return;
    }

    let confirmed = confirm(
        "⚠️ Delete this exam?\n\n" +
        "Exam: " + exam.name + "\n\n" +
        "All student marks/results for this exam will also be permanently deleted.\n\n" +
        "This action cannot be undone.\n\n" +
        "Are you sure?"
    );

    if(!confirmed) return;

    // 1. Remove locally (IndexedDB + memory) immediately - works offline.
    await RFT.remove("exams", id);

    const resultRows = (await RFT.getAll("results")).filter(r => r.exam_id === id);
    for (const row of resultRows) await RFT.remove("results", row.id);
    await purgeOutboxFor("results", r => r.exam_id === id);

    exams = exams.filter(exam => exam.id !== id);
    delete results[id];

    // 2. Queue the exam deletion for Supabase. Matching results rows that
    //    already made it to the server are removed via ON DELETE CASCADE.
    await RFT.enqueue("exams", "delete", { id });
    saveAll();

    renderExamSelect();
    renderResults();

    alert("✅ Exam and all its results were deleted successfully.");

}
document.addEventListener(
    "click",
    function(event){

        if(
            !event.target.closest(
                ".exam-menu"
            )
        ){

            document
                .querySelectorAll(
                    ".exam-menu-dropdown"
                )
                .forEach(menu => {

                    menu.classList.remove(
                        "show"
                    );

                });

        }

    }
);
function toggleStudentMenu(button){

    let menu =
        button.parentElement
        .querySelector(
            ".student-menu-dropdown"
        );

    let willOpen = !menu.classList.contains("show");

    document
        .querySelectorAll(
            ".student-menu-dropdown"
        )
        .forEach(otherMenu => {

            if(otherMenu !== menu){
                otherMenu.classList.remove(
                    "show"
                );
            }

        });

    if(willOpen) positionFloatingMenu(button, menu);
    menu.classList.toggle("show");

}
document.addEventListener(
    "click",
    function(event){

        if(
            !event.target.closest(
                ".student-menu"
            )
        ){

            document
                .querySelectorAll(
                    ".student-menu-dropdown"
                )
                .forEach(menu => {

                    menu.classList.remove(
                        "show"
                    );

                });

        }

    }
);
window.addEventListener("load", function(){

    setTimeout(function(){

        const splash =
            document.getElementById("appSplash");

        if(splash){
            splash.remove();
        }

    }, 2100);

});
// (offline database v1 removed - offline-core.js + initApp()/syncNow() at the top of this file now own this)

/* =====================================================
   STAGE 7D - ABSENCE ALERTS UI (Attendance section)

   Reads/updates the existing "absence_alerts" table only. Does not
   create alerts, does not call the notification engine or sender, and
   never touches notification_logs / notification_settings / attendance.
   RLS (Owner/Teacher SELECT+UPDATE, set up in Stage 2) is the real
   security boundary; nothing here assumes otherwise.
===================================================== */

let absenceAlerts = [];
let absenceAlertsLoadError = null;
let absenceAlertsFilter = "open";           // 'open' | 'pending' | 'not_informed' | 'resolved'
let absenceAlertsHistoryVisible = false;
const absenceAlertResponseInFlight = new Set();

function absenceAlertStatusLabel(status) {
    if (status === "pending") return "Pending";
    if (status === "informed") return "Informed";
    if (status === "not_informed") return "Not Informed";
    if (status === "resolved") return "Resolved";
    if (status === "local") return "New (calculated on this phone)";
    return status ? String(status) : "Unknown";
}

/* `studentList` is injected (defaults to the app's global `students`)
   so this stays a pure, independently testable function. */
function lookupStudentName(studentId, studentList) {
    const list = studentList || (typeof students !== "undefined" ? students : []);
    const s = Array.isArray(list) ? list.find(x => x && x.id === studentId) : null;
    return (s && s.name) ? s.name : "Unknown student";
}

function filterAbsenceAlerts(alerts, filter) {
    const list = Array.isArray(alerts) ? alerts : [];
    if (filter === "pending") return list.filter(a => a && (a.status === "pending" || a.status === "local"));
    if (filter === "not_informed") return list.filter(a => a && a.status === "not_informed");
    if (filter === "resolved") return list.filter(a => a && a.status === "resolved");
    // 'open' = not yet resolved (matches the engine/sender's OPEN_STATUSES),
    // so an already-informed alert stays visible instead of vanishing until
    // the engine eventually resolves it.
    return list.filter(a => a && (a.status === "pending" || a.status === "informed" || a.status === "not_informed" || a.status === "local"));
}

function absenceAlertConfirmedLine(alert) {
    if (!alert.confirmed_by || !alert.confirmed_at) return "";
    const who = String(alert.confirmed_by).slice(0, 8) + "…";
    let when = alert.confirmed_at;
    try { when = formatEventDate(String(alert.confirmed_at).slice(0, 10)) + " " + new Date(alert.confirmed_at).toLocaleTimeString(); }
    catch (_) { /* keep raw value */ }
    return '<p class="small">Confirmed by: ' + escapeHTML(who) + '<br>Confirmed at: ' + escapeHTML(when) + "</p>";
}

/* Builds one alert card's HTML. `isHistory` suppresses the response
   buttons even for a (should-never-happen) open-status row rendered
   into the resolved-history list. */
function buildAbsenceAlertCardHTML(alert, studentName, isHistory) {
    const count = Number.isFinite(Number(alert.absent_count)) ? Number(alert.absent_count) : 0;
    const started = formatEventDate(alert.absence_start_date);
    const last = formatEventDate(alert.last_absent_date);
    const statusLabel = absenceAlertStatusLabel(alert.status);
    const isOpen = !isHistory && (alert.status === "pending" || alert.status === "not_informed");

    const followUpNote = alert.status === "not_informed"
        ? '<p class="small">Remains eligible for future follow-up.</p>'
        : (alert.status === "local"
            ? '<p class="small">Calculated from attendance saved on this phone. Server confirmation and responses become available once online and synced.</p>'
            : "");

    const actions = isOpen
        ? '<button class="btn" onclick="respondToAbsenceAlert(\'' + escapeHTML(alert.id) + '\',\'informed\')">✅ Informed</button> ' +
          '<button class="btn" onclick="respondToAbsenceAlert(\'' + escapeHTML(alert.id) + '\',\'not_informed\')">❌ Not Informed</button>'
        : "";

    return '' +
        '<div class="panel absence-alert-card" data-alert-id="' + escapeHTML(alert.id) + '" data-status="' + escapeHTML(alert.status) + '">' +
            "<h4>⚠️ " + escapeHTML(studentName) + "</h4>" +
            "<p>" + count + " consecutive absences</p>" +
            '<p class="small">Started: ' + escapeHTML(started) + "<br>Last absent: " + escapeHTML(last) + "</p>" +
            '<p class="small">Status: ' + escapeHTML(statusLabel) + "</p>" +
            absenceAlertConfirmedLine(alert) +
            followUpNote +
            actions +
        "</div>";
}

/* ---- Stage 10: offline absence alerts -------------------------------------
   The server engine (Stage 7A/7B) stays the source of alert status. These
   helpers only add a local view on top of it:
   - the last successfully loaded server list is kept in the EXISTING IndexedDB
     "meta" key/value store (no new store, no schema change), so it survives a
     restart while offline;
   - alerts are also calculated from the student/attendance data already in
     the local database with the SAME helper the server uses
     (absence-streak.js, threshold 7, consecutive RECORDED sessions, a recorded
     "present" resets, no record = no session, one session per student/date).
   Nothing here writes attendance, the outbox or any server table. */
const ABSENCE_ALERTS_CACHE_KEY = "absenceAlertsCache";
const ABSENCE_ALERTS_CACHE_MAX = 500;
const ABSENCE_PULL_STAMP_KEY = "attendanceSyncedFrom";   // new RECORD in the existing "meta" store - no schema change
const ABSENCE_READ_TIMEOUT_MS = 5000;       // every IndexedDB read in the alert path
const ABSENCE_RERUN_MIN_GAP_MS = 1000;      // minimum spacing before a coalesced rerun
const ABSENCE_NETWORK_TIMEOUT_MS = 15000;   // unchanged: abort the request after 15 s ...
const ABSENCE_NETWORK_BUFFER_MS = 3000;     // ... and stop waiting 3 s later (same as RFT.withAbortableTimeout)

/* ---- Freshness: "is the attendance on this phone newer than the alert list?" ----
   Decided WITHOUT comparing the phone's clock to the server's clock (they can differ
   by any amount) and without wall-clock comparisons at all:
   - the alert list reflects the server at some instant <= the moment it ARRIVED;
   - an attendance pull reflects the server at some instant >= the moment its request STARTED;
   so if that pull started strictly AFTER the list arrived, the pulled attendance includes
   everything the list saw. Both moments are stamped with performance.now() (monotonic, immune
   to clock changes) plus this page load's unique id. Monotonic values are only comparable
   inside one page load, so a stamp from another page load (or another tab) is NEVER proof;
   a missing/invalid stamp is not proof either. "Unproven" = the server rows are shown exactly
   as the server sent them (see mergeAbsenceAlerts). */
const ABSENCE_PAGE_SESSION_ID = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

function absenceMonotonicNow() {
    try {
        if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
            const v = performance.now();
            if (typeof v === "number" && isFinite(v) && v >= 0) return v;
        }
    } catch (_) { /* fall through: no monotonic clock = no proof */ }
    return null;
}

/* {t: wall clock (display only), m: monotonic ms, s: page-load id}, or null without a monotonic clock. */
function absenceMakeStamp() {
    const m = absenceMonotonicNow();
    return m === null ? null : { t: Date.now(), m, s: ABSENCE_PAGE_SESSION_ID };
}

function absenceStampShapeOk(x) {
    return !!x && typeof x === "object" && typeof x.s === "string" && typeof x.m === "number" && isFinite(x.m) && x.m >= 0;
}

/* Usable as proof only if it was made by THIS page load and is not "in the future". */
function absenceStampUsable(x) {
    const now = absenceMonotonicNow();
    return absenceStampShapeOk(x) && x.s === ABSENCE_PAGE_SESSION_ID && now !== null && x.m <= now;
}

/* STRICTLY later: an equal reading could still be the other order at coarse clock resolution. */
function absenceStampStrictlyAfter(a, b) {
    return absenceStampUsable(a) && absenceStampUsable(b) && a.m > b.m;
}

/* ---- Request lifecycle state ----
   epoch      bumped by every reset (logout, account change). Everything started under an older
              epoch is dead: it may finish, but it can change nothing.
   run        the ONE active load (identity-compared, never "cleared by whoever finishes").
   version    bumped when the shown list is replaced; a read started under an older version
              may not apply its result.
   Every continuation after an await re-checks the run (identity + epoch + account) and, for
   reads, the attempt token. */
let absenceAlertsServerAt = null;        // ms epoch (display only): a server list arrived in THIS page load
let absenceAlertsCachedAt = null;        // ms epoch the shown list was REQUESTED (display only)
let absenceAlertsReceivedStamp = null;   // stamp taken when the shown list ARRIVED
let absenceAttendancePullStamp = null;   // stamp of the attendance pull that the in-memory attendance was loaded after
let absenceAlertsOwnerId = null;         // user id the in-memory/cached list belongs to
let absencePendingStudentIds = new Set();// students with unsynced local attendance edits
let absenceAlertsEpoch = 0;
let absenceAlertsActiveUser;             // undefined = no alert state yet; otherwise the user the state belongs to
let absenceAlertsRun = null;
let absenceAlertsRunSeq = 0;
let absenceAlertsVersion = 0;
let absenceAlertsCacheLoadedEpoch = -1;
let absenceAlertsCacheAttemptSeq = 0;
let absenceAlertsRefreshSeq = 0;
let absenceAlertsLastRequestEnd = null;

function absenceNewCtx() { return { epoch: absenceAlertsEpoch, userId: currentUserId || null }; }

/* Same epoch and the same signed-in account (or still none). */
function absenceCtxValid(ctx) {
    return !!ctx && ctx.epoch === absenceAlertsEpoch && (currentUserId || null) === ctx.userId;
}

function absenceRunIsCurrent(run) {
    return !!run && !run.cancelled && absenceAlertsRun === run && absenceCtxValid(run.ctx);
}

/* Derived, never stored: an old request can therefore never "clear" a newer request's loading state. */
function absenceAlertsIsLoading() {
    return absenceAlertsRun !== null && !absenceAlertsRun.cancelled && absenceCtxValid(absenceAlertsRun.ctx);
}

/* Forget everything about the shown alert list (memory only) and kill any request in flight.
   The in-flight request is aborted where the browser/client supports it; the epoch bump makes
   its late result harmless either way. */
function resetAbsenceAlertsState() {
    absenceAlertsEpoch++;
    const run = absenceAlertsRun;
    absenceAlertsRun = null;
    if (run) {
        run.cancelled = true;
        if (typeof run.abort === "function") { try { run.abort(); } catch (_) { /* best effort */ } }
    }
    absenceAlerts = [];
    absenceAlertsServerAt = null;
    absenceAlertsCachedAt = null;
    absenceAlertsReceivedStamp = null;
    absenceAlertsOwnerId = null;
    absenceAlertsLoadError = null;
    absencePendingStudentIds = new Set();
    absenceAlertsVersion++;
    absenceAlertsCacheLoadedEpoch = -1;
    absenceAlertsLastRequestEnd = null;
    absenceAlertsActiveUser = undefined;
    // absenceAttendancePullStamp is deliberately kept: it describes the attendance held in memory
    // (device data, not account data) and is replaced by loadAllFromLocal().
}

/* A list that belongs to a different signed-in user is never shown or reused. Compared with the
   LAST SEEN user, not with the owner of loaded data, so a change is caught even from an empty state. */
function absenceAlertsEnsureOwner() {
    const cur = currentUserId || null;
    if (absenceAlertsActiveUser === cur) return;
    if (absenceAlertsActiveUser !== undefined) resetAbsenceAlertsState();
    absenceAlertsActiveUser = cur;
}

/* Called by adminLogout(): drop the in-memory list and the saved copy. Account isolation does NOT
   depend on the delete finishing: every saved copy is tagged with its user id and is ignored (and
   purged) for anyone else, and the memory is cleared synchronously right here. Returns the delete's
   promise so the caller may wait a bounded time for it. */
function clearAbsenceAlertsOnLogout() {
    resetAbsenceAlertsState();
    try {
        const listEl = document.getElementById("absenceAlertsList");
        if (listEl) listEl.innerHTML = "";
        const historyEl = document.getElementById("absenceAlertsHistoryList");
        if (historyEl) historyEl.innerHTML = "";
    } catch (_) { /* display only */ }
    try {
        return Promise.resolve(RFT.remove("meta", ABSENCE_ALERTS_CACHE_KEY)).catch(err => console.warn("Could not clear cached absence alerts:", err));
    } catch (err) {
        console.warn("Could not clear cached absence alerts:", err);
        return Promise.resolve();
    }
}

/* Waits for the logout delete for at most 2 s, then lets logout continue (never throws). */
function absenceWaitForLogoutClear(p) {
    if (!p) return Promise.resolve();
    return new Promise(resolve => {
        let timer = null;
        const done = () => { if (timer !== null) clearTimeout(timer); resolve(); };
        if (typeof setTimeout === "function") timer = setTimeout(done, 2000);
        Promise.resolve(p).then(done, done);
    });
}

/* A read that can never hang the screen. Resolves {value} | {error} | {timedOut:true}.
   The underlying promise's result is consumed ONLY here: after a timeout nothing is attached that
   could apply it, so a late result of an abandoned read has nowhere to go. Callers apply a value
   only in their own continuation, after re-checking run/account/attempt token. */
function absenceBoundedRead(readFn) {
    return new Promise(resolve => {
        let settled = false, timer = null;
        const done = v => { if (settled) return; settled = true; if (timer !== null) clearTimeout(timer); resolve(v); };
        try {
            if (typeof setTimeout === "function") timer = setTimeout(() => done({ timedOut: true }), ABSENCE_READ_TIMEOUT_MS);
            Promise.resolve(readFn()).then(v => done({ value: v }), e => done({ error: e }));
        } catch (e) { done({ error: e }); }
    });
}

/* Reads the saved list for the current user (at most once per epoch). Applies nothing from a
   timed-out, superseded or other-account attempt. Never throws. */
async function ensureAbsenceAlertsCache(ctx) {
    ctx = ctx || absenceNewCtx();
    if (!ctx.userId || !absenceCtxValid(ctx)) return;
    if (absenceAlertsCacheLoadedEpoch === ctx.epoch) return;
    const attempt = ++absenceAlertsCacheAttemptSeq;
    const versionAtStart = absenceAlertsVersion;
    const r = await absenceBoundedRead(() => RFT.getMeta(ABSENCE_ALERTS_CACHE_KEY));
    if (r.timedOut || r.error) {
        console.warn("Could not read cached absence alerts:", r.timedOut ? "timed out" : r.error);
        return;   // not marked as loaded: the next pass tries again
    }
    // abandoned (a newer attempt started), account/epoch changed, or the shown list was replaced meanwhile
    if (attempt !== absenceAlertsCacheAttemptSeq || !absenceCtxValid(ctx) || versionAtStart !== absenceAlertsVersion) return;
    absenceAlertsCacheLoadedEpoch = ctx.epoch;
    const c = r.value;
    if (!c || !Array.isArray(c.rows)) return;
    if (c.userId === ctx.userId) {
        // Only a copy saved for THIS signed-in user is used.
        if (absenceAlertsServerAt === null && absenceAlerts.length === 0) {
            absenceAlerts = c.rows;
            absenceAlertsOwnerId = ctx.userId;
            absenceAlertsCachedAt = (typeof c.savedAt === "number" && isFinite(c.savedAt) && c.savedAt > 0) ? c.savedAt : null;
            absenceAlertsReceivedStamp = absenceStampShapeOk(c.received) ? c.received : null;
            absenceAlertsVersion++;
        }
    } else if (absenceAlertsServerAt === null) {
        // Another user's (or an untagged) copy: never shown. Remove it as hygiene - isolation does not rely on this.
        Promise.resolve(RFT.remove("meta", ABSENCE_ALERTS_CACHE_KEY)).catch(err => console.warn("Could not remove another user's cached absence alerts:", err));
    }
}

/* Not awaited by the request: the list is already applied in memory. The caller has just verified
   (with no await in between) that its run is still current, so a request of a signed-out or
   switched account can never create a copy. A failure here never blocks anything. */
async function saveAbsenceAlertsCache(rows, requestedAt, ownerId, received) {
    if (!ownerId) return;   // no known user -> nothing is saved
    try {
        await RFT.setMeta(ABSENCE_ALERTS_CACHE_KEY, {
            userId: ownerId,
            savedAt: requestedAt,   // when the server was ASKED, not when the answer arrived (display)
            received: received || null,   // arrival stamp (proof only within the same page load)
            rows: (rows || []).slice(0, ABSENCE_ALERTS_CACHE_MAX)
        });
    } catch (err) {
        console.warn("Could not cache absence alerts:", err);
    }
}

/* Called by pullAllFromSupabase() after the attendance table was pulled and stored. Never throws. */
async function absenceRecordAttendancePull(stamp) {
    if (!absenceStampShapeOk(stamp)) return;
    try { await RFT.setMeta(ABSENCE_PULL_STAMP_KEY, stamp); }
    catch (err) { console.warn("Could not record the attendance pull time:", err); }
}

/* Called by loadAllFromLocal() BEFORE it reads the attendance rows. Reading the stamp first means any
   stamp seen here was written after its pull had already stored the attendance, so the rows read
   afterwards include that pull. Never throws; unreadable = null (unproven). */
async function absenceReadAttendancePullStamp() {
    const r = await absenceBoundedRead(() => RFT.getMeta(ABSENCE_PULL_STAMP_KEY));
    return (!r.timedOut && !r.error && absenceStampShapeOk(r.value)) ? r.value : null;
}

function absenceNoteAttendanceLoaded(stamp) {
    absenceAttendancePullStamp = absenceStampShapeOk(stamp) ? stamp : null;
}

/* Streak per CURRENT local student, from the in-memory attendance cache that is
   rebuilt from IndexedDB (and updated at once by every local attendance edit,
   synced or not). Returns null if the shared helper is not available. */
function computeLocalAbsenceStreaks() {
    if (typeof RFTAbsence === "undefined" || !RFTAbsence || typeof RFTAbsence.computeAbsenceStreak !== "function") return null;
    if (!Array.isArray(students)) return null;
    const rowsByStudent = new Map();
    Object.keys(attendance || {}).forEach(date => {
        const day = attendance[date] || {};
        Object.keys(day).forEach(sid => {
            if (!rowsByStudent.has(sid)) rowsByStudent.set(sid, []);
            rowsByStudent.get(sid).push({ student_id: sid, date, status: day[sid] });
        });
    });
    const out = {};
    students.forEach(st => {
        if (!st || !st.id) return;
        out[st.id] = RFTAbsence.computeAbsenceStreak(rowsByStudent.get(st.id) || [], st.id);
    });
    return out;
}

/* Pure. Combines the server alert rows with the local streaks.
   opts.localIsNewer     - local attendance is PROVEN newer than the server list
                           (an attendance pull started strictly after the list arrived,
                           same page load - see absenceAlertsLocalIsNewer; NO clock
                           comparison with the server is involved)
   opts.pendingStudentIds- students with unsynced local attendance edits
   Local data may hide/refresh a server alert only when it is proven newer than
   the server list or the student has unsynced edits; otherwise the server row is
   shown exactly as before. A student with no recorded local sessions is never
   judged from local data.
   A locally calculated alert is NOT created for a run that an already RESOLVED
   server alert covers (the engine's own same-run test: the alert's last_absent_date
   is on/after the run's start) unless local data is PROVEN newer than the list that
   shows that resolution (opts.localIsNewer); unproven = suppressed. A later run
   (starting after that date) is always eligible. */
function mergeAbsenceAlerts(serverAlerts, streaks, opts) {
    const list = Array.isArray(serverAlerts) ? serverAlerts : [];
    if (!streaks) return list;
    const localIsNewer = !!(opts && opts.localIsNewer);
    const pending = (opts && opts.pendingStudentIds) || new Set();
    const OPEN = ["pending", "informed", "not_informed"];
    const day = v => (v == null ? null : String(v).slice(0, 10));
    const newestFirst = (a, b) => {
        const ca = String(a.created_at || ""), cb = String(b.created_at || "");
        if (ca !== cb) return ca < cb ? 1 : -1;
        return String(a.id) < String(b.id) ? 1 : -1;
    };
    const openByStudent = new Map();
    const resolvedByStudent = new Map();
    list.forEach(a => {
        if (!a || !a.student_id) return;
        if (a.status === "resolved") {
            if (!resolvedByStudent.has(a.student_id)) resolvedByStudent.set(a.student_id, []);
            resolvedByStudent.get(a.student_id).push(a);
            return;
        }
        if (OPEN.indexOf(a.status) === -1) return;
        if (!openByStudent.has(a.student_id)) openByStudent.set(a.student_id, []);
        openByStudent.get(a.student_id).push(a);
    });
    const hidden = new Set();
    const refreshed = new Map();
    const localOnly = [];

    Object.keys(streaks).forEach(sid => {
        const s = streaks[sid];
        if (!s || !s.recordedSessions) return;
        const canOverride = localIsNewer || pending.has(sid);
        const open = (openByStudent.get(sid) || []).slice().sort(newestFirst);

        if (!s.thresholdReached) {
            if (canOverride) open.forEach(a => hidden.add(a));
            return;
        }
        const current = open.find(a => day(a.last_absent_date) >= s.absenceStartDate) || null;
        if (canOverride) open.forEach(a => { if (a !== current) hidden.add(a); });
        if (current) {
            if (canOverride) {
                refreshed.set(current, {
                    absence_start_date: s.absenceStartDate,
                    last_absent_date: s.lastAbsentDate,
                    absent_count: s.currentAbsenceCount
                });
            }
        } else if ((open.length === 0 || canOverride) &&
                   (localIsNewer || !(resolvedByStudent.get(sid) || []).some(r =>
                        day(r.last_absent_date) >= s.absenceStartDate))) {
            localOnly.push({
                id: "local-" + sid + "-" + s.absenceStartDate,
                student_id: sid,
                absence_start_date: s.absenceStartDate,
                last_absent_date: s.lastAbsentDate,
                absent_count: s.currentAbsenceCount,
                status: "local"
            });
        }
    });

    localOnly.sort((a, b) =>
        a.last_absent_date !== b.last_absent_date
            ? (a.last_absent_date < b.last_absent_date ? 1 : -1)
            : (a.student_id < b.student_id ? -1 : 1));

    const shown = list
        .filter(a => !hidden.has(a))
        .map(a => refreshed.has(a) ? Object.assign({}, a, refreshed.get(a)) : a);
    return localOnly.concat(shown);
}

/* Local half of a refresh: saved copy + pending edits, then paint. Safe to call often (renderAll does).
   Each call has a sequence number; only the LATEST-started call may apply what it read, so slow reads
   finishing out of order cannot overwrite newer state. Nothing here can hang: reads are bounded. */
async function refreshAbsenceAlertsView() {
    absenceAlertsEnsureOwner();
    const ctx = absenceNewCtx();
    const seq = ++absenceAlertsRefreshSeq;
    try {
        await ensureAbsenceAlertsCache(ctx);
        const pend = await absenceBoundedRead(() => RFT.getPendingOutbox());
        if (absenceCtxValid(ctx) && seq === absenceAlertsRefreshSeq && !pend.timedOut && !pend.error && Array.isArray(pend.value)) {
            const ids = new Set();
            for (const item of pend.value) {
                if (item && item.table === "attendance" && item.action === "upsert" && item.record && item.record.student_id) ids.add(item.record.student_id);
            }
            absencePendingStudentIds = ids;
        }
    } catch (err) {
        console.warn("Absence alerts local refresh failed:", err);
    }
    if (absenceCtxValid(ctx)) {   // a stale refresh (logout / account change) paints nothing
        try { renderAbsenceAlerts(); } catch (err) { console.warn("Absence alerts render failed:", err); }
    }
}

/* ---- loadAbsenceAlerts: single-flight with a coalesced rerun ----
   - at most ONE request is ever in flight (per signed-in account);
   - a call while a run is active joins it (returns the same promise);
   - if that run's request was already sent, the answer may predate the reason for this call (e.g. a
     response action), so ONE rerun is queued (a flag, not a counter): any number of calls collapse into one;
   - a rerun starts >= ABSENCE_RERUN_MIN_GAP_MS after the previous request ended;
   - a run belonging to another account/epoch never blocks a new run (the old one is aborted and dead). */
function loadAbsenceAlerts() {
    absenceAlertsEnsureOwner();
    const ctx = absenceNewCtx();
    const active = absenceAlertsRun;
    if (active && absenceRunIsCurrent(active)) {
        if (active.networkIssued) active.rerun = true;
        return active.promise;
    }
    const run = { id: ++absenceAlertsRunSeq, ctx, networkIssued: false, rerun: false, cancelled: false, abort: null, promise: null };
    absenceAlertsRun = run;
    run.promise = absenceRunLoop(run);
    return run.promise;
}

function absenceSleep(ms) {
    return new Promise(resolve => { if (typeof setTimeout === "function") setTimeout(resolve, ms); else resolve(); });
}

function absenceRerunWaitMs() {
    if (absenceAlertsLastRequestEnd === null) return 0;
    const now = absenceMonotonicNow();
    if (now === null) return ABSENCE_RERUN_MIN_GAP_MS;
    return Math.max(0, ABSENCE_RERUN_MIN_GAP_MS - (now - absenceAlertsLastRequestEnd));
}

/* Never rejects. Cleanup is by RUN IDENTITY: an old run finishing cannot clear, overwrite or repaint
   a newer run's loading state, error, list, cache or request. */
async function absenceRunLoop(run) {
    try {
        for (;;) {
            await absenceRunPass(run);
            if (!run.rerun || !absenceRunIsCurrent(run)) break;
            run.rerun = false; run.networkIssued = false;   // calls during the wait below join the pass that follows
            const wait = absenceRerunWaitMs();
            if (wait > 0) await absenceSleep(wait);
            if (!absenceRunIsCurrent(run)) break;
        }
    } catch (err) {
        console.warn("Absence alerts run failed:", err);
    }
    const wasCurrent = absenceRunIsCurrent(run);
    if (absenceAlertsRun === run) absenceAlertsRun = null;
    if (wasCurrent) {
        try { await refreshAbsenceAlertsView(); } catch (_) { /* display only */ }
    }
}

/* One pass: saved copy -> local refresh -> one network request -> apply. */
async function absenceRunPass(run) {
    const ctx = run.ctx;
    if (!absenceRunIsCurrent(run)) return;
    absenceAlertsLoadError = null;
    try { renderAbsenceAlerts(); } catch (err) { console.warn("Absence alerts render failed:", err); }   // paint at once: the screen never waits on a read
    try {
        await ensureAbsenceAlertsCache(ctx);
        if (!absenceRunIsCurrent(run)) return;
        await refreshAbsenceAlertsView();   // saved copy + locally calculated alerts shown before the network answers
        if (!absenceRunIsCurrent(run)) return;
        if (!navigator.onLine) throw new Error("offline");
        const requestedAt = Date.now();   // request START (not arrival)
        const requestedFor = ctx.userId;
        run.networkIssued = true;
        const res = await absenceFetchAlerts(run);
        const arrivedStamp = absenceMakeStamp();   // taken first: the moment the list arrived
        const arrivedAt = Date.now();
        if (res.error) throw res.error;
        if (!absenceRunIsCurrent(run)) return;   // another account / logout / newer run: discard silently
        absenceAlerts = res.data || [];
        absenceAlertsServerAt = arrivedAt;
        absenceAlertsCachedAt = requestedAt;
        absenceAlertsReceivedStamp = arrivedStamp;
        absenceAlertsOwnerId = requestedFor || null;
        absenceAlertsVersion++;
        // run is verified current just above with no await in between, so this write cannot belong to a
        // signed-out/switched account; it is not awaited (a failing or slow cache never holds the run).
        saveAbsenceAlertsCache(absenceAlerts, requestedAt, requestedFor, arrivedStamp);
    } catch (err) {
        if (absenceRunIsCurrent(run)) {
            absenceAlertsLoadError = navigator.onLine
                ? "Could not load absence alerts from the server."
                : "Offline.";
        }   // else: discarded/aborted request of a dead run - must not touch the current error state
    } finally {
        if (run.networkIssued && absenceRunIsCurrent(run)) absenceAlertsLastRequestEnd = absenceMonotonicNow();
    }
}

/* The query with the SAME 15 s abort + 3 s buffer as before, but with its own AbortController so logout /
   account change can cancel it. If the client has no abortSignal, correctness still comes from the checks
   in absenceRunPass (a late response of a dead run is discarded). Resolves the raw {data,error} result. */
function absenceFetchAlerts(run) {
    let builder = supabaseClient
        .from("absence_alerts")
        .select("id,student_id,absence_start_date,last_absent_date,absent_count,status,notification_count,last_notified_at,confirmed_by,confirmed_at,created_at,updated_at")
        .order("updated_at", { ascending: false });
    let controller = null;
    if (typeof AbortController === "function" && builder && typeof builder.abortSignal === "function") {
        controller = new AbortController();
        builder = builder.abortSignal(controller.signal);
        run.abort = () => { try { controller.abort(); } catch (_) { /* best effort */ } };
    }
    return new Promise((resolve, reject) => {
        let finished = false, abortTimer = null, giveUpTimer = null;
        const finish = (fn, v) => {
            if (finished) return;
            finished = true;
            if (abortTimer !== null) clearTimeout(abortTimer);
            if (giveUpTimer !== null) clearTimeout(giveUpTimer);
            fn(v);
        };
        if (typeof setTimeout === "function") {
            abortTimer = setTimeout(() => { if (controller) { try { controller.abort(); } catch (_) { /* best effort */ } } }, ABSENCE_NETWORK_TIMEOUT_MS);
            giveUpTimer = setTimeout(() => finish(reject, new Error("Absence alerts timed out")), ABSENCE_NETWORK_TIMEOUT_MS + ABSENCE_NETWORK_BUFFER_MS);
        }
        Promise.resolve(builder).then(v => finish(resolve, v), e => finish(reject, e));
    });
}

function setAbsenceAlertsFilter(filter) {
    absenceAlertsFilter = filter;
    renderAbsenceAlerts();
}

function toggleAbsenceAlertsHistory() {
    absenceAlertsHistoryVisible = !absenceAlertsHistoryVisible;
    renderAbsenceAlerts();
}

/* Local attendance is "proven newer" than the shown server list only when an attendance pull STARTED
   strictly after that list ARRIVED (same page load, monotonic clock) - see the freshness note above.
   Anything else (other page load, other tab, missing/invalid stamp) is unproven. */
function absenceAlertsLocalIsNewer() {
    return absenceStampStrictlyAfter(absenceAttendancePullStamp, absenceAlertsReceivedStamp);
}

function absenceAlertsNoticeHTML(hasServerList) {
    let when = "";
    if (absenceAlertsCachedAt) {
        try { when = " (server list last updated " + new Date(absenceAlertsCachedAt).toLocaleString() + ")"; } catch (_) { when = ""; }
    }
    if (absenceAlertsServerAt !== null && !absenceAlertsLoadError) return "";
    if (absenceAlertsIsLoading() && !absenceAlertsLoadError) return "";
    if (hasServerList) {
        return '<p class="small">Showing the saved copy of server alerts' + escapeHTML(when) + ', combined with attendance saved on this phone.</p>';
    }
    return '<p class="small">Server alerts are not available right now. Showing alerts calculated from attendance saved on this phone.</p>';
}

function renderAbsenceAlerts() {
    const listEl = document.getElementById("absenceAlertsList");
    if (!listEl) return;   // Attendance section not in this page build - defensive no-op

    const displayAlerts = mergeAbsenceAlerts(absenceAlerts, computeLocalAbsenceStreaks(), {
        localIsNewer: absenceAlertsLocalIsNewer(),
        pendingStudentIds: absencePendingStudentIds
    });

    if (absenceAlertsIsLoading() && displayAlerts.length === 0 && absenceAlertsServerAt === null) {
        listEl.innerHTML = '<p class="small">Loading absence alerts…</p>';
    } else if (absenceAlertsLoadError && displayAlerts.length === 0 && absenceAlerts.length === 0) {
        listEl.innerHTML = "<p class=\"small\">" + escapeHTML(absenceAlertsLoadError) + " No active absence alerts could be calculated from attendance on this phone.</p>";
    } else {
        const shown = filterAbsenceAlerts(displayAlerts, absenceAlertsFilter);
        listEl.innerHTML = absenceAlertsNoticeHTML(absenceAlerts.length > 0) + (shown.length
            ? shown.map(a => buildAbsenceAlertCardHTML(a, lookupStudentName(a.student_id))).join("")
            : '<p class="small">No active absence alerts.</p>');
    }

    const filterButtons = {
        open: document.getElementById("absenceAlertsFilterOpen"),
        pending: document.getElementById("absenceAlertsFilterPending"),
        not_informed: document.getElementById("absenceAlertsFilterNotInformed")
    };
    Object.keys(filterButtons).forEach(key => {
        const btn = filterButtons[key];
        if (btn) btn.classList.toggle("active", absenceAlertsFilter === key);
    });

    const historyPanel = document.getElementById("absenceAlertsHistoryPanel");
    const historyToggle = document.getElementById("absenceAlertsHistoryToggle");
    if (historyToggle) historyToggle.textContent = absenceAlertsHistoryVisible ? "Hide Resolved History" : "Show Resolved History";
    if (historyPanel) {
        historyPanel.style.display = absenceAlertsHistoryVisible ? "" : "none";
        if (absenceAlertsHistoryVisible) {
            const historyList = document.getElementById("absenceAlertsHistoryList");
            if (historyList) {
                const resolved = filterAbsenceAlerts(displayAlerts, "resolved");
                historyList.innerHTML = resolved.length
                    ? resolved.map(a => buildAbsenceAlertCardHTML(a, lookupStudentName(a.student_id), true)).join("")
                    : '<p class="small">No resolved absence episodes yet.</p>';
            }
        }
    }

    // Responding needs connectivity (no parallel offline sync queue for this table -
    // see Stage 7D notes); viewing already-loaded alerts still works offline.
    if (!navigator.onLine) {
        listEl.querySelectorAll("button").forEach(b => {
            b.disabled = true;
            b.title = "Requires internet connection to respond.";
        });
    }
}

/* Only ever sets 'informed' or 'not_informed' - never 'resolved' (that
   belongs solely to the Stage 7B engine) and never touches absent_count /
   notification_count / last_notified_at. The update itself is the atomic
   safety net: .eq("id", alertId).in("status", OPEN) only succeeds if the
   row is still open, so two concurrent responses can't silently overwrite
   one another - whichever commits second sees 0 rows changed. */
async function respondToAbsenceAlert(alertId, newStatus) {
    if (newStatus !== "informed" && newStatus !== "not_informed") return;
    if (!currentUserId) { alert("Please log in first."); return; }
    if (!navigator.onLine) { alert("Requires internet connection to respond."); return; }
    if (absenceAlertResponseInFlight.has(alertId)) return;
    absenceAlertResponseInFlight.add(alertId);

    try {
        const { data: current, error: readErr } = await supabaseClient
            .from("absence_alerts").select("id,status").eq("id", alertId).maybeSingle();

        if (readErr) { alert("Could not check this alert's current status. Please try again."); return; }
        if (!current) { alert("This alert no longer exists."); await loadAbsenceAlerts(); return; }
        if (current.status !== "pending" && current.status !== "not_informed") {
            alert("This alert has already changed (now: " + absenceAlertStatusLabel(current.status) + "). Showing the latest state.");
            await loadAbsenceAlerts();
            return;
        }

        const nowIso = new Date().toISOString();
        const { data: updated, error: updErr } = await supabaseClient
            .from("absence_alerts")
            .update({ status: newStatus, confirmed_by: currentUserId, confirmed_at: nowIso })
            .eq("id", alertId)
            .in("status", ["pending", "not_informed"])
            .select("id");

        if (updErr) { alert("Could not save your response. Please try again."); return; }
        if (!updated || updated.length === 0) {
            alert("Someone else already responded to this alert. Showing the latest state.");
        }
        await loadAbsenceAlerts();
    } catch (err) {
        console.warn("Absence alert response failed:", err);
        alert("Could not save your response. Please try again.");
    } finally {
        absenceAlertResponseInFlight.delete(alertId);
    }
        }
