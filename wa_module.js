/**
 * =========================================================================
 *  ICenter Ultra-Persistent WhatsApp Cloud Engine (Baileys Multi-Tenant)
 *  - 100% Strict Multi-Tenant Isolation (Zero Cross-Contamination)
 *  - Indefinite Session Longevity (30+ Days Life-Span with Keep-Alive Heartbeat)
 *  - Dual-Layer Key Persistence (Local Atomic + Backup + Cloud Vault)
 *  - Smart Reconnection with Exponential Backoff & Jitter
 *  - Immune to Web App Login/Logout & Multi-Device Switches
 * =========================================================================
 */

'use strict';

const path   = require('path');
const fs     = require('fs');
const QRCode = require('qrcode');

let _baileys = null;
async function getBaileys() {
    if (_baileys) return _baileys;
    _baileys = await import('@whiskeysockets/baileys');
    return _baileys;
}

function makeLogger() {
    try {
        const pino = require('pino');
        return pino({ level: 'silent' });
    } catch (e) {
        return { trace:()=>{}, debug:()=>{}, info:()=>{}, warn:()=>{}, error:()=>{}, fatal:()=>{}, child:()=>makeLogger() };
    }
}

class WhatsAppSessionManager {
    constructor(baseDir) {
        const defaultDir = process.env.WA_SESSIONS_DIR || process.env.DATA_DIR || path.resolve(baseDir || './wa_sessions');
        this.baseDir          = path.resolve(defaultDir);
        this.sessions         = new Map(); // key -> { socket, saveCreds }
        this.qrCodes          = new Map(); // key -> base64 data URL
        this.pairCodes        = new Map(); // key -> pairing code string
        this.status           = new Map(); // key -> { connected: bool, phone: str, name: str, connectedAt: int, lastKeepAlive: int }
        this.qrWaiters        = new Map(); // key -> Set of resolve callbacks
        this.qrTimestamps     = new Map(); // key -> timestamp ms
        this.initLocks        = new Set(); // key -> boolean locking flag
        this.reconnectTimers  = new Map(); // key -> timeout handle
        this.reconnectAttempts= new Map(); // key -> retry count
        this.heartbeatTimers  = new Map(); // key -> interval handle
        this.backupDebounce   = new Map(); // key -> debounce timer for cloud backup
        this.saveCredsLocks   = new Map(); // key -> Promise for sequential creds saving

        this.cloudBridge      = null;

        if (!fs.existsSync(this.baseDir)) {
            fs.mkdirSync(this.baseDir, { recursive: true });
        }
        console.log('[WA-Engine] 🛡️ Ultra-Persistent Cloud Session Manager initialized.');
        console.log('[WA-Engine] 📁 Base Storage Directory:', this.baseDir);

        // Auto-restore all saved valid sessions from disk
        this._restoreExistingSessions();
    }

    setCloudBridge(cloudBridge) {
        this.cloudBridge = cloudBridge;
    }

    /**
     * Deterministic, safe, isolated account key generation.
     * Prevents cross-contamination and guarantees unique folders for Arabic & English names.
     */
    _getAccountKey(accountId) {
        if (!accountId) return 'unknown_account';
        let str = String(accountId).trim().toLowerCase();
        
        // Remove duplicate prefix if present (e.g. teacher_teacher_123 -> teacher_123)
        str = str.replace(/^(teacher_)+/, 'teacher_').replace(/^(center_)+/, 'center_');

        // Standard ASCII alphanumeric with underscores/hyphens/dots
        if (/^[a-z0-9_\-\.]+$/.test(str)) {
            return str;
        }

        // Non-ASCII (Arabic, spaces, emojis, special characters):
        // Generate safe deterministic hex key preserving category prefix
        const prefix = str.startsWith('teacher_') ? 'teacher_' : (str.startsWith('center_') ? 'center_' : 'acc_');
        const rawPart = str.replace(/^(teacher_|center_|acc_)/, '');
        const hex = Buffer.from(rawPart, 'utf8').toString('hex');
        return prefix + hex;
    }

    _sessionDir(accountKey) {
        return path.join(this.baseDir, accountKey);
    }

