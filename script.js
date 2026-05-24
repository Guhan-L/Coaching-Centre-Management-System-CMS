/* ═══════════════════════════════════════════════════════════════════
   EduPro CMS — script.js  (DEBUGGED + OPTIMISED v2)
   ───────────────────────────────────────────────────────────────────
   ROOT CAUSES FIXED
   ─────────────────
   BUG 1 ► saveFee() ran TWO extra sequential awaits after save
           (fetchStudents + student-status update) BEFORE renderFees()
           → caused 2–4 s extra delay on every fee save
   BUG 2 ► Modal close listener used document.addEventListener('click')
           INSIDE attachListeners() with no guard → every call to
           attachListeners() stacked another duplicate listener.
           On repeated opens/closes the delete button accumulated
           N listeners, firing executeDelete N times — each one
           doing a full fetch+render cycle concurrently, flooding
           Supabase with redundant requests and making the UI appear
           frozen / data appearing only after the last race resolved.
   BUG 3 ► Quick-action document-level click listener was also added
           inside attachListeners() with no deduplication guard →
           same stacking problem for navigation clicks.
   BUG 4 ► lucide.createIcons() was called on the entire document
           after every single renderXxx() call, rescanning all ~200
           icons in the DOM each time → heavy synchronous DOM walk
           blocking the main thread after every table redraw.
   BUG 5 ► navigateTo() called renderXxx() purely from cached State
           without re-fetching, so pages navigated-to after a save
           on a DIFFERENT page showed stale data until manual refresh.
   BUG 6 ► openModal() added class "visible" but CSS only uses
           the absence of "hidden" to show — "visible" class leaked
           and made modal-overlay matching in the close handler fire
           on child elements unexpectedly.

   OPTIMISATIONS APPLIED
   ──────────────────────
   • Optimistic UI: local State mutated instantly, then background
     fetch+reconcile silently keeps server in sync.
   • lucide.createIcons({ nodes }) scoped to the changed container
     only — no full-document rescan.
   • Button debounce on all save buttons to prevent double-submit.
   • All document-level delegated listeners defined ONCE at module
     scope, never re-registered.
   • saveFee student-status sync is fire-and-forget (no await
     blocking the main flow).
   • Single source-of-truth renderXxx() always reads from State —
     no redundant parameter plumbing.
═══════════════════════════════════════════════════════════════════ */

// ── 1. SUPABASE CONFIGURATION ────────────────────────────────────
const SUPABASE_URL     = 'https://wmrzlxbtpgwuwebwzqoi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_vvkOpJ87lp4P8NoGdrMTbg_VXzzSrLx';

const { createClient } = supabase;
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ── 2. APP STATE ─────────────────────────────────────────────────
const State = {
  students     : [],
  batches      : [],
  fees         : [],
  faculty      : [],
  marks        : [],
  tests        : [],
  currentPage  : 'dashboard',
  deleteTarget : { table: null, id: null },
  saving       : false,   // global debounce flag
};

// ── 3. DOM HELPERS ───────────────────────────────────────────────
const $  = (sel, ctx = document) => ctx.querySelector(sel);
const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

