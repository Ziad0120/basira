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

const ui = {};

const ChatStore = {
    save: function (data) {
        try {
            localStorage.setItem('basira_chats', JSON.stringify(data));
        } catch (e) {
            console.warn('Storage save failed:', e);
        }
    },
    load: function () {
        try {
            return JSON.parse(localStorage.getItem('basira_chats') || '{}');
        } catch (e) {
            return {};
        }
    },
    setCurrent: function (id) {
        try {
            localStorage.setItem('basira_current_id', id);
        } catch (e) {}
    },
    getCurrent: function () {
        try {
            return localStorage.getItem('basira_current_id');
        } catch (e) {
            return null;
        }
    }
};

window.app = {
    chats: ChatStore.load(),
    currentChatId: ChatStore.getCurrent(),
    chatHistory: [],
    currentMode: null,
    isSending: false,
    _isGateAnimating: false,
    _eventsBound: false,
    audioPlayer: new Audio(),
    localAudio: null,
    cameraStream: null,
    abortController: null,
    blindAbortController: null,
    speakController: null,
    restartTimer: null,
    voiceSessionId: 0,
    ttsCancelled: false,
    _resolveAudio: null,
    _resolveLocalAudio: null,
    _resolveSpeech: null,

    /* ================= INIT ================= */
    init: function () {
        ui.gate = document.getElementById('gate-scr');
        ui.vision = document.getElementById('vision-scr');
        ui.chat = document.getElementById('chat-ui');
        ui.blind = document.getElementById('blind-ui');
        ui.chatBody = document.getElementById('chat-body');
        ui.input = document.getElementById('chat-input');
        ui.sidebar = document.getElementById('chat-sidebar');
        ui.sidebarBackdrop = document.getElementById('sidebar-backdrop');
        ui.chatList = document.getElementById('chat-list');
        ui.filePreview = document.getElementById('file-preview-container');
        ui.fileInput = document.getElementById('file-up');
        ui.sendBtn = document.getElementById('send-btn');
        ui.blindStatus = document.getElementById('blind-status');
        ui.video = document.getElementById('video-feed');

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

    /* ================= HELPERS ================= */
    escapeHtml: function (str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    },

    normalizeArabic: function (text) {
        return String(text || '')
            .toLowerCase()
            .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
            .replace(/[أإآٱ]/g, 'ا')
            .replace(/ة/g, 'ه')
            .replace(/ى/g, 'ي')
            .trim();
    },

    isCameraCommand: function (text) {
        const norm = this.normalizeArabic(text).replace(/[.,!?؟،]/g, ' ');
        const padded = ' ' + norm + ' ';
        return (
            /(كاميرا|كاميره|كميرا|كميره|كمره|الكام|كاميرات)/.test(norm) ||
            /\s(صور|صورلي|صوري|التقط|لقطه)\s/.test(padded) ||
            /(شوف|وش|ايش|ايه|ماذا|اوصف|وصف|اشرح|اقرا).*(قدامي|امامي|حولي|المكان|المشهد|الورقه|النص|الكتاب)/.test(norm)
        );
    },

    getSupportedAudioMime: function () {
        if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) {
            return '';
        }
        const candidates = [
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/mp4',
            'audio/ogg;codecs=opus'
        ];
        for (let i = 0; i < candidates.length; i++) {
            if (MediaRecorder.isTypeSupported(candidates[i])) {
                return candidates[i];
            }
        }
        return '';
    },

    /* ================= VOICE STATE ================= */
    setVoiceState: function (state) {
        voiceState = state;
        if (!ui.blindStatus) return;

        const map = {
            idle: 'اضغط للتحدث...',
            preparing: 'جاري الاستعداد...',
            recording: '🎙️ أتكلم... (اضغط للإرسال)',
            thinking: '🤖 جاري التفكير... (اضغط للمقاطعة)',
            speaking: '🔊 جاري النطق... (اضغط للمقاطعة)'
        };
        ui.blindStatus.textContent = map[state] || '';
    },

    /* ================= MIC TAP (INTERRUPT / SEND / START) ================= */
    handleMicTap: function () {
        if (voiceState === 'recording') {
            this.stopRecording(false);
            return;
        }

        if (
            voiceState === 'thinking' ||
            voiceState === 'speaking' ||
            voiceState === 'preparing'
        ) {
            this.interruptVoice();
            this.startRecording();
            return;
        }

        this.startRecording();
    },

    interruptVoice: function () {
        this.voiceSessionId++;
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        clearTimeout(silenceTimer);
        silenceTimer = null;

        if (this.blindAbortController) {
            this.blindAbortController.abort();
            this.blindAbortController = null;
        }

        this.stopAllAudio();
        this.stopCamera();

        if (mediaRecorder) {
            mediaRecorder.onstop = null;
            if (mediaRecorder.state === 'recording') {
                try {
                    mediaRecorder.stop();
                } catch (e) {}
            }
        }

        if (recordingStream) {
            recordingStream.getTracks().forEach(function (t) {
                t.stop();
            });
            recordingStream = null;
        }

        if (audioContext && audioContext.state !== 'closed') {
            audioContext.close().catch(function () {});
        }
        audioContext = null;

        emptyTranscriptCount = 0;
        voiceState = 'idle';
        if (navigator.vibrate) {
            navigator.vibrate(40);
        }
    },

    stopCamera: function () {
        if (this.cameraStream) {
            this.cameraStream.getTracks().forEach(function (t) {
                t.stop();
            });
            this.cameraStream = null;
        }
        if (ui.video) {
            ui.video.srcObject = null;
            ui.video.classList.add('hidden');
        }
    },

    /* ================= CAMERA -> BACKEND /vision -> GROQ ================= */
    captureAndDescribe: async function (userQuestion, sessionId, historyBefore) {
        if (!ui.video) return;
        const safeHistory = Array.isArray(historyBefore) ? historyBefore : [];

        try {
            this.setVoiceState('thinking');

            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: 'environment' } }
                });
            } catch (camErr) {
                stream = await navigator.mediaDevices.getUserMedia({ video: true });
            }

            if (sessionId !== this.voiceSessionId) {
                stream.getTracks().forEach(function (t) {
                    t.stop();
                });
                return;
            }

            this.cameraStream = stream;
            ui.video.classList.remove('hidden');
            ui.video.srcObject = stream;
            await ui.video.play().catch(function () {});

            await new Promise(function (resolve) {
                if (ui.video.readyState >= 2 && ui.video.videoWidth > 0) {
                    return resolve();
                }
                const timer = setTimeout(resolve, 1800);
                ui.video.onloadedmetadata = function () {
                    clearTimeout(timer);
                    resolve();
                };
            });
            await new Promise(function (r) {
                setTimeout(r, 600);
            });

            if (sessionId !== this.voiceSessionId) {
                this.stopCamera();
                return;
            }

            const srcW = ui.video.videoWidth || 640;
            const srcH = ui.video.videoHeight || 480;
            const maxDim = 1024;
            const scale = Math.min(1, maxDim / Math.max(srcW, srcH));

            const canvas = document.createElement('canvas');
            canvas.width = Math.round(srcW * scale);
            canvas.height = Math.round(srcH * scale);
            canvas.getContext('2d').drawImage(ui.video, 0, 0, canvas.width, canvas.height);

            this.stopCamera();

            const imageData = canvas.toDataURL('image/jpeg', 0.75);

            this.playLocalAudio('/uploads/thinking.mp3');

            this.blindAbortController = new AbortController();
            const visionRes = await fetch('/vision', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: this.blindAbortController.signal,
                body: JSON.stringify({
                    imageData: imageData,
                    message: userQuestion || 'إيش موجود قدامي باختصار؟',
                    history: safeHistory,
                    mode: 'blind'
                })
            });

            if (sessionId !== this.voiceSessionId) return;

            const visionData = await visionRes.json().catch(function () {
                return {};
            });
            this.stopLocalAudio();

            if (!visionRes.ok || !visionData.ok || !visionData.reply) {
                console.error('Vision API Error:', visionData.error || visionRes.status);
                const errMsg = 'تعذّر تحليل الصورة حالياً من السيرفر.';
                this.append(errMsg, 'bot');
                await this.speak(errMsg, sessionId);
                if (sessionId === this.voiceSessionId) {
                    this.setVoiceState('idle');
                    const self = this;
                    this.restartTimer = setTimeout(function () {
                        if (sessionId === self.voiceSessionId && self.currentMode === 'blind') {
                            self.startRecording();
                        }
                    }, 800);
                }
                return;
            }

            const reply = visionData.reply;
            lastVisionContext = reply;
            this.append(reply, 'bot');

            await this.playLocalAudio('/uploads/speaking.mp3');
            if (sessionId !== this.voiceSessionId) return;

            await this.speak(reply, sessionId);
            if (sessionId !== this.voiceSessionId) return;

            this.setVoiceState('idle');
            const self = this;
            this.restartTimer = setTimeout(function () {
                if (sessionId === self.voiceSessionId && self.currentMode === 'blind') {
                    self.startRecording();
                }
            }, 600);
        } catch (err) {
            this.stopCamera();
            if (err && (err.name === 'AbortError' || sessionId !== this.voiceSessionId)) {
                return;
            }

            console.error('Camera Error:', err);
            this.stopLocalAudio();
            await this.speak('لم أتمكن من فتح الكاميرا، تأكد من إعطاء صلاحية الكاميرا.', sessionId);
            if (sessionId === this.voiceSessionId) {
                this.setVoiceState('idle');
                const self = this;
                this.restartTimer = setTimeout(function () {
                    if (sessionId === self.voiceSessionId && self.currentMode === 'blind') {
                        self.startRecording();
                    }
                }, 800);
            }
        }
    },

    /* ================= NAVIGATION (ORIGINAL SMOOTH ANIMATION) ================= */
    showVisionOptionsAnimated: function () {
        if (this._isGateAnimating) return;

        if (localStorage.getItem('basira_gate_seen')) {
            ui.gate.classList.add('hidden');
            ui.vision.classList.remove('hidden');
            return;
        }

        this._isGateAnimating = true;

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

        setTimeout(function () {
            visionContent.classList.add('center-screen');
        }, 100);

        let details = null;
        const self = this;

        setTimeout(function () {
            visionContent.classList.add('move-up');

            details = document.createElement('div');
            details.className = 'details-text';
            details.innerHTML =
                '<h3>منظومة بصيرة الذكية</h3>' +
                '<p>تكنولوجيا متقدمة لتحويل المشاهد البصرية إلى بيانات منطقية.</p>';

            ui.gate.appendChild(details);

            setTimeout(function () {
                if (details) details.classList.add('show');
            }, 100);
        }, 1400);

        setTimeout(function () {
            ui.gate.classList.add('collapse-up');

            setTimeout(function () {
                ui.gate.classList.add('hidden');
                ui.vision.classList.remove('hidden');

                vision.classList.remove('expand-x');
                blind.classList.remove('hide-side');

                visionContent.classList.remove('center-screen', 'move-up');
                blindContent.style.opacity = '1';

                if (details) details.remove();
                ui.gate.classList.remove('collapse-up');

                localStorage.setItem('basira_gate_seen', '1');
                self._isGateAnimating = false;
            }, 1000);
        }, 6500);
    },

    initVision: function (mode) {
        document.body.classList.remove('normal', 'low-vision', 'color-blind');
        document.body.classList.add(mode);
        localStorage.setItem('basira_vision_mode', mode);

        ui.vision.classList.add('hidden');
        ui.chat.classList.remove('hidden');
        this.currentMode = 'vision';

        this.stopAllAudio();
        this.scrollToBottom();
    },

    initBlind: async function () {
        if (this._isGateAnimating) return;
        this.interruptVoice();

        ui.gate.classList.add('hidden');
        ui.blind.classList.remove('hidden');
        this.currentMode = 'blind';

        let id = Object.keys(this.chats).find(function (c) {
            return c.startsWith('blind_');
        });
        if (!id) {
            id = 'blind_' + Date.now();
            this.chats[id] = { id: id, name: 'شات كفيف', messages: [] };
            ChatStore.save(this.chats);
        }
        this.loadChat(id);

        const sessionId = ++this.voiceSessionId;
        this.setVoiceState('preparing');

        await this.playLocalAudio('/uploads/listening.mp3');
        if (sessionId !== this.voiceSessionId) return;

        voiceState = 'idle';
        this.startRecording();
    },

    backToGate: function () {
        this.interruptVoice();

        if (this.currentMode === 'blind') {
            window.location.reload();
            return;
        }

        this.toggleSidebar(false);
        ui.chat.classList.add('hidden');
        ui.blind.classList.add('hidden');
        ui.vision.classList.add('hidden');
        ui.gate.classList.remove('hidden');

        const vision = document.querySelector('.vision-side');
        const blind = document.querySelector('.blind-side');
        const visionContent = vision ? vision.querySelector('.content-box') : null;
        const blindContent = blind ? blind.querySelector('.content-box') : null;

        if (vision) vision.classList.remove('expand-x');
        if (blind) blind.classList.remove('hide-side');
        if (visionContent) visionContent.classList.remove('center-screen', 'move-up');
        if (blindContent) blindContent.style.opacity = '1';

        const details = document.querySelector('.details-text');
        if (details) details.remove();
        ui.gate.classList.remove('collapse-up');

        this._isGateAnimating = false;
        voiceState = 'idle';
        this.currentMode = null;
    },

    /* ================= CHAT & IMAGES (100% BACKEND GROQ) ================= */
    handleSend: async function () {
        const text = ui.input ? ui.input.value.trim() : '';
        if ((!text && !selectedFile) || this.isSending) return;

        this.isSending = true;
        this.updateSendButton(true);

        if (ui.input) {
            ui.input.value = '';
            this.autoResize();
        }

        const activeMode = this.currentMode || 'vision';
        const historyBefore = this.chatHistory.slice();

        try {
            /* ===== 1. IMAGE FILE (COMPRESSED -> BACKEND /vision -> GROQ) ===== */
            if (selectedFile && selectedFile.type && selectedFile.type.startsWith('image/')) {
                const imageFile = selectedFile;
                const compressedBase64 = await this.compressImageFile(imageFile, 1280, 0.8);

                if (text) this.append(text, 'user');
                this.append(compressedBase64, 'user');
                this.clearFile();
                this.showTyping();

                this.abortController = new AbortController();
                const visionRes = await fetch('/vision', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: this.abortController.signal,
                    body: JSON.stringify({
                        imageData: compressedBase64,
                        message: text || 'إيش موجود في الصورة باختصار؟',
                        history: historyBefore,
                        mode: activeMode
                    })
                });

                const visionData = await visionRes.json().catch(function () {
                    return {};
                });
                this.hideTyping();

                if (!visionRes.ok || !visionData.ok) {
                    const errText = visionData.error || 'تعذّر تحليل الصورة من السيرفر.';
                    this.append('❌ ' + errText, 'bot');
                    return;
                }

                const reply = visionData.reply || 'لم أستطع وصف الصورة.';
                lastVisionContext = reply;
                this.append(reply, 'bot');

                if (activeMode === 'blind') {
                    await this.speak(reply);
                }
                return;
            }

            /* ===== 2. DOCUMENT / TEXT FILE (BACKEND /upload-file) ===== */
            let finalMessage = text;
            if (selectedFile) {
                const fileToUpload = selectedFile;
                this.clearFile();

                const userPreview = text
                    ? '📎 ' + fileToUpload.name + '\n' + text
                    : '📎 تحليل الملف: ' + fileToUpload.name;
                this.append(userPreview, 'user');
                this.showTyping();

                const formData = new FormData();
                formData.append('file', fileToUpload);

                const uploadRes = await fetch('/upload-file', {
                    method: 'POST',
                    body: formData
                });
                const uploadData = await uploadRes.json().catch(function () {
                    return {};
                });

                if (!uploadRes.ok || !uploadData.ok) {
                    this.hideTyping();
                    this.append('❌ ' + (uploadData.error || 'فشل قراءة الملف'), 'bot');
                    return;
                }

                const docPrompt = text || 'لخّص هذا الملف باختصار:';
                finalMessage =
                    docPrompt +
                    '\n\nمحتوى الملف (' +
                    fileToUpload.name +
                    '):\n' +
                    (uploadData.content || '');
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
                    history: historyBefore,
                    visionContext: lastVisionContext || null,
                    mode: activeMode
                })
            });

            const data = await res.json().catch(function () {
                return {};
            });
            const reply = data.reply || data.error || '❌ حدث خطأ غير متوقع.';

            this.hideTyping();
            this.append(reply, 'bot');

            if (activeMode === 'blind') {
                await this.speak(reply);
            }
        } catch (err) {
            this.hideTyping();
            if (err && err.name === 'AbortError') {
                this.append('⏹️ تم إيقاف الرد.', 'bot', false);
            } else {
                const msg = err && err.message ? err.message : 'خطأ في الاتصال';
                this.append('❌ تعذّر الاتصال بالسيرفر: ' + msg, 'bot', false);
            }
        } finally {
            this.isSending = false;
            this.abortController = null;
            this.updateSendButton(false);
        }
    },

    /* ================= SCROLL & APPEND ================= */
    scrollToBottom: function () {
        if (!ui.chatBody) return;
        requestAnimationFrame(function () {
            ui.chatBody.scrollTop = ui.chatBody.scrollHeight;
        });
    },

    append: function (text, role, save) {
        if (!ui.chatBody) return;
        const shouldSave = save !== false;

        const empty = ui.chatBody.querySelector('.empty-chat-placeholder');
        if (empty) empty.remove();

        const div = document.createElement('div');
        div.className = 'msg ' + role + '-msg';
        div.setAttribute('dir', 'auto');

        const isImage = typeof text === 'string' && text.startsWith('data:image');
        const self = this;

        if (isImage) {
            const img = document.createElement('img');
            img.src = text;
            img.alt = 'صورة مرفقة';
            img.onload = function () {
                self.scrollToBottom();
            };
            div.appendChild(img);
        } else {
            const safeText = this.escapeHtml(text)
                .replace(/\*\*(.+?)\*\*/g, function (_, inner) {
                    return '<strong>' + inner + '</strong>';
                })
                .replace(/\n/g, '<br>');
            div.innerHTML = safeText;
        }

        ui.chatBody.appendChild(div);
        this.scrollToBottom();

        if (!shouldSave || isImage) return;

        this.chatHistory.push({ role: role, content: text });

        const currentChat = this.chats[this.currentChatId];
        if (currentChat) {
            currentChat.messages = this.chatHistory;
            if (role === 'user' && currentChat.name === 'محادثة جديدة') {
                const cleanTitle = String(text).replace(/\s+/g, ' ').trim();
                currentChat.name =
                    cleanTitle.length > 28 ? cleanTitle.slice(0, 28) + '...' : cleanTitle;
            }
            ChatStore.save(this.chats);
            this.renderChatList();
        }
    },

    renderEmptyPlaceholder: function () {
        if (!ui.chatBody) return;
        ui.chatBody.innerHTML =
            '<div class="empty-chat-placeholder">' +
            '<i class="fas fa-comment-dots"></i>' +
            '<h3>مرحباً بك في بصيرة</h3>' +
            '<p>ابدأ المحادثة الآن أو ارفع صورة أو ملفاً لتحليله</p>' +
            '</div>';
    },

    /* ================= FILE & IMAGE COMPRESSION ================= */
    handleFileSelect: function (e) {
        selectedFile = e.target.files ? e.target.files[0] : null;
        if (!selectedFile || !ui.filePreview) return;

        const safeName = this.escapeHtml(selectedFile.name);
        ui.filePreview.innerHTML =
            '<div class="file-bubble">' +
            '<span><i class="fas fa-file"></i> ' + safeName + '</span>' +
            '<button type="button" onclick="app.clearFile()" aria-label="إزالة الملف">×</button>' +
            '</div>';
        ui.filePreview.classList.remove('hidden');
    },

    clearFile: function () {
        selectedFile = null;
        if (ui.filePreview) {
            ui.filePreview.innerHTML = '';
            ui.filePreview.classList.add('hidden');
        }
        if (ui.fileInput) {
            ui.fileInput.value = '';
        }
    },

    fileToBase64: function (file) {
        return new Promise(function (resolve, reject) {
            const reader = new FileReader();
            reader.onload = function () {
                resolve(reader.result);
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    },

    compressImageFile: async function (file, maxDim, quality) {
        const rawBase64 = await this.fileToBase64(file);
        return new Promise(function (resolve) {
            const img = new Image();
            img.onload = function () {
                try {
                    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(img.width * scale));
                    canvas.height = Math.max(1, Math.round(img.height * scale));
                    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                    resolve(canvas.toDataURL('image/jpeg', quality));
                } catch (e) {
                    resolve(rawBase64);
                }
            };
            img.onerror = function () {
                resolve(rawBase64);
            };
            img.src = rawBase64;
        });
    },

    /* ================= UI ================= */
    updateSendButton: function (thinking) {
        if (!ui.sendBtn) return;
        const self = this;
        if (thinking) {
            ui.sendBtn.innerHTML = '<i class="fas fa-stop"></i>';
            ui.sendBtn.onclick = function () {
                self.abortRequest();
            };
        } else {
            ui.sendBtn.innerHTML = '<i class="fas fa-paper-plane"></i>';
            ui.sendBtn.onclick = function () {
                self.handleSend();
            };
        }
    },

    stopLocalAudio: function () {
        if (this.localAudio) {
            this.localAudio.onended = null;
            this.localAudio.onerror = null;
            this.localAudio.pause();
            this.localAudio.currentTime = 0;
            this.localAudio = null;
        }
        if (this._resolveLocalAudio) {
            const done = this._resolveLocalAudio;
            this._resolveLocalAudio = null;
            done();
        }
    },

    stopAllAudio: function () {
        this.ttsCancelled = true;

        if (this.speakController) {
            this.speakController.abort();
            this.speakController = null;
        }

        this.stopLocalAudio();

        this.audioPlayer.onended = null;
        this.audioPlayer.onerror = null;
        this.audioPlayer.pause();
        this.audioPlayer.currentTime = 0;
        if (this._resolveAudio) {
            const done = this._resolveAudio;
            this._resolveAudio = null;
            done(false);
        }

        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel();
        }
        if (this._resolveSpeech) {
            const done = this._resolveSpeech;
            this._resolveSpeech = null;
            done();
        }
    },

    abortRequest: function () {
        if (this.abortController) {
            this.abortController.abort();
        }
        this.stopAllAudio();
    },

    autoResize: function () {
        if (!ui.input) return;
        ui.input.style.height = 'auto';
        ui.input.style.height = Math.min(ui.input.scrollHeight, 140) + 'px';
    },

    showTyping: function () {
        if (!ui.chatBody || document.getElementById('typing')) return;
        const div = document.createElement('div');
        div.id = 'typing';
        div.className = 'msg bot-msg typing';
        div.innerHTML = '<span></span><span></span><span></span>';
        ui.chatBody.appendChild(div);
        this.scrollToBottom();
    },

    hideTyping: function () {
        const el = document.getElementById('typing');
        if (el) el.remove();
    },

    changeVisionMode: function () {
        this.toggleSidebar(false);
        if (ui.vision) ui.vision.classList.remove('hidden');
    },

    /* ================= VOICE SYSTEM ================= */
    startRecording: async function () {
        if (voiceState !== 'idle') return;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;

        const sessionId = ++this.voiceSessionId;
        this.setVoiceState('preparing');

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

            if (sessionId !== this.voiceSessionId) {
                stream.getTracks().forEach(function (t) {
                    t.stop();
                });
                return;
            }

            recordingStream = stream;
            const mimeType = this.getSupportedAudioMime();
            mediaRecorder = mimeType
                ? new MediaRecorder(recordingStream, { mimeType: mimeType })
                : new MediaRecorder(recordingStream);
            audioChunks = [];

            mediaRecorder.ondataavailable = function (e) {
                if (e.data && e.data.size > 0) audioChunks.push(e.data);
            };
            mediaRecorder.start();

            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            audioContext = new AudioCtx();
            sourceNode = audioContext.createMediaStreamSource(recordingStream);
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 256;
            sourceNode.connect(analyser);

            const dataArray = new Uint8Array(analyser.frequencyBinCount);
            this.setVoiceState('recording');

            let hasStartedSpeaking = false;
            const self = this;

            const checkSilence = function () {
                if (voiceState !== 'recording' || sessionId !== self.voiceSessionId) return;

                analyser.getByteFrequencyData(dataArray);
                let sum = 0;
                for (let i = 0; i < dataArray.length; i++) {
                    sum += dataArray[i];
                }
                const volume = sum / dataArray.length;

                if (volume > silenceThreshold + 5) {
                    hasStartedSpeaking = true;
                }

                if (volume < silenceThreshold) {
                    const currentDelay = hasStartedSpeaking ? silenceDelay : 6000;
                    if (!silenceTimer) {
                        silenceTimer = setTimeout(function () {
                            self.stopRecording(!hasStartedSpeaking);
                        }, currentDelay);
                    }
                } else {
                    clearTimeout(silenceTimer);
                    silenceTimer = null;
                }

                if (
                    mediaRecorder &&
                    mediaRecorder.state === 'recording' &&
                    sessionId === self.voiceSessionId
                ) {
                    requestAnimationFrame(checkSilence);
                }
            };

            checkSilence();
        } catch (err) {
            console.error('Mic Error:', err);
            if (sessionId === this.voiceSessionId) {
                this.setVoiceState('idle');
            }
        }
    },

    stopRecording: async function (isAbsoluteSilence) {
        if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
        if (voiceState !== 'recording') return;

        const sessionId = this.voiceSessionId;
        this.setVoiceState('thinking');
        clearTimeout(silenceTimer);
        silenceTimer = null;

        if (isAbsoluteSilence) {
            mediaRecorder.onstop = null;
            mediaRecorder.stop();
            if (recordingStream) {
                recordingStream.getTracks().forEach(function (t) {
                    t.stop();
                });
                recordingStream = null;
            }
            if (audioContext && audioContext.state !== 'closed') {
                audioContext.close().catch(function () {});
            }

            if (ui.blindStatus) ui.blindStatus.textContent = 'لم يتم سماع شيء...';
            await this.playLocalAudio('/uploads/silence_exit.mp3');
            if (sessionId === this.voiceSessionId) {
                this.backToGate();
            }
            return;
        }

        const self = this;
        const recordedMime = mediaRecorder.mimeType || 'audio/webm';

        mediaRecorder.onstop = async function () {
            if (sessionId !== self.voiceSessionId) return;

            const ext = recordedMime.indexOf('mp4') !== -1
                ? 'mp4'
                : recordedMime.indexOf('ogg') !== -1
                    ? 'ogg'
                    : 'webm';
            const blob = new Blob(audioChunks, { type: recordedMime });
            const form = new FormData();
            form.append('audio', blob, 'voice.' + ext);

            self.blindAbortController = new AbortController();

            try {
                const res = await fetch('/transcribe', {
                    method: 'POST',
                    body: form,
                    signal: self.blindAbortController.signal
                });
                if (sessionId !== self.voiceSessionId) return;

                const data = await res.json().catch(function () {
                    return {};
                });

                const rawText = data.text || '';
                const cleanText = rawText.replace(/[.,!?؟،\s]/g, '');
                const hallucinations = [
                    'شكرا', 'شكرالك', 'شكرالكم', 'الىاللقاء',
                    'معالسلامة', 'ترجمة', 'مشاهدةممتعة', 'نانسيعجرم', 'عفوا', 'النهاية'
                ];

                const isHallucination =
                    !cleanText ||
                    hallucinations.some(function (h) {
                        return cleanText.indexOf(h) !== -1;
                    }) ||
                    cleanText.length <= 2;

                if (isHallucination) {
                    emptyTranscriptCount++;
                    if (emptyTranscriptCount < MAX_EMPTY_TRANSCRIPTS) {
                        if (ui.blindStatus) ui.blindStatus.textContent = 'لم أسمع بوضوح...';
                        await self.playLocalAudio('/uploads/repeat.mp3');
                        if (sessionId !== self.voiceSessionId) return;
                        voiceState = 'idle';
                        return self.startRecording();
                    }
                    emptyTranscriptCount = 0;
                    if (ui.blindStatus) ui.blindStatus.textContent = 'لم أتمكن من سماعك...';
                    await self.playLocalAudio('/uploads/silence_exit.mp3');
                    if (sessionId === self.voiceSessionId) {
                        self.backToGate();
                    }
                    return;
                }

                emptyTranscriptCount = 0;
                const userText = rawText.trim();
                const historyBefore = self.chatHistory.slice();
                self.append(userText, 'user');

                /* ================= CAMERA COMMAND ================= */
                if (self.isCameraCommand(userText)) {
                    await self.captureAndDescribe(userText, sessionId, historyBefore);
                    return;
                }

                if (ui.blindStatus) {
                    ui.blindStatus.textContent = 'جاري التفكير... (اضغط للمقاطعة)';
                }
                self.playLocalAudio('/uploads/thinking.mp3');

                const chatRes = await fetch('/chat', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: self.blindAbortController.signal,
                    body: JSON.stringify({
                        message: userText,
                        history: historyBefore,
                        visionContext: lastVisionContext || null,
                        mode: 'blind'
                    })
                });
                if (sessionId !== self.voiceSessionId) return;

                const chatData = await chatRes.json().catch(function () {
                    return {};
                });
                const reply = chatData.reply || 'حدث خطأ أثناء معالجة الرد.';
                self.append(reply, 'bot');

                self.stopLocalAudio();
                if (ui.blindStatus) {
                    ui.blindStatus.textContent = 'يتم النطق... (اضغط للمقاطعة)';
                }
                await self.playLocalAudio('/uploads/speaking.mp3');
                if (sessionId !== self.voiceSessionId) return;

                await self.speak(reply, sessionId);
                if (sessionId !== self.voiceSessionId) return;

                self.setVoiceState('idle');
                self.restartTimer = setTimeout(function () {
                    if (sessionId === self.voiceSessionId && self.currentMode === 'blind') {
                        self.startRecording();
                    }
                }, 600);
            } catch (err) {
                if (err && (err.name === 'AbortError' || sessionId !== self.voiceSessionId)) {
                    return;
                }

                console.error('Voice Loop Error:', err);
                self.setVoiceState('idle');
                self.restartTimer = setTimeout(function () {
                    if (sessionId === self.voiceSessionId && self.currentMode === 'blind') {
                        self.startRecording();
                    }
                }, 1500);
            } finally {
                if (sessionId === self.voiceSessionId) {
                    self.blindAbortController = null;
                }
            }
        };

        mediaRecorder.stop();
        if (recordingStream) {
            recordingStream.getTracks().forEach(function (t) {
                t.stop();
            });
            recordingStream = null;
        }
        if (audioContext && audioContext.state !== 'closed') {
            audioContext.close().catch(function () {});
        }
    },

    /* ================= TTS (GROQ TTS + BROWSER FALLBACK) ================= */
    cleanSpeechText: function (text) {
        return String(text || '')
            .replace(/[#*_~`>|]/g, '')
            .replace(/^\s*[-–—•]+\s+/gm, '')
            .replace(/\p{Extended_Pictographic}/gu, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 1200);
    },

    getArabicVoice: function () {
        if (!('speechSynthesis' in window)) return null;
        const voices = window.speechSynthesis.getVoices() || [];
        return (
            voices.find(function (v) {
                return v.lang && v.lang.toLowerCase() === 'ar-eg';
            }) ||
            voices.find(function (v) {
                return v.lang && v.lang.toLowerCase().startsWith('ar-');
            }) ||
            voices.find(function (v) {
                return v.lang && v.lang.toLowerCase() === 'ar';
            }) ||
            null
        );
    },

    speakWithBrowser: function (text, expectedSessionId) {
        const self = this;
        const isStale = function () {
            return (
                self.ttsCancelled ||
                (expectedSessionId !== null &&
                    expectedSessionId !== undefined &&
                    expectedSessionId !== self.voiceSessionId)
            );
        };

        if (!('speechSynthesis' in window) || isStale()) {
            return Promise.resolve();
        }

        const clean = this.cleanSpeechText(text);
        if (!clean) return Promise.resolve();

        return new Promise(function (resolve) {
            let done = false;
            const safetyMs = Math.min(60000, Math.max(6000, clean.length * 160));

            const finish = function () {
                if (done) return;
                done = true;
                clearTimeout(safetyTimer);
                if (self._resolveSpeech === finish) self._resolveSpeech = null;
                resolve();
            };

            const safetyTimer = setTimeout(finish, safetyMs);
            self._resolveSpeech = finish;

            try {
                window.speechSynthesis.cancel();
                const utter = new SpeechSynthesisUtterance(clean);
                const arabicVoice = self.getArabicVoice();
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
                if (window.speechSynthesis.resume) {
                    window.speechSynthesis.resume();
                }
            } catch (e) {
                finish();
            }
        });
    },

    speak: async function (text, expectedSessionId) {
        const clean = this.cleanSpeechText(text);
        if (!clean) return;

        const self = this;
        const isStale = function () {
            return (
                self.ttsCancelled ||
                (expectedSessionId !== null &&
                    expectedSessionId !== undefined &&
                    expectedSessionId !== self.voiceSessionId)
            );
        };

        this.ttsCancelled = false;
        this.setVoiceState('speaking');

        this.speakController = new AbortController();
        const timeoutId = setTimeout(function () {
            if (self.speakController) self.speakController.abort();
        }, 45000);

        try {
            const res = await fetch('/speak', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: this.speakController.signal,
                body: JSON.stringify({ text: clean })
            });

            clearTimeout(timeoutId);
            if (isStale()) return;

            if (res.ok) {
                const data = await res.json().catch(function () {
                    return {};
                });
                const file =
                    data.fileName ||
                    (data.audioUrl ? data.audioUrl.split('/').pop() : null);

                if (data.ok && file) {
                    const played = await new Promise(function (resolve) {
                        let finished = false;
                        const done = function (ok) {
                            if (finished) return;
                            finished = true;
                            self.audioPlayer.onended = null;
                            self.audioPlayer.onerror = null;
                            if (self._resolveAudio === done) self._resolveAudio = null;
                            resolve(ok);
                        };

                        self._resolveAudio = done;
                        self.audioPlayer.src = '/uploads/' + file;
                        self.audioPlayer.onended = function () {
                            done(true);
                        };
                        self.audioPlayer.onerror = function () {
                            done(false);
                        };
                        self.audioPlayer.play().catch(function () {
                            done(false);
                        });
                    });

                    if (played || isStale()) return;
                }
            } else {
                const errText = await res.text().catch(function () {
                    return '';
                });
                console.error('Groq TTS failed (' + res.status + '):', errText);
            }
        } catch (err) {
            clearTimeout(timeoutId);
            if (isStale()) return;
            console.error('Groq TTS request error, falling back to browser speech:', err.message);
        } finally {
            clearTimeout(timeoutId);
            this.speakController = null;
        }

        if (isStale()) return;
        await this.speakWithBrowser(clean, expectedSessionId);
    },

    /* ================= CLEAR HISTORY ================= */
    clearHistory: function () {
        if (!this.currentChatId) return;
        const self = this;

        const doDelete = function () {
            delete self.chats[self.currentChatId];
            ChatStore.save(self.chats);

            const remaining = Object.keys(self.chats);
            if (remaining.length === 0) {
                self.createNewChat();
            } else {
                self.loadChat(remaining[remaining.length - 1]);
            }

            self.toggleSidebar(false);
        };

        if (typeof Swal === 'undefined') {
            if (window.confirm('هل أنت متأكد من مسح المحادثة الحالية نهائياً؟')) {
                doDelete();
            }
            return;
        }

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
        }).then(function (result) {
            if (!result.isConfirmed) return;

            doDelete();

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
    toggleSidebar: function (show) {
        if (!ui.sidebar) return;
        if (show) {
            ui.sidebar.classList.remove('hidden');
            if (ui.sidebarBackdrop) ui.sidebarBackdrop.classList.remove('hidden');
        } else {
            ui.sidebar.classList.add('hidden');
            if (ui.sidebarBackdrop) ui.sidebarBackdrop.classList.add('hidden');
        }
    },

    /* ================= STORAGE ================= */
    createNewChat: function () {
        const id = 'chat_' + Date.now();
        this.chats[id] = { id: id, name: 'محادثة جديدة', messages: [] };
        ChatStore.save(this.chats);
        this.loadChat(id);
        this.toggleSidebar(false);
    },

    loadChat: function (id) {
        if (!this.chats[id]) return;

        this.currentChatId = id;
        ChatStore.setCurrent(id);
        this.chatHistory = this.chats[id].messages || [];

        if (this.chatHistory.length === 0) {
            this.renderEmptyPlaceholder();
        } else if (ui.chatBody) {
            ui.chatBody.innerHTML = '';
            const self = this;
            this.chatHistory.forEach(function (m) {
                self.append(m.content, m.role, false);
            });
            this.scrollToBottom();
        }

        this.renderChatList();
    },

    renderChatList: function () {
        if (!ui.chatList) return;
        ui.chatList.innerHTML = '';
        const self = this;

        Object.values(this.chats)
            .reverse()
            .forEach(function (chat) {
                const div = document.createElement('div');
                div.className = 'chat-item' + (chat.id === self.currentChatId ? ' active' : '');
                div.textContent = chat.name;
                div.onclick = function () {
                    self.loadChat(chat.id);
                    self.toggleSidebar(false);
                };
                ui.chatList.appendChild(div);
            });
    },

    playWelcome: function () {
        const isVisited = localStorage.getItem('basira_visited');
        this.audioPlayer.src = isVisited
            ? '/uploads/welcome-back.mp3'
            : '/uploads/welcome-first.mp3';
        this.audioPlayer.volume = 1;
        this.audioPlayer.play().catch(function () {});
        localStorage.setItem('basira_visited', '1');
    },

    playLocalAudio: function (url) {
        this.stopLocalAudio();
        const self = this;

        return new Promise(function (resolve) {
            let finished = false;
            const audio = new Audio(url);

            const done = function () {
                if (finished) return;
                finished = true;
                if (self._resolveLocalAudio === done) self._resolveLocalAudio = null;
                if (self.localAudio === audio) self.localAudio = null;
                resolve();
            };

            self.localAudio = audio;
            self._resolveLocalAudio = done;
            audio.onended = done;
            audio.onerror = done;
            audio.play().catch(done);
        });
    },

    bindEvents: function () {
        if (this._eventsBound) return;
        this._eventsBound = true;

        const self = this;
        const changeBtn = document.getElementById('change-vision-btn');
        if (changeBtn) {
            changeBtn.addEventListener('click', function () {
                self.changeVisionMode();
            });
        }

        if (ui.fileInput) {
            ui.fileInput.addEventListener('change', function (e) {
                self.handleFileSelect(e);
            });
        }

        if (ui.input) {
            ui.input.addEventListener('input', function () {
                self.autoResize();
            });
            ui.input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    self.handleSend();
                }
            });
        }
    }
};

document.addEventListener('DOMContentLoaded', function () {
    window.app.init();
});
