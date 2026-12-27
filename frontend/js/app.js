let selectedFile = null;
let mediaRecorder = null;
let audioChunks = [];
let audioContext = null;
let analyser = null;
let silenceTimer = null;
let sourceNode = null;
let silenceThreshold = 12;
let silenceDelay = 1800;
let recordingStream = null;

/* ===== VOICE STATE ===== */
let voiceState = 'idle';
let emptyTranscriptCount = 0;
const MAX_EMPTY_TRANSCRIPTS = 2;

/* ===== VISION MEMORY (NO BASE64) ===== */
let lastVisionContext = null;

const ui = {
    gate: document.getElementById('gate-scr'),
    vision: document.getElementById('vision-scr'),
    chat: document.getElementById('chat-ui'),
    blind: document.getElementById('blind-ui'),
    chatBody: document.getElementById('chat-body'),
    input: document.getElementById('chat-input'),
    sidebar: document.getElementById('chat-sidebar'),
    sidebarBackdrop: document.getElementById('sidebar-backdrop'),
    chatList: document.getElementById('chat-list'),
    filePreview: document.getElementById('file-preview-container'),
    fileInput: document.getElementById('file-up'),
    sendBtn: document.getElementById('send-btn'),
    blindStatus: document.getElementById('blind-status'),
    video: document.getElementById('video-feed')
};

const ChatStore = {
    save: (data) => localStorage.setItem('basira_chats', JSON.stringify(data)),
    load: () => {
        try {
            return JSON.parse(localStorage.getItem('basira_chats') || '{}');
        } catch {
            return {};
        }
    },
    setCurrent: (id) => localStorage.setItem('basira_current_id', id),
    getCurrent: () => localStorage.getItem('basira_current_id')
};

