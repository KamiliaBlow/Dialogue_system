import debug, { debugGroup, debugGroupEnd } from './debug.js';
import { readPortrait, applyPortrait, watchFrame } from './portrait-frame.js';
import { prepareDialogue } from './pilot-tokens.js';
import { parseTypingText, punctuationDelay, expandProfile, speedAt } from './typing-text.js';
import { clickSound } from './ui-sound.js';

let games = null;
let API_URL = null;
let ASSETS_URL = null;
let dialoguesCache = {};
let assetPreloader = null;
let audioContext = null;
const audioBufferCache = new Map();

function getAudioContext() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioContext.state === 'suspended') {
        audioContext.resume();
    }
    return audioContext;
}

async function loadAudioBuffer(url) {
    if (audioBufferCache.has(url)) {
        return audioBufferCache.get(url);
    }
    
    try {
        const ctx = getAudioContext();
        const response = await fetch(url);
        if (!response.ok) return null;
        const arrayBuffer = await response.arrayBuffer();
        const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
        audioBufferCache.set(url, audioBuffer);
        return audioBuffer;
    } catch (e) {
        debug('Failed to load audio buffer:', url, e);
        return null;
    }
}

function playBeep(audioBuffer, volume, playbackRate) {
    if (!audioBuffer) return;
    try {
        const ctx = getAudioContext();
        const source = ctx.createBufferSource();
        const gainNode = ctx.createGain();
        
        source.buffer = audioBuffer;
        source.playbackRate.value = playbackRate;
        gainNode.gain.value = volume;
        
        source.connect(gainNode);
        gainNode.connect(ctx.destination);
        
        source.start(0);
    } catch (e) {
        debug('playBeep error:', e);
    }
}

async function loadConfig() {
    try {
        const appConfigModule = await import('./config.js');
        API_URL = appConfigModule.default.API_URL;
        ASSETS_URL = appConfigModule.default.ASSETS_URL;
        
        const preloaderModule = await import('./asset-preloader.js');
        assetPreloader = preloaderModule.default;
        assetPreloader.setUrlTransformer(getAssetUrl);
        
        const response = await fetch(`${API_URL}/frequencies`, {
            credentials: 'include'
        });
        
        const data = await response.json();
        const frequencies = data.frequencies || [];
        
        games = {
            customGame: {
                frequencies: frequencies,
                dialogues: {}
            }
        };
        
        debug('Config loaded from API');
        debug('Available frequencies:', frequencies);
        
    } catch (error) {
        console.error('Failed to load config from API:', error);
        throw new Error(`Не удалось подключиться к API (${API_URL || 'адрес не задан'}). Запустите Node.js-сервер и проверьте доступность порта 3000.`);
    }
}

function getAssetUrl(path) {
    if (!path) return '';
    if (path.startsWith('http://') || path.startsWith('https://')) return path;
    
    if (!ASSETS_URL || ASSETS_URL.includes('DOMENHERE') || ASSETS_URL.includes('REPLACEME') || ASSETS_URL.includes('localhost')) {
        return path;
    }
    
    if (path.startsWith('/assets/')) return ASSETS_URL.replace('/assets', '') + path;
    if (path.startsWith('assets/')) return ASSETS_URL + path.replace('assets/', '/');
    return path;
}

async function loadTheme() {
    try {
        const response = await fetch(`${API_URL}/user-settings`, { credentials: 'include' });
        const data = await response.json();
        const theme = ['yellow', 'green', 'ktb', 'horus', 'ssc', 'ha'].includes(data.theme) ? data.theme : 'yellow';
        state.theme = theme;
        try { localStorage.setItem('userTheme', theme); } catch (e) {}
        document.body.classList.remove('theme-yellow', 'theme-green', 'theme-ktb', 'theme-horus', 'theme-ssc', 'theme-ha');
        document.body.classList.add(`theme-${theme}`);
    } catch (e) {
        console.warn('Failed to load theme:', e);
    }
}

async function loadActiveProfile() {
    try {
        const response = await fetch(`${API_URL}/pilot-profiles/active`, { credentials: 'include' });
        if (!response.ok) return;
        const data = await response.json();
        state.pilotProfile = window.BootScenarios.normalizeProfile(data.profile);
        // Вид темы КТБ: благородный для Кавалера в Доме, неблагородный для Лансера и изгнанника.
        window.KtbHouses?.apply(state.pilotProfile);
    } catch (e) {
        console.warn('Failed to load active pilot profile:', e);
    }
}

// Загрузка конкретного диалога из БД
async function loadDialogueFromDB(frequency) {
    if (!frequency) {
        return null;
    }
    
    if (dialoguesCache[frequency]) {
        debug(`Dialogue ${frequency} loaded from cache`);
        return dialoguesCache[frequency];
    }
    
    try {
        debug(`Loading dialogue ${frequency} from API...`);
        const response = await fetch(`${API_URL}/dialogue/${frequency}`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            if (response.status === 401 && window.KtbDrama?.showHttpError(response.status, state.pilotProfile)) {
                setTimeout(() => { window.location.href = 'login.html'; }, 4000);
            } else if (response.status >= 500) {
                window.KtbDrama?.showHttpError(response.status, state.pilotProfile);
            }
            return null;
        }
        
        const data = await response.json();
        debug(`Dialogue ${frequency} loaded from DB`);
        
        let dialogue = {
            characters: data.characters || [],
            allowedUsers: data.allowedUsers || [-1],
            conversations: data.conversations || [],
            isActive: data.isActive !== false,
            maxRepeats: data.maxRepeats !== undefined ? data.maxRepeats : 1
        };

        // Копируем ветки из ответа сервера (сервер отправляет их как свойства объекта, не как branches)
        Object.keys(data).forEach(key => {
            if (key !== 'characters' && key !== 'allowedUsers' && key !== 'conversations' && 
                key !== 'isActive' && key !== 'maxRepeats' && typeof data[key] === 'object') {
                dialogue[key] = data[key];
            }
        });
        
        // Реплики под активного пилота: вариант по сословию (Кавалер / Лансер) и метки
        // <Name>, <FullName>, <Title>, <House> (scripts/pilot-tokens.js). Делается до печати
        // по буквам и до предзагрузки, поэтому длина печати и озвучка — от итоговой реплики.
        dialogue = prepareDialogue(dialogue, state.pilotProfile);

        dialoguesCache[frequency] = dialogue;
        debug(`Processed dialogue for ${frequency}:`, dialogue);
        
        if (assetPreloader) {
            debug(`Preloading assets for dialogue ${frequency}...`);
            await assetPreloader.preloadDialogueAssets(dialogue);
            debug(`Assets preloaded for dialogue ${frequency}:`, assetPreloader.getCacheStats());
        }
        
        return dialogue;
        
    } catch (error) {
        console.error('Error loading dialogue:', error);
        return null;
    }
}

// Состояние приложения
const state = {
    currentGame: 'customGame',
    freqCount: 0,
    count: 0,
    originalCount: 0,
    isTransmissionEnded: false,
    isOnLastLine: false,
    hasStartedDialog: false,
    currentDialogue: null,
    initialDialogue: null,
    currentChoiceId: null,
    userChoices: {},
    userName: '',
    typingTimeout: null,
    justMadeChoice: false,
    repeatCount: {},
    currentVoiceline: null,
    // Ссылка на skipTyping текущей реплики — по ней кнопка «пропустить строку»
    // мгновенно завершает печать/озвучку (сам skipTyping замкнут внутри typeText).
    skipCurrentTyping: null,
    lastPortrait: {
        window1: null,
        window2: null
    },
    autoPlayMusic: true,
    skipBoot: false,
    theme: 'yellow',
    pilotProfile: window.BootScenarios.normalizeProfile(null)
};

/**
 * Инициализация страницы
 */
async function initializePage() {
    try {
        // Загружаем конфигурацию
        await loadConfig();
        
        if (!games || !games.customGame) {
            throw new Error('Конфигурация не загружена');
        }
        
        // Загружаем тему
        await loadTheme();
        
        // Сбрасываем freqCount на 0 при инициализации
        state.freqCount = 0;
        
        debug('Конфигурация загружена:', games);
        debug('Доступные частоты:', games.customGame.frequencies);
        
        // Проверка авторизации
        const authResponse = await fetch(`${API_URL}/check-auth`, {
            credentials: 'include'
        });
        
        const authData = await authResponse.json();
        
        if (!authData.isAuthenticated) {
            window.location.href = 'login.html';
            return;
        }
        
        state.userName = authData.username;
        state.userId = authData.userId;
        debug(`Пользователь аутентифицирован: ${state.userName} (ID: ${state.userId})`);

        // Профиль определяет обращение и лорные реакции КТБ.
        await loadActiveProfile();
        
        // Загружаем счетчики повторных прослушиваний ПОСЛЕ получения username
        await loadRepeatCounts();
        
		// Загрузка доступных частот для пользователя
        await loadAvailableFrequencies();
		
        // Установка начальной частоты
        updateFrequencyDisplay();

        // Метки непрослушанных передач у частоты
        await refreshUnread();
        
        // Загрузка выборов пользователя
        await loadUserChoices();
        
        // Загрузка настроек пользователя
        await loadUserSettings();
        
        // Инициализация текущей частоты
        await initializeTransmission();
    } catch (error) {
        console.error('Ошибка при инициализации страницы:', error);
        initializeTransmission();
    }
}

/**
 * Загрузка доступных частот для пользователя
 */
async function loadAvailableFrequencies() {
    // Проверяем, что конфигурация загружена
    if (!games || !games[state.currentGame]) {
        state.availableFrequencies = [];
        return;
    }
    
    try {
        const response = await fetch(`${API_URL}/available-frequencies`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            checkLocalDialogueAccess();
            return;
        }
        
        const data = await response.json();
        state.availableFrequencies = data.availableFrequencies || [];
        
        debug("Доступные частоты для пользователя:", state.availableFrequencies);
        
        checkLocalDialogueAccess();
        
    } catch (error) {
        state.availableFrequencies = [...games[state.currentGame]['frequencies']];
    }
}

/**
 * Проверка доступа к диалогам локально (если API недоступно)
 */
function checkLocalDialogueAccess() {
    // Проверяем, что конфигурация загружена
    if (!games || !games[state.currentGame]) {
        return;
    }
    
    // Получаем текущую игру и диалоги
    const game = games[state.currentGame];
    const allFrequencies = game['frequencies'];
    
    // Если еще не установлен массив доступных частот, инициализируем его
    if (!state.availableFrequencies) {
        state.availableFrequencies = [];
    }
    
    // Проверяем каждую частоту
    allFrequencies.forEach(frequency => {
        if (state.availableFrequencies.includes(frequency)) {
            // Уже добавлена через API, пропускаем
            return;
        }
        
        const dialogue = game['dialogues'][frequency];
        if (!dialogue) return;
        
        // Проверяем настройки доступа
        const allowedUsers = dialogue.allowedUsers || [-1]; // По умолчанию доступно всем
        
        // Если диалог доступен всем или текущему пользователю
        if (allowedUsers.includes(-1) || allowedUsers.includes(state.userId)) {
            state.availableFrequencies.push(frequency);
        }
    });
    
    debug("Доступные частоты после локальной проверки:", state.availableFrequencies);
}

/**
 * Проверка доступа к частоте
 * @param {string} frequency - Частота для проверки
 * @returns {boolean} - Доступна ли частота
 */
function hasAccessToFrequency(frequency) {
    if (!state.availableFrequencies || state.availableFrequencies.length === 0) {
        return true;
    }
    
    return state.availableFrequencies.includes(frequency);
}

/**
 * Загрузка выборов пользователя
 */
async function loadUserChoices() {
    try {
        const progressResponse = await fetch(`${API_URL}/dialogue-progress`, {
            credentials: 'include'
        });
        
        if (!progressResponse.ok) {
            return;
        }
        
        const progressData = await progressResponse.json();
        let allFrequencies = (progressData.progress || []).map(p => p.frequency);
        
        // Добавляем текущую частоту, если её нет в списке
        const currentFrequency = getCurrentFrequency();
        if (currentFrequency && !allFrequencies.includes(currentFrequency)) {
            allFrequencies.push(currentFrequency);
        }
        
        // Фильтруем пустые значения
        allFrequencies = allFrequencies.filter(f => f);
        
        debug("Загружаем выборы для частот:", allFrequencies);
        
        // Загружаем выборы для всех частот
        for (const frequency of allFrequencies) {
            const choicesResponse = await fetch(`${API_URL}/user-choices/${frequency}`, {
                credentials: 'include'
            });
            
            if (choicesResponse.ok) {
                const choicesData = await choicesResponse.json();
                state.userChoices[frequency] = choicesData.choices || [];
                debug(`Загружены выборы для частоты ${frequency}:`, state.userChoices[frequency]);
            }
        }
    } catch (error) {
        // Молча обрабатываем ошибку
    }
}

async function loadUserSettings() {
    try {
        const response = await fetch(`${API_URL}/user-settings`, {
            credentials: 'include'
        });

        if (!response.ok) {
            const saved = localStorage.getItem('autoPlayMusic');
            if (saved !== null) {
                state.autoPlayMusic = saved === '1';
            }
            const savedSkipBoot = localStorage.getItem('skipBoot');
            if (savedSkipBoot !== null) {
                state.skipBoot = savedSkipBoot === '1';
            }
            return;
        }

        const data = await response.json();
        state.autoPlayMusic = data.auto_play_music !== 0;
        state.skipBoot = data.skip_boot === 1 || data.skip_boot === '1';
        localStorage.setItem('autoPlayMusic', state.autoPlayMusic ? '1' : '0');
        localStorage.setItem('skipBoot', state.skipBoot ? '1' : '0');
    } catch (error) {
        const saved = localStorage.getItem('autoPlayMusic');
        if (saved !== null) {
            state.autoPlayMusic = saved === '1';
        }
        const savedSkipBoot = localStorage.getItem('skipBoot');
        if (savedSkipBoot !== null) {
            state.skipBoot = savedSkipBoot === '1';
        }
    }
}