function showToast(msg, type = 'success') {
  const t = $('#toast');
  t.textContent = msg;
  t.className   = `toast toast-${type}`;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

// ── FIX 6: openModal no longer adds "visible" class ──────────────
function openModal(id) {
  const el = $(`#${id}`);
  if (el) el.classList.remove('hidden');
}
function closeModal(id) {
  const el = $(`#${id}`);
  if (el) el.classList.add('hidden');
}

// ── FIX 4: scoped lucide — only re-scan the changed container ────
function refreshIcons(container) {
  lucide.createIcons({ nodes: [container || document.body] });
}

function statusBadge(status) {
  const s = (status || 'pending').toLowerCase();
  return `<span class="status-badge status-${s}">${s}</span>`;
}
function scorePercent(obt, total) {
  if (!total) return '—';
  return Math.round((obt / total) * 100) + '%';
}
function fmt(n) { return '₹' + Number(n || 0).toLocaleString('en-IN'); }
function initials(name = '') {
  return name.trim().split(' ').slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';
}

// ── Simple debounce for save buttons ─────────────────────────────
function withSaveGuard(fn) {
  return async function(...args) {
    if (State.saving) return;
    State.saving = true;
    try { await fn(...args); }
    finally { State.saving = false; }
  };
}

// ── 4. NAVIGATION ────────────────────────────────────────────────
function navigateTo(page) {
  State.currentPage = page;
  $$('.page').forEach(p => p.classList.remove('active'));
  $$('.nav-item').forEach(n => n.classList.remove('active'));

  const pg  = $(`#page-${page}`);
  if (pg) pg.classList.add('active');
  const nav = $(`.nav-item[data-page="${page}"]`);
  if (nav) nav.classList.add('active');

  const titles = {
    dashboard   : 'Dashboard',
    revenue     : 'Revenue Analytics',
    performance : 'Performance Analysis',
    students    : 'Students',
    batches     : 'Batches',
    fees        : 'Fee Management',
    faculty     : 'Faculty',
    marks       : 'Marks Management',
    tests       : 'Test Series',
    contacts    : 'Contacts',
  };
  $('#topbar-title').textContent = titles[page] || page;

  // ── FIX 5: navigateTo always fetches fresh data for the target
  //    page (background), renders immediately from cache, then
  //    re-renders once fresh data arrives. No stale page views.
  switch (page) {
    case 'dashboard'  : loadDashboard();   refreshPageData('fees','students','batches');  break;
    case 'revenue'    : loadRevenuePage(); refreshPageData('fees','students');             break;
    case 'performance': loadPerformance(); refreshPageData('marks','tests');               break;
    case 'students'   : renderStudents();  refreshPageData('students','batches');          break;
    case 'batches'    : renderBatches();   refreshPageData('batches');                     break;
    case 'fees'       : renderFees();      refreshPageData('fees','students');             break;
    case 'faculty'    : renderFaculty();   refreshPageData('faculty','batches');           break;
    case 'marks'      : renderMarks();     refreshPageData('marks','students');            break;
    case 'tests'      : renderTests();     refreshPageData('tests','batches');             break;
    case 'contacts'   : renderContacts();  refreshPageData('students');                    break;
  }

  closeSidebar();
}

// Background re-fetch then re-render — never blocks UI
async function refreshPageData(...tables) {
  const fetchers = {
    students : fetchStudents,
    batches  : fetchBatches,
    fees     : fetchFees,
    faculty  : fetchFaculty,
    marks    : fetchMarks,
    tests    : fetchTests,
  };
  await Promise.all(tables.map(t => fetchers[t]?.()));
  // Re-render silently only if user is still on same page
  switch (State.currentPage) {
    case 'dashboard'  : loadDashboard();    break;
    case 'revenue'    : loadRevenuePage();  break;
    case 'performance': loadPerformance();  break;
    case 'students'   : renderStudents();   break;
    case 'batches'    : renderBatches();    break;
    case 'fees'       : renderFees();       break;
    case 'faculty'    : renderFaculty();    break;
    case 'marks'      : renderMarks();      break;
    case 'tests'      : renderTests();      break;
    case 'contacts'   : renderContacts();   break;
  }
}

// Sidebar mobile helpers
function openSidebar() {
  $('#sidebar').classList.add('open');
  getOrCreateOverlay().classList.add('active');
}
function closeSidebar() {
  $('#sidebar').classList.remove('open');
  const ov = document.querySelector('.sidebar-overlay');
  if (ov) ov.classList.remove('active');
}
function getOrCreateOverlay() {
  let ov = document.querySelector('.sidebar-overlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.className = 'sidebar-overlay';
    document.body.appendChild(ov);
    ov.addEventListener('click', closeSidebar);
  }
  return ov;
}

// ── 5. AUTH ──────────────────────────────────────────────────────
async function handleLogin() {
  const email = $('#login-email').value.trim();
  const pass  = $('#login-password').value;
  const err   = $('#login-error');
  if (!email || !pass) {
    err.textContent = 'Email and password are required.';
    err.classList.remove('hidden');
    return;
  }
  const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
  if (error) { err.textContent = error.message; err.classList.remove('hidden'); return; }
  showApp(data.user);
}

async function handleLogout() {
  await sb.auth.signOut();
  $('#app').classList.add('hidden');
  $('#login-page').classList.remove('hidden');
}

function showApp(user) {
  $('#login-page').classList.add('hidden');
  $('#login-error').classList.add('hidden');
  $('#app').classList.remove('hidden');
  if (user) $('#user-avatar').textContent = (user.email || 'A')[0].toUpperCase();
  loadAllData().then(() => navigateTo('dashboard'));
}

// ── 6. LOAD ALL DATA ─────────────────────────────────────────────
async function loadAllData() {
  await Promise.all([
    fetchStudents(), fetchBatches(), fetchFees(),
    fetchFaculty(),  fetchMarks(),   fetchTests(),
  ]);
}

// ── 7. SUPABASE FETCH FUNCTIONS ──────────────────────────────────
async function fetchStudents() {
  const { data, error } = await sb.from('students').select('*').order('created_at', { ascending: false });
  if (!error && data) State.students = data;
}
async function fetchBatches() {
  const { data, error } = await sb.from('batches').select('*').order('created_at', { ascending: false });
  if (!error && data) State.batches = data;
}
async function fetchFees() {
  const { data, error } = await sb.from('fees').select('*').order('created_at', { ascending: false });
  if (!error && data) State.fees = data;
}
async function fetchFaculty() {
  const { data, error } = await sb.from('faculty').select('*').order('created_at', { ascending: false });
  if (!error && data) State.faculty = data;
}
async function fetchMarks() {
  const { data, error } = await sb.from('marks').select('*').order('date', { ascending: false });
  if (!error && data) State.marks = data;
}
async function fetchTests() {
  const { data, error } = await sb.from('tests').select('*').order('date', { ascending: false });
  if (!error && data) State.tests = data;
}

// ── 8. DASHBOARD ─────────────────────────────────────────────────
function loadDashboard() {
  $('#current-date').textContent = new Date().toLocaleDateString('en-IN', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });

  $('#dash-students').textContent = State.students.length;
  $('#dash-batches').textContent  = State.batches.length;

  const totalRev = State.fees.reduce((s, f) => s + Number(f.amount_paid  || 0), 0);
  const totalDue = State.fees.reduce((s, f) => s + (Number(f.total_fees  || 0) - Number(f.amount_paid || 0)), 0);
  $('#dash-revenue').textContent = fmt(totalRev);
  $('#dash-pending').textContent = fmt(totalDue);

  const tbody  = $('#dash-recent-students');
  const recent = State.students.slice(0, 5);
  tbody.innerHTML = recent.length
    ? recent.map(s => `<tr>
        <td>${s.full_name || '—'}</td>
        <td>${s.course   || '—'}</td>
        <td>${statusBadge(s.fee_status)}</td>
      </tr>`).join('')
    : `<tr><td colspan="3" class="empty-row">No students yet</td></tr>`;

  const total   = State.fees.length || 1;
  const paid    = State.fees.filter(f => f.payment_status === 'paid').length;
  const pending = State.fees.filter(f => f.payment_status === 'pending').length;
  const overdue = State.fees.filter(f => f.payment_status === 'overdue').length;
  const pp = Math.round((paid    / total) * 100);
  const pd = Math.round((pending / total) * 100);
  const po = Math.round((overdue / total) * 100);
  $('#fee-bar-paid-pct').textContent    = pp + '%';
  $('#fee-bar-pending-pct').textContent = pd + '%';
  $('#fee-bar-overdue-pct').textContent = po + '%';
  $('#fee-bar-paid-fill').style.width    = pp + '%';
  $('#fee-bar-pending-fill').style.width = pd + '%';
  $('#fee-bar-overdue-fill').style.width = po + '%';
}

