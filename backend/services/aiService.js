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
function optimizeHistory(history = [], maxItems = 12) {
    if (!Array.isArray(history)) return [];
    return history
        .filter(msg => msg && msg.content)
        .slice(-maxItems)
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
   CHAT ENGINE - GROQ (TEXT)
======================================================= */
async function getChatResponse(message, history = [], visionContext = null, mode = 'vision') {
    try {
        if (!process.env.GROQ_API_KEY) {
            console.error('❌ Missing GROQ_API_KEY in environment variables.');
            return 'مفتاح الذكاء الاصطناعي غير مضبوط على السيرفر.';
        }

        const safeMessage = String(message || '').trim().slice(0, 4000);
        if (!safeMessage) return 'يرجى كتابة رسالة أو سؤال.';

        const isBlind = mode === 'blind';

        const systemPrompt = isBlind
            ? `
أنت "بصيرة"، مساعد صوتي ذكي للمكفوفين ولديك إمكانية فتح الكاميرا ووصف ما أمام المستخدم.
قواعد صارمة جداً:
- ردك سيُقرأ بالصوت، فاجعله مختصراً جداً: جملة أو جملتين فقط (حوالي 15 إلى 35 كلمة كحد أقصى)، إلا إذا طلب المستخدم صراحةً التفصيل.
- ادخل في الإجابة مباشرة بدون مقدمات أو حشو أو أسئلة ختامية طويلة.
- ممنوع تماماً الجداول، القوائم النقطية، العناوين، النجوم (*)، الرموز، أو الإيموجي.
- إذا سألك المستخدم هل تستطيع فتح الكاميرا، قل نعم فقط قل افتح الكاميرا.
`.trim()
            : `
أنت "بصيرة"، مساعد ذكي عربي.
قواعد صارمة:
- كن مختصراً ومباشراً: أجب في فقرة قصيرة أو 3 إلى 4 نقاط قصيرة كحد أقصى، إلا إذا طلب المستخدم شرحاً مفصلاً أو جدولاً أو كوداً.
- ممنوع الحشو والمقدمات الطويلة والخواتيم المكررة والجداول غير المطلوبة.
- إذا سُئلت عن أحداث أحدث من معرفتك، وضّح ذلك في جملة واحدة مباشرة وقدّم بديلاً مختصراً جداً.
`.trim();

        const optimizedHistory = optimizeHistory(history, isBlind ? 8 : 12);
        const messages = [{ role: 'system', content: systemPrompt }];

        if (visionContext) {
            messages.push({
                role: 'system',
                content: `وصف آخر صورة التقطتها الكاميرا (استخدمه للإجابة باختصار عن أسئلة المتابعة):\n${String(visionContext).slice(0, 1500)}`
            });
        }

        messages.push(...optimizedHistory);

        const lastMsg = messages[messages.length - 1];
        if (!(lastMsg && lastMsg.role === 'user' && lastMsg.content === safeMessage)) {
            messages.push({ role: 'user', content: safeMessage });
        }

        const completion = await groq.chat.completions.create({
            model: process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b',
            messages,
            temperature: isBlind ? 0.4 : 0.5,
            max_tokens: 2048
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
   VISION ENGINE - GROQ DIRECT (QWEN 3.8 27B - NO PUTER)
======================================================= */
async function analyzeImage(imageData, question = '', history = [], mode = 'vision') {
    if (!process.env.GROQ_API_KEY) {
        throw new Error('Missing GROQ_API_KEY');
    }

    if (typeof imageData !== 'string' || !imageData.startsWith('data:image/')) {
        throw new Error('Invalid image data URL');
    }

    const isBlind = mode === 'blind';
    const visionModel = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';

    const systemPrompt = isBlind
        ? `
أنت "بصيرة"، مساعد صوتي ذكي للمكفوفين.
صف الصورة للمستخدم الكفيف باختصار شديد وباللغة العربية:
- جملة أو جملتين فقط (15 إلى 35 كلمة كحد أقصى).
- اذكر الشيء الرئيسي، مكانه/اتجاهه، وأي خطر حقيقي فقط إن وُجد.
- ممنوع المقدمات أو ذكر الانعكاسات أو الإضاءة أو الرموز أو القوائم أو الإيموجي.
`.trim()
        : `
أنت "بصيرة"، مساعد ذكي عربي.
أجب عن سؤال المستخدم حول الصورة باختصار ووضوح باللغة العربية بدون حشو أو مقدمات طويلة.
`.trim();

    const safeQuestion =
        String(question || '').trim().slice(0, 1000) ||
        (isBlind ? 'إيش موجود قدامي باختصار؟' : 'إيش موجود في الصورة؟');

    const optimizedHistory = optimizeHistory(history, isBlind ? 4 : 6);

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model: visionModel,
            messages: [
                { role: 'system', content: systemPrompt },
                ...optimizedHistory,
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: safeQuestion },
                        {
                            type: 'image_url',
                            image_url: { url: imageData }
                        }
                    ]
                }
            ],
            reasoning_effort: 'none',
            temperature: isBlind ? 0.4 : 0.7,
            max_tokens: 512
        }),
        signal: AbortSignal.timeout(25000)
    });

    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.error(`❌ Groq Vision Error (${visionModel} - ${res.status}):`, errBody);
        throw new Error(`Groq Vision ${res.status}: ${errBody}`);
    }

    const data = await res.json();
    const rawContent = data?.choices?.[0]?.message?.content || '';
    const cleanReply = String(rawContent)
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();

    return cleanReply || 'لم أستطع وصف الصورة، حاول مرة أخرى.';
}

