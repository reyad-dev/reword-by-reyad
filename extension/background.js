// ReWord Chrome Extension - Background Service Worker (Manifest V3)
import { CV, cleanWorkerUrl, extractDomain, siteMatchesDomain, hostMatches, sameUser, accountMatchesCredential, accountContainsCredential, mergeVaults } from './crypto.js';

let IN_MEMORY_VAULT = null;
let IN_MEMORY_MP = null;
let AUTO_LOCK_MINUTES = 30;
const CAPTURE_TTL = 10 * 60 * 1000;
let saveQueue = Promise.resolve();
const captureKey = sender => `capture:${sender.tab.id}:${sender.frameId || 0}`;
const captureValid = capture => Boolean(capture && (capture.expires == null || capture.expires > Date.now()));
function pageOrigin(sender) {
  try {
    const url = new URL(sender.url);
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch { return null; }
}

chrome.tabs.onRemoved.addListener(async tabId => {
  const session = await chrome.storage.session.get(null);
  const keys = Object.keys(session).filter(key => key.startsWith(`capture:${tabId}:`));
  if (keys.length) await chrome.storage.session.remove(keys);
});

// Surface extension updates: badge on the toolbar icon + banner in the popup.
// "Reload" in chrome://extensions (or Chrome auto-update) fires this with reason "update".
chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  if (reason !== 'update') return;
  const to = chrome.runtime.getManifest().version;
  if (previousVersion === to) return;
  await chrome.storage.local.set({ updateNotice: { from: previousVersion || '', to } });
  await chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
  await chrome.action.setBadgeText({ text: 'NEW' });
});

// Initialize alarms for auto-lock
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'reword-auto-lock') {
    lockVault();
  }
});

function resetAutoLock() {
  chrome.alarms.create('reword-auto-lock', { delayInMinutes: AUTO_LOCK_MINUTES });
}

// Restore session from chrome.storage.session if worker was terminated
async function getSession() {
  if (IN_MEMORY_VAULT && IN_MEMORY_MP) {
    resetAutoLock();
    return { vault: IN_MEMORY_VAULT, mp: IN_MEMORY_MP, isUnlocked: true };
  }
  try {
    const session = await chrome.storage.session.get(['mp', 'isUnlocked']);
    if (session?.isUnlocked && session.mp) {
      const local = await chrome.storage.local.get(['encVault']);
      if (local?.encVault) {
        const vault = await CV.dec(local.encVault, session.mp);
        await setVault(vault);
        IN_MEMORY_MP = session.mp;
        resetAutoLock();
        return { vault, mp: session.mp, isUnlocked: true };
      }
    }
  } catch (err) {
    console.warn('Session restore failed:', err);
  }
  return { vault: null, mp: null, isUnlocked: false };
}

// ---- Known-credential index -------------------------------------------------------------
// Lets the page skip the "save?" prompt for credentials that are already in the vault even while
// it is locked. Each entry is a 24-bit slice of SHA-256(random salt | host | user | password).
// Salt and index live only in chrome.storage.session (memory, trusted contexts, never written to
// disk), survive an auto-lock, and disappear when the browser closes.
function hostAndParents(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  const out = [];
  for (let i = 0; i <= parts.length - 2; i++) out.push(parts.slice(i).join('.'));
  return out;
}

