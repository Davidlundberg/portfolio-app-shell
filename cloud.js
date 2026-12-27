// ─── Cloud: phone access via Supabase ─────────────────────────────────────────
// Loaded BEFORE app.js. Two modes:
//   local  — served by server.py (or file://). Everything works exactly as
//            before; the header gains "Set up phone access" which pushes this
//            machine's data to the cloud once.
//   shell  — the public PWA on GitHub Pages. No data ships with the page;
//            a blocking sign-in gate (email → 6-digit code) pulls your data
//            from Supabase. Signup is refused server-side for emails not on
//            the allowlist, data access is enforced by owner-only RLS.
// The publishable key below is public by design — it grants nothing beyond
// what RLS permits to the signed-in user.

const PORTFOLIO_SHELL = true; // tools/publish_shell.py flips this to true

const CLOUD_URL = 'https://umimaxkucnugmkifenyg.supabase.co';
const CLOUD_KEY = 'sb_publishable_1wJlFgMwGiOwb7-viFNfeg_qczcRsBx';
const CLOUD_APP_URL = 'https://davidlundberg.github.io/portfolio-app-shell/';

const IS_SHELL = PORTFOLIO_SHELL || location.hostname.endsWith('.github.io');

let sb = null;               // supabase client
let cloudSession = null;
let cloudGateMode = 'gate';  // 'gate' (shell, blocking) | 'migrate' (local, cancellable)
let pendingOtpEmail = null;

// ─── Sync decision (ported from Perq's CloudSync, covered by tests) ──────────
// What should happen at sign-in / load, given where both sides stand?
//   cloudStamp       portfolio_state.updated_at in the cloud (null = cloud empty)
//   knownCloudStamp  the cloud stamp this device last saw (null = never synced)
//   everSynced       this device has completed a sync before
//   localDirty       local changes since this device's last sync
//   localChangedAt   when the last local change happened (for last-write-wins)
// Returns "push" | "pull" | "none" | "first-sync-conflict".
// first-sync-conflict = this device never synced, has its own edits, AND the
// cloud already has data — the one case where silently picking a side could
// destroy real data, so the UI must ask.
function syncDecision(s) {
  if (!s.cloudStamp) return 'push';
  if (!s.everSynced) return s.localDirty ? 'first-sync-conflict' : 'pull';
  const cloudMoved = s.cloudStamp !== s.knownCloudStamp;
  if (cloudMoved && s.localDirty) {
    return new Date(s.localChangedAt || 0) >= new Date(s.cloudStamp) ? 'push' : 'pull';
  }
  if (cloudMoved) return 'pull';
  if (s.localDirty) return 'push';
  return 'none';
}

// Per-device sync bookkeeping. Keyed off localStorage so it survives reloads
// but never leaves this browser.
const SYNC_META_KEY = 'portfolio_sync_meta';
function syncMeta() {
  try { return JSON.parse(localStorage.getItem(SYNC_META_KEY)) || {}; }
  catch { return {}; }
}
function setSyncMeta(patch) {
  localStorage.setItem(SYNC_META_KEY, JSON.stringify({ ...syncMeta(), ...patch }));
}
// app.js calls this from markUnsaved() — every local edit stamps the device dirty.
// A fetched price is not an edit and never comes through here (app.js
// persistMarketData): if it did, an open tab's refresh would always be the
// "newest change" and last-write-wins would push its stale copy over the
// other device's edit.
function noteLocalChange() {
  // editId is the edit's identity: it only ever counts up and is kept with the
  // rest of the sync meta, so it tells two edits apart where a timestamp cannot
  // (the same millisecond, a clock that stepped back, a reload in between).
  setSyncMeta({ localDirty: true, localChangedAt: new Date().toISOString(), editId: (syncMeta().editId || 0) + 1 });
  localChangeSeq++;
}
// Counts edits in this page's memory. cloudPushState tells "edited while I was
// pushing" by this, not by the timestamp: a clock that is wrong or steps back
// must not be able to hide an edit (nor be locked in by it).
let localChangeSeq = 0;
// A push RESPONSE older than the stamp this device already knows (a late
// reply) must not move it back. A freshly accepted read is exact and sets it
// directly.
function stampForward(s) {
  const k = syncMeta().knownCloudStamp;
  return !k || Date.parse(s) >= Date.parse(k) ? s : k;
}

// ─── Client bootstrap ────────────────────────────────────────────────────────
function cloudReady() { return !!(sb && cloudSession && !cloudOffline); }

// Phone shell only: a session is stored for THIS app but could not be renewed
// (no connection, or the library never loaded). Not a sign-out: the device's
// copy stays on screen, and nothing is read or written until it renews.
let cloudOffline = false;
const SESSION_KEY = 'sb-portfolio-auth';
// Set by a sign-out until the stored session is gone. Offline, the library's
// signOut() keeps it, and an offline reload would read it as "unreachable".
const SIGNED_OUT_KEY = 'portfolio_signed_out';
// Sign-outs and refusals so far. Whatever began before one must not set the
// session or lift the gate after it.
let signOuts = 0;
function dropStoredSession() {
  for (const k of [SESSION_KEY, SESSION_KEY + '-user', SESSION_KEY + '-code-verifier', SIGNED_OUT_KEY]) {
    localStorage.removeItem(k);
  }
}
function hasStoredSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY));
    return !!(s && s.access_token && s.refresh_token && s.expires_at);
  } catch { return false; }
}

// app.js holds the "since you last looked" chip until the boot sync has
// settled, either way.
let cloudBootSettled = false;
function settleBoot() {
  cloudBootSettled = true;
  if (typeof renderLastLookChip === 'function') renderLastLookChip();
}

// Sync health: the needs-attention strip surfaces this so a silently failing
// backup can never go unnoticed for weeks.
let lastCloudError = null;
let lastCloudErrorKind = null;   // 'read' (could not get the cloud copy) | 'save' (not backed up)
function cloudSyncIssue() { return lastCloudError; }
function setCloudIssue(msg, kind) { lastCloudError = msg; lastCloudErrorKind = kind; }
function clearCloudIssue() { lastCloudError = null; lastCloudErrorKind = null; }
const CLOUD_READ_SENTENCE = "Couldn't reach your cloud — showing this device's copy.";
const CLOUD_SAVE_SENTENCE = 'Not backed up right now — your edits are safe on this device and will retry.';
// The header label and the attention strip follow the issue in both
// directions, including after ordinary saves that never call render().
let shownSyncIssue = false;   // what renderCloudButton last drew
function syncIssueChanged() {
  if (!!lastCloudError === shownSyncIssue) return;
  renderCloudButton();
  if (typeof renderAttentionStrip === 'function') renderAttentionStrip();
}