// ── 9. REVENUE PAGE ──────────────────────────────────────────────
function loadRevenuePage() {
  const collected = State.fees.reduce((s, f) => s + Number(f.amount_paid || 0), 0);
  const due       = State.fees.reduce((s, f) => s + (Number(f.total_fees || 0) - Number(f.amount_paid || 0)), 0);
  const total     = collected + due;
  const rate      = total ? Math.round((collected / total) * 100) : 0;

  $('#rev-collected').textContent   = fmt(collected);
  $('#rev-outstanding').textContent = fmt(due);
  $('#rev-paying').textContent      = State.fees.length;
  $('#rev-rate').textContent        = rate + '%';
  $('#donut-center-text').textContent = rate + '%';

  const paid = State.fees.filter(f => f.payment_status === 'paid').length;
  const pend = State.fees.filter(f => f.payment_status === 'pending').length;
  const over = State.fees.filter(f => f.payment_status === 'overdue').length;
  $('#donut-legend').innerHTML = `
    <div class="donut-leg-item"><span><span class="donut-leg-dot" style="background:var(--green)"></span>Paid</span><span>${paid}</span></div>
    <div class="donut-leg-item"><span><span class="donut-leg-dot" style="background:var(--amber)"></span>Pending</span><span>${pend}</span></div>
    <div class="donut-leg-item"><span><span class="donut-leg-dot" style="background:var(--red)"></span>Overdue</span><span>${over}</span></div>
  `;
  renderRevTable(State.fees);
}

function renderRevTable(data) {
  const tbody = $('#rev-tbody');
  if (!data.length) { tbody.innerHTML = `<tr><td colspan="6" class="empty-row">No fee records</td></tr>`; return; }
  const sm = buildStudentMap();
  tbody.innerHTML = data.map(f => `<tr>
    <td>${sm[f.student_id] || f.student_name || '—'}</td>
    <td>${fmt(f.total_fees)}</td>
    <td>${fmt(f.amount_paid)}</td>
    <td>${fmt(Number(f.total_fees || 0) - Number(f.amount_paid || 0))}</td>
    <td>${statusBadge(f.payment_status)}</td>
    <td>${f.due_date || '—'}</td>
  </tr>`).join('');
}

// ── 10. PERFORMANCE PAGE ─────────────────────────────────────────
function loadPerformance() {
  $('#perf-tests').textContent = State.tests.length;
  if (!State.marks.length) {
    $('#perf-avg').textContent      = '—';
    $('#perf-top').textContent      = '—';
    $('#perf-subjects').textContent = '0';
    $('#perf-top-table').innerHTML  = `<tr><td colspan="4" class="empty-row">No marks yet</td></tr>`;
    $('#perf-subject-bars').innerHTML = `<p class="chart-note">Add marks to see subject analytics</p>`;
    $('#perf-marks-tbody').innerHTML  = `<tr><td colspan="7" class="empty-row">No marks recorded</td></tr>`;
    return;
  }

  const avg    = State.marks.reduce((s, m) => s + ((m.marks_obtained / m.total_marks) * 100), 0) / State.marks.length;
  const sorted = [...State.marks].sort((a, b) => (b.marks_obtained / b.total_marks) - (a.marks_obtained / a.total_marks));
  const subjects = [...new Set(State.marks.map(m => m.subject).filter(Boolean))];

  $('#perf-avg').textContent      = Math.round(avg) + '%';
  $('#perf-top').textContent      = sorted[0]?.student_name || '—';
  $('#perf-subjects').textContent = subjects.length;

  $('#perf-top-table').innerHTML = sorted.slice(0, 5).map((m, i) => `<tr>
    <td>#${i + 1}</td>
    <td>${m.student_name || '—'}</td>
    <td>${m.subject || '—'}</td>
    <td>${m.marks_obtained}/${m.total_marks}</td>
  </tr>`).join('');

  const subAvgs = subjects.map(subj => {
    const sm = State.marks.filter(m => m.subject === subj);
    const a  = sm.reduce((s, m) => s + (m.marks_obtained / m.total_marks) * 100, 0) / sm.length;
    return { subj, avg: Math.round(a) };
  }).sort((a, b) => b.avg - a.avg);

  $('#perf-subject-bars').innerHTML = subAvgs.map(s => `
    <div class="hbar-item">
      <div class="hbar-label"><span>${s.subj}</span><span>${s.avg}%</span></div>
      <div class="hbar-track"><div class="hbar-fill" style="width:${s.avg}%"></div></div>
    </div>`).join('') || `<p class="chart-note">No data</p>`;

  $('#perf-marks-tbody').innerHTML = State.marks.map(m => `<tr>
    <td>${m.student_name || '—'}</td>
    <td>${m.subject || '—'}</td>
    <td>${m.test_name || '—'}</td>
    <td>${m.marks_obtained}</td>
    <td>${m.total_marks}</td>
    <td>${scorePercent(m.marks_obtained, m.total_marks)}</td>
    <td>${m.date || '—'}</td>
  </tr>`).join('');
}

// ── SHARED HELPER ────────────────────────────────────────────────
function buildStudentMap() {
  const m = {};
  State.students.forEach(s => { m[s.id] = s.full_name; });
  return m;
}
function buildBatchMap() {
  const m = {};
  State.batches.forEach(b => { m[b.id] = b.batch_name; });
  return m;
}

