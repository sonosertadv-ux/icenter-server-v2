/**
 * ICenter Web Server
 * ===========================================
 * يعمل على:
 *  - Vercel    (serverless - بدون WebSocket/WA)
 *  - Render    (server كامل مع WebSocket + WhatsApp)
 *  - Railway   (server كامل مع WebSocket + WhatsApp)
 *  - VPS/Local (server كامل مع WebSocket + WhatsApp)
 * ===========================================
 *
 * WhatsApp Engine: Baileys (Multi-Account, No External Server)
 * كل حساب له جلسة واتساب معزولة في ./wa_sessions/{accountId}/
 * ===========================================
 */

const express = require('express');
const http    = require('http');
const path    = require('path');

// ─── WhatsApp Session Manager (Baileys) ───────────────────────────────────────
// Only load in full-server mode (not Vercel serverless)
const IS_SERVERLESS = process.env.VERCEL === '1' || process.env.NOW_REGION;
let waManager = null;
if (!IS_SERVERLESS) {
    try {
        const { getWaManager } = require('./wa_module');
        const sessionStorageDir = process.env.WA_SESSIONS_DIR || process.env.DATA_DIR || path.join(__dirname, 'wa_sessions');
        waManager = getWaManager(sessionStorageDir);
        console.log('[WA] WhatsApp module loaded successfully. Storage:', sessionStorageDir);

        // ─── Start WhatsApp Cloud Bridge (Firebase Realtime Relay) ───────
        try {
            const { WaCloudBridge } = require('./wa_cloud_bridge');
            const cloudBridge = new WaCloudBridge(waManager, { sessionDir: sessionStorageDir });
            waManager.setCloudBridge(cloudBridge);
            cloudBridge.start();
            console.log('[WA] WhatsApp Cloud Relay Bridge started successfully!');
        } catch (bridgeErr) {
            console.warn('[WA] Cloud Bridge warning:', bridgeErr.message);
        }
    } catch (e) {
        console.warn('[WA] WhatsApp module not available:', e.message);
    }
}

// ─── WA Route Guard ───────────────────────────────────────────────────────────
function requireWa(req, res, next) {
    if (!waManager) {
        return res.status(503).json({
            success: false,
            error:   'WhatsApp not available in serverless mode. Run on Render/Railway/VPS.',
            code:    'WA_SERVERLESS'
        });
    }
    next();
}

const compression = require('compression');

const app = express();

// ─── High-Performance Compression (Gzip / Brotli) ───────────────────────────
// Compresses JS, CSS, HTML, JSON, reducing payload by 75-85% for lightning-fast loads
app.use(compression({
    level: 6,
    threshold: 1024, // only compress responses > 1KB
    filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        return compression.filter(req, res);
    }
}));

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// CORS
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

// ─── High-Performance Static Files with Intelligent Caching ───────────────────
app.use(express.static(__dirname, {
    etag: true,
    lastModified: true,
    maxAge: 0,
    setHeaders: (res, filePath) => {
        // Long-term immutable caching for static media, fonts, and icons
        if (/\.(woff2?|ttf|eot|png|jpe?g|gif|webp|svg|ico)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } 
        // HTML files always validate to ensure instantaneous updates
        else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
        // CSS and JS files cache with revalidation
        else if (/\.(css|js)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=7200, must-revalidate');
        }
    }
}));

// ─── Routes ──────────────────────────────────────────────────────────────────
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'favicon.png'));
});

app.get('/favicon.png', (req, res) => {
    res.sendFile(path.join(__dirname, 'favicon.png'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'mnakona.html'));
});

app.get('/offline-admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/mobile', (req, res) => {
    res.sendFile(path.join(__dirname, 'mobile.html'));
});

app.get('/scanner', (req, res) => {
    res.sendFile(path.join(__dirname, 'assets/scanner.html'));
});

app.get('/exam', (req, res) => {
    res.sendFile(path.join(__dirname, 'exam.html'));
});

app.get('/distributor', (req, res) => {
    res.sendFile(path.join(__dirname, 'distributor.html'));
});

// Health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        time:   new Date().toISOString(),
        name:   'ICenter Web',
        wa:     waManager ? 'available' : 'serverless-disabled'
    });
});

// =========================================================================
// ─── WhatsApp REST API (Baileys Multi-Account) ────────────────────────────
// =========================================================================