async function initCloud() {
  if (localStorage.getItem(SIGNED_OUT_KEY)) dropStoredSession();
  if (typeof window.supabase === 'undefined') {   // CDN unreachable; local mode unaffected
    cloudOffline = IS_SHELL && hasStoredSession();
    return false;
  }
  try { sessionStorage.removeItem(LIB_RELOAD_KEY); } catch { /* nothing to clear */ }
  if (!sb) {
    // detectSessionInUrl: a magic-link redirect lands here with tokens in the
    // URL fragment; the client consumes them into a session and scrubs the URL.
    // storageKey ISOLATES this app's session: Closet/Perq share this origin
    // (github.io) and this Supabase project, so the default key would make any
    // of their sessions silently unlock the portfolio (and portfolio sign-out
    // would sign them out). The portfolio always demands its own sign-in.
    sb = window.supabase.createClient(CLOUD_URL, CLOUD_KEY, {
      auth: {
        storageKey: SESSION_KEY,
        detectSessionInUrl: true,
        persistSession: true,
        autoRefreshToken: true,
      },
    });
    sb.auth.onAuthStateChange((evt, s) => {
      cloudSession = pendingSignOut ? null : s || null;   // a renewal under a sign-out
      // Refused, or signed out in another tab: gate now, whatever is open.
      if (evt === 'SIGNED_OUT') setTimeout(() => { if (!hasStoredSession()) gateSignedOut(); }, 0);
      // The library renews (or is refused) on its own timer too: follow it,
      // outside this callback.
      else if (cloudOffline && s) setTimeout(maybeRetrySync, 0);
    });
  }
  // Offline with an expired token, supabase-js 2.110.0 retries for ~25 s and
  // then answers { session: null, error: AuthRetryableFetchError }, keeping
  // the stored session. A refusal removes it.
  let got;
  const n = signOuts;
  try { got = await sb.auth.getSession(); }
  catch (error) { got = { data: { session: null }, error }; }
  if (n !== signOuts) return false;
  cloudSession = (got.data && got.data.session) || null;
  cloudOffline = IS_SHELL && !cloudSession && isRetryableAuthError(got.error) && hasStoredSession();
  return !!cloudSession;
}

// ─── Auth gate UI (email → 6-digit code) ─────────────────────────────────────
function authMsg(text, isErr) {
  const el = document.getElementById('authMsg');
  if (!el) return;
  el.style.display = text ? 'block' : 'none';
  el.textContent = text || '';
  el.classList.toggle('auth-err', !!isErr);
}

function showAuthGate(mode) {
  cloudGateMode = mode || (IS_SHELL ? 'gate' : 'migrate');
  document.getElementById('authTitle').textContent =
    cloudGateMode === 'migrate' ? 'Set up phone access' : 'Portfolio Tracker';
  document.getElementById('authSub').textContent = cloudGateMode === 'migrate'
    ? 'Sign in and this machine pushes your portfolio to your private cloud. Then sign in with the same email on your phone.'
    : 'Sign in to your portfolio.';
  document.getElementById('authCancel').style.display = cloudGateMode === 'migrate' ? '' : 'none';
  authStep('email');
  authMsg('');
  document.getElementById('authGate').style.display = 'flex';
  document.getElementById('authEmail').focus();
}
function hideAuthGate() { document.getElementById('authGate').style.display = 'none'; }

function authStep(step) {
  document.getElementById('authStepEmail').style.display = step === 'email' ? '' : 'none';
  document.getElementById('authStepCode').style.display = step === 'code' ? '' : 'none';
  document.getElementById('authStepPassword').style.display = step === 'password' ? '' : 'none';
  if (step === 'code') document.getElementById('authCode').focus();
  if (step === 'password') document.getElementById('authPassword').focus();
}

// The library may not have loaded at launch: ask for it again before signing in.
async function signInReady() {
  if (!sb) { await loadCloudLibrary(); await initCloud(); }
  if (!sb) authMsg("Can't reach the sign-in service. Check your connection and try again.", true);
  return !!sb;
}
async function authRequestCode() {
  const email = document.getElementById('authEmail').value.trim().toLowerCase();
  if (!email) { authMsg('Enter your email.', true); return; }
  if (!(await signInReady())) return;
  authMsg('Sending sign-in email…');
  // shouldCreateUser stays true: the signup allowlist (DB trigger + optional
  // auth hook) rejects any email not on the allowlist server-side, so this
  // cannot open registration. In shell mode the email's magic link redirects
  // back to the app (the URL must be in Supabase Auth → Redirect URLs);
  // supabase-js picks the session out of the redirect on load.
  const options = { shouldCreateUser: true };
  if (IS_SHELL) options.emailRedirectTo = CLOUD_APP_URL;
  const { error } = await sb.auth.signInWithOtp({ email, options });
  if (error) { authMsg(error.message, true); return; }
  pendingOtpEmail = email;
  authStep('code');
  authMsg('Check your email — tap the sign-in link on this device, or enter the 6-digit code if the email shows one.');
}

async function authVerifyCode() {
  const token = document.getElementById('authCode').value.trim();
  if (!token || !pendingOtpEmail) { authMsg('Enter the 6-digit code from the email.', true); return; }
  if (!(await signInReady()) || !(await signOutDone())) return;
  authMsg('Verifying…');
  const { data, error } = await sb.auth.verifyOtp({ email: pendingOtpEmail, token, type: 'email' });
  if (error) { authMsg(error.message, true); return; }
  cloudSession = data.session;
  await afterSignIn();
}

// Fallback: password sign-in against the existing personal-cloud account
// (same credentials as Closet/Perq). Kept alongside OTP so sign-in works
// even before the email template carries the 6-digit code.
async function authSubmitPassword() {
  const email = document.getElementById('authEmail').value.trim().toLowerCase();
  const password = document.getElementById('authPassword').value;
  if (!email) { authStep('email'); authMsg('Enter your email first.', true); return; }
  if (!password) { authMsg('Enter your password.', true); return; }
  if (!(await signInReady())) return;
  if (!(await signOutDone())) return;
  authMsg('Signing in…');
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) { authMsg(error.message, true); return; }
  cloudSession = data.session;
  await afterSignIn();
}