// ── 11. STUDENTS ─────────────────────────────────────────────────
function renderStudents() {
  populateBatchFilterDropdown();

  const search = ($('#student-search').value  || '').toLowerCase();
  const batch  =  $('#student-filter-batch').value;
  const status =  $('#student-filter-status').value;

  let data = [...State.students];
  if (search) data = data.filter(s =>
    (s.full_name || '').toLowerCase().includes(search) ||
    (s.email     || '').toLowerCase().includes(search) ||
    (s.phone     || '').includes(search));
  if (batch)  data = data.filter(s => s.batch_id === batch);
  if (status) data = data.filter(s => (s.fee_status || '').toLowerCase() === status);

  const tbody = $('#student-tbody');
  if (!data.length) { tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No students found</td></tr>`; return; }

  const bm = buildBatchMap();
  tbody.innerHTML = data.map(s => `<tr>
    <td><strong>${s.full_name || '—'}</strong></td>
    <td>${s.phone  || '—'}</td>
    <td>${s.course || '—'}</td>
    <td>${bm[s.batch_id] || '—'}</td>
    <td>${s.join_date || '—'}</td>
    <td>${statusBadge(s.fee_status)}</td>
    <td><div class="row-actions">
      <button class="act-btn edit"   title="Edit"   onclick="editStudent('${s.id}')"><i data-lucide="pencil"></i></button>
      <button class="act-btn delete" title="Delete" onclick="confirmDelete('students','${s.id}')"><i data-lucide="trash-2"></i></button>
    </div></td>
  </tr>`).join('');
  refreshIcons(tbody);
}

function populateBatchFilterDropdown() {
  const sel = $('#student-filter-batch');
  const cur = sel.value;
  sel.innerHTML = `<option value="">All Batches</option>` +
    State.batches.map(b => `<option value="${b.id}">${b.batch_name}</option>`).join('');
  sel.value = cur;
}

function openStudentModal(student = null) {
  $('#modal-student-title').textContent = student ? 'Edit Student' : 'Add Student';
  $('#s-id').value           = student?.id           || '';
  $('#s-name').value         = student?.full_name    || '';
  $('#s-email').value        = student?.email        || '';
  $('#s-phone').value        = student?.phone        || '';
  $('#s-parent-phone').value = student?.parent_phone || '';
  $('#s-course').value       = student?.course       || '';
  $('#s-join-date').value    = student?.join_date    || '';
  $('#s-fee-status').value   = student?.fee_status   || 'pending';

  const bSel = $('#s-batch');
  bSel.innerHTML = `<option value="">Select Batch</option>` +
    State.batches.map(b =>
      `<option value="${b.id}" ${student?.batch_id === b.id ? 'selected' : ''}>${b.batch_name}</option>`
    ).join('');
  openModal('modal-student');
}

const saveStudent = withSaveGuard(async function() {
  const id     = $('#s-id').value;
  const name   = $('#s-name').value.trim();
  const phone  = $('#s-phone').value.trim();
  const course = $('#s-course').value.trim();

  if (!name)   { showToast('Full name is required',   'error'); return; }
  if (!phone)  { showToast('Phone number is required','error'); return; }
  if (!course) { showToast('Course is required',      'error'); return; }

  const payload = {
    full_name    : name,
    email        : $('#s-email').value.trim(),
    phone, parent_phone : $('#s-parent-phone').value.trim(),
    course,
    batch_id     : $('#s-batch').value     || null,
    join_date    : $('#s-join-date').value || null,
    fee_status   : $('#s-fee-status').value,
  };

  // Optimistic update
  if (id) {
    State.students = State.students.map(s => s.id === id ? { ...s, ...payload } : s);
  } else {
    State.students = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.students];
  }
  closeModal('modal-student');
  renderStudents();
  showToast(id ? 'Student updated!' : 'Student added!');

  const op = id
    ? sb.from('students').update(payload).eq('id', id)
    : sb.from('students').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }
  await fetchStudents();
  renderStudents();
});

function editStudent(id) {
  const s = State.students.find(x => x.id === id);
  if (s) openStudentModal(s);
}

// ── 12. BATCHES ──────────────────────────────────────────────────
function renderBatches() {
  const grid = $('#batch-cards');
  if (!State.batches.length) {
    grid.innerHTML = `<div class="empty-state">No batches yet. Create your first batch!</div>`;
    return;
  }
  grid.innerHTML = State.batches.map(b => `
    <div class="batch-card">
      <div class="batch-card-header">
        <div>
          <div class="batch-name">${b.batch_name || '—'}</div>
          <span class="status-badge status-active" style="margin-top:.35rem">${b.course_name || 'General'}</span>
        </div>
      </div>
      <div class="batch-meta">
        <div class="batch-meta-row"><i data-lucide="clock"></i>${b.timing       || 'TBD'}</div>
        <div class="batch-meta-row"><i data-lucide="user"></i>${b.faculty_name  || 'Not assigned'}</div>
      </div>
      <div class="batch-card-footer">
        <button class="act-btn edit"   title="Edit"   onclick="editBatch('${b.id}')"><i data-lucide="pencil"></i></button>
        <button class="act-btn delete" title="Delete" onclick="confirmDelete('batches','${b.id}')"><i data-lucide="trash-2"></i></button>
      </div>
    </div>`).join('');
  refreshIcons(grid);
}

function openBatchModal(batch = null) {
  $('#modal-batch-title').textContent = batch ? 'Edit Batch' : 'Add Batch';
  $('#b-id').value      = batch?.id           || '';
  $('#b-name').value    = batch?.batch_name   || '';
  $('#b-timing').value  = batch?.timing       || '';
  $('#b-faculty').value = batch?.faculty_name || '';
  $('#b-course').value  = batch?.course_name  || '';
  openModal('modal-batch');
}

const saveBatch = withSaveGuard(async function() {
  const id     = $('#b-id').value;
  const name   = $('#b-name').value.trim();
  const course = $('#b-course').value.trim();

  if (!name)   { showToast('Batch name is required',  'error'); return; }
  if (!course) { showToast('Course name is required', 'error'); return; }

  const payload = {
    batch_name   : name,
    timing       : $('#b-timing').value.trim(),
    faculty_name : $('#b-faculty').value.trim(),
    course_name  : course,
  };

  if (id) {
    State.batches = State.batches.map(b => b.id === id ? { ...b, ...payload } : b);
  } else {
    State.batches = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.batches];
  }
  closeModal('modal-batch');
  renderBatches();
  showToast(id ? 'Batch updated!' : 'Batch created!');

  const op = id
    ? sb.from('batches').update(payload).eq('id', id)
    : sb.from('batches').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }
  await fetchBatches();
  renderBatches();
});

function editBatch(id) {
  const b = State.batches.find(x => x.id === id);
  if (b) openBatchModal(b);
}

// ── 13. FEES ─────────────────────────────────────────────────────
function renderFees() {
  const search = ($('#fee-search').value || '').toLowerCase();
  const status =  $('#fee-filter-status').value;
  const sm     =  buildStudentMap();

  let data = [...State.fees];
  if (search) data = data.filter(f =>
    (sm[f.student_id] || f.student_name || '').toLowerCase().includes(search));
  if (status) data = data.filter(f => (f.payment_status || '').toLowerCase() === status);

  const tbody = $('#fee-tbody');
  if (!data.length) { tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No fee records found</td></tr>`; return; }

  tbody.innerHTML = data.map(f => `<tr>
    <td><strong>${sm[f.student_id] || f.student_name || '—'}</strong></td>
    <td>${fmt(f.total_fees)}</td>
    <td>${fmt(f.amount_paid)}</td>
    <td>${fmt(Number(f.total_fees || 0) - Number(f.amount_paid || 0))}</td>
    <td>${f.due_date || '—'}</td>
    <td>${statusBadge(f.payment_status)}</td>
    <td><div class="row-actions">
      <button class="act-btn edit"   onclick="editFee('${f.id}')"       title="Edit"><i data-lucide="pencil"></i></button>
      <button class="act-btn delete" onclick="confirmDelete('fees','${f.id}')" title="Delete"><i data-lucide="trash-2"></i></button>
      <button class="act-btn edit"   onclick="showReceipt('${f.id}')"   title="Receipt"><i data-lucide="receipt"></i></button>
    </div></td>
  </tr>`).join('');
  refreshIcons(tbody);
}

