const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const Groq = require('groq-sdk');
const { createClient } = require('@deepgram/sdk');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const deepgram = createClient(process.env.DEEPGRAM_API_KEY);

/* =======================================================
   MEMORY OPTIMIZATION + TOKEN PROTECTION
======================================================= */
function optimizeHistory(history = []) {
    if (!Array.isArray(history)) return [];
    return history
        .filter(msg => msg && msg.content)
        .slice(-12)
        .map(msg => ({
            role: msg.role === 'user' ? 'user' : 'assistant',
            content: String(msg.content).slice(0, 1500)
        }));
}

/* =======================================================
   STT - DEEPGRAM NOVA 3
======================================================= */
async function transcribeAudio(filePath) {
    try {
        if (!fs.existsSync(filePath)) {
            throw new Error('Audio file not found');
        }

        const audioBuffer = fs.readFileSync(filePath);

        const { result, error } = await deepgram.listen.prerecorded.transcribeFile(
            audioBuffer,
            {
                model: 'nova-3',
                language: 'ar',
                smart_format: false,
                punctuate: false,
                diarize: false,
                filler_words: false
            }
        );

        if (error) throw error;

        return result?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
    } catch (error) {
        console.error('❌ Deepgram STT Error:', error.message);
        throw error;
    } finally {
        try {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {}
    }
}

/* =======================================================
   CHAT ENGINE - GROQ WITH VISION CONTEXT SUPPORT
======================================================= */
async function getChatResponse(message, history = [], visionContext = null) {
    try {
        if (!process.env.GROQ_API_KEY) {
            console.error('❌ Missing GROQ_API_KEY in environment variables.');
            return 'مفتاح الذكاء الاصطناعي غير مضبوط على السيرفر.';
        }

        const safeMessage = String(message || '').trim().slice(0, 4000);
        if (!safeMessage) return 'يرجى كتابة رسالة أو سؤال.';

        const systemPrompt = `
أنت مساعد ذكي عربي باسم "بصيرة".
قدم ردوداً واضحة، دقيقة، ومختصرة بقدر الإمكان ما لم يُطلب منك التفصيل.
إذا وُجد وصف لصورة سابقة أو محتوى ملف مرفق فاستخدمه للإجابة بدقة.
`.trim();

        const optimizedHistory = optimizeHistory(history);

        const messages = [{ role: 'system', content: systemPrompt }];

        if (visionContext) {
            messages.push({
                role: 'system',
                content: `وصف صورة سابقة:\n${String(visionContext).slice(0, 2000)}`
            });
        }

        messages.push(...optimizedHistory);

        // منع تكرار آخر رسالة لو وصلت بالخطأ في الـ history
        const lastMsg = messages[messages.length - 1];
        if (!(lastMsg && lastMsg.role === 'user' && lastMsg.content === safeMessage)) {
            messages.push({ role: 'user', content: safeMessage });
        }

        const completion = await groq.chat.completions.create({
            model: 'llama-3.3-70b-versatile',
            messages,
            temperature: 0.7,
            max_tokens: 1024
        });

        return (
            completion.choices?.[0]?.message?.content?.trim() ||
            'لم أستطع فهم ذلك، حاول مرة أخرى.'
        );
    } catch (error) {
        console.error('❌ Groq Error:', error?.error || error.message);
        return 'حدث خطأ أثناء معالجة الرد. تأكد من صلاحية مفتاح Groq وحاول مجدداً.';
    }
}

/* =======================================================
   TTS - EDGE TTS
======================================================= */
async function generateSpeech(text) {
    return new Promise((resolve, reject) => {
        const uploadsDir = path.join(__dirname, '../../uploads');
        if (!fs.existsSync(uploadsDir)) {
            fs.mkdirSync(uploadsDir, { recursive: true });
        }

        const fileName = `speech-${Date.now()}.mp3`;
        const outputPath = path.join(uploadsDir, fileName);

        const cleanText = String(text || '')
            .replace(/[#*_~`>]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 1200);

        if (!cleanText) return reject(new Error('Empty text for TTS'));

        const args = [
            '--voice', 'ar-EG-ShakirNeural',
            '--text', cleanText,
            '--rate=-5%',
            '--pitch=+0Hz',
            '--write-media', outputPath
        ];

        execFile('edge-tts', args, (error, _, stderr) => {
            if (error) {
                console.error('❌ TTS Error:', stderr || error.message);
                return reject(error);
            }
            resolve(fileName);
        });
    });
}

module.exports = {
    transcribeAudio,
    getChatResponse,
    generateSpeech
};