async function afterSignIn() {
  localStorage.removeItem(SIGNED_OUT_KEY);
  cloudOffline = false;
  if (cloudGateMode === 'migrate') {
    // No blind push: the decision matrix arbitrates (an empty cloud gets a
    // push; a cloud with data triggers the explicit conflict question).
    authMsg('Syncing your portfolio with the cloud…');
    await syncOnSignIn();
    await seedHistory();
    authMsg(cloudSyncIssue()
      ? "Couldn't sync yet — your data is safe on this machine. It will keep trying."
      : 'Done — this machine now syncs continuously. Sign in with the same email on your phone.');
    setTimeout(hideAuthGate, 3000);
    renderCloudButton();
  } else {
    hideAuthGate();
    await syncOnSignIn();
    renderCloudButton();
    settleBoot();
  }
}

// The signOut() still waiting on the server: it ends by removing the stored
// session, so a new sign-in must not start under it.
let pendingSignOut = null;
const after = (ms, value) => new Promise(r => setTimeout(() => r(value), ms));

async function signOutDone() {
  if (!pendingSignOut) return true;
  authMsg('Finishing sign-out…');
  const done = await Promise.race([pendingSignOut.then(() => true), after(5000, false)]);
  if (!done) authMsg('Still signing out — try again in a moment, or close and reopen the app.', true);
  return done;
}

// The phone's gate for a session that is gone: refused, or signed out here or
// in another tab. Safe to call again — a gate already up is left as it is.
// Edits not yet pushed stay on the device for the next sign-in's sync.
function gateSignedOut() {
  signOuts++;
  if (!IS_SHELL) return;
  cloudSession = null;
  cloudOffline = false;
  clearCloudIssue();
  renderCloudButton();
  if (typeof renderAttentionStrip === 'function') renderAttentionStrip();
  hideCloudMenu();   // it would sit above the gate
  if (document.getElementById('authGate').style.display !== 'flex') showAuthGate('gate');
  else if (document.getElementById('authMsg').textContent.startsWith('No connection')) authMsg('');
}
// Another tab signed out. A token rotation or a sign-in writes a value, so
// neither gates.
window.addEventListener('storage', (e) => {
  if (e.key === SIGNED_OUT_KEY ? e.newValue != null
      : e.key === SESSION_KEY && e.newValue == null && !hasStoredSession()) gateSignedOut();
});

async function cloudSignOut() {
  // First, as the page may close before signOut answers.
  let marked = true;
  try { localStorage.setItem(SIGNED_OUT_KEY, '1'); } catch { marked = false; }   // storage full
  // No mark to outlive a reload: the session goes now. The library reads its
  // token from storage, so the server is then not told.
  if (!marked) dropStoredSession();
  cloudSession = null;
  cloudOffline = false;
  clearCloudIssue();
  renderCloudButton();
  if (typeof renderAttentionStrip === 'function') renderAttentionStrip();
  gateSignedOut();
  let told = false;
  if (sb) {
    pendingSignOut = Promise.resolve().then(() => sb.auth.signOut())
      .then(r => !r?.error, () => false)
      .finally(() => { pendingSignOut = null; });
    // Offline the library retries for ~25 s before giving up: do not wait on it.
    told = await Promise.race([pendingSignOut, after(3000, false)]) && marked;
  }
  dropStoredSession();
  cloudSession = null;
  renderCloudButton();
  gateSignedOut();   // again: whatever was in flight does not outlast this
  if (IS_SHELL && !told && !document.getElementById('authMsg').textContent) {
    authMsg('Signed out on this device. The server could not be reached.');
  }
}

// ─── Data plane (owner-only RLS tables) ──────────────────────────────────────
// lastSaved is also this push's identity: strictly increasing on this device
// (never the same twice, whatever the clock does), and remembered in sync meta
// with the edit it carries BEFORE the request goes out, so a write whose reply
// never arrived — even across a reload — is recognised as ours when the cloud
// shows it back (syncOnSignIn). Only the "Saved HH:MM" label, the Ask brief and
// the disk mirror read lastSaved otherwise.
let lastDocStamp = 0;
const SENT_KEEP = 8;
function stateDoc() {
  const m = syncMeta();
  const sent = m.sentDocs || [];
  const last = sent.length ? Date.parse(sent[sent.length - 1].stamp) : 0;
  lastDocStamp = Math.max(Date.now(), lastDocStamp + 1, last + 1);
  const stamp = new Date(lastDocStamp).toISOString();
  setSyncMeta({ sentDocs: [...sent, { stamp, edit: m.editId || 0 }].slice(-SENT_KEEP) });
  return { holdings, targets, transactions, contributionRules, lastSaved: stamp };
}
// A save is settled: forget it and every older one. Saves still on the wire stay.
function retireSent(stamp, { only = false } = {}) {
  const sent = syncMeta().sentDocs || [];
  const i = sent.findIndex(e => e.stamp === stamp);
  if (i < 0) return;
  setSyncMeta({ sentDocs: only ? sent.filter((_, j) => j !== i) : sent.slice(i + 1) });
}

// Guard a pulled doc before adopting it — a malformed doc must never nuke
// local data.
//
// keepNewerLocalPrices is for the sync pull only. The cloud copy is only as
// fresh as the last real edit (a refresh never pushes), so a pull landing
// after a price refresh would put old prices back on screen. A restore must
// give back exactly what was stored, so it leaves this off.
function adoptDoc(doc, { keepNewerLocalPrices = false } = {}) {
  if (!doc || !Array.isArray(doc.holdings)) return false;
  const mine = new Map(holdings.map(h => [h.id, h]));
  holdings = doc.holdings.map(h => {
    const local = h.id != null ? mine.get(h.id) : null;
    const out = keepFxStamps({ type: 'stock', ...h }, local);
    if (keepNewerLocalPrices && keepsLocalPrice(out, local)) { out.price = local.price; out.updated = local.updated; }
    return out;
  });
  if (doc.targets) Object.assign(targets, doc.targets);
  transactions      = doc.transactions || [];
  contributionRules = doc.contributionRules || [];
  lastSaved         = doc.lastSaved || null;
  return true;
}

// A newer local price survives a pull only for the same holding, not typed by
// hand (his own price edit always travels with the cloud copy), and measured
// against the same calibration: a calibration changed on the other device
// re-bases the estimate, so its price is the one that fits.
function keepsLocalPrice(incoming, local) {
  if (!local || local.ticker !== incoming.ticker) return false;
  if (!(Date.parse(local.updated) > Date.parse(incoming.updated || 0))) return false;
  if (isManualPrice(local) || isManualPrice(incoming)) return false;
  const a = local.calibration, b = incoming.calibration;
  if (!a && !b) return true;
  return !!a && !!b && a.date === b.date && a.nav === b.nav;
}