async function saveUserSettings() {
    localStorage.setItem('autoPlayMusic', state.autoPlayMusic ? '1' : '0');
    localStorage.setItem('skipBoot', state.skipBoot ? '1' : '0');

    try {
        const response = await fetch(`${API_URL}/user-settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
                auto_play_music: state.autoPlayMusic ? 1 : 0,
                skip_boot: state.skipBoot ? 1 : 0
            })
        });
        
        if (!response.ok) {
            return;
        }
        
        const data = await response.json();
    } catch (error) {
        // localStorage уже сохранен выше
    }
}

/**
 * Получить текущую частоту
 */
function getCurrentFrequency() {
    // Проверяем, загружена ли конфигурация
    if (!games || !games[state.currentGame] || !games[state.currentGame]['frequencies']) {
        return null;
    }
    
    const frequencies = games[state.currentGame]['frequencies'];
    
    // Если массив пустой
    if (!frequencies || frequencies.length === 0) {
        return null;
    }
    
    // Проверяем, существует ли частота по текущему индексу
    if (state.freqCount >= 0 && state.freqCount < frequencies.length) {
        return frequencies[state.freqCount];
    }
    
    // Если индекс некорректный, возвращаем первую доступную частоту
    state.freqCount = 0;
    return frequencies[0];
}

/**
 * Обновление отображения частоты
 */
function updateFrequencyDisplay() {
    $('.freq').text(getCurrentFrequency());
    renderUnreadMarks();
}

/**
 * Метки непрослушанных передач. Передача новая, пока частота доступна игроку, а диалог на ней
 * не дослушан до конца (нет completed в dialogue_progress). Если мастер сбросит прогресс игрока,
 * передача снова станет новой. Рядом с частотой мерцает метка, а на стрелке в сторону ближайшей
 * новой частоты — тусклая точка, чтобы её было легко найти.
 */
async function refreshUnread() {
    try {
        const response = await fetch(`${API_URL}/dialogue-progress`, { credentials: 'include' });
        if (!response.ok) return;
        const done = new Set(((await response.json()).progress || []).filter(p => p.completed).map(p => p.frequency));
        const all = (games && games[state.currentGame] && games[state.currentGame].frequencies) || [];
        state.unread = new Set(all.filter(f => hasAccessToFrequency(f) && !done.has(f)));
    } catch (error) {
        debug('Метки непрослушанных частот не загрузились:', error);
    }
    renderUnreadMarks();
}

function renderUnreadMarks() {
    const all = (games && games[state.currentGame] && games[state.currentGame].frequencies) || [];
    const unread = state.unread || new Set();
    const current = getCurrentFrequency();
    $('#freq-con').each(function () {
        let mark = this.querySelector('.unread-mark');
        if (!mark) {
            mark = document.createElement('i');
            mark.className = 'unread-mark freq-mark';
            mark.title = 'Новая передача — ещё не прослушана';
            this.appendChild(mark);
        }
        mark.hidden = !unread.has(current);
    });
    // Ближайшая новая частота (список частот закольцован): в какую сторону до неё короче.
    let side = null;
    const n = all.length, i0 = all.indexOf(current);
    if (n > 1 && i0 >= 0) {
        for (let d = 1; d <= Math.floor(n / 2) && !side; d++) {
            if (unread.has(all[(i0 + d) % n])) side = 'right';
            else if (unread.has(all[(i0 - d + n) % n])) side = 'left';
        }
    }
    $('#left, #left_2').toggleClass('has-new', side === 'left');
    $('#right, #right_2').toggleClass('has-new', side === 'right');
}

/**
 * Инициализация передачи
 */
async function initializeTransmission() {
    // Проверяем, что конфигурация загружена
    if (!games || !games[state.currentGame]) {
        $('#text').text('*ОШИБКА КОНФИГУРАЦИИ*');
        $('#c-char').text('СИСТЕМА:');
        $('#start-transmission, #repeat-transmission').addClass('hidden');
        return;
    }
    
    const currentFrequency = getCurrentFrequency();
    
    // Если частоты не определены (пустая база данных)
    if (!currentFrequency) {
        $('#text').text('*НЕТ СВЯЗИ*');
        $('#c-char').text('');
        $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
        $('.overlay').css('opacity', '0.3'); setSpeaking(0);
        $('#start-transmission, #repeat-transmission').addClass('hidden');
        return;
    }
    
    debug(`Инициализация передачи для частоты ${currentFrequency}`);
    
    // Проверяем доступ к текущей частоте
    if (!hasAccessToFrequency(currentFrequency)) {
        debug(`У пользователя нет доступа к частоте ${currentFrequency}, отображаем сообщение о блокировке`);
        $('#text').text('*ДОСТУП ЗАПРЕЩЕН*');
        $('#c-char').text('СИСТЕМА:');
        $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
        $('.overlay').css('opacity', '0.3'); setSpeaking(0);
        $('#start-transmission, #repeat-transmission').addClass('hidden');
        return;
    }
    
    // Скрываем кнопку повтора по умолчанию при инициализации
    $('#repeat-transmission').addClass('hidden');
    
    // Проверяем счетчик прослушиваний
    const repeatCount = state.repeatCount[currentFrequency] || 0;
    
    // Установка статических изображений для персонажей
    $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
    
    // Загрузка диалога - сначала из БД, потом fallback на Config.js
    state.currentDialogue = await loadDialogueFromDB(currentFrequency);
    
    if (!state.currentDialogue && games[state.currentGame] && games[state.currentGame]['dialogues']) {
        state.currentDialogue = games[state.currentGame]['dialogues'][currentFrequency];
    }
    
    if (!state.currentDialogue) {
        $('#text').text('*НЕТ СВЯЗИ*');
        $('#c-char').text('');
        $('#start-transmission, #repeat-transmission').addClass('hidden');
        return;
    }
    
    // Сбрасываем флаг последней строки при инициализации
    state.isOnLastLine = false;
    
    try {
        const response = await fetch(`${API_URL}/dialogue-progress`, {
            credentials: 'include'
        });
        
        if (response.ok) {
            const data = await response.json();
            const dialogueProgress = (data.progress || []).find(p => p.frequency === currentFrequency);
            
            if (dialogueProgress) {
                debug(`Найден прогресс для частоты ${currentFrequency}:`, dialogueProgress);
                
                let savedCount = parseInt(dialogueProgress.lastLine || dialogueProgress.progress || 0);
                let originalSavedCount = savedCount;
                debug(`Восстановлена позиция диалога: ${savedCount}`);
                
                // Проверяем, есть ли сохраненные выборы для этой частоты
                const userChoicesForFreq = state.userChoices[currentFrequency] || [];
                const hasSavedChoices = userChoicesForFreq.length > 0;
                
                // Проверяем, не выходит ли позиция за пределы массива
                if (savedCount >= state.currentDialogue.conversations.length) {
                    debug(`Сохраненная позиция ${savedCount} выходит за пределы диалога длиной ${state.currentDialogue.conversations.length}`);
                    
                    if (dialogueProgress.completed) {
                        // Если диалог был завершен, сбрасываем позицию на начало
                        savedCount = 0;
                        state.hasStartedDialog = false;
                        state.originalCount = 0;
                        debug('Диалог был завершен, сбрасываем позицию на 0');
                    } else if (hasSavedChoices) {
                        // Если есть сохраненные выборы, но прогресс превышает длину - 
                        // показываем как "передача прервана" с возможностью продолжить (повторить)
                        savedCount = 0;
                        state.hasStartedDialog = true; // Показываем что диалог был начат!
                        state.originalCount = 1; // > 0 чтобы показать "Продолжить"
                        debug('Есть выборы - показываем Продолжить передачу');
                    } else {
                        savedCount = state.currentDialogue.conversations.length - 1;
                        state.hasStartedDialog = true;
                        state.originalCount = savedCount;
                        debug(`Корректируем позицию на ${savedCount}`);
                    }
                } else if (savedCount > 0 || dialogueProgress.progress > 0 || hasSavedChoices) {
                    // Если есть прогресс или выборы, значит диалог уже начат
                    state.hasStartedDialog = true;
                    state.originalCount = originalSavedCount;
                } else {
                    state.hasStartedDialog = false;
                    state.originalCount = 0;
                }
				
				// ВАЖНОЕ ИЗМЕНЕНИЕ: Если диалог не завершен, вычитаем 1 из savedCount, 
				// чтобы при возобновлении показать строку, на которой остановились
				// НО только если у нас нет сохраненных выборов (иначе мы уже прошли диалог)
				const hasChoicesSaved = (state.userChoices[currentFrequency] || []).length > 0;
				if (!dialogueProgress.completed && savedCount > 0 && !hasChoicesSaved) {
					savedCount--;
					debug(`Декрементируем позицию для повторного показа текущей строки: ${savedCount}`);
				}
				
				state.count = savedCount;
				
				if (dialogueProgress.completed) {
					// Если диалог уже завершен, показываем соответствующее состояние
					// и учитываем счетчик повторных прослушиваний
					showCompletedDialogueState();
				} else {
					// Если диалог не завершен, показываем соответствующую кнопку для продолжения
					// Логика: если диалог был начат (hasStartedDialog=true) И оригинальная позиция > 0
					// то показываем "Продолжить передачу"
					debug(`Определение кнопки: hasStartedDialog=${state.hasStartedDialog}, originalCount=${state.originalCount}, count=${state.count}`);
					
					if (state.hasStartedDialog && state.originalCount > 0) {
						// Диалог был начат и имеет прогресс > 0 - показываем Продолжить
						$('#text').text('*ПЕРЕДАЧА ПРЕРВАНА*');
						$('#c-char').text('');
						$('#start-transmission').removeClass('hidden');
						$('#start-transmission').find('.start-link').text('Продолжить передачу');
					} else if (state.currentDialogue.conversations.length > 1 && state.originalCount >= state.currentDialogue.conversations.length - 1) {
						$('#text').text('*ПОСЛЕДНЯЯ СТРОКА ДИАЛОГА*');
						$('#c-char').text('');
						state.isOnLastLine = true;
						
						$('#start-transmission').removeClass('hidden');
						$('#start-transmission').find('.start-link').text('Показать последнюю строку');
					} else {
						// Диалог еще не начат - показываем Начать
						$('#text').text('');
						$('#c-char').text('');
						$('#start-transmission').removeClass('hidden');
						$('#start-transmission').find('.start-link').text('Начать передачу');
					}
					// Всегда скрываем кнопку повтора, если диалог не завершен
					$('#repeat-transmission').addClass('hidden');
				}
			} else {
				debug(`Прогресс для частоты ${currentFrequency} не найден, начинаем с начала`);
				state.count = 0;
				state.originalCount = 0;
				state.isTransmissionEnded = false;
				state.isOnLastLine = false;
				state.hasStartedDialog = false;
				// Если диалог еще не начат, всегда скрываем кнопку повтора
				$('#repeat-transmission').addClass('hidden');
				showStartButton();
			}
		} else {
			throw new Error('Ошибка при получении прогресса диалогов');
		}
	} catch (error) {
		console.error('Ошибка при проверке статуса диалога:', error);
		state.count = 0;
		state.originalCount = 0;
		state.isTransmissionEnded = false;
		state.isOnLastLine = false;
		state.hasStartedDialog = false;
		// При ошибке тоже скрываем кнопку повтора
		$('#repeat-transmission').addClass('hidden');
		showStartButton();
	}

	setTimeout(logDialogueState, 100);
}

/**
 * Показать состояние завершенного диалога
 */
function showCompletedDialogueState() {
    const currentFrequency = getCurrentFrequency();
    const repeatCount = state.repeatCount[currentFrequency] || 0;
    const maxRepeats = state.currentDialogue?.maxRepeats || 1;
        
    $('#text').text('*ДИАЛОГ ЗАВЕРШЕН*');
    $('#c-char').text('');
    $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
    $('.overlay').css('opacity', '0.3'); setSpeaking(0);
    $('#start-transmission').addClass('hidden');
    $('#repeat-transmission').addClass('hidden');
    $('#skip-line').addClass('hidden');

    const canRepeat = maxRepeats === -1 || repeatCount < maxRepeats;
    
    if (canRepeat) {
        // Можно повторять - показываем кнопку повтора
        $('#repeat-transmission').removeClass('hidden');
        debug(`Диалог на частоте ${currentFrequency} - повторений: ${repeatCount}/${maxRepeats === -1 ? '∞' : maxRepeats}, показываем кнопку повтора`);
    } else if (maxRepeats === -1) {
        // Бесконечный режим - показываем кнопку повтора
        $('#repeat-transmission').removeClass('hidden');
    } else {
        // Лимит исчерпан - не показываем никакую кнопку
        debug(`Диалог на частоте ${currentFrequency} - повторений: ${repeatCount}/${maxRepeats}, лимит исчерпан, кнопки скрыты`);
    }
    
    state.isTransmissionEnded = true;
}

/**
 * Показать кнопку начала передачи
 */
function showStartButton() {
    $('#text').text('');
    $('#c-char').text('');
    // Всегда скрываем кнопку повтора при отображении кнопки начала передачи
    $('#repeat-transmission').addClass('hidden');
    $('#start-transmission').removeClass('hidden');
    $('#start-transmission').find('.start-link').text('Прослушать передачу');
}

/**
 * Текущий диалог
 * @param {boolean} resetCount - Сбросить счетчик
 */
function currentConversation(resetCount = false) {
    const currentFrequency = getCurrentFrequency();
    
    // Если resetCount равно true, начинаем диалог сначала
    if (resetCount) {
        state.count = 0;
        state.originalCount = 0;
        state.isTransmissionEnded = false;
        state.isOnLastLine = false;
        state.hasStartedDialog = true;
    }
    
    // Проверяем, загружен ли диалог
    if (!state.currentDialogue) {
        state.currentDialogue = games[state.currentGame]['dialogues'][currentFrequency];
        if (!state.currentDialogue) {
            console.error(`Диалог для частоты ${currentFrequency} не найден`);
            return;
        }
    }
    
    // Скрываем кнопку "Прослушать передачу"
    $('#start-transmission').addClass('hidden');
    
    // Устанавливаем изображения персонажей
    initializeCharacterPortraits();
    
    debug(`Начинаем диалог для частоты ${currentFrequency} с позиции ${state.count}`);
    
    // Очищаем текст перед началом
    $('#text').text('');
    $('#c-char').text('');
    
    // Устанавливаем флаг незавершенного диалога
    state.isTransmissionEnded = false;
    state.isOnLastLine = false;
    
    // Запускаем следующую строку диалога
    showNextLine();
    
    // Сохраняем прогресс сразу при начале просмотра строки
    saveDialogueProgress(currentFrequency, false);
}

/**
 * Показать следующую строку диалога
 */
function showNextLine() {
    debug(`showNextLine вызвана с count=${state.count}, isTransmissionEnded=${state.isTransmissionEnded}`);
    
    if (state.isTransmissionEnded) {
        debug('Передача уже завершена, ничего не делаем');
        return;
    }
    
    if (!state.currentDialogue) {
        console.warn('Текущий диалог не загружен, ничего не делаем');
        return;
    }
    
    if (state.count < 0) {
        console.warn(`Отрицательное значение count (${state.count}), устанавливаем в 0`);
        state.count = 0;
    }
    
    // ВАЖНОЕ ИЗМЕНЕНИЕ: Не завершаем диалог автоматически при достижении последней строки
    // Вместо этого просто проверяем, что мы не вышли за пределы массива
    if (state.count >= state.currentDialogue.conversations.length) {
        debug(`Count (${state.count}) превышает длину диалога (${state.currentDialogue.conversations.length}), корректируем`);
        state.count = state.currentDialogue.conversations.length - 1;
        return;
    }
    
    // Получаем текущую строку диалога
    let conversation = state.currentDialogue.conversations[state.count];
    debug(`Текущая строка диалога (${state.count}):`, conversation);
    
    // Обработка ветвления диалога
    if (conversation && typeof conversation === 'object' && conversation.choice && !conversation.hasChoice) {
        handleBranchingDialog(conversation);
        return;
    }
    
    // Очищаем текст перед началом анимации
    $('#text').text('');
    
    // Обработка диалога с выбором (новый формат)
    if (conversation && typeof conversation === 'object' && !Array.isArray(conversation) && conversation.hasChoice) {
        handleChoiceDialog(conversation);
        return;
    }
    
    // Обработка диалога с выбором (старый формат)
    if (conversation && Array.isArray(conversation) && conversation.length > 3 && conversation[4] && conversation[4].hasChoice) {
        handleOldFormatChoiceDialog(conversation);
        return;
    }
    
    // Простая строка диалога (без выбора)
    if (conversation) {
        handleSimpleDialog(conversation);
    } else {
        // Если строк больше нет, завершаем диалог
        endTransmission();
    }
}

/**
 * Обработка ветвления диалога
 * @param {Object} conversation - Текущая строка диалога
 */
function handleBranchingDialog(conversation) {
    debug("Обработка ветвления диалога", conversation);
    
    const frequency = getCurrentFrequency();
    const userChoicesForFreq = state.userChoices[frequency] || [];
    
    //choiceId может быть в conversation.choiceId (старый формат) или conversation.choice.choiceId (новый)
    const choiceId = conversation.choice?.choiceId || conversation.choiceId;
    
    // Ищем сохраненный выбор
    let selectedOption = null;
    for (const choice of userChoicesForFreq) {
        if (choice.choice_id === choiceId) {
            selectedOption = choice.option_id;
            debug(`Найден выбор: ${choice.choice_id} -> ${selectedOption}`);
            break;
        }
    }
    
    debug(`Обработка ветвления для выбора: ${choiceId}, выбранная опция: ${selectedOption}`);
    
    // responses может быть в conversation.responses (старый формат) или conversation.choice.responses (новый)
    const responses = conversation.responses || conversation.choice?.responses;
    
    if (selectedOption && responses && responses[selectedOption]) {
        const nextLines = responses[selectedOption];
        debug(`Выбрана ветка для опции ${selectedOption}, содержит ${nextLines.length} строк`);
        
        if (nextLines && nextLines.length > 0) {
            // Заменяем текущую строку на первую строку выбранного ответа
            const firstLineOfBranch = nextLines[0]; 
            
            // Добавляем остальные строки после текущей позиции
            const remainingLines = nextLines.slice(1);
            state.currentDialogue.conversations.splice(state.count + 1, 0, ...remainingLines);
            
            debug(`Добавлены строки ветвления: ${remainingLines.length}`);
            debug(`Обновленная длина диалога: ${state.currentDialogue.conversations.length}`);
            
            // Очищаем текст перед началом анимации
            $('#text').text('');
            
            // Теперь вместо обработки первой строки прямо здесь, 
            // мы заменяем текущую строку и вызываем showNextLine()
            state.currentDialogue.conversations[state.count] = firstLineOfBranch;
            
            // Сбрасываем флаг завершения передачи на случай, если он был установлен
            state.isTransmissionEnded = false;
            state.isOnLastLine = false;
            
            debug("Запускаем showNextLine() для показа первой строки ветки");
            
            // Запускаем показ первой строки ветвления
            // Это запустит полную анимацию с печатью текста
            showNextLine();
            
            // ВАЖНО: возвращаемся из функции, чтобы не выполнять дальнейший код
            return;
        } else {
            console.warn(`Выбрана пустая ветка для опции ${selectedOption}`);
            // Если ветка пустая, просто пропускаем эту строку
            state.count++;
            showNextLine();
            return;
        }
    } else {
        // Если выбор не найден или соответствующей ветки нет, используем первую доступную ветку
        console.warn(`Выбор не найден для: ${choiceId} или нет соответствующего ответа`);
        
        const responses = conversation.responses || conversation.choice?.responses;
        const firstOptionKey = responses ? Object.keys(responses)[0] : null;
        
        if (firstOptionKey && responses && responses[firstOptionKey]) {
            debug(`Используем первую доступную ветку: ${firstOptionKey}`);
            const nextLines = responses[firstOptionKey];
            
            if (nextLines && nextLines.length > 0) {
                // Заменяем текущую строку на первую строку первого доступного ответа
                const firstLineOfBranch = nextLines[0];
                
                // Добавляем остальные строки после текущей позиции
                const remainingLines = nextLines.slice(1);
                state.currentDialogue.conversations.splice(state.count + 1, 0, ...remainingLines);
                
                // Очищаем текст перед началом анимации
                $('#text').text('');
                
                // Вместо обработки первой строки прямо здесь,
                // мы заменяем текущую строку и вызываем showNextLine()
                state.currentDialogue.conversations[state.count] = firstLineOfBranch;
                
                // Сбрасываем флаг завершения передачи на случай, если он был установлен
                state.isTransmissionEnded = false;
                state.isOnLastLine = false;
                
                debug("Запускаем showNextLine() для показа первой строки ветки");
                
                // Запускаем показ первой строки ветвления через showNextLine
                showNextLine();
                
                // ВАЖНО: возвращаемся из функции, чтобы не выполнять дальнейший код
                return;
            } else {
                // Если первая ветка пустая, просто пропускаем эту строку
                state.count++;
                showNextLine();
                return;
            }
        } else {
            // Если нет ни одной ветки, просто пропускаем эту строку
            state.count++;
            showNextLine();
            return;
        }
    }
}

/**
 * Обработка диалога с выбором (новый формат)
 * @param {Object} conversation - Текущая строка диалога
 */
function handleChoiceDialog(conversation) {
    const speaker = conversation.speaker || 'Система';
    const text = conversation.text || '';
    const image = conversation.image;
    const fakeName = conversation.fakeName || speaker;
    
    // Находим индекс текущего говорящего персонажа
    let speakerIndex = findSpeakerIndex(speaker);
    
    // Определяем и устанавливаем изображение для текущей реплики
    const characterImage = getCharacterImage(image, speakerIndex);
    updateCharacterDisplay(speakerIndex, characterImage);
    
    // Получаем голос персонажа
    const characterVoice = getCharacterVoice(speakerIndex, conversation.voiceline || null);
    
    // Проверяем, был ли уже сделан выбор для этого диалога
    const frequency = getCurrentFrequency();
    const userChoicesForFreq = state.userChoices[frequency] || [];
    const existingChoice = userChoicesForFreq.find(choice => choice.choice_id === conversation.choice.choiceId);
    
    if (existingChoice) {
        // Если выбор уже был сделан, нужно добавить ветку диалога
        debug(`Найден существующий выбор: ${existingChoice.choice_id}, добавляем ветку диалога`);
        state.currentChoiceId = existingChoice.choice_id;
        
        // Находим targetBranch и добавляем её строки в conversations
        const selectedOption = conversation.choice.options.find(opt => opt.id === existingChoice.option_id);
        
        if (selectedOption && selectedOption.targetBranch && state.currentDialogue[selectedOption.targetBranch]) {
            const branchData = state.currentDialogue[selectedOption.targetBranch];
            const branchLines = branchData.responses || branchData;
            
            if (branchLines && Array.isArray(branchLines) && branchLines.length > 0) {
                debug(`Добавляем ветку ${selectedOption.targetBranch} с ${branchLines.length} строками`);
                
                // Добавляем строки ветки после текущей позиции
                state.currentDialogue.conversations.splice(state.count + 1, 0, ...branchLines);
                
                debug(`Обновленная длина диалога: ${state.currentDialogue.conversations.length}`);
            }
        }
        
        // Теперь переходим к следующей строке (которая теперь есть в массиве)
        state.count++;
        showNextLine();
        return;
    }
    
    // Если выбор еще не был сделан, показываем опции
    // Сначала отображаем текст с типографикой
    typeText(
        text,
        $('#text'), 
        characterVoice,
        fakeName,
        () => {
            // После завершения анимации текста показываем варианты выбора
            showChoiceOptions(conversation.choice.choiceId, conversation.choice.options);
            
            // НЕ увеличиваем счетчик здесь, так как это сделает handleChoiceSelection
            
            // ВАЖНОЕ ИЗМЕНЕНИЕ: НЕ сохраняем прогресс после показа вариантов выбора
            // Прогресс будет сохранен после выбора пользователя в функции handleChoiceSelection
            
            // Сохраняем ID выбора для дальнейшего ветвления
            state.currentChoiceId = conversation.choice.choiceId;
        },
        conversation.typingSpeed || 0,
        conversation.voiceOffset || 0,
        conversation.typingProfile || null
    );
}

/**
 * Обработка диалога с выбором (старый формат)
 * @param {Object} conversation - Текущая строка диалога
 */
function handleOldFormatChoiceDialog(conversation) {
    const speaker = conversation[0] || 'Система';
    const text = conversation[1] || '';
    const image = conversation[2];
    const fakeName = conversation[3] || speaker;
    
    // Находим индекс текущего говорящего персонажа
    let speakerIndex = findSpeakerIndex(speaker);
    
    // Определяем и устанавливаем изображение
    const characterImage = getCharacterImage(image, speakerIndex);
    updateCharacterDisplay(speakerIndex, characterImage);
    
    // Получаем голос персонажа
    const characterVoice = getCharacterVoice(speakerIndex);
    
    // Проверяем, был ли уже сделан выбор
    const frequency = getCurrentFrequency();
    const userChoicesForFreq = state.userChoices[frequency] || [];
    const existingChoice = userChoicesForFreq.find(choice => choice.choice_id === conversation[4].choiceId);
    
    if (existingChoice) {
        // Если выбор уже был сделан, нужно добавить ветку диалога
        debug(`Найден существующий выбор (старый формат): ${existingChoice.choice_id}, добавляем ветку диалога`);
        state.currentChoiceId = existingChoice.choice_id;
        
        // Находим targetBranch и добавляем её строки в conversations
        const choiceOptions = conversation[4].options;
        const selectedOption = choiceOptions.find(opt => opt.id === existingChoice.option_id);
        
        if (selectedOption && selectedOption.targetBranch && state.currentDialogue[selectedOption.targetBranch]) {
            const branchData = state.currentDialogue[selectedOption.targetBranch];
            const branchLines = branchData.responses || branchData;
            
            if (branchLines && Array.isArray(branchLines) && branchLines.length > 0) {
                debug(`Добавляем ветку ${selectedOption.targetBranch} с ${branchLines.length} строками (старый формат)`);
                
                // Добавляем строки ветки после текущей позиции
                state.currentDialogue.conversations.splice(state.count + 1, 0, ...branchLines);
                
                debug(`Обновленная длина диалога: ${state.currentDialogue.conversations.length}`);
            }
        }
        
        // Теперь переходим к следующей строке (которая теперь есть в массиве)
        state.count++;
        showNextLine();
        return;
    }
    
    // Сначала отображаем текст с типографикой
    typeText(
        text,
        $('#text'), 
        characterVoice,
        fakeName,
        () => {
            showChoiceOptions(conversation[4].choiceId, conversation[4].options);
            
            // ВАЖНОЕ ИЗМЕНЕНИЕ: НЕ сохраняем прогресс после показа вариантов выбора
            // Прогресс будет сохранен после выбора пользователя в функции handleChoiceSelection
            
            // Сохраняем ID выбора для дальнейшего ветвления
            state.currentChoiceId = conversation[4].choiceId;
        }
    );
}

/**
 * Показать варианты выбора
 * @param {string} choiceId - ID выбора
 * @param {Array} options - Варианты выбора
 */
function showChoiceOptions(choiceId, options) {
    const choiceContainer = document.createElement('div');
    choiceContainer.className = 'choice-container';

    $('#text-con').addClass('choices-active');

    // Дальше игрок выбирает вариант — пропуск строки не нужен
    $('#skip-line').addClass('hidden');

    const npcRelations = state.currentDialogue?.npcRelations || {};

    options.forEach(option => {
        const button = document.createElement('button');
        button.className = 'choice-button';

        let isLocked = false;
        let lockReason = '';

        if (option.relationNpcName && option.relationRequireMin !== undefined && option.relationRequireMax !== undefined) {
            const currentRel = npcRelations[option.relationNpcName];
            if (currentRel !== undefined) {
                if (currentRel < option.relationRequireMin || currentRel > option.relationRequireMax) {
                    isLocked = true;
                    if (currentRel < option.relationRequireMin) {
                        lockReason = ` (нужно: ${option.relationRequireMin}+, сейчас: ${currentRel})`;
                    } else {
                        lockReason = ` (нужно: до ${option.relationRequireMax}, сейчас: ${currentRel})`;
                    }
                }
            }
        }

        if (isLocked) {
            button.textContent = '\uD83D\uDD12 ' + option.text + lockReason;
            button.classList.add('choice-locked');
            button.dataset.choiceId = option.id;
            button.setAttribute('aria-disabled', 'true');
            button.title = `Выбор недоступен${lockReason}`;
            button.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                window.KtbDrama?.showHerald(state.pilotProfile);
            });
        } else {
            button.textContent = option.text;
            button.dataset.choiceId = option.id;
            button.addEventListener('click', () => handleChoiceSelection(choiceId, option));
        }

        choiceContainer.appendChild(button);
    });
    
    document.getElementById('text-con').appendChild(choiceContainer);
}

/**
 * Модификация функции обработки строки диалога
 * @param {Object|Array} conversation - Строка диалога
 */
function handleSimpleDialog(conversation) {
    // Очищаем текст перед началом анимации
    $('#text').text('');
    
    if (Array.isArray(conversation)) {
        processArrayDialogLine(conversation);
    } else if (typeof conversation === 'object') {
        processObjectDialogLine(conversation);
    } else {
        // Неизвестный формат - просто перейдем к следующей строке
        console.warn('Неизвестный формат диалога:', conversation);
        state.count++;
        
        // Сохраняем обновленный прогресс после увеличения счетчика
        const currentFrequency = getCurrentFrequency();
        saveDialogueProgress(currentFrequency, false);
        
        if (state.count >= state.currentDialogue.conversations.length) {
            debug('Достигнут конец диалога, но ждем клика пользователя для завершения');
        } else {
            // Если не вышел, показываем следующую строку
            showNextLine();
        }
    }
}

/**
 * Обработка строки диалога в формате массива
 * @param {Array} conversation - Строка диалога
 */
function processArrayDialogLine(conversation) {
    // Находим индекс текущего говорящего персонажа
    let speakerIndex = findSpeakerIndex(conversation[0]);
    
    // Определяем имя персонажа (реальное или фейковое)
    let characterName = conversation[3] || conversation[0] || 'Система';
    
    // Определяем изображение для текущей реплики
    let characterImage = getCharacterImage(conversation[2], speakerIndex);
    
    // Устанавливаем изображение персонажа
    updateCharacterDisplay(speakerIndex, characterImage);
    
    // Получаем голос персонажа
    let characterVoice = getCharacterVoice(speakerIndex);
    
    // Проверяем наличие выбора после текущей строки
    const hasChoiceAfter = conversation.length > 4 && conversation[4] && conversation[4].hasChoice;
    
    // НОВЫЙ КОД: Проверка на наличие маркеров глюков
    let dialogText = conversation[1] || '';
    checkAndActivateGlitchEffects(dialogText);
    
    // Анимация печати текста
    typeText(
        dialogText, 
        $('#text'), 
        characterVoice,
        characterName,
        () => {
            // Если после текущей строки есть выбор, сохраняем ID выбора
            if (hasChoiceAfter) {
                state.currentChoiceId = conversation[4].choiceId;
            } else {
                // Увеличиваем счетчик для следующей строки
                state.count++;
                
                // Сохраняем обновленный прогресс ТОЛЬКО после завершения анимации
                const currentFrequency = getCurrentFrequency();
                saveDialogueProgress(currentFrequency, false);
            }
        }
    );
}

/**
 * Обработка строки диалога в формате объекта
 * @param {Object} conversation - Строка диалога
 */
function processObjectDialogLine(conversation) {
    // Находим индекс текущего говорящего персонажа
    let speakerIndex = findSpeakerIndex(conversation.speaker);
    
    // Определяем имя персонажа (реальное или фейковое)
    let characterName = conversation.fakeName || conversation.speaker || 'Система';
    
    // Определяем изображение для текущей реплики
    let characterImage = getCharacterImage(conversation.image, speakerIndex);
    
    // Устанавливаем изображение персонажа
    updateCharacterDisplay(speakerIndex, characterImage);
    
    // Воспроизведение голоса персонажа
    let characterVoice = getCharacterVoice(speakerIndex, conversation.voiceline || null);
    
    // НОВЫЙ КОД: Проверка на наличие маркеров глюков
    let dialogText = conversation.text || '';
    checkAndActivateGlitchEffects(dialogText);
    
    // Анимация печати текста
    typeText(
        dialogText,
        $('#text'), 
        characterVoice,
        characterName,
        () => {
            // Увеличиваем счетчик для следующей строки
            state.count++;
            
            // Сохраняем обновленный прогресс ТОЛЬКО после завершения анимации
            const currentFrequency = getCurrentFrequency();
            saveDialogueProgress(currentFrequency, false);
        },
        conversation.typingSpeed || 0,
        conversation.voiceOffset || 0,
        conversation.typingProfile || null
    );
}

/**
 * Найти индекс говорящего персонажа
 * @param {string} speaker - Имя говорящего
 * @returns {number} - Индекс персонажа
 */
function findSpeakerIndex(speaker) {
    let speakerIndex = -1;
    if (speaker && state.currentDialogue.characters) {
        speakerIndex = state.currentDialogue.characters.findIndex(
            char => char.name === speaker
        );
    }
    
    // Если персонаж не найден, используем индекс по умолчанию
    return speakerIndex === -1 ? 0 : speakerIndex;
}

/**
 * Получить изображение персонажа
 * @param {string} image - Путь к изображению
 * @param {number} speakerIndex - Индекс персонажа
 * @returns {string} - Путь к изображению
 */
function getCharacterImage(image, speakerIndex) {
    if (image) {
        const fullUrl = getAssetUrl(image);
        if (assetPreloader) {
            const cachedImg = assetPreloader.getCachedImage(image);
            if (cachedImg) {
                return cachedImg.src;
            }
        }
        return fullUrl;
    }
    
    if (speakerIndex >= 0 && 
        state.currentDialogue.characters && 
        speakerIndex < state.currentDialogue.characters.length) {
        const charImage = state.currentDialogue.characters[speakerIndex].image;
        if (charImage) {
            if (assetPreloader) {
                const cachedImg = assetPreloader.getCachedImage(charImage);
                if (cachedImg) {
                    return cachedImg.src;
                }
            }
            return getAssetUrl(charImage);
        }
        return getAssetUrl('assets/images/portraits/static.gif');
    }
    
    return getAssetUrl('assets/images/portraits/static.gif');
}

/**
 * Получить голос персонажа
 * @param {number} speakerIndex - Индекс персонажа
 * @returns {Audio|null} - Аудио-объект
 */
function getCharacterVoice(speakerIndex, voicelinePath = null) {
    if (voicelinePath && assetPreloader) {
        const cachedAudio = assetPreloader.getCachedAudio(voicelinePath);
        if (cachedAudio) {
            return {
                audio: cachedAudio,
                mode: 'voiceline'
            };
        }
        const fullUrl = getAssetUrl(voicelinePath);
        const audio = new Audio(fullUrl);
        audio.preload = 'auto';
        audio.load();
        return {
            audio: audio,
            mode: 'voiceline'
        };
    }
    
    if (speakerIndex >= 0 && 
        state.currentDialogue.characters && 
        speakerIndex < state.currentDialogue.characters.length) {
        const char = state.currentDialogue.characters[speakerIndex];
        
        if (char.voice) {
            const fullUrl = getAssetUrl(char.voice);
            const bufferPromise = loadAudioBuffer(fullUrl);
            return {
                audio: null,
                audioBufferPromise: bufferPromise,
                audioUrl: fullUrl,
                mode: char.voiceMode || 'typing'
            };
        }
        
        return { audio: null, mode: 'none' };
    }
    return { audio: null, mode: 'none' };
}

/**
 * Получить окно персонажа (1 или 2)
 * @param {number} speakerIndex - Индекс персонажа
 * @returns {number} - Номер окна (1 или 2)
 */
function getCharacterWindow(speakerIndex) {
    if (speakerIndex >= 0 && 
        state.currentDialogue.characters && 
        speakerIndex < state.currentDialogue.characters.length) {
        const char = state.currentDialogue.characters[speakerIndex];
        // Если указан параметр window, используем его
        if (char.window) {
            return parseInt(char.window) || 1;
        }
    }
    // По умолчанию: нечетные индексы -> окно 1, четные -> окно 2
    return speakerIndex % 2 === 0 ? 1 : 2;
}

/**
 * Получить всех персонажей для указанного окна
 * @param {number} windowNum - Номер окна (1 или 2)
 * @returns {Array} - Массив индексов персонажей
 */
function getCharactersForWindow(windowNum) {
    if (!state.currentDialogue.characters) return [];
    
    return state.currentDialogue.characters
        .map((char, index) => ({ char, index }))
        .filter(({ char, index }) => {
            const charWindow = char.window ? parseInt(char.window) : (index % 2 === 0 ? 1 : 2);
            return charWindow === windowNum;
        })
        .map(({ index }) => index);
}

/**
 * Обновить отображение персонажа
 * Сохраняет портрет в окне после первой реплики
 * @param {number} speakerIndex - Индекс персонажа
 * @param {string} image - Путь к изображению
 */
function applyPortraitTransforms(element, speakerIndex) {
    const char = state.currentDialogue && state.currentDialogue.characters 
        ? state.currentDialogue.characters[speakerIndex] 
        : null;
    
    // Формула общая со студией (scripts/portrait-frame.js): смещение в долях ширины рамки,
    // поэтому портрет выглядит одинаково при любом разрешении и масштабе интерфейса.
    applyPortrait(element[0], char ? readPortrait(char) : null);
}

// Рамки меняют размер (медиазапросы, поворот экрана) — смещение пересчитывается.
document.addEventListener('DOMContentLoaded', () => {
    ['char-1', 'char-2'].forEach(id => watchFrame(document.getElementById(id)));
});

/**
 * Окно говорящего персонажа: класс .speaking на рамке (#char-1 / #char-2).
 * В темах (styles/themes.css) рамка говорящего подсвечивается снизу вверх в цвете темы;
 * window = 0 — никто не говорит.
 */
function setSpeaking(window) {
    $('#char-1').toggleClass('speaking', window === 1);
    $('#char-2').toggleClass('speaking', window === 2);
}

function updateCharacterDisplay(speakerIndex, image) {
    const speakerWindow = getCharacterWindow(speakerIndex);
    setSpeaking(speakerWindow === 1 ? 1 : 2);
    
    if (speakerWindow === 1) {
        // Говорящий в окне 1 (слева) - активно
        $('#char-1').css('background-image', `url(${image})`);
        applyPortraitTransforms($('#char-1'), speakerIndex);
        $('#char-1 .overlay').css('opacity', '0.7');
        
        // Сохраняем портрет для окна 1
        state.lastPortrait.window1 = image;
        
        // Окно 2 - показываем последний портрет или оставляем как есть
        $('#char-2 .overlay').css('opacity', '0.3');
    } else {
        // Говорящий в окне 2 (справа) - активно
        $('#char-2').css('background-image', `url(${image})`);
        applyPortraitTransforms($('#char-2'), speakerIndex);
        $('#char-2 .overlay').css('opacity', '0.7');
        
        // Сохраняем портрет для окна 2
        state.lastPortrait.window2 = image;
        
        // Окно 1 - показываем последний портрет или оставляем как есть
        $('#char-1 .overlay').css('opacity', '0.3');
    }
}

/**
 * Инициализировать портреты персонажей при старте диалога
 * Показывает static.gif во всех окнах, сбрасывает сохраненные портреты
 */
function initializeCharacterPortraits() {
    const staticImage = getAssetUrl('assets/images/portraits/static.gif');
    
    state.lastPortrait.window1 = null;
    state.lastPortrait.window2 = null;
    
    $('#char-1, #char-2').css({
        'background-image': `url(${staticImage})`,
        'background-size': '',
        'background-position': '',
        'transform': ''
    });
    $('.overlay').css('opacity', '0.3'); setSpeaking(0);
}

/**
 * Завершение передачи
 */
function endTransmission() {
    debug('Завершение передачи');

    if (state.currentVoiceline) {
        state.currentVoiceline.pause();
        state.currentVoiceline = null;
    }

    // Передача завершена — кнопка пропуска строки больше не нужна
    $('#skip-line').addClass('hidden');

    const currentFrequency = getCurrentFrequency();
    
    // Устанавливаем флаг завершения передачи
    state.isTransmissionEnded = true;
    
    // Увеличиваем счетчик прослушиваний для текущей частоты
    if (!state.repeatCount[currentFrequency]) {
        state.repeatCount[currentFrequency] = 1;
    } else {
        state.repeatCount[currentFrequency]++;
    }
    
    // Сохраняем обновленные счетчики
    saveRepeatCounts();
    
    // Сохраняем прогресс как завершенный
    saveDialogueProgress(currentFrequency, true);

    // Передача дослушана — метка «новая» гаснет сразу
    if (state.unread) state.unread.delete(currentFrequency);
    renderUnreadMarks();
    
    // Показываем состояние завершенного диалога (включая кнопку повтора)
    showCompletedDialogueState();
    
    // Логируем состояние диалога
    logDialogueState();
}

/**
 * Восстановление позиции в диалоге
 */
function restoreDialoguePosition() {
    const currentFrequency = getCurrentFrequency();
    
    // Если диалог уже загружен, просто используем его
    if (!state.currentDialogue) {
        // Пробуем сначала взять из кэша
        if (dialoguesCache[currentFrequency]) {
            state.currentDialogue = dialoguesCache[currentFrequency];
        } else if (games[state.currentGame] && games[state.currentGame]['dialogues'][currentFrequency]) {
            state.currentDialogue = games[state.currentGame]['dialogues'][currentFrequency];
        }
    }
    
    debug(`Восстанавливаем диалог с позиции ${state.count} для частоты ${currentFrequency}`);
    
    if (state.currentDialogue) {
        // Проверяем, есть ли диалог на этой позиции
        if (state.count >= state.currentDialogue.conversations.length) {
            debug(`Count (${state.count}) превышает или равен длине диалога (${state.currentDialogue.conversations.length}), корректируем`);
            
            // Если count равен длине, это может означать, что диалог завершен
            if (state.count === state.currentDialogue.conversations.length) {
                state.count = state.currentDialogue.conversations.length - 1;
                debug(`Показываем последнюю строку диалога (count=${state.count})`);
            } else {
                // Если count больше длины, сбрасываем до начала
                state.count = 0;
                debug(`Сбрасываем диалог на начало (count=${state.count})`);
            }
        }
        
        // Проверяем, что count все еще в допустимом диапазоне после коррекции
        if (state.count >= 0 && state.count < state.currentDialogue.conversations.length) {
            // Показываем персонажей
            initializeCharacterPortraits();
            
            // Очищаем текст перед началом
            $('#text').text('');
            $('#c-char').text('');
            
            // Скрываем кнопку старта
            $('#start-transmission').addClass('hidden');
            
            // Явно устанавливаем флаг незавершенного диалога
            state.isTransmissionEnded = false;
            state.isOnLastLine = false;
            
            // Показываем текущую строку диалога с текущим count
            showNextLine();
        } else {
            // Если индекс все еще вне диапазона, сбрасываем счетчик
            console.warn(`Невозможно восстановить диалог: count=${state.count} вне диапазона после коррекции, длина=${state.currentDialogue.conversations.length}`);
            state.count = 0;
            $('#text').text('*ОШИБКА ВОССТАНОВЛЕНИЯ ДИАЛОГА*');
            $('#c-char').text('');
            
            // Показываем кнопку старта
            $('#start-transmission').removeClass('hidden');
            $('#start-transmission').find('.start-link').text('Начать передачу');
        }
    } else {
        console.error(`Не удалось восстановить диалог для частоты ${currentFrequency}`);
        // Если диалог не найден
        $('#text').text('*ДИАЛОГ НЕ НАЙДЕН*');
        $('#c-char').text('');
        
        // Показываем кнопку старта
        $('#start-transmission').removeClass('hidden');
        $('#start-transmission').find('.start-link').text('Начать передачу');
    }
}


/**
 * Обработчик выбора пользователя
 * @param {string} choiceId - ID выбора
 * @param {Object} selectedOption - Выбранная опция
 */
function handleChoiceSelection(choiceId, selectedOption) {
    debug(`Обработка выбора: choiceId=${choiceId}, selectedOption=`, selectedOption);
    
    // Проверяем наличие choiceId и selectedOption
    if (!choiceId || !selectedOption) {
        console.error('Недостаточно данных для обработки выбора:', {choiceId, selectedOption});
        return;
    }
	
	// Убираем пометку активного выбора
    $('#text-con').removeClass('choices-active');

    // Блокируем повторные клики во время обработки выбора
    $('#text-con').addClass('processing-choice');

    // Сохраняем выбор пользователя
    const currentFrequency = getCurrentFrequency();
    
    // Сохраняем в локальный объект
    if (!state.userChoices[currentFrequency]) {
        state.userChoices[currentFrequency] = [];
    }
    
    // Создаем объект выбора
    const choiceObject = {
        choice_id: choiceId,
        option_id: selectedOption.id,
        choice_text: selectedOption.text
    };
    
    // Проверяем, не сделан ли уже этот выбор
    const existingChoiceIndex = state.userChoices[currentFrequency].findIndex(
		choice => choice.choice_id === choiceId
	);

	if (existingChoiceIndex >= 0) {
		// Если выбор уже сделан, обновляем его
		state.userChoices[currentFrequency][existingChoiceIndex] = choiceObject;
	} else {
		// Иначе добавляем новый выбор
		state.userChoices[currentFrequency].push(choiceObject);
	}

	debug(`Обновлены локальные выборы:`, state.userChoices[currentFrequency]);

	try {
		// В статистику — исходный текст варианта (с метками), а не подставленное имя пилота.
		saveUserChoice(currentFrequency, choiceId, selectedOption.id, selectedOption.rawText ?? selectedOption.text, selectedOption.relationNpcName, selectedOption.relationEffect)
			.catch(error => {
				console.error('Ошибка при сохранении выбора на сервере:', error);
			});
	} catch (error) {
		console.error('Ошибка при попытке сохранить выбор:', error);
	}

	// Удаляем контейнер с кнопками выбора
	const choiceContainer = document.querySelector('.choice-container');
	if (choiceContainer) {
		choiceContainer.remove();
	}

	// Устанавливаем currentChoiceId для дальнейшего ветвления
	state.currentChoiceId = choiceId;
	state.selectedOptionId = selectedOption.id;

	if (selectedOption.relationNpcName && selectedOption.relationEffect && state.currentDialogue?.npcRelations) {
		const npcName = selectedOption.relationNpcName;
		const effect = selectedOption.relationEffect;
		const currentVal = state.currentDialogue.npcRelations[npcName] || 0;
		state.currentDialogue.npcRelations[npcName] = Math.max(-100, Math.min(100, currentVal + effect));
		debug(`Отношение с ${npcName}: ${currentVal} -> ${state.currentDialogue.npcRelations[npcName]} (${effect > 0 ? '+' : ''}${effect})`);
	}

	// Находим targetBranch в диалоге и добавляем её строки в conversations
	const targetBranch = selectedOption.targetBranch;
	debug('Ищем ветку:', targetBranch);
	debug('Доступные ветки в диалоге:', Object.keys(state.currentDialogue || {}));
	
	const branchData = state.currentDialogue ? state.currentDialogue[targetBranch] : null;
	debug('Данные ветки:', branchData);
	
	let branchLines = null;
	if (branchData) {
		// Ветка может быть в формате { choiceId, responses: [...] } или просто массив [...]
		branchLines = branchData.responses || branchData;
	}
	debug('Строки ветки:', branchLines);
	
	if (targetBranch && branchLines && Array.isArray(branchLines)) {
		debug(`Добавляем ветку ${targetBranch} с ${branchLines.length} строками`);
		
		// Добавляем строки ветки после текущей позиции
		if (branchLines.length > 0) {
			state.currentDialogue.conversations.splice(state.count + 1, 0, ...branchLines);
			debug(`Обновленная длина диалога: ${state.currentDialogue.conversations.length}`);
		}
	} else {
		console.warn('Ветка не найдена или пустая!');
	}

	// Увеличиваем счетчик и готовимся показать следующую строку
	state.count++;

	// Сохраняем прогресс после выбора с обновленным count
	saveDialogueProgress(currentFrequency, false);

	// Логируем состояние перед переходом к следующей строке
	logDialogueState();

	// Разблокируем интерфейс
	setTimeout(() => {
		$('#text-con').removeClass('processing-choice');
		
		// Переходим к следующей строке диалога
		showNextLine();
	}, 100); // Небольшая задержка для завершения анимаций
}

/**
 * Сохранение выбора пользователя на сервере
 * @param {string} frequency - Частота
 * @param {string} choiceId - ID выбора
 * @param {string} optionId - ID опции
 * @param {string} optionText - Текст опции
 * @returns {Promise} - Промис с результатом запроса
 */
async function saveUserChoice(frequency, choiceId, optionId, optionText, relationNpcName, relationEffect) {
    try {
        debug(`Сохранение выбора: frequency=${frequency}, choiceId=${choiceId}, option=${optionId} (${optionText})`);
        
        // Проверка входных данных
        if (!frequency || !choiceId || !optionId) {
            console.error('Недостаточно данных для сохранения выбора', { frequency, choiceId, optionId });
            return;
        }
        
        const requestData = {
            frequency: frequency,
            choiceId: choiceId,
            optionId: optionId,
            choiceText: optionText || 'Текст не указан',
            relationNpcName: relationNpcName || null,
            relationEffect: relationEffect || 0
        };
        
        debug('Отправка данных на сервер:', JSON.stringify(requestData));
        
        // Отправляем запрос на сервер
        const response = await fetch(`${API_URL}/user-choice`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestData),
            credentials: 'include'
        });
        
        // Обрабатываем ответ сервера
        if (!response.ok) {
            // В случае ошибки пытаемся получить текст ошибки
            let errorText = '';
            try {
                errorText = await response.text();
            } catch (e) {
                errorText = 'Не удалось получить текст ошибки';
            }
            
            console.error(`Ошибка сервера: ${response.status} ${response.statusText}`, errorText);
            if (response.status === 401 && window.KtbDrama?.showHttpError(response.status, state.pilotProfile)) {
                setTimeout(() => { window.location.href = 'login.html'; }, 4000);
            } else if (response.status >= 500) {
                window.KtbDrama?.showHttpError(response.status, state.pilotProfile);
            }
            
            // Не выбрасываем исключение, чтобы не прерывать выполнение диалога
            return {
                success: false,
                error: `Ошибка сервера: ${response.status}`
            };
        }
        
        // Пытаемся разобрать JSON-ответ
        let data;
        try {
            data = await response.json();
        } catch (e) {
            console.warn('Не удалось разобрать JSON-ответ:', e);
            data = { success: true, warning: 'Некорректный JSON-ответ' };
        }
        
        debug('Выбор сохранен успешно:', data);
        return {
            success: true,
            data: data
        };
    } catch (error) {
        console.error('Ошибка при сохранении выбора:', error);
        // Возвращаем объект с информацией об ошибке, но не прерываем выполнение
        return {
            success: false,
            error: error.message || 'Неизвестная ошибка'
        };
    }
}

// Флаг для отслеживания активного сохранения
let isSavingProgress = false;
let lastSavedPosition = -1;
let lastSavedFrequency = '';

/**
 * Сохранение прогресса диалога
 * @param {string} frequency - Частота
 * @param {boolean} completed - Флаг завершения диалога
 */
async function saveDialogueProgress(frequency, completed = false) {
    // Если прогресс не изменился, не делаем запрос
    if (lastSavedPosition === state.count && lastSavedFrequency === frequency && !completed) {
        debug(`Прогресс диалога не изменился (count=${state.count}, frequency=${frequency}), пропускаем сохранение`);
        return;
    }
    
    // Если уже идет сохранение, отменяем новый запрос
    if (isSavingProgress) {
        debug('Уже идет сохранение прогресса, пропускаем');
        return;
    }

    // Устанавливаем флаг активного сохранения
    isSavingProgress = true;

    try {
        // Если диалог уже завершен, не перезаписываем его как незавершенный
        if (!completed) {
            // Проверяем, не завершен ли диалог уже в базе данных
            const progressResponse = await fetch(`${API_URL}/dialogue-progress`, {
                credentials: 'include'
            });
            
            if (progressResponse.ok) {
                const data = await progressResponse.json();
                const dialogueProgress = (data.progress || []).find(p => p.frequency === frequency);
                
                if (dialogueProgress && dialogueProgress.completed) {
                    debug(`Диалог для частоты ${frequency} уже отмечен как завершенный, не обновляем прогресс`);
                    isSavingProgress = false; // Сбрасываем флаг
                    return;
                }
            }
        }
        
        // Получаем текущий диалог для проверки границ - сначала проверяем кэш, потом games
        let currentDialogue = dialoguesCache[frequency];
        if (!currentDialogue && games[state.currentGame]) {
            currentDialogue = games[state.currentGame]['dialogues'][frequency];
        }
        
        // Сохраняем текущую позицию
        let currentPosition = state.count;
        
        // Проверяем, не выходит ли позиция за границы диалога
        if (currentDialogue && currentPosition >= currentDialogue.conversations.length) {
            debug(`Позиция ${currentPosition} выходит за границы диалога длиной ${currentDialogue.conversations.length}, корректируем`);
            currentPosition = currentDialogue.conversations.length - 1;
            
            // ВАЖНОЕ ИЗМЕНЕНИЕ: НЕ устанавливаем completed в true автоматически,
            // даже если мы находимся на последней строке.
            // completed должен быть установлен только когда пользователь явно завершил диалог
        }
        
        debug(`Сохраняем прогресс диалога: частота=${frequency}, позиция=${currentPosition}, завершен=${completed}`);
        
        const response = await fetch(`${API_URL}/dialogue-progress`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                frequency,
                progress: currentPosition,
                completed,
                lastLine: currentPosition // Убедимся, что lastLine всегда соответствует текущей позиции
            }),
            credentials: 'include'
        });
        
        if (!response.ok) {
            throw new Error('Ошибка при сохранении прогресса');
        }
        
        const data = await response.json();
        debug(`Прогресс диалога сохранен успешно:`, data);
        
        // Запоминаем последний сохраненный прогресс
        lastSavedPosition = currentPosition;
        lastSavedFrequency = frequency;
        
        // Если диалог явно завершен через параметр completed, обновляем интерфейс
        if (completed) {
            // ИЗМЕНЕНО: Показываем кнопку повтора только если это первое завершение диалога
            if (!state.repeatCount[frequency] || state.repeatCount[frequency] === 0) {
                $('#repeat-transmission').removeClass('hidden');
            } else {
                $('#repeat-transmission').addClass('hidden');
            }
            $('#start-transmission').addClass('hidden');
            state.isTransmissionEnded = true;
        }
    } catch (error) {
        console.error('Ошибка при сохранении прогресса:', error);
    } finally {
        // Сбрасываем флаг в любом случае, даже при ошибке
        isSavingProgress = false;
    }
}

/**
 * Проверка текста диалога на наличие маркеров глюков и активация соответствующих эффектов
 * @param {string} text - Текст диалога
 * @returns {string} - Очищенный от маркеров текст
 */
function checkAndActivateGlitchEffects(text) {
    // Если текущая частота не PER, просто возвращаем текст
    const currentFrequency = getCurrentFrequency();
    if (currentFrequency !== 'PER') {
        return text;
    }
    
    // Маркеры глюков и соответствующие им действия
    const glitchMarkers = [
        {
            marker: '[GLITCH_START]',
            action: () => activateDialogueGlitch('per-initial')
        },
        {
            marker: '[GLITCH_STRONG]',
            action: () => activateDialogueGlitch('per-strong')
        },
        {
            marker: '[GLITCH_CRITICAL]',
            action: () => activateDialogueGlitch('per-critical')
        },
        {
            marker: '[GLITCH_END]',
            action: () => clearGlitchEffects()
        }
    ];
    
    // Очищенный текст
    let cleanText = text;
    
    // Проверяем каждый маркер
    glitchMarkers.forEach(({marker, action}) => {
        if (text.includes(marker)) {
            action();
            // Удаляем маркер из текста
            cleanText = cleanText.replace(marker, '');
        }
    });
    
    return cleanText;
}

// Разбор пауз [Ns] и разметки ([Shake], [Color:…], [S:…]) — scripts/typing-text.js (parseTypingText).

/**
 * Строит HTML из сегментов
 */
function buildHtml(segments) {
    let html = '';
    let currentStyle = null;
    
    for (const seg of segments) {
        const styleKey = JSON.stringify(seg.style);
        if (styleKey !== currentStyle) {
            if (currentStyle !== null) html += '</span>';
            if (Object.keys(seg.style).length > 0) {
                let s = '';
                if (seg.style.shake) s += 'animation: shake 0.1s infinite; display: inline-block;';
                // seg.style.color уже отвалидирован sanitizeColor, но проверяем на всякий случай.
                if (seg.style.color) s += 'color:' + seg.style.color + ';';
                // seg.style.size гарантированно число в диапазоне 0.8–1.3.
                if (typeof seg.style.size === 'number') s += 'font-size:' + seg.style.size + 'em;';
                html += '<span style="' + s + '">';
            }
            currentStyle = styleKey;
        }
        html += seg.char === '<' ? '&lt;' : seg.char === '>' ? '&gt;' : seg.char === '&' ? '&amp;' : seg.char;
    }
    if (currentStyle !== null) html += '</span>';
    return html;
}

/**
 * Модифицированная функция typeText для поддержки эффектов глюков
 * @param {string} text - Текст для вывода
 * @param {jQuery} element - Элемент для вывода текста
 * @param {Audio} characterVoice - Голос персонажа
 * @param {string} characterName - Имя персонажа
 * @param {function} onComplete - Функция для вызова после завершения
 * @param {number} customTypingSpeed - Кастомная скорость печати (мс/символ)
 */
// voiceOffset — тишина в начале озвучки, мс: печать ждёт, пока зазвучит голос (ROADMAP, задача 9, шаг B).
// typingProfile — скорость по фразам ([[внутри, после], …] на каждую фразу, шаг C); не подходит к тексту —
// печать одной скоростью customTypingSpeed.
function typeText(text, element, characterVoice, characterName, onComplete = null, customTypingSpeed = 0, voiceOffset = 0, typingProfile = null) {
    if (!text) text = '';
    if (!characterName) characterName = 'Система';
    
    const voiceData = characterVoice || { audio: null, mode: 'none' };
    const voiceAudio = voiceData.audio;
    const voiceMode = voiceData.mode || 'none';
    
    debug(`typeText: voiceMode=${voiceMode}, autoPlayMusic=${state.autoPlayMusic}`);
    
    const cleanText = checkAndActivateGlitchEffects(text) || '';
    // Паузы и разметка снимаются за один проход: пауза привязана к печатаемому символу.
    const { segments, pauses, plain: textWithoutPauses } = parseTypingText(cleanText);
    // Скорость по фразам раскладывается по этому тексту (имя пилота уже подставлено).
    const charProfile = typingProfile ? expandProfile(segments, pauses, typingProfile) : null;
    
    debug(`Печать текста: "${textWithoutPauses.substring(0, 30)}..." от персонажа "${characterName}", режим звука: ${voiceMode}, скорость: ${customTypingSpeed || 'авто'}`);
    
    $('#c-char').text(characterName + ':');
    $('#text-con').addClass('typing-in-progress');
    // Реплика воспроизводится — кнопка пропуска доступна (скрывается при завершении,
    // вариантах выбора и остановке диалога)
    $('#skip-line').removeClass('hidden');
    element.html('');
    
    if (!textWithoutPauses || segments.length === 0) {
        $('#text-con').removeClass('typing-in-progress');
        $('#skip-line').addClass('hidden');
        if (onComplete) onComplete();
        return;
    }
    
    let i = 0;
    let isTyping = true;
    let currentHtml = '';
    
    if (state.typingTimeout) {
        clearTimeout(state.typingTimeout);
    }
    
    if (state.currentVoiceline) {
        state.currentVoiceline.pause();
        state.currentVoiceline = null;
    }

    // Пропуск текущей реплики доступен и в режиме бипов: ранний return ниже
    // (voiceBufferPromise) не должен оставлять реплику без возможности пропуска.
    // Объявление skipTyping всплывает, поэтому ссылка валидна уже здесь.
    state.skipCurrentTyping = skipTyping;

    // Задержки отсчитываются от общего графика, а не от прошлого таймера: таймеры браузера
    // опаздывают на несколько мс, и за реплику это копилось бы в заметный отрыв от озвучки.
    // Вкладка была в фоне (таймеры замедлены) — график сдвигается, без пулемётной очереди букв.
    // График заводится до раннего return ниже: в режиме бипов печать стартует из then(bufferPromise)
    // уже после выхода из функции, и необъявленная переменная останавливала цепочку после первого символа.
    let nextAt = null;
    function schedule(fn, delay) {
        const now = performance.now();
        if (nextAt === null || now - nextAt > 250) nextAt = now;
        nextAt += delay;
        state.typingTimeout = setTimeout(fn, Math.max(0, nextAt - now));
    }

    const voiceBufferPromise = (voiceMode === 'typing') ? voiceData.audioBufferPromise : null;
    
    if (voiceMode === 'typing' && voiceBufferPromise) {
        voiceBufferPromise.then(buffer => {
            // Пока грузился звук, реплику уже пропустили, остановили диалог или начали другую:
            // её цепочка печати не должна стартовать поверх текущей реплики (и завершать её второй раз).
            if (state.skipCurrentTyping !== skipTyping) return;
            if (buffer) {
                debug('Voice buffer ready, starting typing');
            } else {
                debug('Voice buffer failed, starting typing without sound');
            }
            typing(buffer);
        });
        return;
    }
    
    let voicelinePlay = null;
    if (voiceMode === 'voiceline' && voiceAudio) {
        try {
            const voicelineClone = voiceAudio.cloneNode();
            voicelineClone.volume = 0.8;
            state.currentVoiceline = voicelineClone;
            voicelinePlay = Promise.resolve(voicelineClone.play());
            voicelinePlay.catch(err => console.warn('Не удалось воспроизвести озвучку:', err));
        } catch (e) {
            console.warn('Ошибка при воспроизведении озвучки:', e);
        }
    }
    
    function typing(voiceBuffer) {
        const isGlitchActive = glitchEffects.isActive && getCurrentFrequency() === 'PER';

        if (i < segments.length && $('#text-con').hasClass('typing-in-progress')) {
            const pauseBefore = pauses[i];
            if (pauseBefore > 0) {
                schedule(() => processCharacter(voiceBuffer), pauseBefore * 1000);
                return;
            }
            
            processCharacter(voiceBuffer);
        } else {
            // Реплику уже пропустили (skipTyping) и onComplete отработал — поздний тик
            // цепочки печати не должен завершать её повторно (count увеличился бы дважды).
            if (!isTyping) return;
            isTyping = false;
            $('#text-con').removeClass('typing-in-progress');
            // Реплика допечаталась сама — прерывать больше нечего
            $('#skip-line').addClass('hidden');
            element.html(buildHtml(segments));
            if (onComplete) onComplete();
        }
    }
    
    function processCharacter(voiceBuffer) {
        currentHtml = buildHtml(segments.slice(0, i + 1));
        element.html(currentHtml);
        
        let delay;
        const charSpeed = charProfile ? speedAt(charProfile, i, customTypingSpeed) : customTypingSpeed;
        if (charSpeed > 0) {
            delay = charSpeed + (Math.random() * 10 - 5);
        } else {
            delay = Math.random() * 40 + 30;
        }
        
        const isGlitchActive = glitchEffects.isActive && getCurrentFrequency() === 'PER';
        const currentChar = segments[i] ? segments[i].char : '';
        
        if (isGlitchActive) {
            if (Math.random() < (glitchEffects.intensity / 50)) {
                delay += Math.random() * 300;
            }
            
            if (Math.random() < (glitchEffects.intensity / 40)) {
                const scrambledText = scrambleText(currentHtml);
                element.html(scrambledText);
                
                setTimeout(() => {
                    if (i < segments.length) {
                        element.html(buildHtml(segments.slice(0, i + 1)));
                    }
                }, 50 + Math.random() * 150);
            }
        }
        
        const punctuationMarks = ['.', ',', '!', '?', ':', ';'];
        
        if (voiceMode === 'typing' && voiceBuffer && currentChar !== ' ' && currentChar !== '\n') {
            let volume = 0.15;
            
            if (punctuationMarks.includes(currentChar)) {
                volume = 0.08;
            } else if (currentChar === currentChar.toUpperCase() && currentChar.match(/[A-ZА-Я]/)) {
                volume = 0.22;
            }
            
            let rate = 0.98 + Math.random() * 0.04;
            
            if (isGlitchActive && Math.random() < (glitchEffects.intensity / 30)) {
                volume *= 2;
                rate = 0.7 + Math.random() * 0.8;
            }
            
            playBeep(voiceBuffer, volume, rate);
        }
        
        // Добавка за знак препинания — из typing-text.js: по ней же студия считает скорость под озвучку.
        if (i > 0) delay += punctuationDelay(segments[i - 1].char);
        
        delay *= (0.9 + Math.random() * 0.2);
        
        i++;
        
        schedule(() => typing(voiceBuffer), delay);
    }
    
    function skipTyping() {
        if (isTyping) {
            clearTimeout(state.typingTimeout);
            element.html(buildHtml(segments));
            isTyping = false;
            state.skipCurrentTyping = null;
            $('#text-con').removeClass('typing-in-progress');
            // Реплика прервана кнопкой — дальше продолжение только кликом по окну
            $('#skip-line').addClass('hidden');
            if (state.currentVoiceline) {
                state.currentVoiceline.pause();
                state.currentVoiceline = null;
            }
            if (onComplete) onComplete();
        }
    }
    
    $('#text-con').one('click.skipTyping', skipTyping);

    const clip = state.currentVoiceline;
    if (voiceOffset > 0 && clip && voicelinePlay) {
        startWithVoice(clip);
    } else {
        typing();
    }

    // Печать начинается вместе с голосом: ждём, пока запись заиграет (буферизация бывает
    // небольшой), и отсчитываем тишину в её начале от реальной позиции воспроизведения.
    function startWithVoice(audio) {
        let started = false;
        const begin = (waitMs) => {
            // Реплику пропустили или уже началась следующая — эта печать не нужна.
            if (started || !isTyping || state.currentVoiceline !== audio) return;
            started = true;
            clearTimeout(state.typingTimeout);
            state.typingTimeout = setTimeout(() => typing(), Math.max(0, waitMs));
        };
        audio.addEventListener('playing', () => begin(voiceOffset - audio.currentTime * 1000), { once: true });
        // Запись не заиграла (автовоспроизведение запрещено) — печатаем сразу, без голоса.
        voicelinePlay.catch(() => begin(0));
        // Запись грузится слишком долго — не держим реплику, ждём только тишину.
        state.typingTimeout = setTimeout(() => begin(voiceOffset), 1500);
    }
}


/**
 * Логирование текущего состояния диалога
 */
function logDialogueState() {
    debugGroup('Текущее состояние диалога');
    const currentFrequency = getCurrentFrequency();
    debug(`Частота: ${currentFrequency}`);
    debug(`Позиция (count): ${state.count}`);
    debug(`Диалог завершен: ${state.isTransmissionEnded}`);
    debug(`Счетчик повторных прослушиваний: ${state.repeatCount[currentFrequency] || 0}`);
    
    if (state.currentDialogue) {
        debug(`Всего строк: ${state.currentDialogue.conversations.length}`);
        
        if (state.count < state.currentDialogue.conversations.length) {
            debug(`Текущая строка:`, state.currentDialogue.conversations[state.count]);
            
            // Добавим информацию о предыдущей и следующей строке для удобства отладки
            if (state.count > 0) {
                debug(`Предыдущая строка:`, state.currentDialogue.conversations[state.count - 1]);
            }
            
            if (state.count < state.currentDialogue.conversations.length - 1) {
                debug(`Следующая строка:`, state.currentDialogue.conversations[state.count + 1]);
            }
        } else {
            debug(`Текущая строка: вне диапазона`);
        }
    } else {
        debug(`Текущий диалог: не загружен`);
    }
    
    const currentFreq = getCurrentFrequency();
    debug(`Сохраненные выборы:`, state.userChoices[currentFreq] || []);
    debugGroupEnd();
}

// Проверяем доступность API для счетчиков повторений
async function checkRepeatCountsApiAvailability() {
    try {
        const response = await fetch(`${API_URL}/repeat-counts`, {
            method: 'GET',
            credentials: 'include',
            headers: {
                'Cache-Control': 'no-cache',
                'Pragma': 'no-cache'
            }
        });
        
        if (response.ok) {
            return true;
        }
        return false;
    } catch (error) {
        debug('API для счетчиков повторений недоступно:', error);
        return false;
    }
}

/**
 * Проверка, активен ли диалог в данный момент
 */
function isDialogueActive() {
    const isTyping = $('#text-con').hasClass('typing-in-progress');
    const hasChoices = document.querySelector('.choice-container') !== null;
    const isDialogInProgress = state.hasStartedDialog && !state.isTransmissionEnded && state.currentDialogue;
    return isTyping || hasChoices || isDialogInProgress;
}

/**
 * Корректная остановка активного диалога
 */
function stopActiveDialogue() {  
    $('#text-con').removeClass('typing-in-progress');
	$('#text-con').off('click.skipTyping');
    
    if (state.currentVoiceline) {
        state.currentVoiceline.pause();
        state.currentVoiceline = null;
    }
    
    $('audio').each(function() {
        this.pause();
        this.currentTime = 0;
    });
    
    if (state.typingTimeout) {
        clearTimeout(state.typingTimeout);
		state.typingTimeout = null;
    }

    state.skipCurrentTyping = null;

	$('#text-con').removeClass('choices-active processing-choice');
    
    state.hasStartedDialog = false;
    state.isTransmissionEnded = false;
    state.isOnLastLine = false;
    state.currentChoiceId = null;
    state.currentDialogue = null;
    state.initialDialogue = null;
    state.count = 0;
    state.originalCount = 0;
    
    $('#text').text('');
    $('#c-char').text('');
    $('#start-transmission').addClass('hidden');
    $('#repeat-transmission').addClass('hidden');
    $('#skip-line').addClass('hidden');
    $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
    $('.overlay').css('opacity', '0.3'); setSpeaking(0);

    debug('Активный диалог остановлен');
}

/**
 * Изменение частоты
 */
function changeFreq() {
    debug("Изменение частоты");
    
    if (isDialogueActive()) {
        if (!confirm('Текущая передача будет прервана. Переключить частоту?')) {
            debug('Переключение частоты отменено пользователем');
            return;
        }
        stopActiveDialogue();
    }
	
    const choiceContainer = document.querySelector('.choice-container');
    if (choiceContainer) {
        choiceContainer.remove();
    }

    var id = this.getAttribute("id");
    const oldFreqCount = state.freqCount;
    
    // Функция для поиска следующей доступной частоты
    function findNextAvailableFreq(direction) {
        const freqArray = games[state.currentGame]['frequencies'];
        const totalFreqs = freqArray.length;
        let newFreqCount = state.freqCount;
        let attempts = 0;
        
        // Проверяем максимум totalFreqs попыток, чтобы избежать бесконечного цикла
        while (attempts < totalFreqs) {
            // Вычисляем новый индекс в зависимости от направления
            if (direction === 'next') {
                newFreqCount = (newFreqCount + 1) % totalFreqs;
            } else {
                newFreqCount = (newFreqCount - 1 + totalFreqs) % totalFreqs;
            }
            
            // Получаем частоту на новом индексе
            const newFreq = freqArray[newFreqCount];
            
            // Проверяем доступ к новой частоте
            if (hasAccessToFrequency(newFreq)) {
                return newFreqCount;
            }
            
            attempts++;
        }
        
        // Если не найдено ни одной доступной частоты, возвращаем текущую
        return state.freqCount;
    }
    
    // Определяем направление поиска и находим следующую доступную частоту
    const direction = (id === 'right' || id === 'right_2') ? 'next' : 'prev';
    state.freqCount = findNextAvailableFreq(direction);
    
    // Проверяем, изменилась ли частота
    if (oldFreqCount === state.freqCount) {
        debug("Частота не изменилась, пропускаем обновление");
        return;
    }
    
    debug(`Частота изменена: ${games[state.currentGame]['frequencies'][oldFreqCount]} -> ${games[state.currentGame]['frequencies'][state.freqCount]}`);
    
    // Обновляем частоту
    updateFrequencyDisplay();
    
    // Полный сброс диалога
    state.currentDialogue = null;
    state.initialDialogue = null;
    state.count = 0;
    state.originalCount = 0;
    state.isTransmissionEnded = false;
    state.isOnLastLine = false;
    state.currentChoiceId = null;
    
    // Очищаем текст и имя персонажа
    $('#text').text('');
    $('#c-char').text('');
    
    // Сбрасываем изображения персонажей
    $('#char-1, #char-2').css('background-image', `url(${getAssetUrl('assets/images/portraits/static.gif')})`);
    $('.overlay').css('opacity', '0.3'); setSpeaking(0);
    
    // Скрываем кнопки
    $('#repeat-transmission').addClass('hidden');
    
        
    // Инициализируем трансмиссию для новой частоты
    initializeTransmission();
}

/**
 * Создание эффекта полосок индикатора
 */
function createBarEffect() {
    var barWidth = $('#bars-con').children();
    for (var increaseWidth = 1; increaseWidth < (barWidth.length + 1); increaseWidth++) {
        $('#bars-con').children().eq(increaseWidth - 1).css('width', 10 * (barWidth.length - increaseWidth + 1) + '%');
    }
}

/**
 * Анимация для полосок индикатора
 */
function barSignal() {
    var barWidth = $('#bars-con').children();
    var signalCount = barWidth.length;
    var dBar = true;

    function animateBars() {
        // Цвета полос задаёт активная тема (styles/themes.css: --t-bar-on / --t-bar-off).
        var themeStyle = getComputedStyle(document.body);
        var activeColor = themeStyle.getPropertyValue('--t-bar-on').trim() || '#db1a2d';
        var inactiveColor = themeStyle.getPropertyValue('--t-bar-off').trim() || '#26282d';
        
        if (dBar) {
            signalCount--;
            $('#bars-con').children().eq(signalCount).css('background-color', activeColor);
            if (signalCount === 0) {
                dBar = false;
            }
        } else {
            signalCount++;
            $('#bars-con').children().eq(signalCount).css('background-color', inactiveColor);
            if (signalCount === barWidth.length) {
                dBar = true;
                signalCount = barWidth.length;
            }
        }
        setTimeout(animateBars, 100);
    }

    animateBars();
}

// Инициализация страницы при загрузке
document.addEventListener('DOMContentLoaded', initializePage);

// Добавляем обработчики событий для стрелок
$('.arrow').off('click').on('click', changeFreq);

// Обработчик для кнопки "Прослушать передачу"
$('#start-transmission').on('click', async function(event) {
    event.stopPropagation();
    
    var currentFrequency = getCurrentFrequency();
    
    // Проверяем лимит повторений
    const repeatCount = state.repeatCount[currentFrequency] || 0;
    const maxRepeats = state.currentDialogue?.maxRepeats || 1;
    
    // Если лимит повторений исчерпан (и это не бесконечный режим)
    if (maxRepeats > 0 && repeatCount >= maxRepeats) {
        debug(`Лимит повторений исчерпан: ${repeatCount}/${maxRepeats}`);
        $('#text').text('*ПОВТОРЕНИЯ ЗАВЕРШЕНЫ*');
        $('#c-char').text('');
        $('#start-transmission').addClass('hidden');
        return;
    }
    
    debug(`Loading dialogue for frequency: ${currentFrequency}`);
    
    // Пробуем загрузить диалог: сначала из кэша, потом из games, потом из БД
    if (!state.currentDialogue && dialoguesCache[currentFrequency]) {
        state.currentDialogue = dialoguesCache[currentFrequency];
        debug(`From cache: found`);
    }
    
    if (!state.currentDialogue && games[state.currentGame] && games[state.currentGame]['dialogues'][currentFrequency]) {
        state.currentDialogue = games[state.currentGame]['dialogues'][currentFrequency];
        debug(`From local games: found`);
    }
    
    if (!state.currentDialogue) {
        state.currentDialogue = await loadDialogueFromDB(currentFrequency);
        debug(`From DB: ${state.currentDialogue ? 'found' : 'not found'}`);
        if (state.currentDialogue) {
            dialoguesCache[currentFrequency] = state.currentDialogue;
            if (!games[state.currentGame]['dialogues'][currentFrequency]) {
                games[state.currentGame]['dialogues'][currentFrequency] = state.currentDialogue;
            }
        }
    }
    
    if (state.currentDialogue) {
        // Получаем текст кнопки, чтобы определить, продолжаем мы диалог или начинаем заново
        const buttonText = $(this).find('.start-link').text();
        
        debug(`Нажата кнопка "${buttonText}", текущая позиция: ${state.count}`);
        
        // Проверяем, не является ли текущая позиция последней строкой диалога
        // Только если в диалоге больше 1 строки
        const hasMultipleLines = state.currentDialogue.conversations.length > 1;
        const isLastLine = hasMultipleLines && state.count >= state.currentDialogue.conversations.length - 1;
        
        if (isLastLine && (buttonText === 'Продолжить передачу' || buttonText === 'Показать последнюю строку')) {
            debug(`Текущая позиция (${state.count}) - последняя строка диалога. Завершаем диалог.`);
            
            // Если это последняя строка, восстанавливаем диалог и показываем последнюю строку
            restoreDialoguePosition();
            
            // После показа последней строки, отметим диалог как завершенный в следующем клике
        } else if (buttonText === 'Начать передачу') {
            // Начинаем диалог сначала
            debug('Начинаем диалог заново');
            currentConversation(true);
        } else if (buttonText === 'Продолжить передачу' || buttonText === 'Показать последнюю строку') {
            // Восстанавливаем диалог с сохраненной позиции
            debug(`Восстанавливаем диалог с текущей позиции (${state.count})`);
            
            // ВАЖНОЕ ИЗМЕНЕНИЕ: Убедимся, что при восстановлении будет показана текущая строка
            // а не следующая. Это особенно важно если count === 0.
            restoreDialoguePosition();
        } else {
            debug('Начинаем диалог заново');
            currentConversation(true);
        }
    } else {
        console.error(`Диалог для частоты ${currentFrequency} не найден`);
        $('#text').text('*НЕТ СВЯЗИ*');
        $('#c-char').text('');
        $('#start-transmission').addClass('hidden');
    }
    
    logDialogueState();
});

// Обработчик для кнопки повтора
$('#repeat-transmission').on('click', async function() {
    // Проверяем, завершен ли диалог
    if (state.isTransmissionEnded) {
        // Получаем текущую частоту
        const currentFrequency = getCurrentFrequency();
        
        debug(`Повторное прослушивание диалога на частоте ${currentFrequency}`);
        
        // Очищаем выборы для этой частоты в state
        delete state.userChoices[currentFrequency];
        
        // Очищаем выборы в localStorage
        localStorage.removeItem(`dialogueUserChoices_${state.userName}_${currentFrequency}`);
        
        // Сохраняем выборы на сервере (пустой массив = сброс)
        try {
            await fetch(`${API_URL}/user-choices/${currentFrequency}`, {
                method: 'DELETE',
                credentials: 'include'
            });
            debug('Выборы сброшены на сервере');
        } catch (e) {
            console.warn('Не удалось сбросить выборы на сервере:', e);
        }
        
        // Сбрасываем прогресс на сервере
        try {
            await fetch(`${API_URL}/dialogue-progress/${currentFrequency}`, {
                method: 'DELETE',
                credentials: 'include'
            });
            debug('Прогресс сброшен на сервере');
        } catch (e) {
            console.warn('Не удалось сбросить прогресс на сервере:', e);
        }
        
        // Очищаем кэш диалога чтобы загрузить заново
        delete dialoguesCache[currentFrequency];
        
        // Загружаем диалог из API
        const dialogue = await loadDialogueFromDB(currentFrequency);
        
        if (dialogue) {
            state.currentDialogue = dialogue;
            
            // Сбрасываем счетчик
            state.count = 0;
            
            // Устанавливаем изображения персонажей
            initializeCharacterPortraits();
            
            // Очищаем текст и имя персонажа
            $('#text').text('');
            $('#c-char').text('');
            
            // Скрываем кнопку повтора
            $(this).addClass('hidden');
            
            // Сбрасываем флаг
            state.isTransmissionEnded = false;
            state.isOnLastLine = false;
            
            // Показываем первую строку диалога
            showNextLine();
        }
    }
});

// Обработчик клика на текстовом контейнере
$('#text-con').on('click', function(event) {
    // Проверяем, что клик не был по кнопке "Прослушать передачу" или по элементам выбора
    if (!$(event.target).is('#start-transmission') && 
        !$(event.target).is('#repeat-transmission') &&
        !$(event.target).closest('.choice-container').length &&
        !$(event.target).closest('.start-link').length) {
        
        // Проверяем, что нет контейнера выбора на странице
        const hasChoiceContainer = $('.choice-container').length > 0;
        
        // Если есть контейнер выбора, не обрабатываем клик на текст
        if (hasChoiceContainer) {
            debug('Варианты ответа уже отображены, игнорируем клик на текст');
            return;
        }
        
        if (!$('#start-transmission').hasClass('hidden') || !$('#repeat-transmission').hasClass('hidden')) {
            debug('Кнопка старта/повтора видна, игнорируем клик на текст');
            return;
        }

        if (state.currentDialogue && !state.isTransmissionEnded && !$(this).hasClass('typing-in-progress')) {
            // Если мы на последней строке диалога, игнорируем клик на текст
            if (state.isOnLastLine) {
                debug('Мы на последней строке диалога, клик на текст игнорируется');
                return;
            }
            
            debug('Клик для продолжения диалога, текущая позиция:', state.count);
            
            // ВАЖНОЕ ИЗМЕНЕНИЕ: Проверяем, не находимся ли мы после последней строки диалога
            // Если да, то это значит, что пользователь кликнул после отображения последней строки
            // и хочет закончить диалог
            if (state.count >= state.currentDialogue.conversations.length) {
                debug('Пользователь кликнул после последней строки, завершаем диалог');
                endTransmission();
                return;
            }
            
            // Переходим к следующей строке диалога
            showNextLine();
        }
    }
});

/**
 * Прерывание текущей реплики: останавливает озвучку и мгновенно допечатывает
 * текст строки. На следующую реплику НЕ переходит — игрок продолжает сам,
 * кликом ЛКМ по диалоговому окну (как и без кнопки).
 */
function skipDialogLine() {
    // Работает только пока реплика печатается/звучит; после допечатки текста
    // кнопка скрывается, дальнейшее — обычным кликом по окну
    if (!$('#text-con').hasClass('typing-in-progress') || !state.skipCurrentTyping) {
        return;
    }

    debug('Прерывание реплики: остановка озвучки и мгновенная допечатка текста');
    state.skipCurrentTyping();
}

// Кнопка прерывания реплики
$('#skip-line').on('click', function(event) {
    // Не всплываем в #text-con — там свой обработчик перехода к следующей строке
    event.stopPropagation();
    clickSound();
    skipDialogLine();
});

// Добавим функцию для загрузки счетчика повторных прослушиваний при инициализации страницы
async function loadRepeatCounts() {
    try {
        // Проверяем доступность API
        const isApiAvailable = await checkRepeatCountsApiAvailability();
        
        // Загружаем счетчики из localStorage
        const savedRepeatCounts = localStorage.getItem(`dialogueRepeatCounts_${state.userName}`);
        
        if (savedRepeatCounts) {
            try {
                const parsedCounts = JSON.parse(savedRepeatCounts);
                
                // Проверяем, что загруженные данные являются объектом
                if (parsedCounts && typeof parsedCounts === 'object') {
                    // Обновляем счетчики в состоянии приложения
                    state.repeatCount = parsedCounts;
                    debug('Загружены счетчики повторных прослушиваний из localStorage:', state.repeatCount);
                }
            } catch (parseError) {
                console.error('Ошибка при разборе сохраненных счетчиков:', parseError);
                // Если произошла ошибка при разборе JSON, инициализируем пустой объект
                state.repeatCount = {};
            }
        } else {
            debug('Счетчики повторных прослушиваний не найдены в localStorage, инициализируем пустой объект');
            state.repeatCount = {};
        }
        
        // Если API доступно, синхронизируем с сервером
        if (isApiAvailable) {
            try {
                const response = await fetch(`${API_URL}/repeat-counts`, {
                    credentials: 'include',
                    headers: {
                        'Cache-Control': 'no-cache',
                        'Pragma': 'no-cache'
                    }
                });
                
                if (response.ok) {
                    const data = await response.json();
                    
                    if (data.repeatCounts && typeof data.repeatCounts === 'object') {
                                        // Объединяем данные с сервера и локальные данные (приоритет у более высоких значений)
                        for (const freq in data.repeatCounts) {
                            if (!state.repeatCount[freq] || state.repeatCount[freq] < data.repeatCounts[freq]) {
                                state.repeatCount[freq] = data.repeatCounts[freq];
                            }
                        }
                        
                        debug('Счетчики синхронизированы с сервером:', state.repeatCount);
                        
                        // Сохраняем объединенные данные локально
                        localStorage.setItem(`dialogueRepeatCounts_${state.userName}`, JSON.stringify(state.repeatCount));
                    }
                }
            } catch (serverError) {
                console.warn('Не удалось синхронизировать счетчики с сервером:', serverError);
                // Продолжаем работу с локальными данными
            }
        } else {
            debug('API для счетчиков повторений недоступно, используем только локальное хранилище');
        }
    } catch (error) {
        console.error('Ошибка при загрузке счетчиков повторных прослушиваний:', error);
        state.repeatCount = {};
    }
}

function saveRepeatCounts() {
    try {
        // Сохраняем счетчики в localStorage с учетом имени пользователя
        localStorage.setItem(`dialogueRepeatCounts_${state.userName}`, JSON.stringify(state.repeatCount));
        debug('Счетчики повторных прослушиваний сохранены в localStorage:', state.repeatCount);
        
        // Проверяем доступность API перед отправкой
        checkRepeatCountsApiAvailability().then(isAvailable => {
            if (isAvailable) {
                // Если API доступно, выполняем синхронизацию с сервером
                fetch(`${API_URL}/repeat-counts`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ repeatCounts: state.repeatCount }),
                    credentials: 'include'
                }).then(response => {
                    if (response.ok) {
                        debug('Счетчики успешно сохранены на сервере');
                    } else {
                        console.warn('Не удалось сохранить счетчики на сервере, код ответа:', response.status);
                    }
                }).catch(error => {
                    console.warn('Не удалось сохранить счетчики на сервере:', error);
                });
            } else {
                debug('API для счетчиков недоступно, данные сохранены только локально');
            }
        }).catch(() => {
            console.warn('Не удалось проверить доступность API, данные сохранены только локально');
        });
    } catch (error) {
        console.error('Ошибка при сохранении счетчиков повторных прослушиваний:', error);
    }
}

// Глобальные переменные для управления эффектами
const glitchEffects = {
    isActive: false,
    intensity: 0,
    timer: null,
    activeEffects: []
};

/**
 * Активация эффекта глюка интерфейса
 * @param {number} intensity - Интенсивность глюка (0-10)
 * @param {boolean} redTheme - Включить красную тему
 * @param {Array} effects - Список эффектов для применения
 * @param {number} duration - Продолжительность эффекта в мс (0 для бесконечного)
 */
function activateGlitchEffect(intensity = 5, redTheme = true, effects = [], duration = 0) {
    // Сбрасываем предыдущие эффекты
    clearGlitchEffects();
    
    // Устанавливаем интенсивность
    glitchEffects.intensity = Math.min(10, Math.max(0, intensity));
    glitchEffects.isActive = true;
    
    debug(`Активация глюк-эффекта с интенсивностью ${glitchEffects.intensity}`);
    
    // Если нужна красная тема, применяем ее
    if (redTheme) {
        $('body').addClass('red-theme');
    }
    
    // Если не указаны конкретные эффекты, выбираем их на основе интенсивности
    if (effects.length === 0) {
        if (intensity <= 3) {
            effects = ['text-flicker', 'jitter', 'glitch-lines'];
        } else if (intensity <= 6) {
            effects = ['text-flicker', 'glitch-lines', 'screen-shift', 'broken-pixels', 'signal-interference'];
        } else {
            effects = ['text-flicker', 'glitch-lines', 'broken-pixels', 'screen-shift', 'terminal-glitch', 'critical-state', 'signal-interference'];
            // Добавляем фоновый шум на высокой интенсивности
            addScreenNoise();
        }
    }
    
    // Применяем выбранные эффекты
    glitchEffects.activeEffects = effects;
    applyGlitchEffects(effects);
    
    // Начинаем случайные глюки с периодичностью
    startRandomGlitches();
    
    // Если указана продолжительность, устанавливаем таймер для сброса
    if (duration > 0) {
        glitchEffects.timer = setTimeout(() => {
            clearGlitchEffects();
        }, duration);
    }
}

/**
 * Очистка всех эффектов глюка
 */
function clearGlitchEffects() {
    debug('Очистка эффектов глюка');
    
    // Останавливаем таймер, если он активен
    if (glitchEffects.timer) {
        clearTimeout(glitchEffects.timer);
        glitchEffects.timer = null;
    }
    
    // Останавливаем случайные глюки
    stopRandomGlitches();
    
    // Удаляем красную тему
    $('body').removeClass('red-theme');
	
	// Удаляем все активные классы эффектов
    $('#mCodec, .char-box, #text-con, #c-char, #text').removeClass(
        'text-flicker glitch-lines jitter broken-pixels ' +
        'terminal-glitch critical-state signal-interference screen-shift ' +
        'image-distortion rgb-split per-glitch-effect'
    );
    
    // Удаляем фоновый шум, если он был добавлен
    removeScreenNoise();
    
    // Сбрасываем настройки
    glitchEffects.isActive = false;
    glitchEffects.intensity = 0;
    glitchEffects.activeEffects = [];
}

/**
 * Добавление эффекта фонового шума
 */
function addScreenNoise() {
    // Удаляем существующий шум, если он есть
    removeScreenNoise();
    
    // Создаем элемент шума
    const noiseElement = document.createElement('div');
    noiseElement.id = 'screen-noise-overlay';
    noiseElement.className = 'screen-noise';
    document.body.appendChild(noiseElement);
}

/**
 * Удаление эффекта фонового шума
 */
function removeScreenNoise() {
    const noiseElement = document.getElementById('screen-noise-overlay');
    if (noiseElement) {
        noiseElement.remove();
    }
}

/**
 * Применение указанных эффектов глюка
 * @param {Array} effects - Список эффектов для применения
 */
function applyGlitchEffects(effects) {
    // Применяем эффекты к различным элементам интерфейса
    if (effects.includes('text-flicker')) {
        $('#text, #c-char').addClass('text-flicker');
    }
    
    if (effects.includes('glitch-lines')) {
        $('#text-con, #mCodec').addClass('glitch-lines');
    }
    
    if (effects.includes('jitter')) {
        $('.char-box').addClass('jitter');
    }
    
    if (effects.includes('broken-pixels')) {
        $('#mCodec').addClass('broken-pixels');
    }
    
    if (effects.includes('terminal-glitch')) {
        $('#text').addClass('terminal-glitch');
    }
    
    if (effects.includes('critical-state')) {
        $('#text-con, .char-box').addClass('critical-state');
    }
    
    if (effects.includes('signal-interference')) {
        $('#text, #c-char, .freq').each(function() {
            const $this = $(this);
            $this.attr('data-text', $this.text());
            $this.addClass('signal-interference');
        });
    }
    
    if (effects.includes('screen-shift')) {
        $('#mCodec').addClass('screen-shift');
    }
    
    if (effects.includes('image-distortion')) {
        $('.char-box').addClass('image-distortion');
    }
    
    if (effects.includes('per-glitch-effect')) {
        $('#text-con, .char-box, #mCodec').addClass('per-glitch-effect');
    }
}

// Переменные для управления случайными глюками
let randomGlitchesInterval = null;

/**
 * Запуск периодических случайных глюков
 */
function startRandomGlitches() {
    if (randomGlitchesInterval) {
        clearInterval(randomGlitchesInterval);
    }
	
	// Определяем интервал на основе интенсивности (чем выше интенсивность, тем чаще глюки)
    const interval = Math.max(100, 1000 - glitchEffects.intensity * 90);
    
    randomGlitchesInterval = setInterval(() => {
        if (!glitchEffects.isActive) return;
        
        // С вероятностью, зависящей от интенсивности, запускаем случайный глюк
        if (Math.random() < (glitchEffects.intensity / 20)) {
            triggerRandomGlitch();
        }
    }, interval);
}

/**
 * Остановка периодических случайных глюков
 */
function stopRandomGlitches() {
    if (randomGlitchesInterval) {
        clearInterval(randomGlitchesInterval);
        randomGlitchesInterval = null;
    }
}

/**
 * Запуск случайного глюка
 */
function triggerRandomGlitch() {
    // Выбираем случайный тип глюка
    const glitchTypes = [
        'quick-flicker',    // Быстрое мигание
        'text-scramble',    // Кратковременное искажение текста
        'screen-jitter',    // Тряска экрана
        'color-shift',      // Смещение цвета
        'audio-glitch'      // Звуковой глюк
    ];
    
    const glitchType = glitchTypes[Math.floor(Math.random() * glitchTypes.length)];
    
    switch (glitchType) {
        case 'quick-flicker':
            // Быстрое мигание всего экрана
            const flickerElement = $('<div>').css({
                position: 'fixed',
                top: 0,
                left: 0,
                width: '100%',
                height: '100%',
                backgroundColor: 'rgba(255, 0, 0, 0.2)',
                zIndex: 9999,
                pointerEvents: 'none'
            }).appendTo('body');
            
            setTimeout(() => {
                flickerElement.remove();
            }, 50 + Math.random() * 100);
            break;
            
        case 'text-scramble':
            // Сохраняем оригинальный текст
            const originalText = $('#text').text();
            const scrambledText = scrambleText(originalText);
            
            $('#text').text(scrambledText);
            
            setTimeout(() => {
                $('#text').text(originalText);
            }, 100 + Math.random() * 200);
            break;
            
        case 'screen-jitter':
            // Добавляем класс тряски ко всему контейнеру
            $('#mCodec').addClass('screen-shift');
            
            setTimeout(() => {
                $('#mCodec').removeClass('screen-shift');
            }, 300 + Math.random() * 200);
            break;
            
        case 'color-shift':
            // Временно меняем цвет интерфейса
            $('body').addClass('red-theme');
            
            // После короткой задержки возвращаем обычный цвет, если только не активна красная тема
            setTimeout(() => {
                if (!glitchEffects.isActive || !glitchEffects.activeEffects.includes('red-theme')) {
                    $('body').removeClass('red-theme');
                }
            }, 200 + Math.random() * 300);
            break;
            
        case 'audio-glitch':
            // Воспроизводим короткий звук помех
            playGlitchSound();
            break;
    }
}

/**
 * Воспроизведение звука помех
 */
function playGlitchSound() {
    // Создаем осциллятор для генерации звука
    try {
        // Общий контекст: новый на каждый звук быстро упирается в лимит (Safari — несколько штук),
        // после чего звук пропадает совсем.
        const audioContext = getAudioContext();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        
        // Настраиваем осциллятор на белый шум
        oscillator.type = 'sawtooth';
        oscillator.frequency.setValueAtTime(Math.random() * 300 + 100, audioContext.currentTime);
        
        // Настраиваем громкость и подключаем узлы
        gainNode.gain.setValueAtTime(0.1, audioContext.currentTime);
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        
        // Запускаем осциллятор и останавливаем через короткое время
        oscillator.start();
        oscillator.stop(audioContext.currentTime + 0.1);
    } catch (e) {
        console.warn('Не удалось воспроизвести звук глюка:', e);
    }
}

/**
 * Создание искаженного текста
 * @param {string} text - Исходный текст
 * @returns {string} - Искаженный текст
 */
function scrambleText(text) {
    if (!text) return '';
    
    // Символы для замены
    const glitchChars = '!@#$%^&*()_+-=[]{}|;:,.<>?/\\~`1234567890абвгдеёжзийклмнопрстуфхцчшщъыьэюя';
    
    // Заменяем случайные символы в тексте
    let result = '';
    for (let i = 0; i < text.length; i++) {
        // Заменяем символ с вероятностью 30%
        if (Math.random() < 0.3) {
            result += glitchChars.charAt(Math.floor(Math.random() * glitchChars.length));
        } else {
            result += text.charAt(i);
        }
    }
    
    return result;
}

/**
 * Активация заранее определенных последовательностей глюков для диалога PER
 * @param {string} triggerId - Идентификатор триггера глюка в диалоге
 */
function activateDialogueGlitch(triggerId) {
    if (triggerId === 'per-initial') {
        // Первое появление глюка в начале диалога PER
        activateGlitchEffect(3, true, ['text-flicker', 'jitter', 'glitch-lines'], 5000);
        
        // Через несколько секунд добавим аудио-глюк
        setTimeout(() => {
            playGlitchSound();
        }, 2000);
    }
    else if (triggerId === 'per-strong') {
        // Сильный глюк во время диалога PER
        activateGlitchEffect(8, true, 
            ['text-flicker', 'glitch-lines', 'broken-pixels', 'screen-shift', 
             'terminal-glitch', 'critical-state', 'signal-interference', 'per-glitch-effect'], 
            8000);
        
        // Добавляем звуковой эффект
        playGlitchSound();
		
		// Еще несколько звуковых эффектов с задержкой
        setTimeout(() => playGlitchSound(), 1000);
        setTimeout(() => playGlitchSound(), 3000);
        setTimeout(() => playGlitchSound(), 5000);
    }
    else if (triggerId === 'per-critical') {
        // Критический глюк в конце диалога PER
        activateGlitchEffect(10, true, 
            ['text-flicker', 'glitch-lines', 'broken-pixels', 'screen-shift', 
             'terminal-glitch', 'critical-state', 'signal-interference', 'per-glitch-effect'], 
            12000);
        
        // Добавляем звуковой эффект
        playGlitchSound();
        
        // Серия звуковых эффектов
        for (let i = 1; i <= 10; i++) {
            setTimeout(() => playGlitchSound(), i * 800);
        }
        
        // Создаем очень сильные визуальные помехи
        addScreenNoise();
        
        // Добавляем мигающий красный экран
        const redFlash = $('<div>').css({
            position: 'fixed',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            backgroundColor: 'rgba(255, 0, 0, 0.3)',
            zIndex: 9998,
            pointerEvents: 'none',
            animation: 'critical-flicker 0.1s infinite alternate'
        }).appendTo('body');
        
        // Удаляем мигающий красный экран после завершения эффекта
        setTimeout(() => {
            redFlash.remove();
        }, 12000);
    }
}

// Добавляем стили для элементов выбора
$('<style>')
    .text(`
        .choice-container {
            display: flex;
            flex-direction: column;
            gap: 10px;
            margin-top: 15px;
        }
        
        .choice-button {
            background-color: rgba(0, 0, 0, 0.7);
            border: 1px solid #03FB8D;
            color: #03FB8D;
            padding: 8px 15px;
            font-family: 'TeletactileRus', monospace;
            font-size: 14px;
            cursor: pointer;
            transition: all 0.3s;
            text-align: left;
        }
        
        .choice-button:hover {
            background-color: #03FB8D;
            color: black;
        }
        
        /* Стили для отключенной кнопки повтора */
        #repeat-transmission.disabled {
            opacity: 0.3;
            cursor: not-allowed;
            pointer-events: none;
        }
        
        /* Индикатор прогресса диалога */
        .dialogue-progress {
            position: absolute;
            bottom: 5px;
            right: 10px;
            font-size: 10px;
            color: rgba(3, 251, 141, 0.7);
            font-family: 'TeletactileRus', monospace;
        }
		
		/* Стиль для блокировки интерфейса во время обработки выбора */
        #text-con.processing-choice {
            pointer-events: none;
            opacity: 0.9;
        }
		
		/* Стиль для текстового контейнера с активными выборами */
		#text-con.choices-active {
			cursor: default; /* Меняем курсор для визуальной индикации */
		}

		/* Locked choice button */
        .choice-button.choice-locked {
            border-color: #555;
            color: #555;
            cursor: not-allowed;
            opacity: 0.5;
        }

        .choice-button.choice-locked:hover {
            background-color: rgba(0, 0, 0, 0.7);
            color: #555;
        }
    `)
    .appendTo('head');

// Добавляем кнопку выхода из системы
$(document).ready(function() {
    // Создаем контейнер для кнопок
    const buttonsContainer = $('<div id="header-buttons"></div>');
    const logoutButton = $('<div id="logout-btn">ВЫХОД</div>');
    const settingsButton = $('<div id="settings-btn">Настройки</div>');
    const dossierButton = $('<div id="dossier-btn">Досье</div>');
    // Вики сеттинга: кнопка появляется, только если админ включил раздел (Панель → Системы).
    const wikiButton = $('<div id="wiki-btn">Вики</div>').hide();
    
    buttonsContainer.append(logoutButton).append(settingsButton).append(dossierButton).append(wikiButton);
    $('body').append(buttonsContainer);
	
    // Стилизуем контейнер кнопок
    $('#header-buttons').css({
        'position': 'fixed',
        'top': '20px',
        'right': '20px',
        'display': 'flex',
        'flex-direction': 'column',
        'gap': '5px',
        'z-index': '9999'
    });
    
    // Стилизуем кнопки
    $('#header-buttons div').css({
        'background-color': 'black',
        'color': '#03FB8D',
        'border': '1px solid #03FB8D',
        'padding': '8px 15px',
        'font-family': 'Orbitron, sans-serif',
        'font-size': '12px',
        'cursor': 'pointer',
        'box-shadow': '0 0 10px rgba(3, 251, 141, 0.5)',
        'text-align': 'center'
    });
    
    // Стилизуем кнопку Досье (теперь активна)
    $('#dossier-btn').css({
        'opacity': '1',
        'cursor': 'pointer'
    });
    
    // Добавляем эффект наведения для всех кнопок
    $('#header-buttons div').hover(
        function() {
            $(this).css({
                'background-color': '#03FB8D',
                'color': 'black'
            });
        },
        function() {
            $(this).css({
                'background-color': 'black',
                'color': '#03FB8D'
            });
        }
    );
    
    // Добавляем обработчик события для выхода
    $('#logout-btn').on('click', async function() {
        clickSound();
        try {
            await fetch(`${API_URL}/logout`, {
                method: 'POST',
                credentials: 'include'
            });
            
            // Перенаправляем на страницу входа
            window.location.href = 'login.html';
        } catch (error) {
            console.
            console.error('Ошибка при выходе:', error);
        }
    });
    
    // Добавляем обработчик события для настроек
    $('#settings-btn').on('click', function() {
        clickSound();
        debug('Settings button clicked');
        showSettingsModal();
    });

    // Добавляем обработчик события для досье
    $('#dossier-btn').on('click', function() {
        clickSound();
        window.location.href = 'pilot_profile.html';
    });

    $('#wiki-btn').on('click', function() {
        clickSound();
        window.location.href = 'wiki.html';
    });
    // API_URL к этому моменту ещё не загружен (loadConfig) — адрес берём из config.js сами.
    import('./config.js')
        .then(config => fetch(`${config.default.API_URL}/wiki/status`, { credentials: 'include' }))
        .then(response => (response.ok ? response.json() : null))
        .then(status => {
            if (!status?.enabled) return;
            wikiButton.show();
            if (window.UiScale) window.UiScale.refresh();
        })
        .catch(() => { /* сервер недоступен — кнопки нет */ });
    
    function showSettingsModal() {
        debug('Opening settings modal, autoPlayMusic:', state.autoPlayMusic);
        const modal = $('<div id="settings-modal" class="modal-overlay"></div>');
        const modalContent = $('<div class="modal-content"></div>');
        
        const title = $('<h2>НАСТРОЙКИ</h2>');
        const closeBtn = $('<span class="modal-close">&times;</span>');
        
        const settingRow = $('<div class="setting-row"></div>');
        const settingLabel = $('<label for="auto-play-music">Авто-Проигрывание музыки</label>');
        const toggle = $('<div class="toggle-switch"></div>');
        const toggleInput = $('<input type="checkbox" id="auto-play-music">');
        const toggleSlider = $('<span class="toggle-slider"></span>');
        
        toggle.append(toggleInput).append(toggleSlider);
        settingRow.append(settingLabel).append(toggle);

        const bootRow = $('<div class="setting-row"></div>');
        const bootLabel = $('<label for="skip-boot">Пропускать запуск</label>');
        const bootToggle = $('<div class="toggle-switch"></div>');
        const bootInput = $('<input type="checkbox" id="skip-boot">');
        const bootSlider = $('<span class="toggle-slider"></span>');

        bootToggle.append(bootInput).append(bootSlider);
        bootRow.append(bootLabel).append(bootToggle);

        modalContent.append(closeBtn).append(title).append(settingRow).append(bootRow);
        // Масштаб интерфейса (scripts/ui-scale.js): хранится на устройстве, меняется сразу.
        if (window.UiScale) window.UiScale.mountControl(modalContent[0]);
        modal.append(modalContent);
        $('body').append(modal);

        toggleInput.prop('checked', state.autoPlayMusic);
        bootInput.prop('checked', state.skipBoot);
        
        closeBtn.on('click', function() {
            modal.remove();
        });
        
        modal.on('click', function(e) {
            if (e.target === modal[0]) {
                modal.remove();
            }
        });
        
        toggleInput.on('change', function() {
            debug('Toggle changed, new value:', $(this).prop('checked'));
            state.autoPlayMusic = $(this).prop('checked');
            saveUserSettings();
            
            if (!state.autoPlayMusic && state.currentVoiceline) {
                state.currentVoiceline.pause();
                state.currentVoiceline = null;
            }
        });
        
        toggle.on('click', function() {
            const isChecked = toggleInput.prop('checked');
            toggleInput.prop('checked', !isChecked).trigger('change');
        });

        bootInput.on('change', function() {
            debug('Skip boot changed, new value:', $(this).prop('checked'));
            state.skipBoot = $(this).prop('checked');
            saveUserSettings();
        });

        bootToggle.on('click', function() {
            const isChecked = bootInput.prop('checked');
            bootInput.prop('checked', !isChecked).trigger('change');
        });

        $('<style>')
        .prop('type', 'text/css')
        .html(`
            .modal-overlay {
                position: fixed;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: rgba(0, 0, 0, 0.8);
                display: flex;
                justify-content: center;
                align-items: center;
                z-index: 10000;
            }
            .modal-content {
                background: black;
                border: 2px solid #03FB8D;
                padding: 30px;
                min-width: 300px;
                box-shadow: 0 0 30px rgba(3, 251, 141, 0.5);
                font-family: 'Orbitron', sans-serif;
            }
            .modal-content h2 {
                color: #03FB8D;
                margin-top: 0;
                margin-bottom: 20px;
                text-align: center;
            }
            .modal-close {
                position: absolute;
                top: 10px;
                right: 15px;
                color: #03FB8D;
                font-size: 28px;
                cursor: pointer;
            }
            .setting-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin: 15px 0;
                color: #03FB8D;
            }
            .toggle-switch {
                position: relative;
                width: 50px;
                height: 24px;
                cursor: pointer;
                display: inline-block;
            }
            .toggle-switch input {
                opacity: 0;
                width: 0;
                height: 0;
                position: absolute;
            }
            .toggle-slider {
                position: absolute;
                cursor: pointer;
                top: 0;
                left: 0;
                right: 0;
                bottom: 0;
                background-color: #333;
                transition: 0.3s;
                border-radius: 24px;
                border: 1px solid #03FB8D;
                pointer-events: none;
            }
            .toggle-slider:before {
                position: absolute;
                content: "";
                height: 16px;
                width: 16px;
                left: 3px;
                bottom: 3px;
                background-color: #03FB8D;
                transition: 0.3s;
                border-radius: 50%;
            }
            .toggle-switch input:checked + .toggle-slider {
                background-color: rgba(3, 251, 141, 0.3);
            }
            .toggle-switch input:checked + .toggle-slider:before {
                transform: translateX(26px);
            }
        `)
        .appendTo('head');
    }
    
    // Добавляем индикатор прогресса диалога, если его еще нет
    if ($('.dialogue-progress').length === 0) {
        const progressIndicator = $('<div class="dialogue-progress"></div>');
        $('#text-con').append(progressIndicator);
    }
    
    // Функция для обновления индикатора прогресса
    function updateProgressIndicator() {
        if (state.currentDialogue && state.currentDialogue.conversations) {
            const total = state.currentDialogue.conversations.length;
            const current = Math.min(state.count + 1, total);
            $('.dialogue-progress').text(`${current}/${total}`);
        } else {
            $('.dialogue-progress').text('');
        }
    }
    
    // Переопределяем функцию showNextLine для обновления индикатора
    const originalShowNextLine = showNextLine;
    window.showNextLine = function() {
        // Вызываем оригинальную функцию
        originalShowNextLine();
        // Обновляем индикатор прогресса
        updateProgressIndicator();
    };
    
    // Запускаем создание эффекта полосок и анимацию
    createBarEffect();
    barSignal();
    $('#bars-con').children().eq(0).css('display', 'none');
    
    // Также обновляем индикатор после инициализации
    const originalInitializeTransmission = initializeTransmission;
    window.initializeTransmission = async function() {
        await originalInitializeTransmission();
        updateProgressIndicator();
    };
});