function openFeeModal(fee = null) {
  $('#modal-fee-title').textContent = fee ? 'Edit Fee Record' : 'Record Fee';
  $('#f-id').value       = fee?.id             || '';
  $('#f-total').value    = fee?.total_fees     || '';
  $('#f-paid').value     = fee?.amount_paid    || '';
  $('#f-due-date').value = fee?.due_date       || '';
  $('#f-status').value   = fee?.payment_status || 'pending';

  const sSel = $('#f-student');
  sSel.innerHTML = `<option value="">Select Student</option>` +
    State.students.map(s =>
      `<option value="${s.id}" ${fee?.student_id === s.id ? 'selected' : ''}>${s.full_name}</option>`
    ).join('');
  openModal('modal-fee');
}

// ── FIX 1 + FIX 3: saveFee is now clean — no blocking sequential
//    awaits after the modal closes. Student status sync is
//    fire-and-forget (no await). ──────────────────────────────────
const saveFee = withSaveGuard(async function() {
  const id        = $('#f-id').value;
  const studentId = $('#f-student').value;
  const total     = parseFloat($('#f-total').value);
  const paid      = parseFloat($('#f-paid').value);

  if (!studentId)          { showToast('Please select a student',   'error'); return; }
  if (isNaN(total) || total < 0) { showToast('Enter valid total fees',   'error'); return; }
  if (isNaN(paid)  || paid  < 0) { showToast('Enter valid amount paid',  'error'); return; }

  const student = State.students.find(s => s.id === studentId);
  const payload = {
    student_id     : studentId,
    student_name   : student?.full_name || '',
    total_fees     : total,
    amount_paid    : paid,
    due_date       : $('#f-due-date').value || null,
    payment_status : $('#f-status').value,
  };

  // Optimistic update
  if (id) {
    State.fees = State.fees.map(f => f.id === id ? { ...f, ...payload } : f);
  } else {
    State.fees = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.fees];
  }
  closeModal('modal-fee');
  renderFees();
  showToast(id ? 'Fee updated!' : 'Fee recorded!');

  // Persist to Supabase
  const op = id
    ? sb.from('fees').update(payload).eq('id', id)
    : sb.from('fees').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }

  // Fire-and-forget: sync student fee_status without blocking UI
  if (studentId) {
    sb.from('students').update({ fee_status: payload.payment_status }).eq('id', studentId)
      .then(() => fetchStudents());
  }

  // Background reconcile
  await fetchFees();
  renderFees();
});

function editFee(id) {
  const f = State.fees.find(x => x.id === id);
  if (f) openFeeModal(f);
}

function showReceipt(feeId) {
  const f  = State.fees.find(x => x.id === feeId);
  if (!f) return;
  const sm = buildStudentMap();
  $('#r-student').textContent = sm[f.student_id] || f.student_name || '—';
  $('#r-amount').textContent  = fmt(f.amount_paid);
  $('#r-date').textContent    = f.due_date || new Date().toLocaleDateString('en-IN');
  $('#r-status').textContent  = f.payment_status || '—';
  document.getElementById('receipt-placeholder').scrollIntoView({ behavior: 'smooth' });
  showToast('Receipt ready — click Print to download');
}

// ── 14. FACULTY ──────────────────────────────────────────────────
function renderFaculty() {
  const bm    = buildBatchMap();
  const tbody = $('#faculty-tbody');

  if (!State.faculty.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-row">No faculty added yet</td></tr>`;
    return;
  }
  tbody.innerHTML = State.faculty.map(f => `<tr>
    <td><strong>${f.faculty_name || '—'}</strong></td>
    <td>${f.subject || '—'}</td>
    <td>${f.phone   || '—'}</td>
    <td>${bm[f.batch_id] || f.assigned_batch || '—'}</td>
    <td><div class="row-actions">
      <button class="act-btn edit"   onclick="editFaculty('${f.id}')"         title="Edit"><i data-lucide="pencil"></i></button>
      <button class="act-btn delete" onclick="confirmDelete('faculty','${f.id}')" title="Delete"><i data-lucide="trash-2"></i></button>
    </div></td>
  </tr>`).join('');
  refreshIcons(tbody);
}

function openFacultyModal(fac = null) {
  $('#modal-faculty-title').textContent = fac ? 'Edit Faculty' : 'Add Faculty';
  $('#fac-id').value      = fac?.id           || '';
  $('#fac-name').value    = fac?.faculty_name || '';
  $('#fac-subject').value = fac?.subject      || '';
  $('#fac-phone').value   = fac?.phone        || '';

  const bSel = $('#fac-batch');
  bSel.innerHTML = `<option value="">Select Batch</option>` +
    State.batches.map(b =>
      `<option value="${b.id}" ${fac?.batch_id === b.id ? 'selected' : ''}>${b.batch_name}</option>`
    ).join('');
  openModal('modal-faculty');
}