window.app = {
    chats: ChatStore.load(),
    currentChatId: ChatStore.getCurrent(),
    chatHistory: [],
    currentMode: null,
    isSending: false,
    audioPlayer: new Audio(),
    abortController: null,
    speakController: null,
    ttsCancelled: false,

    /* ================= INIT ================= */
    init() {
        const chatKeys = Object.keys(this.chats);
        if (!chatKeys.length) {
            this.createNewChat();
        } else {
            const id =
                this.currentChatId && this.chats[this.currentChatId]
                    ? this.currentChatId
                    : chatKeys[0];
            this.loadChat(id);
        }

        const savedMode = localStorage.getItem('basira_vision_mode');
        if (savedMode) {
            document.body.classList.add(savedMode);
        }

        if ('speechSynthesis' in window) {
            window.speechSynthesis.getVoices();
        }

        this.bindEvents();
        this.updateSendButton(false);
        this.renderChatList();
        this.playWelcome();
    },

    /* ================= VOICE STATE ================= */
    setVoiceState(state) {
        voiceState = state;
        if (!ui.blindStatus) return;

        const map = {
            idle: '🎙️ أتكلم...',
            recording: '🎙️ أتكلم...',
            thinking: '🤖 جاري التفكير...',
            speaking: '🔊 جاري النطق...'
        };
        ui.blindStatus.textContent = map[state] || '';
    },

    extractPuterText(ai) {
        const content = ai?.message?.content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            return content
                .map(part => (typeof part === 'string' ? part : part?.text || ''))
                .join(' ')
                .trim();
        }
        return typeof ai === 'string' ? ai : '';
    },

    /* ================= CAMERA FUNCTION ================= */
    async captureAndDescribe() {
        if (!ui.video) return;

        try {
            this.setVoiceState('thinking');

            const stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: 'environment' }
            });

            ui.video.classList.remove('hidden');
            ui.video.srcObject = stream;

            await new Promise(r => setTimeout(r, 900));

            const canvas = document.createElement('canvas');
            canvas.width = ui.video.videoWidth || 640;
            canvas.height = ui.video.videoHeight || 480;
            canvas.getContext('2d').drawImage(ui.video, 0, 0);

            stream.getTracks().forEach(t => t.stop());
            ui.video.classList.add('hidden');

            const imageData = canvas.toDataURL('image/jpeg', 0.85);

            const ai = await puter.ai.chat(
                `أنت مساعد متخصص للمكفوفين.
اشرح المشهد بتفصيل واضح وعملي.
اذكر الأشخاص، الأشياء، الألوان، الاتجاهات، المسافات، وأي مخاطر محتملة.`,
                imageData
            );

            const reply = this.extractPuterText(ai) || 'لم أتمكن من وصف المشهد.';
            lastVisionContext = reply;

            this.append(reply, 'bot');
            await this.speak(reply);

            this.setVoiceState('idle');
            setTimeout(() => this.startRecording(), 600);
        } catch (err) {
            console.error(err);
            await this.speak('لم أتمكن من فتح الكاميرا.');
            this.setVoiceState('idle');
        }
    },

    /* ================= NAVIGATION ================= */
    showVisionOptionsAnimated() {
        if (localStorage.getItem('basira_gate_seen')) {
            ui.gate.classList.add('hidden');
            ui.vision.classList.remove('hidden');
            return;
        }

        const vision = document.querySelector('.vision-side');
        const blind = document.querySelector('.blind-side');
        const visionContent = vision.querySelector('.content-box');
        const blindContent = blind.querySelector('.content-box');

        const oldDetails = document.querySelector('.details-text');
        if (oldDetails) oldDetails.remove();

        blindContent.style.opacity = '0';
        blindContent.style.transition = 'opacity 0.4s ease';

        blind.classList.add('hide-side');
        vision.classList.add('expand-x');

        setTimeout(() => visionContent.classList.add('center-screen'), 100);

        let details;
        setTimeout(() => {
            visionContent.classList.add('move-up');

            details = document.createElement('div');
            details.className = 'details-text';
            details.innerHTML = `
                <h3>منظومة بصيرة الذكية</h3>
                <p>تكنولوجيا متقدمة لتحويل المشاهد البصرية إلى بيانات منطقية.</p>
            `;
            ui.gate.appendChild(details);

            setTimeout(() => details.classList.add('show'), 100);
        }, 1200);

        setTimeout(() => {
            ui.gate.classList.add('collapse-up');

            setTimeout(() => {
                ui.gate.classList.add('hidden');
                ui.vision.classList.remove('hidden');

                vision.classList.remove('expand-x');
                blind.classList.remove('hide-side');
                visionContent.classList.remove('center-screen', 'move-up');
                blindContent.style.opacity = '1';

                if (details) details.remove();
                ui.gate.classList.remove('collapse-up');
                localStorage.setItem('basira_gate_seen', '1');
            }, 900);
        }, 4200);
    },

    initVision(mode) {
        document.body.classList.remove('normal', 'low-vision', 'color-blind');
        document.body.classList.add(mode);
        localStorage.setItem('basira_vision_mode', mode);

        ui.vision.classList.add('hidden');
        ui.chat.classList.remove('hidden');
        this.currentMode = 'vision';

        this.stopAllAudio();
    },

    async initBlind() {
        this.stopAllAudio();

        ui.gate.classList.add('hidden');
        ui.blind.classList.remove('hidden');
        this.currentMode = 'blind';

        let id = Object.keys(this.chats).find(c => c.startsWith('blind_'));
        if (!id) {
            id = 'blind_' + Date.now();
            this.chats[id] = { id, name: 'شات كفيف', messages: [] };
            ChatStore.save(this.chats);
        }
        this.loadChat(id);

        ui.blindStatus.textContent = 'جاري الاستعداد...';
        await this.playLocalAudio('/uploads/listening.mp3');
        this.startRecording();
    },

    backToGate() {
        this.stopAllAudio();

        if (this.currentMode === 'blind') {
            window.location.reload();
            return;
        }

        this.toggleSidebar(false);
        ui.chat.classList.add('hidden');
        ui.blind.classList.add('hidden');
        ui.vision.classList.add('hidden');
        ui.gate.classList.remove('hidden');

        voiceState = 'idle';
        this.currentMode = null;
    },

    /* ================= CHAT ================= */
    async handleSend() {
        const text = ui.input.value.trim();
        if ((!text && !selectedFile) || this.isSending) return;

        this.isSending = true;
        this.updateSendButton(true);

        ui.input.value = '';
        this.autoResize();

        try {
            let reply = '';

            /* ===== 1. IMAGE FILE (PUTER VISION) ===== */
            if (selectedFile && selectedFile.type.startsWith('image/')) {
                const fileToProcess = selectedFile;
                const base64 = await this.fileToBase64(fileToProcess);

                if (text) this.append(text, 'user');
                this.append(base64, 'user');
                this.clearFile();
                this.showTyping();

                const prompt = text
                    ? `أجب على سؤال المستخدم بناءً على الصورة:\n${text}`
                    : `أنت مساعد متخصص للمكفوفين. اشرح المشهد بتفصيل واضح واذكر الأشياء والألوان والاتجاهات.`;

                const ai = await puter.ai.chat(prompt, base64);
                reply = this.extractPuterText(ai) || 'لم أتمكن من تحليل الصورة.';
                lastVisionContext = reply;

                this.hideTyping();
                this.append(reply, 'bot');

                if (this.currentMode === 'blind') {
                    await this.speak(reply);
                }
                return;
            }

            /* ===== 2. DOCUMENT / TEXT FILE (BACKEND /upload-file) ===== */
            let finalMessage = text;
            if (selectedFile) {
                const fileToUpload = selectedFile;
                this.clearFile();

                this.append(
                    text ? `📎 ${fileToUpload.name}\n${text}` : `📎 تحليل الملف: ${fileToUpload.name}`,
                    'user'
                );
                this.showTyping();

                const formData = new FormData();
                formData.append('file', fileToUpload);

                const uploadRes = await fetch('/upload-file', {
                    method: 'POST',
                    body: formData
                });
                const uploadData = await uploadRes.json();

                if (!uploadData.ok) {
                    this.hideTyping();
                    this.append(`❌ ${uploadData.error || 'فشل قراءة الملف'}`, 'bot');
                    return;
                }

                finalMessage = `${text || 'لخّص واشرح هذا الملف:'}\n\nمحتوى الملف (${fileToUpload.name}):\n${uploadData.content}`;
            } else {
                this.append(text, 'user');
                this.showTyping();
            }

            /* ===== 3. TEXT CHAT (BACKEND /chat -> GROQ) ===== */
            this.abortController = new AbortController();

            const res = await fetch('/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: this.abortController.signal,
                body: JSON.stringify({
                    message: finalMessage,
                    history: this.chatHistory.slice(0, -1),
                    visionContext: lastVisionContext || null
                })
            });

            const data = await res.json();
            reply = data.reply || data.error || '❌ حدث خطأ غير متوقع.';

            this.hideTyping();
            this.append(reply, 'bot');

            if (this.currentMode === 'blind') {
                await this.speak(reply);
            }
        } catch (err) {
            this.hideTyping();
            if (err.name === 'AbortError') {
                this.append('⏹️ تم إيقاف الرد.', 'bot', false);
            } else {
                this.append('❌ تعذّر الاتصال بالسيرفر: ' + err.message, 'bot', false);
            }
        } finally {
            this.isSending = false;
            this.abortController = null;
            this.updateSendButton(false);
        }
    },

    /* ================= APPEND ================= */
    append(text, role, save = true) {
        const empty = ui.chatBody.querySelector('.empty-chat-placeholder');
        if (empty) empty.remove();

        const div = document.createElement('div');
        div.className = `msg ${role}-msg`;

        const isImage = typeof text === 'string' && text.startsWith('data:image');

        if (isImage) {
            div.innerHTML = `<img src="${text}" alt="صورة مرفقة" style="max-width:100%;border-radius:12px;">`;
        } else {
            const safeText = String(text)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/\n/g, '<br>');
            div.innerHTML = safeText;
        }

        ui.chatBody.appendChild(div);
        ui.chatBody.scrollTop = ui.chatBody.scrollHeight;

        if (!save || isImage) return;

        this.chatHistory.push({ role, content: text });

        const currentChat = this.chats[this.currentChatId];
        if (currentChat) {
            currentChat.messages = this.chatHistory;
            if (role === 'user' && currentChat.name === 'محادثة جديدة') {
                const cleanTitle = text.replace(/\s+/g, ' ').trim();
                currentChat.name =
                    cleanTitle.length > 28 ? cleanTitle.slice(0, 28) + '...' : cleanTitle;
            }
            ChatStore.save(this.chats);
            this.renderChatList();
        }
    },

    renderEmptyPlaceholder() {
        ui.chatBody.innerHTML = `
            <div class="empty-chat-placeholder">
                <i class="fas fa-comment-dots"></i>
                <h3>مرحباً بك في بصيرة</h3>
                <p>ابدأ المحادثة الآن أو ارفع صورة أو ملفاً لتحليله</p>
            </div>
        `;
    },

    /* ================= FILE ================= */
    handleFileSelect(e) {
        selectedFile = e.target.files[0];
        if (!selectedFile) return;

        ui.filePreview.innerHTML = `
            <div class="file-bubble">
                <span><i class="fas fa-file"></i> ${selectedFile.name}</span>
                <button type="button" onclick="app.clearFile()" aria-label="إزالة الملف">×</button>
            </div>`;
        ui.filePreview.classList.remove('hidden');
    },

    clearFile() {
        selectedFile = null;
        ui.filePreview.innerHTML = '';
        ui.filePreview.classList.add('hidden');
        ui.fileInput.value = '';
    },

    fileToBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    },

    /* ================= UI ================= */
    updateSendButton(thinking) {
        if (thinking) {
            ui.sendBtn.innerHTML = '<i class="fas fa-stop"></i>';
            ui.sendBtn.onclick = () => this.abortRequest();
        } else {
            ui.sendBtn.innerHTML = '<i class="fas fa-paper-plane"></i>';
            ui.sendBtn.onclick = () => this.handleSend();
        }
    },

    stopAllAudio() {
        this.ttsCancelled = true;
        if (this.speakController) {
            this.speakController.abort();
            this.speakController = null;
        }
        this.audioPlayer.onended = null;
        this.audioPlayer.onerror = null;
        this.audioPlayer.pause();
        this.audioPlayer.currentTime = 0;

        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel();
        }
    },

    abortRequest() {
        if (this.abortController) {
            this.abortController.abort();
        }
        this.stopAllAudio();
    },

    autoResize() {
        ui.input.style.height = 'auto';
        ui.input.style.height = Math.min(ui.input.scrollHeight, 140) + 'px';
    },

    showTyping() {
        if (document.getElementById('typing')) return;
        const div = document.createElement('div');
        div.id = 'typing';
        div.className = 'msg bot-msg typing';
        div.innerHTML = '<span></span><span></span><span></span>';
        ui.chatBody.appendChild(div);
        ui.chatBody.scrollTop = ui.chatBody.scrollHeight;
    },

    hideTyping() {
        document.getElementById('typing')?.remove();
    },

    changeVisionMode() {
        this.toggleSidebar(false);
        ui.vision.classList.remove('hidden');
    },

    /* ================= VOICE SYSTEM ================= */
    async startRecording() {
        if (voiceState !== 'idle') return;
        if (!navigator.mediaDevices?.getUserMedia) return;

        try {
            recordingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            mediaRecorder = new MediaRecorder(recordingStream);
            audioChunks = [];

            mediaRecorder.ondataavailable = e => {
                if (e.data.size > 0) audioChunks.push(e.data);
            };
            mediaRecorder.start();

            audioContext = new (window.AudioContext || window.webkitAudioContext)();
            sourceNode = audioContext.createMediaStreamSource(recordingStream);
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 256;
            sourceNode.connect(analyser);

            const dataArray = new Uint8Array(analyser.frequencyBinCount);
            this.setVoiceState('recording');

            let hasStartedSpeaking = false;

            const checkSilence = () => {
                if (voiceState !== 'recording') return;

                analyser.getByteFrequencyData(dataArray);
                const volume = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;

                if (volume > silenceThreshold + 5) {
                    hasStartedSpeaking = true;
                }

                if (volume < silenceThreshold) {
                    const currentDelay = hasStartedSpeaking ? silenceDelay : 6000;
                    if (!silenceTimer) {
                        silenceTimer = setTimeout(
                            () => this.stopRecording(!hasStartedSpeaking),
                            currentDelay
                        );
                    }
                } else {
                    clearTimeout(silenceTimer);
                    silenceTimer = null;
                }

                if (mediaRecorder?.state === 'recording') {
                    requestAnimationFrame(checkSilence);
                }
            };

            checkSilence();
        } catch (err) {
            console.error(err);
            voiceState = 'idle';
        }
    },

    async stopRecording(isAbsoluteSilence = false) {
        if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
        if (voiceState !== 'recording') return;

        this.setVoiceState('thinking');
        clearTimeout(silenceTimer);
        silenceTimer = null;

        if (isAbsoluteSilence) {
            mediaRecorder.onstop = null;
            mediaRecorder.stop();
            recordingStream?.getTracks().forEach(t => t.stop());
            if (audioContext && audioContext.state !== 'closed') {
                audioContext.close().catch(() => {});
            }

            ui.blindStatus.textContent = 'لم يتم سماع شيء...';
            await this.playLocalAudio('/uploads/silence_exit.mp3');
            this.backToGate();
            return;
        }

        mediaRecorder.onstop = async () => {
            const blob = new Blob(audioChunks, { type: 'audio/webm' });
            const form = new FormData();
            form.append('audio', blob, 'voice.webm');

            try {
                const res = await fetch('/transcribe', { method: 'POST', body: form });
                const data = await res.json();

                const rawText = data.text || '';
                const cleanText = rawText.replace(/[.,!?؟،\s]/g, '');
                const hallucinations = [
                    'شكرا', 'شكرالك', 'شكرالكم', 'الىاللقاء',
                    'معالسلامة', 'ترجمة', 'مشاهدةممتعة', 'نانسيعجرم', 'عفوا', 'النهاية'
                ];

                const isHallucination =
                    !cleanText ||
                    hallucinations.some(h => cleanText.includes(h)) ||
                    cleanText.length <= 2;

                if (isHallucination) {
                    emptyTranscriptCount++;
                    voiceState = 'idle';
                    if (emptyTranscriptCount < MAX_EMPTY_TRANSCRIPTS) {
                        ui.blindStatus.textContent = 'لم أسمع بوضوح...';
                        await this.playLocalAudio('/uploads/repeat.mp3');
                        return this.startRecording();
                    }
                    emptyTranscriptCount = 0;
                    ui.blindStatus.textContent = 'لم أتمكن من سماعك...';
                    await this.playLocalAudio('/uploads/silence_exit.mp3');
                    this.backToGate();
                    return;
                }

                emptyTranscriptCount = 0;
                const userText = rawText.trim();
                this.append(userText, 'user');

                const lower = userText.toLowerCase();
                if (/افتح.*كاميرا|شغل.*كاميرا|صور|صوّر|شوف قدامي/.test(lower)) {
                    await this.captureAndDescribe();
                    return;
                }

                ui.blindStatus.textContent = 'جاري التفكير...';
                await this.playLocalAudio('/uploads/thinking.mp3');

                const chatRes = await fetch('/chat', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        message: userText,
                        history: this.chatHistory.slice(0, -1),
                        visionContext: lastVisionContext || null
                    })
                });

                const chatData = await chatRes.json();
                const reply = chatData.reply || 'حدث خطأ أثناء معالجة الرد.';
                this.append(reply, 'bot');

                ui.blindStatus.textContent = 'يتم النطق...';
                await this.playLocalAudio('/uploads/speaking.mp3');
                await this.speak(reply);

                this.setVoiceState('idle');
                setTimeout(() => this.startRecording(), 600);
            } catch (err) {
                console.error(err);
                this.setVoiceState('idle');
                setTimeout(() => this.startRecording(), 1500);
            }
        };

        mediaRecorder.stop();
        recordingStream?.getTracks().forEach(t => t.stop());
        if (audioContext && audioContext.state !== 'closed') {
            audioContext.close().catch(() => {});
        }
    },

    /* ================= TTS (GROQ TTS + BROWSER FALLBACK) ================= */
    cleanSpeechText(text) {
        return String(text || '')
            .replace(/[#*_~`>]/g, '')
            .replace(/^\s*[-–—•]+\s+/gm, '')
            .replace(/\p{Extended_Pictographic}/gu, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 1200);
    },

    getArabicVoice() {
        if (!('speechSynthesis' in window)) return null;
        const voices = window.speechSynthesis.getVoices() || [];
        return (
            voices.find(v => v.lang?.toLowerCase() === 'ar-eg') ||
            voices.find(v => v.lang?.toLowerCase().startsWith('ar-')) ||
            voices.find(v => v.lang?.toLowerCase() === 'ar') ||
            null
        );
    },

    speakWithBrowser(text) {
        if (!('speechSynthesis' in window) || this.ttsCancelled) {
            return Promise.resolve();
        }

        const clean = this.cleanSpeechText(text);
        if (!clean) return Promise.resolve();

        return new Promise(resolve => {
            let done = false;
            const safetyMs = Math.min(60000, Math.max(6000, clean.length * 160));
            const safetyTimer = setTimeout(() => finish(), safetyMs);

            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(safetyTimer);
                resolve();
            };

            try {
                window.speechSynthesis.cancel();
                const utter = new SpeechSynthesisUtterance(clean);
                const arabicVoice = this.getArabicVoice();
                if (arabicVoice) {
                    utter.voice = arabicVoice;
                    utter.lang = arabicVoice.lang;
                } else {
                    utter.lang = 'ar-EG';
                }
                utter.rate = 1;
                utter.pitch = 1;
                utter.onend = finish;
                utter.onerror = finish;

                window.speechSynthesis.speak(utter);
                window.speechSynthesis.resume?.();
            } catch {
                finish();
            }
        });
    },

    async speak(text) {
        const clean = this.cleanSpeechText(text);
        if (!clean) return;

        this.ttsCancelled = false;
        this.setVoiceState('speaking');

        // 1. المحاولة الأساسية: صوت Groq من السيرفر (/speak)
        this.speakController = new AbortController();
        const timeoutId = setTimeout(() => this.speakController?.abort(), 45000);

        try {
            const res = await fetch('/speak', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: this.speakController.signal,
                body: JSON.stringify({ text: clean })
            });

            clearTimeout(timeoutId);

            if (this.ttsCancelled) return;

            if (res.ok) {
                const data = await res.json();
                const file =
                    data.fileName ||
                    (data.audioUrl ? data.audioUrl.split('/').pop() : null);

                if (data.ok && file) {
                    const played = await new Promise(resolve => {
                        let finished = false;
                        const done = (ok) => {
                            if (finished) return;
                            finished = true;
                            this.audioPlayer.onended = null;
                            this.audioPlayer.onerror = null;
                            resolve(ok);
                        };

                        this.audioPlayer.src = '/uploads/' + file;
                        this.audioPlayer.onended = () => done(true);
                        this.audioPlayer.onerror = () => done(false);
                        this.audioPlayer.play().catch(() => done(false));
                    });

                    if (played || this.ttsCancelled) return;
                }
            } else {
                const errText = await res.text().catch(() => '');
                console.error(`Groq TTS failed (${res.status}):`, errText);
            }
        } catch (err) {
            clearTimeout(timeoutId);
            if (this.ttsCancelled) return;
            console.error('Groq TTS request error, falling back to browser speech:', err.message);
        } finally {
            clearTimeout(timeoutId);
            this.speakController = null;
        }

        // 2. بديل طوارئ فقط لو صوت Groq رجّع خطأ أو تعذّر تشغيله
        await this.speakWithBrowser(clean);
    },

    /* ================= CLEAR HISTORY ================= */
    clearHistory() {
        if (!this.currentChatId) return;

        Swal.fire({
            title: 'هل أنت متأكد؟',
            text: 'سيتم مسح المحادثة الحالية نهائياً.',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonText: 'نعم، امسح',
            cancelButtonText: 'إلغاء',
            background: '#0f172a',
            color: '#ffffff',
            confirmButtonColor: '#ef4444',
            cancelButtonColor: '#374151',
            reverseButtons: true
        }).then((result) => {
            if (!result.isConfirmed) return;

            delete this.chats[this.currentChatId];
            ChatStore.save(this.chats);

            const remaining = Object.keys(this.chats);
            if (remaining.length === 0) {
                this.createNewChat();
            } else {
                this.loadChat(remaining[remaining.length - 1]);
            }

            this.toggleSidebar(false);

            Swal.fire({
                title: 'تم الحذف بنجاح',
                icon: 'success',
                timer: 1200,
                showConfirmButton: false,
                background: '#0f172a',
                color: '#ffffff'
            });
        });
    },

    /* ================= SIDEBAR ================= */
    toggleSidebar(show) {
        if (!ui.sidebar) return;
        if (show) {
            ui.sidebar.classList.remove('hidden');
            ui.sidebarBackdrop?.classList.remove('hidden');
        } else {
            ui.sidebar.classList.add('hidden');
            ui.sidebarBackdrop?.classList.add('hidden');
        }
    },

    /* ================= STORAGE ================= */
    createNewChat() {
        const id = 'chat_' + Date.now();
        this.chats[id] = { id, name: 'محادثة جديدة', messages: [] };
        ChatStore.save(this.chats);
        this.loadChat(id);
        this.toggleSidebar(false);
    },

    loadChat(id) {
        if (!this.chats[id]) return;

        this.currentChatId = id;
        ChatStore.setCurrent(id);
        this.chatHistory = this.chats[id].messages || [];

        if (this.chatHistory.length === 0) {
            this.renderEmptyPlaceholder();
        } else {
            ui.chatBody.innerHTML = '';
            this.chatHistory.forEach(m => this.append(m.content, m.role, false));
        }

        this.renderChatList();
    },

    renderChatList() {
        ui.chatList.innerHTML = '';

        Object.values(this.chats)
            .reverse()
            .forEach(chat => {
                const div = document.createElement('div');
                div.className = `chat-item ${chat.id === this.currentChatId ? 'active' : ''}`;
                div.textContent = chat.name;
                div.onclick = () => {
                    this.loadChat(chat.id);
                    this.toggleSidebar(false);
                };
                ui.chatList.appendChild(div);
            });
    },

    playWelcome() {
        const isVisited = localStorage.getItem('basira_visited');
        this.audioPlayer.src = isVisited
            ? '/uploads/welcome-back.mp3'
            : '/uploads/welcome-first.mp3';
        this.audioPlayer.volume = 1;
        this.audioPlayer.play().catch(() => {});
        localStorage.setItem('basira_visited', '1');
    },

    playLocalAudio(url) {
        return new Promise((resolve) => {
            const audio = new Audio(url);
            audio.onended = () => resolve();
            audio.onerror = () => resolve();
            audio.play().catch(() => resolve());
        });
    },

    bindEvents() {
        document.getElementById('change-vision-btn')
            ?.addEventListener('click', () => this.changeVisionMode());

        ui.fileInput.addEventListener('change', e => this.handleFileSelect(e));
        ui.input.addEventListener('input', () => this.autoResize());
        ui.input.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                this.handleSend();
            }
        });
    }
};

document.addEventListener('DOMContentLoaded', () => window.app.init());