async function credentialFingerprint(salt, host, user, pass) {
  const data = new TextEncoder().encode(salt + '|' + host + '|' + String(user || '').trim().toLowerCase() + '|' + pass);
  const buf = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(buf.slice(0, 3)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function indexCredentials(vault) {
  try {
    // Earlier 1.3.3 builds kept these on disk; remove them.
    chrome.storage.local.remove(['credSalt', 'credIndex']).catch(() => {});
    let { credSalt } = await chrome.storage.session.get('credSalt');
    if (!credSalt) {
      credSalt = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    const fps = new Set();
    for (const site of vault?.sites || []) {
      const hosts = String(site.url || '').split(/[,;\s]+/).map(u => extractDomain(u)).filter(h => h.includes('.'));
      if (!hosts.length && String(site.name || '').includes('.')) hosts.push(extractDomain(site.name));
      for (const acc of site.accounts || []) {
        if (!acc?.pass) continue;
        for (const host of hosts) {
          const aliases = [acc.user, acc.email, '', JSON.stringify([String(acc.user || '').trim(), String(acc.email || '').trim()])];
          for (const alias of new Set(aliases.filter(value => value != null))) {
            fps.add('direct:' + await credentialFingerprint(credSalt, host, alias, acc.pass));
            for (const parent of hostAndParents(host).slice(1).filter(parent => hostMatches(parent, host))) {
              fps.add('parent:' + await credentialFingerprint(credSalt, parent, alias, acc.pass));
            }
          }
        }
      }
    }
    await chrome.storage.session.set({ credSalt, credIndex: [...fps] });
  } catch (err) {
    console.warn('Credential index failed:', err);
  }
}

async function credentialKnown(domain, user, pass, email = '') {
  const { credSalt, credIndex } = await chrome.storage.session.get(['credSalt', 'credIndex']);
  if (!credSalt || !Array.isArray(credIndex) || !credIndex.length) return false;
  const index = new Set(credIndex);
  const alias = user && email ? JSON.stringify([user, email]) : user || email || '';
  if (index.has('parent:' + await credentialFingerprint(credSalt, domain, alias, pass))) return true;
  for (const h of hostAndParents(domain)) {
    if (index.has('direct:' + await credentialFingerprint(credSalt, h, alias, pass))) return true;
  }
  return false;
}

/** "Work, , social,work" -> "Work, social" (site tags are a comma-separated string, shared with web/Android). */
function cleanTags(tags) {
  const seen = new Set();
  return String(tags || '').split(',').map(t => t.trim()).filter(t => {
    const k = t.toLowerCase();
    if (!t || seen.has(k)) return false;
    seen.add(k); return true;
  }).join(', ');
}

async function setVault(vault) {
  IN_MEMORY_VAULT = vault;
  await indexCredentials(vault);
}

async function lockVault() {
  IN_MEMORY_VAULT = null;
  IN_MEMORY_MP = null;
  try {
    // Drop only the unlocked session. Clearing the store can erase a capture
    // that arrives concurrently with the auto-lock alarm.
    await chrome.storage.session.remove(['mp', 'isUnlocked']);
    await chrome.alarms.clear('reword-auto-lock');
  } catch {}
  notifyAllTabs('VAULT_LOCKED');
}

// Sync Pull from Cloudflare Worker. null = unreachable; { data: null } = nothing stored yet.
async function syncPull(sid, wurl) {
  if (!sid || !wurl) return null;
  try {
    const id = await CV.hashId(sid);
    const res = await fetch(`${wurl}/vault?id=${id}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (res.status === 404) return { data: null, ts: 0 };
    if (!res.ok) return null;
    return await res.json(); // { data, ts }
  } catch (err) {
    console.error('Sync Pull Error:', err);
    return null;
  }
}

// Returns the HTTP status (409 = the server has a newer vault), or 0 when unreachable.
async function syncPush(encData, sid, wurl, ts) {
  try {
    const id = await CV.hashId(sid);
    const res = await fetch(`${wurl}/vault`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, data: encData, ts }),
      signal: AbortSignal.timeout(10000)
    });
    return res.status;
  } catch (err) {
    console.error('Sync Push Error:', err);
    return 0;
  }
}

/**
 * Merges the cloud vault with the local one, stores the result and uploads it when the cloud lacks something.
 * Must run inside saveQueue. Resolves to { success, updated, vault }; the local vault is never lost on failure.
 */
async function syncVault(mp) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = await chrome.storage.local.get(['encVault', 'vaultTs', 'syncId', 'workerUrl']);
    const cloud = await syncPull(local.syncId, local.workerUrl);
    if (!cloud) return { success: false };
    if (cloud.data && cloud.data === local.encVault) return { success: true, updated: false };

    let remote = null;
    if (cloud.data) {
      // Unreadable: the master password changed on another device. Never overwrite that vault.
      try { remote = await CV.dec(cloud.data, mp); } catch { return { success: false }; }
    }
    let mine = null;
    try { if (local.encVault) mine = await CV.dec(local.encVault, mp); } catch { /* old master password */ }
    if (!mine && !remote) return { success: false };

    const before = JSON.stringify(mine);
    const vault = mine && remote ? mergeVaults(mine, remote, (cloud.ts || 0) > (local.vaultTs || 0)) : mine || remote;
    const updated = JSON.stringify(vault) !== before;
    if (remote && JSON.stringify(vault) === JSON.stringify(remote)) {
      await chrome.storage.local.set({ encVault: cloud.data, vaultTs: cloud.ts });
      return { success: true, updated, vault };
    }
    const enc = updated ? await CV.enc(vault, mp) : local.encVault;
    // Must exceed the server timestamp even when another device's clock is ahead.
    const ts = Math.max(Date.now(), (cloud.ts || 0) + 1);
    await chrome.storage.local.set({ encVault: enc, vaultTs: ts });
    const status = await syncPush(enc, local.syncId, local.workerUrl, ts);
    if (status !== 409) return { success: status >= 200 && status < 300, updated, vault };
  }
  return { success: false };
}

/** After a local save was acknowledged: sync it and refresh the open session. */
async function syncAfterSave(mp) {
  const result = await syncVault(mp);
  if (result.vault && IN_MEMORY_MP === mp) await setVault(result.vault);
}

// Notify content scripts of state changes
function notifyAllTabs(action, data = {}) {
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { action, ...data }).catch(() => {});
      }
    }
  });
}

// Message Listener for Popup and Content Scripts
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    let releaseSave;
    if (['SAVE_CREDENTIAL', 'CONFIRM_PENDING_CREDENTIAL', 'UPDATE_ACCOUNT', 'STAGE_USERNAME', 'STAGE_CREDENTIAL',
      'GET_PENDING_CREDENTIAL', 'DISMISS_CREDENTIAL', 'LOCK_VAULT', 'UNLOCK_VAULT', 'CONNECT_VAULT', 'SETUP_NEW_VAULT', 'SYNC_NOW'].includes(msg.action)) {
      const previous = saveQueue;
      saveQueue = new Promise(resolve => { releaseSave = resolve; });
      await previous;
    }
    try {
      switch (msg.action) {
        case 'STAGE_USERNAME':
        case 'STAGE_CREDENTIAL':
        case 'GET_PENDING_CREDENTIAL':
        case 'DISMISS_CREDENTIAL': {
          const origin = pageOrigin(sender);
          if (!sender.tab || !origin) { sendResponse({ pending: false }); return; }
          const key = captureKey(sender);
          const previous = (await chrome.storage.session.get(key))[key];
          if (msg.action === 'DISMISS_CREDENTIAL') {
            await chrome.storage.session.remove(key);
            sendResponse({ success: true });
            return;
          }
          if (msg.action === 'STAGE_CREDENTIAL') {
            if (typeof msg.pass !== 'string' || !msg.pass || typeof msg.user !== 'string') {
              sendResponse({ pending: false }); return;
            }
            const email = typeof msg.email === 'string' ? msg.email.trim() : '';
            // Session storage is restricted to trusted extension contexts and never synced to disk/cloud.
            await chrome.storage.session.set({ [key]: {
              origin, user: msg.user.trim() || (!msg.hasIdentityFields && previous?.origin === origin && captureValid(previous) ? previous.user : ''),
              email: !msg.hasIdentityFields && previous?.origin === origin && captureValid(previous)
                ? (email || previous.email || '') : email,
              pass: msg.pass, expires: null
            } });
          }
          if (msg.action === 'STAGE_USERNAME') {
            // A page clearing its login form must not discard the password still waiting for "Save".
            const keepPending = !msg.user && previous?.pass && previous.origin === origin;
            if (typeof msg.user === 'string' && !keepPending) {
              await chrome.storage.session.set({ [key]: {
                origin, user: msg.user.trim(), email: typeof msg.email === 'string' ? msg.email.trim() : '', expires: Date.now() + CAPTURE_TTL
              } });
            }
            sendResponse({ pending: false }); return;
          }
          const pending = (await chrome.storage.session.get(key))[key];
          if (!pending?.pass || pending.origin !== origin || !captureValid(pending)) {
            if (pending && !captureValid(pending)) await chrome.storage.session.remove(key);
            sendResponse({ pending: false }); return;
          }
          const session = await getSession();
          const domain = extractDomain(origin);
          if (!session.isUnlocked) {
            // Locked: no prompt when this exact login is already saved (checked via the fingerprint index).
            if (await credentialKnown(domain, pending.user, pending.pass, pending.email)) {
              await chrome.storage.session.remove(key);
              sendResponse({ pending: false }); return;
            }
            sendResponse({ pending: true, user: pending.user, email: pending.email, domain, update: false, isLocked: true });
            return;
          }
          const accounts = session.vault?.sites?.filter(site => siteMatchesDomain(site, domain)).flatMap(site => site.accounts || []) || [];
          const account = accounts.find(account => accountMatchesCredential(account, pending));
          const known = accounts.some(account => accountContainsCredential(account, pending));
          if (known) await chrome.storage.session.remove(key);
          sendResponse({ pending: !known, user: pending.user, email: pending.email,
            domain, update: Boolean(account), isLocked: false });
          return;
        }
        case 'GET_STATUS': {
          const session = await getSession();
          const local = await chrome.storage.local.get(['encVault', 'syncId', 'workerUrl', 'meta']);
          const sites = session.vault?.sites || [];
          const accountsCount = sites.reduce((sum, s) => sum + (s.accounts?.length || 0), 0);
          sendResponse({
            isUnlocked: session.isUnlocked,
            hasVault: Boolean(local.encVault),
            syncId: local.syncId || null,
            workerUrl: local.workerUrl || null,
            hint: local.meta?.hint || '',
            stats: { sites: sites.length, accounts: accountsCount }
          });
          break;
        }

        case 'UNLOCK_VAULT': {
          const { password } = msg;
          const local = await chrome.storage.local.get(['encVault', 'syncId', 'workerUrl', 'vaultTs']);
          let enc = local.encVault;
          
          // Merge with the cloud before opening; a failed sync falls back to the local vault
          if (local.syncId && local.workerUrl) {
            try {
              await syncVault(password);
              enc = (await chrome.storage.local.get('encVault')).encVault;
            } catch (syncErr) {
              console.warn('Cloud sync on unlock failed, using local:', syncErr);
            }
          }

          if (!enc) {
            sendResponse({ success: false, error: 'no_vault' });
            return;
          }

          try {
            const vault = await CV.dec(enc, password);
            await setVault(vault);
            IN_MEMORY_MP = password;
            await chrome.storage.session.set({ mp: password, isUnlocked: true });
            resetAutoLock();
            notifyAllTabs('VAULT_UNLOCKED');
            sendResponse({ success: true, vault });
          } catch (decErr) {
            sendResponse({ success: false, error: 'invalid_password' });
          }
          break;
        }

        case 'CONNECT_VAULT': {
          const { syncId, workerUrl, password } = msg;
          const cleanUrl = cleanWorkerUrl(workerUrl);
          if (!syncId || !cleanUrl || !password) {
            sendResponse({ success: false, error: 'missing_fields' });
            return;
          }

          const cloud = await syncPull(syncId, cleanUrl);
          if (!cloud || !cloud.data) {
            sendResponse({ success: false, error: 'vault_not_found' });
            return;
          }

          try {
            const vault = await CV.dec(cloud.data, password);
            await setVault(vault);
            IN_MEMORY_MP = password;
            await chrome.storage.local.set({
              encVault: cloud.data,
              vaultTs: cloud.ts || Date.now(),
              syncId,
              workerUrl: cleanUrl,
              meta: vault.meta || {}
            });
            await chrome.storage.session.set({ mp: password, isUnlocked: true });
            resetAutoLock();
            notifyAllTabs('VAULT_UNLOCKED');
            sendResponse({ success: true, vault });
          } catch {
            sendResponse({ success: false, error: 'invalid_password' });
          }
          break;
        }

        case 'SETUP_NEW_VAULT': {
          const { password, hint, syncId, workerUrl } = msg;
          const cleanUrl = cleanWorkerUrl(workerUrl);
          const newVault = { meta: { hint: hint || '', v: 1 }, sites: [] };
          const enc = await CV.enc(newVault, password);
          
          await chrome.storage.local.set({
            encVault: enc,
            vaultTs: Date.now(),
            syncId: syncId || null,
            workerUrl: cleanUrl || null,
            meta: { hint: hint || '', v: 1 }
          });

          if (syncId && cleanUrl) {
            await syncPush(enc, syncId, cleanUrl, Date.now());
          }

          await setVault(newVault);
          IN_MEMORY_MP = password;
          await chrome.storage.session.set({ mp: password, isUnlocked: true });
          resetAutoLock();
          sendResponse({ success: true, vault: newVault });
          break;
        }

        case 'LOCK_VAULT': {
          await lockVault();
          sendResponse({ success: true });
          break;
        }

        case 'GET_ALL_SITES': {
          const session = await getSession();
          if (!session.isUnlocked || !session.vault) {
            sendResponse({ isLocked: true, sites: [] });
            return;
          }
          sendResponse({ isLocked: false, sites: session.vault.sites || [] });
          break;
        }

        case 'GET_MATCHING_CREDENTIALS': {
          const { url } = msg;
          const session = await getSession();
          if (!session.isUnlocked || !session.vault) {
            sendResponse({ isLocked: true, matches: [] });
            return;
          }

          const targetDomain = extractDomain(url);
          const matches = [];
          const allAccounts = [];

          for (const site of session.vault.sites || []) {
            // Strict host matching: no substring/brand matches (x.com must not match netflix.com)
            const matchesDomain = siteMatchesDomain(site, targetDomain);

            if (Array.isArray(site.accounts)) {
              for (const acc of site.accounts) {
                const item = {
                  siteId: site.id,
                  siteName: site.name,
                  siteUrl: site.url,
                  accountId: acc.id,
                  user: acc.user,
                  email: acc.email || '',
                  pass: acc.pass,
                  notes: acc.notes || ''
                };
                allAccounts.push(item);
                if (matchesDomain) {
                  matches.push(item);
                }
              }
            }
          }

          sendResponse({ isLocked: false, domain: targetDomain, matches, allAccounts });
          break;
        }

        case 'CONFIRM_PENDING_CREDENTIAL':
        case 'SAVE_CREDENTIAL': {
          let credential = msg;
          if (msg.action === 'CONFIRM_PENDING_CREDENTIAL') {
            const origin = pageOrigin(sender);
            if (!sender.tab || !origin) { sendResponse({ success: false, error: 'invalid_origin' }); return; }
            const pending = (await chrome.storage.session.get(captureKey(sender)))[captureKey(sender)];
            if (!pending?.pass || pending.origin !== origin || !captureValid(pending)) {
              sendResponse({ success: false, error: 'capture_expired' }); return;
            }
            credential = { ...pending, siteName: extractDomain(origin), siteUrl: origin };
          }
          let { siteName, siteUrl, user, pass, notes, email } = credential;
          email = typeof email === 'string' ? email.trim() : '';
          if (sender.tab) {
            const origin = pageOrigin(sender);
            if (!origin) { sendResponse({ success: false, error: 'invalid_origin' }); return; }
            siteUrl = origin;
            siteName = extractDomain(origin);
          }
          if (typeof pass !== 'string' || !pass || typeof user !== 'string') {
            sendResponse({ success: false, error: 'missing_credentials' }); return;
          }
          user = user.trim();
          const session = await getSession();
          if (!session.isUnlocked || !session.vault || !session.mp) {
            sendResponse({ success: false, error: 'vault_locked' });
            return;
          }

          const vault = structuredClone(session.vault);
          const domain = extractDomain(String(siteUrl || siteName || '').split(/[,;\s]+/)[0]);

          // Find or create site
          // Same matching as autofill, so a password change updates the existing site instead of a duplicate
          const matchingSites = vault.sites.filter(s => siteMatchesDomain(s, domain));
          let site = matchingSites.find(s => s.accounts?.some(a => accountContainsCredential(a, { user, email, pass }))) ||
            matchingSites.find(s => s.accounts?.some(a => accountMatchesCredential(a, { user, email }))) ||
            matchingSites[0] || (!siteUrl && vault.sites.find(s => !s.url && sameUser(s.name, siteName)));

          if (!site) {
            site = {
              id: Date.now().toString() + Math.random().toString(36).slice(2),
              name: siteName || domain,
              url: siteUrl || `https://${domain}`,
              accounts: []
            };
            vault.sites.push(site);
          }

          // Category chosen in the popup form (page captures never change tags)
          if (!sender.tab && typeof credential.tags === 'string') site.tags = cleanTags(credential.tags);

          // Check if account with same username exists
          if (!Array.isArray(site.accounts)) site.accounts = [];
          let acc = site.accounts.find(a => accountContainsCredential(a, { user, email, pass })) ||
            site.accounts.find(a => accountMatchesCredential(a, { user, email }));
          if (acc) {
            if (user && email && sameUser(acc.user, email)) acc.user = user;
            if (email) acc.email = email;
            acc.pass = pass;
            if (notes) acc.notes = notes;
            acc.updated = Date.now();
            acc.lastModified = acc.updated;
          } else {
            site.accounts.push({
              id: Date.now().toString() + Math.random().toString(36).slice(2),
              user,
              ...(email ? { email } : {}),
              pass,
              notes: notes || '',
              created: Date.now(),
              lastModified: Date.now()
            });
          }

          // Re-encrypt and save
          const enc = await CV.enc(vault, session.mp);
          const ts = Date.now();
          await chrome.storage.local.set({ encVault: enc, vaultTs: ts });

          await setVault(vault);
          if (sender.tab) await chrome.storage.session.remove(captureKey(sender));
          sendResponse({ success: true, siteId: site.id });
          await syncAfterSave(session.mp);
          break;
        }

        case 'UPDATE_ACCOUNT': {
          // Popup-only edit of an existing account; unknown fields on site/account are preserved.
          if (sender.tab) { sendResponse({ success: false, error: 'invalid_sender' }); return; }
          const { siteId, accountId } = msg;
          const session = await getSession();
          if (!session.isUnlocked || !session.vault || !session.mp) {
            sendResponse({ success: false, error: 'vault_locked' });
            return;
          }
          if (typeof msg.user !== 'string' || !msg.user || typeof msg.pass !== 'string' || !msg.pass) {
            sendResponse({ success: false, error: 'missing_credentials' }); return;
          }
          const vault = structuredClone(session.vault);
          const site = (vault.sites || []).find(s => s.id === siteId);
          const acc = site && Array.isArray(site.accounts) ? site.accounts.find(a => a.id === accountId) : null;
          if (!acc) { sendResponse({ success: false, error: 'account_not_found' }); return; }
          if (typeof msg.siteName === 'string' && msg.siteName.trim()) site.name = msg.siteName.trim();
          if (typeof msg.siteUrl === 'string') site.url = msg.siteUrl.trim();
          if (typeof msg.tags === 'string') site.tags = cleanTags(msg.tags);
          acc.user = msg.user;
          if (typeof msg.email === 'string') acc.email = msg.email.trim();
          acc.pass = msg.pass;
          acc.notes = typeof msg.notes === 'string' ? msg.notes : '';
          acc.updated = Date.now();
          acc.lastModified = acc.updated;

          const enc = await CV.enc(vault, session.mp);
          await chrome.storage.local.set({ encVault: enc, vaultTs: Date.now() });
          await setVault(vault);
          sendResponse({ success: true, siteId: site.id });
          await syncAfterSave(session.mp);
          break;
        }

        case 'OPEN_POPUP': {
          // "Unlock" button in the in-page dropdown (Chrome 127+); falls back to an instruction.
          try {
            await chrome.action.openPopup();
            sendResponse({ success: true });
          } catch (_) {
            sendResponse({ success: false });
          }
          break;
        }

        case 'SYNC_NOW': {
          const session = await getSession();
          const local = await chrome.storage.local.get(['syncId', 'workerUrl']);
          if (!local.syncId || !local.workerUrl) {
            sendResponse({ success: false, error: 'no_sync_settings' });
            return;
          }

          if (!session.isUnlocked) { sendResponse({ success: false, error: 'vault_locked' }); return; }
          const { success, updated, vault } = await syncVault(session.mp);
          if (vault) await setVault(vault);
          sendResponse({ success, updated: Boolean(updated) });
          break;
        }

        default:
          sendResponse({ error: 'unknown_action' });
      }
    } catch (globalErr) {
      console.error('Background message error:', globalErr);
      sendResponse({ success: false, error: globalErr.message });
    } finally {
      releaseSave?.();
    }
  })();

  return true; // Keep message channel open for async response
});