// The SEK NAV/FX stamps (fxHistory) are written by whichever device refreshes
// that day, and since 2026-10-03 a refresh no longer pushes (app.js
// persistMarketData) — so a day only this device refreshed exists only here
// until its next real edit. Adopting the other device's copy must not erase
// it: union by date, the incoming row winning a same-day tie, same 400 cap as
// fetchAvanza. A stamp is a market fact, so keeping it can't resurrect an edit.
function keepFxStamps(h, local) {
  if (!local || !Array.isArray(local.fxHistory) || !local.fxHistory.length) return h;
  const byDate = new Map(local.fxHistory.map(r => [r.date, r]));
  for (const r of (Array.isArray(h.fxHistory) ? h.fxHistory : [])) byDate.set(r.date, r);
  h.fxHistory = [...byDate.values()]
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(-400);
  return h;
}

async function cloudFetchState() {
  const { data, error } = await sb.from('portfolio_state')
    .select('doc, updated_at').maybeSingle();
  if (error) throw new Error(error.message);
  return data; // null when the cloud is empty
}

// The latest weekly market note (Insights face lift, v1.13.0). One row a week,
// written by the edge's Saturday run; RLS returns only his, and the client
// has select and nothing else. null when no week has been written yet.
async function cloudFetchInsights() {
  if (!cloudReady()) return null;
  const { data, error, status } = await sb.from('portfolio_insights')
    .select('week_ending, status, note, facts, created_at')
    .order('week_ending', { ascending: false }).limit(1).maybeSingle();
  // The code and HTTP status ride on the error: refreshInsights backs off to
  // its half-hour cadence for a refusal (4xx, 42501, a missing table) and
  // retries in a minute only for a network error or a 5xx.
  if (error) throw Object.assign(new Error(error.message), { code: error.code || null, status: status || null });
  return data;
}

// The push in flight, so a sync can wait for a save whose reply is late
// instead of reading around it. lastPushOutcome is what the re-arbitration
// after a compare-and-swap miss did ({ did, ok }); the boolean result stays
// what every caller already reads.
let pushInFlight = null;
let lastPushOutcome = null;
async function cloudPushState() {
  const p = pushStateOnce();
  pushInFlight = p;
  try { return await p; }
  finally { if (pushInFlight === p) pushInFlight = null; }
}
async function pushStateOnce() {
  lastPushOutcome = null;
  if (!cloudReady()) return false;
  const meta = syncMeta();
  // An edit made while this push is in flight must stay dirty: it is not in
  // the doc being sent.
  const seqAtStart = localChangeSeq;
  let data, error;
  const doc = stateDoc();
  if (meta.knownCloudStamp) {
    // Compare-and-swap: only overwrite the cloud version this device last
    // saw. Zero rows back = the cloud moved underneath us — never blind-
    // overwrite; re-run the sync decision instead.
    ({ data, error } = await sb.from('portfolio_state')
      .update({ doc })
      .eq('user_id', cloudSession.user.id)
      .eq('updated_at', meta.knownCloudStamp)
      .select('updated_at'));
    if (!error && (!data || !data.length)) {
      console.warn('[cloud] push rejected — cloud moved; re-arbitrating');
      retireSent(doc.lastSaved, { only: true });   // zero rows: this doc was never written
      // This push is the one in flight: the sync must not wait for it.
      lastPushOutcome = await syncOnSignIn({ fromPush: true }) || { did: null, ok: false };
      // Nothing re-arbitrated (a sync was already running) and the edit is
      // still unsent: say so, so the retry on return/foreground picks it up.
      if (!lastPushOutcome.did && syncMeta().localDirty && !lastCloudError) {
        setCloudIssue('the cloud changed while saving', 'save');
        syncIssueChanged();
      }
      return false;
    }
    data = data && data[0];
  } else {
    ({ data, error } = await sb.from('portfolio_state')
      .upsert({ user_id: cloudSession.user.id, doc })
      .select('updated_at').single());
  }
  if (error || !data) {
    setCloudIssue(error?.message || 'push returned no row', 'save');
    console.warn('[cloud] push failed:', lastCloudError);
    syncIssueChanged();
    return false;
  }
  const quiet = localChangeSeq === seqAtStart;
  // An edit made while this was on the wire is still unsent: an issue raised
  // for it (its save met a sync already running) stays until that edit is saved.
  if (quiet) { clearCloudIssue(); syncIssueChanged(); }
  lastSaved = new Date().toISOString();
  if (quiet) unsaved = false;
  setSyncMeta({ knownCloudStamp: stampForward(data.updated_at), everSynced: true,
                ...(quiet ? { localDirty: false } : {}) });
  retireSent(doc.lastSaved);
  saveLocal();
  return true;
}

// Adopts the row syncOnSignIn already fetched — a second read could fail and
// leave this device believing it is current while holding old holdings.
async function cloudPullState(row) {
  if (row === undefined) row = await cloudFetchState();   // only callers with no row in hand (a bare pull)
  if (!row || !adoptDoc(row.doc, { keepNewerLocalPrices: true })) return false;
  unsaved = false;
  setSyncMeta({ knownCloudStamp: row.updated_at, everSynced: true, localDirty: false, sentDocs: [] });   // the cloud copy won: nothing we sent is still pending
  saveLocal();
  // localStorage alone is not enough on a Mac: data/portfolio.json is the file
  // Claude, the MCP server, and Vertex read. Without this, a doc pulled from
  // another device never reaches disk and every local reader goes stale.
  // Safe here by construction — syncOnSignIn only pulls once arbitration has
  // already decided the cloud copy wins.
  await writeDiskMirror();
  return true;
}

async function cloudPushSnapshot(snap) {
  if (!cloudReady()) return;
  // The nightly server snapshot writes official closes — an intraday client
  // value must never overwrite it.
  const { data: existing } = await sb.from('portfolio_history')
    .select('source')
    .eq('user_id', cloudSession.user.id).eq('snap_date', snap.date)
    .maybeSingle();
  if (existing?.source === 'server') return;
  const { error } = await sb.from('portfolio_history').upsert({
    user_id: cloudSession.user.id,
    snap_date: snap.date,
    value: snap.value,
    spy_price: snap.spyPrice ?? null,
    source: 'client',
  });
  if (error) console.warn('[cloud] snapshot failed:', error.message);
}

async function cloudFetchHistory() {
  const { data, error } = await sb.from('portfolio_history')
    .select('snap_date, value, spy_price').order('snap_date');
  if (error) throw new Error(error.message);
  return {
    snapshots: (data || []).map(r => ({
      date: r.snap_date, value: +r.value,
      spyPrice: r.spy_price == null ? null : +r.spy_price,
    })),
  };
}