// GET /wa/status/:accountId — حالة الجلسة الحالية
app.get('/wa/status/:accountId', requireWa, (req, res) => {
    try {
        const status = waManager.getStatus(req.params.accountId);
        res.json(status);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /wa/qr/:accountId — توليد QR Code (base64 PNG) للربط
app.get('/wa/qr/:accountId', requireWa, async (req, res) => {
    try {
        const forceNew = req.query.fresh === '1';
        const qr = await waManager.getQR(req.params.accountId, forceNew);
        if (!qr) {
            // Already connected or waiting
            const status = waManager.getStatus(req.params.accountId);
            return res.json({ connected: Boolean(status.connected), phone: status.phone || '', qr: null });
        }
        res.json({ connected: false, qr });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/pair/:accountId — ربط برمز الهاتف (Pairing Code) بدلاً من QR
// Body: { phone: '201234567890' }
app.post('/wa/pair/:accountId', requireWa, async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
        const code = await waManager.requestPairingCode(req.params.accountId, phone);
        res.json({ success: true, code });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/send/:accountId — إرسال رسالة نصية (غير محدود)
// Body: { phone: '201234567890', message: 'Hello!' }
app.post('/wa/send/:accountId', requireWa, async (req, res) => {
    try {
        const { phone, message } = req.body;
        if (!phone || !message) return res.status(400).json({ success: false, error: 'phone and message required' });
        const result = await waManager.sendMessage(req.params.accountId, phone, message);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/sendGroup/:accountId — إرسال رسالة لمجموعة واتساب (غير محدود)
// Body: { groupJid: '120363...@g.us', message: 'Hello group!' }
app.post('/wa/sendGroup/:accountId', requireWa, async (req, res) => {
    try {
        const { groupJid, message } = req.body;
        if (!groupJid || !message) return res.status(400).json({ success: false, error: 'groupJid and message required' });
        const result = await waManager.sendGroupMessage(req.params.accountId, groupJid, message);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/send-media/:accountId — إرسال صور ومستندات وملفات عبر الواتساب
// Body: { phone: '...', mediaBase64: '...', mediaType: 'image', caption: '...', fileName: '...' }
app.post('/wa/send-media/:accountId', requireWa, async (req, res) => {
    try {
        const { phone, groupJid, mediaBase64, mediaUrl, mediaType, caption, fileName } = req.body;
        const target = phone || groupJid;
        if (!target) return res.status(400).json({ success: false, error: 'phone or groupJid required' });
        if (!mediaBase64 && !mediaUrl) return res.status(400).json({ success: false, error: 'mediaBase64 or mediaUrl required' });

        const result = await waManager.sendMedia(req.params.accountId, target, {
            mediaBase64,
            mediaUrl,
            mediaType,
            caption,
            fileName
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /wa/groups/:accountId — جلب قائمة المجموعات للحساب
app.get('/wa/groups/:accountId', requireWa, async (req, res) => {
    try {
        const groups = await waManager.getGroups(req.params.accountId);
        res.json({ success: true, groups });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/groups/:accountId/participants — إضافة أعضاء لمجموعة واتساب
app.post('/wa/groups/:accountId/participants', requireWa, async (req, res) => {
    try {
        const { groupJid, phoneNumbers } = req.body;
        if (!groupJid || !Array.isArray(phoneNumbers)) {
            return res.status(400).json({ success: false, error: 'groupJid and phoneNumbers array required' });
        }
        const result = await waManager.addParticipants(req.params.accountId, groupJid, phoneNumbers);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /wa/logout/:accountId — قطع الجلسة ومسح البيانات
app.post('/wa/logout/:accountId', requireWa, async (req, res) => {
    try {
        const result = await waManager.logout(req.params.accountId);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /wa/diagnostics/:accountId — فحص تفصيلي لصحة واستمرارية الجلسة السحابية
app.get('/wa/diagnostics/:accountId', requireWa, (req, res) => {
    try {
        const diag = waManager.getDiagnostics ? waManager.getDiagnostics(req.params.accountId) : waManager.getStatus(req.params.accountId);
        res.json({ success: true, diagnostics: diag });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /wa/accounts — قائمة جميع الحسابات المسجلة (admin)
app.get('/wa/accounts', requireWa, (req, res) => {
    try {
        res.json({ accounts: waManager.listAccounts() });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ─── 404 Fallback to index.html (SPA support) ─────────────────────────────────
app.use((req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Export for Vercel Serverless ─────────────────────────────────────────────
module.exports = app;

// ─── Start as standalone server (Render / Railway / VPS) ─────────────────────
// Only listen when run directly (not imported by Vercel)
if (require.main === module) {
    const PORT = process.env.PORT || 8080;
    const server = http.createServer(app);

    // WebSocket support (only in standalone mode)
    try {
        const { WebSocketServer } = require('ws');
        const wss = new WebSocketServer({ server });
        let connectedDevices = [];

        wss.on('connection', (ws, req) => {
            const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
            ws.id = Date.now().toString() + Math.random().toString(36).substr(2, 5);
            ws.clientType = 'unknown';

            console.log(`[WS] New connection from ${ip}`);

            ws.on('message', (message) => {
                try {
                    const data = JSON.parse(message);
                    switch (data.type) {
                        case 'register_scanner':
                            ws.clientType = 'scanner';
                            updateDevicesList(ws, ip);
                            break;
                        case 'register_client':
                            ws.clientType = data.isDesktop ? 'desktop_host' : 'web_client';
                            updateDevicesList(ws, ip);
                            break;
                        case 'barcode_scan':
                        case 'sync_action':
                            wss.clients.forEach(client => {
                                if (client !== ws && client.readyState === 1) {
                                    client.send(JSON.stringify({ ...data, sender: ws.id }));
                                }
                            });
                            break;
                        default:
                            wss.clients.forEach(client => {
                                if (client !== ws && client.readyState === 1) {
                                    client.send(JSON.stringify({ ...data, sender: ws.id }));
                                }
                            });
                    }
                } catch (e) {
                    console.error('[WS] Error:', e.message);
                }
            });

            ws.on('close', () => {
                connectedDevices = connectedDevices.filter(d => d.id !== ws.id);
                broadcastDeviceList();
            });

            ws.on('error', (err) => {
                console.error(`[WS] Error:`, err.message);
            });
        });

        function updateDevicesList(ws, ip) {
            if (!connectedDevices.find(d => d.id === ws.id)) {
                connectedDevices.push({ id: ws.id, ip, clientType: ws.clientType });
            }
            broadcastDeviceList();
        }

        function broadcastDeviceList() {
            const listData = JSON.stringify({
                type: 'device_list_update',
                data: connectedDevices.filter(d => d.clientType !== 'desktop_host')
            });
            wss.clients.forEach(client => {
                if (client.readyState === 1) client.send(listData);
            });
        }

        console.log('[WS] WebSocket server enabled');
    } catch (e) {
        console.warn('[WS] WebSocket not available:', e.message);
    }

    server.listen(PORT, () => {
        console.log('');
        console.log('===========================================');
        console.log('  ICenter Management System - Web Server  ');
        console.log('===========================================');
        console.log(`  URL      : http://localhost:${PORT}`);
        console.log(`  Port     : ${PORT}`);
        console.log(`  Status   : Running (24/7 Cloud Ready)`);
        console.log('===========================================');
        console.log('');

        // ── Keep-Alive Self Ping for Cloud (Render/Railway/Fly) ──
        const cloudUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
            ? ('https://' + process.env.RAILWAY_PUBLIC_DOMAIN) 
            : (process.env.RENDER_EXTERNAL_URL || process.env.KEEP_ALIVE_URL || process.env.SERVER_URL || 'https://icenter-management-server-production.up.railway.app');
        if (cloudUrl) {
            console.log('[Cloud] Auto Keep-Alive enabled for:', cloudUrl);
            setInterval(() => {
                try {
                    const pingUrl = `${cloudUrl.replace(/\/+$/, '')}/health`;
                    const mod = pingUrl.startsWith('https') ? require('https') : require('http');
                    mod.get(pingUrl, (res) => {
                        // Heartbeat ok
                    }).on('error', () => {});
                } catch(e) {}
            }, 10 * 60 * 1000); // Every 10 mins
        }
    });

    // Global crash prevention guards
    process.on('uncaughtException', (err) => {
        console.error('[Server] Uncaught Exception caught safely:', err?.message || err);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('[Server] Unhandled Rejection caught safely:', reason?.message || reason);
    });

    // Graceful Shutdown
    process.on('SIGTERM', () => {
        server.close(() => process.exit(0));
    });
    process.on('SIGINT', () => {
        server.close(() => process.exit(0));
    });
}