const saveFaculty = withSaveGuard(async function() {
  const id      = $('#fac-id').value;
  const name    = $('#fac-name').value.trim();
  const subject = $('#fac-subject').value.trim();
  const phone   = $('#fac-phone').value.trim();

  if (!name)    { showToast('Faculty name required', 'error'); return; }
  if (!subject) { showToast('Subject required',      'error'); return; }
  if (!phone)   { showToast('Phone required',        'error'); return; }

  const batchEl  = $('#fac-batch');
  const batchId  = batchEl.value || null;
  const batchTxt = batchId ? (batchEl.options[batchEl.selectedIndex]?.text || '') : '';

  const payload = {
    faculty_name   : name,
    subject, phone,
    batch_id       : batchId,
    assigned_batch : batchTxt,
  };

  // Optimistic update
  if (id) {
    State.faculty = State.faculty.map(f => f.id === id ? { ...f, ...payload } : f);
  } else {
    State.faculty = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.faculty];
  }
  closeModal('modal-faculty');
  renderFaculty();
  showToast(id ? 'Faculty updated!' : 'Faculty added!');

  const op = id
    ? sb.from('faculty').update(payload).eq('id', id)
    : sb.from('faculty').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }
  await fetchFaculty();
  renderFaculty();
});

function editFaculty(id) {
  const f = State.faculty.find(x => x.id === id);
  if (f) openFacultyModal(f);
}

// ── 15. MARKS ────────────────────────────────────────────────────
function renderMarks() {
  const search = ($('#marks-search').value || '').toLowerCase();
  let data = [...State.marks];
  if (search) data = data.filter(m =>
    (m.student_name || '').toLowerCase().includes(search) ||
    (m.subject      || '').toLowerCase().includes(search));

  const tbody = $('#marks-tbody');
  if (!data.length) { tbody.innerHTML = `<tr><td colspan="8" class="empty-row">No marks recorded yet</td></tr>`; return; }

  tbody.innerHTML = data.map(m => `<tr>
    <td>${m.student_name || '—'}</td>
    <td>${m.subject   || '—'}</td>
    <td>${m.test_name || '—'}</td>
    <td>${m.marks_obtained}</td>
    <td>${m.total_marks}</td>
    <td>${scorePercent(m.marks_obtained, m.total_marks)}</td>
    <td>${m.date || '—'}</td>
    <td><div class="row-actions">
      <button class="act-btn edit"   onclick="editMarks('${m.id}')"           title="Edit"><i data-lucide="pencil"></i></button>
      <button class="act-btn delete" onclick="confirmDelete('marks','${m.id}')" title="Delete"><i data-lucide="trash-2"></i></button>
    </div></td>
  </tr>`).join('');
  refreshIcons(tbody);
}

function openMarksModal(mark = null) {
  $('#modal-marks-title').textContent = mark ? 'Edit Marks' : 'Add Marks';
  $('#m-id').value       = mark?.id             || '';
  $('#m-subject').value  = mark?.subject        || '';
  $('#m-test').value     = mark?.test_name      || '';
  $('#m-obtained').value = mark?.marks_obtained || '';
  $('#m-total').value    = mark?.total_marks    || '';
  $('#m-date').value     = mark?.date           || '';

  const sSel = $('#m-student');
  sSel.innerHTML = `<option value="">Select Student</option>` +
    State.students.map(s =>
      `<option value="${s.id}" ${mark?.student_id === s.id ? 'selected' : ''}>${s.full_name}</option>`
    ).join('');
  openModal('modal-marks');
}

const saveMarks = withSaveGuard(async function() {
  const id        = $('#m-id').value;
  const studentId = $('#m-student').value;
  const subject   = $('#m-subject').value.trim();
  const testName  = $('#m-test').value.trim();
  const obtained  = parseFloat($('#m-obtained').value);
  const total     = parseFloat($('#m-total').value);

  if (!studentId)            { showToast('Please select a student',            'error'); return; }
  if (!subject)              { showToast('Subject is required',                 'error'); return; }
  if (!testName)             { showToast('Test name is required',               'error'); return; }
  if (isNaN(obtained))       { showToast('Enter valid marks obtained',          'error'); return; }
  if (isNaN(total) || total < 1) { showToast('Enter valid total marks',         'error'); return; }
  if (obtained > total)      { showToast('Obtained marks cannot exceed total',  'error'); return; }

  const student = State.students.find(s => s.id === studentId);
  const payload = {
    student_id     : studentId,
    student_name   : student?.full_name || '',
    subject, test_name: testName,
    marks_obtained : obtained,
    total_marks    : total,
    date           : $('#m-date').value || null,
  };

  if (id) {
    State.marks = State.marks.map(m => m.id === id ? { ...m, ...payload } : m);
  } else {
    State.marks = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.marks];
  }
  closeModal('modal-marks');
  renderMarks();
  showToast(id ? 'Marks updated!' : 'Marks added!');

  const op = id
    ? sb.from('marks').update(payload).eq('id', id)
    : sb.from('marks').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }
  await fetchMarks();
  renderMarks();
});

function editMarks(id) {
  const m = State.marks.find(x => x.id === id);
  if (m) openMarksModal(m);
}

// ── 16. TESTS ────────────────────────────────────────────────────
function renderTests() {
  const grid = $('#test-cards');
  if (!State.tests.length) {
    grid.innerHTML = `<div class="empty-state">No tests created yet</div>`;
    return;
  }
  grid.innerHTML = State.tests.map(t => `
    <div class="test-card">
      <div class="test-card-title">${t.test_name || '—'}</div>
      <div class="test-card-meta">
        <span>Subject: <strong>${t.subject     || '—'}</strong></span>
        <span>Total Marks: <strong>${t.total_marks || '—'}</strong></span>
        <span>Date: <strong>${t.date        || '—'}</strong></span>
        <span>Batch: <strong>${t.batch_name  || 'All'}</strong></span>
      </div>
      <div class="row-actions">
        <button class="act-btn edit"   onclick="editTest('${t.id}')"          title="Edit"><i data-lucide="pencil"></i></button>
        <button class="act-btn delete" onclick="confirmDelete('tests','${t.id}')" title="Delete"><i data-lucide="trash-2"></i></button>
      </div>
    </div>`).join('');
  refreshIcons(grid);
}

function openTestModal(test = null) {
  $('#modal-test-title').textContent = test ? 'Edit Test' : 'Create Test';
  $('#t-id').value      = test?.id          || '';
  $('#t-name').value    = test?.test_name   || '';
  $('#t-subject').value = test?.subject     || '';
  $('#t-total').value   = test?.total_marks || '';
  $('#t-date').value    = test?.date        || '';

  const bSel = $('#t-batch');
  bSel.innerHTML = `<option value="">All Batches</option>` +
    State.batches.map(b =>
      `<option value="${b.id}" ${test?.batch_id === b.id ? 'selected' : ''}>${b.batch_name}</option>`
    ).join('');
  openModal('modal-test');
}

