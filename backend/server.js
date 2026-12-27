const express = require('express');
const multer = require('multer');
const path = require('path');
const dotenv = require('dotenv');
const fs = require('fs');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

dotenv.config({ path: path.resolve(__dirname, '.env') });

const {
    transcribeAudio,
    getChatResponse,
    analyzeImage,
    generateSpeech
} = require('./services/aiService');

const app = express();

// =============================
// CONFIG & DIRS
// =============================
const UPLOADS_DIR = path.join(__dirname, '../uploads');
const FRONTEND_DIR = path.join(__dirname, '../frontend');
const PORT = process.env.PORT || 3000;

if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// =============================
// MIDDLEWARE
// =============================
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(FRONTEND_DIR));
app.use('/uploads', express.static(UPLOADS_DIR));

// =============================
// MULTER CONFIG
// =============================
const storage = multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOADS_DIR),
    filename: (_, file, cb) => {
        const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `tmp-${Date.now()}-${safeName}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 25 * 1024 * 1024 }
});

// =============================
// HEALTH CHECK (FOR RENDER)
// =============================
app.get('/health', (_, res) => {
    res.json({ ok: true, status: 'running' });
});

// =============================
// STT ROUTE
// =============================
app.post('/transcribe', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ ok: false, error: 'No file uploaded' });
        }

        const text = await transcribeAudio(req.file.path);
        res.json({ ok: true, text });
    } catch (err) {
        console.error('STT Route Error:', err.message);
        res.status(500).json({ ok: false, error: 'STT failed' });
    }
});

// =============================
// TTS ROUTE
// =============================
app.post('/speak', async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) {
            return res.status(400).json({ ok: false, error: 'Text required' });
        }

        const fileName = await generateSpeech(text);
        res.json({
            ok: true,
            fileName,
            audioUrl: `/uploads/${fileName}`
        });
    } catch (err) {
        console.error('TTS Route Error:', err.message);
        res.status(500).json({ ok: false, error: 'TTS failed' });
    }
});

// =============================
// VISION ROUTE (GROQ DIRECT - NO PUTER)
// =============================
app.post('/vision', async (req, res) => {
    const {
        imageData,
        message = '',
        history = [],
        mode = 'vision'
    } = req.body;

    if (!imageData) {
        return res.status(400).json({ ok: false, error: 'لا توجد صورة' });
    }

    try {
        const reply = await analyzeImage(
            imageData,
            message,
            Array.isArray(history) ? history : [],
            mode
        );

        res.json({ ok: true, reply });
    } catch (err) {
        console.error('Vision Route Error:', err.message);
        res.status(500).json({
            ok: false,
            error: err?.error?.message || err.message || 'فشل تحليل الصورة'
        });
    }
});

// =============================
// FILE UPLOAD ROUTE
// =============================
app.post('/upload-file', upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ ok: false, error: 'لا يوجد ملف' });
    }

    const filePath = req.file.path;
    const ext = path.extname(req.file.originalname).toLowerCase();
    let content = '';

    try {
        const textTypes = [
            '.txt', '.md', '.js', '.json', '.html', '.css', '.csv',
            '.xml', '.py', '.java', '.c', '.cpp', '.ts', '.jsx', '.tsx'
        ];

        if (textTypes.includes(ext)) {
            content = fs.readFileSync(filePath, 'utf8');
        } else if (ext === '.pdf') {
            const dataBuffer = fs.readFileSync(filePath);
            const pdfData = await pdfParse(dataBuffer);
            content = pdfData.text;
        } else if (ext === '.docx') {
            const result = await mammoth.extractRawText({ path: filePath });
            content = result.value;
        } else {
            return res.json({ ok: false, error: 'نوع الملف غير مدعوم' });
        }

        res.json({ ok: true, content: content.slice(0, 6000) });
    } catch (err) {
        console.error('File Upload Error:', err.message);
        res.status(500).json({ ok: false, error: 'فشل تحليل الملف' });
    } finally {
        try {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {}
    }
});

// =============================
// CHAT ROUTE
// =============================
app.post('/chat', async (req, res) => {
    const {
        message,
        history = [],
        visionContext = null,
        mode = 'vision'
    } = req.body;

    try {
        const reply = await getChatResponse(
            message,
            Array.isArray(history) ? history : [],
            visionContext,
            mode
        );

        res.json({ ok: true, reply });
    } catch (err) {
        console.error('Chat Route Error:', err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
});

// =============================
// SAFE AUTO CLEANUP (ONLY TEMP FILES)
// =============================
const MAX_AGE_HOURS = 6;

setInterval(() => {
    const now = Date.now();

    fs.readdir(UPLOADS_DIR, (err, files) => {
        if (err) return;

        files.forEach(file => {
            if (!file.startsWith('speech-') && !file.startsWith('tmp-')) return;

            const filePath = path.join(UPLOADS_DIR, file);
            fs.stat(filePath, (statErr, stat) => {
                if (statErr) return;
                const age = (now - stat.mtimeMs) / (1000 * 60 * 60);
                if (age > MAX_AGE_HOURS) {
                    fs.unlink(filePath, () => {});
                }
            });
        });
    });
}, 30 * 60 * 1000);

// =============================
// START SERVER
// =============================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Basira Server running → http://localhost:${PORT}`);
});