// ─── Sync orchestration ──────────────────────────────────────────────────────
let syncInFlight = false;

// retry = a quiet re-run for a failed read (maybeRetrySync): it never toasts a
// failure again.
async function syncOnSignIn({ retry = false, fromPush = false } = {}) {
  if (syncInFlight) return null;
  syncInFlight = true;
  try {
    // A save whose reply is late would otherwise be read around: the cloud
    // already has it, this device does not know yet. Wait for it (bounded) —
    // unless this sync was started BY that push, which would wait on itself.
    if (pushInFlight && !fromPush) {
      await Promise.race([pushInFlight.catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
    }
    // A push that lands while the read is slow moves the known stamp; the row
    // that comes back is then older than what this device already wrote, and
    // adopting it would lose that edit. Read again (bounded), never adopt it.
    let row, accepted = false;
    for (let tries = 0; tries < 3 && !accepted; tries++) {
      const before = syncMeta().knownCloudStamp || null;
      try { row = await cloudFetchState(); }
      catch (e) {
        readFailed(e.message, retry);
        return { did: null, ok: false };
      }
      accepted = (syncMeta().knownCloudStamp || null) === before;
    }
    if (!accepted) { readFailed('the cloud kept changing while reading', retry); return { did: null, ok: false }; }
    clearCloudIssue();
    // A row this device wrote itself (its save committed but the reply never
    // came, or this read was already under way when the save went out) is not
    // another device's edit.
    //  - An edit has happened since that doc was built (a different edit id,
    //    never a comparison of times): its stamp becomes the one we know, so the
    //    decision below sees the newer edit as the push it is, whatever either
    //    clock says.
    //  - No edit since: the row is still NOT recorded as known. The same edit id
    //    does not prove THIS page holds that content (a second tab with older
    //    holdings, or a disk write that failed before a reload, share it), so
    //    the device is marked clean and the normal pull re-adopts the row.
    //    Nothing awaits between here and that adoption, so no edit can slip in.
    const m0 = syncMeta();
    const own = row && row.doc && (m0.sentDocs || []).find(e => e.stamp === row.doc.lastSaved);
    if (own) {
      if (m0.localDirty && (m0.editId || 0) === own.edit) setSyncMeta({ localDirty: false, everSynced: true });
      else if (m0.localDirty) setSyncMeta({ knownCloudStamp: row.updated_at, everSynced: true });
      retireSent(own.stamp);
    }
    const meta = syncMeta();
    const dec = syncDecision({
      cloudStamp: row ? row.updated_at : null,
      knownCloudStamp: meta.knownCloudStamp || null,
      everSynced: !!meta.everSynced,
      localDirty: !!meta.localDirty,
      localChangedAt: meta.localChangedAt || null,
    });
    // Only a push targets the version we just fetched (CAS in cloudPushState),
    // so only those branches record its stamp up front. A pull records it
    // after adoption, so a failed pull can never look current.
    const stampFetched = () => { if (row) setSyncMeta({ knownCloudStamp: row.updated_at }); };   // an accepted read is exact
    let did = null;     // 'pull' | 'push' | null
    let ok = true;
    if (dec === 'first-sync-conflict') {
      const useCloud = confirm(
        'This device has its own unsynced data, and your cloud account already has a portfolio.\n\n' +
        'OK = use the CLOUD copy (recommended — this device\'s local data is replaced)\n' +
        'Cancel = keep THIS DEVICE\'s data and overwrite the cloud'
      );
      if (useCloud) { did = 'pull'; ok = await cloudPullState(row); }
      else { did = 'push'; stampFetched(); ok = await cloudPushState(); }
    } else if (dec === 'pull') {
      did = 'pull'; ok = await cloudPullState(row);
    } else if (dec === 'push') {
      did = 'push'; stampFetched(); ok = await cloudPushState();
    }
    if (did === 'pull' && !ok) {
      // Malformed cloud doc: local data stays, the stamp stays unwritten.
      setCloudIssue('the cloud copy could not be read', 'read');
      if (!retry) toast('Cloud copy unreadable — your data on this device is untouched.', 6000);
      render();
      renderCloudButton();
      return { did, ok: false };
    }
    // Only while an edit is really still unsent: a late reply may have made it clean.
    if (did === 'push' && !ok && !lastCloudError && syncMeta().localDirty) setCloudIssue('the cloud changed while saving', 'save');
    applyContributionRules();
    render();
    renderTargetInputs();
    renderCloudButton();
    await loadHistory();
    renderPerformanceChart();
    if (did === 'push' && !ok) {
      // Only if it is still true, and never from a quiet retry.
      if (!retry && (syncMeta().localDirty || lastCloudError)) {
        toast('Your edits are safe on this device but not backed up yet.', 6000);
      }
    } else if (did && !syncMeta().localDirty) {
      toast('Portfolio synced ✓');
    }
    return { did, ok };
  } finally {
    syncInFlight = false;
  }
}

function readFailed(msg, retry) {
  setCloudIssue(msg, 'read');
  if (!retry) toast(CLOUD_READ_SENTENCE + ' ' + msg, 6000);
  syncIssueChanged();
}

// A failed READ with no local edits leaves "Not synced" with nothing that
// would ever try again. While the issue stands and he is signed in, a return
// to the network, to the foreground, or the 15-minute refresh tries once more
// — at most every 30 s, never during a sync, never under anything he is typing in.
let lastSyncRetry = 0;
let retryTimer = null;   // a reconnect put off while a form is open
const formOpen = () => !!(editingId || quickPriceId || splittingId || document.querySelector('#updBody input[data-dirty]'));
function maybeRetrySync() {
  clearTimeout(retryTimer);
  const typing = formOpen();
  if (cloudOffline) {
    if (typing) retryTimer = setTimeout(maybeRetrySync, 5000);
    else cloudReconnect().catch(() => {});
    return;
  }
  if (!cloudReady() || !cloudSyncIssue() || syncInFlight) return;
  if (Date.now() - lastSyncRetry < 30000) return;
  if (typing) return;
  lastSyncRetry = Date.now();
  syncOnSignIn({ retry: true }).catch(() => {});
}
window.addEventListener('online', maybeRetrySync);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') maybeRetrySync(); });

// Unreachable, on the phone: with holdings on this device show them, said to
// be this device's copy; with none there is nothing to show but the gate.
function showOffline() {
  if (holdings.length) {
    setCloudIssue(CLOUD_READ_SENTENCE, 'read');
  } else {
    showAuthGate('gate');
    authMsg('No connection — your portfolio cannot load until you are back online.', true);
  }
  renderCloudButton();
  render();
}

// The library never loaded (CDN unreachable at launch): ask for the same
// script again, with the same integrity and crossorigin, never without.
let libraryLoading = null;
function loadCloudLibrary() {
  if (typeof window.supabase !== 'undefined') return Promise.resolve(true);
  return libraryLoading ||= new Promise((done) => {
    const tag = document.querySelector('script[src*="@supabase/supabase-js"]');
    if (!tag || !tag.integrity || !tag.crossOrigin) { done(false); return; }
    const script = document.createElement('script');
    script.integrity = tag.integrity;
    script.crossOrigin = tag.crossOrigin;
    script.onload = () => done(typeof window.supabase !== 'undefined');
    script.onerror = () => { script.remove(); done(false); };
    script.src = tag.src;
    document.head.appendChild(script);
  }).finally(() => { libraryLoading = null; });
}

// Anything he has typed and not finished with, the Ask box included.
const typedInto = new Set();
document.addEventListener('input', e => typedInto.add(e.target), true);
function somethingTyped() {
  return !!(formOpen() || importRows.length || document.activeElement?.matches('input, textarea, select') ||
    [...typedInto, document.getElementById('askInput')].some(el => el?.isConnected && el.value));
}

// Last resort when the library will not load into this page: one reload, only
// with a connection reported and nothing typed.
const LIB_RELOAD_KEY = 'portfolio_lib_reload';
function reloadForLibrary() {
  if (!navigator.onLine || somethingTyped()) return;
  try {
    if (sessionStorage.getItem(LIB_RELOAD_KEY)) return;
    sessionStorage.setItem(LIB_RELOAD_KEY, '1');
  } catch { return; }
  location.reload();
}

// Try the stored session again (online, foreground, the 15-minute timer).
// Renewed → the normal sync, so edits made meanwhile go through the decision
// matrix; refused → the gate.
let reconnecting = false;
async function cloudReconnect() {
  if (reconnecting) return;
  reconnecting = true;
  const n = signOuts;
  try {
    if (!(await loadCloudLibrary())) { reloadForLibrary(); return; }
    if (n !== signOuts) return;
    const signedIn = await initCloud();
    if (n !== signOuts || cloudOffline) return;
    if (!signedIn) { gateSignedOut(); return; }
    clearCloudIssue();
    renderCloudButton();
    render();
    hideAuthGate();
    await syncOnSignIn();
    renderCloudButton();
  } finally {
    reconnecting = false;
  }
}
async function cloudTryAgain() {
  await cloudReconnect().catch(() => {});
  if (cloudOffline) toast(CLOUD_READ_SENTENCE);
}

// Local machine only: merge data/history.json into cloud history — fills
// every date the cloud lacks, never touches existing rows (server close
// rows especially). Server-side daily snapshots take over going forward.
async function seedHistory() {
  if (IS_SHELL || !cloudReady()) return;
  try {
    if (!historyData || !Array.isArray(historyData.snapshots) || !historyData.snapshots.length) return;
    const { data: existing, error: exErr } = await sb.from('portfolio_history').select('snap_date');
    if (exErr) { console.warn('[cloud] history seed skipped:', exErr.message); return; }
    const have = new Set((existing || []).map(r => r.snap_date));
    const rows = historyData.snapshots
      .filter(s => s.date && s.value > 0 && !have.has(s.date))
      .map(s => ({
        user_id: cloudSession.user.id, snap_date: s.date,
        value: s.value, spy_price: s.spyPrice ?? null, source: 'client',
      }));
    if (rows.length) {
      const { error } = await sb.from('portfolio_history').upsert(rows);
      if (error) console.warn('[cloud] history seed failed:', error.message);
      else console.log(`[cloud] seeded ${rows.length} history snapshots`);
    }
  } catch (e) { console.warn('[cloud] history seed failed:', e.message); }
}

// ─── Version restore (clobber insurance UI) ──────────────────────────────────
async function cloudVersionRestore() {
  if (!cloudReady()) { toast(cloudOffline ? CLOUD_READ_SENTENCE : 'Sign in first.'); return; }
  const { data, error } = await sb.from('portfolio_state_versions')
    .select('id, saved_at').order('id', { ascending: false }).limit(5);
  if (error || !data || !data.length) { toast('No cloud versions yet.'); return; }
  const list = data.map((v, i) => `${i + 1}. ${new Date(v.saved_at).toLocaleString()}`).join('\n');
  const pick = prompt(
    `Restore which cloud version?\n${list}\n\nEnter a number (the current state is versioned first, so this is reversible).`);
  if (pick == null) return;
  const chosen = data[parseInt(pick, 10) - 1];
  if (!chosen) { toast('No such version.'); return; }
  const { data: v, error: vErr } = await sb.from('portfolio_state_versions')
    .select('doc').eq('id', chosen.id).single();
  if (vErr || !v || !adoptDoc(v.doc)) { toast('Version unreadable — nothing changed.'); return; }
  // Before anything can fail: the restored copy is an edit this device now
  // holds. Saved here and on disk first, so a failed push and a reload bring
  // back the restore, not the copy it replaced.
  noteLocalChange();
  saveLocal();
  await writeDiskMirror();
  const pushed = await cloudPushState();
  const out = lastPushOutcome;
  applyContributionRules();
  render(); renderTargetInputs();
  await loadHistory(); renderPerformanceChart();
  if (pushed || (out && out.did === 'push' && out.ok)) {
    await writeDiskMirror();   // a no-op on the phone
    toast('Cloud version restored ✓');
  } else if (out && out.did === 'pull' && out.ok) {
    // The cloud moved on and its copy was adopted (the pull wrote the disk mirror).
    toast('The cloud changed while restoring — this device now has the latest cloud copy.', 6000);
  } else {
    toast('Restored on this device, but not backed up yet.', 6000);
  }
}

// ─── Header button ───────────────────────────────────────────────────────────
function renderCloudButton() {
  const btn = document.getElementById('btnCloud');
  if (!btn) return;
  btn.style.display = '';
  shownSyncIssue = !!cloudSyncIssue();
  if (cloudOffline) {
    btn.textContent = '☁ Offline';
    btn.onclick = showCloudMenu;
  } else if (cloudReady()) {
    // Never claim "Synced" while the last push failed.
    btn.textContent = cloudSyncIssue() ? '☁ Not synced'
      : IS_SHELL ? '☁ Synced' : '☁ Cloud synced';
    btn.onclick = showCloudMenu;
  } else {
    btn.textContent = IS_SHELL ? '☁ Sign in' : '☁ Set up phone access';
    btn.onclick = () => showAuthGate(IS_SHELL ? 'gate' : 'migrate');
  }
  // The Ask card is the other surface that reads signed-in state.
  if (typeof renderAskState === 'function') renderAskState();
}

function showCloudMenu() {
  document.getElementById('cloudMenu').style.display = 'flex';
  document.getElementById('cloudRetry').style.display = cloudOffline ? '' : 'none';
  const info = document.getElementById('cloudMenuInfo');
  if (info) {
    info.textContent = cloudSyncIssue()
      ? (lastCloudErrorKind === 'read' ? CLOUD_READ_SENTENCE : CLOUD_SAVE_SENTENCE)
      : IS_SHELL
      ? 'Synced with your private cloud.'
      : 'This machine syncs continuously. Phone app: ' + CLOUD_APP_URL;
  }
}
function hideCloudMenu() { document.getElementById('cloudMenu').style.display = 'none'; }

// ─── Quote proxy (edge function) ─────────────────────────────────────────────
// When signed in, market data flows through the private portfolio-quotes
// function instead of anonymous public CORS proxies. Callers fall back to
// their original chains when this returns null.
const CLOUD_FN = CLOUD_URL + '/functions/v1/portfolio-quotes';

// ─── A fresh token on every call to the function ─────────────────────────────
// Until 2026-10-04 proxyGet and proxyPost sent cloudSession.access_token as it
// stood when the last auth event fired. supabase-js keeps that token fresh on a
// 30 s timer and again when the page comes back to the front, but a phone PWA
// resumed after more than the token's hour can send before either has run: the
// timer froze with the page, and the resume refresh is async, so a question
// sent in the first moments after resume races it. The function answers 401
// "sign in required" and Ask said the session had expired when one refresh
// would have done. (The /ask 401 at 2026-10-04 03:21 UTC that raised this was
// the Drop 1 deploy's own curl gate check, not the phone — edge log user agent
// curl/8.7.1, publishable key as bearer — so this closes a race; no phone
// request has been seen to hit it.)
//
// getSession() is the library's own answer: it returns the stored session and
// refreshes it first when it expires within 90 s (supabase-js 2.110.0
// __loadSession: 3 ticks of 30 s), under the client's lock, so it waits for a
// refresh already running instead of racing it. The 60 s floor after it is
// ours, so a library whose margin shrinks, or a clock that disagrees, still
// never sends a token with under a minute left. A token the function refuses
// anyway gets one refresh and one retry (authedFetch), never a loop.
const TOKEN_MIN_LIFE_S = 60;
const tokenLife = s => (s && s.expires_at ? s.expires_at - Date.now() / 1000 : Infinity);

// The session is gone for good: the auth server refused the refresh token, or
// nothing is stored any more (signed out in another tab). A state of the app,
// not a failed request — callers show the sign-in line, not an error.
class SignedOutError extends Error {
  constructor() { super('not signed in'); this.name = 'SignedOutError'; }
}
// A refresh that could not reach the auth server is a connection problem, not
// a sign-out: it surfaces as the TypeError a failed fetch would.
const authUnreachable = () => new TypeError('could not reach sign-in');
const isRetryableAuthError = e => !!e && e.name === 'AuthRetryableFetchError';

function cloudSignedOut() {
  cloudSession = null;
  renderCloudButton();     // header and Ask card both follow
  gateSignedOut();         // phone only
}

let tokenRenewal = null;   // one refresh in flight, shared by every refused call

// → a token other than `refused`, or null once the session is gone for good.
async function renewAccessToken(refused) {
  // A parallel call (the chart fan-out) already swapped the token: use that.
  if (cloudSession && cloudSession.access_token && cloudSession.access_token !== refused) {
    return cloudSession.access_token;
  }
  if (!tokenRenewal) {
    const n = signOuts;
    tokenRenewal = (async () => {
      let res;
      // Throws only on a lock timeout or a client without auth: say "could not
      // reach" rather than sign him out on something we cannot read.
      try { res = await sb.auth.refreshSession(); } catch { throw authUnreachable(); }
      const s = res && res.data && res.data.session;
      if (n !== signOuts) return null;
      if (s && s.access_token) { cloudSession = s; return s.access_token; }
      if (isRetryableAuthError(res && res.error)) throw authUnreachable();
      // Refused. Another tab may have rotated the refresh token first; then
      // the library's store holds the winner, and that is not a sign-out.
      try {
        const got = await sb.auth.getSession();
        const w = got && got.data && got.data.session;
        if (n !== signOuts) return null;
        if (w && w.access_token && w.access_token !== refused && tokenLife(w) > TOKEN_MIN_LIFE_S) {
          cloudSession = w;
          return w.access_token;
        }
      } catch { /* nothing better to send */ }
      cloudSignedOut();
      return null;
    })().finally(() => { tokenRenewal = null; });
  }
  return tokenRenewal;
}

// → the token to send now, or null when signed out.
async function accessToken() {
  if (!cloudReady()) return null;
  let s = cloudSession, error = null;
  const n = signOuts;
  try {
    const got = await sb.auth.getSession();
    s = (got && got.data && got.data.session) || null;
    error = (got && got.error) || null;
  } catch {
    // Lock timeout (5 s) or a stand-in client: send what we hold. A refusal
    // still gets its one refresh below, exactly as before this existed.
    s = cloudSession;
  }
  // Another tab may have just rotated the token: read once more, no loop.
  if (!s?.access_token && !isRetryableAuthError(error) && hasStoredSession()) {
    try {
      const got = await sb.auth.getSession();
      s = got?.data?.session || null;
      error = got?.error || null;
    } catch { throw authUnreachable(); }
  }
  if (n !== signOuts) return null;
  if (!s || !s.access_token) {
    if (isRetryableAuthError(error)) throw authUnreachable();
    cloudSignedOut();
    return null;
  }
  cloudSession = s;
  return tokenLife(s) > TOKEN_MIN_LIFE_S ? s.access_token : renewAccessToken(s.access_token);
}

// One call to the function with a fresh token. A 401 here is the gateway's or
// requireUser's — both before any work is done (index.ts), so the retry costs
// nothing upstream. The caller's signal spans both attempts.
async function authedFetch(url, init) {
  const token = await accessToken();
  if (!token) throw new SignedOutError();
  const send = t => fetch(url, { ...init,
    headers: { ...init.headers, Authorization: 'Bearer ' + t, apikey: CLOUD_KEY } });
  const res = await send(token);
  if (res.status !== 401) return res;
  const again = await renewAccessToken(token);
  if (!again) throw new SignedOutError();
  return send(again);
}

async function proxyGet(path, params) {
  if (!cloudReady()) return null;
  try {
    const qs = new URLSearchParams(params).toString();
    const res = await authedFetch(`${CLOUD_FN}${path}?${qs}`, {
      headers: {},
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

// Same auth, but for routes that send a body and must surface WHY they failed.
// proxyGet swallows every error into null because its callers have their own
// fallback chains; /ask has none — a silent null there is indistinguishable
// from "the model had nothing to say", so this throws with the server's own
// message instead. The timeout is long because the answer involves reasoning:
// Ask passes 90s, which deliberately outlives the function's own 85s upstream
// budget. A caller that needs to cancel early (Ask's Clear) passes its own
// signal; whichever fires first ends the request.
// A session that cannot be renewed throws SignedOutError, which Ask shows as
// its sign-in line rather than an error in the thread.
async function proxyPost(path, body, timeoutMs = 60000, signal = null) {
  if (!cloudReady()) throw new SignedOutError();
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await authedFetch(`${CLOUD_FN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) throw new Error(data?.error || `request failed (${res.status})`);
  return data;
}

// ─── Boot (called at the end of app.js init) ─────────────────────────────────
async function cloudBoot() {
  const n = signOuts;
  const signedIn = await initCloud();
  if (n !== signOuts) {   // signed out meanwhile: the gate is the phone's answer
    renderCloudButton();
    if (!IS_SHELL) settleBoot();
    return;
  }
  if (cloudOffline) showOffline();
  else renderCloudButton();
  // Signed out on the phone: not settled until he signs in (afterSignIn).
  if (IS_SHELL && !signedIn && !cloudOffline) { gateSignedOut(); return; }
  try {
    if (signedIn) {
      // Continuous two-way sync for the Mac — the one-shot "migrate" trap is
      // gone; every boot arbitrates through the decision matrix.
      await syncOnSignIn();
      if (!IS_SHELL) await seedHistory();
    }
  } finally {
    settleBoot();
  }
}

// ─── Shell version + "Update ready — reload" ─────────────────────────────────
// Until 2026-10-03 nothing on screen said which shell a device was running,
// and a publish swapped in silently one launch late (sw.js header) — so the
// phone could keep sending an old Ask brief to a new edge prompt, and "is the
// phone on the new code?" had no answer short of guessing. The ⋯ menu now
// names the running VERSION, and a newer worker that has installed and is
// waiting is offered as "Update ready — reload"; only that tap swaps it in.
let shellVersion = null;      // 'v1.10.5' — the shell that served this page
let shellUpdate = null;       // { worker, version } once a newer shell is ready
let shellReloading = false;   // this page asked for the swap → reload on takeover

// sw.js answers on a transferred port. A pre-handshake worker (≤ v1.10.5)
// never answers, so this gives up rather than hang the menu.
function askWorkerVersion(worker) {
  return new Promise((resolve) => {
    if (!worker) { resolve(null); return; }
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), 3000);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve((e.data && e.data.version) || null); };
    worker.postMessage({ type: 'GET_VERSION' }, [ch.port2]);
  });
}

async function readShellVersion() {
  const sw = navigator.serviceWorker;
  // The controlling worker served this page out of its own cache, so its
  // VERSION is the running shell's (not the newest published one). With no
  // controller on a phone (first visit) the page came from the network, i.e.
  // from the same publish as the worker now installing.
  if (sw && sw.controller) return askWorkerVersion(sw.controller);
  if (IS_SHELL && sw) {
    const reg = await Promise.race([sw.ready, new Promise(r => setTimeout(r, 5000))]);
    return askWorkerVersion(reg && reg.active);
  }
  // Local mode has no worker: server.py serves the working tree, and its
  // sw.js carries the version these files will publish as.
  try {
    const src = await (await fetch('sw.js', { cache: 'no-store' })).text();
    const m = src.match(/const VERSION = '(v[\d.]+)';/);
    return m ? m[1] : null;
  } catch { return null; }
}

function renderShellVersion() {
  const line = document.getElementById('shellVersion');
  if (line) {
    line.textContent = !shellVersion ? ''
      : `Version ${shellVersion}${IS_SHELL ? '' : ' · local'}` +
        (shellUpdate && shellUpdate.version ? ` · ${shellUpdate.version} ready` : '');
  }
  for (const id of ['shellUpdateBar', 'btnShellUpdate']) {
    const el = document.getElementById(id);
    if (el) el.style.display = shellUpdate ? '' : 'none';
  }
}

function watchShellUpdates(reg) {
  const sw = navigator.serviceWorker;
  let hadController = !!sw.controller;
  const offer = async (worker) => {
    // No controller = a first install: that worker just takes over, nothing to offer.
    if (!worker || !sw.controller) return;
    shellUpdate = { worker, version: null };
    renderShellVersion();
    shellUpdate.version = await askWorkerVersion(worker);
    renderShellVersion();
  };
  if (reg.waiting) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
  });
  sw.addEventListener('controllerchange', () => {
    if (shellReloading) { location.reload(); return; }
    // Taken over without our tap (another tab tapped, or the first install
    // claimed this page). This page still runs the old files; a reload is
    // all the "update" left to do.
    if (hadController) { shellUpdate = { worker: null, version: null }; renderShellVersion(); }
    hadController = true;
  });
  // Look for a newer sw.js now, on every launch. register() with an unchanged
  // script URL never checks (spec); the browser's own check after a
  // navigation does (Chromium, shell sandbox), but how a home-screen launch
  // on iOS times it is unverified — and the offer is meant to show on the
  // very next launch. One small revalidating GET of sw.js.
  if (sw.controller) reg.update().catch(() => {});
  // A phone PWA mostly resumes rather than relaunches — look again when the
  // app comes back to the front.
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < 10 * 60 * 1000) return;
    lastCheck = Date.now();
    reg.update().catch(() => {});
  });
}

function applyShellUpdate() {
  if (!shellUpdate) return;
  shellReloading = true;
  if (!shellUpdate.worker) { location.reload(); return; }
  shellUpdate.worker.postMessage({ type: 'SKIP_WAITING' });
  // controllerchange reloads; never leave the tap dead if it doesn't come.
  setTimeout(() => location.reload(), 4000);
}

// Service worker: shell only — local dev must never fight a cache.
if (IS_SHELL && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js')
      .then(watchShellUpdates)
      .catch(e => console.warn('[sw]', e));
  });
}
window.addEventListener('load', async () => {
  shellVersion = await readShellVersion();
  renderShellVersion();
});