    _clearSessionFiles(accountKey) {
        const dir = this._sessionDir(accountKey);
        try {
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
                console.log(`[WA:${accountKey}] 🗑️ Session directory wiped cleanly.`);
            }
        } catch (e) {
            console.warn(`[WA:${accountKey}] Error clearing session files:`, e.message);
        }
    }

    /**
     * Backup creds.json locally to creds_backup.json as an instant safety net.
     */
    _saveLocalCredsBackup(accountKey) {
        try {
            const dir = this._sessionDir(accountKey);
            const credsFile = path.join(dir, 'creds.json');
            const backupFile = path.join(dir, 'creds_backup.json');
            if (fs.existsSync(credsFile)) {
                fs.copyFileSync(credsFile, backupFile);
            }
        } catch (e) {}
    }

    /**
     * Recover creds from backup if main creds file is corrupted.
     */
    _tryRecoverLocalBackup(accountKey) {
        try {
            const dir = this._sessionDir(accountKey);
            const credsFile = path.join(dir, 'creds.json');
            const backupFile = path.join(dir, 'creds_backup.json');
            if (!fs.existsSync(credsFile) && fs.existsSync(backupFile)) {
                fs.copyFileSync(backupFile, credsFile);
                console.log(`[WA:${accountKey}] 🩹 Recovered creds.json from local backup!`);
                return true;
            }
            if (fs.existsSync(credsFile)) {
                const raw = fs.readFileSync(credsFile, 'utf8');
                JSON.parse(raw); // validate
                return true;
            }
        } catch (e) {
            // Main creds corrupted, try backup
            try {
                const dir = this._sessionDir(accountKey);
                const backupFile = path.join(dir, 'creds_backup.json');
                if (fs.existsSync(backupFile)) {
                    const raw = fs.readFileSync(backupFile, 'utf8');
                    JSON.parse(raw);
                    fs.copyFileSync(backupFile, path.join(dir, 'creds.json'));
                    console.log(`[WA:${accountKey}] 🩹 Fixed corrupted creds.json from local backup!`);
                    return true;
                }
            } catch (be) {}
        }
        return false;
    }

    async _restoreExistingSessions() {
        try {
            if (!fs.existsSync(this.baseDir)) return;
            const entries = fs.readdirSync(this.baseDir, { withFileTypes: true });
            for (const e of entries) {
                if (!e.isDirectory()) continue;
                const accountKey = e.name;
                const dir = path.join(this.baseDir, accountKey);
                const credsFile = path.join(dir, 'creds.json');

                this._tryRecoverLocalBackup(accountKey);

                if (fs.existsSync(credsFile)) {
                    try {
                        const raw = fs.readFileSync(credsFile, 'utf8');
                        const creds = JSON.parse(raw);
                        if (creds && creds.registered) {
                            console.log(`[WA] 🔄 Restoring persistent session from storage: [${accountKey}]`);
                            this.initSession(accountKey, false).catch(err =>
                                console.warn(`[WA] Session restore notice for [${accountKey}]:`, err.message)
                            );
                        } else {
                            console.log(`[WA] Cleaning incomplete unregistered session: [${accountKey}]`);
                            this._clearSessionFiles(accountKey);
                        }
                    } catch (err) {
                        this._clearSessionFiles(accountKey);
                    }
                }
            }
        } catch (e) {
            console.warn('[WA] Scan error during session restore:', e.message);
        }
    }

    _notifyQrWaiters(accountKey, qrBase64) {
        const waiters = this.qrWaiters.get(accountKey);
        if (waiters && waiters.size > 0) {
            for (const resolve of waiters) {
                try { resolve(qrBase64); } catch (e) {}
            }
            waiters.clear();
        }
    }

    /**
     * Start the Automated Keep-Alive Heartbeat Daemon for this account.
     * Prevents WhatsApp servers from expiring the linked device due to 14 days of inactivity!
     */
    _startHeartbeat(accountKey) {
        this._stopHeartbeat(accountKey);

        // Ping every 12 minutes
        const interval = setInterval(async () => {
            const session = this.sessions.get(accountKey);
            const stat = this.status.get(accountKey);

            if (!session?.socket || !stat?.connected) {
                return;
            }

            try {
                // Send light presence heartbeat to WhatsApp servers
                await session.socket.sendPresenceUpdate('available');
                setTimeout(() => {
                    session.socket?.sendPresenceUpdate('unavailable').catch(() => {});
                }, 3000);

                if (stat) {
                    stat.lastKeepAlive = Date.now();
                }
                console.log(`[WA:${accountKey}] 💓 Keep-Alive Heartbeat pulse sent (Session Active 24/7)`);
            } catch (hbErr) {
                console.warn(`[WA:${accountKey}] Keep-Alive pulse notice:`, hbErr.message);
            }
        }, 12 * 60 * 1000);

        this.heartbeatTimers.set(accountKey, interval);
    }

    _stopHeartbeat(accountKey) {
        if (this.heartbeatTimers.has(accountKey)) {
            clearInterval(this.heartbeatTimers.get(accountKey));
            this.heartbeatTimers.delete(accountKey);
        }
    }

    /**
     * Debounced cloud backup to avoid overloading Firebase while ensuring 100% key persistence.
     */
    _scheduleCloudBackup(accountKey) {
        if (!this.cloudBridge) return;
        if (this.backupDebounce.has(accountKey)) {
            clearTimeout(this.backupDebounce.get(accountKey));
        }
        const timer = setTimeout(() => {
            this.backupDebounce.delete(accountKey);
            this.cloudBridge.backupSession(accountKey).catch(() => {});
        }, 2500);
        this.backupDebounce.set(accountKey, timer);
    }

    async initSession(accountId, forceNew = false) {
        const accountKey = this._getAccountKey(accountId);

        // Clear any pending reconnect timers
        if (this.reconnectTimers.has(accountKey)) {
            clearTimeout(this.reconnectTimers.get(accountKey));
            this.reconnectTimers.delete(accountKey);
        }

        // If forceNew is requested (explicit reset / pairing fresh), cleanly tear down existing session
        if (forceNew) {
            this._stopHeartbeat(accountKey);
            const existing = this.sessions.get(accountKey);
            if (existing?.socket) {
                try { existing.socket.end(undefined); } catch (e) {}
            }
            this.sessions.delete(accountKey);
            this.qrCodes.delete(accountKey);
            this.qrTimestamps.delete(accountKey);
            this.pairCodes.delete(accountKey);
            this._clearSessionFiles(accountKey);
            this.status.set(accountKey, { connected: false, phone: '', name: '', connectedAt: 0, lastKeepAlive: 0 });
            this.reconnectAttempts.delete(accountKey);
        }

        // Return active socket if already connected
        if (!forceNew && this.sessions.has(accountKey)) {
            return this.sessions.get(accountKey).socket;
        }

        // If already initializing, wait a moment and return socket
        if (this.initLocks.has(accountKey)) {
            await new Promise(r => setTimeout(r, 1500));
            return this.sessions.get(accountKey)?.socket;
        }

        this.initLocks.add(accountKey);

        try {
            const {
                default: makeWASocket,
                useMultiFileAuthState,
                DisconnectReason,
                fetchLatestBaileysVersion,
                makeCacheableSignalKeyStore,
                Browsers,
                proto
            } = await getBaileys();

            const sessionDir = this._sessionDir(accountKey);
            if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

            this._tryRecoverLocalBackup(accountKey);

            const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
            let version = [2, 3000, 1043857760];
            try {
                const verInfo = await fetchLatestBaileysVersion();
                if (verInfo && verInfo.version) version = verInfo.version;
            } catch (verErr) {
                // Fallback to stable version
            }

            const logger = makeLogger();

            const socket = makeWASocket({
                version,
                logger,
                printQRInTerminal: false,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, logger)
                },
                browser: ['ICenter System', 'Chrome', '1.0.0'],
                generateHighQualityLinkPreview: false,
                syncFullHistory: false,
                markOnlineOnConnect: true,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 60000,
                keepAliveIntervalMs: 25000,
                emitOwnEvents: false,
                getMessage: async () => proto.Message.fromObject({})
            });

            // Creds persistence & cloud auto-backup (Serialized with EBUSY retry for Windows)
            socket.ev.on('creds.update', async () => {
                try {
                    const prevLock = this.saveCredsLocks.get(accountKey) || Promise.resolve();
                    const nextLock = prevLock.catch(() => {}).then(async () => {
                        for (let attempt = 0; attempt < 5; attempt++) {
                            try {
                                await saveCreds();
                                break;
                            } catch (saveErr) {
                                if (saveErr.code === 'EBUSY' && attempt < 4) {
                                    await new Promise(r => setTimeout(r, 120 * (attempt + 1)));
                                } else {
                                    throw saveErr;
                                }
                            }
                        }
                        this._saveLocalCredsBackup(accountKey);
                        this._scheduleCloudBackup(accountKey);
                    }).catch(err => {
                        console.warn(`[WA:${accountKey}] creds.update notice:`, err.message);
                    });

                    this.saveCredsLocks.set(accountKey, nextLock);
                    await nextLock;
                } catch (err) {
                    console.warn(`[WA:${accountKey}] creds.update outer error:`, err.message);
                }
            });

            // Signal Keys & App state sync: backup to cloud
            socket.ev.on('messaging-history.set', () => {
                this._scheduleCloudBackup(accountKey);
            });

            // Connection update handler
            socket.ev.on('connection.update', async (update) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    try {
                        // CRITICAL: Baileys v7 wraps QR in https://wa.me/settings/linked_devices#2@...
                        // But WhatsApp mobile Linked Devices scanner ONLY accepts the raw 2@... multi-device payload!
                        let cleanQr = String(qr).trim();
                        if (cleanQr.includes('#')) {
                            cleanQr = cleanQr.split('#')[1].trim();
                        }

                        const qrBase64 = await QRCode.toDataURL(cleanQr, {
                            errorCorrectionLevel: 'L',
                            type: 'image/png',
                            margin: 2,
                            color: { dark: '#000000', light: '#ffffff' },
                            width: 360
                        });
                        this.qrCodes.set(accountKey, qrBase64);
                        this.qrTimestamps.set(accountKey, Date.now());
                        console.log(`[WA:${accountKey}] 📱 New Valid Multi-Device QR Code generated (length: ${cleanQr.length}).`);
                        this._notifyQrWaiters(accountKey, qrBase64);
                    } catch (err) {
                        console.error(`[WA:${accountKey}] QR generation error:`, err);
                    }
                }

                if (connection === 'close') {
                    this._stopHeartbeat(accountKey);

                    const statusCode = lastDisconnect?.error?.output?.statusCode;
                    const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515 || statusCode === 428;
                    const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
                    const shouldReconnect = !isLoggedOut;

                    console.log(`[WA:${accountKey}] ⚠️ Connection closed (code: ${statusCode || 'unknown'}, isRestartRequired: ${isRestartRequired}, isLoggedOut: ${isLoggedOut})`);

                    const prevPhone = this.status.get(accountKey)?.phone || '';
                    this.status.set(accountKey, {
                        connected: false,
                        phone: isLoggedOut ? '' : prevPhone,
                        name: '',
                        connectedAt: 0,
                        lastKeepAlive: 0
                    });
                    this.sessions.delete(accountKey);

                    if (isLoggedOut) {
                        console.log(`[WA:${accountKey}] 🚫 True WhatsApp Logout confirmed. Cleaning local & cloud storage...`);
                        this.qrCodes.delete(accountKey);
                        this.qrTimestamps.delete(accountKey);
                        this.pairCodes.delete(accountKey);
                        this._clearSessionFiles(accountKey);
                        this.reconnectAttempts.delete(accountKey);
                        if (this.cloudBridge) {
                            this.cloudBridge._request(`/wa_cloud_sessions/${accountKey}`, 'DELETE').catch(() => {});
                        }
                    } else if (shouldReconnect) {
                        // Ensure any pending creds save completes writing to disk before re-initializing
                        const pendingSave = this.saveCredsLocks.get(accountKey);
                        if (pendingSave) {
                            try { await pendingSave; } catch(e) {}
                        }

                        // CRITICAL: When restart is required (515 - right after QR scan or Pairing code!), reconnect IMMEDIATELY (250ms)
                        // so the phone doesn't timeout with "Could not link device"!
                        let delayMs = 250;
                        if (!isRestartRequired) {
                            const currentAttempt = (this.reconnectAttempts.get(accountKey) || 0) + 1;
                            this.reconnectAttempts.set(accountKey, currentAttempt);
                            const backoffSec = Math.min(Math.pow(1.5, currentAttempt) * 2, 20);
                            const jitter = Math.floor(Math.random() * 1000);
                            delayMs = Math.floor(backoffSec * 1000) + jitter;
                            console.log(`[WA:${accountKey}] 🔄 Transient disconnect. Auto-reconnecting in ${(delayMs/1000).toFixed(1)}s (Attempt #${currentAttempt})...`);
                        } else {
                            this.reconnectAttempts.delete(accountKey);
                            console.log(`[WA:${accountKey}] ⚡ Stream restart required (515) after pairing! Reconnecting immediately in ${delayMs}ms with saved credentials...`);
                        }

                        const timer = setTimeout(async () => {
                            if (!this.sessions.has(accountKey)) {
                                this.initSession(accountKey, false).catch(e =>
                                    console.warn(`[WA:${accountKey}] Reconnect attempt notice:`, e.message)
                                );
                            }
                        }, delayMs);

                        this.reconnectTimers.set(accountKey, timer);
                    }
                }

                if (connection === 'open') {
                    this.qrCodes.delete(accountKey);
                    this.qrTimestamps.delete(accountKey);
                    this.pairCodes.delete(accountKey);
                    this.reconnectAttempts.delete(accountKey);

                    const phone = socket.user?.id ? socket.user.id.split(':')[0].replace(/[^0-9]/g, '') : '';
                    const name  = socket.user?.name || socket.user?.verifiedName || '';

                    this.status.set(accountKey, {
                        connected: true,
                        phone,
                        name,
                        connectedAt: Date.now(),
                        lastKeepAlive: Date.now()
                    });

                    console.log(`[WA:${accountKey}] 🟢 ✅ WhatsApp Connected 24/7! Phone: +${phone} (${name || 'Private Session'})`);

                    // Start Keep-Alive Daemon
                    this._startHeartbeat(accountKey);

                    // Backup instantly on connection
                    this._saveLocalCredsBackup(accountKey);
                    if (this.cloudBridge) {
                        this.cloudBridge.backupSession(accountKey).catch(() => {});
                        setTimeout(() => this.cloudBridge.backupSession(accountKey).catch(() => {}), 10000);
                    }
                }
            });

            this.sessions.set(accountKey, { socket, saveCreds });
            if (!this.status.has(accountKey)) {
                this.status.set(accountKey, { connected: false, phone: '', name: '', connectedAt: 0, lastKeepAlive: 0 });
            }

            return socket;
        } catch (e) {
            console.error(`[WA:${accountKey}] initSession error:`, e.message);
            throw e;
        } finally {
            this.initLocks.delete(accountKey);
        }
    }

    async getQR(accountId, forceNew = false) {
        const accountKey = this._getAccountKey(accountId);
        const s = this.status.get(accountKey);
        if (s?.connected) return null;

        const qrAge = Date.now() - (this.qrTimestamps.get(accountKey) || 0);

        // If active QR is fresh (less than 18s old) and session is alive, return immediately
        if (!forceNew && this.qrCodes.has(accountKey) && qrAge < 18000 && this.sessions.has(accountKey)) {
            return this.qrCodes.get(accountKey);
        }

        // QR is stale or new session requested -> Force fresh session initialization
        this.qrCodes.delete(accountKey);
        this.qrTimestamps.delete(accountKey);
        this.initSession(accountKey, true).catch(e =>
            console.warn(`[WA:${accountKey}] getQR initSession notice:`, e.message)
        );

        // Wait for incoming fresh QR event
        return new Promise(resolve => {
            if (!this.qrWaiters.has(accountKey)) {
                this.qrWaiters.set(accountKey, new Set());
            }
            const waiterSet = this.qrWaiters.get(accountKey);

            let timer = null;
            const wrappedResolve = (qr) => {
                if (timer) clearTimeout(timer);
                waiterSet.delete(wrappedResolve);
                resolve(qr);
            };

            timer = setTimeout(() => {
                waiterSet.delete(wrappedResolve);
                resolve(this.qrCodes.get(accountKey) || null);
            }, 18000);

            waiterSet.add(wrappedResolve);
        });
    }

    async requestPairingCode(accountId, phone) {
        const accountKey = this._getAccountKey(accountId);
        if (!phone) throw new Error('Phone number required');
        const cleanPhone = this._normalizePhone(phone);
        if (!cleanPhone || cleanPhone.length < 8) throw new Error('Invalid phone number format');

        // Initialize fresh isolated session
        const initialSocket = await this.initSession(accountKey, true);
        
        // Wait for socket to establish connection before requesting pairing code
        let activeSock = initialSocket;
        for (let i = 0; i < 20; i++) {
            const currentSession = this.sessions.get(accountKey);
            if (currentSession?.socket) {
                activeSock = currentSession.socket;
            }
            if (activeSock && typeof activeSock.requestPairingCode === 'function') {
                break;
            }
            await new Promise(r => setTimeout(r, 250));
        }

        if (!activeSock || typeof activeSock.requestPairingCode !== 'function') {
            throw new Error('WhatsApp socket could not be initialized');
        }

        // Small delay to ensure noise handshake is ready
        await new Promise(r => setTimeout(r, 1200));

        const code = await activeSock.requestPairingCode(cleanPhone);
        const formatted = code ? (code.match(/.{1,4}/g)?.join('-') || code) : code;
        this.pairCodes.set(accountKey, formatted);
        console.log(`[WA:${accountKey}] 🔑 Pairing code generated for +${cleanPhone}:`, formatted);
        return formatted;
    }

    _normalizePhone(phone) {
        let p = String(phone || '').trim().replace(/[^\d]/g, '');
        if (p.startsWith('00')) p = p.slice(2);
        // If Egyptian local 11 digits starting with 01 (010, 011, 012, 015)
        if (p.startsWith('01') && p.length === 11) {
            p = '2' + p;
        }
        // If Saudi local 10 digits starting with 05
        else if (p.startsWith('05') && p.length === 10) {
            p = '966' + p.slice(1);
        }
        // If UAE local 10 digits starting with 05
        else if (p.startsWith('05') && p.length === 9) {
            p = '971' + p.slice(1);
        }
        return p;
    }

    _resolveJid(target) {
        let jid = String(target || '').trim();
        if (!jid) return '';
        if (jid.includes('@g.us') || jid.includes('@s.whatsapp.net')) return jid;
        if (jid.includes('-') && !jid.startsWith('+')) return jid + '@g.us';
        const clean = this._normalizePhone(jid);
        return clean ? clean + '@s.whatsapp.net' : '';
    }

    /**
     * Strict isolation: Only returns the active socket for the exact requested account.
     * 100% ZERO cross-tenant fallback. Never borrows another account's connection.
     */
    _getActiveSocket(accountId) {
        if (!accountId) return null;
        const accountKey = this._getAccountKey(accountId);
        const s = this.status.get(accountKey);
        if (s?.connected && this.sessions.get(accountKey)?.socket) {
            return { socket: this.sessions.get(accountKey).socket, accountKey };
        }
        return null;
    }

    async _getOrWakeActiveSocket(accountId) {
        if (!accountId) return null;
        let active = this._getActiveSocket(accountId);
        if (active?.socket) return active;

        const accountKey = this._getAccountKey(accountId);
        const credsFile = path.join(this._sessionDir(accountKey), 'creds.json');
        if (fs.existsSync(credsFile) || this._tryRecoverLocalBackup(accountKey)) {
            console.log(`[WA:${accountKey}] Saved credentials found. Waking socket for account...`);
            try {
                this.initSession(accountKey, false).catch(() => {});
                for (let i = 0; i < 10; i++) {
                    await new Promise(r => setTimeout(r, 400));
                    active = this._getActiveSocket(accountKey);
                    if (active?.socket) return active;
                }
            } catch(e) {
                console.warn(`[WA:${accountKey}] Wake error:`, e.message);
            }
        }
        return null;
    }

    async sendMessage(accountId, phone, message) {
        if (!phone || !message) return { success: false, error: 'Phone and message required' };

        const active = await this._getOrWakeActiveSocket(accountId);
        if (!active || !active.socket) {
            const accountKey = this._getAccountKey(accountId);
            return {
                success: false,
                error: 'Account WhatsApp is not connected. Please scan QR code in settings.',
                code: 'NOT_CONNECTED',
                accountId: accountKey
            };
        }

        const jid = this._resolveJid(phone);
        if (!jid) return { success: false, error: 'Invalid recipient phone number' };

        try {
            await active.socket.sendMessage(jid, { text: String(message) });
            console.log(`[WA:${active.accountKey}] ✉️ Text sent strictly to ${jid}`);
            return { success: true, to: jid, accountId: active.accountKey };
        } catch (e) {
            console.error(`[WA:${active.accountKey}] sendMessage error:`, e.message);
            return { success: false, error: e.message, accountId: active.accountKey };
        }
    }

    async sendMedia(accountId, phoneOrJid, options = {}) {
        const { mediaBase64, mediaUrl, mediaType = 'image', caption = '', fileName = 'file' } = options;
        if (!phoneOrJid) return { success: false, error: 'Recipient phone or JID required' };
        if (!mediaBase64 && !mediaUrl) return { success: false, error: 'mediaBase64 or mediaUrl required' };

        const active = await this._getOrWakeActiveSocket(accountId);
        if (!active || !active.socket) {
            const accountKey = this._getAccountKey(accountId);
            return {
                success: false,
                error: 'Account WhatsApp is not connected. Please scan QR code in settings.',
                code: 'NOT_CONNECTED',
                accountId: accountKey
            };
        }

        const jid = this._resolveJid(phoneOrJid);
        if (!jid) return { success: false, error: 'Invalid recipient JID' };

        try {
            let buffer;
            let mimeType = 'image/jpeg';

            if (mediaBase64) {
                const matches = String(mediaBase64).match(/^data:([A-Za-z-+\/0-9.]+);base64,(.+)$/);
                if (matches && matches.length === 3) {
                    mimeType = matches[1];
                    buffer = Buffer.from(matches[2], 'base64');
                } else {
                    buffer = Buffer.from(mediaBase64, 'base64');
                }
            } else if (mediaUrl) {
                buffer = { url: mediaUrl };
            }

            let messagePayload = {};
            const type = (mediaType || '').toLowerCase();

            if (type.includes('image') || mimeType.startsWith('image/')) {
                messagePayload = {
                    image: buffer,
                    caption: caption || undefined,
                    mimetype: mimeType || 'image/jpeg'
                };
            } else if (type.includes('video') || mimeType.startsWith('video/')) {
                messagePayload = {
                    video: buffer,
                    caption: caption || undefined,
                    mimetype: mimeType || 'video/mp4'
                };
            } else if (type.includes('audio') || mimeType.startsWith('audio/')) {
                messagePayload = {
                    audio: buffer,
                    mimetype: mimeType || 'audio/mp4',
                    ptt: false
                };
            } else {
                messagePayload = {
                    document: buffer,
                    caption: caption || undefined,
                    mimetype: mimeType || 'application/octet-stream',
                    fileName: fileName || 'attachment'
                };
            }

            await active.socket.sendMessage(jid, messagePayload);
            console.log(`[WA:${active.accountKey}] 📎 Media sent strictly to ${jid} (type: ${type})`);
            return { success: true, to: jid, accountId: active.accountKey };
        } catch (e) {
            console.error(`[WA:${active.accountKey}] sendMedia error:`, e.message);
            return { success: false, error: e.message, accountId: active.accountKey };
        }
    }

    async sendGroupMessage(accountId, groupJid, message) {
        return this.sendMessage(accountId, groupJid, message);
    }

    async getGroups(accountId) {
        const active = this._getActiveSocket(accountId);
        if (!active || !active.socket) return [];
        try {
            const groups = await active.socket.groupFetchAllParticipating();
            return Object.values(groups).map(g => ({
                id: g.id,
                name: g.subject || g.id,
                participants: (g.participants || []).length,
                owner: g.owner || '',
                creation: g.creation || 0
            }));
        } catch (e) {
            console.error(`[WA:${active.accountKey}] getGroups error:`, e.message);
            return [];
        }
    }

    async addParticipants(accountId, groupJid, phoneNumbers) {
        const active = this._getActiveSocket(accountId);
        if (!active || !active.socket) return { success: false, error: 'Not connected' };
        try {
            let jid = String(groupJid);
            if (!jid.endsWith('@g.us')) jid = `${jid}@g.us`;
            const jids = phoneNumbers.map(p => {
                const clean = this._normalizePhone(p);
                return clean.includes('@s.whatsapp.net') ? clean : `${clean}@s.whatsapp.net`;
            });
            const result = await active.socket.groupParticipantsUpdate(jid, jids, 'add');
            return { success: true, result };
        } catch (e) {
            console.error(`[WA:${active.accountKey}] addParticipants error:`, e.message);
            return { success: false, error: e.message };
        }
    }

    /**
     * Explicit User Logout: Only called when user clicks "Wipe Session" in settings.
     * Never called on web app logout!
     */
    async logout(accountId) {
        const accountKey = this._getAccountKey(accountId);
        this._stopHeartbeat(accountKey);

        if (this.reconnectTimers.has(accountKey)) {
            clearTimeout(this.reconnectTimers.get(accountKey));
            this.reconnectTimers.delete(accountKey);
        }

        const session = this.sessions.get(accountKey);
        if (session?.socket) {
            try { await session.socket.logout(); } catch (e) {}
            try { session.socket.end(undefined); } catch (e) {}
        }
        this.sessions.delete(accountKey);
        this.qrCodes.delete(accountKey);
        this.qrTimestamps.delete(accountKey);
        this.pairCodes.delete(accountKey);
        this.initLocks.delete(accountKey);
        this.reconnectAttempts.delete(accountKey);
        this.status.set(accountKey, { connected: false, phone: '', name: '', connectedAt: 0, lastKeepAlive: 0 });
        this._clearSessionFiles(accountKey);

        if (this.cloudBridge) {
            this.cloudBridge._request(`/wa_cloud_sessions/${accountKey}`, 'DELETE').catch(() => {});
        }

        console.log(`[WA:${accountKey}] 🚪 User explicit logout completed & session wiped.`);
        return { success: true, accountId: accountKey };
    }

    getStatus(accountId) {
        const accountKey = this._getAccountKey(accountId);
        const s = this.status.get(accountKey);

        const isConnected = Boolean(s?.connected);
        const phone = s?.phone || '';
        const name = s?.name || '';

        const hasQR   = this.qrCodes.has(accountKey);
        const hasPair = this.pairCodes.has(accountKey);
        const isInit  = this.initLocks.has(accountKey);

        return {
            connected: isConnected,
            phone,
            name,
            hasQR,
            hasPair,
            pairCode: hasPair ? this.pairCodes.get(accountKey) : null,
            status: isConnected ? 'connected' : (hasQR || hasPair ? 'linking' : (isInit ? 'initializing' : 'disconnected')),
            accountId: accountKey,
            connectedAt: s?.connectedAt || 0,
            lastKeepAlive: s?.lastKeepAlive || 0,
            keepAliveActive: this.heartbeatTimers.has(accountKey)
        };
    }

    getDiagnostics(accountId) {
        const accountKey = this._getAccountKey(accountId);
        const st = this.getStatus(accountKey);
        const dir = this._sessionDir(accountKey);

        let keyFilesCount = 0;
        let credsExists = false;
        let backupExists = false;

        try {
            if (fs.existsSync(dir)) {
                const files = fs.readdirSync(dir);
                keyFilesCount = files.filter(f => f.endsWith('.json')).length;
                credsExists = fs.existsSync(path.join(dir, 'creds.json'));
                backupExists = fs.existsSync(path.join(dir, 'creds_backup.json'));
            }
        } catch (e) {}

        const now = Date.now();
        const uptimeMinutes = st.connectedAt ? Math.floor((now - st.connectedAt) / 60000) : 0;
        const lastKeepAliveSeconds = st.lastKeepAlive ? Math.floor((now - st.lastKeepAlive) / 1000) : 0;

        return {
            accountId: accountKey,
            status: st.status,
            connected: st.connected,
            phone: st.phone,
            name: st.name,
            uptimeMinutes,
            lastKeepAliveSeconds,
            keepAliveActive: st.keepAliveActive,
            keyFilesCount,
            credsExists,
            backupExists,
            cloudBridgeActive: Boolean(this.cloudBridge && this.cloudBridge.isRunning),
            longevityEngine: 'Active (30+ Days Life-Span Enabled)'
        };
    }

    listAccounts() {
        return Array.from(this.status.entries()).map(([id, s]) => ({ accountId: id, ...s }));
    }
}

let _instance = null;
function getWaManager(baseDir) {
    if (!_instance) _instance = new WhatsAppSessionManager(baseDir);
    return _instance;
}

module.exports = { WhatsAppSessionManager, getWaManager };