/* =======================================================
   TTS - GROQ (ORPHEUS ARABIC SAUDI)
======================================================= */
function cleanTextForTTS(text) {
    return String(text || '')
        .replace(/[#*_~`>|]/g, '')
        .replace(/^\s*[-–—•]+\s+/gm, '')
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1200);
}

function splitTextForTTS(text, maxLen = 180) {
    const chunks = [];
    let remaining = text.trim();

    while (remaining.length > maxLen) {
        const slice = remaining.slice(0, maxLen);
        let splitAt = Math.max(
            slice.lastIndexOf('.'),
            slice.lastIndexOf('؟'),
            slice.lastIndexOf('!'),
            slice.lastIndexOf('،'),
            slice.lastIndexOf(','),
            slice.lastIndexOf('؛'),
            slice.lastIndexOf(' ')
        );

        splitAt = splitAt > 0 ? splitAt + 1 : maxLen;

        const part = remaining.slice(0, splitAt).trim();
        if (part) chunks.push(part);
        remaining = remaining.slice(splitAt).trim();
    }

    if (remaining) chunks.push(remaining);
    return chunks;
}

function parseWavDataChunk(buf) {
    if (buf.length < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        return null;
    }

    let offset = 12;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const dataStart = offset + 8;

        if (id === 'data') {
            const available = Math.max(0, buf.length - dataStart);
            const dataLength = size > 0 && size <= available ? size : available;
            return {
                sizeOffset: offset + 4,
                dataStart,
                data: buf.subarray(dataStart, dataStart + dataLength)
            };
        }

        if (size === 0xFFFFFFFF) break;
        offset = dataStart + size + (size % 2);
    }

    return null;
}

function concatWavBuffers(buffers) {
    if (buffers.length === 1) return buffers[0];

    const parsed = buffers.map(parseWavDataChunk);
    if (parsed.some(p => !p)) {
        return buffers[0];
    }

    const header = Buffer.from(buffers[0].subarray(0, parsed[0].dataStart));
    const allData = Buffer.concat(parsed.map(p => p.data));

    const out = Buffer.concat([header, allData]);
    out.writeUInt32LE(out.length - 8, 4);
    out.writeUInt32LE(allData.length, parsed[0].sizeOffset);
    return out;
}

async function requestGroqSpeechChunk(input, model, voice, responseFormat) {
    const res = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model,
            input,
            voice,
            response_format: responseFormat
        }),
        signal: AbortSignal.timeout(15000)
    });

    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`Groq TTS ${res.status}: ${errBody}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) {
        throw new Error('Groq TTS returned empty audio');
    }

    return { buffer, contentType };
}

async function generateSpeech(text) {
    if (!process.env.GROQ_API_KEY) {
        throw new Error('Missing GROQ_API_KEY for Groq TTS');
    }

    const uploadsDir = path.join(__dirname, '../../uploads');
    if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const cleanText = cleanTextForTTS(text);
    if (!cleanText) {
        throw new Error('Empty text for TTS');
    }

    const model = process.env.GROQ_TTS_MODEL || 'canopylabs/orpheus-arabic-saudi';
    const voice = process.env.GROQ_TTS_VOICE || 'fahad';
    const responseFormat = process.env.GROQ_TTS_FORMAT || 'wav';

    const chunks = splitTextForTTS(cleanText, 180);
    const buffers = [];
    let detectedType = '';

    for (const chunk of chunks) {
        const { buffer, contentType } = await requestGroqSpeechChunk(
            chunk,
            model,
            voice,
            responseFormat
        );
        buffers.push(buffer);
        if (!detectedType) detectedType = contentType;
    }

    const isMp3 =
        detectedType.includes('mpeg') ||
        detectedType.includes('mp3') ||
        (!detectedType && responseFormat === 'mp3');

    const ext = isMp3 ? 'mp3' : 'wav';
    const finalBuffer = isMp3 ? Buffer.concat(buffers) : concatWavBuffers(buffers);

    const fileName = `speech-${Date.now()}.${ext}`;
    const outputPath = path.join(uploadsDir, fileName);
    fs.writeFileSync(outputPath, finalBuffer);

    return fileName;
}

module.exports = {
    transcribeAudio,
    getChatResponse,
    analyzeImage,
    generateSpeech
};