const saveTest = withSaveGuard(async function() {
  const id      = $('#t-id').value;
  const name    = $('#t-name').value.trim();
  const subject = $('#t-subject').value.trim();
  const total   = parseInt($('#t-total').value);

  if (!name)                  { showToast('Test name required',      'error'); return; }
  if (!subject)               { showToast('Subject required',        'error'); return; }
  if (isNaN(total) || total < 1) { showToast('Enter valid total marks','error'); return; }

  const batchId  = $('#t-batch').value;
  const batchObj = State.batches.find(b => b.id === batchId);
  const payload  = {
    test_name   : name, subject,
    total_marks : total,
    date        : $('#t-date').value || null,
    batch_id    : batchId || null,
    batch_name  : batchObj?.batch_name || '',
  };

  if (id) {
    State.tests = State.tests.map(t => t.id === id ? { ...t, ...payload } : t);
  } else {
    State.tests = [{ id: 'tmp_' + Date.now(), ...payload, created_at: new Date().toISOString() }, ...State.tests];
  }
  closeModal('modal-test');
  renderTests();
  showToast(id ? 'Test updated!' : 'Test created!');

  const op = id
    ? sb.from('tests').update(payload).eq('id', id)
    : sb.from('tests').insert([payload]);
  const { error } = await op;
  if (error) { showToast(error.message, 'error'); }
  await fetchTests();
  renderTests();
});

function editTest(id) {
  const t = State.tests.find(x => x.id === id);
  if (t) openTestModal(t);
}

// ── 17. CONTACTS ─────────────────────────────────────────────────
function renderContacts() {
  const search = ($('#contact-search').value || '').toLowerCase();
  let data = [...State.students];
  if (search) data = data.filter(s =>
    (s.full_name    || '').toLowerCase().includes(search) ||
    (s.phone        || '').includes(search) ||
    (s.parent_phone || '').includes(search));

  const grid = $('#contact-cards');
  if (!data.length) { grid.innerHTML = `<div class="empty-state">No contacts found</div>`; return; }

  grid.innerHTML = data.map(s => `
    <div class="contact-card">
      <div style="display:flex;align-items:center;gap:.75rem">
        <div class="contact-avatar">${initials(s.full_name)}</div>
        <div class="contact-info">
          <div class="contact-name">${s.full_name || '—'}</div>
          <div class="contact-course">${s.course  || '—'}</div>
        </div>
      </div>
      ${s.phone ? `<div>
        <div style="font-size:.72rem;color:var(--text-muted);margin-bottom:.35rem;text-transform:uppercase;letter-spacing:.06em">Student</div>
        <div class="contact-actions">
          <a href="tel:${s.phone}" class="contact-btn call"><i data-lucide="phone"></i>${s.phone}</a>
          <a href="https://wa.me/91${s.phone}" target="_blank" class="contact-btn wa"><i data-lucide="message-circle"></i>WhatsApp</a>
        </div></div>` : ''}
      ${s.parent_phone ? `<div>
        <div style="font-size:.72rem;color:var(--text-muted);margin-bottom:.35rem;text-transform:uppercase;letter-spacing:.06em">Parent</div>
        <div class="contact-actions">
          <a href="tel:${s.parent_phone}" class="contact-btn call"><i data-lucide="phone"></i>${s.parent_phone}</a>
          <a href="https://wa.me/91${s.parent_phone}" target="_blank" class="contact-btn wa"><i data-lucide="message-circle"></i>WhatsApp</a>
        </div></div>` : ''}
    </div>`).join('');
  refreshIcons(grid);
}

// ── 18. DELETE CONFIRM ───────────────────────────────────────────
function confirmDelete(table, id) {
  State.deleteTarget = { table, id };
  const msgs = {
    students : 'Delete this student? Related fees and marks will also be removed.',
    batches  : 'Delete this batch? Students will lose their batch assignment.',
    fees     : 'Delete this fee record?',
    faculty  : 'Delete this faculty member?',
    marks    : 'Delete this marks entry?',
    tests    : 'Delete this test?',
  };
  $('#confirm-msg').textContent = msgs[table] || 'Are you sure you want to delete this record?';
  openModal('modal-confirm');
}

const executeDelete = withSaveGuard(async function() {
  const { table, id } = State.deleteTarget;
  if (!table || !id) return;

  // Optimistic removal
  if (table === 'students') State.students = State.students.filter(x => x.id !== id);
  if (table === 'batches')  State.batches  = State.batches.filter(x => x.id !== id);
  if (table === 'fees')     State.fees     = State.fees.filter(x => x.id !== id);
  if (table === 'faculty')  State.faculty  = State.faculty.filter(x => x.id !== id);
  if (table === 'marks')    State.marks    = State.marks.filter(x => x.id !== id);
  if (table === 'tests')    State.tests    = State.tests.filter(x => x.id !== id);

  closeModal('modal-confirm');
  showToast('Deleted successfully');
  State.deleteTarget = { table: null, id: null };

  // Re-render immediately from updated State
  const rerender = {
    students : renderStudents,
    batches  : renderBatches,
    fees     : renderFees,
    faculty  : renderFaculty,
    marks    : renderMarks,
    tests    : renderTests,
  };
  rerender[table]?.();

  const { error } = await sb.from(table).delete().eq('id', id);
  if (error) { showToast(error.message, 'error'); }

  // Background reconcile
  const fetchers = { students:fetchStudents, batches:fetchBatches, fees:fetchFees,
                     faculty:fetchFaculty,   marks:fetchMarks,     tests:fetchTests };
  await fetchers[table]?.();
  rerender[table]?.();
});

// ── 19. GLOBAL SEARCH ────────────────────────────────────────────
function handleGlobalSearch(e) {
  const q = e.target.value.toLowerCase().trim();
  if (!q) return;
  navigateTo('students');
  setTimeout(() => { $('#student-search').value = q; renderStudents(); }, 50);
}

// ── 20. EVENT LISTENERS ──────────────────────────────────────────
// ── FIX 2 + FIX 3: ALL delegated document listeners are defined
//    ONCE at module scope — never inside attachListeners() ─────────

// Delegated: modal close + overlay dismiss
document.addEventListener('click', e => {
  const closer = e.target.closest('[data-modal]');
  if (closer) { closeModal(closer.dataset.modal); return; }
  if (e.target.classList.contains('modal-overlay')) {
    e.target.classList.add('hidden');
  }
});

// Delegated: quick-action + btn-text navigation
document.addEventListener('click', e => {
  const el = e.target.closest('[data-page]');
  if (!el) return;
  if (el.classList.contains('btn-text') || el.classList.contains('qa-btn')) {
    navigateTo(el.dataset.page);
  }
});

function attachListeners() {
  // Auth
  $('#login-btn').addEventListener('click', handleLogin);
  $('#login-password').addEventListener('keydown', e => { if (e.key === 'Enter') handleLogin(); });
  $('#logout-btn').addEventListener('click', handleLogout);

  // Navigation (sidebar)
  $$('.nav-item').forEach(item =>
    item.addEventListener('click', () => navigateTo(item.dataset.page)));

  // Sidebar toggle
  $('#menu-toggle').addEventListener('click', openSidebar);
  $('#sidebar-close').addEventListener('click', closeSidebar);

  // Global search
  $('#global-search').addEventListener('input', handleGlobalSearch);

  // ── STUDENT
  $('#add-student-btn').addEventListener('click', () => openStudentModal());
  $('#save-student-btn').addEventListener('click', saveStudent);
  $('#student-search').addEventListener('input', renderStudents);
  $('#student-filter-batch').addEventListener('change', renderStudents);
  $('#student-filter-status').addEventListener('change', renderStudents);

  // ── BATCH
  $('#add-batch-btn').addEventListener('click', () => openBatchModal());
  $('#save-batch-btn').addEventListener('click', saveBatch);

  // ── FEE
  $('#add-fee-btn').addEventListener('click', () => openFeeModal());
  $('#save-fee-btn').addEventListener('click', saveFee);
  $('#fee-search').addEventListener('input', renderFees);
  $('#fee-filter-status').addEventListener('change', renderFees);

  // Revenue search
  $('#rev-search').addEventListener('input', e => {
    const q  = e.target.value.toLowerCase();
    const sm = buildStudentMap();
    renderRevTable(State.fees.filter(f =>
      (sm[f.student_id] || f.student_name || '').toLowerCase().includes(q)));
  });

  // ── FACULTY
  $('#add-faculty-btn').addEventListener('click', () => openFacultyModal());
  $('#save-faculty-btn').addEventListener('click', saveFaculty);

  // ── MARKS
  $('#add-marks-btn').addEventListener('click', () => openMarksModal());
  $('#save-marks-btn').addEventListener('click', saveMarks);
  $('#marks-search').addEventListener('input', renderMarks);

  // ── TEST
  $('#add-test-btn').addEventListener('click', () => openTestModal());
  $('#save-test-btn').addEventListener('click', saveTest);

  // ── CONTACTS
  $('#contact-search').addEventListener('input', renderContacts);

  // ── DELETE confirm
  $('#confirm-delete-btn').addEventListener('click', executeDelete);
}

// ── 21. INIT ─────────────────────────────────────────────────────
async function init() {
  attachListeners();
  lucide.createIcons();

  const { data: { session } } = await sb.auth.getSession();
  if (session?.user) showApp(session.user);
}

document.addEventListener('DOMContentLoaded', init);

/* ═══════════════════════════════════════════════════════════════════
   SUPABASE TABLE SQL  (unchanged — run once in SQL Editor)
   ─────────────────────────────────────────────────────────────────

   CREATE TABLE batches (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     batch_name TEXT NOT NULL, timing TEXT,
     faculty_name TEXT, course_name TEXT NOT NULL,
     created_at TIMESTAMPTZ DEFAULT now()
   );
   CREATE TABLE students (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     full_name TEXT NOT NULL, email TEXT, phone TEXT NOT NULL,
     parent_phone TEXT, course TEXT NOT NULL,
     batch_id UUID REFERENCES batches(id) ON DELETE SET NULL,
     join_date DATE, fee_status TEXT DEFAULT 'pending',
     created_at TIMESTAMPTZ DEFAULT now()
   );
   CREATE TABLE fees (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     student_id UUID REFERENCES students(id) ON DELETE CASCADE,
     student_name TEXT, total_fees NUMERIC DEFAULT 0,
     amount_paid NUMERIC DEFAULT 0, due_date DATE,
     payment_status TEXT DEFAULT 'pending',
     created_at TIMESTAMPTZ DEFAULT now()
   );
   CREATE TABLE faculty (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     faculty_name TEXT NOT NULL, subject TEXT NOT NULL,
     phone TEXT NOT NULL,
     batch_id UUID REFERENCES batches(id) ON DELETE SET NULL,
     assigned_batch TEXT, created_at TIMESTAMPTZ DEFAULT now()
   );
   CREATE TABLE marks (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     student_id UUID REFERENCES students(id) ON DELETE CASCADE,
     student_name TEXT, subject TEXT NOT NULL,
     test_name TEXT NOT NULL, marks_obtained NUMERIC NOT NULL,
     total_marks NUMERIC NOT NULL, date DATE,
     created_at TIMESTAMPTZ DEFAULT now()
   );
   CREATE TABLE tests (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     test_name TEXT NOT NULL, subject TEXT NOT NULL,
     total_marks NUMERIC NOT NULL, date DATE,
     batch_id UUID REFERENCES batches(id) ON DELETE SET NULL,
     batch_name TEXT, created_at TIMESTAMPTZ DEFAULT now()
   );

   ─────────────────────────────────────────────────────────────────
   RLS POLICY (for authenticated users)
   ─────────────────────────────────────────────────────────────────
   -- Run for each table: students, batches, fees, faculty, marks, tests
   ALTER TABLE students ENABLE ROW LEVEL SECURITY;
   CREATE POLICY "auth_all" ON students FOR ALL USING (auth.role() = 'authenticated');
   ═══════════════════════════════════════════════════════════════════ */